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
  `profile.mjs`), it never receives a `Profiler`.

- `arrival_core.mjs` / `arrival_probe.mjs` / `arrival_summary.mjs` / `arrival_run.mjs` /
  `arrival_format.mjs` - the arrival bench behind `node scripts/profile.mjs arrival --path
  login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave [--look-around] [--mode
  offline|online] [post-load flags]`: the post-load protocol (warm-up, warm/cold profile, validity,
  comparability, loopback and capability guards) for every entry path, built by handing
  `runPostLoad` its own `runOnce`. Per run (every path but login): fresh headed browser, login with
  `enter({ postEntry: false })`, wait 13 s after the login reveal so login is not measured, level 14
  and invulnerability, the unmeasured setup steps (each followed by a 13 s quiet wait), then ONE
  evaluate takes the mark (`transferAt`), resets `perf` and issues the command. Anchors: `transferAt`
  (the mark) and `observedAt` (the first curtain reveal after a cover-up after the mark, else the
  first detected change: delveRun identity, `dungeonEntrySeq`, a position jump over 30 yd; login is the
  load reveal). Metrics are reported for BOTH windows (`metrics` observed-anchored, `transferMetrics`
  transfer-anchored, curtain time included). `arrival_core.mjs` is **pure** (path table,
  `chooseArrivalAnchor`, per-path `arrivalProof`, look-around plan and `windowMetrics`, gpuPrep event
  windows); `arrival_probe.mjs` is the self-contained page half (`window.__wocArrival`: run, begin,
  per-frame change watcher, look-around, gpuPrep reads at segment boundaries only);
  `arrival_summary.mjs` folds a run and the cross-run min/median/max/IQR. A run that did not take is
  invalid with a NAMED reason (`arrival-not-observed`, `teleport-not-taken`, `delve-not-entered`,
  `delve-not-left`, `dungeon-not-entered`, `dungeon-not-left`, `setup-not-inside`,
  `command-failed`, `short-transfer-series`, `look-around-not-run|blocked|incomplete`); `path` and
  `lookAround` are comparability keys. `--look-around` starts at the anchor: camera yaw 360 deg in 3 s
  standing still, then a forward walk of 60 yd (capped at 12 s), segments back to back; the run
  waits until the walk ended plus 3 s, so every segment is covered even past the primary 10 s horizon,
  while `metrics` stays the frozen (0, 10 s] window and CONTAINS the look-around. Per segment
  (orbit, walk, lookAround): >50/>100 ms, max, p99, fps, long tasks, busy ms and the `live-program`
  events from `renderer.perfStats().gpuPrep.events` whose `atMs` falls inside it. Online dev
  commands (`dev_level`, `dev_teleport`, `dev_profiler_invulnerable`) reach only a LOOPBACK
  `ALLOW_DEV_COMMANDS=1` server. `baseline_matrix.mjs` (+ `scripts/post_load_baseline.mjs`) plans and
  resumably runs the path x look-around x tier matrix, one raw JSON per cell plus `summary.json`, and
  `baselineTable(summary)` formats the markdown table (it never writes `baseline.md`). Tests:
  `tests/arrival_{core,probe,summary,run}.test.mjs`, `tests/baseline_matrix.test.mjs`.

- `arrival_*.mjs` + `baseline_matrix.mjs` - the Phase 2 arrival bench behind `node scripts/profile.mjs
  arrival --path login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave [--look-around]
  [--mode offline|online] [same flags as post-load]` and the resumable matrix driver
  `node scripts/post_load_baseline.mjs --out-dir DIR [--mode] [--paths] [--look both|on|off]
  [--tiers high,low] [--cells path[+look][@tier][:mode],...] [--runs 7] [--warmup 1] [--profile]
  [--intro] [--allow-dev] [--table]` (one raw JSON per cell plus `summary.json`; a cell whose JSON
  exists is skipped; `baselineTable(summary)` is the markdown table, `baseline.md` is written by
  hand). `arrival_core.mjs` (**pure**: path table, `chooseArrivalAnchor`, `arrivalProof`, look-around
  plan and segment windows, `windowMetrics`, gpuPrep event windows; `tests/arrival_core.test.mjs`),
  `arrival_probe.mjs` (the page half, stringified into the page with the anchor rule passed in;
  `tests/arrival_probe.test.mjs` runs it in a vm), `arrival_summary.mjs` (pure: one run record in
  the post-load shape plus the cross-run min / median / max / IQR summary), `arrival_format.mjs`,
  `arrival_run.mjs` (`runArrivalOnce`, and `runArrival`, a thin wrapper that hands `runPostLoad` its
  own `runOnce`, so warm-up, profile, capability and loopback guards are shared). Per run: fresh
  headed browser, `enter({ postEntry: false })`, wait 13 s after the login reveal, level 14 and the
  profiler invulnerability, unmeasured setup steps (each followed by a 13 s quiet wait), then ONE
  evaluate takes the mark (`transferAt`), resets `perf`, and issues the command. TWO anchors are
  recorded: `transferAt` and `observedAt` (the first curtain reveal after the mark when a curtain
  rose, else the first detected change: delveRun identity, `dungeonEntrySeq`, a position jump over
  30 yd), and the metrics are reported for both windows (the transfer one includes curtain time).
  Validity adds NAMED reasons (`arrival-not-observed`, `teleport-not-taken`, `delve-not-entered`,
  `delve-not-left`, `dungeon-not-entered`, `dungeon-not-left`, `setup-not-inside`,
  `short-transfer-series`, `look-around-not-run|blocked|incomplete`, `command-failed`); `path` and
  `lookAround` are comparability keys; a cover-up counts as later only AFTER the arrival anchor.
  `--look-around` orbits the camera 360 degrees in 3 s then walks 60 yd; segments (orbit, walk,
  lookAround) report the same metrics plus the `gpuPrep` live-program events read only at the
  boundaries; the run lasts until the walk ended plus the 3 s quiet window, while the primary
  window stays (0, 10 s]. Online dungeon-leave needs a `dungeon_exit` entity within 8 yd, so its
  setup walks beside the mirrored exit. A vite dev server run is smoke only (`--allow-dev`).

## Conventions
- Reads the world only through `window.__game` (sim/world/renderer/input/perf) +
  `renderer.webgl.info` / `renderer.views` for the collector. Never mutates sim
  state beyond dev teleports, profiler-only invulnerability, and movement intent.
- Keep `metrics.mjs` PURE (it is the tested seam); orchestration/DOM lives in
  `harness.mjs`. Add a new metric to `metrics.mjs` with a test; add a new scenario
  to `scripts/profile.mjs` (the `SCENARIOS` map), not here.
- Node-only deps (`ws`, `puppeteer-core`) like the rest of `scripts/`.
