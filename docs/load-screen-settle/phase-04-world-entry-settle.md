# Phase 4: World-entry settle curtain (login + blocking teleports)

Slice: the curtain at login (offline AND online) and on blocking same-map teleports stays up
until `worldSettle` says settled or the cap is hit, and the work that used to run after the
reveal is allowed to run behind it. The radius stays at today's (Phase 5 widens it).

Deliverables:
1. A settle admission arm in `gpu_prep_budget_core.ts` / `gpu_prep_admission.ts`. While a
   SETTLE cover is up, debt lanes (`BOOT_DEBT`, `BOOT_RESUME`, `programs.compile-post-paint`)
   are admitted ONLY after the arrival's own keys have drained (no imminent held keys, no
   pending `ACTIONABLE_VIEW` / `LIVE_VIEW` / `VISIBLE_PREWARM`). The original reason for
   `cover-not-arrival`, debt starving the arrival keys, stays true and is tested.
   - Under the cover the per-frame headroom is the cover budget, not the live frame budget:
     there is no player to stutter for. A frame-time ceiling stays in place so the curtain
     animation and the progress bar keep painting (target about 10 fps or better for the
     curtain).
   - The view budget's 1-per-frame-after-a-hitch rule does not apply under the cover.
2. The prewarm resume gate (`initialPrewarmResumeStartGate`) and the post-paint starts
   (scenery reveal compiles, character stream, crowd prefetch, far vista) are released under
   the cover at world entry, instead of at first paint, whenever a settle cover is used.
   Their 2 s backstop is kept for the no-settle path.
3. A new `src/game/load_settle.ts` policy module (pure decision core + thin wiring), with its
   cap in `ui_effects_profile.ts` read from the STATIC preset:
   - `waitForWorldSettle({world, renderer, online, tier, onProgress})` polls
     `worldSettleSnapshot` once per frame.
   - It resolves when the verdict is settled, or at the cap: about 10 s desktop, about 15 s
     constrained/phone.
   - It replaces the online 0 for LOGIN and blocking teleports, per the WoW model.
   - The first-spawn establishing shot keeps working.
   - `src/main.ts` only calls it (no new top-level function there).
   - `input.setSuspendMovement` stays true until the reveal, as today.
4. A real progress bar: the 88 to 100% band (prewarm + settle) maps to `worldSettle.progress`
   instead of jumping. An optional stage caption, if added, is a `t()` key per the
   implementation-plan.md i18n policy.
   - Deliberately update `tests/arrival_warmup.test.ts` and `tests/ui_effects_profile.test.ts`
     ("online waits 0" becomes "online login and teleports wait for settle up to the cap"),
     with the WoW rationale in the test names.
   - New tests for `load_settle`: settles early, hits the cap, online vs offline, constrained
     cap, and the establishing shot.

### Starter Prompt
```
This is Phase 4 of the Load-screen settle feature: World-entry settle curtain.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: login (offline + online) and blocking teleports hold the curtain until the world
around the player has settled (or about 10 s / 15 s), with the post-reveal debt drained
behind it.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md, progress.md, phase-04-world-entry-settle.md,
  brainstorm.md section "A longer curtain alone would not help"
- src/render/gpu_prep_budget_core.ts (gpuPrepCoverAdmits and why debt is refused),
  gpu_prep_admission.ts, background_gpu_queue.ts, arrival_cover.ts,
  view_create_budget_core.ts, the prewarm_resume_start_gate_core and where it is released
  in main.ts (grep initialPrewarmResumeStartGate), the startAfterInitialPaint users in
  renderer.ts (grep), src/game/arrival_warmup.ts, ui_effects_profile.ts,
  presentation_gate.ts, the startGame / revealWorld / settleWorldEntryCover flow in
  main.ts (grep and excerpt only), the Phase 3 world_settle exports
- tests: arrival_warmup, ui_effects_profile, presentation_gate, post_entry_warmups,
  prewarm_resume_start_gate_core, client_shell, monolith_budget
Returns: the exact admission change point, every post-paint start to move, the curtain
flow with progress-band boundaries, and the tests that pin online 0.

STEP 2 - EXECUTE (named split, ONLY the summary to each):
Agent A (render): the settle admission arm + the view-budget cover rule + tests (debt
  waits for arrival keys; debt admitted after; the curtain paint ceiling holds).
Agent B (game): load_settle.ts core + wiring + the cap in ui_effects_profile + the
  progress mapping + the deliberate test updates.
Then sequentially (main.ts touch points are shared): move the resume-gate release and
  the post-paint starts under the cover for the settle path, then wire main.ts thinly.

INVARIANTS THIS PHASE MUST KEEP:
- Server authority: login and teleports get NO server change (the WoW model); the
  character stays live server-side.
- Fairness: the cap reads the static preset, never the governor.
- One scheduler; zero new live-program events; the monolith ratchet (main.ts and
  renderer.ts never grow; extract to pay).
- i18n: the policy in docs/load-screen-settle/implementation-plan.md section 4.
- The governor must not read curtain frames as overload (combined-governor-deferred
  already feeds neutral timings under the cover; keep that true).

Out of scope: the radius widening (Phase 5), delves (Phase 7), transfer-pending
(Phases 8-9).

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md matrix rows "Render" and "Game / curtain", plus `npx tsc --noEmit` and
  `npm run ci:changed`; browser prewarm-program suites.
- The bench: offline + online login and the blocking teleport, with and without
  look-around, vs the baseline. Report the curtain duration and the post-reveal metrics.
- `node scripts/mobile_visual.mjs` if the curtain DOM or caption changed.
- Reviewers (section 3): render-performance-reviewer, frontend-seam-reviewer;
  cross-platform-sync (the online/offline split). COVERAGE prompts.

STEP 4 - COMMITS:
- feat(render): drain the boot debt behind a settle cover after arrival keys
- feat(game): hold the loading screen until the world around the player settles
- test(game): pin the settle-driven curtain for online login and teleports

STEP 5 - ACCEPTANCE:
- [ ] debt runs under the settle cover only after the arrival keys; tested
- [ ] online login and blocking teleports wait for settle, up to the cap; offline too
- [ ] the progress bar moves through the settle band
- [ ] the bench beats the baseline at login and on the blocking teleport by the state.md
      comparison rule (locked decision 7: visible hitches, transferToSettledMs with
      settled/N, curtainUpMs within the cap), not by the post-reveal count alone

STEP 6: progress.md (bench deltas); state.md registry row 4 + locked numbers.
STEP 7: standard final response.

STOPPING RULES:
- Stop if holding the curtain online breaks the entry watch or reconnect.
- Stop if the curtain cannot keep painting at the drain rate (report the measured
  curtain frame times).
```

### QA Starter Prompt
```
This is Phase 4 (QA) of the Load-screen settle feature: World-entry settle curtain.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit the settle curtain for correctness, starvation, cap behavior, parity and
regressions.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-04 (the promise) and the
  Phase 4 diff.
STEP 2 - AUDIT (parallel, COVERAGE not filtering):
- Correctness: arrival keys always beat debt; the cap always lifts the curtain (even if
  worldSettle throws or never settles); the establishing shot still works; the reveal
  re-enables input exactly once; graphics rebuild and reconnect are unaffected.
- Parity: offline and online take the same policy with the documented differences.
- Regression: rerun the bench (login + teleport); compare with the baseline and Phase 4 notes.
- Test coverage (test-coverage-auditor): the deliberate pin changes are decisive.
- Dead code: the old 0-online branches are removed, not shadowed.
- Plus render-performance-reviewer, frontend-seam-reviewer, cross-platform-sync,
  qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 5.
```
