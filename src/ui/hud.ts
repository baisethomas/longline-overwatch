/**
 * ============================================================================
 * TACTICAL INTERFACE — the in-mission HUD
 * ============================================================================
 *
 * DOM/CSS layered over the canvas. Implements IHud.
 *
 * Design rules this file obeys, in order of importance:
 *
 *  1. THE HUD NEVER DECIDES ANYTHING. Every value shown is read from a port on
 *     the GameContext or arrives on the event bus. There is no gameplay state
 *     here, so nothing here can drift from the simulation.
 *
 *  2. NOTHING IS WRITTEN TO THE DOM UNLESS IT CHANGED. Assigning textContent
 *     invalidates style for the whole subtree; doing that sixty times a second
 *     across twenty readouts is measurable. Every readout goes through a
 *     TextCell/StyleCell/ClassCell that compares first. Numbers are quantised
 *     to their displayed precision BEFORE formatting so `toFixed` is not even
 *     called on an unchanged value.
 *
 *  3. PRESENTATION ONLY. frameUpdate(dt) is the only entry point; every timer
 *     is advanced by the real frame delta and every smoothing uses damp(), so
 *     the HUD looks identical at 30, 60 and 165 FPS.
 *
 *  4. RESTRAINT. There is no kill feed, no damage number, no score, no XP.
 *     A body hit is four short ticks at the crosshair for a quarter of a
 *     second. The rifle, the figure's reaction and the delayed impact carry the
 *     rest — that is the mission's whole sensory argument and the HUD must not
 *     step on it.
 *
 * Readouts, and where each one comes from:
 *   ammunition, chamber, breath, magnification, zero  ctx.weapon.snapshot
 *   stance, health, stamina                           ctx.player
 *   range, marked contacts                            ctx.recon + ctx.enemies
 *   alert state and escalation pressure               ctx.enemies
 *   HVT escape countdown                              ctx.enemies
 *   objectives                                        ctx.mission
 *   wind                                              injected provider (see below)
 *   damage, hits, radio, objectives changes           event bus
 */
import * as THREE from 'three';

import type { GameContext } from '../core/context';
import type { IEnemies, IHud, IMission, IPlayer, IRecon, IWeapon } from '../core/ports';
import {
  AlertState,
  HitZone,
  MissionState,
  ObjectiveStatus,
  Stance,
  WeaponState,
  type EnemySnapshot,
  type System,
} from '../core/types';
import { PLAYER, RIFLE, WIND } from '../core/constants';
import { HVT } from '../core/layout';
import {
  bearingToCardinal,
  clamp01,
  damp,
  remap,
  yawToBearing,
} from '../core/units';
import {
  ClassCell,
  StyleCell,
  TextCell,
  applyUiSettings,
  el,
  formatClock,
  formatMetres,
  injectUiStyles,
  svg,
} from './styles';

// ---------------------------------------------------------------------------
// Wind
// ---------------------------------------------------------------------------

/**
 * What the wind instrument needs. The player is compensating for this wind, so
 * the number on screen and the number the solver integrates MUST be the same
 * number — a HUD that lies about the wind is worse than no wind readout.
 *
 * The ballistics workstream owns the gust envelope, and there is no wind port
 * on GameContext (see the contract gaps in the handover). Rather than duplicate
 * the envelope and hope it stays in step, the provider is INJECTED: main.ts
 * passes `describeWind` from weapon/ballistics.ts through HudOptions.wind and
 * the two are then the same function by construction. The default below is a
 * faithful stand-in derived from the WIND constants so the HUD is correct on
 * its own, and is only used when nothing is injected.
 */
export interface HudWind {
  /** m/s. */
  speed: number;
  /** 0..1 position in the gust envelope. */
  gust: number;
  /** Compass bearing the wind blows TOWARD, degrees [0,360). */
  toBearingDeg: number;
  /** Compass bearing the wind blows FROM — what a shooter calls. */
  fromBearingDeg: number;
  /** Cardinal for `fromBearingDeg`. */
  fromCardinal: string;
}

export type HudWindProvider = (elapsed: number, out: HudWind) => HudWind;

/** Phase/weights chosen so the two gust terms never align at t = 0. */
const GUST_PHASE = 1.37;
const GUST_W1 = 0.65;
const GUST_W2 = 0.35;

/** 0..1 gust envelope, deterministic in the fixed-clock elapsed time. */
export function defaultWindEnvelope(elapsed: number): number {
  const a = Math.sin((Math.PI * 2 * elapsed) / WIND.gustPeriod);
  const b = Math.sin((Math.PI * 2 * elapsed) / WIND.gustPeriod2 + GUST_PHASE);
  return clamp01(0.5 + 0.5 * (GUST_W1 * a + GUST_W2 * b));
}

/** Allocation-free default wind provider. */
export const defaultWindProvider: HudWindProvider = (elapsed, out) => {
  const gust = defaultWindEnvelope(elapsed);
  out.gust = gust;
  out.speed = WIND.baseSpeed + WIND.gustAmplitude * gust;
  const to = yawToBearing(WIND.baseDirection);
  out.toBearingDeg = to;
  out.fromBearingDeg = (to + 180) % 360;
  out.fromCardinal = bearingToCardinal(out.fromBearingDeg);
  return out;
};

// ---------------------------------------------------------------------------
// Tuning — presentation only. Nothing here affects the simulation.
// ---------------------------------------------------------------------------

/** Aim point above a combatant's feet for the marker, metres. Matches recon. */
const MARKER_TORSO_HEIGHT = 1.12;
/** Simultaneous contact markers the HUD will draw. Recon caps marks at 6. */
const MARKER_POOL = 8;
/** Screen inset an off-screen marker is pinned to, px at scale 1. */
const MARKER_EDGE_INSET = 46;
/** Range at which a marker has faded to its floor opacity. */
const MARKER_FADE_END = 950;
const MARKER_MIN_OPACITY = 0.34;

/** Directional damage arcs alive at once. */
const DAMAGE_ARC_POOL = 6;
const DAMAGE_ARC_SECONDS = 1.7;

/** Body-hit tick and headshot tick lifetimes. */
const HIT_TICK_SECONDS = 0.24;
const HIT_TICK_HEAD_SECONDS = 0.36;

/** Health fraction below which the heartbeat cue is triggered. */
const HEARTBEAT_THRESHOLD = 0.32;

/** Radio lines waiting behind the current one. */
const RADIO_QUEUE_MAX = 4;

/** Performance readout refresh, seconds. */
const PERF_INTERVAL = 0.25;

const ALERT_NAMES: Record<AlertState, string> = {
  [AlertState.Calm]: 'CALM',
  [AlertState.Uneasy]: 'UNEASY',
  [AlertState.Alerted]: 'ALERTED',
  [AlertState.Searching]: 'SEARCHING',
  [AlertState.Engaged]: 'ENGAGED',
};

// Module-scope scratch. Nothing in the per-frame path allocates.
const _world = new THREE.Vector3();
const _ndc = new THREE.Vector3();
const _view = new THREE.Vector3();

interface RadioLine {
  speaker: string;
  text: string;
  duration: number;
  priority: number;
}

interface DamageArc {
  readonly node: HTMLElement;
  readonly opacity: StyleCell;
  angleDeg: number;
  life: number;
  severity: number;
}

interface MarkerSlot {
  readonly node: HTMLElement;
  readonly arrow: SVGElement;
  readonly dist: TextCell;
  readonly hvt: ClassCell;
  readonly off: ClassCell;
  lastTransform: string;
  lastArrow: string;
  lastOpacity: number;
  used: boolean;
}

interface ObjectiveRow {
  readonly node: HTMLElement;
  readonly text: TextCell;
  readonly bar: HTMLElement;
  readonly fill: HTMLElement;
  status: ObjectiveStatus;
  progress: number;
}

export interface HudOptions {
  /** Where the HUD mounts. Defaults to document.body. */
  readonly root?: HTMLElement;
  /**
   * Wind readout source. Pass `describeWind` from weapon/ballistics.ts so the
   * displayed wind and the integrated wind are the same function.
   */
  readonly wind?: HudWindProvider;
}

// ---------------------------------------------------------------------------
// Hud
// ---------------------------------------------------------------------------

export class Hud implements IHud, System {
  readonly name = 'hud';

  private readonly ctx: GameContext;
  private readonly windOf: HudWindProvider;
  private readonly wind: HudWind = {
    speed: 0,
    gust: 0,
    toBearingDeg: 0,
    fromBearingDeg: 0,
    fromCardinal: 'N',
  };

  readonly root: HTMLElement;

  // -- visibility ------------------------------------------------------------
  private wanted = true;
  private allowed = true;
  private readonly rootHidden: ClassCell;

  // -- viewport --------------------------------------------------------------
  private viewW = 1;
  private viewH = 1;

  // -- ammunition ------------------------------------------------------------
  private readonly ammoNode: HTMLElement;
  private readonly ammoLow: ClassCell;
  private readonly markStrip: HTMLElement;
  private markNodes: HTMLElement[] = [];
  private markOn: boolean[] = [];
  private builtCapacity = 0;
  private readonly chamberNode: HTMLElement;
  private readonly chamberOn: ClassCell;
  private readonly chamberEmpty: ClassCell;
  private readonly reserveText: TextCell;
  private readonly tagSuppressed: ClassCell;
  private readonly tagReload: ClassCell;

  // -- stance / condition ----------------------------------------------------
  private readonly stanceOn: Record<Stance, ClassCell>;
  private readonly healthWrap: ClassCell;
  private readonly healthFill: HTMLElement;
  private readonly staminaWrap: ClassCell;
  private readonly staminaFill: HTMLElement;
  private healthScale = 1;
  private staminaScale = 1;

  // -- breath ----------------------------------------------------------------
  private readonly breathNode: HTMLElement;
  private readonly breathOn: ClassCell;
  private readonly breathLow: ClassCell;
  private readonly breathExhausted: ClassCell;
  private readonly breathFill: SVGElement;
  private breathShown = -1;

  // -- optics ----------------------------------------------------------------
  private readonly opticsNode: HTMLElement;
  private readonly opticsOn: ClassCell;
  private readonly magText: TextCell;
  private readonly zeroText: TextCell;
  private readonly rangeText: TextCell;
  private readonly rangeCell: HTMLElement;
  private readonly rangeMuted: ClassCell;

  // -- wind ------------------------------------------------------------------
  private readonly windNeedle: SVGElement;
  private readonly windSpeed: TextCell;
  private readonly windFrom: TextCell;
  private windNeedleDeg = 9999;

  // -- objectives ------------------------------------------------------------
  private readonly objList: HTMLElement;
  private readonly objRows = new Map<string, ObjectiveRow>();
  private objSignature = '';

  // -- alert -----------------------------------------------------------------
  private readonly alertNode: HTMLElement;
  private readonly alertOn: ClassCell;
  private readonly alertHot: ClassCell;
  private readonly alertName: TextCell;
  private readonly alertPipOn: ClassCell[] = [];
  private readonly alertFill: HTMLElement;
  private alertFillScale = -1;

  // -- HVT escape ------------------------------------------------------------
  private readonly escapeNode: HTMLElement;
  private readonly escapeOn: ClassCell;
  private readonly escapeCritical: ClassCell;
  private readonly escapeClock: TextCell;
  private readonly escapeFill: HTMLElement;
  private escapeFillScale = -1;

  // -- contacts --------------------------------------------------------------
  private readonly markerLayer: HTMLElement;
  private readonly markers: MarkerSlot[] = [];

  // -- damage ----------------------------------------------------------------
  private readonly vignette: HTMLElement;
  private readonly vignetteOpacity: StyleCell;
  private readonly flash: HTMLElement;
  private readonly flashOpacity: StyleCell;
  private flashValue = 0;
  private readonly damageArcs: DamageArc[] = [];
  private damagePulse = 0;
  private heartbeatArmed = true;

  // -- hit confirmation ------------------------------------------------------
  private readonly hitNode: HTMLElement;
  private readonly hitHead: ClassCell;
  private hitLife = 0;
  private hitDuration = HIT_TICK_SECONDS;
  private hitOpacityWritten = -1;

  // -- radio -----------------------------------------------------------------
  private readonly radioNode: HTMLElement;
  private readonly radioOn: ClassCell;
  private readonly radioWho: TextCell;
  private readonly radioSaid: TextCell;
  private radioQueue: RadioLine[] = [];
  private radioCurrent: RadioLine | null = null;
  private radioRemaining = 0;

  // -- performance -----------------------------------------------------------
  private readonly perfNode: HTMLElement;
  private readonly perfOn: ClassCell;
  private readonly perfText: TextCell;
  private perfAccum = 0;

  private readonly unsubscribes: (() => void)[] = [];
  private disposed = false;

  constructor(ctx: GameContext, options: HudOptions = {}) {
    this.ctx = ctx;
    this.windOf = options.wind ?? defaultWindProvider;

    injectUiStyles();
    applyUiSettings(ctx.settings);

    const mount = options.root ?? document.body;
    this.root = el('div', 'll-layer ll-hud');
    this.root.setAttribute('aria-hidden', 'true');
    this.rootHidden = new ClassCell(this.root, 'is-hidden');

    // -- damage layers (behind everything else) ------------------------------
    this.vignette = el('div', 'll-vignette');
    this.vignetteOpacity = new StyleCell(this.vignette, 'opacity', 0.01);
    this.flash = el('div', 'll-flash');
    this.flashOpacity = new StyleCell(this.flash, 'opacity', 0.01);
    const dmgLayer = el('div', 'll-dmg-layer');
    this.root.append(this.vignette, this.flash, dmgLayer);

    for (let i = 0; i < DAMAGE_ARC_POOL; i++) {
      const node = el('div', 'll-dmg');
      const s = svg('svg', { viewBox: '0 0 200 200' });
      s.appendChild(svg('path', { d: 'M 67.03 18.41 A 88 88 0 0 1 132.97 18.41' }));
      node.appendChild(s);
      dmgLayer.appendChild(node);
      this.damageArcs.push({
        node,
        opacity: new StyleCell(node, 'opacity', 0.01),
        angleDeg: 0,
        life: 0,
        severity: 0,
      });
    }

    // -- crosshair furniture --------------------------------------------------
    const centre = el('div', 'll-centre');
    this.breathNode = el('div', 'll-breath');
    const breathSvg = svg('svg', { viewBox: '0 0 190 190' });
    const track = svg('path', {
      class: 'track',
      d: 'M 55.15 142.49 A 62 62 0 0 0 134.85 142.49',
      pathLength: 100,
    });
    this.breathFill = svg('path', {
      class: 'fill',
      d: 'M 55.15 142.49 A 62 62 0 0 0 134.85 142.49',
      pathLength: 100,
      'stroke-dasharray': 100,
      'stroke-dashoffset': 0,
    });
    breathSvg.append(track, this.breathFill);
    this.breathNode.appendChild(breathSvg);
    this.breathOn = new ClassCell(this.breathNode, 'is-on');
    this.breathLow = new ClassCell(this.breathNode, 'is-low');
    this.breathExhausted = new ClassCell(this.breathNode, 'is-exhausted');

    this.hitNode = el('div', 'll-hit');
    const hitSvg = svg('svg', { viewBox: '0 0 190 190' });
    const ticks: readonly (readonly [number, number, number, number])[] = [
      [104.19, 104.19, 109.14, 109.14],
      [85.81, 104.19, 80.86, 109.14],
      [104.19, 85.81, 109.14, 80.86],
      [85.81, 85.81, 80.86, 80.86],
    ];
    for (const [x1, y1, x2, y2] of ticks) hitSvg.appendChild(svg('line', { x1, y1, x2, y2 }));
    this.hitNode.appendChild(hitSvg);
    this.hitHead = new ClassCell(this.hitNode, 'is-head');

    centre.append(this.breathNode, this.hitNode);
    this.root.appendChild(centre);

    // -- contact markers ------------------------------------------------------
    this.markerLayer = el('div', 'll-markers');
    this.root.appendChild(this.markerLayer);
    for (let i = 0; i < MARKER_POOL; i++) this.markers.push(this.buildMarker());

    // -- objectives -----------------------------------------------------------
    const objWrap = el('div', 'll-objectives');
    const objHead = el('div', 'head');
    objHead.append(el('span', 'll-label', 'Objectives'));
    this.objList = el('div', 'body');
    objWrap.append(objHead, this.objList);
    this.root.appendChild(objWrap);

    // -- alert ----------------------------------------------------------------
    this.alertNode = el('div', 'll-alert');
    this.alertOn = new ClassCell(this.alertNode, 'is-on');
    this.alertHot = new ClassCell(this.alertNode, 'is-hot');
    const alertRow = el('div', 'row');
    const alertLabel = el('span', 'll-label', 'Compound');
    const alertNameNode = el('span', 'name', 'CALM');
    this.alertName = new TextCell(alertNameNode);
    alertRow.append(alertLabel, alertNameNode);
    const pipRow = el('div', 'pips');
    for (let i = 0; i < 4; i++) {
      const pip = el('i');
      pipRow.appendChild(pip);
      this.alertPipOn.push(new ClassCell(pip, 'on'));
    }
    const alertMeter = el('div', 'meter');
    this.alertFill = el('b');
    alertMeter.appendChild(this.alertFill);
    this.alertNode.append(alertRow, pipRow, alertMeter);
    this.root.appendChild(this.alertNode);

    // -- HVT escape -----------------------------------------------------------
    this.escapeNode = el('div', 'll-escape');
    this.escapeOn = new ClassCell(this.escapeNode, 'is-on');
    this.escapeCritical = new ClassCell(this.escapeNode, 'is-critical');
    const escCap = el('div', 'll-label cap', 'Target departing');
    const escClock = el('div', 'clock', '00:00');
    this.escapeClock = new TextCell(escClock);
    const escMeter = el('div', 'meter');
    this.escapeFill = el('b');
    escMeter.appendChild(this.escapeFill);
    this.escapeNode.append(escCap, escClock, escMeter);
    this.root.appendChild(this.escapeNode);

    // -- wind -----------------------------------------------------------------
    const windWrap = el('div', 'll-wind');
    const rose = svg('svg', { viewBox: '0 0 40 40' });
    rose.appendChild(svg('circle', { class: 'ring', cx: 20, cy: 20, r: 15 }));
    rose.appendChild(svg('line', { class: 'pip', x1: 20, y1: 2, x2: 20, y2: 5.5 }));
    rose.appendChild(svg('line', { class: 'pip', x1: 38, y1: 20, x2: 35.5, y2: 20 }));
    rose.appendChild(svg('line', { class: 'pip', x1: 20, y1: 38, x2: 20, y2: 35.5 }));
    rose.appendChild(svg('line', { class: 'pip', x1: 2, y1: 20, x2: 4.5, y2: 20 }));
    this.windNeedle = svg('g', { class: 'needle' });
    this.windNeedle.appendChild(svg('path', { d: 'M20 6.4 L23.4 15.6 L20 13.2 L16.6 15.6 Z' }));
    rose.appendChild(this.windNeedle);
    const windRead = el('div', 'read');
    const windTop = el('div', 'top');
    const windSpeedNode = el('span', 'll-num', '0.0');
    this.windSpeed = new TextCell(windSpeedNode);
    windTop.append(windSpeedNode, el('span', 'll-unit', 'm/s'));
    const windFromNode = el('div', 'll-label', 'FROM —');
    this.windFrom = new TextCell(windFromNode);
    windRead.append(windTop, windFromNode);
    windWrap.append(rose, windRead);
    this.root.appendChild(windWrap);

    // -- optics ---------------------------------------------------------------
    this.opticsNode = el('div', 'll-optics');
    this.opticsOn = new ClassCell(this.opticsNode, 'is-on');
    const magCell = el('div', 'cell');
    const magNode = el('span', 'll-num', '8×');
    this.magText = new TextCell(magNode);
    magCell.append(magNode, el('span', 'll-label', 'Magnification'));
    const zeroCell = el('div', 'cell');
    const zeroNode = el('span', 'll-num', '200');
    this.zeroText = new TextCell(zeroNode);
    zeroCell.append(zeroNode, el('span', 'll-label', 'Zero · m'));
    this.rangeCell = el('div', 'cell');
    const rangeNode = el('span', 'll-num', '—');
    this.rangeText = new TextCell(rangeNode);
    this.rangeCell.append(rangeNode, el('span', 'll-label', 'Range · m'));
    this.rangeMuted = new ClassCell(this.rangeCell, 'is-muted');
    this.opticsNode.append(magCell, zeroCell, this.rangeCell);
    this.root.appendChild(this.opticsNode);

    // -- stance / condition ---------------------------------------------------
    const stanceWrap = el('div', 'll-stance');
    const stanceSvg = svg('svg', { viewBox: '0 0 30 30' });
    stanceSvg.appendChild(svg('line', { class: 'ground', x1: 4, y1: 26, x2: 26, y2: 26 }));
    const standRect = svg('rect', { x: 13, y: 6, width: 4, height: 19 });
    const crouchRect = svg('rect', { x: 11, y: 13, width: 8, height: 12 });
    const proneRect = svg('rect', { x: 5, y: 21, width: 20, height: 4 });
    stanceSvg.append(standRect, crouchRect, proneRect);
    this.stanceOn = {
      [Stance.Stand]: new ClassCell(standRect, 'is-on'),
      [Stance.Crouch]: new ClassCell(crouchRect, 'is-on'),
      [Stance.Prone]: new ClassCell(proneRect, 'is-on'),
    };
    const cond = el('div', 'cond');
    const hpWrap = el('div', 'hp');
    this.healthFill = el('b');
    hpWrap.appendChild(this.healthFill);
    this.healthWrap = new ClassCell(hpWrap, 'is-on');
    const stamWrap = el('div', 'stam');
    this.staminaFill = el('b');
    stamWrap.appendChild(this.staminaFill);
    this.staminaWrap = new ClassCell(stamWrap, 'is-on');
    cond.append(hpWrap, stamWrap);
    stanceWrap.append(stanceSvg, cond);
    this.root.appendChild(stanceWrap);

    // -- ammunition -----------------------------------------------------------
    this.ammoNode = el('div', 'll-ammo');
    this.ammoLow = new ClassCell(this.ammoNode, 'is-low');
    const ammoRow = el('div', 'row');
    this.markStrip = el('div', 'marks');
    this.chamberNode = el('div', 'chamber');
    this.chamberOn = new ClassCell(this.chamberNode, 'on');
    this.chamberEmpty = new ClassCell(this.chamberNode, 'empty');
    ammoRow.append(this.markStrip, el('div', 'sep'), this.chamberNode);
    const ammoFoot = el('div', 'foot');
    const reserveNode = el('span', 'll-num', '0');
    this.reserveText = new TextCell(reserveNode);
    ammoFoot.append(el('span', 'll-label', 'Reserve'), reserveNode);
    const tags = el('div', 'tags');
    const supTag = el('div', 'll-label tag', 'Suppressed');
    const reloadTag = el('div', 'll-label tag', 'Reloading');
    this.tagSuppressed = new ClassCell(supTag, 'is-on');
    this.tagReload = new ClassCell(reloadTag, 'is-on');
    tags.append(reloadTag, supTag);
    this.ammoNode.append(tags, ammoRow, ammoFoot);
    this.root.appendChild(this.ammoNode);
    this.buildMagazineMarks(RIFLE.magazineCapacity);

    // -- radio ----------------------------------------------------------------
    this.radioNode = el('div', 'll-radio');
    this.radioOn = new ClassCell(this.radioNode, 'is-on');
    const whoNode = el('span', 'who', '');
    const saidNode = el('span', 'said', '');
    this.radioWho = new TextCell(whoNode);
    this.radioSaid = new TextCell(saidNode);
    this.radioNode.append(whoNode, saidNode);
    this.root.appendChild(this.radioNode);

    // -- performance ----------------------------------------------------------
    this.perfNode = el('div', 'll-perf');
    this.perfOn = new ClassCell(this.perfNode, 'is-on');
    this.perfText = new TextCell(this.perfNode);
    this.root.appendChild(this.perfNode);

    mount.appendChild(this.root);
    this.measure();
    window.addEventListener('resize', this.onResize);

    this.subscribe();
    this.applyVisibility();
  }

  // -------------------------------------------------------------------------
  // Ports, loosened. Boot assigns these in dependency order, so a HUD built
  // early may legitimately see an unassigned port for a frame or two.
  // -------------------------------------------------------------------------

  private get player(): IPlayer | undefined {
    return this.ctx.player;
  }
  private get weapon(): IWeapon | undefined {
    return this.ctx.weapon;
  }
  private get recon(): IRecon | undefined {
    return this.ctx.recon;
  }
  private get enemies(): IEnemies | undefined {
    return this.ctx.enemies;
  }
  private get mission(): IMission | undefined {
    return this.ctx.mission;
  }

  // -------------------------------------------------------------------------
  // IHud
  // -------------------------------------------------------------------------

  setVisible(visible: boolean): void {
    this.wanted = visible;
    this.applyVisibility();
  }

  reset(): void {
    this.radioQueue.length = 0;
    this.radioCurrent = null;
    this.radioRemaining = 0;
    this.radioOn.set(false);
    this.radioWho.set('');
    this.radioSaid.set('');

    for (const arc of this.damageArcs) {
      arc.life = 0;
      arc.severity = 0;
      arc.opacity.set(0);
    }
    this.damagePulse = 0;
    this.flashValue = 0;
    this.flashOpacity.set(0);
    this.vignetteOpacity.set(0);
    this.heartbeatArmed = true;

    this.hitLife = 0;
    this.hitOpacityWritten = -1;
    this.hitNode.style.opacity = '0';
    this.hitHead.set(false);

    this.objRows.clear();
    this.objList.replaceChildren();
    this.objSignature = '';

    for (const slot of this.markers) this.releaseMarker(slot);

    this.alertOn.set(false);
    this.escapeOn.set(false);
    this.alertFillScale = -1;
    this.escapeFillScale = -1;
    this.breathShown = -1;
    this.windNeedleDeg = 9999;
    this.healthScale = 1;
    this.staminaScale = 1;
  }

  /**
   * Presentation only. `dt` is the real frame delta in seconds; every timer and
   * every smoothing term below is a function of it, so the HUD behaves the same
   * at any refresh rate.
   */
  frameUpdate(dt: number): void {
    if (this.disposed) return;

    // Timers keep running while hidden so nothing is stuck on when it returns.
    this.tickRadio(dt);
    this.tickDamage(dt);
    this.tickHit(dt);

    if (!this.visible) return;

    this.updateAmmunition();
    this.updateStance(dt);
    this.updateBreath();
    this.updateOptics();
    this.updateWind();
    this.updateObjectives();
    this.updateAlert();
    this.updateEscape();
    this.updateMarkers();
    this.updatePerf(dt);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('resize', this.onResize);
    for (const off of this.unsubscribes) off();
    this.unsubscribes.length = 0;
    this.root.remove();
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  private subscribe(): void {
    const bus = this.ctx.bus;

    this.unsubscribes.push(
      bus.on('settings.changed', () => {
        applyUiSettings(this.ctx.settings);
        this.perfOn.set(this.ctx.settings.showFps === true);
      }),

      bus.on('mission.stateChanged', ({ to }) => {
        this.allowed = to === MissionState.Active;
        this.applyVisibility();
      }),

      bus.on('ui.pauseToggled', ({ paused }) => {
        this.allowed = paused
          ? false
          : this.mission
            ? this.mission.state === MissionState.Active
            : true;
        this.applyVisibility();
      }),

      bus.on('mission.restart', () => this.reset()),

      // -- damage ------------------------------------------------------------
      bus.on('player.damaged', (payload) => {
        const severity = clamp01(payload.amount / 45);
        this.spawnDamageArc(payload.fromDirection, severity);
        this.damagePulse = Math.min(1, this.damagePulse + 0.35 + severity * 0.5);
        const motion = this.ctx.settings.reducedMotion ? 0.28 : 0.72;
        this.flashValue = Math.max(this.flashValue, severity * motion);
        const fraction = clamp01(payload.remaining / PLAYER.maxHealth);
        if (fraction <= HEARTBEAT_THRESHOLD && this.heartbeatArmed) {
          this.heartbeatArmed = false;
          this.ctx.audio?.play('player.heartbeat', 1);
        }
      }),

      bus.on('player.healthRegenerating', ({ remaining }) => {
        if (clamp01(remaining / PLAYER.maxHealth) > HEARTBEAT_THRESHOLD + 0.12) {
          this.heartbeatArmed = true;
        }
      }),

      // -- hit confirmation --------------------------------------------------
      bus.on('enemy.hit', ({ zone }) => {
        const head = zone === HitZone.Head || zone === HitZone.Neck;
        this.hitDuration = head ? HIT_TICK_HEAD_SECONDS : HIT_TICK_SECONDS;
        this.hitLife = this.hitDuration;
        this.hitHead.set(head);
      }),

      // -- objectives --------------------------------------------------------
      bus.on('mission.objectiveChanged', ({ id }) => {
        const row = this.objRows.get(id);
        if (!row) return;
        row.node.classList.remove('is-flash');
        // Force a reflow so the animation restarts on a repeated change.
        void row.node.offsetWidth;
        row.node.classList.add('is-flash');
      }),

      // -- radio -------------------------------------------------------------
      bus.on('mission.radio', (line) => this.pushRadio(line)),
    );

    this.perfOn.set(this.ctx.settings.showFps === true);
  }

  private readonly onResize = (): void => {
    this.measure();
  };

  private measure(): void {
    this.viewW = this.root.clientWidth || window.innerWidth || 1;
    this.viewH = this.root.clientHeight || window.innerHeight || 1;
  }

  private get visible(): boolean {
    return this.wanted && this.allowed;
  }

  private applyVisibility(): void {
    this.rootHidden.set(!this.visible);
  }

  // -------------------------------------------------------------------------
  // Ammunition — discrete marks, not a number.
  //
  // Reading "four marks" is a glance; reading "4" is a read. The chambered
  // round is shown apart from the magazine because a bolt gun's chamber is a
  // separate fact: five in the magazine and one up the spout is six shots.
  // -------------------------------------------------------------------------

  private buildMagazineMarks(capacity: number): void {
    this.markStrip.replaceChildren();
    this.markNodes = [];
    this.markOn = [];
    for (let i = 0; i < capacity; i++) {
      const node = el('i');
      this.markStrip.appendChild(node);
      this.markNodes.push(node);
      this.markOn.push(false);
    }
    this.builtCapacity = capacity;
  }

  private updateAmmunition(): void {
    const weapon = this.weapon;
    if (!weapon) return;
    const snap = weapon.snapshot;

    if (snap.magazineCapacity !== this.builtCapacity && snap.magazineCapacity > 0) {
      this.buildMagazineMarks(snap.magazineCapacity);
    }

    const rounds = snap.roundsInMagazine;
    for (let i = 0; i < this.markNodes.length; i++) {
      const on = i < rounds;
      if (on !== this.markOn[i]) {
        this.markOn[i] = on;
        this.markNodes[i].classList.toggle('on', on);
      }
    }

    this.ammoLow.set(rounds + (snap.chambered ? 1 : 0) <= 2);
    this.chamberOn.set(snap.chambered);
    this.chamberEmpty.set(!snap.chambered);
    this.reserveText.set(String(snap.roundsInReserve));
    this.tagSuppressed.set(snap.suppressed);
    this.tagReload.set(
      snap.state === WeaponState.ReloadTactical || snap.state === WeaponState.ReloadEmpty,
    );
  }

  // -------------------------------------------------------------------------
  // Stance and condition
  // -------------------------------------------------------------------------

  private updateStance(dt: number): void {
    const player = this.player;
    if (!player) return;

    const stance = player.stance;
    this.stanceOn[Stance.Stand].set(stance === Stance.Stand);
    this.stanceOn[Stance.Crouch].set(stance === Stance.Crouch);
    this.stanceOn[Stance.Prone].set(stance === Stance.Prone);

    const health = clamp01(player.health / PLAYER.maxHealth);
    this.healthScale = damp(this.healthScale, health, 0.09, dt);
    this.healthWrap.set(health < 0.999);
    this.writeScaleX(this.healthFill, this.healthScale);

    const stamina = clamp01(player.stamina);
    this.staminaScale = damp(this.staminaScale, stamina, 0.07, dt);
    this.staminaWrap.set(stamina < 0.995);
    this.writeScaleX(this.staminaFill, this.staminaScale);
  }

  private writeScaleX(node: HTMLElement, value: number): void {
    node.style.transform = `scaleX(${value.toFixed(3)})`;
  }

  // -------------------------------------------------------------------------
  // Breath — a thin arc under the crosshair, draining while held.
  // -------------------------------------------------------------------------

  private updateBreath(): void {
    const weapon = this.weapon;
    if (!weapon) return;
    const snap = weapon.snapshot;

    const scoped = snap.adsProgress > 0.02;
    this.breathOn.set(scoped);
    if (!scoped) return;

    const breath = clamp01(snap.breath);
    // Quantise to the pixel the arc can actually express before formatting.
    const quantised = Math.round(breath * 200) / 200;
    if (quantised !== this.breathShown) {
      this.breathShown = quantised;
      this.breathFill.setAttribute('stroke-dashoffset', (100 - quantised * 100).toFixed(1));
    }
    this.breathLow.set(breath < 0.34 && !snap.breathExhausted);
    this.breathExhausted.set(snap.breathExhausted === true);
  }

  // -------------------------------------------------------------------------
  // Optics — magnification, zero and range, only while an optic is up.
  // -------------------------------------------------------------------------

  private updateOptics(): void {
    const weapon = this.weapon;
    const recon = this.recon;
    const scoped = (weapon?.snapshot.adsProgress ?? 0) > 0.5;
    const binos = recon?.binocularsActive === true;
    const up = scoped || binos;
    this.opticsOn.set(up);
    if (!up) return;

    if (weapon) {
      const snap = weapon.snapshot;
      this.magText.set(`${snap.magnification}×`);
      this.zeroText.set(String(Math.round(snap.zeroDistance)));
    }

    const range = recon?.rangeToCrosshair ?? null;
    if (range === null) {
      this.rangeMuted.set(true);
      this.rangeText.set('—');
    } else {
      this.rangeMuted.set(false);
      this.rangeText.set(formatMetres(range));
    }
  }

  // -------------------------------------------------------------------------
  // Wind — a tick rotating relative to the player's facing, plus a speed.
  //
  // The needle points where the wind is GOING, because that is the direction
  // the round will be pushed and therefore the direction the player holds
  // against. The label reads FROM, because that is how a shooter calls it.
  // -------------------------------------------------------------------------

  private updateWind(): void {
    const w = this.windOf(this.ctx.clock.elapsed, this.wind);
    const player = this.player;
    const playerBearing = player ? yawToBearing(player.yaw) : 0;
    let relative = w.toBearingDeg - playerBearing;
    relative = ((relative % 360) + 360) % 360;

    const quantised = Math.round(relative);
    if (quantised !== this.windNeedleDeg) {
      this.windNeedleDeg = quantised;
      this.windNeedle.setAttribute('transform', `rotate(${quantised} 20 20)`);
    }
    this.windSpeed.set(w.speed.toFixed(1));
    this.windFrom.set(`From ${w.fromCardinal}`);
  }

  // -------------------------------------------------------------------------
  // Objectives
  // -------------------------------------------------------------------------

  private updateObjectives(): void {
    const mission = this.mission;
    if (!mission) return;
    const list = mission.objectives;

    // Rebuild only when the SET changes; statuses are patched in place.
    let signature = '';
    for (const objective of list) signature += `${objective.id}|`;
    if (signature !== this.objSignature) {
      this.objSignature = signature;
      this.objRows.clear();
      this.objList.replaceChildren();
      for (const objective of list) {
        const node = el('div', 'll-obj');
        const mk = el('i', 'mk');
        const tx = el('div', 'tx', objective.label);
        const bar = el('div', 'bar');
        const fill = el('b');
        bar.appendChild(fill);
        node.append(mk, tx, bar);
        this.objList.appendChild(node);
        this.objRows.set(objective.id, {
          node,
          text: new TextCell(tx),
          bar,
          fill,
          status: ObjectiveStatus.Locked,
          progress: -1,
        });
      }
    }

    for (const objective of list) {
      const row = this.objRows.get(objective.id);
      if (!row) continue;
      row.text.set(objective.label);
      if (row.status !== objective.status) {
        row.node.classList.remove(
          'is-locked',
          'is-active',
          'is-complete',
          'is-failed',
        );
        row.node.classList.add(`is-${objective.status}`);
        row.status = objective.status;
      }
      const progress = objective.progress;
      if (progress === undefined) {
        if (row.progress !== -1) {
          row.progress = -1;
          row.node.classList.remove('has-bar');
        }
      } else {
        const quantised = Math.round(clamp01(progress) * 100) / 100;
        if (quantised !== row.progress) {
          if (row.progress === -1) row.node.classList.add('has-bar');
          row.progress = quantised;
          row.fill.style.width = `${(quantised * 100).toFixed(0)}%`;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Compound alert. Shown ONLY above Calm — the moment the compound stops
  // being calm is exactly the moment the player needs to be told.
  // -------------------------------------------------------------------------

  private updateAlert(): void {
    const enemies = this.enemies;
    if (!enemies) {
      this.alertOn.set(false);
      return;
    }
    const state = enemies.alertState;
    const on = state > AlertState.Calm;
    this.alertOn.set(on);
    if (!on) return;

    this.alertName.set(ALERT_NAMES[state] ?? 'UNEASY');
    this.alertHot.set(state >= AlertState.Searching);
    for (let i = 0; i < this.alertPipOn.length; i++) {
      this.alertPipOn[i].set(i < state);
    }

    const pressure = clamp01(enemies.alertPressure);
    const quantised = Math.round(pressure * 100) / 100;
    if (quantised !== this.alertFillScale) {
      this.alertFillScale = quantised;
      this.alertFill.style.width = `${(quantised * 100).toFixed(0)}%`;
    }
  }

  // -------------------------------------------------------------------------
  // HVT escape countdown
  // -------------------------------------------------------------------------

  private updateEscape(): void {
    const enemies = this.enemies;
    const remaining = enemies?.hvtEscapeRemaining ?? null;
    const on = remaining !== null && remaining > 0;
    this.escapeOn.set(on);
    if (!on || remaining === null) return;

    this.escapeClock.set(formatClock(remaining));
    this.escapeCritical.set(remaining <= 6);
    const fraction = clamp01(remaining / Math.max(1e-3, HVT.escapeSeconds));
    const quantised = Math.round(fraction * 100) / 100;
    if (quantised !== this.escapeFillScale) {
      this.escapeFillScale = quantised;
      this.escapeFill.style.width = `${(quantised * 100).toFixed(0)}%`;
    }
  }

  // -------------------------------------------------------------------------
  // Marked contacts
  // -------------------------------------------------------------------------

  private buildMarker(): MarkerSlot {
    const node = el('div', 'll-mark');
    node.style.display = 'none';
    const glyph = svg('svg', { class: 'glyph', viewBox: '0 0 16 16' });
    glyph.appendChild(svg('path', { d: 'M8 1.4 L14.6 8 L8 14.6 L1.4 8 Z' }));
    glyph.appendChild(svg('circle', { class: 'core', cx: 8, cy: 8, r: 2.2 }));
    const arrow = svg('svg', { class: 'arrow', viewBox: '0 0 16 16' });
    arrow.appendChild(svg('path', { d: 'M8 1 L13 11 L8 8.4 L3 11 Z' }));
    const dist = el('span', 'dist', '');
    node.append(arrow, glyph, dist);
    this.markerLayer.appendChild(node);
    return {
      node,
      arrow,
      dist: new TextCell(dist),
      hvt: new ClassCell(node, 'is-hvt'),
      off: new ClassCell(node, 'is-off'),
      lastTransform: '',
      lastArrow: '',
      lastOpacity: -1,
      used: false,
    };
  }

  private releaseMarker(slot: MarkerSlot): void {
    if (!slot.used) return;
    slot.used = false;
    slot.node.style.display = 'none';
  }

  private updateMarkers(): void {
    const recon = this.recon;
    const enemies = this.enemies;
    const player = this.player;
    if (!recon || !enemies || !player) {
      for (const slot of this.markers) this.releaseMarker(slot);
      return;
    }

    const ids = recon.markedIds;
    const camera = player.camera;
    if (ids.length > 0) camera.updateMatrixWorld();

    const scale = this.ctx.settings.hudScale || 1;
    const inset = MARKER_EDGE_INSET * scale;
    const halfW = this.viewW * 0.5;
    const halfH = this.viewH * 0.5;
    const limitX = Math.max(8, halfW - inset);
    const limitY = Math.max(8, halfH - inset);

    let used = 0;
    for (let i = 0; i < ids.length && used < this.markers.length; i++) {
      const snapshot: EnemySnapshot | undefined = enemies.byId(ids[i]);
      if (!snapshot || !snapshot.alive) continue;

      _world.copy(snapshot.position);
      _world.y += MARKER_TORSO_HEIGHT;

      _view.copy(_world).applyMatrix4(camera.matrixWorldInverse);
      const behind = _view.z > -0.08;

      _ndc.copy(_world).project(camera);
      let nx = _ndc.x;
      let ny = _ndc.y;
      if (behind) {
        nx = -nx;
        ny = -ny;
      }

      let dx = nx * halfW;
      let dy = -ny * halfH;
      const offscreen = behind || Math.abs(dx) > limitX || Math.abs(dy) > limitY;
      if (offscreen) {
        const length = Math.hypot(dx, dy);
        const ux = length > 1e-4 ? dx / length : 0;
        const uy = length > 1e-4 ? dy / length : 1;
        const t = Math.min(
          limitX / Math.max(1e-4, Math.abs(ux)),
          limitY / Math.max(1e-4, Math.abs(uy)),
        );
        dx = ux * t;
        dy = uy * t;
      }

      const slot = this.markers[used++];
      if (!slot.used) {
        slot.used = true;
        slot.node.style.display = '';
      }

      const x = Math.round(halfW + dx);
      const y = Math.round(halfH + dy);
      const transform = `translate(${x}px,${y}px) translate(-50%,-50%)`;
      if (transform !== slot.lastTransform) {
        slot.lastTransform = transform;
        slot.node.style.transform = transform;
      }

      const distance = player.eye.distanceTo(_world);
      slot.dist.set(formatMetres(distance));

      const opacity =
        Math.round(remap(distance, 120, MARKER_FADE_END, 1, MARKER_MIN_OPACITY) * 20) / 20;
      const clamped = Math.max(MARKER_MIN_OPACITY, Math.min(1, opacity));
      if (clamped !== slot.lastOpacity) {
        slot.lastOpacity = clamped;
        slot.node.style.opacity = clamped.toFixed(2);
      }

      slot.hvt.set(snapshot.isHVT && snapshot.identified);
      slot.off.set(offscreen);
      if (offscreen) {
        const deg = Math.round((Math.atan2(dy, dx) * 180) / Math.PI) + 90;
        const rotation = `rotate(${deg}deg)`;
        if (rotation !== slot.lastArrow) {
          slot.lastArrow = rotation;
          slot.arrow.style.transform = rotation;
        }
      }
    }

    for (let i = used; i < this.markers.length; i++) this.releaseMarker(this.markers[i]);
  }

  // -------------------------------------------------------------------------
  // Damage: vignette, directional arcs, impact flash
  // -------------------------------------------------------------------------

  private spawnDamageArc(fromDirection: THREE.Vector3, severity: number): void {
    const player = this.player;
    if (!player) return;

    // Bearing of the source relative to where the player is looking. 0 is
    // straight ahead, which is where the arc sits with no rotation.
    const sourceBearing = yawToBearing(Math.atan2(-fromDirection.x, -fromDirection.z));
    const playerBearing = yawToBearing(player.yaw);
    let relative = sourceBearing - playerBearing;
    relative = ((relative % 360) + 360) % 360;

    // Recycle the oldest slot if all are busy.
    let target = this.damageArcs[0];
    for (const arc of this.damageArcs) {
      if (arc.life <= 0) {
        target = arc;
        break;
      }
      if (arc.life < target.life) target = arc;
    }
    target.angleDeg = relative;
    target.life = DAMAGE_ARC_SECONDS;
    target.severity = Math.max(0.35, severity);
    target.node.style.transform = `rotate(${relative.toFixed(1)}deg)`;
  }

  private tickDamage(dt: number): void {
    for (const arc of this.damageArcs) {
      if (arc.life <= 0) continue;
      arc.life = Math.max(0, arc.life - dt);
      const t = arc.life / DAMAGE_ARC_SECONDS;
      // Fast in, slow out — the arc must register before it is understood.
      const alpha = t > 0.88 ? (1 - t) / 0.12 : t / 0.88;
      arc.opacity.set(clamp01(alpha) * arc.severity);
    }

    // The vignette tracks missing health, with a short pulse on top of each hit
    // so a graze still reads even at full health.
    this.damagePulse = damp(this.damagePulse, 0, 0.22, dt);
    const player = this.player;
    const missing = player ? 1 - clamp01(player.health / PLAYER.maxHealth) : 0;
    const motion = this.ctx.settings.reducedMotion ? 0.55 : 1;
    const value = clamp01(missing * 0.9 + this.damagePulse * 0.5) * motion;
    this.vignetteOpacity.set(value);

    if (this.flashValue > 0.001) {
      this.flashValue = damp(this.flashValue, 0, 0.045, dt);
      if (this.flashValue < 0.004) this.flashValue = 0;
      this.flashOpacity.set(this.flashValue);
    }
  }

  // -------------------------------------------------------------------------
  // Hit confirmation. Four short ticks, a quarter of a second, and that is all.
  // -------------------------------------------------------------------------

  private tickHit(dt: number): void {
    if (this.hitLife <= 0) {
      if (this.hitOpacityWritten !== 0) {
        this.hitOpacityWritten = 0;
        this.hitNode.style.opacity = '0';
      }
      return;
    }
    this.hitLife = Math.max(0, this.hitLife - dt);
    const t = this.hitLife / this.hitDuration;
    const opacity = Math.round(t * t * 20) / 20;
    if (opacity !== this.hitOpacityWritten) {
      this.hitOpacityWritten = opacity;
      this.hitNode.style.opacity = opacity.toFixed(2);
      this.hitNode.style.transform = `scale(${(1.16 - 0.16 * t).toFixed(3)})`;
    }
  }

  // -------------------------------------------------------------------------
  // Radio subtitles. One line at a time, queued by priority; a higher priority
  // line interrupts a lower one rather than waiting politely behind it.
  // -------------------------------------------------------------------------

  private pushRadio(line: RadioLine): void {
    const entry: RadioLine = {
      speaker: line.speaker,
      text: line.text,
      duration: Math.max(0.6, line.duration),
      priority: line.priority,
    };

    if (!this.radioCurrent || entry.priority > this.radioCurrent.priority) {
      if (this.radioCurrent && this.radioRemaining > 0.4) {
        this.enqueueRadio(this.radioCurrent, this.radioRemaining);
      }
      this.showRadio(entry);
      return;
    }
    this.enqueueRadio(entry, entry.duration);
  }

  private enqueueRadio(line: RadioLine, duration: number): void {
    const queued: RadioLine = { ...line, duration };
    let index = this.radioQueue.length;
    while (index > 0 && this.radioQueue[index - 1].priority < queued.priority) index--;
    this.radioQueue.splice(index, 0, queued);
    if (this.radioQueue.length > RADIO_QUEUE_MAX) this.radioQueue.length = RADIO_QUEUE_MAX;
  }

  private showRadio(line: RadioLine): void {
    this.radioCurrent = line;
    this.radioRemaining = line.duration;
    this.radioWho.set(line.speaker);
    this.radioSaid.set(line.text);
    this.radioOn.set(true);
  }

  private tickRadio(dt: number): void {
    if (!this.radioCurrent) return;
    this.radioRemaining -= dt;
    if (this.radioRemaining > 0) return;
    const next = this.radioQueue.shift();
    if (next) {
      this.showRadio(next);
      return;
    }
    this.radioCurrent = null;
    this.radioRemaining = 0;
    this.radioOn.set(false);
  }

  // -------------------------------------------------------------------------
  // Performance readout
  // -------------------------------------------------------------------------

  private updatePerf(dt: number): void {
    if (!this.ctx.settings.showFps) return;
    this.perfAccum += dt;
    if (this.perfAccum < PERF_INTERVAL) return;
    this.perfAccum = 0;

    const perf = this.ctx.perf;
    const info = this.ctx.renderer?.renderer.info;
    const calls = info ? info.render.calls : 0;
    const triangles = info ? info.render.triangles : 0;
    this.perfText.set(
      `${perf.fps.toFixed(0)} fps   ${perf.averageMs.toFixed(2)} ms   p99 ${perf
        .percentileMs(0.99)
        .toFixed(1)}\n` +
        `${calls} draws   ${(triangles / 1000).toFixed(0)}k tris`,
    );
  }
}
