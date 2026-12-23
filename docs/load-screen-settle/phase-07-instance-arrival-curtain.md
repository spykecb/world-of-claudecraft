# Phase 7: Instance arrival curtain (client): delves and static dungeons, enter and leave

Slice: entering or leaving the Drowned Litany (and every delve), and entering or leaving a
static dungeon, raises the loading screen and holds it with the Phase 4 settle policy until
the interior or the outdoor return point has settled. This is client-side only: the server
transfer-pending state comes in Phases 8 and 9. Until then an online instance arrival is
exposed during the curtain, which matches today's exposure, since a player is already
in-world during the live build.

Deliverables:
1. A delve arm in arrival readiness:
   - `isZoneReadyAt` / `prepareZoneAt` (or a sibling `instance_arrival` module consulted by
     them) recognize the delve band. Prepare means: the `DelveInteriorTracker` modules of the
     active run are built and attached (gated attach linked), the kit, delve-prop and
     marsh-dressing GLBs are resident, and the delve mob archetypes are prewarmed.
   - `worldSettle` reports these as interior blockers.
   - `maybeWarmCurrentZone` / `zone_transition.ts` treat a delve enter or leave (the
     `delveRun` id change, or the `delveEntered` / leave event) as a blocking arrival even
     when the displacement rule would not fire.
2. Online ordering: the curtain rises on the transfer and waits for `delveRun` to arrive
   before `prebuildDelveInteriors` can run, then settles. Offline the same path runs from the
   sim event.
3. Earlier asset loading: when the delve board opens (`preloadInterior` in
   `delve_board_controller.ts`), start loading the delve kit, prop and dressing GLBs through
   the load queue (demand class, bounded), so the curtain is short. The interior
   `interiors.materials` boot entry no longer depends on the login position being inside.
4. Static dungeon enter and leave use the same settle policy online, replacing the online 0.
   Leaving any instance re-prepares the outdoor return point under the curtain, waiting on the
   zones inside 80 yd only (state.md decision 3, amended 2026-12-22; never the full warm
   radius). The new curtain must hold the world draw and end its frame on
   `takeCurtainPaintFrame()` (state.md "Known gotchas"). Tests:
   - delve readiness core;
   - the transition trigger on a `delveRun` change;
   - online ordering (the curtain waits for `delveRun`);
   - the leave path.

### Starter Prompt
```
This is Phase 7 of the Load-screen settle feature: Instance arrival curtain (client).

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: delve and static dungeon enter/leave raise a settle-driven loading screen that
lifts only when the interior (or the outdoor return point) is built, linked and warmed.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan (the Litany delve has active fork work in
feature/litany-hazard-pools / PR #4797; avoid touching its files where possible).

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md, progress.md, phase-07-instance-arrival-curtain.md,
  brainstorm.md "Delves are invisible to arrival logic"
- src/render/delve_interior_tracker.ts, delve_interiors.ts, dungeon.ts
  (ensureDungeonAssets, buildInterior, the marsh dressing loads), StaticInteriorTracker,
  characters/assets.ts (prepareDungeonCharacterBodies), the renderer.ts delve hooks
  (grep prebuildDelveInteriors, ensureDelveInteriorsNear, isZoneReadyAt, prepareZoneAt,
  prewarmZoneAt; excerpts only)
- src/game/zone_transition.ts, arrival_warmup.ts, the Phase 4 load_settle module,
  maybeWarmCurrentZone in main.ts (grep)
- src/ui delve board: delve_board_controller.ts preloadInterior, the hud.ts hook (grep)
- src/sim/data.ts delve band (dungeonAt / delveAt), src/sim/delves/runs.ts enter/leave
  events, the delveRun member on IWorld + ClientWorld
- tests: delve_interior_tracker, static_interior_tracker, dungeon_character_preload,
  zone_transition, arrival_warmup, gated_scene_attach
Returns: the readiness inputs per instance kind, the trigger points for enter/leave
offline + online, and the asset list per delve.

STEP 2 - EXECUTE (named split, ONLY the summary to each):
Agent A (render): the delve readiness arm + the worldSettle interior blockers + the
  board-open asset preload + tests.
Agent B (game): the transition trigger on delveRun change / leave, the online wait for
  delveRun, the static dungeon online settle, the leave-path re-prepare + tests.
Then you: the thin main.ts / hud.ts wiring and the bench (Litany enter/leave, dungeon
  enter/leave, each with look-around).

INVARIANTS:
- Server authority: no server change in this phase; the curtain is cosmetic.
- Seam: render/ui read delve state only through IWorld (delveRun); no Sim/ClientWorld
  concretes.
- One scheduler; zero new live-program events; the monolith ratchet (renderer.ts,
  main.ts, hud.ts).
- i18n: any new caption is a t() key (implementation-plan.md section 4).

Out of scope: transfer-pending (Phases 8-9); any delve content or layout change.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md "Render" + "Game / curtain" rows; tsc; ci:changed.
- The bench: Litany enter + leave and dungeon enter + leave, ONLINE on a production bundle
  (the baseline has no offline cells; offline runs are dev smoke only), vs the baseline,
  judged by the comparison rule in state.md (locked decision 7), never by the observed
  post-reveal count alone.
- Reviewers: render-performance-reviewer, frontend-seam-reviewer, cross-platform-sync
  (online delveRun ordering). COVERAGE prompts.

STEP 4 - COMMITS:
- feat(render): judge delve interiors ready before the arrival reveal
- feat(game): raise the settle curtain on instance enter and leave
- perf(ui): start loading delve kits when the delve board opens

STEP 5 - ACCEPTANCE:
- [x] Litany enter raises the curtain and lifts only after all modules are built + linked
- [x] online waits for delveRun; the offline path is the same (one code path; offline not benched)
- [x] leave and static dungeon enter/leave are settle-driven
- [ ] (hitches and curtain met; the Litany enter's settle time reads 0.3 s longer, and n is too
      small for the rank test) by the state.md comparison rule: visible hitches (command to cover-up, plus 10 s after
      the reveal, arrival stall unclipped) drop beyond both IQRs or a rank test agrees;
      transferToSettledMs is no worse beyond its IQR (with settled/N); curtainUpMs is within
      the cap; transfer >50 is reported for information only

STEP 6: progress.md; state.md registry row 7.
STEP 7: standard final response.

STOPPING RULES: stop and ask if the delve curtain would need a server change to know the
run before the teleport lands (that belongs to Phase 9).
```

### QA Starter Prompt
```
This is Phase 7 (QA) of the Load-screen settle feature: Instance arrival curtain.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit instance curtains for every enter/leave path, online ordering and results.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-07 (the promise) and the
  Phase 7 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Correctness: every delve (not only the Litany) is handled; party members entering
  together; a run that fails to start (no delveRun) still lifts at the cap; a death
  inside / release / wipe; leaving during the curtain; a stale module slot retire.
- Parity: offline vs online ordering; no Sim/ClientWorld concretes in render/ui.
- Evidence: rerun the Litany and dungeon bench; compare with the baseline.
- Test coverage + dead code.
- Plus render-performance-reviewer, frontend-seam-reviewer, cross-platform-sync,
  qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 8.
```
