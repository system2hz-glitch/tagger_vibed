"use strict";

const path = require("path");
const util = require("./util");
const { normalizeBaseUrl } = require("./lmstudio");

const ALLOWED_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"];
const OUTPUT_MODES = ["tags", "caption", "tags_caption", "json", "custom"];
const IF_EXISTS_MODES = ["skip", "overwrite"];

const TAG_SYSTEM_PROMPT =
  "You are a precise image tagger for AI art training datasets. Output ONLY the requested format, without explanations or markdown fences.";

const TAG_USER_PROMPT =
  "Analyze this image. Output 15-30 comma-separated English tags describing: subject/character, hair, eyes, expression, clothing, pose, background/scene, art style, quality. Tags must be lowercase English words; use underscores for multi-word tags (danbooru-style). Output only the comma-separated tags.";

/* ------------------------- 标签优化模式默认提示词 ------------------------- */

const OPTIMIZE_GEN_SYSTEM_PROMPT =
  "You are an expert AI image prompt writer and visual analyst. Describe only what is visible in the image. Output ONLY the prompt text, without explanations, markdown fences, or extra commentary.";

const OPTIMIZE_GEN_USER_PROMPT =
  "请仔细观察这张图片，并用英文写一段可直接用于 AI 文生图的详细提示词（prompt）。\n" +
  "要求：\n" +
  "1. 只描写图片中确实可见的内容，不确定或未出现的内容不要写。\n" +
  "2. 使用通俗易懂的常见英文词汇，避免空泛的形容词和主观评价。\n" +
  "3. 尽量覆盖：画面主体与人物数量、角色外貌（发型/发色/瞳色/体型等）、服装与配饰、动作姿势与神态、手持或携带的物件、背景环境与特效/文字、画面风格与构图；若为多人，写清位置关系与互动动作；若包含成人内容，如实描写。\n" +
  "4. 输出一段连贯的英文自然语言提示词，不要标题、列表、编号或解释。\n" +
  "Output only the English prompt.";

const OPTIMIZE_COMPARE_SYSTEM_PROMPT =
  "You are a meticulous dataset tag reviewer. Compare a generated image prompt with existing tags. Output ONLY valid JSON matching the required format, without markdown fences or explanations.";

const OPTIMIZE_COMPARE_USER_PROMPT =
  "下面给出同一张图片的「模型生成的提示词」和「已有 txt 标签」。请逐项对比两者，找出已有标签中应保留、应新增、应删除或修正的内容，供后续融合标签使用。\n\n" +
  "模型生成的提示词：\n{generated_prompt}\n\n" +
  "已有 txt 原始内容：\n{existing_text}\n\n" +
  "已有标签（解析后）：\n{existing_tags}\n\n" +
  "对比要求：\n" +
  "- generatedTags：从提示词中提炼出的、画面中确实存在的英文标签（小写，多词用下划线）。\n" +
  "- keepTags：已有标签中与提示词/图片一致、应当保留的标签。\n" +
  "- missingTags：提示词中有、但已有标签缺失、建议新增的标签。\n" +
  "- conflictTags：已有标签中与提示词矛盾、重复、含义空泛或明显错误的标签，建议删除或修正。\n" +
  "- analysis：用中文简要说明对比结论与融合时需要注意的细节（如多人位置、成人内容、文字/特效、物件）。\n\n" +
  "只输出如下格式的 JSON 对象，不要 markdown 代码块或额外解释：\n" +
  '{"generatedTags":["..."],"keepTags":["..."],"missingTags":["..."],"conflictTags":["..."],"analysis":"..."}';

const OPTIMIZE_MERGE_SYSTEM_PROMPT =
  "You are a meticulous image tagger for AI art training datasets. Merge a generated image prompt and existing tags into a complete, accurate tag list. Output ONLY the requested format, without explanations or markdown fences.";

const OPTIMIZE_MERGE_USER_PROMPT =
  "请为这张图片生成最终优化后的标签（tag）。你需要综合以下信息：\n\n" +
  "A. 模型根据图片生成的提示词：\n{generated_prompt}\n\n" +
  "B. 已有 txt 原始内容：\n{existing_text}\n\n" +
  "C. 已有标签（解析后）：\n{existing_tags}\n\n" +
  "D. 对比分析结果：\n{comparison}\n\n" +
  "融合要求：\n" +
  "1. 以图片真实内容为准，保留已有标签中正确、具体、有效的标签；不要因为已有标签存在就盲目保留。\n" +
  "2. 把提示词中有、但已有标签缺失的细节补成标签；删除与图片/提示词矛盾、重复或空泛的标签。\n" +
  "3. 合并同义标签；标签使用简洁的英文小写形式，多词用下划线连接（danbooru 风格），避免长句。\n" +
  "4. 覆盖主体/角色、外貌、服装、动作神态、物件、背景/特效/文字、风格/构图，以及实际出现的成人内容；多人时体现位置关系与互动。\n" +
  "5. 只输出最终标签；使用 JSON 时格式为 {\"tags\":[\"...\"],\"caption\":\"...\"}，否则输出逗号分隔的标签列表。不要解释、不要 markdown 代码块。";

const PROMPT_PRESETS = [
  {
    id: "tags",
    name: "通用标签（danbooru 风格）",
    systemPrompt: TAG_SYSTEM_PROMPT,
    userPrompt: TAG_USER_PROMPT,
  },
  {
    id: "general",
    name: "通用图文标签",
    systemPrompt: TAG_SYSTEM_PROMPT,
    userPrompt:
      "Look at the image and produce 10-20 English tags covering the main subject, setting, colors, objects, mood and style. Use lowercase words; join multi-word tags with underscores. Output only the comma-separated tags.",
  },
  {
    id: "anime",
    name: "动漫角色",
    systemPrompt: TAG_SYSTEM_PROMPT,
    userPrompt:
      "Analyze this anime-style illustration. Output 15-30 comma-separated danbooru-style tags describing: character count, hair color/style, eye color, expression, clothing and accessories, pose, background/scene, art style and quality. Use lowercase words with underscores for multi-word tags. Output only the tags.",
  },
  {
    id: "photo",
    name: "摄影场景",
    systemPrompt: TAG_SYSTEM_PROMPT,
    userPrompt:
      "Analyze this photograph. Output 10-20 comma-separated English tags describing: subject, scene/location, time of day, lighting, camera angle and composition, colors, mood. Use lowercase words with underscores for multi-word tags. Output only the tags.",
  },
  {
    id: "caption",
    name: "自然语言描述",
    systemPrompt:
      "You are a concise image captioner for training data. Output ONLY the caption, without explanations or markdown fences.",
    userPrompt:
      "Write a detailed English caption (1-3 sentences) describing this image: subject, appearance, action/pose, environment, style and overall mood. Output only the caption.",
  },
];

function presetById(id) {
  return PROMPT_PRESETS.find((p) => p.id === id) || PROMPT_PRESETS[0];
}

/** 默认配置的深拷贝。 */
function defaultConfig() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

const DEFAULTS = {
  lmstudio: { baseUrl: "http://127.0.0.1:1234", apiKey: "" },
  model: "",
  prompt: {
    preset: "tags",
    systemPrompt: TAG_SYSTEM_PROMPT,
    userPrompt: TAG_USER_PROMPT,
  },
  output: {
    mode: "tags",
    separator: ", ",
    prefix: "",
    suffix: "",
    customTemplate: "{tags}",
    maxTags: 0,
    dedupe: true,
    lowercase: false,
  },
  optimize: {
    onlyExisting: false,
    backupOriginal: true,
    lockTags: false,
    maxExistingChars: 12000,
    promptGen: {
      systemPrompt: OPTIMIZE_GEN_SYSTEM_PROMPT,
      userPrompt: OPTIMIZE_GEN_USER_PROMPT,
    },
    compare: {
      systemPrompt: OPTIMIZE_COMPARE_SYSTEM_PROMPT,
      userPrompt: OPTIMIZE_COMPARE_USER_PROMPT,
    },
    merge: {
      systemPrompt: OPTIMIZE_MERGE_SYSTEM_PROMPT,
      userPrompt: OPTIMIZE_MERGE_USER_PROMPT,
    },
    output: {
      separator: ", ",
      prefix: "",
      suffix: "",
      maxTags: 0,
      dedupe: true,
      lowercase: false,
    },
  },
  run: {
    recursive: true,
    extensions: ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
    ifExists: "skip",
    lockTags: false,
    lockTagsBackup: true,
    limit: 0,
    concurrency: 1,
    retries: 2,
    timeoutSec: 180,
    temperature: 0.2,
    maxTokens: 512,
    maxFileMB: 25,
    structured: false,
    resize: { enabled: true, maxSide: 1280, quality: 85 },
  },
  ui: { lastFolder: "", port: 7862, openBrowser: true },
};

function normalizeExtensions(list) {
  if (!Array.isArray(list)) return DEFAULTS.run.extensions.slice();
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const ext = item.trim().toLowerCase().replace(/^\./, "");
    if (!ext || !ALLOWED_EXTENSIONS.includes(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  return out.length ? out : DEFAULTS.run.extensions.slice();
}

function normalizeResize(resize) {
  const src = resize && typeof resize === "object" ? resize : {};
  return {
    enabled: util.bool(src.enabled, DEFAULTS.run.resize.enabled),
    maxSide: util.clampInt(src.maxSide, 128, 4096, DEFAULTS.run.resize.maxSide),
    quality: util.clampInt(src.quality, 40, 100, DEFAULTS.run.resize.quality),
  };
}

function normalizePromptPair(pair, defaults) {
  const src = pair && typeof pair === "object" ? pair : {};
  return {
    systemPrompt: util.str(src.systemPrompt, defaults.systemPrompt),
    userPrompt: util.str(src.userPrompt, defaults.userPrompt),
  };
}

/** 规范化 optimize 配置（未知字段忽略；数量/枚举回退默认）。 */
function normalizeOptimize(optimize) {
  const src = optimize && typeof optimize === "object" ? optimize : {};
  const base = DEFAULTS.optimize;
  const output = src.output && typeof src.output === "object" ? src.output : {};
  return {
    onlyExisting: util.bool(src.onlyExisting, base.onlyExisting),
    backupOriginal: util.bool(src.backupOriginal, base.backupOriginal),
    lockTags: util.bool(src.lockTags, base.lockTags),
    maxExistingChars: util.clampInt(src.maxExistingChars, 200, 50000, base.maxExistingChars),
    promptGen: normalizePromptPair(src.promptGen, base.promptGen),
    compare: normalizePromptPair(src.compare, base.compare),
    merge: normalizePromptPair(src.merge, base.merge),
    output: {
      separator:
        typeof output.separator === "string" ? output.separator : base.output.separator,
      prefix: typeof output.prefix === "string" ? output.prefix : base.output.prefix,
      suffix: typeof output.suffix === "string" ? output.suffix : base.output.suffix,
      maxTags: util.clampInt(output.maxTags, 0, 1000, base.output.maxTags),
      dedupe: util.bool(output.dedupe, base.output.dedupe),
      lowercase: util.bool(output.lowercase, base.output.lowercase),
    },
  };
}

/**
 * 把任意部分配置合并到默认值并规范化。
 * - 深合并；未知字段忽略
 * - 数字 clamp 取整；非法值回退默认
 * - baseUrl 规范化；extensions 过滤；枚举回退默认
 */
function normalizeConfig(partial) {
  const src = partial && typeof partial === "object" ? partial : {};
  const base = defaultConfig();

  const lm = src.lmstudio && typeof src.lmstudio === "object" ? src.lmstudio : {};
  const prompt = src.prompt && typeof src.prompt === "object" ? src.prompt : {};
  const output = src.output && typeof src.output === "object" ? src.output : {};
  const run = src.run && typeof src.run === "object" ? src.run : {};
  const ui = src.ui && typeof src.ui === "object" ? src.ui : {};

  const presetId = typeof prompt.preset === "string" && PROMPT_PRESETS.some((p) => p.id === prompt.preset)
    ? prompt.preset
    : DEFAULTS.prompt.preset;

  return {
    lmstudio: {
      baseUrl: normalizeBaseUrl(util.str(lm.baseUrl, DEFAULTS.lmstudio.baseUrl)) || DEFAULTS.lmstudio.baseUrl,
      apiKey: util.str(lm.apiKey, ""),
    },
    model: util.str(src.model, ""),
    prompt: {
      preset: presetId,
      systemPrompt: util.str(prompt.systemPrompt, DEFAULTS.prompt.systemPrompt),
      userPrompt: util.str(prompt.userPrompt, DEFAULTS.prompt.userPrompt),
    },
    output: {
      mode: OUTPUT_MODES.includes(output.mode) ? output.mode : DEFAULTS.output.mode,
      separator:
        typeof output.separator === "string" ? output.separator : DEFAULTS.output.separator,
      prefix: typeof output.prefix === "string" ? output.prefix : DEFAULTS.output.prefix,
      suffix: typeof output.suffix === "string" ? output.suffix : DEFAULTS.output.suffix,
      customTemplate: util.str(output.customTemplate, DEFAULTS.output.customTemplate),
      maxTags: util.clampInt(output.maxTags, 0, 1000, DEFAULTS.output.maxTags),
      dedupe: util.bool(output.dedupe, DEFAULTS.output.dedupe),
      lowercase: util.bool(output.lowercase, DEFAULTS.output.lowercase),
    },
    optimize: normalizeOptimize(src.optimize),
    run: {
      recursive: util.bool(run.recursive, DEFAULTS.run.recursive),
      extensions: normalizeExtensions(run.extensions),
      ifExists: IF_EXISTS_MODES.includes(run.ifExists) ? run.ifExists : DEFAULTS.run.ifExists,
      lockTags: util.bool(run.lockTags, DEFAULTS.run.lockTags),
      lockTagsBackup: util.bool(run.lockTagsBackup, DEFAULTS.run.lockTagsBackup),
      limit: util.clampInt(run.limit, 0, 100000, DEFAULTS.run.limit),
      concurrency: util.clampInt(run.concurrency, 1, 4, DEFAULTS.run.concurrency),
      retries: util.clampInt(run.retries, 0, 5, DEFAULTS.run.retries),
      timeoutSec: util.clampInt(run.timeoutSec, 5, 1800, DEFAULTS.run.timeoutSec),
      temperature: util.clampNum(run.temperature, 0, 2, DEFAULTS.run.temperature),
      maxTokens: util.clampInt(run.maxTokens, 16, 8192, DEFAULTS.run.maxTokens),
      maxFileMB: util.clampInt(run.maxFileMB, 1, 200, DEFAULTS.run.maxFileMB),
      structured: util.bool(run.structured, DEFAULTS.run.structured),
      resize: normalizeResize(run.resize),
    },
    ui: {
      lastFolder: util.str(ui.lastFolder, DEFAULTS.ui.lastFolder),
      port: util.clampInt(ui.port, 0, 65535, DEFAULTS.ui.port),
      openBrowser: util.bool(ui.openBrowser, DEFAULTS.ui.openBrowser),
    },
  };
}

/** 读取配置文件；不存在/损坏 → 默认配置（不抛错）。 */
async function loadConfig(filePath) {
  const raw = await util.readJsonSafe(filePath, null);
  return normalizeConfig(raw || {});
}

/** 规范化并原子写入配置文件，返回规范化后的配置。 */
async function saveConfig(filePath, cfg) {
  const normalized = normalizeConfig(cfg);
  await util.ensureDir(path.dirname(filePath));
  await util.writeJsonAtomic(filePath, normalized);
  return normalized;
}

module.exports = {
  DEFAULTS,
  defaultConfig,
  normalizeConfig,
  loadConfig,
  saveConfig,
  PROMPT_PRESETS,
  presetById,
  ALLOWED_EXTENSIONS,
  OUTPUT_MODES,
  IF_EXISTS_MODES,
  TAG_SYSTEM_PROMPT,
  TAG_USER_PROMPT,
  normalizeOptimize,
  OPTIMIZE_GEN_SYSTEM_PROMPT,
  OPTIMIZE_GEN_USER_PROMPT,
  OPTIMIZE_COMPARE_SYSTEM_PROMPT,
  OPTIMIZE_COMPARE_USER_PROMPT,
  OPTIMIZE_MERGE_SYSTEM_PROMPT,
  OPTIMIZE_MERGE_USER_PROMPT,
};
