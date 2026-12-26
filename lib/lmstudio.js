"use strict";

const { LMError, TaggerError } = require("./errors");

const CONNECT_CODES = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
];

const NOT_LOADED_RE = /(not loaded|no model loaded|load the model|model is not loaded|please load)/i;
const NOT_FOUND_RE = /(not found|does not exist|no such model|unknown model)/i;
const STRUCTURED_RE = /(response_format|json_schema|structured|grammar)/i;

/**
 * 规范化 LM Studio 服务地址：
 * - 空 → ""
 * - 无协议 → 补 http://
 * - 仅 http/https；去尾部 "/" 与尾部 "/v1"
 */
function normalizeBaseUrl(url) {
  let u = String(url == null ? "" : url).trim();
  if (!u) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = "http://" + u;
  u = u.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(u);
  } catch (_) {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  return u;
}

function hintFor(kind, baseUrl) {
  const base = baseUrl || "http://127.0.0.1:1234";
  switch (kind) {
    case "connection":
      return `无法连接 LM Studio（${base}）。请确认 LM Studio / Bionic 已启动，并在「Developer → Local Server」开启服务（默认端口 1234）。`;
    case "auth":
      return "API Key 无效或缺失，请在设置中检查 API Key（LM Studio 默认不要求 API Key，可留空）。";
    case "model_not_loaded":
      return "模型未加载。请在 LM Studio 中先加载所选视觉模型，或开启 Developer → Settings 里的「Just-In-Time model loading」后重试。";
    case "model_not_found":
      return "所选模型不存在，请点击「刷新模型」后重新选择。";
    case "rate_limited":
      return "请求过于频繁（429），请降低并发数或稍后重试。";
    case "server_error":
      return "LM Studio 服务端错误，请稍后重试或查看 LM Studio 日志。";
    case "structured_unsupported":
      return "该模型不支持结构化 JSON 输出，已自动回退为纯文本解析。";
    case "timeout":
      return "请求超时。大模型首次推理较慢，可增大「单图超时」或使用更小/已加载的模型。";
    case "cancelled":
      return "请求已取消。";
    case "empty":
      return "模型返回了空内容。可提高 max_tokens、调整提示词后重试。";
    default:
      return "";
  }
}

/**
 * 把任意错误（网络错误 / HTTP 状态错误 / 已有 LMError）统一分类为 LMError。
 * 分类用于：是否重试、是否致命、给用户的 hint。
 */
function classifyError(err, { baseUrl = "" } = {}) {
  if (err instanceof LMError) {
    if (!err.hint) err.hint = hintFor(err.kind, baseUrl);
    return err;
  }
  const status = Number(err && (err.status || err.statusCode)) || 0;
  const message = String(
    (err && (err.serverMessage || err.message)) || "未知错误"
  ).trim();
  const lower = message.toLowerCase();
  const code = String((err && (err.code || (err.cause && err.cause.code))) || "");
  const name = String((err && err.name) || "");

  const isAbort = name === "AbortError" || /aborted|abort/i.test(message);
  const isTimeout = /timeout|timed out|ETIMEDOUT/i.test(message) || code === "ETIMEDOUT";
  const isConn = CONNECT_CODES.includes(code) || /fetch failed|network|socket hang up/i.test(message);

  if (!status) {
    if (isConn) {
      return new LMError(`无法连接 LM Studio：${message}`, {
        kind: "connection",
        retryable: true,
        hint: hintFor("connection", baseUrl),
        cause: err,
      });
    }
    if (isTimeout) {
      return new LMError(`请求超时：${message}`, {
        kind: "timeout",
        retryable: true,
        hint: hintFor("timeout", baseUrl),
        cause: err,
      });
    }
    if (isAbort) {
      return new LMError("请求已取消", { kind: "cancelled", retryable: false, hint: hintFor("cancelled"), cause: err });
    }
  }

  if (status === 401 || status === 403) {
    return new LMError(`鉴权失败（HTTP ${status}）：${message}`, {
      kind: "auth",
      status,
      retryable: false,
      hint: hintFor("auth", baseUrl),
      cause: err,
    });
  }
  if (status === 404) {
    return new LMError(`模型或接口不存在（HTTP 404）：${message}`, {
      kind: "model_not_found",
      status,
      retryable: false,
      hint: hintFor("model_not_found", baseUrl),
      cause: err,
    });
  }
  if (status === 400) {
    if (NOT_LOADED_RE.test(message)) {
      return new LMError(`模型未加载：${message}`, {
        kind: "model_not_loaded",
        status,
        retryable: false,
        hint: hintFor("model_not_loaded", baseUrl),
        cause: err,
      });
    }
    if (STRUCTURED_RE.test(message)) {
      return new LMError(`模型不支持结构化输出：${message}`, {
        kind: "structured_unsupported",
        status,
        retryable: false,
        hint: hintFor("structured_unsupported", baseUrl),
        cause: err,
      });
    }
    if (/model/i.test(message) && NOT_FOUND_RE.test(message)) {
      return new LMError(`模型不可用：${message}`, {
        kind: "model_not_found",
        status,
        retryable: false,
        hint: hintFor("model_not_found", baseUrl),
        cause: err,
      });
    }
    return new LMError(`请求参数错误（HTTP 400）：${message}`, {
      kind: "http",
      status,
      retryable: false,
      hint: hintFor("http", baseUrl),
      cause: err,
    });
  }
  if (status === 429) {
    return new LMError(`请求过于频繁（HTTP 429）：${message}`, {
      kind: "rate_limited",
      status,
      retryable: true,
      hint: hintFor("rate_limited", baseUrl),
      cause: err,
    });
  }
  if (status >= 500) {
    return new LMError(`LM Studio 服务端错误（HTTP ${status}）：${message}`, {
      kind: "server_error",
      status,
      retryable: true,
      hint: hintFor("server_error", baseUrl),
      cause: err,
    });
  }
  return new LMError(message || `HTTP ${status || "错误"}`, {
    kind: "http",
    status,
    retryable: status >= 500,
    hint: hintFor("http", baseUrl),
    cause: err,
  });
}

/** 把 HTTP 错误响应体解析成可读 message。 */
function extractServerMessage(text) {
  if (!text) return "";
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object") {
      if (obj.error && typeof obj.error === "object" && obj.error.message) return String(obj.error.message);
      if (typeof obj.error === "string") return obj.error;
      if (obj.message) return String(obj.message);
    }
  } catch (_) {
    /* 非 JSON，直接用原文 */
  }
  return String(text).slice(0, 500);
}

/** 组合外部取消信号与超时。 */
function linkAbort(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const state = { timedOut: false, aborted: false };
  let timer = null;
  const onAbort = () => {
    state.aborted = true;
    controller.abort(new Error("aborted"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      state.timedOut = true;
      controller.abort(new Error("timeout"));
    }, timeoutMs);
    if (timer.unref) timer.unref();
  }
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  };
  return { controller, state, cleanup };
}

class LMStudioClient {
  constructor({ baseUrl = "http://127.0.0.1:1234", apiKey = "", timeoutMs = 8000 } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl) || "http://127.0.0.1:1234";
    this.apiKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.timeoutMs = timeoutMs;
  }

  headers(extra = {}) {
    const h = { "Content-Type": "application/json", ...extra };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async request(apiPath, { method = "GET", body = null, timeoutMs = null, signal = null, expectJson = true } = {}) {
    const link = linkAbort(signal, timeoutMs == null ? this.timeoutMs : timeoutMs);
    const url = this.baseUrl + apiPath;
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: this.headers(),
        body: body == null ? undefined : JSON.stringify(body),
        signal: link.controller.signal,
      });
    } catch (err) {
      if (link.state.aborted) {
        throw new LMError("请求已取消", { kind: "cancelled", retryable: false, hint: hintFor("cancelled") });
      }
      if (link.state.timedOut) {
        throw new LMError(`请求超时（${timeoutMs == null ? this.timeoutMs : timeoutMs}ms）`, {
          kind: "timeout",
          retryable: true,
          hint: hintFor("timeout", this.baseUrl),
          cause: err,
        });
      }
      throw classifyError(err, { baseUrl: this.baseUrl });
    } finally {
      link.cleanup();
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const serverMessage = extractServerMessage(text);
      throw classifyError(
        { status: res.status, message: serverMessage || `HTTP ${res.status}`, serverMessage },
        { baseUrl: this.baseUrl }
      );
    }
    if (!expectJson) return text;
    if (!text) throw new LMError("LM Studio 返回空响应", { kind: "empty", retryable: true, hint: hintFor("empty") });
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new LMError(`LM Studio 返回了无法解析的 JSON：${err.message}`, {
        kind: "http",
        status: res.status,
        retryable: false,
        hint: "请确认服务地址正确（应为 LM Studio 的 Local Server 地址）。",
        cause: err,
      });
    }
  }

  /** 拉取模型列表：优先原生 API，失败回退 OpenAI 兼容 API。 */
  async listModels(signal = null) {
    let nativeErr = null;
    try {
      const data = await this.request("/api/v0/models", { signal });
      const models = Array.isArray(data && data.data) ? data.data.map(mapNativeModel) : [];
      return { models, source: "native" };
    } catch (err) {
      nativeErr = err;
      if (err instanceof LMError && (err.kind === "cancelled" || err.kind === "auth")) throw err;
    }
    // 回退 /v1/models（老版本 LM Studio / 部分兼容服务）
    try {
      const data = await this.request("/v1/models", { signal });
      const models = Array.isArray(data && data.data)
        ? data.data
            .map((m) => (m && typeof m.id === "string" ? mapOpenAiModel(m) : null))
            .filter(Boolean)
        : [];
      return { models, source: "openai" };
    } catch (err) {
      if (err instanceof LMError && err.kind === "cancelled") throw err;
      // 连接类错误优先报连接（更有诊断价值）
      if (err instanceof LMError && err.kind === "connection") throw err;
      throw nativeErr || err;
    }
  }

  /**
   * 发起一次多模态对话，返回 { content, usage, raw }。
   * structured=true 且未传 schema 时，使用默认 image_tags（tags + caption）schema；
   * 传入 schema 时按其请求 JSON Schema（用于优化模式的对比步骤）。
   */
  async chat({
    model,
    messages,
    temperature = 0.2,
    maxTokens = 512,
    structured = false,
    schema = null,
    schemaName = "image_tags",
    signal = null,
    timeoutMs = null,
  } = {}) {
    const payload = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
    };
    const customSchema = schema && typeof schema === "object" ? schema : null;
    if (structured || customSchema) {
      const finalSchema = customSchema || {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          caption: { type: "string" },
        },
        required: ["tags"],
        additionalProperties: false,
      };
      const name =
        typeof schemaName === "string" && schemaName.trim() ? schemaName.trim() : "image_tags";
      payload.response_format = {
        type: "json_schema",
        json_schema: {
          name,
          strict: true,
          schema: finalSchema,
        },
      };
    }
    const data = await this.request("/v1/chat/completions", {
      method: "POST",
      body: payload,
      signal,
      timeoutMs: timeoutMs == null ? Math.max(this.timeoutMs, 180000) : timeoutMs,
    });
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const msg = choice && choice.message ? choice.message : {};
    let content = msg.content;
    if (Array.isArray(content)) {
      content = content.map((part) => (typeof part === "string" ? part : part && part.text ? part.text : "")).join("");
    }
    if (typeof content !== "string") content = content == null ? "" : String(content);
    content = content.trim();
    if (!content) {
      throw new LMError("模型返回了空内容", { kind: "empty", retryable: true, hint: hintFor("empty") });
    }
    return { content, usage: (data && data.usage) || null, raw: data };
  }

  /** 健康检查：不抛错，返回 { ok, latencyMs, error? }。 */
  async ping() {
    const t0 = Date.now();
    try {
      await this.request("/v1/models", { timeoutMs: 5000 });
      return { ok: true, latencyMs: Date.now() - t0 };
    } catch (err) {
      const lmErr = classifyError(err, { baseUrl: this.baseUrl });
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: { message: lmErr.message, kind: lmErr.kind, hint: lmErr.hint },
      };
    }
  }
}

function mapNativeModel(m) {
  const type = typeof m.type === "string" ? m.type : "unknown";
  const contextLength =
    Number.isFinite(m.loaded_context_length) && m.loaded_context_length > 0
      ? m.loaded_context_length
      : Number.isFinite(m.max_context_length) && m.max_context_length > 0
        ? m.max_context_length
        : null;
  return {
    id: String(m.id || ""),
    type,
    state: typeof m.state === "string" ? m.state : "unknown",
    quantization: m.quantization || null,
    arch: m.arch || null,
    publisher: m.publisher || null,
    contextLength,
    vision: type === "vlm",
  };
}

function mapOpenAiModel(m) {
  return {
    id: String(m.id),
    type: "unknown",
    state: "unknown",
    quantization: null,
    arch: null,
    publisher: null,
    contextLength: null,
    vision: null,
  };
}

module.exports = {
  LMStudioClient,
  LMError,
  TaggerError,
  normalizeBaseUrl,
  classifyError,
  hintFor,
  mapNativeModel,
  mapOpenAiModel,
  extractServerMessage,
  linkAbort,
};
