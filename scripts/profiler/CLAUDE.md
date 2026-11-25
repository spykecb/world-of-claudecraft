<!-- scripts/profiler/ - shared core for the game performance profiler.
     Node ESM (.mjs), run via scripts/profile.mjs. See scripts/CLAUDE.md. -->

# scripts/profiler/ - performance profiler core

The reusable core behind `scripts/profile.mjs` (the CLI). Built so an MCP server
can wrap the same `Profiler` later without duplicating logic. Drives the REAL game
headed on the real GPU (vsync off) and turns a scenario into rich, structured
metrics. Needs `npm run dev` (:5173); every `--mode online` run also needs
`ALLOW_DEV_COMMANDS=1 npm run server` (:8787).

## Files
- `metrics.mjs` - **pure** metric math (no DOM/puppeteer), unit-tested in
  `tests/profiler_metrics.test.mjs`:
  - `frameStats(deltasMs, targetFps)` - mean/median FPS, **1%/0.1% lows**,
    p50/p95/p99/p99.9/max, stdev (smoothness), jank %, long-frame + stutter counts.
    The lows are computed from the raw per-frame array, not the perf overlay's
    pre-summarised percentiles, so they reflect true perceived smoothness.
  - `attributeFreezes(samples)` - **freeze attribution**: each hitch frame is
    tagged `shader-compile` (WebGL program count rose), `view-build` (a rig was
    created), `asset-upload` (texture/geometry streamed to the GPU), `long-task`
    (JS/GC), or `other`. Turns "a 1.8s hitch" into "it compiled 2 shaders". The
    sample also reports `newPrograms` (the exact shader cacheKeys that linked
    during the window) so a residual compile is identifiable - i.e. what to prewarm.
  - `normalizeReport(report)` - flatten `window.__game.perf.report()` to a stable
    comparable set. `diffMetrics(before, after)` - A/B delta + better/worse verdict.
- `capability.mjs` - the fail-closed online-profiler `/api/status` capability
  handshake. It rejects old servers and realms without `ALLOW_DEV_COMMANDS=1`
  before registration or world entry.
- `harness.mjs` - the `Profiler` class: browser/session lifecycle + scenario
  primitives (`enter` offline/online, `teleport`, `setMove`, `tour`, `spawnCrowd`
  /`despawnCrowd`, `combat`, `setTier`, `screenshot`) and the rich `sample({ms})`.
  `sample` injects a rAF collector (`window.__prof`) that records per-frame
  `{dt, programs, views, longTaskMs}`, then folds report + `frameStats` +
  `attributeFreezes`. Online crowds are WS bots with a unique `X-Forwarded-For`
  per bot to clear the 20/min/IP register limit (load-test only).

- `post_load_metrics.mjs` / `post_load_collector.mjs` / `post_load_run.mjs` - the post-curtain
  hitch bench behind `node scripts/profile.mjs post-load [--mode offline|online] [--tier T]
  [--repeat N] [--warmup N] [--profile warm|cold] [--intro seen|play] [--allow-dev]`.
  `post_load_metrics.mjs` is **pure** (settle time, >50/>100 ms counts, per-window FPS, busy ms,
  the censored median; `tests/post_load_metrics.test.mjs`). SETTLE is the end of the LAST frame
  over 50 ms after the reveal, provided the series runs at least 3000 ms past it (exactly 3000
  settles); no such frame settles at 0; a hitch inside the series' final 3000 ms leaves it
  `null` (censored). It is NOT "the first 3 s quiet window": a run quiet for 3 s that hitches at 6
  s settles at 6 s. Across runs an unsettled valid run ranks as +Infinity, so the settle (and
  cover-to-settled) median can be `null` with `settleCensored: true`; `settledRuns` and
  `validRuns` always sit beside it. `post_load_collector.mjs` is the serialization-safe page half
  (`installPostLoadCollector`, plus `buildPreNavigationSeed({ intro })` for the intro policy, both
  registered with `evaluateOnNewDocument` BEFORE navigation, seed first: rAF timestamps, curtain
  cover-up/reveal transitions and fade ends, long tasks, a perf sampler, the `#ui` visibility at
  the reveal; all on the `performance.now` clock; `tests/post_load_collector.test.mjs`).
  `post_load_run.mjs` runs ONE fresh headed browser per run (`runPostLoadOnce`, the curtain only
  happens on a fresh load) and the multi-run driver (`runPostLoad`); pure helpers are unit tested
  in `tests/post_load_run.test.mjs`. It enters with `Profiler.enter({ postEntry: false })`, so the
  harness's post-entry work (settle sleep, overlay re-dismissal, the `__prof` collector script
  evaluation, invulnerability) never runs in the measured window; the bench reads only the
  pre-navigation collector. Protocol: `--warmup N` (default 1) discarded runs come first (kept in
  `warmupRuns` with their `runIndex`, never in a median); `--profile warm` (default) reuses ONE
  persistent `userDataDir` across warm-up and measured runs (GPU program and HTTP caches warm, a
  returning player), `cold` gives every run a fresh temp profile; each run records `runIndex` and
  `cacheState`. `--tier` is recorded with `tierExplicit` (pass it for any comparison). Evidence
  class is fixed at `no-vsync attribution, not perceptual` (printed with every result); a
  `vite-dev` build prints `(smoke only)` and is invalid unless `--allow-dev`; the bundle identity
  is `entryScript`/`entryHash` (the `index-<hash>.js` tag). The collector times its own sampler
  (`counts.samplerMs` total, `counts.samplerCalls` the number of calls that ran `perf.report()`,
  and `samplerWindowsMs` per window from the per-call list; subtract it), samples every 500 ms,
  and keeps up to 400000 frames (a full buffer drops the NEWEST, i.e. the measured, frames). Per
  run the JSON also keeps the hitch list (`metrics.hitches`, `{ atMs, ms }` from the reveal),
  `revealFrameMs`, `coverToSettledMs` (curtain up plus settle), `fadeEndMs`, `introPlayed`, busy
  per covered second and per frame (`busy[k].perSecondMs` / `perFrameMs`), and a compact
  `loadProfile` (names and durations from `window.__loadProfile`). A run counts toward the median
  only when VALID; `invalidReasons` names why: `error` (the run threw; the set is kept),
  `no-reveal`, `frames-dropped`, `long-tasks-dropped`, `phone-touch`, `fps-capped` (proven paced;
  `auto` cadence counts) or `fps-cap-unknown` (no cadence snapshot), `later-cover-up`,
  `short-series` (series end before horizon plus 3000 ms), `vite-dev-build`, `intro-mismatch`,
  `possibly-vsynced` (median interval within 2% of a 60/120/144/165 Hz period with an IQR under
  0.5 ms), `not-comparable` (chromium flags, browser version, GPU, build kind, fps cap, input or
  tier differ from the first valid run; the metadata itself is sourced from the first measured
  run). `invalidRuns` (error runs included, `errorRuns` counts those) is counted apart from
  `noRevealRuns`; busy medians skip windows with `usable: false`. `anchor.gameOffsetMs` is how
  long after the reveal the first busy sample was taken. Online mode refuses a non-loopback
  game/server URL and fails closed unless `/api/status` through GAME_URL reports the profiler
  capability (`capability.mjs`). The scenario launches its own browsers (`SELF_LAUNCHING` in
  `profile.mjs`), it never receives a `Profiler`. The metadata's `dirty` reads `git status
  --porcelain --untracked-files=all` minus the capture's own out dir (`runPostLoad({ outDir })`,
  so a cell JSON written into the tree never marks the code dirty) and lists the changed paths
  (`dirtyPaths`, the first 50; `dirtyPathCount` counts them all).

- `bench_session.mjs` - THE browser session both bench runners share (`withBenchSession(opts,
  body)`, used by `runPostLoadOnce` and `runArrivalOnce`): construct the `Profiler` headed with the
  anti-throttle and desktop-pointer args (`benchProfilerOptions`), launch, the pre-navigation seed
  then the collector (`evaluateOnNewDocument`), `enter({ postEntry: false })`, the runner's body,
  close (always). The body ends with `session.runFields()` (browser version, the input proof, page
  environment, load profile, then the launch facts, in the run record's field order). It also
  holds the session leaves (`POST_LOAD_*_ARGS`, `POST_LOAD_PHONE_TOUCH_QUERY`,
  `effectiveChromiumArgs`, `postLoadUrl`, the page environment and load-profile reads), re-exported
  from `post_load_run.mjs`. A new launch arg, seed or session-level record field goes HERE, so both
  runners and their comparability keys move together; the caller resolves (and loopback-guards)
  the targets first, so this module never imports the guard. `tests/bench_session.test.mjs` pins
  both runners to the same launch options, `evaluateOnNewDocument` sequence, enter and shared
  record fields.

- `arrival_core.mjs` / `arrival_probe.mjs` / `arrival_summary.mjs` / `arrival_run.mjs` /
  `arrival_format.mjs` + `baseline_matrix.mjs` - the arrival bench behind `node scripts/profile.mjs
  arrival --path login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave [--look-around]
  [--mode offline|online] [post-load flags]`: the post-load protocol (warm-up, warm/cold profile,
  validity, comparability, loopback and capability guards) for every entry path, built by handing
  `runPostLoad` its own `runOnce` (`runArrivalOnce`, and `runArrival`, a thin wrapper). Per run
  (every path but login): fresh headed browser, login with `enter({ postEntry: false })`, wait 13 s
  after the login reveal so login is not measured, level 14 and invulnerability, the unmeasured
  setup steps (each followed by a 13 s quiet wait), then ONE evaluate takes the mark (`transferAt`),
  resets `perf` and issues the command. Anchors: `transferAt` (the mark) and `observedAt` (the first
  curtain reveal after a cover-up after the mark, else the first detected change: delveRun identity,
  `dungeonEntrySeq`, a position jump of at least 30 yd, all read every frame; login is the load
  reveal). The page commits to a detected change once it is 1500 ms old, and the summary replays
  that: a cover-up later than the detection plus the grace is a LATER cover-up, never the anchor.
  Metrics are reported for BOTH windows (`metrics` observed-anchored, `transferMetrics`
  transfer-anchored, curtain time included); a window is `(start, end]` for frames and gpuPrep
  events alike. `arrival_core.mjs` is **pure** (path table, `chooseArrivalAnchor`, per-path
  `arrivalProof`, look-around plan and `windowMetrics`, gpuPrep event windows and
  `gpuPrepTruncation`; the single home of the thresholds the page probe is handed);
  `arrival_probe.mjs` is the self-contained page half (`window.__wocArrival`: run, begin, per-frame
  change watcher, look-around, gpuPrep reads at segment boundaries only, each recording the ring's
  `total` and `dropped`; `tests/arrival_probe.test.mjs` runs it in a vm); `arrival_summary.mjs`
  folds a run and the cross-run min / median / max / IQR. A run that did not take is invalid with a
  NAMED reason (`arrival-not-observed`, `teleport-not-taken`, `delve-not-entered`,
  `delve-not-left`, `dungeon-not-entered`, `dungeon-not-left`, `setup-not-inside`,
  `command-failed`, `short-transfer-series`,
  `look-around-not-run|blocked|incomplete|outside-window`, `walk-blocked`); `path` and `lookAround` are
  comparability keys. A gpuPrep ring that lost live-program events (the counter rose by more than
  the events seen, `gpuPrepTruncation`) is reported and printed, never invalidating: the
  live-program counts are then lower bounds. `--look-around` starts at the anchor (a login one
  waits for the load reveal first, and must start within 0 to 10 s of the anchor): camera yaw 360
  deg in 3 s standing still, then a forward walk of 60 yd (capped at 12 s), segments back to back;
  the run waits until the walk ended plus 3 s, so every segment is covered even past the primary
  10 s horizon, while `metrics` stays the frozen (0, 10 s] window and CONTAINS the look-around. Per
  segment (orbit, walk, lookAround): >50/>100 ms, max, p99, fps, long tasks, busy ms (null with no
  sample in the segment) and the `live-program` events from `renderer.perfStats().gpuPrep.events`
  whose `atMs` falls inside it. The walk heading: no collision query is reachable from the page,
  so the walk faces straight away from the nearest door/exit/portal/entrance entity within 40 yd,
  else keeps the arrival facing (applied through `__game.controller.face`, offline and online),
  and a walk that covers under 2 yd in 750 ms turns +90, -90, then 180 deg (at most 3 times); the
  facing override is released at the walk end. Each run records `walk: { requestedYd, coveredYd
  (the path walked), heading, headingSource, faced, turns }` (null without a started look-around).
  `dungeonEntrySeq` is not on the online player mirror, so that watch is offline only; a
  dungeon-enter run records `nearDungeonExit` (a mirrored `dungeon_exit` within 40 yd of the
  ARRIVAL point, re-read every 500 ms until true; null when the entity table is unreadable or on
  any other path), the online-capable inside-the-instance proof. Online dungeon-leave needs a `dungeon_exit` entity within 8 yd, so
  its setup walks beside the mirrored exit. Online dev commands (`dev_level`, `dev_teleport`,
  `dev_profiler_invulnerable`) reach only a LOOPBACK `ALLOW_DEV_COMMANDS=1` server. A vite dev
  server run is smoke only (`--allow-dev`).
  The resumable matrix driver is `node scripts/post_load_baseline.mjs --out-dir DIR [--mode]
  [--paths] [--look both|on|off] [--tiers high,low] [--cells path[+look][@tier][:mode],...]
  [--runs 7] [--warmup 1] [--profile] [--intro] [--allow-dev] [--table]`: one raw JSON per cell plus
  `summary.json`, a cell whose JSON exists is skipped, and a non-default `--profile` or `--intro`
  is part of the cell id (`-cold`, `-play`) so a cold capture never resumes as a warm one.
  `baselineTable(summary)` is the markdown table (settle, cover-to-settled, curtain-up and
  reveal-frame each with `[min / median / max (IQR)]`); `baseline.md` is written by hand. Tests:
  `tests/arrival_{core,probe,summary,run}.test.mjs`, `tests/baseline_matrix.test.mjs`,
  `tests/bench_session.test.mjs`.

## Conventions
- Reads the world only through `window.__game` (sim/world/renderer/input/perf) +
  `renderer.webgl.info` / `renderer.views` for the collector. Never mutates sim
  state beyond dev teleports, profiler-only invulnerability, and movement intent.
- Keep `metrics.mjs` PURE (it is the tested seam); orchestration/DOM lives in
  `harness.mjs`. Add a new metric to `metrics.mjs` with a test; add a new scenario
  to `scripts/profile.mjs` (the `SCENARIOS` map), not here.
- Node-only deps (`ws`, `puppeteer-core`) like the rest of `scripts/`.
