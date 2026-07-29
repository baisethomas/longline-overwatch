/**
 * ============================================================================
 * THE SHELL — title, briefing, pause, settings, controls, outcome
 * ============================================================================
 *
 * Everything outside the mission itself. Composed, quiet, confident: the same
 * instrument language as the HUD, given room to breathe.
 *
 * Three principles:
 *
 *  1. NOTHING IS HARD-CODED THAT IS ALREADY DATA. The briefing schematic is
 *     drawn from core/layout.ts, so it can never disagree with the world the
 *     player is about to be dropped into. The controls reference is generated
 *     from player/input.ts BINDINGS, so rebinding a key in one place changes
 *     the screen. The graphics preset description is generated from the QUALITY
 *     table, so it describes what the preset actually does.
 *
 *  2. EVERY SETTING APPLIES LIVE. There is no Apply button and no restart
 *     prompt. ctx.updateSettings() persists and broadcasts; the systems that
 *     care are already listening.
 *
 *  3. THE STATS ARE HONEST. Shots fired counts every round that left the
 *     barrel, including the ones that missed. The longest confirmed shot is a
 *     confirmed kill, not a hit. "Detected" is true if the compound ever knew
 *     you were there, and no amount of subsequent quiet takes it back.
 */
import type { GameContext } from '../core/context';
import type { IMission } from '../core/ports';
import {
  AlertState,
  FailureCause,
  HitZone,
  MissionState,
  ObjectiveStatus,
  QualityPreset,
  type System,
  type UserSettings,
} from '../core/types';
import { ATMOSPHERE, QUALITY, WIND } from '../core/constants';
import {
  COMMS_MAST,
  COMPOUND,
  EXTRACTION,
  FIRING_POSITIONS,
  GATES,
  HVT,
  MISSION,
  PLAYER_START,
  POINTS_OF_INTEREST,
  STRUCTURES,
} from '../core/layout';
import { bearingToCardinal, deg, yawToBearing } from '../core/units';
import { BINDINGS, BINDING_GROUPS, bindingsInGroup, type ActionBinding } from '../player/input';
import {
  applyUiSettings,
  el,
  formatClock,
  injectUiStyles,
  svg,
} from './styles';

// ---------------------------------------------------------------------------
// Mission statistics
// ---------------------------------------------------------------------------

export interface MissionStats {
  /** Rounds that left the barrel, hit or miss. */
  shotsFired: number;
  /** Rounds that struck a combatant. */
  hits: number;
  /** Hits to the head or neck. */
  headshots: number;
  /** Longest range, in metres, at which the player confirmed a kill. */
  longestConfirmedShot: number;
  /** Combatants neutralised by the player. */
  neutralised: number;
  /** Seconds from mission start to the outcome. */
  elapsedSeconds: number;
  /** Highest compound alert state reached. */
  highestAlert: AlertState;
  /** True if the compound ever knew where the player was. */
  everDetected: boolean;
  /** True once the HVT was positively identified. */
  hvtIdentified: boolean;
}

const emptyStats = (): MissionStats => ({
  shotsFired: 0,
  hits: 0,
  headshots: 0,
  longestConfirmedShot: 0,
  neutralised: 0,
  elapsedSeconds: 0,
  highestAlert: AlertState.Calm,
  everDetected: false,
  hvtIdentified: false,
});

/**
 * Watches the bus and keeps an honest tally. Owns no gameplay state and makes
 * no decisions; it can be constructed at boot and never touched again.
 */
export class MissionStatsTracker {
  /**
   * `#private`, not `private`: TypeScript erases the latter, so these stayed
   * enumerable own properties at runtime. A debug dump of this tracker printed
   * the live tally and the subscription list as though they were part of the
   * debrief, and the context back-reference made the whole object circular and
   * impossible to serialise at all.
   */
  readonly #ctx: GameContext;
  readonly #value: MissionStats = emptyStats();
  private startedAt = 0;
  private endedAt = -1;
  readonly #unsubscribes: (() => void)[] = [];

  constructor(ctx: GameContext) {
    this.#ctx = ctx;
    const bus = ctx.bus;
    this.#unsubscribes.push(
      bus.on('shot.fired', ({ fromPlayer }) => {
        if (fromPlayer) this.#value.shotsFired++;
      }),
      bus.on('enemy.hit', ({ zone }) => {
        this.#value.hits++;
        if (zone === HitZone.Head || zone === HitZone.Neck) this.#value.headshots++;
      }),
      bus.on('enemy.killed', ({ byPlayer, range }) => {
        if (!byPlayer) return;
        this.#value.neutralised++;
        if (range > this.#value.longestConfirmedShot) this.#value.longestConfirmedShot = range;
      }),
      bus.on('alert.changed', ({ to }) => {
        if (to > this.#value.highestAlert) this.#value.highestAlert = to;
        if (to >= AlertState.Alerted) this.#value.everDetected = true;
      }),
      bus.on('enemy.spottedPlayer', () => {
        this.#value.everDetected = true;
      }),
      bus.on('hvt.identified', () => {
        this.#value.hvtIdentified = true;
      }),
      bus.on('mission.restart', () => this.reset()),
      bus.on('mission.stateChanged', ({ to }) => {
        if (to === MissionState.Active && this.endedAt >= 0) {
          // A fresh run after an outcome screen.
          this.reset();
        }
        if (to === MissionState.Active && this.startedAt === 0) {
          this.startedAt = ctx.clock.elapsed;
        }
        if (to === MissionState.Success || to === MissionState.Failure) {
          this.endedAt = ctx.clock.elapsed;
        }
      }),
    );
  }

  /** A live snapshot. The elapsed time is resolved at read time. */
  get stats(): MissionStats {
    const mission: IMission | undefined = this.#ctx.mission;
    const end = this.endedAt >= 0 ? this.endedAt : this.#ctx.clock.elapsed;
    this.#value.elapsedSeconds =
      mission && this.endedAt < 0
        ? mission.elapsedSeconds
        : Math.max(0, end - this.startedAt);
    return this.#value;
  }

  reset(): void {
    Object.assign(this.#value, emptyStats());
    this.startedAt = this.#ctx.clock.elapsed;
    this.endedAt = -1;
  }

  dispose(): void {
    for (const off of this.#unsubscribes) off();
    this.#unsubscribes.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Copy. Original throughout — nothing here alludes to any existing product.
// ---------------------------------------------------------------------------

const PREMISE =
  'A disused microwave relay on the western pan has quietly gone back into ' +
  'service. You have the ridge, the light, and about half an hour of it.';

const EPIGRAPH_LINES: readonly string[] = [
  'The station was built to be forgotten and it was, twice.',
  'Someone has swept the yard. Someone has run a cable to the mast.',
  'Someone is expecting a visitor.',
];

const BRIEF_PARAGRAPHS: readonly [string, string][] = [
  [
    'Situation',
    'Relay station on the western pan, decommissioned nine years, reoccupied ' +
      'without notice. Overhead puts eight armed men on site working a settled ' +
      'routine: two on the perimeter, one in each corner tower that is still ' +
      'standing, one in the vehicle shelter, one on the admin door. They are ' +
      'not expecting to be looked at.',
  ],
  [
    'The visitor',
    'A coordinator arrives on an irregular circuit and does not stay long. He ' +
      'does not carry a rifle and he does not stand where the guards stand. He ' +
      'works out of the admin block on the west side and comes out to the map ' +
      'table under the courtyard canopy — that is your window, and it is the ' +
      'only one you are promised.',
  ],
  [
    'Mission',
    'Occupy the ridge to the south-east. Observe until you have positively ' +
      'identified the coordinator through optics — nobody is engaged on a ' +
      'guess, and a wrong body ends the circuit for good. Neutralise him. ' +
      'Withdraw east and down into the wadi.',
  ],
  [
    'Execution notes',
    'The sun is west-south-west and low; it is in their eyes and behind your ' +
      'left shoulder. It will also throw your muzzle flash a long way, so ' +
      'consider the overhang at the north end of the ridge. Wind is steady off ' +
      'the pan with a slow gust envelope — read it, do not guess it. If the ' +
      'compound goes loud the coordinator runs for the vehicle shelter, and ' +
      'from the moment he boards you have well under half a minute.',
  ],
];

const QUALITY_ORDER: readonly QualityPreset[] = [
  QualityPreset.Low,
  QualityPreset.Medium,
  QualityPreset.High,
  QualityPreset.Ultra,
];

const ALERT_LABELS: Record<AlertState, string> = {
  [AlertState.Calm]: 'Calm',
  [AlertState.Uneasy]: 'Uneasy',
  [AlertState.Alerted]: 'Alerted',
  [AlertState.Searching]: 'Searching',
  [AlertState.Engaged]: 'Engaged',
};

type PanelName =
  | 'title'
  | 'briefing'
  | 'pause'
  | 'settings'
  | 'controls'
  | 'success'
  | 'failure';

export interface MenusOptions {
  readonly root?: HTMLElement;
  /** Called when the player commits to the mission from the briefing. */
  readonly onStart?: () => void;
  /** Called for both "restart" and a restart from an outcome screen. */
  readonly onRestart?: () => void;
  /** Called when the player quits to the title screen. */
  readonly onQuit?: () => void;
  /** Shared tracker. One is constructed if none is supplied. */
  readonly stats?: MissionStatsTracker;
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

export class Menus implements System {
  readonly name = 'menus';

  readonly root: HTMLElement;
  readonly tracker: MissionStatsTracker;

  private readonly ctx: GameContext;
  private readonly options: MenusOptions;

  private panel: PanelName | null = null;
  /** Where BACK returns to from settings/controls. */
  private returnTo: PanelName = 'title';
  private failureCause: FailureCause = FailureCause.Aborted;
  private readonly unsubscribes: (() => void)[] = [];
  private disposed = false;

  constructor(ctx: GameContext, options: MenusOptions = {}) {
    this.ctx = ctx;
    this.options = options;

    injectUiStyles();
    applyUiSettings(ctx.settings);

    this.tracker = options.stats ?? new MissionStatsTracker(ctx);

    this.root = el('div', 'll-layer ll-menu is-hidden');
    (options.root ?? document.body).appendChild(this.root);

    window.addEventListener('keydown', this.onKeyDown, true);
    document.addEventListener('fullscreenchange', this.onFullscreenChange);

    const bus = ctx.bus;
    this.unsubscribes.push(
      bus.on('settings.changed', () => applyUiSettings(this.ctx.settings)),
      bus.on('ui.pauseToggled', ({ paused }) => {
        if (paused) {
          if (this.panel === null) this.showPause();
        } else if (this.panel === 'pause') {
          this.close();
        }
      }),
      bus.on('player.killed', ({ cause }) => {
        this.failureCause = cause;
      }),
      bus.on('hvt.escaped', () => {
        this.failureCause = FailureCause.TargetEscaped;
      }),
      bus.on('mission.stateChanged', ({ to }) => {
        if (to === MissionState.Success) this.showSuccess();
        else if (to === MissionState.Failure) this.showFailure(this.failureCause);
        else if (to === MissionState.Active) this.close();
        else if (to === MissionState.Briefing) this.showBriefing();
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  /** True while any panel is on screen. The integrator gates pause input on it. */
  get isOpen(): boolean {
    return this.panel !== null;
  }

  get currentPanel(): PanelName | null {
    return this.panel;
  }

  showTitle(): void {
    this.open('title', this.buildTitle(), false);
  }

  showBriefing(): void {
    this.open('briefing', this.buildBriefing(), false);
  }

  showPause(): void {
    this.open('pause', this.buildPause(), true);
  }

  showSettings(returnTo: PanelName = this.panel ?? 'title'): void {
    this.returnTo = returnTo === 'settings' || returnTo === 'controls' ? 'title' : returnTo;
    this.open('settings', this.buildSettings(), this.returnTo === 'pause');
  }

  showControls(returnTo: PanelName = this.panel ?? 'title'): void {
    this.returnTo = returnTo === 'settings' || returnTo === 'controls' ? 'title' : returnTo;
    this.open('controls', this.buildControls(), this.returnTo === 'pause');
  }

  showSuccess(): void {
    this.ctx.audio?.play('ui.missionSuccess');
    this.open('success', this.buildOutcome(true), false);
  }

  showFailure(cause: FailureCause): void {
    this.failureCause = cause;
    this.ctx.audio?.play('ui.missionFailure');
    this.open('failure', this.buildOutcome(false), false);
  }

  /** Removes every panel and hands the screen back to the mission. */
  close(): void {
    if (this.panel === null) return;
    this.panel = null;
    this.root.classList.add('is-hidden');
    this.root.replaceChildren();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDown, true);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    for (const off of this.unsubscribes) off();
    this.unsubscribes.length = 0;
    if (!this.options.stats) this.tracker.dispose();
    this.root.remove();
  }

  // -------------------------------------------------------------------------
  // Panel plumbing
  // -------------------------------------------------------------------------

  private open(name: PanelName, sheet: HTMLElement, overlay: boolean): void {
    this.panel = name;
    this.root.classList.remove('is-hidden');
    this.root.classList.toggle('is-overlay', overlay);
    this.root.replaceChildren(sheet);
    // Menus never run under pointer lock; releasing it here means every route
    // into a panel behaves the same, including ones the mission opened.
    if (document.pointerLockElement) document.exitPointerLock();
    const first = this.root.querySelector<HTMLElement>('.ll-btn:not([disabled])');
    first?.focus();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.panel === null) return;
    if (event.code === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.ctx.audio?.play('ui.back');
      if (this.panel === 'settings' || this.panel === 'controls') {
        this.showPanel(this.returnTo);
      } else if (this.panel === 'pause') {
        this.resume();
      }
      return;
    }
    if (event.code === 'ArrowDown' || event.code === 'ArrowUp') {
      const group = (event.target as HTMLElement | null)?.closest('.ll-actions');
      if (!group) return;
      const items = Array.from(group.querySelectorAll<HTMLElement>('.ll-btn:not([disabled])'));
      const index = items.indexOf(event.target as HTMLElement);
      if (index < 0) return;
      event.preventDefault();
      const next = event.code === 'ArrowDown' ? index + 1 : index - 1;
      items[(next + items.length) % items.length].focus();
    }
  };

  private showPanel(name: PanelName): void {
    switch (name) {
      case 'title':
        this.showTitle();
        break;
      case 'briefing':
        this.showBriefing();
        break;
      case 'pause':
        this.showPause();
        break;
      case 'settings':
        this.showSettings('title');
        break;
      case 'controls':
        this.showControls('title');
        break;
      case 'success':
        this.showSuccess();
        break;
      case 'failure':
        this.showFailure(this.failureCause);
        break;
    }
  }

  private readonly onFullscreenChange = (): void => {
    if (this.panel === 'settings') this.showSettings(this.returnTo);
  };

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  private begin(): void {
    this.ctx.audio?.play('ui.select');
    void this.ctx.audio?.unlock().catch(() => undefined);
    this.tracker.reset();
    this.close();
    if (this.options.onStart) this.options.onStart();
    else this.ctx.mission?.start();
    this.grabPointer();
  }

  private resume(): void {
    this.close();
    this.ctx.bus.emit('ui.pauseToggled', { paused: false });
    this.ctx.mission?.setPaused(false);
    this.grabPointer();
  }

  private restart(): void {
    this.ctx.audio?.play('ui.select');
    this.tracker.reset();
    this.close();
    if (this.options.onRestart) this.options.onRestart();
    else {
      this.ctx.bus.emit('mission.restart', {});
      this.ctx.mission?.restart();
    }
    this.ctx.bus.emit('ui.pauseToggled', { paused: false });
    this.grabPointer();
  }

  private quit(): void {
    this.ctx.audio?.play('ui.back');
    if (this.options.onQuit) this.options.onQuit();
    else {
      this.ctx.mission?.setPaused(true);
      this.ctx.bus.emit('mission.restart', {});
    }
    this.showTitle();
  }

  private grabPointer(): void {
    const canvas = this.ctx.renderer?.renderer.domElement;
    if (!canvas) return;
    const result: unknown = canvas.requestPointerLock();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------
  // Building blocks
  // -------------------------------------------------------------------------

  private button(
    label: string,
    onClick: () => void,
    opts: { hint?: string; primary?: boolean; disabled?: boolean } = {},
  ): HTMLButtonElement {
    const node = el('button', `ll-btn${opts.primary ? ' is-primary' : ''}`);
    node.type = 'button';
    node.append(el('span', 'lbl', label));
    if (opts.hint) node.append(el('span', 'kbd', opts.hint));
    if (opts.disabled) node.disabled = true;
    node.addEventListener('click', () => {
      this.ctx.audio?.play('ui.select');
      onClick();
    });
    node.addEventListener('mouseenter', () => this.ctx.audio?.play('ui.hover', 0.5));
    return node;
  }

  private mast(title: string, subtitle: string, right?: HTMLElement): HTMLElement {
    const mast = el('div', 'll-mast');
    const lockup = el('div', 'lockup');
    const h1 = el('h1', 'll-title');
    h1.append(
      document.createTextNode(title),
      el('span', 'sep', '·'),
      document.createTextNode(MISSION.subtitle),
    );
    lockup.append(h1, el('div', 'll-label ll-subtitle', subtitle));
    mast.append(lockup);
    if (right) mast.append(right);
    return mast;
  }

  private stamp(label: string, value: string): HTMLElement {
    const wrap = el('div');
    wrap.append(el('div', 'll-label', label), el('div', 'll-num', value));
    return wrap;
  }

  // -------------------------------------------------------------------------
  // Title
  // -------------------------------------------------------------------------

  private buildTitle(): HTMLElement {
    const sheet = el('div', 'll-sheet');

    const desig = el('div', 'll-desig');
    desig.append(
      el('div', 'll-label', 'Operator'),
      el('div', 'll-num', MISSION.playerCallsign),
      el('div', 'll-label', 'Handler'),
      el('div', 'll-num', MISSION.handlerCallsign),
    );
    sheet.append(this.mast(MISSION.name, 'Tactical overwatch · vertical slice', desig));
    sheet.append(el('p', 'll-premise', PREMISE));

    const cols = el('div', 'll-cols');
    const actions = el('div', 'll-actions');
    actions.append(
      this.button('Start mission', () => this.showBriefing(), { primary: true, hint: 'Enter' }),
      this.button('Settings', () => this.showSettings('title')),
      this.button('Controls', () => this.showControls('title')),
    );

    const conditions = el('div');
    conditions.append(el('h2', 'll-h2', 'Conditions on station'));
    const rows = el('div', 'll-set');
    const sunBearing = Math.round(yawToBearing(ATMOSPHERE.sunAzimuth));
    rows.append(
      this.readRow('Light', `${deg(ATMOSPHERE.sunElevation).toFixed(1)}° above horizon`),
      this.readRow('Sun bearing', `${sunBearing}° · ${bearingToCardinal(sunBearing)}`),
      this.readRow(
        'Wind',
        `${WIND.baseSpeed.toFixed(1)}–${(WIND.baseSpeed + WIND.gustAmplitude).toFixed(1)} m/s from ` +
          `${bearingToCardinal((yawToBearing(WIND.baseDirection) + 180) % 360)}`,
      ),
      this.readRow('Nest to courtyard', '≈ 400 m'),
      this.readRow('Rifle', '8.6 × 70 match, five-round magazine, bolt'),
    );
    conditions.append(rows);

    cols.append(actions, conditions);
    sheet.append(cols);

    sheet.addEventListener('keydown', (event) => {
      if (event.code === 'Enter' && event.target === sheet) this.showBriefing();
    });
    return sheet;
  }

  private readRow(name: string, value: string): HTMLElement {
    const row = el('div', 'll-row');
    row.append(el('div', 'name', name), el('div'), el('div', 'val', value));
    return row;
  }

  // -------------------------------------------------------------------------
  // Briefing
  // -------------------------------------------------------------------------

  private buildBriefing(): HTMLElement {
    const sheet = el('div', 'll-sheet');
    sheet.append(this.mast(MISSION.name, 'Mission briefing'));

    const cols = el('div', 'll-cols');

    const left = el('div', 'll-brief');
    const stamps = el('div', 'stamp');
    stamps.append(
      this.stamp('Designation', `${MISSION.name} / ${MISSION.subtitle}`),
      this.stamp('Handler', MISSION.handlerCallsign),
      this.stamp('Target', HVT.callsign),
      this.stamp('Identify within', `${MISSION.identifyMaxRange} m`),
    );
    left.append(stamps);
    for (const [heading, body] of BRIEF_PARAGRAPHS) {
      left.append(el('h2', 'll-h2', heading));
      left.append(el('p', undefined, body));
    }

    const right = el('div');
    right.append(el('h2', 'll-h2', 'Station schematic'));
    right.append(buildSchematic());
    const legend = el('div', 'll-legend');
    legend.append(
      legendItem('key', 'Objective structure'),
      legendItem('nest', 'Firing position'),
      legendItem('', 'Structure'),
    );
    right.append(legend);
    right.append(
      el(
        'p',
        'll-premise',
        'Drawn from the survey. Grid is 50 m. North is up; your ridge is bottom-right.',
      ),
    );

    cols.append(left, right);
    sheet.append(cols);

    const actions = el('div', 'll-btn-row');
    actions.append(
      this.button('Begin', () => this.begin(), { primary: true, hint: 'Enter' }),
      this.button('Controls', () => this.showControls('briefing')),
      this.button('Back', () => this.showTitle(), { hint: 'Esc' }),
    );
    sheet.append(actions);
    return sheet;
  }

  // -------------------------------------------------------------------------
  // Pause
  // -------------------------------------------------------------------------

  private buildPause(): HTMLElement {
    const sheet = el('div', 'll-sheet');
    sheet.append(this.mast(MISSION.name, 'Paused'));

    const cols = el('div', 'll-cols');
    const actions = el('div', 'll-actions');
    actions.append(
      this.button('Resume', () => this.resume(), { primary: true, hint: 'Esc' }),
      this.button('Restart mission', () => this.restart()),
      this.button('Settings', () => this.showSettings('pause')),
      this.button('Controls', () => this.showControls('pause')),
      this.button('Quit to title', () => this.quit()),
    );

    const status = el('div');
    status.append(el('h2', 'll-h2', 'Objectives'));
    const list = el('div', 'll-set');
    const objectives = this.ctx.mission?.objectives ?? [];
    if (objectives.length === 0) {
      list.append(this.readRow('—', 'No objectives assigned'));
    } else {
      for (const objective of objectives) {
        const row = el('div', 'll-row');
        row.append(
          el('div', 'name', objective.label),
          el('div'),
          el('div', 'val', statusWord(objective.status)),
        );
        if (objective.detail) row.append(el('div', 'note', objective.detail));
        list.append(row);
      }
    }
    status.append(list);

    cols.append(actions, status);
    sheet.append(cols);
    return sheet;
  }

  // -------------------------------------------------------------------------
  // Settings — every control writes through ctx.updateSettings()
  // -------------------------------------------------------------------------

  private set<K extends keyof UserSettings>(key: K, value: UserSettings[K]): void {
    const patch = {} as Partial<UserSettings>;
    patch[key] = value;
    this.ctx.updateSettings(patch);
  }

  private buildSettings(): HTMLElement {
    const s = this.ctx.settings;
    const sheet = el('div', 'll-sheet');
    sheet.append(this.mast(MISSION.name, 'Settings'));

    // -- graphics ------------------------------------------------------------
    const graphics = el('div', 'll-set');
    graphics.append(el('h2', 'll-h2', 'Graphics'));

    const presetDescription = el('div', 'note', describeQuality(s.quality));
    graphics.append(
      this.segmentRow(
        'Preset',
        QUALITY_ORDER.map((preset) => [titleCase(preset), preset] as const),
        s.quality,
        (value) => {
          this.set('quality', value);
          presetDescription.textContent = describeQuality(value);
        },
        presetDescription,
      ),
    );

    const fullscreenOn = document.fullscreenElement !== null;
    graphics.append(
      this.segmentRow(
        'Fullscreen',
        [
          ['Off', false],
          ['On', true],
        ] as const,
        fullscreenOn,
        (value) => {
          if (value && !document.fullscreenElement) {
            void document.documentElement.requestFullscreen().catch(() => undefined);
          } else if (!value && document.fullscreenElement) {
            void document.exitFullscreen().catch(() => undefined);
          }
        },
      ),
    );

    graphics.append(
      this.rangeRow('Field of view', s.fieldOfView, 60, 105, 1, (v) => `${v.toFixed(0)}°`, (v) =>
        this.set('fieldOfView', v),
      ),
    );

    // -- aiming --------------------------------------------------------------
    const aiming = el('div', 'll-set');
    aiming.append(el('h2', 'll-h2', 'Aiming'));
    aiming.append(
      this.rangeRow(
        'Mouse sensitivity',
        s.mouseSensitivity * 1000,
        0.4,
        6,
        0.05,
        (v) => v.toFixed(2),
        (v) => this.set('mouseSensitivity', v / 1000),
        'Radians of yaw per unit of raw pointer movement, ×1000.',
      ),
    );
    aiming.append(
      this.rangeRow(
        'Scoped sensitivity',
        s.scopeSensitivityScale,
        0.2,
        1.5,
        0.02,
        (v) => `${v.toFixed(2)}×`,
        (v) => this.set('scopeSensitivityScale', v),
        'Applied on top of the magnification match, so 1.00 is “exactly as slow as the optic”.',
      ),
    );
    aiming.append(
      this.segmentRow(
        'Invert vertical',
        [
          ['Off', false],
          ['On', true],
        ] as const,
        s.invertY,
        (value) => this.set('invertY', value),
      ),
    );
    aiming.append(
      this.segmentRow(
        'Scope',
        [
          ['Hold', true],
          ['Toggle', false],
        ] as const,
        s.holdToAds,
        (value) => this.set('holdToAds', value),
      ),
    );
    aiming.append(
      this.segmentRow(
        'Crouch',
        [
          ['Hold', true],
          ['Toggle', false],
        ] as const,
        s.holdToCrouch,
        (value) => this.set('holdToCrouch', value),
      ),
    );

    // -- audio ---------------------------------------------------------------
    const audio = el('div', 'll-set');
    audio.append(el('h2', 'll-h2', 'Audio'));
    audio.append(
      this.rangeRow('Master', s.masterVolume, 0, 1, 0.01, percent, (v) =>
        this.set('masterVolume', v),
      ),
      this.rangeRow('Effects', s.sfxVolume, 0, 1, 0.01, percent, (v) => this.set('sfxVolume', v)),
      this.rangeRow('Music', s.musicVolume, 0, 1, 0.01, percent, (v) => this.set('musicVolume', v)),
    );

    // -- interface -----------------------------------------------------------
    const iface = el('div', 'll-set');
    iface.append(el('h2', 'll-h2', 'Interface'));
    iface.append(
      this.segmentRow(
        'Frame readout',
        [
          ['Off', false],
          ['On', true],
        ] as const,
        s.showFps,
        (value) => this.set('showFps', value),
        el('div', 'note', 'Frames per second, frame time, 99th percentile, draw calls, triangles.'),
      ),
      this.segmentRow(
        'Reduced motion',
        [
          ['Off', false],
          ['On', true],
        ] as const,
        s.reducedMotion,
        (value) => this.set('reducedMotion', value),
        el('div', 'note', 'Damps screen shake, impact flash and interface animation.'),
      ),
      this.segmentRow(
        'High-contrast HUD',
        [
          ['Off', false],
          ['On', true],
        ] as const,
        s.highContrastHud,
        (value) => this.set('highContrastHud', value),
      ),
      this.rangeRow(
        'HUD scale',
        s.hudScale,
        0.8,
        1.4,
        0.05,
        (v) => `${v.toFixed(2)}×`,
        (v) => this.set('hudScale', v),
      ),
    );

    const cols = el('div', 'll-cols');
    const left = el('div');
    left.append(graphics, aiming);
    const right = el('div');
    right.append(audio, iface);
    cols.append(left, right);
    sheet.append(cols);

    const actions = el('div', 'll-btn-row');
    actions.append(this.button('Back', () => this.showPanel(this.returnTo), { hint: 'Esc' }));
    sheet.append(actions);
    return sheet;
  }

  private rangeRow(
    name: string,
    value: number,
    min: number,
    max: number,
    step: number,
    format: (v: number) => string,
    onInput: (v: number) => void,
    note?: string,
  ): HTMLElement {
    const row = el('div', 'll-row');
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'll-range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.setAttribute('aria-label', name);
    const readout = el('div', 'val', format(value));
    input.addEventListener('input', () => {
      const v = Number(input.value);
      readout.textContent = format(v);
      onInput(v);
    });
    row.append(el('div', 'name', name), input, readout);
    if (note) row.append(el('div', 'note', note));
    return row;
  }

  private segmentRow<T>(
    name: string,
    choices: readonly (readonly [string, T])[],
    value: T,
    onPick: (value: T) => void,
    note?: string | HTMLElement,
  ): HTMLElement {
    const row = el('div', 'll-row');
    const seg = el('div', 'll-seg');
    const buttons: HTMLButtonElement[] = [];
    const readout = el('div', 'val', '');

    const paint = (picked: T): void => {
      for (let i = 0; i < buttons.length; i++) {
        const on = choices[i][1] === picked;
        buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
        if (on) readout.textContent = choices[i][0];
      }
    };

    for (const [label, choice] of choices) {
      const button = el('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        this.ctx.audio?.play('ui.select');
        paint(choice);
        onPick(choice);
      });
      seg.append(button);
      buttons.push(button);
    }
    paint(value);

    row.append(el('div', 'name', name), seg, readout);
    if (note !== undefined) {
      row.append(typeof note === 'string' ? el('div', 'note', note) : note);
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Controls — generated from the binding table, never hand-written
  // -------------------------------------------------------------------------

  private buildControls(): HTMLElement {
    const sheet = el('div', 'll-sheet');
    sheet.append(this.mast(MISSION.name, 'Controls'));

    const grid = el('div', 'll-controls');
    for (const group of BINDING_GROUPS) {
      const column = el('div');
      column.append(el('h2', 'll-h2', group));
      for (const binding of bindingsInGroup(group)) column.append(bindingRow(binding));
      grid.append(column);
    }
    sheet.append(grid);

    sheet.append(
      el(
        'p',
        'll-premise',
        `${BINDINGS.length} bindings. Look with the mouse. There is no jump, and there is ` +
          'no sprint out of a crouch — this rifle rewards being still.',
      ),
    );

    const actions = el('div', 'll-btn-row');
    actions.append(this.button('Back', () => this.showPanel(this.returnTo), { hint: 'Esc' }));
    sheet.append(actions);
    return sheet;
  }

  // -------------------------------------------------------------------------
  // Outcome
  // -------------------------------------------------------------------------

  private buildOutcome(success: boolean): HTMLElement {
    const stats = this.tracker.stats;
    const sheet = el('div', `ll-sheet ll-outcome ${success ? 'is-good' : 'is-bad'}`);

    let verdict: string;
    let line: string;
    if (success) {
      verdict = 'Task complete';
      line =
        'The coordinator is down and you are off the ridge. The station will work out ' +
        'what happened by morning and it will not matter by then.';
    } else if (this.failureCause === FailureCause.TargetEscaped) {
      verdict = 'Target escaped';
      line =
        'The vehicle cleared the service gate with him in it. The circuit will not run ' +
        'through this station again.';
    } else if (this.failureCause === FailureCause.PlayerKilled) {
      verdict = 'Operator down';
      line =
        'They found the position. On a ridge with one way off it, that was always going ' +
        'to be the ending.';
    } else {
      verdict = 'Mission aborted';
      line = 'You came off the ridge with the coordinator still on his feet.';
    }

    sheet.append(this.mast(MISSION.name, success ? 'After action' : 'After action'));
    sheet.append(el('h2', 'verdict', verdict));
    sheet.append(el('p', 'line', line));

    const accuracy =
      stats.shotsFired > 0 ? `${Math.round((stats.hits / stats.shotsFired) * 100)}%` : '—';

    const grid = el('div', 'll-stats');
    grid.append(
      statTile('Time on station', formatClock(stats.elapsedSeconds)),
      statTile('Shots fired', String(stats.shotsFired)),
      statTile('Hits', `${stats.hits}   ${accuracy}`),
      statTile('Head and neck', String(stats.headshots)),
      statTile(
        'Longest confirmed',
        stats.longestConfirmedShot > 0 ? `${Math.round(stats.longestConfirmedShot)} m` : '—',
      ),
      statTile('Neutralised', String(stats.neutralised)),
      statTile('Highest alert', ALERT_LABELS[stats.highestAlert], stats.highestAlert >= AlertState.Alerted),
      statTile('Detected', stats.everDetected ? 'Yes' : 'No', stats.everDetected),
    );
    sheet.append(grid);

    const actions = el('div', 'll-btn-row');
    actions.append(
      this.button('Run it again', () => this.restart(), { primary: true }),
      this.button('Briefing', () => this.showBriefing()),
      this.button('Title', () => this.quit()),
    );
    sheet.append(actions);
    return sheet;
  }
}

// ---------------------------------------------------------------------------
// Pure builders
// ---------------------------------------------------------------------------

function statTile(label: string, value: string, warn = false): HTMLElement {
  const tile = el('div', `ll-stat${warn ? ' is-warn' : ''}`);
  tile.append(el('div', 'll-label', label), el('div', 'v', value));
  return tile;
}

function legendItem(kind: string, label: string): HTMLElement {
  const item = el('span');
  item.append(el('i', kind), el('span', 'll-label', label));
  return item;
}

function bindingRow(binding: ActionBinding): HTMLElement {
  const row = el('div', 'll-bind');
  row.append(el('div', 'what', binding.label));
  const keys = el('div', 'keys');
  binding.keys.forEach((key, index) => {
    if (index > 0) keys.append(el('span', 'or', '/'));
    keys.append(el('span', 'key', key));
  });
  if (binding.hold) keys.append(el('span', 'hold', 'hold'));
  row.append(keys);
  if (binding.note) row.append(el('div', 'why', binding.note));
  return row;
}

function statusWord(status: ObjectiveStatus): string {
  switch (status) {
    case ObjectiveStatus.Active:
      return 'In progress';
    case ObjectiveStatus.Complete:
      return 'Complete';
    case ObjectiveStatus.Failed:
      return 'Failed';
    case ObjectiveStatus.Locked:
      return 'Pending';
  }
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/**
 * The preset description is generated from the QUALITY table rather than
 * written out, so it cannot describe a preset that no longer exists.
 */
function describeQuality(preset: QualityPreset): string {
  const q = QUALITY[preset];
  const on: string[] = [];
  if (q.softShadows) on.push('soft shadows');
  if (q.ssao) on.push(`ambient occlusion (${q.ssaoSamples} samples)`);
  if (q.bloom) on.push('bloom');
  if (q.heatHaze) on.push('heat shimmer');
  if (q.antialias) on.push('antialiasing');
  const extras = on.length > 0 ? on.join(', ') : 'no post-processing';
  return (
    `${q.shadowCascades} shadow cascade${q.shadowCascades === 1 ? '' : 's'} at ` +
    `${q.shadowMapSize} px out to ${q.shadowDistance} m · ${extras} · ` +
    `${q.dustParticles} dust motes · detail out to ${q.detailDistance} m · ` +
    `${q.terrainSegments}² terrain · render scale ${q.pixelRatio}× · up to ${q.maxDecals} decals.`
  );
}

// ---------------------------------------------------------------------------
// Briefing schematic — drawn entirely from core/layout.ts
// ---------------------------------------------------------------------------

const SCHEMATIC = {
  minX: -160,
  minZ: -140,
  width: 640,
  height: 620,
  grid: 50,
} as const;

/** Structures the brief calls out by name. */
const KEY_STRUCTURES: Record<string, string> = {
  admin: 'ADMIN',
  canopy: 'MAP TABLE',
  motorpool: 'VEHICLES',
};

export function buildSchematic(): SVGElement {
  const root = svg('svg', {
    class: 'll-schematic',
    viewBox: `${SCHEMATIC.minX} ${SCHEMATIC.minZ} ${SCHEMATIC.width} ${SCHEMATIC.height}`,
    role: 'img',
    'aria-label': 'Plan of the relay station, the overwatch ridge and the extraction point',
  });

  // -- grid -------------------------------------------------------------------
  const grid = svg('g', { class: 'grid' });
  const x0 = Math.ceil(SCHEMATIC.minX / SCHEMATIC.grid) * SCHEMATIC.grid;
  const z0 = Math.ceil(SCHEMATIC.minZ / SCHEMATIC.grid) * SCHEMATIC.grid;
  for (let x = x0; x < SCHEMATIC.minX + SCHEMATIC.width; x += SCHEMATIC.grid) {
    grid.append(
      svg('line', { x1: x, y1: SCHEMATIC.minZ, x2: x, y2: SCHEMATIC.minZ + SCHEMATIC.height }),
    );
  }
  for (let z = z0; z < SCHEMATIC.minZ + SCHEMATIC.height; z += SCHEMATIC.grid) {
    grid.append(
      svg('line', { x1: SCHEMATIC.minX, y1: z, x2: SCHEMATIC.minX + SCHEMATIC.width, y2: z }),
    );
  }
  root.append(grid);

  // -- perimeter wall ---------------------------------------------------------
  root.append(
    svg('rect', {
      class: 'wall',
      x: COMPOUND.minX,
      y: COMPOUND.minZ,
      width: COMPOUND.maxX - COMPOUND.minX,
      height: COMPOUND.maxZ - COMPOUND.minZ,
    }),
  );

  // Gates are drawn as a break in the wall plus a tick, which is how a survey
  // would show them and how the player will read them from the ridge.
  const gate = (wall: 'north' | 'south', centre: number, width: number): void => {
    const z = wall === 'north' ? COMPOUND.minZ : COMPOUND.maxZ;
    root.append(
      svg('line', {
        class: 'gate',
        x1: centre - width / 2,
        y1: z,
        x2: centre + width / 2,
        y2: z,
      }),
    );
    const tick = wall === 'north' ? -9 : 9;
    root.append(
      svg('line', { class: 'gate-mark', x1: centre, y1: z, x2: centre, y2: z + tick }),
    );
  };
  gate(GATES.main.wall, GATES.main.centre, GATES.main.width);
  gate(GATES.service.wall, GATES.service.centre, GATES.service.width);

  // -- structures -------------------------------------------------------------
  for (const structure of STRUCTURES) {
    const [px, pz] = structure.position;
    const [sx, , sz] = structure.size;
    if (structure.kind === 'tower') {
      root.append(
        svg('rect', {
          class: 'tower',
          x: px - sx / 2,
          y: pz - sz / 2,
          width: sx,
          height: sz,
        }),
      );
      root.append(
        svg('line', {
          class: 'tower',
          x1: px - sx / 2,
          y1: pz - sz / 2,
          x2: px + sx / 2,
          y2: pz + sz / 2,
        }),
      );
      continue;
    }
    const keyed = KEY_STRUCTURES[structure.id] !== undefined;
    const rect = svg('rect', {
      class: keyed ? 'bldg key' : 'bldg',
      x: px - sx / 2,
      y: pz - sz / 2,
      width: sx,
      height: sz,
    });
    if (structure.yaw !== 0) {
      // Yaw rotates about +Y; on a plan with x east and z south that reads as a
      // clockwise rotation of the footprint.
      rect.setAttribute('transform', `rotate(${(-deg(structure.yaw)).toFixed(2)} ${px} ${pz})`);
    }
    root.append(rect);
    const name = KEY_STRUCTURES[structure.id];
    if (name) {
      const label = svg('text', { class: 'key', x: px, y: pz - sz / 2 - 5 });
      label.textContent = name;
      root.append(label);
    }
  }

  // -- comms mast -------------------------------------------------------------
  const [mx, mz] = COMMS_MAST.position;
  const mastMark = svg('path', {
    class: 'tower',
    d: `M ${mx - 5} ${mz + 4} L ${mx} ${mz - 6} L ${mx + 5} ${mz + 4} Z`,
  });
  root.append(mastMark);
  const mastLabel = svg('text', { x: mx - 6, y: mz + 14 });
  mastLabel.textContent = 'MAST';
  root.append(mastLabel);

  // -- HVT escape route -------------------------------------------------------
  const fleePoints: string[] = [`${HVT.door[0]},${HVT.door[1]}`];
  for (const step of HVT.fleeRoute) fleePoints.push(`${step.at[0]},${step.at[1]}`);
  for (const point of HVT.vehicleRoute) fleePoints.push(`${point[0]},${point[1]}`);
  root.append(svg('polyline', { class: 'flee', points: fleePoints.join(' ') }));

  // -- firing positions -------------------------------------------------------
  for (const position of FIRING_POSITIONS) {
    const [px, , pz] = position.position;
    const primary = px === PLAYER_START[0] && pz === PLAYER_START[2];
    root.append(
      svg('path', {
        class: 'nest',
        d: `M ${px} ${pz - 6} L ${px + 6} ${pz} L ${px} ${pz + 6} L ${px - 6} ${pz} Z`,
      }),
    );
    if (primary) {
      root.append(svg('circle', { class: 'nest-ring', cx: px, cy: pz, r: 13 }));
      const [tx, tz] = POINTS_OF_INTEREST.mapTable;
      root.append(svg('line', { class: 'sight', x1: px, y1: pz, x2: tx, y2: tz }));
    }
    const label = svg('text', { x: px + 10, y: pz + 3 });
    label.textContent = position.name;
    root.append(label);
  }

  // -- extraction -------------------------------------------------------------
  root.append(
    svg('path', {
      class: 'exfil',
      d:
        `M ${PLAYER_START[0]} ${PLAYER_START[2]} ` +
        `Q ${(PLAYER_START[0] + EXTRACTION[0]) / 2 + 40} ${(PLAYER_START[2] + EXTRACTION[2]) / 2} ` +
        `${EXTRACTION[0]} ${EXTRACTION[2]}`,
    }),
  );
  root.append(svg('circle', { class: 'exfil', cx: EXTRACTION[0], cy: EXTRACTION[2], r: 13 }));
  const exfilLabel = svg('text', { x: EXTRACTION[0] - 34, y: EXTRACTION[2] + 30 });
  exfilLabel.textContent = 'EXFIL · WADI';
  root.append(exfilLabel);

  // -- compass rose and scale -------------------------------------------------
  const rose = svg('g', { class: 'rose' });
  const rx = SCHEMATIC.minX + 26;
  const rz = SCHEMATIC.minZ + 44;
  rose.append(svg('line', { x1: rx, y1: rz, x2: rx, y2: rz - 22 }));
  rose.append(svg('line', { x1: rx - 5, y1: rz - 15, x2: rx, y2: rz - 22 }));
  rose.append(svg('line', { x1: rx + 5, y1: rz - 15, x2: rx, y2: rz - 22 }));
  const north = svg('text', { x: rx - 4, y: rz + 12 });
  north.textContent = 'N';
  rose.append(north);
  root.append(rose);

  const sx = SCHEMATIC.minX + 22;
  const sz = SCHEMATIC.minZ + SCHEMATIC.height - 26;
  const scale = svg('g', { class: 'rose' });
  scale.append(svg('line', { x1: sx, y1: sz, x2: sx + 100, y2: sz }));
  scale.append(svg('line', { x1: sx, y1: sz - 4, x2: sx, y2: sz + 4 }));
  scale.append(svg('line', { x1: sx + 100, y1: sz - 4, x2: sx + 100, y2: sz + 4 }));
  const scaleLabel = svg('text', { x: sx + 30, y: sz - 8 });
  scaleLabel.textContent = '100 M';
  scale.append(scaleLabel);
  root.append(scale);

  return root;
}

/** Exposed for the loading screen, which shares the title screen's voice. */
export const EPIGRAPH: readonly string[] = EPIGRAPH_LINES;
