/**
 * The boot splash's red light beams (#cth-splash canvas.rays in index.html).
 *
 * A build entry of its own, whose script tag runs before the app's (electron.vite.config.ts,
 * splashRaysEntry), so it starts drawing as soon as the page is parsed, without waiting for the
 * app's bundle to load. main.tsx also imports it (the same module, evaluated once). The page CSP
 * forbids inline scripts, which is why this is a bundled module and not an inline <script>.
 *
 * It has no imports on purpose: the chunk must stand alone (the splash capture harness loads
 * it without the app). bootSplash.ts calls stopSplashRays() when it removes the splash.
 *
 * How it draws: every soft shape (beam profiles, the horizon glow, the bottom haze, a spark)
 * is rendered ONCE into a small sprite with float math and per-pixel dither (no 8-bit banding),
 * then each frame only fills the background and draws those sprites with additive blending
 * ('lighter'), moved and scaled. That keeps a frame to a couple of dozen drawImage calls.
 * Each shape is split into layers whose resolution matches their sharpest feature (hairlines
 * at device pixels, blooms at a quarter or third of a pixel per CSS px), and no sprite is built
 * at import: buildScene() only queues them, and pump() builds them in idle slices capped at
 * SLICE_MS of wall time, the main beam's sharp layers first. Each sprite is rendered a band of
 * rows (STEP_PX pixels) per step, and a slice always runs at least one step, so a slice ends
 * within a step of SLICE_MS. Measured in the capture harness (1280x800 @2x): the longest step
 * 2.7 ms, the longest slice 5.5 ms (Stats.maxJobMs, Stats.maxSliceMs); the first steps run cold,
 * before the JIT has warmed up, and are the slowest. When the first frame's layers are in, it is
 * drawn (still at opacity 0) and the loop starts; the soft layers and the faint beams join a
 * moment later, and only then does the canvas fade in (.on). So the module adds well under a
 * millisecond before the app's own startup and never a long task.
 */

type Rgb = readonly [number, number, number];
type Sprite = HTMLCanvasElement;

/** A sprite that may not be built yet: the soft, wide layers are built just after the first
 *  frame (buildLateSprites), and a draw skips a layer whose sprite is still null. */
interface Lazy {
  s: Sprite | null;
}

/** One sprite of a beam; every layer of a beam is drawn with the same transform. */
interface Layer {
  img: Lazy;
  /** Half width of the sprite in CSS px (the drawn width is 2x this). */
  half: number;
}

/** One sprite of the foot glow, centred on the foot; hw / hh are its half size in CSS px. */
interface Patch {
  img: Lazy;
  hw: number;
  hh: number;
}

interface Beam {
  /** Drawn back to front. */
  layers: Layer[];
  /** How far the sprite runs past the foot, as a fraction of its length. */
  over: number;
  /** Foot position as a fraction of the viewport. */
  fx: number;
  fy: number;
  /** Length as a fraction of the viewport height. */
  len: number;
  /** Tilt off vertical, degrees; positive leans the top to the right. */
  tilt: number;
  alpha: number;
  sway: number;
  swayHz: number;
  phase: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
  tw: number;
}

const BG = '#1A1A1A';
/** Additive light colours, as 0..1 weights per channel. */
const WHITE: Rgb = [1, 0.96, 0.95];
// Blue kept close to green in every colour: once the tone map rolls red off near saturation, green
// and blue keep climbing, and a blue well above green turns the white-to-red mix lilac (the foot,
// the horizon). With blue at or just above green the mix stays white, pink, red.
const HOT: Rgb = [1, 0.52, 0.44];
const RED: Rgb = [1, 0.1, 0.13];
const DEEP: Rgb = [0.92, 0.03, 0.1];

const FADE_IN_MS = 600;
const SPARKS = 16;

interface Stats {
  frames: number;
  drawMs: number;
  maxMs: number;
  /** performance.now() when startSplashRays ran (ms after navigation start). */
  startedAtMs: number;
  /** Synchronous work in startSplashRays (no sprite is built there). */
  startMs: number;
  /** Total sprite build time, spread over idle slices, last build. */
  buildMs: number;
  /** The longest single slice of sprite building. */
  maxSliceMs: number;
  /** The longest single step of a sprite job (a slice runs at least one, so this bounds a slice). */
  maxJobMs: number;
  /** Each sprite job's total time over its steps, in queue order (the tone table first). */
  jobMs: number[];
  /** When the first frame with beams was drawn, ms after startSplashRays. */
  firstFrameMs: number;
}

let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let raf = 0;
let running = false;
let still = false;
let start = 0;
let last = 0;
let W = 0;
let H = 0;
let dpr = 1;
/** Everything a frame draws, built for one device pixel ratio. */
interface Scene {
  dpr: number;
  beams: Beam[];
  foot: Patch[];
  horizon: Lazy;
  haze: Lazy;
  dot: Lazy;
  mark: Lazy;
  /** Sprite jobs, the first frame's first; `firstCount` of them make the first frame. */
  jobs: Job[];
  firstCount: number;
  done: number;
}

/** The scene on screen (null until its first-frame sprites are in). */
let scene: Scene | null = null;
/** The scene whose sprites are being built: the first one, or a rebuild for a new DPR, which
 *  replaces the one on screen only once complete, so nothing blinks out meanwhile. */
let building: Scene | null = null;
let pumpId = 0;
/** Centre of the brand mark, CSS px (measured on resize). */
let markX = 0;
let markY = 0;
let sparks: Spark[] = [];
/** performance.now() at startSplashRays. */
let startedAt = 0;
/** Draw timings, kept only in a dev build or when the page URL carries ?splashStats (the
 *  capture harness), and then exposed as window.__cthSplashRays. */
const stats: Stats | null =
  import.meta.env.DEV || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('splashStats'))
    ? { frames: 0, startedAtMs: 0, drawMs: 0, maxMs: 0, startMs: 0, buildMs: 0, maxSliceMs: 0, maxJobMs: 0, jobMs: [], firstFrameMs: 0 }
    : null;

/** A unit of sprite work: one call does one step and returns true once the job is complete. */
type Job = () => boolean;
/** Sprite jobs of the scene being built (buildScene fills them, pump() runs them). */
let firstJobs: Job[] = [];
let softJobs: Job[] = [];
/** A job that builds `make()`'s sprite a band of rows per call, then publishes it into `l`. */
function job(l: Lazy, make: () => Build): Job {
  let b: Build | null = null;
  return () => {
    b ??= make();
    if (!b.step()) return false;
    l.s = b.canvas;
    return true;
  };
}
/** A sprite the first frame needs (the sharp layers: the main beam, its foot, the horizon). */
function first(make: () => Build): Lazy {
  const l: Lazy = { s: null };
  firstJobs.push(job(l, make));
  return l;
}
/** A sprite that may join a frame or two later (the soft, wide layers and the faint beams:
 *  the canvas is still early in its 600 ms fade then, so they arrive unnoticed). */
function later(make: () => Build): Lazy {
  const l: Lazy = { s: null };
  softJobs.push(job(l, make));
  return l;
}

/** Tone map: light adds up, then rolls off softly (255 * (1 - e^-v)) instead of clipping hard.
 *  Read from a table: three exp() per sprite pixel were most of the build time. A step of
 *  1/1024 is at most a quarter of an 8-bit level, well under the dither. */
const TONE_STEP = 1024;
const TONE_MAX = 8;
let toneLut: Float32Array | null = null;
function toneTable(): Float32Array {
  if (toneLut) return toneLut;
  const t = new Float32Array(TONE_MAX * TONE_STEP + 1);
  for (let k = 0; k < t.length; k++) t[k] = 255 * (1 - Math.exp(-k / TONE_STEP));
  toneLut = t;
  return t;
}

/** Render fn(x, y) (CSS px from the sprite's top-left) into an opaque sprite at sx x sy device px
 *  per CSS px. Black is "no light", which is what additive blending wants. Cost is per sprite
 *  pixel, so each layer gets only the resolution its sharpest feature needs: hairlines at device
 *  pixels, soft blooms at a fraction of a pixel per CSS px (drawImage scales them up).
 *  `dither` scales the noise: a sprite that is stretched a lot on screen stretches its noise grain
 *  with it (streaks along a beam, blotches in the haze), so those get less of it. */
/** A sprite being rendered: each step() fills about STEP_PX more pixels (whole rows) and returns
 *  true when the sprite is complete and drawn into `canvas`. */
interface Build {
  canvas: Sprite;
  step(): boolean;
}
/** Pixels per step: about a millisecond of the heavier shapes once the JIT is warm. */
const STEP_PX = 6000;

function sprite(
  wCss: number,
  hCss: number,
  sx: number,
  sy: number,
  fn: (x: number, y: number, out: number[]) => void,
  dither = 1
): Build {
  const w = Math.max(1, Math.round(wCss * sx));
  const h = Math.max(1, Math.round(hCss * sy));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) return { canvas: c, step: () => true };
  let img: ImageData | null = null;
  const acc = [0, 0, 0];
  const kx = wCss / w;
  const ky = hCss / h;
  const lut = toneTable();
  const top = lut.length - 1;
  const rowsPerStep = Math.max(1, Math.floor(STEP_PX / w));
  // xorshift32: per-pixel noise without a Math.random() call each time.
  let seed = 0x9e3779b9;
  let i = 0;
  let py = 0;
  return {
    canvas: c,
    step(): boolean {
      img ??= g.createImageData(w, h);
      const d = img.data;
      const end = Math.min(h, py + rowsPerStep);
      for (; py < end; py++) {
        const y = (py + 0.5) * ky;
        for (let px = 0; px < w; px++) {
          acc[0] = acc[1] = acc[2] = 0;
          fn((px + 0.5) * kx, y, acc);
          // Dither: up to one level of noise peak to peak (times `dither`) breaks up the steps a
          // soft red ramp would show.
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          const n = ((seed >>> 0) / 4294967296 - 0.5) * dither;
          d[i] = lut[Math.min(top, (acc[0] * TONE_STEP + 0.5) | 0)] + n;
          d[i + 1] = lut[Math.min(top, (acc[1] * TONE_STEP + 0.5) | 0)] + n;
          d[i + 2] = lut[Math.min(top, (acc[2] * TONE_STEP + 0.5) | 0)] + n;
          d[i + 3] = 255;
          i += 4;
        }
      }
      if (py < h) return false;
      g.putImageData(img, 0, 0);
      img = null;
      return true;
    }
  };
}

function add(out: number[], c: Rgb, k: number): void {
  out[0] += c[0] * k;
  out[1] += c[1] * k;
  out[2] += c[2] * k;
}

/** Math.hypot is several times slower than this in V8, and the sprite loops call it a lot. */
const hyp = (a: number, b: number): number => Math.sqrt(a * a + b * b);

/** A rounded exponential: exp(-(sqrt(r^2 + c^2) - c) / s) has the long tail of exp(-r / s) but no
 *  cusp at r = 0 (flat within about c). A cusped exp(-r / s), cut by another falloff (the beam's
 *  end, an ellipse), leaves contours with straight V-shaped edges, a faint rhombus in a bloom.
 *  The "- c" keeps the peak at 1. */
const roundExp = (r: number, s: number, c: number): number => Math.exp(-(Math.sqrt(r * r + c * c) - c) / s);

/** Window that takes a term to exactly zero at the sprite edge, so no seam shows. */
const taper = (d: number, half: number): number => {
  const u = Math.min(1, d / half);
  const t = 1 - u * u;
  return t * t;
};

/** Beam sprites share one vertical frame: BEAM_H CSS px from the top (v = 0) to the foot
 *  (v = 1) and past it by the beam's `over`; drawImage stretches it to the beam's length. */
const BEAM_H = 160;

/** The main beam, in three layers drawn with the same transform: a white-hot hairline with a
 *  hot pink sheath (device px), a tight red glow (half a px per CSS px) and a wide bloom that widens
 *  toward the foot (half a px per CSS px). */
function mainBeam(scale: number): { layers: Layer[]; over: number } {
  // The sprites run a little past the foot (OVER of their length) so the bloom can fade out
  // softly there instead of being cut by the sprite's tilted bottom edge.
  const over = 0.08;
  const vOf = (y: number): number => (y / BEAM_H) * (1 + over);
  // Past the foot the light ends within about 7 CSS px (0.008 of the length), so under the
  // horizon only the foot's round glows show. A longer tail (it was 0.022, ~20 px) made a tall,
  // narrow lobe there; added to the foot's wide, flat glow it gave a cross-shaped sum whose
  // brightest part (where red clips) closed into a rhombus with a V under the foot.
  const below = (v: number): number => (v > 1 ? Math.exp(-(((v - 1) / 0.008) ** 2)) : 1);
  const CORE = 8;
  const core = first(() => sprite(CORE * 2, BEAM_H, scale, 1, (x, y, out) => {
    const d = Math.abs(x - CORE);
    const v = vOf(y);
    const k = (0.7 + 0.3 * Math.min(1, v)) * (v > 1 ? Math.exp(-(((v - 1) / 0.004) ** 2)) : 1);
    add(out, WHITE, 3.2 * k * Math.exp(-((d / 0.75) ** 2)));
    add(out, HOT, 1.2 * k * Math.exp(-((d / 2.4) ** 2)));
  }));
  const MID = 48;
  const mid = first(() => sprite(MID * 2, BEAM_H, 0.5, 0.4, (x, y, out) => {
    const d = Math.abs(x - MID);
    const v = vOf(y);
    const vv = Math.min(1, v);
    add(out, RED, 0.7 * (0.7 + 0.3 * vv) * below(v) * roundExp(d, 5 + 4 * vv, 2) * taper(d, MID));
  }));
  const WIDE = 260;
  // One row per CSS px of the sprite frame (it is stretched about 6x along the beam), and a third
  // of the usual dither: at 0.4 rows the noise grain stretched into visible vertical streaks.
  const bloom = later(() => sprite(WIDE * 2, BEAM_H, 0.5, 1, (x, y, out) => {
    const d = Math.abs(x - WIDE);
    const v = vOf(y);
    const vv = Math.min(1, v);
    const w = taper(d, WIDE) * below(v);
    // Rounded across (see roundExp): no cusp along the beam's axis.
    add(out, DEEP, (0.13 + 0.3 * vv ** 3) * w * roundExp(d, 26 + 60 * vv * vv, 10));
    add(out, DEEP, (0.04 + 0.05 * vv ** 2) * w * roundExp(d, 130, 24));
  }, 0.35));
  return { layers: [{ img: bloom, half: WIDE }, { img: mid, half: MID }, { img: core, half: CORE }], over };
}

/** A fainter beam: no white-hot core, fades in and out along its length. A thin layer at device
 *  px and a soft one at a quarter px, both built after the first frame. */
function faintBeam(scale: number): Layer[] {
  const along = (y: number): number => Math.pow(Math.sin(Math.PI * Math.min(1, (y / BEAM_H) * 1.05)), 0.8);
  const THIN = 24;
  const thin = later(() => sprite(THIN * 2, BEAM_H, scale, 0.25, (x, y, out) => {
    const d = Math.abs(x - THIN);
    const a = along(y);
    add(out, HOT, 1.2 * a * Math.exp(-((d / 0.9) ** 2)));
    add(out, RED, 0.38 * a * Math.exp(-d / 4) * taper(d, THIN));
  }));
  const WIDE = 140;
  // Half a px per CSS px across (a quarter showed jagged contours when contrast is boosted) and a
  // third of the dither, as for the main bloom: the sprite is stretched along the beam.
  const soft = later(() => sprite(WIDE * 2, BEAM_H, 0.5, 0.25, (x, y, out) => {
    const d = Math.abs(x - WIDE);
    add(out, DEEP, 0.07 * along(y) * Math.exp(-d / 34) * taper(d, WIDE));
  }, 0.35));
  return [{ img: soft, half: WIDE }, { img: thin, half: THIN }];
}

/** Where the main beam lands: a white-hot point (device px), a hot red-pink bloom (half px) and a
 *  red glow along the horizon (a third of a px per CSS px). Each layer is centred on the foot. */
function footGlow(scale: number): Patch[] {
  const r1 = (dx: number, dy: number): number => hyp(dx / 1.8, dy);
  const cw = 20, ch = 10;
  const core = first(() => sprite(cw * 2, ch * 2, scale, scale, (x, y, out) => {
    add(out, WHITE, 1.8 * Math.exp(-((r1(x - cw, y - ch) / 3.2) ** 2)));
  }));
  // Gaussian falloffs, not exp(-r): the cusp of exp(-r) on an ellipse read as a hard four-point
  // diamond. Rounder too (x squeezed by 1.7, not 2.2): a hot, soft bloom, wider than tall.
  const mw = 100, mh = 50;
  const mid = first(() => sprite(mw * 2, mh * 2, 0.5, 0.5, (x, y, out) => {
    const dx = x - mw;
    const dy = y - mh;
    const r = hyp(dx / 1.7, dy);
    const w = taper(hyp(dx / mw, dy / mh), 1);
    add(out, HOT, (0.85 * Math.exp(-((r / 7) ** 2)) + 0.3 * Math.exp(-((r / 16) ** 2))) * w);
    add(out, RED, 0.25 * Math.exp(-((r / 26) ** 2)) * w);
  }));
  // Rounded exponentials (see roundExp), and less red than before (0.32, was 0.5): the foot's
  // layers add up past what the canvas can hold, and the smaller the area where red clips at 255,
  // the less its outline (a contour of the whole sum, with corners) shows as a shape.
  const ww = 360, wh = 110;
  const wide = later(() => sprite(ww * 2, wh * 2, 1 / 3, 1 / 3, (x, y, out) => {
    const dx = x - ww;
    const dy = y - wh;
    const w = taper(hyp(dx / ww, dy / wh), 1);
    add(out, RED, 0.32 * roundExp(hyp(dx / 3.4, dy), 16, 7) * w);
    add(out, DEEP, 0.16 * roundExp(hyp(dx / 3, dy * 1.2), 46, 16) * w);
  }));
  return [{ img: wide, hw: ww, hh: wh }, { img: mid, hw: mw, hh: mh }, { img: core, hw: cw, hh: ch }];
}

/** The horizon: a thin red line, brightest under the foot, dying out toward the edges. Drawn
 *  centred on the foot, stretched to twice the viewport width and squeezed to half its height,
 *  so it needs only dpr / 2 rows per CSS px; along x it is very smooth. */
function horizonLine(scale: number): Build {
  const hw = 1024;
  const hh = 16;
  return sprite(hw * 2, hh * 2, 0.125, scale / 2, (x, y, out) => {
    const ax = Math.abs(x - hw) / hw;
    const dy = Math.abs(y - hh);
    const k = (0.9 * Math.exp(-ax * 7) + 0.14 * Math.exp(-ax * 1.6)) * taper(ax, 1);
    add(out, RED, k * Math.exp(-((dy / 0.7) ** 2)));
    add(out, DEEP, 0.28 * k * Math.exp(-dy / 4) * taper(dy, hh));
  });
}

/** A faint red haze rising from the bottom edge, heavier on the beam's side. Stretched to the
 *  viewport; positions are fractions. */
function bottomHaze(footFx: number): Build {
  const sw = 640;
  const sh = 200;
  // Half a px per CSS px of the sprite (it is drawn about 2x larger) and less dither: at a quarter
  // px the noise showed as 4x4 blotches.
  return sprite(sw, sh, 0.5, 0.5, (x, y, out) => {
    const fx = x / sw;
    const fy = y / sh; // 0 top of the haze band, 1 bottom edge
    const base = 0.05 * Math.pow(fy, 2.2);
    const side = 0.16 * Math.exp(-(((fx - footFx) / 0.22) ** 2)) * Math.pow(fy, 1.6);
    add(out, DEEP, base + side);
  }, 0.5);
}

/** The soft red light under the brand mark (drawn here, dithered, instead of a CSS shadow,
 *  which shows rings at this size). */
function markGlow(): Build {
  const r = 150;
  return sprite(r * 2, r * 2, 0.25, 0.25, (x, y, out) => {
    const d = hyp(x - r, (y - r) * 1.15);
    add(out, DEEP, 0.2 * Math.exp(-((d / 62) ** 2)) * taper(d, r));
  });
}

/** A spark: a tiny bright point with a little halo. */
function sparkDot(scale: number): Build {
  const r = 5;
  return sprite(r * 2, r * 2, scale, scale, (x, y, out) => {
    const d = hyp(x - r, y - r);
    add(out, HOT, 1.6 * Math.exp(-((d / 0.8) ** 2)) * taper(d, r));
    add(out, RED, 0.25 * Math.exp(-d / 1.6) * taper(d, r));
  });
}

const MAIN_FX = 0.8;
const HORIZON = 0.93;

/** Lay out a scene for the current DPR and queue its sprite jobs. No sprite is built here:
 *  pump() builds them in idle slices, so the module never holds the main thread for long
 *  (the app's own startup runs in the same thread right after this module). */
function buildScene(): Scene {
  firstJobs = [];
  softJobs = [];
  // First, as a job of its own so it never shares a slice with a sprite: the tone table, and one
  // pixel put into a scratch canvas. The page's first putImageData pays a one-time setup of the
  // raster path (measured 0.4 to 10 ms, more while the app's bundle is loading); here it lands on
  // this tiny job instead of on top of the first sprite.
  firstJobs.push(() => {
    toneTable();
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d');
    if (g) g.putImageData(g.createImageData(1, 1), 0, 0);
    c.width = 0;
    return true;
  });
  const s = dpr;
  const main = mainBeam(s);
  const foot = footGlow(s);
  const horizon = first(() => horizonLine(s));
  const dot = first(() => sparkDot(s));
  const faint = faintBeam(s);
  const haze = later(() => bottomHaze(MAIN_FX + 0.02));
  const mark = later(markGlow);
  const beams: Beam[] = [
    // The main beam, right of centre, top leaning right.
    { layers: main.layers, over: main.over, fx: MAIN_FX, fy: HORIZON, len: 1.15, tilt: 8, alpha: 1, sway: 0.5, swayHz: 0.07, phase: 0 },
    // A faint companion, further right and nearly upright, so it stays a whole ray inside the
    // window (top and bottom both fade out on screen) instead of leaving at the edge.
    { layers: faint, over: 0, fx: 0.89, fy: 0.8, len: 0.72, tilt: 3, alpha: 0.45, sway: 0.7, swayHz: 0.05, phase: 2.1 },
    // A distant beam on the left, leaning the other way.
    { layers: faint, over: 0, fx: 0.1, fy: 0.86, len: 1.05, tilt: -6, alpha: 0.32, sway: 0.8, swayHz: 0.045, phase: 4.2 }
  ];
  const jobs = [...firstJobs, ...softJobs];
  const sc: Scene = { dpr: s, beams, foot, horizon, haze, dot, mark, jobs, firstCount: firstJobs.length, done: 0 };
  firstJobs = [];
  softJobs = [];
  return sc;
}

/** Wall time a slice of sprite building may take before it yields (see pump). */
const SLICE_MS = 4;

/** Run sprite jobs while the frame has idle time, at least one per slice (so a busy start still
 *  progresses), slices at most ~50 ms apart. */
function schedulePump(): void {
  if (pumpId) return;
  if (typeof requestIdleCallback === 'function') pumpId = requestIdleCallback(pump, { timeout: 50 });
  else pumpId = window.setTimeout(() => pump(), 16);
}

function cancelPump(): void {
  if (!pumpId) return;
  if (typeof cancelIdleCallback === 'function') cancelIdleCallback(pumpId);
  clearTimeout(pumpId);
  pumpId = 0;
}

function pump(deadline?: IdleDeadline): void {
  pumpId = 0;
  const sc = building;
  if (!running || !sc) return;
  const t0 = performance.now();
  let tj = t0;
  // A slice stops at SLICE_MS of wall time even when the idle deadline would allow more (an idle
  // period can be 50 ms long), and earlier when the deadline runs low.
  do {
    const k = sc.done;
    if (sc.jobs[k]()) sc.done++;
    if (!scene && sc.done === sc.firstCount) firstFrame(sc);
    const now = performance.now();
    if (stats) {
      stats.jobMs[k] = +((stats.jobMs[k] || 0) + now - tj).toFixed(2);
      if (now - tj > stats.maxJobMs) stats.maxJobMs = now - tj;
    }
    tj = now;
  } while (sc.done < sc.jobs.length && tj - t0 < SLICE_MS && (!deadline || deadline.timeRemaining() > 2));
  const ms = performance.now() - t0;
  if (stats) {
    stats.buildMs += ms;
    if (ms > stats.maxSliceMs) stats.maxSliceMs = ms;
  }
  if (sc.done < sc.jobs.length) {
    schedulePump();
    return;
  }
  // Complete: a rebuild for a new DPR takes over the screen now.
  scene = sc;
  building = null;
  // A still page has no loop to pick up the late layers.
  if (still) draw(0);
  fadeIn();
}

/** The first frame's sprites are in: draw it and start the fade (and the loop). */
function firstFrame(sc: Scene): void {
  scene = sc;
  if (!canvas) return;
  measureMark();
  if (!still) {
    const mf = footOf(sc.beams[0], 0);
    sparks = Array.from({ length: SPARKS }, () => {
      const sp = {} as Spark;
      spawn(sp, mf, true);
      return sp;
    });
    start = performance.now();
  }
  draw(0);
  if (stats) stats.firstFrameMs = performance.now() - startedAt;
  // The canvas stays at opacity 0 (index.html) until fadeIn(), once the soft layers are in too.
  if (!still && !document.hidden && !raf) raf = requestAnimationFrame(frame);
}

/** Start the canvas's 600 ms fade-in (.on). Called when the whole scene is built, a frame or
 *  two (~30 ms) after the first frame: fading in on the first frame alone showed the white core
 *  nearly bare, a grey line, before its red bloom joined. Frames were already drawn at opacity
 *  0, so that style is committed before the class lands and the transition runs. */
function fadeIn(): void {
  if (canvas && !canvas.classList.contains('on')) canvas.classList.add('on');
}

function resize(): void {
  if (!canvas) return;
  const nd = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  // The canvas covers the fixed, full-window splash, so the viewport is its size. Reading the
  // viewport (not the canvas rect) keeps the call at import from forcing a layout.
  W = Math.max(1, window.innerWidth);
  H = Math.max(1, window.innerHeight);
  dpr = nd;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  // The mark's position needs layout: measured once the first frame is due (firstFrame), and
  // here only on later resizes.
  if (scene) measureMark();
  // A new DPR (the window moved to another display) needs sprites at the new resolution.
  const target = building ?? scene;
  if (!target || target.dpr !== dpr) {
    cancelPump();
    building = buildScene();
    schedulePump();
  }
  if (still && scene) draw(0);
}

function measureMark(): void {
  // Layout offsets, not getBoundingClientRect: they ignore the entrance transform, so the
  // glow sits where the mark settles. The canvas covers #cth-splash from its origin.
  const ct = canvas?.parentElement?.querySelector<HTMLElement>('.ct');
  const mk = ct?.querySelector<HTMLElement>('.mk');
  if (ct && mk && mk.offsetWidth) {
    markX = ct.offsetLeft + mk.offsetLeft + mk.offsetWidth / 2;
    markY = ct.offsetTop + mk.offsetTop + mk.offsetHeight / 2 + 6;
  } else {
    markX = W / 2;
    markY = H / 2 - 40;
  }
}

function footOf(b: Beam, t: number): { x: number; y: number; a: number } {
  const sway = b.sway * Math.sin(t * Math.PI * 2 * b.swayHz + b.phase);
  return {
    x: b.fx * W + sway * 9,
    y: b.fy * H,
    a: ((b.tilt + sway) * Math.PI) / 180
  };
}

function spawn(s: Spark, foot: { x: number; y: number }, fresh: boolean): void {
  s.x = foot.x + (Math.random() - 0.5) * 120;
  s.y = foot.y - Math.random() * 12;
  s.vx = (Math.random() - 0.5) * 8;
  s.vy = -(10 + Math.random() * 26);
  s.life = 2.6 + Math.random() * 3;
  s.age = fresh ? Math.random() * s.life : 0;
  s.size = 0.7 + Math.random() * 0.9;
  s.tw = Math.random() * 6.28;
}

function draw(t: number): void {
  const g = ctx;
  const sc = scene;
  if (!g || !sc) return;
  const { beams, foot, horizon, haze, dot, mark } = sc;
  const t0 = stats ? performance.now() : 0;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.globalCompositeOperation = 'source-over';
  g.globalAlpha = 1;
  g.fillStyle = BG;
  g.fillRect(0, 0, W, H);
  g.globalCompositeOperation = 'lighter';

  const main = beams[0];
  const mf = footOf(main, t);
  // Gentle pulse: two slow, incommensurate waves so it never reads as a loop.
  const pulse = still ? 1 : 0.93 + 0.05 * Math.sin(t * 1.3) + 0.02 * Math.sin(t * 3.7 + 1);

  if (mark.s) {
    g.globalAlpha = 1;
    g.drawImage(mark.s, markX - 150, markY - 150, 300, 300);
  }

  if (haze.s) {
    g.globalAlpha = 0.9 + 0.1 * pulse;
    g.drawImage(haze.s, 0, H * 0.6, W, H * 0.4);
  }

  for (let i = beams.length - 1; i >= 0; i--) {
    const b = beams[i];
    const f = i === 0 ? mf : footOf(b, t);
    const len = b.len * H;
    g.save();
    g.translate(f.x, f.y);
    g.rotate(f.a);
    g.globalAlpha = b.alpha * (i === 0 ? pulse : 1);
    for (const l of b.layers) if (l.img.s) g.drawImage(l.img.s, -l.half, -len, l.half * 2, len * (1 + b.over));
    g.restore();
  }

  if (horizon.s) {
    g.globalAlpha = 0.85 + 0.15 * pulse;
    g.drawImage(horizon.s, mf.x - W, mf.y - 8, W * 2, 16);
  }
  g.globalAlpha = pulse;
  for (const p of foot) if (p.img.s) g.drawImage(p.img.s, mf.x - p.hw, mf.y - p.hh, p.hw * 2, p.hh * 2);

  if (!still && dot.s) {
    const dt = Math.min(0.05, t - last);
    for (const s of sparks) {
      s.age += dt;
      if (s.age >= s.life) spawn(s, mf, false);
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      const k = s.age / s.life;
      const a = Math.sin(Math.PI * k) * (0.6 + 0.4 * Math.sin(t * 5 + s.tw));
      if (a <= 0.01) continue;
      g.globalAlpha = a;
      const r = 5 * s.size;
      g.drawImage(dot.s, s.x - r, s.y - r, r * 2, r * 2);
    }
  }
  last = t;
  g.globalAlpha = 1;
  g.globalCompositeOperation = 'source-over';

  if (!stats) return;
  const ms = performance.now() - t0;
  stats.frames++;
  stats.drawMs += ms;
  if (ms > stats.maxMs) stats.maxMs = ms;
}

function frame(now: number): void {
  raf = 0;
  if (!running || !canvas) return;
  // The splash left the page some other way: stop and let go of the canvas.
  if (!canvas.isConnected) {
    stopSplashRays();
    return;
  }
  draw((now - start) / 1000);
  raf = requestAnimationFrame(frame);
}

function onVisibility(): void {
  if (!running || still) return;
  if (document.hidden) {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  } else if (!raf && scene) {
    raf = requestAnimationFrame(frame);
  }
}

/** Start drawing into #cth-splash canvas.rays. Safe to call more than once. */
export function startSplashRays(doc: Document = document): void {
  if (running) return;
  const c = doc.querySelector<HTMLCanvasElement>('#cth-splash canvas.rays');
  if (!c) return;
  const g = c.getContext('2d', { alpha: false });
  if (!g) return;
  canvas = c;
  ctx = g;
  running = true;
  still = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  startedAt = start = performance.now();
  last = 0;
  // Sizes the canvas and queues the sprites; the first frame and the fade come from pump().
  resize();
  window.addEventListener('resize', resize);
  doc.addEventListener('visibilitychange', onVisibility);
  if (stats) {
    stats.startedAtMs = startedAt;
    stats.startMs = performance.now() - startedAt;
    (window as unknown as { __cthSplashRays?: Stats }).__cthSplashRays = stats;
  }
}

/** Stop the loop and release the canvas and sprites. bootSplash.ts calls this when the splash
 *  leaves the page. */
export function stopSplashRays(): void {
  if (!running) return;
  running = false;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  window.removeEventListener('resize', resize);
  document.removeEventListener('visibilitychange', onVisibility);
  if (canvas) {
    // Zero size frees the backing store at once, even if something still holds the element.
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }
  canvas = null;
  ctx = null;
  cancelPump();
  scene = null;
  building = null;
  sparks = [];
}

/** How long the fade-in takes (index.html transitions canvas.rays.on's opacity over this). */
export const SPLASH_RAYS_FADE_IN_MS = FADE_IN_MS;

if (typeof document !== 'undefined') startSplashRays();
