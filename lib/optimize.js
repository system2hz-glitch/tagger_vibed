"use strict";

/**
 * 标签优化模式（Tag Optimize）的纯逻辑与文件读取。
 *
 * 三步流水线：
 *   1. generate：VLM 看图生成自然语言提示词
 *   2. compare ：将提示词与已有同名 .txt 对比（文本模型调用）
 *   3. merge   ：VLM 结合图片 + 提示词 + 已有 txt + 对比结果生成最终标签
 */

const fsp = require("fs").promises;
const { TaggerError } = require("./errors");
const { DEFAULTS } = require("./config");
const tagUtils = require("./tags");

const STAGES = [
  { key: "generate", n: 1, label: "生成提示词" },
  { key: "compare", n: 2, label: "对比已有 txt" },
  { key: "merge", n: 3, label: "融合生成标签" },
];

const STAGE_BY_KEY = STAGES.reduce((acc, stage) => {
  acc[stage.key] = stage;
  return acc;
}, {});

/** 步骤 2 的结构化输出 schema（与 SPEC 15.3 一致）。 */
const COMPARE_SCHEMA = {
  type: "object",
  properties: {
    generatedTags: { type: "array", items: { type: "string" } },
    keepTags: { type: "array", items: { type: "string" } },
    missingTags: { type: "array", items: { type: "string" } },
    conflictTags: { type: "array", items: { type: "string" } },
    analysis: { type: "string" },
  },
  required: ["generatedTags", "keepTags", "missingTags", "conflictTags", "analysis"],
  additionalProperties: false,
};

const PLACEHOLDER_RE = /\{(generated_prompt|existing_text|existing_tags|comparison)\}/g;
const TAG_SPLIT_RE = /[,，、;；\n]/;
const BULLET_RE = /^\s*(?:[-*•·+]|\d+\s*[.)、])\s*/;
const TAG_LINE_PREFIX_RE =
  /^\s*(?:tags?|标签|关键词|keywords?|prompt|提示词|caption|description|描述)\s*[:：]\s*/i;
const PROMPT_PREFIX_RE = /^\s*(?:positive\s+prompt|prompt|提示词)\s*[:：]\s*/i;

function formatTagList(tags) {
  const list = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [];
  return list.length ? list.join(", ") : "（无）";
}

/**
 * 填充步骤 2/3 的用户提示词占位符。
 * 若模板中没有任何占位符，则把完整上下文附在末尾（自定义提示词仍然可用）。
 */
function fillTemplate(template, vars = {}, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const appendContext = opts.appendContext !== false;
  const values = {
    generated_prompt: String(vars.generatedPrompt == null ? "" : vars.generatedPrompt).trim(),
    existing_text: String(vars.existingText == null ? "" : vars.existingText).trim(),
    existing_tags: formatTagList(vars.existingTags),
    comparison: String(vars.comparison == null ? "" : vars.comparison).trim(),
  };
  const templateText = String(template == null ? "" : template);
  let matched = false;
  let out = templateText.replace(PLACEHOLDER_RE, (_, key) => {
    matched = true;
    return values[key];
  });
  if (!matched && appendContext) {
    const context = [
      "【模型生成的提示词】",
      values.generated_prompt || "（无）",
      "",
      "【已有 txt 原始内容】",
      values.existing_text || "（无）",
      "",
      "【已有标签（解析后）】",
      values.existing_tags,
      "",
      "【对比分析结果】",
      values.comparison || "（无）",
    ].join("\n");
    out = out.trim() + "\n\n" + context;
  }
  return out;
}

function resolvePrompt(optimize, key) {
  const defaults = (DEFAULTS.optimize && DEFAULTS.optimize[key]) || {};
  const pair = optimize && typeof optimize === "object" && optimize[key] && typeof optimize[key] === "object"
    ? optimize[key]
    : {};
  const systemPrompt =
    typeof pair.systemPrompt === "string" && pair.systemPrompt.trim()
      ? pair.systemPrompt
      : defaults.systemPrompt || "";
  const userPrompt =
    typeof pair.userPrompt === "string" && pair.userPrompt.trim()
      ? pair.userPrompt
      : defaults.userPrompt || "";
  return { systemPrompt, userPrompt };
}

function buildVisionMessages(systemPrompt, userText, imageDataUrl) {
  const content = [{ type: "text", text: String(userText == null ? "" : userText) }];
  if (imageDataUrl) {
    content.push({ type: "image_url", image_url: { url: imageDataUrl } });
  }
  return [
    { role: "system", content: String(systemPrompt == null ? "" : systemPrompt) },
    { role: "user", content },
  ];
}

/** 步骤 1：模型看图生成提示词（带图，不套用占位符填充）。 */
function buildGenerateMessages({ optimize, imageDataUrl } = {}) {
  const prompt = resolvePrompt(optimize, "promptGen");
  const text = fillTemplate(prompt.userPrompt, {}, { appendContext: false }).trim();
  return buildVisionMessages(prompt.systemPrompt, text, imageDataUrl);
}

/** 步骤 2：提示词与已有 txt 对比（纯文本，不带图）。 */
function buildCompareMessages({
  optimize,
  generatedPrompt = "",
  existingText = "",
  existingTags = [],
} = {}) {
  const prompt = resolvePrompt(optimize, "compare");
  const text = fillTemplate(prompt.userPrompt, {
    generatedPrompt,
    existingText,
    existingTags,
    comparison: "",
  });
  return [
    { role: "system", content: prompt.systemPrompt },
    { role: "user", content: text },
  ];
}

/** 步骤 3：结合图片、提示词、已有 txt、对比结果生成最终标签（带图）。 */
function buildMergeMessages({
  optimize,
  generatedPrompt = "",
  existingText = "",
  existingTags = [],
  comparison = "",
  imageDataUrl = "",
} = {}) {
  const prompt = resolvePrompt(optimize, "merge");
  const text = fillTemplate(prompt.userPrompt, {
    generatedPrompt,
    existingText,
    existingTags,
    comparison,
  });
  return buildVisionMessages(prompt.systemPrompt, text, imageDataUrl);
}

/** 读取已有同名 txt；保留完整原文用于备份，按 maxChars 截断送入模型的部分。 */
async function readExistingText(txtPath, maxChars = DEFAULTS.optimize.maxExistingChars) {
  const parsedLimit = Number(maxChars);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.floor(parsedLimit)
    : DEFAULTS.optimize.maxExistingChars;
  let raw;
  try {
    raw = await fsp.readFile(txtPath, "utf8");
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return {
        exists: false,
        text: "",
        fullText: "",
        rawLength: 0,
        truncated: false,
        empty: true,
      };
    }
    throw new TaggerError(`读取已有 txt 失败：${(err && err.message) || err}`, {
      code: "EXISTING_READ_FAILED",
      hint: "请检查文件权限，或确认文件没有被其它程序占用。",
      cause: err,
    });
  }
  const fullText = raw;
  const clean = raw.replace(/^\uFEFF/, "");
  const truncated = clean.length > limit;
  return {
    exists: true,
    text: truncated ? clean.slice(0, limit) : clean,
    fullText,
    rawLength: clean.length,
    truncated,
    empty: clean.trim() === "",
  };
}

function splitTagValue(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(TAG_SPLIT_RE);
  return [];
}

function cleanTagList(values) {
  const list = Array.isArray(values) ? values : [values];
  return tagUtils.dedupeTags(list.map((item) => tagUtils.cleanTag(item)).filter(Boolean), {
    maxTagLength: 300,
  });
}

/**
 * 从已有 txt 中解析标签。
 * 支持 JSON（tags/caption/prompt）、逗号/顿号/分号/换行分隔、bullet 与常见前缀。
 */
function extractExistingTags(raw) {
  const source = String(raw == null ? "" : raw).replace(/^\uFEFF/, "").trim();
  if (!source) return [];
  const text = tagUtils.stripFences(source);

  const obj = tagUtils.tryParseJsonObject(text);
  if (obj) {
    let values = splitTagValue(obj.tags);
    if (!values.length) values = splitTagValue(obj.caption);
    if (!values.length) values = splitTagValue(obj.prompt);
    if (!values.length) values = splitTagValue(obj.text);
    const cleaned = cleanTagList(values);
    if (cleaned.length) return cleaned;
  }

  const candidates = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(BULLET_RE, "").trim();
    line = line.replace(TAG_LINE_PREFIX_RE, "").trim();
    if (!line) continue;
    for (const part of line.split(/[,，、;；]/)) {
      const cleaned = tagUtils.cleanTag(part);
      if (cleaned) candidates.push(cleaned);
    }
  }
  return tagUtils.dedupeTags(candidates, { maxTagLength: 300 });
}

function normalizeCompareArray(value) {
  const list = splitTagValue(value);
  return tagUtils.dedupeTags(list.map((item) => tagUtils.cleanTag(item)).filter(Boolean));
}

function pickField(obj, keys) {
  for (const key of keys) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

/**
 * 解析步骤 2 的对比结果。
 * 兼容 JSON / 代码围栏 JSON / snake_case 字段；解析失败时回退为原文（parsed:false）。
 */
function parseComparison(raw) {
  const rawText = String(raw == null ? "" : raw).trim();
  const text = tagUtils.stripFences(rawText);
  const obj = tagUtils.tryParseJsonObject(text);
  if (obj) {
    const generatedRaw = pickField(obj, ["generatedTags", "generated_tags", "newTags", "new_tags", "imageTags", "image_tags", "tags"]);
    const keepRaw = pickField(obj, ["keepTags", "keep_tags", "keptTags", "kept_tags", "keep"]);
    const missingRaw = pickField(obj, ["missingTags", "missing_tags", "missing", "addTags", "add_tags"]);
    const conflictRaw = pickField(obj, ["conflictTags", "conflict_tags", "conflicts", "removeTags", "remove_tags"]);
    const analysisRaw = pickField(obj, ["analysis", "summary", "comment", "notes", "explanation"]);
    const hasAny =
      generatedRaw !== undefined ||
      keepRaw !== undefined ||
      missingRaw !== undefined ||
      conflictRaw !== undefined ||
      analysisRaw !== undefined;
    if (hasAny) {
      const analysis = typeof analysisRaw === "string"
        ? analysisRaw.trim()
        : analysisRaw == null
          ? ""
          : JSON.stringify(analysisRaw);
      return {
        parsed: true,
        comparison: {
          generatedTags: normalizeCompareArray(generatedRaw),
          keepTags: normalizeCompareArray(keepRaw),
          missingTags: normalizeCompareArray(missingRaw),
          conflictTags: normalizeCompareArray(conflictRaw),
          analysis,
          parsed: true,
        },
      };
    }
  }
  return {
    parsed: false,
    comparison: {
      generatedTags: [],
      keepTags: [],
      missingTags: [],
      conflictTags: [],
      analysis: rawText,
      parsed: false,
    },
  };
}

function diffKey(tag) {
  return String(tag == null ? "" : tag).trim().toLowerCase().replace(/\s+/g, "_");
}

/** 计算最终标签相对已有标签的变化（大小写不敏感；空格/下划线视为等价）。 */
function computeTagDiff(existingTags, finalTags) {
  const existing = Array.isArray(existingTags) ? existingTags : [];
  const finalList = Array.isArray(finalTags) ? finalTags : [];
  const existingKeys = new Set(existing.map(diffKey).filter(Boolean));
  const finalKeys = new Set(finalList.map(diffKey).filter(Boolean));
  const added = [];
  const kept = [];
  const removed = [];
  const seenAdded = new Set();
  const seenKept = new Set();
  const seenRemoved = new Set();

  for (const tag of finalList) {
    const key = diffKey(tag);
    if (!key) continue;
    if (existingKeys.has(key)) {
      if (!seenKept.has(key)) {
        seenKept.add(key);
        kept.push(tag);
      }
    } else if (!seenAdded.has(key)) {
      seenAdded.add(key);
      added.push(tag);
    }
  }
  for (const tag of existing) {
    const key = diffKey(tag);
    if (!key) continue;
    if (!finalKeys.has(key) && !seenRemoved.has(key)) {
      seenRemoved.add(key);
      removed.push(tag);
    }
  }
  return { added, kept, removed };
}

/** 清理步骤 1 的模型输出：去代码围栏、常见前缀与首尾空白。 */
function cleanGeneratedPrompt(raw) {
  let text = tagUtils.stripFences(String(raw == null ? "" : raw));
  text = text.replace(PROMPT_PREFIX_RE, "").trim();
  return text;
}

module.exports = {
  STAGES,
  STAGE_BY_KEY,
  COMPARE_SCHEMA,
  fillTemplate,
  buildGenerateMessages,
  buildCompareMessages,
  buildMergeMessages,
  readExistingText,
  extractExistingTags,
  parseComparison,
  computeTagDiff,
  cleanGeneratedPrompt,
  formatTagList,
};
