# LONGLINE / OVERWATCH

A browser-based tactical sniper vertical slice — Three.js and TypeScript, one complete
mission, **every asset generated in code**. No models, textures, sounds, animations or
fonts were downloaded, purchased or licensed, and the repository ships no binary art
assets — the only images in it are the two screenshots below, which are captures of the
running game. See [ASSET_MANIFEST.md](ASSET_MANIFEST.md) for how each asset is made.

You are on a ridge about 420 m from a reoccupied desert relay station, at a sun elevation of
11.5°. A coordinator arrives on an irregular circuit. Identify him, take one shot, and get
off the ridge.

![Scoped on the compound at 510 m — 8x optic, mil-dot holdover ladder, and the live
magnification / zero / range readout](docs/scoped.jpg)

<sub>Through the glass. The reticle sits on the admin block; the readout gives 8×
magnification, a 200 m zero and 510 m of measured range, which is the information you have
to turn into a firing solution. Two guards are in the yard.</sub>

![The overwatch position — the compound 420 m out across the pan, under an 11.5 degree
sun](docs/overwatch.jpg)

<sub>The problem, unaided. Everything here is generated at load: the terrain, the mesas,
the sky's Rayleigh and Mie scattering, the compound, the rifle, and the aerial perspective
thinning the distance.</sub>

---

## Running it

```bash
npm install && npm run dev
```

Then open <http://localhost:5183> in Chrome and click the canvas to lock the pointer.

| Script | |
|---|---|
| `npm run dev` | Vite dev server on :5183 |
| `npm run build` | `tsc --noEmit` then a production build to `dist/` |
| `npm run preview` | serve the production build on :4173 |
| `npm run typecheck` | types only |

Desktop Chrome, WebGL2, pointer lock. Quality presets are Low / Medium / High / Ultra and
switch live.

---

## What is implemented

**Ballistics.** Projectiles are simulated, not raycast: travel time, quadratic drag on the
relative air velocity, gravity, wind with gusts, and per-material penetration budgets in
metres-of-concrete-equivalent. The scope zero is solved by bisection through the same
integrator that flies the round, so the sight and the bullet cannot disagree. A 421 m shot
takes 0.633 s to arrive and needs about 1.8 m of elevation.

**Enemy knowledge is evidence-based.** Combatants never read the player's true position.
Every belief comes from a perceived stimulus — a sighting with partial visibility, a
suppressed report, a supersonic crack, an impact, a body — and decays. They grow suspicious
before they are certain, investigate, communicate, search, take cover, return fire toward
where they *think* the shot came from, reposition under repeated fire from one bearing, and
eventually lose track of the player and stand down.

**Determinism.** A fixed 120 Hz timestep with an accumulator and interpolated rendering;
`Math.random()` is banned from world generation and gameplay in favour of a seeded PRNG.
Results do not vary with frame rate.

**Architecture.** Systems depend only on the port interfaces in `src/core/ports.ts` and a
typed event bus — never on each other's concrete modules. That is what let thirteen parallel
agents build against shared contracts without interface drift.

---

## Documentation

| | |
|---|---|
| [DESIGN.md](DESIGN.md) | architecture, conventions, ballistics contract, enemy state model, budgets |
| [ASSET_MANIFEST.md](ASSET_MANIFEST.md) | how every material, sound and mesh is generated |
| [PERFORMANCE.md](PERFORMANCE.md) | measured frame times and draw calls, and two optimisations rejected on measurement |
| [REVIEW.md](REVIEW.md) | the defect log, including what is still open |
| [PLAYTHROUGH.md](PLAYTHROUGH.md) | captured end-to-end runs |
| [INTEGRATION_NOTES.md](INTEGRATION_NOTES.md) | how the workstreams were composed |

---

## Status

The mission runs end to end and restarts cleanly; 18/18 mission acceptance checks pass,
covering both failure paths, both viable approaches and the HVT escape race from all four
firing positions. On the reference machine (Apple M1 Pro, 1920 × 1080, High) a frame takes
**3.35 ms** against a 16.67 ms budget.

**It has not yet been played by a human with a mouse.** Every run so far was driven by
injecting input at the `InputManager` boundary, because the development host cannot grant
pointer lock — so the feel layer is unvalidated, and firing solutions were computed
numerically rather than read off the reticle. Whether the on-screen information is
sufficient to make a 400 m shot by eye is the first thing that needs a real player.

Known gaps are listed honestly in [REVIEW.md](REVIEW.md). This is a vertical slice, not a
finished game, and it does not claim to match a commercial production.

---

## Licence

No licence granted yet — all rights reserved by the author.
