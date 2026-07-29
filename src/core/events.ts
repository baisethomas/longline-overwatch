/**
 * Typed synchronous event bus. This is the ONLY sanctioned way for subsystems
 * to talk to each other across module boundaries. A system may import types
 * from core/, but must not import another gameplay system directly.
 *
 * Handlers run synchronously in registration order. Emitting from inside a
 * handler is allowed and is queued to run after the current dispatch drains,
 * so re-entrancy can't corrupt iteration.
 */
import type * as THREE from 'three';
import type {
  AlertState,
  BallisticHit,
  EnemyState,
  FailureCause,
  HitZone,
  MissionState,
  ObjectiveStatus,
  QualityPreset,
  Stance,
  Surface,
} from './types';

/** Categories of sound the AI hearing model can classify. */
export enum NoiseKind {
  /** Unsuppressed rifle report — loud, obviously hostile, bearing readable. */
  GunshotLoud = 'gunshot_loud',
  /** Suppressed report — quiet, ambiguous. */
  GunshotSuppressed = 'gunshot_suppressed',
  /** Supersonic crack passing overhead — reveals a rough bearing only. */
  SonicCrack = 'sonic_crack',
  /** A round striking the world. */
  Impact = 'impact',
  /** Body hitting the ground. */
  BodyFall = 'body_fall',
  /** Footsteps. */
  Footstep = 'footstep',
  /** Something breaking loudly — glass, a barrel, a generator. */
  Destruction = 'destruction',
  /** A shout from another combatant. */
  Voice = 'voice',
}

export interface GameEvents {
  // -- weapon ---------------------------------------------------------------
  'shot.fired': {
    origin: THREE.Vector3;
    direction: THREE.Vector3;
    muzzleVelocity: number;
    suppressed: boolean;
    fromPlayer: boolean;
    /** Undefined when fired by the player. */
    enemyId?: number;
  };
  'shot.dryFire': Record<string, never>;
  'weapon.boltCycled': { roundsRemaining: number };
  'weapon.reloadStarted': { empty: boolean; durationSeconds: number };
  'weapon.reloadFinished': { roundsInMagazine: number; roundsInReserve: number };
  'weapon.adsChanged': { scoped: boolean };
  'weapon.magnificationChanged': { magnification: number };
  'weapon.zeroChanged': { zeroDistance: number };
  'weapon.suppressorChanged': { suppressed: boolean };
  'weapon.breathStarted': Record<string, never>;
  'weapon.breathEnded': { exhausted: boolean };

  // -- ballistics -----------------------------------------------------------
  'bullet.spawned': { id: number; fromPlayer: boolean };
  'bullet.impact': BallisticHit;
  /**
   * A supersonic projectile passed within earshot of a listener position.
   * `distance` is the closest approach in metres.
   */
  'bullet.crack': {
    point: THREE.Vector3;
    distance: number;
    fromPlayer: boolean;
    /** Direction the round was travelling. */
    direction: THREE.Vector3;
  };
  'bullet.expired': { id: number };

  // -- combat ---------------------------------------------------------------
  'enemy.hit': {
    enemyId: number;
    zone: HitZone;
    damage: number;
    point: THREE.Vector3;
    direction: THREE.Vector3;
    lethal: boolean;
    isHVT: boolean;
    /** Metres from shooter to target. */
    range: number;
  };
  'enemy.killed': {
    enemyId: number;
    isHVT: boolean;
    position: THREE.Vector3;
    zone: HitZone;
    range: number;
    /** True if the killer was the player. */
    byPlayer: boolean;
  };
  'enemy.stateChanged': { enemyId: number; from: EnemyState; to: EnemyState };
  'enemy.bodyDiscovered': { enemyId: number; discovererId: number; position: THREE.Vector3 };
  'enemy.suspicious': { enemyId: number; position: THREE.Vector3 };
  'enemy.spottedPlayer': { enemyId: number; position: THREE.Vector3 };
  'enemy.lostPlayer': { enemyId: number };
  'enemy.calledOut': { enemyId: number; line: string; position: THREE.Vector3 };

  'player.damaged': {
    amount: number;
    remaining: number;
    /** Unit vector from the player toward the source. */
    fromDirection: THREE.Vector3;
    range: number;
  };
  'player.killed': { cause: FailureCause };
  'player.healthRegenerating': { remaining: number };
  'player.stanceChanged': { from: Stance; to: Stance };
  'player.footstep': { position: THREE.Vector3; surface: Surface; speed: number };
  'player.landed': { position: THREE.Vector3; surface: Surface; impact: number };

  // -- perception / alert ---------------------------------------------------
  'noise.emitted': {
    position: THREE.Vector3;
    kind: NoiseKind;
    /** Effective hearing radius in metres. */
    radius: number;
    /** 0..1 how strongly it registers at the source. */
    intensity: number;
    /** If the noise implies a shooter direction, supply it. */
    sourceDirection?: THREE.Vector3;
  };
  'alert.changed': { from: AlertState; to: AlertState; reason: string };
  'alert.searchStarted': { centre: THREE.Vector3; radius: number };

  // -- HVT ------------------------------------------------------------------
  'hvt.appeared': { position: THREE.Vector3 };
  'hvt.identified': Record<string, never>;
  'hvt.fleeing': { reason: string };
  'hvt.boarded': Record<string, never>;
  'hvt.escaped': Record<string, never>;
  'hvt.neutralized': { range: number; zone: HitZone };

  // -- recon ----------------------------------------------------------------
  'recon.markAdded': { enemyId: number; distance: number; isHVT: boolean };
  'recon.markRemoved': { enemyId: number };
  'recon.rangeTaken': { distance: number; point: THREE.Vector3 };
  'recon.binocularsToggled': { active: boolean };

  // -- mission --------------------------------------------------------------
  'mission.stateChanged': { from: MissionState; to: MissionState };
  'mission.objectiveChanged': { id: string; status: ObjectiveStatus };
  'mission.radio': {
    /** Speaker callsign shown in the subtitle line. */
    speaker: string;
    text: string;
    /** Seconds to hold the line on screen. */
    duration: number;
    /** Priority; higher interrupts lower. */
    priority: number;
  };
  'mission.extractionAvailable': { position: THREE.Vector3 };
  'mission.restart': Record<string, never>;

  // -- world ----------------------------------------------------------------
  'world.explosion': { position: THREE.Vector3; radius: number; power: number };
  'world.propDestroyed': { id: string; position: THREE.Vector3; surface: Surface };

  // -- system ---------------------------------------------------------------
  'settings.qualityChanged': { preset: QualityPreset };
  'settings.changed': { key: string };
  'ui.pauseToggled': { paused: boolean };
  'loading.progress': { fraction: number; label: string };
  'loading.complete': Record<string, never>;
}

export type EventName = keyof GameEvents;
export type EventHandler<K extends EventName> = (payload: GameEvents[K]) => void;

interface QueuedEmit {
  name: EventName;
  payload: unknown;
}

export class EventBus {
  private readonly handlers = new Map<EventName, Set<(p: never) => void>>();
  private readonly queue: QueuedEmit[] = [];
  private dispatching = false;
  /** Set true to log every event to the console. Toggled by the debug panel. */
  trace = false;

  on<K extends EventName>(name: K, handler: EventHandler<K>): () => void {
    let set = this.handlers.get(name);
    if (!set) {
      set = new Set();
      this.handlers.set(name, set);
    }
    set.add(handler as (p: never) => void);
    return () => this.off(name, handler);
  }

  once<K extends EventName>(name: K, handler: EventHandler<K>): () => void {
    const off = this.on(name, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  off<K extends EventName>(name: K, handler: EventHandler<K>): void {
    this.handlers.get(name)?.delete(handler as (p: never) => void);
  }

  emit<K extends EventName>(name: K, payload: GameEvents[K]): void {
    if (this.dispatching) {
      this.queue.push({ name, payload });
      return;
    }
    this.dispatching = true;
    try {
      this.dispatch(name, payload);
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.dispatch(next.name, next.payload as GameEvents[EventName]);
      }
    } finally {
      this.dispatching = false;
      this.queue.length = 0;
    }
  }

  private dispatch<K extends EventName>(name: K, payload: GameEvents[K]): void {
    if (this.trace) console.debug('[event]', name, payload);
    const set = this.handlers.get(name);
    if (!set || set.size === 0) return;
    // Copy so handlers may unsubscribe during dispatch.
    for (const handler of Array.from(set)) {
      try {
        (handler as EventHandler<K>)(payload);
      } catch (err) {
        console.error(`[EventBus] handler for "${name}" threw:`, err);
      }
    }
  }

  clear(): void {
    this.handlers.clear();
    this.queue.length = 0;
  }
}
