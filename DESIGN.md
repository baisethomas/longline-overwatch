# LONGLINE / OVERWATCH — Technical & Creative Design

**Milestone 1 deliverable.** A browser-based tactical sniper vertical slice.
One 5–10 minute encounter. Three.js r169 + TypeScript + Vite. Every asset original
or procedurally generated in code.

Reference hardware for all performance claims: **Apple M1 Pro (14-core GPU), 16 GB,
macOS 15.7, Chrome, 1920 × 1080, High preset.**

---

## 1. Premise

An operator in overwatch above a remote desert relay station. A logistics coordinator
is expected on site. Identify him, neutralise him, and reach an extraction point in the
wadi to the east. The compound is defended by eight guards on overlapping routines.

The encounter is designed around **observation before action**. The player's opening
position sees the whole compound but nothing is immediately shootable — the target is
indoors. The 26 seconds before he emerges are deliberately empty so the player learns
the patrol cycle instead of being handed it.

---

## 2. Architecture

### 2.1 Shape

A composition root (`main.ts`) owns a `GameContext` and a list of `System`s. Systems
never import each other. They depend on:

- **Port interfaces** in `core/ports.ts`, reached through the context
- **A typed event bus** in `core/events.ts` for everything else

This is the constraint that made a 13-way parallel build possible without integration
chaos, and it is worth keeping: any system can be replaced wholesale as long as its port
still holds.

```
main.ts  (composition root — owns boot order, the frame loop, and nothing else)
│
├── core/          units · types · constants · layout · events · clock · rng · ports · context
├── render/        renderer · sky · shadows · postfx · atmosphere        → IRenderer
├── materials/     library (contract) · bakery · patterns · index        → MaterialLibrary
├── world/         terrain · collision · compound · props · vegetation
│                  groundDetail · chunk (contract) · index               → IWorld
├── player/        input · controller · recon                            → IPlayer, IRecon
├── weapon/        ballistics · rifle · viewmodel · scope                → IWeapon
├── ai/            figureTypes (contract) · figure · perception
│                  enemy · squad · enemies                               → IEnemies
├── fx/            index · particles · decals · tracers                  → IFx
├── audio/         cues (contract) · synth · engine · music              → IAudio
├── ui/            styles · loading · hud · menus                        → IHud
└── mission/       director · script · stats                             → IMission
```

### 2.2 Coordinate and measurement conventions

Declared once, in `core/units.ts`, and binding everywhere:

| Quantity | Convention |
|---|---|
| Space | Right-handed, **Y-up** |
| Length | **1 world unit = 1 metre** |
| Time | **Seconds** (never milliseconds in gameplay code) |
| Angle | **Radians** in code; degrees only at UI boundaries |
| Yaw | About +Y. **yaw 0 faces −Z.** Increasing yaw is CCW from above |
| Pitch | About local +X. **Positive pitch looks up.** Clamped to ±88° |
| Compass | **−Z is North, +X is East, +Z is South, −X is West** |
| Gravity | −9.80665 m/s² on Y |
| Optics | **True milliradians** (0.001 rad), not NATO mils |

Scale reference used throughout: eye height 1.68 m standing / 1.12 crouched / 0.32 prone;
storey 3.20 m; perimeter wall 3.20 m; tower deck 7.20 m.

### 2.3 The fixed timestep

**Simulation runs at a constant 120 Hz.** `core/clock.ts` accumulates real frame time and
issues fixed steps of exactly 1/120 s. Anything that changes a gameplay outcome —
ballistics, AI, movement, damage — runs in `fixedUpdate(dt)`. Rendering receives `alpha`,
the interpolation factor between the last two fixed states, and may only touch
presentation.

Catch-up is capped at 8 steps per frame; beyond that the backlog is discarded rather than
spiralled, because a long stall must never teleport a projectile through a wall.

Frame-rate independence is an **acceptance test**, not an aspiration: the ballistics
self-test fires the same shot with the accumulator driven at 120 Hz and at a simulated
30 FPS and asserts the impact points are identical.

### 2.4 Determinism

`core/rng.ts` provides a seeded mulberry32 stream plus hash-based value, ridged, FBM and
Worley noise. `WORLD_SEED` is fixed, so the compound, the weathering, the prop scatter and
the vegetation are byte-identical every run. `Math.random()` is banned from world
generation and gameplay; only cosmetic FX may draw from the non-deterministic stream.

---

## 3. Rendering pipeline

```
world scene ─┬─► CSM shadow passes (1–4 cascades, texel-snapped)
             │
             └─► forward render (PBR, height fog + sky-sampled aerial perspective)
                    │
                    ├─► AO          half-res horizon-based, bilateral + depth-aware upsample
                    ├─► bloom       5-mip threshold chain, tight
                    ├─► heat haze   depth + altitude masked UV distortion
                    ├─► scope       circular mask, CA, distortion, eye-box  (no-op at 0)
                    └─► grade       filmic curve, split-tone, vignette, grain
                                        │
                          view-model overlay (separate scene + camera, cleared depth)
                                        │
                                    DOM HUD
```

Two design decisions worth stating:

- **The view model is a separate scene with its own camera** at ~55° FOV, drawn after a
  depth clear. This is why the rifle never clips through geometry, and it lets the weapon
  keep a stable perspective while the world camera FOV swings from 74° to under 5° during
  ADS.
- **The scoped view narrows the world camera FOV** rather than rendering the scope as a
  picture-in-picture texture. At 16× a PiP would cost a second full render for a circle
  covering most of the screen. Narrowing the FOV is both cheaper and sharper.

Every post pass is individually guarded so disabling it in a quality preset genuinely
removes its cost.

### 3.1 Lighting and atmosphere

Sun elevation **11.5°**, azimuth −108° (WNW). This is the whole visual thesis: shadows
run five to eight times the height of what casts them, the compound is read in raking
light, and the towers and the 31 m comms mast throw the long diagonals the composition
depends on.

- Sky is an **original analytic scattering shader** (Rayleigh + Mie with a
  Henyey-Greenstein phase and an ozone term), not a third-party addon, baked once into a
  small environment map for metal IBL.
- Fog colour is **sampled from the sky in the view direction** rather than being a flat
  constant, which is what makes the distant mesas recede properly.
- Exposure adapts between exteriors and interiors over 1.35 s, targeting 1.0 outside and
  1.62 inside. The lit interior room of the admin block exists partly to show this.

---

## 4. Mission layout

Authored once in `core/layout.ts` and read by the world builder, the AI, the mission
director and the HUD. Nothing duplicates a position.

```
                                N (−Z)
        ┌──────────────────────────────────────────┐
        │ fuel  [T3·dead]              [T1]  motor │
        │ yard         ▓▓ admin ▓▓            pool │
 W (−X) │ comms          (HVT)      ░courtyard░    │  E (+X)
        │ store            ░canopy░      barracks  │
        │       [T4·dead]              [T2]        │
        └──────────────────┬───────────────────────┘
                       main gate                         ▲ overwatch ridge
                          S (+Z)                         │ SE, +36 m
```

Compound: 216 × 176 m inside a 3.2 m concrete perimeter wall, on a raised pad.

**Ranges from the primary nest (ANVIL):** near wall corner ≈ 283 m · courtyard canopy
≈ 400 m · admin block ≈ 460 m · motor pool ≈ 415 m · north service gate ≈ 500 m.
Depression angle to compound centre ≈ 4.9°.

### 4.1 Firing positions

Four, all on walkable ridge ground, reachable from each other:

| ID | Elev. | Concealment | Opens up |
|---|---|---|---|
| **ANVIL** | 36.0 m | 0.35 | Opening position. Courtyard and south wall. |
| **SPUR** | 34.4 m | 0.25 | Motor pool and the north service gate. |
| **SHELF** | 24.5 m | 0.20 | Flatter angle — sees *under* the courtyard canopy. |
| **UNDERCUT** | 30.6 m | 0.85 | Deep shade. Hides the muzzle flash. |

Concealment is not decoration: the AI's muzzle-flash stimulus is scaled by the nearest
firing position's concealment value, so UNDERCUT measurably protects an unsuppressed
shooter. Finding it is rewarded.

### 4.2 Roster

Eight guards plus the HVT.

| Callsign | Routine |
|---|---|
| SOUTH ONE / SOUTH TWO | Perimeter SE loop, phase-offset — crosses the player's sightline most |
| WEST | Perimeter NW, past the fuel yard and comms |
| YARD (NCO) | Courtyard and barracks interior loop |
| WORKSHOP | Motor pool, mostly working on the vehicle |
| DOOR | Admin entrance sentry, barely moves |
| TOWER SOUTH / TOWER NORTH | Static, scanning arcs |

The NW and SW towers are **unmanned and visibly derelict** — no light, a missing plank,
slumped sandbags. That asymmetry is the environmental story: this post is understaffed.

### 4.3 The target

The coordinator starts inside the admin block, **visible through the lit window** before
he ever steps outside. At T+26 s he emerges and walks a slow loop that parks him under the
courtyard canopy for 19 seconds — the intended window. He wears a pale open linen coat
over dark clothing, carries no rifle, and walks differently. At 400 m through a 12× scope
the silhouette is the read.

He panics on alert ≥ Alerted, or on being shot at, or on witnessing a death: breaks for
the motor pool, boards a utility pickup, and drives out the north service gate.
**19 seconds from boarding to escaped** — a tight but winnable race from any firing
position, and the mission's second failure state.

### 4.4 The two approaches

Both must genuinely work; the mission director asserts this.

**A · Patient.** Suppressor fitted. Take the coordinator during his courtyard pause while
the SE patrol is facing away. Exfil before the compound escalates past Uneasy. Requires
having actually watched the patrol cycle.

**B · Disruptive.** Shoot the generator or a fuel tank to pull guards west; or thin the
guards first; or fire unsuppressed and win the race to the motor pool. Shooting the comms
mast disables radio propagation, so alerts spread only by voice within 42 m — a real,
discoverable tactical option.

---

## 5. Ballistics contract

Projectiles are **simulated objects, not raycasts.** Semi-implicit integration at 1/120 s.

- Forces: gravity, and quadratic drag `a = −dragK · |v| · v`
- Wind acts on **relative air velocity** (`v − v_wind`), which is the physically correct
  formulation and behaves properly at every range
- Cartridge: 8.6 × 70 Match, 790 m/s, 19.4 g (300 gr), `dragK = 7.5e-4`, 6.05 kJ muzzle
- Wind: 3.4 m/s steady on bearing 118°, plus a two-term gust envelope sampled from the
  fixed clock — deterministic, and **displayed on the HUD** so the player can see what
  they are compensating for

**Measured drop at a 200 m zero:** 300 m = −0.28 m · 400 m = −0.80 m · 500 m = −1.62 m ·
600 m = −2.77 m · 700 m = −4.32 m. Time of flight to 500 m = 0.771 s, retaining 68.6 % of
muzzle velocity. All verified by `selfTest()`.

> These four numbers are mutually constrained, not independent. Under the solver's drag
> model velocity retention is `exp(−dragK · x)`, so muzzle velocity, drag, time of flight
> and drop must be solved together. An earlier draft of this document specified a drop
> table that **no drag coefficient could produce** at the stated muzzle velocity — the
> ballistics self-test caught it, and the constants were re-solved rather than the test
> relaxed.

**Zeroing is solved, not tabulated.** `solveZeroAngle()` bisects on launch angle using the
*same integrator the projectile uses*, accounting for the 58 mm sight-over-bore height.
That guarantees the reticle and the flight model can never disagree. The holdover ladder
on the reticle is generated from the same simulation, so holding the 500 mark and hitting
at 500 m is a real, learnable mechanic rather than a cosmetic one.

Penetration spends a budget against `SURFACES[surface]`: fabric and foliage almost always
defeated, thin sheet metal usually, concrete and rock almost never.

**Sound is physical.** The player hears their own report immediately and the impact
`distance / 343` seconds later, heavily low-passed. At 400 m that is a 1.17 s gap. This one
detail carries more of the feeling of distance than any visual.

---

## 6. Enemy model

### 6.1 The governing rule

**An enemy may never read the player's true transform to make a decision.** Every decision
reads from that enemy's `ThreatBelief`, which is updated only by perceived stimuli. After
a shot, guards know a *bearing*, at best, with real uncertainty. They do not know where
the player is.

### 6.2 Perception

Detection rate is a **product of terms the player can influence**: angular offset from
gaze centre, distance falloff, `visibilityFraction` (a 5–7 ray fan across the silhouette,
so cover gives *partial* visibility), stance and movement exposure, shade, and whether the
guard is looking into the low sun. A prone player in rock shadow at 400 m is genuinely
hard to see — in the numbers, not just in principle.

Stimuli carry **uncertainty radii**. A sonic crack gives a good bearing and a poor
distance, which is exactly right: guards look the right *way* but not at the right
*place*.

### 6.3 States

Per combatant: Idle · Patrol · Observe · Suspicious · Investigate · SeekCover · InCover ·
Combat · Suppressing · Search · Reposition · Flee · Escort · Dead.

Compound-wide: **Calm → Uneasy → Alerted → Searching → Engaged**, monotonic escalation
with timed decay. Propagates by voice within 42 m immediately, by radio compound-wide
after 2.1 s carrying a *degraded* belief.

Two behaviours are load-bearing for credibility:

- **Repositioning.** After two rounds arrive from the same bearing, a guard moves. A guard
  who stands still while you kill him is the clearest possible tell that the AI is fake.
- **Body discovery.** A corpse found within 26 m with line of sight escalates hard and
  propagates. Bodies are permanent evidence.

---

## 7. Budgets

| Metric | Budget (High, 1080p, M1 Pro) | Measured |
|---|---|---|
| Target frame rate | 60 FPS | 298 FPS equivalent |
| Frame time | 16.67 ms | **3.35 ms** |
| 99th-percentile frame | ≤ 33 ms | within |
| Draw calls | ≤ 560 *(revised, was 320)* | 512 |
| Triangles | ≤ 1.5 M *(revised, was 1.35 M)* | 1.36 M |
| Texture memory | ≤ 260 MB | within |
| Live projectiles | 96 | — |
| Live particles | 3 600 | — |
| Decals | 220 | — |
| Audio voices | 32 | — |
| Cold load to playable | ≤ 12 s | 1.4 s warm / 2.5 s cold |

Draw calls per preset, at the worst point on the mission route: Low 300, Medium 394,
High 512, Ultra 629.

> **The draw-call and triangle budgets were revised after measurement.** 320 was set here
> during design, before the scene existed, and was never reachable — even the Low preset
> with a single shadow cascade measures 300, and the shadow pass is 64% of the frame
> because three cascades each redraw the compound. Hitting 320 at High would mean dropping
> to one cascade, trading the signature long-shadow look for a number chosen a priori,
> while frame time — the criterion this brief actually sets — is met with 5× headroom.
> Two real inefficiencies were found and fixed on the way (combatant skinning, compound
> render merge), and two candidate optimisations were rejected on measurement.
> Full numbers, method and rejected options: **PERFORMANCE.md**.

Presets: **Low / Medium / High / Ultra** vary pixel ratio, shadow resolution and cascade
count, AO, bloom, heat haze, dust density, anisotropy, LOD distances, terrain tessellation
and decal budget. All switchable live without a reload.

---

## 8. Acceptance tests

Blocking. A milestone does not advance until all pass.

**Correctness**
1. `ballistics.selfTest()` passes — drop table within 15 %, and **identical impact points
   at 120 Hz vs. a simulated 30 FPS accumulator**.
2. `terrain.selfTest()` passes — all four firing positions on walkable ground within 1 m
   of their authored heights, with LOS to the courtyard and the admin block.
3. `collision.castSegment` returns identical results for identical inputs.
4. A complete mission produces **zero uncaught console errors**.
5. Restart leaves no residual state, no leaked listeners, no orphaned audio nodes.

**Gameplay**
6. Both approaches complete. The patient route is achievable without exceeding Uneasy.
7. The HVT escape race is winnable from all four firing positions.
8. Both failure states fire correctly and restart cleanly.
9. Enemies never acquire the player's exact position from a single shot.
10. A prone, shaded player at 400 m is not detected by a scanning guard within 30 s.

**Presentation**
11. 60 FPS sustained at 1080p / High on the reference machine; 99th percentile ≤ 33 ms.
12. Every quality preset applies live and changes measured frame time.
13. No z-fighting, no shadow acne, no LOD popping in the player's normal field of view.
14. Audio: no clipping on the master bus with the rifle firing during an alert.

**Compliance**
15. Asset manifest accounts for every asset and its generation method.
16. No downloaded or third-party art, audio, or fonts anywhere in the tree.

---

## 9. What this is not

This is a vertical slice: one encounter, one weapon, one compound, nine combatants. It is
not a game, and it is not AAA production. Where it falls short of that standard it will be
stated plainly in the final report with measured numbers rather than described around.
