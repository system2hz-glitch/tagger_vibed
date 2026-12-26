"use strict";

/**
 * 停止图片打标器（配合 start.bat 静默后台启动使用）。
 * 1) 读取 data/server.pid 得到进程号与地址；
 * 2) 先请求 /api/run/cancel 取消正在跑的任务（优雅）；
 * 3) 再结束进程并清理 pid 文件。
 */

const fs = require("fs");
const path = require("path");

const PID_FILE = path.join(__dirname, "data", "server.pid");

function readPidFile() {
  try {
    const raw = fs.readFileSync(PID_FILE, "utf8").trim();
    if (!raw) return null;
    const [pidLine, urlLine] = raw.split(/\r?\n/);
    const pid = Number.parseInt(pidLine, 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, url: (urlLine || "").trim() };
  } catch (_) {
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

function removePidFile() {
  try {
    fs.unlinkSync(PID_FILE);
  } catch (_) {
    /* ignore */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cancelRunningJob(url) {
  if (!url || typeof fetch !== "function") return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    await fetch(url.replace(/\/+$/, "") + "/api/run/cancel", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  } catch (_) {
    /* 服务可能已不在运行，忽略 */
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const info = readPidFile();
  if (!info) {
    console.log("未发现正在运行的图片打标器（缺少 data\\server.pid）。");
    console.log("如果确实卡住了，可在任务管理器中结束 node.exe。");
    return 0;
  }
  if (!isAlive(info.pid)) {
    console.log(`进程 ${info.pid} 已不存在，清理残留的 pid 文件。`);
    removePidFile();
    return 0;
  }

  console.log(`正在停止图片打标器（PID ${info.pid}）…`);
  await cancelRunningJob(info.url);
  await sleep(150);

  try {
    process.kill(info.pid, "SIGTERM");
  } catch (err) {
    console.error(`无法结束进程 ${info.pid}：${(err && err.message) || err}`);
    return 1;
  }

  for (let i = 0; i < 20 && isAlive(info.pid); i++) await sleep(100);
  if (isAlive(info.pid)) {
    console.error(`进程 ${info.pid} 仍在运行，请手动在任务管理器中结束 node.exe。`);
    return 1;
  }

  removePidFile();
  console.log("已停止图片打标器。");
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error("停止失败：", (err && err.stack) || err);
    process.exitCode = 1;
  }
);
