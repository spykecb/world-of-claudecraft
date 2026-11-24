# Load-screen settle: packet entry point

Goal: cut the lag and pop-in a player sees in the first seconds after a loading screen
lifts (login into the world, same-map teleports, and entering or leaving an instance such as
the Drowned Litany delve). The preparation happens BEHIND the loading screen, and the tier's
full draw set around the player is warmed so that looking around and walking off right after
load does not start a new wave of loading.

Branch: `feature/load-screen-settle` (worktree `D:/Users/bihta/src/woc-load-settle`), stacked
on `origin/perf/combined-governor-deferred` (fork PRs #4772 + #4774) on top of
`release/v0.46.0`. The deliverable PR targets `release/v0.46.0`.

## Read in this order
1. [brainstorm.md](brainstorm.md): what is broken today, why, the approved design, research.
2. [state.md](state.md): locked decisions, constraints, validation matrix, gotchas, per-phase
   registry of new files and signals. Every session reads this first (through an Explore agent).
3. [implementation-plan.md](implementation-plan.md): phase table, canonical workflow, review
   dispatch rules, i18n policy, cross-cutting gates.
4. [progress.md](progress.md): status table and per-phase checklists.
5. [qa-checklist.md](qa-checklist.md): whole-feature matrix run once by the final QA phase.

## Phase files (each holds its implementation prompt AND its QA prompt)
| # | File | Slice |
|---|---|---|
| 1 | [phase-01-foundation-bench.md](phase-01-foundation-bench.md) | Branch foundation + post-curtain hitch bench (login) |
| 2 | [phase-02-instance-bench-baseline.md](phase-02-instance-bench-baseline.md) | Instance + look-around scenarios, baseline capture |
| 3 | [phase-03-readiness-signals.md](phase-03-readiness-signals.md) | `worldSettle` readiness surface (no behavior change) |
| 4 | [phase-04-world-entry-settle.md](phase-04-world-entry-settle.md) | Settle-driven curtain at login + blocking teleports |
| 5 | [phase-05-warm-radius-streaming.md](phase-05-warm-radius-streaming.md) | Drain streaming systems to the tier's full draw set under the curtain |
| 6 | [phase-06-warm-360-archetypes.md](phase-06-warm-360-archetypes.md) | All-heading prewarm + zone roster archetypes |
| 7 | [phase-07-instance-arrival-curtain.md](phase-07-instance-arrival-curtain.md) | Delve/dungeon enter + leave get a real settle curtain (client) |
| 8 | [phase-08-sim-transfer-pending.md](phase-08-sim-transfer-pending.md) | Sim transfer-pending state (WoW worldport-ack model) |
| 9 | [phase-09-server-transfer-ack.md](phase-09-server-transfer-ack.md) | Server ack command, cap, wire, ClientWorld, client ack |
| 10 | [phase-10-post-reveal-telemetry.md](phase-10-post-reveal-telemetry.md) | Fleet metric keyed to time since reveal |
| 11 | [phase-11-tune-measure.md](phase-11-tune-measure.md) | Tune per tier, measure vs baseline, screenshots, final QA + teardown |

Start: open a fresh Claude Code session in the worktree and paste the Phase 1 starter prompt.
Every phase runs as its own fresh session; its QA prompt runs as another fresh session.
