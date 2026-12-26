"use strict";

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");

/** 等待 ms 毫秒。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms | 0)));
}

/** 自然排序比较（数字感知、大小写不敏感）。 */
function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** 对字符串数组做自然排序（返回新数组）。 */
function naturalSort(arr) {
  return arr.slice().sort(naturalCompare);
}

/** 取整并夹在 [min,max] 内；非法值回退 def。 */
function clampInt(value, min, max, def) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 取数值并夹在 [min,max] 内；非法值回退 def。 */
function clampNum(value, min, max, def) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 把数值夹在 [min,max] 内（clampInt/clampNum 的简写入口）。 */
function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/** 安全的非空字符串（去首尾空白），否则回退 def。 */
function str(value, def = "") {
  if (typeof value !== "string") return def;
  const t = value.trim();
  return t === "" ? def : t;
}

/** 布尔值规范化。 */
function bool(value, def = false) {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return def;
}

/** 当前 ISO 时间。 */
function nowIso() {
  return new Date().toISOString();
}

/** 随机 id。 */
function randomId() {
  return crypto.randomBytes(8).toString("hex");
}

/** 生成唯一临时文件名（同目录，保证 rename 原子性）。 */
function tmpPathFor(filePath) {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomId()}.tmp`
  );
}

/** 确保目录存在。 */
async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

/**
 * 原子写文本（先写临时文件再 rename），带 3 次尝试。
 * 避免 JSON/标签文件出现半截内容。
 */
async function writeTextAtomic(filePath, text) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = tmpPathFor(filePath);
    try {
      await fsp.writeFile(tmp, text, "utf8");
      await fsp.rename(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      try {
        await fsp.rm(tmp, { force: true });
      } catch (_) {
        /* ignore */
      }
      await sleep(60 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** 原子写 JSON（2 空格缩进，meta 注释由调用方决定）。 */
async function writeJsonAtomic(filePath, obj) {
  await writeTextAtomic(filePath, JSON.stringify(obj, null, 2) + "\n");
}

/** 读取 JSON；不存在/损坏时返回 def。 */
async function readJsonSafe(filePath, def = null) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (_) {
    return def;
  }
}

/** 路径是否包含在 root 目录内（Windows 大小写不敏感）。 */
function isPathInside(root, candidate) {
  try {
    const r = path.resolve(root).toLowerCase().replace(/[\\/]+$/, "");
    const c = path.resolve(candidate).toLowerCase();
    return c === r || c.startsWith(r + path.sep) || c.startsWith(r + "/");
  } catch (_) {
    return false;
  }
}

/** 把文本压成单行并截断（用于预览）。 */
function previewText(text, maxLen = 120) {
  const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + "…";
}

/** 限制数组长度，返回 { kept, dropped }。 */
function capArray(arr, max) {
  if (!Array.isArray(arr) || arr.length <= max) return arr;
  return arr.slice(0, max);
}

module.exports = {
  sleep,
  naturalCompare,
  naturalSort,
  clamp,
  clampInt,
  clampNum,
  str,
  bool,
  nowIso,
  randomId,
  tmpPathFor,
  ensureDir,
  writeTextAtomic,
  writeJsonAtomic,
  readJsonSafe,
  isPathInside,
  previewText,
  capArray,
};
