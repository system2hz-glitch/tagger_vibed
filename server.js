"use strict";

const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { spawn } = require("child_process");

const { TaggerError } = require("./lib/errors");
const util = require("./lib/util");
const {
  loadConfig,
  saveConfig,
  normalizeConfig,
  defaultConfig,
  PROMPT_PRESETS,
} = require("./lib/config");
const { RunManager, RUN_MODES } = require("./lib/job");
const { discoverImages } = require("./lib/discover");
const dirs = require("./lib/dirs");
const { probePillow, getImageMime } = require("./lib/image");
const { LMStudioClient } = require("./lib/lmstudio");

const APP_ROOT = __dirname;
const PUBLIC_DIR = path.join(APP_ROOT, "public");
const DEFAULT_CONFIG_PATH = path.join(APP_ROOT, "data", "config.json");
const PID_DIR = path.join(APP_ROOT, "data");
const PID_FILE = path.join(PID_DIR, "server.pid");
const VERSION = readVersion();
const MAX_BODY = 4 * 1024 * 1024;

function readVersion() {
  try {
    return require("./package.json").version || "1.0.0";
  } catch (_) {
    return "1.0.0";
  }
}

/** 深合并（数组整体替换；undefined 忽略）。 */
function deepMerge(base, patch) {
  if (patch === undefined || patch === null) return base;
  if (Array.isArray(patch)) return patch.slice();
  if (typeof patch !== "object") return patch;
  const out = base && typeof base === "object" && !Array.isArray(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function jsonError(err) {
  const code = (err && err.code) || "INTERNAL_ERROR";
  const message = (err && err.message) || "服务器内部错误";
  const hint = (err && err.hint) || "";
  let status = 500;
  if (["BAD_JSON", "FOLDER_INVALID", "MODEL_REQUIRED", "BUSY", "EMPTY_TAGS", "CONFIG_ERROR", "BAD_REQUEST"].includes(code)) {
    status = 400;
  } else if (code === "BODY_TOO_LARGE") {
    status = 413;
  } else if (code === "NOT_FOUND") {
    status = 404;
  } else if (code === "FORBIDDEN") {
    status = 403;
  }
  return { status, body: { error: { message, code, hint } } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        settled = true;
        reject(new TaggerError("请求体过大（上限 4MB）", { code: "BODY_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch (_) {
        reject(new TaggerError("请求体不是合法 JSON", { code: "BAD_JSON" }));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * 创建应用（不监听端口）。
 */
async function createTaggerApp(options = {}) {
  const configPath = options.configPath ? path.resolve(options.configPath) : DEFAULT_CONFIG_PATH;
  const logger = typeof options.logger === "function" ? options.logger : null;

  let config = await loadConfig(configPath);
  if (options.config) config = normalizeConfig(deepMerge(config, options.config));
  await saveConfig(configPath, config).catch(() => null);

  const manager = new RunManager({ config, logger });
  const state = {
    config,
    configPath,
    manager,
    whitelist: new Set(),
    sseCleanups: new Set(),
    startedAt: Date.now(),
  };
  if (config.ui.lastFolder) state.whitelist.add(path.resolve(config.ui.lastFolder));

  function addFolderToWhitelist(folder) {
    if (typeof folder !== "string" || !folder.trim()) return;
    try {
      state.whitelist.add(path.resolve(folder.trim()));
      if (state.whitelist.size > 500) {
        // 防止无限增长：保留最近 500 个
        const arr = [...state.whitelist].slice(-500);
        state.whitelist = new Set(arr);
      }
    } catch (_) {
      /* ignore */
    }
  }

  function isImageAllowed(filePath) {
    if (!state.whitelist.size) return false;
    for (const root of state.whitelist) {
      if (util.isPathInside(root, filePath)) return true;
    }
    return false;
  }

  function sendJson(res, status, body) {
    if (res.writableEnded) return;
    const data = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(data),
      "Cache-Control": "no-store",
    });
    res.end(data);
  }

  function sendError(res, err) {
    const { status, body } = jsonError(err);
    sendJson(res, status, body);
  }

  async function serveStatic(res, fileName) {
    const safe = path.basename(fileName);
    if (!safe || safe.startsWith(".")) {
      return sendJson(res, 404, { error: { message: "文件不存在", code: "NOT_FOUND" } });
    }
    const full = path.join(PUBLIC_DIR, safe);
    if (!util.isPathInside(PUBLIC_DIR, full)) {
      return sendJson(res, 403, { error: { message: "禁止访问", code: "FORBIDDEN" } });
    }
    let stat;
    try {
      stat = await fsp.stat(full);
    } catch (_) {
      return sendJson(res, 404, { error: { message: "文件不存在", code: "NOT_FOUND" } });
    }
    if (!stat.isFile()) {
      return sendJson(res, 404, { error: { message: "文件不存在", code: "NOT_FOUND" } });
    }
    const ext = path.extname(full).slice(1).toLowerCase();
    const mimeMap = {
      html: "text/html; charset=utf-8",
      js: "text/javascript; charset=utf-8",
      css: "text/css; charset=utf-8",
      json: "application/json; charset=utf-8",
      svg: "image/svg+xml",
      png: "image/png",
      ico: "image/x-icon",
    };
    res.writeHead(200, {
      "Content-Type": mimeMap[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
    });
    fs.createReadStream(full).pipe(res);
  }

  function handleSSE(req, res, url) {
    const runId = url.searchParams.get("runId");
    if (!runId) {
      return sendJson(res, 400, { error: { message: "缺少 runId 参数", code: "BAD_REQUEST" } });
    }
    const run = manager.getRun(runId);
    if (!run) {
      return sendJson(res, 404, { error: { message: "任务不存在", code: "NOT_FOUND" } });
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let closed = false;
    const send = (event) => {
      if (closed || res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch (_) {
        /* ignore */
      }
    };

    const buffered = [];
    let live = false;
    const unsubscribe = manager.subscribe((event) => {
      if (event.runId && event.runId !== runId) return;
      if (live) send(event);
      else buffered.push(event);
    });

    send({ kind: "snapshot", runId, run });
    live = true;
    for (const event of buffered) send(event);

    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      try {
        res.write(": ping\n\n");
      } catch (_) {
        /* ignore */
      }
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();

    let ended = false;
    const cleanup = () => {
      if (ended) return;
      ended = true;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      state.sseCleanups.delete(cleanup);
      try {
        res.end();
      } catch (_) {
        /* ignore */
      }
    };
    state.sseCleanups.add(cleanup);
    req.on("close", cleanup);
    res.on("close", cleanup);

    // 已结束的任务：补发 item-done / log / done，保证刷新页面或晚订阅也能展示完整结果
    const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
    if (terminal) {
      const finalRun = manager.getRun(runId) || run;
      for (const log of finalRun.logs) send({ kind: "log", runId, log });
      const counters = {
        total: finalRun.total,
        processed: finalRun.processed,
        okCount: finalRun.okCount,
        failedCount: finalRun.failedCount,
        skippedCount: finalRun.skippedCount,
        pending: finalRun.pending,
      };
      for (const item of finalRun.items) {
        send({ kind: "item-done", runId, index: item.index, item, counters });
      }
      send({ kind: "done", runId, run: finalRun });
      cleanup();
    } else {
      // 若在补发快照期间该任务恰好结束，done 事件会经 buffered/live 送达；此处再兜底检查一次
      setImmediate(() => {
        const current = manager.getRun(runId);
        if (closed) return;
        if (!current) return cleanup();
        if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
          cleanup();
        }
      });
    }
    return undefined;
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    const method = req.method || "GET";

    if (p === "/api/health" && method === "GET") {
      let pillow = { available: false, python: null, version: null, error: null };
      try {
        pillow = await probePillow();
      } catch (_) {
        /* ignore */
      }
      return sendJson(res, 200, {
        ok: true,
        version: VERSION,
        node: process.version,
        uptimeMs: Date.now() - state.startedAt,
        pillow,
      });
    }

    if (p === "/api/config" && method === "GET") {
      return sendJson(res, 200, {
        config: state.config,
        presets: PROMPT_PRESETS,
        defaults: defaultConfig(),
      });
    }

    if (p === "/api/config" && method === "PUT") {
      const body = await readBody(req);
      const merged = normalizeConfig(deepMerge(state.config, body));
      state.config = await saveConfig(configPath, merged);
      manager.setConfig(state.config);
      if (state.config.ui.lastFolder) addFolderToWhitelist(state.config.ui.lastFolder);
      return sendJson(res, 200, { ok: true, config: state.config });
    }

    if (p === "/api/models" && method === "GET") {
      const client = new LMStudioClient({
        baseUrl: state.config.lmstudio.baseUrl,
        apiKey: state.config.lmstudio.apiKey,
        timeoutMs: 8000,
      });
      const t0 = Date.now();
      try {
        const result = await client.listModels();
        return sendJson(res, 200, {
          ok: true,
          source: result.source,
          models: result.models,
          server: { ok: true, latencyMs: Date.now() - t0, error: null },
        });
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          source: null,
          models: [],
          server: {
            ok: false,
            latencyMs: Date.now() - t0,
            error: { message: err.message, kind: err.kind || "connection", hint: err.hint || "" },
          },
        });
      }
    }

    if (p === "/api/test-connection" && method === "POST") {
      const body = await readBody(req);
      const baseUrl = body.baseUrl ? String(body.baseUrl) : state.config.lmstudio.baseUrl;
      const apiKey = body.apiKey !== undefined ? String(body.apiKey) : state.config.lmstudio.apiKey;
      const client = new LMStudioClient({ baseUrl, apiKey, timeoutMs: 8000 });
      const ping = await client.ping();
      let models = [];
      let source = null;
      if (ping.ok) {
        try {
          const result = await client.listModels();
          models = result.models.slice(0, 50);
          source = result.source;
        } catch (_) {
          /* 连接成功但模型列表失败：保留 ok，models 为空 */
        }
      }
      return sendJson(res, 200, {
        ok: ping.ok,
        latencyMs: ping.latencyMs,
        models,
        source,
        error: ping.error || null,
      });
    }

    if (p === "/api/folders" && method === "GET") {
      const wanted = url.searchParams.get("path") || "";
      const result = await dirs.listDirectory({ path: wanted });
      if (!result.error) addFolderToWhitelist(result.path);
      return sendJson(res, 200, result);
    }

    if (p === "/api/drives" && method === "GET") {
      return sendJson(res, 200, { drives: await dirs.listDrives() });
    }

    if (p === "/api/scan" && method === "GET") {
      const folder = url.searchParams.get("path") || "";
      const recursive = url.searchParams.get("recursive") !== "0";
      const extensionsRaw = url.searchParams.get("extensions") || "";
      const extensions = extensionsRaw
        ? extensionsRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : state.config.run.extensions;
      const limit = Number(url.searchParams.get("limit") || state.config.run.limit) || 0;
      const discovered = await discoverImages({
        folder,
        recursive,
        extensions,
        limit,
      });
      addFolderToWhitelist(discovered.folder);
      return sendJson(res, 200, {
        folder: discovered.folder,
        total: discovered.total,
        images: discovered.images.slice(0, 100).map((img) => ({
          name: img.name,
          relPath: img.relPath,
          size: img.size,
        })),
        warnings: discovered.warnings,
      });
    }

    if (p === "/api/run" && method === "POST") {
      const body = await readBody(req);
      const mode = body.mode === undefined || body.mode === null ? "basic" : String(body.mode);
      if (!RUN_MODES.includes(mode)) {
        throw new TaggerError(`不支持的任务模式：${mode}`, {
          code: "BAD_REQUEST",
          hint: "mode 只能是 basic（基础打标）或 optimize（标签优化）。",
        });
      }
      if (body.config) {
        const merged = normalizeConfig(deepMerge(state.config, body.config));
        state.config = await saveConfig(configPath, merged);
        manager.setConfig(state.config);
        if (state.config.ui.lastFolder) addFolderToWhitelist(state.config.ui.lastFolder);
      }
      const folder = String(body.folder || state.config.ui.lastFolder || "");
      addFolderToWhitelist(folder);
      const result = await manager.startRun({
        folder,
        onlyFiles: Array.isArray(body.onlyFiles) ? body.onlyFiles : null,
        config: state.config,
        mode,
      });
      return sendJson(res, 202, { runId: result.runId, run: manager.getRun(result.runId) });
    }

    if (p === "/api/run/cancel" && method === "POST") {
      const body = await readBody(req);
      const runId = String(body.runId || "");
      if (!runId) throw new TaggerError("缺少 runId", { code: "BAD_REQUEST" });
      return sendJson(res, 200, manager.cancel(runId));
    }

    if (p === "/api/run" && method === "GET") {
      const runId = url.searchParams.get("runId");
      const run = runId ? manager.getRun(runId) : manager.getLatestRun();
      if (!run) return sendJson(res, 404, { error: { message: "任务不存在", code: "NOT_FOUND" } });
      return sendJson(res, 200, { run });
    }

    if (p === "/api/run/latest" && method === "GET") {
      const mode = url.searchParams.get("mode");
      if (mode && !RUN_MODES.includes(mode)) {
        throw new TaggerError(`不支持的任务模式：${mode}`, {
          code: "BAD_REQUEST",
          hint: "mode 只能是 basic（基础打标）或 optimize（标签优化）。",
        });
      }
      return sendJson(res, 200, { run: manager.getLatestRun(mode || null) });
    }

    if (p === "/api/run/active" && method === "GET") {
      return sendJson(res, 200, { run: manager.getActiveRun() });
    }

    if (p === "/api/run/events" && method === "GET") {
      return handleSSE(req, res, url);
    }

    if (p === "/api/image" && method === "GET") {
      const rawPath = url.searchParams.get("path");
      if (!rawPath) throw new TaggerError("缺少 path 参数", { code: "BAD_REQUEST" });
      let resolved;
      try {
        resolved = path.resolve(rawPath);
      } catch (_) {
        throw new TaggerError("非法路径", { code: "BAD_REQUEST" });
      }
      if (!isImageAllowed(resolved)) {
        return sendJson(res, 403, {
          error: { message: "该路径未在已浏览/已扫描的文件夹内", code: "FORBIDDEN" },
        });
      }
      let stat;
      try {
        stat = await fsp.stat(resolved);
      } catch (_) {
        return sendJson(res, 404, { error: { message: "图片不存在", code: "NOT_FOUND" } });
      }
      if (!stat.isFile()) {
        return sendJson(res, 404, { error: { message: "图片不存在", code: "NOT_FOUND" } });
      }
      const ext = path.extname(resolved).slice(1).toLowerCase();
      res.writeHead(200, {
        "Content-Type": getImageMime(ext),
        "Content-Length": stat.size,
        "Cache-Control": "no-store",
      });
      return fs.createReadStream(resolved).pipe(res);
    }

    return sendJson(res, 404, { error: { message: "接口不存在", code: "NOT_FOUND" } });
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch (_) {
      return sendJson(res, 400, { error: { message: "非法请求", code: "BAD_REQUEST" } });
    }
    const pathname = url.pathname;
    try {
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        return await handleApi(req, res, url);
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendJson(res, 405, { error: { message: "方法不允许", code: "METHOD_NOT_ALLOWED" } });
      }
      if (pathname === "/" || pathname === "/index.html") {
        return await serveStatic(res, "index.html");
      }
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
      }
      if (pathname.startsWith("/static/")) {
        return await serveStatic(res, pathname.slice("/static/".length));
      }
      return sendJson(res, 404, { error: { message: "页面不存在", code: "NOT_FOUND" } });
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch (_) {
          /* ignore */
        }
        return undefined;
      }
      return sendError(res, err);
    }
  }

  function close() {
    return new Promise((resolve) => {
      manager.shutdown();
      for (const cleanup of [...state.sseCleanups]) {
        try {
          cleanup();
        } catch (_) {
          /* ignore */
        }
      }
      if (state.server) {
        state.server.close(() => resolve());
        if (typeof state.server.closeAllConnections === "function") {
          setTimeout(() => {
            try {
              state.server.closeAllConnections();
            } catch (_) {
              /* ignore */
            }
          }, 50);
        }
      } else {
        resolve();
      }
    });
  }

  return {
    handleRequest,
    manager,
    state,
    configPath,
    getConfig: () => state.config,
    setConfig: (cfg) => {
      state.config = normalizeConfig(cfg);
      manager.setConfig(state.config);
      return state.config;
    },
    addFolderToWhitelist,
    close,
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(port, host);
    } catch (err) {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      reject(err);
    }
  });
}

function openBrowser(url) {
  try {
    const child = spawn("cmd", ["/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch (_) {
    /* 打不开浏览器不影响服务 */
  }
}

/**
 * 启动服务。
 * @returns {Promise<{url:string,port:number,server:http.Server,close:Function,manager:RunManager,configPath:string,config:object}>}
 */
async function startTagger(options = {}) {
  const app = await createTaggerApp(options);
  const host = options.host || "127.0.0.1";
  const configPort = app.state.config.ui.port || 7862;
  const basePort = options.port == null
    ? (process.env.PORT ? Number(process.env.PORT) : configPort)
    : Number(options.port);
  const open = options.openBrowser === true;
  const port = Number.isFinite(basePort) ? basePort : 0;

  const server = http.createServer((req, res) => {
    Promise.resolve(app.handleRequest(req, res)).catch((err) => {
      if (!res.headersSent) {
        const { status, body } = jsonError(err);
        try {
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(body));
        } catch (_) {
          /* ignore */
        }
      }
    });
  });
  server.on("clientError", (err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch (_) {
      /* ignore */
    }
  });

  let actualPort = port;
  const attempts = port === 0 ? 1 : 21;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const tryPort = port === 0 ? 0 : port + i;
    try {
      await listen(server, tryPort, host);
      actualPort = server.address().port;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (err && err.code === "EADDRINUSE" && port !== 0) continue;
      throw err;
    }
  }
  if (lastErr) throw lastErr;

  app.state.server = server;
  const url = `http://127.0.0.1:${actualPort}`;
  if (open) openBrowser(url);

  const close = () => app.close();
  return {
    url,
    port: actualPort,
    host,
    server,
    app,
    manager: app.manager,
    configPath: app.configPath,
    config: app.state.config,
    close,
  };
}

async function main() {
  try {
    const app = await startTagger({
      host: "127.0.0.1",
      openBrowser: process.env.TAGGER_NO_OPEN !== "1",
      logger: (msg) => console.log(msg),
    });
    writePidFile(app);
    registerShutdown(app);
    console.log("");
    console.log("==============================================");
    console.log(` 图片打标器已启动: ${app.url}`);
    console.log(` 配置文件: ${app.configPath}`);
    console.log(" 关闭本窗口即可停止服务。");
    console.log("==============================================");
    console.log("");
  } catch (err) {
    console.error("启动失败：", err && err.message ? err.message : err);
    process.exitCode = 1;
  }
}

/** 记录 PID，供 停止打标器.bat 使用（静默后台启动时没有窗口可关）。 */
function writePidFile(app) {
  try {
    fs.mkdirSync(PID_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, `${process.pid}\n${app.url}\n`, "utf8");
    process.on("exit", removePidFile);
  } catch (_) {
    /* PID 文件只影响「停止」脚本，失败不阻塞启动 */
  }
}

function removePidFile() {
  try {
    fs.unlinkSync(PID_FILE);
  } catch (_) {
    /* ignore */
  }
}

function registerShutdown(app) {
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${signal}，正在停止服务…`);
    removePidFile();
    const done = () => process.exit(0);
    const timer = setTimeout(done, 3000);
    if (timer.unref) timer.unref();
    Promise.resolve(app.close()).then(done, done);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
}

if (require.main === module) {
  main();
}

module.exports = { startTagger, createTaggerApp, APP_ROOT, VERSION, JSON_BODY_LIMIT: MAX_BODY };
