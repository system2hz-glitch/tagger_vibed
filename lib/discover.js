"use strict";

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { TaggerError } = require("./errors");
const { naturalCompare } = require("./util");

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"];

const SKIP_DIRS = new Set([
  "node_modules",
  "$recycle.bin",
  "system volume information",
  "$windows.~bt",
  "$windows.~ws",
  "recovery",
]);

const APP_ROOT = path.resolve(__dirname, "..");

function shouldSkipDir(name) {
  const lower = String(name).toLowerCase();
  if (!lower) return true;
  if (lower.startsWith(".")) return true;
  return SKIP_DIRS.has(lower);
}

/** 跳过打标器自身所在目录（或其副本），避免把工具测试图/静态资源扫进数据集。 */
async function isEmbeddedTaggerDir(dirPath) {
  const resolved = path.resolve(dirPath);
  if (resolved.toLowerCase() === APP_ROOT.toLowerCase()) return true;
  try {
    await Promise.all([
      fsp.access(path.join(resolved, "server.js")),
      fsp.access(path.join(resolved, "package.json")),
      fsp.access(path.join(resolved, "lib", "discover.js")),
    ]);
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeExtensions(extensions) {
  if (!Array.isArray(extensions) || extensions.length === 0) {
    return IMAGE_EXTENSIONS.filter((e) => e !== "tif" && e !== "tiff");
  }
  const out = [];
  const seen = new Set();
  for (const item of extensions) {
    if (typeof item !== "string") continue;
    const ext = item.trim().toLowerCase().replace(/^\./, "");
    if (!ext || !IMAGE_EXTENSIONS.includes(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  return out.length ? out : IMAGE_EXTENSIONS.slice();
}

/** 与图片同目录同名的 .txt 路径。 */
function txtPathForImage(imagePath) {
  const dir = path.dirname(imagePath);
  const base = path.basename(imagePath, path.extname(imagePath));
  return path.join(dir, base + ".txt");
}

/**
 * 扫描文件夹中的图片（递归可选）。
 * @returns {Promise<{folder:string,total:number,images:Array,warnings:string[]}>}
 * images: [{ path, relPath, name, ext, size }]
 */
async function discoverImages({ folder, recursive = true, extensions = null, limit = 0 } = {}) {
  if (typeof folder !== "string" || !folder.trim()) {
    throw new TaggerError("未指定目标文件夹", { code: "FOLDER_INVALID", hint: "请选择一个包含图片的文件夹。" });
  }
  const root = path.resolve(folder.trim());
  let stat;
  try {
    stat = await fsp.stat(root);
  } catch (_) {
    throw new TaggerError(`文件夹不存在：${root}`, {
      code: "FOLDER_INVALID",
      hint: "请检查路径是否正确，或重新选择文件夹。",
    });
  }
  if (!stat.isDirectory()) {
    throw new TaggerError(`不是文件夹：${root}`, {
      code: "FOLDER_INVALID",
      hint: "请选择文件夹而不是文件。",
    });
  }

  const allowed = new Set(normalizeExtensions(extensions));
  const warnings = [];
  const images = [];

  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      warnings.push(`无法读取目录：${dir}（${err.code || err.message}）`);
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (recursive && !shouldSkipDir(ent.name) && !(await isEmbeddedTaggerDir(full))) {
          await walk(full);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).slice(1).toLowerCase();
      if (!allowed.has(ext)) continue;
      let size = 0;
      try {
        size = (await fsp.stat(full)).size;
      } catch (_) {
        size = 0;
      }
      images.push({
        path: full,
        relPath: path.relative(root, full),
        name: ent.name,
        ext,
        size,
      });
    }
  }

  await walk(root);
  images.sort((a, b) => naturalCompare(a.relPath, b.relPath));
  const total = images.length;
  const kept = limit && limit > 0 ? images.slice(0, limit) : images;
  return { folder: root, total, images: kept, warnings };
}

module.exports = { IMAGE_EXTENSIONS, discoverImages, txtPathForImage, normalizeExtensions, shouldSkipDir };
