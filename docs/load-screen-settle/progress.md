# Load-screen settle: progress

## Status
| Phase | Title | Status | Commit(s) | Notes |
|---|---|---|---|---|
| 1 | Foundation + post-curtain bench | NOT STARTED | | |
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
- [ ] terrain-chunk-streaming-gap's 4 commits cherry-picked; its tests are green
- [ ] the pure post-load metrics core has tests (time-to-settle, >50/>100 ms counts, max, p99, uncapped FPS, 0-2 s / 2-5 s / 5-10 s windows)
- [ ] the collector is installed before navigation and anchored on the curtain fade; `?fpscap=display` is verified
- [ ] the `post-load` scenario runs offline and online (local server) and writes JSON with the vsync-off flags in its metadata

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
(append here)
