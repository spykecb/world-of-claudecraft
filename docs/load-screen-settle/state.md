# Load-screen settle: state (cross-phase cheat sheet)

## Current phase
Phase 7 and its QA are done (2026-12-23, High online only). Phase 6 is closed without code (2026-12-23, measured and
rejected, see progress.md "Phase 6"). The Low login freeze fix is in and reviewed (progress.md "Low login freeze, the fix"). Next phase: 8.

## Branch and base
- Work branch: `feature/load-screen-settle`, worktree `D:/Users/bihta/src/woc-load-settle`.
- Base: `origin/perf/combined-governor-deferred` (= fork PRs #4772 governor-prep-stall and
  #4774 deferred-link-gates, merged together) on `release/v0.46.0` (`18c275b1`).
- Phase 1 cherry-picks the 4 commits from `upstream/fix/terrain-chunk-streaming-gap`
  (`59b05678ec`, `21ad0bb8dc`, `dfeaf95356`, `baf38064f4`).
- If #4772 / #4774 merge into `release/v0.46.0` first, rebase onto the release branch. Until
  then the final PR body states the dependency.

## Locked decisions (user, 2026-11-25)
1. WoW model online:
   - Login and same-map teleports: settle-driven bounded hold, no server change.
   - Instance enter and leave (delves, static dungeons): plus a server-authoritative
     transfer-pending state. The player cannot act or move until a client ready ack or the
     server cap, and (AMENDED below) stays visible, targetable and attackable meanwhile.
   - The headless RL env acks instantly.
   - AMENDED (user, 2026-11-29), the player-facing sequence for every arrival: (1) the player
     enters the world or an instance; (2) the loading screen comes up and the server assigns
     the player to that world; (3) still loading, the character APPEARS for others; (4) the
     loading finishes and only then is the player controllable. And the bar to meet: once the
     player is controllable the loading has STOPPED, except what new objects bring as the
     player moves closer. Login and same-map teleports already match (1) to (3): the
     character is in the world on the server during the screen. Phase 4 makes (4) hold for
     every gameplay key, not only movement. The instance transfer-pending state (Phases 8
     and 9) must keep the pending player VISIBLE to others, and (user, 2026-11-29) it follows
     WoW LOGIN logic: targetable and attackable by players and mobs while not controllable.
     It takes damage, gains threat and can die like any other player; only its own actions
     wait for the ack or the cap. So the state is never protection.
2. Curtain cap: about 10 s for desktop tiers, about 15 s for constrained/phone tiers
   (`constrainedMemory` / `tightMemory` / mobile profile). The curtain lifts the moment the
   settle verdict is reached; the cap is only the backstop. The bar shows real progress.
   Amended 2026-12-23 (the user accepted a longer first load): a desktop LOGIN with shaders left at
   the cap may go on to 60 s. Decision 7's `curtainUpMs` bound moves with it.
3. Warm radius is the tier's full draw set from the spawn point at ANY heading. Tier knobs read
   the STATIC graphics preset, never the FPS governor.
   - AMENDED (user, 2026-12-22): the goal is no lag, so the curtain does NOT wait for the far
     zones as long as the lag stays gone. The verdict counts zones and views inside 80 yd
     (`LOAD_SETTLE_RADIUS_YD`); the outer zones stream on at the idle pace after the reveal.
     Never widen that radius to the draw set: doing so held every High teleport to its cap.
4. Reuse: combined-governor-deferred + terrain-chunk-streaming-gap only.
5. Server transfer-pending cap: 20 s (= 400 ticks at 20 Hz). Derived as the 15 s max client
   cap + 5 s network slack. Phase 8 may tune it, with the reason recorded here.
6. Measurement rule (memory `perf-measure-fps-vsync-off`): every capture reports uncapped FPS
   with vsync AND the frame-rate limit off (`--disable-gpu-vsync --disable-frame-rate-limit`,
   in-game cap `display`), plus busy-ms attribution, with the flags stated in the capture
   metadata.
7. Comparison rule for any arrival path whose curtain behavior changes (Phase 2 QA,
   2026-11-26). Moving work under a new curtain must not count as a win by construction, so
   a claim needs ALL of:
   - visible hitches drop beyond both IQRs, or a rank test agrees. Visible hitches are the
     `visibleOver50` metric: frames over 50 ms ending between the command mark and the
     cover-up, plus those in the 10 s after the reveal, with the arrival stall counted
     unclipped (for a curtain-less baseline run: command mark to observed anchor + 10 s);
   - `transferToSettledMs` is no worse than the baseline beyond its IQR, reported with
     settled/N (censored median);
   - `curtainUpMs` stays within the cap (10 s desktop, 15 s constrained);
   - the transfer-window >50 count is printed for information only.
   Every comparison is online on a production bundle at one recorded commit, per cell.
8. Same-session A/B (Phase 2 QA, 2026-11-26). The frozen baseline in
   `docs/perf/post-load/` gives magnitude only. A login cell drifted from 28 to 14 frames over
   50 ms between sessions with the harness proven neutral, because the machine's state moved it.
   So every claim compares the phase-start build against the new build, captured INTERLEAVED in
   one session on an idle machine (alternate cells or runs A, B, A, B). Build the phase-start
   bundle into its own dir (for example `dist-a/`, served by a second `vite preview` port) so
   both are served at once. Never claim a win from the frozen numbers alone.

## Non-negotiable constraints
- **Determinism** (Phase 8): transfer-pending lives in `src/sim/` behind `SimContext`. It is
  tick-counted, has no wall clock, and all randomness goes through `Rng`. Rng draw order is
  unchanged for players who are never pending.
- **Server authority.** The client ack can only END a pending state early. The client can never
  start it, extend it, or clear another player's. The server cap always wins.
- **No immunity exploit.** A pending player is NOT protected (visible, targetable, attackable,
  per the WoW login logic) and cannot act, cast, move, loot, or interact. The
  state ends on the ack, the cap, disconnect, or leaving. Only a real instance transfer starts
  it, and repeated transfers do not stack the time.
- **Seams.**
  - Render logic lands in sibling modules with pure cores (`RENDER_PURE_CORES`).
  - Curtain policy lives in `src/game/`, never as new top-level functions in `src/main.ts`.
  - Monoliths are never grown (`tests/monolith_budget.test.ts`): renderer.ts, main.ts,
    sim.ts, server/game.ts, online.ts.
- **One scheduler.** Extend `background_gpu_queue.ts`, `gpu_prep_admission.ts`,
  `gpu_prep_budget_core.ts` and `link_frame_ledger.ts`; never add a second scheduler.
- **Fairness.** The settle gate and the warm radius may delay the reveal; they never hide
  actionable information after the reveal.
- **i18n.** Every new loading label goes through `t()` (policy in implementation-plan.md).

## Validation matrix (by change type)
| Change type | Commands |
|---|---|
| Any code | `npx tsc --noEmit`; `npm run ci:changed` (fix with a scoped `npx @biomejs/biome check --write <file>`) |
| Bench / scripts only | the profiler metrics tests (locate with `grep -rl "profiler/" tests/`), `node --check <script>`, one real run of the scenario |
| Render | affected vitest: `tests/arrival_cover.test.ts`, `tests/renderer_compile_gate.test.ts`, `tests/gated_scene_attach.test.ts`, `tests/prewarm_policy.test.ts`, `tests/delve_interior_tracker.test.ts`, `tests/static_interior_tracker.test.ts`, plus the queue/budget/view-budget core tests (locate by module name); `tests/architecture.test.ts` (pure-core registry); `tests/monolith_budget.test.ts`; browser prewarm-program suites (`npx vitest run --config <browser config> tests/browser/*prewarm*`, see tests/CLAUDE.md) |
| Game / curtain | `tests/arrival_warmup.test.ts`, `tests/ui_effects_profile.test.ts`, `tests/presentation_gate.test.ts`, `tests/post_entry_warmups.test.ts`, `tests/prewarm_resume_start_gate_core.test.ts`, `tests/zone_transition.test.ts`, `tests/entry_watch.test.ts`, `tests/client_shell.test.ts`, `tests/monolith_budget.test.ts` |
| Sim | `tests/architecture.test.ts`, the new transfer-pending test (with a determinism assertion), delve and dungeon sim tests (locate with `grep -rl enterDelve tests/`), `tests/world_api_parity.test.ts` if IWorld changes |
| Server / wire | `tests/snapshots.test.ts`, `tests/bandwidth.test.ts`, the server command tests for the new handler, `tests/localization_fixes.test.ts` if any player text |
| Headless / RL | `tests/env_protocol.test.ts` |
| Player text | `tests/localization_fixes.test.ts` |
| Perf evidence | the post-load bench (Phase 1/2), vsync off, uncapped FPS + busy ms, before/after against `docs/perf/post-load/baseline.md` |
| Pre-merge | `node scripts/gate_select.mjs` (the bar); `npm run gate` for the deeper check |

## Key paths
- **Curtain:** `src/main.ts`, `src/game/arrival_warmup.ts`, `src/game/ui_effects_profile.ts`,
  `src/game/presentation_gate.ts`, `src/game/zone_transition.ts`, `src/net/entry_watch.ts`.
- **Cover and admission:** `src/render/arrival_cover.ts`, `src/render/gpu_prep_admission.ts`,
  `src/render/gpu_prep_budget_core.ts`, `src/render/background_gpu_queue.ts`,
  `src/render/link_frame_ledger.ts`.
- **Prewarm:** `src/render/prewarm_policy.ts`, `prewarm_resume*.ts`, the
  `prewarm_resume_start_gate_core.ts` gate, `zone_prewarm_groups.ts`,
  `zone_prewarm_templates_core.ts`, `zone_feature_builds.ts`, `stepped_build_core.ts`.
- **Streaming:** `src/render/view_create_budget_core.ts`, `entry_detail_horizon_core.ts`,
  `terrain.ts`, `far_terrain.ts`, `foliage.ts`, `placed_assets.ts`,
  `assets/load_queue_core.ts`, `characters/assets.ts`.
- **Interiors:** `src/render/dungeon.ts`, `delve_interior_tracker.ts`, `delve_interiors.ts`,
  `StaticInteriorTracker`.
- **Delve sim:** `src/sim/delves/runs.ts`, `src/sim/content/delves/drowned_litany.ts` (id
  `drowned_litany`, door `{x:-95, z:505}`); offline `sim.enterDelve`/`leaveDelve`; online
  `online.enterDelve`/`leaveDelve` (server accepts entry within 12 yd of the door).
- **Bench:** `scripts/profiler/harness.mjs`, `scripts/profiler/metrics.mjs`,
  `scripts/profile.mjs` (`SCENARIOS`), `scripts/gpu_hitch_capture.mjs` (curtain observer to
  borrow), `scripts/perf_hitch.mjs` (frozen referee).
- **Telemetry:** `src/game/perf.ts` (`PerfMonitor`, `perf.reset()` at curtain fade),
  `perf_reporter.ts`, `src/render/post_reveal_links_core.ts`, `perf_entry_reveal_core.ts`,
  `server/http/client_perf_metrics.ts`.

## Registry (filled in as phases land)
| Phase | New files | New signals / exports | Wire / commands | i18n keys | Tests |
|---|---|---|---|---|---|
| 1 | `scripts/profiler/post_load_metrics.mjs` (pure), `post_load_collector.mjs` (page side, `evaluateOnNewDocument`), `post_load_run.mjs` (one run + `--repeat` median); `tests/post_load_{metrics,collector,run}.test.mjs` | `post-load` scenario in `scripts/profile.mjs` (`node scripts/profile.mjs post-load --mode offline\|online --repeat N --out f.json`); `POST_LOAD_*` constants; JSON carries `metadata` (flags, url, fpscap proof, `desktopUi`), `runs`, `median` | none | none | the three new test files, plus `tests/loopback_guard.test.ts` pin for `post_load_run.mjs` |
| 2 | `scripts/profiler/arrival_{core,probe,summary,run,format}.mjs`, `baseline_matrix.mjs`, `scripts/post_load_baseline.mjs`; `tests/arrival_{core,probe,summary,run}.test.mjs`, `tests/baseline_matrix.test.mjs`; `docs/perf/post-load/` (baseline.md + raw JSON) | `arrival` scenario in `scripts/profile.mjs` (`node scripts/profile.mjs arrival --path login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave [--look-around] --mode offline|online`); matrix driver `node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load [--cells ...] [--runs 7] [--profile warm|cold] [--table]`; JSON carries `metrics` (observed window), `transferMetrics`, `anchors`, `lookAround` segments | none | none | the five new test files (the arrival scripts reach the network only through `runPostLoad`, so its loopback guard and `tests/loopback_guard.test.ts` pin for `post_load_run.mjs` cover them) |
| 3 | `src/render/world_settle_core.ts` (pure), `world_settle_probe.ts`, `quality_buckets_stats.ts` + `perf_frame_readouts.ts` (extractions), `src/game/world_settle_overlay_line.ts`; `tests/world_settle_{core,probe}.test.ts`, `tests/asset_load_counts.test.ts`, `tests/perf_stats_readouts.test.ts` | `judgeWorldSettle(inputs, out)`, `createWorldSettleVerdict`, `resetWorldSettle`, `worldSettleProgress`, `WORLD_SETTLE_KINDS` / `WORLD_SETTLE_WEIGHTS`; blocker kinds in order: actionable-view, view-missing, live-view-gate, reveal-keys, visible-prewarm, tail-piece, compile-debt, far-bake, asset-demand, character-stream, zones, horizon, far-vista, delve-interior, static-interior; `createWorldSettleProbe(sources)` (`snapshot`, `reset`, `stats`); `renderer.worldSettleSnapshot(radius)`; `perfStats().worldSettle`; `GpuLanePending` / `pendingByLane`; `assetLoadCounts`, `characterStreamPending`, `arrivalHeldKeys`, `heldKeys`, `isActive` / `currentHoldReason`, `pendingCount`, `inFlightCount`; Phase 3 QA: `GpuWorkRunOptions.settleLane` (the lane `pendingByLane` counts a unit in; the touch and upload lanes pass the gate's own lane) | none | none (dev overlay English) | the four new test files, plus additions in `background_gpu_queue`, `load_queue_core`, `arrival_cover`, `reveal_gate_core`, `entry_detail_horizon_core`, the two tracker tests; the `renderer.ts` ceiling in `tests/monolith_budget.test.ts` was lowered to the file's size |
| 4 | `src/game/load_settle_core.ts` (pure, `UI_PURE_CORES`), `src/game/load_settle.ts` (wiring), `src/render/view_create_budget.ts` (extraction); `tests/load_settle.test.ts`. Phase 4 QA: no new files | settle arm: `setArrivalSettle` / `arrivalSettleActive` (depth-counted, inert with the cover down), `gpuPrepSettleCoverAdmits`, `gpuPrepIsDebtLane`, `gpuPrepArrivalDrained(lanes, heldImminentKeys, arrivalTailsInFlight)`, `SETTLE_COVER_FRAME_CEILING_MS`, decision reasons `settle-cover` and `cover-ceiling`; `GpuWorkAdmission.noteFrame(pendingByLane, arrivalTailsInFlight)`; `ViewCreateBudgetInput.covered`; `renderer.worldSettleSnapshot(radius, reset)`; curtain: `worldSettleCapMs`, `WORLD_SETTLE_CAP_MS` / `WORLD_SETTLE_CAP_CONSTRAINED_MS`, `waitForWorldSettle` / `createWorldSettleWait`, `LOAD_SETTLE_RADIUS_YD`, `LOAD_SETTLE_FIRST_TRUSTED_POLL`, `LOGIN_SETTLE_BAND` / `TELEPORT_SETTLE_BAND`, `settleWorldEntryCover({startUnderCover, waitForSettle, afterRevealMs})` returning the curtain-over promise main.ts holds as `zoneWarmup`; `arrival` event key `entry-wait:teleport`; `[load-settle]` dev line; `GameplayInputSurfaces.loadingCurtainUp`; `window.__wocLoadSettle` / `loadSettleOutcomes` (bench field `loadSettle`). Phase 4 QA: `GpuLanePending.debtTails` (+ `WorldSettleInputs.gpu.debtTails`, summed into compile-debt), `GpuPrepEvent.detail` / `GpuPrepEventInput.detail`, `EntryRevealWaitSummary.end`, `createZoneWarmTracker(isRiftBand, busy)` (the busy latch), `settleWorldEntryCover` `afterRevealMs` accepts a function (read at the reveal); `__wocLoadSettle` is published at module load. REMOVED: `awaitArrivalReveals`, `ARRIVAL_REVEAL_POLL_MS`, `ARRIVAL_REVEAL_SETTLE_MAX_MS`, `ESTABLISHING_SHOT_REVEAL_SETTLE_MAX_MS`, `arrivalRevealSettleMaxMs`, `worldEntryGpuSettleCoverMs`, `WORLD_ENTRY_GPU_SETTLE_COVER_MS` | none | none (dev line English) | `tests/load_settle.test.ts`; rewritten pins in `arrival_warmup`, `ui_effects_profile`, `arrival_cover`, `context_restore_core`, `ios_entry_memory`, `prewarm_policy`; additions in `gpu_prep_budget_core`, `gpu_prep_admission`, `background_gpu_queue`, `view_create_budget_core`; ceilings lowered: `renderer.ts` and `main.ts` |
| 5 | `src/render/warm_radius_core.ts`, `streaming_cover_core.ts`, `foliage_perf_stats_core.ts` (all pure, `RENDER_PURE_CORES`), `material_prewarm_slots.ts`; `tests/warm_radius_core.test.ts`, `streaming_cover_core.test.ts`, `grass_cover_arm.test.ts`, `view_create_budget.test.ts`, `foliage_perf_stats_core.test.ts` | Dropped entries: `stageOnDrop`, `stageDroppedPrewarmEntry`, slot `stageHidden`. Curtain paint: `takeCurtainPaintFrame`. Boot debt: `SETTLE_COVER_DEBT_PIECE_WIDTH` (4), `SETTLE_COVER_DEBT_TAIL_LIMIT` (4 of the 6), the debt progress floor (one debt piece every covered frame), `gpuPrepDebtPieceWidth`, `gpuPrepSettleTailShareAdmits`, `GpuWorkAdmission.tailShareAdmits`, `gpuPrepArrivalDrained(..., arrivalOutsidePending)`, `createGpuPrepAdmission(budget, arrivalOutsideWork)`, `arrivalOutsideWorkOf(viewCandidates, retryGate)`, budget snapshot `settleFloorAdmits`, `runPrewarmPiecesBounded`, resume hooks `skipIdleSlot` / `unitWidth`, `runResumeUnit` deps `pieceWidth`. Radii: `resolveWarmRadii`, `warmRadiusPresetFromGfx`, `liveResidencyRadii`, `warmMemoryGuarded`, `warmRadiiOf` (identity memo per GFX object), `WarmRadii`. Horizon: `EntryDetailHorizonInput.covered` / `shedExempt`, `ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES` (2), `ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS` (2000), `advanceFromFrame(..., covered)`, `remainingSteps()`, `entryDetailHorizonRemainingSteps`. Zones: `warmZoneRingYd` (a cap under the cover, never a widening), `escalatesAllPendingZones`, `escalatePendingZonePrepares`. Streaming: `GRASS_COVER_BUILD_BUDGET_MS` (10), `PLACED_COVER_STREAM_MS` (5), `VIEW_CREATE_COVERED_SLICE_MS` (20; the three share half the 70 ms ceiling), `VIEW_CREATE_BUDGET_COVERED` (256), `grassBuildBudgetMs`, `grassRadiusScale`, `bladePlaceBudget`, `placedStreamPlanInto`, `viewCreateDeadlineMs`, `ViewCreateBudget.deadlineMs`, `FoliageView.settlePending()`, `PlacedAssetsView.streamSettlePending()`. Verdict: kinds `grass`, `placed-assets`; `WorldSettleInputs` `grassChunksPending`, `placedAssetsPending`, `horizonRingsLeft` (the horizon weighs per ring left); `WorldSettleSources.streaming` (`StreamingSettleSources`: `grassPending`, `placedAssetsPending`; `zonesQueued` was removed on 2026-12-22); `horizon.remainingSteps?`. Bench: `arrival --walk-heading <rad>` (`LOOK_AROUND_DEFAULTS.walkHeading`, probe source `pinned`) | none | none | the new files above; additions in `gpu_prep_budget_core`, `gpu_prep_admission`, `background_gpu_queue`, `prewarm_resume`, `prewarm_resume_runner`, `entry_detail_horizon_core`, `zone_streaming`, `world_settle_core`, `world_settle_probe`, `view_create_budget_core`, `placed_assets_streaming`, `reveal_gate_wiring`, `renderer_look_pieces_hold`, `arrival_core`, `arrival_run`, `arrival_probe`; ceilings lowered: `renderer.ts` (12151) and `foliage.ts` (3766) |
| 6 | none (closed without code) | none. Spike decision: no all-heading pass, because High look-around at `961018f3c5` already shows zero `live-program` events and no frame over 64 ms at the two measured spots; the cost of options (a) and (b) was not measured. Running the dropped archetype entries at boot was measured worse and dropped | none | none | none |
| 7 | `src/render/delve_stack_core.ts` (pure, `RENDER_PURE_CORES`), `src/render/delve_arrival.ts` | `DelveArrival` (`prepare`, `isReadyAt`, `owedAt`, `preload`), `StaticInteriorTracker.owedAt`, `instancePrewarmId`, `delveMobTemplateIds`, `ZoneWarmCheck.instanceEdge`, `createArrivalTracker`, `arrivalReach`, `nearGroundOnly` (settle wait to verdict), `WorldSettleSources.horizonLive` | none | none (`loading.world`, `loading.enteringWorld` reused) | `tests/delve_arrival.test.ts`; additions in `zone_warm_tracker`, `zone_transition`, `world_settle_{core,probe}`, `load_settle`, `arrival_warmup`, `static_interior_tracker`, `zone_prewarm_templates_core`, `delve_board_controller`, `drakelands_kit_renderer_seam` |
| 8 | | | | | |
| 9 | | | | | |
| 10 | `src/game/post_reveal_hitch_core.ts` (pure, `UI_PURE_CORES`), `src/game/post_reveal_hitches.ts` | `noteReveal`, `takeReveals` / `returnReveals`, `ZoneWarmCheck.path`, `RevealPath`, `sanitizePostRevealHitches`; report field `rawSummary.postRevealHitches` (up to 4 records); series `woc_client_reveals_total`, `woc_client_reveal_settle_seconds`, `woc_client_reveal_worst_frame_seconds`, `woc_client_reveal_slow_frames_total` | none | none (dev overlay only) | `tests/post_reveal_hitch_core.test.ts`; additions in the arrival, tracker, monitor, reporter, ingest, shed and metrics tests |

## OPEN items
- VERIFY: the WoW worldport-ack detail (the emulator `HandleMoveWorldportAck` adds the player
  to the map after the client ack). This shapes the design only. The optional web check is in
  Phase 8 STEP 1.
- RESOLVED (Phase 1): `?fpscap=display` adds no pacing of its own (intent 0, `targetIntervalMs` 0,
  every rAF callback renders). With `--disable-gpu-vsync --disable-frame-rate-limit` the loop is
  uncapped. Each post-load run records the proof from `window.__wocFrameCadence.snapshot()`
  (`intent 0`, `targetIntervalMs 0`, `skipped 0`). No `woc_settings` seeding is needed.
- OPEN (Phase 8): does instance entry already require being out of combat? If not, transfer-
  pending must not become a combat escape. It is not one, because the player is inert, but
  mob threat/leash rules on the old map must be checked.
- RESOLVED (Phase 4): the settle arm drains `compile-debt` behind the arrival keys (`gpuPrepSettleCoverAdmits`).
- RESOLVED (Phase 4, from Phase 3 QA): the curtain resets the probe on its first poll (`worldSettleSnapshot(radius, true)`), trusts a settled reading from the second poll only (`LOAD_SETTLE_FIRST_TRUSTED_POLL`), and copies `settled` / `weightedRemaining` per poll.
- RESOLVED (Phase 5, `6d4e9a12e7`): the entry detail horizon walks its rings under the settle arm without the live frame-headroom and shed rules (`entry_detail_horizon_core.ts` `covered`, 2 stable frames, then a 2 s reveal grace on the shed); the compile and terrain gates still apply. The debt behind the refilling arrival lanes now moves one piece every covered frame (`e255dd50b0`).
- RESOLVED (user, 2026-11-29): no gameplay key acts from behind the curtain (`gameplay_input_gate.ts` `loadingCurtainUp`); the character stays live and visible on the server for up to the cap, the WoW-model trade the fairness doc records (`docs/design/graphics-settings-fairness.md`, the settle curtain entry).
- SUPERSEDED (Phase 5; the login cap itself is still OPEN, see progress.md "Phase 5 QA"). As written after the Phase 4 A/B: the login curtain still reaches its 10 s cap in 5 of 5 runs, on `horizon:1` alone. The horizon holds at its first ring (240 yd, `compile-debt`) until the boot's nine deferred `scene:N` compile units settle. They resume one at a time with a HELD tail, about 2 s each, roughly 20 s live (more than 30 s on the phase-start build, so this predates Phase 4). The horizon cover arm must parallelize or release that scene compile behind the curtain. A frame-gate bypass and a debt trickle were tried and reverted (no measured effect). Until then the user's bar (loading has stopped once the player is controllable) is not met at login.
- RESOLVED (Phase 4 QA, `08db0bd6ee`): the "one or two units at `TAIL_PIECE`" were never TAIL_PIECE units. They were the boot debt's own RELEASED tails (the prewarm resume's debt pieces release their link tails at BOOT_DEBT), which the verdict folded into `tail-piece`. The queue now counts them as `GpuLanePending.debtTails` and the verdict files them under `compile-debt`; the QA bench's capped logins read `compile-debt:1,horizon:1` where Phase 4's read `tail-piece:1,horizon:1`. No producer needed a `settleLane`. The look-around cells were captured in Phase 4 QA (progress.md).
- RESOLVED (user, 2026-11-29, for Phases 8 and 9): a pending player follows WoW login logic: visible, targetable and attackable, not controllable. Phases 8 and 9 drop the untargetable / AI-ignored / no-damage rules from their packets.
- RESOLVED (Phase 4 QA, `843d0b437d`): the `entry-wait` event carries the end reason as `GpuPrepEvent.detail` (`settled` / `cap` / `probe-error`), and the beacon's `entryReveal.waits[].end` reports it; `units` (the summary's `boundMs`) is the cap. The fleet series are Phase 10's `woc_client_reveal*`.
- RESOLVED (Phase 5, `1fe38364b7`): the debt lanes hold at most `SETTLE_COVER_DEBT_TAIL_LIMIT` (4) of the widened 6 tail slots (`tailShareAdmits`; passed over, never refused), so 2 always stay free for arrival links. A `cap` lift can still leave up to 6 links in the driver for the first live frames (DEFERRED, still open: the live tail cap of 2 then starts no new tail until they settle, an actionable view's gate included).
- RESOLVED (Phase 5): the over-ceiling first unit is bounded as far as it can be: a debt piece's synchronous part is one root's compileAsync prologue (1 to 3 ms learned), indivisible, and runs only as a frame's first unit; the seconds are its released tail, booked as wall time (documented at the ceiling check in `gpu_prep_budget_core.ts`). Debt progress: the floor admits one debt piece every covered frame. The drain test counts missing views the next create pass would attempt plus demand asset loads (`arrivalOutsideWorkOf`, `4c8579db42`).
- RESOLVED in part (Phase 7): a dungeon or delve door crossed behind a curtain is latched and replayed (`zone_warm_tracker.ts` `instanceEdge`); one crossed during a background warmup gets its curtain at once. STILL OPEN: a ferry landing seen behind a curtain is dropped unless it also moved a teleport distance.
- RESOLVED (Phase 5, amended 2026-12-22 `33af037cb4`): the verdict waits on unprepared zones inside the 80 yd probe radius only (waiting on the visible-zone lane's whole queue held every teleport to its cap), grass chunks inside the grass window (`foliage.settlePending()`), placed-asset slots inside the stream radius (dormant in the shipped game: the whole authored map builds at boot), and the horizon per ring left. Decals, water, city clutter and the blade carpet have no input on purpose (`world_settle_core.ts` STREAMING INPUTS).
- SUPERSEDED (Phase 5, user decision 2026-12-22): zones beyond the 80 yd probe radius no longer hold the curtain; they build at the live idle pace after the reveal. Inside 80 yd a kit-held zone still counts as pending (the Phase 4 behavior, the cap is its backstop).
- OPEN (from the 2026-12-22 hunt): a boot manifest entry the deadline drops is lost for the session unless it declares `resumeUnits`, `resumeProgramUnits` or `stageOnDrop`. `props.material-variants` and `foliage.great-tree-materials` now stage on a drop (`material_prewarm_slots.ts`). Still lost, on a normal boot too (the `views.landmarks` wait outlasts the deadline): the player, mob, NPC and quest-object archetypes (their views link behind the live gates instead). Phase 6 made them run and the first seconds after the reveal got worse, so they stay dropped. Likely the link debt they leave (not proven): attribute that before any retry.
- RESOLVED in part (2026-12-23): Low login freezes came from a COLD shader cache. A login now waits up to 60 s for shaders (progress.md "Low login freeze, the fix"). STILL OPEN: a first login with new shaders uses the whole 60 s and still froze 0.9 to 4.6 s, 2 of 6 ordinary Low logins froze 0.4 to 0.8 s. The longer wait names its reason on the status line (`loading.preparingGraphics`).
- OPEN (2026-12-24, for Phase 11): a first login with new shaders can read `settled` and still freeze for seconds at the lift (6.6 s in one dev-client run, progress.md "Phase 10 QA"). Attribute it on a production bundle first.
- OPEN, USER DECISION (2026-12-24, not decided): should time in a hidden tab count toward the 60 s login cap? It does today. "Preparing graphics" may invite a player to switch tabs, little is prepared while hidden, and the cap then lifts the curtain on their return with that work still owed. Recommended: do not count hidden time. Cost: a longer wait once they are back. Ask before building it.
- OPEN, USER DECISION (2026-12-24, not decided): may a first login with new shaders wait longer than 60 s? Attribute the freeze above first: that run settled at 53 s, so a longer cap would not have helped it.
- RESOLVED (2026-12-23): the 2.7 s hitch was the character preview's first draw, not the portrait. It, the first portrait and the WebGPU adapter probe run behind the curtain (`entry_cover_chores.ts`).
- RESOLVED (Phase 7): the verdict counts the interiors the player's own dungeon or delve owes, scheduled or not (`owedAt`).
- RESOLVED (Phase 5, decision recorded): the warm set is `warm_radius_core.ts`, a pure function of the static preset, under two laws. (1) Live parity: no warm ring exceeds what the same tier keeps resident in live play at that spot (the zone queue under the cover is the live request capped at the warm ring, never widened). (2) The memory guard: a constrained, iOS or tight-memory profile warms only the 160 yd arrival radius (`ARRIVAL_NEIGHBOR_STREAM_RADIUS`), and its horizon at most its first ring (0 today: those profiles stand no far vista). Grass warms to its static base on every tier (all bases fit the 96/128 chunk caches and sit under 160 yd); views warm the 80 yd create range on every preset. Per-preset table pinned in `tests/warm_radius_core.test.ts`.
- OPEN (Phase 5 QA): on a constrained profile `props.material-variants` and the great tree are skipped by POLICY, not dropped, so `stageOnDrop` never runs and their first look can still link live.
- OPEN (Phase 5 QA): login still lifts at its cap on High, and on a fresh browser profile it lifts on `horizon:3` (the visible scene is still linking). Login Low waits about 2 s longer than before Phase 5.
- OPEN (Phase 5 QA): two of nine teleports showed one unattributed 112 ms and one 275 ms frame; seven profiled teleports did not reproduce it.

- OPEN (before the PR, found by the Phase 5 QA gate run): `tests/eastbrook_polish_capture_contract.test.ts` seals the bytes of `renderer.ts` and `viewPriorityPolicy`, and this branch has moved both since before Phase 5. Re-mint ONCE, after the last `renderer.ts` change: `node scripts/assets/eastbrook_grand_armoury/remint_polish_provenance.mjs` (its literals land in the same commit).

## Known gotchas
- An arrival that raises its own curtain must hold the world draw from the frame loop
  (`gateInput.holdWorldDraw`) and end that frame on `takeCurtainPaintFrame()`
  (`src/game/presentation_gate.ts`), or the destination's cold work runs before the browser can
  paint the loading screen. Phase 7's instance curtain needs this too.
- The entry detail horizon waits on the VISIBLE scene's compile units only
  (`initial_frame_core.ts` `visibleSceneLinkPending`, unit ids `scene:N`). A new staged catalog
  group never holds it; do not go back to counting every compile record.
- Production bundles have no offline mode (`src/game/offline_mode_gate.ts`), so every
  admissible capture is online against a local `ALLOW_DEV_COMMANDS=1` server.
- The cold-profile curtain is about 40 s even on a production bundle (Phase 1 QA, 39 to 42 s
  from Enter World to the fade): the client load pipeline plus a cold per-profile GPU program
  cache, NOT the Vite dev server. Measure warm and cold profiles separately; the warm profile
  is the returning-player case. The cold number is itself a finding worth attributing (via the
  per-run `__loadProfile` summary).
- A fresh level-1 character plays the 9 s spawn cinematic, which hides `#ui`. The bench seeds
  it as seen before navigation (`--intro seen`); `--intro play` measures first spawn.
- `window.__game` exists only AFTER the curtain fade, and `perf.reset()` runs then. The bench
  must install its collectors with `evaluateOnNewDocument` and anchor on the `#loading-screen`
  `fade` class transition.
- `gpuPrepCoverAdmits` refuses debt lanes under the cover on purpose (they starved the arrival
  keys). The new settle arm runs debt only once the arrival keys have drained.
- The detail horizon only advances in live frames with headroom, and the view budget drops to
  1 per frame after a 50 ms hitch. Both need a cover-aware arm, or the curtain drains nothing.
- Frustum culling means objects behind the camera are never compiled or uploaded. The full
  draw set at ANY heading needs an explicit all-heading pass (Phase 6).
- Delve band: `dungeonAt` and `zoneIdAt` are null there. Since Phase 7 readiness asks
  `delve_arrival.ts` (the run's rooms), whose `prepare` waits for `delveRun` and is bounded by
  `DELVE_PREPARE_MAX_MS`; the settle cap alone never bounded the stages before the wait.
- `tests/arrival_warmup.test.ts` and `tests/ui_effects_profile.test.ts` USED to pin "online waits
  0"; Phase 4 rewrote them (online login and teleports wait for settle up to the cap). The
  login curtain is main.ts's in-flight `zoneWarmup` until its fade ends: a teleport landing
  inside it waits behind it (a second, overlapping chain restored the input flag off for good).
- A curtain that waits on the verdict must raise the settle arm (`setArrivalSettle`), or the
  cover refuses the debt and `compile-debt` cannot reach 0 (`load_settle.ts` does).
- `tests/client_shell.test.ts` regex-pins the shape of `hideLoadingScreen`.
- A gate's touch and upload pieces RUN at TAIL_PIECE but are COUNTED in their gate's lane (`settleLane`), so `gpu.tailPiece` in the verdict is only work queued at TAIL_PIECE in its own right. A new lane that demotes pieces passes `settleLane` too, or a cosmetic gate's tail leaks into a blocker.
- `renderer.ts` is at its monolith ceiling, so every renderer addition needs an extraction to
  pay for it.
- The fork's frame-overhaul program (PR #4805) shares `render_budget.ts` / `compile_arms.ts`.
- Perf browsers on the user's touchscreen Windows box look like a phone to the game (coarse
  pointer, no hover): pin `--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`
  or the measurement is the touch UI and online entry stalls on the mobile preflight modal.
- Bench traps found in Phase 4 QA (2026-11-30):
  - Build the A/B bundles OUTSIDE every indexed worktree (for example `D:/Users/bihta/src/woc-p4qa-dist-c`) or delete them at once: the CodeGraph MCP server's watcher grew to 5.7 GB while `dist-a/` and `dist-b/` sat untracked in this worktree, and Claude Code reaped the background shells on low memory (suspected cause, not proven).
  - Run `profile.mjs` with `PROF_BOOT_TIMEOUT_MS=60000` (150000 with cold shaders, whose first curtain is about 95 s): a settle build's login curtain (up to its 10 s cap on top of a 26 s load) plus a slow first asset load passes the harness's 30 s world-boot wait, and those runs are dropped as `error`.
  - The look-around walk is blocked by geometry at the login spawn: every run stops at 24.2 of 60 yd on both arms and is marked `walk-blocked`. Read the look cells from all runs and say so.
  - Page boot speed drifts with the machine: this QA's login curtain rose 10 to 26 s after page start (Phase 4: about 2 s). The teleport cell fires about 19 s after the login reveal, so on a slow box the post-login horizon is still running at the teleport and the teleport wait inherits `horizon:1`.
- Bench traps found in Phase 5 (2026-12-01):
  - `vite preview` caches its file list at startup: after rebuilding a bundle into the same dir, restart that port's preview or it serves stale or missing files.
  - Build the A/B bundles in a separate checkout with an identical lockfile (Phase 5 used `D:/Users/bihta/src/woc-lss-install`: `git checkout --detach <sha>`, `npm run build`, move `dist` out), never in this worktree.
  - Several agents running vitest and tsc at once beside a production build crashed the terminal on memory twice: run at most one vitest process (`--maxWorkers=1` or 2) and one build at a time.
  - `window.__game` exists only after the curtain fades, so nothing can be polled inside the wait; the boot compile records (`gpuHitchCompileLifecycle.records`) and the horizon `transitions` carry `performance.now` stamps, and a dump right after the reveal reconstructs the in-curtain timeline against `reveal - waitedMs` (scratch `tmp/p5_timeline_probe.mjs`).
  - The login look-around walks clear with `--walk-heading 1.05` (probed in the sim: 69.7 yd straight from the spawn at (-94, -58); the arrival facing of -1.57 stops at about 25 yd).
- Phase 1 numbers were taken on the Vite dev server (smoke only). The Phase 2 BASELINE is on a
  production bundle: `docs/perf/post-load/baseline.md` + raw JSON (30 cells, 7 runs each, code
  `2e168a51f4`). A later phase compares against it by capturing the SAME cells at its own commit
  into another directory, with the frozen statistic (median >50 ms count, censored settle median
  with settled/N, guards, min / max / IQR; a win must separate beyond BOTH IQRs).
- Arrival anchors: before Phase 7 a delve enter and every leave raised NO curtain, so the bench
  anchors those builds on a player position jump (also `delveRun` / `dungeonEntrySeq`); a Phase 7
  build anchors on its reveal. Always compare the observed window with the same window.
