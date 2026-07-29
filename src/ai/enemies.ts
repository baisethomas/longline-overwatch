/**
 * ============================================================================
 * ENEMIES — the registry, the hit resolver, and the HVT director
 * ============================================================================
 *
 * Owns the nine combatants, drives perception and squad coordination in the
 * fixed step, hands the ballistics solver its combatant capsules, and runs the
 * high-value target's script: he works at a lit window, he comes out, he
 * lingers at the map table for nineteen deliberate seconds, and the moment the
 * compound realises what is happening he runs for the motor pool with whoever
 * is closest putting their body between him and the ridge.
 *
 * This module never touches the player either. The only truth-reading code in
 * the AI workstream lives in perception.ts.
 * ============================================================================
 */
import * as THREE from 'three';

import { AI, ALERT_DECAY_SECONDS } from '../core/constants';
import type { GameContext } from '../core/context';
import { COMBATANTS, HVT, PATROLS, type PatrolDef } from '../core/layout';
import type { IEnemies } from '../core/ports';
import {
  AlertState,
  EnemyState,
  HitZone,
  Surface,
  type EnemySnapshot,
  type MutableRaycastHit,
  type System,
} from '../core/types';
import { angleDelta, clamp01, vectorToYaw } from '../core/units';
import {
  castSegmentAgainstFigureZones,
  registerHitboxProvider,
  type CombatantSegmentCast,
} from '../weapon/ballistics';
import { Enemy, ESCORT_ASSIGN_RADIUS, type EnemyOwner, type HvtPhase } from './enemy';
import type { Figure, FigureOptions } from './figureTypes';
import { Perception } from './perception';
import { Squad } from './squad';

/** Factory supplied by the composition root so this module never imports figure.ts. */
export type FigureFactory = (options: FigureOptions) => Figure;

export interface EnemiesOptions {
  /** Builds a procedural combatant body. `createFigure` from ai/figure.ts. */
  createFigure: FigureFactory;
  /** Level of detail requested from the factory. Defaults to 0. */
  figureLod?: number;
}

/**
 * Broad-phase radius around a combatant's centre of mass, metres. Comfortably
 * encloses the tallest zone capsule plus its radius.
 */
const BODY_BROADPHASE_RADIUS = 2.2;

/** How far a man can be and still register a comrade dropping, metres. */
const WITNESS_RANGE = 95;
/** The HVT is jumpier: anything he actually sees inside this sets him running. */
const HVT_WITNESS_RANGE = 70;

const scratchHit: MutableRaycastHit = {
  point: new THREE.Vector3(),
  normal: new THREE.Vector3(0, 1, 0),
  distance: 0,
  surface: Surface.Flesh,
  enemyId: -1,
  zone: null,
  thickness: 0,
};

const scratchVec = new THREE.Vector3();
const scratchVecB = new THREE.Vector3();
const scratchSpawn = new THREE.Vector3();

function copyHit(from: MutableRaycastHit, to: MutableRaycastHit): void {
  to.point.copy(from.point);
  to.normal.copy(from.normal);
  to.distance = from.distance;
  to.surface = from.surface;
  to.enemyId = from.enemyId;
  to.zone = from.zone;
  to.thickness = from.thickness;
}

/** Squared distance from a point to a segment. Broad phase only. */
function pointSegmentDistanceSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const denom = abx * abx + aby * aby + abz * abz;
  let t = denom > 1e-12 ? ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / denom : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - (ax + abx * t);
  const dy = py - (ay + aby * t);
  const dz = pz - (az + abz * t);
  return dx * dx + dy * dy + dz * dz;
}

export class Enemies implements IEnemies, EnemyOwner, System {
  readonly name = 'enemies';

  private readonly ctx: GameContext;
  private readonly options: EnemiesOptions;
  private readonly squad: Squad;
  private readonly perception: Perception;
  private readonly list: Enemy[] = [];
  private readonly snapshots: EnemySnapshot[] = [];
  private readonly unsubscribe: (() => void)[] = [];

  private hvtEnemy: Enemy | null = null;
  private vehicle: THREE.Object3D | null = null;
  private vehicleSearched = false;
  private readonly vehicleCumulative: number[] = [];
  private vehicleLength = 0;

  private escapeRemaining: number | null = null;
  private escapeElapsed = 0;
  private escaped = false;
  private nextId = 1;

  constructor(ctx: GameContext, options: EnemiesOptions) {
    this.ctx = ctx;
    this.options = options;
    this.squad = new Squad(ctx);
    this.perception = new Perception(ctx);

    this.buildRoster();

    this.perception.setAgents(this.list);
    this.squad.setMembers(this.list);

    registerHitboxProvider(this.castCombatants);

    this.unsubscribe.push(
      ctx.bus.on('alert.changed', (e) => {
        if (e.to >= AlertState.Alerted && e.to > e.from && this.squad.hasThreat) {
          ctx.bus.emit('alert.searchStarted', {
            centre: this.squad.threatPosition.clone(),
            radius: Math.max(20, this.squad.threatUncertainty),
          });
        }
      }),
    );

    // Precompute the vehicle route so the escape drive is a constant-speed
    // traverse rather than a per-leg lurch.
    let total = 0;
    this.vehicleCumulative.push(0);
    for (let i = 1; i < HVT.vehicleRoute.length; i++) {
      const a = HVT.vehicleRoute[i - 1];
      const b = HVT.vehicleRoute[i];
      total += Math.hypot(b[0] - a[0], b[1] - a[1]);
      this.vehicleCumulative.push(total);
    }
    this.vehicleLength = total;
  }

  // -- construction ---------------------------------------------------------

  private buildRoster(): void {
    const patrolById = new Map<string, PatrolDef>();
    for (const p of PATROLS) patrolById.set(p.id, p);
    const lod = this.options.figureLod ?? 0;

    for (const def of COMBATANTS) {
      const patrol = patrolById.get(def.patrol) ?? null;
      const id = this.nextId++;
      const waypoints = patrol?.waypoints ?? [];
      const index =
        waypoints.length > 0 ? Math.min(waypoints.length - 1, Math.floor(def.phase * waypoints.length)) : 0;
      const wp = waypoints[index];
      this.resolveSpawn(wp ? wp.at[0] : 0, wp ? wp.at[1] : 0, wp?.y ?? 0);

      const figure = this.options.createFigure({
        variant: def.variant,
        isHVT: false,
        seed: 0x51a7_0000 ^ (id * 2654435761),
        lod,
      });

      const enemy = new Enemy({
        ctx: this.ctx,
        squad: this.squad,
        owner: this,
        figure,
        id,
        key: def.id,
        callsign: def.callsign,
        rank: def.rank,
        isHVT: false,
        variant: def.variant,
        patrol,
        phase: def.phase,
        seed: 0x0c0f_fee0 ^ (id * 40503),
        spawn: scratchSpawn,
      });
      this.list.push(enemy);
      this.snapshots.push(enemy.snapshot);
    }

    // The coordinator. Starts at his desk, behind the lit glazing.
    const hvtId = this.nextId++;
    this.resolveSpawn(HVT.interiorPost[0], HVT.interiorPost[1], 0);
    const hvtFigure = this.options.createFigure({
      variant: HVT.variant,
      isHVT: true,
      seed: 0x4d15_0000 ^ (hvtId * 2654435761),
      lod,
    });
    const hvt = new Enemy({
      ctx: this.ctx,
      squad: this.squad,
      owner: this,
      figure: hvtFigure,
      id: hvtId,
      key: HVT.id,
      callsign: HVT.callsign,
      rank: 'hvt',
      isHVT: true,
      variant: HVT.variant,
      patrol: null,
      phase: 0,
      seed: 0x00d0_5e11 ^ (hvtId * 40503),
      spawn: scratchSpawn,
    });
    this.hvtEnemy = hvt;
    this.list.push(hvt);
    this.snapshots.push(hvt.snapshot);
  }

  private resolveSpawn(x: number, z: number, yOffset: number): void {
    const terrain = this.ctx.world?.terrain;
    const y = terrain ? terrain.heightAt(x, z) : 0;
    scratchSpawn.set(x, y + yOffset, z);
  }

  // -- IEnemies -------------------------------------------------------------

  get all(): readonly EnemySnapshot[] {
    return this.snapshots;
  }

  get alertState(): AlertState {
    return this.squad.alertState;
  }

  get alertPressure(): number {
    return this.squad.alertPressure;
  }

  get aliveCount(): number {
    let count = 0;
    for (const e of this.list) if (e.alive) count++;
    return count;
  }

  byId(id: number): EnemySnapshot | undefined {
    for (const e of this.list) if (e.id === id) return e.snapshot;
    return undefined;
  }

  get hvt(): EnemySnapshot | undefined {
    return this.hvtEnemy?.snapshot;
  }

  get hvtEscapeRemaining(): number | null {
    return this.escapeRemaining;
  }

  applyHit(
    enemyId: number,
    zone: HitZone,
    damage: number,
    point: THREE.Vector3,
    direction: THREE.Vector3,
    range: number,
  ): void {
    for (const e of this.list) {
      if (e.id !== enemyId) continue;
      e.applyHit(zone, damage, point, direction, range);
      return;
    }
  }

  reset(): void {
    this.squad.reset();
    this.perception.reset();
    for (const e of this.list) e.resetToSpawn();
    this.escapeRemaining = null;
    this.escapeElapsed = 0;
    this.escaped = false;
    if (this.vehicle) {
      const terrain = this.ctx.world?.terrain;
      const start = HVT.vehicleRoute[0];
      const y = terrain ? terrain.heightAt(start[0], start[1]) : 0;
      this.vehicle.position.set(start[0], y, start[1]);
      this.vehicle.rotation.set(0, 0, 0);
    }
  }

  // -- EnemyOwner -----------------------------------------------------------

  get combatants(): readonly Enemy[] {
    return this.list;
  }

  /**
   * A man went down. Anyone who was looking at him knows immediately; the rest
   * find out when they walk into the body. The HVT does not need telling twice.
   */
  onEnemyDied(enemy: Enemy, direction: THREE.Vector3, _zone: HitZone, _range: number): void {
    const collision = this.ctx.world?.collision;

    scratchVec.copy(enemy.position);
    scratchVec.y += 0.9;

    for (const other of this.list) {
      if (other === enemy || !other.alive) continue;
      const distance = other.eye.distanceTo(scratchVec);
      const limit = other.isHVT ? HVT_WITNESS_RANGE : WITNESS_RANGE;
      if (distance > limit) continue;

      scratchVecB.copy(scratchVec).sub(other.eye);
      const yawOffset = angleDelta(other.lookYaw, vectorToYaw(scratchVecB.x, scratchVecB.z));
      if (Math.abs(yawOffset) > AI.peripheralHalfAngle) continue;
      if (collision && !collision.hasLineOfSight(other.eye, scratchVec)) continue;

      other.witnessDeath(enemy, direction);
    }

    // The compound loses a body: that is worth a step of pressure even when
    // nobody saw it, because he stops answering.
    this.squad.addPressure(0.22, `${enemy.callsign} stopped answering`);
  }

  onHvtPhaseChanged(enemy: Enemy, phase: HvtPhase, _reason: string): void {
    if (!enemy.isHVT) return;

    if (phase === 'fleeing') {
      // Estimated run time along the flee route, plus boarding and the drive.
      let run = 0;
      let px = enemy.position.x;
      let pz = enemy.position.z;
      for (const step of HVT.fleeRoute) {
        run += Math.hypot(step.at[0] - px, step.at[1] - pz);
        px = step.at[0];
        pz = step.at[1];
      }
      this.escapeRemaining = run / AI.runSpeed + HVT.boardSeconds + HVT.escapeSeconds;
      this.assignEscorts(enemy);
    } else if (phase === 'boarding') {
      this.escapeRemaining = HVT.boardSeconds + HVT.escapeSeconds;
    } else if (phase === 'gone') {
      this.escapeElapsed = 0;
      this.escapeRemaining = HVT.escapeSeconds;
    }
  }

  /** Whoever is close enough stops what they are doing and becomes a shield. */
  private assignEscorts(hvt: Enemy): void {
    const radiusSq = ESCORT_ASSIGN_RADIUS * ESCORT_ASSIGN_RADIUS;
    let assigned = 0;
    for (const other of this.list) {
      if (other === hvt || !other.alive || other.isHVT) continue;
      if (other.position.distanceToSquared(hvt.position) > radiusSq) continue;
      other.assignEscort(hvt);
      assigned += 1;
      if (assigned >= 2) break;
    }
  }

  // -- ballistics glue ------------------------------------------------------

  /**
   * Combatant capsules for the ballistics solver. Broad-phased on the segment
   * so a 600 m shot tests nine cheap point-segment distances, not nine sets of
   * eight capsules.
   */
  private readonly castCombatants: CombatantSegmentCast = (from, to, ignoreEnemyId, out) => {
    let found = false;
    let best = Infinity;
    const reach = BODY_BROADPHASE_RADIUS * BODY_BROADPHASE_RADIUS;

    for (const e of this.list) {
      if (!e.alive || e.id === ignoreEnemyId) continue;
      if (e.isHVT && e.hvtPhase === 'gone') continue;

      const d2 = pointSegmentDistanceSq(
        e.position.x,
        e.position.y + 0.95,
        e.position.z,
        from.x,
        from.y,
        from.z,
        to.x,
        to.y,
        to.z,
      );
      if (d2 > reach) continue;

      if (!castSegmentAgainstFigureZones(from, to, e.figure.zones, e.id, scratchHit, best)) continue;
      if (scratchHit.distance >= best) continue;
      best = scratchHit.distance;
      copyHit(scratchHit, out);
      found = true;
    }
    return found;
  };

  // -- step -----------------------------------------------------------------

  fixedUpdate(dt: number, _elapsed: number): void {
    this.perception.fixedUpdate(dt);
    this.squad.fixedUpdate(dt);

    for (const e of this.list) e.fixedUpdate(dt);

    this.updateEscape(dt);
  }

  private updateEscape(dt: number): void {
    const hvt = this.hvtEnemy;
    if (!hvt) return;

    if (!hvt.alive) {
      this.escapeRemaining = null;
      return;
    }
    if (this.escapeRemaining === null) return;

    this.escapeRemaining = Math.max(0, this.escapeRemaining - dt);

    if (hvt.hvtPhase !== 'gone') return;

    this.escapeElapsed += dt;
    this.driveVehicle(clamp01(this.escapeElapsed / HVT.escapeSeconds));

    if (!this.escaped && this.escapeElapsed >= HVT.escapeSeconds) {
      this.escaped = true;
      this.escapeRemaining = 0;
      this.ctx.bus.emit('hvt.escaped', {});
    }
  }

  /** Moves the compound's own escape vehicle. No import of the world builder. */
  private driveVehicle(t: number): void {
    if (!this.vehicle && !this.vehicleSearched) {
      this.vehicleSearched = true;
      this.vehicle = this.ctx.world?.root.getObjectByName('escapeVehicle') ?? null;
    }
    const vehicle = this.vehicle;
    if (!vehicle || this.vehicleLength <= 0) return;

    const target = t * this.vehicleLength;
    let leg = 1;
    while (leg < this.vehicleCumulative.length - 1 && this.vehicleCumulative[leg] < target) leg++;

    const a = HVT.vehicleRoute[leg - 1];
    const b = HVT.vehicleRoute[leg];
    const legStart = this.vehicleCumulative[leg - 1];
    const legLength = Math.max(1e-4, this.vehicleCumulative[leg] - legStart);
    const f = clamp01((target - legStart) / legLength);

    const x = a[0] + (b[0] - a[0]) * f;
    const z = a[1] + (b[1] - a[1]) * f;
    const terrain = this.ctx.world?.terrain;
    vehicle.position.set(x, terrain ? terrain.heightAt(x, z) : vehicle.position.y, z);
    vehicle.rotation.y = vectorToYaw(b[0] - a[0], b[1] - a[1]);
  }

  // -- debug ----------------------------------------------------------------

  /** Seconds before the current alert level decays. Null when it will not. */
  get alertDecayRemaining(): number | null {
    return this.squad.decayRemaining;
  }

  /** Reason string for the current alert level — the HUD prints this. */
  get alertReason(): string {
    return this.squad.lastReason;
  }

  /** False once the comms mast is down. */
  get radioAvailable(): boolean {
    return this.squad.radioAvailable;
  }

  /**
   * One-line readout per combatant for the debug overlay: who believes what,
   * and how sure they are. Allocates — debug only.
   */
  describe(): string[] {
    const out: string[] = [];
    for (const e of this.list) {
      const b = e.belief;
      out.push(
        `${e.callsign.padEnd(12)} ${e.state.padEnd(11)} hp ${Math.max(0, Math.round(e.health))
          .toString()
          .padStart(3)} conf ${b.confidence.toFixed(2)} unc ${b.uncertainty.toFixed(0)}m ` +
          `stale ${Math.min(999, b.staleness).toFixed(1)}s rounds ${b.shotsFromBearing}`,
      );
    }
    out.push(
      `ALERT ${AlertState[this.squad.alertState]} pressure ${this.squad.alertPressure.toFixed(2)} ` +
        `decay ${(this.squad.decayRemaining ?? 0).toFixed(0)}/${ALERT_DECAY_SECONDS[this.squad.alertState]}s ` +
        `radio ${this.squad.radioAvailable ? 'up' : 'DOWN'} — ${this.squad.lastReason}`,
    );
    return out;
  }

  /** Number of combatants currently in a fighting posture. */
  get engagedCount(): number {
    let n = 0;
    for (const e of this.list) {
      if (!e.alive) continue;
      if (
        e.state === EnemyState.Combat ||
        e.state === EnemyState.Suppressing ||
        e.state === EnemyState.InCover ||
        e.state === EnemyState.SeekCover ||
        e.state === EnemyState.Reposition
      ) {
        n += 1;
      }
    }
    return n;
  }

  /**
   * Distance from `point` to the nearest living combatant, metres, or
   * Infinity when the compound is empty.
   */
  nearestLiving(point: THREE.Vector3): number {
    let best = Infinity;
    for (const e of this.list) {
      if (!e.alive) continue;
      const d = e.position.distanceTo(point);
      if (d < best) best = d;
    }
    return best;
  }

  dispose(): void {
    registerHitboxProvider(null);
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.perception.dispose();
    this.squad.dispose();
    for (const e of this.list) e.dispose();
    this.list.length = 0;
    this.snapshots.length = 0;
    this.hvtEnemy = null;
    this.vehicle = null;
  }
}

/** Compile-time proof that the registry satisfies the port. */
export type EnemiesPortCheck = Enemies extends IEnemies ? true : never;
