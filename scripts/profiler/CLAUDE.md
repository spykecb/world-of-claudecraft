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
  hitch bench behind `node scripts/profile.mjs post-load [--mode offline|online] [--repeat N]`.
  `post_load_metrics.mjs` is **pure** (settle time, >50/>100 ms counts, per-window FPS, busy ms;
  `tests/post_load_metrics.test.mjs`). `post_load_collector.mjs` is the serialization-safe page
  half (`installPostLoadCollector`, registered with `evaluateOnNewDocument` BEFORE navigation: rAF
  timestamps, curtain cover-up/reveal transitions, long tasks, a perf sampler; all on the
  `performance.now` clock; `tests/post_load_collector.test.mjs`). `post_load_run.mjs` runs ONE
  fresh headed browser per run (`runPostLoadOnce`, the curtain only happens on a fresh load) and
  the `--repeat` median driver (`runPostLoad`); pure helpers are unit tested in
  `tests/post_load_run.test.mjs`. Evidence class is fixed at `no-vsync attribution, not perceptual`
  (printed with every result); a `vite-dev` build prints `(smoke only)`. The collector times its own
  sampler (`counts.samplerMs`/`samplerCalls`, subtract it), polls the cheap `anchorState()` every
  500 ms, and keeps up to 400000 frames (a full buffer drops the NEWEST, i.e. the measured, frames).
  A run counts toward the median only when VALID: revealed, no dropped frames, no phone-touch, not
  proven capped (`auto` cadence counts as capped), and no cover-up after the anchor within horizon
  plus margin (`laterCoverUps`); `invalidReasons` names why, `invalidRuns` counts them apart from
  `noRevealRuns`. `anchor.gameOffsetMs` is how long after the reveal the first busy sample was
  taken. Online mode refuses a non-loopback game/server URL. The scenario
  launches its own browsers (`SELF_LAUNCHING` in `profile.mjs`), it never receives a `Profiler`.

## Conventions
- Reads the world only through `window.__game` (sim/world/renderer/input/perf) +
  `renderer.webgl.info` / `renderer.views` for the collector. Never mutates sim
  state beyond dev teleports, profiler-only invulnerability, and movement intent.
- Keep `metrics.mjs` PURE (it is the tested seam); orchestration/DOM lives in
  `harness.mjs`. Add a new metric to `metrics.mjs` with a test; add a new scenario
  to `scripts/profile.mjs` (the `SCENARIOS` map), not here.
- Node-only deps (`ws`, `puppeteer-core`) like the rest of `scripts/`.
