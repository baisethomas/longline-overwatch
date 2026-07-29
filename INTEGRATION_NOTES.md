# Integration contracts and open risks

Working notes for the composition root (`src/main.ts`). Anything here is a place two
independently-built systems can silently disagree — which is the failure mode a
parallel build is most prone to. Each item is either RESOLVED or OPEN.

---

## R1 — Zero elevation could be applied twice · **RESOLVED**

`rifle.ts` landed with `applyZeroElevation` defaulting to **false** and a comment naming
the exact hazard: setting it true without also clearing
`ballistics.applyZeroToPlayerShots` "applies the zero twice and every round flies high."
It emits the un-elevated `_boreDirection` on `shot.fired`, which is precisely what
Ballistics expects. Two systems built independently against the same written contract,
and they agree. No integration change needed — but do not flip either flag in isolation.

Original analysis, kept because the failure mode is subtle:



`Ballistics` subscribes to `shot.fired` itself and applies the zero elevation internally,
reading `ctx.weapon.snapshot.zeroDistance`. Its contract is:

> `shot.fired.direction` must be the **line of sight** — un-elevated. `.origin` is the
> muzzle, assumed ~`RIFLE.sightHeight` below the sight line.

But the rifle workstream was briefed with *"the bore direction must be pitched up by the
zero angle from the ballistics module."* If the rifle also elevates, **every shot gets the
zero applied twice** and will fly high by exactly the zero angle — roughly 2 mrad, or
1.4 m high at 700 m. It would look like a subtle "the gun shoots high" bug, not an
obvious break.

**Resolution at integration:** inspect `rifle.ts`. If it elevates the bore, set
`ballistics.applyZeroToPlayerShots = false`. If it emits the raw aim direction, leave the
default. Verify empirically: a shot at a 400 m target with a 400 m zero must land on the
crosshair, not above it.

## R2 — Nothing is hittable until the AI registers hitboxes · **OPEN, HIGH**

`registerHitboxProvider(fn)` is a module-level hook in `weapon/ballistics.ts`. Until the
AI calls it, projectiles collide with static world geometry **only** — every shot passes
straight through every combatant. Ballistics exports `castSegmentAgainstFigureZones()` to
make the provider ~3 lines.

**Resolution at integration:** confirm `ai/enemies.ts` calls it during construction, and
that `main.ts` passes `null` on teardown so a restart cannot leak a stale provider.

## R3 — Sonic cracks are tested against the player's ear only · **OPEN, MEDIUM**

`CRACK_STIMULUS_RADIUS` (14 m) is defined in `constants.ts` and consumed by nobody.
Ballistics only emits `bullet.crack` for the player's ear, so a guard will never receive a
crack stimulus from a round passing near *him*. The AI was briefed to react to exactly
that, and it's the mechanic that makes guards "look the right way but not the right place".

`bullet.impact` proximity covers most of the intended behaviour (a round striking near a
guard is a strong stimulus). The gap is the genuine **near miss that hits nothing** — which
is precisely the case worth having.

**Resolution:** either add a listener-registration hook to ballistics, or have the AI
derive it from the projectile list. Decide at integration; do not leave it silently dead.

## R4 — `moveCapsule` position convention · **RESOLVED**

`position` is the capsule **base (feet)**, `height` is the full capsule height. Player
controller assumes this; collision implements it. Verified by the collision self-test:
capsules dropped onto the compound pad settle at exactly 0.350 m with 0.0000 mm jitter.

## R5 — Terrain LOD needs an explicit viewer · **RESOLVED**

`Terrain.setViewer(object)` must be called once at boot or LOD never updates and the whole
heightfield renders at max tessellation. `World.setViewer()` forwards it; `main.ts` must
call it with the player camera after the player exists.

## R6 — Input must bracket every fixed step · **RESOLVED, must not regress**

`input.beginFixedStep()` before the systems' `fixedUpdate`, `input.endFixedStep()`
immediately after — *inside* the clock's step callback. Without it, mouse deltas are never
latched and no action ever reads as pressed. Silent total-input-failure if missed.

## R7 — Ballistics has no `frameUpdate` · **RESOLVED**

Fixed-step list only. Use `interpolatePosition(p, alpha, out)` for render-side tracer
positions.

## R8 — Penetrating rounds emit two impacts · **RESOLVED**

Entry (carries `enemyId`/`zone`) and exit (`enemyId` undefined, normal along travel). FX
should render both. Stats must not double-count a hit — count `enemyId !== undefined` only.

---

## Verified measurements

| Check | Result |
|---|---|
| Ballistics self-test | 11/11 pass |
| Frame-rate independence (120 Hz vs 30 FPS accumulator) | impact points differ by **0.00e+0 m** |
| Holding the 500 m mark at 500 m | 0.0 cm from aim point |
| Ballistics cost | 28.9 µs/step with all 96 pool slots live; allocation-free |
| Terrain: firing positions vs authored height | within 0.13 m, slopes 4.9–5.9° |
| Compound pad flatness | 0.0000 m variation |
| Collision determinism | castSegment bit-identical across repeats |
| Capsule settle jitter | 0.0000 mm |
| World build cost | 152 ms geometry + 69 ms collision bake |
| Draw calls | 158 / 320 budget |
| Triangles | 565k / 1350k budget |

## Known measurement trap

`hasLineOfSight(a, b)` and `visibilityFraction(a, b)` return *occluded* when `b` sits
inside solid geometry, because the ray hits the target's own surface. This is correct for
their intended use (eye-to-eye between characters, where neither endpoint is solid) but
makes them useless for asking "can I see this building?". To test a **static object's**
exposure, cast the full segment and check whether the hit fraction is ≳ 0.95 — that means
the only thing stopping the ray was the target itself.

An earlier pass through this file recorded the generator, the fuel tanks and the motor-pool
vehicle as invisible from every firing position. Two of those were this artifact. The
generator was genuinely occluded (ray stopped at 90.1 % on the admin block) and was moved;
the vehicle was always visible.
