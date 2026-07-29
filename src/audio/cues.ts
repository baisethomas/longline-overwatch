/**
 * Audio cue registry.
 *
 * Every sound in the game is synthesised at runtime from the descriptors here
 * — there is not a single recorded or downloaded sample in the project. The
 * audio workstream implements the synthesis; every other workstream triggers
 * sounds only by `CueName`, never by constructing audio itself.
 */

export type CueName =
  // -- rifle ---------------------------------------------------------------
  | 'rifle.fire' // full unsuppressed report — the mission's loudest sound
  | 'rifle.fireSuppressed'
  | 'rifle.tailNear' // close reflection tail off the ridge rock
  | 'rifle.tailFar' // long canyon slap-back
  | 'rifle.boltUp'
  | 'rifle.boltBack'
  | 'rifle.boltForward'
  | 'rifle.boltDown'
  | 'rifle.caseEject'
  | 'rifle.caseGround'
  | 'rifle.magOut'
  | 'rifle.magIn'
  | 'rifle.magSeat'
  | 'rifle.dryFire'
  | 'rifle.safety'
  | 'rifle.adsIn' // cloth/kit shift as the rifle comes up
  | 'rifle.adsOut'
  | 'rifle.zeroClick' // turret detent
  | 'rifle.zoomClick'
  // -- ballistics ----------------------------------------------------------
  | 'ballistic.crack' // supersonic crack passing the listener
  | 'ballistic.whizz' // subsonic / distant pass-by
  // -- impacts (surface-specific) ------------------------------------------
  | 'impact.sand'
  | 'impact.gravel'
  | 'impact.rock'
  | 'impact.concrete'
  | 'impact.metal'
  | 'impact.metalThin'
  | 'impact.wood'
  | 'impact.fabric'
  | 'impact.glass'
  | 'impact.foliage'
  | 'impact.flesh'
  | 'impact.fleshLethal'
  /** The delayed, distance-attenuated version heard from the firing position. */
  | 'impact.distant'
  // -- player --------------------------------------------------------------
  | 'foot.sand'
  | 'foot.gravel'
  | 'foot.rock'
  | 'foot.concrete'
  | 'foot.metal'
  | 'gear.shift' // webbing and fabric movement
  | 'gear.proneDown'
  | 'gear.proneUp'
  | 'gear.crouch'
  | 'breath.in'
  | 'breath.hold'
  | 'breath.out'
  | 'breath.gasp' // breath meter exhausted
  | 'breath.laboured' // sprinting
  | 'player.hit'
  | 'player.hitHeavy'
  | 'player.death'
  | 'player.heartbeat' // low health
  | 'player.tinnitus'
  // -- optics / recon ------------------------------------------------------
  | 'optic.binocularsUp'
  | 'optic.binocularsDown'
  | 'optic.rangefinder'
  | 'optic.mark'
  // -- enemies -------------------------------------------------------------
  | 'enemy.fire'
  | 'enemy.impactNear' // enemy round striking near the player
  | 'enemy.death'
  | 'enemy.bodyFall'
  | 'enemy.footstep'
  /**
   * Vocalisations. These are synthesised, wordless, formant-shaped
   * vocal gestures — a call, a shout, an alarm — not recorded speech.
   * The intent reads from contour and urgency; the HUD carries the text.
   */
  | 'voice.query' // "did you hear that?" — rising, short
  | 'voice.alert' // sharp, urgent, falling
  | 'voice.contact' // loudest, most urgent
  | 'voice.bodyFound'
  | 'voice.searching'
  | 'voice.clear' // de-escalation, relaxed contour
  | 'voice.pain'
  | 'voice.radio' // filtered, distant, squelched
  // -- world ---------------------------------------------------------------
  | 'world.wind' // looping bed, intensity-modulated
  | 'world.windGust'
  | 'world.generator' // looping compound machinery
  | 'world.generatorDie'
  | 'world.antennaHum'
  | 'world.flagFlap'
  | 'world.vehicleStart'
  | 'world.vehicleIdle'
  | 'world.vehicleDepart'
  | 'world.explosion'
  | 'world.fireLoop'
  | 'world.debris'
  | 'world.glassFall'
  | 'world.alarm' // compound alert klaxon
  // -- interface -----------------------------------------------------------
  | 'ui.hover'
  | 'ui.select'
  | 'ui.back'
  | 'ui.objectiveUpdate'
  | 'ui.objectiveComplete'
  | 'ui.missionSuccess'
  | 'ui.missionFailure'
  | 'ui.markConfirm'
  | 'ui.radioBeep';

/** Cues that loop until explicitly stopped. */
export const LOOPING_CUES: readonly CueName[] = [
  'world.wind',
  'world.generator',
  'world.antennaHum',
  'world.flagFlap',
  'world.vehicleIdle',
  'world.fireLoop',
  'player.heartbeat',
  'player.tinnitus',
  'breath.laboured',
  'world.alarm',
] as const;

/**
 * Spatialisation profile per cue family. `refDistance` is where attenuation
 * begins; `maxDistance` is where it bottoms out; `rolloff` shapes the curve.
 * Gunfire deliberately carries far — a rifle report at 400 m must still read.
 */
export interface SpatialProfile {
  readonly refDistance: number;
  readonly maxDistance: number;
  readonly rolloff: number;
  /** Low-pass cutoff at maxDistance, Hz. Air absorption. */
  readonly distanceCutoffHz: number;
  /** Priority for voice stealing when the mixer runs out of slots. */
  readonly priority: number;
}

export const SPATIAL_PROFILES: Record<string, SpatialProfile> = {
  gunshot: { refDistance: 24, maxDistance: 900, rolloff: 0.85, distanceCutoffHz: 420, priority: 10 },
  impact: { refDistance: 8, maxDistance: 320, rolloff: 1.2, distanceCutoffHz: 900, priority: 7 },
  voice: { refDistance: 6, maxDistance: 140, rolloff: 1.4, distanceCutoffHz: 1600, priority: 8 },
  footstep: { refDistance: 3, maxDistance: 44, rolloff: 1.8, distanceCutoffHz: 2600, priority: 3 },
  machinery: { refDistance: 12, maxDistance: 220, rolloff: 1.1, distanceCutoffHz: 1200, priority: 4 },
  explosion: { refDistance: 40, maxDistance: 1200, rolloff: 0.75, distanceCutoffHz: 300, priority: 10 },
  ui: { refDistance: 1, maxDistance: 1, rolloff: 1, distanceCutoffHz: 20000, priority: 9 },
} as const;

/** Which spatial profile each cue family uses. Prefix match, longest wins. */
export const CUE_PROFILE_MAP: readonly (readonly [string, keyof typeof SPATIAL_PROFILES])[] = [
  ['rifle.fire', 'gunshot'],
  ['rifle.tail', 'gunshot'],
  ['rifle.', 'footstep'],
  ['enemy.fire', 'gunshot'],
  ['ballistic.', 'gunshot'],
  ['impact.', 'impact'],
  ['foot.', 'footstep'],
  ['enemy.footstep', 'footstep'],
  ['gear.', 'footstep'],
  ['breath.', 'ui'],
  ['voice.', 'voice'],
  ['enemy.', 'voice'],
  ['optic.', 'ui'],
  ['player.', 'ui'],
  ['world.explosion', 'explosion'],
  ['world.generatorDie', 'explosion'],
  ['world.', 'machinery'],
  ['ui.', 'ui'],
] as const;

export const resolveProfile = (cue: CueName): SpatialProfile => {
  let best: keyof typeof SPATIAL_PROFILES = 'impact';
  let bestLen = -1;
  for (const [prefix, profile] of CUE_PROFILE_MAP) {
    if (cue.startsWith(prefix) && prefix.length > bestLen) {
      best = profile;
      bestLen = prefix.length;
    }
  }
  return SPATIAL_PROFILES[best];
};
