"use strict";

/**
 * mock-lmstudio.js — LM Studio OpenAI 兼容 API 的本地模拟服务器（SPEC 12.1）
 *
 * 零第三方依赖，仅使用 Node 内置模块；只监听 127.0.0.1 的随机端口，
 * 绝不接触真实 LM Studio / 真实模型 / 显存。
 *
 * 导出：
 *   startMockLMStudio(overrides) -> Promise<{
 *     url, port, state,
 *     configure(patch), reset(), close(), getRequests(), requestCount
 *   }>
 *
 * 标签优化模式（SPEC 15）测试扩展（向后兼容，无标记时行为与基础模式完全一致）：
 *   - state 新增 optimizeCompareRaw:false；
 *   - 每次请求额外记录 schemaName / promptText；
 *   - 消息文本含测试专用标记 MOCK_OPTIMIZE_GENERATE / COMPARE / MERGE 时返回对应阶段内容。
 */

const http = require("node:http");
const crypto = require("node:crypto");

const MOCK_DEBUG = process.env.MOCK_DEBUG === "1";

/** 测试专用标记：仅出现在 e2e 自定义的优化提示词里，真实默认提示词不含这些字符串。 */
const OPTIMIZE_MARKERS = Object.freeze({
  generate: "MOCK_OPTIMIZE_GENERATE",
  compare: "MOCK_OPTIMIZE_COMPARE",
  merge: "MOCK_OPTIMIZE_MERGE",
});

/** 优化流水线各阶段的可预期 mock 输出（e2e 断言可直接引用，避免多处硬编码）。 */
const OPTIMIZE_MOCK = Object.freeze({
  promptPrefix: "mock generated prompt for ",
  promptSuffix: " with detailed scene",
  compare: Object.freeze({
    generatedTags: Object.freeze(["mock_tag_a", "mock_new_tag"]),
    keepTags: Object.freeze(["mock_tag_a"]),
    missingTags: Object.freeze(["mock_new_tag"]),
    conflictTags: Object.freeze(["mock_old_tag"]),
    analysis: "mock compare analysis",
  }),
  compareRaw: "mock raw comparison: keep mock_tag_a; add mock_new_tag; remove mock_old_tag",
  mergeTags: Object.freeze(["mock_tag_a", "mock_new_tag", "mock_final_tag"]),
  mergeCaption: "A mock optimized caption.",
});

/** 请求记录中 promptText 的最大长度（避免长 txt 把请求记录撑大）。 */
const PROMPT_TEXT_LIMIT = 8000;

function debugLog(...args) {
  if (MOCK_DEBUG) console.log("[mock-lmstudio]", ...args);
}

function deepClone(value) {
  if (value === null || typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value));
}

/** 默认 2 个模型：一个已加载的 vlm、一个未加载的 llm（SPEC 12.1） */
function defaultModels() {
  return [
    {
      id: "mock-vlm-7b",
      object: "model",
      type: "vlm",
      state: "loaded",
      quantization: "Q4_K_M",
      arch: "qwen2vl",
      publisher: "mock",
      max_context_length: 8192,
      loaded_context_length: 4096,
    },
    {
      id: "mock-llm-7b",
      object: "model",
      type: "llm",
      state: "not-loaded",
      quantization: "Q4_K_M",
    },
  ];
}

/** SPEC 12.1 规定的 state 初始字段 */
function defaultState() {
  return {
    models: defaultModels(),
    failuresRemaining: 0,
    failStatus: 500,
    failMessage: "",
    delayMs: 0,
    requireApiKey: false,
    // 追加字段：requireApiKey=true 时，Authorization: Bearer <requiredApiKey> 才通过
    requiredApiKey: "secret",
    modelNotLoaded: false,
    structuredUnsupported: false,
    // 标签优化测试：为 true 时 MOCK_OPTIMIZE_COMPARE 返回非 JSON 原文（模拟对比结果解析失败）
    optimizeCompareRaw: false,
    // 锁定 tag 测试：null=按默认规则从原 txt 提取；数组/字符串=自定义返回
    lockTagsResponse: null,
    requests: [],
  };
}

/** 深合并 patch 到 base（返回新对象，base 不被修改） */
function mergePatch(base, patch) {
  const out = deepClone(base);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return out;
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      out[key] &&
      typeof out[key] === "object" &&
      !Array.isArray(out[key])
    ) {
      out[key] = mergePatch(out[key], value);
    } else {
      out[key] = deepClone(value);
    }
  }
  return out;
}

function sendJson(res, status, payload) {
  if (!res || res.writableEnded || res.destroyed) return false;
  let body;
  try {
    body = Buffer.from(JSON.stringify(payload), "utf8");
  } catch (err) {
    body = Buffer.from('{"error":{"message":"mock 序列化失败"}}', "utf8");
    status = 500;
  }
  try {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    res.end(body);
    return true;
  } catch (err) {
    debugLog("写入响应失败:", err && err.message);
    return false;
  }
}

/** 读取请求体（上限 32MB，图片 base64 可能较大） */
function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("请求已中断")));
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  const text = buf.toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error("请求体不是合法 JSON"), { statusCode: 400 });
  }
}

function getBearerToken(req) {
  const header = req.headers && req.headers.authorization;
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

function checkAuth(req, state) {
  const token = getBearerToken(req);
  if (!state.requireApiKey) return { ok: true, token };
  return { ok: Boolean(token) && token === state.requiredApiKey, token };
}

function sha8(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 8);
}

/** 从 messages 中提取 image_url 的 data URL（兼容少见的字符串 content） */
function extractImageUrl(body) {
  const messages = body && Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part) continue;
        if (part.type === "image_url") {
          let url = null;
          if (typeof part.image_url === "string") url = part.image_url;
          else if (part.image_url && typeof part.image_url.url === "string") url = part.image_url.url;
          if (typeof url === "string" && url) return url;
        }
      }
    } else if (typeof content === "string" && content.startsWith("data:image/")) {
      return content;
    }
  }
  return null;
}

/** 拼接所有消息中的文本（system + user 文本段），用于测试标记检测与请求记录。 */
function collectPromptText(body) {
  const messages = body && Array.isArray(body.messages) ? body.messages : [];
  const parts = [];
  for (const message of messages) {
    if (!message) continue;
    const content = message.content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part) continue;
        if (typeof part === "string") parts.push(part);
        else if (typeof part.text === "string") parts.push(part.text);
      }
    }
  }
  return parts.join("\n").slice(0, PROMPT_TEXT_LIMIT);
}

/** 结构化请求的 schema 名称（body.response_format.json_schema.name），否则 null。 */
function schemaNameOf(body) {
  const responseFormat = body && body.response_format;
  const jsonSchema = responseFormat && responseFormat.json_schema;
  const name = jsonSchema && jsonSchema.name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

/** 统一构造 chat.completion 响应体（保持 SPEC 12.1 的字段不变）。 */
function sendChatCompletion(res, model, content) {
  sendJson(res, 200, {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model || "mock-vlm-7b",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
}

/**
 * 标签优化测试：根据提示词中的测试标记返回阶段内容。
 * 返回 null 表示未命中任何标记，走原有基础打标通用响应。
 */
function optimizeMarkedContent(state, promptText, image, structured) {
  const { generate, compare, merge } = OPTIMIZE_MARKERS;
  // 检测顺序：compare → merge → generate。
  // 真实阶段里步骤 3 的提示词会包含步骤 1 的输出与步骤 2 的对比结果，
  // 但这两者都不会回显任何标记，因此各阶段只会命中自己的标记。
  if (promptText.includes(compare)) {
    if (state.optimizeCompareRaw) return OPTIMIZE_MOCK.compareRaw;
    return JSON.stringify(OPTIMIZE_MOCK.compare);
  }
  if (promptText.includes(merge)) {
    if (structured) {
      return JSON.stringify({ tags: OPTIMIZE_MOCK.mergeTags.slice(), caption: OPTIMIZE_MOCK.mergeCaption });
    }
    return OPTIMIZE_MOCK.mergeTags.join(", ");
  }
  if (promptText.includes(generate)) {
    return OPTIMIZE_MOCK.promptPrefix + image.hash + OPTIMIZE_MOCK.promptSuffix;
  }
  return null;
}

function describeImage(dataUrl) {
  if (!dataUrl) return { hasImage: false, bytesLen: 0, hash: "noimage", mime: null };
  if (!dataUrl.startsWith("data:")) return { hasImage: true, bytesLen: 0, hash: sha8(dataUrl), mime: null };
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return { hasImage: true, bytesLen: 0, hash: sha8(dataUrl), mime: null };
  const meta = dataUrl.slice(5, comma);
  const base64 = dataUrl.slice(comma + 1);
  let bytesLen = 0;
  try {
    bytesLen = Buffer.from(base64, "base64").length;
  } catch (err) {
    bytesLen = 0;
  }
  return {
    hasImage: true,
    bytesLen,
    // SPEC 12.1：imageHash = sha256(base64).slice(0, 8)
    hash: sha8(base64),
    mime: meta.split(";")[0] || null,
  };
}

/** 可被请求中断的延迟（客户端 abort 时立刻结束） */
function delayInterruptible(res, ms) {
  if (!(ms > 0)) return Promise.resolve(true);
  if (!res || res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(true), ms);
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.removeListener("close", onClose);
      resolve(value);
    }
    function onClose() {
      if (!res.writableEnded) finish(false);
    }
    res.on("close", onClose);
  });
}

async function startMockLMStudio(overrides) {
  const initial = mergePatch(defaultState(), overrides && typeof overrides === "object" ? overrides : {});
  if (!Array.isArray(initial.models) || initial.models.length === 0) initial.models = defaultModels();
  initial.requests = [];

  /** 可变 state：reset()/configure() 都原地修改这个对象，外部持有的引用始终有效 */
  const state = deepClone(initial);
  const sockets = new Set();
  let closed = false;

  function configure(patch) {
    const next = mergePatch(state, patch && typeof patch === "object" ? patch : {});
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, next);
    return { ok: true };
  }

  function reset() {
    const fresh = deepClone(initial);
    fresh.requests = [];
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, fresh);
    return { ok: true };
  }

  async function handleChat(res, body, auth) {
    const model = body && typeof body.model === "string" ? body.model : null;
    const image = describeImage(extractImageUrl(body || {}));
    const structured = Boolean(body && body.response_format);
    const promptText = collectPromptText(body || {});
    const schemaName = schemaNameOf(body || {});

    // 每次 chat/completions 请求都记录（包括失败请求），便于重试类断言
    state.requests.push({
      model,
      hasImage: image.hasImage,
      structured,
      auth: Boolean(auth && auth.token),
      bytesLen: image.bytesLen,
      hash: image.hash,
      ts: Date.now(),
      // 标签优化测试追加字段（保持既有字段不变）
      schemaName,
      promptText,
    });

    if (state.delayMs > 0) {
      const completed = await delayInterruptible(res, state.delayMs);
      if (!completed) {
        debugLog("请求在 delayMs 期间被中断，不返回响应");
        return;
      }
    }

    if (state.structuredUnsupported && structured) {
      sendJson(res, 400, { error: { message: "response_format is not supported by this model" } });
      return;
    }

    if (state.failuresRemaining > 0) {
      state.failuresRemaining -= 1;
      const status = Number.isInteger(state.failStatus) ? state.failStatus : 500;
      sendJson(res, status, { error: { message: state.failMessage || "mock transient failure" } });
      return;
    }

    if (state.modelNotLoaded) {
      sendJson(res, 400, {
        error: {
          message: `Model '${model}' is not loaded. Please load the model in LM Studio or enable JIT model loading.`,
        },
      });
      return;
    }

    const known = state.models.some((item) => item && item.id === model);
    if (!known) {
      sendJson(res, 404, { error: { message: `Model '${model}' not found.` } });
      return;
    }

    // 锁定 tag 识别测试分支
    const isLockRequest =
      schemaName === "locked_tags" || promptText.includes("Extract ONLY character count tags");
    if (isLockRequest) {
      let lockContent;
      if (Array.isArray(state.lockTagsResponse)) {
        lockContent = structured
          ? JSON.stringify({ lockedTags: state.lockTagsResponse })
          : state.lockTagsResponse.join(", ");
      } else if (typeof state.lockTagsResponse === "string") {
        lockContent = state.lockTagsResponse;
      } else {
        const marker = "【原 txt 文本】";
        const pos = promptText.indexOf(marker);
        const existingPart = pos >= 0 ? promptText.slice(pos + marker.length).trim() : "";
        const extracted = [];
        for (const seg of existingPart.split(/[,，;；\n]/)) {
          const t = seg.trim();
          if (!t) continue;
          if (/^(?:\d+\+?\s*(?:girls?|boys?|others?)|solo|multiple_girls|multiple_boys)$/i.test(t)) {
            extracted.push(t);
          } else if (/^[A-Z][a-z]+(?:[_-][A-Za-z]+)+(?:\s+at\s+(?:the\s+)?(?:left|right|middle|center|front|back|behind\b.*))?$/.test(t)) {
            extracted.push(t);
          }
        }
        lockContent = structured
          ? JSON.stringify({ lockedTags: extracted })
          : extracted.join(", ");
      }
      sendChatCompletion(res, model, lockContent);
      return;
    }

    // 标签优化流水线：按消息中的测试标记返回阶段内容
    const optimizedContent = optimizeMarkedContent(state, promptText, image, structured);
    if (optimizedContent !== null) {
      sendChatCompletion(res, model, optimizedContent);
      return;
    }

    const tags = ["mock_tag_a", "mock_tag_b", "mock_tag_c", "img_" + image.hash, "bytes_" + image.bytesLen];
    const content = structured
      ? JSON.stringify({ tags, caption: "A mock caption for " + image.hash + "." })
      : tags.join(", ");
    sendChatCompletion(res, model, content);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method || "GET";
    debugLog(method, pathname);

    // ---- __mock 控制端点：不受 requireApiKey 影响 ----
    if (pathname === "/__mock/configure" && method === "POST") {
      const patch = await readJsonBody(req);
      configure(patch);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/__mock/state" && method === "GET") {
      sendJson(res, 200, Object.assign(deepClone(state), { requestCount: state.requests.length }));
      return;
    }
    if (pathname === "/__mock/requests" && method === "GET") {
      sendJson(res, 200, deepClone(state.requests));
      return;
    }

    // 统一读取 POST/PUT 请求体（chat 需要；也避免响应未消费请求体）
    let body = null;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err && err.statusCode === 413 ? 413 : 400, {
          error: { message: (err && err.message) || "请求体解析失败" },
        });
        return;
      }
    }

    // ---- 鉴权：requireApiKey=true 时所有 API 端点都要求正确的 Bearer Key ----
    const auth = checkAuth(req, state);
    if (!auth.ok) {
      sendJson(res, 401, { error: { message: "Invalid API key provided." } });
      return;
    }

    // ---- LM Studio 原生模型列表 ----
    if (pathname === "/api/v0/models" && method === "GET") {
      sendJson(res, 200, { object: "list", data: deepClone(state.models) });
      return;
    }

    // ---- OpenAI 兼容模型列表 ----
    if (pathname === "/v1/models" && method === "GET") {
      sendJson(res, 200, {
        object: "list",
        data: state.models.map((item) => ({ id: item.id, object: "model", owned_by: "mock" })),
      });
      return;
    }

    // ---- OpenAI 兼容对话 ----
    if (pathname === "/v1/chat/completions" && method === "POST") {
      await handleChat(res, body || {}, auth);
      return;
    }

    sendJson(res, 404, { error: { message: `mock 未实现的端点: ${method} ${pathname}` } });
  }

  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handleRequest(req, res))
      .catch((err) => {
        debugLog("处理请求异常:", err && err.stack ? err.stack : err);
        sendJson(res, 500, { error: { message: (err && err.message) || "mock 内部错误" } });
      });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    function onError(err) {
      server.removeListener("listening", onListening);
      reject(err);
    }
    function onListening() {
      server.removeListener("error", onError);
      resolve();
    }
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const port = server.address().port;
  const url = "http://127.0.0.1:" + port;

  async function close() {
    if (closed) return;
    closed = true;
    const closePromise = new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch (err) {
        resolve();
      }
    });
    if (typeof server.closeAllConnections === "function") {
      try {
        server.closeAllConnections();
      } catch (err) {
        /* ignore */
      }
    }
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch (err) {
        /* ignore */
      }
    }
    sockets.clear();
    await closePromise;
  }

  const api = {
    url,
    port,
    state,
    configure,
    reset,
    close,
    getRequests() {
      return state.requests.map((item) => Object.assign({}, item));
    },
    get requestCount() {
      return state.requests.length;
    },
  };

  debugLog("mock LM Studio 已启动:", url);
  return api;
}

module.exports = { startMockLMStudio, defaultModels, OPTIMIZE_MARKERS, OPTIMIZE_MOCK };
