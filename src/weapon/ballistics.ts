/**
 * ============================================================================
 * BALLISTICS — the mechanical heart of LONGLINE / OVERWATCH
 * ============================================================================
 *
 * Every round in this game is a real simulated object. Nothing is an instant
 * raycast. A projectile is launched, it is pulled down by gravity, it is
 * retarded by quadratic drag, it is pushed sideways by the wind acting on its
 * relative air velocity, and it arrives — late — somewhere near where you
 * pointed. The player's job is to predict that.
 *
 * DESIGN RULES THIS FILE OBEYS
 *   - Gameplay state advances ONLY in `fixedUpdate(dt)` with dt === FIXED_DT.
 *     There is deliberately no `frameUpdate`: nothing here is presentational.
 *     The tracer/FX renderer reads the pool and interpolates via
 *     `interpolatePosition(p, alpha, out)`.
 *   - Allocation-free per fixed step. Every vector used inside the step loop is
 *     a module-scope scratch. Projectiles live in a pre-allocated pool sized to
 *     BUDGETS.projectiles. Objects ARE allocated on impact/crack, because those
 *     are rare events and handing a pooled mutable payload to an event handler
 *     is a correctness trap.
 *   - The zero solver, the drop table and the flight model are THE SAME
 *     INTEGRATOR. The reticle can never disagree with the bullet.
 *   - No Math.random(). Wind is a deterministic function of the fixed clock.
 *
 * COORDINATES — see core/units.ts. Y-up, metres, seconds, radians.
 * ============================================================================
 */
import * as THREE from 'three';

import { FIXED_DT } from '../core/clock';
import {
  AI,
  BUDGETS,
  CARTRIDGE,
  CRACK_RADIUS,
  HIT_ZONES,
  PROJECTILE_MAX_LIFETIME,
  PROJECTILE_MIN_SPEED,
  RIFLE,
  SURFACES,
  WIND,
  WORLD_HALF_EXTENT,
} from '../core/constants';
import type { GameContext } from '../core/context';
import {
  GRAVITY,
  MRAD,
  bearingToCardinal,
  clamp,
  clamp01,
  invLerp,
  lerp,
  yawToBearing,
} from '../core/units';
import {
  HitZone,
  Surface,
  type BallisticHit,
  type CartridgeSpec,
  type MutableRaycastHit,
  type Projectile,
  type System,
} from '../core/types';
import type { FigureZone } from '../ai/figureTypes';

// ---------------------------------------------------------------------------
// Local tuning that has no home in core/constants.ts.
// Anything here is a CONTRACT GAP and is called out in the handover notes.
// ---------------------------------------------------------------------------

/** Ceiling above which a round is considered gone. */
const WORLD_CEILING = 600;
/** Floor below which a round is considered gone (it fell off the terrain). */
const WORLD_FLOOR = -120;
/**
 * Minimum distance a round must have flown before its crack can register at
 * the player's ear. Stops the player's own muzzle — which is ~0 m from the
 * listener — from cracking at itself on the first step.
 */
const CRACK_MIN_TRAVEL = 25;
/** Barriers resolved inside a single fixed step before we give up and stop. */
const MAX_PENETRATIONS_PER_STEP = 4;
/** Hard iteration cap on the 2-D trajectory tracer (10 s of flight). */
const MAX_TRACE_STEPS = 1200;
/** Nudge past a penetrated surface so the next cast does not re-hit it. */
const PENETRATION_EPSILON = 0.002;
/**
 * Extra velocity penalty for a barrier that nearly exhausted the budget. A
 * sheet of tarp costs nothing; a slab that only just gave way guts the round.
 */
const PENETRATION_SHOCK = 0.55;

/** Penetration budgets are expressed in metres of concrete equivalent. */
const CONCRETE_PENETRATION = SURFACES[Surface.Concrete].penetration;

/** Distance spacing of the internal trajectory samples, metres. */
const SAMPLE_STEP = 25;
/** Public drop table span. */
const TABLE_MIN = 100;
const TABLE_MAX = 900;
const TABLE_STEP = 50;

/**
 * The drop table CARTRIDGE.dragK is documented to produce, with a 200 m zero.
 * selfTest() checks the live model against this and, when it disagrees, solves
 * for the dragK that WOULD produce it. This file never edits constants.ts.
 */
export const REFERENCE_ZERO_DISTANCE = 200;
export const REFERENCE_DROP_TABLE: readonly (readonly [number, number])[] = [
  // Transcribed verbatim from the CARTRIDGE comment block in
  // core/constants.ts. Do NOT "adjust" these to make the test go green — the
  // whole point of the check is to surface the disagreement.
  //
  // History: the first draft of constants.ts documented -0.42/-1.15/-2.25/-3.85
  // at 880 m/s. This check correctly proved that impossible — no dragK satisfies
  // that table AND the time-of-flight AND the velocity-retention targets, because
  // the table implied an effective muzzle velocity near 560 m/s. The CARTRIDGE
  // was then re-solved (790 m/s, 300 gr, dragK 7.5e-4) and these figures are the
  // re-transcription of the corrected block. The test was never relaxed.
  [300, -0.28],
  [400, -0.8],
  [500, -1.62],
  [600, -2.77],
];

// ---------------------------------------------------------------------------
// Module-scope scratch. NOTHING inside a per-step loop may allocate.
// ---------------------------------------------------------------------------

const scratchWind = new THREE.Vector3();
const scratchRel = new THREE.Vector3();
const scratchAccel = new THREE.Vector3();
const scratchSegFrom = new THREE.Vector3();
const scratchSegTo = new THREE.Vector3();
const scratchDir = new THREE.Vector3();
const scratchClosest = new THREE.Vector3();
const scratchDelta = new THREE.Vector3();
const scratchExit = new THREE.Vector3();
const scratchRight = new THREE.Vector3();
const scratchUp = new THREE.Vector3();
const scratchLaunch = new THREE.Vector3();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

// Capsule-cast scratch.
const capBa = new THREE.Vector3();
const capOa = new THREE.Vector3();
const capOc = new THREE.Vector3();
const capTmp = new THREE.Vector3();

function makeRaycastHit(): MutableRaycastHit {
  return {
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    distance: 0,
    surface: Surface.Concrete,
    enemyId: -1,
    zone: null,
    thickness: 0,
  };
}

const worldHit = makeRaycastHit();
const bodyHit = makeRaycastHit();
const resolvedHit = makeRaycastHit();
const capsuleHit = makeRaycastHit();

// ---------------------------------------------------------------------------
// WIND
// ---------------------------------------------------------------------------

/**
 * WIND.baseDirection is the bearing the wind blows TOWARD, in the yaw
 * convention (yaw 0 faces -Z). Precomputed so getWind() is pure arithmetic.
 */
const WIND_X = -Math.sin(WIND.baseDirection);
const WIND_Z = -Math.cos(WIND.baseDirection);
/** Phase offset on the secondary gust term so the two never align at t = 0. */
const GUST_PHASE = 1.37;
const GUST_W1 = 0.65;
const GUST_W2 = 0.35;

/** 0..1 gust envelope. Deterministic in the fixed-clock elapsed time. */
export function windGustEnvelope(elapsed: number): number {
  const a = Math.sin((Math.PI * 2 * elapsed) / WIND.gustPeriod);
  const b = Math.sin((Math.PI * 2 * elapsed) / WIND.gustPeriod2 + GUST_PHASE);
  return clamp01(0.5 + 0.5 * (GUST_W1 * a + GUST_W2 * b));
}

/** Wind speed in m/s at a fixed-clock time. */
export function getWindSpeed(elapsed: number): number {
  return WIND.baseSpeed + WIND.gustAmplitude * windGustEnvelope(elapsed);
}

/**
 * Wind velocity vector at a fixed-clock time, written into `out`.
 * Deterministic — the HUD, the ballistics step and the self test all agree.
 */
export function getWind(elapsed: number, out: THREE.Vector3): THREE.Vector3 {
  const speed = getWindSpeed(elapsed);
  out.set(WIND_X * speed, 0, WIND_Z * speed);
  return out;
}

export interface WindReadout {
  /** m/s. */
  speed: number;
  /** 0..1 how far into the gust envelope we currently are. */
  gust: number;
  /** Compass bearing the wind blows TOWARD, degrees [0,360). */
  bearingDeg: number;
  /** Compass bearing the wind blows FROM — what a shooter actually calls. */
  fromBearingDeg: number;
  cardinal: string;
  fromCardinal: string;
}

/** Fills a HUD-ready description of the wind. Allocation-free. */
export function describeWind(elapsed: number, out: WindReadout): WindReadout {
  const gust = windGustEnvelope(elapsed);
  out.gust = gust;
  out.speed = WIND.baseSpeed + WIND.gustAmplitude * gust;
  const toBearing = yawToBearing(WIND.baseDirection);
  out.bearingDeg = toBearing;
  out.fromBearingDeg = (toBearing + 180) % 360;
  out.cardinal = bearingToCardinal(toBearing);
  out.fromCardinal = bearingToCardinal(out.fromBearingDeg);
  return out;
}

export function createWindReadout(): WindReadout {
  return {
    speed: 0,
    gust: 0,
    bearingDeg: 0,
    fromBearingDeg: 0,
    cardinal: 'N',
    fromCardinal: 'S',
  };
}

// ---------------------------------------------------------------------------
// COMBATANT HITBOXES
//
// Ballistics cannot import the AI module, so combatant capsules are supplied
// through a registration hook. The signature deliberately mirrors
// BallisticQuery.castSegment so a provider is three lines of glue.
// ---------------------------------------------------------------------------

export type CombatantSegmentCast = (
  from: THREE.Vector3,
  to: THREE.Vector3,
  ignoreEnemyId: number | undefined,
  out: MutableRaycastHit,
) => boolean;

let hitboxProvider: CombatantSegmentCast | null = null;

/**
 * Register the combatant hit-capsule tester. Pass null to unregister.
 * Call this from main.ts (or from the AI system's constructor) once the AI
 * owns its figures. Without a provider only static world geometry is hit.
 */
export function registerHitboxProvider(fn: CombatantSegmentCast | null): void {
  hitboxProvider = fn;
}

export function getHitboxProvider(): CombatantSegmentCast | null {
  return hitboxProvider;
}

/**
 * Segment vs capsule. `from`/`to` bound the segment; `a`/`b`/`radius` the
 * capsule. Returns the entry parameter t in [0,1] or -1 for a miss. Writes the
 * surface normal into `outNormal` and the traversed chord into `outThickness`.
 * Allocation-free — this is called once per combatant capsule per step.
 */
export function segmentCapsuleCast(
  from: THREE.Vector3,
  to: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  radius: number,
  outNormal: THREE.Vector3,
  outThickness: { value: number },
): number {
  scratchDelta.copy(to).sub(from);
  const dd = scratchDelta.dot(scratchDelta);
  if (dd < 1e-12) return -1;

  capBa.copy(b).sub(a);
  capOa.copy(from).sub(a);

  const baba = capBa.dot(capBa);
  const bard = capBa.dot(scratchDelta);
  const baoa = capBa.dot(capOa);
  const rdoa = scratchDelta.dot(capOa);
  const oaoa = capOa.dot(capOa);
  const r2 = radius * radius;

  let bestT = -1;
  let farT = -1;

  // --- cylindrical body -----------------------------------------------------
  if (baba > 1e-12) {
    const qa = baba * dd - bard * bard;
    const qb = baba * rdoa - baoa * bard;
    const qc = baba * oaoa - baoa * baoa - r2 * baba;
    if (Math.abs(qa) > 1e-12) {
      const h = qb * qb - qa * qc;
      if (h >= 0) {
        const sh = Math.sqrt(h);
        const t0 = (-qb - sh) / qa;
        const t1 = (-qb + sh) / qa;
        const y0 = baoa + t0 * bard;
        const y1 = baoa + t1 * bard;
        if (t0 >= 0 && t0 <= 1 && y0 > 0 && y0 < baba) {
          bestT = t0;
          capTmp
            .copy(capOa)
            .addScaledVector(scratchDelta, t0)
            .addScaledVector(capBa, -y0 / baba);
          outNormal.copy(capTmp).multiplyScalar(1 / radius);
          if (y1 > 0 && y1 < baba) farT = t1;
        }
      }
    }
  }

  // --- spherical caps -------------------------------------------------------
  for (let cap = 0; cap < 2; cap++) {
    if (cap === 0) capOc.copy(from).sub(a);
    else capOc.copy(from).sub(b);
    const cb = scratchDelta.dot(capOc);
    const cc = capOc.dot(capOc) - r2;
    const h = cb * cb - dd * cc;
    if (h < 0) continue;
    const sh = Math.sqrt(h);
    const t0 = (-cb - sh) / dd;
    const t1 = (-cb + sh) / dd;
    if (t0 >= 0 && t0 <= 1 && (bestT < 0 || t0 < bestT)) {
      bestT = t0;
      farT = t1;
      capTmp.copy(capOc).addScaledVector(scratchDelta, t0);
      outNormal.copy(capTmp).multiplyScalar(1 / radius);
    } else if (bestT >= 0 && t1 > farT) {
      farT = t1;
    }
  }

  if (bestT < 0) return -1;
  if (outNormal.lengthSq() < 1e-9) outNormal.copy(scratchDelta).normalize().negate();
  else outNormal.normalize();

  const segLength = Math.sqrt(dd);
  const exit = farT > bestT ? Math.min(farT, 1) : bestT;
  outThickness.value = Math.max(0.01, (exit - bestT) * segLength);
  return bestT;
}

const thicknessBox = { value: 0 };

/**
 * Convenience for the AI workstream: cast a segment against one combatant's
 * FigureZone capsules and fill `out` with the nearest zone hit. Compose these
 * across live combatants to build a CombatantSegmentCast in a few lines.
 * Returns true on a hit. Does not allocate.
 */
export function castSegmentAgainstFigureZones(
  from: THREE.Vector3,
  to: THREE.Vector3,
  zones: readonly FigureZone[],
  enemyId: number,
  out: MutableRaycastHit,
  maxDistance = Infinity,
): boolean {
  scratchDelta.copy(to).sub(from);
  const segLength = scratchDelta.length();
  if (segLength < 1e-9) return false;

  let bestT = Infinity;
  let bestZone: HitZone | null = null;
  let bestThickness = 0;

  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const t = segmentCapsuleCast(from, to, z.a, z.b, z.radius, capsuleHit.normal, thicknessBox);
    if (t < 0) continue;
    const distance = t * segLength;
    if (distance >= bestT || distance > maxDistance) continue;
    bestT = distance;
    bestZone = z.zone;
    bestThickness = thicknessBox.value;
    out.normal.copy(capsuleHit.normal);
    out.point.copy(from).addScaledVector(scratchDelta, t);
  }

  if (!bestZone) return false;
  out.distance = bestT;
  out.surface = Surface.Flesh;
  out.enemyId = enemyId;
  out.zone = bestZone;
  out.thickness = bestThickness;
  return true;
}

// ---------------------------------------------------------------------------
// THE INTEGRATOR
//
// Semi-implicit (symplectic) Euler at FIXED_DT. Forces:
//   a = -dragK * |v_rel| * v_rel  -  GRAVITY * y
//   v_rel = v - wind * WIND.effectScale
// This exact scheme is used by the flight model, the zero solver and the drop
// table, which is the whole reason the reticle can be trusted.
// ---------------------------------------------------------------------------

interface MutableProjectile extends Projectile {
  id: number;
  timeAlive: number;
  distanceTravelled: number;
  penetrationBudget: number;
  alive: boolean;
  crackPlayed: boolean;
  suppressed: boolean;
  fromPlayer: boolean;
  cartridge: CartridgeSpec;
  /** Velocity the round left the muzzle at, for energy/falloff fractions. */
  launchSpeed: number;
  /** Enemy that fired it, or -1 for the player. Never self-hits. */
  shooterEnemyId: number;
  /** Enemy struck earlier in this same step; excluded from the remaining cast. */
  lastHitEnemyId: number;
  /** Pool slot. */
  slot: number;
}

function createPooledProjectile(slot: number): MutableProjectile {
  return {
    id: -1,
    position: new THREE.Vector3(),
    previous: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    spawnPosition: new THREE.Vector3(),
    timeAlive: 0,
    distanceTravelled: 0,
    cartridge: CARTRIDGE,
    suppressed: false,
    fromPlayer: true,
    penetrationBudget: 0,
    alive: false,
    crackPlayed: false,
    launchSpeed: CARTRIDGE.muzzleVelocity,
    shooterEnemyId: -1,
    lastHitEnemyId: -1,
    slot,
  };
}

/**
 * One fixed step of pure flight. No collision, no events — this is the exact
 * arithmetic the zero solver and the drop table replicate in 2-D.
 */
function integrateProjectile(
  p: MutableProjectile,
  dt: number,
  windX: number,
  windY: number,
  windZ: number,
): void {
  const k = p.cartridge.dragK;
  const s = WIND.effectScale;
  scratchRel.set(
    p.velocity.x - windX * s,
    p.velocity.y - windY * s,
    p.velocity.z - windZ * s,
  );
  const relSpeed = scratchRel.length();
  scratchAccel.copy(scratchRel).multiplyScalar(-k * relSpeed);
  scratchAccel.y -= GRAVITY;

  p.velocity.addScaledVector(scratchAccel, dt);
  p.position.addScaledVector(p.velocity, dt);
  p.timeAlive += dt;
}

// ---------------------------------------------------------------------------
// 2-D TRAJECTORY TRACER — zeroing, drop tables, time of flight.
//
// Still air by design: a zero and a drop chart are wind-free references. The
// crosswind is a separate, horizontal correction the player dials or holds.
// ---------------------------------------------------------------------------

interface TraceResult {
  reached: boolean;
  /** Height relative to the line of sight, metres. Negative is low. */
  height: number;
  /** Seconds. */
  time: number;
  /** Speed, m/s. */
  speed: number;
}

const traceA: TraceResult = { reached: false, height: 0, time: 0, speed: 0 };
const traceB: TraceResult = { reached: false, height: 0, time: 0, speed: 0 };

/**
 * Trace a still-air trajectory launched at `elevation` above a horizontal line
 * of sight, from a bore RIFLE.sightHeight below that line, and report the state
 * at `distance` metres downrange.
 */
function traceToDistance(
  dragK: number,
  muzzleVelocity: number,
  elevation: number,
  distance: number,
  out: TraceResult,
): void {
  let x = 0;
  let y = -RIFLE.sightHeight;
  let vx = muzzleVelocity * Math.cos(elevation);
  let vy = muzzleVelocity * Math.sin(elevation);
  let t = 0;
  const dt = FIXED_DT;

  for (let i = 0; i < MAX_TRACE_STEPS; i++) {
    const px = x;
    const py = y;
    const pt = t;
    const pvx = vx;
    const pvy = vy;

    const speed = Math.sqrt(vx * vx + vy * vy);
    vx += -dragK * speed * vx * dt;
    vy += (-GRAVITY - dragK * speed * vy) * dt;
    x += vx * dt;
    y += vy * dt;
    t += dt;

    if (x >= distance) {
      const span = x - px;
      const f = span > 1e-9 ? (distance - px) / span : 0;
      out.reached = true;
      out.height = py + (y - py) * f;
      out.time = pt + (t - pt) * f;
      const ivx = pvx + (vx - pvx) * f;
      const ivy = pvy + (vy - pvy) * f;
      out.speed = Math.sqrt(ivx * ivx + ivy * ivy);
      return;
    }
    if (vx <= 0) break;
  }

  out.reached = false;
  out.height = -Infinity;
  out.time = t;
  out.speed = Math.sqrt(vx * vx + vy * vy);
}

const zeroCache = new Map<string, number>();

function effectiveMuzzleVelocity(muzzleVelocity: number, suppressed: boolean): number {
  return suppressed ? muzzleVelocity * CARTRIDGE.suppressedVelocityScale : muzzleVelocity;
}

/**
 * The launch angle ABOVE the line of sight that puts the trajectory back on the
 * aim line at `zeroDistance`, accounting for RIFLE.sightHeight.
 *
 * Solved by bisecting on angle while simulating with the SAME integrator the
 * bullets use. The zero therefore cannot disagree with the flight model, ever.
 * Cached per (zeroDistance, muzzleVelocity, suppressed).
 */
export function solveZeroAngle(
  zeroDistance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
): number {
  const v0 = effectiveMuzzleVelocity(muzzleVelocity, suppressed);
  const key = `${zeroDistance}|${v0}`;
  const cached = zeroCache.get(key);
  if (cached !== undefined) return cached;

  const angle = solveZeroAngleUncached(CARTRIDGE.dragK, v0, zeroDistance);
  zeroCache.set(key, angle);
  return angle;
}

/** Uncached solve — also used by the dragK diagnostic, which varies dragK. */
function solveZeroAngleUncached(dragK: number, v0: number, zeroDistance: number): number {
  let lo = -0.02;
  let hi = 0.12;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) * 0.5;
    traceToDistance(dragK, v0, mid, zeroDistance, traceA);
    // height increases monotonically with elevation; unreached === far too low.
    if (!traceA.reached || traceA.height < 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}

// ---------------------------------------------------------------------------
// DROP TABLE
// ---------------------------------------------------------------------------

export interface DropTableEntry {
  /** Metres downrange. */
  readonly distance: number;
  /** Trajectory height relative to the line of sight, metres. Negative = low. */
  readonly drop: number;
  /** TRUE milliradians of holdover. Positive means hold ABOVE the target. */
  readonly holdoverMrad: number;
  /** Seconds of flight to this distance. */
  readonly timeOfFlight: number;
  /** Remaining speed, m/s. */
  readonly speed: number;
  /** Fraction of muzzle speed retained. */
  readonly speedFraction: number;
  /**
   * True milliradians of horizontal hold per 1 m/s of FULL-VALUE crosswind.
   * Multiply by the crosswind component to get the windage hold.
   */
  readonly windDriftMradPerMs: number;
}

interface TrajectorySample {
  distance: number;
  height: number;
  time: number;
  speed: number;
}

interface SolvedTrajectory {
  readonly zeroDistance: number;
  readonly muzzleVelocity: number;
  readonly elevation: number;
  readonly samples: readonly TrajectorySample[];
  readonly table: readonly DropTableEntry[];
}

const trajectoryCache = new Map<string, SolvedTrajectory>();

function buildTrajectory(
  zeroDistance: number,
  muzzleVelocity: number,
  suppressed: boolean,
): SolvedTrajectory {
  const v0 = effectiveMuzzleVelocity(muzzleVelocity, suppressed);
  const elevation = solveZeroAngle(zeroDistance, muzzleVelocity, suppressed);

  // Index 0 is the muzzle: on the bore, sightHeight below the line of sight.
  const samples: TrajectorySample[] = [
    { distance: 0, height: -RIFLE.sightHeight, time: 0, speed: v0 },
  ];
  for (let d = SAMPLE_STEP; d <= TABLE_MAX; d += SAMPLE_STEP) {
    traceToDistance(CARTRIDGE.dragK, v0, elevation, d, traceB);
    if (!traceB.reached) break;
    samples.push({ distance: d, height: traceB.height, time: traceB.time, speed: traceB.speed });
  }

  const table: DropTableEntry[] = [];
  for (let d = TABLE_MIN; d <= TABLE_MAX; d += TABLE_STEP) {
    const s = samples.find((q) => q.distance === d);
    if (!s) break;
    // Classic lag-time windage: lateral drift equals crosswind times the
    // difference between real flight time and the drag-free flight time.
    const lag = s.time - d / v0;
    table.push({
      distance: d,
      drop: s.height,
      holdoverMrad: -s.height / (d * MRAD),
      timeOfFlight: s.time,
      speed: s.speed,
      speedFraction: s.speed / v0,
      windDriftMradPerMs: lag / (d * MRAD),
    });
  }

  return { zeroDistance, muzzleVelocity: v0, elevation, samples, table };
}

function getTrajectory(
  zeroDistance: number,
  muzzleVelocity: number,
  suppressed: boolean,
): SolvedTrajectory {
  const v0 = effectiveMuzzleVelocity(muzzleVelocity, suppressed);
  const key = `${zeroDistance}|${v0}`;
  let entry = trajectoryCache.get(key);
  if (!entry) {
    entry = buildTrajectory(zeroDistance, muzzleVelocity, suppressed);
    trajectoryCache.set(key, entry);
  }
  return entry;
}

/**
 * Holdover chart in TRUE milliradians at 100..900 m in 50 m steps, computed
 * from the same simulation the bullets use. The scope reticle labels its hash
 * marks from this — holding the 500 mark and hitting at 500 m genuinely works.
 */
export function computeDropTable(
  zeroDistance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
): readonly DropTableEntry[] {
  return getTrajectory(zeroDistance, muzzleVelocity, suppressed).table;
}

/** Interpolated trajectory height relative to the line of sight, metres. */
export function dropAt(
  distance: number,
  zeroDistance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
): number {
  const traj = getTrajectory(zeroDistance, muzzleVelocity, suppressed);
  return interpolateSample(traj.samples, distance, 'height');
}

/** Interpolated holdover in TRUE milliradians. Positive = hold above. */
export function holdoverMradAt(
  distance: number,
  zeroDistance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
): number {
  if (distance < 1) return 0;
  return -dropAt(distance, zeroDistance, muzzleVelocity, suppressed) / (distance * MRAD);
}

/**
 * Seconds of flight to `distance`. Effectively independent of the zero angle,
 * so the default zero is used unless one is supplied.
 */
export function estimateTimeOfFlight(
  distance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
  zeroDistance: number = REFERENCE_ZERO_DISTANCE,
): number {
  if (distance <= 0) return 0;
  const traj = getTrajectory(zeroDistance, muzzleVelocity, suppressed);
  return interpolateSample(traj.samples, distance, 'time');
}

/** Remaining speed at `distance`, m/s. */
export function speedAtDistance(
  distance: number,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
  zeroDistance: number = REFERENCE_ZERO_DISTANCE,
): number {
  const traj = getTrajectory(zeroDistance, muzzleVelocity, suppressed);
  if (distance <= 0) return effectiveMuzzleVelocity(muzzleVelocity, suppressed);
  return interpolateSample(traj.samples, distance, 'speed');
}

function interpolateSample(
  samples: readonly TrajectorySample[],
  distance: number,
  field: 'height' | 'time' | 'speed',
): number {
  if (samples.length === 0) return 0;
  if (distance <= 0) return samples[0][field];
  const last = samples[samples.length - 1];
  if (distance >= last.distance) return last[field];

  // samples[0] is the muzzle at 0 m, then every SAMPLE_STEP metres.
  const idx = clamp(Math.floor(distance / SAMPLE_STEP), 0, samples.length - 2);
  const a = samples[idx];
  const b = samples[idx + 1];
  const f = invLerp(a.distance, b.distance, distance);
  return lerp(a[field], b[field], f);
}

/** Clears the zero/table caches. Only needed by tooling that varies constants. */
export function clearBallisticCaches(): void {
  zeroCache.clear();
  trajectoryCache.clear();
}

// ---------------------------------------------------------------------------
// dragK DIAGNOSTIC
// ---------------------------------------------------------------------------

/**
 * Solve for the dragK that reproduces the documented reference drop at
 * `matchDistance` with a REFERENCE_ZERO_DISTANCE zero. Drop magnitude is
 * monotonic in dragK, so a plain bisection is exact and cheap.
 *
 * This is a DIAGNOSTIC. It never writes to constants.ts — that file is owned
 * elsewhere. selfTest() reports the number so a human can decide.
 */
export function solveDragKForReferenceTable(
  matchDistance = 500,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
): number {
  const target = REFERENCE_DROP_TABLE.find((e) => e[0] === matchDistance)?.[1] ?? -2.25;
  let lo = 1e-5;
  let hi = 8e-3;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) * 0.5;
    const elevation = solveZeroAngleUncached(mid, muzzleVelocity, REFERENCE_ZERO_DISTANCE);
    traceToDistance(mid, muzzleVelocity, elevation, matchDistance, traceA);
    const height = traceA.reached ? traceA.height : -Infinity;
    if (height > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}

// ---------------------------------------------------------------------------
// BALLISTICS SYSTEM
// ---------------------------------------------------------------------------

export interface FireOptions {
  /** Muzzle world position. Assumed to sit ~RIFLE.sightHeight below the LOS. */
  origin: THREE.Vector3;
  /** Aim / line-of-sight direction. Normalised internally. */
  direction: THREE.Vector3;
  muzzleVelocity?: number;
  suppressed?: boolean;
  fromPlayer?: boolean;
  /** Enemy that pulled the trigger; excluded from collision. */
  shooterEnemyId?: number;
  /** Explicit launch elevation above `direction`, radians. Overrides the zero. */
  elevation?: number;
  /** Zero used to derive the elevation when `elevation` is omitted. */
  zeroDistance?: number;
  /**
   * Range the shooter is holding for. Non-player shots use it to compute a
   * launch elevation; defaults to the distance to the player's eye.
   */
  aimDistance?: number;
  cartridge?: CartridgeSpec;
}

export class Ballistics implements System {
  readonly name = 'ballistics';

  private readonly ctx: GameContext;
  private readonly pool: MutableProjectile[] = [];
  private readonly free: number[] = [];
  private readonly unsubscribe: (() => void)[] = [];

  private nextId = 1;
  private elapsed = 0;
  private live = 0;

  /**
   * When true, player shots launched through the event bus get the zero
   * elevation applied here. Set false if the weapon system ever starts tilting
   * the bore itself — otherwise the elevation would be applied twice.
   */
  applyZeroToPlayerShots = true;

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    for (let i = 0; i < BUDGETS.projectiles; i++) {
      this.pool.push(createPooledProjectile(i));
      this.free.push(i);
    }
    this.unsubscribe.push(
      ctx.bus.on('shot.fired', (e) => {
        this.fire({
          origin: e.origin,
          direction: e.direction,
          muzzleVelocity: e.muzzleVelocity,
          suppressed: e.suppressed,
          fromPlayer: e.fromPlayer,
          shooterEnemyId: e.enemyId ?? -1,
        });
      }),
    );
  }

  /** Live projectile count. */
  get activeCount(): number {
    return this.live;
  }

  /** The pool, for the tracer/FX renderer. Check `alive` before reading. */
  get projectiles(): readonly Projectile[] {
    return this.pool;
  }

  /** Current wind, written into `out`. Sampled from the FIXED clock. */
  getWind(out: THREE.Vector3): THREE.Vector3 {
    return getWind(this.elapsed, out);
  }

  /** HUD-ready wind description at the current fixed time. */
  describeWind(out: WindReadout): WindReadout {
    return describeWind(this.elapsed, out);
  }

  /** Delegates to the module-level hook; here for convenience in main.ts. */
  registerHitboxProvider(fn: CombatantSegmentCast | null): void {
    registerHitboxProvider(fn);
  }

  /**
   * Launch a projectile. Returns null when the pool is exhausted (which the
   * budget makes effectively impossible with a bolt-action rifle).
   */
  fire(options: FireOptions): Projectile | null {
    const slot = this.free.pop();
    if (slot === undefined) return null;

    const p = this.pool[slot];
    const cartridge = options.cartridge ?? CARTRIDGE;
    const suppressed = options.suppressed ?? false;
    const fromPlayer = options.fromPlayer ?? true;
    const baseVelocity = options.muzzleVelocity ?? cartridge.muzzleVelocity;
    const v0 = effectiveMuzzleVelocity(baseVelocity, suppressed);

    scratchDir.copy(options.direction);
    if (scratchDir.lengthSq() < 1e-12) scratchDir.set(0, 0, -1);
    else scratchDir.normalize();

    const elevation = this.resolveElevation(options, baseVelocity, suppressed, fromPlayer);
    if (elevation !== 0) elevateDirection(scratchDir, elevation);

    p.id = this.nextId++;
    p.cartridge = cartridge;
    p.suppressed = suppressed;
    p.fromPlayer = fromPlayer;
    p.shooterEnemyId = fromPlayer ? -1 : options.shooterEnemyId ?? -1;
    p.lastHitEnemyId = -1;
    p.launchSpeed = v0;
    p.position.copy(options.origin);
    p.previous.copy(options.origin);
    p.spawnPosition.copy(options.origin);
    p.velocity.copy(scratchDir).multiplyScalar(v0);
    p.timeAlive = 0;
    p.distanceTravelled = 0;
    p.penetrationBudget = CONCRETE_PENETRATION;
    p.crackPlayed = false;
    p.alive = true;
    this.live++;

    this.ctx.bus.emit('bullet.spawned', { id: p.id, fromPlayer });
    return p;
  }

  private resolveElevation(
    options: FireOptions,
    baseVelocity: number,
    suppressed: boolean,
    fromPlayer: boolean,
  ): number {
    if (options.elevation !== undefined) return options.elevation;

    if (fromPlayer) {
      if (!this.applyZeroToPlayerShots) return 0;
      const zero = options.zeroDistance ?? this.ctx.weapon?.snapshot?.zeroDistance ?? REFERENCE_ZERO_DISTANCE;
      return solveZeroAngle(zero, baseVelocity, suppressed);
    }

    // Combatants hold for the range to what they are shooting at. Without an
    // explicit aim distance we use the range to the player's eye.
    let range = options.aimDistance ?? 0;
    if (range <= 0) {
      const eye = this.ctx.player?.eye;
      range = eye ? eye.distanceTo(options.origin) : REFERENCE_ZERO_DISTANCE;
    }
    return solveZeroAngle(clamp(range, 25, TABLE_MAX), baseVelocity, suppressed);
  }

  fixedUpdate(dt: number, elapsed: number): void {
    this.elapsed = elapsed;
    if (this.live === 0) return;

    getWind(elapsed, scratchWind);
    const wx = scratchWind.x;
    const wy = scratchWind.y;
    const wz = scratchWind.z;

    for (let i = 0; i < this.pool.length; i++) {
      const p = this.pool[i];
      if (!p.alive) continue;

      p.previous.copy(p.position);
      p.lastHitEnemyId = -1;
      integrateProjectile(p, dt, wx, wy, wz);

      const stopped = this.resolveCollisions(p, dt);

      p.distanceTravelled += p.position.distanceTo(p.previous);
      this.checkCrack(p);

      if (stopped) {
        this.release(p);
        continue;
      }
      if (this.shouldCull(p)) {
        this.ctx.bus.emit('bullet.expired', { id: p.id });
        this.release(p);
      }
    }
  }

  /**
   * Render-side helper: position of a projectile between the previous and
   * current fixed states. Presentation only.
   */
  interpolatePosition(p: Projectile, alpha: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(p.previous).lerp(p.position, clamp01(alpha));
  }

  /**
   * Casts [previous, position] against the world and the combatant capsules,
   * resolving penetration in place. Returns true when the round has stopped.
   */
  private resolveCollisions(p: MutableProjectile, dt: number): boolean {
    scratchSegFrom.copy(p.previous);
    scratchSegTo.copy(p.position);

    for (let iteration = 0; iteration < MAX_PENETRATIONS_PER_STEP; iteration++) {
      const ignoreId =
        p.lastHitEnemyId >= 0
          ? p.lastHitEnemyId
          : p.shooterEnemyId >= 0
            ? p.shooterEnemyId
            : undefined;

      const world = this.ctx.world?.collision;
      const hasWorld = world
        ? world.castSegment(scratchSegFrom, scratchSegTo, ignoreId, worldHit)
        : false;
      const provider = hitboxProvider;
      const hasBody = provider
        ? provider(scratchSegFrom, scratchSegTo, ignoreId, bodyHit)
        : false;

      if (!hasWorld && !hasBody) return false;

      // Take the NEAREST of the two.
      const source = !hasBody || (hasWorld && worldHit.distance <= bodyHit.distance) ? worldHit : bodyHit;
      copyHit(source, resolvedHit);

      const speed = p.velocity.length();
      scratchDir.copy(p.velocity).multiplyScalar(speed > 1e-6 ? 1 / speed : 0);

      const isCombatant = resolvedHit.enemyId >= 0 && resolvedHit.zone !== null;
      if (isCombatant) {
        this.applyCombatantHit(p, resolvedHit, speed, scratchDir);
        p.lastHitEnemyId = resolvedHit.enemyId;
      }

      const profile = SURFACES[resolvedHit.surface] ?? SURFACES[Surface.Concrete];
      const thickness = Math.max(resolvedHit.thickness, 0.001);
      const available = p.penetrationBudget * clamp01(speed / p.launchSpeed);
      const cost = (thickness / Math.max(profile.penetration, 1e-4)) * CONCRETE_PENETRATION;

      if (cost >= available || speed <= PROJECTILE_MIN_SPEED) {
        // Stopped here.
        p.position.copy(resolvedHit.point);
        p.penetrationBudget = 0;
        this.emitImpact(p, resolvedHit, speed, scratchDir, false);
        return true;
      }

      // --- through it goes -------------------------------------------------
      this.emitImpact(p, resolvedHit, speed, scratchDir, false);
      p.penetrationBudget -= cost;

      const retained =
        Math.pow(profile.velocityRetention, thickness) *
        (1 - PENETRATION_SHOCK * clamp01(cost / Math.max(available, 1e-6)));
      const exitSpeed = Math.max(speed * clamp01(retained), 0);

      scratchExit
        .copy(resolvedHit.point)
        .addScaledVector(scratchDir, thickness + PENETRATION_EPSILON);

      // Exit effect: same surface, normal pointing the way the round left.
      resolvedHit.point.copy(scratchExit);
      resolvedHit.normal.copy(scratchDir);
      this.emitImpact(p, resolvedHit, exitSpeed, scratchDir, true);

      if (exitSpeed <= PROJECTILE_MIN_SPEED) {
        p.position.copy(scratchExit);
        p.velocity.copy(scratchDir).multiplyScalar(exitSpeed);
        return true;
      }

      // Continue the remainder of this step from the exit point, with the
      // reduced speed. The step's remaining time is what is left after the
      // distance already covered.
      const stepDistance = scratchSegFrom.distanceTo(scratchSegTo);
      const covered = scratchSegFrom.distanceTo(scratchExit);
      const remainingFraction = stepDistance > 1e-6 ? clamp01(1 - covered / stepDistance) : 0;

      p.velocity.copy(scratchDir).multiplyScalar(exitSpeed);
      p.position.copy(scratchExit).addScaledVector(p.velocity, dt * remainingFraction);

      scratchSegFrom.copy(scratchExit);
      scratchSegTo.copy(p.position);

      if (remainingFraction <= 1e-4) return false;
    }

    return false;
  }

  private applyCombatantHit(
    p: MutableProjectile,
    hit: MutableRaycastHit,
    speed: number,
    direction: THREE.Vector3,
  ): void {
    const zone = hit.zone;
    if (zone === null) return;

    const range = hit.point.distanceTo(p.spawnPosition);
    const damage = computeDamage(zone, range, speed, p.launchSpeed, p.cartridge);

    this.ctx.enemies?.applyHit(hit.enemyId, zone, damage, hit.point, direction, range);
  }

  private emitImpact(
    p: MutableProjectile,
    hit: MutableRaycastHit,
    speed: number,
    direction: THREE.Vector3,
    isExit: boolean,
  ): void {
    const energy = 0.5 * p.cartridge.mass * speed * speed;
    const payload: BallisticHit = {
      point: hit.point.clone(),
      normal: hit.normal.clone(),
      surface: hit.surface,
      distance: hit.point.distanceTo(p.spawnPosition),
      speed,
      energy,
      flightTime: p.timeAlive,
      fromPlayer: p.fromPlayer,
      suppressed: p.suppressed,
      enemyId: !isExit && hit.enemyId >= 0 ? hit.enemyId : undefined,
      zone: !isExit && hit.zone !== null ? hit.zone : undefined,
      direction: direction.clone(),
    };
    this.ctx.bus.emit('bullet.impact', payload);
  }

  /**
   * True closest approach of the traversed segment to the player's ear — not
   * the endpoint. Getting this wrong is the difference between incoming fire
   * that is terrifying and incoming fire that is noise.
   */
  private checkCrack(p: MutableProjectile): void {
    if (p.crackPlayed) return;
    const ear = this.ctx.player?.eye;
    if (!ear) return;

    const speed = p.velocity.length();
    if (speed <= p.cartridge.speedOfSound) return;

    scratchDelta.copy(p.position).sub(p.previous);
    const lengthSq = scratchDelta.lengthSq();
    if (lengthSq < 1e-12) return;

    scratchRel.copy(ear).sub(p.previous);
    const t = clamp01(scratchRel.dot(scratchDelta) / lengthSq);
    scratchClosest.copy(p.previous).addScaledVector(scratchDelta, t);

    const distance = scratchClosest.distanceTo(ear);
    if (distance > CRACK_RADIUS) return;

    // How far the round had flown when it reached that point.
    const travelAtClosest = p.distanceTravelled - Math.sqrt(lengthSq) * (1 - t);
    if (travelAtClosest < CRACK_MIN_TRAVEL) return;

    p.crackPlayed = true;
    this.ctx.bus.emit('bullet.crack', {
      point: scratchClosest.clone(),
      distance,
      fromPlayer: p.fromPlayer,
      direction: scratchDelta.clone().normalize(),
    });
  }

  private shouldCull(p: MutableProjectile): boolean {
    if (p.timeAlive >= PROJECTILE_MAX_LIFETIME) return true;
    if (p.velocity.lengthSq() <= PROJECTILE_MIN_SPEED * PROJECTILE_MIN_SPEED) return true;
    const q = p.position;
    if (q.x < -WORLD_HALF_EXTENT || q.x > WORLD_HALF_EXTENT) return true;
    if (q.z < -WORLD_HALF_EXTENT || q.z > WORLD_HALF_EXTENT) return true;
    if (q.y < WORLD_FLOOR || q.y > WORLD_CEILING) return true;
    return false;
  }

  private release(p: MutableProjectile): void {
    if (!p.alive) return;
    p.alive = false;
    this.live--;
    this.free.push(p.slot);
  }

  /** Kill every live round. Called on mission restart. */
  reset(): void {
    for (let i = 0; i < this.pool.length; i++) {
      const p = this.pool[i];
      if (p.alive) {
        p.alive = false;
        this.free.push(p.slot);
      }
    }
    this.live = 0;
    this.elapsed = 0;
    this.nextId = 1;
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.reset();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Terminal damage for one hit. Pure, so the debug panel and the self test can
 * ask the same question the solver answers.
 *
 *   damage = baseDamage * HIT_ZONES[zone].damageScale
 *          * rangeFalloff(range)          1.0 at damageFalloffStart, floor at End
 *          * retainedEnergyFactor(speed)
 *
 * The retained-energy term is applied as sqrt(E/E0) — the retained SPEED
 * fraction — deliberately. The raw energy ratio is (v/v0)^2, and multiplying
 * that by `falloff` squares a range dependency CARTRIDGE.damageFalloff*
 * already models: it drives a chest hit to ~84 damage at 400 m, under
 * AI.maxHealth, inside the mission's own 350-500 m engagement band. Applying
 * it once linearly gives the band the brief asks for — head and neck reliably
 * lethal across mission ranges, chest lethal but not always instant, limbs
 * wound and disable. selfTest() asserts that band.
 */
export function computeDamage(
  zone: HitZone,
  range: number,
  speed: number,
  launchSpeed: number,
  cartridge: CartridgeSpec = CARTRIDGE,
): number {
  const t = invLerp(cartridge.damageFalloffStart, cartridge.damageFalloffEnd, range);
  const falloff = lerp(1, cartridge.damageFalloffFloor, t);
  const energyFactor = clamp01(speed / launchSpeed);
  return cartridge.baseDamage * HIT_ZONES[zone].damageScale * falloff * energyFactor;
}

/**
 * Damage a clean hit would do at `distance`, using the solved trajectory for
 * the remaining velocity. For the debug panel and for design tuning.
 */
export function estimateDamage(
  distance: number,
  zone: HitZone,
  muzzleVelocity: number = CARTRIDGE.muzzleVelocity,
  suppressed = false,
): number {
  const v0 = effectiveMuzzleVelocity(muzzleVelocity, suppressed);
  const speed = speedAtDistance(distance, muzzleVelocity, suppressed);
  return computeDamage(zone, distance, speed, v0);
}

function copyHit(from: MutableRaycastHit, to: MutableRaycastHit): void {
  to.point.copy(from.point);
  to.normal.copy(from.normal);
  to.distance = from.distance;
  to.surface = from.surface;
  to.enemyId = from.enemyId;
  to.zone = from.zone;
  to.thickness = from.thickness;
}

/**
 * Rotate a normalised direction `dir` upward by `angle` radians about the
 * horizontal axis perpendicular to it. Allocation-free.
 */
export function elevateDirection(dir: THREE.Vector3, angle: number): THREE.Vector3 {
  if (angle === 0) return dir;
  scratchRight.copy(dir).cross(WORLD_UP);
  if (scratchRight.lengthSq() < 1e-10) return dir; // looking straight up/down
  scratchRight.normalize();
  scratchUp.copy(scratchRight).cross(dir).normalize();
  scratchLaunch
    .copy(dir)
    .multiplyScalar(Math.cos(angle))
    .addScaledVector(scratchUp, Math.sin(angle));
  return dir.copy(scratchLaunch).normalize();
}

// ---------------------------------------------------------------------------
// SELF TEST
// ---------------------------------------------------------------------------

export interface SelfTestCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface SelfTestReport {
  readonly pass: boolean;
  readonly checks: readonly SelfTestCheck[];
  readonly summary: string;
  /**
   * Set when the live drop table disagrees with REFERENCE_DROP_TABLE: the
   * dragK that WOULD reproduce the documented figures. Advisory only — this
   * module does not own core/constants.ts.
   */
  readonly suggestedDragK?: number;
  readonly notes: readonly string[];
}

const DROP_TOLERANCE = 0.15;

/**
 * Boot-time verification of the flight model. Cheap enough to run in dev
 * builds every launch (a few milliseconds).
 */
export function selfTest(): SelfTestReport {
  const checks: SelfTestCheck[] = [];
  const notes: string[] = [];
  const v0 = CARTRIDGE.muzzleVelocity;
  const zero = REFERENCE_ZERO_DISTANCE;

  // --- 1. drop table vs the documented figures ------------------------------
  let dropFailed = false;
  for (const [distance, expected] of REFERENCE_DROP_TABLE) {
    const actual = dropAt(distance, zero, v0, false);
    const error = Math.abs((actual - expected) / expected);
    const pass = error <= DROP_TOLERANCE;
    if (!pass) dropFailed = true;
    checks.push({
      name: `drop @ ${distance} m (${zero} m zero)`,
      pass,
      detail: `${actual.toFixed(3)} m vs ${expected.toFixed(2)} m documented — ${(error * 100).toFixed(1)}% error`,
    });
  }

  let suggestedDragK: number | undefined;
  if (dropFailed) {
    const anchor = REFERENCE_DROP_TABLE[2] ?? REFERENCE_DROP_TABLE[REFERENCE_DROP_TABLE.length - 1];
    suggestedDragK = solveDragKForReferenceTable(anchor[0], v0);
    notes.push(
      `CARTRIDGE.dragK = ${CARTRIDGE.dragK} does not reproduce the drop table documented in ` +
        `core/constants.ts. Reproducing the ${anchor[0]} m figure (${anchor[1]} m) with this ` +
        `integrator requires dragK ~ ${suggestedDragK.toFixed(7)}. core/constants.ts is not ` +
        `owned by weapon/ballistics.ts and has NOT been edited.`,
    );
    const impliedV0 =
      CARTRIDGE.muzzleVelocity * Math.sqrt(dropAt(anchor[0], zero, v0, false) / anchor[1]);
    notes.push(
      `Before changing dragK, check the table is reachable at all: under this drag model ` +
        `velocity retention is exp(-dragK*x), so dragK, muzzle velocity, time of flight and ` +
        `drop are mutually constrained and cannot be picked independently. The documented ` +
        `drops imply an effective muzzle velocity near ${impliedV0.toFixed(0)} m/s against a ` +
        `stated ${CARTRIDGE.muzzleVelocity} m/s; if those disagree badly, no dragK will ` +
        `satisfy the drop table AND the time-of-flight AND the retention target at once. ` +
        `Whichever numbers are chosen, the reticle stays honest: the zero, the holdover ` +
        `ladder and the flight model all come out of this one integrator.`,
    );
  }

  // --- 2. frame-rate independence ------------------------------------------
  const fpsCheck = frameRateIndependenceCheck();
  checks.push(fpsCheck);

  // --- 3. time of flight to 500 m ------------------------------------------
  const tof500 = estimateTimeOfFlight(500, v0, false, zero);
  checks.push({
    name: 'time of flight @ 500 m',
    pass: tof500 >= 0.6 && tof500 <= 0.8,
    detail: `${tof500.toFixed(3)} s (expected 0.60-0.80 s)`,
  });

  // --- 4. retained velocity at 500 m ---------------------------------------
  const speed500 = speedAtDistance(500, v0, false, zero);
  const retained = speed500 / v0;
  checks.push({
    name: 'velocity retention @ 500 m',
    pass: retained >= 0.6 && retained <= 0.75,
    detail: `${speed500.toFixed(0)} m/s = ${(retained * 100).toFixed(1)}% of muzzle (expected 60-75%)`,
  });

  // --- 5. the zero actually zeroes -----------------------------------------
  const atZero = dropAt(zero, zero, v0, false);
  checks.push({
    name: `zero solver lands on the aim line @ ${zero} m`,
    pass: Math.abs(atZero) < 0.01,
    detail: `${(atZero * 1000).toFixed(2)} mm off the line of sight`,
  });

  // --- 6. the holdover marks are real --------------------------------------
  checks.push(holdoverRoundTripCheck(500, zero, v0));
  checks.push(holdoverRoundTripCheck(700, zero, v0));

  // --- 7. the lethality band the brief asks for ----------------------------
  checks.push(lethalityCheck(MISSION_RANGE));

  const pass = checks.every((c) => c.pass);
  const failed = checks.filter((c) => !c.pass).length;
  const summary = pass
    ? `ballistics selfTest: ${checks.length}/${checks.length} checks passed.`
    : `ballistics selfTest: ${checks.length - failed}/${checks.length} checks passed, ${failed} failed.`;

  return { pass, checks, summary, suggestedDragK, notes };
}

/**
 * Steady 1/120 stepping versus an accumulator driven at a simulated, jittering
 * 30 FPS. Both consume the same number of FIXED_DT steps, so the impact point
 * must be bit-identical. This is the frame-rate-independence acceptance test.
 */
function frameRateIndependenceCheck(): SelfTestCheck {
  const STEPS = 240; // 2 s of flight
  const a = createPooledProjectile(0);
  const b = createPooledProjectile(1);
  const elevation = solveZeroAngle(REFERENCE_ZERO_DISTANCE, CARTRIDGE.muzzleVelocity, false);

  for (const p of [a, b]) {
    p.cartridge = CARTRIDGE;
    p.launchSpeed = CARTRIDGE.muzzleVelocity;
    p.position.set(0, 40, 0);
    p.previous.copy(p.position);
    p.spawnPosition.copy(p.position);
    p.velocity.set(0, 0, -1);
    elevateDirection(p.velocity, elevation);
    p.velocity.multiplyScalar(CARTRIDGE.muzzleVelocity);
    p.timeAlive = 0;
    p.alive = true;
  }

  const wind = new THREE.Vector3();

  // Reference: perfectly steady fixed stepping.
  let elapsedA = 0;
  for (let i = 0; i < STEPS; i++) {
    elapsedA += FIXED_DT;
    getWind(elapsedA, wind);
    a.previous.copy(a.position);
    integrateProjectile(a, FIXED_DT, wind.x, wind.y, wind.z);
  }

  // Under test: an accumulator fed jittering ~30 FPS frames.
  let elapsedB = 0;
  let accumulator = 0;
  let stepped = 0;
  let frame = 0;
  while (stepped < STEPS && frame < 4000) {
    // Deterministic jitter — never Math.random() in a verification path.
    const delta = (1 / 30) * (0.6 + 0.8 * (0.5 + 0.5 * Math.sin(frame * 2.399963)));
    accumulator += delta;
    frame++;
    while (accumulator >= FIXED_DT && stepped < STEPS) {
      accumulator -= FIXED_DT;
      elapsedB += FIXED_DT;
      getWind(elapsedB, wind);
      b.previous.copy(b.position);
      integrateProjectile(b, FIXED_DT, wind.x, wind.y, wind.z);
      stepped++;
    }
  }

  const drift = a.position.distanceTo(b.position);
  return {
    name: 'frame-rate independence (steady 120 Hz vs 30 FPS accumulator)',
    pass: drift === 0 && stepped === STEPS,
    detail:
      `${stepped} steps both paths, impact points differ by ${drift.toExponential(2)} m ` +
      `(a=${formatVec(a.position)}, b=${formatVec(b.position)})`,
  };
}

/**
 * Take the holdover the reticle would label at `distance`, launch at
 * zeroAngle + holdover, and confirm the round lands on the aim line. If this
 * fails, the hash marks lie.
 */
/**
 * Representative engagement range: the overwatch ridge in layout.ts sits about
 * 420 m from the compound centre, so the mission is fought at roughly 350-500 m.
 */
const MISSION_RANGE = 420;

/**
 * Head and neck reliably lethal at mission ranges, chest lethal, limbs wound
 * and disable rather than kill. This is a DESIGN assertion, not a physics one —
 * it is here because it is the thing a tuning change is most likely to break.
 */
function lethalityCheck(distance: number): SelfTestCheck {
  const hp = AI.maxHealth;
  const d = (zone: HitZone) => estimateDamage(distance, zone);
  const head = d(HitZone.Head);
  const neck = d(HitZone.Neck);
  const chest = d(HitZone.Chest);
  const leg = d(HitZone.LegLeft);
  const arm = d(HitZone.ArmRight);
  const pass = head >= hp && neck >= hp && chest >= hp && leg < hp && arm < hp;
  return {
    name: `lethality band @ ${distance} m (AI.maxHealth ${hp})`,
    pass,
    detail:
      `head ${head.toFixed(0)}, neck ${neck.toFixed(0)}, chest ${chest.toFixed(0)}, ` +
      `arm ${arm.toFixed(0)}, leg ${leg.toFixed(0)}`,
  };
}

function holdoverRoundTripCheck(distance: number, zero: number, v0: number): SelfTestCheck {
  const holdMrad = holdoverMradAt(distance, zero, v0, false);
  const elevation = solveZeroAngle(zero, v0, false) + holdMrad * MRAD;
  traceToDistance(CARTRIDGE.dragK, v0, elevation, distance, traceA);
  const miss = traceA.reached ? traceA.height : Number.NaN;
  return {
    name: `holding the ${distance} m mark hits at ${distance} m`,
    pass: Number.isFinite(miss) && Math.abs(miss) < 0.05,
    detail: `hold ${holdMrad.toFixed(2)} mrad -> ${(miss * 100).toFixed(1)} cm from the aim point`,
  };
}

function formatVec(v: THREE.Vector3): string {
  return `${v.x.toFixed(4)},${v.y.toFixed(4)},${v.z.toFixed(4)}`;
}
