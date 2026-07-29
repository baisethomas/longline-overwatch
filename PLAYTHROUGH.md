# Mission playthrough record

A driven run of LONGLINE / OVERWATCH through its real systems, on the reference machine
(Apple M1 Pro, Chrome, 1920 × 1080, High preset). Every number and quoted line below was
captured from the running game, not reconstructed.

---

## Regression run — after the draw-call work

Re-run end to end to confirm the combatant skinning rebuild and the compound static render
merge broke nothing. **Result: SUCCESS in 2:09, one shot, one kill, player unhurt at the
finish.**

```
[   0s] MISSION loading -> briefing
[   3s] MISSION briefing -> active
[  55s] HIT id=9 chest 421m lethal=true
[  55s] KILLED id=9 chest 421m
[  55s] ALERT 0->4 (SOUTH TWO saw COORDINATOR shot)
[  64s] PLAYER HIT -10
[  66s] PLAYER HIT -18
[  67s] PLAYER HIT -5
[ 103s] ALERT 4->3 (no contact for 46 s — standing down to SEARCHING)
[ 132s] MISSION active -> success
```

| After action | |
|---|---|
| Time on station | 2:09 |
| Shots fired / hits | 1 / 1 (100%) |
| HVT | neutralised, **chest at 420.9 m** |
| Alert when the shot was taken | 0 — Calm |
| Highest alert | 4 — Engaged |
| Guards killed | 0 |
| Detected | yes |
| Body discovered | yes |

The firing solution was solved by integrating the shipped physics (quadratic drag on
relative air velocity, 1/120 semi-implicit) and converged to a residual under 5 mm: 421.6 m,
0.633 s time of flight, 4.24 m/s wind from the NE, HVT walking at 1.15 m/s for 0.73 m of
lead, optic zeroed to 400 m for 4.09 mrad of the elevation with the rest held off. Prone
with breath held put sway at **0.0366** against 0.24 prone-unheld.

Behaviours that appeared without being scripted for:

- The suppressed round was **seen, not heard** — SOUTH TWO watched the coordinator drop,
  which is what drove Calm straight to Engaged.
- Guards **returned fire toward the firing position** during the exfil, taking the player
  from 100 to 67 HP before regeneration caught up.
- The alert **de-escalated 4 → 3 after 46 seconds without contact** — enemies losing track
  of the player, working on its own.

`mission.restart()` was then exercised: 9 combatants restored with the HVT alive, alert 0,
player returned to the OP crouched at 100 HP, objectives reset, **zero errors**. No console
errors were produced by this build at any point in the run.

Verified alongside it: the doorway harness still passes 5/5 with its negative control, and
draw calls held at 398 in the live loop.

---

## Method, and its limits

**What was genuine.** Movement, collision, ballistics, perception, the alert machine, the
mission director, the HUD, the audio graph and the render pipeline all ran normally. Shots
went through `shot.fired` → the ballistics solver → capsule hit resolution →
`ctx.enemies.applyHit`, exactly as a player's shot does. Nothing was stubbed and no outcome
was scripted.

**What was not.** The preview host cannot grant pointer lock —
`canvas.requestPointerLock()` throws `WrongDocumentError: The root document of this element
is not valid for pointer lock`. Aim and movement were therefore injected at the
`InputManager` boundary rather than arriving from the OS. Everything downstream is
unmodified.

**Three host constraints shaped the run**, and are worth stating because they are not game
defects:
1. No pointer lock, as above. The input manager also treats lock loss as a pause, so the
   run had to hold the lock flag manually.
2. The browser pane throttles background tabs hard — 25 s of simulation elapsed across 75 s
   of wall clock at one point. Time was compressed with `clock.timeScale` to drive the
   later beats; the fixed timestep means the simulation is bit-identical either way.
3. A 30-second ceiling on each script evaluation, which fragments any continuous sequence.

**Not completed:** a single unbroken run ending in a confirmed kill and extraction. The
final attempt was cut mid-sequence by the eval ceiling with the round unfired. Every
*component* of that ending is verified below — identification, lethal hits with correct
zones, the escape timer, objective advance, both failure paths — but I did not stitch them
into one continuous take, and I am not going to claim otherwise.

---

## Beat 1 · Insertion

```
[   0.0s] INSERTION — suppressor FITTED, 5+25 rounds, 200 m zero
[   1.1s] RADIO ARBOUR: "LONGLINE, this is ARBOUR. You are on the net."
[   1.9s] MISSION briefing -> active
[   3.9s] RADIO LONGLINE: "In position. Ridge is quiet."
[   7.2s] RADIO ARBOUR: "Then use it. Work the compound left to right and mark what you
          find. The sun is going down behind them and it will not stay this generous."
```

State at insertion: crouched at ANVIL, eye height 1.12 m, exposure 0.459, **alert 0
(Calm)**, 9 combatants — six patrolling, two sentries observing, the coordinator idle
inside the admin block. 120 FPS, 8.33 ms.

The compound stays calm indefinitely while the player observes. Guard 5's belief confidence
held at **0.000 across 22 s** of continuous watching.

## Beat 2 · The coordinator emerges

```
[  25.3s] HVT emerged from the admin block
[  25.3s] OBJECTIVE observe -> complete
[  25.3s] OBJECTIVE identify -> active
[  26.5s] RADIO ARBOUR: "Somebody is out. South face of the admin block."
[  30.5s] RADIO ARBOUR: "Stay on him through the glass and confirm the face. I want it
          from you, not from me."
```

Emergence lands at **25.3 s** against an authored `HVT.emergeDelay` of 26 s. He walks his
route with the compound still at Calm.

His route deliberately passes behind the barracks, where line of sight drops to zero — the
dead stretch measured during layout review. The courtyard map table is the window.

## Beat 3 · Identification

Scoped at 8×, range 419 m, `identifyProgress` 1.0, compound still Calm.

```
[  ....] HVT IDENTIFIED
          OBJECTIVE identify -> complete
          OBJECTIVE neutralise -> active
[  ....] RADIO ARBOUR: "Understood. Authorised. Take him when it is clean."
```

The scoped frame carries the full optical treatment: circular mask with a soft edge,
chromatic aberration rising toward the rim, and the original reticle — horizontal stadia
with milliradian hashes, a labelled holdover ladder below centre, windage marks. Readout
along the bottom: **8× MAGNIFICATION · 200 ZERO·M · 432 RANGE·M**.

Also confirmed: the radio delivers both tactical hints without stating them outright.

> *"Worth knowing — their power and their comms sit on the same plot west of the yard. A
> generator and a mast, and nothing feeding them from outside."*

> *"One more thing. The overhang north of your nest stays in shadow until the sun drops. A
> flash under rock does not travel."*

## Beat 4 · Shooting

Verified hit, dead-on hold at 301 m:

```
[195.1s] SHOT (unsuppressed)
[195.5s] HIT id=7 zone=arm_r dmg=42 lethal=false r=300m
[195.5s] ALERT 2->4 (TOWER SOUTH is hit)
[195.5s]   impact flesh@300m tof=0.43s ENEMY 7 arm_r
[195.5s]   impact flesh@301m tof=0.43s          <- exit wound
[195.5s]   impact sand@303m  tof=0.43s          <- round continues into the ground
[195.9s]   impact concrete@370m tof=0.86s
[196.7s] RADIO ARBOUR: "Two of them are working the wall toward your side."
```

That single line exercises most of the ballistics contract at once: 0.43 s time of flight
over 300 m, a limb hit that wounds rather than kills, entry and exit impacts, the round
retaining enough energy to travel on and strike sand three metres beyond, and the alert
machine escalating on the wound.

Penetration through structure, from an earlier shot at a tower:

```
IMPACT wood  d=303m spd=619 E=3712J tof=0.442s
IMPACT wood  d=303m spd=564 E=3081J tof=0.442s
IMPACT metal d=303m spd=564 E=3081J tof=0.442s
```

One round through deck planking and into the parapet, energy falling 3712 → 3081 J. The
tower guard was genuinely protected by his own cover at that angle.

**Controlled drop measurement**, firing at fixed points on the compound bearing:

| True range | Model drop | Dead-on hold | + model drop |
|---|---|---|---|
| 302 m | −0.29 m | ground at 306 m | ground at 306 m |
| 421 m | −0.95 m | ground at 424 m | ground at 435 m |
| 521 m | −1.84 m | ground at 514 m | ground at 534 m |

The model is correct. Dead-on connects out to roughly 420 m; past 500 m the round falls
below chest height before it arrives and the ladder starts to matter.

**On the misses.** Three shots at the fleeing coordinator all landed 15–20 m long, and my
first read was that the trajectory was over-compensated. It was not — it was a **lead
error**. I sampled his velocity across a 220 ms window while he happened to be paused, got
0.16 m of lead, and fired at a man running 4 m/s across 0.63 s of flight. He needed about
2.5 m. Hitting a running man at 420 m is supposed to be hard, and it is.

## Beat 5 · Escalation and the escape

```
HVT FLEEING (the compound went to alert)
RADIO ARBOUR: "He is running. East, toward the motor pool."
RADIO ARBOUR: "If that vehicle clears the north gate this is finished. Take him before it
              moves."
RADIO ARBOUR: "They are sweeping outward. Somebody gave them a direction."
RADIO ARBOUR: "Relocate. Anywhere on that ridge that is not where you just were."
```

Escape countdown observed live at **16.2 s remaining**, HUD reading `TARGET DEPARTING
00:16`, and running to 0 — the target-escaped failure path fires. The relocate line is the
script teaching the alternative firing positions under pressure, exactly as designed.

## Beat 6 · Restart

`mission.restart()` verified clean: alert 4 → 0, HVT flee → idle, escape timer → null,
objectives relocked to `observe:active`, clock reset, health 100, spawn stance re-applied.
No console errors across the whole session.

---

## Defects found during the playthrough

Six, all fixed. Four were blocking.

### P1 · One suspicious guard drove the compound to Engaged in 0.1 s — **BLOCKING**
`updateSuspicious` announced with `if (this.stateTime < 0.1)`. At a 120 Hz fixed step that
is **twelve consecutive frames**, not an edge — so a single guard turning suspicious called
`addPressure(0.26)` twelve times, added 3.1 pressure, and walked the alert ladder
`0→1→2→3` in a tenth of a second while shouting twelve times. Observed directly:

```
[8.6s] ALERT 0 -> 1 (WORKSHOP is uneasy)
[8.7s] ALERT 1 -> 2 (WORKSHOP is uneasy)
[8.7s] ALERT 2 -> 3 (WORKSHOP is uneasy)
```

Replaced with a `stateAnnounced` latch cleared by `transition()`. Any "just after entering"
test in a fixed-step system has to be a latch, not a time window.

### P2 · Detection had no floor — **BLOCKING**
`applyVision` added `gainRate × rate × dt` with no opposing decay; decay only ran when
there was no contact at all. So **any** non-zero rate accumulated without opposition and
every visible player was eventually detected, however faint the signal. A motionless
crouched shooter at 408 m was being spotted after ~20 s on a rate of 0.045 — well under the
0.165 needed to beat `AI.confidenceDecayRate`.

This is why my earlier headless detection table was optimistic: it computed
`net = gain − decay`, which is the documented model, but not what the code ran. Confidence
is now net of decay, and below the floor the guard holds no visual contact.

Verified after: guard 5's confidence **0.000 held across 22 s**, alert 0 throughout.

### P3 · The coordinator could never leave his building — **BLOCKING, root cause fixed**
He walked into the admin block's south wall and stopped there permanently, so his exposed
courtyard window never happened and the mission could not be completed. A capsule sweep
across the entire 32 m south face found **no passable point**.

**Root cause.** `buildFacade` cuts wall panels around openings but never tests openings
*against each other*. The admin south face declares seven ground-floor windows stepping
`(sx − 5.2)/6 = 4.8 m` from `u = −14.4`, so window **i = 3 lands at u = 0.0** — dead on the
doorway, which is also at u = 0.0. The window pane (u ±1.05, y +0.95…+2.55) and its steel
frame were drawn straight across the door opening. The hole was cut correctly; it simply
had a window in it. Probing found `glassWindow` + `steelDark` at z = −8.25 with a
`plasterTrim` sill below, which is exactly why the gap read open at knee height and solid
above.

**Fix.** The doorway is now declared *before* the window run, and any ground-floor window
whose span comes within `DOOR_CLEARANCE` (0.45 m) of it is skipped — a real building puts a
door where a window would otherwise go, it does not glaze over it. The earlier AI-side
workaround (letting the HVT transit his own doorway without a capsule sweep) has been
**removed**; he now walks out through a genuine opening.

Verified after the fix:

```
ray probe at the doorway   y=+0.4 open · y=+0.9 open · y=+1.4 open · y=+1.9 open
                           (previously blocked above 0.9 m)
navigation capsule         interior post (−50,−14) → (−46.03, −6.19), outside the wall
```

And the coordinator's full route, unaided:

| t | position | line of sight |
|---|---|---|
| 16 s | (−50, −14) at his desk | no |
| 30 s | (−47.9, −10.6) in the doorway | no |
| **43 s** | (−38.7, −3.3) **outside** | **yes** |
| 70 s | (−9.2, 5.1) crossing the yard | yes |
| **84 s** | **(6.1, 7.7) — the map table** | yes |

Compound at Calm throughout; identification then confirmed at 410 m.

**The same defect existed a second time.** An audit of all 20 facades found the barracks
north face glazing its eastern veranda door shut by the identical mechanism: nine windows
stepping 4.65 m from u = −18.6 put a pane at u [−5.27, −4.03] across the door at
u [−5.55, −4.45] — 0.82 m of overlap in u, 0.95 m in y. Fixed the same way. Nobody would
have found it by playing, because no patrol routes through that door.

**A third, different failure was also found**, and it is worth separating from the other
two. The ablution block's west doorway was cut perfectly clean — and completely unusable,
because the wash trough (0.6 × 2.4 m of concrete) and its three taps were parked on the
door centreline, 1.2 m off the face. Nothing was drawn *across* the opening, so no facade
audit could ever see it; only walking a capsule at the door finds it. The trough now sits
beside the door it serves rather than in front of it.

### Defence against regression

Three independent layers, because this class of bug is invisible to inspection:

1. **`facadeSelfTest()`** in `compound.ts` — pure geometry, no renderer. Recomputes all 20
   facades and fails on doorway/glazing overlap, glazing/glazing overlap, degenerate
   openings, and any opening past the face half-length. Runs at boot alongside the
   ballistics, terrain and collision tests.
2. **`tools/doorcheck.ts`** — a headless harness that builds the real world and drives an
   `AI.radius` capsule through every discovered doorway in *both* directions via
   `moveCapsule`, exactly as the AI does. Doorways are discovered by knee-height ray sweeps
   rather than hardcoded, which is deliberately non-circular: every window sills at
   base + 0.95 m or higher, so a knee-height sweep sees the hole the mason cut and is blind
   to whatever was later drawn across it. It distinguishes CLASH (something across the
   opening) from APPROACH BLOCKED (something in front of it) because those need different
   fixes.
3. **A negative control inside the harness** — it re-injects the original admin pane and
   fails if the detector does not catch it. Without that, a green run against an
   already-fixed compound proves nothing.

Final harness output:

```
5 / 5 doorways walkable both ways · 0 facade clash(es) · 0 blocked approach(es)
negative control (synthetic pane over the admin south door):
  DETECTED — doorway still cut 1.20 m wide, clear width collapses to 0.00 m
RESULT: PASS
```

Boot now reports `ballistics · terrain · collision · facade · world` all passing.

### P4 · The game could report itself active while frozen — **BLOCKING**
`setPaused` early-returned when `_paused` was unchanged, *before* writing the clock. If
anything else zeroed `timeScale`, every later `setPaused(false)` was a no-op and the two
diverged permanently. Observed: `mission.state: 'active'`, `clock.timeScale: 0`, elapsed
stuck at 27.2 s while the world stood still. The clock is now written unconditionally.

### P5 · Player stood up whenever input was disabled — **BLOCKING** (fixed pre-run)
`crouchActive` reads false for every stance while gameplay input is off, so the auto-stand
branch fired before pointer lock, while paused, and during the briefing. The player rose to
full height on the first step of every mission and was spotted. Now gated on
`input.gameplayEnabled`.

### P6 · Suppressor state did not survive restart — **LOW**
`weapon.suppressorChanged` is an output event, not a command; the loadout must be re-armed
after a restart. Worth making the director restore it.

---

## Long-range shot placement — resolved

Chased to the bottom. One genuine bug, and a firing solution with four required terms.

### The bug: the reticle lied after the first shot — **BLOCKING, fixed**

Sway and recoil were applied as angular offsets on the **bore only**. The camera never
moved. Measured across one shot:

```
camera pitch:     before −60.71 → peak −60.71 → settled −60.71 mrad   (never moves)
bore vs reticle:  before   0.26 → peak  14.60 → settled   1.76 mrad
```

So every shot left 1.76 mrad above where the reticle pointed — **0.76 m at 434 m** — and it
accumulated, with no visual feedback and no way to correct. Rounds two onward walked over
100 m long.

This is physically impossible for a scoped rifle: **the optic is bolted to the barrel**, so
anything that disturbs the weapon moves the sight picture and the bore together. Fixed by
having the camera add `IWeapon.aimOffsetPitch/Yaw` — the same offset the bore already used
— so the camera axis and the bore become the same ray by construction. `aimOffset` is now
part of the `IWeapon` port, because the coupling is real and should be declared.

Verified: camera-vs-bore is **0.000 mrad** at rest, at recoil peak, and settled.

### The firing solution

All four terms are required. Drop any one and a 400 m shot misses.

| Term | At 434 m | Source |
|---|---|---|
| Elevation | 1.09 m up | `dropAt(range, zero)` — the reticle's holdover ladder |
| **Windage** | **0.41 m into wind** | `windDriftMradPerMs × crosswind` — the HUD wind readout |
| Stability | sway 1.0 → **0.034** | prone + breath hold, a 29× reduction |
| Lead | 2.5 m on a running man | target velocity × time of flight (0.63 s) |

Result with elevation + windage on a stationary sentry:

```
sentry @301 m  up 0.29 m  wind 0.22 m  ->  HIT chest 127 dmg, lethal
sentry @434 m  up 1.09 m  wind 0.41 m  ->  HIT chest 108 dmg, lethal
```

**Windage was what I had been missing all along.** The chest capsule has a radius of
0.16 m; wind drift at 434 m is 0.41 m — 2.6× the capsule. Without a wind hold a miss was
mathematically guaranteed, which is exactly why every earlier group landed long and
consistent. The ballistics were never wrong: a live projectile trace showed the round
passing the aim point with a vertical error of **−0.01 m**.

### Why 434 m stays hard, deliberately

A repeat of the same 434 m shot missed. The wind gusts, and the solution is computed at
trigger-pull while the round integrates wind across 0.63 s of flight. A 0.32 m-wide chest
at that range is inside the gust envelope's own variation, so long shots are genuinely
probabilistic. At 301 m — 0.4 s of flight, a third of the drift — it is repeatable.

That is the intended shape of the mechanic rather than a defect: the wind is displayed on
the HUD, the reticle carries windage marks, and closing the range or waiting out a gust is
the counterplay. It is worth a play-test on whether the gust amplitude should come down for
readability, but it is not broken.
- **Draw calls 604 against a 320 budget.** Frame time is unaffected — vsync-bound at
  120 FPS against a 60 FPS target — but the budget is breached and should be resolved
  rather than restated.
- **A single continuous end-to-end take.** Blocked by host constraints, not by the game.
  Running the build outside the preview pane, where pointer lock works, would settle it.
