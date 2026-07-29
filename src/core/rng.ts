/**
 * Deterministic pseudo-random number generation and value/gradient noise.
 *
 * Everything procedural — terrain, texture bakes, prop scatter, weathering,
 * AI jitter — draws from a seeded stream so a given WORLD_SEED always builds
 * the identical compound. Never call Math.random() in world generation.
 */

/** mulberry32 — small, fast, good enough distribution for content generation. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  /** Uniform [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform [min, max). */
  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** Uniform integer [min, max]. */
  int(min: number, max: number): number {
    return Math.floor(this.range(min, max + 1 - 1e-9));
  }

  /** True with probability p. */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** Symmetric [-amount, amount). */
  spread(amount: number): number {
    return (this.next() * 2 - 1) * amount;
  }

  /** Approximately normal, mean 0, sd 1 (sum of 3 uniforms, cheap and stable). */
  gaussian(): number {
    return (this.next() + this.next() + this.next() - 1.5) * 1.1547;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.min(items.length - 1, Math.floor(this.next() * items.length))];
  }

  /** Fisher–Yates, in place. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  /** Derive an independent child stream — keeps subsystems from interfering. */
  fork(salt: number): Rng {
    return new Rng((Math.imul(this.state ^ salt, 0x27d4eb2d) ^ (salt << 13)) >>> 0);
  }
}

// ---------------------------------------------------------------------------
// Hash-based noise. Stateless, so it can be sampled in any order — essential
// for terrain, which is queried by both generation and collision.
// ---------------------------------------------------------------------------

const hash2 = (x: number, y: number, seed: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

const hash3 = (x: number, y: number, z: number, seed: number): number => {
  let h =
    Math.imul(x | 0, 0x27d4eb2d) ^
    Math.imul(y | 0, 0x165667b1) ^
    Math.imul(z | 0, 0x9e3779b1) ^
    Math.imul(seed, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 16), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);

/** Value noise in [0,1], smooth C1. */
export const valueNoise2 = (x: number, y: number, seed = 0): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = fade(xf);
  const v = fade(yf);
  const a = hash2(xi, yi, seed);
  const b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed);
  const d = hash2(xi + 1, yi + 1, seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
};

export const valueNoise3 = (x: number, y: number, z: number, seed = 0): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const u = fade(x - xi);
  const v = fade(y - yi);
  const w = fade(z - zi);
  const c000 = hash3(xi, yi, zi, seed);
  const c100 = hash3(xi + 1, yi, zi, seed);
  const c010 = hash3(xi, yi + 1, zi, seed);
  const c110 = hash3(xi + 1, yi + 1, zi, seed);
  const c001 = hash3(xi, yi, zi + 1, seed);
  const c101 = hash3(xi + 1, yi, zi + 1, seed);
  const c011 = hash3(xi, yi + 1, zi + 1, seed);
  const c111 = hash3(xi + 1, yi + 1, zi + 1, seed);
  const x00 = c000 + (c100 - c000) * u;
  const x10 = c010 + (c110 - c010) * u;
  const x01 = c001 + (c101 - c001) * u;
  const x11 = c011 + (c111 - c011) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return y0 + (y1 - y0) * w;
};

export interface FbmOptions {
  octaves?: number;
  frequency?: number;
  amplitude?: number;
  lacunarity?: number;
  gain?: number;
  seed?: number;
}

/** Fractal Brownian motion in roughly [0,1]. */
export const fbm2 = (x: number, y: number, opts: FbmOptions = {}): number => {
  const {
    octaves = 5,
    frequency = 1,
    amplitude = 1,
    lacunarity = 2.02,
    gain = 0.5,
    seed = 0,
  } = opts;
  let f = frequency;
  let a = amplitude;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2(x * f, y * f, seed + i * 1013) * a;
    norm += a;
    f *= lacunarity;
    a *= gain;
  }
  return norm > 0 ? sum / norm : 0;
};

/** Ridged multifractal — the term that gives mesas their hard crests. */
export const ridged2 = (x: number, y: number, opts: FbmOptions = {}): number => {
  const {
    octaves = 5,
    frequency = 1,
    amplitude = 1,
    lacunarity = 2.06,
    gain = 0.5,
    seed = 0,
  } = opts;
  let f = frequency;
  let a = amplitude;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise2(x * f, y * f, seed + i * 7919) * 2 - 1);
    sum += n * n * a;
    norm += a;
    f *= lacunarity;
    a *= gain;
  }
  return norm > 0 ? sum / norm : 0;
};

/**
 * Worley / cellular noise. Returns the distance to the nearest feature point
 * normalised to roughly [0,1]. Drives cracked concrete, gravel and rock facets.
 */
export const worley2 = (x: number, y: number, seed = 0): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let best = 8;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox;
      const cy = yi + oy;
      const px = cx + hash2(cx, cy, seed);
      const py = cy + hash2(cx, cy, seed + 977);
      const dx = px - x;
      const dy = py - y;
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
  }
  return Math.min(1, Math.sqrt(best));
};

/** Two-point Worley returning F2 − F1 — good for cell borders / cracks. */
export const worleyEdge2 = (x: number, y: number, seed = 0): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let f1 = 8;
  let f2 = 8;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox;
      const cy = yi + oy;
      const px = cx + hash2(cx, cy, seed);
      const py = cy + hash2(cx, cy, seed + 977);
      const d = (px - x) * (px - x) + (py - y) * (py - y);
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return Math.min(1, Math.sqrt(f2) - Math.sqrt(f1));
};

/** Seamless tiling FBM — required for any texture that repeats across a surface. */
export const tileableFbm2 = (
  u: number,
  v: number,
  period: number,
  opts: FbmOptions = {},
): number => {
  // Sample on a torus so the result wraps exactly at `period`.
  const a = fbm2(u, v, opts);
  const b = fbm2(u - period, v, opts);
  const c = fbm2(u, v - period, opts);
  const d = fbm2(u - period, v - period, opts);
  const fu = u / period;
  const fv = v / period;
  return (
    a * (1 - fu) * (1 - fv) + b * fu * (1 - fv) + c * (1 - fu) * fv + d * fu * fv
  );
};

export { hash2, hash3 };
