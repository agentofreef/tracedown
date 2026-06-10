// Animated ASCII "git graph" background — vanilla canvas, no React / no deps.
// Active only in cyber-industrial + dark; monochrome to respect the B&W themes.
//
// Look: several commit "heads" (bright points) flow rightward leaving fading
// trails, occasionally forking into new branches and merging back — like a
// living git history. The cursor CLEARS the area under it (fades to empty) so
// text you click on is never sitting on a pile of characters.

const FONT_SIZE = 13;
const CELL_W = 9; // horizontal cell spacing (px)
const CELL_H = 15; // vertical cell spacing (px)
const FRAME_MS = 55; // ~18fps
const BASE_OPACITY = 0.46; // trail brightness (scaled by per-cell intensity)
const DECAY = 0.93; // trail fade per frame
const INK = "#d2d2d2"; // grey trails
const HEAD_INK = "#ffffff"; // bright commit heads
const MOUSE_CLEAR = 7; // cells: radius cleared around the cursor
const MIN_WALKERS = 20;
const MAX_WALKERS = 64;

// trail glyphs by movement direction; index 5 is a commit node
const CHARS = ["·", "─", "╲", "╱", "│", "●"];

let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let raf = 0;
let running = false;
let lastFrame = 0;
let mouseX = -9999;
let mouseY = -9999;

let cols = 0;
let rows = 0;
let intensity = new Float32Array(0);
let charIdx = new Uint8Array(0);

interface Walker {
  x: number;
  y: number;
  sinceCommit: number;
}
let walkers: Walker[] = [];

function allocGrid(): void {
  cols = Math.ceil(window.innerWidth / CELL_W) + 1;
  rows = Math.ceil(window.innerHeight / CELL_H) + 1;
  intensity = new Float32Array(cols * rows);
  charIdx = new Uint8Array(cols * rows);
  walkers = [];
  for (let i = 0; i < MIN_WALKERS; i++) spawnWalker();
}

const cellIndex = (x: number, y: number): number => y * cols + x;

function spawnWalker(): void {
  walkers.push({ x: 0, y: Math.floor(Math.random() * rows), sinceCommit: 0 });
}

function step(): void {
  for (let i = 0; i < intensity.length; i++) intensity[i] *= DECAY;

  const next: Walker[] = [];
  for (const w of walkers) {
    // mostly flow right; occasionally drift up/down (branch curve)
    const roll = Math.random();
    const dy = roll < 0.13 ? -1 : roll < 0.26 ? 1 : 0;
    w.x += 1;
    w.y = Math.max(0, Math.min(rows - 1, w.y + dy));

    if (w.x >= 0 && w.x < cols) {
      const id = cellIndex(w.x, w.y);
      intensity[id] = 1;
      charIdx[id] = dy < 0 ? 3 : dy > 0 ? 2 : 1; // ╱ ╲ ─
      w.sinceCommit += 1;
      if (w.sinceCommit >= 5 + Math.floor(Math.random() * 6)) {
        charIdx[id] = 5; // ● commit node
        w.sinceCommit = 0;
      }
    }

    // fork: spawn a branch heading the opposite way
    if (walkers.length + next.length < MAX_WALKERS && Math.random() < 0.035) {
      next.push({ x: w.x, y: w.y, sinceCommit: 0 });
    }
    if (w.x < cols) next.push(w); // else it ran off the right edge (dies)
  }

  // merge: walkers landing on the same cell collapse into one
  const seen = new Set<number>();
  walkers = [];
  for (const w of next) {
    const key = cellIndex(Math.min(w.x, cols - 1), w.y);
    if (seen.has(key)) continue;
    seen.add(key);
    walkers.push(w);
  }
  while (walkers.length < MIN_WALKERS) spawnWalker();
}

// 0 at the cursor centre, ramping back to 1 at MOUSE_CLEAR cells away.
function cursorMask(cx: number, cy: number): number {
  const d = Math.hypot(cx - mouseX / CELL_W, cy - mouseY / CELL_H);
  if (d >= MOUSE_CLEAR) return 1;
  const m = d / MOUSE_CLEAR;
  return m * m;
}

function draw(): void {
  if (!ctx) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.clearRect(0, 0, w, h);

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const id = cellIndex(x, y);
      const inten = intensity[id];
      if (inten < 0.06) continue;
      const mask = cursorMask(x, y);
      if (mask < 0.03) continue;
      const isNode = charIdx[id] === 5;
      ctx.globalAlpha = Math.min(1, inten * BASE_OPACITY) * mask * (isNode ? 1.5 : 1);
      ctx.fillStyle = INK;
      ctx.fillText(CHARS[charIdx[id]], x * CELL_W, y * CELL_H);
    }
  }

  // bright heads on top
  for (const wk of walkers) {
    if (wk.x >= cols) continue;
    const mask = cursorMask(wk.x, wk.y);
    if (mask < 0.03) continue;
    ctx.globalAlpha = 0.95 * mask;
    ctx.fillStyle = HEAD_INK;
    ctx.fillText("◆", wk.x * CELL_W, wk.y * CELL_H);
  }
  ctx.globalAlpha = 1;
}

function frame(now: number): void {
  if (!running || !ctx) return;
  raf = requestAnimationFrame(frame);
  if (now - lastFrame < FRAME_MS) return;
  lastFrame = now;
  step();
  draw();
}

function ensureCanvas(): void {
  if (canvas) return;
  canvas = document.createElement("canvas");
  canvas.id = "ascii-bg";
  document.body.insertBefore(canvas, document.body.firstChild);
  ctx = canvas.getContext("2d");
  resize();
  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", (e) => {
    mouseX = e.clientX;
    mouseY = e.clientY;
  });
}

function resize(): void {
  if (!canvas || !ctx) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  canvas.style.width = window.innerWidth + "px";
  canvas.style.height = window.innerHeight + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = `${FONT_SIZE}px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.textBaseline = "top";
  allocGrid();
}

function start(): void {
  ensureCanvas();
  if (canvas) canvas.style.display = "block";
  if (running) return;
  running = true;
  lastFrame = 0;
  raf = requestAnimationFrame(frame);
}

function stop(): void {
  running = false;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  if (canvas && ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.style.display = "none";
  }
}

/** Toggle the ASCII git-graph background on/off (call when theme changes). */
export function updateAsciiBg(active: boolean): void {
  if (active) start();
  else stop();
}
