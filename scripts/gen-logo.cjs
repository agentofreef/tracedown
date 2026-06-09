// Generates a 1024x1024 PNG of the Tracedown brand mark with no dependencies
// (manual RGBA + zlib PNG encoding). Run: node scripts/gen-logo.cjs
// Then: npm run tauri icon icon-source.png
//
// Mark: an industrial dark square holding a git-branch graph (trunk with two
// commits + a branch merging in). Monochrome, dark tones.
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");

const S = 1024;
const buf = Buffer.alloc(S * S * 4);

const DARK = [16, 16, 16]; // #101010 square
const MARK = [242, 242, 242]; // #f2f2f2 marks

// map the 24-unit design grid onto a padded square (grid rect 1.5..22.5)
const A = 96,
  B = 928;
const u = (B - A) / 21;
const g = (n) => A + (n - 1.5) * u;

const square = { cx: S / 2, cy: S / 2, hw: (B - A) / 2, hh: (B - A) / 2, r: 90 };
const strokeHalf = (1.7 * u) / 2;
const nodeR = 1.95 * u;

const trunk = [
  [g(7.5), g(6.5)],
  [g(7.5), g(16)],
];
const nodes = [
  [g(7.5), g(6.5)],
  [g(16.5), g(6.5)],
  [g(7.5), g(17)],
];
// branch arc: center (8,8.5), R 8.5, quarter from angle 0 to 90deg
const arcC = [g(8), g(8.5)];
const arcR = 8.5 * u;
const arcSegs = [];
{
  const N = 48;
  let prev = null;
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * (Math.PI / 2);
    const p = [arcC[0] + arcR * Math.cos(t), arcC[1] + arcR * Math.sin(t)];
    if (prev) arcSegs.push([prev, p]);
    prev = p;
  }
}

function sdRoundRect(px, py, s) {
  const qx = Math.abs(px - s.cx) - (s.hw - s.r);
  const qy = Math.abs(py - s.cy) - (s.hh - s.r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    s.r
  );
}
function sdSegment(px, py, a, b) {
  const vx = b[0] - a[0],
    vy = b[1] - a[1];
  const wx = px - a[0],
    wy = py - a[1];
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  return Math.hypot(px - (a[0] + t * vx), py - (a[1] + t * vy));
}
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const cov = (d) => clamp01(0.5 - d);

function over(i, rgb, a) {
  if (a <= 0) return;
  const da = buf[i + 3] / 255;
  const oa = a + da * (1 - a);
  if (oa <= 0) return;
  for (let c = 0; c < 3; c++) {
    const dc = buf[i + c] / 255;
    buf[i + c] = Math.round(((rgb[c] / 255) * a + dc * da * (1 - a)) / oa * 255);
  }
  buf[i + 3] = Math.round(oa * 255);
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const px = x + 0.5,
      py = y + 0.5;
    const i = (y * S + x) * 4;
    over(i, DARK, cov(sdRoundRect(px, py, square)));
    over(i, MARK, cov(sdSegment(px, py, trunk[0], trunk[1]) - strokeHalf));
    // branch arc: minimum distance over sampled segments
    let dmin = Infinity;
    for (const s of arcSegs) {
      const d = sdSegment(px, py, s[0], s[1]);
      if (d < dmin) dmin = d;
    }
    over(i, MARK, cov(dmin - strokeHalf));
    for (const n of nodes) over(i, MARK, cov(Math.hypot(px - n[0], py - n[1]) - nodeR));
  }
}

// ---- PNG encode ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return c ^ 0xffffffff;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0, 0);
  return Buffer.concat([len, td, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  buf.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const out = path.join(__dirname, "..", "icon-source.png");
fs.writeFileSync(out, png);
console.log("wrote", out, `(${(png.length / 1024).toFixed(1)} KB)`);
