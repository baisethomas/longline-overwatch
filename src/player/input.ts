/**
 * ============================================================================
 * INPUT LAYER
 * ============================================================================
 *
 * Raw browser events are accumulated on the event thread and LATCHED once per
 * fixed step. Nothing in gameplay ever reads a browser event directly, and
 * mouse movement is never applied per-event — that would couple aim rate to
 * mouse polling rate and break frame-rate independence.
 *
 * Lifecycle, per fixed step, driven by the integrator:
 *
 *     input.beginFixedStep();      // latch edges + accumulated deltas
 *     ...every system's fixedUpdate(FIXED_DT)...
 *     input.endFixedStep();        // clear the per-step edges
 *
 * Between those calls every consumer sees an identical, stable snapshot:
 *   held(a)      — the action is down for this step
 *   pressed(a)   — the action went down during this step ("this step" edge)
 *   released(a)  — the action came up during this step
 *
 * Pointer lock is requested on a click on the render target. Losing the lock
 * (Esc, alt-tab, browser UI) pauses the mission rather than leaving the player
 * standing in the open with no way to look around.
 */
import type { GameContext } from '../core/context';
import { MissionState } from '../core/types';

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export enum Action {
  MoveForward = 'move.forward',
  MoveBack = 'move.back',
  MoveLeft = 'move.left',
  MoveRight = 'move.right',
  Sprint = 'move.sprint',

  Crouch = 'stance.crouch',
  Prone = 'stance.prone',
  Stand = 'stance.stand',
  LeanLeft = 'lean.left',
  LeanRight = 'lean.right',

  Fire = 'weapon.fire',
  Ads = 'weapon.ads',
  HoldBreath = 'weapon.holdBreath',
  Reload = 'weapon.reload',
  Suppressor = 'weapon.suppressor',

  ZoomIn = 'optic.zoomIn',
  ZoomOut = 'optic.zoomOut',
  ZeroUp = 'optic.zeroUp',
  ZeroDown = 'optic.zeroDown',
  Binoculars = 'recon.binoculars',
  Mark = 'recon.mark',

  Objectives = 'ui.objectives',
  Pause = 'ui.pause',
}

export type BindingGroup = 'Movement' | 'Stance' | 'Weapon' | 'Optics' | 'Interface';

export interface ActionBinding {
  readonly action: Action;
  /**
   * Physical inputs. Keyboard entries are `KeyboardEvent.code` values; mouse
   * buttons are `Mouse0` (left) .. `Mouse4`; the wheel is `WheelUp`/`WheelDown`.
   */
  readonly codes: readonly string[];
  /** Human-readable key names, in the same order as `codes`. */
  readonly keys: readonly string[];
  /** Short description for the controls screen. */
  readonly label: string;
  readonly group: BindingGroup;
  /** True when the input is meant to be held; false for a discrete press. */
  readonly hold: boolean;
  /** Extra note shown in small type on the controls screen, if any. */
  readonly note?: string;
}

/**
 * The authoritative control scheme. The controls screen renders this directly,
 * so there is exactly one place the bindings are described.
 */
export const BINDINGS: readonly ActionBinding[] = [
  {
    action: Action.MoveForward,
    codes: ['KeyW'],
    keys: ['W'],
    label: 'Move forward',
    group: 'Movement',
    hold: true,
  },
  {
    action: Action.MoveBack,
    codes: ['KeyS'],
    keys: ['S'],
    label: 'Move back',
    group: 'Movement',
    hold: true,
  },
  {
    action: Action.MoveLeft,
    codes: ['KeyA'],
    keys: ['A'],
    label: 'Step left',
    group: 'Movement',
    hold: true,
  },
  {
    action: Action.MoveRight,
    codes: ['KeyD'],
    keys: ['D'],
    label: 'Step right',
    group: 'Movement',
    hold: true,
  },
  {
    action: Action.Sprint,
    codes: ['ShiftLeft', 'ShiftRight'],
    keys: ['Shift'],
    label: 'Sprint',
    group: 'Movement',
    hold: true,
    note: 'Standing only. Costs stamina and spoils your aim afterwards.',
  },
  {
    action: Action.Crouch,
    codes: ['ControlLeft', 'ControlRight', 'KeyC'],
    keys: ['Ctrl', 'C'],
    label: 'Crouch',
    group: 'Stance',
    hold: true,
    note: 'Hold or toggle, per settings.',
  },
  {
    action: Action.Prone,
    codes: ['KeyZ'],
    keys: ['Z'],
    label: 'Go prone',
    group: 'Stance',
    hold: false,
    note: 'Steadiest position. Slow, quiet, hard to see.',
  },
  {
    action: Action.Stand,
    codes: ['Space'],
    keys: ['Space'],
    label: 'Stand up',
    group: 'Stance',
    hold: false,
    note: 'There is no jump.',
  },
  {
    action: Action.LeanLeft,
    codes: ['KeyQ'],
    keys: ['Q'],
    label: 'Lean left',
    group: 'Stance',
    hold: true,
  },
  {
    action: Action.LeanRight,
    codes: ['KeyE'],
    keys: ['E'],
    label: 'Lean right',
    group: 'Stance',
    hold: true,
  },
  {
    action: Action.Fire,
    codes: ['Mouse0'],
    keys: ['Left Mouse'],
    label: 'Fire',
    group: 'Weapon',
    hold: false,
  },
  {
    action: Action.Ads,
    codes: ['Mouse2'],
    keys: ['Right Mouse'],
    label: 'Look through scope',
    group: 'Weapon',
    hold: true,
    note: 'Hold or toggle, per settings.',
  },
  {
    action: Action.HoldBreath,
    codes: ['ShiftLeft', 'ShiftRight'],
    keys: ['Shift'],
    label: 'Hold breath',
    group: 'Weapon',
    hold: true,
    note: 'While scoped.',
  },
  {
    action: Action.Reload,
    codes: ['KeyR'],
    keys: ['R'],
    label: 'Reload',
    group: 'Weapon',
    hold: false,
  },
  {
    action: Action.Suppressor,
    codes: ['KeyN'],
    keys: ['N'],
    label: 'Fit / remove suppressor',
    group: 'Weapon',
    hold: false,
  },
  {
    action: Action.ZoomIn,
    codes: ['WheelUp', 'BracketRight'],
    keys: ['Wheel up', ']'],
    label: 'Increase magnification',
    group: 'Optics',
    hold: false,
  },
  {
    action: Action.ZoomOut,
    codes: ['WheelDown', 'BracketLeft'],
    keys: ['Wheel down', '['],
    label: 'Decrease magnification',
    group: 'Optics',
    hold: false,
  },
  {
    action: Action.ZeroUp,
    codes: ['PageUp', 'Period'],
    keys: ['Page Up', '.'],
    label: 'Dial zero up',
    group: 'Optics',
    hold: false,
  },
  {
    action: Action.ZeroDown,
    codes: ['PageDown', 'Comma'],
    keys: ['Page Down', ','],
    label: 'Dial zero down',
    group: 'Optics',
    hold: false,
  },
  {
    action: Action.Binoculars,
    codes: ['KeyB'],
    keys: ['B'],
    label: 'Binoculars',
    group: 'Optics',
    hold: false,
    note: 'Toggle. Cannot be raised while scoped.',
  },
  {
    action: Action.Mark,
    codes: ['KeyF'],
    keys: ['F'],
    label: 'Range / mark contact',
    group: 'Optics',
    hold: false,
    note: 'Through optics. Marks whoever is under the crosshair.',
  },
  {
    action: Action.Objectives,
    codes: ['Tab'],
    keys: ['Tab'],
    label: 'Objectives',
    group: 'Interface',
    hold: true,
  },
  {
    action: Action.Pause,
    codes: ['Escape'],
    keys: ['Esc'],
    label: 'Pause',
    group: 'Interface',
    hold: false,
  },
];

export const BINDING_GROUPS: readonly BindingGroup[] = [
  'Movement',
  'Stance',
  'Weapon',
  'Optics',
  'Interface',
];

/** Bindings for one group, in declaration order. For the controls screen. */
export const bindingsInGroup = (group: BindingGroup): readonly ActionBinding[] =>
  BINDINGS.filter((b) => b.group === group);

/** Reverse lookup, built once. A physical input may drive several actions. */
const CODE_TO_ACTIONS: ReadonlyMap<string, readonly Action[]> = (() => {
  const map = new Map<string, Action[]>();
  for (const binding of BINDINGS) {
    for (const code of binding.codes) {
      if (code === 'WheelUp' || code === 'WheelDown') continue;
      let list = map.get(code);
      if (!list) {
        list = [];
        map.set(code, list);
      }
      if (!list.includes(binding.action)) list.push(binding.action);
    }
  }
  return map;
})();

/** Actions that keep working when the pointer is unlocked or the game paused. */
const ALWAYS_ALLOWED: ReadonlySet<Action> = new Set([Action.Pause, Action.Objectives]);

/** Keys we swallow so the browser does not act on them mid-mission. */
const SWALLOWED_CODES: ReadonlySet<string> = new Set([
  'Tab',
  'Space',
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'BracketLeft',
  'BracketRight',
  'PageUp',
  'PageDown',
  'Quote',
  'Slash',
]);

/** One wheel notch. Browsers report ~100 px per detent in DOM_DELTA_PIXEL. */
const WHEEL_NOTCH = 100;
/** Hard cap so a flick of a free-spinning wheel cannot dial eight stops. */
const WHEEL_MAX_STEPS = 3;

export interface InputOptions {
  /** Element that receives the pointer lock. Normally the WebGL canvas. */
  readonly target: HTMLElement;
  /**
   * When false the manager does not request pointer lock on click. Useful for
   * the controls screen preview. Defaults to true.
   */
  readonly autoLock?: boolean;
}

// ---------------------------------------------------------------------------
// InputManager
// ---------------------------------------------------------------------------

export class InputManager {
  readonly name = 'input';

  private readonly ctx: GameContext;
  private readonly target: HTMLElement;
  private readonly autoLock: boolean;

  // -- raw accumulators, written from browser events -------------------------
  private readonly heldRaw = new Set<Action>();
  private readonly downQueue = new Set<Action>();
  private readonly upQueue = new Set<Action>();
  private rawMouseX = 0;
  private rawMouseY = 0;
  private rawWheel = 0;

  // -- latched snapshot, read during the fixed step --------------------------
  private readonly heldNow = new Set<Action>();
  private readonly pressedNow = new Set<Action>();
  private readonly releasedNow = new Set<Action>();
  private latched = false;

  /** Yaw delta in radians for this step, sensitivity applied, 1x optics. */
  lookYaw = 0;
  /** Pitch delta in radians for this step, sensitivity and invertY applied. */
  lookPitch = 0;
  /** Raw pointer delta for this step, device pixels. Diagnostics only. */
  rawLookX = 0;
  rawLookY = 0;
  /** Signed wheel notches this step. Positive is "wheel up" / zoom in. */
  wheel = 0;

  // -- resolved hold/toggle states ------------------------------------------
  private adsToggle = false;
  private crouchToggle = false;

  // -- gating ----------------------------------------------------------------
  private paused = false;
  private dead = false;
  /**
   * False until the mission director says otherwise. This used to default to
   * true, which meant gameplay input was live during Loading and Briefing —
   * so when the title screen failed to appear, the player could walk and shoot
   * around a mission that had never started, and nothing looked obviously
   * broken. Gameplay input should be off until there is gameplay.
   */
  private missionActive = false;
  private locked = false;
  private disposed = false;

  private readonly unsubscribes: (() => void)[] = [];

  constructor(ctx: GameContext, options: InputOptions) {
    this.ctx = ctx;
    this.target = options.target;
    this.autoLock = options.autoLock !== false;

    // MOUSE, NOT POINTER, EVENTS — deliberately.
    //
    // `pointerdown` fires only when the pointer transitions from no buttons
    // held to some button held. Press a SECOND button while the first is down
    // and the spec reports it as a `pointermove` with an updated `buttons`
    // bitmask; no `pointerdown` is dispatched at all. Measured in Chrome 150:
    //
    //   right pressed          -> pointerdown button=2 buttons=2
    //   left pressed (right held) -> pointermove button=0 buttons=3   <-- lost
    //   left pressed alone     -> pointerdown button=0 buttons=1
    //
    // ADS is the right button and Fire is the left, so on `pointerdown` the
    // player could never fire while looking through the scope — the core action
    // of the game was unreachable. `mousedown`/`mouseup` fire per button
    // regardless of what else is held, which is exactly the semantics a
    // keybinding layer needs.
    this.target.addEventListener('mousedown', this.onPointerDown);
    this.target.addEventListener('contextmenu', this.onContextMenu);
    this.target.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('mouseup', this.onPointerUp);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    document.addEventListener('pointerlockerror', this.onPointerLockError);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    document.addEventListener('mousemove', this.onMouseMove);

    this.unsubscribes.push(
      ctx.bus.on('ui.pauseToggled', ({ paused }) => {
        this.paused = paused;
        if (paused) this.clearHeld();
      }),
      ctx.bus.on('player.killed', () => {
        this.dead = true;
        this.clearHeld();
      }),
      ctx.bus.on('mission.restart', () => {
        this.dead = false;
        this.paused = false;
        this.adsToggle = false;
        this.crouchToggle = false;
        this.clearHeld();
      }),
      ctx.bus.on('mission.stateChanged', ({ to }) => {
        this.missionActive = to === MissionState.Active;
        if (to === MissionState.Active) this.dead = false;
        if (!this.missionActive) this.clearHeld();
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Step lifecycle
  // -------------------------------------------------------------------------

  /**
   * Latch the accumulated raw input into a stable per-step snapshot. Call once
   * at the top of each fixed step, before any system's fixedUpdate.
   */
  beginFixedStep(): void {
    if (this.latched) return;
    this.latched = true;

    this.pressedNow.clear();
    this.releasedNow.clear();
    this.heldNow.clear();

    for (const a of this.heldRaw) this.heldNow.add(a);
    for (const a of this.downQueue) {
      this.pressedNow.add(a);
      // A press that already came up this step still reads as held for one
      // step, so a very fast tap can never be missed.
      this.heldNow.add(a);
    }
    for (const a of this.upQueue) this.releasedNow.add(a);
    this.downQueue.clear();
    this.upQueue.clear();

    const gate = this.gameplayEnabled;
    const sensitivity = this.ctx.settings.mouseSensitivity;
    if (gate) {
      this.rawLookX = this.rawMouseX;
      this.rawLookY = this.rawMouseY;
      // yaw 0 faces -Z and increases counter-clockwise from above, so moving
      // the pointer right (+x) must DECREASE yaw.
      this.lookYaw = -this.rawMouseX * sensitivity;
      const pitchSign = this.ctx.settings.invertY ? 1 : -1;
      this.lookPitch = pitchSign * this.rawMouseY * sensitivity;
      this.wheel = this.consumeWheelNotches();
    } else {
      this.rawLookX = 0;
      this.rawLookY = 0;
      this.lookYaw = 0;
      this.lookPitch = 0;
      this.wheel = 0;
      this.rawWheel = 0;
    }
    this.rawMouseX = 0;
    this.rawMouseY = 0;

    // Resolve the hold-vs-toggle bindings once, here, so every consumer agrees.
    if (this.ctx.settings.holdToAds) {
      this.adsToggle = this.held(Action.Ads);
    } else if (this.pressed(Action.Ads)) {
      this.adsToggle = !this.adsToggle;
    }
    if (this.ctx.settings.holdToCrouch) {
      this.crouchToggle = this.held(Action.Crouch);
    } else if (this.pressed(Action.Crouch)) {
      this.crouchToggle = !this.crouchToggle;
    }
  }

  /**
   * Convert the accumulated wheel travel into whole detents, keeping the
   * remainder so a slow trackpad scroll still eventually clicks over exactly
   * once rather than once per event.
   */
  private consumeWheelNotches(): number {
    const steps = this.rawWheel / WHEEL_NOTCH;
    const whole = steps > 0 ? Math.floor(steps) : Math.ceil(steps);
    if (whole === 0) return 0;
    this.rawWheel -= whole * WHEEL_NOTCH;
    return whole > 0
      ? Math.min(WHEEL_MAX_STEPS, whole)
      : Math.max(-WHEEL_MAX_STEPS, whole);
  }

  /** Clear the per-step edges. Call once at the bottom of each fixed step. */
  endFixedStep(): void {
    this.latched = false;
    this.pressedNow.clear();
    this.releasedNow.clear();
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.rawLookX = 0;
    this.rawLookY = 0;
    this.wheel = 0;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  held(action: Action): boolean {
    if (!this.allows(action)) return false;
    return this.heldNow.has(action);
  }

  pressed(action: Action): boolean {
    if (!this.allows(action)) return false;
    return this.pressedNow.has(action);
  }

  released(action: Action): boolean {
    if (!this.allows(action)) return false;
    return this.releasedNow.has(action);
  }

  /** Signed axis from two opposing actions. */
  axis(negative: Action, positive: Action): number {
    return (this.held(positive) ? 1 : 0) - (this.held(negative) ? 1 : 0);
  }

  /** ADS after settings.holdToAds has been applied. */
  get adsActive(): boolean {
    return this.gameplayEnabled && this.adsToggle;
  }

  /** Crouch request after settings.holdToCrouch has been applied. */
  get crouchActive(): boolean {
    return this.gameplayEnabled && this.crouchToggle;
  }

  /**
   * Force the crouch latch. The controller calls this when the stance changed
   * by some other route (prone, standing up) so the toggle stays honest.
   */
  setCrouchActive(value: boolean): void {
    this.crouchToggle = value;
  }

  /** Clears the ADS latch — used when the weapon is forced out of the scope. */
  setAdsActive(value: boolean): void {
    this.adsToggle = value;
  }

  get pointerLocked(): boolean {
    return this.locked;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** True when gameplay input should be honoured at all. */
  get gameplayEnabled(): boolean {
    return !this.paused && !this.dead && this.missionActive && this.locked;
  }

  /** Ask for pointer lock. Safe to call repeatedly. */
  requestLock(): void {
    if (this.locked || this.disposed) return;
    const result: unknown = this.target.requestPointerLock();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      // Chrome returns a promise; a rejection here is benign (user gesture
      // requirements, or an existing lock in the document).
      (result as Promise<void>).catch(() => undefined);
    }
  }

  releaseLock(): void {
    if (document.pointerLockElement === this.target) document.exitPointerLock();
  }

  /** Wipes every held key. Used on focus loss, pause and death. */
  clearHeld(): void {
    this.heldRaw.clear();
    this.heldNow.clear();
    this.downQueue.clear();
    this.upQueue.clear();
    this.rawMouseX = 0;
    this.rawMouseY = 0;
    this.rawWheel = 0;
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.wheel = 0;
  }

  reset(): void {
    this.clearHeld();
    this.adsToggle = false;
    this.crouchToggle = false;
    this.dead = false;
    this.paused = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.target.removeEventListener('mousedown', this.onPointerDown);
    this.target.removeEventListener('contextmenu', this.onContextMenu);
    this.target.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('mouseup', this.onPointerUp);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
    document.removeEventListener('pointerlockerror', this.onPointerLockError);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('mousemove', this.onMouseMove);
    for (const off of this.unsubscribes) off();
    this.unsubscribes.length = 0;
    this.clearHeld();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private allows(action: Action): boolean {
    if (action === Action.Pause) {
      // While the pointer is locked, Escape is consumed by the browser to exit
      // pointer lock and onPointerLockChange raises the pause. Reporting the
      // key as well would immediately toggle the pause back off.
      return !this.locked;
    }
    if (ALWAYS_ALLOWED.has(action)) return !this.dead;
    return this.gameplayEnabled;
  }

  private press(action: Action): void {
    if (this.heldRaw.has(action)) return;
    this.heldRaw.add(action);
    this.downQueue.add(action);
  }

  private release(action: Action): void {
    if (!this.heldRaw.delete(action)) return;
    this.upQueue.add(action);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    const actions = CODE_TO_ACTIONS.get(event.code);
    if (!actions) return;
    if (this.locked && SWALLOWED_CODES.has(event.code)) event.preventDefault();
    for (const action of actions) this.press(action);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    const actions = CODE_TO_ACTIONS.get(event.code);
    if (!actions) return;
    for (const action of actions) this.release(action);
  };

  private readonly onPointerDown = (event: MouseEvent): void => {
    if (!this.locked) {
      // The first click is both the pointer-lock gesture and the gesture the
      // WebAudio context needs to resume; there is no other user gesture.
      if (this.autoLock && !this.paused && !this.dead) {
        this.requestLock();
        const audio = this.ctx.audio;
        if (audio && !audio.ready) void audio.unlock().catch(() => undefined);
      }
      return;
    }
    const actions = CODE_TO_ACTIONS.get(`Mouse${event.button}`);
    if (!actions) return;
    event.preventDefault();
    for (const action of actions) this.press(action);
  };

  private readonly onPointerUp = (event: MouseEvent): void => {
    const actions = CODE_TO_ACTIONS.get(`Mouse${event.button}`);
    if (!actions) return;
    for (const action of actions) this.release(action);
  };

  private readonly onContextMenu = (event: Event): void => {
    // Right mouse is ADS; the browser menu would eat it.
    event.preventDefault();
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.locked) return;
    event.preventDefault();
    // Normalise the three DOM_DELTA modes onto pixels.
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    // deltaY is positive when scrolling DOWN; our convention is up = positive.
    this.rawWheel -= event.deltaY * scale;
  };

  private readonly onMouseMove = (event: MouseEvent): void => {
    if (!this.locked) return;
    this.rawMouseX += event.movementX;
    this.rawMouseY += event.movementY;
  };

  private readonly onPointerLockChange = (): void => {
    const locked = document.pointerLockElement === this.target;
    if (locked === this.locked) return;
    this.locked = locked;
    if (!locked) {
      this.clearHeld();
      // Losing the lock mid-mission must pause rather than strand the player.
      if (this.missionActive && !this.paused && !this.dead) {
        this.ctx.bus.emit('ui.pauseToggled', { paused: true });
      }
    }
  };

  private readonly onPointerLockError = (): void => {
    this.locked = false;
    this.clearHeld();
  };

  private readonly onBlur = (): void => {
    this.clearHeld();
  };

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) {
      this.clearHeld();
      if (this.missionActive && !this.paused && !this.dead) {
        this.ctx.bus.emit('ui.pauseToggled', { paused: true });
      }
    }
  };
}
