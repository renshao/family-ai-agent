/**
 * Generates the app icons in `public/icons/` (PNG, no dependencies): a white
 * speech bubble with three dots on the brand colour. Run after changing the
 * design: `node scripts/generate-icons.mjs`. The output is committed.
 *
 * Sizes: 192 and 512 for the web manifest ("any"), 512 maskable (artwork
 * kept inside the 80% safe zone), and 180 for iOS `apple-touch-icon`.
 */
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

/** Brand colour (Tailwind indigo-600), also the manifest theme colour. */
const BRAND = [79, 70, 229];
/** Bubble colour. */
const WHITE = [255, 255, 255];
/** Samples per pixel axis for anti-aliasing. */
const SUPERSAMPLE = 4;

/** Whether the unit-square point (x, y) is inside the bubble (ellipse plus tail). */
function inBubble(x, y) {
  const ellipse = ((x - 0.5) / 0.31) ** 2 + ((y - 0.46) / 0.25) ** 2 <= 1;
  return ellipse || inTriangle(x, y, [0.3, 0.6], [0.24, 0.8], [0.46, 0.67]);
}

/** Whether (x, y) is inside one of the three dots. */
function inDot(x, y) {
  return [0.37, 0.5, 0.63].some((cx) => (x - cx) ** 2 + (y - 0.46) ** 2 <= 0.045 ** 2);
}

/** Point-in-triangle test by signs of cross products. */
function inTriangle(x, y, a, b, c) {
  const s = (p, q) => (x - q[0]) * (p[1] - q[1]) - (p[0] - q[0]) * (y - q[1]);
  const d1 = s(a, b);
  const d2 = s(b, c);
  const d3 = s(c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Renders one icon as RGBA pixels. `scale` shrinks the artwork around the centre. */
function render(size, scale) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let white = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const ux = (px + (sx + 0.5) / SUPERSAMPLE) / size;
          const uy = (py + (sy + 0.5) / SUPERSAMPLE) / size;
          const x = 0.5 + (ux - 0.5) / scale;
          const y = 0.5 + (uy - 0.5) / scale;
          if (inBubble(x, y) && !inDot(x, y)) white += 1;
        }
      }
      const t = white / SUPERSAMPLE ** 2;
      const i = (py * size + px) * 4;
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(BRAND[c] * (1 - t) + WHITE[c] * t);
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

/** CRC-32 as used by PNG chunks. */
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** One PNG chunk: length, type, data, CRC. */
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Encodes RGBA pixels as a PNG file. */
function encodePng(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = [];
  for (let y = 0; y < size; y++) {
    rows.push(Buffer.from([0]), pixels.subarray(y * size * 4, (y + 1) * size * 4));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const outDir = new URL("../public/icons/", import.meta.url);
for (const [name, size, scale] of [
  ["icon-192.png", 192, 1],
  ["icon-512.png", 512, 1],
  ["icon-maskable-512.png", 512, 0.72],
  ["apple-touch-icon.png", 180, 0.9],
]) {
  writeFileSync(new URL(name, outDir), encodePng(size, render(size, scale)));
  console.info(`wrote public/icons/${name}`);
}
