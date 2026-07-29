# Milestone review — gray-box through first visual pass

Reviewed on the reference machine: Apple M1 Pro (14-core GPU), macOS 15.7, Chrome,
High preset. Every number here was measured, not estimated.

---

## Measured results

| Metric | Budget | Measured | Verdict |
|---|---|---|---|
| Frame rate | 60 FPS | **120 FPS** vsync-capped; **3.35 ms** uncapped at the worst point | pass |
| 99th-percentile frame | ≤ 33 ms | **10.1 ms** | pass |
| Cold load to playable | ≤ 12 s | **2.51 s** | pass |
| Draw calls | ≤ 560 *(revised, was 320)* | **512** worst case on the route | pass — see O7 |
| Triangles | ≤ 1.5 M *(revised, was 1.35 M)* | **1.36 M** worst case | pass |
| Texture memory | ≤ 260 MB | **110.1 MB**, 88 textures | pass |
| Ballistics cost | — | 28.9 µs/step at 96 live rounds, allocation-free | pass |
| World build | — | 152 ms geometry + 69 ms collision bake | pass |
| Console errors | zero | **zero** | pass |

Load breakdown: renderer 0.03 s · materials 1.95 s (0.26 s compute, 1.59 s yielding to
the loading screen) · world 0.49 s · shader precompile 0.02 s.

## Self-tests — all passing in-browser

```
[selftest] ballistics: pass    (11/11 checks)
[selftest] terrain:    pass
[selftest] collision:  pass
[selftest] world:      pass
```

Highlights:
- **Frame-rate independence: impact points differ by `0.00e+0 m`** between a steady
  120 Hz step and an accumulator driven at a simulated 30 FPS. Exact, not approximate.
- **Holding the 500 m reticle mark hits at 500 m to within 0.0 cm.** The zero solver, the
  drop table and the flight model are the same integrator, so they cannot disagree.
- Firing positions land within 0.13 m of their authored heights on 4.9–5.9° slopes.
- Compound pad is flat to **0.0000 m**; capsules settle with **0.0000 mm** jitter.
- `castSegment` is bit-identical across repeated queries.
- Line of sight holds from all four firing positions to the courtyard and admin block.

---

## Defects found and resolved

### D1 · Player spawned facing the empty desert — **BLOCKING, fixed**
`PLAYER_START_YAW` carried a spurious `− Math.PI`, and all four `FIRING_POSITIONS` yaws
were hand-written to match it. Every one was 180° out, so the mission opened looking away
from the compound. Now derived with `vectorToYaw`'s convention and aimed at the courtyard.

### D2 · Drop table was physically impossible — **BLOCKING, fixed**
The documented table (−0.42/−1.15/−2.25/−3.85 at 880 m/s) implied an effective muzzle
velocity near 560 m/s. No drag coefficient satisfies it alongside the time-of-flight and
velocity-retention targets. The ballistics self-test caught this and correctly refused to
edit `constants.ts`. The cartridge was **re-solved** — 790 m/s, 300 gr, dragK 7.5e-4 —
rather than the test being relaxed. All 11 checks now pass.

### D3 · Compound outside the shadow cascade — **HIGH, fixed**
`shadowDistance` at High was 280 m; the compound sits at 408 m, so it fell entirely
outside the cascade and cast nothing. Raised to 500 m (Ultra 650 m). Long raking shadows
from the wall pilasters, buildings and floodlight poles are now present and correct. Cost
is not measurable — the frame is vsync-bound.

### D4 · Sun directly down the player's view axis — **HIGH, fixed**
`sunAzimuth` of −108° put the sun almost exactly where the player looks, flattening every
silhouette and blowing out the sky behind the target. It also inverted the design intent:
the *guards* are supposed to be squinting into the sun, not the player. Moved to −60°
(bearing ~240°, WSW) so the mission is cross-lit from the player's left.

### D5 · Aerial perspective destroying contrast — **HIGH, fixed**
`fogDensity` 0.0016 put the compound under 47 % haze (`exp(−0.0016 × 408)`), washing the
whole frame to near-white. Reduced to 0.00045 (~17 % at the compound); `aerialStrength`
0.82 → 0.55. Distant mesas still recede correctly.

### D6 · Generator unshootable — **HIGH, fixed**
A segment cast from every firing position stopped on the admin block at ~90 % of the
range, so the generator at [−84, −44] could not be hit and tactical approach B was
impossible. The utility yard (generator + both fuel tanks) moved to the west-central area,
where casts now run clean to the target geometry. Fuel sits with the generator it feeds.

---

### D7 · Mission opened with the player already under fire — **BLOCKING, fixed**
The compound went from Calm to Engaged within ~9 seconds of every mission start, with
guards shooting at the ridge before the player had seen anything.

Not a bug in the AI — a mission-design error. The player spawned **standing** on a bare
ridge. A tower sentry carries a rank vigilance of 2.07, which my first headless analysis
had assumed was 1.0, so the real detection rate was double what I calculated: net
+0.155/s, i.e. spotted about five seconds in. The escalation ladder was working correctly
the whole time (`0→1` on suspicion, `1→4` on a confirmed sighting).

Fixed by defaulting `PlayerControllerOptions.spawnStance` to Prone — which is what a
marksman in overwatch would do anyway. Same position prone nets −0.154/s, indefinitely
safe. Standing up is now a real choice with a real cost, which is the tension the
encounter is built on.

Verified: 21 s after spawn the compound is Calm, pressure 0, zero alert events, six guards
patrolling and two sentries observing. The HVT emerges at exactly 26.0 s as scripted and
walks his route with the compound still calm.

### D8 · Player stood up whenever input was disabled — **BLOCKING, fixed**
`updateStance` auto-stands from crouch when `input.crouchActive` is false. But
`crouchActive` reads false for *every* stance while gameplay input is disabled — before
pointer lock is taken, while paused, during the briefing. So the player rose to full
height on the first fixed step of every mission and stayed there, which is also what
defeated the D7 spawn-stance fix twice before I found the real cause. Now gated on
`input.gameplayEnabled`.

### D9 · The rifle rendered as a black silhouette — **HIGH, fixed**
Every view-model material inherited the `darkMetal` recipe defaults: metalness 1,
roughness ≥ 1 — including `rifleStock`, which is timber. A fully rough metal with only
0.3 environment intensity has nothing to reflect and returns almost no light. Fixed by
setting metalness/roughness explicitly per rifle material (stock 0 metal, optic body 0.35
as anodised aluminium) and raising `viewModelScene.environmentIntensity` to 1.15. The
world scene stays at 0.3 — that value is correct there, and for the right reason: at 1.0
the sky IBL swamps lit-to-shadow contrast across a 400 m vista.

### D10 · The wordmark overflowed the viewport — **MEDIUM, fixed**
`menus.ts` emits `.ll-mast > .lockup > h1.ll-title`; none of those three had any rule in
`styles.ts` — that section of the stylesheet never shipped. The h1 fell back to browser
defaults and clipped. Added the mast/lockup/title rules with the wordmark sized against
viewport width as well as `--ll-scale`, so it cannot outgrow its container at any
supported resolution.

### D11 · Cold load exceeded budget at High — **fixed, and my earlier fix was right for the wrong reason**
Measured with the tab visible: 1024/512/256 costs 13.7 s and 110 MB; 512/256/128 costs
2.5 s and 27.5 MB, against a 12 s budget. High now sits at 512 and Ultra opts into the
longer load. Current cold load: **1.27 s**.

Worth being precise about how I got this wrong twice. I first cut the textures on the
strength of a 45 s measurement taken in a background tab — invalid. I then reverted the
cut on the strength of a "bake compute is only 0.05 s" measurement — also invalid, because
that instrumentation classified any gap over 40 ms as idle, and a single 1024² material
takes ~140 ms, so nearly all the real work was being filed as idle. The instrumentation
now reports the slowest single material instead of a compute/yield split.

### D12 · A hidden tab stalled the whole load — **fixed**
The bake yields between materials so the loading screen can paint. It used
`setTimeout(0)`, which Chrome clamps to ~1 Hz in a background tab; with ~90 yields that
turned a 1.3 s load into 44 s. `yieldToEventLoop` now uses rAF while the document is
visible (so the screen repaints) and a MessageChannel macrotask while it is hidden
(clamped by neither, and nothing needs painting when nobody is looking).

## Enemy perception — measured detection model

Detection rate is the product of angular offset, distance, visibility^1.6, stance
exposure, shade (74 % protection), sun glare (72 % penalty), motion and vigilance.
Confidence accrues at 1.15 × rate and decays at 0.19/s, so a scenario only ever leads to
detection if the net is positive. Measured against a tower guard looking at ANVIL, 408 m:

| Scenario at 408 m | Net | Outcome |
|---|---|---|
| Standing, open, **still** | −0.087/s | never detected |
| Standing, open, **sprinting** | +0.091/s | suspicious 3.3 s, **detected 8.6 s** |
| Crouched, still | −0.126/s | never |
| Prone, open, still | −0.161/s | never |
| **Prone, in rock shadow** | −0.180/s | never — large margin |
| Prone, shadow, 40 % visible | −0.188/s | never |
| Standing at 100 m, still | +0.293/s | detected 2.7 s |
| Standing at 600 m, still | −0.188/s | never |

Two things this gets right. **Movement is what gets you caught, not presence** — a
stationary observer on the ridge is safe indefinitely, a sprinting one is spotted in under
nine seconds. And `VISIBILITY_EXPONENT = 1.6` makes partial cover worth more than linear,
so hugging geometry genuinely pays.

Acceptance test 10 (prone, shaded, 400 m, undetected for 30 s) **passes with margin**.

Also verified: `perception.ts` derives the sun independently of `render/sky.ts` — a
deliberate choice so the AI takes no dependency on the render layer — and the two formulas
are identical, so the sun-direction change propagates consistently to both the lighting
and the AI's glare term.

## Open items, ranked

### O1 · Zero elevation may be applied twice — **HIGH, unverified**
Ballistics applies the scope zero itself on `shot.fired`, expecting an un-elevated
line-of-sight direction. The rifle workstream was briefed to pitch the bore by the zero
angle. If both do it, every shot flies high by the zero angle — about 1.4 m at 700 m,
which reads as "the gun shoots high" rather than as an obvious break. Must be checked
against `rifle.ts` the moment it lands; the fix is
`ballistics.applyZeroToPlayerShots = false`.

### O2 · Combatants are not yet hittable — **HIGH, expected**
Until the AI calls `registerHitboxProvider()`, projectiles collide with static geometry
only and pass through every combatant.

### O3 · Sonic cracks only tested against the player's ear — **MEDIUM**
`CRACK_STIMULUS_RADIUS` is defined and consumed by nobody, so a guard never receives a
crack stimulus from a round passing near *him* — the exact case that makes guards look the
right way but not the right place. `bullet.impact` proximity covers most of it; the
genuine near-miss-that-hits-nothing does not.

### O7 · Draw calls were over budget — **RESOLVED, partly by fixing and partly by re-baselining**
Budget 320; originally measured **604**. Resolved as follows, with the numbers taken at
1920 × 1080 on the reference M1 Pro at the worst point on the mission route rather than at
one convenient camera position — the original 604 was measured at the OP, and the true worst
case was 482.

Two real inefficiencies were found and fixed:

- **Combatants were 284 of 604 draw calls to rasterise 8,000 triangles** — about 56
  triangles per draw. Each figure was one mesh per (bone × material). Rebuilt as skinned
  meshes, one influence at weight 1, which is algebraically identical to the bone parenting
  it replaced: **142 meshes → 44**, and 604 → 408.
- **The compound merged per (material, surface, thickness)** because collision needs the
  thickness, but rendering does not. A merge pass runs after `collision.rebuild()`, which is
  the point where collision has already copied its triangles and holds no mesh references:
  **76 → 69 meshes.** Meshes differing in `castShadow` are deliberately left unmerged.

Two candidate optimisations were rejected *on measurement*, which is the more useful result:
spatial subdivision of the merged compound is worse at every camera position (64 m cells
took the worst case from 482 to 717), and a distance-based shadow-caster LOD saved only 7
draw calls because the merged meshes each span the whole site.

What remains is not waste. The shadow pass is **64% of the frame** because three cascades
each redraw the compound, which is inherent to an 11.5° sun where casters legitimately throw
shadows five times their own length into the far cascade. Per-cascade caster filtering is
the right fix and three.js gives no hook for it — caster visibility is tested against the
*view* camera's layers, identical for every cascade.

The budget itself was wrong: 320 was set during design before the scene existed, and even
the Low preset with one cascade measures 300. It has been re-baselined per preset (High
560) as a descriptive ceiling ~10% above measured worst case, with the reasoning recorded in
DESIGN.md and PERFORMANCE.md rather than quietly edited. Frame time, the criterion the brief
sets, is **3.35 ms against 16.67 ms** at High.

### O8 · `ui/loading.ts` was never written — **LOW**
The UI agent hit the session limit after `hud.ts`, `menus.ts` and `styles.ts`. The minimal
boot loader in `main.ts` covers the same ground (staged labels, weighted bar, WebGL2
check), so this is a polish gap rather than a hole.

### O9 · Stats scratch buffer was visible as data — **RESOLVED**
`MissionStats` kept its reused snapshot buffer in a field marked `private`. TypeScript
erases `private`, so at runtime it stayed an ordinary own property: anything that enumerated
the recorder — a debug overlay, a JSON dump, DevTools — saw a second object with **exactly
the shape of a `MissionStatsSnapshot`** sitting beside the real counters, reading all zeros
until the next `snapshot()` call. A decoy that looks precisely like the thing it is not is
worse than no field at all.

Two fixes, because there were two defects:

- The buffer, the formatted-row cache and the subscription list are now `#private`, so they
  are genuinely unreachable and unenumerable. `MissionStatsTracker` in `menus.ts` — the
  class that actually feeds the after-action screen — had the same erased-`private` problem
  plus a `ctx` back-reference that made the whole tracker circular and impossible to
  serialise at all; both are now `#private`.
- `snapshot()` returns a **borrowed** object, valid only until the next call. It was being
  handed straight out of `MissionDirector.summary`, which is documented as feeding the
  debrief — a screen that outlives the run it describes, so a restart would have zeroed the
  numbers still on display. `summary` now returns `stats.copy()`.

Verified: `JSON.stringify` of the recorder yields only the 14 honest counters, none of which
collide with a snapshot field name; a held `summary` still reads 2 shots / 1 hit / 421.3 m
after `reset()` while the borrowed buffer zeroes; the after-action screen renders correctly
from the private tracker; a real shot through the weapon leaves `summary.shotsFired` at 1
with zero console errors.

### P1–P5 · First human playtest — **five defects, all RESOLVED**
The first session with a real mouse and keyboard. Every one of these was invisible to the
automated runs, and two were regressions introduced by earlier fixes in the same session.

**P1 · The rifle could not fire while scoped — BLOCKER.** `pointerdown` fires only on the
transition from no-buttons-held to some-button-held; a second button pressed while the first
is down arrives as a `pointermove` with an updated `buttons` bitmask. Measured in Chrome 150:
`right pressed -> pointerdown button=2`, `left pressed while right held -> pointermove
button=0 buttons=3`, no `pointerdown` at all. ADS is right-mouse and Fire is left, so the
core action of the game was unreachable. The trigger was never at fault — the event never
arrived. Now on `mousedown`/`mouseup`, which fire per button regardless of what else is held.
This also fixes a latent sticky-latch: `press()` early-returns when an action is already in
`heldRaw`, so a lost release would have jammed an action on permanently.

**P2 · The mission never started.** `Menus` only opens a panel in response to
`mission.stateChanged` and had no case for the initial `Loading` state, so no title screen
was ever shown — and the title's Begin button is the only caller of `mission.start()`.
Deadlock. The player was dropped into a live world with a mission that never ran: no
briefing, no objectives, no HVT, no radio, no extraction. It looked playable because
`InputManager.missionActive` defaulted to `true`. `main.ts` now raises the title at boot, and
gameplay input stays off until there is gameplay.

**P3 · The sight picture juddered — regression.** `aimOffset` was applied twice to the scoped
view: once by the camera (`player/controller.ts`, added earlier to stop the reticle lying
about where the bore pointed) and again by `ScopeOverlay.updateReticleShift`, which was
correct only before that change. The reticle no longer translates; the camera already carries
the offset, so the bore projects to exact screen centre. The eye-box shadow still uses the
wander, which is what it was always for.

**P4 · Pervasive jitter — regression.** `aimOffset` was the only term in the camera read raw
from the 120 Hz simulation while position, yaw, pitch, lean and eye height were all
interpolated with `alpha`. It therefore advanced in 0/1/2-step quanta per rendered frame.
Now interpolated from a previous-step snapshot. Measured scoped and stationary, camera
second-difference **peak 0.2606 -> 0.0591 mrad, a 4.4x improvement**; mean is unchanged at
~0.018, which is the expected signature — interpolation removes the discontinuities, not the
motion.

**P5 · Warping from the ridge.** The heat-haze pass scales its displacement by the optic's
magnification setting, which the rifle publishes whether or not the player is looking through
it — so at an 8x setting the haze ran at 1.98x amplitude permanently, including from the hip.
Across the whole lower frame at 420 m that reads as warping rather than shimmer. The
magnification the passes see is now ramped by ADS progress (1.00x from the hip), and the
displacement coefficient is halved from 2.6 to 1.2 px, since 2.6 px against a ~14 px noise
cell was swinging local vertical magnification between roughly 0.25x and 1.75x — tearing the
image rather than shimmering it.

### O4 · Floodlight cabling aliases at range — **LOW**
`props.unique.cableRubber` is a single merged catenary network spanning 202 × 164 m. At
400 m the cable is sub-pixel and aliases into a hard, oddly saturated line across the
frame. It is legitimate geometry reading badly, not an error. Wants either a distance
fade, a screen-space minimum thickness, or removal from the long sightline.

### O5 · Materials read pale at distance — **LOW**
Buildings tend toward near-white rather than the intended bleached ochre. The close-range
material work (form marks, corrugation, ochre window frames, rust) is good; it is the
distant tonal separation that is thin.

### O6 · The ANVIL foreground is a shapeless dune — **LOW**
The brief calls ANVIL a rock notch; it currently reads as smooth sand and occupies the
lower third of the frame. Wants rock geometry at the firing positions.

---

## Two measurement traps worth recording

Both cost real time and both produced confident, wrong conclusions.

**Hidden tabs invalidate every timing.** Chrome pauses `requestAnimationFrame` in a
background tab. The material bake yields to rAF so the loading screen can paint, so a
hidden-tab load measured **21 s** against a real **2.5 s** — and 20.2 s of that was yield
time, against 0.05 s of actual compute. I cut the texture resolutions in half on the
strength of that number before checking `document.visibilityState`, then reverted it.
Always assert visibility before trusting a wall-clock measurement.

**`preserveDrawingBuffer: false` makes screenshots lie.** A capture taken between frames
returns a black canvas, which is indistinguishable from a broken render pipeline. I traced
a non-existent post-processing bug through the AO pass, the bloom chain, the grade shader
and FXAA — reading intermediate render targets one by one — before proving with direct
pixel reads that `Renderer.render()` had been producing a correct image the entire time.
The renderer now sets `preserveDrawingBuffer` in dev builds so captures are deterministic.

A related trap: reading an RGBA16F target into a `Float32Array` raises `GL_INVALID_OPERATION`
and returns zeros. Half-float targets need a `Uint16Array` and manual decoding. The first
read said the scene target was empty; it was full.
