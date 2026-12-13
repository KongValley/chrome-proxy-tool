import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(process.cwd(), 'icons');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    rawRows[rowStart] = 0; // filter None
    rgba.copy(rawRows, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(rawRows, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(px - projX, py - projY);
}

function roundedRectSDF(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = clamp(a, 0, 1);
  const dstA = buf[idx + 3] / 255;
  const outA = alpha + dstA * (1 - alpha);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * alpha + buf[idx] * dstA * (1 - alpha)) / outA);
  buf[idx + 1] = Math.round((g * alpha + buf[idx + 1] * dstA * (1 - alpha)) / outA);
  buf[idx + 2] = Math.round((b * alpha + buf[idx + 2] * dstA * (1 - alpha)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const samples = 4; // 4x4 supersampling for smooth edges

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (px + (sx + 0.5) / samples) / size; // 0..1
          const v = (py + (sy + 0.5) / samples) / size; // 0..1

          // Background rounded square
          const bgDist = roundedRectSDF(u, v, 0.5, 0.5, 0.455, 0.455, 0.22);
          if (bgDist > 0) continue;

          // Rich gradient: deep indigo (#2563EB) to vibrant cyan-blue (#0EA5E9)
          const t = clamp(u * 0.55 + v * 0.45, 0, 1);
          let r = 37 + (14 - 37) * t;
          let g = 99 + (165 - 99) * t;
          let b = 235 + (233 - 235) * t;
          let a = 1;

          // Subtle top-left gloss highlight
          const gloss = clamp(1 - Math.hypot(u - 0.28, v - 0.22) * 1.6, 0, 1);
          r = r + (255 - r) * gloss * 0.14;
          g = g + (255 - g) * gloss * 0.14;
          b = b + (255 - b) * gloss * 0.14;

          // Draw stylized routing switch symbol (white)
          // Left node -> splits into upper (proxy) and lower (direct) paths
          const stroke = size <= 16 ? 0.068 : 0.055;
          const dStem = distToSegment(u, v, 0.23, 0.5, 0.46, 0.5);
          const dTop = distToSegment(u, v, 0.46, 0.5, 0.72, 0.30);
          const dBot = distToSegment(u, v, 0.46, 0.5, 0.72, 0.70);

          // Arrowhead on top branch
          const dArr1 = distToSegment(u, v, 0.72, 0.30, 0.59, 0.29);
          const dArr2 = distToSegment(u, v, 0.72, 0.30, 0.67, 0.42);

          // Nodes
          const nLeft = Math.hypot(u - 0.23, v - 0.5) - (size <= 16 ? 0.085 : 0.075);
          const nBot = Math.hypot(u - 0.74, v - 0.70) - (size <= 16 ? 0.075 : 0.065);

          const onPrimary =
            dStem <= stroke ||
            dTop <= stroke ||
            dArr1 <= stroke * 0.85 ||
            dArr2 <= stroke * 0.85 ||
            nLeft <= 0;

          const onSecondary = dBot <= stroke * 0.78 || nBot <= 0;

          if (onPrimary) {
            r = 255;
            g = 255;
            b = 255;
          } else if (onSecondary) {
            // Soft translucent white for secondary branch
            r = r * 0.35 + 255 * 0.65;
            g = g * 0.35 + 255 * 0.65;
            b = b * 0.35 + 255 * 0.65;
          }

          accR += r * a;
          accG += g * a;
          accB += b * a;
          accA += a;
        }
      }

      const n = samples * samples;
      const idx = (py * size + px) * 4;
      if (accA > 0) {
        buf[idx] = Math.round(accR / accA);
        buf[idx + 1] = Math.round(accG / accA);
        buf[idx + 2] = Math.round(accB / accA);
        buf[idx + 3] = Math.round((accA / n) * 255);
      }
    }
  }
  return encodePNG(size, size, buf);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = renderIcon(size);
  const outPath = path.join(OUT_DIR, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
