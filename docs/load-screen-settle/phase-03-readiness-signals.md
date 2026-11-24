# Phase 3: Readiness signals (`worldSettle`)

Slice: give the client one honest answer to "is the world around the player ready?", plus a
progress fraction and a list of blockers. Read-only signals ONLY: no behavior change. Bench
numbers must stay within noise of the baseline.

Deliverables:
1. Per-lane pending counts on the GPU queue (`background_gpu_queue.ts`): a
   `pendingByLane()` (or an equivalent snapshot) keyed by `GPU_WORK_PRIORITY`. Waiting tails
   count separately. Also export the load-queue active and waiting counts by class (demand,
   character stream, crowd prefetch) from `assets/load_queue_core.ts`, through the
   character asset layer.
2. A pure core, `src/render/world_settle_core.ts`, registered in `RENDER_PURE_CORES` and
   tested.
   - Input: a plain snapshot with the following fields:
     - GPU lanes pending;
     - compile-gate lanes pending;
     - reveal keys held (all keys, not only the imminent ones);
     - missing view candidates within a radius, and pending LIVE_VIEW gates;
     - load-queue counts;
     - zone streaming pending inside a ring;
     - the detail horizon `active` / `holdReason`;
     - far vista ready;
     - interior tracker settled (dungeon and delve), with the counts.
   - Output:
     - `settled: boolean`;
     - `progress` from 0 to 1 (weighted by work units: the weights are stated constants
       with a comment, not tuned magic);
     - `blockers`: an ordered list of `{kind, remaining}`.
   - The "settled" rule must ignore lanes that are legitimately endless, such as the
     background shader corpus, and say why in a comment.
3. A renderer accessor, `worldSettleSnapshot(radius)`, that gathers the inputs and calls the
   core. It is assembled in a small sibling module (for example
   `src/render/world_settle_probe.ts`) so `renderer.ts` gains at most a delegating line or
   two; pay for those lines with an extraction if the monolith ceiling requires it. Surface
   the snapshot in `renderer.perfStats()` and on the perf overlay (dev-facing, English OK)
   for debugging.

### Starter Prompt
```
This is Phase 3 of the Load-screen settle feature: Readiness signals.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: one pure, tested world-settle verdict + progress + blockers that the curtain can
wait on, with no behavior change.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan (client-frame-overhaul-program: renderer.ts is a
shared hot file).

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md, progress.md, phase-03-readiness-signals.md
- src/render/CLAUDE.md (pure cores, scheduler rule), src/render/background_gpu_queue.ts,
  gpu_prep_admission.ts, gpu_prep_budget_core.ts, compile_gate.ts (SerialGateLane.pending),
  reveal_gate_core.ts, arrival_cover.ts, view_create_budget_core.ts, the view-candidate
  code in renderer.ts sync() (grep viewCandidates; do not read the file whole),
  entry_detail_horizon_core.ts, assets/load_queue_core.ts, characters/assets.ts
  (stream/preload entry points), delve_interior_tracker.ts, StaticInteriorTracker,
  far_terrain.ts (farVistaReady), the zoneStreaming stats in renderer perfStats
- tests/monolith_budget.test.ts (renderer.ts ceiling and current size),
  tests/architecture.test.ts (RENDER_PURE_CORES registry)
Returns: for every input, its source, its type, and how to read it cheaply; which lanes
never drain; the renderer ceiling headroom.

STEP 2 - EXECUTE (fan-out, named split, ONLY the summary to each):
Agent A: the queue per-lane pending + load-queue counts + their unit tests.
Agent B: world_settle_core.ts + tests (all-settled, each blocker alone, endless lanes
  ignored, progress monotonic as the inputs drain, zero-work = settled at progress 1).
After both land: Agent C (or you): world_settle_probe.ts + the renderer delegation +
  the perfStats/overlay surfacing.

INVARIANTS:
- Renderer reads, never mutates; signals are read-only; zero per-frame allocation in
  the probe (reuse a scratch object); call it only when asked (no per-frame cost when
  no one polls).
- One scheduler: extend the existing queue, never a second one.
- Monolith ratchet: renderer.ts must not grow past its ceiling.
- i18n: dev overlay text only; nothing player-visible.

Out of scope: any curtain behavior change (Phase 4), any admission change.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- `npx tsc --noEmit`; the new tests; the existing queue/budget/compile-gate/arrival-cover
  tests; tests/architecture.test.ts; tests/monolith_budget.test.ts; `npm run ci:changed`.
- The bench: online login + Litany enter, confirming no change within noise.
- Reviewers (implementation-plan.md section 3): render-performance-reviewer and
  frontend-seam-reviewer. COVERAGE prompt; truncation resume message. No commit with
  BLOCKING.

STEP 4 - COMMITS:
- feat(render): count pending GPU and asset work per lane
- feat(render): judge world settle from the pending preparation work
- test(render): pin the world settle verdict and progress

STEP 5 - ACCEPTANCE:
- [ ] per-lane + load-queue counts exported and tested
- [ ] the core is registered, pure, and tested for each blocker kind and the endless-lane rule
- [ ] the renderer accessor works, the monolith stays within its ceiling, and the bench is
      unchanged

STEP 6: progress.md; state.md registry row 3 (export names, blocker kinds, weights).
STEP 7: standard final response.

STOPPING RULES: stop if an input cannot be read without mutating renderer state, or if
the renderer ceiling cannot absorb the delegation even with an extraction.
```

### QA Starter Prompt
```
This is Phase 3 (QA) of the Load-screen settle feature: Readiness signals.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit that the settle verdict is honest (no false "settled", no permanent
"unsettled"), cheap, and behavior-neutral.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-03 (the promise) and the
  Phase 3 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Correctness: every blocker the brainstorm lists after the curtain (views, debt
  lanes, reveal keys, load queue, zones, horizon, far vista, interiors) is an input;
  endless lanes are excluded with reasons; the radius semantics are right.
- False-settle hunt: could the verdict say settled while a LIVE_VIEW gate or a
  delve module build is pending? Could it never settle, say because a lane refills
  forever?
- Test coverage (test-coverage-auditor): a decisive assertion per input.
- Dead code + allocation scan of the probe.
- Plus render-performance-reviewer, frontend-seam-reviewer, qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run validation + bench, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 4.
```
