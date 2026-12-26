"use strict";

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { naturalCompare } = require("./util");

const DRIVE_LETTERS = "CDEFGHIJKLMNOPQRSTUVWXYZAB".split("");

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch (_) {
    return false;
  }
}

/** 枚举本机存在的驱动器。 */
async function listDrives() {
  const checks = await Promise.all(
    DRIVE_LETTERS.map(async (letter) => {
      const root = letter + ":\\";
      return (await exists(root)) ? { name: letter + ":", path: root } : null;
    })
  );
  return checks.filter(Boolean);
}

/** 用户目录。 */
async function homeDir() {
  return os.homedir();
}

/** 常用快捷方式（桌面/文档/下载/图片）。 */
async function shortcuts() {
  const home = os.homedir();
  const defs = [
    { name: "桌面", dir: path.join(home, "Desktop") },
    { name: "文档", dir: path.join(home, "Documents") },
    { name: "下载", dir: path.join(home, "Downloads") },
    { name: "图片", dir: path.join(home, "Pictures") },
    { name: "用户目录", dir: home },
  ];
  const out = [];
  for (const d of defs) {
    if (await exists(d.dir)) out.push({ name: d.name, path: path.resolve(d.dir) });
  }
  return out;
}

/**
 * 列目录（只返回子目录）。
 * @returns {Promise<{path,parent,name,dirs,shortcuts,drives,error}>}
 */
async function listDirectory({ path: wantedPath } = {}) {
  const drives = await listDrives();
  const quick = await shortcuts();
  const target = (typeof wantedPath === "string" && wantedPath.trim())
    ? path.resolve(wantedPath.trim())
    : os.homedir();

  const result = {
    path: target,
    parent: null,
    name: path.basename(target) || target,
    dirs: [],
    shortcuts: quick,
    drives,
    error: null,
  };

  try {
    const stat = await fsp.stat(target);
    if (!stat.isDirectory()) {
      result.error = { message: `不是文件夹：${target}` };
      return result;
    }
    const parent = path.dirname(target);
    result.parent = parent === target ? null : parent;
    const entries = await fsp.readdir(target, { withFileTypes: true });
    const dirs = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".")) continue;
      dirs.push({ name: ent.name, path: path.join(target, ent.name) });
    }
    dirs.sort((a, b) => naturalCompare(a.name, b.name));
    result.dirs = dirs;
  } catch (err) {
    result.error = { message: `无法打开文件夹：${err.code || err.message}` };
  }
  return result;
}

module.exports = { listDirectory, listDrives, homeDir, shortcuts, exists };
