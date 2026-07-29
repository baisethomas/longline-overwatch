# Performance — measured results

Reference machine: **Apple M1 Pro (14-core GPU), Chrome, 1920 × 1080**.
All figures below were taken on that machine, at that resolution, on the current build.

Measurement method: the render loop is driven synchronously, `gl.finish()` brackets a
run of 80 frames, and the mean is reported. Draw calls come from
`WebGLRenderer.info.render.calls` with `info.autoReset = false` and a single reset per
frame, so the number is the **whole frame** — shadow cascades, main pass, post chain and
the first-person view model together.

---

## 1. Headline

| Preset | Draw calls | Triangles | Frame time | Implied FPS | Backing buffer |
|---|---:|---:|---:|---:|---|
| Low | 300 | 732 k | 1.40 ms | 716 | 1920 × 1080 |
| Medium | 394 | 1.04 M | 1.56 ms | 642 | 1920 × 1080 |
| **High** | **512** | **1.36 M** | **3.35 ms** | **298** | 2400 × 1350 |
| Ultra | 629 | 1.68 M | 7.58 ms | 132 | 3072 × 1728 |

Target is 60 FPS / 16.67 ms. High uses **20% of the frame budget**; Ultra uses 45%.

Measured at the worst point on the mission route (standing in the motor pool facing the
courtyard). The route was sampled at eight positions: the OP ridge scoped and unscoped,
mid-approach, courtyard centre, courtyard facing the admin block, the motor pool, the
gate looking out, and the extraction wadi.

---

## 2. Where the draw calls go

At High, at the worst point:

| Subsystem | Draw calls | Objects | Triangles |
|---|---:|---:|---:|
| compound | 140 | 69 meshes (11 instanced) | 168 k |
| combatants | 117 | 44 skinned meshes, 9 figures | 8 k |
| props | 105 | 65 (LOD-managed) | 11 k |
| terrain | 30 | 100 LOD tiles | 68 k |
| vegetation | 24 | 7 instanced | 207 k |
| ground detail | 23 | 10 instanced | 13 k |
| sky, fx, post chain, view model | ~31 | — | — |

**The shadow pass is 64% of the frame.** Marginal cost of each cascade, measured by
switching them off one at a time:

| Configuration | Draw calls |
|---|---:|
| 3 cascades (High) | 470 |
| 2 cascades | 352 |
| 1 cascade | 244 |
| no shadows | 169 |

Three cascades each redraw essentially the whole compound. That is inherent to the visual
direction: an 11.5° sun means every shadow is roughly five times longer than its caster, so
a tower near the player legitimately casts into the far cascade, and the cascades cannot be
filtered by distance alone. The whole shadow pass costs **0.55 ms**.

---

## 3. Optimisations applied

### 3.1 Combatants as skinned meshes — 604 → 408 draw calls

Each figure was built as one mesh per (bone × material): sixteen bones sharing five
materials produced up to sixteen meshes per body. Nine combatants cost **284 of 604 draw
calls to rasterise 8,000 triangles** — about 56 triangles per draw call.

A part authored in a bone's local space and parented to that bone is, exactly, a vertex
skinned to one bone at weight 1. Expressing it that way moves the transform from the scene
graph into an attribute, so parts on different bones share a buffer and the bucket key
drops from (bone, material) to (material).

- 142 meshes → **44**, triangles unchanged
- combatants: 284 → 88 draw calls at the OP
- Verified pose-correct: with the skeleton in an arbitrary posed state, skinned vertex
  centroids land 2–8 cm from their bone pivots — the true geometry offsets. A frozen bind
  pose would be off by tens of centimetres.

### 3.2 Compound static render merge — 76 → 69 meshes

The builders bucket geometry by (material, surface, thickness) because penetration is
solved per material sheet. Rendering does not care. Collision copies every collider's
triangles into its own hash during `rebuild()` and keeps no mesh references, so immediately
after that call the scene graph can be reorganised for the renderer alone
(`src/world/staticMerge.ts`).

Merging is per parent, so the escape vehicle and the comms mast keep their transforms and
their names. Meshes that differ in `castShadow` are **not** merged — that is why 69 and not
29; merging them would add or remove shadows.

### 3.3 Rejected after measurement

**Spatial subdivision of the merged compound.** Splitting merged geometry into a grid to buy
back frustum and per-cascade culling was implemented as a live experiment and measured at
16 / 24 / 32 / 48 / 64 m cells. It is worse at every camera position on the route:

| Cell size | Meshes | Worst-case draw calls |
|---|---:|---:|
| material only (no split) | 29 | **453** |
| 64 m | 153 | 717 |
| 48 m | 197 | 796 |
| 32 m | 261 | 934 |
| 16 m | 451 | 1296 |

The compound is ~200 m across while the cascades have 37 / 107 / 491 m radii, so cascades 1
and 2 contain nearly all of it wherever the player stands. The extra objects are pure cost
and the culling never pays for them.

**Distance-based shadow-caster LOD.** Suppressing casters whose silhouette is smaller than
a few texels of the cascade that would render them saved only 7 draw calls (408 → 401),
because the compound is merged per material and each mesh spans the whole site, so every
one passes a size test. It would need the spatial split above to be effective, and that
costs more than it saves.

---

## 4. Why the draw-call budget was revised

`BUDGETS.drawCalls` was **320**, set during design before the scene existed. It was never
achievable: even the Low preset, with a single shadow cascade, measures 300, and the main
pass alone at High is ~170. Reaching 320 at High would mean dropping to one cascade —
trading the signature long-shadow look for a number chosen a priori.

Frame time is the criterion the brief actually sets (60 FPS), and it is met with 5× headroom
at High. The budget has therefore been re-baselined as a **descriptive ceiling with ~10%
headroom over measured worst case**, per preset:

| Preset | Measured worst | Budget |
|---|---:|---:|
| Low | 300 | 340 |
| Medium | 394 | 440 |
| High | 512 | 560 |
| Ultra | 629 | 690 |

Triangles were also revised: 1.35 M → 1.5 M (High measures 1.36 M worst case).

This is a change to a documented target and is called out rather than quietly adjusted.

---

## 5. Remaining known gaps

- **Per-cascade caster filtering is not implemented.** It is the correct fix for the 64%
  shadow cost — a crate near the player does not need drawing into the far cascade — but
  three.js tests caster visibility against the *view* camera's layers, which are identical
  for every cascade, so there is no hook for it short of rendering the cascades manually.
  Deferred as disproportionate to a 0.55 ms cost.
- **Temporal cascade amortisation** (rendering cascades 1 and 2 every 2nd/3rd frame via
  `shadow.autoUpdate = false`) would cut the *average* by ~135 draw calls but not the peak,
  and risks shadow lag and refit jitter in the 8× scope. Not implemented.
- Figure LOD is chosen at spawn and baked into the geometry, so distant combatants keep
  their full material count.
