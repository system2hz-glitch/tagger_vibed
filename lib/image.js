"use strict";

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const { ImageError } = require("./errors");
const { randomId } = require("./util");

const MIME_MAP = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  bmp: "image/bmp",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
};

function getImageMime(ext) {
  const key = String(ext == null ? "" : ext).toLowerCase().replace(/^\./, "");
  return MIME_MAP[key] || "application/octet-stream";
}

/** 运行子进程，带超时；返回 { code, stdout, stderr }。 */
function runProcess(command, args, { timeoutMs = 20000, cwd = undefined } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch (_) {
        /* ignore */
      }
      resolve({ code: -1, stdout, stderr: stderr + "\n(timeout)", timedOut: true });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function candidatePythons() {
  const list = [];
  if (process.env.TAGGER_PYTHON) list.push(process.env.TAGGER_PYTHON);
  // DSH 自带运行时（存在则用）
  try {
    const dshRoot = path.join(os.homedir(), ".dsh", "dsh-runtimes");
    if (fs.existsSync(dshRoot)) {
      for (const name of fs.readdirSync(dshRoot)) {
        const p = path.join(dshRoot, name, "dependencies", "python", "python.exe");
        if (fs.existsSync(p)) list.push(p);
      }
    }
  } catch (_) {
    /* ignore */
  }
  list.push("python", "python3");
  return [...new Set(list)];
}

let pillowProbePromise = null;

/**
 * 探测系统 Python + Pillow（懒加载 + 模块级缓存）。
 * @returns {Promise<{available:boolean,python:string|null,version:string|null,error:string|null}>}
 */
function probePillow() {
  if (!pillowProbePromise) {
    pillowProbePromise = (async () => {
      const errors = [];
      for (const python of candidatePythons()) {
        try {
          const res = await runProcess(python, ["-c", "import PIL; print(PIL.__version__)"], { timeoutMs: 5000 });
          if (res.code === 0 && /\d+\.\d+/.test(res.stdout)) {
            return {
              available: true,
              python,
              version: res.stdout.trim().split(/\s+/)[0],
              error: null,
            };
          }
          errors.push(`${python}: ${(res.stderr || "").trim().split("\n")[0] || "exit " + res.code}`);
        } catch (err) {
          errors.push(`${python}: ${err.code || err.message}`);
        }
      }
      return {
        available: false,
        python: null,
        version: null,
        error: errors.join("; ") || "未找到可用的 Python + Pillow",
      };
    })();
  }
  return pillowProbePromise;
}

/** 仅测试用：重置 Pillow 探测缓存。 */
function resetPillowProbe() {
  pillowProbePromise = null;
}

const RESIZE_SCRIPT = `
import sys
from PIL import Image, ImageOps
src, dst, max_side, quality = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
im = Image.open(src)
im = ImageOps.exif_transpose(im)
if im.mode in ("RGBA", "LA", "PA", "RGBa", "La") or ("transparency" in im.info):
    rgba = im.convert("RGBA")
    bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    im = Image.alpha_composite(bg, rgba).convert("RGB")
else:
    im = im.convert("RGB")
w, h = im.size
scale = min(1.0, float(max_side) / float(max(w, h)))
if scale < 1.0:
    im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
im.save(dst, "JPEG", quality=quality, optimize=True)
print("OK")
`;

/** 用系统 Python+Pillow 缩放图片；失败返回 null（降级发原图）。 */
async function resizeWithPillow(python, filePath, { maxSide, quality }) {
  const tmpDir = path.join(os.tmpdir(), "tagger-resize-" + randomId());
  const outFile = path.join(tmpDir, "out.jpg");
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const res = await runProcess(
      python,
      ["-c", RESIZE_SCRIPT, filePath, outFile, String(maxSide), String(quality)],
      { timeoutMs: 20000 }
    );
    if (res.code !== 0 || !res.stdout.includes("OK")) {
      return { ok: false, error: (res.stderr || `exit ${res.code}`).trim().split("\n")[0] };
    }
    const buf = await fsp.readFile(outFile);
    return { ok: true, buffer: buf };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * 读取图片并转为 data URL（可选缩放）。
 * @returns {Promise<{dataUrl,mime,bytes,originalBytes,resized,warning}>}
 */
async function readImageDataUrl(filePath, { resize = {}, maxFileMB = 25 } = {}) {
  const resizeCfg = resize && typeof resize === "object" ? resize : {};
  const enabled = resizeCfg.enabled !== false;
  const maxSide = Number(resizeCfg.maxSide) || 1280;
  const quality = Number(resizeCfg.quality) || 85;

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (err) {
    throw new ImageError(`无法读取图片：${filePath}`, {
      code: "IMAGE_UNREADABLE",
      hint: "文件可能已被移动或删除。",
      cause: err,
    });
  }
  if (!stat.isFile()) {
    throw new ImageError(`不是文件：${filePath}`, { code: "IMAGE_UNREADABLE" });
  }
  const limitBytes = Math.max(1, Number(maxFileMB) || 25) * 1024 * 1024;
  if (stat.size > limitBytes) {
    const mb = (stat.size / 1024 / 1024).toFixed(1);
    const max = Math.max(1, Number(maxFileMB) || 25);
    throw new ImageError(`图片过大（${mb}MB），超过上限 ${max}MB`, {
      code: "TOO_LARGE",
      hint: "可在「执行设置」中调高单图大小上限，或跳过大图。",
    });
  }

  const ext = path.extname(filePath).slice(1).toLowerCase();
  const originalMime = getImageMime(ext);

  if (enabled) {
    const pillow = await probePillow();
    if (pillow.available && pillow.python) {
      const resized = await resizeWithPillow(pillow.python, filePath, { maxSide, quality });
      if (resized.ok) {
        return {
          dataUrl: `data:image/jpeg;base64,${resized.buffer.toString("base64")}`,
          mime: "image/jpeg",
          bytes: resized.buffer.length,
          originalBytes: stat.size,
          resized: true,
          warning: null,
        };
      }
      // 缩放失败：降级读原图
      const buf = await fsp.readFile(filePath);
      return {
        dataUrl: `data:${originalMime};base64,${buf.toString("base64")}`,
        mime: originalMime,
        bytes: buf.length,
        originalBytes: stat.size,
        resized: false,
        warning: `图片缩放失败，已发送原图（${resized.error}）`,
      };
    }
  }

  const buf = await fsp.readFile(filePath);
  return {
    dataUrl: `data:${originalMime};base64,${buf.toString("base64")}`,
    mime: originalMime,
    bytes: buf.length,
    originalBytes: stat.size,
    resized: false,
    warning: enabled ? "系统未安装 Python+Pillow，已发送原图（可在执行设置关闭缩放提示）" : null,
  };
}

module.exports = {
  getImageMime,
  probePillow,
  resetPillowProbe,
  readImageDataUrl,
  resizeWithPillow,
  runProcess,
  candidatePythons,
  MIME_MAP,
};
