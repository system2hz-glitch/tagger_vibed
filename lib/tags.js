"use strict";

const { TaggerError } = require("./errors");
const { previewText } = require("./util");

const TAG_PREFIX_RE = /^\s*(?:tags?|标签|关键词|keywords?|描述|caption|description)\s*[:：]\s*/i;
const CAPTION_LINE_RE = /^\s*(?:描述|caption|description)\s*[:：]\s*/i;
const BULLET_RE = /^\s*(?:[-*•·+]|\d+\s*[.)、])\s*/;
const TAG_SPLIT_RE = /[,，、;；\n]/;
const SENTENCE_END_RE = /[.!?。！？]\s*$/;
const THINK_BLOCK_RE = /<think\b[^>]*>[\s\S]*?<\/think>/gi;
const UNCLOSED_THINK_RE = /^\s*<think\b[^>]*>[\s\S]*$/i;

/** 去掉推理模型输出中的 <think>...</think> 思考块（含截断未闭合场景）。 */
function stripThinkBlocks(text) {
  return String(text == null ? "" : text)
    .replace(THINK_BLOCK_RE, "")
    .replace(UNCLOSED_THINK_RE, "")
    .trim();
}

/** 去掉思考块与 markdown 代码围栏。 */
function stripFences(text) {
  let t = stripThinkBlocks(text);
  const fenced = t.match(/```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/);
  if (fenced) t = fenced[1].trim();
  else if (t.startsWith("```")) t = t.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/```\s*$/, "").trim();
  return stripThinkBlocks(t);
}

/** 尝试从文本中提取 JSON 对象（第一个 { 到最后一个 }）。 */
function tryParseJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  const candidate = text.slice(start, end + 1);
  try {
    const obj = JSON.parse(candidate);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch (_) {
    return null;
  }
}

/** 单标签清洗：去空白/引号/顿号/句点/#，合并内部空白。 */
function cleanTag(tag) {
  if (typeof tag !== "string") return "";
  let t = tag.trim();
  t = t.replace(/^[#\s"'`“”‘’]+/, "").replace(/[\s"'`“”‘’]+$/, "");
  t = t.replace(/[.。,，;；:：]+$/g, "").trim();
  t = t.replace(/\s+/g, " ");
  return t;
}

/** 去重（大小写不敏感，保留首次出现）。 */
function dedupeTags(tags, { maxTagLength = 80 } = {}) {
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const tag = cleanTag(raw);
    if (!tag) continue;
    if (maxTagLength > 0 && tag.length > maxTagLength) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * 解析模型原始输出 → { tags, caption, warnings }。
 * 支持：纯 JSON、代码围栏 JSON、前后夹杂文字、自由文本逗号/顿号列表、带前缀的标签行。
 */
function parseModelOutput(raw, { structured = false, outputMode = "tags" } = {}) {
  const warnings = [];
  let text = stripFences(raw);
  let tags = [];
  let caption = "";

  const obj = tryParseJsonObject(text);
  if (obj) {
    const rawTags = Array.isArray(obj.tags)
      ? obj.tags
      : typeof obj.tags === "string"
        ? obj.tags.split(TAG_SPLIT_RE)
        : [];
    tags = rawTags.map(cleanTag).filter(Boolean);
    caption = typeof obj.caption === "string" ? obj.caption.trim() : "";
    if (!tags.length && !caption) warnings.push("模型输出的 JSON 中没有有效的 tags/caption");
    return { tags: dedupeTags(tags), caption, warnings };
  }
  if (structured) warnings.push("结构化输出解析失败，已回退为文本解析");

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (outputMode === "caption") {
    const joined = lines.join(" ").replace(/\s+/g, " ").trim();
    caption = joined;
    // 只有"≥2 个逗号且无句末标点"的文本才尝试当标签列表处理
    const commaCount = (joined.match(/[,，]/g) || []).length;
    if (commaCount >= 2 && !SENTENCE_END_RE.test(joined)) {
      tags = dedupeTags(joined.split(TAG_SPLIT_RE));
    }
    if (!tags.length && !caption) warnings.push("未能从模型输出中提取标签");
    return { tags, caption, warnings };
  }

  const captionLines = [];
  const tagCandidates = [];
  for (const line of lines) {
    if (CAPTION_LINE_RE.test(line)) {
      const rest = line.replace(CAPTION_LINE_RE, "").trim();
      if (rest) captionLines.push(rest);
      continue;
    }
    const cleanedLine = line.replace(BULLET_RE, "").trim();
    const stripped = cleanedLine.replace(TAG_PREFIX_RE, "").trim();
    if (!stripped) continue;
    const parts = stripped.split(TAG_SPLIT_RE).map(cleanTag).filter(Boolean);
    if (parts.length) tagCandidates.push(...parts);
  }
  tags = dedupeTags(tagCandidates);
  caption = captionLines.join(" ").replace(/\s+/g, " ").trim();
  if (!tags.length && !caption) {
    // 最后兜底：整段文本去前缀后作为 caption，避免完全丢失信息
    const fallback = text.replace(TAG_PREFIX_RE, "").replace(/\s+/g, " ").trim();
    if (fallback) caption = fallback;
    warnings.push("未能从模型输出中提取标签");
  }
  return { tags, caption, warnings };
}

/** 标签规范化：清洗、去重（可选）、转小写（可选）、截断前 maxTags。 */
function normalizeTags(tags, { dedupe = true, lowercase = false, maxTags = 0 } = {}) {
  let out = Array.isArray(tags) ? tags.map(cleanTag).filter(Boolean) : [];
  if (lowercase) out = out.map((t) => t.toLowerCase());
  out = dedupe ? dedupeTags(out) : out;
  if (maxTags && maxTags > 0) out = out.slice(0, maxTags);
  return out;
}

/** 将引号外的英文分号 ; 统一替换为英文逗号 ,（保留引号内 OCR 原文）。 */
function normalizeSeparatorsOutsideQuotes(text) {
  const str = String(text == null ? "" : text);
  if (!str.includes(";")) return str;
  return str
    .split(/("[^"]*")/)
    .map((part, idx) =>
      idx % 2 === 1
        ? part
        : part
            .replace(/[ \t]*;[ \t]*(?=\S)/g, ", ")
            .replace(/[ \t]*;/g, ",")
    )
    .join("");
}

/**
 * 按输出配置格式化模型结果 → 文本（不含末尾换行）。
 * 空结果抛 TaggerError：code=EMPTY_TAGS。
 */
function formatOutput({ tags = [], caption = "", output = {}, structuredRaw = "" } = {}) {
  const out = output || {};
  const mode = out.mode || "tags";
  const separator = typeof out.separator === "string" ? out.separator : ", ";
  const prefix = typeof out.prefix === "string" ? out.prefix : "";
  const suffix = typeof out.suffix === "string" ? out.suffix : "";
  const list = Array.isArray(tags) ? tags : [];
  const normalizedCaption = normalizeSeparatorsOutsideQuotes(caption);

  let body;
  if (mode === "json") {
    return JSON.stringify({ tags: list, caption: caption || "" }, null, 2);
  }

  if (mode === "caption") {
    body = (normalizedCaption || "").trim() || list.join(" ");
  } else if (mode === "tags_caption") {
    const tagsLine = list.join(separator);
    const cap = (normalizedCaption || "").trim();
    body = tagsLine && cap ? tagsLine + "\n" + cap : tagsLine || cap;
  } else if (mode === "custom") {
    const template = out.customTemplate || "{tags}";
    body = template
      .replace(/\{tags\}/g, list.join(separator))
      .replace(/\{caption\}/g, normalizedCaption || "")
      .replace(/\{raw\}/g, structuredRaw || "");
  } else {
    // tags（默认）
    body = list.length ? list.join(separator) : (normalizedCaption || "").trim();
  }

  body = String(body == null ? "" : body).trim();
  if (!body) {
    throw new TaggerError("模型未返回有效标签", {
      code: "EMPTY_TAGS",
      hint: "可以调整提示词、提高 max_tokens，或改用其它视觉模型重试。",
    });
  }
  if (prefix) body = prefix + separator + body;
  if (suffix) body = body + separator + suffix;
  return body;
}

/** 构造 OpenAI 多模态 messages（image 在 text 之后）。 */
function buildMessages({ systemPrompt = "", userPrompt = "", imageDataUrl = "" } = {}) {
  return [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: userPrompt },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    },
  ];
}

module.exports = {
  parseModelOutput,
  normalizeTags,
  formatOutput,
  buildMessages,
  stripThinkBlocks,
  stripFences,
  tryParseJsonObject,
  normalizeSeparatorsOutsideQuotes,
  cleanTag,
  dedupeTags,
  previewText,
};
