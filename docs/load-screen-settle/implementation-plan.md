# Load-screen settle: implementation plan

## Contents
1. Phase summary
2. Canonical workflow (every phase)
3. Review dispatch rules (the one canonical copy)
4. i18n policy (the one canonical copy)
5. Code hygiene
6. Cross-cutting gates
7. Validation (see state.md matrix)
8. Dependencies between phases

## 1. Phase summary
Every implementation phase is followed by its QA phase, and each runs as a separate fresh
session. Both prompts live in the phase file.

| # | Phase | Deliverables (short) | Main surfaces | Reviewers (typical) |
|---|---|---|---|---|
| 1 | Foundation + post-curtain bench | cherry-pick terrain streaming gap; pure post-load metrics core + tests; pre-navigation collector anchored on curtain fade; `post-load` login scenario (offline + online) | `scripts/profiler/`, `scripts/profile.mjs`, render (cherry-pick) | render-performance-reviewer (cherry-pick + probe), test-coverage-auditor |
| 2 | Instance + look-around bench, baseline | delve/dungeon enter + leave primitives; look-around sub-scenario; baseline capture doc + JSON | `scripts/`, `docs/perf/post-load/` | test-coverage-auditor (if tests added), otherwise none |
| 3 | Readiness signals | per-lane queue pending; load-queue counts; `world_settle_core` pure verdict + progress; renderer `worldSettleSnapshot()`; no behavior change | `src/render/` | render-performance-reviewer, frontend-seam-reviewer |
| 4 | World-entry settle curtain | settle admission arm; resume gate released under cover; `src/game/load_settle.ts` policy (cap 10/15 s, online login too); real progress bar; deliberate test updates | `src/render/`, `src/game/`, `src/main.ts` (thin) | render-performance-reviewer, frontend-seam-reviewer |
| 5 | Warm radius: streaming drain | zones to the tier draw ring; detail horizon fast arm under cover; views/grass/placed assets/water/decals drained around spawn; memory guard by static preset | `src/render/` | render-performance-reviewer, frontend-seam-reviewer |
| 6 | Warm radius: all headings + archetypes | all-heading compile/upload pass under cover; spawn-zone mob/NPC archetype + common VFX prewarm | `src/render/` | render-performance-reviewer |
| 7 | Instance arrival curtain (client) | delve arm in arrival readiness; delve kit/marsh GLB preload; delve archetype prewarm; enter + leave for delves and static dungeons use the settle curtain | `src/render/`, `src/game/`, `src/ui/` (board preload) | render-performance-reviewer, frontend-seam-reviewer, cross-platform-sync (online `delveRun` wait) |
| 8 | Sim transfer-pending | `src/sim/transfer_pending.ts` behind SimContext; start on instance transfer, end on ack/cap/leave; inert (no own actions) but visible, targetable and attackable (WoW login logic); headless auto-ack; determinism test | `src/sim/`, `headless/` | architecture-reviewer, cross-platform-sync, privacy-security-review (new state an exploit could abuse) |
| 9 | Server ack + wire + client | server `transfer_ready` command (validated, rate-limited, own player only); cap enforced; self wire field; ClientWorld mirror; client sends ack when the instance curtain lifts | `server/`, `src/net/`, `src/world_api/` (if a member), `src/game/` | privacy-security-review, cross-platform-sync, server-hot-path-reviewer |
| 10 | Post-reveal telemetry | first-10-s hitch metrics per entry path in the perf beacon; Prometheus series; settle wait + cap-hit flag | `src/game/perf*.ts`, `server/http/client_perf_metrics.ts` | render-performance-reviewer, privacy-security-review, server-hot-path-reviewer |
| 11 | Tune + measure + close | per-tier cap/budget tuning from bench data; residual top hitches fixed (bounded); results doc vs baseline; screenshots; final QA + teardown | mixed | qa-checklist + whatever the diff touches |

## 2. Canonical workflow (every phase)
1. STEP 0 pre-flight: clean `git status` in the worktree; memory scan.
2. STEP 1: an Explore agent loads state.md, progress.md, the phase file and the named sources,
   and returns a summary. The orchestrator never reads planning docs or the monoliths whole.
3. STEP 2: pick the lightest orchestration. Request fan-out EXPLICITLY and name the split.
   Each agent gets only the Explore summary and its own files.
4. STEP 3: validation from the state.md matrix, then reviewers per section 3. Do not commit
   while any BLOCKING finding is open.
5. STEP 4: 2 to 5 Conventional Commits with a scope and a body. Use EXPLICIT paths, never
   `git add -A`; no em dashes, en dashes or emojis.
6. STEP 5: every acceptance criterion in the phase file is checked.
7. STEP 6: update progress.md and the state.md registry; record surprising rules in memory.
8. STEP 7: end with the status, files touched, validation results, review verdicts, deferrals
   and a one-line handoff.

## 3. Review dispatch rules (the one canonical copy)
Check `git diff --name-only <phase-start>..HEAD` and spawn ONLY the reviewers whose surface the
diff touches. The roster and what each owns is the "Reviewer coverage" table in
`docs/qa-gate.md`. Triggers:
- `render-performance-reviewer`: any diff under `src/render/`, any new GPU producer, any
  change to preparation, admission, prewarm, VFX lifetime, perf probes, or client/fleet perf
  telemetry.
- `frontend-seam-reviewer`: `src/ui/`, `src/styles/`, `src/render/` presentation code, and
  graphics-tier files under `src/game/` (`ui_effects_profile.ts`, the curtain policy).
- `architecture-reviewer`: any `src/sim/` change (determinism, rng draw order, tick phase
  order, the SimContext seam).
- `cross-platform-sync`: IWorld facets, sim behavior or events, wire fields, commands, the
  matchers, the RL surface, and any online/offline split in the curtain logic.
- `privacy-security-review`: `server/`, `src/net/`, `src/admin/`, deploy or secret files,
  SQL/auth, any new command a client can send, and any new state a client could abuse
  (transfer-pending).
- `server-hot-path-reviewer`: new per-tick server work (the pending-cap sweep), new broadcast
  or self-wire fields, and new metrics ingestion.
- `database-performance-reviewer` / `migration-safety`: only if a phase adds SQL or a
  persisted-state shape (none planned; transfer-pending is NOT persisted).
- `content-obligations-reviewer`: only if a `src/sim/content/` record changes (none planned).
- `gate-integrity-reviewer`: only if gate or CI files change.
- `test-coverage-auditor`: when tests are the deliverable (Phases 1, 2, and every QA phase).
- `qa-checklist`: every QA phase (the phase-completion gate).
Prompt every reviewer for COVERAGE, not filtering: "report every issue including low-severity
and uncertain ones; ranking happens in a later step". If a reviewer truncates, resume it with:
"Stop reading more files. Output the full report now based on what you've already seen. No
more tool calls. Format: BLOCKING / SHOULD-FIX / NICE-TO-HAVE / VERDICT." Docs-only or
bench-only diffs with no matching surface spawn NONE.

## 4. i18n policy (the one canonical copy)
Every new player-visible string (loading stage labels such as "Preparing the world", any
progress caption, any toast) is a `t()` key added in ENGLISH to the matching
`src/ui/i18n.catalog/<domain>.ts` module and rendered via `t()`. Never edit the
`src/ui/i18n.locales/` overlays (release-time maintainer work). The one exception is M16: a
wordy new English value also needs its non-Latin fills in the same change. Sim and server stay
language-agnostic, but any player text they emit needs a matcher rule in `src/ui/sim_i18n.ts`
/ `src/ui/server_i18n.ts` in the SAME change. The S3 guard
(`tests/localization_fixes.test.ts`) enforces it. Numbers and percents go through
`formatNumber` / `Intl`. Full model: root `CLAUDE.md` and `src/ui/CLAUDE.md`.

## 5. Code hygiene
Module-first per the root Modularity section and the `extract-and-test` skill. The monolith
ratchet `tests/monolith_budget.test.ts` enforces it: `renderer.ts` and `main.ts` are at or
near their ceilings, so new logic is a sibling module and the coordinator stays a thin
consumer. After an extraction, LOWER the ceiling. Every new behavior gets tests; sim changes
get a determinism assertion. Update or remove the tests you break (deliberately, with the
rationale in the test name). Delete replaced code, unused imports and dead types. Never
hand-edit generated files.

## 6. Cross-cutting gates
- **Performance.**
  - Every phase from 4 on re-runs the post-load bench (Phase 1/2 harness) on the scenarios it
    touches and records uncapped FPS (vsync and the frame limit off) plus busy ms. A phase
    that makes any post-load metric worse is not done.
  - Wins are judged by the state.md comparison rule (decision 7) in a SAME-SESSION interleaved
    A/B against the phase-start build (decision 8), never against the frozen baseline numbers
    from another session; the machine's state alone moved a login cell from 28 to 14.
  - The settle work runs behind the curtain. After the reveal, the per-frame budgets stay as
    they are.
  - There are no per-tick allocations in sim or server hot paths.
- **One scheduler.** New preparation goes through `background_gpu_queue.ts` and the
  admission/budget cores; every new GPU producer has a prewarm home or a compile gate (see
  `src/render/CLAUDE.md`). Zero new `live-program` events.
- **Fairness.** The tier radius reads the STATIC preset via `src/game/ui_effects_profile.ts`
  or `gfx.ts`, never the governor. Nothing after the reveal hides actionable information.
- **Client.** The loading screen on phones keeps its safe areas. Verify with
  `node scripts/mobile_visual.mjs` in any phase that changes the curtain DOM or labels.
- **Server authority** (Phases 8 and 9): the client ack only ends the pending state early,
  and the server cap is enforced server-side.
- **Deploys** are never part of a phase (`DEPLOY.md`). Never set `ALLOW_DEV_COMMANDS=1` in
  production. The bench's online runs use a LOCAL server with dev commands.

## 7. Validation
The matrix by change type lives in `state.md`. Phase files name the rows they need. The
pre-merge bar is `node scripts/gate_select.mjs`; `npm run gate` is the deeper check. Tier
detail lives in `docs/qa-gate.md`.

## 8. Dependencies
1 -> 2 -> 3 -> 4 -> 5 -> 6 is the client spine. 7 needs 3 and 4. 8 needs nothing render-side
and may run after 4. 9 needs 7 and 8. 10 needs 4. 11 needs everything.
