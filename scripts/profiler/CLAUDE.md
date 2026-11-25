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

## Conventions
- Reads the world only through `window.__game` (sim/world/renderer/input/perf) +
  `renderer.webgl.info` / `renderer.views` for the collector. Never mutates sim
  state beyond dev teleports, profiler-only invulnerability, and movement intent.
- Keep `metrics.mjs` PURE (it is the tested seam); orchestration/DOM lives in
  `harness.mjs`. Add a new metric to `metrics.mjs` with a test; add a new scenario
  to `scripts/profile.mjs` (the `SCENARIOS` map), not here.
- Node-only deps (`ws`, `puppeteer-core`) like the rest of `scripts/`.
