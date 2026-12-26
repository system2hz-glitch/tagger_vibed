"use strict";

/**
 * 锁定 tag 功能（覆盖模式拓展）。
 *
 * 在基础打标模式的 overwrite 模式下，先让模型从已有 .txt 中逐字识别
 * 人数词与角色名（含形态/位置短语），经原文校验后锁定在输出开头，
 * 避免覆盖重打时把角色名和人数弄丢或转小写。
 */

const tagUtils = require("./tags");

/** 步骤：提取锁定 tag 的 JSON Schema（与 lmstudio.chat 兼容）。 */
const LOCK_TAGS_SCHEMA = {
  type: "object",
  properties: {
    lockedTags: { type: "array", items: { type: "string" } },
  },
  required: ["lockedTags"],
  additionalProperties: false,
};

const LOCK_SYSTEM_PROMPT =
  "You are a precise dataset tag extractor. Extract ONLY character count tags and character name/form/position phrases verbatim from the existing text. Output ONLY valid JSON matching the required schema, without explanations or markdown fences.";

const LOCK_USER_PROMPT =
  "请从下面的「原 txt 文本」中，逐字原样找出属于以下两类的 tag/短语，用于锁定并防止覆盖重打时丢失：\n" +
  "1. 人数或群体数量词：例如 1girl、2girls、3girls、1boy、2boys、solo、multiple_girls、1other 等。\n" +
  "2. 角色名、角色形态、作品/角色专有名词，以及紧跟在角色名后的位置/站位短语：例如 Akari-Hoshizaki、Rio-Takase-school-form、Akari_Hoshizaki、Rio_Takase_school_form、Akari-Hoshizaki at the left、Rio-Takase-battle-form at the right、Setsuna-Sumeragi standing behind the girl 等。\n\n" +
  "严格要求：\n" +
  "- 必须逐字复制原文中的片段，不要修改大小写、下划线、连字符、拼写或词序，也不要编造原文中没有的词。\n" +
  "- 若某个角色名后紧跟着位置短语（如 \"at the left\"、\"at the middle\"、\"at the right\"、\"at behind ...\"），请把整个短语原样作为一个元素返回，不要拆开。\n" +
  "- 不要提取普通外貌/服装/动作/神态/背景/画风描述词或整段描述句子（如 Two girls standing...、blue_eyes、smiling、school_uniform 等）。\n" +
  "- 按它们在原文中出现的先后顺序返回。\n" +
  "- 如果原文中不包含任何人数或角色名/形态词，请返回 {\"lockedTags\":[]}。\n\n" +
  "只输出如下格式的 JSON 对象，不要 markdown 代码块或额外解释：\n" +
  "{\"lockedTags\":[\"...\"]}\n\n" +
  "【原 txt 文本】\n" +
  "{existing_text}";

const NULLISH_TAG_RE = /^(?:none|null|n\/a|nil|无|（无）|暂无|-)$/i;
const COUNT_HEAD_RE = /^\s*(?:\d+\+?\s*(?:girls?|boys?|others?|people|persons?)|solo|multiple[_\s](?:girls?|boys?))\s*(?:[,，;；\n]|$)/i;
const CHAR_LIKE_HEAD_RE = /^\s*(?:[A-Z][a-z]+(?:[_-][A-Z][a-z]+)+(?:[_-][A-Za-z0-9]+)*)\s*(?:at\s+the\s+(?:left|right|middle|center|front|back)\b|\s*[,，;；\n]|$)/;
const LOCK_KEY_NORM_RE = /[\s_-]+/g;

function buildLockMessages({ existingText = "" } = {}) {
  const clean = String(existingText == null ? "" : existingText).replace(/^\uFEFF/, "").trim();
  const userText = LOCK_USER_PROMPT.replace("{existing_text}", () => clean);
  return [
    { role: "system", content: LOCK_SYSTEM_PROMPT },
    { role: "user", content: userText },
  ];
}

function cleanCandidate(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  s = s.replace(/^["'`“”‘’]+/, "").replace(/["'`“”‘’]+$/, "").trim();
  s = s.replace(/[,，;；。]+$/g, "").trim();
  s = s.replace(/\s+/g, " ");
  if (!s || NULLISH_TAG_RE.test(s)) return "";
  return s;
}

function pickLockedField(obj) {
  if (!obj || typeof obj !== "object") return undefined;
  const keys = ["lockedTags", "locked_tags", "locked", "tags", "keepTags", "keep_tags"];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

/**
 * 解析模型返回的锁定 tag 列表。
 * 返回 { parsed, tags }：parsed=false 表示模型返回格式完全无法识别。
 */
function parseLockedTags(raw) {
  const stripped = tagUtils.stripFences(String(raw == null ? "" : raw));
  if (!stripped) return { parsed: false, tags: [] };

  const obj = tagUtils.tryParseJsonObject(stripped);
  if (obj) {
    const field = pickLockedField(obj);
    if (field === undefined) return { parsed: false, tags: [] };
    if (Array.isArray(field)) {
      return {
        parsed: true,
        tags: field.map((item) => cleanCandidate(typeof item === "string" ? item : "")).filter(Boolean),
      };
    }
    if (typeof field === "string") {
      const text = field.trim();
      if (!text || NULLISH_TAG_RE.test(text)) return { parsed: true, tags: [] };
      return {
        parsed: true,
        tags: text.split(/[,，;；\n]/).map(cleanCandidate).filter(Boolean),
      };
    }
    return { parsed: false, tags: [] };
  }

  // 允许纯文本兜底（例如模型不支持 JSON Schema 时回退）
  const trimmed = stripped.trim();
  if (/^\[\s*\]$/.test(trimmed) || NULLISH_TAG_RE.test(trimmed)) {
    return { parsed: true, tags: [] };
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return {
          parsed: true,
          tags: arr.map((item) => cleanCandidate(typeof item === "string" ? item : "")).filter(Boolean),
        };
      }
    } catch (_) {
      /* 继续按普通文本判断 */
    }
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•·+]|\d+\s*[.)、])\s*/, "").trim())
    .map((line) => line.replace(/^\s*(?:locked\s*tags?|锁定(?:的)?(?:tag|标签)|tags?|标签)\s*[:：]\s*/i, "").trim())
    .filter(Boolean);
  if (!lines.length) return { parsed: false, tags: [] };
  if (lines.length === 1 && NULLISH_TAG_RE.test(lines[0])) {
    return { parsed: true, tags: [] };
  }
  const parts = [];
  for (const line of lines) {
    for (const part of line.split(/[,，;；]/)) {
      const cleaned = cleanCandidate(part);
      if (cleaned) parts.push(cleaned);
    }
  }
  return { parsed: parts.length > 0, tags: parts };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordBoundaryOk(text, start, end) {
  const before = start > 0 ? text[start - 1] : "";
  const after = end < text.length ? text[end] : "";
  const wordChar = /[A-Za-z0-9_-]/;
  if (before && wordChar.test(before) && wordChar.test(text[start])) return false;
  if (after && wordChar.test(after) && wordChar.test(text[end - 1])) return false;
  return true;
}

/** 在原文中寻找候选词的真实区间，优先完全匹配，其次大小写不敏感。 */
function findSpan(source, candidate) {
  const cand = cleanCandidate(candidate);
  if (!cand || !source) return null;

  let from = 0;
  while (from <= source.length - cand.length) {
    const idx = source.indexOf(cand, from);
    if (idx === -1) break;
    const end = idx + cand.length;
    if (isWordBoundaryOk(source, idx, end)) {
      return { start: idx, end, text: source.slice(idx, end) };
    }
    from = idx + 1;
  }

  // 允许空白数量差异和大小写差异，但返回原文真实切片（保持原文大小写与格式）
  const pattern = cand
    .split(/\s+/)
    .map(escapeRegExp)
    .join("\\s+");
  let re;
  try {
    re = new RegExp(pattern, "gi");
  } catch (_) {
    return null;
  }
  let match;
  while ((match = re.exec(source)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isWordBoundaryOk(source, start, end)) {
      return { start, end, text: source.slice(start, end) };
    }
    if (match[0].length === 0) re.lastIndex++;
  }
  return null;
}

/**
 * 对模型抽取的候选词做原文校验、幻觉过滤、区间去重叠和原顺序排序。
 * @returns {{ lockedTags: string[], rejected: string[] }}
 */
function verifyLockedTags(candidates, existingText) {
  const source = String(existingText == null ? "" : existingText).replace(/^\uFEFF/, "");
  const list = Array.isArray(candidates) ? candidates : [];
  const rejected = [];
  const found = [];

  for (const raw of list) {
    const cleaned = cleanCandidate(typeof raw === "string" ? raw : "");
    if (!cleaned) continue;
    const span = findSpan(source, cleaned);
    if (!span) {
      rejected.push(cleaned);
      continue;
    }
    found.push(span);
  }

  // 先长后短去重叠（避免同时保留 "Akari_Hoshizaki at the left" 和被其包含的碎片）
  found.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const keptSpans = [];
  for (const span of found) {
    const overlaps = keptSpans.some((other) => span.start >= other.start && span.end <= other.end);
    if (!overlaps) keptSpans.push(span);
  }

  // 按原文首次出现顺序排序并大小写不敏感去重
  keptSpans.sort((a, b) => a.start - b.start);
  const seen = new Set();
  const lockedTags = [];
  for (const span of keptSpans) {
    const key = span.text.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    lockedTags.push(span.text);
  }

  return { lockedTags, rejected };
}

/**
 * 安全护栏：原文本开头明显有人数词或角色名格式，但最终锁定列表为空时返回 true。
 * 此时宁可中止单图覆盖并报错，也不要把原角色名静默覆盖掉。
 */
function hasSuspiciousEmptyLock(existingText, lockedTags) {
  if (Array.isArray(lockedTags) && lockedTags.length > 0) return false;
  const source = String(existingText == null ? "" : existingText).replace(/^\uFEFF/, "");
  if (!source.trim()) return false;
  return COUNT_HEAD_RE.test(source) || CHAR_LIKE_HEAD_RE.test(source);
}

function normTagKey(tag) {
  return String(tag == null ? "" : tag).trim().toLowerCase().replace(LOCK_KEY_NORM_RE, "_");
}

function mergeTagLists(lockedTags, newTags) {
  const locked = Array.isArray(lockedTags) ? lockedTags : [];
  const next = Array.isArray(newTags) ? newTags : [];
  const seen = new Set();
  const out = [];
  for (const tag of locked) {
    const key = normTagKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  for (const tag of next) {
    const key = normTagKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * 将锁定的 tag 合并回最终输出，保证锁定 tag 位于开头、原样大小写、不被 maxTags 截断。
 * @returns {{ text: string, tags: string[] }}
 */
function mergeLockedWithOutput({
  lockedTags = [],
  formattedText = "",
  tagsList = [],
  caption = "",
  output = {},
  structuredRaw = "",
} = {}) {
  const locked = Array.isArray(lockedTags) ? lockedTags.filter(Boolean) : [];
  if (!locked.length) {
    return { text: formattedText, tags: Array.isArray(tagsList) ? tagsList.slice() : [] };
  }
  const out = output || {};
  const mode = out.mode || "tags";
  const sep = typeof out.separator === "string" && out.separator.length ? out.separator : ", ";
  const prefix = typeof out.prefix === "string" ? out.prefix : "";
  const suffix = typeof out.suffix === "string" ? out.suffix : "";
  const mergedTags = mergeTagLists(locked, tagsList);

  if (mode === "json") {
    const jsonText = JSON.stringify({ tags: mergedTags, caption: caption || "" }, null, 2);
    return { text: jsonText, tags: mergedTags };
  }

  let body;
  if (mode === "caption") {
    const cap = String(formattedText || caption || "").trim();
    const lockPrefix = locked.join(sep);
    if (!cap) body = lockPrefix;
    else body = lockPrefix + sep + cap;
    return { text: body, tags: mergedTags };
  }

  if (mode === "tags_caption") {
    const tagsLine = mergedTags.join(sep);
    const cap = String(caption || "").trim();
    body = tagsLine && cap ? tagsLine + "\n" + cap : tagsLine || cap;
  } else if (mode === "custom") {
    const template = out.customTemplate || "{tags}";
    if (/\{tags\}/.test(template)) {
      body = template
        .replace(/\{tags\}/g, mergedTags.join(sep))
        .replace(/\{caption\}/g, caption || "")
        .replace(/\{raw\}/g, structuredRaw || "");
    } else {
      const rendered = template
        .replace(/\{caption\}/g, caption || "")
        .replace(/\{raw\}/g, structuredRaw || "")
        .trim();
      body = rendered ? locked.join(sep) + sep + rendered : locked.join(sep);
    }
  } else {
    // tags（默认）
    body = mergedTags.join(sep);
  }

  body = String(body == null ? "" : body).trim();
  if (prefix) body = prefix + sep + body;
  if (suffix) body = body + sep + suffix;
  return { text: body, tags: mergedTags };
}

module.exports = {
  LOCK_TAGS_SCHEMA,
  LOCK_SYSTEM_PROMPT,
  LOCK_USER_PROMPT,
  buildLockMessages,
  parseLockedTags,
  verifyLockedTags,
  hasSuspiciousEmptyLock,
  mergeLockedWithOutput,
  mergeTagLists,
};
