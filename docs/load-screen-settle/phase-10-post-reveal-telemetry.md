# Phase 10: Post-reveal telemetry (fleet evidence)

Slice: the bench proves the change on our machines. This phase lets the fleet prove it on
players' machines: hitches in the first seconds after a reveal, per entry path, and how long
the settle curtain took and whether it hit the cap.

Deliverables:
1. A pure client core (for example `src/game/post_reveal_hitch_core.ts`) fed by `PerfMonitor`.
   - Per reveal it records:
     - the path: `login`, `teleport`, `delve-enter`, `delve-leave`, `dungeon-enter` or
       `dungeon-leave`;
     - the settle wait ms and the cap-hit flag;
     - the top remaining blocker kind at the lift (from worldSettle);
     - counts of frames over 50 ms and over 100 ms, plus the max frame, in 0-2 s, 2-5 s and
       5-10 s after the reveal;
     - long tasks in the first 10 s.
   - Bounded: the last K reveals per session, with fixed-size arrays and no per-frame
     allocation.
   - Tests.
2. A beacon payload: the summary ships in the existing perf beacon (`perf_reporter.ts`)
   alongside `postRevealLinks`, and the first beacon includes the login reveal. Payload size
   is bounded and pinned in a test.
3. Server ingestion and metrics: `server/http/client_perf_metrics.ts` parses and validates the
   new fields (typed schema, clamped ranges) and exports Prometheus series keyed by path and
   tier. The label cardinality is fixed: path x tier, no per-player labels. Tests. A perf
   overlay readout (dev-facing) shows the last reveal summary.

### Starter Prompt
```
This is Phase 10 of the Load-screen settle feature: Post-reveal telemetry.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: fleet metrics for hitches in the first 10 s after each reveal, per entry path,
with the settle wait and cap-hit, end to end into Prometheus.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md, progress.md, phase-10-post-reveal-telemetry.md
- src/game/perf.ts (PerfMonitor, the reset at the curtain fade, longtask observer,
  report()), perf_reporter.ts (beacon cadence + payload), src/render/post_reveal_links_core.ts
  and perf_entry_reveal_core.ts (the patterns to mirror), the Phase 4/7 reveal points
  (load_settle) and how the path kind can be known there
- server/http/client_perf_metrics.ts + its schema + tests, server/http/CLAUDE.md,
  server/CLAUDE.md "Hot paths"
- docs/design/player-performance/packet-0-instruments.md (fleet instrument conventions)
Returns: where each value is available, the beacon schema and size limit, the ingestion
schema pattern, and the existing Prometheus label sets.

STEP 2 - EXECUTE (named split):
Agent A (client): the core + PerfMonitor feed + reveal hook + beacon payload + tests.
Agent B (server): the schema + clamps + Prometheus series + tests.
They agree up front on the payload shape (write it into both prompts).

INVARIANTS:
- Privacy: no per-player identifiers in the metric labels; payload values clamped.
- Hot path: ingestion cost is O(payload); fixed label cardinality.
- Client per-frame budget: no allocation per frame; fixed-size buffers.
- i18n: dev overlay only.

Out of scope: dashboards and alerts (operator work), tuning (Phase 11).

STEP 3 - VALIDATION + REVIEW DISPATCH:
- the new tests, the existing perf/beacon/metrics tests, tsc, ci:changed; one local
  run confirming a beacon carries the login reveal and the metrics endpoint exposes the
  series.
- Reviewers: render-performance-reviewer (client perf telemetry), privacy-security-review
  (server ingestion), server-hot-path-reviewer (ingestion). COVERAGE prompts.

STEP 4 - COMMITS:
- feat(game): record hitches in the first seconds after each reveal
- feat(server): export post-reveal hitch metrics per entry path and tier

STEP 5 - ACCEPTANCE:
- [ ] the client core is tested; the beacon carries it, with its size pinned
- [ ] the server schema is clamped; Prometheus series keyed by path x tier; tested
- [ ] the local run shows the series

STEP 6: progress.md; state.md registry row 10 (series names, payload fields).
STEP 7: standard final response.

STOPPING RULES: stop if the beacon payload limit cannot absorb the summary without
dropping existing fields; propose a trimmed shape and ask.
```

### QA Starter Prompt
```
This is Phase 10 (QA) of the Load-screen settle feature: Post-reveal telemetry.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit telemetry correctness, privacy, cardinality and evidence quality.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-10 (the promise) and the
  Phase 10 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Correctness: windows anchored on the real reveal (not perf.reset); the path kind is
  right for every entry; the cap-hit flag is true exactly when the cap lifted the curtain.
- Evidence quality (render-performance-reviewer): would these numbers distinguish a
  regression from noise?
- Privacy + ingestion (privacy-security-review, server-hot-path-reviewer).
- Test coverage + dead code.
- Plus qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 11.
```
