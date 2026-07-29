/**
 * ============================================================================
 * MATERIAL LIBRARY  —  every surface in LONGLINE / OVERWATCH
 * ============================================================================
 *
 * Implements `MaterialLibrary` from ./library.ts. Nothing else in the project
 * may construct a world-geometry material: material count is a draw-call budget
 * item, and — more importantly — weathering has to stay coherent. A compound
 * looks designed rather than generated when the dust on the roof is the same
 * dust as the drift against the wall, and when everything bleeds rust in the
 * same direction.
 *
 * HOW IT FITS TOGETHER
 *   patterns.ts  pure, allocation-free pattern primitives over a shared
 *                pre-baked tileable noise bank
 *   bakery.ts    per-texel shader -> albedo (sRGB) + ORM + Sobel-derived normal
 *   index.ts     RECIPES (one bake, shared by several keys) and KEYS (one
 *                material per MaterialKey, tinted off a shared bake)
 *
 * The RECIPES / KEYS split is what keeps texture memory sane: all four concrete
 * variants are the same 1024² bake at four tints, all four garment materials
 * are one ripstop bake, and the rifle furniture rides on the timber and dark
 * phosphate bakes the props already paid for.
 *
 * COHERENT AGEING (see patterns.ts for the coordinate contract)
 *   v = 0 is the bottom of every texture, so gravity always points the same
 *   way. Rust bleeds down from fixings. Salt blooms up from the wall foot.
 *   Sand drifts against the base of vertical faces and leans downwind. Dust
 *   settles on anything upward-facing and survives wherever rain is kept off.
 *   Exteriors share one ochre dust and one bleach direction; interiors are
 *   cooler, darker and nearly dust-free.
 */
import * as THREE from 'three';

import { BUDGETS } from '../core/constants';
import { Rng } from '../core/rng';
import { QualityPreset, Surface } from '../core/types';
import { clamp01, smoothstep } from '../core/units';

import { TEXTURE_SIZES, type MaterialKey, type MaterialLibrary } from './library';
import {
  TextureBakery,
  resolveBudgetScale,
  scaledSize,
  textureBytes,
  yieldToEventLoop,
  type BakedMaps,
  type TexelShader,
} from './bakery';
import * as P from './patterns';

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface MaterialLibraryOptions {
  /** Drives texture resolution. Defaults to High. */
  quality?: QualityPreset;
  /** Anisotropic filtering level. Defaults to the preset's value. */
  anisotropy?: number;
  /** Deterministic seed for the noise bank and variant jitter. */
  seed?: number;
}

export interface ProceduralMaterialLibrary extends MaterialLibrary {
  /**
   * Bake every recipe up front, yielding to the event loop between each so the
   * loading screen keeps animating. Without this, the first `get()` for a key
   * bakes synchronously and will hitch.
   */
  preload(onProgress?: (fraction: number, label: string) => void): Promise<void>;
  /** World size in metres that one tile of this key's maps represents. */
  tileMetresOf(key: MaterialKey): number;
  readonly keys: readonly MaterialKey[];
  readonly textureCount: number;
}

/** Share of BUDGETS.textureMemoryMb this library is allowed to occupy. */
const TEXTURE_BUDGET_SHARE = 0.58;

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

type RecipeName =
  | 'concrete'
  | 'sandGround'
  | 'rock'
  | 'plaster'
  | 'block'
  | 'corrugated'
  | 'roofFelt'
  | 'paintedSteel'
  | 'galvanised'
  | 'rusted'
  | 'darkMetal'
  | 'canvas'
  | 'hessian'
  | 'timber'
  | 'ripstop'
  | 'brushedAlu'
  | 'plastic'
  | 'rubber'
  | 'skin'
  | 'leather'
  | 'scrub'
  | 'rope'
  | 'glass'
  | 'meshWire'
  | 'razorTape'
  | 'holeConcrete'
  | 'holeMetal'
  | 'holeSand'
  | 'scorch'
  | 'tyreTrack'
  | 'bootPrint'
  | 'stain';

type Tier = 'hero' | 'standard' | 'detail';

interface Recipe {
  readonly tier: Tier;
  /** World metres spanned by one tile. Exposed through `tileMetresOf`. */
  readonly tileMetres: number;
  readonly normalStrength: number;
  readonly alpha?: boolean;
  readonly albedoOnly?: boolean;
  readonly clampWrap?: boolean;
  readonly make: (bank: P.NoiseBank) => TexelShader;
}

const A = P.AGEING;

// -- concrete ---------------------------------------------------------------

const concreteRecipe: Recipe = {
  tier: 'hero',
  tileMetres: 4,
  normalStrength: 1.8,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const BASE = P.rgb(0.6, 0.585, 0.545);
    const DAMP = P.rgb(0.34, 0.33, 0.31);
    return (u, v, out) => {
      const seam = P.formBoardSeams(v, 7, 1);
      const panel = P.formPanelJoints(u, 2, 0.0045);
      const tie = P.tieHoles(u, v, 3, 3, 0.03);
      const agg = P.sampleTiled(bank.cell, S, u * 10, v * 10);
      const pit = P.sampleTiled(bank.speckle, S, u * 7, v * 7);
      const craze = P.crackedEarth(bank, u, v, 4, 1.3);
      const macro = P.sampleTiled(bank.blotch, S, u * 1.2, v * 1.2);
      const grain = P.sampleTiled(bank.grain, S, u * 3.5, v * 3.5);
      const groove = Math.max(0, -seam) + panel + tie;

      out.h =
        0.62 +
        seam * 0.11 -
        panel * 0.14 -
        tie * 0.22 +
        (agg - 0.5) * 0.05 +
        (pit - 0.5) * 0.03 -
        craze * 0.05 +
        (grain - 0.5) * 0.02;

      const salt = P.saltBloom(bank, u, v, 3, 0.9);
      const rust = P.gridRustBleed(bank, u, v, 3, 3, 0.045, 0.2, 7);
      const dust = P.dustAccumulation(bank, u, v, 4, 0.18, 0.45);
      const damp = (1 - smoothstep(0, 0.3, v)) * (0.4 + macro * 0.6);

      P.copyRgb(c, BASE);
      P.scaleRgb(c, 0.84 + macro * 0.3 + (agg - 0.5) * 0.12);
      P.scaleRgb(c, 1 - Math.min(1, groove) * 0.3);
      P.mixRgb(c, DAMP, damp * 0.42);
      P.mixRgb(c, A.salt, salt * 0.5);
      P.mixRgb(c, A.rustFresh, rust * 0.6);
      P.mixRgb(c, A.grime, craze * 0.22);
      P.applyDust(c, dust * 0.5);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.38));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - Math.min(1, groove) * 0.55 - damp * 0.22 - craze * 0.14);
      out.rough = clamp01(
        0.7 + salt * 0.22 + dust * 0.14 - damp * 0.14 + (grain - 0.5) * 0.08,
      );
      out.metal = 0;
    };
  },
};

// -- ground -----------------------------------------------------------------

const sandRecipe: Recipe = {
  tier: 'hero',
  tileMetres: 6,
  normalStrength: 1.1,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const BASE = P.rgb(0.81, 0.71, 0.51);
    const SHADOW = P.rgb(0.52, 0.43, 0.3);
    const PEBBLE = P.rgb(0.58, 0.55, 0.49);
    return (u, v, out) => {
      const ripple = P.sandRipples(bank, u, v, 9, 0.55);
      const pebble = P.gravelScatter(bank, u, v, 15);
      const pebbleMask = smoothstep(0.5, 0.78, P.sampleTiled(bank.blotch, S, u * 2.5, v * 2.5));
      const dry = P.crackedEarth(bank, u, v, 5.5, 1.1);
      const dryMask = smoothstep(0.6, 0.86, P.sampleTiled(bank.blotch, S, u * 1.7 + 0.31, v * 1.7));
      const grit = P.sampleTiled(bank.speckle, S, u * 11, v * 11);
      const macro = P.sampleTiled(bank.blotch, S, u * 0.9 + 0.63, v * 0.9);

      const stones = pebble * pebbleMask;
      out.h =
        0.5 + ripple * 0.075 + stones * 0.17 - dry * dryMask * 0.09 + (grit - 0.5) * 0.05;

      P.copyRgb(c, BASE);
      P.scaleRgb(c, 0.88 + macro * 0.24 + (grit - 0.5) * 0.14);
      P.mixRgb(c, SHADOW, (1 - ripple) * 0.16 + dry * dryMask * 0.4);
      P.mixRgb(c, PEBBLE, stones * 0.7);
      P.applySunBleach(c, 0.22 + macro * 0.14);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - (1 - ripple) * 0.14 - dry * dryMask * 0.3 - stones * 0.08);
      out.rough = clamp01(0.94 - stones * 0.16 + (grit - 0.5) * 0.06);
      out.metal = 0;
    };
  },
};

const rockRecipe: Recipe = {
  tier: 'hero',
  tileMetres: 8,
  normalStrength: 2.8,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const PALE = P.rgb(0.62, 0.56, 0.45);
    const IRON = P.rgb(0.44, 0.33, 0.23);
    const GREY = P.rgb(0.45, 0.44, 0.42);
    return (u, v, out) => {
      const warp = (P.sampleTiled(bank.blotch, S, u * 1.6, v * 1.6) - 0.5) * 0.16;
      const strataT = (v + warp) * 11;
      const strataI = Math.floor(strataT);
      const strataF = strataT - strataI;
      const bedding = 1 - smoothstep(0, 0.07, Math.min(strataF, 1 - strataF));
      const bandTone = P.sampleTiled(bank.blotch, S, strataI * 0.137, 0.41);

      const facet = P.sampleTiled(bank.cell, S, u * 6, v * 6);
      const fracture = P.sampleTiled(bank.crack, S, u * 7, v * 7);
      const crest = P.sampleTiled(bank.ridge, S, u * 4.5, v * 4.5);
      const grit = P.sampleTiled(bank.fine, S, u * 16, v * 16);
      const joint = 1 - smoothstep(0, 0.07, fracture);

      out.h =
        0.5 +
        (facet - 0.5) * 0.3 +
        crest * 0.16 -
        joint * 0.24 -
        bedding * 0.1 +
        (grit - 0.5) * 0.06;

      // Ledges created by the bedding planes collect dust; faces stay clean.
      const ledge = (1 - smoothstep(0, 0.16, strataF)) * 0.9;
      const dust = P.dustAccumulation(bank, u, v, 5, ledge, 0.5);

      P.copyRgb(c, PALE);
      P.mixRgb(c, IRON, bandTone * 0.6);
      P.mixRgb(c, GREY, (1 - bandTone) * 0.35);
      P.scaleRgb(c, 0.82 + facet * 0.3 + crest * 0.14);
      P.mixRgb(c, A.grime, joint * 0.45);
      P.applyDust(c, dust * 0.42);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.3) + crest * 0.16);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - joint * 0.6 - bedding * 0.3 - (1 - facet) * 0.2);
      out.rough = clamp01(0.82 + grit * 0.14 + dust * 0.1 - crest * 0.06);
      out.metal = 0;
    };
  },
};

// -- masonry ----------------------------------------------------------------

const plasterRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 3,
  normalStrength: 1.3,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const PAINT = P.rgb(0.81, 0.76, 0.63);
    const RENDER = P.rgb(0.6, 0.58, 0.53);
    const BLOCK = P.rgb(0.5, 0.48, 0.45);
    return (u, v, out) => {
      const stipple = P.sampleTiled(bank.fine, S, u * 11, v * 11);
      const erosion = P.paintErosion(bank, u, v, 6, 0.17);
      const crackMask = smoothstep(0.42, 0.8, P.sampleTiled(bank.blotch, S, u * 2.1, v * 2.1));
      const crack = P.crackedEarth(bank, u, v, 4.5, 0.85) * crackMask;
      const ghost = P.bondJoint(u, v, 5, 9, 0.03, 0.045);
      const salt = P.saltBloom(bank, u, v, 3.4, 1);
      const dust = P.dustAccumulation(bank, u, v, 3.4, 0.16, 0.4);
      const macro = P.sampleTiled(bank.blotch, S, u * 1.4 + 0.2, v * 1.4);

      const toRender = smoothstep(0.32, 0.44, erosion);
      const toBlock = smoothstep(0.62, 0.76, erosion);

      out.h =
        0.6 +
        (stipple - 0.5) * 0.09 -
        toRender * 0.05 -
        toBlock * 0.07 -
        crack * 0.12 -
        ghost * 0.05;

      P.copyRgb(c, PAINT);
      P.scaleRgb(c, 0.9 + macro * 0.2);
      P.mixRgb(c, RENDER, toRender);
      P.mixRgb(c, BLOCK, toBlock);
      // The lifted edge of a flake catches the light and reads brighter.
      P.scaleRgb(c, 1 + (1 - toBlock) * smoothstep(0.3, 0.36, erosion) * 0.16);
      P.mixRgb(c, A.grime, crack * 0.4);
      P.mixRgb(c, A.salt, salt * 0.55);
      P.applyDust(c, dust * 0.42);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.46) * (1 - toBlock * 0.6));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - crack * 0.5 - ghost * 0.3 - toBlock * 0.18);
      out.rough = clamp01(0.62 + toRender * 0.18 + toBlock * 0.12 + salt * 0.18 + dust * 0.1);
      out.metal = 0;
    };
  },
};

const blockRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 2.64,
  normalStrength: 2.2,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const FACE = P.rgb(0.58, 0.56, 0.51);
    const MORTAR = P.rgb(0.64, 0.62, 0.58);
    return (u, v, out) => {
      const joint = P.bondJoint(u, v, 6, 10, 0.05, 0.075);
      const tone = P.bondTone(u, v, 6, 10, 401);
      const cell = P.bondCell(u, v, 6, 10);
      const cornerU = Math.min(cell.fu, 1 - cell.fu);
      const cornerV = Math.min(cell.fv, 1 - cell.fv);
      const face = P.sampleTiled(bank.fine, S, u * 15, v * 15);
      const agg = P.sampleTiled(bank.cell, S, u * 22, v * 22);
      const chipNoise = P.sampleTiled(bank.grain, S, u * 9, v * 9);
      const chip =
        smoothstep(0.6, 0.9, chipNoise) *
        (1 - smoothstep(0.03, 0.13, Math.min(cornerU, cornerV))) *
        (1 - joint);

      out.h =
        0.62 -
        joint * 0.16 +
        (face - 0.5) * 0.07 +
        (agg - 0.5) * 0.04 -
        chip * 0.14 +
        (tone - 0.5) * 0.02;

      const salt = P.saltBloom(bank, u, v, 3.2, 0.8);
      const dust = P.dustAccumulation(bank, u, v, 3.2, 0.2, 0.4);

      P.copyRgb(c, FACE);
      P.scaleRgb(c, 0.88 + tone * 0.22 + (face - 0.5) * 0.16);
      P.mixRgb(c, MORTAR, joint * 0.75);
      P.scaleRgb(c, 1 - chip * 0.18);
      P.mixRgb(c, A.salt, salt * 0.6);
      P.applyDust(c, dust * 0.48);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.34));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - joint * 0.6 - chip * 0.35);
      out.rough = clamp01(0.78 + salt * 0.16 + dust * 0.12 + (face - 0.5) * 0.1);
      out.metal = 0;
    };
  },
};

const roofFeltRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 2,
  normalStrength: 1.5,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const FELT = P.rgb(0.24, 0.225, 0.205);
    const GRANULE = P.rgb(0.46, 0.42, 0.35);
    const PATCH = P.rgb(0.15, 0.14, 0.13);
    return (u, v, out) => {
      const lap = P.plankGap(v, 3, 0.014);
      const lapLip = smoothstep(0, 0.02, Math.abs(v * 3 - Math.round(v * 3)) / 3);
      const granule = P.sampleTiled(bank.speckle, S, u * 30, v * 30);
      const alligator = P.crackedEarth(bank, u, v, 8, 1.4);
      const patch = smoothstep(0.72, 0.87, P.sampleTiled(bank.blotch, S, u * 2.4, v * 2.4));
      const pond = smoothstep(0.34, 0.72, P.sampleTiled(bank.blotch, S, u * 1.3 + 0.5, v * 1.3));
      const dust = P.dustAccumulation(bank, u, v, 4, 1, 0.35);

      out.h =
        0.55 + (granule - 0.5) * 0.09 - lap * 0.1 + (1 - lapLip) * 0.03 - alligator * 0.08 + patch * 0.05;

      P.copyRgb(c, FELT);
      P.mixRgb(c, GRANULE, smoothstep(0.42, 0.82, granule) * 0.55);
      P.mixRgb(c, PATCH, patch * 0.8);
      P.scaleRgb(c, 1 - pond * 0.18 + alligator * 0.1);
      P.applyDust(c, dust * 0.68);
      P.applySunBleach(c, 0.26);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - lap * 0.45 - alligator * 0.25 - pond * 0.12);
      out.rough = clamp01(0.86 + dust * 0.12 - pond * 0.2 + patch * 0.05);
      out.metal = 0;
    };
  },
};

// -- metal ------------------------------------------------------------------

const corrugatedRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.6,
  normalStrength: 8,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const ZINC = P.rgb(0.63, 0.635, 0.62);
    return (u, v, out) => {
      const rib = P.corrugationProfile(u, 12);
      const screw = P.rivetGrid(u, v, 6, 4, 0.019);
      const bleed = P.gridRustBleed(bank, u, v, 6, 4, 0.032, 0.15, 23);
      const lap = P.plankGap(v, 2, 0.016);
      const base = P.edgeRust(bank, u, v, 5, 0.28);
      const chalk = P.sampleTiled(bank.blotch, S, u * 2.6, v * 2.6);
      const spangle = P.spangleFacets(bank, u, v, 12);
      const dent = P.sampleTiled(bank.grain, S, u * 3, v * 3);
      const dust = P.dustAccumulation(bank, u, v, 4, 0.8, 0.3);

      const rust = clamp01(bleed * 0.9 + base * 0.85 + lap * 0.25);

      out.h =
        0.42 + rib * 0.5 + screw * 0.1 - lap * 0.06 + (dent - 0.5) * 0.03 - rust * 0.02;

      P.copyRgb(c, ZINC);
      P.scaleRgb(c, 0.86 + spangle * 0.24);
      P.mixRgb(c, A.chalk, chalk * 0.45);
      P.mixRgb(c, A.rustFresh, rust * 0.7);
      P.mixRgb(c, A.rustDeep, rust * rust * 0.55);
      P.applyDust(c, dust * 0.4);
      P.applySunBleach(c, 0.2);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      // Valleys of the corrugation self-shadow; that AO is what sells the sheet.
      out.ao = clamp01(0.55 + rib * 0.45 - lap * 0.3 - screw * 0.1);
      out.rough = clamp01(0.4 + chalk * 0.28 + rust * 0.42 + dust * 0.12);
      out.metal = clamp01(0.92 - rust * 0.75 - chalk * 0.18);
    };
  },
};

const paintedSteelRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.2,
  normalStrength: 1.4,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const PAINT = P.rgb(0.38, 0.38, 0.27);
    return (u, v, out) => {
      const erosion = P.paintErosion(bank, u, v, 7, 0.15);
      const scratch = P.scratchMask(bank, u, v, 5, 0.12, 0.5);
      const bolt = P.rivetGrid(u, v, 4, 3, 0.026);
      const bleed = P.gridRustBleed(bank, u, v, 4, 3, 0.036, 0.18, 31);
      const weld = P.weldBead(bank, u, v, 0.5, 0.011, 3.1);
      const chalk = P.sampleTiled(bank.blotch, S, u * 2.2, v * 2.2);
      const orange = P.sampleTiled(bank.fine, S, u * 12, v * 12);
      const dust = P.dustAccumulation(bank, u, v, 3, 0.3, 0.35);

      const toPrimer = smoothstep(0.34, 0.46, erosion);
      const toSteel = smoothstep(0.64, 0.78, erosion);
      const rust = clamp01(bleed * 0.85 + toSteel * 0.6 + P.edgeRust(bank, u, v, 6, 0.16) * 0.5);

      out.h =
        0.58 + bolt * 0.16 + weld * 0.1 - toPrimer * 0.02 - toSteel * 0.035 - scratch * 0.03 +
        (orange - 0.5) * 0.02;

      P.copyRgb(c, PAINT);
      // Chalking: the binder fails and the pigment goes matte and pale first.
      P.saturateRgb(c, 1 - chalk * 0.35);
      P.mixRgb(c, A.chalk, chalk * 0.24 * (1 - toPrimer));
      P.mixRgb(c, A.primer, toPrimer * 0.85);
      P.mixRgb(c, A.bareSteel, toSteel * 0.75);
      P.mixRgb(c, A.bareSteel, scratch * 0.4);
      P.mixRgb(c, A.rustFresh, rust * 0.7);
      P.mixRgb(c, A.rustDeep, rust * rust * 0.45);
      P.applyDust(c, dust * 0.4);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.24));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - bolt * 0.2 - toSteel * 0.14 - weld * 0.12);
      out.rough = clamp01(0.44 + chalk * 0.3 + toPrimer * 0.18 + rust * 0.34 + dust * 0.1);
      out.metal = clamp01(toSteel * 0.8 + scratch * 0.5 - rust * 0.55);
    };
  },
};

const galvanisedRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.2,
  normalStrength: 1,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const ZINC = P.rgb(0.7, 0.71, 0.7);
    return (u, v, out) => {
      const spangle = P.spangleFacets(bank, u, v, 9);
      const chalk = P.sampleTiled(bank.blotch, S, u * 2.4, v * 2.4);
      const brush = P.brushedMetal(bank, u, v, 20, 0.16);
      const scratch = P.scratchMask(bank, u, v, 6, 0.1, 0.4);
      const runs = P.gridRustBleed(bank, u, v, 3, 2, 0.028, 0.16, 47);
      const dust = P.dustAccumulation(bank, u, v, 3, 0.3, 0.3);
      const rust = clamp01(runs * 0.55 + P.edgeRust(bank, u, v, 5, 0.1) * 0.3);

      out.h = 0.55 + (spangle - 0.5) * 0.06 + (brush - 0.5) * 0.03 - scratch * 0.02;

      P.copyRgb(c, ZINC);
      P.scaleRgb(c, 0.86 + spangle * 0.26 + (brush - 0.5) * 0.1);
      P.mixRgb(c, A.chalk, chalk * 0.55);
      P.mixRgb(c, A.rustFresh, rust * 0.6);
      P.applyDust(c, dust * 0.34);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - (1 - spangle) * 0.16 - scratch * 0.08);
      out.rough = clamp01(0.32 + chalk * 0.42 + rust * 0.3 + dust * 0.12 - scratch * 0.08);
      out.metal = clamp01(0.95 - chalk * 0.28 - rust * 0.6);
    };
  },
};

const rustedRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.2,
  normalStrength: 2.4,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const OLD_PAINT = P.rgb(0.32, 0.36, 0.34);
    return (u, v, out) => {
      const scale = P.sampleTiled(bank.cell, S, u * 7, v * 7);
      const flake = P.sampleTiled(bank.crack, S, u * 9, v * 9);
      const pit = P.sampleTiled(bank.speckle, S, u * 20, v * 20);
      const run = P.sampleTiled(bank.grain, S, u * 8, v * 1.1);
      const deep = smoothstep(0.3, 0.78, P.sampleTiled(bank.blotch, S, u * 1.7 + 0.2, v * 1.7));
      const paintLeft = smoothstep(0.7, 0.9, P.sampleTiled(bank.blotch, S, u * 2.6, v * 2.6));
      const dust = P.dustAccumulation(bank, u, v, 3, 0.35, 0.3);
      const lip = 1 - smoothstep(0, 0.07, flake);

      out.h =
        0.55 + (scale - 0.5) * 0.16 + lip * 0.1 - (pit < 0.28 ? (0.28 - pit) * 0.5 : 0) +
        paintLeft * 0.03;

      P.copyRgb(c, A.rustFresh);
      P.mixRgb(c, A.rustDeep, deep * 0.8 + (1 - scale) * 0.25);
      P.scaleRgb(c, 0.8 + scale * 0.42 + run * 0.16);
      P.mixRgb(c, OLD_PAINT, paintLeft * 0.75);
      P.applyDust(c, dust * 0.4);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.16));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - (1 - scale) * 0.3 - lip * 0.18);
      out.rough = clamp01(0.86 - paintLeft * 0.22 + (1 - scale) * 0.1);
      out.metal = clamp01(0.18 + paintLeft * 0.05 + scale * 0.12);
    };
  },
};

const darkMetalRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 0.5,
  normalStrength: 0.9,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const PHOSPHATE = P.rgb(0.095, 0.093, 0.09);
    return (u, v, out) => {
      const machining = P.brushedMetal(bank, u, v, 34, 0.07);
      const wear = P.scratchMask(bank, u, v, 8, 0.22, 0.32);
      const highWear = smoothstep(0.72, 0.96, P.sampleTiled(bank.blotch, S, u * 3, v * 3));
      const grain = P.sampleTiled(bank.fine, S, u * 24, v * 24);
      const oil = P.sampleTiled(bank.blotch, S, u * 1.7 + 0.41, v * 1.7);

      out.h = 0.55 + (machining - 0.5) * 0.03 + (grain - 0.5) * 0.025 - wear * 0.015;

      P.copyRgb(c, PHOSPHATE);
      P.scaleRgb(c, 0.85 + grain * 0.35 + (machining - 0.5) * 0.18);
      P.mixRgb(c, A.bareSteel, clamp01(wear * 0.55 + highWear * 0.4));
      P.mixRgb(c, A.dust, 0.05);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - (1 - machining) * 0.08);
      out.rough = clamp01(0.5 - wear * 0.2 - highWear * 0.16 - oil * 0.1 + (grain - 0.5) * 0.1);
      out.metal = clamp01(0.86 + wear * 0.12 + highWear * 0.1);
    };
  },
};

const brushedAluRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.4,
  normalStrength: 0.8,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const ALU = P.rgb(0.66, 0.665, 0.67);
    return (u, v, out) => {
      const brush = P.brushedMetal(bank, u, v, 40, 0.05);
      const scuff = P.scratchMask(bank, u, v, 7, 0.14, 0.4);
      const oxide = P.sampleTiled(bank.blotch, S, u * 2.8, v * 2.8);
      const dust = P.dustAccumulation(bank, u, v, 3, 0.4, 0.3);

      out.h = 0.55 + (brush - 0.5) * 0.035 - scuff * 0.015;

      P.copyRgb(c, ALU);
      P.scaleRgb(c, 0.88 + brush * 0.22);
      P.mixRgb(c, A.chalk, oxide * 0.3);
      P.applyDust(c, dust * 0.3);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = 1;
      // Anisotropy is faked as a roughness streak: MeshStandard has no
      // anisotropic BRDF, but a directional roughness break reads convincingly.
      out.rough = clamp01(0.26 + (1 - brush) * 0.24 + oxide * 0.2 + dust * 0.12);
      out.metal = clamp01(0.95 - oxide * 0.12);
    };
  },
};

const meshWireRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 1,
  normalStrength: 1.2,
  alpha: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const ZINC = P.rgb(0.6, 0.605, 0.6);
    return (u, v, out) => {
      const cover = P.diamondMesh(u, v, 7, 0.1);
      const spangle = P.spangleFacets(bank, u, v, 14);
      const rust = clamp01(
        P.edgeRust(bank, u, v, 6, 0.24) * 0.7 +
          smoothstep(0.7, 0.92, P.sampleTiled(bank.blotch, S, u * 3, v * 3)) * 0.5,
      );

      out.a = cover;
      out.h = 0.5 + cover * 0.4;

      P.copyRgb(c, ZINC);
      P.scaleRgb(c, 0.85 + spangle * 0.28);
      P.mixRgb(c, A.rustFresh, rust * 0.6);
      P.applyDust(c, 0.2);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.72 + cover * 0.28);
      out.rough = clamp01(0.42 + rust * 0.4);
      out.metal = clamp01(0.9 - rust * 0.65);
    };
  },
};

const razorTapeRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.6,
  normalStrength: 1.6,
  alpha: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const STEEL = P.rgb(0.62, 0.63, 0.63);
    return (u, v, out) => {
      const cover = P.razorTape(u, v, 5, 0.055);
      const edge = 1 - smoothstep(0.0, 0.35, Math.abs(v - 0.5));
      const brush = P.brushedMetal(bank, u, v, 26, 0.1);
      const rust = clamp01(smoothstep(0.6, 0.9, P.sampleTiled(bank.blotch, S, u * 4, v * 4)) * 0.8);

      out.a = cover;
      out.h = 0.5 + cover * 0.35 + edge * 0.1;

      P.copyRgb(c, STEEL);
      P.scaleRgb(c, 0.85 + brush * 0.3);
      P.mixRgb(c, A.rustFresh, rust * 0.55);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.8 + cover * 0.2);
      out.rough = clamp01(0.3 + rust * 0.45);
      out.metal = clamp01(0.95 - rust * 0.7);
    };
  },
};

// -- soft goods -------------------------------------------------------------

const canvasRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.5,
  normalStrength: 1.2,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    // Deliberately near-neutral: several keys tint this bake.
    const CLOTH = P.rgb(0.74, 0.7, 0.61);
    return (u, v, out) => {
      const weave = P.wovenCanvas(u, v, 46);
      const seam = P.stitchLine(u, v, 0.5, 62, 0.008) + P.stitchLine(u, v, 0.02, 62, 0.008);
      const fade = P.sampleTiled(bank.blotch, S, u * 1.9, v * 1.9);
      const dirt = P.dustAccumulation(bank, u, v, 4, 0.35, 0.55);
      const mildew = smoothstep(0.68, 0.92, P.sampleTiled(bank.grain, S, u * 4.2, v * 4.2));
      const abrasion = P.scratchMask(bank, u, v, 4, 0.5, 0.24);
      const sag = Math.sin(u * Math.PI * 4) * 0.5 + 0.5;

      out.h = 0.55 + weave * 0.12 + seam * 0.16 + sag * 0.02 - abrasion * 0.03;

      P.copyRgb(c, CLOTH);
      P.scaleRgb(c, 0.9 + fade * 0.2 + weave * 0.06);
      P.mixRgb(c, A.grime, mildew * 0.42 + dirt * 0.18);
      P.applyDust(c, dirt * 0.5);
      // Sun rot: the exposed face bleaches hard and unevenly.
      P.applySunBleach(c, P.sunBleachAmount(v, 0.3) + fade * 0.26);
      P.scaleRgb(c, 1 - abrasion * 0.12);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.86 + weave * 0.14 - mildew * 0.12);
      out.rough = clamp01(0.88 + dirt * 0.1 - abrasion * 0.06);
      out.metal = 0;
    };
  },
};

const hessianRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 0.5,
  normalStrength: 1.8,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const JUTE = P.rgb(0.64, 0.56, 0.4);
    return (u, v, out) => {
      const weave = P.hessianWeave(bank, u, v, 22);
      const slub = P.sampleTiled(bank.fine, S, u * 9, v * 9);
      const sand = P.dustAccumulation(bank, u, v, 5, 0.55, 0.7);
      const rot = smoothstep(0.58, 0.9, P.sampleTiled(bank.blotch, S, u * 3.1, v * 3.1));
      const stain = smoothstep(0.4, 0.8, P.sampleTiled(bank.blotch, S, u * 1.6 + 0.7, v * 1.6));
      const bulge = P.sampleTiled(bank.blotch, S, u * 1.2, v * 1.2);

      out.h = 0.5 + weave * 0.24 + (bulge - 0.5) * 0.1 + (slub - 0.5) * 0.05;

      P.copyRgb(c, JUTE);
      P.scaleRgb(c, 0.86 + weave * 0.22 + (slub - 0.5) * 0.14);
      P.mixRgb(c, A.grime, stain * 0.3);
      P.applyDust(c, sand * 0.72);
      P.applySunBleach(c, 0.3 + rot * 0.28);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.74 + weave * 0.26 - stain * 0.1);
      out.rough = clamp01(0.94 + sand * 0.06 - rot * 0.04);
      out.metal = 0;
    };
  },
};

const ripstopRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 0.6,
  normalStrength: 1.1,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const CLOTH = P.rgb(0.76, 0.73, 0.66);
    return (u, v, out) => {
      const weave = P.ripstopWeave(u, v, 68, 7);
      const seam = P.stitchLine(u, v, 0.26, 96, 0.005) + P.stitchLine(u, v, 0.74, 96, 0.005);
      const fade = P.sampleTiled(bank.blotch, S, u * 2.2, v * 2.2);
      const wear = P.scratchMask(bank, u, v, 6, 0.4, 0.2);
      const dirt = P.dustAccumulation(bank, u, v, 5, 0.25, 0.5);
      const sweat = smoothstep(0.55, 0.9, P.sampleTiled(bank.blotch, S, u * 1.5 + 0.33, v * 1.5));

      out.h = 0.55 + weave * 0.12 + seam * 0.14 - wear * 0.02;

      P.copyRgb(c, CLOTH);
      P.scaleRgb(c, 0.9 + fade * 0.18 + weave * 0.05);
      P.mixRgb(c, A.grime, sweat * 0.18 + dirt * 0.14);
      P.applyDust(c, dirt * 0.44);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.2) + wear * 0.3);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.88 + weave * 0.12);
      out.rough = clamp01(0.84 + dirt * 0.1 - wear * 0.05);
      out.metal = 0;
    };
  },
};

const ropeRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.25,
  normalStrength: 2.4,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const FIBRE = P.rgb(0.66, 0.6, 0.45);
    return (u, v, out) => {
      const strand = P.ropeStrands(bank, u, v, 3, 3);
      const fuzz = P.sampleTiled(bank.fine, S, u * 26, v * 26);
      const dirt = P.dustAccumulation(bank, u, v, 6, 0.4, 0.6);

      out.h = 0.45 + strand * 0.45 + (fuzz - 0.5) * 0.06;

      P.copyRgb(c, FIBRE);
      P.scaleRgb(c, 0.78 + strand * 0.36 + (fuzz - 0.5) * 0.18);
      P.applyDust(c, dirt * 0.55);
      P.applySunBleach(c, 0.3);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.6 + strand * 0.4);
      out.rough = clamp01(0.95 - strand * 0.05);
      out.metal = 0;
    };
  },
};

// -- timber, plastic, rubber ------------------------------------------------

const timberRecipe: Recipe = {
  tier: 'standard',
  tileMetres: 1.2,
  normalStrength: 2.2,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const WOOD = P.rgb(0.58, 0.49, 0.36);
    const SILVER = P.rgb(0.55, 0.53, 0.5);
    return (u, v, out) => {
      const gap = P.plankGap(v, 4, 0.016);
      const grain = P.plywoodGrain(bank, u, v, 8, 0.16);
      const knot =
        P.woodKnot(u, v, 0.28, 0.36, 0.05, 1.6) + P.woodKnot(u, v, 0.72, 0.83, 0.038, 1.9);
      const splitMask = smoothstep(0.55, 0.82, P.sampleTiled(bank.blotch, S, u * 2.3, v * 2.3));
      const split = P.crackedEarth(bank, u, v, 7, 1.7) * splitMask;
      const nail = P.rivetGrid(u, v, 4, 4, 0.011);
      const weather = P.sampleTiled(bank.blotch, S, u * 1.8 + 0.15, v * 1.8);
      const dust = P.dustAccumulation(bank, u, v, 3.5, 0.4, 0.4);

      out.h =
        0.6 - gap * 0.24 + (grain - 0.5) * 0.1 - knot * 0.05 - split * 0.14 - nail * 0.06;

      P.copyRgb(c, WOOD);
      P.scaleRgb(c, 0.8 + grain * 0.4);
      P.scaleRgb(c, 1 - knot * 0.35);
      // Exposed timber silvers before it splits.
      P.mixRgb(c, SILVER, clamp01(weather * 0.55 + P.sunBleachAmount(v, 0.4)));
      P.mixRgb(c, A.grime, split * 0.5 + gap * 0.3);
      P.mixRgb(c, A.rustFresh, nail * 0.35);
      P.applyDust(c, dust * 0.4);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - gap * 0.7 - split * 0.4 - knot * 0.15);
      out.rough = clamp01(0.82 + weather * 0.14 - knot * 0.1 + dust * 0.06);
      out.metal = 0;
    };
  },
};

const plasticRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.6,
  normalStrength: 0.9,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const POLY = P.rgb(0.62, 0.6, 0.56);
    return (u, v, out) => {
      const pebble = P.sampleTiled(bank.cell, S, u * 26, v * 26);
      const mouldLine = 1 - smoothstep(0.002, 0.007, Math.abs(P.wrapDelta(v, 0.5)));
      const scuff = P.scratchMask(bank, u, v, 7, 0.3, 0.45);
      const chalk = P.sampleTiled(bank.blotch, S, u * 2.6, v * 2.6);
      const dust = P.dustAccumulation(bank, u, v, 4, 0.35, 0.4);

      out.h = 0.55 + (1 - pebble) * 0.06 + mouldLine * 0.05 - scuff * 0.01;

      P.copyRgb(c, POLY);
      P.scaleRgb(c, 0.9 + pebble * 0.18);
      // UV degradation: colour chalks out long before the part fails.
      P.saturateRgb(c, 1 - chalk * 0.5);
      P.mixRgb(c, A.chalk, chalk * 0.34 + scuff * 0.25);
      P.applyDust(c, dust * 0.4);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.3));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.9 + pebble * 0.1);
      out.rough = clamp01(0.5 + chalk * 0.32 + scuff * 0.16 + dust * 0.08);
      out.metal = 0;
    };
  },
};

const rubberRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.5,
  normalStrength: 2.6,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const RUBBER = P.rgb(0.11, 0.108, 0.105);
    return (u, v, out) => {
      const tread = P.tyreTread(u, v, 6, 3);
      const grain = P.sampleTiled(bank.fine, S, u * 22, v * 22);
      const perish = smoothstep(0.62, 0.9, P.sampleTiled(bank.blotch, S, u * 3.4, v * 3.4));
      const crack = P.crackedEarth(bank, u, v, 9, 1.6) * perish;
      const dust = P.dustAccumulation(bank, u, v, 5, 0.5, 0.5);

      out.h = 0.4 + tread * 0.45 + (grain - 0.5) * 0.05 - crack * 0.1;

      P.copyRgb(c, RUBBER);
      P.scaleRgb(c, 0.85 + grain * 0.4 + tread * 0.14);
      P.mixRgb(c, A.chalk, perish * 0.16);
      P.applyDust(c, dust * 0.5);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.62 + tread * 0.38 - crack * 0.15);
      out.rough = clamp01(0.9 + perish * 0.08 - tread * 0.06);
      out.metal = 0;
    };
  },
};

// -- organics ---------------------------------------------------------------

const skinRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.35,
  normalStrength: 0.7,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const SKIN = P.rgb(0.72, 0.55, 0.42);
    const SHADOW = P.rgb(0.45, 0.28, 0.22);
    return (u, v, out) => {
      const pores = P.skinPores(bank, u, v, 26);
      const mottle = P.sampleTiled(bank.blotch, S, u * 3.2, v * 3.2);
      const flush = P.sampleTiled(bank.blotch, S, u * 1.6 + 0.4, v * 1.6);
      const stubble = P.sampleTiled(bank.speckle, S, u * 26, v * 26);

      out.h = 0.55 - pores * 0.08 + (stubble - 0.5) * 0.03;

      P.copyRgb(c, SKIN);
      P.scaleRgb(c, 0.9 + mottle * 0.18);
      P.mixRgb(c, SHADOW, pores * 0.3 + (1 - flush) * 0.12);
      // Weathered by the same sun as everything else, just far less dusty.
      P.applySunBleach(c, 0.1);
      P.applyDust(c, 0.06);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - pores * 0.25);
      out.rough = clamp01(0.62 + pores * 0.16 - flush * 0.08);
      out.metal = 0;
    };
  },
};

const leatherRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.4,
  normalStrength: 1.6,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const HIDE = P.rgb(0.3, 0.23, 0.17);
    return (u, v, out) => {
      const grain = P.leatherGrain(bank, u, v, 24);
      const scuff = P.scratchMask(bank, u, v, 6, 0.35, 0.5);
      const polish = smoothstep(0.55, 0.9, P.sampleTiled(bank.blotch, S, u * 3, v * 3));
      const seam = P.stitchLine(u, v, 0.12, 40, 0.01);
      const dust = P.dustAccumulation(bank, u, v, 5, 0.4, 0.6);

      out.h = 0.55 + grain * 0.12 + seam * 0.18 - scuff * 0.03;

      P.copyRgb(c, HIDE);
      P.scaleRgb(c, 0.82 + grain * 0.4 + polish * 0.18);
      P.mixRgb(c, A.bleach, scuff * 0.3);
      P.applyDust(c, dust * 0.6);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.86 + grain * 0.14);
      out.rough = clamp01(0.78 - polish * 0.28 + scuff * 0.14 + dust * 0.1);
      out.metal = 0;
    };
  },
};

const scrubRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 1,
  normalStrength: 0.8,
  alpha: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const DRY = P.rgb(0.6, 0.53, 0.33);
    const LIVE = P.rgb(0.33, 0.36, 0.2);
    return (u, v, out) => {
      const cover = P.scrubSprig(bank, u, v, 22, 913);
      const life = P.sampleTiled(bank.blotch, S, u * 3.4, v * 3.4);
      const shade = 1 - smoothstep(0, 0.45, v); // the base of the bush is in its own shadow

      out.a = cover > 0.42 ? 1 : cover / 0.42;
      out.h = 0.5 + cover * 0.3;

      P.copyRgb(c, DRY);
      P.mixRgb(c, LIVE, life * 0.5 * (1 - shade * 0.4));
      P.scaleRgb(c, 0.72 + life * 0.4 - shade * 0.18);
      P.applyDust(c, 0.34);
      P.applySunBleach(c, P.sunBleachAmount(v, 0.34));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(0.7 + (1 - shade) * 0.3);
      out.rough = 0.94;
      out.metal = 0;
    };
  },
};

// -- glass ------------------------------------------------------------------

const glassRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 1,
  normalStrength: 0.35,
  alpha: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const GLASS = P.rgb(0.55, 0.58, 0.58);
    return (u, v, out) => {
      const grime = P.glassGrime(bank, u, v, 3);
      const spatter = smoothstep(0.72, 0.95, P.sampleTiled(bank.speckle, S, u * 18, v * 18));
      const wave = P.sampleTiled(bank.blotch, S, u * 2, v * 2);

      out.h = 0.5 + (wave - 0.5) * 0.05 + grime * 0.04 + spatter * 0.02;

      P.copyRgb(c, GLASS);
      P.mixRgb(c, A.dust, clamp01(grime * 0.75 + spatter * 0.3));
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      // Alpha carries the dust film: clean glass is transparent, filthy is not.
      out.a = clamp01(0.24 + grime * 0.62 + spatter * 0.3);
      out.ao = 1;
      out.rough = clamp01(0.04 + grime * 0.55 + spatter * 0.25);
      out.metal = 0;
    };
  },
};

// -- decals -----------------------------------------------------------------

const holeConcreteRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.2,
  normalStrength: 3,
  alpha: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const SPALL = P.rgb(0.78, 0.75, 0.69);
    return (u, v, out) => {
      const du = u - 0.5;
      const dv = v - 0.5;
      const d = Math.hypot(du, dv);
      const wobble = (P.sampleTiled(bank.grain, S, u * 5, v * 5) - 0.5) * 0.06;
      const r = d + wobble;
      const crater = 1 - smoothstep(0.06, 0.13, r);
      const spall = (1 - smoothstep(0.12, 0.3, r)) * (0.4 + P.sampleTiled(bank.fine, S, u * 9, v * 9) * 0.9);
      // Radial hairline cracks running out of the crater.
      const ang = Math.atan2(dv, du);
      const rays = Math.pow(Math.abs(Math.sin(ang * 5.5 + wobble * 24)), 14);
      const crack = rays * (1 - smoothstep(0.1, 0.42, r)) * 0.9;

      const cover = clamp01(crater + spall * 0.9 + crack);
      out.a = cover;
      out.h = 0.6 - crater * 0.55 + spall * 0.08 - crack * 0.1;

      P.copyRgb(c, SPALL);
      P.scaleRgb(c, 0.72 + spall * 0.4);
      P.mixRgb(c, A.grime, crater * 0.85 + crack * 0.6);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - crater * 0.7 - crack * 0.3);
      out.rough = clamp01(0.72 + spall * 0.2);
      out.metal = 0;
    };
  },
};

const holeMetalRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.16,
  normalStrength: 3.5,
  alpha: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const BRIGHT = P.rgb(0.72, 0.72, 0.73);
    return (u, v, out) => {
      const du = u - 0.5;
      const dv = v - 0.5;
      const ang = Math.atan2(dv, du);
      const petal = 0.055 + Math.abs(Math.sin(ang * 3.5)) * 0.028;
      const d = Math.hypot(du, dv);
      const rough = (P.sampleTiled(bank.fine, S, u * 12, v * 12) - 0.5) * 0.02;
      const hole = 1 - smoothstep(petal * 0.7, petal, d + rough);
      const lip = (1 - smoothstep(petal, petal * 2.4, d + rough)) * (1 - hole);
      const smear = (1 - smoothstep(petal * 2, petal * 4.2, d)) * 0.5;

      out.a = clamp01(hole + lip + smear * 0.7);
      out.h = 0.5 - hole * 0.4 + lip * 0.45;

      P.copyRgb(c, BRIGHT);
      P.scaleRgb(c, 0.65 + lip * 0.6);
      P.mixRgb(c, A.grime, hole * 0.92 + smear * 0.35);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - hole * 0.85 - smear * 0.15);
      out.rough = clamp01(0.34 + smear * 0.4);
      out.metal = clamp01(0.9 - hole * 0.8);
    };
  },
};

const holeSandRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.34,
  normalStrength: 1.6,
  alpha: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    const c = P.rgb(0, 0, 0);
    const DAMP = P.rgb(0.5, 0.42, 0.3);
    return (u, v, out) => {
      const du = u - 0.5;
      const dv = v - 0.5;
      const wob = (P.sampleTiled(bank.grain, S, u * 4, v * 4) - 0.5) * 0.1;
      const d = Math.hypot(du, dv) + wob;
      const pit = 1 - smoothstep(0.05, 0.15, d);
      const throwOut = (1 - smoothstep(0.15, 0.42, d)) * P.sampleTiled(bank.fine, S, u * 7, v * 7);

      out.a = clamp01(pit * 0.95 + throwOut * 0.7);
      out.h = 0.5 - pit * 0.35 + throwOut * 0.12;

      P.copyRgb(c, DAMP);
      P.mixRgb(c, A.sand, throwOut * 0.9);
      P.scaleRgb(c, 0.85 + throwOut * 0.3);
      P.clampRgb(c);
      out.r = c.r;
      out.g = c.g;
      out.b = c.b;

      out.ao = clamp01(1 - pit * 0.55);
      out.rough = 0.96;
      out.metal = 0;
    };
  },
};

const scorchRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.8,
  normalStrength: 0,
  alpha: true,
  albedoOnly: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    return (u, v, out) => {
      const d = Math.hypot(u - 0.5, v - 0.5);
      const n = P.sampleTiled(bank.grain, S, u * 3, v * 3);
      const soot = (1 - smoothstep(0.08, 0.46, d)) * (0.55 + n * 0.8);
      const flick = Math.pow(Math.abs(Math.sin(Math.atan2(v - 0.5, u - 0.5) * 7.3 + n * 6)), 7);
      out.a = clamp01(soot + flick * (1 - smoothstep(0.2, 0.48, d)) * 0.5);
      out.r = 0.09 + n * 0.05;
      out.g = 0.082 + n * 0.045;
      out.b = 0.078 + n * 0.04;
    };
  },
};

const tyreTrackRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 1.4,
  normalStrength: 0,
  alpha: true,
  albedoOnly: true,
  make: (bank) => {
    const S = bank.size;
    return (u, v, out) => {
      const tread = P.tyreTread(u, v, 5, 4);
      const across = 1 - smoothstep(0.3, 0.5, Math.abs(v - 0.5));
      const patchy = P.sampleTiled(bank.grain, S, u * 4, v * 4);
      out.a = clamp01(tread * across * (0.35 + patchy * 0.85));
      out.r = 0.34;
      out.g = 0.29;
      out.b = 0.21;
    };
  },
};

const bootPrintRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.32,
  normalStrength: 0,
  alpha: true,
  albedoOnly: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    return (u, v, out) => {
      // Sole outline: a heel block and a longer forefoot block, waisted between.
      const waist = 0.16 + 0.1 * smoothstep(0.3, 0.55, v) * (1 - smoothstep(0.55, 0.8, v));
      const halfWidth = 0.2 - waist * 0.45;
      const inOutline =
        (1 - smoothstep(halfWidth, halfWidth + 0.02, Math.abs(u - 0.5))) *
        smoothstep(0.06, 0.1, v) *
        (1 - smoothstep(0.9, 0.95, v));
      const heel = v < 0.34 ? 1 : 0;
      const gapAtWaist = 1 - (v > 0.34 && v < 0.42 ? 1 : 0);
      const lugs = heel
        ? P.tyreTread(u * 1.6, v * 3.4, 3, 3)
        : P.tyreTread(u * 1.8 + 0.2, v * 2.6, 4, 5);
      const grit = P.sampleTiled(bank.fine, S, u * 8, v * 8);

      out.a = clamp01(inOutline * gapAtWaist * lugs * (0.5 + grit * 0.8));
      out.r = 0.36;
      out.g = 0.31;
      out.b = 0.23;
    };
  },
};

const stainRecipe: Recipe = {
  tier: 'detail',
  tileMetres: 0.9,
  normalStrength: 0,
  alpha: true,
  albedoOnly: true,
  clampWrap: true,
  make: (bank) => {
    const S = bank.size;
    return (u, v, out) => {
      const warp = (P.sampleTiled(bank.blotch, S, u * 2.4, v * 2.4) - 0.5) * 0.22;
      const d = Math.hypot(u - 0.5, v - 0.5) + warp;
      const body = 1 - smoothstep(0.16, 0.42, d);
      const halo = (1 - smoothstep(0.3, 0.48, d)) * 0.4;
      const n = P.sampleTiled(bank.grain, S, u * 5, v * 5);
      out.a = clamp01((body * (0.6 + n * 0.6) + halo * n) * 0.9);
      out.r = 0.14 + n * 0.06;
      out.g = 0.12 + n * 0.05;
      out.b = 0.1 + n * 0.04;
    };
  },
};

const RECIPES: Record<RecipeName, Recipe> = {
  concrete: concreteRecipe,
  sandGround: sandRecipe,
  rock: rockRecipe,
  plaster: plasterRecipe,
  block: blockRecipe,
  corrugated: corrugatedRecipe,
  roofFelt: roofFeltRecipe,
  paintedSteel: paintedSteelRecipe,
  galvanised: galvanisedRecipe,
  rusted: rustedRecipe,
  darkMetal: darkMetalRecipe,
  canvas: canvasRecipe,
  hessian: hessianRecipe,
  timber: timberRecipe,
  ripstop: ripstopRecipe,
  brushedAlu: brushedAluRecipe,
  plastic: plasticRecipe,
  rubber: rubberRecipe,
  skin: skinRecipe,
  leather: leatherRecipe,
  scrub: scrubRecipe,
  rope: ropeRecipe,
  glass: glassRecipe,
  meshWire: meshWireRecipe,
  razorTape: razorTapeRecipe,
  holeConcrete: holeConcreteRecipe,
  holeMetal: holeMetalRecipe,
  holeSand: holeSandRecipe,
  scorch: scorchRecipe,
  tyreTrack: tyreTrackRecipe,
  bootPrint: bootPrintRecipe,
  stain: stainRecipe,
};

// ---------------------------------------------------------------------------
// Key table
// ---------------------------------------------------------------------------

type AnimationKind = 'fabric' | 'interiorGlow';

interface KeyConfig {
  readonly recipe: RecipeName;
  readonly surface: Surface;
  /** sRGB hex multiplied over the albedo map. Omit for an untinted bake. */
  readonly colour?: number;
  /** Multiplier on the ORM green channel. Defaults to 1. */
  readonly roughness?: number;
  /** Multiplier on the ORM blue channel. Defaults to 1. */
  readonly metalness?: number;
  readonly normalScale?: number;
  readonly aoIntensity?: number;
  readonly transparent?: boolean;
  readonly opacity?: number;
  readonly alphaTest?: number;
  readonly doubleSided?: boolean;
  readonly emissive?: number;
  readonly emissiveIntensity?: number;
  readonly envMapIntensity?: number;
  /** Decal set-up: no depth write, polygon offset, transparent. */
  readonly decal?: boolean;
  readonly animate?: AnimationKind;
  /** Use MeshPhysicalMaterial and add a clearcoat of this strength. */
  readonly clearcoat?: number;
  /** Injects the terrain splat shader. */
  readonly terrainSplat?: boolean;
}

const KEYS: Record<MaterialKey, KeyConfig> = {
  // -- terrain --------------------------------------------------------------
  terrain: { recipe: 'sandGround', surface: Surface.Sand, terrainSplat: true, normalScale: 0.8 },
  cliff: { recipe: 'rock', surface: Surface.Rock, normalScale: 1.1 },
  sandDrift: { recipe: 'sandGround', surface: Surface.Sand, colour: 0xfff3dc, roughness: 1.04, normalScale: 0.7 },

  // -- structure ------------------------------------------------------------
  concreteWall: { recipe: 'concrete', surface: Surface.Concrete },
  concreteFloor: { recipe: 'concrete', surface: Surface.Concrete, colour: 0xdedbd3, roughness: 1.04, normalScale: 0.55 },
  concreteKerb: { recipe: 'concrete', surface: Surface.Concrete, colour: 0xf0ece1, normalScale: 0.7 },
  plasterWall: { recipe: 'plaster', surface: Surface.Concrete },
  plasterTrim: { recipe: 'plaster', surface: Surface.Concrete, colour: 0xc9a05e, roughness: 0.94 },
  blockUnpainted: { recipe: 'block', surface: Surface.Concrete },
  roofConcrete: { recipe: 'concrete', surface: Surface.Concrete, colour: 0xcfc7b6, roughness: 1.06, normalScale: 0.85 },
  roofCorrugated: { recipe: 'corrugated', surface: Surface.MetalThin },
  roofFelt: { recipe: 'roofFelt', surface: Surface.Wood },

  // -- metal ----------------------------------------------------------------
  steelPainted: { recipe: 'paintedSteel', surface: Surface.Metal },
  steelGalvanised: { recipe: 'galvanised', surface: Surface.Metal },
  steelRusted: { recipe: 'rusted', surface: Surface.MetalThin },
  steelDark: { recipe: 'darkMetal', surface: Surface.Metal },
  aluminium: { recipe: 'brushedAlu', surface: Surface.MetalThin },
  meshFence: { recipe: 'meshWire', surface: Surface.MetalThin, alphaTest: 0.42, doubleSided: true },
  razorWire: { recipe: 'razorTape', surface: Surface.Metal, alphaTest: 0.48, doubleSided: true },

  // -- soft -----------------------------------------------------------------
  canvasShade: {
    recipe: 'canvas',
    surface: Surface.Fabric,
    colour: 0xbfae8b,
    doubleSided: true,
    animate: 'fabric',
  },
  canvasSandbag: { recipe: 'hessian', surface: Surface.Sand },
  tarpBlue: {
    recipe: 'canvas',
    surface: Surface.Fabric,
    colour: 0x4d6f8f,
    roughness: 0.86,
    doubleSided: true,
    animate: 'fabric',
  },
  rope: { recipe: 'rope', surface: Surface.Fabric },

  // -- detail ---------------------------------------------------------------
  woodPallet: { recipe: 'timber', surface: Surface.Wood },
  woodCrate: { recipe: 'timber', surface: Surface.Wood, colour: 0xd6bb92, normalScale: 0.8 },
  plasticCrate: { recipe: 'plastic', surface: Surface.Wood, colour: 0xb2803f },
  glassWindow: {
    recipe: 'glass',
    surface: Surface.Glass,
    colour: 0xcfd6d4,
    transparent: true,
    // Dusty, but see-through. The lit admin interior has to read from 456 m.
    opacity: 0.45,
    doubleSided: true,
    emissive: 0xffb066,
    emissiveIntensity: 0,
    envMapIntensity: 1.6,
    animate: 'interiorGlow',
  },
  glassDark: {
    recipe: 'glass',
    surface: Surface.Glass,
    colour: 0x2a3033,
    transparent: true,
    opacity: 0.86,
    roughness: 0.7,
    envMapIntensity: 1.2,
  },
  rubberTyre: { recipe: 'rubber', surface: Surface.Wood },
  cableRubber: { recipe: 'rubber', surface: Surface.Wood, colour: 0x6e6a63, normalScale: 0.4 },
  foliageDry: { recipe: 'scrub', surface: Surface.Foliage, alphaTest: 0.4, doubleSided: true },
  foliageScrub: {
    recipe: 'scrub',
    surface: Surface.Foliage,
    colour: 0x9aa876,
    alphaTest: 0.4,
    doubleSided: true,
  },

  // -- characters -----------------------------------------------------------
  uniformTan: { recipe: 'ripstop', surface: Surface.Fabric, colour: 0xb39c73 },
  uniformOlive: { recipe: 'ripstop', surface: Surface.Fabric, colour: 0x6b6c4a },
  uniformGrey: { recipe: 'ripstop', surface: Surface.Fabric, colour: 0x8b8a83 },
  webbing: { recipe: 'ripstop', surface: Surface.Fabric, colour: 0x5c5540, roughness: 1.05, normalScale: 1.3 },
  skin: { recipe: 'skin', surface: Surface.Flesh },
  bootLeather: { recipe: 'leather', surface: Surface.Fabric },
  hvtCoat: { recipe: 'ripstop', surface: Surface.Fabric, colour: 0xe4dcc7, roughness: 0.92, normalScale: 0.7 },

  // -- weapon ---------------------------------------------------------------
  // The rifle is the only asset the player ever sees at arm's length, so its
  // metalness and roughness are set explicitly rather than inherited from the
  // recipe bake. Left at the darkMetal defaults (fully metallic, roughness ~1)
  // the whole weapon rendered as a black silhouette: a rough metal with almost
  // nothing to reflect returns almost no light.
  rifleStock: {
    recipe: 'timber',
    surface: Surface.Wood,
    colour: 0x7a5636,
    roughness: 0.72,
    metalness: 0, // a stock is timber and polymer, not metal
    normalScale: 0.45,
  },
  rifleMetal: { recipe: 'darkMetal', surface: Surface.Metal, roughness: 0.52, metalness: 0.85 },
  rifleSuppressor: {
    recipe: 'darkMetal',
    surface: Surface.Metal,
    colour: 0x9a968c,
    roughness: 0.68,
    metalness: 0.7,
  },
  opticBody: {
    recipe: 'darkMetal',
    surface: Surface.Metal,
    colour: 0xb9b9b9,
    roughness: 0.62,
    metalness: 0.35, // anodised aluminium reads matte, not chrome
  },
  opticGlass: {
    recipe: 'glass',
    surface: Surface.Glass,
    colour: 0x9fd8c8,
    transparent: true,
    opacity: 0.34,
    roughness: 0.06,
    envMapIntensity: 2.2,
    clearcoat: 1,
  },

  // -- effects --------------------------------------------------------------
  decalBulletConcrete: { recipe: 'holeConcrete', surface: Surface.Concrete, decal: true },
  decalBulletMetal: { recipe: 'holeMetal', surface: Surface.Metal, decal: true },
  decalBulletSand: { recipe: 'holeSand', surface: Surface.Sand, decal: true },
  decalScorch: { recipe: 'scorch', surface: Surface.Concrete, decal: true, roughness: 0.95 },
  decalTyreTrack: { recipe: 'tyreTrack', surface: Surface.Sand, decal: true, roughness: 0.98 },
  decalFootprint: { recipe: 'bootPrint', surface: Surface.Sand, decal: true, roughness: 0.98 },
  decalStain: { recipe: 'stain', surface: Surface.Concrete, decal: true, roughness: 0.9 },
};

const ALL_KEYS = Object.keys(KEYS) as MaterialKey[];

// ---------------------------------------------------------------------------
// Shader injections
// ---------------------------------------------------------------------------

const TERRAIN_VERT_HEAD = `
varying vec3 vSplatPos;
varying vec3 vSplatNrm;
`;

const TERRAIN_FRAG_HEAD = `
varying vec3 vSplatPos;
varying vec3 vSplatNrm;

float splatHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float splatNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  float a = splatHash(i);
  float b = splatHash(i + vec2(1.0, 0.0));
  float c = splatHash(i + vec2(0.0, 1.0));
  float d = splatHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}
`;

/**
 * The terrain is one draw call covering 1800 m, so the tiling of a single 6 m
 * sand bake would be glaring. Two octaves of world-space macro noise plus a
 * slope-driven blend toward gravel and rock break it up without another texture
 * fetch — and the slope term means cut banks and wadi walls read as stone
 * automatically, wherever the world system happens to put them.
 */
const applyTerrainSplat = (material: THREE.MeshStandardMaterial): void => {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = TERRAIN_VERT_HEAD + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <beginnormal_vertex>',
      `#include <beginnormal_vertex>
      vSplatNrm = normalize(mat3(modelMatrix) * objectNormal);`,
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vSplatPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
    );

    shader.fragmentShader = TERRAIN_FRAG_HEAD + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `#include <map_fragment>
      float splatMacro = splatNoise(vSplatPos.xz * 0.0125) * 0.62
                       + splatNoise(vSplatPos.xz * 0.052) * 0.38;
      float splatSlope = 1.0 - clamp(vSplatNrm.y, 0.0, 1.0);
      float splatRock = smoothstep(0.14, 0.42, splatSlope);
      float splatGravel = smoothstep(0.5, 0.8, splatMacro) * (1.0 - splatRock);
      vec3 splatTint = mix(vec3(1.05, 1.0, 0.92), vec3(0.83, 0.81, 0.76), splatGravel);
      splatTint = mix(splatTint, vec3(0.68, 0.62, 0.54), splatRock);
      diffuseColor.rgb *= splatTint * (0.88 + splatMacro * 0.26);`,
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `#include <roughnessmap_fragment>
      roughnessFactor = clamp(
        roughnessFactor * mix(1.0, 0.84, smoothstep(0.14, 0.42, 1.0 - clamp(vSplatNrm.y, 0.0, 1.0))),
        0.04, 1.0);`,
    );
  };
  material.customProgramCacheKey = () => 'longline-terrain-splat';
};

/**
 * A slow ripple applied to the shading normal only — no vertex displacement, so
 * collision and shadow geometry stay exactly where the world system put them.
 * Enough to keep a shade canopy from reading as a rigid plane.
 */
const applyFabricRipple = (
  material: THREE.MeshStandardMaterial,
  key: string,
  time: THREE.IUniform<number>,
  amount: number,
): void => {
  const ripple: THREE.IUniform<number> = { value: amount };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = time;
    shader.uniforms.uRipple = ripple;
    shader.vertexShader = `uniform float uTime;\nuniform float uRipple;\n` + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <beginnormal_vertex>',
      `#include <beginnormal_vertex>
      objectNormal += vec3(
        sin(uTime * 1.35 + position.x * 4.7 + position.z * 2.9),
        0.0,
        cos(uTime * 1.05 + position.z * 4.1 - position.x * 2.3)
      ) * uRipple;
      objectNormal = normalize(objectNormal);`,
    );
  };
  material.customProgramCacheKey = () => `longline-fabric-${key}`;
};

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

const hashName = (name: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

const SURFACE_BY_KEY: Record<MaterialKey, Surface> = (() => {
  const out = {} as Record<MaterialKey, Surface>;
  for (const key of ALL_KEYS) out[key] = KEYS[key].surface;
  return out;
})();

class ProceduralMaterials implements ProceduralMaterialLibrary {
  private readonly bakery: TextureBakery;
  private readonly bank: P.NoiseBank;
  private readonly sizes: Record<Tier, number>;
  private readonly baked = new Map<RecipeName, BakedMaps>();
  private readonly materials = new Map<MaterialKey, THREE.Material>();
  private readonly variants = new Map<string, THREE.Material>();
  private readonly timeUniform: THREE.IUniform<number> = { value: 0 };
  private readonly seed: number;
  private glowMaterial: THREE.MeshStandardMaterial | null = null;
  private disposed = false;

  constructor(options: MaterialLibraryOptions) {
    const preset = options.quality ?? QualityPreset.High;
    const nominal = TEXTURE_SIZES[preset];
    this.seed = options.seed ?? 0x4c4f4e47;
    this.bakery = new TextureBakery(options.anisotropy ?? 8);
    this.bank = P.createNoiseBank(this.seed, 256);

    // Work out one global resolution scale so the whole set fits the budget,
    // rather than starving whichever recipes happen to bake last.
    let nominalBytes = 0;
    for (const name of Object.keys(RECIPES) as RecipeName[]) {
      const recipe = RECIPES[name];
      const maps = recipe.albedoOnly === true ? 1 : 3;
      nominalBytes += textureBytes(nominal[recipe.tier]) * maps;
    }
    const limitBytes = BUDGETS.textureMemoryMb * TEXTURE_BUDGET_SHARE * 1024 * 1024;
    const scale = resolveBudgetScale(nominalBytes, limitBytes);

    this.sizes = {
      hero: scaledSize(nominal.hero, scale),
      standard: scaledSize(nominal.standard, scale),
      detail: scaledSize(nominal.detail, scale),
    };
  }

  get keys(): readonly MaterialKey[] {
    return ALL_KEYS;
  }

  get textureCount(): number {
    return this.bakery.textureCount;
  }

  get textureMemoryMb(): number {
    return this.bakery.bytes / (1024 * 1024);
  }

  async preload(onProgress?: (fraction: number, label: string) => void): Promise<void> {
    const names = Object.keys(RECIPES) as RecipeName[];
    for (let i = 0; i < names.length; i++) {
      if (this.disposed) return;
      this.ensureBaked(names[i]);
      onProgress?.((i + 1) / (names.length + 1), `Baking ${names[i]}`);
      await yieldToEventLoop();
    }
    if (this.disposed) return;
    for (const key of ALL_KEYS) this.get(key);
    onProgress?.(1, 'Materials ready');
  }

  private ensureBaked(name: RecipeName): BakedMaps {
    let maps = this.baked.get(name);
    if (maps) return maps;
    const recipe = RECIPES[name];
    maps = this.bakery.bake({
      name,
      size: this.sizes[recipe.tier],
      shader: recipe.make(this.bank),
      normalStrength: recipe.normalStrength,
      alpha: recipe.alpha,
      albedoOnly: recipe.albedoOnly,
      clampWrap: recipe.clampWrap,
    });
    this.baked.set(name, maps);
    return maps;
  }

  get(key: MaterialKey): THREE.Material {
    let material = this.materials.get(key);
    if (material) return material;
    material = this.build(key);
    this.materials.set(key, material);
    return material;
  }

  private build(key: MaterialKey): THREE.Material {
    const config = KEYS[key];
    const maps = this.ensureBaked(config.recipe);

    const params: THREE.MeshStandardMaterialParameters = {
      name: key,
      map: maps.albedo,
      // With an ORM map bound, these scalars act as multipliers on the map.
      roughness: config.roughness ?? 1,
      metalness: config.metalness ?? 1,
      side: config.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
    };
    if (maps.orm) {
      params.aoMap = maps.orm;
      params.roughnessMap = maps.orm;
      params.metalnessMap = maps.orm;
    } else {
      // Albedo-only bakes (soft decals) have no ORM; drive them with scalars.
      params.metalness = 0;
    }
    if (maps.normal) {
      params.normalMap = maps.normal;
    }
    if (config.colour !== undefined) params.color = config.colour;
    if (config.envMapIntensity !== undefined) params.envMapIntensity = config.envMapIntensity;
    if (config.emissive !== undefined) params.emissive = config.emissive;
    if (config.emissiveIntensity !== undefined) {
      params.emissiveIntensity = config.emissiveIntensity;
    }
    if (config.alphaTest !== undefined) params.alphaTest = config.alphaTest;
    if (config.transparent === true) {
      params.transparent = true;
      params.opacity = config.opacity ?? 1;
    }
    if (config.decal === true) {
      params.transparent = true;
      params.depthWrite = false;
      params.polygonOffset = true;
      params.polygonOffsetFactor = -4;
      params.polygonOffsetUnits = -4;
    }

    const material =
      config.clearcoat !== undefined
        ? new THREE.MeshPhysicalMaterial({ ...params, clearcoat: config.clearcoat, clearcoatRoughness: 0.04 })
        : new THREE.MeshStandardMaterial(params);

    if (config.normalScale !== undefined) {
      material.normalScale.set(config.normalScale, config.normalScale);
    }
    material.aoMapIntensity = config.aoIntensity ?? 1;

    if (config.terrainSplat === true) applyTerrainSplat(material);
    if (config.animate === 'fabric') {
      applyFabricRipple(material, key, this.timeUniform, 0.05);
    }
    if (config.animate === 'interiorGlow') {
      this.glowMaterial = material;
    }

    return material;
  }

  variant(key: MaterialKey, seed: number): THREE.Material {
    const id = `${key}#${seed}`;
    const cached = this.variants.get(id);
    if (cached) return cached;

    const base = this.get(key) as THREE.MeshStandardMaterial;
    const clone = base.clone() as THREE.MeshStandardMaterial;
    clone.name = id;

    const rng = new Rng((Math.imul(seed | 0, 0x9e3779b1) ^ hashName(key) ^ this.seed) >>> 0);
    const hsl = { h: 0, s: 0, l: 0 };
    clone.color.getHSL(hsl);
    clone.color.setHSL(
      (hsl.h + rng.spread(0.014) + 1) % 1,
      clamp01(hsl.s * (1 + rng.spread(0.16))),
      clamp01(hsl.l * (1 + rng.spread(0.1))),
    );
    clone.roughness = clamp01(base.roughness * (1 + rng.spread(0.12)));
    if (base.metalness > 0.02) {
      clone.metalness = clamp01(base.metalness * (1 + rng.spread(0.08)));
    }
    // A clone shares every texture with its parent, so this costs no memory —
    // only a program/uniform bucket. Use it sparingly all the same.
    this.variants.set(id, clone);
    return clone;
  }

  surfaceOf(key: MaterialKey): Surface {
    return SURFACE_BY_KEY[key];
  }

  applyQuality(anisotropy: number): void {
    this.bakery.setAnisotropy(anisotropy);
  }

  frameUpdate(elapsed: number): void {
    this.timeUniform.value = elapsed;

    // The sun is roughly half an hour off the horizon when the mission starts,
    // so over the course of a run the interiors stop being merely dark and
    // start being lit. The ramp is slow, plus a little mains flicker.
    const glow = this.glowMaterial;
    if (glow) {
      const ramp = smoothstep(30, 260, elapsed);
      const flicker =
        1 + 0.035 * Math.sin(elapsed * 11.3) + 0.02 * Math.sin(elapsed * 27.1 + 1.7);
      // Capped deliberately low. The admin block's interior PointLight is what
      // lights the room; this term only hints that the glass is catching it.
      // At the original 0.85 the glass read as a solid glowing panel from the
      // ridge, which hid the one thing the window exists for — seeing the
      // target moving inside before he steps out.
      glow.emissiveIntensity = ramp * 0.22 * flicker;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const material of this.variants.values()) material.dispose();
    this.variants.clear();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
    this.baked.clear();
    this.glowMaterial = null;
    this.bakery.dispose();
  }

  tileMetresOf(key: MaterialKey): number {
    return RECIPES[KEYS[key].recipe].tileMetres;
  }
}

/**
 * Build the material library. Nothing is baked until `preload()` or the first
 * `get()`; call `preload()` from the loading screen so the bakes are spread
 * across frames instead of hitching the first time a wall comes into view.
 */
export const createMaterialLibrary = (
  options: MaterialLibraryOptions = {},
): ProceduralMaterialLibrary => new ProceduralMaterials(options);

export { RECIPES as MATERIAL_RECIPES, KEYS as MATERIAL_KEY_CONFIG };
export type { RecipeName as MaterialRecipeName };
