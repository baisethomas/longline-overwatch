/**
 * ============================================================================
 * FIRST-PERSON PRESENTATION — the rifle you actually see
 * ============================================================================
 *
 * Three things live here:
 *
 *  1. THE MODEL. `buildRifleModel()` authors the whole rifle from code — boxes,
 *     cylinders, tori and lathes, transformed into place and merged down to one
 *     mesh per material per articulated group. Nine draw calls, ~5.6k triangles.
 *
 *     Model space: origin on the BORE AXIS at the rear face of the receiver.
 *     +X right, +Y up, −Z toward the muzzle — the same convention as eye space,
 *     so the rifle can be parented straight into the view model scene.
 *
 *  2. THE ANIMATION. Entirely procedural; there is not a keyframe in the
 *     project. Poses are blended, and every transient — inertia, bob, the bolt
 *     stroke, recoil, lean, stance — is an additive layer on top.
 *
 *     The single most important thing in this file is the INERTIA LAG. A rifle
 *     weighs seven kilograms and a head does not. When the player snaps 90°,
 *     the rifle must arrive late, overshoot slightly, and settle. Without that
 *     the weapon is a decal glued to the camera; with it, it has mass.
 *
 *  3. THE WORLD-SIDE EFFECTS. Ejected brass, the muzzle flash and its light are
 *     added to the WORLD scene, not the overlay: a case has to fall onto the
 *     actual ground and stay there, and a flash has to light the actual rock.
 *     Only the rifle itself belongs in the overlay.
 *
 * No hands are modelled. The rifle's own motion carries the bolt stroke: as the
 * firing hand leaves the grip the butt stays in the shoulder and the muzzle
 * drops and rolls, which is what you would see over the top of the optic
 * anyway. Adding two floating gloves would cost more than it bought.
 * ============================================================================
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import type { GameContext } from '../core/context';
import { ATMOSPHERE, RENDER_ORDER, RIFLE } from '../core/constants';
import { Stance, WeaponState } from '../core/types';
import { angleDelta, clamp, clamp01, damp, lerp, smootherstep } from '../core/units';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import { BOLT_BEATS, RELOAD_EMPTY_BEATS, RELOAD_TACTICAL_BEATS, type RifleSystem } from './rifle';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Optical axis height above the bore. Must match the ballistics assumption. */
const OPTIC_HEIGHT = RIFLE.sightHeight;
/** Model-space Z of the ocular lens — the point the eye is placed behind. */
const OCULAR_Z = 0.1;
/**
 * Eye relief when scoped. The overlay camera's near plane is 0.08 m, so any
 * value below about 0.09 clips the eyepiece open and shows the tube interior.
 */
const EYE_RELIEF = 0.108;

/** Above this ADS progress the model is hidden and the optic post pass owns the frame. */
const SCOPE_HIDE_AT = 0.97;

/** Inertia. Higher stiffness settles faster; damping below 2·sqrt(k) overshoots. */
const LAG_GAIN = 0.62;
const LAG_STIFFNESS = 170;
const LAG_DAMPING = 17;
const LAG_LIMIT = 0.22;

const BOB_HALF_LIFE = 0.09;
const REDUCED_MOTION = 0.28;

/** Ejected brass. */
const CASE_POOL = 14;
const CASE_LENGTH = 0.07;
const CASE_RADIUS = 0.0056;
const CASE_REST_SECONDS = 26;

/** Smoke. */
const SMOKE_POOL = 24;

// ---------------------------------------------------------------------------
// Module scratch — nothing below allocates per frame.
// ---------------------------------------------------------------------------

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _scale = new THREE.Vector3(1, 1, 1);
const _axis = new THREE.Vector3();
const _v2 = new THREE.Vector3();

// ---------------------------------------------------------------------------
// GEOMETRY BUILDER
// ---------------------------------------------------------------------------

/** Accumulates transformed geometry into one bucket per material key. */
class PartBucket {
  private readonly buckets = new Map<MaterialKey, THREE.BufferGeometry[]>();

  add(key: MaterialKey, geometry: THREE.BufferGeometry): void {
    let list = this.buckets.get(key);
    if (!list) {
      list = [];
      this.buckets.set(key, list);
    }
    list.push(geometry);
  }

  /** Box, sized then placed. Rotations are applied before the translation. */
  box(
    key: MaterialKey,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const g = new THREE.BoxGeometry(w, h, d);
    place(g, x, y, z, rx, ry, rz);
    this.add(key, g);
  }

  /** Cylinder whose axis runs along −Z (the barrel axis) unless rotated. */
  tube(
    key: MaterialKey,
    rTop: number,
    rBottom: number,
    length: number,
    segments: number,
    x: number,
    y: number,
    z: number,
    open = false,
    rx = -Math.PI / 2,
    ry = 0,
    rz = 0,
  ): void {
    const g = new THREE.CylinderGeometry(rTop, rBottom, length, segments, 1, open);
    place(g, x, y, z, rx, ry, rz);
    this.add(key, g);
  }

  /** Cylinder whose axis runs along +Y — turrets, the grip cap, mag catch. */
  post(
    key: MaterialKey,
    rTop: number,
    rBottom: number,
    length: number,
    segments: number,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const g = new THREE.CylinderGeometry(rTop, rBottom, length, segments, 1, false);
    place(g, x, y, z, rx, ry, rz);
    this.add(key, g);
  }

  /** Torus, for sling loops and swivel eyes. Lies in the XY plane unrotated. */
  ring(
    key: MaterialKey,
    radius: number,
    thickness: number,
    radialSegments: number,
    tubularSegments: number,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const g = new THREE.TorusGeometry(radius, thickness, radialSegments, tubularSegments);
    place(g, x, y, z, rx, ry, rz);
    this.add(key, g);
  }

  sphere(key: MaterialKey, r: number, seg: number, x: number, y: number, z: number): void {
    const g = new THREE.SphereGeometry(r, seg, Math.max(4, seg >> 1));
    place(g, x, y, z, 0, 0, 0);
    this.add(key, g);
  }

  /**
   * Merge every bucket into one mesh per material and parent them to `parent`.
   * Returns the triangle total.
   */
  build(materials: MaterialLibrary, parent: THREE.Object3D, name: string): number {
    let triangles = 0;
    for (const [key, list] of this.buckets) {
      if (list.length === 0) continue;
      const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
      if (list.length > 1) for (const g of list) g.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, materials.get(key));
      mesh.name = `${name}.${key}`;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = RENDER_ORDER.ViewModel;
      parent.add(mesh);
      const index = merged.getIndex();
      triangles += index
        ? index.count / 3
        : merged.getAttribute('position').count / 3;
    }
    this.buckets.clear();
    return triangles;
  }
}

function place(
  g: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  rx: number,
  ry: number,
  rz: number,
): void {
  _e.set(rx, ry, rz, 'YXZ');
  _q.setFromEuler(_e);
  _v.set(x, y, z);
  _scale.set(1, 1, 1);
  _m.compose(_v, _q, _scale);
  g.applyMatrix4(_m);
}

export interface RifleModel {
  readonly root: THREE.Group;
  /** Articulated bolt: translates along +Z and rotates about the bore axis. */
  readonly bolt: THREE.Group;
  readonly magazine: THREE.Group;
  readonly suppressor: THREE.Group;
  readonly bipod: THREE.Group;
  /** Empty at the crown of the barrel or the suppressor, whichever is fitted. */
  readonly muzzleTip: THREE.Object3D;
  /** Empty at the ejection port, on the right of the receiver. */
  readonly ejectionPort: THREE.Object3D;
  readonly triangles: number;
  dispose(): void;
}

/**
 * Build the rifle. Every dimension below is metres and was chosen against the
 * scale reference in core/units.ts: 1.30 m overall with the can fitted, 1.08 m
 * without, 5.7 kg of visual mass, optic axis 58 mm over the bore.
 */
export function buildRifleModel(materials: MaterialLibrary): RifleModel {
  const root = new THREE.Group();
  root.name = 'rifle';

  const staticParts = new PartBucket();
  const boltParts = new PartBucket();
  const magParts = new PartBucket();
  const canParts = new PartBucket();
  const bipodParts = new PartBucket();

  // -- receiver: a flat-sided extrusion, not a tube -------------------------
  staticParts.box('rifleMetal', 0.042, 0.062, 0.30, 0, 0.002, -0.085);
  // Ejection port cheek and the shell deflector below it.
  staticParts.box('rifleMetal', 0.006, 0.03, 0.07, 0.023, 0.012, -0.04);
  staticParts.box('rifleMetal', 0.004, 0.016, 0.026, 0.024, -0.006, -0.008, 0, 0, -0.5);
  // Recoil lug block under the receiver ring.
  staticParts.box('rifleMetal', 0.05, 0.028, 0.05, 0, -0.043, -0.13);
  // Two-position safety on the left tang, and the bolt release ahead of it.
  staticParts.box('rifleMetal', 0.008, 0.02, 0.03, -0.024, 0.014, 0.05, 0, 0, 0.4);
  staticParts.post('rifleMetal', 0.007, 0.007, 0.01, 10, -0.024, 0.014, 0.05, 0, 0, Math.PI / 2);
  staticParts.box('rifleMetal', 0.006, 0.014, 0.016, -0.023, -0.004, -0.012, 0, 0, -0.3);
  // Port lip: the top edge of the ejection cut, rolled outboard.
  staticParts.box('rifleMetal', 0.007, 0.006, 0.07, 0.022, 0.028, -0.04, 0, 0, 0.45);

  // -- top rail: 18 slots, cut by leaving gaps rather than by CSG ------------
  staticParts.box('rifleMetal', 0.021, 0.006, 0.36, 0, 0.036, -0.11);
  for (let i = 0; i < 18; i++) {
    const z = 0.055 - i * 0.0195;
    staticParts.box('rifleMetal', 0.0232, 0.0055, 0.0105, 0, 0.0405, z);
  }
  // Four action screws through the chassis into the receiver.
  for (const z of [-0.055, -0.185]) {
    for (const x of [-0.014, 0.014]) {
      staticParts.post('rifleMetal', 0.0042, 0.0042, 0.012, 8, x, -0.052, z);
    }
  }

  // -- chassis fore-end: angular aluminium, chamfered, vented ---------------
  staticParts.box('rifleMetal', 0.054, 0.052, 0.365, 0, -0.038, -0.42);
  // Chamfers: two thin plates rolled 45° along the lower corners.
  staticParts.box('rifleMetal', 0.022, 0.014, 0.365, 0.026, -0.058, -0.42, 0, 0, 0.79);
  staticParts.box('rifleMetal', 0.022, 0.014, 0.365, -0.026, -0.058, -0.42, 0, 0, -0.79);
  // M-slot vents down both flanks — six a side.
  for (let i = 0; i < 6; i++) {
    const z = -0.29 - i * 0.045;
    staticParts.box('rifleMetal', 0.004, 0.016, 0.03, 0.0275, -0.036, z);
    staticParts.box('rifleMetal', 0.004, 0.016, 0.03, -0.0275, -0.036, z);
  }
  // Fore-end tip cap and the barricade stop under it.
  staticParts.box('rifleMetal', 0.05, 0.048, 0.014, 0, -0.038, -0.604);
  staticParts.box('rifleMetal', 0.03, 0.02, 0.05, 0, -0.07, -0.5);
  // Dovetail rail along the belly, with the dovetails cut as alternating teeth.
  staticParts.box('rifleMetal', 0.038, 0.008, 0.33, 0, -0.066, -0.43);
  for (let i = 0; i < 11; i++) {
    const z = -0.28 - i * 0.028;
    staticParts.box('rifleMetal', 0.044, 0.005, 0.016, 0, -0.0705, z);
  }
  // Hand stop clamped to the rail, and a QD sling cup either side of it.
  staticParts.box('rifleMetal', 0.036, 0.02, 0.026, 0, -0.082, -0.395);
  staticParts.box('rifleMetal', 0.02, 0.026, 0.014, 0, -0.094, -0.383, 0.35, 0, 0);
  for (const side of [-1, 1]) {
    staticParts.post('rifleMetal', 0.008, 0.008, 0.008, 10, side * 0.027, -0.038, -0.34, 0, 0, Math.PI / 2);
    staticParts.ring('rifleMetal', 0.0115, 0.0028, 8, 10, side * 0.033, -0.038, -0.34, 0, Math.PI / 2, 0);
  }

  // -- barrel: thick, fluted, free-floated ----------------------------------
  staticParts.tube('rifleMetal', 0.0165, 0.0165, 0.07, 24, 0, 0, -0.245);
  staticParts.tube('rifleMetal', 0.0135, 0.0155, 0.44, 24, 0, 0, -0.5);
  // Twelve flutes: shallow ribs standing proud of the barrel, which reads the
  // same as a cut flute at this scale and costs a third of the triangles.
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const r = 0.0138;
    staticParts.box(
      'rifleMetal',
      0.005,
      0.005,
      0.3,
      Math.cos(a) * r,
      Math.sin(a) * r,
      -0.49,
      0,
      0,
      a,
    );
  }
  // Muzzle threads and the protector shoulder.
  staticParts.tube('rifleMetal', 0.0128, 0.0128, 0.045, 18, 0, 0, -0.742);
  staticParts.tube('rifleMetal', 0.0158, 0.0158, 0.008, 18, 0, 0, -0.722);
  // Brake ports, cut top-left and top-right. Only visible with the can off,
  // which is exactly when the player is being told the rifle is loud.
  for (let i = 0; i < 3; i++) {
    const z = -0.732 - i * 0.013;
    staticParts.box('rifleMetal', 0.028, 0.004, 0.006, 0, 0.005, z, 0, 0, 0.6);
    staticParts.box('rifleMetal', 0.028, 0.004, 0.006, 0, 0.005, z, 0, 0, -0.6);
  }

  // -- pistol grip: raked, with a palm swell and a stippled panel -----------
  staticParts.box('rifleMetal', 0.03, 0.115, 0.042, 0, -0.085, 0.028, 0.28, 0, 0);
  staticParts.box('rifleStock', 0.034, 0.088, 0.014, 0, -0.088, 0.05, 0.28, 0, 0);
  staticParts.box('rifleStock', 0.034, 0.088, 0.014, 0, -0.082, 0.006, 0.28, 0, 0);
  staticParts.post('rifleMetal', 0.017, 0.019, 0.012, 10, 0, -0.145, 0.045, 0.28, 0, 0);

  // -- trigger guard and trigger --------------------------------------------
  staticParts.box('rifleMetal', 0.006, 0.03, 0.008, 0, -0.05, -0.006);
  staticParts.box('rifleMetal', 0.006, 0.03, 0.008, 0, -0.05, -0.072);
  staticParts.box('rifleMetal', 0.006, 0.008, 0.075, 0, -0.064, -0.039);
  staticParts.box('rifleMetal', 0.004, 0.024, 0.006, 0, -0.046, -0.03, -0.16, 0, 0);
  // Magazine well.
  staticParts.box('rifleMetal', 0.038, 0.03, 0.014, 0, -0.045, -0.086);
  staticParts.box('rifleMetal', 0.038, 0.03, 0.014, 0, -0.045, -0.148);
  staticParts.box('rifleMetal', 0.006, 0.03, 0.062, 0.019, -0.045, -0.117);
  staticParts.box('rifleMetal', 0.006, 0.03, 0.062, -0.019, -0.045, -0.117);
  // Paddle release, forward of the well.
  staticParts.box('rifleMetal', 0.03, 0.008, 0.016, 0, -0.056, -0.162, 0.3, 0, 0);

  // -- folding skeleton stock ------------------------------------------------
  // Hinge block at the rear of the receiver.
  staticParts.box('rifleMetal', 0.04, 0.05, 0.03, 0, 0.002, 0.08);
  staticParts.post('rifleMetal', 0.014, 0.014, 0.046, 12, 0, 0.002, 0.088, 0, 0, Math.PI / 2);
  // Two rails and two cross struts — an open skeleton, not a slab.
  staticParts.box('rifleMetal', 0.014, 0.012, 0.2, 0, 0.026, 0.192, -0.04, 0, 0);
  staticParts.box('rifleMetal', 0.014, 0.012, 0.2, 0, -0.03, 0.19, 0.05, 0, 0);
  staticParts.box('rifleMetal', 0.011, 0.05, 0.011, 0, -0.004, 0.135);
  staticParts.box('rifleMetal', 0.011, 0.052, 0.011, 0, -0.004, 0.245, 0.16, 0, 0);
  // Butt plate and the adjustable pad rail.
  staticParts.box('rifleMetal', 0.03, 0.088, 0.012, 0, -0.008, 0.294);
  staticParts.box('rifleStock', 0.036, 0.098, 0.018, 0, -0.008, 0.307);
  // Adjustable cheek riser on its two posts.
  staticParts.post('rifleMetal', 0.006, 0.006, 0.036, 8, 0, 0.038, 0.148);
  staticParts.post('rifleMetal', 0.006, 0.006, 0.036, 8, 0, 0.038, 0.216);
  staticParts.box('rifleStock', 0.034, 0.017, 0.115, 0, 0.06, 0.182, -0.03, 0, 0);
  // Cheek riser thumbwheel and its locking collar.
  staticParts.post('rifleMetal', 0.011, 0.011, 0.007, 14, 0.019, 0.046, 0.148, 0, 0, Math.PI / 2);
  staticParts.post('rifleMetal', 0.011, 0.011, 0.007, 14, 0.019, 0.046, 0.216, 0, 0, Math.PI / 2);
  // Butt pad hooks — the toe hook a rear bag rides against.
  staticParts.box('rifleMetal', 0.026, 0.014, 0.026, 0, -0.052, 0.292, -0.5, 0, 0);
  staticParts.box('rifleMetal', 0.026, 0.012, 0.02, 0, 0.036, 0.292, 0.4, 0, 0);
  // Rear sling loop through the skeleton.
  staticParts.ring('rifleMetal', 0.011, 0.0028, 8, 10, 0, -0.03, 0.262, 0, Math.PI / 2, 0);
  // Monopod boss under the toe.
  staticParts.box('rifleMetal', 0.018, 0.016, 0.03, 0, -0.05, 0.256);

  // -- optic: 34 mm tube, 82 mm objective, exposed turrets ------------------
  const oy = OPTIC_HEIGHT;
  // Rings.
  staticParts.tube('opticBody', 0.024, 0.024, 0.024, 16, 0, oy, -0.02);
  staticParts.tube('opticBody', 0.024, 0.024, 0.024, 16, 0, oy, -0.17);
  staticParts.box('opticBody', 0.03, 0.028, 0.024, 0, oy - 0.028, -0.02);
  staticParts.box('opticBody', 0.03, 0.028, 0.024, 0, oy - 0.028, -0.17);
  // Ocular housing, dioptre ring, main tube, objective bell, sunshade.
  staticParts.tube('opticBody', 0.0245, 0.0245, 0.062, 20, 0, oy, 0.072);
  staticParts.tube('opticBody', 0.026, 0.026, 0.012, 20, 0, oy, 0.038);
  staticParts.tube('opticBody', 0.017, 0.017, 0.24, 20, 0, oy, -0.08);
  staticParts.tube('opticBody', 0.0175, 0.033, 0.05, 20, 0, oy, -0.225);
  staticParts.tube('opticBody', 0.0335, 0.0335, 0.055, 20, 0, oy, -0.278);
  staticParts.tube('opticBody', 0.0325, 0.0325, 0.05, 20, 0, oy, -0.33, true);
  // Magnification ring with a throw lever.
  staticParts.tube('opticBody', 0.0272, 0.0272, 0.018, 20, 0, oy, 0.05);
  staticParts.box('opticBody', 0.008, 0.03, 0.01, 0.024, oy + 0.02, 0.05, 0, 0, -0.5);
  // Lenses. Two thin discs set inside the housings, so the coating catches the
  // low sun exactly where a real one would.
  staticParts.tube('opticGlass', 0.0315, 0.0315, 0.004, 20, 0, oy, -0.3);
  staticParts.tube('opticGlass', 0.0225, 0.0225, 0.004, 20, 0, oy, 0.098);
  // Elevation turret (top), windage (right), parallax (left).
  staticParts.post('opticBody', 0.021, 0.023, 0.03, 16, 0, oy + 0.03, -0.115);
  staticParts.post('opticBody', 0.0155, 0.0155, 0.008, 16, 0, oy + 0.049, -0.115);
  staticParts.post('opticBody', 0.019, 0.021, 0.028, 14, 0.031, oy, -0.115, 0, 0, Math.PI / 2);
  staticParts.post('opticBody', 0.018, 0.02, 0.024, 14, -0.029, oy, -0.115, 0, 0, Math.PI / 2);
  // Screw-on caps hanging off the windage and parallax turrets, and the
  // anti-cant bubble clamped to the rear ring.
  staticParts.post('opticBody', 0.021, 0.021, 0.01, 14, 0.049, oy, -0.115, 0, 0, Math.PI / 2);
  staticParts.post('opticBody', 0.02, 0.02, 0.01, 14, -0.045, oy, -0.115, 0, 0, Math.PI / 2);
  staticParts.box('opticBody', 0.03, 0.008, 0.01, -0.03, oy - 0.024, -0.02, 0, 0, 0.2);
  staticParts.tube('opticGlass', 0.006, 0.006, 0.018, 10, -0.042, oy - 0.03, -0.02, false, 0, Math.PI / 2, 0);
  // Turret knurling — twelve ribs on the elevation knob, eight on the windage.
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    staticParts.box(
      'opticBody',
      0.004,
      0.03,
      0.006,
      Math.cos(a) * 0.0215,
      oy + 0.03,
      -0.115 + Math.sin(a) * 0.0215,
      0,
      -a,
      0,
    );
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    staticParts.box(
      'opticBody',
      0.006,
      0.004,
      0.026,
      0.031,
      oy + Math.cos(a) * 0.0195,
      -0.115 + Math.sin(a) * 0.0195,
      -a,
      0,
      0,
    );
  }

  // -- bolt (articulated) ----------------------------------------------------
  boltParts.tube('rifleMetal', 0.0105, 0.0105, 0.155, 14, 0, 0.006, -0.04);
  boltParts.tube('rifleMetal', 0.0135, 0.0135, 0.02, 14, 0, 0.006, -0.115);
  boltParts.tube('rifleMetal', 0.014, 0.014, 0.014, 14, 0, 0.006, 0.036);
  // Handle arm, out and back, with the big round knob on the end.
  boltParts.box('rifleMetal', 0.036, 0.008, 0.009, 0.026, 0.006, 0.028, 0, 0, -0.32);
  boltParts.sphere('rifleMetal', 0.0135, 12, 0.046, -0.006, 0.028);
  boltParts.tube('rifleMetal', 0.006, 0.006, 0.012, 8, 0.041, -0.002, 0.028, false, 0, 0, 1.25);
  // Shroud, cocking indicator and the three locking lugs at the head.
  boltParts.tube('rifleMetal', 0.0118, 0.0118, 0.022, 14, 0, 0.006, 0.052);
  boltParts.tube('rifleMetal', 0.0035, 0.0035, 0.014, 8, 0, 0.006, 0.068);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.5;
    boltParts.box(
      'rifleMetal',
      0.006,
      0.006,
      0.016,
      Math.cos(a) * 0.0125,
      0.006 + Math.sin(a) * 0.0125,
      -0.115,
      0,
      0,
      a,
    );
  }

  // -- magazine (articulated) ------------------------------------------------
  magParts.box('rifleMetal', 0.03, 0.09, 0.058, 0, -0.088, -0.117, 0.04, 0, 0);
  magParts.box('rifleMetal', 0.034, 0.012, 0.062, 0, -0.046, -0.117);
  magParts.box('rifleStock', 0.031, 0.014, 0.06, 0, -0.132, -0.121);
  // Feed lips, the follower under them, and the floorplate catch.
  magParts.box('rifleMetal', 0.008, 0.006, 0.05, 0.012, -0.043, -0.117);
  magParts.box('rifleMetal', 0.008, 0.006, 0.05, -0.012, -0.043, -0.117);
  magParts.box('rifleStock', 0.022, 0.007, 0.044, 0, -0.05, -0.117, 0.06, 0, 0);
  magParts.box('rifleMetal', 0.014, 0.006, 0.01, 0, -0.126, -0.146);
  // Witness holes.
  for (let i = 0; i < 4; i++) {
    magParts.box('rifleMetal', 0.032, 0.004, 0.006, 0, -0.062 - i * 0.017, -0.146);
  }

  // -- suppressor (articulated: detachable) ---------------------------------
  canParts.tube('rifleSuppressor', 0.0245, 0.0245, 0.225, 24, 0, 0, -0.86);
  canParts.tube('rifleSuppressor', 0.0265, 0.0265, 0.016, 24, 0, 0, -0.756);
  canParts.tube('rifleSuppressor', 0.021, 0.0245, 0.014, 24, 0, 0, -0.977);
  // Quick-detach latch and its lever, on the left of the mount collar.
  canParts.box('rifleSuppressor', 0.008, 0.014, 0.024, -0.026, 0, -0.756);
  canParts.box('rifleSuppressor', 0.006, 0.008, 0.03, -0.031, 0.006, -0.75, 0.3, 0, 0);
  // Knurled bands so it reads as a can and not a pipe.
  for (let i = 0; i < 5; i++) {
    canParts.tube('rifleSuppressor', 0.0252, 0.0252, 0.006, 24, 0, 0, -0.79 - i * 0.042);
  }

  // -- bipod, folded back under the fore-end --------------------------------
  bipodParts.box('rifleMetal', 0.026, 0.018, 0.05, 0, -0.068, -0.53);
  for (const side of [-1, 1]) {
    bipodParts.box('rifleMetal', 0.009, 0.009, 0.16, side * 0.016, -0.072, -0.45, 0, side * 0.16, 0);
    bipodParts.box('rifleMetal', 0.007, 0.007, 0.09, side * 0.021, -0.072, -0.34, 0, side * 0.16, 0);
    bipodParts.box('rifleMetal', 0.012, 0.012, 0.014, side * 0.024, -0.072, -0.297);
    // Rubber foot, return spring and the leg pivot.
    bipodParts.post('rifleMetal', 0.009, 0.007, 0.016, 10, side * 0.024, -0.072, -0.288, Math.PI / 2, 0, 0);
    bipodParts.tube('rifleMetal', 0.006, 0.006, 0.05, 10, side * 0.017, -0.072, -0.48, true, -Math.PI / 2, side * 0.16, 0);
    bipodParts.post('rifleMetal', 0.007, 0.007, 0.014, 10, side * 0.013, -0.068, -0.53, 0, 0, Math.PI / 2);
  }

  // -- assemble --------------------------------------------------------------
  let triangles = staticParts.build(materials, root, 'rifle');

  const bolt = new THREE.Group();
  bolt.name = 'rifle.bolt';
  triangles += boltParts.build(materials, bolt, 'bolt');
  root.add(bolt);

  const magazine = new THREE.Group();
  magazine.name = 'rifle.magazine';
  triangles += magParts.build(materials, magazine, 'mag');
  root.add(magazine);

  const suppressor = new THREE.Group();
  suppressor.name = 'rifle.suppressor';
  triangles += canParts.build(materials, suppressor, 'can');
  suppressor.visible = false;
  root.add(suppressor);

  const bipod = new THREE.Group();
  bipod.name = 'rifle.bipod';
  triangles += bipodParts.build(materials, bipod, 'bipod');
  root.add(bipod);

  const muzzleTip = new THREE.Object3D();
  muzzleTip.name = 'rifle.muzzle';
  muzzleTip.position.set(0, 0, -0.765);
  root.add(muzzleTip);

  const ejectionPort = new THREE.Object3D();
  ejectionPort.name = 'rifle.ejectionPort';
  ejectionPort.position.set(0.024, 0.012, -0.04);
  root.add(ejectionPort);

  const model: RifleModel = {
    root,
    bolt,
    magazine,
    suppressor,
    bipod,
    muzzleTip,
    ejectionPort,
    triangles,
    dispose(): void {
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) mesh.geometry.dispose();
      });
      root.clear();
    },
  };
  return model;
}

// ---------------------------------------------------------------------------
// POSES
// ---------------------------------------------------------------------------

interface Pose {
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

/** Low ready: canted in, held off to the right, muzzle a little down. */
const POSE_HIP: Pose = { px: 0.118, py: -0.138, pz: -0.3, rx: -0.045, ry: -0.062, rz: 0.05 };

/** Scoped: the optical axis is placed exactly on the view axis. */
const POSE_ADS: Pose = {
  px: 0,
  py: -OPTIC_HEIGHT,
  pz: -(OCULAR_Z + EYE_RELIEF),
  rx: 0,
  ry: 0,
  rz: 0,
};

/** Sprint: carried down and across. Unmistakably not a firing position. */
const POSE_SPRINT: Pose = { px: 0.15, py: -0.245, pz: -0.235, rx: -0.5, ry: 0.52, rz: 0.42 };

function blendPose(a: Pose, b: Pose, t: number, out: MutablePose): void {
  out.px = lerp(a.px, b.px, t);
  out.py = lerp(a.py, b.py, t);
  out.pz = lerp(a.pz, b.pz, t);
  out.rx = lerp(a.rx, b.rx, t);
  out.ry = lerp(a.ry, b.ry, t);
  out.rz = lerp(a.rz, b.rz, t);
}

interface MutablePose {
  px: number;
  py: number;
  pz: number;
  rx: number;
  ry: number;
  rz: number;
}

// ---------------------------------------------------------------------------
// EFFECT MATERIALS
// ---------------------------------------------------------------------------

const FLASH_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const FLASH_FRAG = /* glsl */ `
varying vec2 vUv;
uniform vec3 uColour;
uniform float uIntensity;
uniform float uRays;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length( p );
  float a = atan( p.y, p.x );
  float star = 0.5 + 0.5 * pow( abs( cos( a * 3.0 ) ), 8.0 );
  float core = exp( -r * r * 11.0 );
  float ray = exp( -r * 4.2 ) * star * uRays;
  float alpha = clamp( core * 1.35 + ray * 0.6, 0.0, 1.0 ) * uIntensity;
  if ( alpha < 0.002 ) discard;
  gl_FragColor = vec4( uColour * alpha, alpha );
}
`;

const SMOKE_VERT = /* glsl */ `
attribute float aSize;
attribute float aFade;
varying float vFade;
void main() {
  vFade = aFade;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  gl_PointSize = aSize * 900.0 / max( -mv.z, 0.08 );
  gl_Position = projectionMatrix * mv;
}
`;

const SMOKE_FRAG = /* glsl */ `
varying float vFade;
uniform vec3 uColour;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r = dot( p, p );
  if ( r > 1.0 ) discard;
  float a = ( 1.0 - r ) * ( 1.0 - r ) * vFade;
  if ( a < 0.004 ) discard;
  gl_FragColor = vec4( uColour, a * 0.42 );
}
`;

// ---------------------------------------------------------------------------
// CASE POOL
// ---------------------------------------------------------------------------

interface SpentCase {
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  readonly spin: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  alive: boolean;
  resting: boolean;
  age: number;
  bounces: number;
}

export interface ViewModelOptions {
  /**
   * Draw the muzzle flash, its light and the smoke here. Set false once an IFx
   * implementation exists that draws its own from 'shot.fired', or the flash
   * happens twice.
   */
  readonly muzzleFlash?: boolean;
}

// ---------------------------------------------------------------------------
// THE VIEW MODEL
// ---------------------------------------------------------------------------

export class RifleViewModel {
  readonly model: RifleModel;

  private readonly ctx: GameContext;
  private readonly rifle: RifleSystem;

  /** Eye-space container. Parented to the renderer's view model root. */
  private readonly container = new THREE.Group();
  private readonly parent: THREE.Object3D;
  private readonly ownsTransform: boolean;

  // -- world-side effects ----------------------------------------------------
  private readonly worldFx = new THREE.Group();
  private readonly caseMesh: THREE.InstancedMesh;
  private readonly caseMaterial: THREE.MeshStandardMaterial;
  private readonly cases: SpentCase[] = [];
  private caseCursor = 0;
  private caseGeometry: THREE.BufferGeometry;

  private readonly flashCore: THREE.Mesh;
  private readonly flashCard: THREE.Mesh;
  private readonly flashCoreMaterial: THREE.ShaderMaterial;
  private readonly flashCardMaterial: THREE.ShaderMaterial;
  private readonly flashLight: THREE.PointLight;
  private flashTimer = 0;
  private flashDuration: number = RIFLE.muzzleFlashSeconds;
  private flashScale = 1;
  private flashSuppressed = false;

  private readonly smokePoints: THREE.Points;
  private readonly smokeGeometry: THREE.BufferGeometry;
  private readonly smokeMaterial: THREE.ShaderMaterial;
  private readonly smokePos: Float32Array;
  private readonly smokeVel: Float32Array;
  private readonly smokeSize: Float32Array;
  private readonly smokeFade: Float32Array;
  private readonly smokeLife: Float32Array;
  private smokeCursor = 0;
  private smokeLive = 0;

  // -- animation state -------------------------------------------------------
  private readonly pose: MutablePose = { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 };
  /** World-space anchors resolved from the posed model, refreshed each frame. */
  private readonly visualMuzzle = new THREE.Vector3();
  private readonly visualPort = new THREE.Vector3();
  private readonly visualDir = new THREE.Vector3(0, 0, -1);
  private anchorsValid = false;
  private pendingEject = 0;
  private pendingSmoke = 0;
  private pendingSmokeSuppressed = false;

  private lagYaw = 0;
  private lagPitch = 0;
  private lagYawVel = 0;
  private lagPitchVel = 0;
  private prevYaw = 0;
  private prevPitch = 0;
  private bobDistance = 0;
  private bobAmount = 0;
  private sprintBlend = 0;
  private stanceDrop = 0;
  private prevEyeHeight = 0;
  private magDropped = false;
  private readonly showFlash: boolean;
  private disposed = false;

  constructor(
    ctx: GameContext,
    materials: MaterialLibrary,
    rifle: RifleSystem,
    options: ViewModelOptions = {},
  ) {
    this.ctx = ctx;
    this.rifle = rifle;
    this.showFlash = options.muzzleFlash !== false;

    this.model = buildRifleModel(materials);
    this.container.name = 'rifle.container';
    this.container.add(this.model.root);

    // The renderer publishes an eye-space root whose matrix is slaved to the
    // camera every frame. Use it when it exists; otherwise fall back to the
    // overlay scene and carry the camera transform ourselves.
    const host = ctx.renderer as unknown as { viewModelRoot?: THREE.Object3D };
    const eyeRoot = host.viewModelRoot;
    this.ownsTransform = !eyeRoot;
    this.parent = eyeRoot ?? ctx.renderer.viewModelScene;
    this.parent.add(this.container);

    // -- world-side effects --------------------------------------------------
    this.worldFx.name = 'rifle.worldFx';
    this.worldFx.matrixAutoUpdate = false;
    ctx.renderer.scene.add(this.worldFx);

    // Spent brass. There is no brass key in the material library — the library
    // covers world surfaces and the weapon itself, not its consumables — so
    // this is the one material this file owns. It is disposed with the system.
    this.caseMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHex(0xb08a3c, THREE.SRGBColorSpace),
      metalness: 0.92,
      roughness: 0.34,
    });
    this.caseMaterial.name = 'rifle.brass';
    this.caseGeometry = makeCaseGeometry();
    this.caseMesh = new THREE.InstancedMesh(this.caseGeometry, this.caseMaterial, CASE_POOL);
    this.caseMesh.name = 'rifle.cases';
    this.caseMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.caseMesh.frustumCulled = false;
    this.caseMesh.castShadow = false;
    this.caseMesh.receiveShadow = true;
    this.caseMesh.count = CASE_POOL;
    this.worldFx.add(this.caseMesh);
    for (let i = 0; i < CASE_POOL; i++) {
      this.cases.push({
        position: new THREE.Vector3(),
        velocity: new THREE.Vector3(),
        spin: new THREE.Vector3(),
        quat: new THREE.Quaternion(),
        alive: false,
        resting: false,
        age: 0,
        bounces: 0,
      });
      this.hideCase(i);
    }
    this.caseMesh.instanceMatrix.needsUpdate = true;

    // -- muzzle flash --------------------------------------------------------
    this.flashCoreMaterial = makeFlashMaterial(0xfff2cf, 0.25);
    this.flashCardMaterial = makeFlashMaterial(0xffcf82, 1);
    const card = new THREE.PlaneGeometry(1, 1);
    this.flashCore = new THREE.Mesh(card, this.flashCoreMaterial);
    this.flashCard = new THREE.Mesh(card.clone(), this.flashCardMaterial);
    this.flashCore.name = 'rifle.flashCore';
    this.flashCard.name = 'rifle.flashCard';
    for (const mesh of [this.flashCard, this.flashCore]) {
      mesh.frustumCulled = false;
      mesh.visible = false;
      mesh.renderOrder = RENDER_ORDER.Particles;
      mesh.matrixAutoUpdate = false;
      this.worldFx.add(mesh);
    }

    // The light is created once and NEVER hidden. Toggling `visible` on a light
    // changes the scene's light count, which changes every material's program
    // cache key, which recompiles the world's shaders — on every shot. Holding
    // it at zero intensity costs one uniform slot and no hitch.
    this.flashLight = new THREE.PointLight(0xffbf72, 0, 24, 2);
    this.flashLight.name = 'rifle.flashLight';
    this.flashLight.castShadow = false;
    this.worldFx.add(this.flashLight);

    // -- smoke ---------------------------------------------------------------
    this.smokePos = new Float32Array(SMOKE_POOL * 3);
    this.smokeVel = new Float32Array(SMOKE_POOL * 3);
    this.smokeSize = new Float32Array(SMOKE_POOL);
    this.smokeFade = new Float32Array(SMOKE_POOL);
    this.smokeLife = new Float32Array(SMOKE_POOL);
    this.smokeGeometry = new THREE.BufferGeometry();
    this.smokeGeometry.setAttribute('position', new THREE.BufferAttribute(this.smokePos, 3));
    this.smokeGeometry.setAttribute('aSize', new THREE.BufferAttribute(this.smokeSize, 1));
    this.smokeGeometry.setAttribute('aFade', new THREE.BufferAttribute(this.smokeFade, 1));
    this.smokeGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.smokeMaterial = new THREE.ShaderMaterial({
      name: 'rifle.smoke',
      uniforms: { uColour: { value: new THREE.Color(0.74, 0.71, 0.66) } },
      vertexShader: SMOKE_VERT,
      fragmentShader: SMOKE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    this.smokePoints = new THREE.Points(this.smokeGeometry, this.smokeMaterial);
    this.smokePoints.name = 'rifle.smoke';
    this.smokePoints.frustumCulled = false;
    this.smokePoints.visible = false;
    this.smokePoints.renderOrder = RENDER_ORDER.Particles;
    this.worldFx.add(this.smokePoints);

    this.prevYaw = ctx.player?.yaw ?? 0;
    this.prevPitch = ctx.player?.pitch ?? 0;
    this.prevEyeHeight = readEyeHeight(ctx);
  }

  get triangleCount(): number {
    return this.model.triangles;
  }

  setSuppressorFitted(fitted: boolean): void {
    this.model.suppressor.visible = fitted;
    this.model.muzzleTip.position.z = fitted ? -0.995 : -0.765;
  }

  /**
   * Called by the rifle at the eject beat of the bolt cycle. The case is not
   * spawned here: fixed steps run before frame updates, so the model has not
   * been posed for this frame yet and the port is not where it will be. It is
   * queued and thrown on the next frame, off the real port.
   */
  ejectCase(): void {
    this.pendingEject++;
  }

  /** Called by the rifle when the old magazine clears the well. */
  dropMagazine(): void {
    this.magDropped = true;
  }

  /** Called by the rifle the instant the trigger breaks. */
  onShot(suppressed: boolean): void {
    if (!this.showFlash) return;
    this.flashSuppressed = suppressed;
    this.flashDuration = suppressed ? RIFLE.muzzleFlashSeconds * 1.5 : RIFLE.muzzleFlashSeconds;
    this.flashTimer = this.flashDuration;
    this.flashScale = suppressed ? 0.26 : 1;
    this.pendingSmoke = suppressed ? 9 : 5;
    this.pendingSmokeSuppressed = suppressed;
  }

  reset(): void {
    for (let i = 0; i < this.cases.length; i++) {
      this.cases[i].alive = false;
      this.hideCase(i);
    }
    this.caseMesh.instanceMatrix.needsUpdate = true;
    this.smokeLive = 0;
    for (let i = 0; i < SMOKE_POOL; i++) this.smokeLife[i] = 0;
    this.flashTimer = 0;
    this.flashCard.visible = false;
    this.flashCore.visible = false;
    this.flashLight.intensity = 0;
    this.smokePoints.visible = false;
    this.lagYaw = this.lagPitch = this.lagYawVel = this.lagPitchVel = 0;
    this.bobAmount = 0;
    this.bobDistance = 0;
    this.sprintBlend = 0;
    this.stanceDrop = 0;
    this.magDropped = false;
    this.pendingEject = 0;
    this.pendingSmoke = 0;
    this.anchorsValid = false;
    this.model.magazine.position.set(0, 0, 0);
    this.model.magazine.visible = true;
    this.setSuppressorFitted(false);
  }

  fixedUpdate(_dt: number): void {
    // Presentation only; everything here is driven from frameUpdate so it stays
    // smooth at any refresh rate. The hook exists so the caller need not care.
  }

  frameUpdate(dt: number, _alpha: number, elapsed: number): void {
    if (this.disposed) return;
    const h = Math.min(dt, 1 / 30);
    const reduced = this.ctx.settings.reducedMotion;
    const motion = reduced ? REDUCED_MOTION : 1;

    if (this.ownsTransform) this.syncContainerToCamera();

    const ads = this.rifle.adsProgress;
    this.container.visible = ads < SCOPE_HIDE_AT;

    this.updateInertia(h, motion);
    this.updateLocomotion(h, motion);
    this.composePose(ads);
    this.applyBoltAnimation();
    this.applyReloadAnimation();
    this.applyAdditive(elapsed, ads, motion);
    this.updateAnchors();

    while (this.pendingEject > 0 && this.anchorsValid) {
      this.pendingEject--;
      this.spawnCase();
    }
    while (this.pendingSmoke > 0) {
      this.pendingSmoke--;
      this.spawnSmoke(this.pendingSmokeSuppressed);
    }

    this.updateFlash(h);
    this.updateSmoke(h);
    this.updateCases(h);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.parent.remove(this.container);
    this.container.clear();
    this.model.dispose();

    this.ctx.renderer.scene.remove(this.worldFx);
    this.caseGeometry.dispose();
    this.caseMaterial.dispose();
    this.caseMesh.dispose();
    (this.flashCore.geometry as THREE.BufferGeometry).dispose();
    (this.flashCard.geometry as THREE.BufferGeometry).dispose();
    this.flashCoreMaterial.dispose();
    this.flashCardMaterial.dispose();
    this.flashLight.dispose();
    this.smokeGeometry.dispose();
    this.smokeMaterial.dispose();
    this.worldFx.clear();
  }

  // -------------------------------------------------------------------------
  // Animation
  // -------------------------------------------------------------------------

  /** Only used when the renderer does not publish an eye-space root. */
  private syncContainerToCamera(): void {
    const camera = this.ctx.player?.camera;
    if (!camera) return;
    this.container.position.copy(camera.position);
    this.container.quaternion.copy(camera.quaternion);
  }

  /**
   * Weapon inertia. The rifle is a mass on a spring anchored to the head: look
   * input drives it directly, then it springs back and overshoots once. This is
   * the difference between a weapon and a sticker.
   */
  private updateInertia(h: number, motion: number): void {
    const player = this.ctx.player;
    const yaw = player?.yaw ?? 0;
    const pitch = player?.pitch ?? 0;

    const dYaw = angleDelta(this.prevYaw, yaw);
    const dPitch = pitch - this.prevPitch;
    this.prevYaw = yaw;
    this.prevPitch = pitch;

    // Impulse in, spring back. Scaled down while scoped: a shouldered rifle is
    // locked to the body and barely moves relative to the eye.
    const gain = LAG_GAIN * motion * lerp(1, 0.18, this.rifle.adsProgress);
    this.lagYaw = clamp(this.lagYaw - dYaw * gain, -LAG_LIMIT, LAG_LIMIT);
    this.lagPitch = clamp(this.lagPitch - dPitch * gain, -LAG_LIMIT, LAG_LIMIT);

    this.lagYawVel += (-LAG_STIFFNESS * this.lagYaw - LAG_DAMPING * this.lagYawVel) * h;
    this.lagPitchVel += (-LAG_STIFFNESS * this.lagPitch - LAG_DAMPING * this.lagPitchVel) * h;
    this.lagYaw += this.lagYawVel * h;
    this.lagPitch += this.lagPitchVel * h;
  }

  private updateLocomotion(h: number, motion: number): void {
    const player = this.ctx.player;
    const speed = player?.speed ?? 0;
    const sprinting = player?.sprinting ?? false;

    this.bobDistance += speed * h;
    const target = clamp01(speed / 2.35) * motion;
    this.bobAmount = damp(this.bobAmount, target, BOB_HALF_LIFE, h);
    this.sprintBlend = damp(this.sprintBlend, sprinting ? 1 : 0, 0.11, h);

    // Stance changes move the eye; the rifle should be dragged after it.
    const eyeHeight = readEyeHeight(this.ctx);
    const delta = eyeHeight - this.prevEyeHeight;
    this.prevEyeHeight = eyeHeight;
    this.stanceDrop = damp(this.stanceDrop - delta * 0.45 * motion, 0, 0.16, h);
  }

  private composePose(ads: number): void {
    // Weighted, not linear: the rifle leaves the low ready quickly and then
    // eases the last few centimetres into the shoulder.
    const t = smootherstep(0, 1, ads);
    const tRot = smootherstep(0, 1, clamp01(ads * 1.12));
    blendPose(POSE_HIP, POSE_ADS, t, this.pose);
    this.pose.rx = lerp(POSE_HIP.rx, POSE_ADS.rx, tRot);
    this.pose.ry = lerp(POSE_HIP.ry, POSE_ADS.ry, tRot);
    this.pose.rz = lerp(POSE_HIP.rz, POSE_ADS.rz, tRot);

    if (this.sprintBlend > 1e-3) {
      const s = smootherstep(0, 1, this.sprintBlend);
      blendPose(this.pose, POSE_SPRINT, s, this.pose);
    }
  }

  private applyBoltAnimation(): void {
    const bolt = this.model.bolt;
    const p = this.rifle.boltPhase;
    if (p <= 0) {
      bolt.position.z = 0;
      bolt.rotation.z = 0;
      return;
    }

    // Handle up out of the lug, straight back, forward, down and locked. Each
    // sub-stroke is a smootherstep between the beats rifle.ts sounds.
    const up = segment(p, 0.01, BOLT_BEATS.drawBack);
    const down = segment(p, BOLT_BEATS.handleDown - 0.04, BOLT_BEATS.handleDown + 0.06);
    const back = segment(p, BOLT_BEATS.drawBack, BOLT_BEATS.eject + 0.08);
    const forward = segment(p, BOLT_BEATS.forward, BOLT_BEATS.chamber + 0.06);

    // +Z points at the shooter, so a positive rotation carries the handle from
    // the right flank up and over the top — the way a bolt is actually lifted.
    bolt.rotation.z = 1.22 * (up - down);
    bolt.position.z = 0.098 * (back - forward);
  }

  private applyReloadAnimation(): void {
    const p = this.rifle.reloadPhase;
    const mag = this.model.magazine;
    if (p <= 0) {
      if (this.magDropped) this.magDropped = false;
      mag.position.set(0, 0, 0);
      mag.visible = true;
      return;
    }

    const empty = this.rifle.state === WeaponState.ReloadEmpty;
    const beats = empty ? RELOAD_EMPTY_BEATS : RELOAD_TACTICAL_BEATS;

    if (p < beats.magPresent) {
      // Out and gone: the old magazine falls clear of the well.
      const drop = segment(p, beats.release, beats.magClear);
      mag.position.set(0, -0.26 * drop, 0.02 * drop);
      mag.visible = drop < 0.98;
    } else {
      // A fresh one comes up from the belt and is pushed home.
      const rise = segment(p, beats.magPresent, beats.magSeat);
      mag.visible = true;
      mag.position.set(lerp(0.06, 0, rise), lerp(-0.3, 0, rise), lerp(0.05, 0, rise));
    }

    // Bolt is run at the end of an empty reload.
    if (empty) {
      const back = segment(p, RELOAD_EMPTY_BEATS.boltBack, RELOAD_EMPTY_BEATS.boltBack + 0.06);
      const fwd = segment(p, RELOAD_EMPTY_BEATS.boltForward, RELOAD_EMPTY_BEATS.boltForward + 0.06);
      this.model.bolt.position.z = 0.098 * (back - fwd);
      this.model.bolt.rotation.z = 1.22 * (back - fwd);
    }
  }

  /**
   * Everything additive: idle breathing, walk bob, inertia, recoil, lean, the
   * bolt-cycle disturbance and the reload dip, folded onto the blended pose.
   */
  private applyAdditive(elapsed: number, ads: number, motion: number): void {
    const player = this.ctx.player;
    const aim = player as unknown as { leanRoll?: number; leanLateral?: number } | undefined;

    let px = this.pose.px;
    let py = this.pose.py + this.stanceDrop;
    let pz = this.pose.pz;
    let rx = this.pose.rx;
    let ry = this.pose.ry;
    let rz = this.pose.rz;

    const scopedDamp = lerp(1, 0.22, ads);

    // -- idle breathing ------------------------------------------------------
    const rest = (1 - this.bobAmount) * motion * scopedDamp;
    if (rest > 1e-3) {
      const b = elapsed * 1.36;
      py += 0.0042 * rest * Math.sin(b);
      px += 0.0021 * rest * Math.sin(b * 0.5 + 0.7);
      rx += 0.0055 * rest * Math.sin(b + 0.4);
      rz += 0.004 * rest * Math.sin(b * 0.5);
    }

    // -- walk / run bob ------------------------------------------------------
    if (this.bobAmount > 1e-3) {
      const amp = this.bobAmount * motion * scopedDamp;
      const phase = (this.bobDistance / 1.55) * Math.PI;
      px += 0.026 * amp * Math.sin(phase);
      py += 0.016 * amp * Math.cos(2 * phase);
      pz += 0.014 * amp * Math.sin(2 * phase + 0.6);
      rz += 0.075 * amp * Math.sin(phase - 0.4);
      rx += 0.05 * amp * Math.cos(2 * phase);
      ry += 0.045 * amp * Math.sin(phase + 0.2);
    }

    // -- inertia -------------------------------------------------------------
    ry += this.lagYaw;
    rx += this.lagPitch;
    px += this.lagYaw * 0.11;
    py += this.lagPitch * 0.09;
    rz += this.lagYaw * 0.34;

    // -- lean: the rifle resists, then follows -------------------------------
    const leanRoll = aim?.leanRoll ?? 0;
    rz -= leanRoll * 0.22;
    px -= leanRoll * 0.16;

    // -- recoil --------------------------------------------------------------
    const punch = this.rifle.recoilPunch;
    if (punch > 1e-4) {
      const p = punch * (this.ctx.settings.reducedMotion ? 0.45 : 1);
      pz += RIFLE.recoilPunch * p;
      py += RIFLE.recoilPunch * 0.28 * p;
      rx += this.rifle.recoilPitchNow * 2.1;
      ry += this.rifle.recoilYawNow * 1.6;
      rz += this.rifle.recoilYawNow * 3.4;
    } else {
      rx += this.rifle.recoilPitchNow * 1.4;
      ry += this.rifle.recoilYawNow * 1.1;
    }

    // -- bolt-cycle disturbance ---------------------------------------------
    // The firing hand is off the grip. The butt stays in the shoulder, so the
    // rifle rolls outboard and the muzzle sags. This is the whole reason a bolt
    // gun costs you the sight picture for a second and change.
    const boltP = this.rifle.boltPhase;
    if (boltP > 0) {
      const env = Math.sin(Math.PI * boltP);
      const shove = segment(boltP, BOLT_BEATS.drawBack, BOLT_BEATS.eject) -
        segment(boltP, BOLT_BEATS.forward, BOLT_BEATS.chamber);
      rz += 0.16 * env * motion;
      rx -= 0.055 * env * motion;
      px += 0.012 * env * motion;
      pz += 0.022 * shove * motion;
      py -= 0.01 * env * motion;
    }

    // -- reload dip ----------------------------------------------------------
    const reloadP = this.rifle.reloadPhase;
    if (reloadP > 0) {
      const env = Math.sin(Math.PI * reloadP);
      py -= 0.055 * env;
      rx -= 0.2 * env;
      rz += 0.13 * env;
      px += 0.02 * env;
    }

    const root = this.model.root;
    root.position.set(px, py, pz);
    _e.set(rx, ry, rz, 'YXZ');
    root.quaternion.setFromEuler(_e);
  }

  /**
   * Resolve the modelled muzzle and ejection port into WORLD space.
   *
   * The overlay is authored in eye space and its root carries the camera's
   * world matrix, so a point on the model maps to a genuine world position with
   * one matrix multiply. Effects are placed from these, not from
   * `rifle.muzzle`: the simulation's muzzle is RIFLE.barrelOffset down the sight
   * line because that is the geometry ballistics assumes, while the modelled
   * crown is wherever the current pose put it. Using the simulation point for
   * the flash would hang it in mid air behind the barrel at the hip.
   */
  private updateAnchors(): void {
    const camera = this.ctx.player?.camera;
    if (!camera) {
      this.visualMuzzle.copy(this.rifle.muzzle);
      this.visualDir.copy(this.rifle.boreDirection);
      this.visualPort.copy(this.rifle.muzzle);
      return;
    }
    const root = this.model.root;

    _v.copy(this.model.muzzleTip.position).applyQuaternion(root.quaternion).add(root.position);
    this.visualMuzzle.copy(_v).applyMatrix4(camera.matrixWorld);

    _v.copy(this.model.ejectionPort.position).applyQuaternion(root.quaternion).add(root.position);
    this.visualPort.copy(_v).applyMatrix4(camera.matrixWorld);

    _v2.set(0, 0, -1).applyQuaternion(root.quaternion).applyQuaternion(camera.quaternion);
    this.visualDir.copy(_v2).normalize();
    this.anchorsValid = true;
  }

  // -------------------------------------------------------------------------
  // Ejected brass
  // -------------------------------------------------------------------------

  private spawnCase(): void {
    const index = this.caseCursor;
    this.caseCursor = (this.caseCursor + 1) % CASE_POOL;
    const c = this.cases[index];

    const player = this.ctx.player;
    if (!player) return;
    const rng = this.ctx.fxRng;

    c.position.copy(this.visualPort);

    // Up, right and slightly to the rear — a bolt gun flicks its brass, it does
    // not launch it.
    c.velocity
      .copy(this.rifle.boreRight)
      .multiplyScalar(2.1 + rng.range(-0.35, 0.45))
      .addScaledVector(this.rifle.boreUp, 1.65 + rng.range(-0.3, 0.4))
      .addScaledVector(this.rifle.boreDirection, -0.55 + rng.range(-0.25, 0.25));
    c.velocity.add(player.velocity);

    c.spin.set(rng.range(-26, 26), rng.range(-16, 16), rng.range(-30, 30));
    c.quat.setFromEuler(_e.set(rng.range(-3, 3), rng.range(-3, 3), rng.range(-3, 3), 'YXZ'));
    c.alive = true;
    c.resting = false;
    c.age = 0;
    c.bounces = 0;
  }

  private updateCases(h: number): void {
    let dirty = false;
    for (let i = 0; i < this.cases.length; i++) {
      const c = this.cases[i];
      if (!c.alive) continue;
      c.age += h;

      if (!c.resting) {
        c.velocity.y -= 9.80665 * h;
        c.position.addScaledVector(c.velocity, h);

        _axis.copy(c.spin);
        const rate = _axis.length();
        if (rate > 1e-4) {
          _axis.multiplyScalar(1 / rate);
          _q2.setFromAxisAngle(_axis, rate * h);
          c.quat.premultiply(_q2).normalize();
        }

        const ground = this.groundAt(c.position.x, c.position.z);
        if (c.position.y <= ground + CASE_RADIUS) {
          c.position.y = ground + CASE_RADIUS;
          c.bounces++;
          if (c.bounces === 1) {
            this.ctx.audio?.playAt('rifle.caseGround', c.position, 0.55);
          }
          if (c.bounces >= 3 || c.velocity.lengthSq() < 0.35) {
            c.resting = true;
            c.velocity.set(0, 0, 0);
            c.spin.set(0, 0, 0);
            // Lie down: the case comes to rest on its side.
            c.quat.setFromEuler(_e.set(0, c.position.x * 3.1, Math.PI / 2, 'YXZ'));
          } else {
            c.velocity.y = Math.abs(c.velocity.y) * 0.34;
            c.velocity.x *= 0.55;
            c.velocity.z *= 0.55;
            c.spin.multiplyScalar(0.5);
          }
        }
      }

      if (c.age > CASE_REST_SECONDS) {
        c.alive = false;
        this.hideCase(i);
        dirty = true;
        continue;
      }

      _scale.set(1, 1, 1);
      _m.compose(c.position, c.quat, _scale);
      this.caseMesh.setMatrixAt(i, _m);
      dirty = true;
    }
    if (dirty) this.caseMesh.instanceMatrix.needsUpdate = true;
  }

  private hideCase(index: number): void {
    _v.set(0, -10000, 0);
    _q.identity();
    _scale.set(0, 0, 0);
    _m.compose(_v, _q, _scale);
    this.caseMesh.setMatrixAt(index, _m);
  }

  private groundAt(x: number, z: number): number {
    const terrain = this.ctx.world?.terrain;
    return terrain ? terrain.heightAt(x, z) : 0;
  }

  // -------------------------------------------------------------------------
  // Muzzle flash and smoke
  // -------------------------------------------------------------------------

  private updateFlash(h: number): void {
    if (this.flashTimer <= 0) {
      if (this.flashCard.visible) {
        this.flashCard.visible = false;
        this.flashCore.visible = false;
        this.flashLight.intensity = 0;
      }
      return;
    }

    this.flashTimer = Math.max(0, this.flashTimer - h);
    const t = clamp01(this.flashTimer / Math.max(1e-4, this.flashDuration));
    // Instant on, fast decay — a muzzle flash has no attack.
    const energy = t * t;

    const camera = this.ctx.player?.camera;
    const muzzle = this.visualMuzzle;
    const reduced = this.ctx.settings.reducedMotion ? 0.55 : 1;

    // The card faces the camera; the core is a smaller, hotter version of it.
    if (camera) _q.copy(camera.quaternion);
    else _q.identity();
    const cardSize = (this.flashSuppressed ? 0.16 : 0.62) * (0.55 + 0.45 * energy) * this.flashScale;
    _scale.set(cardSize, cardSize, 1);
    _m.compose(muzzle, _q, _scale);
    this.flashCard.matrix.copy(_m);
    this.flashCard.matrixWorldNeedsUpdate = true;
    this.flashCard.visible = true;

    const coreSize = cardSize * 0.34;
    _v.copy(muzzle).addScaledVector(this.visualDir, 0.02);
    _scale.set(coreSize, coreSize, 1);
    _m.compose(_v, _q, _scale);
    this.flashCore.matrix.copy(_m);
    this.flashCore.matrixWorldNeedsUpdate = true;
    this.flashCore.visible = true;

    this.flashCardMaterial.uniforms.uIntensity.value = energy * reduced;
    this.flashCoreMaterial.uniforms.uIntensity.value = Math.min(1, energy * 1.6) * reduced;

    // A real light. At 11.5° of sun this is the only thing that will ever put a
    // highlight on the underside of the fore-end.
    this.flashLight.position.copy(muzzle).addScaledVector(this.visualDir, 0.06);
    this.flashLight.intensity =
      (this.flashSuppressed ? 5 : 46) * energy * reduced * ATMOSPHERE.exposureExterior;
    this.flashLight.distance = this.flashSuppressed ? 7 : 22;
  }

  private spawnSmoke(suppressed: boolean): void {
    const i = this.smokeCursor;
    this.smokeCursor = (this.smokeCursor + 1) % SMOKE_POOL;
    const rng = this.ctx.fxRng;
    const muzzle = this.anchorsValid ? this.visualMuzzle : this.rifle.muzzle;
    // Pushed along the BORE, not the modelled barrel: the gas follows the round.
    const dir = this.rifle.boreDirection;

    const o = i * 3;
    const forward = suppressed ? rng.range(0.02, 0.32) : rng.range(0.05, 0.5);
    this.smokePos[o] = muzzle.x + dir.x * forward + rng.range(-0.02, 0.02);
    this.smokePos[o + 1] = muzzle.y + dir.y * forward + rng.range(-0.02, 0.02);
    this.smokePos[o + 2] = muzzle.z + dir.z * forward + rng.range(-0.02, 0.02);

    const push = suppressed ? rng.range(0.5, 1.5) : rng.range(1.6, 3.4);
    this.smokeVel[o] = dir.x * push + rng.range(-0.35, 0.35);
    this.smokeVel[o + 1] = dir.y * push + rng.range(0.05, 0.42);
    this.smokeVel[o + 2] = dir.z * push + rng.range(-0.35, 0.35);

    this.smokeSize[i] = suppressed ? rng.range(0.09, 0.17) : rng.range(0.06, 0.12);
    this.smokeLife[i] = suppressed ? rng.range(1.5, 2.6) : rng.range(0.7, 1.3);
    this.smokeFade[i] = 1;
    this.smokeLive++;
  }

  private updateSmoke(h: number): void {
    if (this.smokeLive <= 0) {
      if (this.smokePoints.visible) this.smokePoints.visible = false;
      return;
    }
    this.smokePoints.visible = true;

    let live = 0;
    for (let i = 0; i < SMOKE_POOL; i++) {
      if (this.smokeLife[i] <= 0) continue;
      this.smokeLife[i] -= h;
      if (this.smokeLife[i] <= 0) {
        this.smokeFade[i] = 0;
        this.smokeSize[i] = 0;
        continue;
      }
      live++;
      const o = i * 3;
      this.smokePos[o] += this.smokeVel[o] * h;
      this.smokePos[o + 1] += this.smokeVel[o + 1] * h;
      this.smokePos[o + 2] += this.smokeVel[o + 2] * h;
      // Drag, plus the buoyancy of hot gas.
      const drag = Math.pow(0.12, h);
      this.smokeVel[o] *= drag;
      this.smokeVel[o + 1] = this.smokeVel[o + 1] * drag + 0.32 * h;
      this.smokeVel[o + 2] *= drag;
      this.smokeSize[i] += 0.55 * h;
      this.smokeFade[i] = clamp01(this.smokeLife[i]) * 0.9;
    }
    this.smokeLive = live;

    const geom = this.smokeGeometry;
    (geom.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (geom.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
    (geom.getAttribute('aFade') as THREE.BufferAttribute).needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Smootherstep between two normalised beats; 0 before, 1 after. */
function segment(p: number, from: number, to: number): number {
  return smootherstep(from, Math.max(from + 1e-4, to), p);
}

function readEyeHeight(ctx: GameContext): number {
  const player = ctx.player as unknown as { eyeHeight?: number; stance?: Stance } | undefined;
  if (player?.eyeHeight !== undefined) return player.eyeHeight;
  return player?.stance === Stance.Prone ? 0.34 : 1.68;
}

function makeFlashMaterial(colour: number, rays: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'rifle.flash',
    uniforms: {
      uColour: { value: new THREE.Color().setHex(colour, THREE.SRGBColorSpace) },
      uIntensity: { value: 0 },
      uRays: { value: rays },
    },
    vertexShader: FLASH_VERT,
    fragmentShader: FLASH_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
}

/**
 * A spent case: a slightly tapered body with a rim and a hollow mouth. Eight
 * sides is plenty at the size it appears on screen.
 */
function makeCaseGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const body = new THREE.CylinderGeometry(CASE_RADIUS * 0.86, CASE_RADIUS, CASE_LENGTH, 8, 1, true);
  body.rotateX(Math.PI / 2);
  parts.push(body);
  const rim = new THREE.CylinderGeometry(CASE_RADIUS * 1.12, CASE_RADIUS * 1.12, 0.004, 8);
  rim.rotateX(Math.PI / 2);
  rim.translate(0, 0, CASE_LENGTH * 0.5);
  parts.push(rim);
  const neck = new THREE.CylinderGeometry(CASE_RADIUS * 0.62, CASE_RADIUS * 0.86, 0.012, 8);
  neck.rotateX(Math.PI / 2);
  neck.translate(0, 0, -CASE_LENGTH * 0.5 - 0.005);
  parts.push(neck);
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged ?? new THREE.CylinderGeometry(CASE_RADIUS, CASE_RADIUS, CASE_LENGTH, 8);
}
