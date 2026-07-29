/**
 * ============================================================================
 * THE FIGURE — procedural human, built and animated entirely in code.
 * ============================================================================
 *
 * Nine of these carry the whole human presence of the level, and they are
 * looked at through a 12x scope from 400 m. At that range a man subtends about
 * fifty pixels. Facial detail is invisible; SILHOUETTE is the entire read —
 * the break of a coat against the shoulder line, the angle of a slung carbine,
 * the shape of a boonie brim. Triangles are spent accordingly.
 *
 * CONSTRUCTION
 *   A real skeleton of Object3D nodes (pelvis, two spine links, chest, neck,
 *   head, clavicle/upper arm/forearm/hand and thigh/shin/foot per side) with
 *   rigid geometry parented to the bones. No skinning: at this scale rigid
 *   parenting is cheaper, exactly controllable, and the joint seams are under
 *   a pixel. Everything that shares a bone AND a material is merged into one
 *   mesh, so a full-detail figure is sixteen draw calls and a distant one is
 *   four — the LOD tables collapse whole bones into their parents and the
 *   geometry is re-expressed in the host bone's rest frame at build time.
 *
 * ANIMATION
 *   A gait system, not clips. A phase accumulator driven by ground speed feeds
 *   a foot-target trajectory: during stance the foot travels backwards in body
 *   space at exactly the body's forward speed, which is the one constraint
 *   that separates a believable walk from a skating one. Swing is a cubic
 *   Hermite whose end tangents match the stance velocity, so toe-off drags and
 *   heel-strike decelerates the way a real foot does. Hip, knee and ankle come
 *   out of two-bone IK against those targets; the pelvis height is then solved
 *   DOWN from the plant so the stance leg never over-extends — that solve is
 *   what produces the characteristic double dip of a walking pelvis for free.
 *
 *   Gait states crossfade through their parameters rather than their output,
 *   so there is no pop and no blend tree. Look direction is distributed across
 *   spine, chest, neck and head with a human neck limit; past that limit the
 *   whole body turns. Injury shortens the stance phase on the injured side and
 *   hunches the spine.
 *
 * DEATH
 *   A small verlet chain over eleven joint particles with distance, ground and
 *   knee-direction constraints, seeded with an impulse away from the round and
 *   a per-zone collapse signature. Bodies come to rest, stay there, and are
 *   permanent evidence.
 *
 * All state advances in update(), which the AI calls from the FIXED step.
 * Nothing here allocates after construction.
 * ============================================================================
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { RENDER_ORDER } from '../core/constants';
import { Rng } from '../core/rng';
import { HitZone } from '../core/types';
import {
  angleDelta,
  clamp,
  clamp01,
  damp,
  dampAngle,
  lerp,
  rad,
  smoothstep,
  wrapAngle,
} from '../core/units';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import {
  FigureGait,
  type Figure,
  type FigureOptions,
  type FigurePose,
  type FigureZone,
} from './figureTypes';

// ---------------------------------------------------------------------------
// Module scratch. Every figure shares these; update() is synchronous.
// ---------------------------------------------------------------------------

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _mA = new THREE.Matrix4();
const _mB = new THREE.Matrix4();
const _ikDir = new THREE.Vector3();
const _ikAxis = new THREE.Vector3();
const _ikBone = new THREE.Vector3();
const _ikX = new THREE.Vector3();
const _ikY = new THREE.Vector3();
const _ikZ = new THREE.Vector3();
const _basis = new THREE.Matrix4();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const FALLBACK_REF = new THREE.Vector3(0, 0, -1);
const FALLBACK_REF2 = new THREE.Vector3(1, 0, 0);

// ---------------------------------------------------------------------------
// Bone table
// ---------------------------------------------------------------------------

const B_PELVIS = 0;
const B_SPINE1 = 1;
const B_SPINE2 = 2;
const B_CHEST = 3;
const B_NECK = 4;
const B_HEAD = 5;
/** +side */
const B_CLAV = 6;
const B_UPPERARM = 8;
const B_FOREARM = 10;
const B_HAND = 12;
const B_THIGH = 14;
const B_SHIN = 16;
const B_FOOT = 18;
const B_WEAPON = 20;
const B_COAT = 21;
const B_COUNT = 23;

const LEFT = 0;
const RIGHT = 1;

/** Parent bone of each bone; -1 means the figure root. */
const BONE_PARENT: readonly number[] = (() => {
  const p = new Array<number>(B_COUNT).fill(-1);
  p[B_PELVIS] = -1;
  p[B_SPINE1] = B_PELVIS;
  p[B_SPINE2] = B_SPINE1;
  p[B_CHEST] = B_SPINE2;
  p[B_NECK] = B_CHEST;
  p[B_HEAD] = B_NECK;
  for (let s = 0; s < 2; s++) {
    p[B_CLAV + s] = B_CHEST;
    p[B_UPPERARM + s] = B_CLAV + s;
    p[B_FOREARM + s] = B_UPPERARM + s;
    p[B_HAND + s] = B_FOREARM + s;
    p[B_THIGH + s] = B_PELVIS;
    p[B_SHIN + s] = B_THIGH + s;
    p[B_FOOT + s] = B_SHIN + s;
    p[B_COAT + s] = B_CHEST;
  }
  p[B_WEAPON] = B_CHEST;
  return p;
})();

const BONE_NAMES: readonly string[] = [
  'pelvis',
  'spine1',
  'spine2',
  'chest',
  'neck',
  'head',
  'clav_l',
  'clav_r',
  'upperarm_l',
  'upperarm_r',
  'forearm_l',
  'forearm_r',
  'hand_l',
  'hand_r',
  'thigh_l',
  'thigh_r',
  'shin_l',
  'shin_r',
  'foot_l',
  'foot_r',
  'weapon',
  'coat_l',
  'coat_r',
];

/**
 * Which bone actually carries a part's geometry, per LOD. Collapsing a bone
 * into its parent removes a draw call and costs only the articulation of that
 * joint — at LOD 1 an elbow is a third of a pixel.
 */
const LOD_HOST: readonly (readonly number[])[] = [
  // lod 0 — everything articulates.
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
  // lod 1 — spine rigid, elbows and ankles rigid.
  [0, 3, 3, 3, 5, 5, 3, 3, 8, 9, 8, 9, 8, 9, 14, 15, 16, 17, 16, 17, 20, 21, 22],
  // lod 2 — one torso block, one block per leg, the weapon, the coat.
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 14, 15, 14, 15, 14, 15, 20, 21, 22],
];

// ---------------------------------------------------------------------------
// Proportions, as fractions of standing height. Anthropometric-ish, tuned so
// the eye lands on AI.eyeHeightStand for a 1.78 m figure.
// ---------------------------------------------------------------------------

const P_HIP = 0.525;
const P_SPINE1 = 0.055;
const P_SPINE2 = 0.062;
const P_CHEST = 0.073;
const P_NECK = 0.105;
const P_HEAD = 0.032;
const P_CLAV_X = 0.028;
const P_CLAV_Y = 0.088;
const P_SHOULDER_X = 0.088;
const P_UPPERARM = 0.186;
const P_FOREARM = 0.146;
const P_HAND = 0.108;
const P_HIP_X = 0.052;
const P_THIGH = 0.24;
const P_SHIN = 0.246;
const P_ANKLE = 0.039;
const P_EYE_UP = 0.079;
const P_EYE_FWD = 0.072;

// Look distribution limits. Past the sum of these the whole body turns.
const SPINE_YAW_LIMIT = rad(19);
const CHEST_YAW_LIMIT = rad(40);
const NECK_YAW_LIMIT = rad(64);
/** How far the shoulder alone can swing a mounted weapon off the chest line. */
const AIM_YAW_LIMIT = rad(22);
const AIM_PITCH_LIMIT = rad(38);
const SPINE_PITCH_LIMIT = rad(12);
const CHEST_PITCH_LIMIT = rad(24);
const NECK_PITCH_LIMIT = rad(46);

const STYLE_HALF_LIFE = 0.1;
const YAW_HALF_LIFE = 0.075;

// ---------------------------------------------------------------------------
// Gait style vector. Crossfading happens HERE — parameters, not output — which
// is why there is no blend tree and no pop.
// ---------------------------------------------------------------------------

const S_DUTY = 0;
const S_FOOTLIFT = 1;
const S_STANCEW = 2;
const S_CROUCH = 3;
const S_LEAN = 4;
const S_BOB = 5;
const S_SWAY = 6;
const S_HUNCH = 7;
const S_ARMUP = 8;
const S_ARMWEAPON = 9;
const S_WLOW = 10;
const S_WACROSS = 11;
const S_WSHOULDER = 12;
const S_ARMSWING = 13;
const S_STRIDE = 14;
const S_SHRUG = 15;
/** Fraction of the stance excursion that lies AHEAD of the hip. */
const S_PLANTBIAS = 16;
const S_COUNT = 17;

//                     duty lift stW crch lean  bob  sway hnch aUp aWpn  low acr shl swng strd shrg bias
const ST_IDLE =        [0.92,0.02,1.00,0.00,0.015,0.004,0.012,0.00,0,1, 0.85,0.15,0.00,0.10,1.00,0.00,0.50];
const ST_WALK =        [0.62,0.10,0.95,0.00,0.050,0.020,0.028,0.00,0,1, 0.35,0.65,0.00,0.55,1.00,0.00,0.50];
const ST_RUN =         [0.32,0.26,0.82,0.00,0.230,0.052,0.020,0.12,0,1, 0.00,1.00,0.00,0.85,1.10,0.04,0.32];
const ST_CROUCH_IDLE = [0.92,0.03,1.30,0.75,0.200,0.004,0.010,0.25,0,1, 0.00,0.35,0.65,0.10,0.80,0.05,0.50];
const ST_CROUCH_WALK = [0.68,0.06,1.30,0.70,0.260,0.012,0.016,0.30,0,1, 0.00,0.45,0.55,0.30,0.70,0.05,0.45];
const ST_ALERT =       [0.66,0.09,1.10,0.12,0.100,0.018,0.022,0.05,0,1, 0.00,0.15,0.85,0.25,0.92,0.06,0.48];
const ST_AIM =         [0.90,0.03,1.15,0.06,0.130,0.004,0.008,0.06,0,1, 0.00,0.00,1.00,0.05,0.85,0.11,0.50];
const ST_COWER =       [0.95,0.02,1.35,0.85,0.420,0.006,0.014,0.95,1,0, 1.00,0.00,0.00,0.05,0.60,0.16,0.50];

const GAIT_STYLES: Record<FigureGait, readonly number[]> = {
  [FigureGait.Idle]: ST_IDLE,
  [FigureGait.Walk]: ST_WALK,
  [FigureGait.Run]: ST_RUN,
  [FigureGait.CrouchIdle]: ST_CROUCH_IDLE,
  [FigureGait.CrouchWalk]: ST_CROUCH_WALK,
  [FigureGait.Alert]: ST_ALERT,
  [FigureGait.Aim]: ST_AIM,
  [FigureGait.Cower]: ST_COWER,
  [FigureGait.Dead]: ST_IDLE,
};

// ---------------------------------------------------------------------------
// Weapon carry anchors, in chest space, scaled by height. The weapon's local
// frame is -Z down the bore, +Y up the rail, origin at the receiver.
// ---------------------------------------------------------------------------

interface Anchor {
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

const ANCHOR_LOW: Anchor = { px: 0.062, py: -0.135, pz: -0.088, rx: -0.72, ry: 0.2, rz: 0.16 };
const ANCHOR_ACROSS: Anchor = { px: 0.03, py: -0.055, pz: -0.1, rx: -0.42, ry: 0.5, rz: -0.12 };
const ANCHOR_SHOULDER: Anchor = { px: 0.062, py: 0.2, pz: -0.36, rx: 0, ry: 0, rz: 0.03 };

// Wrist targets in weapon space (where the wrist sits, not the palm).
const GRIP_REAR_X = 0.022;
const GRIP_REAR_Y = -0.15;
const GRIP_REAR_Z = 0.152;
const GRIP_FRONT_X = -0.028;
const GRIP_FRONT_Y = -0.095;
const GRIP_FRONT_Z = -0.14;

const MUZZLE_Z = -0.53;
const MUZZLE_Y = 0.005;

// Foot roll. The ankle trajectory is what must not slide; the heel and toe
// pivot about it, which is what lets a long stride keep the pelvis high.
const HEEL_PITCH = 0.24;
const TOE_PITCH = 0.62;
/** Contact point along the sole in foot space, +Z is toward the heel. */
const SOLE_HEEL = 0.055;
const SOLE_TOE = -0.115;
/** Usable reach of the leg, fore and aft, as a fraction of its length. */
const REACH_FORE = 0.55;
const REACH_AFT = 0.58;

// ---------------------------------------------------------------------------
// Death chain particles
// ---------------------------------------------------------------------------

const D_PELVIS = 0;
const D_CHEST = 1;
const D_HEAD = 2;
const D_KNEE = 3; // +side
const D_FOOT = 5; // +side
const D_ELBOW = 7; // +side
const D_HAND = 9; // +side
const D_COUNT = 11;

const D_RADIUS = [0.13, 0.15, 0.11, 0.07, 0.06, 0.07, 0.06, 0.06, 0.05, 0.06, 0.05];
/** Heavier joints resist the distance solve, so limbs move around the trunk. */
const D_MASS = [2.6, 2.4, 1.1, 0.9, 0.7, 0.9, 0.7, 0.5, 0.35, 0.5, 0.35];

const C_EXACT = 0;
const C_MAX = 1;
const C_MIN = 2;

interface DConstraint {
  a: number;
  b: number;
  rest: number;
  type: number;
  stiff: number;
}

const DEATH_GRAVITY = 9.80665;
const DEATH_DAMPING = 0.984;
const DEATH_ITERATIONS = 6;
const DEATH_GROUND_FRICTION = 0.62;
const DEATH_SETTLE_MOTION = 0.0009;
const DEATH_SETTLE_SECONDS = 0.45;

// ---------------------------------------------------------------------------
// Geometry helpers. Everything is normalised to non-indexed position/normal/uv
// so that any two parts can be merged.
// ---------------------------------------------------------------------------

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  if (!g.index) return g;
  const out = g.toNonIndexed();
  g.dispose();
  return out;
}

function boxGeo(w: number, h: number, d: number): THREE.BufferGeometry {
  return nonIndexed(new THREE.BoxGeometry(w, h, d));
}

function cylGeo(rTop: number, rBot: number, h: number, seg: number): THREE.BufferGeometry {
  return nonIndexed(new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, false));
}

function sphereGeo(r: number, ws: number, hs: number): THREE.BufferGeometry {
  return nonIndexed(new THREE.SphereGeometry(r, ws, hs));
}

/** A limb segment hanging from the bone origin down local -Y. */
function limbGeo(rTop: number, rBot: number, len: number, seg: number): THREE.BufferGeometry {
  const g = cylGeo(rTop, rBot, len, seg);
  g.translate(0, -len * 0.5, 0);
  return g;
}

/** Non-uniform scale that keeps the shading normals correct. */
function scaleGeo(
  g: THREE.BufferGeometry,
  sx: number,
  sy: number,
  sz: number,
): THREE.BufferGeometry {
  g.scale(sx, sy, sz);
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (nrm) {
    const ix = 1 / sx;
    const iy = 1 / sy;
    const iz = 1 / sz;
    for (let i = 0; i < nrm.count; i++) {
      const x = nrm.getX(i) * ix;
      const y = nrm.getY(i) * iy;
      const z = nrm.getZ(i) * iz;
      const l = Math.hypot(x, y, z) || 1;
      nrm.setXYZ(i, x / l, y / l, z / l);
    }
    nrm.needsUpdate = true;
  }
  return g;
}

/** Keeps texel density roughly constant across parts of very different size. */
function normaliseUv(g: THREE.BufferGeometry): void {
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uv) return;
  g.computeBoundingBox();
  const bb = g.boundingBox;
  if (!bb) return;
  const size = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z);
  const s = clamp(size / 0.32, 0.5, 3.2);
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * s, uv.getY(i) * s);
  uv.needsUpdate = true;
}

// ---------------------------------------------------------------------------
// Two-bone IK. `targetRel` and `pole` live in boneA's PARENT space; targetRel
// is measured from boneA's origin. boneA's local -Y is the limb direction and
// its local +X is the hinge axis, so the child is a pure X rotation.
// ---------------------------------------------------------------------------

function solveTwoBone(
  boneA: THREE.Object3D,
  boneB: THREE.Object3D,
  targetRel: THREE.Vector3,
  pole: THREE.Vector3,
  lenA: number,
  lenB: number,
): void {
  const maxLen = (lenA + lenB) * 0.999;
  const minLen = Math.abs(lenA - lenB) + 1e-3;
  const dist = clamp(targetRel.length(), minLen, maxLen);
  if (dist < 1e-5) return;
  _ikDir.copy(targetRel).normalize();

  const cosRoot = clamp((lenA * lenA + dist * dist - lenB * lenB) / (2 * lenA * dist), -1, 1);
  const cosJoint = clamp((lenA * lenA + lenB * lenB - dist * dist) / (2 * lenA * lenB), -1, 1);
  const bend = Math.PI - Math.acos(cosJoint);

  _ikAxis.copy(_ikDir).cross(pole);
  if (_ikAxis.lengthSq() < 1e-8) {
    _ikAxis.copy(FALLBACK_REF2).cross(_ikDir);
    if (_ikAxis.lengthSq() < 1e-8) _ikAxis.set(0, 0, 1);
  }
  _ikAxis.normalize();

  // Rotating about +axis carries the chain direction toward the pole.
  _ikBone.copy(_ikDir).applyAxisAngle(_ikAxis, Math.acos(cosRoot));

  _ikY.copy(_ikBone).multiplyScalar(-1);
  _ikX.copy(_ikAxis);
  _ikZ.copy(_ikX).cross(_ikY).normalize();
  _ikX.copy(_ikY).cross(_ikZ).normalize();
  _basis.makeBasis(_ikX, _ikY, _ikZ);
  boneA.quaternion.setFromRotationMatrix(_basis);
  boneB.quaternion.setFromAxisAngle(AXIS_X, -bend);
  boneB.rotation.setFromQuaternion(boneB.quaternion, boneB.rotation.order);
}

/** Cubic Hermite. */
function hermite(p0: number, p1: number, m0: number, m1: number, s: number): number {
  const s2 = s * s;
  const s3 = s2 * s;
  return (
    (2 * s3 - 3 * s2 + 1) * p0 + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * p1 + (s3 - s2) * m1
  );
}

// ---------------------------------------------------------------------------
// Part sink — one merged SkinnedMesh per material.
// ---------------------------------------------------------------------------

/**
 * Every part is authored in one bone's local space and moves rigidly with that
 * bone. Parenting the part to the bone expressed that directly, but it also
 * meant a body could not merge across bones: sixteen bones sharing five
 * materials cost up to sixteen draw calls, and nine combatants at three shadow
 * cascades were spending 284 of the frame's 604 draw calls to rasterise eight
 * thousand triangles.
 *
 * Skinning expresses the same thing without that cost. One influence per
 * vertex at weight 1 IS rigid parenting — the pose is identical, vertex for
 * vertex — but the transform now travels in an attribute rather than in the
 * scene graph, so parts on different bones can share a buffer. The bucket key
 * drops from (bone, material) to (material), and a figure costs one draw call
 * per material it actually uses.
 */
interface Bucket {
  readonly key: MaterialKey;
  readonly parts: THREE.BufferGeometry[];
}

/** Rigidly bind every vertex of `geo` to a single bone. */
function bindToBone(geo: THREE.BufferGeometry, bone: number): void {
  const count = geo.getAttribute('position').count;
  const index = new Uint16Array(count * 4);
  const weight = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    index[i * 4] = bone;
    weight[i * 4] = 1;
  }
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(index, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(weight, 4));
}

class PartSink {
  private readonly buckets = new Map<MaterialKey, Bucket>();

  constructor(
    private readonly host: readonly number[],
    /** hostRest^-1 * boneRest, for geometry that must move to a coarser bone. */
    private readonly rebase: readonly (THREE.Matrix4 | null)[],
    /** Rest-pose world matrix per bone. Lifts a part into bind space. */
    private readonly restWorld: readonly THREE.Matrix4[],
  ) {}

  add(bone: number, key: MaterialKey, geo: THREE.BufferGeometry): void {
    const host = this.host[bone];
    const rebase = this.rebase[bone];
    if (rebase) geo.applyMatrix4(rebase);
    // Texel density is measured in the host bone's own space, before the bind
    // bake, so a part's UV scale does not depend on where its bone happens to
    // sit in the rest pose.
    normaliseUv(geo);
    geo.applyMatrix4(this.restWorld[host]);
    bindToBone(geo, host);

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { key, parts: [] };
      this.buckets.set(key, bucket);
    }
    bucket.parts.push(geo);
  }

  flush(
    skeleton: THREE.Skeleton,
    root: THREE.Object3D,
    materials: MaterialLibrary,
    owned: THREE.BufferGeometry[],
    prefix: string,
    /** Radius that contains the widest pose the rig can reach, metres. */
    reach: number,
  ): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.parts.length === 0) continue;
      const merged =
        bucket.parts.length === 1 ? bucket.parts[0] : mergeGeometries(bucket.parts, false);
      if (bucket.parts.length > 1) for (const p of bucket.parts) p.dispose();
      merged.computeBoundingSphere();

      const mesh = new THREE.SkinnedMesh(merged, materials.get(bucket.key));
      mesh.name = `${prefix}_${bucket.key}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.renderOrder = RENDER_ORDER.Structures;
      // The bind pose is a standing figure, but prone, staggering and the death
      // ragdoll all reach well outside it. Publish a sphere sized for the widest
      // pose the rig can produce: three would otherwise CPU-skin every vertex to
      // find one, cache it, and then cull the body the moment it fell over.
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, reach * 0.5, 0), reach);
      root.add(mesh);
      mesh.bind(skeleton, IDENTITY_BIND);
      owned.push(merged);
    }
    this.buckets.clear();
  }
}

/** Geometry is baked into bind space, so the bind matrix is the identity. */
const IDENTITY_BIND = new THREE.Matrix4();

// ---------------------------------------------------------------------------
// Variant description
// ---------------------------------------------------------------------------

type Headgear = 'bare' | 'cap' | 'boonie' | 'helmet' | 'shemagh';

interface Variant {
  readonly height: number;
  /** -1 lean .. +1 heavy. */
  readonly build: number;
  readonly uniform: MaterialKey;
  readonly headgear: Headgear;
  readonly headgearMat: MaterialKey;
  readonly rolledSleeves: boolean;
  readonly injuredSide: number;
}

const UNIFORMS: readonly MaterialKey[] = ['uniformTan', 'uniformOlive', 'uniformGrey'];
const HEADGEAR: readonly Headgear[] = ['cap', 'boonie', 'helmet', 'shemagh', 'cap', 'bare'];

function makeVariant(opts: FigureOptions, rng: Rng): Variant {
  if (opts.isHVT) {
    return {
      height: 1.71 + rng.spread(0.01),
      build: rng.range(0.1, 0.5),
      uniform: 'uniformOlive',
      headgear: 'bare',
      headgearMat: 'skin',
      rolledSleeves: false,
      injuredSide: rng.int(0, 1),
    };
  }
  const gear = HEADGEAR[(opts.variant + rng.int(0, 1)) % HEADGEAR.length];
  const uniform = UNIFORMS[opts.variant % UNIFORMS.length];
  return {
    height: clamp(1.78 + rng.gaussian() * 0.052, 1.68, 1.88),
    build: clamp(rng.gaussian() * 0.55, -1, 1),
    uniform,
    headgear: gear,
    headgearMat:
      gear === 'helmet' ? 'webbing' : gear === 'shemagh' ? 'uniformGrey' : uniform,
    rolledSleeves: rng.chance(0.72),
    injuredSide: rng.int(0, 1),
  };
}

// ---------------------------------------------------------------------------
// Geometry construction
// ---------------------------------------------------------------------------

interface Dims {
  readonly h: number;
  readonly hip: number;
  readonly thigh: number;
  readonly shin: number;
  readonly ankle: number;
  readonly upperArm: number;
  readonly foreArm: number;
  readonly hipX: number;
  readonly shoulderX: number;
  readonly girth: number;
}

function buildBody(
  sink: PartSink,
  d: Dims,
  v: Variant,
  opts: FigureOptions,
): void {
  const lod = opts.lod;
  const seg = lod === 0 ? 8 : lod === 1 ? 6 : 4;
  const segS = lod === 0 ? 6 : 4;
  const g = d.girth;
  const uni = v.uniform;
  const H = d.h;

  // --- pelvis / hips ------------------------------------------------------
  {
    const hips = cylGeo(0.108 * g, 0.098 * g, 0.2 * H * 0.72, seg);
    scaleGeo(hips, 1, 1, 0.74);
    hips.translate(0, 0.012 * H, 0);
    sink.add(B_PELVIS, uni, hips);
    if (lod < 2) {
      const seat = boxGeo(0.2 * g, 0.09, 0.15 * g);
      seat.translate(0, -0.03 * H, 0.012);
      sink.add(B_PELVIS, uni, seat);
    }
  }

  // --- torso --------------------------------------------------------------
  {
    const waistR = 0.113 * g;
    const chestR = 0.148 * g;
    const torso = cylGeo(chestR, waistR, 0.29 * H, seg);
    scaleGeo(torso, 1, 1, 0.68);
    torso.translate(0, 0.128 * H - 0.145 * H + 0.017 * H, 0);
    sink.add(B_CHEST, uni, torso);

    // Shoulder yoke — the single strongest silhouette cue on a clothed man.
    const yoke = cylGeo(0.15 * g, 0.152 * g, 0.055, seg);
    scaleGeo(yoke, 1.24, 1, 0.7);
    yoke.translate(0, 0.096 * H, 0);
    sink.add(B_CHEST, uni, yoke);

    if (lod < 2) {
      const collar = cylGeo(0.062, 0.075, 0.05, segS);
      scaleGeo(collar, 1.1, 1, 0.9);
      collar.translate(0, 0.118 * H, 0);
      sink.add(B_CHEST, uni, collar);
    }
  }

  // --- chest rig ----------------------------------------------------------
  if (!opts.isHVT) {
    // At range the rig only has to break the chest into two tones; at LOD 1 it
    // keeps its shape but joins the uniform mesh.
    const rigMat: MaterialKey = lod === 0 ? 'webbing' : uni;
    const plate = boxGeo(0.24 * g, 0.2, 0.1);
    plate.translate(0, 0.035 * H, -0.088 * g);
    sink.add(B_CHEST, rigMat, plate);
    if (lod < 2) {
      const back = boxGeo(0.23 * g, 0.17, 0.05);
      back.translate(0, 0.04 * H, 0.082 * g);
      sink.add(B_CHEST, rigMat, back);
      for (let i = 0; i < 3; i++) {
        const pouch = boxGeo(0.072, 0.095, 0.062);
        pouch.translate((i - 1) * 0.082 * g, 0.012 * H, -0.115 * g);
        sink.add(B_CHEST, rigMat, pouch);
      }
      for (let s = 0; s < 2; s++) {
        const sx = s === LEFT ? -1 : 1;
        const strap = boxGeo(0.055, 0.17, 0.026);
        strap.translate(sx * 0.075 * g, 0.09 * H, -0.075 * g);
        strap.rotateZ(sx * 0.16);
        sink.add(B_CHEST, rigMat, strap);
      }
      const belt = boxGeo(0.215 * g, 0.055, 0.155 * g);
      belt.translate(0, -0.116 * H, 0);
      sink.add(B_CHEST, rigMat, belt);
    }
  }

  // --- head and neck ------------------------------------------------------
  {
    const skull = sphereGeo(0.098 * (1 + d.girth * 0.02), lod === 0 ? 8 : 6, lod === 0 ? 6 : 4);
    scaleGeo(skull, 0.94, 1.08, 1.02);
    skull.translate(0, 0.072, -0.004);
    sink.add(B_HEAD, 'skin', skull);
    if (lod < 2) {
      const jaw = boxGeo(0.104, 0.075, 0.11);
      jaw.translate(0, 0.028, -0.022);
      sink.add(B_HEAD, 'skin', jaw);
    }
    // The neck stub rides the head bone rather than the neck bone: it shares a
    // bucket with the skull that way, and the collar hides the difference.
    const neck = limbGeo(0.056, 0.064, 0.085, segS);
    neck.translate(0, 0.012 - P_HEAD * H, 0);
    sink.add(B_HEAD, 'skin', neck);
  }

  // --- headgear -----------------------------------------------------------
  if (v.headgear !== 'bare') {
    const mat = v.headgearMat;
    if (v.headgear === 'cap') {
      const crown = sphereGeo(0.103, lod === 0 ? 8 : 6, 3, );
      scaleGeo(crown, 0.98, 0.72, 1.02);
      crown.translate(0, 0.086, -0.004);
      sink.add(B_HEAD, mat, crown);
      const peak = boxGeo(0.15, 0.014, 0.1);
      peak.translate(0, 0.078, -0.13);
      peak.rotateX(0.12);
      sink.add(B_HEAD, mat, peak);
    } else if (v.headgear === 'boonie') {
      const crown = sphereGeo(0.105, lod === 0 ? 8 : 6, 3);
      scaleGeo(crown, 1, 0.82, 1);
      crown.translate(0, 0.09, -0.004);
      sink.add(B_HEAD, mat, crown);
      const brim = cylGeo(0.205, 0.185, 0.016, lod === 0 ? 10 : 6);
      brim.translate(0, 0.082, -0.006);
      brim.rotateX(0.07);
      sink.add(B_HEAD, mat, brim);
    } else if (v.headgear === 'helmet') {
      const shell = sphereGeo(0.115, lod === 0 ? 8 : 6, 4);
      scaleGeo(shell, 1, 0.9, 1.04);
      shell.translate(0, 0.078, -0.006);
      sink.add(B_HEAD, mat, shell);
      const rim = cylGeo(0.118, 0.126, 0.03, lod === 0 ? 8 : 6);
      rim.translate(0, 0.05, -0.006);
      sink.add(B_HEAD, mat, rim);
    } else {
      const wrap = sphereGeo(0.11, lod === 0 ? 8 : 6, 4);
      scaleGeo(wrap, 1.02, 1.02, 1);
      wrap.translate(0, 0.072, 0.004);
      sink.add(B_HEAD, mat, wrap);
      const tail = boxGeo(0.14, 0.19, 0.045);
      tail.translate(0.02, -0.02, 0.085);
      tail.rotateX(-0.22);
      sink.add(B_HEAD, mat, tail);
    }
  }

  // --- arms ---------------------------------------------------------------
  // Sleeves are rolled across the board in this climate; the variant flag only
  // decides how far. Keeping the forearm material constant means the hands
  // merge into the same bucket and the arm costs one draw call, not three.
  const sleeveMat: MaterialKey = opts.isHVT ? 'hvtCoat' : uni;
  const foreMat: MaterialKey = opts.isHVT ? 'hvtCoat' : lod === 0 ? 'skin' : uni;
  for (let s = 0; s < 2; s++) {
    const sx = s === LEFT ? -1 : 1;
    const deltoid = sphereGeo(0.062 * g, segS, lod === 0 ? 4 : 3);
    scaleGeo(deltoid, 1, 0.95, 1);
    deltoid.translate(sx * 0.012, -0.014, 0);
    sink.add(B_UPPERARM + s, sleeveMat, deltoid);

    const rolled = v.rolledSleeves && !opts.isHVT;
    const sleeveLen = rolled ? P_UPPERARM * H * 0.76 : P_UPPERARM * H * 0.94;
    const upper = limbGeo(0.055 * g, 0.047 * g, sleeveLen, segS);
    sink.add(B_UPPERARM + s, sleeveMat, upper);
    if (lod === 0 && rolled) {
      const cuff = cylGeo(0.057 * g, 0.05 * g, 0.038, segS);
      cuff.translate(0, -sleeveLen + 0.015, 0);
      sink.add(B_UPPERARM + s, sleeveMat, cuff);
    }

    const foreLen = P_FOREARM * H + (rolled ? 0.02 : 0);
    const fore = limbGeo(0.046 * g, 0.036 * g, foreLen, segS);
    fore.translate(0, rolled ? 0.02 : 0, 0);
    sink.add(B_FOREARM + s, foreMat, fore);

    // Hand rides the forearm bone — same material at LOD 0, so it is free.
    if (lod < 2) {
      const handLen = P_HAND * H * 0.58;
      const hand = boxGeo(0.048, handLen, 0.082);
      hand.translate(0, -P_FOREARM * H - handLen * 0.42, -0.006);
      sink.add(B_FOREARM + s, foreMat, hand);
    }
  }

  // --- legs ---------------------------------------------------------------
  for (let s = 0; s < 2; s++) {
    const thigh = limbGeo(0.088 * g, 0.068 * g, P_THIGH * H, segS);
    sink.add(B_THIGH + s, uni, thigh);

    // Trouser bloused over the boot: flares at the bottom.
    const shin = limbGeo(0.062 * g, 0.076 * g, P_SHIN * H * 0.84, segS);
    sink.add(B_SHIN + s, uni, shin);

    const bootMat: MaterialKey = lod === 2 ? uni : 'bootLeather';
    const upperBoot = limbGeo(0.072 * g, 0.062 * g, 0.1, segS);
    upperBoot.translate(0, 0.075, 0);
    sink.add(B_FOOT + s, bootMat, upperBoot);
    const boot = boxGeo(0.092 * g, 0.062, 0.155 * H);
    boot.translate(0, -0.008, -0.028 * H);
    sink.add(B_FOOT + s, bootMat, boot);
    if (lod < 2) {
      const sole = boxGeo(0.098 * g, 0.022, 0.16 * H);
      sole.translate(0, -0.03, -0.03 * H);
      sink.add(B_FOOT + s, bootMat, sole);
    }
  }

  // --- HVT coat -----------------------------------------------------------
  if (opts.isHVT) {
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const front = boxGeo(0.17, 0.63, 0.035);
      scaleGeo(front, 1, 1, 1);
      front.translate(sx * 0.088, -0.3, -0.1);
      front.rotateZ(sx * -0.045);
      sink.add(B_COAT + s, 'hvtCoat', front);

      const back = boxGeo(0.175, 0.6, 0.035);
      back.translate(sx * 0.08, -0.29, 0.098);
      back.rotateZ(sx * -0.04);
      sink.add(B_COAT + s, 'hvtCoat', back);

      const side = boxGeo(0.04, 0.58, 0.19);
      side.translate(sx * 0.163, -0.28, 0);
      sink.add(B_COAT + s, 'hvtCoat', side);

      const lapel = boxGeo(0.075, 0.16, 0.03);
      lapel.translate(sx * 0.062, 0.006, -0.116);
      lapel.rotateZ(sx * 0.34);
      sink.add(B_COAT + s, 'hvtCoat', lapel);
    }
  }
}

function buildWeapon(sink: PartSink, lod: number): void {
  const metal: MaterialKey = 'rifleMetal';
  const seg = lod === 0 ? 6 : 4;

  const receiver = boxGeo(0.052, 0.086, 0.3);
  receiver.translate(0, 0, 0.03);
  sink.add(B_WEAPON, metal, receiver);

  const handguard = boxGeo(0.05, 0.058, 0.25);
  handguard.translate(0, -0.006, -0.2);
  sink.add(B_WEAPON, metal, handguard);

  const barrel = cylGeo(0.011, 0.013, 0.2, seg);
  barrel.rotateX(Math.PI * 0.5);
  barrel.translate(0, 0.006, -0.4);
  sink.add(B_WEAPON, metal, barrel);

  const brake = cylGeo(0.016, 0.017, 0.05, seg);
  brake.rotateX(Math.PI * 0.5);
  brake.translate(0, 0.006, -0.505);
  sink.add(B_WEAPON, metal, brake);

  // One material for the whole carbine: a second bucket here costs nine draw
  // calls across the level and buys a colour break nobody can resolve.
  const stock = boxGeo(0.044, 0.078, 0.25);
  stock.translate(0, -0.012, 0.29);
  sink.add(B_WEAPON, metal, stock);
  const comb = boxGeo(0.04, 0.03, 0.16);
  comb.translate(0, 0.03, 0.235);
  sink.add(B_WEAPON, metal, comb);

  if (lod < 2) {
    const grip = boxGeo(0.034, 0.115, 0.05);
    grip.translate(0, -0.09, 0.135);
    grip.rotateX(-0.3);
    sink.add(B_WEAPON, metal, grip);

    const mag = boxGeo(0.028, 0.17, 0.078);
    mag.translate(0, -0.108, -0.03);
    mag.rotateX(0.14);
    sink.add(B_WEAPON, metal, mag);
  }

  if (lod === 0) {
    const optic = boxGeo(0.034, 0.042, 0.1);
    optic.translate(0, 0.068, 0.004);
    sink.add(B_WEAPON, metal, optic);
    const tube = cylGeo(0.021, 0.021, 0.115, seg);
    tube.rotateX(Math.PI * 0.5);
    tube.translate(0, 0.089, -0.018);
    sink.add(B_WEAPON, metal, tube);
  }
}

// ---------------------------------------------------------------------------
// The figure
// ---------------------------------------------------------------------------

interface ZoneSpec {
  readonly zone: HitZone;
  readonly boneA: number;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly boneB: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly radius: number;
}

interface DeathSegment {
  readonly bone: number;
  readonly particle: number;
  /** +1 when the bone's child axis is local +Y, -1 when it is local -Y. */
  readonly axis: number;
}

class FigureImpl implements Figure {
  readonly root: THREE.Object3D;
  readonly muzzle = new THREE.Vector3();
  readonly eye = new THREE.Vector3();
  readonly zones: FigureZone[] = [];

  private readonly bones: THREE.Bone[] = [];
  private skeleton: THREE.Skeleton | null = null;
  private readonly restPos: THREE.Vector3[] = [];
  private readonly owned: THREE.BufferGeometry[] = [];
  private readonly zoneSpecs: ZoneSpec[] = [];
  private readonly muzzleNode: THREE.Object3D;
  private readonly eyeNode: THREE.Object3D;
  private readonly dims: Dims;
  private readonly variant: Variant;
  private readonly isHVT: boolean;
  private readonly rng: Rng;

  // -- animation state ----------------------------------------------------
  private readonly style = new Float32Array(S_COUNT);
  private time = 0;
  private phase = 0;
  private bodyYaw = 0;
  private recoilPos = 0;
  private recoilVel = 0;
  private breathPhase: number;
  private idleNoise = 0;
  private idleNoiseTarget = 0;
  private idleTimer = 0;
  private coatYawLag = 0;
  private coatSwing = 0;
  private coatSwingVel = 0;
  private strideScale: number;
  private visible = true;
  private readonly footX = new Float32Array(2);
  private readonly footY = new Float32Array(2);
  private readonly footZ = new Float32Array(2);
  private readonly footPitch = new Float32Array(2);

  // -- death state --------------------------------------------------------
  private dead = false;
  private settled = false;
  private frozen = false;
  private deathPending = false;
  private stillTimer = 0;
  private staggerTime = 0;
  private staggerDuration = 0;
  private readonly dPos = new Float32Array(D_COUNT * 3);
  private readonly dPrev = new Float32Array(D_COUNT * 3);
  private readonly dVel = new Float32Array(D_COUNT * 3);
  private readonly dAnchor = new Float32Array(D_COUNT * 3);
  private readonly dGrip = new Float32Array(D_COUNT);
  private readonly dGripDecay = new Float32Array(D_COUNT);
  private readonly constraints: DConstraint[] = [];
  private readonly deathSegments: DeathSegment[] = [];
  private readonly worldQ: THREE.Quaternion[] = [];
  private readonly worldP: THREE.Vector3[] = [];
  private readonly deathForward = new THREE.Vector3(0, 0, -1);
  private readonly staggerDir = new THREE.Vector3();

  constructor(opts: FigureOptions, materials: MaterialLibrary) {
    this.isHVT = opts.isHVT;
    this.rng = new Rng((opts.seed ^ 0x5f3a91) >>> 0);
    const v = makeVariant(opts, this.rng);
    this.variant = v;
    const H = v.height;
    const girth = 1 + v.build * 0.11;
    this.dims = {
      h: H,
      hip: P_HIP * H,
      thigh: P_THIGH * H,
      shin: P_SHIN * H,
      ankle: P_ANKLE * H,
      upperArm: P_UPPERARM * H,
      foreArm: P_FOREARM * H,
      hipX: P_HIP_X * H,
      shoulderX: (P_CLAV_X + P_SHOULDER_X) * H,
      girth,
    };
    this.strideScale = (H / 1.78) * (opts.isHVT ? 0.86 : 1);
    this.breathPhase = this.rng.next() * Math.PI * 2;
    this.phase = this.rng.next();

    this.root = new THREE.Object3D();
    this.root.name = opts.isHVT ? 'figure_hvt' : `figure_${opts.variant}`;

    this.buildSkeleton(H);
    this.muzzleNode = new THREE.Object3D();
    this.muzzleNode.position.set(0, MUZZLE_Y, MUZZLE_Z);
    this.bones[B_WEAPON].add(this.muzzleNode);
    this.eyeNode = new THREE.Object3D();
    this.eyeNode.position.set(0, P_EYE_UP * H, -P_EYE_FWD * H);
    this.bones[B_HEAD].add(this.eyeNode);

    this.buildGeometry(opts, materials);
    this.buildZones();
    this.buildDeathRig();

    for (let i = 0; i < S_COUNT; i++) this.style[i] = ST_IDLE[i];
    this.root.updateMatrixWorld(true);
    this.refresh();
  }

  // -----------------------------------------------------------------------
  // Construction
  // -----------------------------------------------------------------------

  private buildSkeleton(H: number): void {
    for (let i = 0; i < B_COUNT; i++) {
      const node = new THREE.Bone();
      node.name = BONE_NAMES[i];
      this.bones.push(node);
      this.restPos.push(new THREE.Vector3());
      this.worldQ.push(new THREE.Quaternion());
      this.worldP.push(new THREE.Vector3());
    }
    const set = (i: number, x: number, y: number, z: number): void => {
      this.bones[i].position.set(x, y, z);
      this.restPos[i].set(x, y, z);
    };
    set(B_PELVIS, 0, P_HIP * H, 0);
    set(B_SPINE1, 0, P_SPINE1 * H, 0);
    set(B_SPINE2, 0, P_SPINE2 * H, 0);
    set(B_CHEST, 0, P_CHEST * H, 0);
    set(B_NECK, 0, P_NECK * H, 0.004 * H);
    set(B_HEAD, 0, P_HEAD * H, 0);
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      set(B_CLAV + s, sx * P_CLAV_X * H, P_CLAV_Y * H, 0);
      set(B_UPPERARM + s, sx * P_SHOULDER_X * H, -0.004 * H, 0);
      set(B_FOREARM + s, 0, -P_UPPERARM * H, 0);
      set(B_HAND + s, 0, -P_FOREARM * H, 0);
      set(B_THIGH + s, sx * P_HIP_X * H, 0, 0);
      set(B_SHIN + s, 0, -P_THIGH * H, 0);
      set(B_FOOT + s, 0, -P_SHIN * H, 0);
      set(B_COAT + s, 0, P_CLAV_Y * H, 0);
    }
    set(B_WEAPON, ANCHOR_LOW.px, ANCHOR_LOW.py, ANCHOR_LOW.pz);

    for (let i = 0; i < B_COUNT; i++) {
      const parent = BONE_PARENT[i];
      if (parent < 0) this.root.add(this.bones[i]);
      else this.bones[parent].add(this.bones[i]);
    }
  }

  private buildGeometry(opts: FigureOptions, materials: MaterialLibrary): void {
    // The rest pose IS the bind pose. Geometry is baked into it and the
    // skeleton's inverses are taken from it, so at rest every bone matrix is
    // the identity and the figure stands exactly where it was authored.
    this.root.updateMatrixWorld(true);
    const host = LOD_HOST[clamp(opts.lod, 0, 2) | 0];
    const restWorld: THREE.Matrix4[] = [];
    const boneInverses: THREE.Matrix4[] = [];
    for (let i = 0; i < B_COUNT; i++) {
      const rest = this.bones[i].matrixWorld.clone();
      restWorld.push(rest);
      boneInverses.push(rest.clone().invert());
    }
    // Geometry that must move to a coarser bone at low LOD is still authored
    // against its own bone, so rebase it through the host first.
    const rebase: (THREE.Matrix4 | null)[] = [];
    for (let i = 0; i < B_COUNT; i++) {
      rebase.push(
        host[i] === i ? null : boneInverses[host[i]].clone().multiply(restWorld[i]),
      );
    }

    const skeleton = new THREE.Skeleton(this.bones, boneInverses);
    const sink = new PartSink(host, rebase, restWorld);
    buildBody(sink, this.dims, this.variant, opts);
    if (!opts.isHVT) buildWeapon(sink, clamp(opts.lod, 0, 2) | 0);
    sink.flush(skeleton, this.root, materials, this.owned, this.root.name, this.dims.h * 1.15);
    this.skeleton = skeleton;
  }

  private buildZones(): void {
    const H = this.dims.h;
    const g = this.dims.girth;
    const specs: ZoneSpec[] = [
      {
        zone: HitZone.Head,
        boneA: B_HEAD,
        ax: 0,
        ay: 0.03 * H,
        az: 0,
        boneB: B_HEAD,
        bx: 0,
        by: 0.098 * H,
        bz: -0.004 * H,
        radius: 0.056 * H * (1 + this.variant.build * 0.01),
      },
      {
        zone: HitZone.Neck,
        boneA: B_NECK,
        ax: 0,
        ay: 0,
        az: 0,
        boneB: B_HEAD,
        bx: 0,
        by: 0.012 * H,
        bz: 0,
        radius: 0.037 * H * g,
      },
      {
        zone: HitZone.Chest,
        boneA: B_CHEST,
        ax: 0,
        ay: -0.02 * H,
        az: 0,
        boneB: B_CHEST,
        bx: 0,
        by: 0.098 * H,
        bz: 0,
        radius: 0.089 * H * g,
      },
      {
        zone: HitZone.Abdomen,
        boneA: B_PELVIS,
        ax: 0,
        ay: 0.005 * H,
        az: 0,
        boneB: B_CHEST,
        bx: 0,
        by: -0.03 * H,
        bz: 0,
        radius: 0.079 * H * g,
      },
    ];
    for (let s = 0; s < 2; s++) {
      const armZone = s === LEFT ? HitZone.ArmLeft : HitZone.ArmRight;
      const legZone = s === LEFT ? HitZone.LegLeft : HitZone.LegRight;
      specs.push({
        zone: armZone,
        boneA: B_UPPERARM + s,
        ax: 0,
        ay: 0,
        az: 0,
        boneB: B_FOREARM + s,
        bx: 0,
        by: 0,
        bz: 0,
        radius: 0.037 * H * g,
      });
      specs.push({
        zone: armZone,
        boneA: B_FOREARM + s,
        ax: 0,
        ay: 0,
        az: 0,
        boneB: B_HAND + s,
        bx: 0,
        by: -0.02 * H,
        bz: 0,
        radius: 0.031 * H * g,
      });
      specs.push({
        zone: legZone,
        boneA: B_THIGH + s,
        ax: 0,
        ay: 0,
        az: 0,
        boneB: B_SHIN + s,
        bx: 0,
        by: 0,
        bz: 0,
        radius: 0.05 * H * g,
      });
      specs.push({
        zone: legZone,
        boneA: B_SHIN + s,
        ax: 0,
        ay: 0,
        az: 0,
        boneB: B_FOOT + s,
        bx: 0,
        by: 0,
        bz: 0,
        radius: 0.037 * H * g,
      });
    }
    for (const spec of specs) {
      this.zoneSpecs.push(spec);
      this.zones.push({
        zone: spec.zone,
        a: new THREE.Vector3(),
        b: new THREE.Vector3(),
        radius: spec.radius,
      });
    }
  }

  private buildDeathRig(): void {
    const seg = (bone: number, particle: number, axis: number): void => {
      this.deathSegments.push({ bone, particle, axis });
    };
    seg(B_PELVIS, D_CHEST, 1);
    seg(B_CHEST, D_HEAD, 1);
    for (let s = 0; s < 2; s++) {
      seg(B_THIGH + s, D_KNEE + s, -1);
      seg(B_SHIN + s, D_FOOT + s, -1);
      seg(B_UPPERARM + s, D_ELBOW + s, -1);
      seg(B_FOREARM + s, D_HAND + s, -1);
    }
  }

  // -----------------------------------------------------------------------
  // Update
  // -----------------------------------------------------------------------

  update(dt: number, pose: FigurePose): void {
    if (this.dead) {
      // A settled body is finished: it is scenery from here on, and costs
      // nothing per step for the rest of the mission.
      if (this.frozen) return;
      this.stepDeath(dt);
      this.refresh();
      if (this.settled) this.frozen = true;
      return;
    }
    if (pose.gait === FigureGait.Dead) {
      // Dead without a kill() — either a body that was already down when the
      // level loaded, or a caller that reported the gait first. A figure that
      // has never animated is fast-forwarded to rest; one that was alive a
      // moment ago collapses normally, so a kill() arriving in the same step
      // still gets to shape it.
      const preplaced = this.time <= 0;
      this.root.position.set(pose.x, pose.y, pose.z);
      this.root.rotation.set(0, pose.yaw, 0);
      this.bodyYaw = pose.yaw;
      _v0.set(-Math.sin(pose.yaw), 0, -Math.cos(pose.yaw));
      this.kill(_v0, HitZone.Chest);
      if (preplaced) {
        for (let i = 0; i < 600 && !this.settled; i++) this.stepDeath(1 / 120);
        this.settled = true;
      }
      this.refresh();
      return;
    }

    this.time += dt;
    const H = this.dims.h;
    const injury = clamp01(pose.injury);

    // --- 1. style crossfade -------------------------------------------------
    const target = GAIT_STYLES[pose.gait];
    const st = this.style;
    for (let i = 0; i < S_COUNT; i++) st[i] = damp(st[i], target[i], STYLE_HALF_LIFE, dt);
    if (this.isHVT) {
      // No weapon, ever: the arms are free unless he is covering his head.
      st[S_ARMWEAPON] = damp(st[S_ARMWEAPON], 0, 0.08, dt);
    }
    let wLow = Math.max(0, st[S_WLOW]);
    let wAcross = Math.max(0, st[S_WACROSS]);
    let wShoulder = Math.max(0, st[S_WSHOULDER]);
    const wSum = wLow + wAcross + wShoulder || 1;
    wLow /= wSum;
    wAcross /= wSum;
    wShoulder /= wSum;

    // --- 2. body yaw, with the neck limit turning the whole man --------------
    // A man with a shouldered weapon has far less to give than a man just
    // looking: his capacity is the spine plus what the shoulder can swing, so
    // he turns his whole body to engage.
    const capacity = lerp(
      SPINE_YAW_LIMIT + CHEST_YAW_LIMIT + NECK_YAW_LIMIT,
      SPINE_YAW_LIMIT + CHEST_YAW_LIMIT + AIM_YAW_LIMIT,
      wShoulder,
    );
    let desiredYaw = pose.yaw;
    const lookOffset = wrapAngle(pose.lookYaw - desiredYaw);
    if (Math.abs(lookOffset) > capacity) {
      desiredYaw = pose.lookYaw - Math.sign(lookOffset) * capacity;
    }
    this.bodyYaw = dampAngle(this.bodyYaw, desiredYaw, YAW_HALF_LIFE, dt);

    // --- 3. stride phase ----------------------------------------------------
    const speed = Math.max(0, pose.speed);
    const strideLen =
      (0.98 + 0.42 * speed) * this.strideScale * Math.max(0.4, st[S_STRIDE]) * (1 - 0.18 * injury);
    const freq = speed / strideLen;
    this.phase = (this.phase + freq * dt) % 1;
    if (this.phase < 0) this.phase += 1;
    const strideGain = smoothstep(0.03, 0.25, speed);
    const idleWeight = 1 - strideGain;

    // Idle noise: slow, deterministic head drift so a standing man is not a
    // statue. Retargeted a couple of times a minute.
    this.idleTimer -= dt;
    if (this.idleTimer <= 0) {
      this.idleTimer = this.rng.range(1.8, 5.4);
      this.idleNoiseTarget = this.rng.spread(1);
    }
    this.idleNoise = damp(this.idleNoise, this.idleNoiseTarget, 0.55, dt);

    // --- 4. root ------------------------------------------------------------
    this.root.position.set(pose.x, pose.y, pose.z);
    this.root.rotation.set(0, this.bodyYaw, 0);

    // --- 5. recoil ----------------------------------------------------------
    if (pose.fireImpulse > 0) this.recoilVel += 13 * clamp01(pose.fireImpulse);
    this.recoilVel += (-360 * this.recoilPos - 25 * this.recoilVel) * dt;
    this.recoilPos += this.recoilVel * dt;

    // --- 6. legs: foot targets, then the pelvis solved from the plant --------
    const duty = clamp(st[S_DUTY], 0.25, 0.96);
    const crouch = clamp01(st[S_CROUCH] + pose.crouch * (1 - st[S_CROUCH]));
    const stanceHalf = this.dims.hipX * st[S_STANCEW] * (0.78 + 0.5 * crouch);
    const lift = st[S_FOOTLIFT] * this.strideScale;
    const injuredSide = this.variant.injuredSide;

    let hipY = lerp(this.dims.hip, this.dims.hip * 0.52, crouch);
    hipY += -st[S_BOB] * Math.cos(4 * Math.PI * this.phase) * strideGain;
    hipY -= 0.012 * H * injury;
    const sway =
      st[S_SWAY] * strideGain * Math.sin(2 * Math.PI * this.phase) +
      0.014 * H * idleWeight * Math.sin(this.time * 0.62 + this.breathPhase);

    // Foot targets in root space.
    const legLen = this.dims.thigh + this.dims.shin;
    const bias = clamp(st[S_PLANTBIAS], 0.15, 0.85);
    // The leg cannot reach further than it is long. Capping the excursion and
    // deriving the duty from the cap — rather than the other way round — keeps
    // the pelvis high at any speed the AI asks for, including silly ones.
    const maxExcursion = legLen * Math.min(REACH_FORE / bias, REACH_AFT / (1 - bias));
    const soleHeel = SOLE_HEEL * (H / 1.78);
    const soleToe = SOLE_TOE * (H / 1.78);
    const footX = this.footX;
    const footY = this.footY;
    const footZ = this.footZ;
    const footPitch = this.footPitch;
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const limp = injury > 0.05 && s === injuredSide ? injury : 0;
      const legDuty = clamp(
        duty * (s === injuredSide ? 1 - 0.42 * injury : 1 + 0.2 * injury),
        0.2,
        0.97,
      );
      let p = this.phase + (s === RIGHT ? 0.5 : 0) + limp * 0.07;
      p -= Math.floor(p);

      // A limp shortens the injured side's stance in TIME, never in distance:
      // the excursion has to stay speed * stance-duration or the foot skates.
      // The shorter step falls out of the reduced duty on its own.
      let excursion = strideLen * legDuty * strideGain;
      let dutyEff = legDuty;
      if (excursion > maxExcursion && strideGain > 1e-4) {
        excursion = maxExcursion;
        dutyEff = clamp(maxExcursion / (strideLen * strideGain), 0.18, legDuty);
      }
      const fwdPlant = excursion * bias;
      const fwdLift = -excursion * (1 - bias);

      let fwd: number;
      let y: number;
      let pitch: number;
      if (p < dutyEff) {
        // Stance. The ankle travels backwards at exactly the body's speed, so
        // the planted foot is stationary in the world. The heel and toe roll
        // about it and the ankle rises as they do.
        const u = p / dutyEff;
        fwd = fwdPlant + (fwdLift - fwdPlant) * u;
        const heel = 1 - smoothstep(0, 0.17, u);
        const toe = smoothstep(0.58, 1, u);
        pitch = (HEEL_PITCH * heel - TOE_PITCH * toe) * strideGain;
        const cz = lerp(soleHeel, soleToe, smoothstep(0.04, 0.86, u));
        y = this.dims.ankle * Math.cos(pitch) + cz * Math.sin(pitch);
      } else {
        // Swing. End tangents match the stance velocity, which is what gives
        // toe-off its drag and heel strike its deceleration.
        const sN = (p - dutyEff) / (1 - dutyEff);
        const m = -strideLen * (1 - dutyEff) * strideGain;
        fwd = hermite(fwdLift, fwdPlant, m, m, sN);
        y =
          this.dims.ankle +
          lift * Math.sin(Math.PI * Math.pow(sN, 0.82)) * (1 - limp * 0.5);
        pitch =
          lerp(-TOE_PITCH, HEEL_PITCH, smoothstep(0, 0.55, sN)) * strideGain +
          0.12 * strideGain * Math.sin(Math.PI * sN);
      }
      // No sway term here: the pelvis sways OVER the planted foot, the foot
      // does not follow it. Anything that moves a planted foot is slip.
      footX[s] = sx * stanceHalf;
      footY[s] = Math.max(this.dims.ankle * 0.55, y);
      footZ[s] = -fwd;
      footPitch[s] = pitch;
    }

    // The plant constraint: never let a stance leg over-extend. Solving the
    // pelvis DOWN from the feet is what produces the natural double dip.
    const maxLeg = legLen * 0.985;
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const dx = footX[s] - (sway + sx * this.dims.hipX);
      const dz = footZ[s];
      const room = maxLeg * maxLeg - (dx * dx + dz * dz);
      const allowed = room > 0 ? footY[s] + Math.sqrt(room) : footY[s];
      if (allowed < hipY) hipY = allowed;
    }
    hipY = Math.max(hipY, legLen * 0.3);

    const lean = st[S_LEAN] + injury * 0.22;
    const pelvis = this.bones[B_PELVIS];
    pelvis.position.set(sway, hipY, lean * 0.07 * H);
    const pelvisRoll =
      0.055 * strideGain * Math.sin(2 * Math.PI * this.phase) + injury * 0.05 * Math.sin(2 * Math.PI * this.phase);
    pelvis.rotation.set(
      -lean * 0.22,
      -0.09 * strideGain * Math.sin(2 * Math.PI * this.phase),
      pelvisRoll,
    );
    pelvis.updateMatrix();

    _mA.copy(pelvis.matrix).invert();
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      _v0.set(footX[s], footY[s], footZ[s]).applyMatrix4(_mA);
      _v0.sub(this.bones[B_THIGH + s].position);
      _v1.set(sx * 0.16, -0.12, -1).normalize().transformDirection(_mA);
      solveTwoBone(
        this.bones[B_THIGH + s],
        this.bones[B_SHIN + s],
        _v0,
        _v1,
        this.dims.thigh,
        this.dims.shin,
      );
      this.bones[B_THIGH + s].updateMatrix();
      this.bones[B_SHIN + s].updateMatrix();
      // Ankle: cancel the shin's pitch so the boot carries the roll angle the
      // gait asked for. Composed from local matrices — the world matrices are
      // not refreshed until the end of the step.
      const foot = this.bones[B_FOOT + s];
      _mB.copy(pelvis.matrix)
        .multiply(this.bones[B_THIGH + s].matrix)
        .multiply(this.bones[B_SHIN + s].matrix);
      _v2.set(0, 0, -1).transformDirection(_mB);
      const shinPitch = Math.atan2(_v2.y, -_v2.z);
      foot.rotation.set(clamp(footPitch[s] - shinPitch, -0.95, 0.85), 0, 0);
      foot.updateMatrix();
    }

    // --- 7. spine, chest, neck, head ---------------------------------------
    const lookDelta = wrapAngle(pose.lookYaw - this.bodyYaw);
    const chestGain = lerp(0.3, 0.52, wShoulder);
    const spineYaw = clamp(lookDelta * 0.14, -SPINE_YAW_LIMIT, SPINE_YAW_LIMIT);
    const chestYaw = clamp(lookDelta * chestGain, -CHEST_YAW_LIMIT, CHEST_YAW_LIMIT);
    const neckYaw = clamp(
      lookDelta - spineYaw - chestYaw,
      -NECK_YAW_LIMIT,
      NECK_YAW_LIMIT,
    );

    const pitchGain = lerp(0.16, 0.5, wShoulder);
    const spinePitch = clamp(pose.lookPitch * 0.1, -SPINE_PITCH_LIMIT, SPINE_PITCH_LIMIT);
    const chestPitch = clamp(pose.lookPitch * pitchGain, -CHEST_PITCH_LIMIT, CHEST_PITCH_LIMIT);
    const neckPitch = clamp(
      pose.lookPitch - spinePitch - chestPitch,
      -NECK_PITCH_LIMIT,
      NECK_PITCH_LIMIT,
    );

    const breath = Math.sin(this.time * 1.5 + this.breathPhase);
    const hunch = st[S_HUNCH] + injury * 0.45;
    const spineFlex = lean * 0.42 + hunch * 0.3;

    // These bones point UP, so a positive X rotation tips the torso BACKWARDS.
    // Lean and hunch therefore subtract.
    const spine1 = this.bones[B_SPINE1];
    spine1.rotation.set(spinePitch * 0.5 - spineFlex * 0.5, spineYaw * 0.5, -pelvisRoll * 0.35);
    spine1.updateMatrix();
    const spine2 = this.bones[B_SPINE2];
    spine2.rotation.set(spinePitch * 0.5 - spineFlex * 0.5, spineYaw * 0.5, -pelvisRoll * 0.25);
    spine2.updateMatrix();

    const chest = this.bones[B_CHEST];
    chest.rotation.set(
      chestPitch - hunch * 0.28 + breath * 0.012 + this.recoilPos * 0.09,
      chestYaw,
      -pelvisRoll * 0.2 + 0.03 * strideGain * Math.sin(2 * Math.PI * this.phase + Math.PI),
    );
    chest.updateMatrix();

    const neck = this.bones[B_NECK];
    neck.rotation.set(neckPitch * 0.42 - hunch * 0.18, neckYaw * 0.42, 0);
    neck.updateMatrix();

    const head = this.bones[B_HEAD];
    head.rotation.set(
      neckPitch * 0.58 - hunch * 0.1 - wShoulder * 0.22 + this.recoilPos * 0.05,
      neckYaw * 0.58 + this.idleNoise * 0.09 * idleWeight,
      this.idleNoise * 0.04 * idleWeight + wShoulder * 0.1,
    );
    // Cheek weld pulls the head down and forward onto the stock.
    head.position.set(
      this.restPos[B_HEAD].x + wShoulder * 0.062,
      this.restPos[B_HEAD].y - wShoulder * 0.075,
      this.restPos[B_HEAD].z - wShoulder * 0.03,
    );
    head.updateMatrix();

    // --- 8. clavicles -------------------------------------------------------
    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const clav = this.bones[B_CLAV + s];
      const shrug = st[S_SHRUG] + breath * 0.014 + (s === RIGHT ? this.recoilPos * 0.06 : 0);
      clav.rotation.set(0, 0, sx * -shrug * 0.9);
      clav.updateMatrix();
    }

    // --- 9. weapon mount ----------------------------------------------------
    const weapon = this.bones[B_WEAPON];
    if (this.isHVT) {
      weapon.visible = false;
    } else {
      weapon.position.set(
        wLow * ANCHOR_LOW.px + wAcross * ANCHOR_ACROSS.px + wShoulder * ANCHOR_SHOULDER.px,
        wLow * ANCHOR_LOW.py + wAcross * ANCHOR_ACROSS.py + wShoulder * ANCHOR_SHOULDER.py,
        wLow * ANCHOR_LOW.pz + wAcross * ANCHOR_ACROSS.pz + wShoulder * ANCHOR_SHOULDER.pz,
      );
      // Aim residual: whatever the spine could not supply is taken up at the
      // shoulder, so the bore actually points where the AI is looking. Measured
      // against the chest's real accumulated angle, posture included — lean and
      // hunch tip the mount just as much as the look distribution does.
      const chainPitch =
        pelvis.rotation.x + spine1.rotation.x + spine2.rotation.x + chest.rotation.x;
      const chainYaw = pelvis.rotation.y + spine1.rotation.y + spine2.rotation.y + chest.rotation.y;
      const aimYaw = clamp(lookDelta - chainYaw, -AIM_YAW_LIMIT, AIM_YAW_LIMIT) * wShoulder;
      const aimPitch =
        clamp(pose.lookPitch - chainPitch, -AIM_PITCH_LIMIT, AIM_PITCH_LIMIT) * wShoulder;
      weapon.rotation.set(
        wLow * ANCHOR_LOW.rx +
          wAcross * ANCHOR_ACROSS.rx +
          wShoulder * ANCHOR_SHOULDER.rx +
          aimPitch +
          this.recoilPos * 0.16,
        wLow * ANCHOR_LOW.ry + wAcross * ANCHOR_ACROSS.ry + wShoulder * ANCHOR_SHOULDER.ry + aimYaw,
        wLow * ANCHOR_LOW.rz + wAcross * ANCHOR_ACROSS.rz + wShoulder * ANCHOR_SHOULDER.rz,
      );
      weapon.position.z += this.recoilPos * 0.05;
      weapon.updateMatrix();
    }

    // --- 10. arms -----------------------------------------------------------
    this.solveArms(st, strideGain, injury);

    // --- 11. coat -----------------------------------------------------------
    if (this.isHVT) this.updateCoat(dt, strideGain);

    this.refresh();
  }

  /**
   * Wrist targets are blended in chest space between three intents — on the
   * weapon, swinging free, and up over the head — and then a single IK pass
   * runs per arm. Blending targets instead of poses means the crossfade can
   * never produce a broken elbow.
   */
  private solveArms(st: Float32Array, strideGain: number, injury: number): void {
    const wWeapon = clamp01(st[S_ARMWEAPON]);
    const wUp = clamp01(st[S_ARMUP]);
    const wFree = Math.max(0, 1 - wWeapon - wUp);
    const H = this.dims.h;
    const upper = this.dims.upperArm;
    const fore = this.dims.foreArm;

    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const clav = this.bones[B_CLAV + s];
      const upperArm = this.bones[B_UPPERARM + s];

      // Shoulder position in chest space.
      _v3.copy(upperArm.position).applyMatrix4(clav.matrix);

      _v0.set(0, 0, 0);

      // (a) weapon grips
      if (wWeapon > 1e-3 && !this.isHVT) {
        if (s === RIGHT) _v1.set(GRIP_REAR_X, GRIP_REAR_Y, GRIP_REAR_Z);
        else _v1.set(GRIP_FRONT_X, GRIP_FRONT_Y, GRIP_FRONT_Z);
        _v1.applyMatrix4(this.bones[B_WEAPON].matrix);
        _v0.addScaledVector(_v1, wWeapon);
      } else if (wWeapon > 1e-3) {
        _v1.copy(_v3).add(_v4.set(sx * 0.08, -(upper + fore) * 0.82, -0.12));
        _v0.addScaledVector(_v1, wWeapon);
      }

      // (b) free swing — FK expressed as a target so it blends with the rest.
      if (wFree > 1e-3) {
        const swingPhase = this.phase + (s === LEFT ? 0.5 : 0);
        const swing =
          st[S_ARMSWING] * strideGain * Math.sin(2 * Math.PI * swingPhase) * 0.9 -
          0.06 * injury;
        const outward = 0.13 + 0.06 * st[S_HUNCH] + Math.abs(swing) * 0.1;
        const elbowBend = 0.32 + st[S_ARMSWING] * 0.5 + Math.max(0, swing) * 0.55;
        const interior = Math.PI - elbowBend;
        const eff = Math.sqrt(
          upper * upper + fore * fore - 2 * upper * fore * Math.cos(interior),
        );
        const cs = Math.cos(outward);
        _v1.set(sx * Math.sin(outward), -cs * Math.cos(swing), -cs * Math.sin(swing));
        _v1.multiplyScalar(eff).add(_v3);
        _v0.addScaledVector(_v1, wFree);
      }

      // (c) hands up beside the head
      if (wUp > 1e-3) {
        _v1.set(sx * 0.17 * H * 0.6, this.restPos[B_NECK].y + 0.16 * H, -0.1 * H);
        _v0.addScaledVector(_v1, wUp);
      }

      // Target relative to the upper-arm origin, in clavicle space.
      _mB.copy(clav.matrix).invert();
      _v0.applyMatrix4(_mB).sub(upperArm.position);
      // Elbow points back, down and out; on a shouldered weapon the support
      // elbow tucks under the handguard instead.
      const tuck = s === LEFT ? lerp(0.45, -0.1, clamp01(st[S_WSHOULDER])) : 0.5;
      _v2.set(sx * tuck, -0.55, 0.72).normalize().transformDirection(_mB);
      solveTwoBone(upperArm, this.bones[B_FOREARM + s], _v0, _v2, upper, fore);
      upperArm.updateMatrix();
      this.bones[B_FOREARM + s].updateMatrix();

      const hand = this.bones[B_HAND + s];
      hand.rotation.set(
        -0.25 * wWeapon,
        sx * 0.18 * wWeapon,
        sx * (0.12 + 0.5 * wUp),
      );
      hand.updateMatrix();
    }
  }

  /** The coat is the HVT's identity: it must lag, swing and flare. */
  private updateCoat(dt: number, strideGain: number): void {
    const yawLagPrev = this.coatYawLag;
    this.coatYawLag = dampAngle(this.coatYawLag, this.bodyYaw, 0.13, dt);
    const yawLag = wrapAngle(this.coatYawLag - this.bodyYaw);
    const yawRate = dt > 1e-6 ? angleDelta(yawLagPrev, this.coatYawLag) / dt : 0;

    // A light spring so a hard stop still produces one swing.
    this.coatSwingVel += (-180 * this.coatSwing - 17 * this.coatSwingVel) * dt;
    this.coatSwingVel += yawRate * dt * 0.5;
    this.coatSwing += this.coatSwingVel * dt;
    this.coatSwing = clamp(this.coatSwing, -0.35, 0.35);

    for (let s = 0; s < 2; s++) {
      const sx = s === LEFT ? -1 : 1;
      const node = this.bones[B_COAT + s];
      const legPhase = this.phase + (s === LEFT ? 0 : 0.5);
      const kick = strideGain * 0.19 * Math.sin(2 * Math.PI * legPhase);
      node.rotation.set(
        kick - strideGain * 0.06,
        yawLag * 0.8,
        sx * -(0.045 + strideGain * 0.11 * Math.max(0, Math.sin(2 * Math.PI * legPhase))) +
          this.coatSwing * 0.6,
      );
      node.updateMatrix();
    }
  }

  // -----------------------------------------------------------------------
  // Death
  // -----------------------------------------------------------------------

  kill(direction: THREE.Vector3, zone: HitZone): void {
    if (this.dead) return;
    this.dead = true;
    this.settled = false;
    this.frozen = false;
    this.deathPending = true;
    this.stillTimer = 0;
    this.staggerTime = 0;

    this.root.updateMatrixWorld(true);
    _mA.copy(this.root.matrixWorld).invert();

    // Seed particles from wherever the animation actually left the body.
    const put = (i: number, bone: number, dy: number): void => {
      _v0.setFromMatrixPosition(this.bones[bone].matrixWorld);
      _v0.applyMatrix4(_mA);
      _v0.y += dy;
      this.dPos[i * 3] = _v0.x;
      this.dPos[i * 3 + 1] = _v0.y;
      this.dPos[i * 3 + 2] = _v0.z;
    };
    put(D_PELVIS, B_PELVIS, 0);
    put(D_CHEST, B_CHEST, 0);
    put(D_HEAD, B_HEAD, 0.055 * this.dims.h);
    for (let s = 0; s < 2; s++) {
      put(D_KNEE + s, B_SHIN + s, 0);
      put(D_FOOT + s, B_FOOT + s, 0);
      put(D_ELBOW + s, B_FOREARM + s, 0);
      put(D_HAND + s, B_HAND + s, 0);
    }
    for (let i = 0; i < D_COUNT * 3; i++) this.dPrev[i] = this.dPos[i];
    this.dVel.fill(0);

    // Rest lengths from the live pose, so offsets between joint centres and
    // bone origins are baked in and no limb snaps on the first step.
    this.constraints.length = 0;
    const link = (a: number, b: number, type: number, stiff: number, scale = 1): void => {
      const dx = this.dPos[a * 3] - this.dPos[b * 3];
      const dy = this.dPos[a * 3 + 1] - this.dPos[b * 3 + 1];
      const dz = this.dPos[a * 3 + 2] - this.dPos[b * 3 + 2];
      this.constraints.push({ a, b, rest: Math.hypot(dx, dy, dz) * scale, type, stiff });
    };
    link(D_PELVIS, D_CHEST, C_EXACT, 1);
    link(D_CHEST, D_HEAD, C_EXACT, 1);
    link(D_PELVIS, D_HEAD, C_MIN, 0.35, 0.82);
    for (let s = 0; s < 2; s++) {
      link(D_PELVIS, D_KNEE + s, C_EXACT, 1);
      link(D_KNEE + s, D_FOOT + s, C_EXACT, 1);
      link(D_CHEST, D_ELBOW + s, C_EXACT, 0.9);
      link(D_ELBOW + s, D_HAND + s, C_EXACT, 0.95);
      link(D_PELVIS, D_ELBOW + s, C_MIN, 0.25, 0.55);
    }
    this.constraints.push({
      a: D_KNEE,
      b: D_KNEE + 1,
      rest: this.dims.hipX * 2.6,
      type: C_MAX,
      stiff: 0.3,
    });
    this.constraints.push({
      a: D_KNEE,
      b: D_KNEE + 1,
      rest: this.dims.hipX * 0.9,
      type: C_MIN,
      stiff: 0.4,
    });
    this.constraints.push({
      a: D_FOOT,
      b: D_FOOT + 1,
      rest: (this.dims.thigh + this.dims.shin) * 1.05,
      type: C_MAX,
      stiff: 0.3,
    });

    // Impulse away from the round, expressed in the (now frozen) root frame.
    _v1.copy(direction);
    if (_v1.lengthSq() < 1e-8) _v1.set(0, 0, 1);
    _v1.normalize().transformDirection(_mA);
    _v1.y = clamp(_v1.y, -0.25, 0.35);
    _v1.normalize();
    this.staggerDir.copy(_v1);
    this.deathForward.set(0, 0, -1);

    const push = (i: number, sc: number, upward: number): void => {
      this.dVel[i * 3] += _v1.x * sc;
      this.dVel[i * 3 + 1] += _v1.y * sc + upward;
      this.dVel[i * 3 + 2] += _v1.z * sc;
    };

    this.dGrip.fill(0);
    this.dGripDecay.fill(4);
    this.staggerDuration = 0;

    switch (zone) {
      case HitZone.Head:
      case HitZone.Neck: {
        // Lights out. Nothing holds the frame up; the head snaps and the whole
        // body drops where it stood.
        push(D_HEAD, 0.9, -1.1);
        push(D_CHEST, 0.35, -0.2);
        push(D_PELVIS, 0.1, 0);
        this.setFootGrip(0.12, 14);
        break;
      }
      case HitZone.Chest:
      case HitZone.ArmLeft:
      case HitZone.ArmRight: {
        // A stagger, then the legs go. The feet keep their grip long enough to
        // take one step back.
        push(D_CHEST, 2.0, 0.1);
        push(D_HEAD, 1.5, 0);
        push(D_PELVIS, 0.5, 0);
        if (zone === HitZone.ArmLeft) push(D_HAND, 2.2, 0.4);
        if (zone === HitZone.ArmRight) push(D_HAND + 1, 2.2, 0.4);
        this.setFootGrip(1, 2.1);
        this.staggerDuration = 0.34;
        break;
      }
      case HitZone.Abdomen: {
        // Folds forward over the wound before the knees give.
        push(D_CHEST, 0.7, -0.35);
        push(D_HEAD, 0.9, -0.5);
        push(D_KNEE, -0.35, -0.4);
        push(D_KNEE + 1, -0.35, -0.4);
        push(D_HAND, 0.2, -0.4);
        push(D_HAND + 1, 0.2, -0.4);
        this.setFootGrip(0.8, 3.4);
        this.staggerDuration = 0.16;
        break;
      }
      default: {
        // A leg buckles: that hip drops and the body pivots over the good leg.
        const s = zone === HitZone.LegLeft ? 0 : 1;
        push(D_KNEE + s, 1.4, -0.9);
        push(D_FOOT + s, 0.9, 0);
        push(D_PELVIS, 0.4, -0.35);
        push(D_CHEST, 0.5, 0);
        this.dGrip[D_FOOT + s] = 0;
        this.dGrip[D_FOOT + (1 - s)] = 1;
        this.dGripDecay[D_FOOT + s] = 20;
        this.dGripDecay[D_FOOT + (1 - s)] = 1.6;
        break;
      }
    }

    for (let i = 0; i < D_COUNT * 3; i += 3) {
      this.dAnchor[i] = this.dPos[i];
      this.dAnchor[i + 1] = this.dPos[i + 1];
      this.dAnchor[i + 2] = this.dPos[i + 2];
    }
    this.bones[B_WEAPON].visible = !this.isHVT;
  }

  private setFootGrip(amount: number, decay: number): void {
    this.dGrip[D_FOOT] = amount;
    this.dGrip[D_FOOT + 1] = amount;
    this.dGripDecay[D_FOOT] = decay;
    this.dGripDecay[D_FOOT + 1] = decay * 1.15;
  }

  private stepDeath(dt: number): void {
    if (this.settled) return;
    const P = this.dPos;
    const PP = this.dPrev;

    if (this.deathPending) {
      this.deathPending = false;
      for (let i = 0; i < D_COUNT * 3; i++) PP[i] = P[i] - this.dVel[i] * dt;
    }

    const gdt = -DEATH_GRAVITY * dt * dt;
    for (let i = 0; i < D_COUNT; i++) {
      const b = i * 3;
      for (let k = 0; k < 3; k++) {
        const cur = P[b + k];
        const next = cur + (cur - PP[b + k]) * DEATH_DAMPING + (k === 1 ? gdt : 0);
        PP[b + k] = cur;
        P[b + k] = next;
      }
    }

    // Feet keep their grip for a moment so a chest hit staggers before it falls.
    this.staggerTime += dt;
    for (let s = 0; s < 2; s++) {
      const i = D_FOOT + s;
      if (this.dGrip[i] <= 1e-3) continue;
      const b = i * 3;
      if (this.staggerDuration > 0 && this.staggerTime < this.staggerDuration) {
        const step = (dt / this.staggerDuration) * 0.34;
        this.dAnchor[b] += this.staggerDir.x * step;
        this.dAnchor[b + 2] += this.staggerDir.z * step;
      }
      const g = this.dGrip[i] * 0.55;
      P[b] = lerp(P[b], this.dAnchor[b], g);
      P[b + 1] = lerp(P[b + 1], this.dAnchor[b + 1], g * 0.5);
      P[b + 2] = lerp(P[b + 2], this.dAnchor[b + 2], g);
      this.dGrip[i] = Math.max(0, this.dGrip[i] - this.dGripDecay[i] * dt);
    }

    for (let iter = 0; iter < DEATH_ITERATIONS; iter++) {
      for (let c = 0; c < this.constraints.length; c++) {
        const con = this.constraints[c];
        const ia = con.a * 3;
        const ib = con.b * 3;
        const dx = P[ib] - P[ia];
        const dy = P[ib + 1] - P[ia + 1];
        const dz = P[ib + 2] - P[ia + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d < 1e-6) continue;
        if (con.type === C_MAX && d <= con.rest) continue;
        if (con.type === C_MIN && d >= con.rest) continue;
        const diff = ((d - con.rest) / d) * con.stiff;
        const ma = D_MASS[con.a];
        const mb = D_MASS[con.b];
        const wa = mb / (ma + mb);
        const wb = ma / (ma + mb);
        P[ia] += dx * diff * wa;
        P[ia + 1] += dy * diff * wa;
        P[ia + 2] += dz * diff * wa;
        P[ib] -= dx * diff * wb;
        P[ib + 1] -= dy * diff * wb;
        P[ib + 2] -= dz * diff * wb;
      }

      // Knees must not invert. Push them off the wrong side of the hip-ankle
      // line rather than trying to solve a real hinge.
      for (let s = 0; s < 2; s++) {
        const ik = (D_KNEE + s) * 3;
        const ih = D_PELVIS * 3;
        const ifo = (D_FOOT + s) * 3;
        _v0.set(P[ifo] - P[ih], P[ifo + 1] - P[ih + 1], P[ifo + 2] - P[ih + 2]);
        const len = _v0.length();
        if (len < 1e-4) continue;
        _v0.multiplyScalar(1 / len);
        _v1.set(P[ik] - P[ih], P[ik + 1] - P[ih + 1], P[ik + 2] - P[ih + 2]);
        const along = _v1.dot(_v0);
        _v1.addScaledVector(_v0, -along);
        const behind = _v1.dot(this.deathForward);
        if (behind < 0.01) {
          const fix = (0.01 - behind) * 0.5;
          P[ik] += this.deathForward.x * fix;
          P[ik + 1] += this.deathForward.y * fix;
          P[ik + 2] += this.deathForward.z * fix;
        }
      }

      // Ground.
      for (let i = 0; i < D_COUNT; i++) {
        const b = i * 3;
        const r = D_RADIUS[i];
        if (P[b + 1] >= r) continue;
        P[b + 1] = r;
        const vx = P[b] - PP[b];
        const vz = P[b + 2] - PP[b + 2];
        PP[b] = P[b] - vx * (1 - DEATH_GROUND_FRICTION);
        PP[b + 2] = P[b + 2] - vz * (1 - DEATH_GROUND_FRICTION);
        if (PP[b + 1] < P[b + 1]) PP[b + 1] = P[b + 1];
      }
    }

    let motion = 0;
    for (let i = 0; i < D_COUNT * 3; i++) motion += Math.abs(P[i] - PP[i]);
    if (motion < DEATH_SETTLE_MOTION * D_COUNT) {
      this.stillTimer += dt;
      if (this.stillTimer > DEATH_SETTLE_SECONDS) this.settled = true;
    } else {
      this.stillTimer = 0;
    }

    this.applyDeathPose();
  }

  /** Drive the skeleton from the particle chain, parent first. */
  private applyDeathPose(): void {
    const P = this.dPos;
    const bones = this.bones;

    for (let i = 0; i < B_COUNT; i++) {
      const parent = BONE_PARENT[i];
      const bone = bones[i];

      if (parent < 0) {
        bone.position.set(P[0], P[1], P[2]);
        this.worldP[i].set(P[0], P[1], P[2]);
      } else {
        this.worldP[i].copy(bone.position).applyQuaternion(this.worldQ[parent]).add(this.worldP[parent]);
      }

      let handled = false;
      for (let sIdx = 0; sIdx < this.deathSegments.length; sIdx++) {
        const seg = this.deathSegments[sIdx];
        if (seg.bone !== i) continue;
        const p = seg.particle * 3;
        _v0.set(P[p], P[p + 1], P[p + 2]).sub(this.worldP[i]);
        if (_v0.lengthSq() < 1e-8) break;
        _v0.normalize();
        _ikY.copy(_v0).multiplyScalar(seg.axis);
        _v1.copy(FALLBACK_REF);
        _ikX.copy(_ikY).cross(_v1);
        if (_ikX.lengthSq() < 1e-6) {
          _v1.copy(FALLBACK_REF2);
          _ikX.copy(_ikY).cross(_v1);
        }
        _ikX.normalize();
        _ikZ.copy(_ikX).cross(_ikY).normalize();
        _basis.makeBasis(_ikX, _ikY, _ikZ);
        _qa.setFromRotationMatrix(_basis);
        this.worldQ[i].copy(_qa);
        if (parent < 0) bone.quaternion.copy(_qa);
        else bone.quaternion.copy(_qb.copy(this.worldQ[parent]).invert()).multiply(_qa);
        bone.rotation.setFromQuaternion(bone.quaternion, bone.rotation.order);
        handled = true;
        break;
      }

      if (!handled) {
        // Passive bone: relax toward rest. Slack limbs, not a mannequin.
        if (i === B_WEAPON) {
          bone.position.set(ANCHOR_LOW.px, ANCHOR_LOW.py * 1.4, ANCHOR_LOW.pz);
          bone.rotation.set(-1.15, 0.35, 0.5);
        } else if (i === B_NECK || i === B_HEAD) {
          bone.rotation.set(0.12, 0.06, 0.05);
        } else if (i >= B_COAT) {
          bone.rotation.set(0.05, 0, 0);
        } else if (i >= B_FOOT && i < B_WEAPON) {
          bone.rotation.set(-0.35, 0, 0);
        } else {
          bone.rotation.set(0, 0, 0);
        }
        bone.quaternion.setFromEuler(bone.rotation);
        this.worldQ[i].copy(parent < 0 ? bone.quaternion : _qb.copy(this.worldQ[parent]).multiply(bone.quaternion));
      }
      bone.updateMatrix();
    }
  }

  // -----------------------------------------------------------------------
  // Output
  // -----------------------------------------------------------------------

  private refresh(): void {
    this.root.updateMatrixWorld(true);
    const specs = this.zoneSpecs;
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const z = this.zones[i];
      z.a.set(s.ax, s.ay, s.az).applyMatrix4(this.bones[s.boneA].matrixWorld);
      z.b.set(s.bx, s.by, s.bz).applyMatrix4(this.bones[s.boneB].matrixWorld);
    }
    this.muzzle.setFromMatrixPosition(this.muzzleNode.matrixWorld);
    this.eye.setFromMatrixPosition(this.eyeNode.matrixWorld);
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.root.visible = visible;
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const geo of this.owned) geo.dispose();
    this.owned.length = 0;
    this.skeleton?.dispose();
    this.skeleton = null;
    this.root.clear();
    this.bones.length = 0;
  }
}

/**
 * Build one figure. Geometry is unique per figure (heights and builds differ),
 * materials are shared with the rest of the world through the library.
 */
export function createFigure(opts: FigureOptions, materials: MaterialLibrary): Figure {
  return new FigureImpl(opts, materials);
}
