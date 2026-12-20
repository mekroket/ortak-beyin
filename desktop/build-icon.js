'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(size, drawPixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = drawPixel(x, y, size);
      const off = rowStart + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function drawAppIconPixel(x, y, size) {
  const u = (x + 0.5) / size;
  const v = (y + 0.5) / size;

  // Rounded square mask
  const r = 0.22;
  const qx = Math.max(0, Math.abs(u - 0.5) - (0.5 - r));
  const qy = Math.max(0, Math.abs(v - 0.5) - (0.5 - r));
  const sdf = Math.hypot(qx, qy) - r;
  const aa = 1.2 / size;
  if (sdf > aa) return [0, 0, 0, 0];

  const edgeAlpha = sdf > -aa ? Math.max(0, Math.min(1, (aa - sdf) / (2 * aa))) : 1;

  // Background warm charcoal #1C1C1A
  let cr = 28, cg = 28, cb = 26;
  // Subtle warm border
  if (sdf > -0.045) {
    cr = 62; cg = 60; cb = 56;
  }

  // Geometric 3-node connected vault mark in warm ivory #ECEAE4
  const p1 = [0.50, 0.28];
  const p2 = [0.29, 0.65];
  const p3 = [0.71, 0.65];
  const lineDist = Math.min(
    distToSegment(u, v, p1[0], p1[1], p2[0], p2[1]),
    distToSegment(u, v, p1[0], p1[1], p3[0], p3[1]),
    distToSegment(u, v, p2[0], p2[1], p3[0], p3[1])
  );
  const nodeDist = Math.min(
    Math.hypot(u - p1[0], v - p1[1]),
    Math.hypot(u - p2[0], v - p2[1]),
    Math.hypot(u - p3[0], v - p3[1])
  );

  if (nodeDist < 0.095) {
    if (nodeDist > 0.046) {
      cr = 236; cg = 234; cb = 228;
    } else {
      cr = 28; cg = 28; cb = 26;
    }
  } else if (lineDist < 0.028) {
    cr = 236; cg = 234; cb = 228;
  }

  return [cr, cg, cb, Math.round(edgeAlpha * 255)];
}

function buildIcoFile(outPath) {
  // Standard Windows Taskbar & Explorer sizes (16, 32, 48, 256)
  const sizes = [16, 32, 48, 256];
  const pngs = sizes.map((s) => ({ size: s, data: makePng(s, drawAppIconPixel) }));

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(pngs.length, 4);

  const dirEntries = [];
  let offset = 6 + pngs.length * 16;
  for (const p of pngs) {
    const entry = Buffer.alloc(16);
    entry[0] = p.size >= 256 ? 0 : p.size;
    entry[1] = p.size >= 256 ? 0 : p.size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(p.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += p.data.length;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([header, ...dirEntries, ...pngs.map((p) => p.data)]));
}

/**
 * Writes a macOS .icns icon (PNG-based entries, macOS 10.7+).
 * @param {string} outPath
 */
function buildIcnsFile(outPath) {
  const types = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]];
  const chunks = types.map(([type, size]) => {
    const png = makePng(size, drawAppIconPixel);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([header, body]));
}

function buildAllAssets(rootDir) {
  const icoPath = path.join(rootDir, 'desktop', 'app.ico');
  const pubDir = path.join(rootDir, 'public');
  buildIcoFile(icoPath);
  fs.copyFileSync(icoPath, path.join(pubDir, 'favicon.ico'));
  fs.writeFileSync(path.join(pubDir, 'icon-32.png'), makePng(32, drawAppIconPixel));
  fs.writeFileSync(path.join(pubDir, 'icon-192.png'), makePng(192, drawAppIconPixel));
  fs.writeFileSync(path.join(pubDir, 'icon-512.png'), makePng(512, drawAppIconPixel));
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..');
  buildAllAssets(rootDir);
  console.log('Generated ICO and PNG icons cleanly.');
}

module.exports = { buildIcoFile, buildIcnsFile, buildAllAssets };
