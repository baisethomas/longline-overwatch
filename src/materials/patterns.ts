/**
 * ============================================================================
 * PROCEDURAL PATTERN PRIMITIVES
 * ============================================================================
 *
 * Reusable, allocation-free building blocks for the texture bakery. Everything
 * here is a pure function of a texture coordinate plus a shared noise bank.
 *
 * CONVENTIONS (these are load-bearing — every recipe depends on them)
 *
 *   u, v are texture coordinates in [0, 1). They wrap: `f(u + 1, v) === f(u, v)`
 *   for every function in this file, which is what makes the baked maps tile.
 *
 *   v = 0 is the BOTTOM of the texture and v = 1 is the TOP, matching the
 *   three.js UV convention. GRAVITY THEREFORE POINTS TOWARD v = 0. Rust bleeds,
 *   salt bloom, water staining and splash-back all accumulate at LOW v and
 *   streak DOWNWARD (toward decreasing v). This is the single rule that makes
 *   the whole set of materials read as one weathered installation rather than
 *   as forty unrelated noise fields.
 *
 *   Height fields are 0..1 with 1 = proud of the surface.
 *   Masks are 0..1 with 1 = "the effect is fully present here".
 *   Colours are authored in DISPLAY sRGB (what a colour picker would show).
 *
 * PERFORMANCE
 *   Direct evaluation of tileableFbm2 per texel is far too slow — it costs four
 *   fbm evaluations, each of which is 4-6 hashed lattice lookups. Instead every
 *   recipe samples a small bank of pre-baked *tileable* noise fields with a
 *   wrapped bilinear fetch. Sampling the bank at an INTEGER frequency multiple
 *   keeps the result exactly tileable while costing four array reads.
 *
 *   Nothing in this file allocates. Functions that need to return more than one
 *   scalar write into a module-scope scratch object; those are documented as
 *   non-reentrant, which is fine because the bakery is single-threaded and
 *   consumes the result immediately.
 */
import { clamp01, smoothstep } from '../core/units';
import { hash2, tileableFbm2 } from '../core/rng';

// ---------------------------------------------------------------------------
// Noise bank
// ---------------------------------------------------------------------------

export type NoiseField = Float32Array;

const wrapIndex = (i: number, n: number): number => {
  const m = i % n;
  return m < 0 ? m + n : m;
};

/** Wrapped bilinear fetch. `u`/`v` are in tile units; the field repeats at 1.0. */
export const sampleTiled = (
  field: NoiseField,
  size: number,
  u: number,
  v: number,
): number => {
  const x = u * size;
  const y = v * size;
  const xf = Math.floor(x);
  const yf = Math.floor(y);
  const tx = x - xf;
  const ty = y - yf;
  const x0 = wrapIndex(xf, size);
  const y0 = wrapIndex(yf, size);
  const x1 = x0 + 1 === size ? 0 : x0 + 1;
  const y1 = y0 + 1 === size ? 0 : y0 + 1;
  const r0 = y0 * size;
  const r1 = y1 * size;
  const a = field[r0 + x0];
  const b = field[r0 + x1];
  const c = field[r1 + x0];
  const d = field[r1 + x1];
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
};

/**
 * Cellular noise that tiles exactly over `period` cells. Feature-point offsets
 * are hashed from WRAPPED cell indices while distances use the unwrapped cell
 * centre, so the field repeats without a visible seam.
 * Returns F1 (distance to nearest feature) or, with `edge`, F2 − F1.
 */
export const tileableWorley2 = (
  x: number,
  y: number,
  period: number,
  seed: number,
  edge = false,
): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let f1 = 8;
  let f2 = 8;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox;
      const cy = yi + oy;
      const wx = wrapIndex(cx, period);
      const wy = wrapIndex(cy, period);
      const px = cx + hash2(wx, wy, seed);
      const py = cy + hash2(wx, wy, seed + 977);
      const dx = px - x;
      const dy = py - y;
      const d = dx * dx + dy * dy;
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return edge
    ? Math.min(1, Math.sqrt(f2) - Math.sqrt(f1))
    : Math.min(1, Math.sqrt(f1));
};

/**
 * A shared set of pre-baked tileable noise fields. Built once per library and
 * sampled thousands of times per texture. Every field wraps at 1.0.
 */
export interface NoiseBank {
  readonly size: number;
  /** Very large soft patches — macro colour variation, damp areas, shade. */
  readonly blotch: NoiseField;
  /** General mid-frequency grunge. The workhorse. */
  readonly grain: NoiseField;
  /** High-frequency detail — pitting, weave irregularity, aggregate. */
  readonly fine: NoiseField;
  /** Ridged / creased — streaks, veins, fibre, strata. */
  readonly ridge: NoiseField;
  /** Worley F1 — pebbles, aggregate domes, galvanised spangle. */
  readonly cell: NoiseField;
  /** Worley F2−F1 — cracks, crazing, dried mud, paint flake borders. */
  readonly crack: NoiseField;
  /** Near-white speckle — dust motes, sand grain, sensor-fine detail. */
  readonly speckle: NoiseField;
}

const fillField = (size: number, fn: (u: number, v: number) => number): NoiseField => {
  const out = new Float32Array(size * size);
  const inv = 1 / size;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) * inv;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      out[row + x] = fn((x + 0.5) * inv, v);
    }
  }
  return out;
};

/**
 * Build the shared noise bank. `size` should stay small (192–256): these fields
 * are always sampled at a frequency multiple, so their own resolution only
 * limits the very lowest-frequency layer.
 */
export const createNoiseBank = (seed: number, size = 256): NoiseBank => {
  const P_BLOTCH = 3;
  const P_GRAIN = 8;
  const P_FINE = 16;
  const P_RIDGE = 6;

  const blotch = fillField(size, (u, v) =>
    tileableFbm2(u * P_BLOTCH, v * P_BLOTCH, P_BLOTCH, {
      octaves: 3,
      gain: 0.55,
      seed: seed + 11,
    }),
  );
  const grain = fillField(size, (u, v) =>
    tileableFbm2(u * P_GRAIN, v * P_GRAIN, P_GRAIN, {
      octaves: 4,
      gain: 0.5,
      seed: seed + 202,
    }),
  );
  const fine = fillField(size, (u, v) =>
    tileableFbm2(u * P_FINE, v * P_FINE, P_FINE, {
      octaves: 3,
      gain: 0.58,
      seed: seed + 3037,
    }),
  );
  const ridge = fillField(size, (u, v) => {
    const n = tileableFbm2(u * P_RIDGE, v * P_RIDGE, P_RIDGE, {
      octaves: 4,
      gain: 0.52,
      seed: seed + 40409,
    });
    // Ridge transform: creases where the fbm crosses its midpoint.
    const r = 1 - Math.abs(n * 2 - 1);
    return r * r;
  });
  const cell = fillField(size, (u, v) => tileableWorley2(u * 11, v * 11, 11, seed + 5051));
  const crack = fillField(size, (u, v) =>
    tileableWorley2(u * 13, v * 13, 13, seed + 60607, true),
  );
  const speckle = fillField(size, (u, v) =>
    tileableFbm2(u * 48, v * 48, 48, { octaves: 2, gain: 0.5, seed: seed + 70709 }),
  );

  return { size, blotch, grain, fine, ridge, cell, crack, speckle };
};

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const rgb = (r: number, g: number, b: number): Rgb => ({ r, g, b });

export const setRgb = (out: Rgb, r: number, g: number, b: number): Rgb => {
  out.r = r;
  out.g = g;
  out.b = b;
  return out;
};

export const copyRgb = (out: Rgb, src: Rgb): Rgb => setRgb(out, src.r, src.g, src.b);

/** out = lerp(out, target, t) */
export const mixRgb = (out: Rgb, target: Rgb, t: number): Rgb => {
  out.r += (target.r - out.r) * t;
  out.g += (target.g - out.g) * t;
  out.b += (target.b - out.b) * t;
  return out;
};

export const scaleRgb = (out: Rgb, s: number): Rgb => {
  out.r *= s;
  out.g *= s;
  out.b *= s;
  return out;
};

/** Push a colour toward / away from its own luminance. `s` < 1 desaturates. */
export const saturateRgb = (out: Rgb, s: number): Rgb => {
  const l = out.r * 0.2126 + out.g * 0.7152 + out.b * 0.0722;
  out.r = l + (out.r - l) * s;
  out.g = l + (out.g - l) * s;
  out.b = l + (out.b - l) * s;
  return out;
};

export const clampRgb = (out: Rgb): Rgb => {
  out.r = clamp01(out.r);
  out.g = clamp01(out.g);
  out.b = clamp01(out.b);
  return out;
};

// ---------------------------------------------------------------------------
// Coherent ageing palette
//
// Every exterior recipe pulls its weathering colours from HERE and nowhere
// else. That shared vocabulary — one dust, one bleach, one rust, one salt — is
// what stops the set reading as forty independently-invented materials.
// ---------------------------------------------------------------------------

export const AGEING = {
  /** Fine ochre dust that settles on everything outdoors. */
  dust: rgb(0.78, 0.69, 0.53),
  /** Heavier sand that drifts against vertical faces and into corners. */
  sand: rgb(0.83, 0.72, 0.51),
  /** UV-bleached highlight — chalky, desaturated, slightly warm. */
  bleach: rgb(0.9, 0.87, 0.79),
  /** Cool, dark, dust-free interior shadow tint. */
  interior: rgb(0.3, 0.33, 0.38),
  /** Efflorescence / salt bloom on cementitious surfaces. */
  salt: rgb(0.93, 0.92, 0.88),
  /** Fresh oxide, as it first bleeds from a fixing. */
  rustFresh: rgb(0.55, 0.24, 0.08),
  /** Old, dark, scaling rust. */
  rustDeep: rgb(0.31, 0.14, 0.07),
  /** Red-oxide primer under chipped equipment paint. */
  primer: rgb(0.46, 0.21, 0.15),
  /** Bare steel revealed under primer. */
  bareSteel: rgb(0.45, 0.44, 0.43),
  /** Grime that collects where water runs and hands touch. */
  grime: rgb(0.17, 0.15, 0.12),
  /** Chalky white oxide on galvanising and aged plastic. */
  chalk: rgb(0.82, 0.82, 0.8),
} as const;

/**
 * The prevailing wind blows toward bearing 118° (see WIND.baseDirection), i.e.
 * roughly south-east. In texture space we take that as drifting to the RIGHT,
 * so sand piles on the +u side of obstructions and streaks lean that way.
 */
export const DRIFT_U = 1;

/**
 * The sun sits low to the west-north-west, so the bleached faces are the ones
 * whose textures are authored "sunward". Recipes lift value toward the top of
 * the texture (v -> 1) because the top of a wall catches more sky and more
 * direct sun than its shaded, splash-stained base.
 */
export const sunBleachAmount = (v: number, strength: number): number =>
  strength * smoothstep(0.15, 0.95, v);

/** Apply the shared dust film. `amount` 0..1. */
export const applyDust = (out: Rgb, amount: number): Rgb => {
  mixRgb(out, AGEING.dust, clamp01(amount) * 0.8);
  return out;
};

/** Apply UV bleaching: lifts value and pulls saturation out. */
export const applySunBleach = (out: Rgb, amount: number): Rgb => {
  const a = clamp01(amount);
  saturateRgb(out, 1 - a * 0.55);
  mixRgb(out, AGEING.bleach, a * 0.42);
  return out;
};

/** Cool and darken an interior surface, and strip most of the dust. */
export const applyInteriorShift = (out: Rgb, amount: number): Rgb => {
  const a = clamp01(amount);
  mixRgb(out, AGEING.interior, a * 0.28);
  scaleRgb(out, 1 - a * 0.16);
  return out;
};

// ---------------------------------------------------------------------------
// Generic shaping helpers
// ---------------------------------------------------------------------------

/** Shortest wrapped difference between two coordinates on a unit torus axis. */
export const wrapDelta = (a: number, b: number): number => {
  let d = a - b;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
};

/** A soft-edged groove of half-width `hw` centred on the nearest multiple of 1/n. */
export const stripeGroove = (t: number, n: number, hw: number, soft: number): number => {
  const s = t * n;
  const d = Math.abs(s - Math.round(s)) / n;
  return 1 - smoothstep(hw, hw + soft, d);
};

/** Radial falloff used by decals. 1 at the centre, 0 beyond `radius`. */
export const radialFalloff = (
  u: number,
  v: number,
  cu: number,
  cv: number,
  radius: number,
  soft: number,
): number => {
  const d = Math.hypot(u - cu, v - cv);
  return 1 - smoothstep(radius - soft, radius, d);
};

// ---------------------------------------------------------------------------
// Concrete
// ---------------------------------------------------------------------------

/**
 * Horizontal shutter-board seams. Poured concrete records the timber it was
 * cast against: a fine line of grout leakage every board width, with the board
 * above slightly proud of the one below.
 * Returns a height DELTA in roughly [-1, 0.35].
 */
export const formBoardSeams = (v: number, boards: number, sharpness: number): number => {
  const s = v * boards;
  const f = s - Math.floor(s);
  // Groove exactly at the joint, plus a slight lip on the underside of the board.
  const groove = 1 - smoothstep(0, 0.045 * sharpness, Math.min(f, 1 - f));
  const lip = smoothstep(0.02, 0.11, f) * (1 - smoothstep(0.11, 0.3, f));
  return -groove * 0.85 + lip * 0.18;
};

/** Vertical joints between shutter panels — wider, with a grout bleed. */
export const formPanelJoints = (u: number, panels: number, width: number): number => {
  const s = u * panels;
  const f = Math.abs(s - Math.round(s)) / panels;
  return 1 - smoothstep(width, width * 2.4, f);
};

/**
 * Recessed form-tie holes, later dry-packed and now bleeding rust. Returns the
 * recess depth 0..1 (1 = deepest, at the hole centre).
 */
export const tieHoles = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  radius: number,
): number => {
  const cu = (Math.floor(u * cols) + 0.5) / cols;
  const cv = (Math.floor(v * rows) + 0.5) / rows;
  const d = Math.hypot(wrapDelta(u, cu), wrapDelta(v, cv));
  return 1 - smoothstep(radius * 0.55, radius, d);
};

/**
 * Efflorescence. Lime leaches out with water and dries as a pale, matte bloom.
 * It concentrates where water sits or runs: the base of a wall, under seams,
 * and in vertical streaks below any horizontal ledge.
 */
export const saltBloom = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  strength: number,
): number => {
  // Vertically smeared noise reads as a run-mark rather than a blob.
  const smear = sampleTiled(bank.grain, bank.size, u * scale, v * scale * 0.16);
  const patch = sampleTiled(bank.blotch, bank.size, u * scale * 0.5, v * scale * 0.5);
  const base = 1 - smoothstep(0.02, 0.42, v); // rising damp at the wall foot
  const run = smoothstep(0.42, 0.86, smear) * smoothstep(0.3, 0.75, patch);
  return clamp01((base * 0.85 + run * 0.7) * strength);
};

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

/**
 * Rust bleed running DOWNWARD from a regular grid of fixings (bolts, ties,
 * screws, fence-post fasteners). O(1) per texel: only the two grid rows above
 * the sample can contribute.
 *
 * `spread` is the half-width of the streak in u, `length` its decay length in v.
 */
export const gridRustBleed = (
  bank: NoiseBank,
  u: number,
  v: number,
  cols: number,
  rows: number,
  spread: number,
  length: number,
  seed: number,
): number => {
  // Wander the streak sideways a little so it is not a ruled line.
  const wobble = (sampleTiled(bank.grain, bank.size, u * 6 + seed * 0.13, v * 1.6) - 0.5) * spread * 1.6;
  const ci = Math.floor(u * cols);
  const cu = (ci + 0.5) / cols;
  const du = wrapDelta(u + wobble, cu);
  const lateral = 1 - smoothstep(spread * 0.35, spread, Math.abs(du));
  if (lateral <= 0) return 0;

  let best = 0;
  const rowV = v * rows;
  for (let k = 0; k <= 1; k++) {
    const ri = Math.ceil(rowV - 0.5) + k;
    let sv = (ri + 0.5) / rows;
    if (sv < v) sv += 1; // wrap around the top of the tile
    const dv = sv - v;
    if (dv < 0 || dv > length * 3) continue;
    const decay = Math.exp(-dv / length);
    if (decay > best) best = decay;
  }
  if (best <= 0) return 0;

  const mottle = 0.55 + 0.45 * sampleTiled(bank.fine, bank.size, u * 9, v * 4);
  return clamp01(lateral * best * mottle);
};

/**
 * Rust creeping upward from the base of a panel and inward from its edges,
 * where water sits and the coating was thinnest.
 */
export const edgeRust = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  reach: number,
): number => {
  const n = sampleTiled(bank.grain, bank.size, u * scale, v * scale);
  const fromBase = 1 - smoothstep(0, reach, v);
  const ragged = 0.35 + 0.9 * n;
  return clamp01(fromBase * ragged);
};

// ---------------------------------------------------------------------------
// Paint
// ---------------------------------------------------------------------------

/**
 * Paint failure, returned as a continuous EROSION depth 0..1:
 *   0.00–0.35  intact but chalking topcoat
 *   0.35–0.65  topcoat gone, primer showing
 *   0.65–1.00  primer gone, substrate exposed
 * Paint chalks long before it flakes, so the low band is always the widest.
 */
export const paintErosion = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  coverage: number,
): number => {
  const cells = sampleTiled(bank.cell, bank.size, u * scale, v * scale);
  const borders = sampleTiled(bank.crack, bank.size, u * scale * 1.3, v * scale * 1.3);
  const macro = sampleTiled(bank.blotch, bank.size, u * scale * 0.35, v * scale * 0.35);
  const fine = sampleTiled(bank.fine, bank.size, u * scale * 2.2, v * scale * 2.2);
  // Flakes lift at the cell borders first, then the whole flake departs.
  const flake = (1 - smoothstep(0.05, 0.36, borders)) * smoothstep(0.28, 0.72, cells);
  const bias = coverage * (0.45 + macro * 1.15) + (fine - 0.5) * 0.18;
  return clamp01(flake * 0.55 + bias);
};

/** Long, shallow scuffs and drag marks. Stretched ridge noise, thresholded. */
export const scratchMask = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  stretch: number,
  density: number,
): number => {
  const a = sampleTiled(bank.ridge, bank.size, u * scale, v * scale * stretch);
  const b = sampleTiled(bank.ridge, bank.size, u * scale * 0.7 + 0.37, v * scale * stretch * 1.7 + 0.11);
  const m = Math.max(a, b * 0.8);
  return smoothstep(1 - density * 0.55, 1 - density * 0.12, m);
};

// ---------------------------------------------------------------------------
// Dust, sand and grime
// ---------------------------------------------------------------------------

/**
 * Dust accumulation. `upFacing` is how much of this texture faces the sky
 * (1 for a roof or a horizontal ledge, 0 for a soffit); `shelter` is how much
 * rain is kept off it, which lets the dust survive. Both come from the recipe,
 * not from the geometry — each map is authored for the orientation it is used
 * at, which is why roofConcrete and concreteWall are different tints of one
 * shared bake rather than one material used everywhere.
 */
export const dustAccumulation = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  upFacing: number,
  shelter: number,
): number => {
  const n = sampleTiled(bank.grain, bank.size, u * scale, v * scale);
  const fine = sampleTiled(bank.speckle, bank.size, u * scale * 3, v * scale * 3);
  const ledge = 1 - smoothstep(0, 0.28, v); // dust also survives at the wall foot
  const base = upFacing * (0.45 + n * 0.75) + (1 - upFacing) * ledge * 0.6;
  return clamp01(base * (0.55 + shelter * 0.65) * (0.8 + fine * 0.4));
};

/**
 * Wind-blown sand piled against the foot of a vertical face, with a wavy,
 * feathered top edge and a lean in the prevailing wind direction.
 */
export const sandDrift = (
  bank: NoiseBank,
  u: number,
  v: number,
  height: number,
  scale: number,
): number => {
  const wave = sampleTiled(bank.grain, bank.size, u * scale, 0.31) - 0.5;
  const lean = DRIFT_U * 0.06 * Math.sin(u * Math.PI * 2);
  const top = height * (1 + wave * 0.85) + lean;
  return 1 - smoothstep(top * 0.55, top, v);
};

/** Wind ripples on open sand: a warped, asymmetric sawtooth. */
export const sandRipples = (
  bank: NoiseBank,
  u: number,
  v: number,
  ripples: number,
  warp: number,
): number => {
  const w = (sampleTiled(bank.grain, bank.size, u * 2, v * 2) - 0.5) * warp;
  const t = (v + w) * ripples;
  const f = t - Math.floor(t);
  // Sharper on the lee face than the windward face.
  return f < 0.62 ? smoothstep(0, 0.62, f) : 1 - smoothstep(0.62, 1, f);
};

/** Dried, cracked earth. Sharp polygonal fissures from the Worley edge field. */
export const crackedEarth = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  sharpness: number,
): number => {
  const e = sampleTiled(bank.crack, bank.size, u * scale, v * scale);
  return 1 - smoothstep(0, 0.09 * sharpness, e);
};

/** Loose gravel: domed pebbles from the Worley F1 field. Returns a height. */
export const gravelScatter = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
): number => {
  const c = sampleTiled(bank.cell, bank.size, u * scale, v * scale);
  const dome = 1 - c;
  return dome * dome;
};

// ---------------------------------------------------------------------------
// Masonry
// ---------------------------------------------------------------------------

export interface BondCell {
  /** Integer column / row of the block this texel belongs to. */
  col: number;
  row: number;
  /** Position within the block, 0..1. */
  fu: number;
  fv: number;
}

const bondScratch: BondCell = { col: 0, row: 0, fu: 0, fv: 0 };

/**
 * Running-bond masonry cell lookup. Alternate courses are offset by half a
 * block. NOT REENTRANT — the returned object is module-scope scratch; read the
 * fields you need before calling again.
 */
export const bondCell = (u: number, v: number, cols: number, rows: number): BondCell => {
  const sv = v * rows;
  const row = Math.floor(sv);
  const offset = (row & 1) === 1 ? 0.5 : 0;
  const su = (u + offset / cols) * cols;
  const col = Math.floor(su);
  bondScratch.col = wrapIndex(col, cols);
  bondScratch.row = wrapIndex(row, rows);
  bondScratch.fu = su - col;
  bondScratch.fv = sv - row;
  return bondScratch;
};

/** Recessed mortar joint mask for a running-bond wall, 1 inside the joint. */
export const bondJoint = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  jointU: number,
  jointV: number,
): number => {
  const c = bondCell(u, v, cols, rows);
  const du = Math.min(c.fu, 1 - c.fu);
  const dv = Math.min(c.fv, 1 - c.fv);
  const inU = 1 - smoothstep(jointU * 0.4, jointU, du);
  const inV = 1 - smoothstep(jointV * 0.4, jointV, dv);
  return Math.max(inU, inV);
};

/** Per-block deterministic value in [0,1) for tonal variation. */
export const bondTone = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  seed: number,
): number => {
  const c = bondCell(u, v, cols, rows);
  return hash2(c.col, c.row, seed);
};

// ---------------------------------------------------------------------------
// Metal
// ---------------------------------------------------------------------------

/**
 * Corrugated sheet profile. A sinusoid with flattened crests, which is what a
 * roll-formed sheet actually looks like in section.
 */
export const corrugationProfile = (u: number, ribs: number): number => {
  const s = Math.sin(u * ribs * Math.PI * 2);
  const flat = Math.sign(s) * Math.pow(Math.abs(s), 0.62);
  return flat * 0.5 + 0.5;
};

/** A weld bead: a raised ripple running horizontally at `atV`. */
export const weldBead = (
  bank: NoiseBank,
  u: number,
  v: number,
  atV: number,
  halfWidth: number,
  seed: number,
): number => {
  const d = Math.abs(wrapDelta(v, atV));
  if (d > halfWidth * 1.6) return 0;
  const body = 1 - smoothstep(halfWidth * 0.55, halfWidth, d);
  const ripple = 0.55 + 0.45 * Math.sin(u * 78 + seed);
  const rough = sampleTiled(bank.fine, bank.size, u * 22, v * 22);
  return clamp01(body * (0.6 + ripple * 0.3 + rough * 0.25));
};

/**
 * Brushed / rolled metal anisotropy: fine directional streaks. `stretch` < 1
 * elongates them horizontally.
 */
export const brushedMetal = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  stretch: number,
): number => {
  const a = sampleTiled(bank.fine, bank.size, u * scale, v * scale * stretch);
  const b = sampleTiled(bank.speckle, bank.size, u * scale * 2.3, v * scale * stretch * 0.6);
  return clamp01(a * 0.65 + b * 0.45);
};

/** Domed rivet / bolt heads on a regular grid. Returns height 0..1. */
export const rivetGrid = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  radius: number,
): number => {
  const cu = (Math.floor(u * cols) + 0.5) / cols;
  const cv = (Math.floor(v * rows) + 0.5) / rows;
  const d = Math.hypot(wrapDelta(u, cu), wrapDelta(v, cv)) / radius;
  if (d >= 1) return 0;
  return Math.sqrt(1 - d * d) * (1 - smoothstep(0.86, 1, d));
};

/**
 * Galvanised spangle: the crystalline zinc pattern, each facet catching light
 * slightly differently. Returns a per-facet tone in [0,1).
 */
export const spangleFacets = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
): number => {
  const c = sampleTiled(bank.cell, bank.size, u * scale, v * scale);
  const e = sampleTiled(bank.crack, bank.size, u * scale, v * scale);
  return clamp01(0.35 + c * 0.5 + (1 - smoothstep(0, 0.08, e)) * 0.3);
};

/**
 * Chain-link diamond mesh coverage, 1 where wire is present. Tiles in both
 * axes; `wire` is the wire half-thickness as a fraction of the cell.
 */
export const diamondMesh = (
  u: number,
  v: number,
  cells: number,
  wire: number,
): number => {
  const su = u * cells;
  const sv = v * cells;
  const a = su + sv;
  const b = su - sv;
  const da = Math.abs(a - Math.round(a));
  const db = Math.abs(b - Math.round(b));
  const wa = 1 - smoothstep(wire * 0.55, wire, da);
  const wb = 1 - smoothstep(wire * 0.55, wire, db);
  return Math.max(wa, wb);
};

/**
 * Razor tape: a central core strand with stamped barbs at regular intervals.
 * Tiles along u. Returns coverage 0..1.
 */
export const razorTape = (u: number, v: number, barbs: number, coreWidth: number): number => {
  const core = 1 - smoothstep(coreWidth * 0.6, coreWidth, Math.abs(v - 0.5));
  const s = u * barbs;
  const f = s - Math.floor(s);
  const inBarb = f < 0.42 ? 1 : 0;
  const spanV = Math.abs(v - 0.5);
  const taper = 1 - smoothstep(0.06, 0.34, spanV);
  const blade = inBarb * taper * (1 - smoothstep(0.3, 0.42, f));
  return clamp01(Math.max(core, blade));
};

// ---------------------------------------------------------------------------
// Soft goods
// ---------------------------------------------------------------------------

/**
 * A plain-weave fabric height field. Warp and weft alternate over and under,
 * which is what makes canvas read as woven rather than as noise.
 */
export const wovenCanvas = (u: number, v: number, threads: number): number => {
  const su = u * threads;
  const sv = v * threads;
  const iu = Math.floor(su);
  const iv = Math.floor(sv);
  const fu = su - iu;
  const fv = sv - iv;
  const warpOver = ((iu + iv) & 1) === 0;
  const warp = Math.sin(fu * Math.PI);
  const weft = Math.sin(fv * Math.PI);
  return warpOver ? warp * 0.62 + weft * 0.3 : weft * 0.62 + warp * 0.3;
};

/**
 * Sandbag hessian: a much coarser, more irregular weave with slubs and gaps.
 */
export const hessianWeave = (
  bank: NoiseBank,
  u: number,
  v: number,
  threads: number,
): number => {
  const jitterU = (sampleTiled(bank.fine, bank.size, u * 3, v * 12) - 0.5) * 0.22;
  const jitterV = (sampleTiled(bank.fine, bank.size, u * 12 + 0.4, v * 3) - 0.5) * 0.22;
  const base = wovenCanvas(u + jitterU / threads, v + jitterV / threads, threads);
  const slub = sampleTiled(bank.fine, bank.size, u * threads * 0.5, v * threads * 0.5);
  return clamp01(base * (0.72 + slub * 0.55));
};

/**
 * Ripstop: a fine twill with a coarser reinforcing grid every few threads.
 * The grid is the thing that reads as "military textile" at a glance.
 */
export const ripstopWeave = (
  u: number,
  v: number,
  threads: number,
  gridEvery: number,
): number => {
  const twill = wovenCanvas(u, v, threads);
  const gu = stripeGroove(u, threads / gridEvery, 0.45 / threads, 0.6 / threads);
  const gv = stripeGroove(v, threads / gridEvery, 0.45 / threads, 0.6 / threads);
  return clamp01(twill * 0.7 + Math.max(gu, gv) * 0.55);
};

/** Stitched seam: a line of thread bumps running along u at height `atV`. */
export const stitchLine = (
  u: number,
  v: number,
  atV: number,
  stitches: number,
  halfWidth: number,
): number => {
  const d = Math.abs(wrapDelta(v, atV));
  if (d > halfWidth * 2) return 0;
  const s = u * stitches;
  const f = s - Math.floor(s);
  const bump = f < 0.62 ? Math.sin((f / 0.62) * Math.PI) : 0;
  return (1 - smoothstep(halfWidth * 0.4, halfWidth * 1.6, d)) * bump;
};

/**
 * Three-strand laid rope. Helical strands running along u, each with fibre
 * detail. Tiles along the rope axis.
 */
export const ropeStrands = (
  bank: NoiseBank,
  u: number,
  v: number,
  twists: number,
  strands: number,
): number => {
  const phase = v * strands + u * twists;
  const f = phase - Math.floor(phase);
  const round = Math.sin(f * Math.PI);
  const fibre = sampleTiled(bank.ridge, bank.size, (u * 40) % 1, (v * 6 + u * twists) % 1);
  return clamp01(round * 0.8 + fibre * 0.28);
};

// ---------------------------------------------------------------------------
// Timber
// ---------------------------------------------------------------------------

/**
 * Sawn timber grain: growth rings stretched along the board, plus knots.
 * `stretch` < 1 runs the grain horizontally.
 */
export const plywoodGrain = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
  stretch: number,
): number => {
  const warp = (sampleTiled(bank.blotch, bank.size, u * 2, v * 2) - 0.5) * 0.4;
  const rings = sampleTiled(bank.ridge, bank.size, (u + warp) * scale * stretch, v * scale);
  const fibre = sampleTiled(bank.fine, bank.size, u * scale * 6 * stretch, v * scale * 1.2);
  return clamp01(rings * 0.72 + fibre * 0.4);
};

/** Knot: a tight elliptical whorl. Returns 1 at the knot centre. */
export const woodKnot = (
  u: number,
  v: number,
  cu: number,
  cv: number,
  radius: number,
  squash: number,
): number => {
  const du = wrapDelta(u, cu) * squash;
  const dv = wrapDelta(v, cv);
  const d = Math.hypot(du, dv) / radius;
  if (d >= 1) return 0;
  const rings = 0.5 + 0.5 * Math.cos(d * Math.PI * 6);
  return (1 - smoothstep(0.6, 1, d)) * (0.55 + rings * 0.45);
};

/** Board edges: a plank layout with a shadow gap between boards. */
export const plankGap = (v: number, planks: number, gap: number): number => {
  const s = v * planks;
  const f = Math.abs(s - Math.round(s)) / planks;
  return 1 - smoothstep(gap * 0.5, gap, f);
};

// ---------------------------------------------------------------------------
// Rubber
// ---------------------------------------------------------------------------

/**
 * Chunky block tyre tread. Staggered lugs either side of a central rib, with a
 * sipe across each lug. Tiles in both axes so it can also drive a track decal.
 */
export const tyreTread = (u: number, v: number, blocks: number, rows: number): number => {
  const sv = v * rows;
  const rowIndex = Math.floor(sv);
  const stagger = (rowIndex & 1) === 1 ? 0.5 : 0;
  const su = (u + stagger / blocks) * blocks;
  const fu = su - Math.floor(su);
  const fv = sv - rowIndex;

  const lugU = smoothstep(0.06, 0.16, fu) * (1 - smoothstep(0.84, 0.94, fu));
  const lugV = smoothstep(0.08, 0.2, fv) * (1 - smoothstep(0.8, 0.92, fv));
  let lug = lugU * lugV;

  // Sipe: a narrow slot across the middle of each lug.
  const sipe = 1 - smoothstep(0.02, 0.055, Math.abs(fv - 0.5));
  lug *= 1 - sipe * 0.85;

  // Central circumferential rib survives between the lug rows.
  const rib = 1 - smoothstep(0.03, 0.08, Math.abs(wrapDelta(u, 0.5)));
  return clamp01(Math.max(lug, rib * 0.9));
};

// ---------------------------------------------------------------------------
// Glass and organics
// ---------------------------------------------------------------------------

/**
 * The film of dust and dried rain-runs that makes exterior glass read as glass
 * rather than as a hole. Heavier at the bottom of the pane and in the corners.
 */
export const glassGrime = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
): number => {
  const runs = sampleTiled(bank.grain, bank.size, u * scale * 2.4, v * scale * 0.14);
  const film = sampleTiled(bank.blotch, bank.size, u * scale * 0.6, v * scale * 0.6);
  const corners = (1 - smoothstep(0, 0.22, v)) * 0.7 + (1 - smoothstep(0, 0.12, Math.min(u, 1 - u))) * 0.5;
  return clamp01(film * 0.4 + smoothstep(0.5, 0.9, runs) * 0.55 + corners * 0.5);
};

/**
 * A sprig of dry desert scrub for an alpha-cut foliage card: a fan of thin
 * stems radiating from the base with fine leaf nodes along them.
 * Returns coverage 0..1. Deliberately CLAMPED, not tiled.
 */
export const scrubSprig = (
  bank: NoiseBank,
  u: number,
  v: number,
  stems: number,
  seed: number,
): number => {
  let best = 0;
  for (let i = 0; i < stems; i++) {
    const t = (i + 0.5) / stems;
    const lean = (hash2(i, seed, 17) - 0.5) * 1.7;
    const height = 0.55 + hash2(i, seed, 91) * 0.45;
    if (v > height) continue;
    const bend = (v / height) * (v / height);
    const axis = 0.5 + lean * bend * 0.48 + (t - 0.5) * 0.12;
    const width = 0.012 * (1 - v / height) + 0.0035;
    const d = Math.abs(u - axis);
    let cover = 1 - smoothstep(width * 0.6, width * 1.8, d);
    // Leaf nodes: short spurs every so often along the stem.
    const node = Math.sin(v * 46 + i * 2.7);
    if (node > 0.55) {
      const leafW = width * 6.5;
      cover = Math.max(cover, (1 - smoothstep(leafW * 0.4, leafW, d)) * (node - 0.55) * 2.1);
    }
    if (cover > best) best = cover;
  }
  const ragged = sampleTiled(bank.fine, bank.size, u * 14, v * 14);
  return clamp01(best * (0.7 + ragged * 0.6));
};

/** Skin: pores and the fine crosshatch of surface lines. */
export const skinPores = (bank: NoiseBank, u: number, v: number, scale: number): number => {
  const pores = sampleTiled(bank.cell, bank.size, u * scale, v * scale);
  const lines = sampleTiled(bank.crack, bank.size, u * scale * 0.6, v * scale * 0.6);
  return clamp01((1 - pores) * 0.5 + (1 - smoothstep(0, 0.12, lines)) * 0.35);
};

/** Pebbled leather grain with a slight directional stretch. */
export const leatherGrain = (
  bank: NoiseBank,
  u: number,
  v: number,
  scale: number,
): number => {
  const cells = sampleTiled(bank.cell, bank.size, u * scale, v * scale * 0.9);
  const creases = sampleTiled(bank.crack, bank.size, u * scale * 0.4, v * scale * 0.4);
  const dome = 1 - cells;
  return clamp01(dome * dome * 0.85 - (1 - smoothstep(0, 0.1, creases)) * 0.5 + 0.35);
};

export { wrapIndex };
