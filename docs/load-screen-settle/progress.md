# Load-screen settle: progress

## Status
| Phase | Title | Status | Commit(s) | Notes |
|---|---|---|---|---|
| 1 | Foundation + post-curtain bench | DONE, QA pending | cherry-picks `e4dbe61710` `8760c0aa18` `f646386cfc` `d33129a42d`; bench `d8b12259fb`; tests `c85f343ec8` | offline + online runs done, first numbers and deferrals in the notes below |
| 1 QA | | NOT STARTED | | |
| 2 | Instance + look-around bench, baseline | NOT STARTED | | |
| 2 QA | | NOT STARTED | | |
| 3 | Readiness signals | NOT STARTED | | |
| 3 QA | | NOT STARTED | | |
| 4 | World-entry settle curtain | NOT STARTED | | |
| 4 QA | | NOT STARTED | | |
| 5 | Warm radius: streaming drain | NOT STARTED | | |
| 5 QA | | NOT STARTED | | |
| 6 | Warm radius: all headings + archetypes | NOT STARTED | | |
| 6 QA | | NOT STARTED | | |
| 7 | Instance arrival curtain (client) | NOT STARTED | | |
| 7 QA | | NOT STARTED | | |
| 8 | Sim transfer-pending | NOT STARTED | | |
| 8 QA | | NOT STARTED | | |
| 9 | Server ack + wire + client | NOT STARTED | | |
| 9 QA | | NOT STARTED | | |
| 10 | Post-reveal telemetry | NOT STARTED | | |
| 10 QA | | NOT STARTED | | |
| 11 | Tune + measure + close | NOT STARTED | | |
| 11 QA (final) | packet close + teardown offer | NOT STARTED | | |

## Checklists

### Phase 1
- [x] terrain-chunk-streaming-gap's 4 commits cherry-picked (clean, no conflicts); its tests are green (`terrain_streaming` needs a longer timeout under a loaded box: it passes alone in about 35 s)
- [x] the pure post-load metrics core has tests (time-to-settle, >50/>100 ms counts, max, p99, uncapped FPS, 0-2 s / 2-5 s / 5-10 s windows)
- [x] the collector is installed before navigation and anchored on the curtain fade; `?fpscap=display` is verified (code reading, then a real run: `intent 0`, `targetIntervalMs 0`, `skipped 0` recorded per run)
- [x] the `post-load` scenario runs offline and online (local server) and writes JSON with the vsync-off flags in its metadata

### Phase 2
- [ ] delve (`drowned_litany`) and static dungeon enter + leave primitives work offline and online, anchored on the arrival
- [ ] the look-around sub-scenario (360 orbit + 60 yd walk inside the first 10 s) runs
- [ ] baseline captured (desktop High + Low; phone or tablet if available) in `docs/perf/post-load/baseline.md` + JSON

### Phase 3
- [ ] per-lane pending counts on the GPU queue; load-queue active/waiting counts exported
- [ ] `world_settle_core` pure verdict + progress + blockers, registered as a pure core, with tests
- [ ] renderer `worldSettleSnapshot()` assembled through the core; no behavior change (bench numbers unchanged)

### Phase 4
- [ ] settle admission arm admits debt lanes under a settle cover AFTER the arrival keys drain; tests
- [ ] the prewarm resume gate is released under the cover at world entry
- [ ] `src/game/load_settle.ts` holds the curtain until settled or capped (10 s / 15 s), online login included; the progress bar is real
- [ ] `arrival_warmup` / `ui_effects_profile` pins updated deliberately; bench shows fewer post-load hitches at login

### Phase 5
- [ ] zones prepared to the tier draw ring under the cover
- [ ] detail horizon fast arm under the cover reaches its outer ring
- [ ] views, grass, placed assets, water and decals drained around spawn under the cover; memory guard by static preset

### Phase 6
- [ ] all-heading compile/upload pass under the cover; zero new `live-program` events during the look-around scenario
- [ ] spawn-zone mob/NPC archetype + common VFX prewarm

### Phase 7
- [ ] delve arm in arrival readiness; delve enter raises the settle curtain (offline + online after `delveRun`)
- [ ] delve kit/marsh GLB preload when the board opens; delve archetype prewarm
- [ ] delve leave and static dungeon enter/leave use the settle curtain; bench shows the Litany improvement

### Phase 8
- [ ] `transfer_pending` SimContext module: start/end rules, inert + untargetable + AI-ignored
- [ ] headless auto-ack; RL observations unchanged for an auto-acked run
- [ ] determinism test + exploit tests (no stacking, no action while pending, ends on leave/disconnect)

### Phase 9
- [ ] server `transfer_ready` command validated + rate-limited; cap sweep with a named bound
- [ ] self wire field + ClientWorld mirror; parity pins updated
- [ ] client sends the ack when the instance curtain lifts; abuse tests

### Phase 10
- [ ] post-reveal metrics per entry path in the beacon; Prometheus series; tests

### Phase 11
- [ ] per-tier tuning recorded; results doc vs baseline; screenshots under `docs/screenshots`
- [ ] final QA (qa-checklist.md) PASS; packet teardown offered

## Notes per completed phase

### Phase 1 (first real numbers, 2026-11-25)
Command: `node scripts/profile.mjs post-load --mode offline|online --repeat 3` against this
worktree's Vite DEV server (`:5180`) and a local `ALLOW_DEV_COMMANDS=1` server (`:8787`), Edge
158 headed on an RTX 3070 (ANGLE D3D11), 1920x1080, fresh temp profile per run (cold browser
cache), vsync AND frame-rate limit off, `?fpscap=display&governor=0`, fine pointer pinned (see the
trap below). Evidence class: no-vsync attribution, not perceptual; build: vite-dev, SMOKE ONLY.
Medians of 3 valid runs (the settle median is over SETTLED runs only):

| Mode | settle | >50 ms | >100 ms | max | p99 | uncapped FPS (0-2 / 2-5 / 5-10 s) | long tasks | busy ms per window |
|---|---|---|---|---|---|---|---|---|
| offline | 5339 ms | 9 | 0 | 93.0 ms | 58.2 ms | 73 (51 / 62 / 87) | 2 | 1053 / 2166 / 4138 |
| online | 5991 ms (2 of 3 settled) | 9 | 1 | 306.1 ms | 58.8 ms | 80 (68 / 73 / 91) | 4 | 1233 / 2299 / 4311 |

Run to run spread is wide (offline settle 4.0 to 5.9 s, >50 ms count 8 to 17; online settle
5.6 to 6.4 s with one run never settling, >50 ms count 8 to 11), so Phase 2 baselines need at
least 5 repeats and must quote the range. The collector's own sampler cost about 100 to 137 ms
per run over 157 to 227 calls (under 1 ms per call, `counts.samplerMs`).

Caveats to carry into Phase 2:
- The curtain-up time (about 36 to 39 s) is the cold Vite dev server compiling modules. It is NOT
  representative of production. Phase 2 should also capture a production build
  (`vite build` + preview) before the baseline is frozen. Every run records `buildKind`.
- Busy ms per window excludes the first 360 to 500 ms: `__game` (and `perf.reset()`) only appear
  that long after the `fade` edge (`anchor.gameOffsetMs`), so the first sample is taken after the
  reset. The reveal frame itself is reported separately as `metrics.revealFrameMs` (unclipped).
- `Profiler.enter()` still injects its own late `__prof` rAF collector and sleeps 1500 ms after
  entry. The bench reads only the pre-navigation collector, but that second frame loop is a
  small perturbation the harness owns.
- Online `settle` includes the same dev-server cost on the client; the server was local.
- Only the FIRST reveal is anchored. Re-armed raises are recorded in `curtain.reveals` but the
  windows are not re-based (Phase 2 adds the arrival scenarios).

HARNESS TRAP (also in memory): this machine is a touchscreen box, so a stock puppeteer browser
reports `pointer: coarse` + `hover: none`. The game then picks the phone UI and online entry stops
on the mobile preflight modal (even the existing `fps --mode online` hangs). The bench launches with
`--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`
and records `metadata.desktopUi` / each run's `input.phoneTouch`. Any earlier capture taken on this box
without that flag measured the touch UI.

Environment notes: the pnpm install in this worktree was replaced by a `robocopy` of the main checkout's
`node_modules` (the frozen-lockfile install crawled, about 2 packages per minute). Versions of vitest,
tsc, biome, puppeteer-core, three and vite matched; the lockfiles differ in a few transitive packages
(glob, follow-redirects). Run a real `pnpm install --frozen-lockfile` before the final merge gate.

Known failure at the phase base, NOT caused by Phase 1: `tests/monolith_budget.test.ts` (renderer.ts
is 12181 lines, ceiling 12176, identical before the cherry-pick; raising a ceiling is a maintainer
decision, so it is left red here and needs an extraction or a recorded decision at the base merge).
The two Windows-only arms of `tests/loopback_guard.test.ts` were fixed in Phase 1 by normalizing
`scriptSources` paths to forward slashes.

Review verdicts (render-performance-reviewer, test-coverage-auditor, run on the Phase 1 diff):
no render/GPU-scheduler violation in the terrain cherry-pick. The auditor's five BLOCKING pin gaps
(strict >50/>100, the exact 3000 ms quiet boundary, the p99 index, the serialization test) and the
SHOULD-FIX validity items (dropped frames, truncated busy windows, per-run validity, derived vsync
metadata, evidence class, build kind) were fixed before the commit.

Deferred (Phase 1 QA or Phase 2):
- `Profiler.enter()` still runs inside the measured window (`__game` wait polling, overlay
  dismissal, a 1500 ms sleep, the late `__prof` rAF loop, offline invulnerability timer, first-spawn
  intro skip). It needs a `postEntry: false` option in `harness.mjs`; disclosed here, not yet fixed.
- The curtain anchor ignores re-raises mid-window (such a run is marked invalid via `laterCoverUps`).
- Run 1 versus runs 2..N differ by the driver shader cache and OS file cache; report them apart.
- The online `settle` can be null when a hitch lands in the last 3 s of the 13 s series; lengthen
  the margin if that proves common.
- `terrain_streaming.test.ts` needs more than its 20 s default timeout when the box is loaded.
