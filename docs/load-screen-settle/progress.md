# Load-screen settle: progress

## Status
| Phase | Title | Status | Commit(s) | Notes |
|---|---|---|---|---|
| 1 | Foundation + post-curtain bench | DONE | cherry-picks `e4dbe61710` `8760c0aa18` `f646386cfc` `d33129a42d`; bench `d8b12259fb`; tests `c85f343ec8` | offline + online runs done, first numbers and deferrals in the notes below |
| 1 QA | | PASS-WITH-FOLLOWUPS | `e7b6aa4466` `697aba289d` `cee5ce9415` `b5b66a47b0` | settle redefined; protocol hardened; production evidence and deferrals in the notes |
| 2 | Instance + look-around bench, baseline | DONE | bench `30a7717722` `2e168a51f4` `c39d47b4f9`; baseline docs commit below | 6 paths x look-around, High + Low warm and High cold, 7 runs each, production bundle; `docs/perf/post-load/baseline.md` |
| 2 QA | | PASS-WITH-FOLLOWUPS | `c11680813e` `b4441340ca` `cff533b777` | stall counted; visible-hitch comparison rule locked; walk fixed; 4 leave look cells await recapture |
| 3 | Readiness signals | DONE (bench not run) | see git log (`feat(render)` x3 + `test(render)`) | read-only `worldSettle` verdict; the bench A/B is deferred to Phase 4, see the notes |
| 3 QA | | PASS-WITH-FOLLOWUPS | see git log (`fix(render)` x2 + `test(render)`) | one false-unsettle source fixed (cosmetic tail pieces); test gaps closed; Phase 4 and 5 contracts recorded |
| 4 | World-entry settle curtain | DONE (acceptance item 4 NOT met at login) | `7e2dce29ce` `5e31e14a49` `28f0a1e1f1` `1882a5bc42` `61f70d0824` `cfc199b7ba` `3d6070a616` `1d6ca99fa8` | login hitches 28 to 1 median, but every login wait reaches its cap on the horizon's scene-compile debt (Phase 5); teleports settle in about 2 s |
| 4 QA | | PASS-WITH-FOLLOWUPS | `08db0bd6ee` `843d0b437d` `a16a6e37ec` `0b8eed6dcc` `bcccf14297` `eb6e424799` `09108d3fa7` + docs | the tail-piece blocker identified (debt tails, now compile-debt); end reason on the entry-wait event; a teleport inside the login curtain replayed; pad Cancel gated; the wait always lifts once; look-around cells captured (login hitches 35 to 2); login still caps on the horizon (Phase 5) |
| 5 | Warm radius: streaming drain | DONE (login still caps) | `1fe38364b7` to `41b58763ee`, `33af037cb4` `9cdc1d47b9` `a086d33289` | the teleport settle wait is about 2 s (the whole curtain about 15 s) and the curtain paints in under 0.1 s; High login hitches 3 to 0 median after the QA fixes; login still reaches its cap |
| 5 QA | | PASS-WITH-FOLLOWUPS | `b6954b7664` `29b4fd9940` `f45f7a1cc3` `16e1a350d3` `fcba72ca83` `d2efb0d123` `cf7c56e751` + docs | the prop fix had kept the login horizon shut, now fixed; High login beats the phase-start build; Low waits about 2 s longer; login still caps; two teleport freezes unattributed |
| 6 | Warm radius: all headings + archetypes | CLOSED, no code (measured, rejected) | docs only | the look-around bar is already met on High login and teleport at `961018f3c5`; the archetype prewarm made the first seconds after the reveal worse and was dropped; the all-heading pass was not built |
| 6 QA | | NOT NEEDED (no code landed) | | |
| 7 | Instance arrival curtain (client) | DONE (High, online only) | `0b450091b5` `9185a6da24` `b0840e6c18` `21c7c247fb` `854b4da6df` | every dungeon and delve door raises a settle curtain; Litany enter 3.5 to 0 visible frames over 50 ms behind about 3 s of curtain, leaves 4 to 5 down to 0 behind about 1 s; dungeon enter curtain 16 to 5 s |
| 7 QA | | PASS-WITH-FOLLOWUPS | `1ae8cef8b1` `9bccf56abf` `9fd8f7fd15` `f5a58768e6` + docs | the door rule narrowed to a return to seen ground, a late curtain and unbounded waits fixed; door freezes of 200 to 450 ms gone; no teleport regression found |
| 8 | Sim transfer-pending | SKIPPED (user, 2026-12-23) | | |
| 8 QA | | NOT NEEDED | | |
| 9 | Server ack + wire + client | SKIPPED (user, 2026-12-23) | | |
| 9 QA | | NOT NEEDED | | |
| 10 | Post-reveal telemetry | DONE | see git log (`feat(game)` + `feat(server)`) | every loading screen's first 10 s reaches the fleet metrics, by path and tier |
| 10 QA | | PASS-WITH-FOLLOWUPS | see git log (`fix(perf)`) | lost, smoothed and misbooked records fixed; forged counts bounded |
| 11 | Tune + measure + close | NOT STARTED | | |
| 11 QA (final) | packet close + teardown offer | NOT STARTED | | |

## Checklists

### Phase 1
- [x] terrain-chunk-streaming-gap's 4 commits cherry-picked (clean, no conflicts); its tests are green (`terrain_streaming` needs a longer timeout under a loaded box: it passes alone in about 35 s)
- [x] the pure post-load metrics core has tests (time-to-settle, >50/>100 ms counts, max, p99, uncapped FPS, 0-2 s / 2-5 s / 5-10 s windows)
- [x] the collector is installed before navigation and anchored on the curtain fade; `?fpscap=display` is verified (code reading, then a real run: `intent 0`, `targetIntervalMs 0`, `skipped 0` recorded per run)
- [x] the `post-load` scenario runs offline and online (local server) and writes JSON with the vsync-off flags in its metadata

### Phase 2
- [x] delve (`drowned_litany`) and static dungeon enter + leave primitives work offline and online, anchored on the arrival (offline: all six paths smoke-run on the Vite dev server; online: all six, smoke on dev, then the baseline on a production bundle)
- [x] the look-around sub-scenario (360 orbit + 60 yd walk inside the first 10 s) runs (per-segment metrics and live-program events; a login look-around waits for the reveal and is invalid outside 0 to 10 s)
- [x] baseline captured (desktop High + Low warm, High cold) in `docs/perf/post-load/baseline.md` + JSON. Phone or tablet: NOT captured (no device available to the harness; recorded in baseline.md)

### Phase 3
- [x] per-lane pending counts on the GPU queue; load-queue active/waiting counts exported
- [x] `world_settle_core` pure verdict + progress + blockers, registered as a pure core, with tests
- [x] renderer `worldSettleSnapshot()` assembled through the core; no behavior change
- [ ] bench numbers unchanged: NOT RUN. Decision 8 asks for a same-session interleaved A/B of two
      production bundles (about 2 h of headed browser time). The change adds no per-frame work
      (the probe runs only when polled, and `perfStats().worldSettle` is cached for 1 s), so
      Phase 4's login A/B, which must be run anyway, is the first real comparison.

### Phase 4
- [x] settle admission arm admits debt lanes under a settle cover AFTER the arrival keys drain; tests
- [x] the prewarm resume gate is released under the cover at world entry
- [x] `src/game/load_settle.ts` holds the curtain until settled or capped (10 s / 15 s), online login included; the progress bar is real
- [x] `arrival_warmup` / `ui_effects_profile` pins updated deliberately; bench shows fewer post-load hitches at login (28 to 1 median)
- [ ] the bench beats the baseline by the comparison rule: login FAILS (transfer to settled 7.5 s worse, every wait reaches its cap on the horizon); teleport passes (hitches tie, settled within the spread)

### Phase 5
- [ ] zones prepared to the tier draw ring under the cover: DROPPED (user, 2026-12-22). Waiting on them held every teleport to its cap; only zones inside 80 yd hold the curtain
- [x] detail horizon fast arm under the cover (reaches its outer ring in most runs; a capped login can still lift on `horizon`)
- [x] views, grass and placed assets (water and decals have no input on purpose, state.md) drained around spawn under the cover; memory guard by static preset
- [ ] the bench beats the phase-start build by the comparison rule: High login PASSES (QA); Low login does not (hitches tie, curtain about 2 s longer); teleport was only benched against it on 3 runs, before the QA fixes

### Phase 6
- [x] zero new `live-program` events during the look-around scenario, no High look-around frame over 100 ms (met without new code; the all-heading pass was NOT built)
- [ ] spawn-zone mob/NPC archetype prewarm: built, measured worse, dropped (see the Phase 6 notes); class VFX not attempted

### Phase 7
- [x] delve arm in arrival readiness; delve enter raises the settle curtain (offline + online after `delveRun`; benched online only)
- [x] delve kit/marsh GLB preload when the board opens; delve archetype prewarm (the board preload itself is not benched: the bench enters without the board)
- [x] delve leave and static dungeon enter/leave use the settle curtain; bench shows the Litany improvement

### Phase 8
- [ ] `transfer_pending` SimContext module: start/end rules, inert (no own actions) but visible, targetable and attackable (WoW login logic)
- [ ] headless auto-ack; RL observations unchanged for an auto-acked run
- [ ] determinism test + exploit tests (no stacking, no action while pending, ends on leave/disconnect)

### Phase 9
- [ ] server `transfer_ready` command validated + rate-limited; cap sweep with a named bound
- [ ] self wire field + ClientWorld mirror; parity pins updated
- [ ] client sends the ack when the instance curtain lifts; abuse tests

### Phase 10
- [x] the client core is tested; the beacon carries it once per loading screen, with its size pinned
- [x] the server copy is bounded and allowlisted; Prometheus series by path x tier; tested
- [x] a local run shows the series (login and dungeon enter, below)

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

### Phase 1 QA (2026-11-25): PASS-WITH-FOLLOWUPS
Audits run on `b9889d64e5..b3290efd66`: a correctness and dead-code pass, `test-coverage-auditor`,
`render-performance-reviewer` (evidence quality), plus two production-build runs and one real install.

**Found and fixed** (commits `e7b6aa4466`, `697aba289d`, `cee5ce9415`, `b5b66a47b0`):
- **Settle definition was wrong** (planning error, corrected in phase-01). The old rule ("the first
  instant followed by 3 s quiet") scored a run 0 when its hitches came after a quiet first 3 s. A
  production run did exactly that, with a 355 ms frame at about 6 s. Settle is now the end of the
  LAST hitch, provided the series then runs 3 s quiet: 0 when there is no hitch at all, censored
  otherwise.
- **Censored median.** An unsettled run now ranks as +Infinity instead of dropping out (the old
  median ignored the worst runs). The summary always prints `settledRuns/validRuns`.
- **Busy windows.** A truncated busy window (`usable === false`) is now excluded from the median.
  Busy is also reported per covered second and per frame.
- **Harness work inside the window.** `Profiler.enter({ postEntry: false })` returns right after the
  500 ms-polled boot wait. The post-entry sleep, clicks, `__prof` evaluate, position read and
  invulnerability (offline hp accessor, online dev command) no longer run in the measured seconds.
  Correction to the Phase 1 notes: no late `__prof` rAF loop ever ran in post-load; it was only a
  script evaluation.
- **Spawn cinematic.** A fresh level-1 character played the 9 s intro: offline skipped it by Escape
  about 0.5 s after reveal, while online played it fully, so the two modes measured different
  scenes. A pre-navigation seed now marks it as seen (`--intro seen`, the default; `--intro play`
  measures first spawn), and every run records `introPlayed` plus an `intro-mismatch` reason.
- **Warm profile, online.** The reused profile kept the previous run's `woc_session`, so each new
  character was created under the old account and never entered. The seed now forgets it once per
  tab. Verified live: 3 fresh accounts, each with `last_login` set.
- **Protocol.**
  - `--warmup N` (default 1, required for `--profile warm`), `--profile warm|cold` (default warm),
    `--allow-dev`, `--tier` recorded as explicit or not.
  - Per run: a try/catch, so one failure no longer discards the set (`error` reason); `runIndex`;
    `cacheState`; per-run comparability against the first valid run (`not-comparable`).
  - Fail closed online unless `/api/status` through the page proxy reports the local profiler
    capability (the proxy could otherwise point at production).
- **New validity reasons:** `vite-dev-build`, `short-series`, `long-tasks-dropped`,
  `fps-cap-unknown`, `possibly-vsynced`.
- **New per-run fields:** `revealFrameMs`, `coverToSettledMs`, `fadeEndMs`, sampler cost per
  window, the hitch list, a compact `__loadProfile` summary, and the bundle `entryScript`/
  `entryHash` (it now matches the production `main-<hash>.js`).
- **Collector.** The sampler cadence is 500 ms, and each call is logged. Attaching mid-fade no
  longer records a spurious reveal.
- **Test gaps closed:** auditor items B1, S1 to S8, S10 and N1 to N4, N6. Terrain S6: super-chunk
  merges are pinned under a player focus move, and the first terrain test has a 60 s timeout.

**Production-build evidence** (online only: a production bundle has no offline mode, see state.md).
Edge 158, RTX 3070, vsync and frame limit off, `--intro seen --tier high`:

| Cell | runs | curtainUp | settle (settled/valid) | >50 | >100 | max |
|---|---|---|---|---|---|---|
| cold profile | 2 | 34.5 to 34.9 s | censored (1/2) | 19 | 3.5 | 298 ms |
| warm profile, after the fix | warm-up + 2 | 26.3 / 27.8 s | censored (1/2) | 20 | 3 | 315 ms |

- **The roughly 40 s curtain is NOT a dev-server artifact.** It is 35 s cold and about 27 s warm on
  a production bundle. Most of the warm saving is `first-frame-wait`; the renderer constructor
  (about 7.8 s), zone prepare (about 4.2 s) and the initial prewarm (about 7.5 s) are unchanged.
  Phase 2 should attribute this from the per-run `__loadProfile`.
- **Post-reveal pattern:** a dense band of 50 to 300 ms frames in the first 0 to 2.7 s, then a
  steady 60 to 90 ms hitch every 0.5 to 2.5 s through about 10.5 s. Settle is censored about half
  the time at the 13 s series end.

**Real install:** `pnpm install --frozen-lockfile` into a throwaway worktree (`../woc-lss-install`)
took 37 min, exit 0 (not hours). On it at `cee5ce9415`, `tsc` is clean and 513 of 514 Phase 1
tests pass. The one failure is the base's `renderer.ts` monolith ceiling, which predates Phase 1.
The copied `node_modules` hoists a different `glob` (14.0.3 vs the lockfile's 7.2.3), so gate on a
real install, not the copy.

**Deferred to Phase 2:**
- Freeze the statistic at N >= 7 after one warm-up, on a production bundle (phase-02 updated).
- Consider a longer series (the horizon plus a longer quiet margin), since settle is censored
  about half the time with the 13 s series.
- A returning-character cell: reuse one account and character across runs, so the
  new-character tutorial path is not the only one measured.
- `post-load-compare` with a rank test.
- On the error path, keep the raw page state.
- Restart or reset the server per batch.

**Game bug found (outside this packet; needs its own test-first fix and issue):** the first-landing
camera fall (`src/game/arrival_cinematic.ts`) cancels itself on its second frame for every new
character. The fall writes `camDist = 55`. `tickCameraZoomCeiling` (`src/game/camera_zoom_wiring.ts`)
then clamps it to `BASE_ZOOM_MAX` 22 in the same frame, and on the next frame `main.ts` reads
22 != 55 as a user zoom and cancels. New players are left at a steep 22 yd overhead framing, and
the bench's 10 s window is measured from that camera.

**Still red at the base:** `tests/monolith_budget.test.ts` (`renderer.ts` 12181 > 12176). It needs
an extraction or a maintainer decision before the merge gate.

### Phase 2 (instance and look-around bench, baseline, 2026-11-26)
Command: `node scripts/profile.mjs arrival --path <login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave>
--mode offline|online [--look-around] [post-load flags]`; the matrix driver is
`node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load ...` (resumable). Code under test
`2e168a51f4`; production bundle `main-BsIFgQC2.js`; Edge 158, RTX 3070, vsync and frame limit off.
The full method, flags, machine and the 30-cell table are in `docs/perf/post-load/baseline.md`.

**The 3 worst cells** (median frames over 50 ms in (0, 10 s] after the observed anchor):
1. `online-login-look-high`: 36 (26 to 43), never settled (0 of 7).
2. `online-login-high`: 28 (18 to 35), settle 5.6 s (7 of 7), cover-to-settled 31.3 s, reveal frame 311 ms.
3. `online-login-high-cold`: 19 (13 to 36), settled 1 of 7, curtain up 35 s, reveal frame 756 ms.

Other findings that shape Phases 4 to 7:
- Every delve or dungeon LEAVE at High has a single arrival frame of about 210 ms plus 3 to 4 frames
  over 50 ms, with no curtain at all. Enter paths have about 1. Phase 7 owns this.
- A blocking teleport has few post-reveal hitches (median 3 High, 1 Low) but a 12 s curtain; its
  settle is bimodal (IQR 6.2 s), so judge it by counts and guards.
- Low is far calmer at every path (login 8 against 28). Quote any win per tier.
- Warm login curtain is 25.5 s against 35.1 s cold, on a production bundle.

Anchoring: delve enter and every leave raise no curtain, so they anchor on a player position jump
(the page commits after 1500 ms; the `delveRun` change and `dungeonEntrySeq` are also watched). The
`transfer` window (the command mark) is reported beside the observed window; it includes the curtain.

**Review (test-coverage-auditor, run on `30a7717722`): 2 BLOCKING, 10 SHOULD-FIX, 6 NIT, all fixed
in `2e168a51f4`** except the deferral below. BLOCKING: the curtain arm of cover-to-settled was not
pinned; a login look-around could start before the reveal. Also fixed: a lost backslash in the
live-program key normalizer, warm and cold matrix cells sharing one id, per-segment busy ms, the
ring-truncation flag, the per-frame delveRun watch. No render-performance-reviewer: scripts and
docs only.

**Harness traps found:**
- The online capability handshake times out if the server has just restarted; wait for
  `/api/status` to answer before launching.
- A stale `dist-server/server.cjs` and a throwaway Postgres container were used for the local server
  (`DATABASE_URL` on its own port); never point a profiler run at a shared database.
- `vite preview` needs `--strictPort` and proxies `/api` and `/ws` to the local server, so the
  capability check goes through the preview URL.
- `summary.json` used to cover only the latest invocation; it and `--table` now read every cell
  file in the out dir (`c39d47b4f9`).
- Long headed capture runs (2 h 20 min per 12 cells) take the machine's focus and crashed a
  terminal session once; leave the box alone during a capture.

**Deferred (Phase 2 QA or later):**
- Phone or tablet baseline (no device; the bench is desktop only and would also have to drop the
  fine-pointer pin).
- Extract the near-copy of `runPostLoadOnce` inside `arrival_run.mjs` into a shared session helper.
- Low tier cold, and look-around cells in the cold set, were not captured (secondary cells; time).
- Attribute the 25 to 35 s login curtain from the per-run `__loadProfile` (still unstudied here).
- The Phase 1 QA deferrals not covered here still stand: a returning-character cell, a rank-test
  `post-load-compare`, keeping the raw page state on an error run, a server reset per batch.
- One cold run threw (`online-dungeon-enter-high-cold`, run 3, kept as an error run): the cause
  is in that cell's JSON; look at it if the cold dungeon-enter cell is used for a verdict.

### Phase 2 QA (2026-11-26): PASS-WITH-FOLLOWUPS
Audits run on `f77ee1cecc..5d00719657`: a correctness and anchor pass (`tmp/qa2/correctness.md`) and
`test-coverage-auditor` (`tmp/qa2/coverage.md`). Both were short and read-only, two at a time,
with vitest at `--maxWorkers=2`. No browser capture ran in this QA (see "Still to capture").

**Handoff question (skipping the session-code dedupe during the capture): sound.** Refactoring
the runner mid-capture would have changed the code being measured. The baseline is frozen now,
so the extraction landed here, before Phases 4 to 7 edit both runners. It was proven
behavior-neutral against the `2e168a51f4` code with one fake Profiler: 36 runner and option
combinations gave identical records, key order and logs.

**Found and fixed** (commits `c11680813e`, `b4441340ca`, `cff533b777`):
- **The arrival stall was clipped out of the count.**
  - Curtain-less anchors (position jump, delveRun change) are stamped on the stalled frame itself,
    so the straddler clip cut a 120 to 210 ms frame the player SEES down to under 1 ms.
  - Non-reveal anchors now count the straddler unclipped; reveal anchors keep the clip.
- **A win could appear by construction once a curtain is added.**
  - Leave counts had an IQR of 0, so a new curtain absorbing 3 frames would have "passed".
  - New `visibleOver50` / `visibleOver100` / `visibleMaxMs`: frames from the command mark to
    the cover-up, plus 10 s after the reveal, with the stall unclipped.
  - `transferToSettledMs` is now censored, with settled/N.
  - Locked as state.md decision 7; the Phase 4, 5 and 7 acceptance points at it.
- **The look-around walk barely walked on leave paths** (delve leave 0.7 yd, dungeon leave
  25 yd of 60).
  - The walk now faces away from the nearest door, exit or portal within 40 yd, and turns up to
    3 times when stalled. It records `walk {requestedYd, coveredYd, heading, turns}`.
  - A walk under 50% of the request is invalid (`walk-blocked`, judged on straight-line
    displacement, since that is what exposes new streaming).
- **Commit mixing (BLOCKING).**
  - The table and a resume could silently mix captures from different commits.
  - Rows now carry `gitHead`/`dirty`/`dirtyPaths`, and the summary flags `mixedCommits` and
    duplicate cell ids. Resume reruns a cell captured at another commit.
  - The dirty check ignores the capture out dir. This explains the baseline's `dirty: true`
    (29 of 30 cells): the run's own output files. After `2e168a51f4` only the table tooling
    changed, so the measured code was unchanged.
- **Dungeon-enter proof was movement-only.**
  - `dungeonEntrySeq` is not mirrored to the client online, so the seq watch was dead online and
    baseline.md wrongly claimed it.
  - Runs now record `nearDungeonExit` (and the yards to it); the proof is `dungeon-exit` or
    `movement-only`.
- **Smaller fixes:**
  - `flags.tierExplicit` was false at the top level.
  - `LOGIN_LOOK_DELAY_MS` only sized a timeout, so it was raised to 6000 and documented.
  - Every coverage gap is closed: the `--table` CLI path, the summary.json exclusion fixture,
    the anchor freezing once ready, small steps never adding up to a jump, the no-reveal
    look-around record, a hitch that tells the transfer and observed windows apart, the
    tie-break, and the skip cases.
- **Validation:** `tsc` is clean; 498 bench tests pass in 12 files; biome has no errors; no
  dashes.

**Re-derived baseline** (from the stored JSON, no recapture; `--rederive`). Visible >50 at High:
- **dungeon-leave and delve-leave: 3 -> 4.** The arrival stall is now counted.
- **dungeon-enter: a 325 to 430 ms frame between the command and its cover-up in 4 of 7 runs**,
  which the old count never saw. Phase 7 owns it.
- **login-high: 28 (unchanged).**
- **Invalid until recaptured:** the four leave look-around cells (delve-leave-look and
  dungeon-leave-look, High and Low), all `walk-blocked`.
- **Not re-derivable** (stated in baseline.md): `nearDungeonExit`, and FPS and p99 re-anchored
  on the stall (raw frames were not stored).

**Captured after the QA fixes** (`docs/perf/post-load/qa2-recapture/`, 42 of 42 runs valid):
- The walk fix works live: about 60 yd on both leave paths. The four leave look cells are
  recaptured and replace the invalid ones.
- Reproducibility: `dungeon-leave-high` reproduces exactly. `login-high` does NOT (28 -> 14 over
  50 ms). The OLD harness, run in the same session, also gives a median of about 13.5, so the
  harness is neutral and the drift is machine state. This is locked as state.md decision 8:
  every later claim is a same-session interleaved A/B; the frozen numbers give magnitude only.

**Deferred:**
- The error run in `online-dungeon-enter-high-cold` (run 3) was a real game failure: "Asset
  loading failed", 4 KTX2 textures on a cold profile. It is not a harness bug, and the cell
  stays at 6 of 7 valid. File an issue if it repeats.
- JSON size: 4.3 MB per full capture, plus the re-derive rewrite. Slim the per-run records
  before the next full recapture.
- No offline cells exist. Any offline comparison is dev smoke only (Phase 7 updated).
- The Phase 1 and 2 deferrals still stand: phone or tablet, Low cold, cold look-around, the
  login curtain attribution, a returning-character cell, a rank-test compare, and a server
  reset per batch.

### Phase 3 (readiness signals, 2026-11-26)
Read-only signals, no behavior change. What landed:
- **Queue:** `pendingByLane(out)` on `BackgroundGpuQueue` fills a caller-owned `GpuLanePending`.
  A lane counts what is waiting PLUS the unit running (a lane must not read drained while its
  last unit executes); admission-refused units stay counted. `waitingTails` counts released
  tails except those of the cosmetic lanes (BACKGROUND, BOOT_RESUME), which never end.
- **Counters:** `LoadQueue` getters + `assetLoadCounts(out)` (loader.ts) +
  `characterStreamPending()` (boot set and creature stream; the crowd prefetch asks the loader
  directly and has no counter); `RevealGateCore.heldKeys` / `arrivalHeldKeys`;
  `EntryDetailHorizonAdmission.isActive` / `currentHoldReason`; `DelveInteriorTracker.pendingCount`;
  `StaticInteriorTracker.inFlightCount`.
- **Core:** `src/render/world_settle_core.ts` (registered pure core): `judgeWorldSettle(inputs, out)`
  into a caller-owned verdict, 15 ordered blocker kinds, stated weights, progress against a run
  peak that lives in the caller's verdict. Cosmetic lanes ignored with reasons in the header.
- **Probe:** `src/render/world_settle_probe.ts` (assembler, fakes in its test),
  `renderer.worldSettleSnapshot(radius)` (a thin delegate over a lazy probe),
  `perfStats().worldSettle` via `probe.stats(80)` (own verdict, cached 1 s, fresh copy) and a
  `settle ...` line on the `?perf` overlay (`src/game/world_settle_overlay_line.ts`).
- **Monolith:** `renderer.ts` was already 5 lines OVER its ceiling at the phase start (12181 vs
  12176, `monolith_budget` red). Two behavior-neutral extractions (`quality_buckets_stats.ts`,
  `perf_frame_readouts.ts`) paid that and the delegation; the ceiling is lowered to the exact
  12173. Four source-scan wiring tests were repointed at the new modules.

**Review (render-performance-reviewer, frontend-seam-reviewer; both resumed once after a turn
limit):** fixed: running unit uncounted in its lane, cosmetic tails leaking into `waitingTails`,
only one of the four view gate flags read, perf reads sharing the curtain's progress peak,
perfStats cost (now cached), the wrong max-rule comment, the four broken wiring tests, missing
tests for the extracted readouts and the overlay line.

**Handoff to Phase 4 (must read):**
- `compile-debt` blocks under an arrival cover (`gpuPrepCoverAdmits` refuses BOOT_DEBT and a
  refused unit stays pending). The settle curtain needs its own admission arm that runs debt once
  the arrival keys drain, or it idles to its cap. Written in the core header.
- Nothing calls `probe.reset()` yet; the curtain owns the progress peak and must reset it per
  load or teleport (expose a renderer accessor when the first consumer lands).
- Inputs that can outlast real readiness (failed view builds, the world-wide far bake lane, the
  horizon `frame` hold, a failed vista bake, a paused queue) are listed in the core header; the
  curtain cap is their backstop.

**Deferred:**
- Interiors not yet scheduled read 0 (`pendingCount` / `inFlightCount` count started builds
  only). A "the player's interior is built" bit (`isDungeonSettled`, the delve equivalent) belongs
  to Phase 7 with the instance arrival curtain.
- A zone the Drakelands kit lane holds counts as pending until prepared (Phase 5 open item).
- The bench A/B, as above.

### Phase 3 QA (2026-11-29): PASS-WITH-FOLLOWUPS
Audits run on `a18557b34c..3fce110094`: a false-settle hunt by the main session, plus
`render-performance-reviewer`, `test-coverage-auditor`, `frontend-seam-reviewer` and `qa-checklist`
(two at a time, vitest at `--maxWorkers=2`). No browser capture ran (the bench A/B stays with
Phase 4).

**Verdict honesty.**
- **No false "settled" found in the pipeline.** Verified by reading:
  - every gate piece stays counted until it settles, through the running unit and the released
    tails;
  - `SerialGateLane.pending` counts the gate in flight;
  - dungeon and delve builds await their gated attach, so the tracker counts cover the gate;
  - a zone joins `preparedZones` only after its features, water and sky;
  - the four view gate flags match the `ENTITY_GATE_STAND_INS` rows that hide a view. The weapon
    swap gate has no flag, but the character it swaps on keeps drawing.
- **One endless "unsettled" source, FIXED.** `linkedProgramTouchPriority` and `texturePrepPriority`
  run every non-actionable gate's touch and upload pieces at TAIL_PIECE. A cosmetic BACKGROUND or
  BOOT_RESUME gate's tail therefore landed in the `tail-piece` blocker, which the core header said
  was ignored. New `GpuWorkRunOptions.settleLane` (counting only: scheduling and admission never
  read it) lets both lanes count each piece in its gate's lane.
- **The landing frame, documented as a Phase 4 contract (not a code change).** A poll taken before
  one frame at a new origin can read settled. Reveal keys exist only once a cull consulted them, and
  the candidate list and the horizon move in the frame.
- **Inputs that can outlast readiness, now listed in the core header:** a view gate whose link
  never settles (the gate timeout is diagnostic only), cold reveal keys, and the view flags read
  with no radius.

**Found and fixed** (commits below):
- **Cosmetic tail pieces leaked into `tail-piece`:** fixed with `settleLane`, pinned in the queue
  and both lane suites.
- **The overlay's peak was never reset:** `probe.reset()` now resets the perf readout's verdict
  too and drops its cache, so a small teleport after a big boot no longer reads near 100%.
- **Test gaps (auditor: 3 BLOCKING, 4 SHOULD-FIX):**
  - the 1 s stats cache expiry is now decisive;
  - the origin is moved on each axis;
  - `assetLoadCounts` is summed over all three queues by class (a mocked `LoadQueue`);
  - every numeric input has a NaN and an Infinity case;
  - the character stream drains on land, fail and demand;
  - the renderer's source closures are pinned by source scan;
  - all 15 weights are pinned to literals.
- **Smaller:**
  - the zone exactly at r, the views Map in the neutrality check, the `pendingByLane` doc, and
    the shared stats copy described honestly;
  - the probe is generic over the host's zone type, so the renderer's `zoneSettled` closure no
    longer casts to `ZoneDef`;
  - the state.md registry no longer quotes the ceiling number.
- **`qa-checklist`: READY** (0 BLOCKING). A side effect it confirmed as intended: the spirit veil
  prewarm's touch pieces (gate lane BOOT_DEBT) now count as `compile-debt`, not `tail-piece`.
- **Validation:** `tsc` clean; 22 touched and dependent test files pass (583 tests); biome on the
  changed files has no errors (one pre-existing warning on a line outside the diff).

**Production cost, noted:** `perfStats().worldSettle` is read on every session by the forensics
sample and the headroom poll. Each read walks once (cached 1 s), so it costs one walk every few
seconds, never per frame.

**Deferred:**
- To Phase 4 (state.md OPEN): reset per load, poll from the second frame, copy the verdict.
- To Phase 5 (state.md OPEN): grass, placed assets, water, decals and terrain chunks have no settle
  input.
- NITs left: `perf_frame_readouts.ts` could be a registered `*_core`; literal expectations in
  `perf_stats_readouts`; the repointed wiring scans do not strip comments.
- Still not run: the bench A/B (Phase 4's login A/B is the first comparison) and
  `node scripts/gate_select.mjs` (stops at biome on files this program never touched).
- `tests/asset_load_counts.test.ts` imports the whole character asset tree fresh and timed out at
  20 s once under a loaded parallel run (6 s alone). Its two import-heavy tests now take 60 s.

### Phase 4 (world-entry settle curtain, 2026-11-29)
Commits `7e2dce29ce` (settle admission arm), `5e31e14a49` (the curtain), `28f0a1e1f1` (its
suite), review fixes `1882a5bc42` and `61f70d0824`, then `cfc199b7ba` (no gameplay key behind
the curtain), `3d6070a616` (the bench records each curtain's outcome) and `1d6ca99fa8` (the
wider released-tail cap under the curtain).

**What landed:**
- **Settle arm** (`gpu_prep_budget_core.ts`, `gpu_prep_admission.ts`, `arrival_cover.ts`
  `setArrivalSettle`):
  - While a settle curtain waits, `BOOT_DEBT` and `BOOT_RESUME` are admitted only once the
    arrival has drained: no imminent held key; nothing pending at actionable, live,
    visible-prewarm or tail-piece; no arrival link in flight. `BACKGROUND` stays refused.
  - Every admission is paced by a 70 ms cover ceiling instead of the live budget. The first
    unit of a frame always runs, and unmeasured kinds keep their one-per-frame cap.
  - Nothing ages under the arm, so the cover drop starts no starvation burst.
  - The released-tail cap widens from 2 to `SETTLE_COVER_TAIL_LIMIT` (6).
  - The view-create budget drops its hitch rule under the arm (`view_create_budget.ts`, an
    extraction that also paid for the probe reset and lowered the `renderer.ts` ceiling).
- **Curtain** (`load_settle_core.ts` pure, `load_settle.ts` wiring):
  - Login and blocking teleports wait for the verdict or the cap (10 s, 15 s constrained, from
    the static profile), online and offline alike.
  - A settled reading counts from the second poll only; a broken probe fails open; the probe
    resets per run; the verdict is copied per poll.
  - The bar fills 92 to 100 (login) and 96 to 100 (teleport) from real progress.
  - The resume gate, the character stream and the far vista now start under the cover.
  - The login curtain is main.ts's in-flight warmup until its fade ends.
  - No gameplay key acts behind the curtain (`gameplay_input_gate.ts` `loadingCurtainUp`).
  - Each outcome is recorded on `window.__wocLoadSettle`, which the bench reads as `loadSettle`.
- **Removed, not shadowed:** the online 0 wait, the fixed 1.8 s offline cover,
  `awaitArrivalReveals` and its constants; their pins were rewritten deliberately.

**User decision (2026-11-29):** every arrival follows WoW LOGIN logic. The character is in the
world, visible, targetable and attackable while loading, and is controllable only when loading
finishes. The bar to meet: once controllable, loading has stopped, except what approaching new
objects bring. Phases 8 and 9 were amended (no untargetable, AI-ignored or no-damage rules).

**Review (render-performance-reviewer, frontend-seam-reviewer, cross-platform-sync):**
- Fixed:
  - a teleport during the longer login curtain left input off for the session;
  - a stale stream-order pin (`ios_entry_memory`) was red;
  - tail pieces and in-flight arrival links read as drained;
  - unknown kinds bypassed their per-frame cap;
  - the bar was repainted every frame;
  - the docs said all input was suspended.
- Ruled by the user: the online hold length, and the device-gated cap. The fairness doc
  (settle curtain entry) records the trade.

**Bench: same-session interleaved A/B** (A = `866ef12426`, B = `1d6ca99fa8` code; production
bundles on :5181 / :5182; local `ALLOW_DEV_COMMANDS=1` server on the throwaway bench DB; online,
High, warm profile, 5 runs per cell, ABBA; `tmp/p4ab/final/`, not committed):

| cell | visible >50 ms (median, range) | max frame | live links | curtain up | reached settled |
|---|---|---|---|---|---|
| login A | 28 (22 to 36) | 328 to 1629 ms | 1 to 2 | 26.9 s | 32.2 s (cover to settled) |
| login B | **1 (0 to 5)** | 50 to 117 ms | 0 | 36.2 s | 39.7 s |
| teleport A | 2 (2 to 6) | 59 to 651 ms | 0 | 12.2 s | 16.1 s (12.9 to 22.9) |
| teleport B | 2 (0 to 2) | 47 to 729 ms | 0 | 14.5 s | 17.4 s (15.1 to 24.3) |

**Comparison rule (state.md decision 7):**
- **Login:** visible hitches drop far beyond both IQRs (a clear win).
  - Every B login wait reached its 10 s cap, and time to settled is 7.5 s worse. So the
    acceptance item FAILS, and the user's bar is not met.
- **Teleport:** visible hitches tie.
  - Transfer to settled is within the spread (no worse beyond the IQR).
  - The settle wait ended settled in all 5 runs, about 2 s.
  - The curtain stays within the cap.
- **Look-around cells:** not captured (deferred to Phase 4 QA). They cannot move the verdict.

**Why the login curtain still reaches its cap:**
- **First batch (tail cap 2):** 0 of 5 settled; the blockers at the lift were large (up to 446
  visible-prewarm units and 73 reveal keys).
- **Tail cap 6:** 2 of 3 diagnostic logins settled (at 8.2 s and 9.1 s). In the final batch all 5
  reached the cap on `horizon:1` alone, sometimes with one tail piece.
- **The horizon** sits at its first ring (240 yd) with hold reason `compile-debt` until about 20 s
  after the reveal (more than 30 s on build A, so this predates Phase 4). It waits on nine
  deferred `scene:N` units of the boot's scene compile. They resume one at a time with a HELD
  tail, about 2 s each: roughly 20 s of serial driver time, which no admission order fits
  inside 10 s.
- **Tried and reverted (no measured effect):** a horizon frame-gate bypass under the arm, and a
  one-unit-per-4-frames debt trickle.
- **Handed to Phase 5:** the horizon cover arm must make that scene compile parallel (or release
  its tail) behind the curtain, or the horizon cannot finish there.

**Validation:**
- `tsc` clean.
- Game/curtain and render matrices green (31 files, 1015 tests), plus the touched suites after
  each fix.
- Biome: no errors on the changed files.
- Ceilings lowered: `renderer.ts` and `main.ts`.
- Not run: `node scripts/gate_select.mjs` (stops at biome on files this program never touched,
  Phase 3 notes); the browser prewarm suites; `mobile_visual` (no curtain DOM or caption change).

**Deferred:**
- To Phase 4 QA: the look-around cells; the tail piece that outlives the login wait (two units
  queued at `TAIL_PIECE` in their own right, unidentified); the end reason in the `entry-wait`
  event.
- To Phase 5: the horizon's scene-compile debt behind the curtain (above).

### Phase 4 QA (2026-11-30): PASS-WITH-FOLLOWUPS
Audits on `866ef12426..41129e1dc7`, run in parallel with a tool budget each:
- a fresh correctness audit;
- `test-coverage-auditor`, `render-performance-reviewer`, `frontend-seam-reviewer` and
  `cross-platform-sync`;
- then `qa-checklist` over the whole range including the fixes (READY, 0 BLOCKING).

**Findings** (deduplicated across reviewers):
- **BLOCKING: 2, both fixed.** Two test gaps: "no blockers on a settled lift" passed with the guard
  removed, and main.ts's `loadingCurtainUp` producer had no pin.
- **SHOULD-FIX: 25.** 20 fixed, 5 deferred with owners (below).
- **NIT: 24.** 5 fixed, the rest are listed under Deferred.

**Fixed** (one commit each):
- `08db0bd6ee` **The tail-piece blocker, the Phase 4 deferral.** The "one or two units at
  TAIL_PIECE" were not TAIL_PIECE units. They were the boot debt's own released link tails (the
  prewarm resume's debt pieces release theirs at BOOT_DEBT), which the verdict folded into
  `tail-piece`. They are a real debt unit, not a stuck one, and they already carried their
  lane, so no producer needs a `settleLane`. The queue now counts them as
  `GpuLanePending.debtTails` and the verdict sums them into `compile-debt`. Bench proof: the
  Phase 4 head's capped logins read `tail-piece:1,horizon:1`, and this head's read
  `compile-debt:1,horizon:1`.
- `843d0b437d` **The end reason, the Phase 4 deferral.** The `entry-wait` event carries how the
  wait ended (`GpuPrepEvent.detail`: `settled`, `cap`, `probe-error`), and the beacon's
  `entryReveal.waits[].end` reports it. The server stores `entryReveal` opaquely, so no
  server change is needed.
- `a16a6e37ec` **A teleport inside the login curtain lost its own curtain** (a Phase 4
  regression; correctness, parity and frontend all found it).
  - Cause: main.ts holds the login curtain as its in-flight warmup for up to the cap, and the
    zone warm tracker consumed the jump.
  - Fix: the tracker latches a teleport-sized jump or a rift exit while a warmup is in flight
    (`createZoneWarmTracker(isRiftBand, busy)`) and replays it once the warmup clears. Walking
    never latches.
  - Also fixed: the curtain's fade delay is read at the reveal, the same moment revealWorld reads
    its own, so a reduced-motion flip mid-wait can no longer end the warmup before input returns.
  - main.ts stays at its ceiling.
- `0b8eed6dcc` The gamepad's Cancel cleared the target from behind the curtain.
- `bcccf14297` **The wait lifts once, always, and its bar is honest.**
  - A throw while recording the outcome left the curtain up for good.
  - A frame source that registered a poll and then threw ended the run twice, dropping another
    owner's settle arm.
  - The bar rounded to 100% while the screen was still up.
  - `__wocLoadSettle` is published at module load, so `[]` (nothing ended yet) reads apart from
    `undefined` (no settle build).
- `eb6e424799` Pins: the tail cap is pinned to 6, inert with the cover down, and widened mid-park
  on the next frame. In the coverage auditor's list, S1 to S10, B1, B2 and N2 are closed across
  the commits above.
- `09108d3fa7` Docs:
  - the settle arm's "BACKGROUND stays refused" now names the TAIL_PIECE pieces it admits;
  - the fairness entry no longer describes the instance transfer-pending state as built;
  - the fairness entry states the teleport's movement-then-keys split (350 ms).

**Regression bench**:
- Setup: same session, interleaved. A = `866ef12426`, B = QA head `09108d3fa7`, each a
  production bundle. Local `ALLOW_DEV_COMMANDS=1` server on the bench DB. Online, High, warm
  profile, `--warmup 1` per block, ABBA.
- Raw files: `tmp/p4qa/` and `tmp/p4qa-c/` (not committed).
- Evidence quality, stated first: this session ran on a slow and memory-pressed box.
  - The login curtain rose 10 to 26 s after page start (Phase 4: about 2 s).
  - Claude Code reaped the background shells once on low memory; the processes survived.
  - Several A runs failed the harness's 30 s boot wait, so some cells have 2 or 3 valid runs.
  - Every look-around run on both arms is flagged `walk-blocked` (geometry stops the walk at
    24.2 of 60 yd at the spawn), so the look cells are read from all runs.

| cell | visible >50 ms, median (range) | max frame | live programs | curtain up | wait end |
|---|---|---|---|---|---|
| login-look A | 35 (18 to 41), 5 runs | 254 to 1692 ms | 2 per run | 25.8 s | (no wait) |
| login-look B | **2 (1 to 5)**, 5 runs | 54 to 410 ms | 0 to 1 | 43.1 s | cap 5/5 (`horizon:1`, `compile-debt:1` in 4) |
| login A | 28.5 (27 to 30), 2 runs | 1010 to 1368 ms | 1 to 2 | 25.8 s | (no wait) |
| login B | **1 (1 to 2)**, 5 runs | 56 to 111 ms | 0 | 36.0 s | cap 5/5 |
| teleport A | 4 (1 to 5), 5 runs | 66 to 129 ms | 0 | 11.2 s | (no wait); transfer to settled 16.6 s (4/5) |
| teleport B, slow box | 3 (0 to 4), 5 runs | 50 to 612 ms | 0 | 21.1 s | teleport cap 5/5 (`horizon:1`); 27.4 s (3/5) |
| teleport-look A | 1.5 (1 to 2), 2 runs | 66 to 67 ms | 1 | 11.7 s | (no wait) |
| teleport-look B, slow box | 5 (4 to 7), 3 runs | 573 to 972 ms | 1 | 21.5 s | teleport cap 2 of 3 (`horizon:1`) |

**Teleport check.** The B teleport capped where Phase 4's settled in about 2 s. To separate code
from machine, the Phase 4 head (C = `41129e1dc7`) ran interleaved C, B, B, C, 3 runs per block,
once the box had recovered (login curtain rising at about 2 s):

| block | visible >50 ms, median (range) | curtain up | teleport wait | transfer to settled |
|---|---|---|---|---|
| C 1 (box still slow) | 3 (3 to 5) | 23.3 s | cap 3/3 (`horizon:1`) | 32.6 s |
| B 2 | 2 (1 to 2) | 15.3 s | settled 3/3 (1.9 to 2.2 s) | 22.8 s |
| B 3 | 2 (2 to 15) | 16.9 s | settled 3/3 (2.2 to 6.1 s) | 25.7 s |
| C 4 | 0 (0 to 1) | 15.3 s | settled 3/3 (1.9 to 2.1 s) | 16.4 s |

- The bench fires the teleport about 19 s after the login reveal.
- On a slow box the post-login horizon (the boot's scene-compile debt) is still running at that
  point, so the teleport wait inherits `horizon:1` and runs to its cap. That holds on the Phase 4
  head and the QA head alike.
- On a recovered box both settle in about 2 s. The QA fixes are not a teleport regression; the
  horizon debt is the coupling.

**Comparison rule (state.md decision 7):**
- **Login, with and without look-around:** visible hitches drop far beyond both IQRs (35 to 2,
  28.5 to 1), with 0 or 1 live programs during the look-around against 2. Time to settled is
  still worse and every wait reaches its cap, so the acceptance item still fails at login. This
  is the Phase 4 result, reconfirmed.
- **Teleport:** hitches tie, and the wait settles in about 2 s on a recovered box.
- **Teleport-look:** inconclusive. It was captured in the slow window with 2 and 3 valid runs.
  The B orbit frames of 573 to 972 ms sit on the capped `horizon:1` wait. Recapture it in
  Phase 5's bench on a clean box.

**Validation:**
- `tsc` clean.
- The state.md matrix rows "Render" and "Game / curtain", plus every suite this QA touched,
  `--maxWorkers=2`: 32 files, 1006 tests, all pass.
- Biome on the changed files: no errors.
- `main.ts` stays at its ceiling.
- Not run: `node scripts/gate_select.mjs` (stops at biome on files this program never touched,
  Phase 3 notes), the browser prewarm suites, and `mobile_visual` (no curtain DOM change).

**Deferred (state.md OPEN):**
- To Phase 5:
  - The widened tail cap is shared by debt and BOOT_RESUME links.
  - One roughly 2 s unit can run past the 70 ms ceiling as the frame's first unit.
  - Debt has no progress guarantee while arrival lanes refill.
  - The drain test sees only queue-resident arrival work.
  - Recapture teleport-look on a clean box.
- To Phase 7: a dungeon-entry edge or a ferry landing seen behind another curtain is still
  dropped.
- NITs left:
  - The per-frame drain cache.
  - The Electron hidden shell runs the cap unseen and records `cap`.
  - `startUnderCover` shares one try across its three steps.
  - A `revealWorld` throw leaves an inert client (pre-existing).
  - Redundant bar writes at the band start and the end.
  - Pointer-lock mouselook behind a teleport curtain.
  - A graphics rebuild mid-wait has no landing-frame protection.
  - Stale `entryReveal` server fixtures.
  - Negative-only source pins and comment stripping in older scans.

**Handoff to Phase 5.**
- The login bar ("once controllable, loading has stopped") is decided by the horizon's
  scene-compile debt. Nine deferred `scene:N` boot-compile units resume one at a time with a held
  tail, about 2 s each, and the entry detail horizon holds its first ring (240 yd,
  `compile-debt`) until they settle. That is about 20 s of serial driver time on a fast box and
  more on a slow one.
- That debt holds every login to its cap. On a slow box it also reaches the next arrival: a
  teleport 19 s after login inherits `horizon:1`.
- The horizon cover arm must parallelize or release that compile behind the curtain. Read its
  success off the `end` reason: login waits ending `settled`, not `cap`.

### Phase 5 (warm radius, 2026-12-01; closed 2026-12-22)
**Stopped, then decided.** The first build (`41b58763ee`) made the verdict wait on the visible-zone
lane's whole queue. That lane builds one zone at a time at idle pace (3.6 to 9.6 s per zone here),
so every High teleport reached the 10 s cap on `zones`. User decision (2026-12-22): the goal is no
lag, and not waiting for the farther zones is preferred if the lag stays gone. `33af037cb4` waits
on zones inside the 80 yd probe radius only.

**Two freezes found behind the remaining numbers, both older than Phase 5:**
- *After the reveal* (170 to 260 ms, once 488, about 1.7 s in, same orbit angle). The boot budget
  ran out before `props.material-variants`, which had no resume route, so no prop program was
  prepared for the session and the Mirefen tavern's painted walls linked at the first look. A drop
  now stages the twins hidden for the compile collection (`stageOnDrop`, `9cdc1d47b9`); the great
  tree had the same defect. Cost: about 0.7 s of boot debt.
- *Before the curtain* (0.8 to 1.1 s on every teleport, every build). The frame that raised the
  curtain went on to sync the cold destination before the browser could paint. That frame now ends
  at the raise (`takeCurtainPaintFrame`, `a086d33289`). `visibleOver50` nearly always missed it: the
  frame ends within about 0.1 s of the observed cover-up, usually just after it. Read
  `coverUpAtMs - transferAtMs` as well.

**Bench** (2026-12-22, online, warm, High, look-around, `--walk-heading 1.05` at login; A = `890457de60`,
B = `41b58763ee`, D = `33af037cb4`, E = D + the props fix, F = E + the paint fix):

| Cell | A | B | D | E | F |
|---|---|---|---|---|---|
| Teleport: valid runs | 3 | 3 | 14 | 6 | 6 |
| Teleport: command to curtain | 0.87 to 1.06 s | 0.83 to 0.84 s | 0.83 to 1.24 s | 0.80 to 0.87 s | 0.05 to 0.08 s |
| Teleport: longest frame in the 10 s after the reveal | 54 to 488 ms | 181 to 227 ms | 45 to 257 ms | 46 to 66 ms | 48 to 68 ms |
| Teleport: frames over 50 ms, median (range) | 1 (1 to 3) | 3 (1 to 3) | 1 (0 to 6) | 0.5 (0 to 4) | 2 (0 to 3) |
| Teleport: settled before the cap | 3/3 | 0/3 | 14/14 | 6/6 | 6/6 |
| Login: valid runs | 3 | 3 | 12 | 6 | 3 |
| Login: longest visible frame | 52 to 114 ms | 43 to 173 ms | 40 to 256 ms | 40 to 136 ms | 109 to 168 ms |
| Login: settled before the cap | 0/3 | 1/3 | 1/12 | 0/6 | 0/3 |

This was not one interleaved session of all five: A and B ran only in its first hour, and E and F
were interleaved with D only, so compare neighbours, not A with F. Medians the table leaves out:

| Cell | A | B | D | E | F |
|---|---|---|---|---|---|
| Login: frames over 50 ms, median (range) | 1 (1 to 4) | 0 (0 to 7) | 0 (0 to 7) | 0.5 (0 to 1) | 2 (1 to 2) |
| Teleport: curtain up | 15.8 s | 22.1 s | 15.0 s | 14.8 s | 15.5 s |
| Teleport: transfer to settled | 19.4 s | 26.4 s | 19.7 s | 18.5 s | 19.9 s |

One of the 15 D teleport runs was invalid (a navigation destroyed the page context, not
investigated). Low was benched for A and B only (2026-12-01, 6 logins each: settled 2/6 and 0/6,
longest frames 39 to 2716 ms and 41 to 2297 ms); phone tiers were not benched. The teleport result
is the removal of the 170 to 260 ms freeze, not of every 50 to 68 ms frame.

**Open:**
- Login still reaches its cap. Of 20 capped E and F waits, 4 held `compile-debt:1` alone, 6 held
  `horizon:3` (the QA fixed that one) and 10 held reveal keys or visible prewarm. The boot debt is bound by the driver's
  link rate on this box, not by scheduling (unit overlap was tried and reverted).
- Login hitches after the lift (109 to 168 ms in the three F runs) are not attributed.
- Small live links left after a teleport: `bossImpostors`, `gloam_smoke`, `gale-features`.

### Phase 5 QA (2026-12-22): PASS-WITH-FOLLOWUPS
Four reviewers (render performance, frontend seam, test coverage, qa-checklist) plus a second
render pass over the fixes. No blocking code defect; three blocking test gaps, all closed.

**Fixed:**
- *The prop fix kept the login horizon shut* (`29b4fd9940`). The twins it stages are compile debt,
  and the horizon waited on ALL compile debt, so 6 of 21 E and F logins lifted with no ring open
  (0 of 32 B and D). The gate now reads the visible scene's units only (`visibleSceneLinkPending`).
- The curtain's fast terrain pace outlived the curtain (`f45f7a1cc3`).
- Constrained-memory devices built the full covered view burst at their memory peak (`16e1a350d3`).
- Dead arms removed (`fcba72ca83`), two stale pins and the test gaps (`d2efb0d123`), a bare
  `--walk-heading` refused (`cf7c56e751`).

**Bench** (2026-12-22, online, production bundles, vsync off, look-around; A = `890457de60`,
F = `a086d33289`, G = `bbeda9f747`; blocks interleaved within each cell: login High A F G G F A,
login Low A G G A, teleport F G G F F G; medians with ranges, warm runs):

| Cell | A | F | G |
|---|---|---|---|
| Login High: runs | 6 | 6 | 6 |
| Login High: frames over 50 ms | 3 (1 to 4) | 2.5 (0 to 6) | **0 (0 to 1)** |
| Login High: longest frame | 56 to 135 ms | 41 to 419 ms | 41 to 62 ms |
| Login High: curtain up | 36.2 s | 36.7 s | 36.4 s |
| Login High: settled before the cap | 0/6 | 1/6 | 0/6 |
| Login Low: runs | 6 | not run | 6 |
| Login Low: frames over 50 ms | 0 (0 to 1) | | 0 (0 to 1) |
| Login Low: longest frame | 22 to 678 ms | | 21 to 70 ms |
| Login Low: curtain up | 20.8 s | | 22.9 s |
| Login Low: settled before the cap | 6/6 | | 5/6 |
| Teleport High: runs | not run | 9 | 9 |
| Teleport High: frames over 50 ms | | 2 (0 to 5) | 2 (0 to 3) |
| Teleport High: longest frame | | 42 to 88 ms | 48 to 275 ms |
| Teleport High: curtain up | | 15.7 s | 15.4 s |
| Teleport High: transfer to settled | | 20.8 s (8 of 9) | 19.3 s |

Reading it (exact two-sided rank tests):
- **High login beats the phase-start build** (p = 0.006 on frames over 50 ms), with the curtain
  unchanged and inside its cap. G against F alone is not proven (p = 0.10).
- **Login still caps** in 6 of 6 G runs, on `compile-debt` and one or two visible prewarms, never on
  `horizon:3`. The user's bar (loading has stopped once the player is controllable) is not met.
- **Low login trades time for nothing proven**: hitches tie, the curtain is about 2 s longer
  (p = 0.026). A had frames of 287 and 678 ms where G's longest was 70 ms, too few to test.
- **First run on a fresh browser profile is not fixed**: all 5 High G warm-ups lifted at login on
  `horizon:3`, as did all 5 of F. The visible scene itself is still linking there.
- **Two G teleports froze** (112 ms at 0.2 s, 275 ms at 5.8 s) against none over 88 ms in F. Seven
  further profiled G teleports did not reproduce it; 2 of 9 against 0 of 9 proves nothing either way.
  NOT attributed.

**Memory** (textures allocated at the GL calls, about 13 s after the reveal, one run per cell): High
A 525 MB, D 867 MB, G 870 MB; Low A 322 MB, G 330 MB. Heap and geometry are level. Held for another
60 s, High A reads 886 MB and G 889 MB, so the warm set moves the same textures earlier rather than
adding any. No constrained or phone profile was measured.

**Checks:**
- The full gate at `b6954b7664` FAILED at its test step. Of its 80 failure lines, 65 also fail at
  `890457de60`; 2 were stale pins of ours (fixed); 12 passed when re-run at `bbeda9f747`; 1 is a
  Windows file-lock error in `static_sfx_serving`, whose file fails at `890457de60` too.
- Browser suite: 766 passed, 3 failed (`context_restore`, `foliage_impostor`,
  `weekly_vault_scale_layout`); the same 3 fail identically at `890457de60`.
- `tsc`, the env, server, bot and client builds: green. The full gate was NOT re-run after the fixes.

**Deferred:**
- A cap lift can leave up to 6 links in the driver (state.md). Login caps on nearly every High run,
  so this is the normal login case, not a corner.
- Name the owner of any frame over 100 ms in the bench: store `perfStats().buildLedger`,
  `zoneStreaming.last` and long-animation-frame attribution per run.
- `post_load_baseline.mjs` cannot pin the walk heading; the bench writers emit unformatted JSON;
  `foliage.settlePending` has no forwarding pin; no test runs the curtain raise and
  `takeCurtainPaintFrame` together.

**Handoff to Phase 7.** The delve and dungeon arrivals are untouched and are the original report.
Bench them against `bbeda9f747` or later, never against the frozen baseline.

### Phase 6 (all headings and archetypes, 2026-12-23): closed without code
**Decision (user, 2026-12-23).** Drop the change. It made the lag worse, and the High look-around bar is
already met without it.

**What was tried.** The boot manifest waits 4 to 7 s on `views.landmarks`, past its hard deadline, so the
player, mob, NPC and quest-object archetype entries after it are dropped. The change moved that wait to
after the manifest loop, so those entries ran, and recovered a roster that was still dropped in the
BACKGROUND lane. Both worked as built: every archetype entry ran, and on a slowed boot the roster was
ready 6 to 15 s after the check began.

**Same-session A/B** (online, look-around, warm profiles swapped between bundles halfway; K =
`961018f3c5`, N = K plus the change; median and range; all 30 look-around runs valid, zero
`live-program` events in both):

| Path | n | Metric | K | N | p |
|---|---|---|---|---|---|
| High login | 6 + 6 | visible frames over 50 ms | 0 (0 to 1) | 2.5 (1 to 6) | 0.006 |
| High login | 6 + 6 | longest frame, first turn, ms | 29 (26 to 47) | 90 (42 to 113) | 0.009 |
| High login | 6 + 6 | longest visible frame, ms | 46 (44 to 141) | 107 (82 to 261) | 0.065 |
| High login | 6 + 6 | look-around FPS, uncapped | 92 | 83 | 0.002 |
| High login | 6 + 6 | busy ms per s | 847 | 823 | 0.004 |
| High login | 6 + 6 | curtain, s | 34.7 | 32.7 | 0.13 |
| High login | 6 + 6 | settled before the cap | 4/6 | 5/6 | |
| Low login | 3 + 3 | longest frame, first turn, ms | 79 (78 to 440) | 1175 (94 to 1884) | 0.2 |
| Low login | 3 + 3 | settled before the cap | 3/3 | 1/3 | |
| High teleport | 3 + 3 | longest visible frame, ms | 54 (48 to 60) | 65 (51 to 71) | 0.4 |

Reading it:
- The p values are two-sided and not corrected for the number of metrics. Low and teleport have too few
  runs to separate; Low was judged on the size of the freezes, which the N warm-ups share (1865 ms High,
  1800 ms Low).
- Likely cause, NOT proven: the entries that now run leave link debt that drains in the first live
  seconds.
- An earlier benchmark was thrown away: a code review ran on the same PC during its first runs, and its
  script hid three failed runs.

**The all-heading pass (options a and b) was not built, and its cost was not measured.** On K the worst
High look-around frame was 64 ms at login and 60 ms on teleport, with zero live programs, so there was
nothing for the pass to remove. Only the login spot and one teleport spot were measured.

**Still open.**
- Low login: the first camera turn froze for 440 ms and 608 ms in 2 of 4 K logins (one a warm-up).
- One of six K High logins had a 141 ms frame on the reveal itself (`revealFrameMs`), and one an 84 ms
  frame 0.5 s later, before the turn. 2 of 6 reached the 10 s cap on `compile-debt`.
- The archetype entries are still dropped at boot. Their views link behind the live gates.
- NOT measured: a fresh browser profile, offline, a constrained or phone profile.

### Low login freeze, attribution (2026-12-23, after Phase 6, no code)
**Cause: a cold shader cache.** At `961018f3c5`, Low, online, look-around, every shader was given a
result-neutral edit that makes it new to the browser and the driver. The same edited set was then used
for three logins in a row. Freezes over 200 ms after the reveal, whole capture (about 20 s):

| Login with the same shaders | Set 1: count, total, worst | Set 2: count, total, worst |
|---|---|---|
| 1st | 9, 13.9 s, 4.3 s (run invalid: walk blocked) | 9, 17.8 s, 7.5 s |
| 2nd | 4, 4.2 s, 1.6 s | 7, 4.6 s, 1.0 s |
| 3rd | 1, 0.35 s, 0.35 s | 1, 0.2 s, 0.2 s |

- The first login also reached the 10 s cap with 150 to 270 `visible-prewarm` blockers left and a 41 s
  curtain (26 s on the repeats).
- This explains the "random" freezes. Of the saved Low logins, 7 of 8 froze right after a change of
  bundle or preset, about 4 of 27 did otherwise (found after the fact; the test above was run to check it).
- Running the whole boot manifest makes it likelier: 4 of 5 such logins froze, against 2 of 16 where the
  deadline cut it. Probably why the Phase 6 change made things worse.
- GPU process trace of one freeze: no shader work starts for over 500 ms, then it resumes as the stall
  ends. A lock inside the graphics driver fits; it was not observed directly.
- The shader warm worker is off on D3D11 by design, so it helped none of these runs. The runs ended before
  the character-select corpus is recorded (25 s of play), so a real second login may do better.
- NOT measured: High, teleports and doors with cold shaders, a real first install, another GPU.

**Ruled out as the cause.** The WebGPU adapter probe (`gpu_adapter_probe.ts`, started by the perf reporter
about 0.36 s after the reveal): with WebGPU hidden 1 of 6 logins still froze, against 2 of 6. It does hold the
GPU process for about 90 ms per login, 890 ms in one frozen one, for a report not due until 75 s.

**Separate hitch, nearly every Low login (65 to 104 ms, about 2.7 s after the reveal).** A hidden canvas is
drawn for the first time, and ANGLE recompiles two skinned vertex shaders at that draw (about 30 to 40 ms
each) on the GPU main thread that all contexts share. (First blamed on the portrait canvas; tagging each
canvas showed it is the character window's preview, 320 by 400.)

### Low login freeze, the fix (2026-12-23)
**What changed.**
- *A login waits longer for shaders* (`load_settle_core.ts` "THE LONGER WAIT"): with shader work left at the
  cap it goes on, up to `WORLD_SETTLE_SHADER_CAP_MS` (60 s), and gives up once the shader work has made
  no progress for `LOAD_SETTLE_STALL_MS`. Progress is a new low of the count or a boot-debt unit finished: the
  debt runs mostly one unit at a time, so its count reads 1 for hundreds of units (without the second signal two
  of two first logins lifted at 52 and 56 s, and one froze for 2.7 s). Teleports, doors and constrained or tight-memory devices keep their cap.
- *`props.ghost-fade-variants` is debt* (`prewarm_policy.ts`), still last in the debt order. As the first
  cosmetic entry, its 29 to 36 programs were submitted as the verdict settled, about 0.1 s before the reveal:
  3 to 7 frames of 50 to 170 ms in the first second. Found by the first bench of the longer wait. High and
  up only: below that the fade is a dither and the group is empty.
- *Three one-off jobs moved behind the curtain* (`entry_cover_chores.ts`): the WebGPU adapter probe, the
  character preview's first draw, and the class's default portrait.

**Same-session A/B** (online, uncapped, alternating builds; before = `961018f3c5`; one value per login, warmup
logins left out). "Auto" is the preset this PC gets with none forced. "Frozen" sums frames over 200 ms. Two
sessions: S1 before the review fixes, S2 after them. S3 is the final build alone, first and second logins only.

| Logins | Frozen s, before | after | Longest frame ms, before | after | Curtain s, before | after |
|---|---|---|---|---|---|---|
| Low, S1 | 2.9, 2.0, 5.3 | 0, 0.4, 0.8 | 1816, 1570, 2900 | 27, 364, 520 | 25.0, 24.8, 25.8 | 21.1, 30.0, 27.6 |
| Low, S2 | 0.5, 0.3 | 0, 0, 0 | 513, 97 | 26, 26, 33 | 25.0, 25.2 | 21.5, 20.7, 22.2 |
| Auto, S1 | 0, 0, 0 | 0, 0, 0 | 44, 106, 62 | 41, 41, 47 | 37.9, 38.3, 38.4 | 46.3, 42.2, 44.9 |
| Auto, S2 | 0, 0 | 0, 0, 0 | 41, 137 | 32, 41, 42 | 39.2, 38.4 | 41.4, 42.4, 42.8 |
| Low, new shaders, 1st, S1 | 12.7 | 0, 0 | 3020 | 23, 136 | 42.8 | 94.9, 93.5 |
| Low, new shaders, 1st, S2 and S3 | 16.9 (invalid) | S3: 4.6, 3.1, 0.9 | 4193 | S3: 2538, 661, 37 | 44.2 | S3: 93.9, 93.5, 94.6 |
| Low, new shaders, 2nd, S1 | 10.1 (walk blocked) | 0, 0.9 | 2807 | 34, 27 | 26.2 | 30.8, 31.8 |
| Low, new shaders, 2nd, S2 and S3 | 11.6 (invalid) | S2: 0, 0; S3: 0, 0.4, 0 | 2046 | S2: 29, 23; S3: 25, 350, 69 | 26.0 | S2: 30.6, 36.3; S3: 32.4, 30.3, 31.8 |

"Longest frame" covers the harness's visible window; some freezes fall after it. S2's normal logins ran the build
before the second progress signal; all of them settled, so neither rule ended one.

**Read with care.** Small samples, one PC and GPU. Switching builds makes freezes likelier, so the "before" Low
figures may overstate an ordinary day. Auto pays about 3 to 8 s of loading for a small gain. NOT measured: a
forced High in the final round, a real first install, another GPU, teleports and doors with cold shaders.

**Left open.**
- A first login with new shaders is better, not clean: all three final runs used the whole 60 s with 112 to 165 of
  655 resume units started by the end of the run, and froze for 0.9 to 4.6 s afterwards. S1's two clean runs were luck.
  A longer cap is a user decision.
- RESOLVED (2026-12-23): that login showed about 94 s of loading with no message that explains it. From the cap on,
  the status line now reads `loading.preparingGraphics` ("Preparing graphics. This can take a minute or two the first
  time or after an update."), and "Entering the world..." again at the lift. Seen in one offline Low login with new
  shaders on the dev client: up 10 s into the settle wait, for 46 s. The text is worded to hold for any longer wait,
  because nothing on that path can tell a new driver from a slow one.
- Low froze in 2 of 6 ordinary logins (0.4 and 0.8 s).
- The preview draw behind the curtain draws nothing, silently, when the body's files are not in yet; its draws
  do not go through the GPU queue. A stall lift and a real cap both read `cap` in the telemetry (`waitedMs` against
  `capMs` tells them apart).

### Independent review of the login fix (2026-12-23)
A fresh render-performance review of `017c3cacdd..ebd9a72d39`: no blocker, two real gaps, both of which could lift
a healthy first login too early. Found by reading and simulation; how often they happen in real logins was not measured.

**Fixed, test first.**
- *The stall rule missed steady small work.* Progress was a new low of all shader work, so rings of six shaders
  finishing one after another, each opening before the last closed, never set one and read as 15 s of nothing.
  Fewer arrival shaders than at the last poll is progress now; the entity views are left out of that (they bounce as
  players walk past). The landing poll, which has not looked at the world yet, no longer sets the low.
- *The boot's own links were invisible.* The compile units the boot submits straight to the driver are in no queue,
  so a login with only those left read as "no shader work" at 10 s. They are counted now (`bootCompileLinks`,
  `prewarm_compile_submission_core.ts`; `bootLinks` on the verdict, never judged by it), and one finishing is progress.
- *The question at the cap was asked of one instant.* It covers the last second now, because nothing is queued
  between two units.

**Accepted or open.**
- In a busy hub, players coming and going can hold a stuck login to the 60 s cap. That is what the cap is for.
- A hidden tab does not count as a stall, but the 60 s cap is wall time: a player who switches away during the long
  wait can come back to a lift with little prepared. The status line invites exactly that. A user decision.
- The character sheet can stay on its stand-in while the entry prewarm links (`preview.ts`); older than this program.

### Phase 7 (instance arrival curtain, 2026-12-22)
**What changed.**
- *A delve is an arrival* (`src/render/delve_arrival.ts`, `delve_stack_core.ts`). The delve band is in
  no zone and no static dungeon, so readiness read true there and no curtain rose. The arrival now
  waits for the run (at most `DELVE_RUN_WAIT_MS`), every module, the delve's files and its mobs'
  bodies. The wait for the run is a safety net: `delveRun` rides the same self record as the position,
  so no server change was needed.
- *Every dungeon or delve door is a blocking arrival*, in and out, however ready the destination reads
  (`zone_warm_tracker.ts` `instanceEdge`, latched behind a curtain). Arenas, battlegrounds and rifts
  are not in it. (Narrowed in the QA below: being seated from inside is not a door, and only a return
  to seen ground skips the far-ground wait.)
- *The delve board starts the files when it opens*. The old hook fired on the Enter click and found no
  run, so online it loaded nothing.

**Found by the bench, both fixed.**
- *An instance visit lost the outdoor zone queue* (older than this program). Entering emptied the
  visible-zone queue but kept its recheck marker, so leaving by the same door read "not moved" and the
  zones stayed unbuilt until the player walked off (Willowfen, 317 yd from the crypt door).
- *The curtain sat at its 10 s cap on `horizon:1`*. Inside an instance the horizon is frozen, so a ring
  left open outside could never close; it no longer counts there. On the way out it waited for far
  ground; an instance door now skips that wait (`nearGroundOnly`).
- *Tried and reverted:* skipping the far-ground wait for teleports too. Two of three teleports then had
  5 visible frames over 50 ms (longest 208 ms) against 0 in all three of the old build's.

**Same-session A/B** (High, online, look-around, warm profile; G = Phase 5 bundle, J = `854b4da6df`;
median and range):

| Path | n | Frames over 50 ms, G | J | Longest ms, G | J | Curtain s, G | J |
|---|---|---|---|---|---|---|---|
| Litany enter | 2 + 2 | 3.5 (3 to 4) | 0 | 436 (400 to 473) | 34 (26 to 41) | none | 2.9 |
| Litany leave | 2 + 2 | 5 (4 to 6) | 0 | 203 (201 to 204) | 49 | none | 1.1 |
| Dungeon enter | 2 + 2 | 0 | 0 | 23 | 25 | 15.8 | 5.2 |
| Dungeon leave | 2 + 2 | 4 | 0 | 220 (215 to 225) | 48 | none | 1.0 |
| Teleport | 6 + 3 | 0 (0 to 1) | 1 (1 to 1) | 49 (47 to 67) | 63 (56 to 69) | 14.9 | 15.2 |

Reading it:
- The intermediate bundle (`21c7c247fb`, same instance code path) gave the same picture on all four
  doors, 2 more runs each: 0 to 2 frames over 50 ms, longest 79 ms.
- Two runs per door per bundle is too few for the rank test. The ranges do not overlap on either leave
  or on the Litany enter, and the G warm-ups agree.
- Corrected in the QA: the J door cells were NOT interleaved with G; the leaves' longest frames sit on
  the 50 ms threshold (46.6 to 49.9 ms), so "0" there is a near miss; J's Litany-leave warm-up had one
  80 ms frame; and the teleport row was called a tie when it was unresolved, leaning worse.
- `transferToSettledMs` and settled/N were left out (locked decision 7); the QA table has them.
- NOT measured: offline, Low, a constrained or phone profile, and the board preload.

**Still open.** A teleport to the crypt door waits its full 10 s on far ground, before and after this
phase. A ferry landing seen while a warmup is in flight is dropped unless it also moved a teleport
distance.

**Checks (at `854b4da6df`):**
- `vitest related` over every changed source: 3836 passed, 4 failed in 3 `woc_*` files (3 timeouts and
  one order assertion) with five workers. The same 3 files pass alone (80 of 80).
- Browser suite: 766 passed, 3 failed (`context_restore`, `foliage_impostor`,
  `weekly_vault_scale_layout`), the same 3 that fail at `890457de60`.
- `tsc` and the client bundle: green. The full gate was NOT run.
- Missed here: `tests/context_restore_registry.test.ts` was red at this commit and was pushed that way.
  It pins a `main.ts` line as text, which `vitest related` cannot see (fixed in the QA).

### Phase 7 QA (2026-12-23): PASS-WITH-FOLLOWUPS
Reviewers: render-performance, frontend-seam, test-coverage, qa-checklist. No production blocker; the
two blockers were in the tests (the red pin above, and renderer arms nothing protected).

**Fixed.**
- *The door rule was too broad.* Any way out of an instance skipped the far-ground wait, a hearthstone
  included. It now needs a landing beside the last outdoor point seen (`seenGround`,
  `SEEN_GROUND_YD`). A battleground, arena, rift or maze that seats a player from inside raises no
  curtain (a battleground's countdown is shorter than the cap).
- *A curtain could rise late*, over a room already playable, because it queued behind a background
  warmup. The two now have their own slots and a curtain starts over a background warmup.
- *The delve wait had no upper bound* after the run arrived (`DELVE_PREPARE_MAX_MS` now), and went on
  building when the player had been moved out.
- *A failed room or walked crossing retried at once, forever.* Both back off now (`BuildRetryGate`,
  `background_zone_warmup.ts`).
- *A neighbour zone that failed to load behind a door* ended in the fatal overlay; it is a warning now.
- *Tests:* `instance_arrival_renderer_seam`, `background_zone_warmup`, `delve_assets` are new. 17
  deliberate breaks of the changed lines were tried and all 17 were caught.

**Same-session A/B** (High, online, look-around, warm profile, interleaved blocks; G = Phase 5 bundle,
K = `f5a58768e6`; medians; every run valid and settled, so settled/N is N/N):

| Path | n (G + K) | Frames over 50 ms, G | K | Longest ms, G | K | Curtain s, G | K | Transfer to settled s, G | K |
|---|---|---|---|---|---|---|---|---|---|
| Litany enter | 2 + 3 | 3 | 0 (0 to 1) | 419 | 49 (25 to 63) | none | 2.8 | 2.7 | 3.0 (2.9 to 11.7) |
| Litany leave | 2 + 3 | 5 (4 to 6) | 0 (0 to 2) | 211 | 49 (49 to 59) | none | 1.0 | 12.5 | 1.2 (1.1 to 7.2) |
| Dungeon enter | 2 + 3 | 0 | 0 | 24 | 25 | 15.7 | 5.4 | 15.8 | 5.5 |
| Dungeon leave | 2 + 3 | 4.5 (4 to 5) | 0 (0 to 1) | 230 | 50 (45 to 55) | none | 1.0 | 10.7 | 1.3 |
| Teleport | 12 + 12 | 1 (0 to 5) | 1 (0 to 2) | 56 | 58 | 15.2 | 15.4 | 15.5 | 15.9 |

Reading it:
- Doors: the freezes of 200 to 450 ms are gone. A door can still show 1 or 2 frames just over 50 ms.
- Teleport: no regression found. Earlier blocks leaned worse (pooled one-sided p about 0.03, after two
  looks), and the only code differences on that path cannot run outdoors, so a fresh 12 + 12 was run
  with the test fixed beforehand (new data only, one-sided rank test on frames over 50 ms): p = 0.79.
  The slow frames both bundles share fall 4 to 8 s after the reveal, while the character walks.
- NOT measured: offline, Low, a constrained or phone profile, the raid's inner doors, the board preload.

**Not fixed.**
- Delve readiness ignores mob bodies whose load failed.
- `prewarmZoneAt` has no bound if a shader link never settles (older than this phase for dungeons).
- Leaving and coming back within one hidden-tab span reports no door; re-entering the same instance
  behind a curtain replays one.
- Every raid room door raises a curtain.
- The board preload also runs for a player who cannot enter (7 to 8 MB of bodies).
- The loading screen has no `aria-busy` or live region (older than this program).
- `horizonLive` and the zone recheck reset also apply underwater; `hud.ts` reaches into
  `renderer.delveArrival`; a delve allocates a little per frame;
  `StaticInteriorTracker.inFlightCount` has only test callers.
- Dropped on purpose: the `interiors.materials` boot entry still returns early unless the login is
  inside an instance. The attach gate covers those links and the curtain covers the time.

**Checks (at `f5a58768e6`):**
- Full vitest suite, 6 workers, 107 min: 60 failed of 90147. One was ours (`duplicate_test_blocks`,
  fixed). The failed files were rerun at `18c275b17c`: 57 fail there too (Windows paths, symlinks,
  permissions), and so does the `static_sfx_serving` case when run alone. `owned_class_raid_sustain_bands`
  timed out under load and passes alone. `eastbrook_polish_capture_contract` waits for the re-mint.
- `tsc`: green. Browser suite: 766 passed, 3 failed, the same 3 as at `890457de60`.
- The full gate was NOT run.
- Bench trap: the server ignores `HOST` and listens on every interface. With dev commands on, pin it to
  loopback.

### Phase 10 (post-reveal telemetry, 2026-12-23)
**What it records**, for every loading screen (login, teleport, each side of a dungeon and delve door): how the settle
wait ended and how long it took, the blocker with the most work left, then for 10 s after the lift the frames over 50
and 100 ms and the longest frame in 0-2, 2-5 and 5-10 s, the total time in frames of 200 ms and more, and the long
tasks. `src/game/post_reveal_hitch_core.ts` (pure) and `post_reveal_hitches.ts`; the `?perf` overlay shows the latest.

**Choices worth knowing.**
- A login that gave up on stuck shaders reads `stalled`, apart from a real `cap` (both read `cap` before).
- It does not live in `PerfMonitor`: `perf.reset()` runs at the end of the login fade, inside the window.
- A hidden page marks the record and its gap is never counted; the next curtain, or a lost renderer, ends the window
  early (`observedMs`). The frame series use only whole, visible windows; the counts use all.
- Each record is sent once, with the first report after its window closed, and goes back in the queue if that fails
  or the server throttles it. Quitting within 10 s of the lift loses it.
- A graphics rebuild raises a screen of its own and leaves no record.

**The local run** (offline Low login on the dev client, then into the Hollow Crypt; one run, a check of the pipe and
not a measurement of the game): one report, 200, both records, and `/metrics` showed both in all four families. It
also showed the login freezing 2.2 s in total in its first 5 s, which nobody has looked into: the dev client compiles
modules live, so it says nothing about a shipped build.

**Cost.** 1080 more series at boot, always the same number, on about 2320 in the family before. About 260 bytes per loading screen in the report. On that
run's report the 16 KB limit dropped the same blocks with and without it; two older local reports that sat within 700
bytes of the limit lost one more detail list (`rendererGpuQueue.rankings`), one of them only with four records.

**Not in it.** Constrained devices wait up to 15 s and are not a label (split on `mobile_touch` in SQL).

### Phase 10 QA (2026-12-24): PASS-WITH-FOLLOWUPS
Reviewers: render-performance, privacy-security, server-hot-path, by reading only. No blocker.

**Fixed.**
- *Records could be lost.* A throttled report is answered 200 and stored nowhere, so alt-tabbing soon after a door
  lost its record. The answer says `stored: false` now and the record goes back. Two reports in flight shared one
  status field and could do the same.
- *Bad moments could read as smooth.* A freeze still running as the window closed was never counted (a stalled GPU
  stops frames, not timers), and a lost graphics context left cheap empty frames being sampled.
- *Records could be booked wrongly.* On the tier of the moment they were sent, not seen; with a wait of minutes when
  the player was in another tab (`waitHidden`, left out of the wait series); and under `horizon` when the horizon was
  only waiting for shaders (`blocker` names shader work first, the boot's own links included).
- *One forged report could swamp the slow-frame counter.* Each span is clamped to the frames that fit in it, and a
  report counts each loading screen once.
- *The login's question at the cap* (Phase 4's longer wait) is asked of the last second of POLLED time: one driver
  stall across the cap could still lift too early.

**Left.**
- The worst 10 s window and the prewarm lists still take a throttled 200 for stored (older than this program).
- A stored report whose answer is lost is sent again and counted twice.
- A view's link tail counts as arrival progress, so a busy hub can hold a stuck login toward the 60 s cap (accepted).
- Not measured: how often any of these happen, scrape time on a production host.

**After the fixes** (offline Low on the dev client, one run each: a check, not a measurement):
- Login, then the Hollow Crypt, to `/metrics`: both records arrived. The login froze 0.9 s in total (longest frame
  612 ms); the dungeon had no frame over 22 ms.
- A first login with new shaders: `settled` after 53 s, inside the 60 s cap, with nothing left on the verdict. The
  picture then froze for 6.6 s at once, and for 0.6 s later. The long tasks add up to 0.7 s, so for most of it the
  page's own thread was not the one working. **OPEN for Phase 11:** something is still being prepared, or is first
  prepared, at the lift, and the verdict does not count it. Not attributed, and not seen on a shipped build yet.

**Checks:** every test related to the changed sources: 3223 passed, 1 failed (`static_sfx_serving`, which fails on
unmodified code on this PC too). `tsc`, the changed-files lint, and the server and client builds: green. The browser
suite and the full gate were NOT run.
