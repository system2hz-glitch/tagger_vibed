"use strict";

/**
 * unit.js — SPEC 12.3 纯单元测试（零第三方依赖，自建轻量 runner）
 *
 * 只测试 lib/ 模块的纯逻辑：不发网络请求、不启动服务、不依赖真实 LM Studio。
 *
 * 运行：node test/unit.js
 * 全部通过退出码 0；任一失败退出码 1。
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createFixtures, makePng } = require("./fixtures.js");

// ---------------------------------------------------------------------------
// 轻量 runner
// ---------------------------------------------------------------------------

const tests = [];
const tmpDirs = [];

class SkipError extends Error {}

function test(name, fn) {
  tests.push({ name, fn });
}

/** 在测试内部标注「因契约不明确而跳过」，不算失败（例如 util 可选导出） */
function skip(reason) {
  throw new SkipError(reason);
}

function requireLib(name) {
  return require(path.join(__dirname, "..", "lib", name));
}

function mkTmp(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tagger-unit-" + label + "-"));
  tmpDirs.push(dir);
  return dir;
}

async function maybeAwait(value) {
  if (value && typeof value.then === "function") return await value;
  return value;
}

function cleanupTmpDirs() {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      /* 清理失败不影响测试结论 */
    }
  }
  tmpDirs.length = 0;
}

// ===========================================================================
// lib/util.js
// ===========================================================================

test("util: naturalCompare 数字感知自然排序", () => {
  const util = requireLib("util.js");
  assert.strictEqual(typeof util.naturalCompare, "function", "util.js 应导出 naturalCompare");
  const input = ["img10.png", "img2.png", "img1.png", "img20.png"];
  const sorted = input.slice().sort(util.naturalCompare);
  assert.deepStrictEqual(
    sorted,
    ["img1.png", "img2.png", "img10.png", "img20.png"],
    "naturalCompare 应使 img1 < img2 < img10 < img20"
  );
  assert.strictEqual(util.naturalCompare("a.png", "a.png"), 0, "相同字符串应比较为 0");
});

test("util: clamp 边界收敛", () => {
  const util = requireLib("util.js");
  assert.strictEqual(typeof util.clamp, "function", "util.js 应导出 clamp");
  assert.strictEqual(util.clamp(99, 1, 4), 4, "clamp(99,1,4) 应为 4");
  assert.strictEqual(util.clamp(-1, 0, 2), 0, "clamp(-1,0,2) 应为 0");
  assert.strictEqual(util.clamp(3, 1, 10), 3, "clamp(3,1,10) 应为 3");
});

test("util: writeTextAtomic 原子写入且无临时文件残留", async () => {
  const util = requireLib("util.js");
  assert.strictEqual(typeof util.writeTextAtomic, "function", "util.js 应导出 writeTextAtomic");
  const dir = mkTmp("util-text");
  const file = path.join(dir, "out.txt");
  await maybeAwait(util.writeTextAtomic(file, "你好 hello\n"));
  assert.strictEqual(fs.readFileSync(file, "utf8"), "你好 hello\n", "写入内容应一致（UTF-8）");
  const leftovers = fs.readdirSync(dir);
  assert.deepStrictEqual(leftovers, ["out.txt"], "原子写后目录内应只有目标文件（无 .tmp 残留）");
});

test("util: writeJsonAtomic 原子写入合法 JSON", async () => {
  const util = requireLib("util.js");
  assert.strictEqual(typeof util.writeJsonAtomic, "function", "util.js 应导出 writeJsonAtomic");
  const dir = mkTmp("util-json");
  const file = path.join(dir, "cfg.json");
  await maybeAwait(util.writeJsonAtomic(file, { a: 1, 嵌套: { b: [1, 2] } }));
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepStrictEqual(parsed, { a: 1, 嵌套: { b: [1, 2] } }, "JSON 内容应往返一致");
  const leftovers = fs.readdirSync(dir);
  assert.deepStrictEqual(leftovers, ["cfg.json"], "JSON 原子写后不应残留临时文件");
});

test("util: mime 判定（可选导出；缺失时跳过）", () => {
  const util = requireLib("util.js");
  const fn =
    util.getMimeType ||
    util.mimeForExt ||
    util.mimeTypeFor ||
    util.getImageMime ||
    util.extToMime ||
    util.mimeFromExt ||
    util.mimeByExt;
  if (typeof fn !== "function") {
    skip("util.js 未导出 mime 判定函数（SPEC 12.3 提及「mime 判定」，image.js 的 getImageMime 已在下方严格覆盖）");
  }
  assert.strictEqual(fn("png"), "image/png", "mime(png) 应为 image/png");
  assert.strictEqual(fn("jpg"), "image/jpeg", "mime(jpg) 应为 image/jpeg");
  assert.strictEqual(fn("webp"), "image/webp", "mime(webp) 应为 image/webp");
});

// ===========================================================================
// lib/config.js
// ===========================================================================

test("config: DEFAULTS 默认值完整且与 SPEC 3.1 一致", () => {
  const config = requireLib("config.js");
  assert.ok(config.DEFAULTS, "config.js 应导出 DEFAULTS");
  assert.strictEqual(typeof config.defaultConfig, "function", "config.js 应导出 defaultConfig()");
  const d = config.DEFAULTS;
  assert.strictEqual(d.lmstudio.baseUrl, "http://127.0.0.1:1234", "默认 LM Studio 地址应为 127.0.0.1:1234");
  assert.strictEqual(d.lmstudio.apiKey, "", "默认 apiKey 应为空");
  assert.strictEqual(d.model, "", "默认 model 应为空字符串");
  assert.strictEqual(d.prompt.preset, "tags", "默认提示词预设应为 tags");
  assert.ok(
    typeof d.prompt.systemPrompt === "string" && d.prompt.systemPrompt.includes("image tagger"),
    "默认 systemPrompt 应包含 image tagger"
  );
  assert.ok(
    typeof d.prompt.userPrompt === "string" && d.prompt.userPrompt.includes("comma-separated"),
    "默认 userPrompt 应要求逗号分隔标签"
  );
  assert.strictEqual(d.output.mode, "tags", "默认输出模式应为 tags");
  assert.strictEqual(d.output.separator, ", ", "默认分隔符应为 ', '");
  assert.strictEqual(d.output.prefix, "", "默认前缀应为空");
  assert.strictEqual(d.output.suffix, "", "默认后缀应为空");
  assert.strictEqual(d.output.customTemplate, "{tags}", "默认自定义模板应为 {tags}");
  assert.strictEqual(d.output.maxTags, 0, "默认标签上限应为 0（不限）");
  assert.strictEqual(d.output.dedupe, true, "默认应去重");
  assert.strictEqual(d.output.lowercase, false, "默认不转小写");
  assert.strictEqual(d.run.recursive, true, "默认应递归");
  assert.deepStrictEqual(d.run.extensions, ["jpg", "jpeg", "png", "webp", "bmp", "gif"], "默认扩展名列表错误");
  assert.strictEqual(d.run.ifExists, "skip", "默认已存在 txt 应跳过");
  assert.strictEqual(d.run.limit, 0, "默认数量上限应为 0（不限）");
  assert.strictEqual(d.run.concurrency, 1, "默认并发数应为 1");
  assert.strictEqual(d.run.retries, 2, "默认重试次数应为 2");
  assert.strictEqual(d.run.timeoutSec, 180, "默认单图超时应为 180 秒");
  assert.strictEqual(d.run.temperature, 0.2, "默认温度应为 0.2");
  assert.strictEqual(d.run.maxTokens, 512, "默认 max_tokens 应为 512");
  assert.strictEqual(d.run.maxFileMB, 25, "默认单图大小上限应为 25MB");
  assert.strictEqual(d.run.structured, false, "默认不启用结构化输出");
  assert.deepStrictEqual(
    d.run.resize,
    { enabled: true, maxSide: 1280, quality: 85 },
    "默认缩略配置应为 {enabled:true,maxSide:1280,quality:85}"
  );
  assert.deepStrictEqual(d.ui, { lastFolder: "", port: 7862, openBrowser: true }, "默认 ui 配置错误，端口应为 7862");
});

test("config: defaultConfig() 返回默认值的深拷贝", () => {
  const config = requireLib("config.js");
  const a = config.defaultConfig();
  const b = config.defaultConfig();
  assert.deepStrictEqual(a, config.DEFAULTS, "defaultConfig() 应等于 DEFAULTS");
  assert.notStrictEqual(a, b, "两次 defaultConfig() 不应返回同一对象");
  assert.notStrictEqual(a.run, b.run, "嵌套对象也应深拷贝");
  a.model = "被修改";
  a.run.concurrency = 4;
  assert.strictEqual(config.DEFAULTS.model, "", "修改返回值不应污染 DEFAULTS.model");
  assert.strictEqual(config.DEFAULTS.run.concurrency, 1, "修改返回值不应污染 DEFAULTS.run.concurrency");
});

test("config: normalizeConfig 数字 clamp 与字符串 trim", () => {
  const config = requireLib("config.js");
  assert.strictEqual(typeof config.normalizeConfig, "function", "config.js 应导出 normalizeConfig");
  const cfg = config.normalizeConfig({
    model: "  mock-vlm-7b  ",
    lmstudio: { apiKey: "  secret  " },
    output: { separator: " | " },
    run: {
      concurrency: 99,
      retries: 9,
      timeoutSec: 1,
      temperature: 9,
      maxTokens: 1,
      maxFileMB: 999,
    },
  });
  assert.strictEqual(cfg.model, "mock-vlm-7b", "model 字符串应 trim");
  assert.strictEqual(cfg.lmstudio.apiKey, "secret", "apiKey 字符串应 trim");
  assert.strictEqual(cfg.output.separator, " | ", "自定义分隔符应保留");
  assert.strictEqual(cfg.run.concurrency, 4, "concurrency=99 应 clamp 到 4");
  assert.strictEqual(cfg.run.retries, 5, "retries=9 应 clamp 到 5");
  assert.strictEqual(cfg.run.timeoutSec, 5, "timeoutSec=1 应 clamp 到 5");
  assert.strictEqual(cfg.run.temperature, 2, "temperature=9 应 clamp 到 2");
  assert.strictEqual(cfg.run.maxTokens, 16, "maxTokens=1 应 clamp 到 16");
  assert.strictEqual(cfg.run.maxFileMB, 200, "maxFileMB=999 应 clamp 到 200");
  assert.strictEqual(cfg.output.maxTags, 0, "未提供的 output.maxTags 应沿用默认值 0");
  assert.strictEqual(cfg.run.recursive, true, "未提供字段应沿用默认值");

  const low = config.normalizeConfig({ run: { concurrency: -3, timeoutSec: 99999 } });
  assert.strictEqual(low.run.concurrency, 1, "concurrency=-3 应 clamp 到 1");
  assert.strictEqual(low.run.timeoutSec, 1800, "timeoutSec=99999 应 clamp 到 1800");
});

test("config: normalizeConfig 扩展名过滤/小写/去重与默认回退", () => {
  const config = requireLib("config.js");
  const cfg = config.normalizeConfig({
    run: { extensions: [".PNG", "jpg", "JPG", "exe", "TIF", "tiff", "png"] },
  });
  assert.deepStrictEqual(
    cfg.run.extensions,
    ["png", "jpg", "tif", "tiff"],
    "扩展名应去点、小写、去重，仅保留 jpg/jpeg/png/webp/bmp/gif/tif/tiff；按输入首次出现排序：.PNG→png、jpg、TIF→tif、tiff"
  );
  const fallback = config.normalizeConfig({ run: { extensions: ["exe", "txt"] } });
  assert.deepStrictEqual(
    fallback.run.extensions,
    ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
    "全部非法时 extensions 应回退默认值"
  );
});

test("config: normalizeConfig baseUrl 规范化与未知字段忽略", () => {
  const config = requireLib("config.js");
  const cfg = config.normalizeConfig({
    lmstudio: { baseUrl: " 127.0.0.1:1234/v1/ " },
    unknownField: 123,
    nestedUnknown: { x: 1 },
  });
  assert.strictEqual(cfg.lmstudio.baseUrl, "http://127.0.0.1:1234", "应补 http:// 并去掉尾部 /v1/");
  assert.strictEqual(cfg.unknownField, undefined, "未知字段应被忽略");
  assert.strictEqual(cfg.nestedUnknown, undefined, "未知嵌套字段应被忽略");

  const cfg2 = config.normalizeConfig({ lmstudio: { baseUrl: "http://127.0.0.1:1234/v1/" } });
  assert.strictEqual(cfg2.lmstudio.baseUrl, "http://127.0.0.1:1234", "http://.../v1/ 应规范化为 ...:1234");
});

test("config: loadConfig 文件不存在/损坏时容错返回默认值", async () => {
  const config = requireLib("config.js");
  const dir = mkTmp("config-load");
  const missing = path.join(dir, "not-exist.json");
  const loadedMissing = await maybeAwait(config.loadConfig(missing));
  assert.ok(loadedMissing && loadedMissing.run, "loadConfig 文件不存在时应返回配置对象");
  assert.strictEqual(loadedMissing.run.concurrency, 1, "文件不存在时应返回默认并发数");

  const corrupt = path.join(dir, "corrupt.json");
  fs.writeFileSync(corrupt, "{ this is not json !!!", "utf8");
  const loadedCorrupt = await maybeAwait(config.loadConfig(corrupt));
  assert.ok(loadedCorrupt && loadedCorrupt.run, "loadConfig 损坏文件时不应抛错，应返回配置对象");
  assert.deepStrictEqual(
    loadedCorrupt.run.extensions,
    ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
    "损坏文件应回退默认扩展名"
  );
});

test("config: saveConfig 规范化后原子写且可往返读取", async () => {
  const config = requireLib("config.js");
  const dir = mkTmp("config-save");
  const file = path.join(dir, "config.json");
  const saved = await maybeAwait(
    config.saveConfig(file, {
      model: "m1",
      lmstudio: { baseUrl: "127.0.0.1:1234" },
      run: { concurrency: 3, extensions: ["PNG"] },
    })
  );
  assert.ok(saved && saved.model === "m1", "saveConfig 应返回规范化后的配置");
  assert.strictEqual(saved.lmstudio.baseUrl, "http://127.0.0.1:1234", "保存结果 baseUrl 应已规范化");
  assert.strictEqual(saved.run.concurrency, 3, "保存结果应保留合法并发数");
  assert.ok(fs.existsSync(file), "saveConfig 应写出文件");
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, "utf8")), "写入文件应为合法 JSON");
  const reloaded = await maybeAwait(config.loadConfig(file));
  assert.strictEqual(reloaded.model, "m1", "重新读取的 model 应一致");
  assert.strictEqual(reloaded.lmstudio.baseUrl, "http://127.0.0.1:1234", "重新读取的 baseUrl 应一致");
  assert.strictEqual(reloaded.run.concurrency, 3, "重新读取的 concurrency 应一致");
  const leftovers = fs.readdirSync(dir);
  assert.deepStrictEqual(leftovers, ["config.json"], "保存后目录内不应残留临时文件");
});

test("config: PROMPT_PRESETS 结构完整且包含 SPEC 规定的 5 个预设", () => {
  const config = requireLib("config.js");
  assert.ok(Array.isArray(config.PROMPT_PRESETS), "config.js 应导出 PROMPT_PRESETS 数组");
  assert.ok(config.PROMPT_PRESETS.length >= 5, "PROMPT_PRESETS 至少应有 5 个预设");
  const ids = config.PROMPT_PRESETS.map((item) => item.id);
  for (const id of ["tags", "general", "anime", "photo", "caption"]) {
    assert.ok(ids.includes(id), `PROMPT_PRESETS 应包含预设 "${id}"`);
  }
  for (const preset of config.PROMPT_PRESETS) {
    assert.ok(typeof preset.id === "string" && preset.id.length > 0, "预设应有 id");
    assert.ok(typeof preset.name === "string" && preset.name.length > 0, `预设 ${preset.id} 应有中文名`);
    assert.ok(
      typeof preset.systemPrompt === "string" && preset.systemPrompt.length > 0,
      `预设 ${preset.id} 应有 systemPrompt`
    );
    assert.ok(
      typeof preset.userPrompt === "string" && preset.userPrompt.length > 0,
      `预设 ${preset.id} 应有 userPrompt`
    );
  }
  for (const id of ["general", "anime", "photo", "caption"]) {
    const preset = config.PROMPT_PRESETS.find((item) => item.id === id);
    assert.ok(/[\u4e00-\u9fa5]/.test(preset.name), `预设 ${id} 的 name 应为中文（SPEC 3.1）`);
  }
});

test("config: DEFAULTS.optimize 默认结构与 SPEC 15.2 一致", () => {
  const config = requireLib("config.js");
  const d = config.DEFAULTS.optimize;
  assert.ok(d && typeof d === "object" && !Array.isArray(d), "DEFAULTS 应新增 optimize 对象");
  assert.strictEqual(d.onlyExisting, false, "optimize.onlyExisting 默认应为 false");
  assert.strictEqual(d.backupOriginal, true, "optimize.backupOriginal 默认应为 true");
  assert.strictEqual(d.maxExistingChars, 12000, "optimize.maxExistingChars 默认应为 12000");
  for (const key of ["promptGen", "compare", "merge"]) {
    const pair = d[key];
    assert.ok(pair && typeof pair === "object", `optimize.${key} 应为提示词对象`);
    assert.ok(
      typeof pair.systemPrompt === "string" && pair.systemPrompt.trim().length > 0,
      `optimize.${key}.systemPrompt 应为非空字符串`
    );
    assert.ok(
      typeof pair.userPrompt === "string" && pair.userPrompt.trim().length > 0,
      `optimize.${key}.userPrompt 应为非空字符串`
    );
  }
  for (const placeholder of ["{generated_prompt}", "{existing_text}", "{existing_tags}"]) {
    assert.ok(
      d.compare.userPrompt.includes(placeholder),
      `默认 compare.userPrompt 应包含占位符 ${placeholder}`
    );
  }
  for (const placeholder of ["{generated_prompt}", "{existing_text}", "{existing_tags}", "{comparison}"]) {
    assert.ok(
      d.merge.userPrompt.includes(placeholder),
      `默认 merge.userPrompt 应包含占位符 ${placeholder}`
    );
  }
  assert.deepStrictEqual(
    d.output,
    { separator: ", ", prefix: "", suffix: "", maxTags: 0, dedupe: true, lowercase: false },
    "optimize.output 默认值应与 SPEC 15.2 一致"
  );
  // 既有默认值结构保持不变（SPEC 15.2：不改动已有字段）
  assert.deepStrictEqual(
    config.DEFAULTS.ui,
    { lastFolder: "", port: 7862, openBrowser: true },
    "DEFAULTS.ui 精确结构应保持不变"
  );
  assert.ok(!("optimize" in config.DEFAULTS.ui), "optimize 不应混入 ui 配置");
  const copy = config.defaultConfig();
  assert.deepStrictEqual(copy.optimize, d, "defaultConfig() 应包含 optimize 默认值");
  assert.notStrictEqual(copy.optimize, d, "defaultConfig().optimize 应为深拷贝");
  copy.optimize.promptGen.userPrompt = "被修改";
  assert.notStrictEqual(
    config.DEFAULTS.optimize.promptGen.userPrompt,
    "被修改",
    "修改 defaultConfig() 返回值不应污染 DEFAULTS.optimize"
  );
});

test("config: normalizeConfig 规范化 optimize（clamp/布尔/提示词/输出/未知字段）", () => {
  const config = requireLib("config.js");
  const cfg = config.normalizeConfig({
    optimize: {
      onlyExisting: true,
      backupOriginal: false,
      maxExistingChars: 1,
      unknownField: "should-be-ignored",
      promptGen: { systemPrompt: "  SYS-G  ", userPrompt: "  USER-G  " },
      compare: { userPrompt: "USER-C {generated_prompt}" },
      merge: { systemPrompt: "SYS-M" },
      output: {
        separator: " | ",
        prefix: "PRE",
        suffix: "SUF",
        maxTags: 5000,
        dedupe: false,
        lowercase: "true",
        mode: "json",
        customTemplate: "{tags}",
        unknownOutput: 1,
      },
    },
  });
  const opt = cfg.optimize;
  assert.ok(opt && typeof opt === "object", "normalizeConfig 应保留 optimize 对象");
  assert.strictEqual(opt.onlyExisting, true, "onlyExisting=true 应保留");
  assert.strictEqual(opt.backupOriginal, false, "backupOriginal=false 应保留");
  assert.strictEqual(opt.lockTags, false, "未传 lockTags 时应默认为 false");
  assert.strictEqual(opt.maxExistingChars, 200, "maxExistingChars=1 应 clamp 到下限 200");
  assert.strictEqual(opt.unknownField, undefined, "optimize 未知字段应忽略");
  assert.strictEqual(opt.promptGen.systemPrompt, "SYS-G", "promptGen.systemPrompt 应 trim");
  assert.strictEqual(opt.promptGen.userPrompt, "USER-G", "promptGen.userPrompt 应 trim");
  assert.strictEqual(opt.compare.userPrompt, "USER-C {generated_prompt}", "compare.userPrompt 应保留占位符");
  assert.strictEqual(
    opt.compare.systemPrompt,
    config.DEFAULTS.optimize.compare.systemPrompt,
    "未提供的 compare.systemPrompt 应沿用默认值"
  );
  assert.strictEqual(opt.merge.systemPrompt, "SYS-M", "merge.systemPrompt 应保留");
  assert.strictEqual(
    opt.merge.userPrompt,
    config.DEFAULTS.optimize.merge.userPrompt,
    "未提供的 merge.userPrompt 应沿用默认值"
  );
  assert.strictEqual(opt.output.separator, " | ", "optimize.output.separator 应保留");
  assert.strictEqual(opt.output.prefix, "PRE", "optimize.output.prefix 应保留");
  assert.strictEqual(opt.output.suffix, "SUF", "optimize.output.suffix 应保留");
  assert.strictEqual(opt.output.maxTags, 1000, "optimize.output.maxTags=5000 应 clamp 到 1000");
  assert.strictEqual(opt.output.dedupe, false, "optimize.output.dedupe=false 应保留");
  assert.strictEqual(opt.output.lowercase, true, 'optimize.output.lowercase="true" 应规范化为 true');
  assert.strictEqual(opt.output.mode, undefined, "optimize.output 不应包含基础模式的 mode");
  assert.strictEqual(
    opt.output.customTemplate,
    undefined,
    "optimize.output 不应包含基础模式的 customTemplate"
  );
  assert.strictEqual(opt.output.unknownOutput, undefined, "optimize.output 未知字段应忽略");

  // 高值 clamp
  const high = config.normalizeConfig({ optimize: { maxExistingChars: 999999, output: { maxTags: -5 } } });
  assert.strictEqual(high.optimize.maxExistingChars, 50000, "maxExistingChars=999999 应 clamp 到上限 50000");
  assert.strictEqual(high.optimize.output.maxTags, 0, "output.maxTags=-5 应 clamp 到下限 0");

  // 非法类型回退默认
  const bad = config.normalizeConfig({
    optimize: {
      maxExistingChars: "abc",
      onlyExisting: "yes",
      backupOriginal: 0,
      output: { dedupe: "nope", lowercase: 1 },
    },
  });
  assert.strictEqual(bad.optimize.maxExistingChars, 12000, "非法 maxExistingChars 应回退默认 12000");
  assert.strictEqual(bad.optimize.onlyExisting, false, "非法 onlyExisting 应回退默认 false");
  assert.strictEqual(bad.optimize.backupOriginal, true, "非法 backupOriginal 应回退默认 true");
  assert.strictEqual(bad.optimize.lockTags, false, "非法 lockTags 应回退默认 false");
  assert.strictEqual(config.normalizeConfig({ optimize: { lockTags: true } }).optimize.lockTags, true, "optimize.lockTags=true 应保留");
  assert.strictEqual(bad.optimize.output.dedupe, true, "非法 dedupe 应回退默认 true");
  assert.strictEqual(bad.optimize.output.lowercase, false, "非法 lowercase 应回退默认 false");

  // 缺失 optimize → 完整默认结构；边界精确值保留
  const missing = config.normalizeConfig({});
  assert.deepStrictEqual(missing.optimize, config.DEFAULTS.optimize, "缺失 optimize 时应返回完整默认结构");
  const edge = config.normalizeConfig({ optimize: { maxExistingChars: 200, output: { maxTags: 1000 } } });
  assert.strictEqual(edge.optimize.maxExistingChars, 200, "边界值 200 应保留");
  assert.strictEqual(edge.optimize.output.maxTags, 1000, "边界值 1000 应保留");
});

// ===========================================================================
// lib/errors.js
// ===========================================================================

test("errors: TaggerError / LMError / ImageError / ConfigError 层次关系", () => {
  const errors = requireLib("errors.js");
  assert.strictEqual(typeof errors.TaggerError, "function", "errors.js 应导出 TaggerError");
  assert.strictEqual(typeof errors.LMError, "function", "errors.js 应导出 LMError");
  assert.strictEqual(typeof errors.ImageError, "function", "errors.js 应导出 ImageError");
  assert.strictEqual(typeof errors.ConfigError, "function", "errors.js 应导出 ConfigError");
  assert.ok(errors.TaggerError.prototype instanceof Error, "TaggerError 应继承 Error");
  assert.ok(errors.LMError.prototype instanceof errors.TaggerError, "LMError 应继承 TaggerError（SPEC 4）");
  assert.ok(errors.ImageError.prototype instanceof errors.TaggerError, "ImageError 应继承 TaggerError");
  assert.ok(errors.ConfigError.prototype instanceof errors.TaggerError, "ConfigError 应继承 TaggerError");
});

// ===========================================================================
// lib/tags.js
// ===========================================================================

test("tags: parseModelOutput 解析纯 JSON（structured）", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.parseModelOutput, "function", "tags.js 应导出 parseModelOutput");
  const result = tags.parseModelOutput('{"tags":["cat","dog"],"caption":"一只猫"}', {
    structured: true,
    outputMode: "tags",
  });
  assert.deepStrictEqual(result.tags, ["cat", "dog"], "应提取 tags 数组");
  assert.strictEqual(result.caption, "一只猫", "应提取 caption");
  assert.ok(Array.isArray(result.warnings), "应返回 warnings 数组");
});

test("tags: parseModelOutput 从 markdown 代码围栏提取 JSON", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput('```json\n{"tags":["x","y"]}\n```', { outputMode: "tags" });
  assert.deepStrictEqual(result.tags, ["x", "y"], "应去掉 ```json 围栏后解析出 tags");
  const result2 = tags.parseModelOutput("```\n{\"tags\": [\"m\", \"n\"]}\n```", { outputMode: "tags" });
  assert.deepStrictEqual(result2.tags, ["m", "n"], "应去掉无语言标记的代码围栏");
});

test("tags: parseModelOutput 从前后夹杂文字中提取 JSON", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput(
    'Sure, here is the result:\n{"tags":["red_cat","blue_sky"]}\nHope it helps!',
    { outputMode: "tags" }
  );
  assert.deepStrictEqual(result.tags, ["red_cat", "blue_sky"], "应能从前后夹杂文字中提取 JSON 对象");
});

test("tags: parseModelOutput JSON 中 tags 为逗号字符串 / 仅 caption", () => {
  const tags = requireLib("tags.js");
  const r1 = tags.parseModelOutput('{"tags":"cat, dog, hat"}', { outputMode: "tags" });
  assert.deepStrictEqual(r1.tags, ["cat", "dog", "hat"], "JSON 中 tags 为逗号字符串时应切分");
  const r2 = tags.parseModelOutput('{"caption":"only a caption"}', { structured: true, outputMode: "caption" });
  assert.deepStrictEqual(r2.tags, [], "仅 caption 时 tags 应为空");
  assert.strictEqual(r2.caption, "only a caption", "应提取 caption");
});

test("tags: parseModelOutput 解析自由文本逗号列表", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("cat, dog, hat", { outputMode: "tags" });
  assert.deepStrictEqual(result.tags, ["cat", "dog", "hat"], "自由文本应按逗号切分标签");
  assert.strictEqual(result.caption, "", "无描述行时 caption 应为空");
});

test("tags: parseModelOutput 去掉行首前缀并支持中文分隔符", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("标签：猫，狗、鸟", { outputMode: "tags" });
  assert.deepStrictEqual(result.tags, ["猫", "狗", "鸟"], "应去掉「标签：」前缀并按中文逗号/顿号切分");
  const result2 = tags.parseModelOutput("keywords: apple; banana", { outputMode: "tags" });
  assert.deepStrictEqual(result2.tags, ["apple", "banana"], "应去掉 keywords 前缀并按分号切分");
});

test("tags: parseModelOutput 去掉 markdown 项目符号与数字编号", () => {
  const tags = requireLib("tags.js");
  const bullets = tags.parseModelOutput("- cat\n* dog\n• bird", { outputMode: "tags" });
  assert.deepStrictEqual(bullets.tags, ["cat", "dog", "bird"], "应去掉 -/*/• 项目符号");
  const numbered = tags.parseModelOutput("1. fish\n2. rice", { outputMode: "tags" });
  assert.deepStrictEqual(numbered.tags, ["fish", "rice"], "应去掉数字编号前缀");
});

test("tags: parseModelOutput 提取描述行作为 caption", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("tags: cat, dog, hat\n描述: a cute cat", { outputMode: "tags" });
  assert.strictEqual(result.caption, "a cute cat", "应把「描述:」行内容作为 caption");
  assert.ok(result.tags.includes("cat") && result.tags.includes("dog"), "标签应包含 cat/dog");
});

test("tags: parseModelOutput caption 模式（自然语言句子）", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("A red cat sits on a mat. The background is blue.", {
    outputMode: "caption",
  });
  assert.ok(
    typeof result.caption === "string" && result.caption.includes("red cat"),
    "caption 模式应保留自然语言描述"
  );
  assert.deepStrictEqual(result.tags, [], "有句末标点时 caption 模式不应把句子拆成标签");
});

test("tags: parseModelOutput caption 模式（逗号列表）", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("cat, dog, hat", { outputMode: "caption" });
  assert.deepStrictEqual(result.tags, ["cat", "dog", "hat"], "≥2 个逗号且无句末标点时应尝试从行内切分 tags");
  assert.ok(result.caption.includes("cat"), "caption 模式应保留全文");
});

test("tags: parseModelOutput 空输入产生 tags=[] 与 warning", () => {
  const tags = requireLib("tags.js");
  const result = tags.parseModelOutput("", { outputMode: "tags" });
  assert.deepStrictEqual(result.tags, [], "空输入应返回空 tags");
  assert.ok(Array.isArray(result.warnings) && result.warnings.length >= 1, "空输入应产生 warning");
});

test("tags: stripThinkBlocks 过滤推理思考块且不误伤正文", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.stripThinkBlocks, "function", "tags.js 应导出 stripThinkBlocks");
  const capRes = tags.parseModelOutput("<think>\nlet me check\n</think>\nA girl smiles.", { outputMode: "caption" });
  assert.strictEqual(capRes.caption, "A girl smiles.", "应剥离 <think>...</think> 仅保留描述正文");
  const jsonRes = tags.parseModelOutput("```json\n<think>hmm</think>\n{\"tags\":[\"cat\",\"hat\"]}\n```", { outputMode: "tags" });
  assert.deepStrictEqual(jsonRes.tags, ["cat", "hat"], "代码围栏内的 <think> 块也应过滤");
  const onlyThink = tags.parseModelOutput("<think>truncated reasoning without end", { outputMode: "caption" });
  assert.strictEqual(onlyThink.caption, "", "未闭合 <think> 截断输出应视为空而不写入正文");
  assert.ok(onlyThink.warnings.length >= 1, "纯未闭合 <think> 应产生 warning");
});

test("tags: normalizeTags 去重/清理/空串过滤", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.normalizeTags, "function", "tags.js 应导出 normalizeTags");
  const result = tags.normalizeTags([" Cat ", "cat", "CAT", "a  b", "", " 'dog' "], { dedupe: true });
  assert.deepStrictEqual(result, ["Cat", "a b", "dog"], "应清洗空白/引号、不区分大小写去重并保留首次出现");
});

test("tags: normalizeTags lowercase / maxTags / dedupe=false", () => {
  const tags = requireLib("tags.js");
  assert.deepStrictEqual(tags.normalizeTags(["Cat", "DOG"], { lowercase: true }), ["cat", "dog"], "应转小写");
  assert.deepStrictEqual(tags.normalizeTags(["a", "b", "c"], { maxTags: 2 }), ["a", "b"], "maxTags=2 应截断");
  assert.deepStrictEqual(tags.normalizeTags(["a", "b"], { maxTags: 0 }), ["a", "b"], "maxTags=0 应不限制");
  assert.deepStrictEqual(
    tags.normalizeTags(["a", "a"], { dedupe: false }),
    ["a", "a"],
    "dedupe=false 时不应去重"
  );
});

test("tags: formatOutput tags 模式（分隔符/前缀/后缀）", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.formatOutput, "function", "tags.js 应导出 formatOutput");
  const base = { mode: "tags", separator: ", ", prefix: "", suffix: "", customTemplate: "{tags}" };
  assert.strictEqual(
    tags.formatOutput({ tags: ["a", "b"], caption: "", output: base }),
    "a, b",
    "tags 模式应用分隔符连接"
  );
  assert.strictEqual(
    tags.formatOutput({
      tags: ["a", "b"],
      caption: "",
      output: Object.assign({}, base, { prefix: "PRE", suffix: "SUF" }),
    }),
    "PRE, a, b, SUF",
    "prefix/suffix 应用 separator 连接"
  );
  assert.strictEqual(
    tags.formatOutput({ tags: [], caption: "只有描述", output: base }),
    "只有描述",
    "无 tags 但有 caption 时应输出 caption"
  );
});

test("tags: formatOutput caption / tags_caption 模式", () => {
  const tags = requireLib("tags.js");
  const out = (mode) => ({ mode, separator: ", ", prefix: "", suffix: "", customTemplate: "{tags}" });
  assert.strictEqual(
    tags.formatOutput({ tags: ["a"], caption: "一只猫", output: out("caption") }),
    "一只猫",
    "caption 模式应优先输出 caption"
  );
  assert.strictEqual(
    tags.formatOutput({ tags: ["a", "b"], caption: "", output: out("caption") }),
    "a b",
    "caption 为空时应用空格连接 tags"
  );
  assert.strictEqual(
    tags.formatOutput({ tags: ["a", "b"], caption: "cap", output: out("tags_caption") }),
    "a, b\ncap",
    "tags_caption 应为 tagsLine + 换行 + caption"
  );
  assert.strictEqual(
    tags.formatOutput({ tags: ["a", "b"], caption: "", output: out("tags_caption") }),
    "a, b",
    "tags_caption 无 caption 时只输出 tagsLine"
  );
});

test("tags: formatOutput json 模式（忽略 prefix/suffix）", () => {
  const tags = requireLib("tags.js");
  const output = {
    mode: "json",
    separator: ", ",
    prefix: "PRE",
    suffix: "SUF",
    customTemplate: "{tags}",
  };
  const text = tags.formatOutput({ tags: ["a", "b"], caption: "cap", output });
  const parsed = JSON.parse(text);
  assert.deepStrictEqual(parsed, { tags: ["a", "b"], caption: "cap" }, "json 模式应输出 {tags,caption} JSON");
  assert.ok(!text.includes("PRE"), "json 模式应忽略 prefix");
  assert.ok(!text.includes("SUF"), "json 模式应忽略 suffix");
});

test("tags: formatOutput custom 模板（{tags}/{caption}/{raw}）", () => {
  const tags = requireLib("tags.js");
  const text = tags.formatOutput({
    tags: ["a", "b"],
    caption: "cap",
    structuredRaw: "RAW-TEXT",
    output: { mode: "custom", separator: ", ", prefix: "", suffix: "", customTemplate: "T:{tags}|C:{caption}|R:{raw}" },
  });
  assert.strictEqual(text, "T:a, b|C:cap|R:RAW-TEXT", "custom 模板应替换 {tags}/{caption}/{raw}");
});

test("tags: formatOutput 空结果抛出 EMPTY_TAGS", () => {
  const tags = requireLib("tags.js");
  const output = { mode: "tags", separator: ", ", prefix: "", suffix: "", customTemplate: "{tags}" };
  assert.throws(
    () => tags.formatOutput({ tags: [], caption: "", output }),
    (err) => err && err.code === "EMPTY_TAGS",
    "tags 模式空标签应抛 TaggerError code=EMPTY_TAGS"
  );
  assert.throws(
    () => tags.formatOutput({ tags: [], caption: "", output: Object.assign({}, output, { mode: "caption" }) }),
    (err) => err && err.code === "EMPTY_TAGS",
    "caption 模式空内容应抛 EMPTY_TAGS"
  );
  assert.throws(
    () =>
      tags.formatOutput({
        tags: [],
        caption: "",
        output: { mode: "custom", separator: ", ", prefix: "", suffix: "", customTemplate: "" },
      }),
    (err) => err && typeof err === "object",
    "custom 模板替换后为空应抛错"
  );
});

test("tags: previewText 压成单行并截断加省略号", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.previewText, "function", "tags.js 应导出 previewText");
  assert.strictEqual(tags.previewText("line1\nline2", 120), "line1 line2", "应把换行压成空格");
  const long = tags.previewText("x".repeat(200), 120);
  assert.ok(long.length <= 121, "截断后长度应不超过 maxLen+1");
  assert.ok(long.endsWith("…"), "超长文本应以省略号结尾");
  assert.ok(!long.includes("\n"), "预览应为单行");
});

test("tags: buildMessages 构造 OpenAI 多模态消息（图片在 text 之后）", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(typeof tags.buildMessages, "function", "tags.js 应导出 buildMessages");
  const messages = tags.buildMessages({
    systemPrompt: "SYS",
    userPrompt: "USER",
    imageDataUrl: "data:image/png;base64,AAAA",
  });
  assert.ok(Array.isArray(messages) && messages.length === 2, "应返回 2 条消息");
  assert.strictEqual(messages[0].role, "system", "第一条应为 system");
  assert.strictEqual(messages[0].content, "SYS", "system content 应一致");
  assert.strictEqual(messages[1].role, "user", "第二条应为 user");
  const parts = messages[1].content;
  assert.ok(Array.isArray(parts) && parts.length === 2, "user content 应是 text + image_url 两段");
  assert.strictEqual(parts[0].type, "text", "第一段应为 text");
  assert.strictEqual(parts[0].text, "USER", "text 段内容应一致");
  assert.strictEqual(parts[1].type, "image_url", "第二段应为 image_url");
  assert.strictEqual(parts[1].image_url.url, "data:image/png;base64,AAAA", "image_url.url 应一致");
});

// ===========================================================================
// lib/lmstudio.js
// ===========================================================================

test("lmstudio: normalizeBaseUrl 用例（SPEC 3.2/4）", () => {
  const lmstudio = requireLib("lmstudio.js");
  assert.strictEqual(typeof lmstudio.normalizeBaseUrl, "function", "lmstudio.js 应导出 normalizeBaseUrl");
  assert.strictEqual(lmstudio.normalizeBaseUrl(""), "", "空字符串应返回空");
  assert.strictEqual(
    lmstudio.normalizeBaseUrl("127.0.0.1:1234"),
    "http://127.0.0.1:1234",
    "无协议前缀应补 http://"
  );
  assert.strictEqual(
    lmstudio.normalizeBaseUrl("http://127.0.0.1:1234/v1/"),
    "http://127.0.0.1:1234",
    "应去尾部 / 与 /v1"
  );
  assert.strictEqual(
    lmstudio.normalizeBaseUrl("  http://127.0.0.1:1234/  "),
    "http://127.0.0.1:1234",
    "应去空白与尾部斜杠"
  );
  assert.strictEqual(
    lmstudio.normalizeBaseUrl("https://example.com/v1"),
    "https://example.com",
    "https 应保留并去掉 /v1"
  );
});

test("lmstudio: LMStudioClient 构造与实例方法（不发请求）", () => {
  const lmstudio = requireLib("lmstudio.js");
  assert.strictEqual(typeof lmstudio.LMStudioClient, "function", "lmstudio.js 应导出 LMStudioClient");
  const client = new lmstudio.LMStudioClient({ baseUrl: "127.0.0.1:1234", apiKey: "k" });
  assert.strictEqual(client.baseUrl, "http://127.0.0.1:1234", "构造时应规范化 baseUrl");
  assert.strictEqual(typeof client.listModels, "function", "client 应有 listModels()");
  assert.strictEqual(typeof client.chat, "function", "client 应有 chat()");
  assert.strictEqual(typeof client.ping, "function", "client 应有 ping()");
});

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.body = JSON.stringify({ error: { message } });
  err.data = { error: { message } };
  err.response = { status };
  return err;
}

test("lmstudio: classifyError 连接类错误（ECONNREFUSED / 超时）", () => {
  const lmstudio = requireLib("lmstudio.js");
  assert.strictEqual(typeof lmstudio.classifyError, "function", "lmstudio.js 应导出 classifyError");
  const baseUrl = "http://127.0.0.1:1234";
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1234"), {
    code: "ECONNREFUSED",
  });
  const c1 = lmstudio.classifyError(refused, { baseUrl });
  assert.strictEqual(c1.kind, "connection", "ECONNREFUSED 应分类为 connection");
  assert.strictEqual(c1.retryable, true, "连接错误应可重试");
  assert.ok(typeof c1.hint === "string" && c1.hint.includes("LM Studio"), "连接错误 hint 应提示检查 LM Studio");
  assert.ok(c1.hint.includes("1234"), "连接错误 hint 应提示默认端口 1234");

  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), {
    name: "TimeoutError",
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  const c2 = lmstudio.classifyError(timeout, { baseUrl });
  assert.strictEqual(c2.kind, "connection", "超时应分类为 connection");
  assert.strictEqual(c2.retryable, true, "超时应可重试");
});

test("lmstudio: classifyError HTTP 错误分类", () => {
  const lmstudio = requireLib("lmstudio.js");
  const baseUrl = "http://127.0.0.1:1234";

  const auth = lmstudio.classifyError(makeHttpError(401, "Unauthorized"), { baseUrl });
  assert.strictEqual(auth.kind, "auth", "401 应为 auth");
  assert.strictEqual(auth.retryable, false, "401 不应重试");
  assert.ok(/API Key/i.test(auth.hint || ""), "401 hint 应提示 API Key");

  const notLoaded = lmstudio.classifyError(
    makeHttpError(400, "Model 'mock-vlm-7b' is not loaded. Please load the model in LM Studio or enable JIT model loading."),
    { baseUrl }
  );
  assert.strictEqual(notLoaded.kind, "model_not_loaded", "400+not loaded 应为 model_not_loaded");
  assert.strictEqual(notLoaded.retryable, false, "模型未加载不应重试");
  assert.ok((notLoaded.hint || "").includes("加载"), "模型未加载 hint 应包含「加载」指引");

  const notFound = lmstudio.classifyError(makeHttpError(404, "Model 'nope' not found."), { baseUrl });
  assert.strictEqual(notFound.kind, "model_not_found", "404 应为 model_not_found");
  assert.strictEqual(notFound.retryable, false, "模型不存在不应重试");

  const structured = lmstudio.classifyError(
    makeHttpError(400, "response_format is not supported by this model"),
    { baseUrl }
  );
  assert.strictEqual(structured.kind, "structured_unsupported", "400+response_format 应为 structured_unsupported");
  assert.strictEqual(structured.retryable, false, "结构化不支持不应重试");

  const rate = lmstudio.classifyError(makeHttpError(429, "Too Many Requests"), { baseUrl });
  assert.strictEqual(rate.kind, "rate_limited", "429 应为 rate_limited");
  assert.strictEqual(rate.retryable, true, "429 应可重试");

  const server = lmstudio.classifyError(makeHttpError(500, "Internal Server Error"), { baseUrl });
  assert.strictEqual(server.kind, "server_error", "5xx 应为 server_error");
  assert.strictEqual(server.retryable, true, "5xx 应可重试");

  const other = lmstudio.classifyError(makeHttpError(418, "I am a teapot"), { baseUrl });
  assert.strictEqual(other.kind, "http", "其它状态码应为 http");
  assert.strictEqual(other.retryable, false, "4xx（非 429）不应重试");
});

// ===========================================================================
// lib/discover.js
// ===========================================================================

test("discover: 递归扫描 fixtures（字段/计数/自然排序/跳过隐藏目录）", async () => {
  const discover = requireLib("discover.js");
  assert.strictEqual(typeof discover.discoverImages, "function", "discover.js 应导出 discoverImages");
  assert.ok(Array.isArray(discover.IMAGE_EXTENSIONS), "discover.js 应导出 IMAGE_EXTENSIONS 数组");
  for (const ext of ["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"]) {
    assert.ok(discover.IMAGE_EXTENSIONS.includes(ext), `IMAGE_EXTENSIONS 应包含 ${ext}`);
  }

  const root = mkTmp("discover");
  const fixtures = createFixtures(root);
  // 隐藏目录 / node_modules 中的图片不应被扫描
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "junk.png"), makePng());
  fs.mkdirSync(path.join(root, ".hidden"), { recursive: true });
  fs.writeFileSync(path.join(root, ".hidden", "hidden.png"), makePng());

  const result = await discover.discoverImages({ folder: root, recursive: true });
  assert.strictEqual(
    path.resolve(result.folder).toLowerCase(),
    path.resolve(root).toLowerCase(),
    "返回的 folder 应为绝对路径回显"
  );
  assert.strictEqual(result.total, fixtures.expectedTotal, `递归扫描 total 应为 ${fixtures.expectedTotal}`);
  assert.strictEqual(result.images.length, fixtures.expectedTotal, "未设置 limit 时 images 应包含全部图片");
  assert.ok(Array.isArray(result.warnings), "应返回 warnings 数组");
  const scanned = result.images.map((item) => item.path.toLowerCase());
  for (const image of fixtures.images) {
    assert.ok(scanned.includes(image.path.toLowerCase()), `扫描结果应包含 ${image.path}`);
  }
  assert.ok(
    !scanned.some((item) => item.endsWith("junk.png") || item.endsWith("hidden.png")),
    "应跳过 node_modules 与隐藏目录中的图片"
  );

  for (const item of result.images) {
    assert.ok(path.isAbsolute(item.path), "path 应为绝对路径");
    assert.ok(typeof item.relPath === "string" && item.relPath.length > 0, "relPath 应为非空字符串");
    assert.ok(typeof item.name === "string" && item.name.length > 0, "name 应为非空字符串");
    assert.strictEqual(
      item.ext.toLowerCase().replace(/^\./, ""),
      path.extname(item.path).toLowerCase().replace(/^\./, ""),
      "ext 应与文件扩展名一致"
    );
    assert.ok(typeof item.size === "number" && item.size > 0, "size 应为正数");
  }

  const relPaths = result.images.map((item) => item.relPath);
  const expectedOrder = relPaths
    .slice()
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
  assert.deepStrictEqual(relPaths, expectedOrder, "images 应按 relPath 自然排序");
});

test("discover: 跳过内嵌 tagger 应用目录但保留普通子目录", async () => {
  const discover = requireLib("discover.js");
  const root = mkTmp("discover-embedded-tagger");
  fs.writeFileSync(path.join(root, "keep.png"), makePng());
  // 模拟内嵌的 tagger 工具目录（同时包含 server.js / package.json / lib/discover.js）
  const embedded = path.join(root, "tagger");
  fs.mkdirSync(path.join(embedded, "lib"), { recursive: true });
  fs.writeFileSync(path.join(embedded, "server.js"), "// mock");
  fs.writeFileSync(path.join(embedded, "package.json"), "{}");
  fs.writeFileSync(path.join(embedded, "lib", "discover.js"), "// mock");
  fs.writeFileSync(path.join(embedded, "sample.png"), makePng());
  // 普通名叫 custom_tagger 的数据集目录仍应扫描
  const normalSub = path.join(root, "normal_dir");
  fs.mkdirSync(normalSub, { recursive: true });
  fs.writeFileSync(path.join(normalSub, "sub.png"), makePng());

  const result = await discover.discoverImages({ folder: root, recursive: true });
  const names = result.images.map((it) => it.name).sort();
  assert.deepStrictEqual(names, ["keep.png", "sub.png"], "应跳过内嵌 tagger 应用目录中的图片");
});

test("discover: extensions 过滤 / limit / total 语义", async () => {
  const discover = requireLib("discover.js");
  const root = mkTmp("discover-filter");
  const fixtures = createFixtures(root);
  const pngCount = fixtures.images.filter((item) => /\.png$/i.test(item.relPath)).length;
  const rootCount = fixtures.images.filter((item) => !item.relPath.includes(path.sep)).length;

  const pngOnly = await discover.discoverImages({ folder: root, recursive: true, extensions: ["png"] });
  assert.strictEqual(pngOnly.total, pngCount, `extensions=["png"] 时 total 应为 ${pngCount}`);
  assert.ok(
    pngOnly.images.every((item) => item.path.toLowerCase().endsWith(".png")),
    "extensions 过滤后只应包含 png"
  );

  const limited = await discover.discoverImages({ folder: root, recursive: true, limit: 3 });
  assert.strictEqual(limited.images.length, 3, "limit=3 时 images 应截断为 3");
  assert.strictEqual(limited.total, fixtures.expectedTotal, "limit 只截断 images，total 应保留全量");

  const flat = await discover.discoverImages({ folder: root, recursive: false });
  assert.strictEqual(flat.total, rootCount, `recursive=false 时 total 应为根目录 ${rootCount} 张`);
  assert.ok(
    flat.images.every((item) => !item.relPath.includes(path.sep)),
    "recursive=false 时不应包含子目录图片"
  );
});

test("discover: 无效目录抛 TaggerError code=FOLDER_INVALID", async () => {
  const discover = requireLib("discover.js");
  const root = mkTmp("discover-bad");
  const missing = path.join(root, "does-not-exist");
  await assert.rejects(
    discover.discoverImages({ folder: missing, recursive: true }),
    (err) => err && err.code === "FOLDER_INVALID",
    "不存在的目录应抛 code=FOLDER_INVALID"
  );
});

test("discover: txtPathForImage 返回同目录同名 .txt", () => {
  const discover = requireLib("discover.js");
  assert.strictEqual(typeof discover.txtPathForImage, "function", "discover.js 应导出 txtPathForImage");
  const png = path.join("C:", "some dir", "b 中文 名称.png");
  assert.strictEqual(
    discover.txtPathForImage(png),
    path.join("C:", "some dir", "b 中文 名称.txt"),
    "txt 路径应为同目录同名 .txt（支持中文/空格）"
  );
  assert.strictEqual(
    discover.txtPathForImage(path.join("C:", "x", "photo.JPG")),
    path.join("C:", "x", "photo.txt"),
    "大写扩展名也应替换为 .txt"
  );
});

// ===========================================================================
// lib/dirs.js
// ===========================================================================

test("dirs: listDirectory 返回子目录/parent/name（自然排序）", async () => {
  const dirs = requireLib("dirs.js");
  assert.strictEqual(typeof dirs.listDirectory, "function", "dirs.js 应导出 listDirectory");
  const root = mkTmp("dirs");
  fs.mkdirSync(path.join(root, "alpha"));
  fs.mkdirSync(path.join(root, "beta"));
  fs.mkdirSync(path.join(root, "nested", "child"), { recursive: true });

  const result = await dirs.listDirectory({ path: root });
  assert.ok(result.error == null, "正常目录 error 应为 null");
  assert.strictEqual(
    path.resolve(result.path).toLowerCase(),
    path.resolve(root).toLowerCase(),
    "path 应为绝对路径回显"
  );
  assert.strictEqual(result.name, path.basename(root), "name 应为目录名");
  assert.strictEqual(
    path.resolve(result.parent).toLowerCase(),
    path.dirname(path.resolve(root)).toLowerCase(),
    "parent 应为上级目录"
  );
  const names = result.dirs.map((item) => item.name);
  assert.deepStrictEqual(names, ["alpha", "beta", "nested"], "只返回子目录并按自然排序");
  for (const item of result.dirs) {
    assert.ok(path.isAbsolute(item.path), "子目录 path 应为绝对路径");
    assert.ok(fs.existsSync(item.path), "子目录 path 应真实存在");
  }
});

test("dirs: listDrives 非空且结构正确", async () => {
  const dirs = requireLib("dirs.js");
  assert.strictEqual(typeof dirs.listDrives, "function", "dirs.js 应导出 listDrives");
  const drives = await dirs.listDrives();
  assert.ok(Array.isArray(drives) && drives.length >= 1, "应探测到至少一个驱动器");
  for (const drive of drives) {
    assert.ok(typeof drive.name === "string" && drive.name.length > 0, "驱动器应有 name");
    assert.ok(typeof drive.path === "string" && drive.path.length > 0, "驱动器应有 path");
  }
});

test("dirs: 不可读路径返回 error 且 dirs 为空", async () => {
  const dirs = requireLib("dirs.js");
  const root = mkTmp("dirs-bad");
  const missing = path.join(root, "no-such-folder");
  const result = await dirs.listDirectory({ path: missing });
  assert.ok(result.error && typeof result.error.message === "string", "不可读路径应返回 error.message");
  assert.deepStrictEqual(result.dirs, [], "不可读路径 dirs 应为空");
  assert.strictEqual(
    path.resolve(result.path).toLowerCase(),
    path.resolve(missing).toLowerCase(),
    "不可读路径 path 应原样回显"
  );
});

test("dirs: 空路径默认用户主目录 / homeDir / shortcuts", async () => {
  const dirs = requireLib("dirs.js");
  const home = await dirs.listDirectory({ path: "" });
  assert.ok(typeof home.path === "string" && home.path.length > 0, "path 为空时应返回用户主目录");
  assert.ok(fs.existsSync(home.path), "默认主目录应真实存在");

  assert.strictEqual(typeof dirs.homeDir, "function", "dirs.js 应导出 homeDir");
  const homeDir = await dirs.homeDir();
  assert.ok(typeof homeDir === "string" && fs.existsSync(homeDir), "homeDir() 应返回存在的主目录");

  assert.strictEqual(typeof dirs.shortcuts, "function", "dirs.js 应导出 shortcuts");
  const shortcuts = await dirs.shortcuts();
  assert.ok(Array.isArray(shortcuts), "shortcuts() 应返回数组");
  for (const item of shortcuts) {
    assert.ok(typeof item.name === "string" && typeof item.path === "string", "快捷方式应有 name/path");
    assert.ok(fs.existsSync(item.path), `快捷方式路径应存在: ${item.path}`);
  }
});

// ===========================================================================
// lib/image.js
// ===========================================================================

test("image: getImageMime 扩展名映射（不触发 Pillow 探测）", () => {
  const image = requireLib("image.js");
  assert.strictEqual(typeof image.getImageMime, "function", "image.js 应导出 getImageMime");
  const mapping = {
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    bmp: "image/bmp",
    gif: "image/gif",
    tif: "image/tiff",
    tiff: "image/tiff",
  };
  for (const ext of Object.keys(mapping)) {
    assert.strictEqual(image.getImageMime(ext), mapping[ext], `getImageMime("${ext}") 应为 ${mapping[ext]}`);
  }
  assert.strictEqual(image.getImageMime("exe"), "application/octet-stream", "未知扩展名应为 application/octet-stream");
  assert.strictEqual(image.getImageMime(""), "application/octet-stream", "空扩展名应为 application/octet-stream");
});

test("image: probePillow / resetPillowProbe 已导出（不在本条内探测）", () => {
  const image = requireLib("image.js");
  assert.strictEqual(typeof image.probePillow, "function", "image.js 应导出 probePillow");
  assert.strictEqual(typeof image.resetPillowProbe, "function", "image.js 应导出 resetPillowProbe");
  assert.strictEqual(typeof image.readImageDataUrl, "function", "image.js 应导出 readImageDataUrl");
});

test("image: readImageDataUrl 关闭缩放时返回原图 data URL", async () => {
  const image = requireLib("image.js");
  const dir = mkTmp("image-read");
  const file = path.join(dir, "a.png");
  const bytes = makePng({ width: 10, height: 12, seed: 7 });
  fs.writeFileSync(file, bytes);
  const result = await image.readImageDataUrl(file, {
    resize: { enabled: false, maxSide: 64, quality: 80 },
    maxFileMB: 25,
  });
  assert.strictEqual(result.mime, "image/png", "png 的 mime 应为 image/png");
  assert.strictEqual(result.resized, false, "resize.enabled=false 时不应缩放");
  assert.strictEqual(result.bytes, bytes.length, "bytes 应为原文件字节数");
  assert.strictEqual(result.originalBytes, bytes.length, "originalBytes 应为原文件字节数");
  assert.ok(result.dataUrl.startsWith("data:image/png;base64,"), "dataUrl 应为 data:image/png;base64 前缀");
  const decoded = Buffer.from(result.dataUrl.slice(result.dataUrl.indexOf(",") + 1), "base64");
  assert.ok(decoded.equals(bytes), "dataUrl 解码后应与原文件字节一致");
});

test("image: readImageDataUrl 超过 maxFileMB 抛 ImageError TOO_LARGE", async () => {
  const image = requireLib("image.js");
  const dir = mkTmp("image-large");
  const file = path.join(dir, "big.png");
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 4096, 7));
  await assert.rejects(
    image.readImageDataUrl(file, { resize: { enabled: false }, maxFileMB: 1 }),
    (err) => err && err.code === "TOO_LARGE" && /过大/.test(String(err.message)),
    "超过大小上限应抛 code=TOO_LARGE 且消息包含「过大」"
  );
});

test("image: resizeWithPillow 对透明 RGBA PNG 合成白底而非黑底", async () => {
  const image = requireLib("image.js");
  const pillow = await image.probePillow();
  if (!pillow.available || !pillow.python) skip("系统未安装 Python+Pillow");
  const dir = mkTmp("image-alpha-white");
  const src = path.join(dir, "transparent.png");
  const makeTransparentScript = [
    "import sys",
    "from PIL import Image",
    "im = Image.new('RGBA', (16, 16), (0, 0, 0, 0))",
    "im.save(sys.argv[1], 'PNG')",
  ].join("\n");
  const created = await image.runProcess(pillow.python, ["-c", makeTransparentScript, src], { timeoutMs: 10000 });
  assert.strictEqual(created.code, 0, "应能生成测试用透明 PNG");

  const resized = await image.resizeWithPillow(pillow.python, src, { maxSide: 8, quality: 95 });
  assert.ok(resized && resized.ok && Buffer.isBuffer(resized.buffer), "resizeWithPillow 应返回成功 buffer");
  const outJpg = path.join(dir, "out.jpg");
  fs.writeFileSync(outJpg, resized.buffer);
  const checkScript = [
    "import sys",
    "from PIL import Image",
    "r, g, b = Image.open(sys.argv[1]).getpixel((0, 0))",
    "print(f'{r},{g},{b}')",
  ].join("\n");
  const checked = await image.runProcess(pillow.python, ["-c", checkScript, outJpg], { timeoutMs: 10000 });
  assert.strictEqual(checked.code, 0, "应能读取缩放输出 JPEG 像素");
  const [r, g, b] = checked.stdout.trim().split(",").map(Number);
  assert.ok(r >= 250 && g >= 250 && b >= 250, `透明底缩放后应为纯白而非黑底，实际 RGB=(${r},${g},${b})`);
});

// ===========================================================================
// lib/optimize.js（标签优化模式纯函数；SPEC 15.3）
// ===========================================================================

/** optimize 测试用：默认 optimize 配置（每次调用返回新对象）。 */
function defaultOptimizeConfig() {
  return requireLib("config.js").defaultConfig().optimize;
}

/** 从 OpenAI message 中取出纯文本（兼容字符串 content 与 text 分段数组）。 */
function messageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

test("optimize: 导出完整，STAGES 顺序/字段与 COMPARE_SCHEMA 结构符合 SPEC 15.3", () => {
  const optimize = requireLib("optimize.js");
  for (const name of [
    "STAGES",
    "COMPARE_SCHEMA",
    "fillTemplate",
    "buildGenerateMessages",
    "buildCompareMessages",
    "buildMergeMessages",
    "readExistingText",
    "extractExistingTags",
    "parseComparison",
    "computeTagDiff",
    "cleanGeneratedPrompt",
  ]) {
    assert.notStrictEqual(optimize[name], undefined, `optimize.js 应导出 ${name}`);
  }
  assert.ok(Array.isArray(optimize.STAGES), "STAGES 应为数组");
  assert.deepStrictEqual(
    optimize.STAGES,
    [
      { key: "generate", n: 1, label: "生成提示词" },
      { key: "compare", n: 2, label: "对比已有 txt" },
      { key: "merge", n: 3, label: "融合生成标签" },
    ],
    "STAGES 顺序/字段/中文标签应与 SPEC 15.3 完全一致"
  );

  const schema = optimize.COMPARE_SCHEMA;
  assert.ok(schema && typeof schema === "object", "COMPARE_SCHEMA 应为对象");
  assert.strictEqual(schema.type, "object", "COMPARE_SCHEMA.type 应为 object");
  assert.strictEqual(schema.additionalProperties, false, "COMPARE_SCHEMA.additionalProperties 应为 false");
  assert.ok(schema.properties && typeof schema.properties === "object", "COMPARE_SCHEMA 应有 properties");
  const expectedKeys = ["generatedTags", "keepTags", "missingTags", "conflictTags", "analysis"];
  assert.deepStrictEqual(
    Object.keys(schema.properties).sort(),
    expectedKeys.slice().sort(),
    "COMPARE_SCHEMA.properties 应仅包含 5 个规定字段"
  );
  for (const key of ["generatedTags", "keepTags", "missingTags", "conflictTags"]) {
    assert.deepStrictEqual(
      schema.properties[key],
      { type: "array", items: { type: "string" } },
      `${key} 应为字符串数组`
    );
  }
  assert.deepStrictEqual(schema.properties.analysis, { type: "string" }, "analysis 应为字符串");
  assert.ok(Array.isArray(schema.required), "COMPARE_SCHEMA.required 应为数组");
  assert.deepStrictEqual(
    schema.required.slice().sort(),
    expectedKeys.slice().sort(),
    "5 个字段全部应为 required"
  );
});

test("optimize: fillTemplate 替换占位符；无占位符时自动追加完整上下文", () => {
  const optimize = requireLib("optimize.js");
  const vars = {
    generatedPrompt: "a girl under cherry blossoms",
    existingText: "old_tag_1, old_tag_2",
    existingTags: ["old_tag_1", "old_tag_2"],
    comparison: '{"analysis":"looks good"}',
  };
  const filled = optimize.fillTemplate(
    "G={generated_prompt}\nE={existing_text}\nT={existing_tags}\nC={comparison}\nT2={existing_tags}",
    vars
  );
  assert.ok(filled.includes("G=a girl under cherry blossoms"), "应替换 {generated_prompt}");
  assert.ok(filled.includes("E=old_tag_1, old_tag_2"), "应替换 {existing_text}");
  assert.ok(filled.includes("T=old_tag_1, old_tag_2"), "应把 existingTags 数组替换为逗号列表");
  assert.ok(filled.includes("T2=old_tag_1, old_tag_2"), "同一占位符出现多次应全部替换");
  assert.ok(filled.includes('C={"analysis":"looks good"}'), "应替换 {comparison}");
  assert.ok(
    !/\{(generated_prompt|existing_text|existing_tags|comparison)\}/.test(filled),
    "所有占位符都应被替换，不应残留字面量"
  );

  // 含至少一个占位符时：只替换出现的占位符，不自动追加其它上下文
  const partial = optimize.fillTemplate("ONLY {existing_tags}", vars);
  assert.strictEqual(partial, "ONLY old_tag_1, old_tag_2", "含占位符的模板不应自动追加完整上下文");
  assert.ok(!partial.includes("a girl under cherry blossoms"), "未引用的上下文不应被追加");

  // 不含任何占位符时：保留自定义提示词，并把完整上下文附在末尾
  const appended = optimize.fillTemplate("CUSTOM COMPARE INSTRUCTION", vars);
  assert.ok(appended.startsWith("CUSTOM COMPARE INSTRUCTION"), "无占位符时应保留自定义提示词文本");
  for (const expected of ["a girl under cherry blossoms", "old_tag_1, old_tag_2", '{"analysis":"looks good"}']) {
    assert.ok(appended.includes(expected), `无占位符模板应自动附加上下文：${expected}`);
  }
  const emptyTags = optimize.fillTemplate("T={existing_tags}", { existingTags: [] });
  assert.ok(emptyTags.length > 0 && !emptyTags.includes("{existing_tags}"), "空 existingTags 也应完成替换");
});

test("optimize: buildGenerateMessages 带图且 image_url 位于 content 最后", () => {
  const optimize = requireLib("optimize.js");
  const opt = {
    promptGen: { systemPrompt: "GEN-SYS", userPrompt: "GEN-USER: describe the image." },
    compare: { systemPrompt: "CMP-SYS", userPrompt: "CMP {generated_prompt}" },
    merge: { systemPrompt: "MRG-SYS", userPrompt: "MRG {generated_prompt}" },
  };
  const dataUrl = "data:image/png;base64,AAAA";
  const messages = optimize.buildGenerateMessages({ optimize: opt, imageDataUrl: dataUrl });
  assert.ok(Array.isArray(messages) && messages.length === 2, "应返回 system + user 两条消息");
  assert.strictEqual(messages[0].role, "system", "第一条应为 system");
  assert.strictEqual(messages[0].content, "GEN-SYS", "systemPrompt 应来自 optimize.promptGen");
  assert.strictEqual(messages[1].role, "user", "第二条应为 user");
  const parts = messages[1].content;
  assert.ok(Array.isArray(parts) && parts.length === 2, "user content 应为 text + image_url 两段");
  assert.strictEqual(parts[0].type, "text", "第一段应为 text");
  assert.ok(parts[0].text.includes("GEN-USER"), "user 文本应来自 optimize.promptGen.userPrompt");
  assert.strictEqual(parts[1].type, "image_url", "image_url 应为最后一段");
  assert.strictEqual(parts[1].image_url.url, dataUrl, "image_url.url 应为传入的 data URL");

  // 未传图片时不应有 image_url 段
  const noImage = optimize.buildGenerateMessages({ optimize: opt, imageDataUrl: "" });
  assert.ok(
    noImage[1].content.every((part) => part.type !== "image_url"),
    "无图片数据时不应生成 image_url 段"
  );

  // 默认配置：提示词非空
  const withDefaults = optimize.buildGenerateMessages({
    optimize: defaultOptimizeConfig(),
    imageDataUrl: dataUrl,
  });
  assert.ok(messageText(withDefaults[1]).trim().length > 0, "默认步骤 1 用户提示词不应为空");
  assert.strictEqual(
    withDefaults[1].content[withDefaults[1].content.length - 1].type,
    "image_url",
    "默认配置下 image_url 仍应在最后"
  );
});

test("optimize: buildCompareMessages 不带图并填充生成提示词/已有文本/已有标签", () => {
  const optimize = requireLib("optimize.js");
  const opt = {
    promptGen: { systemPrompt: "GEN-SYS", userPrompt: "GEN" },
    compare: {
      systemPrompt: "CMP-SYS",
      userPrompt: "CMP generated=[{generated_prompt}] text=[{existing_text}] tags=[{existing_tags}]",
    },
    merge: { systemPrompt: "MRG-SYS", userPrompt: "MRG" },
  };
  const messages = optimize.buildCompareMessages({
    optimize: opt,
    generatedPrompt: "gen prompt here",
    existingText: "old_a, old_b",
    existingTags: ["old_a", "old_b"],
  });
  assert.ok(Array.isArray(messages) && messages.length === 2, "应返回 system + user 两条消息");
  assert.strictEqual(messages[0].role, "system", "第一条应为 system");
  assert.strictEqual(messages[0].content, "CMP-SYS", "systemPrompt 应来自 optimize.compare");
  assert.strictEqual(messages[1].role, "user", "第二条应为 user");
  const userText = messageText(messages[1]);
  assert.ok(userText.includes("gen prompt here"), "应填充 {generated_prompt}");
  assert.ok(userText.includes("old_a, old_b"), "应填充 {existing_text} 与 {existing_tags}");
  assert.ok(
    !/\{(generated_prompt|existing_text|existing_tags)\}/.test(userText),
    "compare 占位符应全部替换"
  );
  assert.ok(!JSON.stringify(messages).includes("image_url"), "步骤 2 对比请求不应带图");

  // 无占位符的自定义提示词：自动附加上下文
  const custom = optimize.buildCompareMessages({
    optimize: { ...opt, compare: { systemPrompt: "CMP-SYS2", userPrompt: "CUSTOM COMPARE" } },
    generatedPrompt: "gen-X",
    existingText: "exist-Y",
    existingTags: ["tag-Z"],
  });
  const customText = messageText(custom[1]);
  assert.ok(customText.startsWith("CUSTOM COMPARE"), "无占位符时应保留自定义提示词");
  for (const value of ["gen-X", "exist-Y", "tag-Z"]) {
    assert.ok(customText.includes(value), `无占位符的 compare 模板应附加 ${value}`);
  }
  assert.ok(!JSON.stringify(custom).includes("image_url"), "自定义 compare 提示词同样不应带图");

  // 默认配置：占位符全部被真实值替换
  const def = optimize.buildCompareMessages({
    optimize: defaultOptimizeConfig(),
    generatedPrompt: "DEFAULT-GEN-VALUE",
    existingText: "DEFAULT-EXIST-VALUE",
    existingTags: ["default-tag"],
  });
  const defText = messageText(def[1]);
  for (const value of ["DEFAULT-GEN-VALUE", "DEFAULT-EXIST-VALUE", "default-tag"]) {
    assert.ok(defText.includes(value), `默认 compare 提示词应填充 ${value}`);
  }
  assert.ok(
    !/\{(generated_prompt|existing_text|existing_tags|comparison)\}/.test(defText),
    "默认 compare 提示词不应残留占位符"
  );
  assert.ok(!JSON.stringify(def).includes("image_url"), "默认 compare 提示词不应带图");
});

test("optimize: buildMergeMessages 带图（image_url 最后）并填充对比等全部上下文", () => {
  const optimize = requireLib("optimize.js");
  const opt = {
    promptGen: { systemPrompt: "GEN-SYS", userPrompt: "GEN" },
    compare: { systemPrompt: "CMP-SYS", userPrompt: "CMP" },
    merge: {
      systemPrompt: "MRG-SYS",
      userPrompt: "MRG G=[{generated_prompt}] E=[{existing_text}] T=[{existing_tags}] C=[{comparison}]",
    },
  };
  const dataUrl = "data:image/png;base64,BBBB";
  const comparisonText =
    '{"generatedTags":["g1"],"keepTags":["k1"],"missingTags":["m1"],"conflictTags":["c1"],"analysis":"analysis-1"}';
  const messages = optimize.buildMergeMessages({
    optimize: opt,
    generatedPrompt: "gen-merge",
    existingText: "existing-merge",
    existingTags: ["tag-a", "tag-b"],
    comparison: comparisonText,
    imageDataUrl: dataUrl,
  });
  assert.ok(Array.isArray(messages) && messages.length === 2, "应返回 system + user 两条消息");
  assert.strictEqual(messages[0].role, "system", "第一条应为 system");
  assert.strictEqual(messages[0].content, "MRG-SYS", "systemPrompt 应来自 optimize.merge");
  assert.strictEqual(messages[1].role, "user", "第二条应为 user");
  const parts = messages[1].content;
  assert.ok(Array.isArray(parts) && parts.length === 2, "user content 应为 text + image_url 两段");
  assert.strictEqual(parts[0].type, "text", "第一段应为 text");
  const userText = parts[0].text;
  for (const value of ["gen-merge", "existing-merge", "tag-a, tag-b", comparisonText]) {
    assert.ok(userText.includes(value), `merge 提示词应填充 ${value}`);
  }
  assert.ok(
    !/\{(generated_prompt|existing_text|existing_tags|comparison)\}/.test(userText),
    "merge 占位符应全部替换"
  );
  assert.strictEqual(parts[parts.length - 1].type, "image_url", "image_url 应为最后一个 content part");
  assert.strictEqual(parts[parts.length - 1].image_url.url, dataUrl, "image_url.url 应一致");

  // 无占位符的自定义提示词：自动附加上下文（含 comparison）
  const custom = optimize.buildMergeMessages({
    optimize: { ...opt, merge: { systemPrompt: "MRG-SYS2", userPrompt: "CUSTOM MERGE" } },
    generatedPrompt: "gen-X",
    existingText: "exist-Y",
    existingTags: ["tag-Z"],
    comparison: "cmp-Z",
    imageDataUrl: dataUrl,
  });
  const customText = custom[1].content[0].text;
  assert.ok(customText.startsWith("CUSTOM MERGE"), "无占位符时应保留自定义提示词");
  for (const value of ["gen-X", "exist-Y", "tag-Z", "cmp-Z"]) {
    assert.ok(customText.includes(value), `无占位符的 merge 模板应附加 ${value}`);
  }
  assert.strictEqual(
    custom[1].content[custom[1].content.length - 1].type,
    "image_url",
    "自定义 merge 提示词图片仍应在最后"
  );

  // 默认配置：占位符全部被真实值替换（含 comparison）
  const def = optimize.buildMergeMessages({
    optimize: defaultOptimizeConfig(),
    generatedPrompt: "DEF-GEN-VALUE",
    existingText: "DEF-EXIST-VALUE",
    existingTags: ["def-tag"],
    comparison: "DEF-COMPARISON-VALUE",
    imageDataUrl: dataUrl,
  });
  const defText = def[1].content[0].text;
  for (const value of ["DEF-GEN-VALUE", "DEF-EXIST-VALUE", "def-tag", "DEF-COMPARISON-VALUE"]) {
    assert.ok(defText.includes(value), `默认 merge 提示词应填充 ${value}`);
  }
  assert.ok(
    !/\{(generated_prompt|existing_text|existing_tags|comparison)\}/.test(defText),
    "默认 merge 提示词不应残留占位符"
  );
  assert.strictEqual(
    def[1].content[def[1].content.length - 1].type,
    "image_url",
    "默认 merge 图片应在最后"
  );
});

test("optimize: readExistingText 缺失/空文件/正常/截断（fullText 保留原文）", async () => {
  const optimize = requireLib("optimize.js");
  const dir = mkTmp("optimize-read");

  // 缺失文件（ENOENT）
  const missing = await optimize.readExistingText(path.join(dir, "missing.txt"), 1000);
  assert.strictEqual(missing.exists, false, "缺失文件 exists 应为 false");
  assert.strictEqual(missing.text, "", "缺失文件 text 应为空");
  assert.strictEqual(missing.fullText, "", "缺失文件 fullText 应为空");
  assert.strictEqual(missing.rawLength, 0, "缺失文件 rawLength 应为 0");
  assert.strictEqual(missing.truncated, false, "缺失文件 truncated 应为 false");
  assert.strictEqual(missing.empty, true, "缺失文件 empty 应为 true");

  // 空文件
  const emptyPath = path.join(dir, "empty.txt");
  fs.writeFileSync(emptyPath, "", "utf8");
  const empty = await optimize.readExistingText(emptyPath, 1000);
  assert.strictEqual(empty.exists, true, "空文件 exists 应为 true");
  assert.strictEqual(empty.empty, true, "空文件 empty 应为 true");
  assert.strictEqual(empty.text, "", "空文件 text 应为空");
  assert.strictEqual(empty.fullText, "", "空文件 fullText 应为空");
  assert.strictEqual(empty.truncated, false, "空文件 truncated 应为 false");
  assert.strictEqual(empty.rawLength, 0, "空文件 rawLength 应为 0");

  // 正常文件
  const normalPath = path.join(dir, "normal.txt");
  const normalContent = "mock_tag_a, mock_old_tag\n";
  fs.writeFileSync(normalPath, normalContent, "utf8");
  const normal = await optimize.readExistingText(normalPath, 1000);
  assert.strictEqual(normal.exists, true, "正常文件 exists 应为 true");
  assert.strictEqual(normal.empty, false, "正常文件 empty 应为 false");
  assert.strictEqual(normal.truncated, false, "内容未超限时 truncated 应为 false");
  assert.strictEqual(normal.text, normalContent, "未截断时 text 应等于原文");
  assert.strictEqual(normal.fullText, normalContent, "fullText 应等于原文");
  assert.strictEqual(normal.rawLength, normalContent.length, "rawLength 应为原文长度");

  // 截断：text 截到 maxChars，fullText 保留完整原文
  const longTags = [];
  for (let i = 1; i <= 40; i += 1) longTags.push("long_tag_" + String(i).padStart(2, "0"));
  const tailTag = "tail_unique_tag_zzz";
  const longContent = longTags.join(", ") + ", " + tailTag + "\n";
  const longPath = path.join(dir, "long.txt");
  fs.writeFileSync(longPath, longContent, "utf8");
  const long = await optimize.readExistingText(longPath, 200);
  assert.strictEqual(long.exists, true, "长文件 exists 应为 true");
  assert.strictEqual(long.truncated, true, "内容超过 maxChars 时 truncated 应为 true");
  assert.strictEqual(long.text.length, 200, "text 应截断为 maxChars=200 个字符");
  assert.strictEqual(long.text, longContent.slice(0, 200), "text 应为原文前 200 个字符");
  assert.strictEqual(long.fullText, longContent, "fullText 应保留完整原文（用于备份）");
  assert.strictEqual(long.rawLength, longContent.length, "rawLength 应为完整原文长度");
  assert.strictEqual(long.empty, false, "截断后 empty 应为 false");
  assert.ok(!long.text.includes(tailTag), "截断后的 text 不应包含尾部标签");

  // 未传 maxChars 时使用 DEFAULTS.optimize.maxExistingChars（12000）
  const defaulted = await optimize.readExistingText(longPath);
  assert.strictEqual(defaulted.truncated, false, "未传 maxChars 时内容不足默认 12000，不应截断");
  assert.strictEqual(defaulted.text, longContent, "默认上限下 text 应为完整内容");

  // 其他读取错误（例如路径是目录）应抛 TaggerError
  const dirAsFile = path.join(dir, "not-a-file");
  fs.mkdirSync(dirAsFile);
  await assert.rejects(
    optimize.readExistingText(dirAsFile, 1000),
    (err) => err && err.code === "EXISTING_READ_FAILED",
    "非 ENOENT 的读取错误应抛出 code=EXISTING_READ_FAILED 的 TaggerError"
  );
});

test("optimize: extractExistingTags 支持多分隔符/前缀/JSON/caption 并大小写不敏感去重", () => {
  const optimize = requireLib("optimize.js");
  assert.deepStrictEqual(optimize.extractExistingTags("cat, dog, bird"), ["cat", "dog", "bird"], "英文逗号分隔");
  assert.deepStrictEqual(optimize.extractExistingTags("cat，dog，bird"), ["cat", "dog", "bird"], "中文逗号分隔");
  assert.deepStrictEqual(optimize.extractExistingTags("cat; dog；bird"), ["cat", "dog", "bird"], "中英文分号分隔");
  assert.deepStrictEqual(optimize.extractExistingTags("cat\ndog\nbird"), ["cat", "dog", "bird"], "换行分隔");
  assert.deepStrictEqual(
    optimize.extractExistingTags("- cat\n* dog\n• bird\n1. fish"),
    ["cat", "dog", "bird", "fish"],
    "markdown bullet 与数字编号前缀应去除"
  );
  assert.deepStrictEqual(optimize.extractExistingTags("tags: cat, dog"), ["cat", "dog"], "tags: 前缀应去除");
  assert.deepStrictEqual(optimize.extractExistingTags("标签：cat，dog"), ["cat", "dog"], "中文「标签：」前缀应去除");
  assert.deepStrictEqual(
    optimize.extractExistingTags('{"tags":["cat","dog"],"caption":"a cat and a dog"}'),
    ["cat", "dog"],
    "JSON 的 tags 数组应被提取"
  );
  assert.deepStrictEqual(
    optimize.extractExistingTags('{"caption":"cat, dog"}'),
    ["cat", "dog"],
    "JSON 无 tags 时应从 caption 提取"
  );
  assert.deepStrictEqual(
    optimize.extractExistingTags("Cat, cat, CAT, dog, Dog"),
    ["Cat", "dog"],
    "大小写不敏感去重并保留首次出现"
  );
  assert.deepStrictEqual(optimize.extractExistingTags(""), [], "空字符串应返回 []");
  assert.deepStrictEqual(optimize.extractExistingTags("   \n\t "), [], "纯空白应返回 []");
  assert.deepStrictEqual(optimize.extractExistingTags(null), [], "null 应返回 []");
  const longClause =
    "She wears a white blazer school uniform jacket over a white collared shirt with a pink striped tie and blue pleated skirt";
  assert.deepStrictEqual(
    optimize.extractExistingTags(`Aoi_Misumi, Aoi_Misumi_school_form, ${longClause}`),
    ["Aoi_Misumi", "Aoi_Misumi_school_form", longClause],
    "超过 80 字符的自然语言子句不应被静默丢弃"
  );
});

test("optimize: parseComparison 支持围栏/snake_case/非数组字段，失败时保留原文", () => {
  const optimize = requireLib("optimize.js");
  const rawJson =
    '{"generatedTags":["g1","g2"],"keepTags":["k1"],"missingTags":["m1"],"conflictTags":["c1"],"analysis":" 分析结果 "}';

  const parsed = optimize.parseComparison(rawJson);
  assert.strictEqual(parsed.parsed, true, "合法 JSON 应 parsed=true");
  assert.strictEqual(parsed.comparison.parsed, true, "comparison.parsed 应为 true");
  assert.deepStrictEqual(parsed.comparison.generatedTags, ["g1", "g2"], "generatedTags 应解析");
  assert.deepStrictEqual(parsed.comparison.keepTags, ["k1"], "keepTags 应解析");
  assert.deepStrictEqual(parsed.comparison.missingTags, ["m1"], "missingTags 应解析");
  assert.deepStrictEqual(parsed.comparison.conflictTags, ["c1"], "conflictTags 应解析");
  assert.strictEqual(parsed.comparison.analysis, "分析结果", "analysis 应 trim");

  // 代码围栏 JSON
  const fenced = optimize.parseComparison("```json\n" + rawJson + "\n```");
  assert.strictEqual(fenced.parsed, true, "代码围栏 JSON 应 parsed=true");
  assert.deepStrictEqual(fenced.comparison.generatedTags, ["g1", "g2"], "围栏 JSON 的 generatedTags 应解析");
  assert.strictEqual(fenced.comparison.analysis, "分析结果", "围栏 JSON 的 analysis 应解析");

  // snake_case 字段名别名
  const snake = optimize.parseComparison(
    JSON.stringify({
      generated_tags: ["sg"],
      keep_tags: ["sk"],
      missing_tags: ["sm"],
      conflict_tags: ["sc"],
      analysis: "snake analysis",
    })
  );
  assert.strictEqual(snake.parsed, true, "snake_case 字段应 parsed=true");
  assert.deepStrictEqual(snake.comparison.generatedTags, ["sg"], "generated_tags 应映射到 generatedTags");
  assert.deepStrictEqual(snake.comparison.keepTags, ["sk"], "keep_tags 应映射到 keepTags");
  assert.deepStrictEqual(snake.comparison.missingTags, ["sm"], "missing_tags 应映射到 missingTags");
  assert.deepStrictEqual(snake.comparison.conflictTags, ["sc"], "conflict_tags 应映射到 conflictTags");
  assert.strictEqual(snake.comparison.analysis, "snake analysis", "analysis 应解析");

  // 非 JSON 原文：不失败，原文进 analysis
  const rawText = "mock raw comparison: keep mock_tag_a; add mock_new_tag; remove mock_old_tag";
  const raw = optimize.parseComparison(rawText);
  assert.strictEqual(raw.parsed, false, "非 JSON 原文应 parsed=false");
  assert.strictEqual(raw.comparison.parsed, false, "comparison.parsed 应为 false");
  assert.strictEqual(raw.comparison.analysis, rawText, "解析失败时 analysis 应保留原文（trim）");
  for (const key of ["generatedTags", "keepTags", "missingTags", "conflictTags"]) {
    assert.deepStrictEqual(raw.comparison[key], [], `解析失败时 ${key} 应为空数组`);
  }
  const empty = optimize.parseComparison("");
  assert.strictEqual(empty.parsed, false, "空输入 parsed 应为 false");
  assert.strictEqual(empty.comparison.analysis, "", "空输入 analysis 应为空字符串");

  // 非数组字段容错（字符串按分隔符拆分；null/数字回退空数组）
  const odd = optimize.parseComparison(
    '{"generatedTags":"g1, g2","keepTags":null,"missingTags":"m1","conflictTags":42,"analysis":{"note":"obj"}}'
  );
  assert.strictEqual(odd.parsed, true, "含已知字段但类型不规范时应容错 parsed=true");
  assert.deepStrictEqual(odd.comparison.generatedTags, ["g1", "g2"], "字符串字段应拆成数组");
  assert.deepStrictEqual(odd.comparison.keepTags, [], "null 字段应容错为 []");
  assert.deepStrictEqual(odd.comparison.missingTags, ["m1"], "字符串字段应容错为数组");
  assert.deepStrictEqual(odd.comparison.conflictTags, [], "数字字段应容错为 []");
  assert.strictEqual(
    odd.comparison.analysis,
    JSON.stringify({ note: "obj" }),
    "非字符串 analysis 应 JSON 序列化保留"
  );

  // 不含任何已知字段的 JSON：视为解析失败
  const unrelated = optimize.parseComparison('{"foo":"bar"}');
  assert.strictEqual(unrelated.parsed, false, "不含已知字段的 JSON 应 parsed=false");
  assert.strictEqual(unrelated.comparison.analysis, '{"foo":"bar"}', "无关 JSON 应保留原文到 analysis");

  // 前后夹杂文字的 JSON 仍可解析
  const wrapped = optimize.parseComparison("这是对比结果：\n" + rawJson + "\n请继续");
  assert.strictEqual(wrapped.parsed, true, "前后夹杂文字的 JSON 仍应 parsed=true");
  assert.deepStrictEqual(wrapped.comparison.keepTags, ["k1"], "夹杂文字时字段仍应解析");
});

test("optimize: computeTagDiff 计算 added/kept/removed（大小写与空格/下划线等价）", () => {
  const optimize = requireLib("optimize.js");
  const diff = optimize.computeTagDiff(["mock_tag_a", "mock_old_tag"], [
    "mock_tag_a",
    "mock_new_tag",
    "mock_final_tag",
  ]);
  assert.deepStrictEqual(
    diff,
    { added: ["mock_new_tag", "mock_final_tag"], kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
    "标准场景 diff 应与预期一致"
  );

  // 大小写不敏感 + 空格/下划线视为同一标签
  const fuzzy = optimize.computeTagDiff(["White Hair", "Cat", "old tag"], ["white_hair", "cat", "new_tag"]);
  assert.deepStrictEqual(fuzzy.added, ["new_tag"], "仅真正新增的标签进入 added");
  assert.deepStrictEqual(fuzzy.kept, ["white_hair", "cat"], "大小写/空格差异应视为保留（输出最终标签形式）");
  assert.deepStrictEqual(fuzzy.removed, ["old tag"], "最终标签中不存在的已有标签进入 removed");

  // 空集合
  assert.deepStrictEqual(
    optimize.computeTagDiff([], ["a", "b"]),
    { added: ["a", "b"], kept: [], removed: [] },
    "无已有标签时全部为新增"
  );
  assert.deepStrictEqual(
    optimize.computeTagDiff(["a", "b"], []),
    { added: [], kept: [], removed: ["a", "b"] },
    "最终为空时全部为移除"
  );

  // 重复标签去重
  const dup = optimize.computeTagDiff(["a", "A"], ["a", "a", "b"]);
  assert.deepStrictEqual(dup.kept, ["a"], "kept 不应重复");
  assert.deepStrictEqual(dup.added, ["b"], "added 不应重复");
  assert.deepStrictEqual(dup.removed, [], "已有重复标签匹配后不应进入 removed");

  // 非数组输入容错
  assert.deepStrictEqual(
    optimize.computeTagDiff(null, null),
    { added: [], kept: [], removed: [] },
    "null 输入应容错为空 diff"
  );
});

test("optimize: cleanGeneratedPrompt 去代码围栏、Prompt: 前缀与首尾空白", () => {
  const optimize = requireLib("optimize.js");
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("  A serene landscape  "),
    "A serene landscape",
    "首尾空白应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("Prompt: A serene landscape"),
    "A serene landscape",
    "Prompt: 前缀应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("PROMPT: A serene landscape"),
    "A serene landscape",
    "大写 PROMPT: 前缀应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("提示词：A serene landscape"),
    "A serene landscape",
    "中文「提示词：」前缀应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("```\nA serene landscape\n```"),
    "A serene landscape",
    "无语言标记的代码围栏应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("```text\nPrompt: A serene landscape\n```"),
    "A serene landscape",
    "带语言标记的围栏与 Prompt: 前缀应去除"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("```markdown\nline one\nline two\n```"),
    "line one\nline two",
    "多行围栏内容应保留内部换行"
  );
  assert.strictEqual(
    optimize.cleanGeneratedPrompt("  ```\n  Prompt:  spaced prompt  \n```  "),
    "spaced prompt",
    "缩进围栏 + 前缀 + 多余空白应被清理"
  );
  assert.strictEqual(optimize.cleanGeneratedPrompt(""), "", "空字符串应返回空字符串");
  assert.strictEqual(optimize.cleanGeneratedPrompt(null), "", "null 应返回空字符串");
});

// ===========================================================================
// lib/lock.js（锁定 tag 功能；覆盖模式拓展）
// ===========================================================================

test("lock: config 默认值与规范化（lockTags / lockTagsBackup）", () => {
  const cfg = requireLib("config.js");
  const d = cfg.defaultConfig();
  assert.strictEqual(d.run.lockTags, false, "默认 run.lockTags 应为 false");
  assert.strictEqual(d.run.lockTagsBackup, true, "默认 run.lockTagsBackup 应为 true");
  const n = cfg.normalizeConfig({ run: { ifExists: "overwrite", lockTags: true, lockTagsBackup: false } });
  assert.strictEqual(n.run.lockTags, true, "应保留 lockTags=true");
  assert.strictEqual(n.run.lockTagsBackup, false, "应保留 lockTagsBackup=false");
});

test("lock: parseLockedTags 解析 JSON / 代码围栏 / 纯文本回退 / 异常内容", () => {
  const lock = requireLib("lock.js");
  assert.deepStrictEqual(
    lock.parseLockedTags('{"lockedTags":["2girls","Rio_Takase at the left"]}'),
    { parsed: true, tags: ["2girls", "Rio_Takase at the left"] }
  );
  assert.deepStrictEqual(
    lock.parseLockedTags('```json\n{"locked_tags":["3girls","Akari_Hoshizaki"]}\n```'),
    { parsed: true, tags: ["3girls", "Akari_Hoshizaki"] }
  );
  assert.deepStrictEqual(
    lock.parseLockedTags('{"lockedTags":[]}'),
    { parsed: true, tags: [] }
  );
  assert.deepStrictEqual(
    lock.parseLockedTags("2girls, Rio_Takase, Rio_Takase_school_form at the left"),
    { parsed: true, tags: ["2girls", "Rio_Takase", "Rio_Takase_school_form at the left"] }
  );
  assert.strictEqual(lock.parseLockedTags("").parsed, false, "空输出应 parsed=false");
  assert.strictEqual(lock.parseLockedTags('{"other": 1}').parsed, false, "缺少目标字段应 parsed=false");
});

test("lock: verifyLockedTags 原文校验 / 幻觉剔除 / 区间去重叠 / 顺序还原", () => {
  const lock = requireLib("lock.js");
  const existing =
    "2girls, Rio_Takase, Rio_Takase_school_form at the left, Rio_Takase_battle_form at the right, Two anime girls smiling.";
  const res = lock.verifyLockedTags(
    [
      "Rio_Takase_battle_form at the right", // 乱序传入
      "rio_takase", // 小写变体 → 应还原原文大小写 Rio_Takase
      "at the left", // 被更长短语包含的碎片 → 应被去重叠丢弃
      "Rio_Takase_school_form at the left",
      "2girls",
      "Fake_Character", // 原文不存在 → 幻觉，应进 rejected
    ],
    existing
  );
  assert.deepStrictEqual(
    res.lockedTags,
    [
      "2girls",
      "Rio_Takase",
      "Rio_Takase_school_form at the left",
      "Rio_Takase_battle_form at the right",
    ],
    "应按原文顺序还原真实切片并去重叠"
  );
  assert.deepStrictEqual(res.rejected, ["Fake_Character"], "幻觉词应被拒绝");
});

test("lock: hasSuspiciousEmptyLock 空锁定护栏", () => {
  const lock = requireLib("lock.js");
  assert.strictEqual(
    lock.hasSuspiciousEmptyLock("2girls, Rio_Takase at the left, two girls.", []),
    true,
    "开头含人数词且锁定为空时应触发护栏"
  );
  assert.strictEqual(
    lock.hasSuspiciousEmptyLock("Akari_Hoshizaki, pink hair, smiling", []),
    true,
    "开头含角色名样式且锁定为空时应触发护栏"
  );
  assert.strictEqual(
    lock.hasSuspiciousEmptyLock("Two girls standing outdoors in sunlight.", []),
    false,
    "纯自然语言描述不应触发护栏"
  );
  assert.strictEqual(
    lock.hasSuspiciousEmptyLock("2girls, Rio_Takase, smiling.", ["2girls"]),
    false,
    "已有锁定词时不应触发护栏"
  );
});

test("lock: mergeLockedWithOutput 覆盖 caption / tags / tags_caption / json / custom 五种模式", () => {
  const lock = requireLib("lock.js");
  const lockedTags = ["2girls", "Rio_Takase at the left", "Akari_Hoshizaki at the right"];

  // caption（且不破坏原大小写、不丢弃已有 prefix/suffix）
  const cap = lock.mergeLockedWithOutput({
    lockedTags,
    formattedText: "two anime girls holding hands.",
    tagsList: [],
    caption: "two anime girls holding hands.",
    output: { mode: "caption", separator: ", ", prefix: "", suffix: "" },
  });
  assert.strictEqual(
    cap.text,
    "2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, two anime girls holding hands."
  );

  // tags（去重、不截断锁定词、原样大小写）
  const tg = lock.mergeLockedWithOutput({
    lockedTags,
    formattedText: "2girls, smile, uniform",
    tagsList: ["2girls", "smile", "uniform"],
    caption: "",
    output: { mode: "tags", separator: ", ", prefix: "", suffix: "" },
  });
  assert.strictEqual(
    tg.text,
    "2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, smile, uniform"
  );

  // tags_caption
  const tc = lock.mergeLockedWithOutput({
    lockedTags,
    formattedText: "smile\nA scene.",
    tagsList: ["smile"],
    caption: "A scene.",
    output: { mode: "tags_caption", separator: ", ", prefix: "", suffix: "" },
  });
  assert.strictEqual(
    tc.text,
    "2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, smile\nA scene."
  );

  // json
  const js = lock.mergeLockedWithOutput({
    lockedTags,
    formattedText: "{}",
    tagsList: ["2girls", "blue_sky"],
    caption: "Cap.",
    output: { mode: "json", separator: ", ", prefix: "", suffix: "" },
  });
  assert.deepStrictEqual(JSON.parse(js.text), {
    tags: ["2girls", "Rio_Takase at the left", "Akari_Hoshizaki at the right", "blue_sky"],
    caption: "Cap.",
  });

  // custom（无 {tags} 占位符时也加在开头）
  const cu = lock.mergeLockedWithOutput({
    lockedTags,
    formattedText: "custom body",
    tagsList: ["blue_sky"],
    caption: "custom body",
    output: { mode: "custom", separator: ", ", prefix: "", suffix: "", customTemplate: "{caption}" },
  });
  assert.strictEqual(
    cu.text,
    "2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, custom body"
  );
});

test("lock: 连字符角色名与服装名校验 / 词边界 / 空锁定护栏 / 去重", () => {
  const lock = requireLib("lock.js");
  // 词边界：不能把 Akari-Hoshizaki 当作 Akari-Hoshizaki-battle-form 的前缀命中
  const onlyForm = lock.verifyLockedTags(
    ["Akari-Hoshizaki", "Akari-Hoshizaki-battle-form"],
    "Akari-Hoshizaki-battle-form, full body shot."
  );
  assert.deepStrictEqual(onlyForm.lockedTags, ["Akari-Hoshizaki-battle-form"]);
  assert.deepStrictEqual(onlyForm.rejected, ["Akari-Hoshizaki"]);

  // 独立角色名与服装名同时存在时应全部保留并按原序输出
  const both = lock.verifyLockedTags(
    ["Akari-Hoshizaki-battle-form", "akari-hoshizaki"],
    "Akari-Hoshizaki, Akari-Hoshizaki-battle-form, full body shot."
  );
  assert.deepStrictEqual(both.lockedTags, ["Akari-Hoshizaki", "Akari-Hoshizaki-battle-form"]);

  // 空锁定护栏：识别连字符角色名/服装名，不误伤普通英文
  assert.strictEqual(lock.hasSuspiciousEmptyLock("Akari-Hoshizaki, pink hair.", []), true);
  assert.strictEqual(lock.hasSuspiciousEmptyLock("Akari-Hoshizaki-battle-form, full body.", []), true);
  assert.strictEqual(lock.hasSuspiciousEmptyLock("Full-body shot of a girl.", []), false);
  assert.strictEqual(lock.hasSuspiciousEmptyLock("Close-up, plain white background.", []), false);

  // mergeTagLists：连字符与下划线/空格视为等价去重，保留锁定的连字符原文
  const merged = lock.mergeTagLists(["Akari-Hoshizaki"], ["akari_hoshizaki", "Akari Hoshizaki", "smile"]);
  assert.deepStrictEqual(merged, ["Akari-Hoshizaki", "smile"]);
});

test("tags: normalizeSeparatorsOutsideQuotes 与 formatOutput 自动规范分号", () => {
  const tags = requireLib("tags.js");
  assert.strictEqual(
    tags.normalizeSeparatorsOutsideQuotes('red dress; she smiles;text "a; b" ;plain background.'),
    'red dress, she smiles, text "a; b", plain background.'
  );
  assert.strictEqual(
    tags.formatOutput({
      tags: [],
      caption: 'A girl; she wears a ribbon; watermark "X; Y".',
      output: { mode: "caption", separator: ", ", prefix: "", suffix: "" },
    }),
    'A girl, she wears a ribbon, watermark "X; Y".'
  );
  assert.strictEqual(
    tags.formatOutput({
      tags: ["1girl", "smile"],
      caption: "She waves; white background.",
      output: { mode: "tags_caption", separator: ", ", prefix: "", suffix: "" },
    }),
    "1girl, smile\nShe waves, white background."
  );
  assert.strictEqual(
    tags.formatOutput({
      tags: ["1girl"],
      caption: "She waves; white background.",
      output: { mode: "custom", separator: ", ", prefix: "", suffix: "", customTemplate: "{tags} | {caption}" },
    }),
    "1girl | She waves, white background."
  );
});

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

(async () => {
  const startedAt = Date.now();
  let passed = 0;
  let skipped = 0;
  const failures = [];

  for (const item of tests) {
    try {
      await item.fn();
      passed += 1;
      console.log(`PASS  ${item.name}`);
    } catch (err) {
      if (err instanceof SkipError) {
        skipped += 1;
        console.log(`SKIP  ${item.name}（${err.message}）`);
      } else {
        failures.push({ name: item.name, err });
        console.log(`FAIL  ${item.name}`);
      }
    }
  }

  cleanupTmpDirs();

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\n===== 单元测试汇总: ${passed} 通过 / ${failures.length} 失败 / ${skipped} 跳过 / 共 ${tests.length} 项，用时 ${elapsed}s =====`
  );

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`\n--- FAIL: ${failure.name} ---`);
      console.error(failure.err && failure.err.stack ? failure.err.stack : failure.err);
    }
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error("单元测试运行器异常:", err && err.stack ? err.stack : err);
  cleanupTmpDirs();
  process.exitCode = 1;
});
