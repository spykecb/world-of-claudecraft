# Phase 11: Tune, measure, close

Slice: use the bench data to tune the per-tier caps and budgets, fix the top residual
post-reveal hitches the bench still shows (bounded), record the results against the baseline,
capture screenshots, and then run the final whole-feature QA with the packet teardown offer.

Start here (2026-12-24): before the matrix, attribute the freeze right after a first login with
new shaders, on a production bundle (progress.md "Phase 10 QA"). Two user decisions are waiting
in state.md "OPEN items" (hidden-tab time, a cap above 60 s): ask, do not assume.

Deliverables:
1. A tuning pass:
   - Run the full matrix: every path, with and without look-around, desktop High and Low,
     plus phone or tablet if available; N >= 3 runs, reporting the median.
   - Tune:
     - the curtain caps (within the locked about 10 s / 15 s; changing those needs the user);
     - the curtain paint ceiling;
     - the settle-arm budgets;
     - the constrained-tier ring.
   - Record every changed constant and the reason in state.md.
2. Residual fixes: take at most the top 3 residual hitch sources the attribution names,
   each as its own small module change with a test. Anything bigger becomes a deferred
   follow-up issue, listed and not done here.
3. Write up the results and open the PR:
   - `docs/perf/post-load/results.md`: a before/after table vs `baseline.md`, with uncapped
     FPS (vsync and the frame limit off) plus busy ms, curtain duration, cap-hit rate, and
     machine and flags.
   - Before/after screenshots of the loading screen progress, desktop + mobile, under
     `docs/screenshots` (`pr-screenshots` skill).
   - The PR body per `.github/PULL_REQUEST_TEMPLATE.md`, targeting `release/v0.46.0`. It
     states the stacked dependency on #4772 / #4774, unless they have landed and the branch
     was rebased.

### Starter Prompt
```
This is Phase 11 of the Load-screen settle feature: Tune, measure, close.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: tune per tier from the bench data, fix the top residual hitches (max 3), and
document before/after vs the baseline, ready for the PR.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan (perf-measure-fps-vsync-off). Check whether
#4772 / #4774 have landed in release/v0.46.0; if so, ask the user before rebasing.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md (all registry rows, locked numbers), progress.md,
  phase-11-tune-measure.md, docs/perf/post-load/baseline.md
- the bench CLI (registry rows 1-2), the tunable constants introduced in Phases 4-7
Returns: the tunables with their current values, and the bench commands per cell.

STEP 2 - EXECUTE:
- Run the full matrix (one agent, raw output kept out of context, returning the median
  table + the attribution for the worst 5 cells).
- Tune (you), re-run the affected cells.
- Residual fixes: up to 3 parallel agents, one per hitch source, each with ONLY its
  attribution + files; each change is small, module-first, tested.
- Write results.md; capture screenshots (pr-screenshots skill).

INVARIANTS: everything from state.md; the caps stay within the locked bounds unless the
user agrees; one scheduler; zero new live-program events; static preset only.

Out of scope: anything not named by the attribution; new features.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- `node scripts/gate_select.mjs` (the pre-merge bar); `npm run gate` if time allows.
- Reviewers per implementation-plan.md section 3 for the files touched.

STEP 4 - COMMITS:
- perf(render): tune the settle curtain budgets per graphics tier
- fix(...) per residual hitch
- docs(perf): record post-load results against the baseline
- docs(screenshots): loading screen progress before and after

STEP 5 - ACCEPTANCE:
- [ ] every cell is measured; results.md shows a post-reveal improvement in every scenario
- [ ] the tuned constants are recorded with their reasons
- [ ] gate_select is green; screenshots committed

STEP 6: progress.md; state.md.
STEP 7: standard final response; then hand off to the final QA.

STOPPING RULES: stop and ask if any scenario regresses vs the baseline after tuning, or
if hitting the targets needs caps beyond the locked bounds.
```

### QA Starter Prompt (FINAL: closes the packet)
```
This is Phase 11 (QA, FINAL) of the Load-screen settle feature: whole-feature QA,
PR, teardown.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: verify the whole feature against docs/load-screen-settle/qa-checklist.md, open the
PR, and offer the packet teardown.

STEP 0: worktree D:/Users/bihta/src/woc-load-settle, clean status, memory scan.
STEP 1: an Explore agent summarizes qa-checklist.md, state.md, progress.md, results.md,
  and `git diff --stat release/v0.46.0...HEAD` (excluding the stacked combined-branch
  commits).
STEP 2 - AUDIT (parallel, COVERAGE not filtering): one agent per qa-checklist section
  group (outcome + perf evidence; parity + determinism + authority; i18n + seams +
  hygiene; fairness + client + copy), plus the reviewers the whole diff triggers
  (implementation-plan.md section 3) and qa-checklist (run /qa).
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run `node scripts/gate_select.mjs`, separate
  commits.
STEP 5 - PR: after the user confirms, push the branch to origin and open the PR against
  levy-street/world-of-claudecraft release/v0.46.0 per .github/PULL_REQUEST_TEMPLATE.md,
  with the screenshots and results referenced and the stacked dependency stated.
STEP 6 - PACKET TEARDOWN: list every deferred follow-up FIRST. Then ask the user
  explicitly whether to remove docs/load-screen-settle/. On confirmation:
  `git rm -r docs/load-screen-settle/` and commit "docs: remove load-screen-settle planning
  scaffolding" (keep docs/perf/post-load/, which is evidence, not scaffolding). If the
  user declines, leave it. Never delete anything else; never `git add -A`.
FINAL: verdict (PASS / PASS-WITH-FOLLOWUPS / FAIL), counts found and fixed, the PR URL,
  deferred follow-ups, the teardown outcome.
```
