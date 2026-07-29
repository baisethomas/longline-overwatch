/**
 * Material library contract.
 *
 * The materials workstream implements `createMaterialLibrary`. Every other
 * workstream consumes materials ONLY through `MaterialKey` — no subsystem may
 * construct its own MeshStandardMaterial for world geometry, because material
 * count is a hard draw-call budget item and weathering must stay coherent.
 */
import type * as THREE from 'three';
import type { Surface } from '../core/types';

export type MaterialKey =
  // -- terrain -------------------------------------------------------------
  | 'terrain' // custom-shaded splat of sand/gravel/rock
  | 'cliff'
  | 'sandDrift'
  // -- structure -----------------------------------------------------------
  | 'concreteWall' // perimeter wall, poured, form-marked, salt-bloomed
  | 'concreteFloor'
  | 'concreteKerb'
  | 'plasterWall' // painted block, sun-bleached, flaking
  | 'plasterTrim'
  | 'blockUnpainted'
  | 'roofConcrete'
  | 'roofCorrugated'
  | 'roofFelt'
  // -- metal ---------------------------------------------------------------
  | 'steelPainted' // faded ochre/olive equipment paint
  | 'steelGalvanised'
  | 'steelRusted'
  | 'steelDark' // weapon receiver, hinges, brackets
  | 'aluminium'
  | 'meshFence'
  | 'razorWire'
  // -- soft ----------------------------------------------------------------
  | 'canvasShade' // sun-faded canopy fabric
  | 'canvasSandbag'
  | 'tarpBlue'
  | 'rope'
  // -- detail --------------------------------------------------------------
  | 'woodPallet'
  | 'woodCrate'
  | 'plasticCrate'
  | 'glassWindow' // dusty, semi-opaque, catches the low sun
  | 'glassDark'
  | 'rubberTyre'
  | 'cableRubber'
  | 'foliageDry'
  | 'foliageScrub'
  // -- characters ----------------------------------------------------------
  | 'uniformTan'
  | 'uniformOlive'
  | 'uniformGrey'
  | 'webbing'
  | 'skin'
  | 'bootLeather'
  | 'hvtCoat' // pale linen — the HVT's identifying silhouette
  // -- weapon --------------------------------------------------------------
  | 'rifleStock'
  | 'rifleMetal'
  | 'rifleSuppressor'
  | 'opticBody'
  | 'opticGlass'
  // -- effects -------------------------------------------------------------
  | 'decalBulletConcrete'
  | 'decalBulletMetal'
  | 'decalBulletSand'
  | 'decalScorch'
  | 'decalTyreTrack'
  | 'decalFootprint'
  | 'decalStain';

export interface MaterialLibrary {
  /** Fetch a shared material. Repeated calls return the SAME instance. */
  get(key: MaterialKey): THREE.Material;
  /**
   * A per-instance variant with independent colour/roughness jitter, for props
   * that would otherwise read as obviously cloned. Use sparingly — each call
   * adds a draw call bucket.
   */
  variant(key: MaterialKey, seed: number): THREE.Material;
  /** Which physical surface a material represents, for impacts and footsteps. */
  surfaceOf(key: MaterialKey): Surface;
  /** Re-apply anisotropy / mip settings after a quality change. */
  applyQuality(anisotropy: number): void;
  /** Advance any animated material uniforms (heat shimmer, flag sway, lights). */
  frameUpdate(elapsed: number): void;
  dispose(): void;
  /** Approximate GPU texture memory consumed, MB. For the perf overlay. */
  readonly textureMemoryMb: number;
}

/**
 * Canonical texture resolutions per quality tier. The bakery must respect
 * these — texture memory is the single easiest budget to blow.
 *
 * Measured cold-load to first playable frame on the reference machine (M1 Pro,
 * Chrome, tab VISIBLE), 88 textures generated on the CPU:
 *
 *     512 / 256 / 128   →   2.5 s,   27.5 MB
 *    1024 / 512 / 256   →  13.7 s,  110.1 MB
 *
 * The budget is BUDGETS.loadSeconds = 12 s, so High sits at 512 and Ultra opts
 * into the longer load. Cost scales with pixel count, and every one of these is
 * a TILING material — the texel density the player actually sees is set by the
 * UV repeat the geometry asks for, not by the map's absolute size.
 *
 * Two measurement traps cost real time here; do not repeat them.
 * 1. Measure with `document.visibilityState === 'visible'`. In a background tab
 *    Chrome pauses rAF and clamps timers to ~1 Hz, which inflated the same bake
 *    to 44 s. (bakery.yieldToEventLoop now sidesteps that, but the trap remains
 *    for any other wall-clock measurement.)
 * 2. Do not infer "compute" from short gaps between progress callbacks. A
 *    single 1024² material takes ~140 ms, which a naive 40 ms threshold files
 *    as idle time and makes the bake look free when it is not.
 */
export const TEXTURE_SIZES = {
  low: { hero: 256, standard: 128, detail: 64 },
  medium: { hero: 384, standard: 192, detail: 96 },
  high: { hero: 512, standard: 256, detail: 128 },
  ultra: { hero: 1024, standard: 512, detail: 256 },
} as const;
