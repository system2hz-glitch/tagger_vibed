"use strict";

/**
 * fixtures.js — E2E / 单元测试用的临时文件夹具（SPEC 12.2）
 *
 * 零第三方依赖；用 zlib.deflateSync + 手写 CRC32 生成**真实可解码的 PNG**
 * （8bit RGB，尺寸 8-32px），并创建中文名 / 空格名 / 子目录 / 已存在 txt /
 * 非图片文件等边界用例。
 *
 * 导出：
 *   createFixtures(root) -> {
 *     root, images: [{path, relPath}], existingTxtPath,
 *     expectedTotal, pngBytes, paths
 *   }
 *   makePng({width, height, seed}) -> Buffer
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

// ---------------------------------------------------------------------------
// 最小 PNG 编码器（IHDR / IDAT / IEND，8bit RGB，无交错）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 生成一张合法 PNG（8bit RGB）。width/height 限定 1..256，默认 8-32 随机。 */
function makePng(options) {
  const opts = options && typeof options === "object" ? options : {};
  const seed = Number.isFinite(opts.seed) ? Math.floor(opts.seed) : Math.floor(Math.random() * 251);
  let width = Number.isFinite(opts.width) ? Math.floor(opts.width) : 8 + Math.floor(Math.random() * 25);
  let height = Number.isFinite(opts.height) ? Math.floor(opts.height) : 8 + Math.floor(Math.random() * 25);
  width = Math.min(256, Math.max(1, width));
  height = Math.min(256, Math.max(1, height));

  // 每行：filter byte(0) + RGB * width
  const rowBytes = width * 3 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0; // filter: None
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      raw[offset] = (x * 5 + y * 3 + seed) & 0xff;
      raw[offset + 1] = (x * 2 + y * 7 + seed * 3) & 0xff;
      raw[offset + 2] = (x * 9 + y * 1 + seed * 5) & 0xff;
      offset += 3;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 目录夹具
// ---------------------------------------------------------------------------

function nameSeed(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return hash % 251;
}

function createFixtures(root) {
  if (typeof root !== "string" || root.trim() === "") {
    throw new Error("createFixtures(root) 需要传入目录路径");
  }
  const absRoot = path.resolve(root);
  // SPEC 12.2：对已存在目录先清空
  fs.rmSync(absRoot, { recursive: true, force: true });
  fs.mkdirSync(absRoot, { recursive: true });

  function writeFile(relPath, data) {
    const filePath = path.join(absRoot, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
    return filePath;
  }

  function writePng(relPath) {
    return writeFile(relPath, makePng({ seed: nameSeed(relPath) }));
  }

  const paths = {};
  paths.a = writePng("a.png");
  paths.b = writePng("b 中文 名称.png");
  paths.c = writePng("c.png");
  paths.hExisting = writePng("h_existing.png");
  paths.hExistingTxt = writeFile("h_existing.txt", Buffer.from("OLD-CONTENT\n", "utf8"));
  paths.note = writeFile("note.txt", Buffer.from("this is not an image\n", "utf8"));
  paths.readme = writeFile("readme.md", Buffer.from("# fixtures\n\n非图片文件，不应被打标。\n", "utf8"));
  // x.bmp 只需要后缀为 bmp；测试统一以 resize.enabled=false 规避真实解码/缩放
  const bmpHeader = Buffer.from([0x42, 0x4d]);
  const bmpBody = Buffer.alloc(126);
  for (let i = 0; i < bmpBody.length; i += 1) bmpBody[i] = (i * 7) & 0xff;
  paths.bmp = writeFile("x.bmp", Buffer.concat([bmpHeader, bmpBody]));
  paths.subE = writePng(path.join("sub", "e.png"));
  paths.subF = writePng(path.join("sub", "f 子目录.png"));
  paths.deepG = writePng(path.join("sub", "deep", "g.png"));

  const imageRelPaths = [
    "a.png",
    "b 中文 名称.png",
    "c.png",
    "h_existing.png",
    "x.bmp",
    path.join("sub", "e.png"),
    path.join("sub", "f 子目录.png"),
    path.join("sub", "deep", "g.png"),
  ];

  const images = imageRelPaths.map((relPath) => ({
    path: path.join(absRoot, relPath),
    relPath,
  }));

  const pngBytes = fs.readFileSync(paths.a);

  return {
    root: absRoot,
    images,
    existingTxtPath: paths.hExistingTxt,
    // SPEC 12.2 的示例值为 9，但按 12.2 实际列出的图片文件为 8 张（含 h_existing.png）；
    // 这里按实际实现计数，测试断言使用该字段而不是硬编码 9。
    expectedTotal: images.length,
    pngBytes,
    paths,
  };
}

module.exports = { createFixtures, makePng };
