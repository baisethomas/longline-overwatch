/**
 * ============================================================================
 * COORDINATE & MEASUREMENT CONVENTIONS  —  authoritative for the whole project
 * ============================================================================
 *
 * SPACE
 *   Right-handed, Y-up (Three.js default). No exceptions, no per-module flips.
 *
 * UNITS
 *   Length          1 world unit === 1 metre.
 *   Time            seconds (delta times are seconds, never milliseconds).
 *   Angle           radians everywhere in code. Degrees only at UI boundaries,
 *                   converted with deg()/rad() at the boundary itself.
 *   Mass            kilograms.
 *   Velocity        metres/second.
 *   Energy          joules.
 *   Angular rate    radians/second.
 *   Mil             1 mil === 1/6400 of a circle (NATO). Reticle subtensions
 *                   use true milliradians (0.001 rad) — see MRAD below, which
 *                   is what optics actually subtend. NATO mils are not used.
 *
 * ORIENTATION
 *   yaw   = rotation about +Y. yaw 0 faces −Z. Increasing yaw rotates
 *           counter-clockwise when viewed from above (+Y looking down).
 *   pitch = rotation about the entity's local +X. Positive pitch looks UP.
 *           Clamped to ±PITCH_LIMIT.
 *   roll  = only ever applied to the view model / camera for lean and recoil.
 *
 *   Forward vector from (yaw, pitch):
 *       x = -sin(yaw) * cos(pitch)
 *       y =  sin(pitch)
 *       z = -cos(yaw) * cos(pitch)
 *   Use headingToVector() below rather than re-deriving this.
 *
 * COMPASS
 *   −Z is NORTH. +X is EAST. +Z is SOUTH. −X is WEST.
 *   The compound sits at the origin; the player's overwatch ridge is to the
 *   south-east and elevated. See core/layout.ts.
 *
 * PHYSICS
 *   Gravity is −9.80665 m/s² on Y.
 *   Simulation runs on a FIXED timestep (see core/clock.ts). Anything that
 *   affects gameplay outcome — ballistics, AI, movement, damage — must be
 *   stepped from the fixed update, never from the render frame.
 *   Render-frame code may only interpolate/animate what is already decided.
 *
 * SCALE REFERENCE (keep the world honest)
 *   Standing human eye height     1.68 m
 *   Crouched eye height           1.12 m
 *   Prone eye height              0.32 m
 *   Doorway                       2.10 m
 *   Storey height                 3.20 m
 *   Perimeter wall                3.20 m
 *   Guard tower deck              7.20 m
 *   Shipping crate (long edge)    2.40 m
 *   Technical vehicle length      5.10 m
 * ============================================================================
 */

export const METRE = 1;
export const GRAVITY = 9.80665;

/** Degrees -> radians. Use only at a UI/data boundary. */
export const rad = (deg: number): number => (deg * Math.PI) / 180;
/** Radians -> degrees. Use only at a UI/data boundary. */
export const deg = (r: number): number => (r * 180) / Math.PI;

/** True milliradians. 1 MRAD subtends 0.1 m at 100 m. */
export const MRAD = 0.001;
/** Minute of angle in radians. */
export const MOA = rad(1 / 60);

/** Metres subtended by `mils` true-mrad at `distance` metres. */
export const milsToMetres = (mils: number, distance: number): number => mils * MRAD * distance;
/** True-mrad subtended by `size` metres at `distance` metres. */
export const metresToMils = (size: number, distance: number): number =>
  distance > 1e-6 ? size / (MRAD * distance) : 0;

/**
 * Mil-relation range estimate: the method the player's reticle supports.
 * `targetHeight` metres, `measuredMils` read off the reticle. Returns metres.
 */
export const milRelationRange = (targetHeight: number, measuredMils: number): number =>
  measuredMils > 1e-6 ? targetHeight / (measuredMils * MRAD) : Infinity;

export const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const invLerp = (a: number, b: number, v: number): number =>
  Math.abs(b - a) < 1e-9 ? 0 : clamp01((v - a) / (b - a));

export const remap = (v: number, inA: number, inB: number, outA: number, outB: number): number =>
  lerp(outA, outB, invLerp(inA, inB, v));

export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1e-9));
  return t * t * (3 - 2 * t);
};

export const smootherstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1e-9));
  return t * t * t * (t * (t * 6 - 15) + 10);
};

/**
 * Frame-rate independent exponential approach.
 * `halfLife` is the time in seconds for the remaining gap to halve.
 * Prefer this over `lerp(a, b, 0.1)` in any per-frame smoothing.
 */
export const damp = (current: number, target: number, halfLife: number, dt: number): number => {
  if (halfLife <= 0) return target;
  return target + (current - target) * Math.pow(2, -dt / halfLife);
};

/** Shortest signed angular difference from `a` to `b`, in (−PI, PI]. */
export const angleDelta = (a: number, b: number): number => {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
};

/** Wrap an angle into (−PI, PI]. */
export const wrapAngle = (a: number): number => {
  let x = (a + Math.PI) % (Math.PI * 2);
  if (x < 0) x += Math.PI * 2;
  return x - Math.PI;
};

/** Frame-rate independent angular approach along the shortest arc. */
export const dampAngle = (current: number, target: number, halfLife: number, dt: number): number =>
  wrapAngle(current + angleDelta(current, target) * (1 - Math.pow(2, -dt / Math.max(halfLife, 1e-6))));

/** Unit forward vector for a yaw/pitch heading, written into `out`. */
export const headingToVector = (
  yaw: number,
  pitch: number,
  out: { x: number; y: number; z: number },
): { x: number; y: number; z: number } => {
  const cp = Math.cos(pitch);
  out.x = -Math.sin(yaw) * cp;
  out.y = Math.sin(pitch);
  out.z = -Math.cos(yaw) * cp;
  return out;
};

/** Yaw of a direction vector, matching headingToVector's convention. */
export const vectorToYaw = (x: number, z: number): number => Math.atan2(-x, -z);

/** Pitch of a direction vector, matching headingToVector's convention. */
export const vectorToPitch = (x: number, y: number, z: number): number =>
  Math.atan2(y, Math.hypot(x, z));

/**
 * Compass bearing in degrees [0,360) for a yaw, where 0 = North (−Z),
 * 90 = East (+X). Used by the HUD heading strip.
 */
export const yawToBearing = (yaw: number): number => {
  const b = (-deg(yaw)) % 360;
  return b < 0 ? b + 360 : b;
};

export const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export const bearingToCardinal = (bearing: number): (typeof CARDINALS)[number] =>
  CARDINALS[Math.round(bearing / 45) % 8];
