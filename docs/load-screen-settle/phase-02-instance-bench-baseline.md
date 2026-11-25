# Phase 2: Instance + look-around bench, baseline capture

Slice: extend the Phase 1 bench to every entry path the player reported, then capture the
baseline that every later phase is judged against.

Deliverables:
1. Profiler primitives to enter and leave an instance, offline and online:
   - Delve `drowned_litany`, normal difficulty:
     - offline: `__game.sim.enterDelve('drowned_litany','normal')` / `leaveDelve()`, after
       `setPlayerLevel(14)` if needed, as `scripts/drowned_litany_shots.mjs` does;
     - online: `online.devCmd({cmd:'dev_teleport',x:-95,z:505})`, then
       `online.enterDelve` / `leaveDelve`.
   - One static dungeon: offline `sim.enterDungeon(id)` / `leaveDungeon()`; online through
     the chat `/dev dungeon <id>`, or the existing online path.
   - Anchor rules:
     - A delve raises NO curtain today. Anchor its t=0 on the `delveRun` id change (or the
       `delveEntered` event) as well as on any curtain fade, so the baseline and the later
       curtain runs stay comparable.
     - Record both the reveal-anchored and the transfer-anchored windows.
   - Also cover a same-map blocking teleport (`dev_teleport` over 30 yd into an unprepared
     zone).
2. A look-around sub-scenario usable after any arrival. Within the first 10 s after the
   reveal, it orbits the camera 360 degrees in about 3 s, then walks forward about 60 yd. It
   reports the same metrics per segment, plus new `live-program` events from
   `renderer.perfStats().gpuPrep`.
3. A baseline capture:
   - Scenarios: offline login, online login, blocking teleport, Litany enter, Litany leave,
     dungeon enter, dungeon leave, each with and without look-around.
   - Tiers: desktop High and Low presets; a phone or tablet if available (record the device).
   - Build: a PRODUCTION bundle (`npx vite build` + `node scripts/build_media_manifest.mjs
     emit` + `vite preview`), never the Vite dev server (smoke only, invalid without
     `--allow-dev`). A production bundle has no offline mode (`isOfflineModeAvailable` is
     DEV-only), so production cells are online; offline cells are dev smoke, labeled as such.
   - Runs: one discarded warm-up, then N >= 7 valid runs per cell, `--profile warm` (one
     persistent browser profile, like a returning player) as the primary cell and
     `--profile cold` as a secondary cell, `--intro seen`, explicit `--tier`.
   - Statistic frozen here: primary is the median >50 ms count in (0, 10 s] plus the censored
     settle median with settledRuns/N; guards are coverToSettledMs, curtainUpMs and
     revealFrameMs; always print min, max and IQR. An improvement needs the A/B medians to
     separate beyond both IQRs (or a rank test on per-run >50 ms counts).
   - Output: `docs/perf/post-load/baseline.md` (a table plus the method, flags, machine and
     commit) and the raw JSON under `docs/perf/post-load/`.

### Starter Prompt
```
This is Phase 2 of the Load-screen settle feature: Instance + look-around bench, baseline.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.
ULTRACODE: not needed.

Goal: measure post-arrival hitches for every reported entry path (login, teleport,
Litany delve enter/leave, static dungeon enter/leave) plus a look-around, and record a
baseline.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean `git status`
(ask if not), note the phase-start commit, memory scan (perf-measure-fps-vsync-off).

STEP 1 - LOAD CONTEXT (Explore agent; do not read planning docs yourself):
- docs/load-screen-settle/state.md, progress.md, phase-02-instance-bench-baseline.md
- the Phase 1 bench files (state.md registry row 1)
- scripts/drowned_litany_shots.mjs, scripts/delve_crypt.mjs,
  scripts/prewarm_travel_bench.mjs (enterDungeon usage), src/net/online.ts
  enterDelve/leaveDelve/devCmd signatures (grep, do not read whole),
  src/sim/dev_commands.ts (/dev dungeon), src/sim/content/delves/drowned_litany.ts
  (door), the gpuPrep live-program event shape in src/render/gpu_prep_events.ts
- How the camera can be orbited from a script (input or camera globals on __game)
Returns: exact call sequences per path offline and online, anchor signals, camera control.

STEP 2 - EXECUTE: one implementation agent for the primitives + look-around (shared
files, so not parallel), then run the capture matrix. Run the capture yourself or
through one agent; keep the raw output out of the main context and return only the
median table.

INVARIANTS: measurement rule (uncapped FPS, vsync + frame limit off, busy ms, flags in
metadata); dev commands on a LOCAL server only; no game behavior change.

Out of scope: any src/ change. If a primitive needs a game hook, stop and record it.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- Run: `node --check` on the changed scripts; the metrics tests if touched;
  `npm run ci:changed`; the full capture matrix.
- Reviewers per implementation-plan.md section 3: likely none (scripts + docs). Add
  test-coverage-auditor if tests were added. Prompt for COVERAGE.

STEP 4 - COMMITS (explicit paths, no em dashes or emojis):
- feat(scripts): bench delve, dungeon and teleport arrivals and a look-around
- docs(perf): record the post-load hitch baseline

STEP 5 - ACCEPTANCE CRITERIA:
- [ ] every path runs offline and online, anchored on reveal and transfer
- [ ] look-around reports per-segment metrics + live-program events
- [ ] baseline.md has the method, flags, machine, commit, and the median table for
      every cell

STEP 6: progress.md (row + notes: the 3 worst cells), state.md registry row 2
(scenario names + CLI), memory for harness traps.

STEP 7: phase status, files, validation, review verdicts, deferrals, handoff.

STOPPING RULES:
- If an online path cannot be driven without a code change, record the gap and continue
  with the remaining paths.
- If the phone or tablet is unavailable, record that and continue with desktop only.
```

### QA Starter Prompt
```
This is Phase 2 (QA) of the Load-screen settle feature: Instance + look-around bench.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit Phase 2: correct anchors per path, valid measurement, a reproducible baseline.

STEP 0: worktree D:/Users/bihta/src/woc-load-settle, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-02 (the promise) and the
  Phase 2 diff.
STEP 2 - AUDIT (parallel, COVERAGE not filtering):
- Correctness: does each path really enter the instance (verify delveRun / dungeon
  state in the output)? Is the transfer anchor right for delves, which have no
  curtain? Does look-around start inside the first 10 s? Is the baseline median from
  N >= 3 runs? Are flags recorded?
- Reproducibility: rerun 2 cells and compare with the baseline; flag drift over 15%.
- Dead-code: unused helpers, duplicated login code.
- Plus the dispatch-rule reviewers (section 3) and qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX; re-run; separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict (PASS / PASS-WITH-FOLLOWUPS / FAIL), counts, deferrals, handoff to Phase 3.
```
