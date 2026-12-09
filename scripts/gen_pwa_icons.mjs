/**
 * 零依赖纯 Node 生成严肃编辑部印章风 PWA 图标（192 / 512 / maskable-512 PNG）
 * 暖纸底 #F6F3EC + 炭墨边框 #1A1917 + 朱砂印章几何字标 #9E3B2E
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderIcon(size, maskable = false) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const bg = [0xf6, 0xf3, 0xec, 255];
  const ink = [0x1a, 0x19, 0x17, 255];
  const vermilion = [0x9e, 0x3b, 0x2e, 255];
  const indigo = [0x2b, 0x53, 0x73, 255];
  const bronze = [0x39, 0x61, 0x49, 255];
  const rule = [0xd8, 0xd1, 0xc4, 255];

  const pad = maskable ? Math.round(size * 0.16) : Math.round(size * 0.08);
  const inner = size - pad * 2;
  const stroke = Math.max(2, Math.round(size * 0.028));
  const thin = Math.max(1, Math.round(size * 0.012));

  function setPx(x, y, c) {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = y * (size * 4 + 1) + 1 + x * 4;
    raw[idx] = c[0];
    raw[idx + 1] = c[1];
    raw[idx + 2] = c[2];
    raw[idx + 3] = c[3];
  }

  function fillRect(x0, y0, w, h, c) {
    const x1 = Math.min(size, Math.round(x0 + w));
    const y1 = Math.min(size, Math.round(y0 + h));
    for (let y = Math.max(0, Math.round(y0)); y < y1; y++) {
      for (let x = Math.max(0, Math.round(x0)); x < x1; x++) setPx(x, y, c);
    }
  }

  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) setPx(x, y, bg);
  }

  // 外双线报刊框
  fillRect(pad, pad, inner, stroke, ink);
  fillRect(pad, pad + inner - stroke, inner, stroke, ink);
  fillRect(pad, pad, stroke, inner, ink);
  fillRect(pad + inner - stroke, pad, stroke, inner, ink);

  // 顶部报头双横线
  const headerY = pad + Math.round(inner * 0.22);
  fillRect(pad + stroke * 2, headerY, inner - stroke * 4, stroke, ink);
  fillRect(pad + stroke * 2, headerY + stroke + thin * 2, inner - stroke * 4, thin, ink);

  // 三专栏印章色条（朱砂 / 松烟靛 / 古铜绿）
  const barY = pad + Math.round(inner * 0.11);
  const barW = Math.round((inner - stroke * 6) / 3);
  const barH = Math.max(4, Math.round(inner * 0.055));
  fillRect(pad + stroke * 2, barY, barW - thin * 2, barH, vermilion);
  fillRect(pad + stroke * 2 + barW, barY, barW - thin * 2, barH, indigo);
  fillRect(pad + stroke * 2 + barW * 2, barY, barW, barH, bronze);

  // 中部印刷字标“DP”几何块 + 报刊栏线
  const midY = headerY + Math.round(inner * 0.11);
  const midH = Math.round(inner * 0.56);
  const colW = Math.round((inner - stroke * 6) * 0.44);
  const leftX = pad + stroke * 2;
  const rightX = leftX + colW + stroke * 2;

  // 左栏朱砂印章方块 + 内白线“日”字几何
  const stampH = Math.round(midH * 0.72);
  fillRect(leftX, midY, colW, stampH, vermilion);
  const sPad = Math.max(4, Math.round(colW * 0.18));
  fillRect(leftX + sPad, midY + sPad, colW - sPad * 2, stampH - sPad * 2, bg);
  fillRect(leftX + sPad, midY + Math.round(stampH * 0.47), colW - sPad * 2, stroke, vermilion);

  // 右栏模拟排印正文横条
  const lines = 6;
  const lineGap = Math.round(midH / (lines + 1));
  for (let i = 0; i < lines; i++) {
    const w = i === lines - 1 ? Math.round(colW * 0.65) : colW;
    fillRect(rightX, midY + i * lineGap, w, i === 0 ? stroke * 1.4 : thin * 1.8, i === 0 ? ink : rule);
  }
  fillRect(leftX, midY + stampH + Math.round(lineGap * 0.6), colW, thin * 1.8, ink);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(scriptDir, '../apps/web/public/icons');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon-192.png'), renderIcon(192, false));
fs.writeFileSync(path.join(outDir, 'icon-512.png'), renderIcon(512, false));
fs.writeFileSync(path.join(outDir, 'icon-maskable-512.png'), renderIcon(512, true));
console.log('Generated editorial PWA icons in', outDir);
