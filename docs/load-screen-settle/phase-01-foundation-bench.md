# Phase 1: Foundation + post-curtain hitch bench (login)

Slice: put the branch foundation in place and build the measuring stick every later phase
uses. Make no behavior change to the game beyond the cherry-picked terrain fix.

Deliverables:
1. Cherry-pick `upstream/fix/terrain-chunk-streaming-gap` (`59b05678ec`, `21ad0bb8dc`,
   `dfeaf95356`, `baf38064f4`) onto `feature/load-screen-settle` (already based on
   `origin/perf/combined-governor-deferred`), and resolve any conflicts.
2. A pure post-load metrics module (for example `scripts/profiler/post_load_metrics.mjs`),
   unit-tested, that turns a raw rAF timestamp series plus a reveal anchor into:
   - time-to-settle: the end of the LAST frame over 50 ms after the reveal, provided the
     series then runs 3 s with no such frame (0 with no hitch at all; censored when a hitch
     lands in the final 3 s). Corrected in Phase 1 QA: the first wording ("first instant
     followed by 3 s quiet") scored a run 0 when its hitches came after a quiet first 3 s;
   - counts of frames over 50 ms and over 100 ms;
   - the max frame and p99;
   - uncapped FPS overall and for the 0-2 s, 2-5 s and 5-10 s windows after the reveal;
   - the long-task count and total ms.
3. A collector installed with `evaluateOnNewDocument` BEFORE navigation, borrowing the
   curtain MutationObserver and long-task observer from `scripts/gpu_hitch_capture.mjs`. It
   anchors t=0 on the `#loading-screen` gaining `fade` (and re-arms on each later curtain
   raise). It also records the curtain-up duration and a busy-ms breakdown: deltas of
   `__game.perf.report().mainMs`, sampled once `__game` exists.
4. A `post-load` scenario in `scripts/profile.mjs` `SCENARIOS` covering offline login and
   online login against a LOCAL server (`npm run server` with `ALLOW_DEV_COMMANDS=1`, dev
   only). It runs headed with `--disable-gpu-vsync --disable-frame-rate-limit` and the in-game
   cap `?fpscap=display`, writes JSON with those flags in its metadata, and supports
   `--repeat N` with a median.

### Starter Prompt
```
This is Phase 1 of the Load-screen settle feature: Foundation + post-curtain hitch bench.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.
ULTRACODE: not needed for this phase.

Goal: land the cherry-picked terrain streaming fix and a post-curtain hitch bench that
measures the first 10 s after the loading screen lifts at login, offline and online.

STEP 0 - PRE-FLIGHT:
- Work in the worktree D:/Users/bihta/src/woc-load-settle on branch
  feature/load-screen-settle. Verify `git status` is clean; if not, ask the user (a
  concurrent session may share this checkout). Note the phase-start commit.
- Ensure deps: `pnpm install --frozen-lockfile` if node_modules is missing.
- Memory scan: MEMORY.md, especially perf-measure-fps-vsync-off and
  client-frame-overhaul-program.

STEP 1 - LOAD CONTEXT (do NOT read planning docs directly; save your context):
Spawn an Explore agent to read and summarize:
- docs/load-screen-settle/state.md, progress.md, and phase-01-foundation-bench.md
- scripts/profiler/harness.mjs (Profiler: launch flags, login paths, __prof injection
  point and settle delay), scripts/profiler/metrics.mjs (frameStats, attributeFreezes)
  and its tests, scripts/profile.mjs (SCENARIOS map, CLI), scripts/gpu_hitch_capture.mjs
  + scripts/profiler/gpu_hitch_probe.mjs (the evaluateOnNewDocument curtain observer and
  long-task observer), src/game/frame_cadence_wiring.ts (what ?fpscap=display does),
  src/game/perf.ts (report().mainMs shape)
- Root CLAUDE.md, scripts/CLAUDE.md if present, tests/CLAUDE.md
The agent returns: where to hook a pre-navigation collector, the exact curtain DOM
transitions, the metrics test file names, whether ?fpscap=display paces with vsync off,
and the current scenario plumbing.

STEP 2 - CHOOSE ORCHESTRATION + EXECUTE:
First, sequentially: `git cherry-pick 59b05678ec 21ad0bb8dc dfeaf95356 baf38064f4`,
resolve conflicts, and run its tests (grep for build_lane_core / chunk_residency_core
tests). Then fan out two parallel agents with ONLY the Explore summary:
Agent A (metrics core): the pure post_load_metrics module + Vitest tests with
  synthetic series (a clean series, a single 120 ms spike, a train of 60 ms frames,
  a spike after 9 s, an empty series). Every metric gets a decisive assertion.
Agent B (collector + scenario): the pre-navigation collector, the reveal anchor and
  re-arm, the busy-ms sampling, the post-load scenario (offline + online login), the
  --repeat median, and JSON output with flags in the metadata. B imports A's API by
  the agreed signature (state it in both agents' prompts).
Then run the scenario for real once offline and once online (local server), and
paste the summary numbers.

INVARIANTS THIS PHASE MUST KEEP:
- Measurement rule: uncapped FPS with vsync AND the frame-rate limit off, plus busy ms;
  flags recorded in the output.
- Dev commands only against a local dev server; never ALLOW_DEV_COMMANDS=1 in production.
- No game behavior change other than the cherry-pick.
- i18n: not in play (scripts only).

Out of scope (do NOT do in this phase):
- Instance (delve/dungeon) scenarios and the baseline capture (Phase 2).
- Any change to src/ beyond the cherry-pick.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- Run: `npx tsc --noEmit`; the new metrics tests; the cherry-pick's tests;
  `npx vitest run tests/monolith_budget.test.ts tests/architecture.test.ts`;
  `node --check` on the changed scripts; `npm run ci:changed`.
- Spawn reviewers per docs/load-screen-settle/implementation-plan.md section 3 (the
  one canonical copy): check `git diff --name-only` against the phase-start commit;
  expected here: render-performance-reviewer (the cherry-pick touches src/render/ and
  this is a perf probe) and test-coverage-auditor. Prompt each for COVERAGE, not
  filtering; resume any truncation with the standard "Stop reading. Output the full
  report now." message. Do not commit until no BLOCKING issues remain.

STEP 4 - COMMIT CADENCE (explicit paths, never `git add -A`, no em dashes or emojis):
- the cherry-picks keep their own commits
- feat(scripts): measure post-curtain hitches from the loading screen fade
- test(scripts): pin the post-load settle and hitch metrics

STEP 5 - ACCEPTANCE CRITERIA:
- [ ] cherry-pick landed, its tests green
- [ ] metrics core tested with decisive assertions on every metric
- [ ] collector anchored on the fade, before navigation; ?fpscap=display verified
      (or the true uncapped setting found and recorded in state.md OPEN items)
- [ ] post-load runs offline and online, JSON carries the vsync-off flags, and the first
      real numbers are recorded in progress.md notes

STEP 6 - DOC UPDATES + MEMORY:
- progress.md: Phase 1 row + checklist + notes (first numbers).
- state.md: registry row 1 (files, CLI usage), resolve the ?fpscap OPEN item.
- Memory: record any non-obvious harness trap.

STEP 7 - FINAL RESPONSE FORMAT:
Phase status, files touched, validation results, review verdicts, deferred items,
and a one-line handoff for Phase 1 QA.

STOPPING RULES:
- Stop and ask if the cherry-pick conflicts in a way that changes combined-governor-
  deferred behavior.
- Stop if the online local server cannot be run; offer offline-only for now and
  record it as a deferral.
```

### QA Starter Prompt
```
This is Phase 1 (QA) of the Load-screen settle feature: Foundation + post-curtain bench.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: audit Phase 1 for correctness, missing tests, dead code, and measurement validity.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean `git status`
(ask if not), memory scan (perf-measure-fps-vsync-off).

STEP 1 - LOAD CONTEXT: spawn an Explore agent to summarize
docs/load-screen-settle/state.md, progress.md, phase-01-foundation-bench.md (what was
promised) and the Phase 1 diff (`git log` for the phase commits, then `git diff
<phase-start>..HEAD`).

STEP 2 - AUDIT (parallel, ONLY the summary + diff to each):
- Correctness agent: every deliverable and acceptance item is truly met. Does the
  anchor fire on the real fade transition and re-arm on a later raise? Are the windows
  relative to the reveal? Is FPS computed from intervals, not from counted frames over a
  wall span that includes the curtain? Are vsync-off flags actually passed and
  recorded? Does online login use a local server only?
- Test-coverage agent (test-coverage-auditor): decisive assertions, edge cases
  (empty series, spike at the boundary), no constant-self-comparison pins.
- Dead-code agent: unused imports or exports, duplicated observer code that should
  import from the gpu_hitch probe, leftover debug output.
- Plus the dispatch-rule reviewers (implementation-plan.md section 3) and qa-checklist.
Prompt every agent for COVERAGE, not filtering: report every issue, including
low-severity and uncertain ones; ranking happens later.

STEP 4 - FIX: apply every BLOCKING and SHOULD-FIX item, re-run the Phase 1 validation,
and commit the fixes separately (fix(scripts): ...).

STEP 6: update progress.md (Phase 1 QA row) and state.md.

FINAL RESPONSE: QA verdict (PASS / PASS-WITH-FOLLOWUPS / FAIL), counts found and
fixed, deferred items, handoff to Phase 2.
```
