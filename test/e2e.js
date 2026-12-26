"use strict";

/**
 * e2e.js — SPEC 12.4 黑盒端到端测试
 *
 * 真实 HTTP + 本地 mock LM Studio（127.0.0.1 随机端口），
 * **绝不连接 127.0.0.1:1234 或任何真实 LM Studio / 模型**。
 *
 * 运行：node test/e2e.js
 * 全部通过退出码 0；任一失败退出码 1。
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createFixtures, makePng } = require("./fixtures.js");
const { startMockLMStudio, OPTIMIZE_MARKERS, OPTIMIZE_MOCK } = require("./mock-lmstudio.js");

const TERMINAL_STATUSES = ["completed", "failed", "cancelled"];
const VALID_ITEM_STATUSES = new Set(["pending", "running", "ok", "failed", "skipped"]);

const ctx = {
  base: null,
  tmp: null,
  fixturesRoot: null,
  fx: null,
  mock: null,
  tagger: null,
  configPath: null,
  fullRun: null,
  runCounter: 0,
};

const steps = [];
function step(name, fn) {
  steps.push({ name, fn });
}

const silentLogger = {
  log() {},
  info() {},
  warn() {},
  error() {},
  debug() {},
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function assertStatus(res, expected, label) {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  assert.ok(
    expectedList.includes(res.status),
    `${label}: 期望 HTTP ${expectedList.join("/")}，实际 ${res.status}，响应=${String(res.text || "").slice(0, 300)}`
  );
}

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch.slice();
  if (patch && typeof patch === "object") {
    const source = base && typeof base === "object" && !Array.isArray(base) ? base : {};
    const out = Object.assign({}, source);
    for (const key of Object.keys(patch)) {
      out[key] = deepMerge(source[key], patch[key]);
    }
    return out;
  }
  return patch;
}

/** 带超时的 JSON / 二进制 HTTP 请求 */
async function request(method, pathname, options = {}) {
  const { body, timeout = 15000, headers = {} } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const init = { method, headers: Object.assign({}, headers), signal: controller.signal };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(ctx.base + pathname, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") || "";
    let json = null;
    if (buf.length > 0 && /json/i.test(contentType)) {
      try {
        json = JSON.parse(buf.toString("utf8"));
      } catch (err) {
        json = null;
      }
    }
    return {
      status: res.status,
      headers: res.headers,
      body: json,
      buf,
      text: buf.toString("utf8"),
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${method} ${pathname} 请求超时（${timeout}ms）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const getJson = (pathname, options) => request("GET", pathname, options);
const postJson = (pathname, body, options = {}) => request("POST", pathname, Object.assign({}, options, { body }));
const putJson = (pathname, body, options = {}) => request("PUT", pathname, Object.assign({}, options, { body }));

/** 只读状态码并立刻丢弃响应体（用于 SSE 404 检测，避免挂起） */
async function fetchStatusOnly(pathname, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(ctx.base + pathname, { method: "GET", signal: controller.signal });
    if (res.body) {
      try {
        await res.body.cancel();
      } catch (err) {
        /* ignore */
      }
    }
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}

/** 轮询等待条件成立；超时抛错（避免 flaky 的固定 sleep） */
async function waitFor(fn, options = {}) {
  const { timeout = 15000, interval = 50, label = "条件" } = options;
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(
    `等待超时（${timeout}ms）：${label}${lastError ? "；最后一次错误：" + lastError.message : ""}`
  );
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// ---------------------------------------------------------------------------
// 业务 helper
// ---------------------------------------------------------------------------

async function getRun(runId) {
  const res = await getJson("/api/run?runId=" + encodeURIComponent(runId));
  assertStatus(res, 200, "GET /api/run");
  assert.ok(res.body && res.body.run, "GET /api/run 应返回 { run }");
  return res.body.run;
}

async function waitRunTerminal(runId, timeout = 30000) {
  return waitFor(
    async () => {
      const run = await getRun(runId);
      return run && TERMINAL_STATUSES.includes(run.status) ? run : null;
    },
    { timeout, interval: 60, label: `任务 ${runId} 进入终态（completed/failed/cancelled）` }
  );
}

async function getCurrentConfig() {
  const res = await getJson("/api/config");
  assertStatus(res, 200, "GET /api/config");
  assert.ok(res.body && res.body.config, "GET /api/config 应返回 config");
  return res.body.config;
}

async function configWith(overrides) {
  const current = await getCurrentConfig();
  return deepMerge(current, overrides);
}

/**
 * POST /api/run 并等待终态。
 * mode 可选（缺省不传，保持旧调用向后兼容；服务端默认 basic）。
 * @returns {Promise<{runId: string, run: object, start: object}>}
 */
async function startRunAndWait(options) {
  const { folder, onlyFiles = null, config, timeout = 30000, mode = null } = options;
  const payload = { folder, config };
  if (onlyFiles) payload.onlyFiles = onlyFiles;
  if (mode) payload.mode = mode;
  const res = await postJson("/api/run", payload);
  assertStatus(res, 202, `POST /api/run（${path.basename(folder)}）应返回 202`);
  assert.ok(res.body && typeof res.body.runId === "string" && res.body.runId.length > 0, "POST /api/run 应返回 runId");
  assert.ok(res.body.run && typeof res.body.run === "object", "POST /api/run 应返回 run 快照");
  const runId = res.body.runId;
  const run = await waitRunTerminal(runId, timeout);
  return { runId, run, start: res };
}

/** 新建一个独立的临时运行文件夹（SPEC 12.4：各检查点独立临时目录避免污染） */
function runFolder(label) {
  ctx.runCounter += 1;
  const dir = path.join(ctx.tmp, `${String(ctx.runCounter).padStart(2, "0")}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writePngFile(filePath, options) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, makePng(options));
  return filePath;
}

/** 根据图片相对路径推导同名 .txt 路径 */
function txtPathFor(folder, relPath) {
  return path.join(folder, relPath.replace(/\.[^.\\/]+$/, ".txt"));
}

/**
 * 打开 SSE 连接并持续收集事件；返回 { events, close() }。
 * 事件按 data: <JSON>\n\n 解析，心跳行忽略。
 */
async function openSse(pathname) {
  const controller = new AbortController();
  const res = await fetch(ctx.base + pathname, {
    method: "GET",
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  });
  if (!res.ok) {
    throw new Error(`SSE 连接失败: ${pathname} 返回 HTTP ${res.status}`);
  }
  const contentType = res.headers.get("content-type") || "";
  assert.ok(
    /text\/event-stream/i.test(contentType),
    `SSE 响应 Content-Type 应为 text/event-stream，实际 ${contentType || "(空)"}`
  );
  const events = [];
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let buffer = "";
  let closed = false;

  (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let match;
        while ((match = buffer.match(/\r?\n\r?\n/))) {
          const chunk = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          for (const rawLine of chunk.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue; // 忽略注释/心跳
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              events.push(JSON.parse(payload));
            } catch (err) {
              /* 忽略非 JSON 的 data 行（例如心跳内容） */
            }
          }
        }
      }
    } catch (err) {
      if (!closed) events.push({ kind: "__stream-error", message: String((err && err.message) || err) });
    }
  })();

  return {
    events,
    async close() {
      closed = true;
      try {
        controller.abort();
      } catch (err) {
        /* ignore */
      }
      try {
        await reader.cancel();
      } catch (err) {
        /* ignore */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 标签优化模式（SPEC 15）辅助
// ---------------------------------------------------------------------------

/** item.steps 的固定顺序与中文标签（SPEC 15.3 STAGES） */
const OPTIMIZE_STAGE_LABELS = ["生成提示词", "对比已有 txt", "融合生成标签"];
const OPTIMIZE_EXISTING_TEXT = "mock_tag_a, mock_old_tag\n";
const OPTIMIZE_EXISTING_TAGS = ["mock_tag_a", "mock_old_tag"];
const OPTIMIZE_FINAL_TAGS = OPTIMIZE_MOCK.mergeTags.slice();
const OPTIMIZE_FINAL_TEXT = OPTIMIZE_FINAL_TAGS.join(", ");
const OPTIMIZE_EXPECTED_ADDED = ["mock_new_tag", "mock_final_tag"];
const OPTIMIZE_COMPARE_EXPECTED = {
  generatedTags: OPTIMIZE_MOCK.compare.generatedTags.slice(),
  keepTags: OPTIMIZE_MOCK.compare.keepTags.slice(),
  missingTags: OPTIMIZE_MOCK.compare.missingTags.slice(),
  conflictTags: OPTIMIZE_MOCK.compare.conflictTags.slice(),
  analysis: OPTIMIZE_MOCK.compare.analysis,
};

/** 步骤 1 mock 返回的提示词（依赖图片 hash） */
function expectedGeneratedPrompt(hash) {
  return OPTIMIZE_MOCK.promptPrefix + hash + OPTIMIZE_MOCK.promptSuffix;
}

/**
 * 构造 optimize 运行配置。
 * 显式给出全部 optimize / run 字段（PUT /api/config、POST /api/run 都会持久化合并配置），
 * 避免上一次用例的 onlyExisting / backupOriginal / maxExistingChars 等设置泄漏到后续运行。
 */
async function optimizeConfig(overrides = {}) {
  const base = {
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    optimize: {
      onlyExisting: false,
      backupOriginal: true,
      maxExistingChars: 12000,
      promptGen: {
        systemPrompt: "You are a test prompt generator.",
        userPrompt: OPTIMIZE_MARKERS.generate + ": write a detailed English prompt for this image.",
      },
      compare: {
        systemPrompt: "You are a test tag reviewer.",
        userPrompt: [
          OPTIMIZE_MARKERS.compare,
          "Generated prompt: {generated_prompt}",
          "Existing text: {existing_text}",
          "Existing tags: {existing_tags}",
          "Return the comparison JSON.",
        ].join("\n"),
      },
      merge: {
        systemPrompt: "You are a test tag merger.",
        userPrompt: [
          OPTIMIZE_MARKERS.merge,
          "Generated prompt: {generated_prompt}",
          "Existing text: {existing_text}",
          "Existing tags: {existing_tags}",
          "Comparison: {comparison}",
          "Return the final tags.",
        ].join("\n"),
      },
      output: { separator: ", ", prefix: "", suffix: "", maxTags: 0, dedupe: true, lowercase: false },
    },
    run: {
      recursive: true,
      extensions: ["png"],
      ifExists: "overwrite",
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
      structured: false,
    },
  };
  const current = await getCurrentConfig();
  return deepMerge(current, deepMerge(base, overrides));
}

/**
 * 写一张真实 PNG，并可选写入同名 txt。
 * txtContent 为 undefined/null 时不写 txt；为空字符串时写入空 `.txt`。
 */
function writePngWithTxt(folder, relPath, txtContent, seed) {
  const imagePath = path.join(folder, relPath);
  writePngFile(imagePath, { width: 12, height: 12, seed: seed == null ? 1 : seed });
  const txtPath = txtPathFor(folder, relPath);
  if (txtContent !== undefined && txtContent !== null) {
    fs.mkdirSync(path.dirname(txtPath), { recursive: true });
    fs.writeFileSync(txtPath, txtContent, "utf8");
  }
  return { imagePath, txtPath };
}

function findItem(run, relPath) {
  const item = (run.items || []).find((it) => it.relPath === relPath || it.name === relPath);
  assert.ok(
    item,
    `run.items 应包含 ${relPath}，实际：${(run.items || []).map((it) => it.relPath).join(", ")}`
  );
  return item;
}

/** 断言优化 item.steps 的固定结构、顺序、标签与各阶段状态 */
function assertOptimizeSteps(item, expectedStatuses, label) {
  assert.ok(Array.isArray(item.steps), `${label}: item.steps 应为数组`);
  assert.strictEqual(item.steps.length, 3, `${label}: item.steps 应固定 3 项`);
  assert.deepStrictEqual(
    item.steps.map((step) => step.key),
    ["generate", "compare", "merge"],
    `${label}: steps 顺序应为 generate/compare/merge`
  );
  assert.deepStrictEqual(item.steps.map((step) => step.n), [1, 2, 3], `${label}: steps.n 应为 1/2/3`);
  assert.deepStrictEqual(
    item.steps.map((step) => step.label),
    OPTIMIZE_STAGE_LABELS,
    `${label}: steps.label 应与 SPEC 15.3 一致`
  );
  assert.deepStrictEqual(
    item.steps.map((step) => step.status),
    expectedStatuses,
    `${label}: steps.status 应为 ${expectedStatuses.join("/")}`
  );
  for (const step of item.steps) {
    assert.ok(
      step.ms == null || (typeof step.ms === "number" && step.ms >= 0),
      `${label}: ${step.key}.ms 应为数字或 null`
    );
    assert.strictEqual(typeof step.text, "string", `${label}: ${step.key}.text 应为字符串`);
    assert.ok(
      step.error === null || typeof step.error === "object",
      `${label}: ${step.key}.error 应为 null 或错误对象`
    );
  }
}

/** 断言 .bak 内容为原始稿，且最终 txt 以换行结尾、内容为最终标签 */
function assertOptimizeFinalFiles(txtPath, backupText, label) {
  const finalText = fs.readFileSync(txtPath, "utf8");
  assert.ok(finalText.endsWith("\n"), `${label}: 最终 txt 应以换行结尾`);
  assert.strictEqual(
    finalText.replace(/\r?\n$/, ""),
    OPTIMIZE_FINAL_TEXT,
    `${label}: 最终 txt 应包含 ${OPTIMIZE_FINAL_TAGS.join(", ")}，实际=${JSON.stringify(finalText)}`
  );
  if (backupText !== null && backupText !== undefined) {
    const backupPath = txtPath + ".bak";
    assert.ok(fs.existsSync(backupPath), `${label}: 应创建备份 ${backupPath}`);
    assert.strictEqual(fs.readFileSync(backupPath, "utf8"), backupText, `${label}: .bak 应保留原始内容`);
  }
}

// ===========================================================================
// 断言清单（SPEC 12.4，顺序执行）
// ===========================================================================

// --- 1. 健康检查 -----------------------------------------------------------

step("健康检查 GET /api/health", async () => {
  const res = await getJson("/api/health");
  assertStatus(res, 200, "GET /api/health");
  const body = res.body;
  assert.ok(body && typeof body === "object", "health: 应返回 JSON 对象");
  assert.strictEqual(body.ok, true, "health: ok 应为 true");
  assert.strictEqual(body.version, "1.0.0", "health: version 应为 1.0.0");
  assert.ok(typeof body.node === "string" && /\d+\.\d+/.test(body.node), "health: node 应为 Node 版本字符串");
  assert.ok(typeof body.uptimeMs === "number" && body.uptimeMs >= 0, "health: uptimeMs 应为非负数字");
  assert.ok(body.pillow && typeof body.pillow === "object", "health: 应返回 pillow 探测结果对象");
  assert.ok("available" in body.pillow, "health: pillow.available 应存在");
  assert.ok("python" in body.pillow, "health: pillow.python 应存在");
  assert.ok("version" in body.pillow, "health: pillow.version 应存在");
});

// --- 2. 读取配置 -----------------------------------------------------------

step("读取配置 GET /api/config", async () => {
  const res = await getJson("/api/config");
  assertStatus(res, 200, "GET /api/config");
  const body = res.body;
  assert.ok(body && typeof body === "object", "config: 应返回 JSON 对象");
  assert.ok(body.config && typeof body.config === "object", "config: 应返回 config 对象");
  assert.ok(Array.isArray(body.presets) && body.presets.length >= 5, "config: presets 应为至少 5 个元素的数组");
  assert.ok(body.defaults && typeof body.defaults === "object", "config: 应返回 defaults 对象");
  assert.strictEqual(body.config.lmstudio.baseUrl, ctx.mock.url, "config: 启动配置的 baseUrl 应为 mock 地址");
  assert.strictEqual(body.config.run.resize.enabled, false, "config: 启动配置的 resize.enabled 应为 false");
  assert.strictEqual(body.defaults.run.concurrency, 1, "config: defaults.run.concurrency 应为 1");
  assert.strictEqual(body.defaults.ui.port, 7862, "config: defaults.ui.port 应为 7862");
  const ids = body.presets.map((preset) => preset.id);
  for (const id of ["tags", "general", "anime", "photo", "caption"]) {
    assert.ok(ids.includes(id), `config: presets 应包含预设 "${id}"`);
  }
  for (const preset of body.presets) {
    assert.ok(typeof preset.id === "string" && preset.id.length > 0, "config: 预设应有 id");
    assert.ok(typeof preset.name === "string" && preset.name.length > 0, "config: 预设应有 name");
    assert.ok(typeof preset.systemPrompt === "string" && preset.systemPrompt.length > 0, "config: 预设应有 systemPrompt");
    assert.ok(typeof preset.userPrompt === "string" && preset.userPrompt.length > 0, "config: 预设应有 userPrompt");
  }
});

// --- 3. 写回配置（含非法值规范化） -----------------------------------------

step("写回配置 PUT /api/config（读回一致 + clamp）", async () => {
  const res = await putJson("/api/config", {
    model: "mock-vlm-7b",
    output: { separator: " | " },
    run: { concurrency: 99, retries: 99 },
    lmstudio: { baseUrl: ctx.mock.url },
  });
  assertStatus(res, 200, "PUT /api/config");
  assert.strictEqual(res.body.ok, true, "PUT config: ok 应为 true");
  assert.strictEqual(res.body.config.model, "mock-vlm-7b", "PUT config: 返回的 model 应更新");
  assert.strictEqual(res.body.config.output.separator, " | ", "PUT config: 返回的 separator 应更新");
  assert.strictEqual(res.body.config.run.concurrency, 4, "PUT config: concurrency=99 应被 clamp 到 4");
  assert.strictEqual(res.body.config.run.retries, 5, "PUT config: retries=99 应被 clamp 到 5");

  const readBack = await getJson("/api/config");
  assertStatus(readBack, 200, "GET /api/config（读回）");
  assert.strictEqual(readBack.body.config.model, "mock-vlm-7b", "PUT config: 读回的 model 应一致");
  assert.strictEqual(readBack.body.config.output.separator, " | ", "PUT config: 读回的 separator 应一致");
  assert.strictEqual(readBack.body.config.run.concurrency, 4, "PUT config: 读回的 concurrency 应为 clamp 后的 4");

  assert.ok(fs.existsSync(ctx.configPath), "PUT config: 应持久化到 configPath 文件");
  const diskConfig = JSON.parse(fs.readFileSync(ctx.configPath, "utf8"));
  assert.strictEqual(diskConfig.model, "mock-vlm-7b", "PUT config: 磁盘文件中的 model 应一致");

  // 恢复后续用例需要的默认值
  const restored = await putJson("/api/config", {
    model: "mock-vlm-7b",
    output: { separator: ", " },
    run: { concurrency: 1, retries: 2 },
    lmstudio: { baseUrl: ctx.mock.url },
  });
  assertStatus(restored, 200, "PUT /api/config（恢复默认）");
  assert.strictEqual(restored.body.config.output.separator, ", ", "PUT config: 恢复默认分隔符");
  assert.strictEqual(restored.body.config.run.concurrency, 1, "PUT config: 恢复默认并发数");
});

// --- 4. 模型列表 -----------------------------------------------------------

step("模型列表 GET /api/models（原生 vlm/llm 字段映射）", async () => {
  const res = await getJson("/api/models");
  assertStatus(res, 200, "GET /api/models");
  const body = res.body;
  assert.ok(body && typeof body === "object", "models: 应返回 JSON 对象");
  assert.strictEqual(
    body.ok,
    true,
    "models: 连接 mock 应 ok=true；响应=" + JSON.stringify(body.error || body.server || {})
  );
  assert.ok(Array.isArray(body.models), "models: models 应为数组");
  assert.ok(body.models.length >= 2, "models: 应返回至少 2 个模型");
  assert.strictEqual(body.source, "native", "models: 应优先使用原生 API（source=native）");
  assert.ok(body.server && body.server.ok === true, "models: server.ok 应为 true");

  const vlm = body.models.find((item) => item.id === "mock-vlm-7b");
  assert.ok(vlm, "models: 应包含 mock-vlm-7b");
  assert.strictEqual(vlm.type, "vlm", "models: mock-vlm-7b 的 type 应为 vlm");
  assert.strictEqual(vlm.vision, true, "models: vlm 模型 vision 应为 true");
  assert.strictEqual(vlm.state, "loaded", "models: mock-vlm-7b 的 state 应为 loaded");
  assert.strictEqual(vlm.quantization, "Q4_K_M", "models: 应映射 quantization");
  assert.strictEqual(vlm.arch, "qwen2vl", "models: 应映射 arch");
  assert.strictEqual(vlm.publisher, "mock", "models: 应映射 publisher");
  assert.strictEqual(vlm.contextLength, 4096, "models: contextLength 应优先取 loaded_context_length=4096");

  const llm = body.models.find((item) => item.id === "mock-llm-7b");
  assert.ok(llm, "models: 应包含 mock-llm-7b");
  assert.strictEqual(llm.vision, false, "models: llm 模型 vision 应为 false");
});

// --- 5. 测试连接（坏端口） -------------------------------------------------

step("测试连接 POST /api/test-connection（坏端口 ok:false + hint）", async () => {
  const res = await postJson("/api/test-connection", { baseUrl: "http://127.0.0.1:1", apiKey: "" });
  assertStatus(res, 200, "POST /api/test-connection");
  const body = res.body;
  assert.ok(body && typeof body === "object", "test-connection: 应返回 JSON 对象");
  assert.strictEqual(body.ok, false, "test-connection: 连接 127.0.0.1:1 应 ok=false");
  const error = body.error || (body.server && body.server.error) || {};
  assert.ok(typeof error.message === "string" && error.message.length > 0, "test-connection: 应返回 error.message");
  assert.ok(typeof error.hint === "string" && error.hint.length > 0, "test-connection: 应返回 error.hint（提示检查 LM Studio）");
  assert.ok(typeof body.latencyMs === "number", "test-connection: 应返回 latencyMs");
  // test-connection 不应持久化错误地址；保险起见恢复一次并确认模型列表仍可用
  await putJson("/api/config", { lmstudio: { baseUrl: ctx.mock.url, apiKey: "" } });
  const models = await getJson("/api/models");
  assert.strictEqual(models.body.ok, true, "test-connection: 恢复配置后 /api/models 应仍 ok=true（坏地址不应被持久化）");
});

// --- 6. 目录浏览 -----------------------------------------------------------

step("目录浏览 GET /api/folders + GET /api/drives", async () => {
  const res = await getJson("/api/folders?path=" + encodeURIComponent(ctx.fixturesRoot));
  assertStatus(res, 200, "GET /api/folders");
  const body = res.body;
  assert.ok(body && typeof body === "object", "folders: 应返回 JSON 对象");
  assert.ok(body.error == null, "folders: 正常目录 error 应为 null");
  assert.strictEqual(
    path.resolve(body.path).toLowerCase(),
    path.resolve(ctx.fixturesRoot).toLowerCase(),
    "folders: path 应为请求目录"
  );
  assert.strictEqual(body.name, path.basename(ctx.fixturesRoot), "folders: name 应为目录名");
  assert.strictEqual(
    path.resolve(body.parent).toLowerCase(),
    path.dirname(path.resolve(ctx.fixturesRoot)).toLowerCase(),
    "folders: parent 应为上级目录"
  );
  assert.ok(Array.isArray(body.dirs), "folders: dirs 应为数组");
  const sub = body.dirs.find((item) => item.name === "sub");
  assert.ok(sub, "folders: dirs 应包含子目录 sub");
  assert.strictEqual(
    path.resolve(sub.path).toLowerCase(),
    path.resolve(path.join(ctx.fixturesRoot, "sub")).toLowerCase(),
    "folders: sub 的 path 应正确"
  );
  for (const item of body.dirs) {
    assert.ok(typeof item.name === "string" && item.name.length > 0, "folders: 子目录应有 name");
    assert.ok(path.isAbsolute(item.path), "folders: 子目录 path 应为绝对路径");
  }

  const drives = await getJson("/api/drives");
  assertStatus(drives, 200, "GET /api/drives");
  assert.ok(Array.isArray(drives.body.drives) && drives.body.drives.length >= 1, "drives: 应至少返回一个驱动器");
  for (const drive of drives.body.drives) {
    assert.ok(typeof drive.name === "string" && drive.name.length > 0, "drives: 驱动器应有 name");
    assert.ok(typeof drive.path === "string" && drive.path.length > 0, "drives: 驱动器应有 path");
  }
});

// --- 7. 扫描 ---------------------------------------------------------------

step("扫描 GET /api/scan（递归 / 扩展名 / 无效目录）", async () => {
  const params = new URLSearchParams({
    path: ctx.fixturesRoot,
    recursive: "1",
    extensions: "png,bmp",
    limit: "0",
  });
  const res = await getJson("/api/scan?" + params.toString());
  assertStatus(res, 200, "GET /api/scan");
  const body = res.body;
  assert.ok(body && typeof body === "object", "scan: 应返回 JSON 对象");
  assert.ok(typeof body.total === "number", "scan: total 应为数字");
  assert.strictEqual(
    body.total,
    ctx.fx.images.length,
    `scan: total 应为 fixtures 图片数 ${ctx.fx.images.length}（png+bmp 全部命中默认扩展名）`
  );
  assert.ok(Array.isArray(body.images), "scan: images 应为数组");
  assert.strictEqual(body.images.length, Math.min(body.total, 100), "scan: images 最多返回前 100 个");
  for (const image of body.images) {
    assert.ok(typeof image.name === "string" && image.name.length > 0, "scan: images[].name 应存在");
    assert.ok(typeof image.relPath === "string" && image.relPath.length > 0, "scan: images[].relPath 应存在");
    assert.ok(typeof image.size === "number" && image.size > 0, "scan: images[].size 应大于 0");
  }

  const flatParams = new URLSearchParams({
    path: ctx.fixturesRoot,
    recursive: "0",
    extensions: "png,bmp",
    limit: "0",
  });
  const flat = await getJson("/api/scan?" + flatParams.toString());
  assertStatus(flat, 200, "GET /api/scan（非递归）");
  const rootCount = ctx.fx.images.filter((item) => !item.relPath.includes(path.sep)).length;
  assert.strictEqual(flat.body.total, rootCount, `scan: recursive=0 时 total 应为根目录图片数 ${rootCount}`);

  const bad = await getJson("/api/scan?path=" + encodeURIComponent(path.join(ctx.tmp, "no-such-folder")));
  assert.ok(bad.status >= 400, `scan: 无效目录应返回 4xx/5xx，实际 ${bad.status}`);
  assert.ok(
    bad.body && bad.body.error && typeof bad.body.error.message === "string",
    "scan: 无效目录应返回 { error: { message } }"
  );
});

// --- 8. 完整运行（SSE 收集） ------------------------------------------------

step("完整运行 POST /api/run → SSE 监听至 done", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ delayMs: 100 }); // 放慢一点，确保 SSE 能收到首条 item-done
  const folder = runFolder("run-full");
  fs.cpSync(ctx.fixturesRoot, folder, { recursive: true });

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "skip",
      structured: false,
      extensions: ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
    },
  });

  const startRes = await postJson("/api/run", { folder, config });
  assertStatus(startRes, 202, "完整运行: POST /api/run 应返回 202");
  assert.ok(
    startRes.body && typeof startRes.body.runId === "string" && startRes.body.runId.length > 0,
    "完整运行: 应返回 runId"
  );
  assert.ok(startRes.body.run && typeof startRes.body.run === "object", "完整运行: 应返回 run 快照");
  const runId = startRes.body.runId;

  const sse = await openSse("/api/run/events?runId=" + encodeURIComponent(runId));
  let run;
  try {
    run = await waitRunTerminal(runId, 30000);
    await waitFor(() => sse.events.some((event) => event && event.kind === "done"), {
      timeout: 10000,
      label: "SSE done 事件",
    });
  } finally {
    await sse.close();
  }

  ctx.fullRun = { folder, runId, run, events: sse.events };
  assert.strictEqual(
    run.status,
    "completed",
    `完整运行: 期望 completed，实际 ${run.status}${run.error ? "，error=" + JSON.stringify(run.error) : ""}`
  );
});

// --- 9. 完整运行结果（快照 + txt 文件） -------------------------------------

step("完整运行结果：计数 / txt 文件 / skip 语义 / mock 请求数", async () => {
  assert.ok(ctx.fullRun, "前置步骤（完整运行）未成功，无法继续断言");
  const { folder, runId, run } = ctx.fullRun;
  const total = ctx.fx.images.length;
  const skippedCount = 1;
  const okCount = total - skippedCount;

  assert.strictEqual(run.status, "completed", "完整运行: status 应为 completed");
  assert.strictEqual(run.total, total, `完整运行: total 应为 ${total}`);
  assert.strictEqual(run.skippedCount, skippedCount, "完整运行: h_existing.txt 已存在 → skippedCount 应为 1");
  assert.strictEqual(run.okCount, okCount, `完整运行: okCount 应为 ${okCount}`);
  assert.strictEqual(run.failedCount, 0, "完整运行: failedCount 应为 0");
  assert.strictEqual(run.processed, total, "完整运行: processed 应等于 total");
  assert.strictEqual(run.pending, 0, "完整运行: pending 应为 0");
  assert.ok(typeof run.id === "string" && run.id.length > 0, "完整运行: 快照应有 id");
  assert.ok(run.startedAt, "完整运行: 快照应有 startedAt");
  assert.ok(run.endedAt, "完整运行: 快照应有 endedAt");
  assert.ok(run.stats && typeof run.stats.elapsedMs === "number" && run.stats.elapsedMs >= 0, "完整运行: stats.elapsedMs 应为非负数");
  assert.ok(Array.isArray(run.items), "完整运行: items 应为数组");
  assert.strictEqual(run.items.length, total, "完整运行: items 应包含全部扫描图片");

  const allowedStatuses = VALID_ITEM_STATUSES;
  for (const item of run.items) {
    assert.ok(Number.isInteger(item.index), "完整运行: item.index 应为整数");
    assert.ok(typeof item.path === "string" && path.isAbsolute(item.path), "完整运行: item.path 应为绝对路径");
    assert.ok(typeof item.relPath === "string" && item.relPath.length > 0, "完整运行: item.relPath 应存在");
    assert.ok(typeof item.name === "string" && item.name.length > 0, "完整运行: item.name 应存在");
    assert.ok(typeof item.size === "number" && item.size > 0, "完整运行: item.size 应大于 0");
    assert.ok(allowedStatuses.has(item.status), `完整运行: item.status 非法: ${item.status}`);
    assert.ok(item.ms == null || typeof item.ms === "number", "完整运行: item.ms 应为数字或 null");
  }

  const okItems = run.items.filter((item) => item.status === "ok");
  assert.strictEqual(okItems.length, okCount, `完整运行: status=ok 的 item 应为 ${okCount} 个`);
  for (const item of okItems) {
    assert.ok(Array.isArray(item.tags) && item.tags.includes("mock_tag_a"), "完整运行: ok 项 tags 应包含 mock_tag_a");
    assert.ok(typeof item.caption === "string", "完整运行: ok 项应有 caption 字段");
    assert.ok(typeof item.text === "string" && item.text.startsWith("mock_tag_a"), "完整运行: ok 项 text 应以 mock_tag_a 开头");
    assert.ok(typeof item.txtPath === "string" && item.txtPath.endsWith(".txt"), "完整运行: ok 项应有 txtPath");
    assert.ok(fs.existsSync(item.txtPath), `完整运行: txtPath 应真实存在: ${item.txtPath}`);
    assert.ok(typeof item.ms === "number" && item.ms >= 0, "完整运行: ok 项 ms 应为非负数字");
    assert.ok(item.error == null, "完整运行: ok 项 error 应为 null");
  }

  const skippedItem = run.items.find((item) => item.status === "skipped");
  assert.ok(skippedItem, "完整运行: 应存在 1 个 skipped 项（h_existing.png）");
  assert.strictEqual(path.basename(skippedItem.path), "h_existing.png", "完整运行: skipped 项应为 h_existing.png");

  // h_existing.txt 保持原内容（skip 模式）
  const existingTxt = path.join(folder, "h_existing.txt");
  assert.strictEqual(
    fs.readFileSync(existingTxt, "utf8"),
    "OLD-CONTENT\n",
    "完整运行: skip 模式不应覆盖已有 txt（OLD-CONTENT 应保留）"
  );

  // 每张图片旁生成同名 txt
  for (const image of ctx.fx.images) {
    if (path.basename(image.relPath) === "h_existing.png") continue;
    const txtPath = txtPathFor(folder, image.relPath);
    assert.ok(fs.existsSync(txtPath), `完整运行: 应生成同名 txt: ${txtPath}`);
    const content = fs.readFileSync(txtPath, "utf8");
    assert.ok(!content.startsWith("\uFEFF"), `完整运行: txt 不应带 UTF-8 BOM: ${txtPath}`);
    assert.ok(content.endsWith("\n"), `完整运行: txt 应以换行结尾: ${txtPath}`);
    const line = content.replace(/\r?\n$/, "");
    assert.match(
      line,
      /^mock_tag_a, mock_tag_b, mock_tag_c, img_[0-9a-f]{8}, bytes_\d+$/,
      `完整运行: txt 内容应为 mock 标签行（含 img_/bytes_ 前缀）: ${txtPath}, 实际=${JSON.stringify(line)}`
    );
  }

  // 非图片文件不被处理（不应生成 note.txt.txt / readme.md.txt）
  assert.ok(!fs.existsSync(path.join(folder, "note.txt.txt")), "完整运行: note.txt 不应被当作图片处理");
  assert.ok(!fs.existsSync(path.join(folder, "readme.md.txt")), "完整运行: readme.md 不应被当作图片处理");

  // 子目录 txt 位置正确
  assert.ok(fs.existsSync(path.join(folder, "sub", "e.txt")), "完整运行: sub/e.txt 应存在");
  assert.ok(fs.existsSync(path.join(folder, "sub", "f 子目录.txt")), "完整运行: sub/f 子目录.txt 应存在");
  assert.ok(fs.existsSync(path.join(folder, "sub", "deep", "g.txt")), "完整运行: sub/deep/g.txt 应存在");

  // mock 请求数 == 成功图片数（skipped 项不应发起对话请求）
  assert.strictEqual(
    ctx.mock.requestCount,
    okCount,
    `完整运行: mock 对话请求数应等于 okCount=${okCount}（跳过项不请求），实际 ${ctx.mock.requestCount}`
  );

  // /api/run/latest 应返回最近一次任务
  const latest = await getJson("/api/run/latest");
  assertStatus(latest, 200, "GET /api/run/latest");
  assert.ok(latest.body && latest.body.run, "完整运行: /api/run/latest 应返回 run");
  assert.strictEqual(latest.body.run.id, runId, "完整运行: /api/run/latest 应返回本次任务");
});

// --- 10. SSE 事件类型 ------------------------------------------------------

step("SSE 事件：snapshot / item-done / log / done", async () => {
  assert.ok(ctx.fullRun, "前置步骤（完整运行）未成功，无法继续断言");
  const events = ctx.fullRun.events;
  assert.ok(events.length > 0, "SSE: 应收到事件");
  const kinds = new Set(events.map((event) => event && event.kind));
  for (const kind of ["snapshot", "item-done", "done"]) {
    assert.ok(kinds.has(kind), `SSE: 应出现 ${kind} 事件（实际：${[...kinds].join(", ")}）`);
  }

  // log 事件可能因订阅时机晚于「正在扫描文件夹…」而收不到；
  // 此时用 snapshot.run.logs 兜底（服务端只要产生过日志即可）。
  if (!kinds.has("log")) {
    const snapshotHasLogs = events.some(
      (event) =>
        event &&
        event.kind === "snapshot" &&
        event.run &&
        Array.isArray(event.run.logs) &&
        event.run.logs.length > 0
    );
    assert.ok(snapshotHasLogs, "SSE: 应出现 log 事件（或 snapshot.run.logs 中携带日志）");
  }

  const snapshotEvent = events.find((event) => event.kind === "snapshot");
  assert.ok(snapshotEvent && snapshotEvent.run && typeof snapshotEvent.run.id === "string", "SSE: snapshot 事件应携带 run 快照");
  const doneEvent = events.find((event) => event.kind === "done");
  assert.ok(doneEvent.run && doneEvent.run.status === "completed", "SSE: done 事件应携带 completed 快照");
  assert.strictEqual(doneEvent.run.id, ctx.fullRun.runId, "SSE: done 快照的 id 应与 runId 一致");

  const itemDoneEvents = events.filter((event) => event.kind === "item-done");
  assert.strictEqual(
    itemDoneEvents.length,
    ctx.fx.images.length,
    `SSE: item-done 事件数应等于扫描图片数 ${ctx.fx.images.length}，实际 ${itemDoneEvents.length}`
  );
  for (const event of itemDoneEvents) {
    assert.ok(Number.isInteger(event.index), "SSE: item-done 应包含数字 index");
    assert.ok(event.item && typeof event.item.status === "string", "SSE: item-done 应包含 item 对象");
    assert.ok(
      event.counters && typeof event.counters.processed === "number",
      "SSE: item-done 应包含 counters.processed"
    );
  }

  const stateEvents = events.filter((event) => event.kind === "state");
  for (const event of stateEvents) {
    assert.ok(event.counters && typeof event.counters.processed === "number", "SSE: state 事件应包含 counters");
  }

  // runId 不存在 → 404
  const status = await fetchStatusOnly("/api/run/events?runId=run_not_exists_123");
  assert.strictEqual(status, 404, "SSE: 不存在的 runId 应返回 HTTP 404");
});

// --- 11. 结构化输出 --------------------------------------------------------

step("结构化输出：structured=true + output.mode=json", async () => {
  ctx.mock.reset();
  const folder = runFolder("run-structured");
  for (const name of ["a.png", "b 中文 名称.png", "c.png"]) {
    fs.copyFileSync(path.join(ctx.fixturesRoot, name), path.join(folder, name));
  }
  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "json", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: true,
      extensions: ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, config, timeout: 25000 });
  assert.strictEqual(run.status, "completed", "结构化输出: 任务应 completed");
  assert.strictEqual(run.okCount, 3, "结构化输出: okCount 应为 3");
  assert.strictEqual(run.failedCount, 0, "结构化输出: mock 支持结构化，不应出现失败");

  const requests = ctx.mock.getRequests();
  assert.strictEqual(requests.length, 3, `结构化输出: mock 应收到 3 次对话请求，实际 ${requests.length}`);
  for (const item of requests) {
    assert.strictEqual(item.structured, true, "结构化输出: 请求体应带 response_format（structured=true）");
    assert.strictEqual(item.hasImage, true, "结构化输出: 请求应包含 image_url 图片");
    assert.strictEqual(item.model, "mock-vlm-7b", "结构化输出: 请求 model 应正确");
    assert.ok(typeof item.bytesLen === "number" && item.bytesLen > 0, "结构化输出: 图片字节数应大于 0");
    assert.match(String(item.hash), /^[0-9a-f]{8}$/, "结构化输出: imageHash 应为 8 位十六进制");
    assert.ok(typeof item.ts === "number", "结构化输出: 请求记录应有 ts");
  }

  for (const name of ["a.txt", "b 中文 名称.txt", "c.txt"]) {
    const txtPath = path.join(folder, name);
    assert.ok(fs.existsSync(txtPath), `结构化输出: 应生成 ${txtPath}`);
    const text = fs.readFileSync(txtPath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      assert.fail(`结构化输出: ${name} 应为合法 JSON，实际=${JSON.stringify(text.slice(0, 160))}`);
    }
    assert.ok(Array.isArray(parsed.tags), `结构化输出: ${name} 应含 tags 数组`);
    assert.ok(parsed.tags.includes("mock_tag_a"), `结构化输出: ${name} 的 tags 应包含 mock_tag_a`);
    assert.ok(
      parsed.tags.some((tag) => String(tag).startsWith("img_")),
      `结构化输出: ${name} 的 tags 应包含 img_<hash>`
    );
    assert.ok(typeof parsed.caption === "string" && parsed.caption.includes("A mock caption for"), `结构化输出: ${name} 应包含 caption`);
  }

  // 恢复默认输出模式，避免污染后续用例
  await putJson("/api/config", { output: { mode: "tags" } });
});

// --- 12. 覆盖模式（onlyFiles） ---------------------------------------------

step("覆盖模式：ifExists=overwrite + onlyFiles 单文件重写", async () => {
  assert.ok(ctx.fullRun, "前置步骤（完整运行）未成功，无法继续断言");
  ctx.mock.reset();
  const folder = ctx.fullRun.folder;
  const existingImage = path.join(folder, "h_existing.png");
  const existingTxt = path.join(folder, "h_existing.txt");
  assert.strictEqual(fs.readFileSync(existingTxt, "utf8"), "OLD-CONTENT\n", "覆盖模式: 前置条件 h_existing.txt 应为 OLD-CONTENT");

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: false,
      extensions: ["jpg", "jpeg", "png", "webp", "bmp", "gif"],
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, onlyFiles: [existingImage], config, timeout: 20000 });
  assert.strictEqual(run.status, "completed", "覆盖模式: 任务应 completed");
  assert.strictEqual(run.okCount, 1, "覆盖模式: 应只处理 1 个文件");
  assert.strictEqual(run.skippedCount, 0, "覆盖模式: overwrite 不应跳过");
  assert.strictEqual(run.failedCount, 0, "覆盖模式: 不应有失败项");
  assert.strictEqual(ctx.mock.requestCount, 1, "覆盖模式: mock 应收到 1 次对话请求");

  const after = fs.readFileSync(existingTxt, "utf8");
  assert.notStrictEqual(after, "OLD-CONTENT\n", "覆盖模式: h_existing.txt 应被改写");
  assert.match(
    after.replace(/\r?\n$/, ""),
    /^mock_tag_a, mock_tag_b, mock_tag_c, img_[0-9a-f]{8}, bytes_\d+$/,
    "覆盖模式: 改写内容应为 mock 标签行"
  );

  await putJson("/api/config", { run: { ifExists: "skip" } });
});

// --- 13. 失败重试 ----------------------------------------------------------

step("失败重试：mock 临时失败 2 次后任务 ok", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ failuresRemaining: 2, delayMs: 0 });
  const folder = runFolder("run-retry");
  fs.copyFileSync(path.join(ctx.fixturesRoot, "a.png"), path.join(folder, "a.png"));
  fs.copyFileSync(path.join(ctx.fixturesRoot, "a.png"), path.join(folder, "b.png"));

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, config, timeout: 25000 });
  assert.strictEqual(run.status, "completed", "重试: 任务应 completed");
  assert.strictEqual(run.okCount, 2, "重试: 2 张图最终都应成功");
  assert.strictEqual(run.failedCount, 0, "重试: 不应有最终失败项");
  assert.ok(
    ctx.mock.requestCount >= 4,
    `重试: mock 请求数应 >= 4（2 次失败 + 2 次重试成功），实际 ${ctx.mock.requestCount}`
  );
  assert.ok(fs.existsSync(path.join(folder, "a.txt")), "重试: a.txt 应生成");
  assert.ok(fs.existsSync(path.join(folder, "b.txt")), "重试: b.txt 应生成");
  ctx.mock.configure({ failuresRemaining: 0 });
});

// --- 14. 致命错误中止 ------------------------------------------------------

step("致命错误中止：modelNotLoaded → 任务 failed 且停止请求", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ modelNotLoaded: true, delayMs: 0 });
  const folder = runFolder("run-fatal");
  for (let i = 1; i <= 10; i += 1) {
    writePngFile(path.join(folder, "f" + String(i).padStart(2, "0") + ".png"), {
      width: 8 + i,
      height: 8 + i,
      seed: i,
    });
  }

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 0,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, config, timeout: 20000 });
  assert.strictEqual(run.status, "failed", `致命错误: 任务应为 failed，实际 ${run.status}`);
  assert.ok(run.error && typeof run.error.message === "string", "致命错误: 任务快照应带 error.message");
  const errorText = [run.error.message, run.error.hint].filter(Boolean).join(" | ");
  assert.match(
    errorText,
    /未加载|not loaded|not be loaded|load the model|加载模型/i,
    `致命错误: error 应说明模型未加载，实际=${errorText}`
  );
  assert.ok(
    ctx.mock.requestCount <= 5,
    `致命错误: 中止后 mock 请求数应 <= 5，实际 ${ctx.mock.requestCount}`
  );

  const countAfterDone = ctx.mock.requestCount;
  await sleep(400);
  assert.strictEqual(
    ctx.mock.requestCount,
    countAfterDone,
    "致命错误: 任务中止后不应再继续发送请求"
  );
  assert.strictEqual(run.pending, 0, "致命错误: 剩余项应被标记结束（pending=0）");
  assert.strictEqual(run.processed, run.total, "致命错误: processed 应等于 total（中止时不应重复计数）");
  const failedItems = (run.items || []).filter((item) => item.status === "failed");
  assert.ok(failedItems.length >= 1, "致命错误: 应存在 failed 状态的 item");
  ctx.mock.configure({ modelNotLoaded: false });
});

// --- 15. 取消 --------------------------------------------------------------

step("取消运行：delayMs=200 中途 cancel → status=cancelled", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ delayMs: 200, modelNotLoaded: false });
  const folder = runFolder("run-cancel");
  for (let i = 1; i <= 5; i += 1) {
    writePngFile(path.join(folder, "c" + i + ".png"), { width: 2 + i, height: 2 + i, seed: i });
  }

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 0,
      resize: { enabled: false },
    },
  });
  const startRes = await postJson("/api/run", { folder, config });
  assertStatus(startRes, 202, "取消: POST /api/run 应返回 202");
  const runId = startRes.body.runId;
  assert.ok(typeof runId === "string" && runId.length > 0, "取消: 应返回 runId");

  await waitFor(
    async () => {
      const run = await getRun(runId);
      return run && (run.status === "running" || run.status === "preparing") ? run : null;
    },
    { timeout: 10000, interval: 30, label: "取消: 任务进入运行状态" }
  );
  await sleep(300);

  const cancelRes = await postJson("/api/run/cancel", { runId });
  assertStatus(cancelRes, 200, "POST /api/run/cancel");
  assert.strictEqual(cancelRes.body.ok, true, "取消: cancel 应返回 { ok: true }");

  const run = await waitRunTerminal(runId, 20000);
  assert.strictEqual(run.status, "cancelled", `取消: 任务状态应为 cancelled，实际 ${run.status}`);
  assert.strictEqual(run.total, 5, "取消: total 应为 5");
  assert.ok(Array.isArray(run.items), "取消: items 应为数组");
  for (const item of run.items) {
    assert.ok(
      VALID_ITEM_STATUSES.has(item.status),
      `取消: item.status 应在允许集合内，实际 ${item.status}`
    );
  }
  assert.strictEqual(
    run.processed,
    run.okCount + run.failedCount + run.skippedCount,
    "取消: processed 应等于 ok+failed+skipped 之和"
  );

  const countAfterDone = ctx.mock.requestCount;
  await sleep(400);
  assert.strictEqual(ctx.mock.requestCount, countAfterDone, "取消: 任务结束后不应继续发送请求");
  ctx.mock.configure({ delayMs: 0 });
});

step("取消打断重试退避：退避等待中被取消应立即结束", async () => {
  ctx.mock.reset();
  // 一直返回 500（可重试错误），让任务陷入重试退避；取消必须能立刻打断等待。
  ctx.mock.configure({
    failStatus: 500,
    failMessage: "mock transient 500",
    failuresRemaining: 9999,
    delayMs: 0,
  });
  const folder = runFolder("run-cancel-backoff");
  writePngFile(path.join(folder, "slow.png"), { width: 12, height: 12, seed: 7 });

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 5,
      resize: { enabled: false },
    },
  });
  const startRes = await postJson("/api/run", { folder, config });
  assertStatus(startRes, 202, "取消退避: POST /api/run 应返回 202");
  const runId = startRes.body.runId;

  // 等到第 2 次重试的退避（1600ms）开始：若退避不可中断，取消至少要再等 1.6s。
  await waitFor(
    async () => {
      const run = await getRun(runId);
      if (!run) return null;
      const retries = (run.logs || []).filter((l) => String(l.message).includes("请求失败将重试"));
      return retries.length >= 2 ? run : null;
    },
    { timeout: 15000, interval: 30, label: "取消退避: 应出现至少 2 次重试日志" }
  );

  const t0 = Date.now();
  const cancelRes = await postJson("/api/run/cancel", { runId });
  assertStatus(cancelRes, 200, "取消退避: POST /api/run/cancel 应返回 200");
  const run = await waitRunTerminal(runId, 8000);
  const elapsed = Date.now() - t0;
  assert.strictEqual(run.status, "cancelled", `取消退避: 状态应为 cancelled，实际 ${run.status}`);
  assert.ok(
    elapsed < 1200,
    `取消退避: 取消后应在 1.2s 内结束（实际 ${elapsed}ms），否则说明退避等待未被中断`
  );
  ctx.mock.reset();
});

// --- 16. onlyFiles ---------------------------------------------------------

step("onlyFiles：只处理指定单文件", async () => {
  ctx.mock.reset();
  const folder = runFolder("run-onlyfiles");
  for (const name of ["a.png", "b.png", "c.png"]) {
    writePngFile(path.join(folder, name), { width: 10, height: 10, seed: name.length });
  }
  const target = path.join(folder, "b.png");
  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", " },
    run: {
      recursive: true,
      ifExists: "skip",
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 2,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, onlyFiles: [target], config, timeout: 20000 });
  assert.strictEqual(run.status, "completed", "onlyFiles: 任务应 completed");
  assert.strictEqual(run.total, 1, "onlyFiles: total 应为 1（只处理指定文件）");
  assert.strictEqual(run.okCount, 1, "onlyFiles: okCount 应为 1");
  assert.strictEqual(ctx.mock.requestCount, 1, "onlyFiles: mock 应只收到 1 次对话请求");
  assert.ok(fs.existsSync(path.join(folder, "b.txt")), "onlyFiles: 指定文件应生成 b.txt");
  assert.ok(!fs.existsSync(path.join(folder, "a.txt")), "onlyFiles: 未指定的 a.png 不应生成 txt");
  assert.ok(!fs.existsSync(path.join(folder, "c.txt")), "onlyFiles: 未指定的 c.png 不应生成 txt");
});

// --- 17. API Key -----------------------------------------------------------

step("API Key：正确 key 通过 / 错误 key 返回鉴权错误", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ requireApiKey: true });

  await putJson("/api/config", { lmstudio: { baseUrl: ctx.mock.url, apiKey: "secret" } });
  const cfgRes = await getJson("/api/config");
  assert.strictEqual(cfgRes.body.config.lmstudio.apiKey, "secret", "API Key: /api/config 应回显本地 apiKey");

  const okRes = await getJson("/api/models");
  assertStatus(okRes, 200, "API Key: 正确 key GET /api/models");
  assert.strictEqual(
    okRes.body.ok,
    true,
    "API Key: 正确 key 时 /api/models 应 ok=true，响应=" + JSON.stringify(okRes.body.error || okRes.body.server || {})
  );
  assert.ok(
    Array.isArray(okRes.body.models) && okRes.body.models.some((item) => item.id === "mock-vlm-7b"),
    "API Key: 正确 key 时应能列出 mock-vlm-7b"
  );

  await putJson("/api/config", { lmstudio: { baseUrl: ctx.mock.url, apiKey: "wrong-key-123" } });
  const badRes = await getJson("/api/models");
  assertStatus(badRes, 200, "API Key: 错误 key GET /api/models 仍应返回 200");
  assert.strictEqual(badRes.body.ok, false, "API Key: 错误 key 时 /api/models 应 ok=false");
  const badText = JSON.stringify(badRes.body.error || badRes.body.server || badRes.body);
  assert.match(
    badText,
    /api key|invalid api key|401|密钥|鉴权|认证/i,
    "API Key: 错误信息应提示 API Key 无效/401，实际=" + badText.slice(0, 240)
  );

  // 恢复
  ctx.mock.configure({ requireApiKey: false });
  await putJson("/api/config", { lmstudio: { baseUrl: ctx.mock.url, apiKey: "" } });
  const restored = await getJson("/api/models");
  assert.strictEqual(restored.body.ok, true, "API Key: 恢复后 /api/models 应重新 ok=true");
});

// --- 18. 图片接口 ---------------------------------------------------------

step("图片接口 GET /api/image（200 / Content-Type / 403 / 404）", async () => {
  assert.ok(ctx.fullRun, "前置步骤（完整运行）未成功，无法继续断言");
  const imagePath = path.join(ctx.fullRun.folder, "a.png");
  const stat = fs.statSync(imagePath);
  const res = await getJson("/api/image?path=" + encodeURIComponent(imagePath));
  assertStatus(res, 200, "图片接口: 白名单内图片应返回 200");
  const contentType = res.headers.get("content-type") || "";
  assert.match(contentType, /^image\//, `图片接口: Content-Type 应为 image/*，实际 ${contentType}`);
  assert.match(contentType, /image\/png/i, `图片接口: png 的 Content-Type 应为 image/png，实际 ${contentType}`);
  assert.strictEqual(res.buf.length, stat.size, "图片接口: 返回字节数应等于文件大小");
  assert.ok(res.buf.equals(fs.readFileSync(imagePath)), "图片接口: 返回内容应与原文件一致");

  // 白名单外的图片 → 403
  const outsideFolder = runFolder("outside");
  const outsidePath = path.join(outsideFolder, "secret.png");
  fs.copyFileSync(path.join(ctx.fixturesRoot, "a.png"), outsidePath);
  const denied = await getJson("/api/image?path=" + encodeURIComponent(outsidePath));
  assert.strictEqual(denied.status, 403, `图片接口: 未白名单路径应返回 403，实际 ${denied.status}`);

  // 白名单目录内但不存在的文件 → 404
  const missing = await getJson(
    "/api/image?path=" + encodeURIComponent(path.join(ctx.fullRun.folder, "ghost.png"))
  );
  assert.strictEqual(missing.status, 404, `图片接口: 不存在的文件应返回 404，实际 ${missing.status}`);
});

// --- 19. 标签优化：配置默认值 / 读写 clamp / 非法 mode -----------------------

step("标签优化：配置默认值/读写 clamp 与非法 mode 校验", async () => {
  ctx.mock.reset();

  // GET /api/config：defaults 与 config 都应包含 optimize（SPEC 15.2/15.6）
  const cfgRes = await getJson("/api/config");
  assertStatus(cfgRes, 200, "optimize config: GET /api/config");
  const defaults = cfgRes.body.defaults;
  const cfg = cfgRes.body.config;
  assert.ok(defaults && defaults.optimize && typeof defaults.optimize === "object", "defaults 应包含 optimize");
  assert.ok(cfg && cfg.optimize && typeof cfg.optimize === "object", "config 应包含 optimize");
  assert.strictEqual(defaults.optimize.onlyExisting, false, "默认 optimize.onlyExisting 应为 false");
  assert.strictEqual(defaults.optimize.backupOriginal, true, "默认 optimize.backupOriginal 应为 true");
  assert.strictEqual(defaults.optimize.lockTags, false, "默认 optimize.lockTags 应为 false");
  assert.strictEqual(defaults.optimize.maxExistingChars, 12000, "默认 optimize.maxExistingChars 应为 12000");
  assert.deepStrictEqual(
    defaults.optimize.output,
    { separator: ", ", prefix: "", suffix: "", maxTags: 0, dedupe: true, lowercase: false },
    "默认 optimize.output 应与 SPEC 15.2 一致"
  );
  for (const key of ["promptGen", "compare", "merge"]) {
    assert.ok(
      defaults.optimize[key] &&
        typeof defaults.optimize[key].systemPrompt === "string" &&
        defaults.optimize[key].systemPrompt.length > 0,
      `defaults.optimize.${key}.systemPrompt 应非空`
    );
    assert.ok(
      typeof defaults.optimize[key].userPrompt === "string" && defaults.optimize[key].userPrompt.length > 0,
      `defaults.optimize.${key}.userPrompt 应非空`
    );
  }
  assert.deepStrictEqual(cfg.optimize, defaults.optimize, "未修改时 config.optimize 应等于 defaults.optimize");

  // PUT：optimize 字段往返 + clamp + 未知字段忽略（SPEC 15.2）
  const putRes = await putJson("/api/config", {
    optimize: {
      onlyExisting: true,
      backupOriginal: false,
      maxExistingChars: 50,
      unknownTop: "should-be-ignored",
      promptGen: { systemPrompt: "  TEST-GEN-SYS  ", userPrompt: "  TEST-GEN-USER  " },
      compare: { userPrompt: "TEST-COMPARE {generated_prompt}" },
      merge: { systemPrompt: "TEST-MERGE-SYS" },
      output: {
        separator: " | ",
        prefix: "PRE ",
        suffix: " SUF",
        maxTags: 99999,
        dedupe: false,
        lowercase: true,
        mode: "json",
        unknownOutput: 1,
      },
    },
  });
  assertStatus(putRes, 200, "optimize config: PUT /api/config");
  const saved = putRes.body.config.optimize;
  assert.strictEqual(saved.onlyExisting, true, "PUT: onlyExisting 应保存为 true");
  assert.strictEqual(saved.backupOriginal, false, "PUT: backupOriginal 应保存为 false");
  assert.strictEqual(saved.maxExistingChars, 200, "PUT: maxExistingChars=50 应 clamp 到 200");
  assert.strictEqual(saved.unknownTop, undefined, "PUT: optimize 未知字段应被忽略");
  assert.strictEqual(saved.promptGen.systemPrompt, "TEST-GEN-SYS", "PUT: promptGen.systemPrompt 应 trim");
  assert.strictEqual(saved.promptGen.userPrompt, "TEST-GEN-USER", "PUT: promptGen.userPrompt 应 trim");
  assert.strictEqual(
    saved.compare.userPrompt,
    "TEST-COMPARE {generated_prompt}",
    "PUT: compare.userPrompt 应保留占位符"
  );
  assert.strictEqual(saved.merge.systemPrompt, "TEST-MERGE-SYS", "PUT: merge.systemPrompt 应保存");
  assert.strictEqual(
    saved.merge.userPrompt,
    defaults.optimize.merge.userPrompt,
    "PUT: 未提供的 merge.userPrompt 应保持默认值"
  );
  assert.strictEqual(saved.output.separator, " | ", "PUT: optimize.output.separator 应保存");
  assert.strictEqual(saved.output.prefix, "PRE ", "PUT: optimize.output.prefix 应保存");
  assert.strictEqual(saved.output.suffix, " SUF", "PUT: optimize.output.suffix 应保存");
  assert.strictEqual(saved.output.maxTags, 1000, "PUT: optimize.output.maxTags=99999 应 clamp 到 1000");
  assert.strictEqual(saved.output.dedupe, false, "PUT: optimize.output.dedupe 应保存为 false");
  assert.strictEqual(saved.output.lowercase, true, "PUT: optimize.output.lowercase 应保存为 true");
  assert.strictEqual(saved.output.mode, undefined, "PUT: optimize.output 不应接受基础模式的 mode");
  assert.strictEqual(saved.output.unknownOutput, undefined, "PUT: optimize.output 未知字段应忽略");

  // 读回一致，并确认已持久化到磁盘（PUT /api/config 会保存合并后的配置）
  const readBack = await getCurrentConfig();
  assert.deepStrictEqual(readBack.optimize, saved, "PUT 后 GET /api/config 的 optimize 应与响应一致");
  const diskConfig = JSON.parse(fs.readFileSync(ctx.configPath, "utf8"));
  assert.deepStrictEqual(diskConfig.optimize, saved, "PUT 后磁盘 config.json 的 optimize 应已持久化");

  // 恢复 optimize 默认值，避免 onlyExisting=true / backupOriginal=false 等污染后续用例
  const restoreRes = await putJson("/api/config", { optimize: defaults.optimize });
  assertStatus(restoreRes, 200, "optimize config: 恢复 optimize 默认值");
  assert.deepStrictEqual(
    (await getCurrentConfig()).optimize,
    defaults.optimize,
    "恢复后 optimize 应等于默认值"
  );

  // 非法 mode：POST /api/run → 400 BAD_REQUEST，不创建任务、不发起模型请求
  const folder = runFolder("optimize-bad-mode");
  writePngFile(path.join(folder, "a.png"), { width: 10, height: 10, seed: 1 });
  const badMode = await postJson("/api/run", { folder, mode: "bogus" });
  assertStatus(badMode, 400, "非法 mode: POST /api/run 应返回 400");
  assert.ok(badMode.body && badMode.body.error, "非法 mode: 应返回 { error }");
  assert.strictEqual(badMode.body.error.code, "BAD_REQUEST", "非法 mode: error.code 应为 BAD_REQUEST");
  assert.match(String(badMode.body.error.message || ""), /mode|模式/i, "非法 mode: error.message 应提及 mode/模式");
  const activeAfterBad = await getJson("/api/run/active");
  assertStatus(activeAfterBad, 200, "非法 mode: GET /api/run/active");
  assert.strictEqual(activeAfterBad.body.run, null, "非法 mode: 不应创建运行中任务");
  assert.strictEqual(ctx.mock.requestCount, 0, "非法 mode: 不应向 mock 发起任何请求");

  // 非法 mode：GET /api/run/latest?mode=bad → 400 BAD_REQUEST
  const badLatest = await getJson("/api/run/latest?mode=bad");
  assertStatus(badLatest, 400, "非法 mode: GET /api/run/latest?mode=bad 应返回 400");
  assert.strictEqual(
    badLatest.body && badLatest.body.error && badLatest.body.error.code,
    "BAD_REQUEST",
    "非法 mode: /api/run/latest 的 error.code 应为 BAD_REQUEST"
  );

  // 尚无优化历史：mode=optimize → { run: null }；空闲 /api/run/active → { run: null }
  const noOptimize = await getJson("/api/run/latest?mode=optimize");
  assertStatus(noOptimize, 200, "GET /api/run/latest?mode=optimize（尚无历史）");
  assert.strictEqual(noOptimize.body.run, null, "尚无优化任务时 mode=optimize 应返回 { run: null }");
  const activeIdle = await getJson("/api/run/active");
  assertStatus(activeIdle, 200, "GET /api/run/active（空闲）");
  assert.strictEqual(activeIdle.body.run, null, "空闲时 /api/run/active 应返回 { run: null }");
});

// --- 20. 标签优化：完整流程（已有 txt / 无 txt / 空 txt） --------------------

step("标签优化：已有 txt + 无 txt + 空 txt 完整流程与 mock 请求序列", async () => {
  ctx.mock.reset();
  const folder = runFolder("optimize-happy");
  const a = writePngWithTxt(folder, "a.png", OPTIMIZE_EXISTING_TEXT, 11);
  const b = writePngWithTxt(folder, "b.png", null, 12);
  const c = writePngWithTxt(folder, path.join("sub", "c.png"), "", 13);

  const config = await optimizeConfig();
  const { runId, run, start } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });
  ctx.optimizeHappy = { folder, runId, run, config };

  // ---- 运行快照与计数 ----
  assert.ok(start.body.run && start.body.run.mode === "optimize", "POST /api/run 返回快照的 mode 应为 optimize");
  assert.strictEqual(run.mode, "optimize", "优化任务快照 mode 应为 optimize");
  assert.strictEqual(
    run.status,
    "completed",
    `优化任务应 completed，实际 ${run.status}${run.error ? "：" + run.error.message : ""}`
  );
  assert.strictEqual(run.total, 3, "优化任务 total 应为 3");
  assert.strictEqual(run.okCount, 3, "优化任务 okCount 应为 3");
  assert.strictEqual(run.failedCount, 0, "优化任务 failedCount 应为 0");
  assert.strictEqual(run.skippedCount, 0, "优化任务 skippedCount 应为 0");
  assert.strictEqual(run.processed, 3, "优化任务 processed 应为 3");
  assert.strictEqual(run.pending, 0, "优化任务 pending 应为 0");
  assert.ok(Array.isArray(run.items) && run.items.length === 3, "优化任务 items 应包含 3 项");

  const itemA = findItem(run, "a.png");
  const itemB = findItem(run, "b.png");
  const itemC = findItem(run, path.join("sub", "c.png"));
  assert.strictEqual(itemA.index, 0, "自然排序：a.png 应为第 0 项");
  assert.strictEqual(itemB.index, 1, "自然排序：b.png 应为第 1 项");
  assert.strictEqual(itemC.index, 2, "自然排序：sub/c.png 应为第 2 项");

  // ---- mock 请求序列：a: gen/compare/merge；b: gen/merge；c: gen/merge = 7 ----
  const requests = ctx.mock.getRequests();
  assert.strictEqual(requests.length, 7, `优化 happy path: mock 应收到 7 次请求（3+2+2），实际 ${requests.length}`);

  assert.strictEqual(requests[0].hasImage, true, "a 步骤 1 请求应带图");
  assert.strictEqual(requests[0].structured, false, "a 步骤 1 请求应为非结构化");
  assert.strictEqual(requests[0].schemaName, null, "a 步骤 1 请求不应带 schemaName");
  assert.strictEqual(requests[0].model, "mock-vlm-7b", "a 步骤 1 请求 model 应正确");
  assert.match(String(requests[0].hash), /^[0-9a-f]{8}$/, "a 步骤 1 请求应记录 8 位图片 hash");
  assert.ok(requests[0].bytesLen > 0, "a 步骤 1 请求应记录图片字节数");
  assert.ok(
    requests[0].promptText.includes(OPTIMIZE_MARKERS.generate),
    "a 步骤 1 promptText 应包含 GEN 提示词标记"
  );

  assert.strictEqual(requests[1].hasImage, false, "a 步骤 2 对比请求不应带图");
  assert.strictEqual(requests[1].structured, true, "a 步骤 2 请求应带 response_format");
  assert.strictEqual(requests[1].schemaName, "tag_compare", "a 步骤 2 请求 schemaName 应为 tag_compare");

  assert.strictEqual(requests[2].hasImage, true, "a 步骤 3 请求应带图");
  assert.strictEqual(requests[2].structured, true, "a 步骤 3 请求应为结构化");
  assert.strictEqual(requests[2].schemaName, "image_tags", "a 步骤 3 请求 schemaName 应为 image_tags");
  assert.strictEqual(
    requests[2].hash,
    requests[0].hash,
    "步骤 1/3 应复用同一张图片的 data URL（hash 一致）"
  );

  const promptA = expectedGeneratedPrompt(requests[0].hash);
  const promptB = expectedGeneratedPrompt(requests[3].hash);
  const promptC = expectedGeneratedPrompt(requests[5].hash);

  // 步骤 2 promptText 应含生成的提示词 + 已有 txt；步骤 3 额外含对比结果
  assert.ok(requests[1].promptText.includes(promptA), "a 步骤 2 promptText 应包含步骤 1 生成的提示词");
  assert.ok(
    requests[1].promptText.includes("mock_tag_a, mock_old_tag"),
    "a 步骤 2 promptText 应包含已有 txt 内容"
  );
  assert.ok(
    !requests[1].promptText.includes(OPTIMIZE_MOCK.compare.analysis),
    "a 步骤 2 promptText 不应包含尚未产生的对比分析"
  );
  assert.ok(requests[2].promptText.includes(promptA), "a 步骤 3 promptText 应包含步骤 1 生成的提示词");
  assert.ok(
    requests[2].promptText.includes("mock_tag_a, mock_old_tag"),
    "a 步骤 3 promptText 应包含已有 txt 内容"
  );
  assert.ok(
    requests[2].promptText.includes(OPTIMIZE_MOCK.compare.analysis),
    "a 步骤 3 promptText 应包含步骤 2 的对比分析"
  );
  assert.ok(
    requests[2].promptText.includes('"generatedTags"'),
    "a 步骤 3 promptText 应包含步骤 2 的对比结果 JSON"
  );

  // b / c：无已有 txt / 空 txt → 跳过步骤 2，仅 2 次请求（生成 + 融合）
  for (const [genIdx, mergeIdx, markerLabel] of [
    [3, 4, "b"],
    [5, 6, "c"],
  ]) {
    assert.strictEqual(requests[genIdx].hasImage, true, `${markerLabel}: 步骤 1 请求应带图`);
    assert.strictEqual(requests[genIdx].structured, false, `${markerLabel}: 步骤 1 请求应为非结构化`);
    assert.strictEqual(requests[genIdx].schemaName, null, `${markerLabel}: 步骤 1 不应带 schemaName`);
    assert.strictEqual(requests[mergeIdx].hasImage, true, `${markerLabel}: 步骤 3 请求应带图`);
    assert.strictEqual(requests[mergeIdx].structured, true, `${markerLabel}: 步骤 3 请求应为结构化`);
    assert.strictEqual(
      requests[mergeIdx].schemaName,
      "image_tags",
      `${markerLabel}: 步骤 3 请求 schemaName 应为 image_tags`
    );
    assert.strictEqual(
      requests[mergeIdx].hash,
      requests[genIdx].hash,
      `${markerLabel}: 步骤 1/3 应复用同一张图片（hash 一致）`
    );
    assert.ok(
      requests[mergeIdx].promptText.includes(
        expectedGeneratedPrompt(requests[genIdx].hash)
      ),
      `${markerLabel}: 步骤 3 promptText 应包含生成的提示词`
    );
  }

  // ---- item a：完整三步 + 备份 + diff + 写回 ----
  assert.strictEqual(itemA.status, "ok", "a: status 应为 ok");
  assertOptimizeSteps(itemA, ["ok", "ok", "ok"], "a");
  assert.strictEqual(itemA.error, null, "a: error 应为 null");
  assert.strictEqual(itemA.generatedPrompt, promptA, "a: generatedPrompt 应为步骤 1 mock 输出");
  assert.strictEqual(itemA.existingText, OPTIMIZE_EXISTING_TEXT, "a: existingText 应等于已有 txt 原文");
  assert.deepStrictEqual(itemA.existingTags, OPTIMIZE_EXISTING_TAGS, "a: existingTags 应解析出已有标签");
  assert.strictEqual(itemA.existingTxtPath, a.txtPath, "a: existingTxtPath 应指向同名 txt");
  assert.strictEqual(itemA.comparison.parsed, true, "a: comparison.parsed 应为 true");
  assert.deepStrictEqual(
    {
      generatedTags: itemA.comparison.generatedTags,
      keepTags: itemA.comparison.keepTags,
      missingTags: itemA.comparison.missingTags,
      conflictTags: itemA.comparison.conflictTags,
      analysis: itemA.comparison.analysis,
    },
    OPTIMIZE_COMPARE_EXPECTED,
    "a: comparison 各字段应与 mock compare 输出一致"
  );
  assert.strictEqual(
    itemA.comparisonText,
    JSON.stringify(OPTIMIZE_MOCK.compare),
    "a: comparisonText 应为步骤 2 原始输出"
  );
  assert.strictEqual(itemA.steps[0].text, promptA, "a: steps[0].text 应为生成的提示词");
  assert.strictEqual(itemA.steps[1].text, itemA.comparisonText, "a: steps[1].text 应为对比原始输出");
  assert.strictEqual(itemA.steps[2].text, OPTIMIZE_FINAL_TEXT, "a: steps[2].text 应为最终格式化文本");
  for (const step of itemA.steps) {
    assert.ok(typeof step.ms === "number" && step.ms >= 0, `a: ${step.key}.ms 应为非负数字`);
    assert.strictEqual(step.error, null, `a: ${step.key}.error 应为 null`);
  }
  assert.deepStrictEqual(
    itemA.diff,
    { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
    "a: diff 应为 added [mock_new_tag, mock_final_tag] / kept [mock_tag_a] / removed [mock_old_tag]"
  );
  assert.ok(typeof itemA.backupPath === "string" && itemA.backupPath.endsWith(".txt.bak"), "a: backupPath 应以 .txt.bak 结尾");
  assert.strictEqual(itemA.backupPath, a.txtPath + ".bak", "a: backupPath 应为 <txt>.bak");
  assert.strictEqual(
    fs.readFileSync(itemA.backupPath, "utf8"),
    OPTIMIZE_EXISTING_TEXT,
    "a: .bak 内容应等于原始 txt"
  );
  assertOptimizeFinalFiles(a.txtPath, OPTIMIZE_EXISTING_TEXT, "a");
  assert.deepStrictEqual(itemA.tags, OPTIMIZE_FINAL_TAGS, "a: tags 应为最终标签数组");
  assert.strictEqual(itemA.text, OPTIMIZE_FINAL_TEXT, "a: text 应为最终格式化文本（不含换行）");
  assert.strictEqual(itemA.caption, OPTIMIZE_MOCK.mergeCaption, "a: caption 应为步骤 3 解析到的 caption");
  assert.strictEqual(itemA.txtPath, a.txtPath, "a: txtPath 应指向同名 txt");
  assert.ok(itemA.warning == null || itemA.warning === "", "a: 有非空已有 txt 时不应有 warning");
  assert.ok(typeof itemA.ms === "number" && itemA.ms >= 0, "a: ms 应为非负数字");

  // ---- item b：无已有 txt ----
  assert.strictEqual(itemB.status, "ok", "b: status 应为 ok");
  assertOptimizeSteps(itemB, ["ok", "skipped", "ok"], "b");
  assert.strictEqual(itemB.error, null, "b: error 应为 null");
  assert.strictEqual(itemB.generatedPrompt, promptB, "b: generatedPrompt 应为步骤 1 mock 输出");
  assert.strictEqual(itemB.existingText, "", "b: 无已有 txt 时 existingText 应为空字符串");
  assert.deepStrictEqual(itemB.existingTags, [], "b: 无已有 txt 时 existingTags 应为空数组");
  assert.strictEqual(itemB.existingTxtPath, b.txtPath, "b: existingTxtPath 应指向同名 txt（即使不存在）");
  assert.strictEqual(itemB.comparison, null, "b: 跳过对比时 comparison 应为 null");
  assert.strictEqual(itemB.comparisonText, "", "b: 跳过对比时 comparisonText 应为空字符串");
  assert.strictEqual(itemB.steps[1].text, "", "b: 跳过的 compare 步骤 text 应为空");
  assert.strictEqual(itemB.steps[1].ms, null, "b: 跳过的 compare 步骤 ms 应为 null");
  assert.strictEqual(itemB.steps[1].error, null, "b: 跳过的 compare 步骤 error 应为 null");
  assert.ok(
    typeof itemB.warning === "string" && /未找到已有.*\.txt/.test(itemB.warning) && /仅根据提示词|跳过/.test(itemB.warning),
    `b: warning 应说明无已有 txt 并跳过对比，实际=${JSON.stringify(itemB.warning)}`
  );
  assert.strictEqual(itemB.backupPath, null, "b: 无已有 txt 时 backupPath 应为 null");
  assert.ok(!fs.existsSync(b.txtPath + ".bak"), "b: 无已有 txt 时不应创建 .bak");
  assertOptimizeFinalFiles(b.txtPath, null, "b");
  assert.deepStrictEqual(itemB.tags, OPTIMIZE_FINAL_TAGS, "b: tags 应为最终标签数组");
  assert.strictEqual(itemB.text, OPTIMIZE_FINAL_TEXT, "b: text 应为最终格式化文本");
  assert.strictEqual(itemB.caption, OPTIMIZE_MOCK.mergeCaption, "b: caption 应为步骤 3 解析到的 caption");
  assert.deepStrictEqual(
    itemB.diff,
    { added: OPTIMIZE_FINAL_TAGS, kept: [], removed: [] },
    "b: 无已有标签时 diff 应全部为新增"
  );

  // ---- item c：空已有 txt ----
  assert.strictEqual(itemC.status, "ok", "c: status 应为 ok");
  assertOptimizeSteps(itemC, ["ok", "skipped", "ok"], "c");
  assert.strictEqual(itemC.generatedPrompt, promptC, "c: generatedPrompt 应为步骤 1 mock 输出");
  assert.strictEqual(itemC.existingText, "", "c: 空 txt 的 existingText 应为空字符串");
  assert.deepStrictEqual(itemC.existingTags, [], "c: 空 txt 的 existingTags 应为空数组");
  assert.strictEqual(itemC.existingTxtPath, c.txtPath, "c: existingTxtPath 应指向 sub/c.txt");
  assert.strictEqual(itemC.comparison, null, "c: 空 txt 跳过对比时 comparison 应为 null");
  assert.strictEqual(itemC.comparisonText, "", "c: 空 txt 跳过对比时 comparisonText 应为空");
  assert.ok(
    typeof itemC.warning === "string" && /已有.*\.txt 为空/.test(itemC.warning) && /仅根据提示词|跳过/.test(itemC.warning),
    `c: warning 应说明已有 txt 为空，实际=${JSON.stringify(itemC.warning)}`
  );
  assert.strictEqual(itemC.backupPath, null, "c: 空 txt 不应产生备份");
  assert.ok(!fs.existsSync(c.txtPath + ".bak"), "c: 空 txt 不应创建 .bak");
  assertOptimizeFinalFiles(c.txtPath, null, "c");
  assert.deepStrictEqual(itemC.tags, OPTIMIZE_FINAL_TAGS, "c: tags 应为最终标签数组");
  assert.strictEqual(itemC.text, OPTIMIZE_FINAL_TEXT, "c: text 应为最终格式化文本");
  assert.deepStrictEqual(
    itemC.diff,
    { added: OPTIMIZE_FINAL_TAGS, kept: [], removed: [] },
    "c: 空已有 txt 时 diff 应全部为新增"
  );

  // ---- 日志：跳过对比与优化完成日志（SPEC 15.5） ----
  const logMessages = (run.logs || []).map((entry) => String(entry.message));
  const skipLogs = logMessages.filter((message) => message.includes("未找到可用已有 .txt，已跳过对比："));
  assert.strictEqual(skipLogs.length, 2, `b/c 应各有一条跳过对比日志，实际=${JSON.stringify(skipLogs)}`);
  assert.ok(
    logMessages.some((message) => /完成：a\.png（优化后 3 个标签，新增 2 \/ 保留 1 \/ 移除 1/.test(message)),
    `a 完成日志应包含优化标签统计，实际=${JSON.stringify(logMessages)}`
  );

  // ---- 模式历史与 active ----
  const latestOptimize = await getJson("/api/run/latest?mode=optimize");
  assertStatus(latestOptimize, 200, "GET /api/run/latest?mode=optimize");
  assert.ok(latestOptimize.body.run, "mode=optimize 应返回最近优化任务");
  assert.strictEqual(latestOptimize.body.run.id, runId, "mode=optimize 应返回本次优化任务");
  assert.strictEqual(latestOptimize.body.run.mode, "optimize", "mode=optimize 返回任务 mode 应为 optimize");

  const latestBasic = await getJson("/api/run/latest?mode=basic");
  assertStatus(latestBasic, 200, "GET /api/run/latest?mode=basic");
  assert.ok(latestBasic.body.run, "mode=basic 应返回此前的某个基础任务（历史不应串模式）");
  assert.strictEqual(latestBasic.body.run.mode, "basic", "mode=basic 返回任务 mode 应为 basic");
  assert.notStrictEqual(latestBasic.body.run.id, runId, "mode=basic 不应返回优化任务");

  const latestGlobal = await getJson("/api/run/latest");
  assertStatus(latestGlobal, 200, "GET /api/run/latest（全局）");
  assert.ok(latestGlobal.body.run, "不带 mode 的 /api/run/latest 应返回最近任务");
  assert.strictEqual(latestGlobal.body.run.id, runId, "不带 mode 时应返回全局最近任务（本次优化任务）");
  assert.strictEqual(latestGlobal.body.run.mode, "optimize", "全局最近任务 mode 应为 optimize");

  const active = await getJson("/api/run/active");
  assertStatus(active, 200, "GET /api/run/active（完成后）");
  assert.strictEqual(active.body.run, null, "任务完成后 /api/run/active 应返回 { run: null }");
});

// --- 21. 标签优化：备份保留与关闭备份 ---------------------------------------

step("标签优化：.bak 保留最初原稿；backupOriginal=false 不创建 .bak", async () => {
  assert.ok(ctx.optimizeHappy, "前置步骤（优化 happy path）未成功，无法继续断言");
  const { folder } = ctx.optimizeHappy;
  const aImage = path.join(folder, "a.png");
  const aTxt = path.join(folder, "a.txt");
  const aBak = aTxt + ".bak";
  assert.strictEqual(fs.readFileSync(aBak, "utf8"), OPTIMIZE_EXISTING_TEXT, "重跑前 a.txt.bak 应为最初原稿");
  assert.strictEqual(fs.readFileSync(aTxt, "utf8"), OPTIMIZE_FINAL_TEXT + "\n", "重跑前 a.txt 应为上一轮优化结果");

  // 1) 同一 a.png 再次优化（backupOriginal=true）：.bak 不得被上一轮优化结果覆盖
  ctx.mock.reset();
  const rerunConfig = await optimizeConfig({
    optimize: { onlyExisting: false, backupOriginal: true, maxExistingChars: 12000 },
  });
  const rerun = await startRunAndWait({
    folder,
    onlyFiles: [aImage],
    config: rerunConfig,
    mode: "optimize",
    timeout: 30000,
  });
  const rerunRun = rerun.run;
  assert.strictEqual(rerunRun.mode, "optimize", "重跑: mode 应为 optimize");
  assert.strictEqual(rerunRun.status, "completed", `重跑: 任务应 completed，实际 ${rerunRun.status}`);
  assert.strictEqual(rerunRun.total, 1, "重跑: total 应为 1（onlyFiles 指定 a.png）");
  assert.strictEqual(rerunRun.okCount, 1, "重跑: okCount 应为 1");
  assert.strictEqual(rerunRun.failedCount, 0, "重跑: failedCount 应为 0");
  assert.strictEqual(ctx.mock.requestCount, 3, `重跑: 单张已有 txt 图片应发起 3 次请求，实际 ${ctx.mock.requestCount}`);
  const rerunItem = findItem(rerunRun, "a.png");
  assert.strictEqual(rerunItem.status, "ok", "重跑: item 应 ok");
  assertOptimizeSteps(rerunItem, ["ok", "ok", "ok"], "rerun");
  assert.strictEqual(
    rerunItem.existingText,
    OPTIMIZE_FINAL_TEXT + "\n",
    "重跑: existingText 应为上一轮优化后的 txt 内容"
  );
  assert.deepStrictEqual(rerunItem.existingTags, OPTIMIZE_FINAL_TAGS, "重跑: existingTags 应为上一轮最终标签");
  assert.strictEqual(rerunItem.backupPath, aBak, "重跑: backupPath 应仍指向已有的 .bak");
  assert.ok(rerunItem.backupPath.endsWith(".txt.bak"), "重跑: backupPath 应以 .txt.bak 结尾");
  assert.strictEqual(
    fs.readFileSync(aBak, "utf8"),
    OPTIMIZE_EXISTING_TEXT,
    "重跑: .bak 必须保留最初原稿，不得被上一轮优化结果覆盖"
  );
  assertOptimizeFinalFiles(aTxt, OPTIMIZE_EXISTING_TEXT, "rerun-a");
  assert.deepStrictEqual(
    rerunItem.diff,
    { added: [], kept: OPTIMIZE_FINAL_TAGS, removed: [] },
    "重跑: 最终标签与已有标签一致，diff 应全部保留"
  );
  assert.ok(rerunItem.warning == null || rerunItem.warning === "", "重跑: 有非空已有 txt 时不应有 warning");

  // 2) 新文件夹 + backupOriginal=false：不创建 .bak，backupPath 为 null
  const offFolder = runFolder("optimize-backup-off");
  const d = writePngWithTxt(offFolder, "d.png", OPTIMIZE_EXISTING_TEXT, 21);
  ctx.mock.reset();
  const offConfig = await optimizeConfig({
    optimize: { onlyExisting: false, backupOriginal: false, maxExistingChars: 12000 },
  });
  const off = await startRunAndWait({ folder: offFolder, config: offConfig, mode: "optimize", timeout: 30000 });
  assert.strictEqual(off.run.status, "completed", "backup off: 任务应 completed");
  assert.strictEqual(off.run.okCount, 1, "backup off: okCount 应为 1");
  assert.strictEqual(ctx.mock.requestCount, 3, "backup off: 单张已有 txt 图片应发起 3 次请求");
  const dItem = findItem(off.run, "d.png");
  assert.strictEqual(dItem.status, "ok", "backup off: item 应 ok");
  assertOptimizeSteps(dItem, ["ok", "ok", "ok"], "d");
  assert.strictEqual(dItem.existingText, OPTIMIZE_EXISTING_TEXT, "backup off: existingText 应为已有 txt");
  assert.strictEqual(dItem.backupPath, null, "backupOriginal=false 时 backupPath 应为 null");
  assert.ok(!fs.existsSync(d.txtPath + ".bak"), "backupOriginal=false 时不应创建 .bak");
  assertOptimizeFinalFiles(d.txtPath, null, "d");
  assert.deepStrictEqual(
    dItem.diff,
    { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
    "backup off: diff 应正确"
  );
});

// --- 22. 标签优化：onlyExisting ---------------------------------------------

step("标签优化：onlyExisting=true 跳过无已有 txt 的图片", async () => {
  ctx.mock.reset();
  const folder = runFolder("optimize-only-existing");
  const existing = writePngWithTxt(folder, "existing.png", OPTIMIZE_EXISTING_TEXT, 31);
  const none = writePngWithTxt(folder, "none.png", null, 32);

  const config = await optimizeConfig({
    optimize: { onlyExisting: true, backupOriginal: true, maxExistingChars: 12000 },
  });
  const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });
  assert.strictEqual(run.mode, "optimize", "onlyExisting: mode 应为 optimize");
  assert.strictEqual(run.status, "completed", "onlyExisting: 任务应 completed");
  assert.strictEqual(run.total, 2, "onlyExisting: total 应为 2");
  assert.strictEqual(run.okCount, 1, "onlyExisting: 有非空 txt 的 1 张应 ok");
  assert.strictEqual(run.skippedCount, 1, "onlyExisting: 无 txt 的 1 张应 skipped");
  assert.strictEqual(run.failedCount, 0, "onlyExisting: 不应有失败");
  assert.strictEqual(run.processed, 2, "onlyExisting: processed 应为 2");
  assert.strictEqual(run.pending, 0, "onlyExisting: pending 应为 0");
  assert.strictEqual(ctx.mock.requestCount, 3, "onlyExisting: 仅已有 txt 的图片发起 3 次请求");

  const existingItem = findItem(run, "existing.png");
  const noneItem = findItem(run, "none.png");

  assert.strictEqual(existingItem.status, "ok", "onlyExisting: existing.png 应 ok");
  assertOptimizeSteps(existingItem, ["ok", "ok", "ok"], "existing");
  assertOptimizeFinalFiles(existing.txtPath, OPTIMIZE_EXISTING_TEXT, "existing");
  assert.strictEqual(existingItem.backupPath, existing.txtPath + ".bak", "onlyExisting: existing 应备份额");
  assert.deepStrictEqual(
    existingItem.diff,
    { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
    "onlyExisting: existing diff 应正确"
  );

  assert.strictEqual(noneItem.status, "skipped", `onlyExisting: 无已有 txt 的图片应 skipped，实际 ${noneItem.status}`);
  assertOptimizeSteps(noneItem, ["skipped", "skipped", "skipped"], "none");
  assert.ok(
    typeof noneItem.warning === "string" &&
      /仅处理已有 \.txt/.test(noneItem.warning) &&
      /未找到已有 \.txt|跳过/.test(noneItem.warning),
    `onlyExisting: none.png 的 warning 应说明未找到已有 txt 并跳过，实际=${JSON.stringify(noneItem.warning)}`
  );
  assert.strictEqual(noneItem.error, null, "onlyExisting: skipped 项 error 应为 null");
  assert.strictEqual(noneItem.generatedPrompt, "", "onlyExisting: skipped 项不应生成提示词");
  assert.strictEqual(noneItem.existingText, "", "onlyExisting: skipped 项 existingText 应为空");
  assert.deepStrictEqual(noneItem.existingTags, [], "onlyExisting: skipped 项 existingTags 应为空");
  assert.strictEqual(noneItem.existingTxtPath, none.txtPath, "onlyExisting: skipped 项仍应记录同名 txt 路径");
  assert.strictEqual(noneItem.comparison, null, "onlyExisting: skipped 项 comparison 应为 null");
  assert.strictEqual(noneItem.comparisonText, "", "onlyExisting: skipped 项 comparisonText 应为空");
  assert.strictEqual(noneItem.backupPath, null, "onlyExisting: skipped 项 backupPath 应为 null");
  assert.strictEqual(noneItem.diff, null, "onlyExisting: skipped 项 diff 应为 null");
  assert.ok(!fs.existsSync(none.txtPath), "onlyExisting: 无已有 txt 的图片不应生成 txt");
  assert.ok(!fs.existsSync(none.txtPath + ".bak"), "onlyExisting: 无已有 txt 的图片不应生成 .bak");
  assert.ok(
    (run.logs || []).some((entry) => /跳过.*none\.png/.test(String(entry.message))),
    "onlyExisting: 应记录跳过 none.png 的日志"
  );
  assert.deepStrictEqual(
    (run.logs || [])
      .map((entry) => String(entry.message))
      .filter((message) => message.includes("未找到可用已有 .txt，已跳过对比：")),
    [],
    "onlyExisting: 跳过项不应进入步骤 2 对比日志"
  );
});

// --- 23. 标签优化：截断与完整备份 -------------------------------------------

step("标签优化：已有 txt 截断（maxExistingChars）与完整备份", async () => {
  ctx.mock.reset();
  const folder = runFolder("optimize-truncate");
  const longTags = [];
  for (let i = 1; i <= 40; i += 1) longTags.push("long_tag_" + String(i).padStart(2, "0"));
  const tailTag = "tail_unique_tag_zzz";
  const longText = longTags.join(", ") + ", " + tailTag + "\n";
  assert.ok(longText.length > 400, "夹具文本应明显超过 maxExistingChars=200");
  const long = writePngWithTxt(folder, "long.png", longText, 41);

  const config = await optimizeConfig({
    optimize: { onlyExisting: false, backupOriginal: true, maxExistingChars: 200 },
  });
  const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });
  assert.strictEqual(run.status, "completed", "截断: 任务应 completed");
  assert.strictEqual(run.okCount, 1, "截断: okCount 应为 1");
  assert.strictEqual(run.failedCount, 0, "截断: failedCount 应为 0");
  assert.strictEqual(ctx.mock.requestCount, 3, "截断: 单张已有 txt 图片应发起 3 次请求");

  const item = findItem(run, "long.png");
  assert.strictEqual(item.status, "ok", "截断: item 应 ok");
  assertOptimizeSteps(item, ["ok", "ok", "ok"], "long");

  // existingText 截断为 200 字符；备份保留完整原文
  assert.ok(item.existingText.length <= 200, `截断: existingText 长度应 <= 200，实际 ${item.existingText.length}`);
  assert.strictEqual(item.existingText.length, 200, "截断: existingText 应截断到 maxExistingChars=200");
  assert.strictEqual(item.existingText, longText.slice(0, 200), "截断: existingText 应为原文前 200 字符");
  assert.ok(!item.existingText.includes(tailTag), "截断: existingText 不应包含尾部标签");
  const expectedTruncatedTags = longText
    .slice(0, 200)
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  assert.ok(item.existingTags.includes("long_tag_01"), "截断: existingTags 应包含截断范围内的标签");
  assert.deepStrictEqual(
    item.existingTags,
    expectedTruncatedTags,
    "截断: existingTags 应只解析截断后的已有文本（含被截断的末尾片段）"
  );
  assert.ok(!item.existingTags.includes(tailTag), "截断: existingTags 不应包含截断范围外的尾部标签");
  assert.ok(
    typeof item.warning === "string" && /过长|截断/.test(item.warning) && /200/.test(item.warning),
    `截断: warning 应说明截断与 200 字符上限，实际=${JSON.stringify(item.warning)}`
  );
  assert.strictEqual(item.backupPath, long.txtPath + ".bak", "截断: backupPath 应指向 .bak");
  assert.strictEqual(
    fs.readFileSync(long.txtPath + ".bak", "utf8"),
    longText,
    "截断: .bak 必须保留完整原文（未截断）"
  );
  assertOptimizeFinalFiles(long.txtPath, longText, "long");
  assert.deepStrictEqual(
    item.diff,
    { added: OPTIMIZE_FINAL_TAGS, kept: [], removed: expectedTruncatedTags },
    "截断: diff 应基于截断后解析出的已有标签计算（long_* 全部移除，mock_* 全部新增）"
  );

  // 步骤 2/3 的 promptText 只包含截断后的已有文本/标签，不包含尾部标签
  const requests = ctx.mock.getRequests();
  assert.strictEqual(requests.length, 3, "截断: 应有 3 次 mock 请求");
  const generated = expectedGeneratedPrompt(requests[0].hash);
  assert.strictEqual(item.generatedPrompt, generated, "截断: generatedPrompt 应为步骤 1 mock 输出");
  assert.ok(requests[1].promptText.includes("long_tag_01"), "截断: 步骤 2 promptText 应包含截断后的已有标签");
  assert.ok(requests[1].promptText.includes(longText.slice(0, 200)), "截断: 步骤 2 promptText 应包含截断后的已有文本");
  assert.ok(!requests[1].promptText.includes(tailTag), "截断: 步骤 2 promptText 不应包含截断范围外的尾部标签");
  assert.ok(requests[2].promptText.includes(generated), "截断: 步骤 3 promptText 应包含生成的提示词");
  assert.ok(
    requests[2].promptText.includes(OPTIMIZE_MOCK.compare.analysis),
    "截断: 步骤 3 promptText 应包含对比分析"
  );
  assert.ok(!requests[2].promptText.includes(tailTag), "截断: 步骤 3 promptText 不应包含截断范围外的尾部标签");
});

// --- 24. 标签优化：结构化回退 -----------------------------------------------

step("标签优化：结构化不支持时步骤 2 回退且全局记忆（4 次请求）", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ structuredUnsupported: true });
  try {
    const folder = runFolder("optimize-structured-fallback");
    const s = writePngWithTxt(folder, "s.png", OPTIMIZE_EXISTING_TEXT, 51);
    // retries=2 用来证明「结构化回退不消耗重试次数」
    const config = await optimizeConfig({ run: { retries: 2 } });
    const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });

    assert.strictEqual(run.status, "completed", `结构化回退: 任务应 completed，实际 ${run.status}`);
    assert.strictEqual(run.okCount, 1, "结构化回退: okCount 应为 1");
    assert.strictEqual(run.failedCount, 0, "结构化回退: failedCount 应为 0");

    const requests = ctx.mock.getRequests();
    assert.strictEqual(
      requests.length,
      4,
      `结构化回退: 应恰好 4 次请求（阶段1 + 阶段2结构化失败 + 阶段2文本 + 阶段3文本），实际 ${requests.length}`
    );
    assert.strictEqual(requests[0].hasImage, true, "结构化回退: 阶段 1 应带图");
    assert.strictEqual(requests[0].structured, false, "结构化回退: 阶段 1 应为非结构化");
    assert.strictEqual(requests[0].schemaName, null, "结构化回退: 阶段 1 不应带 schemaName");
    assert.ok(requests[0].promptText.includes(OPTIMIZE_MARKERS.generate), "结构化回退: 第 1 次请求应为 generate");

    assert.strictEqual(requests[1].hasImage, false, "结构化回退: 阶段 2 结构化请求不应带图");
    assert.strictEqual(requests[1].structured, true, "结构化回退: 阶段 2 首次请求应为结构化");
    assert.strictEqual(requests[1].schemaName, "tag_compare", "结构化回退: 阶段 2 结构化请求 schemaName 应为 tag_compare");
    assert.ok(requests[1].promptText.includes(OPTIMIZE_MARKERS.compare), "结构化回退: 第 2 次请求应为 compare");

    assert.strictEqual(requests[2].hasImage, false, "结构化回退: 阶段 2 文本回退请求不应带图");
    assert.strictEqual(requests[2].structured, false, "结构化回退: 阶段 2 文本回退请求应为非结构化");
    assert.strictEqual(requests[2].schemaName, null, "结构化回退: 阶段 2 文本回退请求不应带 schemaName");
    assert.ok(requests[2].promptText.includes(OPTIMIZE_MARKERS.compare), "结构化回退: 第 3 次请求仍应为 compare");

    assert.strictEqual(requests[3].hasImage, true, "结构化回退: 阶段 3 应带图");
    assert.strictEqual(requests[3].structured, false, "结构化回退: 阶段 3 应沿用全局回退（非结构化）");
    assert.strictEqual(requests[3].schemaName, null, "结构化回退: 阶段 3 不应带 schemaName");
    assert.ok(requests[3].promptText.includes(OPTIMIZE_MARKERS.merge), "结构化回退: 第 4 次请求应为 merge");

    const logMessages = (run.logs || []).map((entry) => String(entry.message));
    assert.ok(
      logMessages.some((message) => /结构化/.test(message) && /回退/.test(message)),
      `结构化回退: 应记录结构化回退日志，实际=${JSON.stringify(logMessages)}`
    );
    assert.ok(
      !logMessages.some((message) => /将重试/.test(message)),
      "结构化回退: 自动回退不应消耗重试次数（不应出现重试日志）"
    );

    const item = findItem(run, "s.png");
    assert.strictEqual(item.status, "ok", "结构化回退: item 应 ok");
    assertOptimizeSteps(item, ["ok", "ok", "ok"], "structured-fallback");
    assert.strictEqual(item.error, null, "结构化回退: item.error 应为 null");
    assert.strictEqual(item.comparison.parsed, true, "结构化回退: 文本回退后的 compare 结果仍应解析成功");
    assert.deepStrictEqual(
      {
        generatedTags: item.comparison.generatedTags,
        keepTags: item.comparison.keepTags,
        missingTags: item.comparison.missingTags,
        conflictTags: item.comparison.conflictTags,
        analysis: item.comparison.analysis,
      },
      OPTIMIZE_COMPARE_EXPECTED,
      "结构化回退: comparison 应解析出全部字段"
    );
    assert.ok(item.warning == null || item.warning === "", "结构化回退: 解析成功时不应有 warning");
    assert.deepStrictEqual(
      item.diff,
      { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
      "结构化回退: diff 应正确"
    );
    assert.strictEqual(item.backupPath, s.txtPath + ".bak", "结构化回退: 应保留备份");
    assert.strictEqual(fs.readFileSync(s.txtPath + ".bak", "utf8"), OPTIMIZE_EXISTING_TEXT, "结构化回退: .bak 应为原稿");
    assertOptimizeFinalFiles(s.txtPath, OPTIMIZE_EXISTING_TEXT, "structured-fallback");
    assert.deepStrictEqual(item.tags, OPTIMIZE_FINAL_TAGS, "结构化回退: 标签列表应正确");
    assert.strictEqual(item.text, OPTIMIZE_FINAL_TEXT, "结构化回退: 最终文本应正确");
    assert.strictEqual(item.caption, "", "结构化回退: 纯文本 merge 输出没有 caption，应为空字符串");
  } finally {
    ctx.mock.configure({ structuredUnsupported: false });
  }
});

// --- 25. 标签优化：对比结果非 JSON 原文回退 ---------------------------------

step("标签优化：步骤 2 返回非 JSON 原文时保留原文并告警", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ optimizeCompareRaw: true });
  try {
    const folder = runFolder("optimize-compare-raw");
    const raw = writePngWithTxt(folder, "raw.png", OPTIMIZE_EXISTING_TEXT, 61);
    const config = await optimizeConfig();
    const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });

    assert.strictEqual(run.status, "completed", `compare raw: 任务应 completed，实际 ${run.status}`);
    assert.strictEqual(run.okCount, 1, "compare raw: okCount 应为 1");
    assert.strictEqual(run.failedCount, 0, "compare raw: failedCount 应为 0");
    const requests = ctx.mock.getRequests();
    assert.strictEqual(requests.length, 3, `compare raw: 应仍为 3 次请求（生成/对比/融合），实际 ${requests.length}`);

    const item = findItem(run, "raw.png");
    assert.strictEqual(item.status, "ok", "compare raw: item 应 ok");
    assertOptimizeSteps(item, ["ok", "ok", "ok"], "compare-raw");
    assert.strictEqual(item.comparison.parsed, false, "compare raw: 非 JSON 对比结果应 parsed=false");
    assert.strictEqual(item.comparison.analysis, OPTIMIZE_MOCK.compareRaw, "compare raw: analysis 应保存原始对比文本");
    for (const key of ["generatedTags", "keepTags", "missingTags", "conflictTags"]) {
      assert.deepStrictEqual(item.comparison[key], [], `compare raw: parsed=false 时 ${key} 应为空数组`);
    }
    assert.strictEqual(item.comparisonText, OPTIMIZE_MOCK.compareRaw, "compare raw: comparisonText 应为原始对比文本");
    assert.strictEqual(item.steps[1].text, OPTIMIZE_MOCK.compareRaw, "compare raw: compare 步骤 text 应为原始对比文本");
    assert.ok(
      typeof item.warning === "string" && /不是标准 JSON|非标准 JSON/.test(item.warning) && /原文/.test(item.warning),
      `compare raw: warning 应说明对比结果不是标准 JSON，实际=${JSON.stringify(item.warning)}`
    );
    assert.ok(
      requests[2].promptText.includes("mock raw comparison"),
      "compare raw: 步骤 3 promptText 应包含原始对比文本"
    );
    assert.ok(
      requests[2].promptText.includes("add mock_new_tag"),
      "compare raw: 步骤 3 promptText 应包含原始对比内容"
    );
    assert.strictEqual(item.backupPath, raw.txtPath + ".bak", "compare raw: 应保留备份");
    assertOptimizeFinalFiles(raw.txtPath, OPTIMIZE_EXISTING_TEXT, "compare-raw");
    assert.deepStrictEqual(
      item.diff,
      { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
      "compare raw: 原文回退不影响最终标签与 diff"
    );
    assert.deepStrictEqual(item.tags, OPTIMIZE_FINAL_TAGS, "compare raw: 最终标签应正确");
  } finally {
    ctx.mock.configure({ optimizeCompareRaw: false });
  }
});

// --- 26. 标签优化：失败重试 -------------------------------------------------

step("标签优化：步骤 1 临时失败 2 次后重试成功（5 次请求）", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ failuresRemaining: 2, delayMs: 0 });
  try {
    const folder = runFolder("optimize-retry");
    const retry = writePngWithTxt(folder, "retry.png", OPTIMIZE_EXISTING_TEXT, 71);
    const config = await optimizeConfig({ run: { retries: 2 } });
    const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });

    assert.strictEqual(run.status, "completed", `重试: 任务应 completed，实际 ${run.status}`);
    assert.strictEqual(run.okCount, 1, "重试: okCount 应为 1");
    assert.strictEqual(run.failedCount, 0, "重试: failedCount 应为 0");
    const requests = ctx.mock.getRequests();
    assert.strictEqual(
      requests.length,
      5,
      `重试: 应发起 5 次请求（阶段1失败2次 + 成功1次 + 阶段2 + 阶段3），实际 ${requests.length}`
    );
    for (let i = 0; i < 3; i += 1) {
      assert.strictEqual(requests[i].hasImage, true, `重试: 第 ${i + 1} 次请求应为步骤 1（带图）`);
      assert.strictEqual(requests[i].structured, false, `重试: 第 ${i + 1} 次请求应为步骤 1（非结构化）`);
      assert.ok(
        requests[i].promptText.includes(OPTIMIZE_MARKERS.generate),
        `重试: 第 ${i + 1} 次请求应为 generate 提示词`
      );
    }
    assert.strictEqual(requests[3].hasImage, false, "重试: 第 4 次请求应为步骤 2（无图）");
    assert.strictEqual(requests[3].structured, true, "重试: 第 4 次请求应为步骤 2（结构化）");
    assert.strictEqual(requests[3].schemaName, "tag_compare", "重试: 第 4 次请求 schemaName 应为 tag_compare");
    assert.strictEqual(requests[4].hasImage, true, "重试: 第 5 次请求应为步骤 3（带图）");
    assert.strictEqual(requests[4].structured, true, "重试: 第 5 次请求应为步骤 3（结构化）");
    assert.strictEqual(requests[4].schemaName, "image_tags", "重试: 第 5 次请求 schemaName 应为 image_tags");

    const logMessages = (run.logs || []).map((entry) => String(entry.message));
    const retryLogs = logMessages.filter((message) => /重试/.test(message));
    assert.ok(retryLogs.length >= 2, `重试: 应出现至少 2 条重试日志，实际=${JSON.stringify(retryLogs)}`);
    assert.ok(
      retryLogs.some((message) => /步骤 1/.test(message)),
      `重试: 重试日志应带阶段前缀「步骤 1」，实际=${JSON.stringify(retryLogs)}`
    );

    const item = findItem(run, "retry.png");
    assert.strictEqual(item.status, "ok", "重试: item 应 ok");
    assertOptimizeSteps(item, ["ok", "ok", "ok"], "retry");
    assert.strictEqual(item.error, null, "重试: item.error 应为 null");
    assert.strictEqual(
      item.generatedPrompt,
      expectedGeneratedPrompt(requests[0].hash),
      "重试: 重试成功后 generatedPrompt 应为 mock 输出"
    );
    assert.strictEqual(item.comparison.parsed, true, "重试: comparison 应解析成功");
    assert.deepStrictEqual(
      item.diff,
      { added: OPTIMIZE_EXPECTED_ADDED, kept: ["mock_tag_a"], removed: ["mock_old_tag"] },
      "重试: diff 应正确"
    );
    assert.strictEqual(item.backupPath, retry.txtPath + ".bak", "重试: 应保留备份");
    assertOptimizeFinalFiles(retry.txtPath, OPTIMIZE_EXISTING_TEXT, "retry");
    assert.deepStrictEqual(item.tags, OPTIMIZE_FINAL_TAGS, "重试: 最终标签应正确");
  } finally {
    ctx.mock.reset();
  }
});

// --- 27. 标签优化：SSE 事件 -------------------------------------------------

step("标签优化：SSE 事件（snapshot / item-progress / item-done / log / done）", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ delayMs: 60 });
  try {
    const folder = runFolder("optimize-sse");
    const sseImage = writePngWithTxt(folder, "sse.png", OPTIMIZE_EXISTING_TEXT, 81);
    const config = await optimizeConfig();
    const startRes = await postJson("/api/run", { folder, config, mode: "optimize" });
    assertStatus(startRes, 202, "SSE 优化: POST /api/run 应返回 202");
    const runId = startRes.body.runId;
    assert.ok(typeof runId === "string" && runId.length > 0, "SSE 优化: 应返回 runId");
    assert.strictEqual(startRes.body.run.mode, "optimize", "SSE 优化: 启动快照 mode 应为 optimize");

    // 立即订阅（mock delayMs=60 保证 3 个阶段都来得及推送 item-progress）
    const sse = await openSse("/api/run/events?runId=" + encodeURIComponent(runId));
    let run;
    try {
      run = await waitRunTerminal(runId, 20000);
      await waitFor(() => sse.events.some((event) => event && event.kind === "done"), {
        timeout: 10000,
        label: "优化任务 SSE done 事件",
      });
    } finally {
      await sse.close();
    }
    const events = sse.events;

    assert.strictEqual(run.status, "completed", `SSE 优化: 任务应 completed，实际 ${run.status}`);
    assert.strictEqual(run.mode, "optimize", "SSE 优化: 任务 mode 应为 optimize");
    assert.strictEqual(run.current, null, "SSE 优化: 终态 run.current 应为 null");

    const kinds = new Set(events.map((event) => event && event.kind));
    for (const kind of ["snapshot", "item-progress", "item-done", "log", "done"]) {
      assert.ok(kinds.has(kind), `SSE 优化: 应出现 ${kind} 事件，实际=${[...kinds].join(", ")}`);
    }

    const snapshotEvents = events.filter((event) => event.kind === "snapshot");
    assert.ok(
      snapshotEvents.length >= 1 && snapshotEvents[0].run && typeof snapshotEvents[0].run.id === "string",
      "SSE 优化: snapshot 应携带 run 快照"
    );
    assert.strictEqual(snapshotEvents[0].run.mode, "optimize", "SSE 优化: snapshot.run.mode 应为 optimize");

    // item-progress：三个阶段按 generate → compare → merge 顺序推送
    const progressEvents = events.filter((event) => event.kind === "item-progress");
    assert.ok(
      progressEvents.length >= 3,
      `SSE 优化: item-progress 至少应包含 generate/compare/merge 3 条，实际 ${progressEvents.length}`
    );
    assert.deepStrictEqual(
      progressEvents.map((event) => event.stage && event.stage.key),
      ["generate", "compare", "merge"],
      "SSE 优化: item-progress 阶段键应按 generate/compare/merge 顺序出现"
    );
    assert.deepStrictEqual(
      progressEvents.map((event) => event.stage.n),
      [1, 2, 3],
      "SSE 优化: item-progress stage.n 应为 1/2/3"
    );
    assert.deepStrictEqual(
      progressEvents.map((event) => event.stage.label),
      OPTIMIZE_STAGE_LABELS,
      "SSE 优化: item-progress stage.label 应与 SPEC 15.3 一致"
    );
    for (const event of progressEvents) {
      assert.strictEqual(event.runId, runId, "SSE 优化: item-progress.runId 应与 runId 一致");
      assert.strictEqual(event.index, 0, "SSE 优化: item-progress.index 应为 0");
      assert.strictEqual(event.stage.status, "running", "SSE 优化: item-progress.stage.status 应为 running");
      assert.ok(
        event.current && event.current.index === 0 && event.current.relPath === "sse.png",
        "SSE 优化: item-progress.current 应包含 index/relPath"
      );
      assert.ok(
        event.current.stage && event.current.stage.key === event.stage.key,
        "SSE 优化: item-progress.current.stage 应与 stage 一致"
      );
    }

    // 运行中 state 事件的 current 应带 stage（SPEC 15.5）
    const stateWithStage = events.filter(
      (event) => event.kind === "state" && event.current && event.current.stage
    );
    assert.ok(stateWithStage.length >= 1, "SSE 优化: 运行中 state 事件的 current 应带 stage");
    for (const event of stateWithStage) {
      assert.ok(
        ["generate", "compare", "merge"].includes(event.current.stage.key),
        `SSE 优化: state.current.stage.key 非法：${event.current.stage.key}`
      );
    }

    // item-done：携带最终 item.steps
    const itemDoneEvents = events.filter((event) => event.kind === "item-done");
    assert.strictEqual(itemDoneEvents.length, 1, "SSE 优化: 1 张图应只收到 1 条 item-done");
    const doneItem = itemDoneEvents[0].item;
    assert.ok(doneItem && Array.isArray(doneItem.steps), "SSE 优化: item-done.item 应携带 steps");
    assertOptimizeSteps(doneItem, ["ok", "ok", "ok"], "sse-item-done");
    for (const step of doneItem.steps) {
      assert.ok(typeof step.ms === "number" && step.ms >= 0, `SSE 优化: item-done 的 ${step.key}.ms 应为非负数字`);
    }
    assert.ok(
      itemDoneEvents[0].counters && itemDoneEvents[0].counters.processed === 1,
      "SSE 优化: item-done 应携带 counters.processed=1"
    );

    // done：终态快照
    const doneEvents = events.filter((event) => event.kind === "done");
    assert.ok(doneEvents.length >= 1, "SSE 优化: 应收到 done 事件");
    const doneEvent = doneEvents[doneEvents.length - 1];
    assert.ok(doneEvent.run, "SSE 优化: done 事件应携带 run 快照");
    assert.strictEqual(doneEvent.run.status, "completed", "SSE 优化: done 快照 status 应为 completed");
    assert.strictEqual(doneEvent.run.mode, "optimize", "SSE 优化: done 快照 mode 应为 optimize");
    assert.strictEqual(doneEvent.run.id, runId, "SSE 优化: done 快照 id 应与 runId 一致");
    assert.strictEqual(doneEvent.run.pending, 0, "SSE 优化: done 快照 pending 应为 0");

    // 完成日志与落盘结果
    const logMessages = events
      .filter((event) => event.kind === "log" && event.log)
      .map((event) => String(event.log.message));
    assert.ok(
      logMessages.some((message) => /完成：sse\.png/.test(message) && /优化后 3 个标签/.test(message)),
      `SSE 优化: 应收到优化完成日志，实际=${JSON.stringify(logMessages)}`
    );
    assert.ok(
      logMessages.some((message) => /优化后 3 个标签，新增 2 \/ 保留 1 \/ 移除 1/.test(message)),
      "SSE 优化: 完成日志应包含新增/保留/移除统计"
    );
    assertOptimizeFinalFiles(sseImage.txtPath, OPTIMIZE_EXISTING_TEXT, "sse");
  } finally {
    ctx.mock.reset();
  }
});

// --- 28. 标签优化：致命错误中止 ---------------------------------------------

step("标签优化：modelNotLoaded 致命错误中止，item.error 带阶段信息", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ modelNotLoaded: true, delayMs: 0 });
  try {
    const folder = runFolder("optimize-fatal");
    for (let i = 1; i <= 4; i += 1) {
      writePngWithTxt(folder, "f" + String(i).padStart(2, "0") + ".png", OPTIMIZE_EXISTING_TEXT, 90 + i);
    }
    const config = await optimizeConfig({ run: { retries: 0 } });
    const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 20000 });

    assert.strictEqual(run.status, "failed", `致命错误: 任务应为 failed，实际 ${run.status}`);
    assert.strictEqual(run.mode, "optimize", "致命错误: mode 应为 optimize");
    assert.ok(run.error && typeof run.error.message === "string", "致命错误: 任务快照应带 error.message");
    assert.strictEqual(run.error.code, "ABORTED", "致命错误: run.error.code 应为 ABORTED");
    const errorText = [run.error.message, run.error.hint].filter(Boolean).join(" | ");
    assert.match(
      errorText,
      /未加载|not loaded|not be loaded|load the model|加载模型/i,
      `致命错误: error 应说明模型未加载，实际=${errorText}`
    );
    assert.strictEqual(run.pending, 0, "致命错误: 剩余项应被标记终结（pending=0）");
    assert.strictEqual(run.total, 4, "致命错误: total 应为 4");
    assert.strictEqual(run.okCount, 0, "致命错误: okCount 应为 0");
    assert.strictEqual(run.failedCount, 4, "致命错误: 4 张图都应标记 failed（含未处理项）");
    assert.strictEqual(run.processed, run.total, "致命错误: processed 应等于 total（中止时不应重复计数）");
    assert.strictEqual(
      run.okCount + run.failedCount + run.skippedCount,
      run.total,
      "致命错误: ok+failed+skipped 应等于 total"
    );

    const requests = ctx.mock.getRequests();
    assert.ok(
      requests.length <= 5,
      `致命错误: mock 请求数应 <= 5，实际 ${requests.length}`
    );
    assert.strictEqual(
      requests.length,
      3,
      `致命错误: 连续 3 次致命错误后应中止（4 张图、retries=0 应为 3 次请求），实际 ${requests.length}`
    );

    const failedItems = (run.items || []).filter((item) => item.status === "failed");
    assert.strictEqual(failedItems.length, 4, "致命错误: 4 个 item 均应为 failed");
    assert.ok(
      (run.items || []).every((item) => item.status === "failed"),
      "致命错误: 所有 item 应为 failed（无 pending/running 残留）"
    );

    const stageItem = failedItems.find((item) => item.error && item.error.stage);
    assert.ok(stageItem, "致命错误: 至少一个 failed item 的 error 应带 stage");
    assert.strictEqual(stageItem.error.stage, "generate", "致命错误: item.error.stage 应为 generate");
    assert.strictEqual(stageItem.error.stageLabel, "生成提示词", "致命错误: item.error.stageLabel 应为「生成提示词」");
    assert.match(
      String(stageItem.error.message),
      /^步骤 1（生成提示词）失败：/,
      `致命错误: item.error.message 应以阶段前缀开头，实际=${stageItem.error.message}`
    );
    assert.match(
      String(stageItem.error.message),
      /未加载|not loaded|not be loaded|load the model|加载模型/i,
      "致命错误: item.error.message 应包含模型未加载信息"
    );
    assertOptimizeSteps(stageItem, ["failed", "pending", "pending"], "fatal-stage-item");
    assert.strictEqual(stageItem.steps[0].status, "failed", "致命错误: 步骤 1 应标记 failed");
    assert.ok(stageItem.steps[0].error && stageItem.steps[0].error.message, "致命错误: 步骤 1 应记录 error");

    // 被中止的剩余项：error 应为「任务已中止」且 code=ABORTED
    const abortedItems = failedItems.filter((item) => !(item.error && item.error.stage));
    assert.ok(abortedItems.length >= 1, "致命错误: 应有剩余项被标记为「任务已中止」");
    for (const item of abortedItems) {
      assert.strictEqual(item.error.code, "ABORTED", "致命错误: 未处理项 error.code 应为 ABORTED");
      assert.match(String(item.error.message), /中止|未处理/, "致命错误: 未处理项 error.message 应说明任务已中止");
    }

    // 中止后不再继续发送请求
    const countAfterDone = ctx.mock.requestCount;
    await sleep(300);
    assert.strictEqual(
      ctx.mock.requestCount,
      countAfterDone,
      "致命错误: 任务中止后不应再继续发送请求"
    );
    assert.ok(fs.readdirSync(folder).every((name) => !name.endsWith(".bak")), "致命错误: 失败时不应产生 .bak");
  } finally {
    ctx.mock.configure({ modelNotLoaded: false });
  }
});

// --- 29. 标签优化：运行中取消 -----------------------------------------------

step("标签优化：运行中取消任务（无 pending 残留、停止请求）", async () => {
  ctx.mock.reset();
  ctx.mock.configure({ delayMs: 150, modelNotLoaded: false });
  try {
    const folder = runFolder("optimize-cancel");
    writePngWithTxt(folder, "c1.png", OPTIMIZE_EXISTING_TEXT, 101);
    writePngWithTxt(folder, "c2.png", OPTIMIZE_EXISTING_TEXT, 102);
    const config = await optimizeConfig({ run: { retries: 0 } });
    const startRes = await postJson("/api/run", { folder, config, mode: "optimize" });
    assertStatus(startRes, 202, "优化取消: POST /api/run 应返回 202");
    const runId = startRes.body.runId;
    assert.ok(typeof runId === "string" && runId.length > 0, "优化取消: 应返回 runId");

    // 等到任务运行中且已发出至少一次请求（mock delayMs=150 保证仍在阶段 1 内）
    await waitFor(
      async () => {
        const run = await getRun(runId);
        return run && (run.status === "running" || run.status === "preparing") && ctx.mock.requestCount >= 1;
      },
      { timeout: 10000, interval: 20, label: "优化取消: 任务进入运行并已发起请求" }
    );

    const cancelRes = await postJson("/api/run/cancel", { runId });
    assertStatus(cancelRes, 200, "优化取消: POST /api/run/cancel");
    assert.strictEqual(cancelRes.body.ok, true, "优化取消: cancel 应返回 { ok: true }");

    const run = await waitRunTerminal(runId, 15000);
    assert.strictEqual(run.status, "cancelled", `优化取消: 状态应为 cancelled，实际 ${run.status}`);
    assert.strictEqual(run.mode, "optimize", "优化取消: mode 应为 optimize");
    assert.strictEqual(run.total, 2, "优化取消: total 应为 2");
    assert.strictEqual(run.pending, 0, "优化取消: pending 应为 0");
    assert.strictEqual(run.processed, run.total, "优化取消: processed 应等于 total");
    assert.strictEqual(
      run.okCount + run.failedCount + run.skippedCount,
      run.total,
      "优化取消: 计数应闭合（ok+failed+skipped=total）"
    );
    assert.ok(Array.isArray(run.items) && run.items.length === 2, "优化取消: items 应为 2 项");
    for (const item of run.items) {
      assert.ok(VALID_ITEM_STATUSES.has(item.status), `优化取消: item.status 非法：${item.status}`);
      assert.notStrictEqual(item.status, "pending", "优化取消: 不应残留 pending item");
      assert.notStrictEqual(item.status, "running", "优化取消: 不应残留 running item");
    }
    assert.ok(run.current == null, "优化取消: 终态 current 应为 null");

    const countAfterDone = ctx.mock.requestCount;
    await sleep(400);
    assert.strictEqual(ctx.mock.requestCount, countAfterDone, "优化取消: 取消后不应继续发送请求");
    assert.ok(run.skippedCount >= 1, "优化取消: 取消时应有 skipped/failed 项（任务未完成）");
  } finally {
    ctx.mock.reset();
  }
});

// ===========================================================================
// 初始化 / 收尾 / 执行
// ===========================================================================

async function setup() {
  console.log("=== 图片打标器 E2E 测试（mock LM Studio，绝不连接真实 127.0.0.1:1234）===");

  ctx.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tagger-e2e-"));
  ctx.configPath = path.join(ctx.tmp, "config.json");
  ctx.fixturesRoot = path.join(ctx.tmp, "fixtures");
  ctx.fx = createFixtures(ctx.fixturesRoot);
  if (typeof ctx.fx.pngBytes === "object" && Buffer.isBuffer(ctx.fx.pngBytes)) {
    assert.ok(ctx.fx.pngBytes.length > 8, "fixtures: pngBytes 应为非空 PNG Buffer");
  }

  ctx.mock = await startMockLMStudio();
  assert.ok(ctx.mock.port > 0, "mock: 应监听随机端口");
  assert.notStrictEqual(ctx.mock.port, 1234, "mock: 随机端口不应等于真实 LM Studio 的 1234");
  console.log("mock LM Studio: " + ctx.mock.url);

  // 强制确保 server 不会连到真实 LM Studio：启动配置里 baseUrl 就是 mock
  const serverModule = require("../server.js");
  ctx.tagger = await serverModule.startTagger({
    port: 0,
    host: "127.0.0.1",
    configPath: ctx.configPath,
    openBrowser: false,
    config: {
      lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
      run: { resize: { enabled: false } },
      ui: { lastFolder: "" },
    },
    logger: silentLogger,
  });
  assert.ok(ctx.tagger && typeof ctx.tagger.url === "string", "startTagger 应返回 url");
  assert.strictEqual(typeof ctx.tagger.port, "number", "startTagger 应返回 port");
  assert.strictEqual(typeof ctx.tagger.close, "function", "startTagger 返回值应含 close()");
  assert.ok(ctx.tagger.manager, "startTagger 返回值应含 manager");
  assert.strictEqual(ctx.tagger.configPath, ctx.configPath, "startTagger 应回显 configPath");
  ctx.base = ctx.tagger.url.replace(/\/+$/, "");
  assert.ok(ctx.base.startsWith("http://127.0.0.1:"), `tagger 应监听 127.0.0.1，实际 ${ctx.base}`);
  assert.ok(!ctx.base.includes(":1234"), "tagger 端口不应是 1234（绝不接触真实 LM Studio）");
  console.log("tagger 服务: " + ctx.base);
  console.log("临时目录: " + ctx.tmp);
}

async function cleanup() {
  if (ctx.tagger) {
    try {
      await withTimeout(ctx.tagger.close(), 8000, "关闭 tagger 服务");
    } catch (err) {
      console.error("清理: 关闭 tagger 服务失败:", err.message);
    }
    ctx.tagger = null;
  }
  if (ctx.mock) {
    try {
      await withTimeout(ctx.mock.close(), 5000, "关闭 mock 服务");
    } catch (err) {
      console.error("清理: 关闭 mock 服务失败:", err.message);
    }
    ctx.mock = null;
  }
  if (ctx.tmp) {
    try {
      fs.rmSync(ctx.tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      console.error("清理: 删除临时目录失败（尽力而为）:", err.message);
    }
    ctx.tmp = null;
  }
}

// --- 锁定 tag（覆盖模式拓展） -----------------------------------------------

step("锁定 tag：覆盖时保留人数与角色名原大小写、过滤幻觉、自动备份且不覆盖已有 .bak", async () => {
  ctx.mock.reset();
  ctx.mock.configure({
    lockTagsResponse: [
      "2girls",
      "Rio_Takase",
      "Rio_Takase_school_form at the left",
      "Rio_Takase_battle_form at the right",
      "Fake_Hallucinated_Char",
    ],
  });
  const folder = runFolder("run-lock-tags");
  writePngFile(path.join(folder, "pair.png"), { width: 12, height: 12, seed: 3 });
  writePngFile(path.join(folder, "fresh.png"), { width: 12, height: 12, seed: 4 });
  const pairTxt = path.join(folder, "pair.txt");
  const originalText =
    "2girls, Rio_Takase, Rio_Takase_school_form at the left, Rio_Takase_battle_form at the right, old caption here.\n";
  fs.writeFileSync(pairTxt, originalText, "utf8");

  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "caption", separator: ", ", lowercase: true, dedupe: false, maxTags: 0 },
    run: {
      recursive: true,
      ifExists: "overwrite",
      lockTags: true,
      lockTagsBackup: true,
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 1,
      resize: { enabled: false },
    },
  });
  const { run } = await startRunAndWait({ folder, config, timeout: 20000 });
  assert.strictEqual(run.status, "completed", "lockTags: 任务应 completed");
  assert.strictEqual(run.okCount, 2, "lockTags: 2 张图都应成功");
  // pair.png：1 次纯文本锁定提取 + 1 次看图；fresh.png（无已有 txt）：只发 1 次看图
  assert.strictEqual(ctx.mock.requestCount, 3, "lockTags: 应共发出 3 次请求（新图不触发锁定提取）");

  const reqs = ctx.mock.getRequests();
  assert.strictEqual(reqs.filter((r) => !r.hasImage).length, 1, "lockTags: 锁定提取请求应为纯文本（不带图）");
  assert.strictEqual(reqs.filter((r) => r.hasImage).length, 2, "lockTags: 看图打标请求应为 2 次");

  const pairAfter = fs.readFileSync(pairTxt, "utf8");
  assert.ok(
    pairAfter.startsWith("2girls, Rio_Takase, Rio_Takase_school_form at the left, Rio_Takase_battle_form at the right, "),
    `lockTags: 应原样大小写保留锁定前缀，实际=${pairAfter}`
  );
  assert.ok(!pairAfter.includes("Fake_Hallucinated_Char"), "lockTags: 原文不存在的幻觉词应被过滤");
  assert.ok(pairAfter.includes("mock_tag_a"), "lockTags: 后面应接新生成的描述");

  const pairBak = pairTxt + ".bak";
  assert.ok(fs.existsSync(pairBak), "lockTags: 应生成 .txt.bak 备份");
  assert.strictEqual(fs.readFileSync(pairBak, "utf8"), originalText, "lockTags: .bak 内容应与原稿完全一致");

  const pairItem = run.items.find((it) => it.name === "pair.png");
  assert.ok(pairItem, "lockTags: 应能找到 pair.png 结果项");
  assert.deepStrictEqual(pairItem.lockedTags, [
    "2girls",
    "Rio_Takase",
    "Rio_Takase_school_form at the left",
    "Rio_Takase_battle_form at the right",
  ]);
  assert.strictEqual(pairItem.backupPath, pairBak);
  assert.ok(String(pairItem.warning || "").includes("忽略"), "lockTags: 忽略幻觉词应有提示 warning");

  // 二次覆盖：.bak 应保留最初原稿，不被第一次覆盖后的内容替代
  await startRunAndWait({ folder, onlyFiles: [path.join(folder, "pair.png")], config, timeout: 20000 });
  assert.strictEqual(fs.readFileSync(pairBak, "utf8"), originalText, "lockTags: 二次覆盖不应覆写已有 .bak");
});

step("锁定 tag：空锁定安全护栏与结构化不支持回退", async () => {
  ctx.mock.reset();
  const folder = runFolder("run-lock-guard");
  writePngFile(path.join(folder, "guard.png"), { width: 12, height: 12, seed: 5 });
  const guardTxt = path.join(folder, "guard.txt");
  const original = "2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, old text.\n";
  fs.writeFileSync(guardTxt, original, "utf8");

  // 1. 护栏：模型漏检返回空数组 → 必须失败并保留原文件
  ctx.mock.configure({ lockTagsResponse: [] });
  const config = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "caption", separator: ", " },
    run: {
      recursive: true,
      ifExists: "overwrite",
      lockTags: true,
      lockTagsBackup: true,
      structured: false,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 0,
      resize: { enabled: false },
    },
  });
  const r1 = await startRunAndWait({ folder, config, timeout: 20000 });
  assert.strictEqual(r1.run.failedCount, 1, "护栏: 疑似漏检应标记失败");
  assert.strictEqual(fs.readFileSync(guardTxt, "utf8"), original, "护栏: 原 txt 必须纹丝不动");
  assert.ok(!fs.existsSync(guardTxt + ".bak"), "护栏: 失败未写回时不应创建 .bak");

  // 2. 结构化不支持回退：仍能通过纯文本解析成功锁定
  ctx.mock.reset();
  ctx.mock.configure({ structuredUnsupported: true, lockTagsResponse: null });
  const r2 = await startRunAndWait({ folder, config, timeout: 20000 });
  assert.strictEqual(r2.run.okCount, 1, "回退: 结构化不支持时应回退纯文本并成功");
  const after = fs.readFileSync(guardTxt, "utf8");
  assert.ok(
    after.startsWith("2girls, Rio_Takase at the left, Akari_Hoshizaki at the right, "),
    `回退: 应锁定原有角色名和人数，实际=${after}`
  );

  // 3. tags 模式 + maxTags=1：锁定词不被截断，新标签去重
  ctx.mock.reset();
  const tagsFolder = runFolder("run-lock-tags-mode");
  writePngFile(path.join(tagsFolder, "t.png"), { width: 12, height: 12, seed: 6 });
  const tTxt = path.join(tagsFolder, "t.txt");
  fs.writeFileSync(tTxt, "2girls, Akari_Hoshizaki, old_desc", "utf8");
  const tagsCfg = await configWith({
    model: "mock-vlm-7b",
    lmstudio: { baseUrl: ctx.mock.url, apiKey: "" },
    output: { mode: "tags", separator: ", ", maxTags: 1, dedupe: true, lowercase: true },
    run: {
      recursive: true,
      ifExists: "overwrite",
      lockTags: true,
      lockTagsBackup: true,
      structured: true,
      extensions: ["png"],
      limit: 0,
      concurrency: 1,
      retries: 0,
      resize: { enabled: false },
    },
  });
  const r3 = await startRunAndWait({ folder: tagsFolder, config: tagsCfg, timeout: 20000 });
  assert.strictEqual(r3.run.okCount, 1, "tags模式: 应成功");
  const tAfter = fs.readFileSync(tTxt, "utf8").trim();
  assert.strictEqual(tAfter, "2girls, Akari_Hoshizaki, mock_tag_a", "tags模式: 锁定词不被 maxTags 截断且保留原大小写");
});

step("标签优化：锁定 tag（保留连字符角色名/人数、过滤幻觉、不被 maxTags 截断、空锁定护栏）", async () => {
  ctx.mock.reset();
  ctx.mock.configure({
    lockTagsResponse: [
      "2girls",
      "Rio-Takase",
      "Rio-Takase-school-form at the left",
      "Fake-Hallucinated-Char",
    ],
  });
  const folder = runFolder("optimize-lock-tags");
  const original = "2girls, Rio-Takase, Rio-Takase-school-form at the left, mock_old_tag.\n";
  const a = writePngWithTxt(folder, "a.png", original, 21);
  writePngWithTxt(folder, "b.png", null, 22);

  const config = await optimizeConfig({
    optimize: {
      lockTags: true,
      backupOriginal: true,
      onlyExisting: false,
      output: { separator: ", ", prefix: "", suffix: "", maxTags: 1, dedupe: true, lowercase: true },
    },
    run: { retries: 0 },
  });
  const { run } = await startRunAndWait({ folder, config, mode: "optimize", timeout: 30000 });
  assert.strictEqual(run.status, "completed", "optimize lockTags: 任务应 completed");
  assert.strictEqual(run.okCount, 2, "optimize lockTags: 2 张图都应成功");

  // a.png: 1 lock + 3 optimize (gen/compare/merge); b.png (无已有 txt): 0 lock + 2 optimize (gen/merge) = 6
  const reqs = ctx.mock.getRequests();
  assert.strictEqual(reqs.length, 6, `optimize lockTags: 应共发出 6 次请求，实际 ${reqs.length}`);
  assert.strictEqual(reqs[0].schemaName, "locked_tags", "a.png 应先执行锁定 tag 提取");
  assert.strictEqual(reqs[0].hasImage, false, "锁定 tag 提取应为纯文本请求");

  const aAfter = fs.readFileSync(a.txtPath, "utf8").trim();
  assert.ok(
    aAfter.startsWith("2girls, Rio-Takase, Rio-Takase-school-form at the left, "),
    `optimize lockTags: 应保留连字符与原大小写，实际=${aAfter}`
  );
  assert.ok(!aAfter.includes("Fake-Hallucinated-Char"), "optimize lockTags: 幻觉词应被过滤");
  assert.ok(fs.existsSync(a.txtPath + ".bak"), "optimize lockTags: 应生成 .txt.bak 备份");
  assert.strictEqual(fs.readFileSync(a.txtPath + ".bak", "utf8"), original, "optimize lockTags: .bak 应保留原稿");

  const itemA = findItem(run, "a.png");
  assert.deepStrictEqual(itemA.lockedTags, ["2girls", "Rio-Takase", "Rio-Takase-school-form at the left"]);
  assert.strictEqual(itemA.steps.length, 3, "optimize lockTags: 应保持 3 阶段结构");
  assert.ok(String(itemA.warning || "").includes("忽略"), "optimize lockTags: 应提示忽略幻觉词");
  assert.ok(
    itemA.diff && Array.isArray(itemA.diff.kept) && itemA.diff.kept.includes("Rio-Takase"),
    "optimize lockTags: diff.kept 应包含锁定的角色名"
  );

  const itemB = findItem(run, "b.png");
  assert.deepStrictEqual(itemB.lockedTags, [], "optimize lockTags: 无已有 txt 时 lockedTags 应为空数组");

  // 护栏：模型漏检返回空数组 → 不调用步骤 1~3、不创建 .bak、原 txt 纹丝不动
  ctx.mock.reset();
  ctx.mock.configure({ lockTagsResponse: [] });
  const guardFolder = runFolder("optimize-lock-guard");
  const guardOrig = "Rio-Takase, Rio-Takase-battle-form, old desc.\n";
  const g = writePngWithTxt(guardFolder, "guard.png", guardOrig, 23);
  const gRes = await startRunAndWait({ folder: guardFolder, config, mode: "optimize", timeout: 30000 });
  assert.strictEqual(gRes.run.failedCount, 1, "optimize 护栏: 疑似漏锁应标记失败");
  assert.strictEqual(ctx.mock.requestCount, 1, "optimize 护栏: 应仅发出 1 次锁定提取请求，不进入步骤 1~3");
  assert.strictEqual(fs.readFileSync(g.txtPath, "utf8"), guardOrig, "optimize 护栏: 原 txt 必须纹丝不动");
  assert.ok(!fs.existsSync(g.txtPath + ".bak"), "optimize 护栏: 失败未写回时不应创建 .bak");

  // 结构化不支持回退：锁定提取触发 fallback 后，步骤 2 应直接复用 fallback 不再发多余失败请求
  ctx.mock.reset();
  ctx.mock.configure({ structuredUnsupported: true, lockTagsResponse: null });
  const fbFolder = runFolder("optimize-lock-fallback");
  const fbOrig = "2girls, Akari-Hoshizaki at the left, old desc.\n";
  const fb = writePngWithTxt(fbFolder, "fb.png", fbOrig, 24);
  const fbRes = await startRunAndWait({ folder: fbFolder, config, mode: "optimize", timeout: 30000 });
  assert.strictEqual(fbRes.run.okCount, 1, "optimize 回退: 应回退纯文本并成功");
  const fbAfter = fs.readFileSync(fb.txtPath, "utf8").trim();
  assert.ok(
    fbAfter.startsWith("2girls, Akari-Hoshizaki at the left, "),
    `optimize 回退: 应锁定原有连字符角色名和人数，实际=${fbAfter}`
  );
  // 1 次锁定失败触发回退 + 1 次锁定重试 + gen + compare(无 structured) + merge(无 structured) = 5 次
  assert.strictEqual(ctx.mock.requestCount, 5, `optimize 回退: 应全局记忆 fallback 共 5 次请求，实际 ${ctx.mock.requestCount}`);
});

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

async function main() {
  const startedAt = Date.now();
  const watchdog = setTimeout(() => {
    console.error("\n[E2E] 全局超时（120000ms），强制退出");
    process.exit(1);
  }, 120000);

  let passed = 0;
  const failures = [];

  try {
    try {
      await setup();
    } catch (err) {
      await cleanup();
      console.error("\n[E2E] 初始化失败：\n" + (err && err.stack ? err.stack : String(err)));
      console.log(`\n===== E2E 汇总: 0 通过 / 1 失败 / 共 ${steps.length} 项 =====`);
      process.exitCode = 1;
      return;
    }

    for (const item of steps) {
      try {
        await item.fn();
        passed += 1;
        console.log(`PASS  ${item.name}`);
      } catch (err) {
        failures.push({ name: item.name, err });
        console.log(`FAIL  ${item.name}`);
      }
    }

    await cleanup();

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `\n===== E2E 汇总: ${passed} 通过 / ${failures.length} 失败 / 共 ${steps.length} 项，用时 ${elapsed}s =====`
    );
    if (failures.length > 0) {
      for (const failure of failures) {
        console.error(`\n--- FAIL: ${failure.name} ---`);
        console.error(failure.err && failure.err.stack ? failure.err.stack : failure.err);
      }
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(watchdog);
  }
}

main().catch((err) => {
  console.error("[E2E] 未捕获异常:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
