/**
 * ============================================================================
 * MISSION LAYOUT — "LONGLINE / OVERWATCH"
 * ============================================================================
 * Single source of truth for where everything in the world sits. The world
 * builder, the AI navigation graph, the mission director and the HUD markers
 * all read from this file. Nothing here may be duplicated elsewhere.
 *
 * Convention: −Z is North, +X is East (see core/units.ts).
 *
 *                              N (−Z)
 *              ┌──────────────────────────────────┐
 *              │  fuel   [T3]        [T1]  motor  │
 *              │  yard          admin       pool  │
 *   W (−X)     │  comms      ▓▓▓▓▓▓          ▒▒   │    E (+X)
 *              │           courtyard              │
 *              │  store       ▒▒▒▒     barracks   │
 *              │       [T4]        [T2]           │
 *              └──────────────┬───────────────────┘
 *                          main gate                    ▲ ridge / overwatch
 *                              S (+Z)                   │ (SE, +36 m)
 *
 * Ranges from the primary nest:
 *   near wall corner ~283 m · courtyard canopy ~400 m · admin block ~460 m
 *   motor pool ~415 m · north gate ~500 m
 * ============================================================================
 */

/** [x, y, z] in metres. */
export type Vec3 = readonly [number, number, number];
/** [x, z] in metres; the Y is resolved by sampling the terrain. */
export type Vec2 = readonly [number, number];

// ---------------------------------------------------------------------------
// Compound envelope
// ---------------------------------------------------------------------------

export const COMPOUND = {
  /** Inside face of the perimeter wall. */
  minX: -108,
  maxX: 108,
  minZ: -88,
  maxZ: 88,
  wallHeight: 3.2,
  wallThickness: 0.34,
  /** Height of the compound pad above the surrounding desert. */
  padHeight: 0.35,
  /** The pad is flattened out to this margin beyond the wall. */
  padMargin: 14,
  centre: [0, 0, 0] as Vec3,
} as const;

/** Gaps in the perimeter wall: [centre along the wall, width]. */
export const GATES = {
  main: { wall: 'south' as const, centre: 4, width: 9, hasBarrier: true },
  service: { wall: 'north' as const, centre: -6, width: 7.5, hasBarrier: false },
} as const;

// ---------------------------------------------------------------------------
// Structures. `size` is [x, y, z] extent; `position` is the footprint centre
// at pad level. `yaw` rotates about Y.
// ---------------------------------------------------------------------------

export interface StructureDef {
  readonly id: string;
  readonly kind:
    | 'admin'
    | 'barracks'
    | 'motorpool'
    | 'store'
    | 'ablution'
    | 'generator'
    | 'commsShelter'
    | 'tower'
    | 'canopy'
    | 'sandbag'
    | 'fuelTank';
  readonly position: Vec2;
  readonly size: Vec3;
  readonly yaw: number;
  /** Storeys, for buildings with an interior. */
  readonly storeys?: number;
  /** Faces that carry windows: n/s/e/w. */
  readonly windows?: string;
  /** True if the interior is lit and visible from outside. */
  readonly litInterior?: boolean;
  readonly note?: string;
}

export const STRUCTURES: readonly StructureDef[] = [
  {
    id: 'admin',
    kind: 'admin',
    position: [-46, -18],
    size: [34, 6.9, 20],
    yaw: 0,
    storeys: 2,
    windows: 'se',
    litInterior: true,
    note: 'HVT works here. South + east faces glazed so the ridge can see in.',
  },
  {
    id: 'barracks',
    kind: 'barracks',
    position: [26, 44],
    size: [42, 3.6, 11],
    yaw: 0,
    storeys: 1,
    windows: 'ns',
    note: 'Long low block, corrugated roof, shaded veranda on the north face.',
  },
  {
    id: 'motorpool',
    kind: 'motorpool',
    position: [64, -46],
    size: [26, 4.8, 16],
    yaw: 0,
    note: 'Open-sided vehicle shelter. HVT escape vehicle parked here.',
  },
  {
    id: 'store',
    kind: 'store',
    position: [-20, 58],
    size: [13, 3.4, 8],
    yaw: 0,
    storeys: 1,
    windows: 'n',
  },
  { id: 'ablution', kind: 'ablution', position: [52, 20], size: [8, 2.9, 6], yaw: 0 },
  {
    id: 'generator',
    kind: 'generator',
    position: [-62, 34],
    size: [6, 3, 4.4],
    yaw: 0,
    note:
      'Destructible. Shooting it kills the yard lights and draws a guard. ' +
      'Sited west-central, beside the comms shelter it powers. It was moved ' +
      'here from [-84, -44]: a segment cast from every firing position stopped ' +
      'on the admin block at ~90% of the range, so the old position could not ' +
      'be shot at all and approach B was impossible. From here the cast runs ' +
      'clean to the target geometry itself.',
  },
  { id: 'commsShelter', kind: 'commsShelter', position: [-72, 46], size: [6.4, 3, 4.6], yaw: 0 },
  { id: 'canopy', kind: 'canopy', position: [8, 8], size: [13, 3.3, 9.5], yaw: 0.06,
    note: 'Fabric shade over the courtyard map table. HVT stops here.' },
  { id: 'towerNE', kind: 'tower', position: [96, -76], size: [3.6, 7.2, 3.6], yaw: 0 },
  { id: 'towerSE', kind: 'tower', position: [96, 76], size: [3.6, 7.2, 3.6], yaw: 0 },
  { id: 'towerNW', kind: 'tower', position: [-96, -76], size: [3.6, 7.2, 3.6], yaw: 0 },
  { id: 'towerSW', kind: 'tower', position: [-96, 76], size: [3.6, 7.2, 3.6], yaw: 0 },
  // Fuel sits with the generator it feeds, and in the ridge's line of sight so
  // that rupturing a tank is a real tactical option rather than set dressing.
  { id: 'fuelA', kind: 'fuelTank', position: [-70, 22], size: [6.4, 7, 6.4], yaw: 0 },
  { id: 'fuelB', kind: 'fuelTank', position: [-60, 20], size: [5.2, 6, 5.2], yaw: 0 },
  { id: 'gateSandbag', kind: 'sandbag', position: [10, 82], size: [6, 1.2, 3], yaw: 0 },
] as const;

/** Lattice communications mast — tall vertical landmark, visible from the ridge. */
export const COMMS_MAST = {
  position: [-80, 40] as Vec2,
  height: 31,
  baseWidth: 3.4,
  topWidth: 1.1,
  /** Dish and whip antenna mounting heights. */
  dishHeights: [12.5, 19, 24] as const,
} as const;

// ---------------------------------------------------------------------------
// Player overwatch ridge
// ---------------------------------------------------------------------------

export interface FiringPosition {
  readonly id: string;
  readonly name: string;
  readonly position: Vec3;
  /** Suggested facing yaw when the player arrives. */
  readonly yaw: number;
  /** 0..1 how well this position conceals a muzzle flash. */
  readonly concealment: number;
  readonly note: string;
}

/** Where the mission opens. */
export const PLAYER_START: Vec3 = [268, 36.0, 322];
/**
 * Facing on spawn: straight at the courtyard map table, the compositional
 * centre of the compound. Derived with vectorToYaw's convention
 * (yaw = atan2(-dx, -dz)) rather than hand-written — an earlier hand-derived
 * value carried a spurious −PI and spawned the player facing the empty desert.
 */
export const PLAYER_START_YAW = Math.atan2(-(8 - 268), -(8 - 322));

export const FIRING_POSITIONS: readonly FiringPosition[] = [
  {
    id: 'anvil',
    name: 'ANVIL',
    position: [268, 36.0, 322],
    yaw: 0.692,
    concealment: 0.35,
    note: 'Opening position. Rock notch, broad overwatch of the courtyard and south wall.',
  },
  {
    id: 'spur',
    name: 'SPUR',
    position: [222, 34.4, 356],
    yaw: 0.551,
    concealment: 0.25,
    note: 'North along the ridge. Opens the motor pool and the north service gate.',
  },
  {
    id: 'shelf',
    name: 'SHELF',
    position: [238, 24.5, 268],
    yaw: 0.724,
    concealment: 0.2,
    note: 'Lower forward shelf. Flatter angle sees under the courtyard canopy.',
  },
  {
    id: 'undercut',
    name: 'UNDERCUT',
    position: [256, 30.6, 348],
    yaw: 0.630,
    concealment: 0.85,
    note: 'Rock overhang in deep shade. Hides the muzzle flash — hardest to locate.',
  },
] as const;

/** Extraction point. Reached by descending the ridge to the east. */
export const EXTRACTION: Vec3 = [430, 10.5, 430];
export const EXTRACTION_RADIUS = 7;

/** Bounds the player may not leave. Generous, but stops them wandering to Mongolia. */
export const PLAYABLE_BOUNDS = {
  minX: 120,
  maxX: 520,
  minZ: 180,
  maxZ: 520,
} as const;

// ---------------------------------------------------------------------------
// Patrols. Waypoints are [x, z]; Y comes from the terrain/pad sampler.
// `pause` is seconds spent at that waypoint; `look` is an optional yaw the
// guard faces while paused (otherwise they face the next waypoint).
// ---------------------------------------------------------------------------

export interface Waypoint {
  readonly at: Vec2;
  readonly pause?: number;
  readonly look?: number;
  /** Guard scans this arc while paused, radians either side of `look`. */
  readonly scan?: number;
  /** Elevation override for tower decks and rooftops. */
  readonly y?: number;
}

export interface PatrolDef {
  readonly id: string;
  readonly waypoints: readonly Waypoint[];
  /** Loop back to the start, or reverse along the route. */
  readonly mode: 'loop' | 'pingpong' | 'static';
}

export const PATROLS: readonly PatrolDef[] = [
  {
    // Inside the south and east wall — crosses the player's sightline often.
    id: 'perimeter_se',
    mode: 'loop',
    waypoints: [
      { at: [92, 74], pause: 3.5, look: -2.4, scan: 0.7 },
      { at: [92, 20] },
      { at: [92, -30], pause: 2.5, look: -1.57, scan: 0.5 },
      { at: [88, -70] },
      { at: [40, -78], pause: 2 },
      { at: [4, -80], pause: 4, look: 0, scan: 0.9 },
      { at: [-30, -76] },
      { at: [-40, 4], pause: 2.5 },
      { at: [-14, 66] },
      { at: [30, 78], pause: 3, look: 1.6, scan: 0.6 },
      { at: [78, 80] },
    ],
  },
  {
    // North-west sweep past the fuel yard and comms.
    id: 'perimeter_nw',
    mode: 'loop',
    waypoints: [
      { at: [-92, -70], pause: 3, look: 1.2, scan: 0.8 },
      { at: [-92, -20] },
      { at: [-88, 34], pause: 2.5 },
      { at: [-64, 62], pause: 3.5, look: 2.6, scan: 0.7 },
      { at: [-24, 74] },
      { at: [-20, 30], pause: 2 },
      { at: [-56, -8] },
      { at: [-82, -40], pause: 4, look: -1.2, scan: 1 },
    ],
  },
  {
    // Courtyard / barracks interior loop.
    id: 'interior',
    mode: 'loop',
    waypoints: [
      { at: [6, 22], pause: 5, look: 2.9, scan: 1.2 },
      { at: [34, 34], pause: 2 },
      { at: [48, 46], pause: 3.5, look: 1.4, scan: 0.6 },
      { at: [10, 52], pause: 2 },
      { at: [-18, 40], pause: 4, look: -1.9, scan: 0.9 },
      { at: [-24, 8] },
      { at: [-8, -4], pause: 3, look: 3.0, scan: 0.8 },
    ],
  },
  {
    // Motor pool mechanic — short, mostly working on the vehicle.
    id: 'motorpool',
    mode: 'pingpong',
    waypoints: [
      { at: [60, -44], pause: 12, look: -1.0, scan: 0.35 },
      { at: [72, -40], pause: 6, look: 2.2, scan: 0.4 },
      { at: [58, -34], pause: 8, look: 1.7, scan: 0.5 },
    ],
  },
  {
    // Admin door sentry — barely moves.
    id: 'admin_door',
    mode: 'pingpong',
    waypoints: [
      { at: [-40, -6], pause: 14, look: 2.75, scan: 0.85 },
      { at: [-52, -6], pause: 9, look: 2.9, scan: 0.7 },
    ],
  },
  {
    id: 'tower_se',
    mode: 'static',
    waypoints: [{ at: [96, 76], y: 7.2, pause: 999, look: -2.44, scan: 1.15 }],
  },
  {
    id: 'tower_ne',
    mode: 'static',
    waypoints: [{ at: [96, -76], y: 7.2, pause: 999, look: -1.35, scan: 1.25 }],
  },
] as const;

// ---------------------------------------------------------------------------
// Combatant roster. 8 guards + 1 HVT = 9 combatants.
// ---------------------------------------------------------------------------

export interface CombatantDef {
  readonly id: string;
  readonly patrol: string;
  /** Offset into the patrol route, 0..1, so paired guards are spaced out. */
  readonly phase: number;
  readonly rank: 'guard' | 'sentry' | 'nco' | 'hvt';
  /** Cosmetic variation index for the procedural character builder. */
  readonly variant: number;
  readonly callsign: string;
}

export const COMBATANTS: readonly CombatantDef[] = [
  { id: 'g1', patrol: 'perimeter_se', phase: 0.0, rank: 'guard', variant: 0, callsign: 'SOUTH ONE' },
  { id: 'g2', patrol: 'perimeter_se', phase: 0.52, rank: 'guard', variant: 1, callsign: 'SOUTH TWO' },
  { id: 'g3', patrol: 'perimeter_nw', phase: 0.0, rank: 'guard', variant: 2, callsign: 'WEST' },
  { id: 'g4', patrol: 'interior', phase: 0.0, rank: 'nco', variant: 3, callsign: 'YARD' },
  { id: 'g5', patrol: 'motorpool', phase: 0.0, rank: 'guard', variant: 4, callsign: 'WORKSHOP' },
  { id: 'g6', patrol: 'admin_door', phase: 0.0, rank: 'sentry', variant: 5, callsign: 'DOOR' },
  { id: 'g7', patrol: 'tower_se', phase: 0.0, rank: 'sentry', variant: 6, callsign: 'TOWER SOUTH' },
  { id: 'g8', patrol: 'tower_ne', phase: 0.0, rank: 'sentry', variant: 7, callsign: 'TOWER NORTH' },
] as const;

/**
 * High-value target. Begins inside the admin block; emerges on a timer, then
 * runs a slow loop that exposes him in the courtyard — the intended window.
 */
export const HVT = {
  id: 'hvt',
  callsign: 'COORDINATOR',
  /** Seconds after mission start before he steps outside. */
  emergeDelay: 26,
  /** Where he waits before emerging (inside the admin block, visible if lit). */
  interiorPost: [-50, -14] as Vec2,
  /** Door he uses. */
  door: [-46, -7.4] as Vec2,
  route: [
    { at: [-46, -7.4] as Vec2, pause: 2 },
    { at: [-30, 2] as Vec2 },
    { at: [8, 8] as Vec2, pause: 19, look: 2.6, scan: 0.5 },
    { at: [24, 26] as Vec2, pause: 4, look: 1.3 },
    { at: [40, 40] as Vec2, pause: 9, look: 0.9, scan: 0.4 },
    { at: [4, 30] as Vec2 },
    { at: [-30, 2] as Vec2 },
    { at: [-46, -7.4] as Vec2, pause: 12 },
  ],
  /** Escape route once he panics: motor pool, then out the service gate. */
  fleeRoute: [
    { at: [30, -20] as Vec2 },
    { at: [58, -40] as Vec2 },
    { at: [64, -46] as Vec2, pause: 2.6 },
  ],
  /** Seconds spent boarding before the vehicle departs. */
  boardSeconds: 2.6,
  /** Vehicle path out of the service gate. */
  vehicleRoute: [
    [64, -46] as Vec2,
    [30, -62] as Vec2,
    [-6, -80] as Vec2,
    [-6, -132] as Vec2,
    [-20, -240] as Vec2,
  ],
  /** Seconds from boarding to fully escaped. Doubles as the failure timer. */
  escapeSeconds: 19,
  /** Distinguishing appearance: pale linen coat over dark clothing. */
  variant: 20,
} as const;

// ---------------------------------------------------------------------------
// Cover. The AI queries these when it needs to break line of sight to a
// believed threat bearing. `height` is how much of a standing man it hides.
// ---------------------------------------------------------------------------

export interface CoverPoint {
  readonly at: Vec2;
  /** Metres of concealment: 1.0 hides a crouching man, 1.8 a standing one. */
  readonly height: number;
  /** Yaw the cover faces AWAY from — i.e. the protected side. */
  readonly facing: number;
  /** True if this cover also blocks bullets, not just sight. */
  readonly hard: boolean;
}

export const COVER_POINTS: readonly CoverPoint[] = [
  // Along the south wall — protects from the ridge (south-east).
  { at: [80, 80], height: 3.2, facing: 1.57, hard: true },
  { at: [40, 82], height: 3.2, facing: 1.57, hard: true },
  { at: [-20, 82], height: 3.2, facing: 1.57, hard: true },
  { at: [-70, 82], height: 3.2, facing: 1.57, hard: true },
  { at: [12, 80], height: 1.2, facing: 1.57, hard: true }, // gate sandbags
  // East wall.
  { at: [100, 50], height: 3.2, facing: 3.14, hard: true },
  { at: [100, 0], height: 3.2, facing: 3.14, hard: true },
  { at: [100, -50], height: 3.2, facing: 3.14, hard: true },
  // Building shadows — the north/west faces are safe from the ridge.
  { at: [26, 37], height: 3.6, facing: -2.4, hard: true }, // barracks south face
  { at: [-4, 50], height: 3.6, facing: -2.4, hard: true },
  { at: [-46, -29], height: 6.9, facing: -2.4, hard: true }, // admin north side
  { at: [-64, -22], height: 6.9, facing: -2.4, hard: true },
  { at: [-30, -26], height: 6.9, facing: -2.4, hard: true },
  { at: [52, -52], height: 4.8, facing: -2.4, hard: true }, // motor pool
  { at: [72, -52], height: 4.8, facing: -2.4, hard: true },
  { at: [-20, 63], height: 3.4, facing: -2.4, hard: true }, // store
  { at: [-70, 15], height: 7, facing: -2.4, hard: true }, // fuel tanks
  { at: [-72, 50], height: 3, facing: -2.4, hard: true },
  { at: [52, 15], height: 2.9, facing: -2.4, hard: true },
  // Courtyard clutter — soft cover only, breaks sight but not bullets.
  { at: [-2, 16], height: 1.3, facing: -2.4, hard: true }, // crate stack
  { at: [18, 2], height: 1.3, facing: -2.4, hard: true },
  { at: [34, -14], height: 1.2, facing: -2.4, hard: true },
  { at: [-16, -8], height: 1.6, facing: -2.4, hard: true },
  { at: [62, 34], height: 1.1, facing: -2.4, hard: true },
  { at: [-56, 20], height: 1.4, facing: -2.4, hard: true },
] as const;

/**
 * Places guards will check when searching. Ordered roughly by how obvious
 * they are, so the search reads as methodical rather than random.
 */
export const SEARCH_POINTS: readonly Vec2[] = [
  [92, 60], [92, 10], [86, -50], [40, 78], [0, 82], [-40, 76],
  [-88, 40], [-90, -50], [-46, -34], [0, 20], [30, 40], [64, -40],
  [-20, 56], [52, 18], [-70, 0], [20, -60],
] as const;

/**
 * Points of interest for environmental storytelling and the mission director.
 * Some are interactive (the generator), some are pure set dressing.
 */
export const POINTS_OF_INTEREST = {
  /** Shooting this cuts the compound floodlights and draws a guard. */
  generator: [-62, 34] as Vec2,
  /** Fuel tanks — a hit produces a loud rupture and a long-burning fire. */
  fuelTank: [-70, 22] as Vec2,
  /** The map table under the canopy — the HVT's reason for being outside. */
  mapTable: [8, 8] as Vec2,
  /** The escape vehicle. */
  vehicle: [64, -46] as Vec2,
  /** Antenna array — knocking it down disables the compound radio net. */
  commsMast: [-80, 40] as Vec2,
} as const;

// ---------------------------------------------------------------------------
// Terrain shaping control points. The heightfield generator blends these on
// top of the fractal base so the composition is authored, not accidental.
// ---------------------------------------------------------------------------

export interface TerrainFeature {
  readonly kind: 'plateau' | 'ridge' | 'mesa' | 'basin' | 'wadi';
  readonly at: Vec2;
  readonly radius: number;
  readonly height: number;
  /** Falloff exponent — higher gives harder edges. */
  readonly sharpness: number;
  /** Optional second point; ridges and wadis are elongated between the two. */
  readonly to?: Vec2;
  readonly width?: number;
}

export const TERRAIN_FEATURES: readonly TerrainFeature[] = [
  // The player's ridge, running roughly NNE–SSW to the south-east of the compound.
  { kind: 'ridge', at: [200, 380], to: [320, 250], radius: 150, width: 78, height: 37, sharpness: 2.1 },
  // Small plateau at the primary nest so the player has a flat firing platform.
  { kind: 'plateau', at: [262, 330], radius: 34, height: 36.4, sharpness: 3.4 },
  { kind: 'plateau', at: [228, 352], radius: 20, height: 34.8, sharpness: 3.2 },
  { kind: 'plateau', at: [240, 270], radius: 22, height: 24.9, sharpness: 2.8 },
  // Descent shelf toward the extraction wadi.
  { kind: 'ridge', at: [330, 340], to: [430, 425], radius: 120, width: 60, height: 16, sharpness: 1.5 },
  { kind: 'basin', at: [430, 430], radius: 46, height: 10, sharpness: 2.2 },
  // Distant mesas for silhouette and aerial perspective.
  { kind: 'mesa', at: [-520, -430], radius: 240, height: 96, sharpness: 4.5 },
  { kind: 'mesa', at: [-760, 180], radius: 300, height: 124, sharpness: 5 },
  { kind: 'mesa', at: [140, -640], radius: 260, height: 78, sharpness: 4.2 },
  { kind: 'mesa', at: [640, -520], radius: 300, height: 108, sharpness: 4.8 },
  { kind: 'mesa', at: [-260, 700], radius: 280, height: 88, sharpness: 4.4 },
  // Low dune swells breaking up the approach.
  { kind: 'plateau', at: [-200, 220], radius: 120, height: 7, sharpness: 1.4 },
  { kind: 'plateau', at: [180, 60], radius: 90, height: 5, sharpness: 1.3 },
  { kind: 'wadi', at: [430, 430], to: [560, 560], radius: 90, width: 34, height: -6, sharpness: 2 },
] as const;

// ---------------------------------------------------------------------------
// Mission script beats
// ---------------------------------------------------------------------------

export const MISSION = {
  name: 'LONGLINE',
  subtitle: 'OVERWATCH',
  /** Operator callsign shown on radio lines from the player's side. */
  playerCallsign: 'LONGLINE',
  handlerCallsign: 'ARBOUR',
  /** Seconds before the opening radio traffic begins. */
  introDelay: 1.5,
  /** Seconds the HVT has to be observed through optics before he is identified. */
  identifySeconds: 2.2,
  /** Metres — the HVT must be within this range to be identifiable. */
  identifyMaxRange: 720,
} as const;
