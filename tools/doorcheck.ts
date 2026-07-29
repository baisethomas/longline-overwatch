/**
 * ============================================================================
 * DOORCHECK — headless doorway passability harness
 * ============================================================================
 *
 * WHY THIS EXISTS
 * ---------------
 * `buildFacade` in src/world/compound.ts cuts a wall into columns at opening
 * boundaries, then separately glazes every opening that carries a `glass` key.
 * It never tests openings AGAINST EACH OTHER. If a glazed window and a doorway
 * overlap in u/y, the hole is cut correctly — and then a pane of glass and a
 * steel frame are drawn straight across it. The result looks like a door, reads
 * like a door, and is completely solid to a navigation capsule.
 *
 * That is exactly what stranded the coordinator inside the admin block: the
 * south face's seven ground-floor windows step 4.8 m from u = -14.4, so i = 3
 * landed at u = 0.0, dead on the doorway. A `DOOR_CLEARANCE` clash test now
 * skips that window. This harness is the test that would have caught it in
 * seconds — and that will catch the next one.
 *
 * HOW IT WORKS
 * ------------
 * 1. Builds the real world headlessly — real Terrain, real buildCompound, real
 *    CollisionWorld. There is no canvas in Node, so materials come from a stub
 *    library handing back one plain MeshStandardMaterial; collision consumes
 *    geometry and Surface tags, not textures.
 *
 * 2. DISCOVERS doorways rather than trusting a hand-written list. For every
 *    walled building in layout STRUCTURES it sweeps each face with short
 *    horizontal rays at KNEE HEIGHT and records the contiguous open spans.
 *
 *    Knee height is the whole trick, and it is what keeps this test from being
 *    circular. Every window in the compound sills at base + 0.95 m or higher;
 *    every doorway starts at the floor. So a knee-height sweep sees the hole
 *    the mason cut and is completely blind to whatever glazing the facade
 *    builder later drew across it. Discovery says "there is a doorway here";
 *    the capsule walk says whether you can use it. A glazed-shut door is
 *    therefore found, and then fails — which is exactly the defect signature.
 *
 * 3. WALKS a navigation capsule of radius AI.radius and height 1.75 m through
 *    each discovered doorway using `collision.moveCapsule`, driven exactly the
 *    way ai/enemy.ts drives it: same radius, same 0.42 m step height, same
 *    30 Hz resolve cadence, sliding contacts and all. Inside -> threshold ->
 *    outside, then the reverse, because a guard has to be able to walk back in.
 *
 *    Each doorway also gets its CLEAR WIDTH measured at the wall plane, which
 *    separates the two ways a door can be unusable:
 *      CLASH     the masonry is cut 1.2 m wide but only 0.3 m of it is clear —
 *                something is drawn ACROSS the opening. The buildFacade defect.
 *      APPROACH  the opening is clear but the capsule still cannot get through —
 *                something is parked in FRONT of it. A different bug, and it
 *                deserves a different fix.
 *
 * 4. Backstop: any building a scripted route puts a person INSIDE (read from
 *    core/layout: the HVT's interior post and route, and every patrol waypoint)
 *    must have at least one passable doorway. Even if a door were glazed all
 *    the way to the floor and discovery missed it entirely, "the coordinator
 *    cannot leave the admin block" still fails the build.
 *
 * 5. NEGATIVE CONTROL. A test that never fails is not a test, and this one only
 *    ever runs against a compound that has already been fixed. So it rebuilds
 *    collision with the original defect re-injected — the exact pane that used
 *    to sit across the admin south door — and fails if it does not catch it.
 *
 * Exits non-zero on any failure, so it can gate a build.
 *
 * RUN
 * ---
 *   npx esbuild tools/doorcheck.ts --bundle --format=esm --platform=node \
 *     --outfile=/tmp/doorcheck.mjs --log-level=error \
 *     && node --max-old-space-size=4096 /tmp/doorcheck.mjs
 *
 * SCOPE
 * -----
 * Only `buildCompound` geometry is present. Props, vegetation and ground detail
 * are deliberately excluded: this harness answers "is the architecture
 * walkable", not "has someone parked a crate in the doorway". Add the other
 * builders to `build()` below if that second question ever needs an answer.
 */
import * as THREE from 'three';

import { AI, QUALITY } from '../src/core/constants';
import { GameContext } from '../src/core/context';
import { HVT, PATROLS, STRUCTURES, type StructureDef, type Vec2 } from '../src/core/layout';
import { QualityPreset, Surface } from '../src/core/types';
import type { ColliderEntry } from '../src/world/chunk';
import { MATERIAL_KEY_CONFIG } from '../src/materials/index';
import type { MaterialKey, MaterialLibrary } from '../src/materials/library';
import { CollisionWorld, createRaycastHit, createSweepResult } from '../src/world/collision';
import { buildCompound } from '../src/world/compound';
import { Terrain } from '../src/world/terrain';

// ---------------------------------------------------------------------------
// Harness constants
// ---------------------------------------------------------------------------

/** Navigation capsule. Radius is the AI's own; height is a standing guard. */
const CAPSULE_RADIUS = AI.radius;
const CAPSULE_HEIGHT = 1.75;
/** The step height ai/enemy.ts passes to moveCapsule. */
const STEP_HEIGHT = 0.42;

/**
 * Heights above the pad at which doorways are discovered. Both must be clear,
 * so a single stray rail cannot invent an opening. They must sit above the
 * floor slab (which tops out at base + 0.06 m) and below the lowest window
 * sill in the compound (admin ground floor, base + 0.95 m).
 */
const PROBE_HEIGHTS = [0.35, 0.62];

/** How far either side of the wall plane a discovery ray runs, metres. */
const PROBE_REACH = 0.55;
/** Sample spacing along a face during discovery, metres. */
const PROBE_STEP = 0.04;

/** Narrowest opening still worth calling a doorway. */
const MIN_DOOR_WIDTH = 0.7;
/** Above this an opening is a vehicle bay or an open side, not a doorway. */
const MAX_DOOR_WIDTH = 3.0;
/**
 * A face this open is not a wall with a door in it — it is an open-sided
 * shelter: the motor pool, the tower legs, the courtyard canopy. Skipped.
 */
const OPEN_FACE_FRACTION = 0.55;

/**
 * Only these kinds are walled buildings whose faces can carry a doorway. Guard
 * towers, the canopy, the gate sandbags and the fuel tanks have no facades —
 * sweeping their bounding boxes just finds the gaps around a cylinder in a
 * square footprint and calls them doors.
 */
const BUILDING_KINDS = new Set<StructureDef['kind']>([
  'admin',
  'barracks',
  'motorpool',
  'store',
  'ablution',
  'generator',
  'commsShelter',
]);

/**
 * Sample spacing when measuring the clear width of a doorway at capsule
 * height, metres.
 */
const CLEAR_STEP = 0.02;
/**
 * Narrowest opening a navigation capsule can be squeezed through: its own
 * diameter plus the collision skin either side. Below this the doorway itself
 * is obstructed — the facade-clash signature.
 */
const MIN_CLEAR_WIDTH = CAPSULE_RADIUS * 2 + 0.06;

/** Walk start distance inside the building, metres (clamped by the footprint). */
const INSIDE_DISTANCE = 4.0;
/** Walk end distance outside the building, metres. */
const OUTSIDE_DISTANCE = 3.0;
/** Capsule feet start this far above the pad; depenetration settles the rest. */
const FOOT_CLEARANCE = 0.12;

/** Resolve cadence: ai/enemy.ts sweeps every 4th 120 Hz fixed step. */
const WALK_DT = 4 / 120;
const WALK_SPEED = AI.walkSpeed;
/** Generous budget — a sliding capsule needs slack to work around an obstacle. */
const MAX_WALK_STEPS = 900;
/** How close to a waypoint counts as arrived, metres. */
const WAYPOINT_EPSILON = 0.3;

/**
 * Signed clearance beyond the wall plane that counts as "through the doorway":
 * capsule radius, plus half the thickest wall in the compound, plus daylight.
 * Deliberately measured against the wall plane and not against the destination,
 * so a bollard or a wash trough standing off the face is reported as a short
 * reach rather than as a door clash.
 */
const THROUGH_CLEARANCE = CAPSULE_RADIUS + 0.2 + 0.35;

// ---------------------------------------------------------------------------
// Node stubs: there is no DOM here
// ---------------------------------------------------------------------------

/** GameContext reads and writes user settings through localStorage. */
function installLocalStorageStub(): void {
  const store = new Map<string, string>();
  const shim = {
    get length(): number {
      return store.size;
    },
    key: (i: number): string | null => Array.from(store.keys())[i] ?? null,
    getItem: (k: string): string | null => store.get(k) ?? null,
    setItem: (k: string, v: string): void => void store.set(k, String(v)),
    removeItem: (k: string): void => void store.delete(k),
    clear: (): void => store.clear(),
  };
  (globalThis as unknown as Record<string, unknown>).localStorage = shim;
}

/**
 * Stub material library. Geometry and Surface tags are all collision consumes,
 * so every key maps to one shared plain material. `surfaceOf` delegates to the
 * real key table, so each collider's surface is exactly what it is in game.
 */
function createStubMaterials(): MaterialLibrary {
  const shared = new THREE.MeshStandardMaterial({ name: 'doorcheck-stub' });
  return {
    get: () => shared,
    variant: () => shared,
    surfaceOf: (key: MaterialKey): Surface => MATERIAL_KEY_CONFIG[key].surface,
    applyQuality: () => {},
    frameUpdate: () => {},
    dispose: () => shared.dispose(),
    textureMemoryMb: 0,
  };
}

// ---------------------------------------------------------------------------
// Faces and doorways
// ---------------------------------------------------------------------------

type FaceName = 'north' | 'south' | 'east' | 'west';

interface Face {
  readonly structure: StructureDef;
  readonly name: FaceName;
  /** Centre of the face on the ground plane. */
  readonly cx: number;
  readonly cz: number;
  /** Outward unit normal, axis aligned. */
  readonly nx: number;
  readonly nz: number;
  /** Along-face unit direction; u = 0 is the face centre. */
  readonly dirX: number;
  readonly dirZ: number;
  readonly length: number;
  /** Footprint depth measured along the normal, metres. */
  readonly depth: number;
  /** Pad height at the structure centre. */
  readonly base: number;
}

interface Doorway {
  readonly face: Face;
  /** Width of the hole in the masonry, from the knee-height sweep. */
  readonly width: number;
  /**
   * Width actually available to a standing capsule at the wall plane. A
   * doorway whose masonry is 1.2 m wide but whose clear width is 0.3 m has
   * something drawn across it — that is the facade-clash signature.
   */
  readonly clear: number;
  /** World position of the doorway centre, on the wall plane. */
  readonly x: number;
  readonly z: number;
  readonly label: string;
}

/**
 * The four faces of a structure's footprint, in `buildFacade`'s own convention:
 * dir = (nz, -nx), and u = 0 is always the middle of the face.
 */
function facesOf(s: StructureDef, base: number): Face[] {
  const [cx, cz] = s.position;
  const [sx, , sz] = s.size;
  const make = (name: FaceName, nx: number, nz: number): Face => ({
    structure: s,
    name,
    cx: cx + (nx * sx) / 2,
    cz: cz + (nz * sz) / 2,
    nx,
    nz,
    dirX: nz,
    dirZ: -nx,
    length: nx !== 0 ? sz : sx,
    depth: nx !== 0 ? sx : sz,
    base,
  });
  return [make('south', 0, 1), make('north', 0, -1), make('east', 1, 0), make('west', -1, 0)];
}

interface FaceSweep {
  readonly spans: { u0: number; u1: number }[];
  readonly openFraction: number;
}

/**
 * Sweep a face at knee height and return its contiguous open spans.
 *
 * Rays run only from just inside the wall to just outside it, so furniture,
 * wash troughs and crate stacks standing off the face can neither mask a real
 * opening nor invent a false one.
 */
function sweepFace(collision: CollisionWorld, face: Face): FaceSweep {
  const from = new THREE.Vector3();
  const to = new THREE.Vector3();
  const hit = createRaycastHit();

  const half = face.length / 2;
  const samples = Math.max(2, Math.round(face.length / PROBE_STEP));
  const open: boolean[] = new Array(samples);
  let openCount = 0;

  for (let i = 0; i < samples; i++) {
    const u = -half + ((i + 0.5) * face.length) / samples;
    const px = face.cx + face.dirX * u;
    const pz = face.cz + face.dirZ * u;
    let clear = true;
    for (const dy of PROBE_HEIGHTS) {
      const y = face.base + dy;
      from.set(px - face.nx * PROBE_REACH, y, pz - face.nz * PROBE_REACH);
      to.set(px + face.nx * PROBE_REACH, y, pz + face.nz * PROBE_REACH);
      if (collision.castSegment(from, to, undefined, hit)) {
        clear = false;
        break;
      }
    }
    open[i] = clear;
    if (clear) openCount++;
  }

  const spans: { u0: number; u1: number }[] = [];
  let runStart = -1;
  for (let i = 0; i <= samples; i++) {
    const isOpen = i < samples && open[i];
    if (isOpen && runStart < 0) runStart = i;
    if (!isOpen && runStart >= 0) {
      spans.push({
        u0: -half + (runStart * face.length) / samples,
        u1: -half + (i * face.length) / samples,
      });
      runStart = -1;
    }
  }
  return { spans, openFraction: openCount / samples };
}

const ZERO_DELTA = new THREE.Vector3(0, 0, 0);
const scratchSweep = createSweepResult();
const scratchAt = new THREE.Vector3();

/**
 * True if a standing capsule placed here overlaps anything. A zero-delta
 * `moveCapsule` runs the same depenetration the AI runs every step, so a
 * position it has to push out of is a position the AI cannot occupy.
 */
function capsuleBlocked(collision: CollisionWorld, x: number, y: number, z: number): boolean {
  scratchAt.set(x, y, z);
  const result = collision.moveCapsule(
    scratchAt,
    ZERO_DELTA,
    CAPSULE_RADIUS,
    CAPSULE_HEIGHT,
    STEP_HEIGHT,
    scratchSweep,
  );
  return Math.hypot(result.position.x - x, result.position.z - z) > 0.01;
}

/**
 * Width of the doorway available to a standing capsule, measured at the wall
 * plane. The capsule spans +-0.32 m along the face normal there, which reaches
 * through the whole reveal, so a pane recessed 0.24 m behind the face and its
 * steel frame are both caught.
 *
 * Returns the widest run of legal capsule centres inside the opening, grown by
 * the capsule's own diameter — i.e. the effective clear width of the hole.
 */
function clearWidth(collision: CollisionWorld, face: Face, uc: number, width: number): number {
  const y = face.base + FOOT_CLEARANCE;
  const half = width / 2 + 0.3;
  const samples = Math.max(2, Math.round((half * 2) / CLEAR_STEP));
  let best = 0;
  let run = 0;
  for (let i = 0; i < samples; i++) {
    const u = uc - half + ((i + 0.5) * half * 2) / samples;
    const x = face.cx + face.dirX * u;
    const z = face.cz + face.dirZ * u;
    if (capsuleBlocked(collision, x, y, z)) {
      run = 0;
      continue;
    }
    run += (half * 2) / samples;
    if (run > best) best = run;
  }
  return best <= 0 ? 0 : Math.min(width, best + CAPSULE_RADIUS * 2);
}

interface Discovery {
  readonly doorways: Doorway[];
  /** Buildings with at least one wide-open face — open-sided, not enclosed. */
  readonly openSided: string[];
  /** Enclosed buildings the sweep found no doorway-sized opening in at all. */
  readonly sealed: string[];
}

function discover(collision: CollisionWorld, terrain: Terrain): Discovery {
  const doorways: Doorway[] = [];
  const openSided: string[] = [];
  const sealed: string[] = [];

  for (const s of STRUCTURES) {
    if (!BUILDING_KINDS.has(s.kind)) continue;
    const base = terrain.heightAt(s.position[0], s.position[1]);
    let anyOpenFace = false;
    const found: Doorway[] = [];

    for (const face of facesOf(s, base)) {
      const sweep = sweepFace(collision, face);
      if (sweep.openFraction > OPEN_FACE_FRACTION) {
        anyOpenFace = true;
        continue;
      }
      for (const span of sweep.spans) {
        const width = span.u1 - span.u0;
        if (width < MIN_DOOR_WIDTH || width > MAX_DOOR_WIDTH) continue;
        const uc = (span.u0 + span.u1) / 2;
        found.push({
          face,
          width,
          clear: clearWidth(collision, face, uc, width),
          x: face.cx + face.dirX * uc,
          z: face.cz + face.dirZ * uc,
          label: `${s.id} ${face.name}`,
        });
      }
    }

    if (anyOpenFace) openSided.push(s.id);
    else if (found.length === 0) sealed.push(s.id);
    for (const d of found) doorways.push(d);
  }

  return { doorways, openSided, sealed };
}

// ---------------------------------------------------------------------------
// Which buildings MUST be enterable
// ---------------------------------------------------------------------------

/**
 * Structures a scripted route puts a person inside. Read straight out of
 * core/layout so this cannot drift: if the HVT works in a building or a patrol
 * walks through it, that building needs a door that opens.
 *
 * Waypoints carrying an explicit `y` are tower decks and rooftops reached by a
 * ladder, not by a doorway, so they are ignored.
 */
function occupiedStructureIds(): Set<string> {
  const points: Vec2[] = [HVT.interiorPost];
  for (const step of HVT.route) points.push(step.at);
  for (const step of HVT.fleeRoute) points.push(step.at);
  for (const patrol of PATROLS) {
    for (const wp of patrol.waypoints) {
      if (wp.y === undefined) points.push(wp.at);
    }
  }

  const ids = new Set<string>();
  for (const s of STRUCTURES) {
    if (!BUILDING_KINDS.has(s.kind)) continue;
    const [cx, cz] = s.position;
    const [sx, , sz] = s.size;
    for (const [px, pz] of points) {
      // Inset so a waypoint hugging an outside wall does not count as indoors.
      if (Math.abs(px - cx) < sx / 2 - 0.5 && Math.abs(pz - cz) < sz / 2 - 0.5) {
        ids.add(s.id);
        break;
      }
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// The capsule walk
// ---------------------------------------------------------------------------

interface WalkResult {
  /** Did the capsule finish on the far side of the wall plane, and clear of it? */
  readonly through: boolean;
  /** Distance from the final position to the requested destination, metres. */
  readonly reach: number;
  /** Substeps in which moveCapsule reported a blocking wall contact. */
  readonly contacts: number;
  readonly end: THREE.Vector3;
  readonly steps: number;
}

/**
 * Walk the capsule along a waypoint chain, driving `moveCapsule` the way
 * ai/enemy.ts does: a flat horizontal delta at walk speed, the AI's radius and
 * step height, contacts resolved by sliding rather than by stopping dead.
 */
function walk(
  collision: CollisionWorld,
  door: Doorway,
  start: THREE.Vector3,
  waypoints: readonly THREE.Vector3[],
): WalkResult {
  const pos = start.clone();
  const delta = new THREE.Vector3();
  const sweep = createSweepResult();
  const stride = WALK_SPEED * WALK_DT;

  let contacts = 0;
  let steps = 0;
  let wp = 0;

  while (wp < waypoints.length && steps < MAX_WALK_STEPS) {
    const target = waypoints[wp];
    const dx = target.x - pos.x;
    const dz = target.z - pos.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= WAYPOINT_EPSILON) {
      wp++;
      continue;
    }
    const scale = Math.min(stride, distance) / distance;
    delta.set(dx * scale, 0, dz * scale);
    const result = collision.moveCapsule(
      pos,
      delta,
      CAPSULE_RADIUS,
      CAPSULE_HEIGHT,
      STEP_HEIGHT,
      sweep,
    );
    pos.copy(result.position);
    if (result.hitWall) contacts++;
    steps++;
  }

  // Signed distance from the wall plane along the outward normal; positive is
  // outside the building.
  const signed = (pos.x - door.x) * door.face.nx + (pos.z - door.z) * door.face.nz;
  const goal = waypoints[waypoints.length - 1];
  const outbound = (goal.x - door.x) * door.face.nx + (goal.z - door.z) * door.face.nz > 0;

  return {
    through: outbound ? signed > THROUGH_CLEARANCE : signed < -THROUGH_CLEARANCE,
    reach: Math.hypot(goal.x - pos.x, goal.z - pos.z),
    contacts,
    end: pos,
    steps,
  };
}

/** Inside / threshold / outside points for a doorway, in world space. */
function walkPoints(door: Doorway): {
  inside: THREE.Vector3;
  threshold: THREE.Vector3;
  outside: THREE.Vector3;
} {
  const { face } = door;
  // Never start beyond the far wall of a shallow building.
  const inset = Math.min(INSIDE_DISTANCE, Math.max(1.2, face.depth / 2 - 0.7));
  const y = face.base + FOOT_CLEARANCE;
  return {
    inside: new THREE.Vector3(door.x - face.nx * inset, y, door.z - face.nz * inset),
    threshold: new THREE.Vector3(door.x, y, door.z),
    outside: new THREE.Vector3(
      door.x + face.nx * OUTSIDE_DISTANCE,
      y,
      door.z + face.nz * OUTSIDE_DISTANCE,
    ),
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const num = (n: number, w: number, d: number): string => n.toFixed(d).padStart(w);
const pad = (s: string, w: number): string => (s.length >= w ? s : s + ' '.repeat(w - s.length));

/**
 * PASS            walkable both ways.
 * CLASH           the opening itself is obstructed at capsule height — the
 *                 buildFacade window-over-door defect.
 * APPROACH        the opening is clear, but the capsule cannot get to or away
 *                 from it: something is parked against the face outside, or the
 *                 room inside is boxed in.
 */
type Verdict = 'PASS' | 'CLASH' | 'APPROACH';

interface DoorReport {
  readonly door: Doorway;
  readonly out: WalkResult;
  readonly back: WalkResult;
  readonly verdict: Verdict;
}

function verdictOf(door: Doorway, out: WalkResult, back: WalkResult): Verdict {
  if (door.clear < MIN_CLEAR_WIDTH) return 'CLASH';
  return out.through && back.through ? 'PASS' : 'APPROACH';
}

interface BuiltWorld {
  readonly terrain: Terrain;
  readonly colliders: readonly ColliderEntry[];
}

function build(): BuiltWorld {
  installLocalStorageStub();
  const ctx = new GameContext();
  const materials = createStubMaterials();

  const terrain = new Terrain({ quality: QUALITY[QualityPreset.High], material: null });
  const chunk = buildCompound(ctx, materials, terrain);
  return { terrain, colliders: chunk.colliders };
}

/** A collision world over the compound, optionally with extra geometry added. */
function collisionOver(world: BuiltWorld, extra?: ColliderEntry): CollisionWorld {
  const collision = new CollisionWorld({ terrain: world.terrain });
  for (const entry of world.colliders) {
    collision.addStatic(entry.object, entry.surface, entry.thickness);
  }
  if (extra) collision.addStatic(extra.object, extra.surface, extra.thickness);
  collision.rebuild();
  return collision;
}

/**
 * Negative control. A test that never fails is not a test, and this one only
 * ever sees a compound that has already been fixed — so re-create the original
 * defect on purpose and prove the detector still fires.
 *
 * The synthetic pane is the exact geometry buildFacade drew before the
 * DOOR_CLEARANCE fix: the i = 3 ground-floor window, 2.1 m wide, base + 0.95 to
 * base + 2.55, recessed 0.24 m, centred on the admin south doorway.
 */
function negativeControl(world: BuiltWorld): { fired: boolean; detail: string } {
  const admin = STRUCTURES.find((s) => s.id === 'admin');
  if (!admin) return { fired: false, detail: 'admin block missing from STRUCTURES' };

  const base = world.terrain.heightAt(admin.position[0], admin.position[1]);
  const doorX = admin.position[0];
  const doorZ = admin.position[1] + admin.size[2] / 2;

  const pane = new THREE.Mesh(new THREE.BoxGeometry(2.1, 1.6, 0.01));
  pane.position.set(doorX, base + 1.75, doorZ - 0.24);
  pane.updateMatrixWorld(true);

  const collision = collisionOver(world, { object: pane, surface: Surface.Glass });
  const face = facesOf(admin, base).find((f) => f.name === 'south');
  if (!face) return { fired: false, detail: 'south face not derived' };

  const sweep = sweepFace(collision, face);
  const span = sweep.spans
    .map((s) => ({ s, width: s.u1 - s.u0 }))
    .filter((c) => c.width >= MIN_DOOR_WIDTH && c.width <= MAX_DOOR_WIDTH)
    .find((c) => Math.abs((c.s.u0 + c.s.u1) / 2) < 0.5);

  pane.geometry.dispose();
  if (!span) {
    return { fired: false, detail: 'knee-height sweep lost the admin south doorway' };
  }
  const uc = (span.s.u0 + span.s.u1) / 2;
  const clear = clearWidth(collision, face, uc, span.width);
  return {
    fired: clear < MIN_CLEAR_WIDTH,
    detail:
      `doorway still cut ${span.width.toFixed(2)} m wide, ` +
      `clear width collapses to ${clear.toFixed(2)} m`,
  };
}

function main(): number {
  const t0 = Date.now();
  const world = build();
  const collision = collisionOver(world);
  const terrain = world.terrain;

  console.log('LONGLINE / OVERWATCH — doorway passability harness');
  console.log(
    `world built in ${Date.now() - t0} ms · ${world.colliders.length} compound colliders · ` +
      `${collision.triangleCount} triangles`,
  );
  console.log(
    `capsule: radius ${CAPSULE_RADIUS} m · height ${CAPSULE_HEIGHT} m · step ${STEP_HEIGHT} m`,
  );

  const { doorways, openSided, sealed } = discover(collision, terrain);
  console.log(
    `\ndiscovered ${doorways.length} doorway-sized openings at knee height ` +
      `(${PROBE_HEIGHTS.map((h) => `+${h.toFixed(2)}`).join(' / ')} m above pad)`,
  );
  if (openSided.length > 0) {
    console.log(`open-sided, no walls to check: ${openSided.sort().join(', ')}`);
  }
  if (sealed.length > 0) {
    console.log(`sealed (no knee-height opening at all): ${sealed.sort().join(', ')}`);
  }
  console.log('');

  const reports: DoorReport[] = [];
  for (const door of doorways) {
    const p = walkPoints(door);
    const out = walk(collision, door, p.inside, [p.threshold, p.outside]);
    const back = walk(collision, door, p.outside, [p.threshold, p.inside]);
    reports.push({ door, out, back, verdict: verdictOf(door, out, back) });
  }

  const head =
    `${pad('DOORWAY', 18)} ${pad('AT (x, z)', 15)} ${pad('CUT', 5)} ${pad('CLEAR', 5)} | ` +
    `${pad('OUT', 4)} ${pad('END (x, z)', 15)} ${pad('REACH', 6)} ${pad('HITS', 4)} | ` +
    `${pad('IN', 4)} ${pad('END (x, z)', 15)} ${pad('REACH', 6)} ${pad('HITS', 4)} | VERDICT`;
  console.log(head);
  console.log('-'.repeat(head.length));
  for (const r of reports) {
    const d = r.door;
    console.log(
      `${pad(d.label, 18)} ${pad(`${num(d.x, 6, 1)},${num(d.z, 6, 1)}`, 15)} ` +
        `${pad(num(d.width, 4, 2), 5)} ${pad(num(d.clear, 4, 2), 5)} | ` +
        `${pad(r.out.through ? 'ok' : 'no', 4)} ` +
        `${pad(`${num(r.out.end.x, 6, 1)},${num(r.out.end.z, 6, 1)}`, 15)} ` +
        `${pad(num(r.out.reach, 5, 2), 6)} ${pad(String(r.out.contacts), 4)} | ` +
        `${pad(r.back.through ? 'ok' : 'no', 4)} ` +
        `${pad(`${num(r.back.end.x, 6, 1)},${num(r.back.end.z, 6, 1)}`, 15)} ` +
        `${pad(num(r.back.reach, 5, 2), 6)} ${pad(String(r.back.contacts), 4)} | ` +
        `${r.verdict}`,
    );
  }
  console.log('');
  console.log(
    'CUT = width of the hole in the masonry at knee height. ' +
      'CLEAR = width usable by a standing capsule at the wall plane.',
  );
  console.log(
    'REACH = metres still short of the far waypoint. HITS = substeps with a blocking contact.\n',
  );

  const failures: string[] = [];
  for (const r of reports) {
    const d = r.door;
    const at = `(${d.x.toFixed(1)}, ${d.z.toFixed(1)})`;
    if (r.verdict === 'CLASH') {
      failures.push(
        `${d.label}: FACADE CLASH at ${at}. The masonry is cut ${d.width.toFixed(2)} m wide, ` +
          `but only ${d.clear.toFixed(2)} m of it is clear at capsule height ` +
          `(need ${MIN_CLEAR_WIDTH.toFixed(2)} m). Something is drawn across the opening above ` +
          `the sill line — the buildFacade window-over-door signature.`,
      );
    } else if (r.verdict === 'APPROACH') {
      const dir =
        !r.out.through && !r.back.through
          ? 'in either direction'
          : !r.out.through
            ? 'outbound'
            : 'inbound';
      const stuck = !r.out.through ? r.out : r.back;
      failures.push(
        `${d.label}: APPROACH BLOCKED at ${at}. The opening itself is clear ` +
          `(${d.clear.toFixed(2)} m), but the capsule cannot get through ${dir} — ` +
          `it stalls ${stuck.reach.toFixed(2)} m short after ${stuck.steps} substeps and ` +
          `${stuck.contacts} blocking contacts. Something is standing off the face, ` +
          `not drawn across it.`,
      );
    }
  }

  // Backstop: a building somebody is scripted to be inside must be enterable.
  const passableIds = new Set<string>();
  for (const r of reports) {
    if (r.verdict === 'PASS') passableIds.add(r.door.face.structure.id);
  }
  const openSidedIds = new Set(openSided);
  const occupied = Array.from(occupiedStructureIds())
    .filter((id) => !openSidedIds.has(id))
    .sort();
  console.log(`walled buildings a scripted route enters: ${occupied.join(', ') || '(none)'}`);
  for (const id of occupied) {
    if (passableIds.has(id)) continue;
    failures.push(
      `${id}: a scripted route puts a person inside, but the building has no passable ` +
        `doorway — they can never get out.`,
    );
  }

  // The specific regression that started all this.
  const admin = STRUCTURES.find((s) => s.id === 'admin');
  if (admin) {
    const base = terrain.heightAt(admin.position[0], admin.position[1]);
    const doorZ = admin.position[1] + admin.size[2] / 2;
    const from = new THREE.Vector3(admin.position[0], base + 1.4, doorZ - 3);
    const to = new THREE.Vector3(admin.position[0], base + 1.4, doorZ + 3);
    const clear = collision.hasLineOfSight(from, to);
    console.log(
      `admin south doorway sanity ray (${from.x}, ${from.y.toFixed(2)}, ${from.z}) -> ` +
        `(${to.x}, ${to.y.toFixed(2)}, ${to.z}): ${clear ? 'CLEAR' : 'BLOCKED'}`,
    );
    if (!clear) {
      failures.push(
        'admin south doorway sanity ray is blocked — the DOOR_CLEARANCE fix has regressed.',
      );
    }
  }

  // Prove the detector is live by re-creating the original defect.
  const control = negativeControl(world);
  console.log(
    `negative control (synthetic pane over the admin south door): ` +
      `${control.fired ? 'DETECTED' : 'MISSED'} — ${control.detail}`,
  );
  if (!control.fired) {
    failures.push(
      'negative control did not fire — the harness cannot see a glazed-over doorway, ' +
        'so a PASS above proves nothing. Fix the harness before trusting it.',
    );
  }

  const passed = reports.filter((r) => r.verdict === 'PASS').length;
  const clashes = reports.filter((r) => r.verdict === 'CLASH').length;
  console.log(
    `\n${passed} / ${reports.length} doorways walkable both ways · ` +
      `${clashes} facade clash(es) · ${reports.length - passed - clashes} blocked approach(es)`,
  );
  if (failures.length === 0) {
    console.log('RESULT: PASS — every discovered doorway is walkable both ways.');
    return 0;
  }
  console.log(`RESULT: FAIL — ${failures.length} problem(s)`);
  for (const line of failures) console.log(`  · ${line}`);
  return 1;
}

// No @types/node in this project, so reach the exit code through globalThis
// rather than declaring an ambient `process`.
(globalThis as unknown as { process: { exitCode: number } }).process.exitCode = main();
