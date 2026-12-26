"use strict";

const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const { TaggerError, LMError } = require("./errors");
const util = require("./util");
const { normalizeConfig } = require("./config");
const { discoverImages, txtPathForImage } = require("./discover");
const { readImageDataUrl } = require("./image");
const { LMStudioClient, classifyError } = require("./lmstudio");
const tags = require("./tags");
const optimize = require("./optimize");
const lock = require("./lock");

const FATAL_KINDS = new Set(["connection", "auth", "model_not_loaded", "model_not_found"]);
const FATAL_THRESHOLD = 3;
const MAX_ITEMS = 5000;
const MAX_LOGS = 1000;
const RUN_MODES = ["basic", "optimize"];

function publicItem(item) {
  const base = {
    index: item.index,
    path: item.path,
    relPath: item.relPath,
    name: item.name,
    size: item.size,
    status: item.status,
    ms: item.ms,
    tags: item.tags,
    caption: item.caption,
    text: item.text,
    error: item.error,
    warning: item.warning,
    txtPath: item.txtPath,
  };
  if (item.error && (item.error.stage || item.error.stageLabel)) {
    base.error = {
      ...(item.error || {}),
      stage: item.error.stage || null,
      stageLabel: item.error.stageLabel || "",
    };
  }
  if (Array.isArray(item.lockedTags)) {
    base.lockedTags = item.lockedTags.slice();
  }
  if (item.backupPath) {
    base.backupPath = item.backupPath;
  }
  if (!Array.isArray(item.steps)) return base;
  return {
    ...base,
    generatedPrompt: item.generatedPrompt || "",
    existingText: item.existingText || "",
    existingTags: Array.isArray(item.existingTags) ? item.existingTags.slice() : [],
    existingTxtPath: item.existingTxtPath || null,
    comparison: item.comparison ? { ...item.comparison } : null,
    comparisonText: item.comparisonText || "",
    diff: item.diff ? { ...item.diff } : null,
    backupPath: item.backupPath || null,
    steps: item.steps.map((step) => ({
      key: step.key,
      n: step.n,
      label: step.label,
      status: step.status,
      ms: step.ms,
      text: step.text || "",
      error: step.error ? { ...step.error } : null,
    })),
  };
}

function cloneStages() {
  return optimize.STAGES.map((stage) => ({
    key: stage.key,
    n: stage.n,
    label: stage.label,
    status: "pending",
    ms: null,
    text: "",
    error: null,
  }));
}

function publicError(err) {
  return {
    message: (err && err.message) || "未知错误",
    code: (err && err.code) || "ITEM_FAILED",
    hint: (err && err.hint) || "",
  };
}

function publicStageError(err, stage) {
  const info = publicError(err);
  return {
    message: info.message,
    code: info.code,
    hint: info.hint,
    stage: stage.key,
    stageLabel: stage.label,
  };
}

/** 批量打标任务管理器：扫描 → 逐图调用 VLM → 写同名 txt。 */
class RunManager {
  constructor({ config = null, logger = null } = {}) {
    this.config = normalizeConfig(config || {});
    this.logger = typeof logger === "function" ? logger : null;
    this.listeners = new Set();
    this.runs = new Map();
    this.order = [];
    this.activeRunId = null;
    this.lastRunId = null;
    this.lastRunByMode = { basic: null, optimize: null };
  }

  /** 更新默认配置（PUT /api/config 后调用）。 */
  setConfig(cfg) {
    this.config = normalizeConfig(cfg);
    return this.config;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        if (this.logger) this.logger("[listener error]", err && err.message);
      }
    }
  }

  pushLog(run, level, message) {
    const log = { ts: util.nowIso(), level, message: String(message) };
    run.logs.push(log);
    if (run.logs.length > MAX_LOGS) run.logs.splice(0, run.logs.length - MAX_LOGS);
    this.emit({ kind: "log", runId: run.id, log });
  }

  counters(run) {
    return {
      total: run.total,
      processed: run.processed,
      okCount: run.okCount,
      failedCount: run.failedCount,
      skippedCount: run.skippedCount,
      pending: Math.max(0, run.total - run.processed),
    };
  }

  /** 计算耗时统计（elapsedMs/avgMs/etaMs）。 */
  computeStats(run) {
    const start = run.startedAtMs || Date.now();
    const end = run.endedAtMs || Date.now();
    const elapsedMs = Math.max(0, end - start);
    const doneItems = run.items.filter((it) => it.status !== "pending" && it.status !== "running");
    const times = doneItems.map((it) => it.ms).filter((ms) => typeof ms === "number" && ms > 0);
    const avgMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
    const remaining = Math.max(0, run.total - run.processed);
    const etaMs = avgMs == null ? null : avgMs * remaining;
    return { elapsedMs, avgMs, etaMs };
  }

  snapshot(run) {
    return {
      id: run.id,
      mode: run.mode || "basic",
      status: run.status,
      folder: run.folder,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      model: run.model,
      config: {
        ...run.config,
        lmstudio: { ...run.config.lmstudio, apiKey: "" },
      },
      ...this.counters(run),
      current: run.current,
      items: run.items.map(publicItem),
      logs: run.logs.slice(),
      error: run.error,
      stats: run.stats || this.computeStats(run),
    };
  }

  getRun(runId) {
    const run = this.runs.get(runId);
    return run ? this.snapshot(run) : null;
  }

  getLatestRun(mode = null) {
    const runId = mode ? this.lastRunByMode[mode] : this.lastRunId;
    const run = runId ? this.runs.get(runId) : null;
    return run ? this.snapshot(run) : null;
  }

  getActiveRun() {
    const run = this.activeRunId ? this.runs.get(this.activeRunId) : null;
    return run ? this.snapshot(run) : null;
  }

  isBusy() {
    return Boolean(this.activeRunId);
  }

  /**
   * 启动一次批量任务。
   * @param {{folder:string, onlyFiles?:string[]|null, config?:object|null}} params
   * @returns {Promise<{runId:string}>}
   */
  async startRun({ folder, onlyFiles = null, config = null, mode = "basic" } = {}) {
    const runMode = mode == null ? "basic" : String(mode);
    if (!RUN_MODES.includes(runMode)) {
      throw new TaggerError(`不支持的任务模式：${runMode}`, {
        code: "BAD_REQUEST",
        hint: "mode 只能是 basic（基础打标）或 optimize（标签优化）。",
      });
    }
    if (this.activeRunId) {
      const active = this.runs.get(this.activeRunId);
      if (active && (active.status === "preparing" || active.status === "running")) {
        throw new TaggerError("已有任务正在运行", {
          code: "BUSY",
          hint: "请等待当前任务结束，或先点击「停止」。",
        });
      }
      this.activeRunId = null;
    }
    const cfg = config ? normalizeConfig(config) : this.config;
    this.config = cfg;

    if (!cfg.model) {
      throw new TaggerError("尚未选择模型", {
        code: "MODEL_REQUIRED",
        hint: "请先在上方「模型」下拉框选择已加载的视觉模型（vlm）。",
      });
    }
    let root;
    try {
      root = path.resolve(String(folder || "").trim());
    } catch (_) {
      root = "";
    }
    if (!root) {
      throw new TaggerError("未指定目标文件夹", { code: "FOLDER_INVALID", hint: "请选择目标文件夹。" });
    }
    let stat = null;
    try {
      stat = await fsp.stat(root);
    } catch (_) {
      stat = null;
    }
    if (!stat || !stat.isDirectory()) {
      throw new TaggerError(`文件夹不存在：${root}`, {
        code: "FOLDER_INVALID",
        hint: "请检查路径是否正确，或重新选择文件夹。",
      });
    }
    let only = null;
    if (Array.isArray(onlyFiles) && onlyFiles.length) {
      only = [];
      for (const p of onlyFiles) {
        if (typeof p !== "string" || !p.trim()) continue;
        only.push(path.resolve(p.trim()));
      }
      if (!only.length) only = null;
    }

    const runId = `run_${Date.now()}_${util.randomId().slice(0, 6)}`;
    const run = {
      id: runId,
      mode: runMode,
      status: "preparing",
      folder: root,
      startedAt: util.nowIso(),
      startedAtMs: Date.now(),
      endedAt: null,
      endedAtMs: null,
      model: cfg.model,
      config: cfg,
      total: 0,
      processed: 0,
      okCount: 0,
      failedCount: 0,
      skippedCount: 0,
      current: null,
      items: [],
      droppedItems: 0,
      logs: [],
      error: null,
      stats: { elapsedMs: 0, avgMs: null, etaMs: null },
      cancelRequested: false,
      aborted: false,
      finished: false,
      fatalStreak: 0,
      structuredFallback: false,
      optimizeStructuredFallback: false,
      abortController: new AbortController(),
      client: new LMStudioClient({
        baseUrl: cfg.lmstudio.baseUrl,
        apiKey: cfg.lmstudio.apiKey,
        timeoutMs: Math.max(8000, cfg.run.timeoutSec * 1000),
      }),
    };
    this.runs.set(runId, run);
    this.order.push(runId);
    this.activeRunId = runId;
    this.lastRunId = runId;
    this.lastRunByMode[runMode] = runId;

    this.pushLog(
      run,
      "info",
      `${runMode === "optimize" ? "标签优化任务" : "打标任务"}已创建，目标文件夹：${root}`
    );
    this.emit({ kind: "snapshot", runId, run: this.snapshot(run) });

    this._execute(run, root, only).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!run.finished) {
        run.error = { message, code: (err && err.code) || "RUN_ERROR", hint: (err && err.hint) || "" };
        this.pushLog(run, "error", `任务异常：${message}`);
        this._finish(run, "failed");
      }
    });

    return { runId };
  }

  async _execute(run, root, onlyFiles) {
    const cfg = run.config;
    let discovered;
    try {
      this.pushLog(run, "info", run.mode === "optimize" ? "正在扫描待优化图片…" : "正在扫描图片…");
      if (onlyFiles) {
        const images = [];
        for (const filePath of onlyFiles) {
          let size = 0;
          try {
            size = (await fsp.stat(filePath)).size;
          } catch (_) {
            size = 0;
          }
          const rel = path.relative(root, filePath);
          images.push({
            path: filePath,
            relPath: rel,
            name: path.basename(filePath),
            ext: path.extname(filePath).slice(1).toLowerCase(),
            size,
          });
        }
        discovered = { folder: root, total: images.length, images, warnings: [] };
      } else {
        discovered = await discoverImages({
          folder: root,
          recursive: cfg.run.recursive,
          extensions: cfg.run.extensions,
          limit: cfg.run.limit,
        });
      }
    } catch (err) {
      run.error = { message: err.message, code: err.code || "SCAN_FAILED", hint: err.hint || "" };
      this.pushLog(run, "error", `扫描失败：${err.message}`);
      this._finish(run, "failed");
      return;
    }

    if (Array.isArray(discovered.warnings)) {
      for (const warning of discovered.warnings) this.pushLog(run, "warn", warning);
    }
    if (!discovered.total) {
      this.pushLog(
        run,
        "warn",
        run.mode === "optimize"
          ? "未找到可优化的图片。请检查文件夹、递归选项与扩展名过滤。"
          : "未找到可打标的图片。请检查文件夹、递归选项与扩展名过滤。"
      );
      this._finish(run, "completed");
      return;
    }

    run.total = discovered.total;
    run.status = "running";
    run.startedAtMs = Date.now();
    this.pushLog(
      run,
      "info",
      `扫描完成：共 ${discovered.total} 张图片，准备开始${run.mode === "optimize" ? "优化" : "打标"}。`
    );

    const queue = [];
    for (let i = 0; i < discovered.images.length; i++) {
      const image = discovered.images[i];
      const item = {
        index: i,
        path: image.path,
        relPath: image.relPath,
        name: image.name,
        size: image.size,
        status: "pending",
        ms: null,
        tags: [],
        caption: "",
        text: null,
        error: null,
        warning: null,
        txtPath: null,
      };
      if (run.mode === "optimize") {
        item.generatedPrompt = "";
        item.existingText = "";
        item.existingTags = [];
        item.existingTxtPath = null;
        item.comparison = null;
        item.comparisonText = "";
        item.diff = null;
        item.backupPath = null;
        item.steps = cloneStages();
      }
      if (run.items.length < MAX_ITEMS) {
        run.items.push(item);
        queue.push(i);
      } else {
        run.droppedItems++;
        queue.push(i);
      }
    }
    run._ephemeral = new Map();
    run._activeItems = new Map();
    this.emit({ kind: "state", runId: run.id, status: run.status, counters: this.counters(run), current: null, startedAt: run.startedAt, endedAt: null, error: null });

    const concurrency = Math.min(4, Math.max(1, cfg.run.concurrency));
    const workers = [];
    for (let w = 0; w < concurrency; w++) workers.push(this._worker(run, queue));
    await Promise.all(workers);

    if (run.aborted) {
      return; // _finish 已在 abort 流程中调用（或此处兜底）
    }
    if (run.cancelRequested) {
      this._finalizePending(run, "skipped", { message: "任务已取消，未处理", code: "CANCELLED", hint: "" });
      this.pushLog(run, "warn", "任务已取消。");
      this._finish(run, "cancelled");
      return;
    }
    this._finish(run, "completed");
  }

  async _worker(run, queue) {
    while (queue.length) {
      if (run.cancelRequested || run.aborted) return;
      const index = queue.shift();
      const item = run.items[index] || this._ephemeralItem(run, index);
      item.status = "running";
      const activeEntry = { index, relPath: item.relPath };
      if (!run._activeItems) run._activeItems = new Map();
      run._activeItems.set(index, activeEntry);
      run.current = { ...activeEntry };
      this.emit({ kind: "state", runId: run.id, status: run.status, counters: this.counters(run), current: run.current, startedAt: run.startedAt, endedAt: null, error: null });
      this.emit({ kind: "item-start", runId: run.id, index, item: publicItem(item) });
      const t0 = Date.now();
      try {
        const outcome = await this._processItem(run, item);
        if (outcome === "skipped") {
          item.status = "skipped";
          item.warning =
            item.warning ||
            (run.mode === "optimize" ? "未找到已有 .txt，已跳过" : "已存在同名标签文件，已跳过");
          run.skippedCount++;
          this.pushLog(run, "info", `跳过：${item.relPath}（${item.warning}）`);
        } else {
          item.status = "ok";
          run.okCount++;
          let info;
          if (run.mode === "optimize") {
            const count = item.tags && item.tags.length ? item.tags.length : 0;
            const diff = item.diff || { added: [], kept: [], removed: [] };
            info = `优化后 ${count} 个标签，新增 ${diff.added.length} / 保留 ${diff.kept.length} / 移除 ${diff.removed.length}`;
          } else {
            info = item.tags && item.tags.length ? `标签 ${item.tags.length} 个` : "已生成描述";
            if (Array.isArray(item.lockedTags) && item.lockedTags.length) {
              info += `，锁定 ${item.lockedTags.length} 个原 tag`;
            }
          }
          this.pushLog(run, "success", `完成：${item.relPath}（${info}，${Date.now() - t0}ms）`);
        }
      } catch (err) {
        const lmErr = err instanceof LMError ? err : err && err.kind ? err : classifyError(err, { baseUrl: run.config.lmstudio.baseUrl });
        if (lmErr && lmErr.kind === "cancelled") {
          if (run.cancelRequested) {
            item.status = "skipped";
            item.warning = "任务已取消，未处理";
            run.skippedCount++;
          } else {
            item.status = "failed";
            item.error = { message: run.error ? run.error.message : "请求已中止", code: "ABORTED", hint: "" };
            run.failedCount++;
          }
        } else {
          item.status = "failed";
          item.error = err && err.stageKey
            ? {
                message: (err && err.message) || "未知错误",
                code: (err && err.code) || "ITEM_FAILED",
                hint: (err && err.hint) || "",
                stage: err.stageKey,
                stageLabel: err.stageLabel || "",
              }
            : {
                message: (err && err.message) || "未知错误",
                code: (err && err.code) || "ITEM_FAILED",
                hint: (err && err.hint) || "",
              };
          run.failedCount++;
          this.pushLog(run, "error", `失败：${item.relPath} — ${item.error.message}`);
          if (lmErr && FATAL_KINDS.has(lmErr.kind)) {
            run.fatalStreak++;
            this.pushLog(run, "error", `检测到致命错误（${lmErr.kind}，连续 ${run.fatalStreak} 次）`);
            if (run.fatalStreak >= FATAL_THRESHOLD && !run.aborted) {
              this._abortRun(run, lmErr);
            }
          } else {
            run.fatalStreak = 0;
          }
        }
      } finally {
        if (item.status === "running") item.status = "failed";
        item.ms = item.ms || Date.now() - t0;
        // 致命错误中止时 _finalizePending 已结算剩余项，_finish 也已将 processed 置为 total；
        // 避免当前项在 finally 中再自增导致 processed > total（重复计数）。
        if (!run.finished) run.processed++;
        if (run._activeItems) {
          run._activeItems.delete(index);
          const remaining = Array.from(run._activeItems.values());
          run.current = remaining.length ? { ...remaining[remaining.length - 1] } : null;
        } else if (run.current && run.current.index === index) {
          run.current = null;
        }
        run.stats = this.computeStats(run);
        this.emit({ kind: "item-done", runId: run.id, index, item: publicItem(item), counters: this.counters(run) });
        this.emit({ kind: "state", runId: run.id, status: run.status, counters: this.counters(run), current: run.current, startedAt: run.startedAt, endedAt: null, error: null });
      }
    }
  }

  /** 超出 MAX_ITEMS 的轻量条目（不保留到 items，仅处理与计数）。 */
  _ephemeralItem(run, index) {
    const cached = run._ephemeral && run._ephemeral.get(index);
    if (cached) return cached;
    const item = {
      index,
      path: "",
      relPath: `#${index + 1}`,
      name: "",
      size: 0,
      status: "pending",
      ms: null,
      tags: [],
      caption: "",
      text: null,
      error: null,
      warning: null,
      txtPath: null,
    };
    if (run.mode === "optimize") {
      item.generatedPrompt = "";
      item.existingText = "";
      item.existingTags = [];
      item.existingTxtPath = null;
      item.comparison = null;
      item.comparisonText = "";
      item.diff = null;
      item.backupPath = null;
      item.steps = cloneStages();
    }
    if (!run._ephemeral) run._ephemeral = new Map();
    run._ephemeral.set(index, item);
    return item;
  }

  async _processItem(run, item) {
    if (run.mode === "optimize") return this._processOptimizeItem(run, item);
    return this._processBasicItem(run, item);
  }

  /** 锁定 tag 识别：纯文本调用模型，从已有 .txt 中逐字提取角色名与人数并校验。 */
  async _extractLockedTags(run, item, existing, { fallbackFlag = "structuredFallback" } = {}) {
    const cfg = run.config;
    const messages = lock.buildLockMessages({ existingText: existing.text });
    let useStructured = !run[fallbackFlag];
    let attempt = 0;
    let lastErr = null;
    while (attempt <= cfg.run.retries) {
      if (run.cancelRequested || run.aborted) {
        throw new LMError("请求已取消", { kind: "cancelled" });
      }
      try {
        const result = await run.client.chat({
          model: cfg.model,
          messages,
          temperature: 0,
          maxTokens: Math.min(Math.max(cfg.run.maxTokens, 512), 2048),
          structured: useStructured,
          schema: useStructured ? lock.LOCK_TAGS_SCHEMA : null,
          schemaName: useStructured ? "locked_tags" : "image_tags",
          signal: run.abortController.signal,
          timeoutMs: cfg.run.timeoutSec * 1000,
        });
        const parsed = lock.parseLockedTags(result.content);
        if (!parsed.parsed) {
          throw new TaggerError("无法解析锁定 tag 识别结果，已保留原文件未覆盖", {
            code: "LOCK_PARSE_FAILED",
            hint: "可重试或关闭「锁定原角色名和人数 tag」，原 .txt 未被修改。",
          });
        }
        const verified = lock.verifyLockedTags(parsed.tags, existing.text);
        if (lock.hasSuspiciousEmptyLock(existing.text, verified.lockedTags)) {
          throw new TaggerError("原 txt 疑似包含人数或角色名，但未识别出锁定 tag，已保留原文件未覆盖", {
            code: "LOCK_EMPTY_GUARD",
            hint: "模型可能漏掉了开头的角色名或人数；原 .txt 未被修改，建议重试或换更稳定的模型。",
          });
        }
        return verified;
      } catch (err) {
        if (err instanceof TaggerError && !(err instanceof LMError)) throw err;
        const lmErr = err instanceof LMError ? err : classifyError(err, { baseUrl: cfg.lmstudio.baseUrl });
        if (lmErr.kind === "cancelled") throw lmErr;
        if (lmErr.kind === "structured_unsupported" && useStructured) {
          useStructured = false;
          if (!run[fallbackFlag]) {
            run[fallbackFlag] = true;
            this.pushLog(run, "warn", "该模型不支持结构化 JSON 输出，已自动回退为纯文本解析。");
          }
          continue;
        }
        lastErr = lmErr;
        if (!lmErr.retryable || attempt >= cfg.run.retries) break;
        attempt++;
        const backoff = Math.min(5000, 800 * Math.pow(2, attempt - 1));
        this.pushLog(run, "warn", `锁定 tag 识别失败将重试（${attempt}/${cfg.run.retries}，${backoff}ms 后）：${lmErr.message}`);
        await this._interruptibleSleep(run, backoff);
        if (run.cancelRequested || run.aborted) throw new LMError("请求已取消", { kind: "cancelled" });
      }
    }
    throw lastErr || new LMError("锁定 tag 识别失败，已保留原文件未覆盖", { kind: "http", retryable: false });
  }

  async _processBasicItem(run, item) {
    const cfg = run.config;
    const txtPath = txtPathForImage(item.path);

    if (cfg.run.ifExists === "skip") {
      try {
        await fsp.access(txtPath);
        item.txtPath = txtPath;
        return "skipped";
      } catch (_) {
        // 不存在 → 继续打标
      }
    }

    const warnings = [];
    const addWarning = (msg) => {
      if (msg && !warnings.includes(msg)) warnings.push(msg);
    };

    let existing = null;
    let hasExisting = false;
    let lockedTags = [];
    const lockActive = cfg.run.ifExists === "overwrite" && Boolean(cfg.run.lockTags);
    if (lockActive) {
      const maxChars = (cfg.optimize && cfg.optimize.maxExistingChars) || 12000;
      existing = await optimize.readExistingText(txtPath, maxChars);
      hasExisting = existing.exists && !existing.empty;
      if (hasExisting) {
        if (existing.truncated) {
          addWarning(`已有 .txt 过长，仅取前 ${maxChars} 字符识别锁定 tag`);
        }
        const extracted = await this._extractLockedTags(run, item, existing);
        lockedTags = extracted.lockedTags;
        if (extracted.rejected.length) {
          addWarning(`已忽略 ${extracted.rejected.length} 个未在原文中找到的候选锁定词`);
        }
        if (!lockedTags.length) {
          addWarning("原 .txt 中未识别到需要锁定的角色名或人数 tag");
        } else {
          this.pushLog(run, "info", `已锁定 ${lockedTags.length} 个原 tag：${item.relPath}`);
        }
      }
    }

    const image = await readImageDataUrl(item.path, {
      resize: cfg.run.resize,
      maxFileMB: cfg.run.maxFileMB,
    });
    if (image.warning) addWarning(image.warning);
    item.bytes = image.bytes;
    item.resized = image.resized;

    const messages = tags.buildMessages({
      systemPrompt: cfg.prompt.systemPrompt,
      userPrompt: cfg.prompt.userPrompt,
      imageDataUrl: image.dataUrl,
    });

    let structured = cfg.run.structured && !run.structuredFallback;
    let attempt = 0;
    let lastErr = null;
    while (attempt <= cfg.run.retries) {
      if (run.cancelRequested || run.aborted) {
        throw new LMError("请求已取消", { kind: "cancelled" });
      }
      try {
        const result = await run.client.chat({
          model: cfg.model,
          messages,
          temperature: cfg.run.temperature,
          maxTokens: cfg.run.maxTokens,
          structured,
          signal: run.abortController.signal,
          timeoutMs: cfg.run.timeoutSec * 1000,
        });
        const parsed = tags.parseModelOutput(result.content, {
          structured,
          outputMode: cfg.output.mode,
        });
        const list = tags.normalizeTags(parsed.tags, {
          dedupe: cfg.output.dedupe,
          lowercase: cfg.output.lowercase,
          maxTags: cfg.output.maxTags,
        });
        let text = tags.formatOutput({
          tags: list,
          caption: parsed.caption,
          output: cfg.output,
          structuredRaw: result.content,
        });
        let finalTags = list;
        if (lockedTags.length) {
          const merged = lock.mergeLockedWithOutput({
            lockedTags,
            formattedText: text,
            tagsList: list,
            caption: parsed.caption,
            output: cfg.output,
            structuredRaw: result.content,
          });
          text = merged.text;
          finalTags = merged.tags;
        }

        let backupPath = null;
        if (lockActive && hasExisting && cfg.run.lockTagsBackup) {
          backupPath = txtPath + ".bak";
          let backupExists = true;
          try {
            await fsp.access(backupPath);
          } catch (_) {
            backupExists = false;
          }
          if (!backupExists) {
            try {
              await util.writeTextAtomic(backupPath, existing.fullText);
            } catch (err) {
              throw new TaggerError(
                `备份原 txt 失败，未写入覆盖结果：${(err && err.message) || err}`,
                {
                  code: "BACKUP_FAILED",
                  hint: "请检查目录写入权限或磁盘空间。",
                  cause: err,
                }
              );
            }
          }
        }

        const finalText = text.endsWith("\n") ? text : text + "\n";
        await util.writeTextAtomic(txtPath, finalText);

        item.tags = finalTags;
        item.caption = parsed.caption || "";
        item.text = text;
        item.txtPath = txtPath;
        if (lockActive) item.lockedTags = lockedTags;
        if (backupPath) item.backupPath = backupPath;
        if (Array.isArray(parsed.warnings) && parsed.warnings.length) {
          for (const w of parsed.warnings) addWarning(w);
        }
        item.warning = warnings.length ? warnings.join("；") : null;
        return "ok";
      } catch (err) {
        if (err instanceof TaggerError && !(err instanceof LMError)) throw err;
        let lmErr = err instanceof LMError ? err : classifyError(err, { baseUrl: cfg.lmstudio.baseUrl });
        if (lmErr.kind === "cancelled") throw lmErr;
        if (
          lmErr.kind === "structured_unsupported" &&
          structured &&
          !run.structuredFallback
        ) {
          run.structuredFallback = true;
          structured = false;
          this.pushLog(run, "warn", "该模型不支持结构化 JSON 输出，已自动回退为纯文本解析。");
          continue;
        }
        lastErr = lmErr;
        if (!lmErr.retryable || attempt >= cfg.run.retries) break;
        attempt++;
        const backoff = Math.min(5000, 800 * Math.pow(2, attempt - 1));
        this.pushLog(run, "warn", `请求失败将重试（${attempt}/${cfg.run.retries}，${backoff}ms 后）：${lmErr.message}`);
        await this._interruptibleSleep(run, backoff);
        if (run.cancelRequested || run.aborted) throw new LMError("请求已取消", { kind: "cancelled" });
      }
    }
    throw lastErr || new LMError("请求失败", { kind: "http", retryable: false });
  }

  /** 标记某张图片进入指定优化阶段，并推送 item-progress 事件。 */
  _markStage(run, item, step) {
    const stage = { key: step.key, n: step.n, label: step.label };
    step.status = "running";
    step.ms = null;
    step.text = "";
    step.error = null;
    const entry = (run._activeItems && run._activeItems.get(item.index)) || { index: item.index, relPath: item.relPath };
    entry.stage = stage;
    const currentSnapshot = { ...entry };
    run.current = currentSnapshot;
    this.emit({
      kind: "item-progress",
      runId: run.id,
      index: item.index,
      stage: { ...stage, status: "running" },
      current: currentSnapshot,
    });
    this.emit({
      kind: "state",
      runId: run.id,
      status: run.status,
      counters: this.counters(run),
      current: run.current,
      startedAt: run.startedAt,
      endedAt: null,
      error: null,
    });
  }

  /** 给阶段错误加上「步骤 N（label）失败：」前缀，并保留原始错误类型（LMError.kind 等）。 */
  _failStage(err, step) {
    if (err && err.kind === "cancelled") {
      step.status = "skipped";
      step.error = null;
      return err;
    }
    const original = (err && err.message) || "未知错误";
    step.status = "failed";
    step.error = {
      message: original,
      code: (err && err.code) || "ITEM_FAILED",
      hint: (err && err.hint) || "",
    };
    const annotated = err instanceof Error ? err : new Error(original);
    annotated.message = `步骤 ${step.n}（${step.label}）失败：${original}`;
    annotated.stageKey = step.key;
    annotated.stageLabel = step.label;
    return annotated;
  }

  /**
   * 优化模式单阶段模型调用：带重试、取消与结构化输出自动回退。
   * 结构化回退在同一阶段内不消耗重试次数，并在本次运行内全局记忆。
   */
  async _chatStage(run, { messages, structured = false, schema = null, schemaName = "image_tags", stage }) {
    const cfg = run.config;
    let useStructured = !run.optimizeStructuredFallback && Boolean(structured || schema);
    let attempt = 0;
    let lastErr = null;
    while (attempt <= cfg.run.retries) {
      if (run.cancelRequested || run.aborted) {
        throw new LMError("请求已取消", { kind: "cancelled" });
      }
      try {
        return await run.client.chat({
          model: cfg.model,
          messages,
          temperature: cfg.run.temperature,
          maxTokens: cfg.run.maxTokens,
          structured: useStructured,
          schema: useStructured && schema ? schema : null,
          schemaName: useStructured && schemaName ? schemaName : "image_tags",
          signal: run.abortController.signal,
          timeoutMs: cfg.run.timeoutSec * 1000,
        });
      } catch (err) {
        const lmErr = err instanceof LMError ? err : classifyError(err, { baseUrl: cfg.lmstudio.baseUrl });
        if (lmErr.kind === "cancelled") throw lmErr;
        if (lmErr.kind === "structured_unsupported" && useStructured) {
          useStructured = false;
          if (!run.optimizeStructuredFallback) {
            run.optimizeStructuredFallback = true;
            this.pushLog(
              run,
              "warn",
              "该模型不支持结构化 JSON 输出，优化模式已自动回退为纯文本解析。"
            );
          }
          continue;
        }
        lastErr = lmErr;
        if (!lmErr.retryable || attempt >= cfg.run.retries) break;
        attempt++;
        const backoff = Math.min(5000, 800 * Math.pow(2, attempt - 1));
        this.pushLog(
          run,
          "warn",
          `步骤 ${stage.n}（${stage.label}）请求失败将重试（${attempt}/${cfg.run.retries}，${backoff}ms 后）：${lmErr.message}`
        );
        await this._interruptibleSleep(run, backoff);
        if (run.cancelRequested || run.aborted) {
          throw new LMError("请求已取消", { kind: "cancelled" });
        }
      }
    }
    throw lastErr || new LMError("请求失败", { kind: "http", retryable: false });
  }

  async _processOptimizeItem(run, item) {
    const cfg = run.config;
    const opt = cfg.optimize;
    const txtPath = txtPathForImage(item.path);
    item.existingTxtPath = txtPath;
    if (!Array.isArray(item.steps) || item.steps.length !== optimize.STAGES.length) {
      item.steps = cloneStages();
    }
    const stepOf = (key) => item.steps.find((step) => step.key === key);
    const generateStep = stepOf("generate");
    const compareStep = stepOf("compare");
    const mergeStep = stepOf("merge");
    const warnings = [];
    const addWarning = (message) => {
      if (message && !warnings.includes(message)) warnings.push(message);
    };
    const finalizeWarning = () => {
      item.warning = warnings.length ? warnings.join("；") : null;
    };

    let existing;
    try {
      existing = await optimize.readExistingText(txtPath, opt.maxExistingChars);
    } catch (err) {
      throw err;
    }
    item.existingText = existing.text;
    item.existingTags = optimize.extractExistingTags(existing.text);
    const hasExisting = existing.exists && !existing.empty;

    if (!hasExisting) {
      if (opt.onlyExisting) {
        for (const step of item.steps) {
          step.status = "skipped";
          step.ms = null;
          step.text = "";
          step.error = null;
        }
        item.warning = existing.exists
          ? "已有 .txt 为空，已跳过（仅处理非空已有 .txt）"
          : "未找到已有 .txt，已跳过（仅处理已有 .txt）";
        return "skipped";
      }
      addWarning(
        existing.exists
          ? "已有 .txt 为空，已仅根据提示词生成标签"
          : "未找到已有 .txt，已仅根据提示词生成标签"
      );
    } else if (existing.truncated) {
      addWarning(`已有 .txt 过长，仅取前 ${opt.maxExistingChars} 字符参与对比`);
    }

    const image = await readImageDataUrl(item.path, {
      resize: cfg.run.resize,
      maxFileMB: cfg.run.maxFileMB,
    });
    if (image.warning) addWarning(image.warning);
    item.bytes = image.bytes;
    item.resized = image.resized;

    let lockedTags = [];
    const lockActive = Boolean(opt.lockTags);
    if (lockActive && hasExisting) {
      const extracted = await this._extractLockedTags(run, item, existing, {
        fallbackFlag: "optimizeStructuredFallback",
      });
      lockedTags = extracted.lockedTags;
      if (extracted.rejected.length) {
        addWarning(`已忽略 ${extracted.rejected.length} 个未在原文中找到的候选锁定词`);
      }
      if (!lockedTags.length) {
        addWarning("原 .txt 中未识别到需要锁定的角色名或人数 tag");
      } else {
        this.pushLog(run, "info", `已锁定 ${lockedTags.length} 个原 tag：${item.relPath}`);
      }
    }
    if (lockActive) item.lockedTags = lockedTags;
    finalizeWarning();

    // ---------- 步骤 1：生成提示词 ----------
    const t1 = Date.now();
    this._markStage(run, item, generateStep);
    let generatedPrompt = "";
    try {
      const messages = optimize.buildGenerateMessages({
        optimize: opt,
        imageDataUrl: image.dataUrl,
      });
      const result = await this._chatStage(run, {
        messages,
        structured: false,
        stage: generateStep,
      });
      generatedPrompt = optimize.cleanGeneratedPrompt(result.content);
      if (!generatedPrompt) {
        throw new TaggerError("模型返回了空提示词", {
          code: "EMPTY_PROMPT",
          hint: "可调整步骤 1 的提示词或提高 max_tokens 后重试。",
        });
      }
      generateStep.status = "ok";
      generateStep.ms = Date.now() - t1;
      generateStep.text = generatedPrompt;
      item.generatedPrompt = generatedPrompt;
    } catch (err) {
      generateStep.ms = Date.now() - t1;
      throw this._failStage(err, generateStep);
    }

    // ---------- 步骤 2：对比已有 txt ----------
    if (!hasExisting) {
      compareStep.status = "skipped";
      compareStep.ms = null;
      compareStep.text = "";
      compareStep.error = null;
      this.pushLog(run, "warn", `未找到可用已有 .txt，已跳过对比：${item.relPath}`);
    } else {
      const t2 = Date.now();
      this._markStage(run, item, compareStep);
      try {
        const messages = optimize.buildCompareMessages({
          optimize: opt,
          generatedPrompt,
          existingText: item.existingText,
          existingTags: item.existingTags,
        });
        const result = await this._chatStage(run, {
          messages,
          structured: true,
          schema: optimize.COMPARE_SCHEMA,
          schemaName: "tag_compare",
          stage: compareStep,
        });
        const parsedCompare = optimize.parseComparison(result.content);
        item.comparisonText = String(result.content || "").trim();
        item.comparison = parsedCompare.comparison;
        if (!parsedCompare.parsed) {
          addWarning("对比结果不是标准 JSON，已按原文用于融合");
          finalizeWarning();
        }
        compareStep.status = "ok";
        compareStep.ms = Date.now() - t2;
        compareStep.text = item.comparisonText;
      } catch (err) {
        compareStep.ms = Date.now() - t2;
        throw this._failStage(err, compareStep);
      }
    }

    // ---------- 步骤 3：融合生成标签 ----------
    const t3 = Date.now();
    this._markStage(run, item, mergeStep);
    try {
      const messages = optimize.buildMergeMessages({
        optimize: opt,
        generatedPrompt,
        existingText: item.existingText,
        existingTags: item.existingTags,
        comparison: item.comparisonText || "",
        imageDataUrl: image.dataUrl,
      });
      const result = await this._chatStage(run, {
        messages,
        structured: true,
        schema: null,
        schemaName: "image_tags",
        stage: mergeStep,
      });
      const parsed = tags.parseModelOutput(result.content, { outputMode: "tags" });
      const list = tags.normalizeTags(parsed.tags, {
        dedupe: opt.output.dedupe,
        lowercase: opt.output.lowercase,
        maxTags: opt.output.maxTags,
      });
      if (!list.length) {
        throw new TaggerError("模型未返回有效标签", {
          code: "EMPTY_TAGS",
          hint: "可调整步骤 3 的提示词、提高 max_tokens，或改用其它视觉模型重试。",
        });
      }
      if (Array.isArray(parsed.warnings) && parsed.warnings.length) {
        for (const warning of parsed.warnings) addWarning(warning);
      }
      let text = tags.formatOutput({
        tags: list,
        caption: parsed.caption,
        output: { ...opt.output, mode: "tags" },
        structuredRaw: result.content,
      });
      let finalTags = list;
      if (lockedTags.length) {
        const merged = lock.mergeLockedWithOutput({
          lockedTags,
          formattedText: text,
          tagsList: list,
          caption: parsed.caption,
          output: { ...opt.output, mode: "tags" },
          structuredRaw: result.content,
        });
        text = merged.text;
        finalTags = merged.tags;
      }
      const finalText = text.endsWith("\n") ? text : text + "\n";

      // 覆盖写回前先备份原稿（保留最初版本；已有 .bak 时不覆盖）
      let backupPath = null;
      if (opt.backupOriginal && hasExisting) {
        backupPath = txtPath + ".bak";
        let backupExists = true;
        try {
          await fsp.access(backupPath);
        } catch (_) {
          backupExists = false;
        }
        if (!backupExists) {
          try {
            await util.writeTextAtomic(backupPath, existing.fullText);
          } catch (err) {
            throw new TaggerError(
              `备份原 txt 失败，未写入优化结果：${(err && err.message) || err}`,
              {
                code: "BACKUP_FAILED",
                hint: "请检查目录写入权限或磁盘空间。",
                cause: err,
              }
            );
          }
        }
      }

      item.backupPath = backupPath;
      await util.writeTextAtomic(txtPath, finalText);
      item.tags = finalTags;
      item.caption = parsed.caption || "";
      item.text = text;
      item.txtPath = txtPath;
      if (lockActive) item.lockedTags = lockedTags;
      item.diff = optimize.computeTagDiff(item.existingTags, finalTags);
      finalizeWarning();
      mergeStep.status = "ok";
      mergeStep.ms = Date.now() - t3;
      mergeStep.text = text;
      return "ok";
    } catch (err) {
      mergeStep.ms = Date.now() - t3;
      throw this._failStage(err, mergeStep);
    }
  }

  /** 可被取消打断的退避等待：取消/中止时立即返回，避免「停止」按钮多等几秒。 */
  _interruptibleSleep(run, ms) {
    return new Promise((resolve) => {
      const signal = run.abortController && run.abortController.signal;
      let timer = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", done);
        resolve();
      };
      if (!ms || ms <= 0 || (signal && signal.aborted)) return done();
      timer = setTimeout(done, ms);
      if (timer.unref) timer.unref();
      if (signal) signal.addEventListener("abort", done, { once: true });
    });
  }

  _abortRun(run, lmErr) {
    if (run.aborted) return;
    run.aborted = true;
    run.error = {
      message: `任务已中止：${lmErr.message}`,
      code: "ABORTED",
      hint: lmErr.hint || "",
    };
    this.pushLog(run, "error", `连续致命错误，任务中止：${lmErr.message}`);
    try {
      run.abortController.abort();
    } catch (_) {
      /* ignore */
    }
    this._finalizePending(run, "failed", {
      message: "任务已中止，未处理",
      code: "ABORTED",
      hint: "请修复问题后重试。",
    });
    this._finish(run, "failed");
  }

  _finalizePending(run, status, error) {
    for (const item of run.items) {
      if (item.status !== "pending") continue;
      item.status = status;
      item.error = status === "failed" ? error : null;
      item.warning = status === "skipped" ? error.message : null;
      if (status === "failed") run.failedCount++;
      else run.skippedCount++;
      run.processed++;
    }
  }

  _finish(run, status) {
    if (run.finished) return;
    run.finished = true;
    run.status = status;
    run.endedAt = util.nowIso();
    run.endedAtMs = Date.now();
    run.current = null;
    if (run._activeItems) run._activeItems.clear();
    if (run._ephemeral) run._ephemeral.clear();
    run.processed = run.total;
    run.stats = this.computeStats(run);
    if (this.activeRunId === run.id) this.activeRunId = null;
    if (this.logger) {
      this.logger(`[tagger] 任务 ${run.id} ${status}：成功 ${run.okCount} / 失败 ${run.failedCount} / 跳过 ${run.skippedCount}（共 ${run.total}）`);
    }
    this.pushLog(
      run,
      status === "completed" ? "success" : status === "cancelled" ? "warn" : "error",
      `任务结束：${status === "completed" ? "完成" : status === "cancelled" ? "已取消" : "失败"}（成功 ${run.okCount}，失败 ${run.failedCount}，跳过 ${run.skippedCount}）`
    );
    this.emit({ kind: "state", runId: run.id, status: run.status, counters: this.counters(run), current: null, startedAt: run.startedAt, endedAt: run.endedAt, error: run.error });
    this.emit({ kind: "done", runId: run.id, run: this.snapshot(run) });
  }

  /** 请求取消任务；返回 { ok }。 */
  cancel(runId) {
    const run = this.runs.get(runId);
    if (!run || run.finished || (run.status !== "preparing" && run.status !== "running")) {
      return { ok: false };
    }
    if (!run.cancelRequested) {
      run.cancelRequested = true;
      this.pushLog(run, "warn", "已请求停止任务，正在中断当前请求…");
      try {
        run.abortController.abort();
      } catch (_) {
        /* ignore */
      }
      this.emit({ kind: "state", runId, status: run.status, counters: this.counters(run), current: run.current, startedAt: run.startedAt, endedAt: null, error: null });
    }
    return { ok: true };
  }

  /** 停止所有任务（服务关闭时调用）。 */
  shutdown() {
    for (const run of this.runs.values()) {
      if (run.status === "preparing" || run.status === "running") this.cancel(run.id);
    }
    this.listeners.clear();
  }
}

module.exports = { RunManager, FATAL_KINDS, MAX_ITEMS, MAX_LOGS, RUN_MODES };
