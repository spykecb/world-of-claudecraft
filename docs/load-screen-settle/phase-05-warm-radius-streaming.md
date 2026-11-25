# Phase 5: Warm radius, part 1: drain streaming systems to the tier's full draw set

Slice: while the settle curtain is up at world entry (and on blocking teleports), every
incremental streaming system builds out to the tier's full draw distance around the spawn
point, and `worldSettle` waits for it.

Deliverables:
1. A tier draw-set radius resolver: a pure function of the STATIC preset (`gfx.ts` /
   `ui_effects_profile.ts`). It returns the ring per system: zone/terrain ring, detail horizon
   outer ring, grass radius, blade carpet radius, city clutter radius, placed-asset LOD
   distance, water, decal residency, and the entity view interest radius (about 120 yd online
   by snapshot scope).
   - It is memory-guarded on `constrainedMemory` / `tightMemory`, where the full set would
     exceed the tier's residency budget; record the decision in state.md.
   - Tests per preset.
2. Cover-aware fast arms for each streaming system, driven by that resolver, each bounded and
   tested at the core level:
   - `prepareZonesAround` widened to the tier zone ring under the settle cover.
   - `entry_detail_horizon_core.ts` advances under the cover without the live-frame headroom
     rule, up to the outer ring.
   - Grass (`foliage.ts`), placed assets (`placed_assets.ts`), water and decals each get a
     "drain to radius under cover" arm, honoring the same per-frame curtain paint ceiling as
     Phase 4.
   - Views: all candidates inside the interest radius build under the cover; the view budget
     is uncapped under the cover, within the paint ceiling.
3. `worldSettle` inputs extended so "settled" requires each system to have reached its ring.
   The bench shows the look-around and the 60 yd walk after login have fewer hitches than at
   Phase 4.

### Starter Prompt
```
This is Phase 5 of the Load-screen settle feature: Warm radius, streaming drain.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.
ULTRACODE: optional; the systems are independent, but 5 manual agents suffice.

Goal: under the settle curtain, build every streaming system out to the tier's full
draw set around the spawn, so looking around and walking off after login needs no new
loading.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md (OPEN: memory headroom), progress.md,
  phase-05-warm-radius-streaming.md
- src/game/gfx.ts radius knobs (grassRadius, bladeCarpetRadius, cityClutterRadius,
  sceneryDetail, leanFoliage, constrainedMemory, tightMemory, far-vista enable),
  src/game/ui_effects_profile.ts
- src/render/: prepareZonesAround + ARRIVAL_NEIGHBOR_STREAM_RADIUS (grep in renderer.ts),
  terrain.ts idle pacing, entry_detail_horizon_core.ts, foliage.ts (GRASS_CHUNK_BUILD_BUDGET_MS,
  PLACE_BUDGET), placed_assets.ts (STREAM_OPS_BUDGET, LOD), the water builder, decals
  (DECAL_MAX_RESIDENT), view_create_budget_core.ts, the Phase 4 settle cover API,
  world_settle_core inputs
- src/render/CLAUDE.md and the graphics-settings fairness doc
  (docs/design/graphics-settings-fairness.md)
Returns: per system, the per-frame knob, the cheapest cover-aware arm, its radius source,
and a residency/memory estimate per tier.

STEP 2 - EXECUTE (named fan-out, ONLY the summary + its own files to each):
Agent A: the radius resolver + tests (pure, static preset only).
Agent B: zones + the detail horizon cover arms + tests.
Agent C: grass + placed assets cover arms + tests.
Agent D: water + decals + views cover arms + tests.
Then you: worldSettle input extension + the bench run.
Use isolation: "worktree" only if two agents must edit renderer.ts; otherwise each
agent edits its own module, and you wire renderer.ts last, thinly.

INVARIANTS:
- Fairness: radii from the STATIC preset only; the governor never shrinks the warm set.
- One scheduler; zero new live-program events (anything newly drawn needs a prewarm
  home or a compile gate).
- Memory: never exceed the tier's residency budget; constrained tiers may get a smaller
  ring by preset.
- The monolith ratchet (renderer.ts, foliage.ts are ratcheted): extract to pay.
- The curtain keeps painting (the paint ceiling from Phase 4).

Out of scope: the all-heading pass and archetype prewarm (Phase 6), delves (Phase 7).

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md "Render" + "Game / curtain" rows; tsc; ci:changed.
- The bench: login offline + online with look-around, High + Low (+ phone if
  available); record the curtain duration and the cap-hit rate.
- Reviewers: render-performance-reviewer, frontend-seam-reviewer. COVERAGE prompts.

STEP 4 - COMMITS:
- feat(render): resolve the warm-up radius per system from the graphics preset
- feat(render): stream terrain, horizon and scenery to the draw ring behind the curtain
- feat(render): build every nearby view and decal behind the curtain

STEP 5 - ACCEPTANCE:
- [ ] the resolver is tested per preset, with the memory guard decided and recorded
- [ ] every system reaches its ring under the cover, and worldSettle waits for it
- [ ] look-around + walk after login beats Phase 4 by the state.md comparison rule
      (locked decision 7); the curtain stays within the cap on desktop; constrained-tier
      numbers are recorded

STEP 6: progress.md; state.md registry row 5 + resolve the memory OPEN item.
STEP 7: standard final response.

STOPPING RULES: stop and ask if the full draw set pushes the desktop curtain past
10 s in the median, or breaks a constrained tier's memory budget.
```

### QA Starter Prompt
```
This is Phase 5 (QA) of the Load-screen settle feature: Warm radius, streaming drain.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit the warm-radius drain for correctness, fairness, memory safety and real gains.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-05 (the promise) and the
  Phase 5 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Correctness: each system really reaches its ring under the cover, and its live-frame
  budget is unchanged after the reveal; the radii come from the static preset; the
  constrained guard is applied.
- Fairness (frontend-seam-reviewer): no governor reads; nothing actionable is hidden.
- Memory: residency after login per tier vs before (perfStats / heap); flag growth over
  the tier's budget.
- Regression: rerun the bench; compare with Phase 4 and the baseline.
- Test coverage + dead code.
- Plus render-performance-reviewer, qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 6.
```
