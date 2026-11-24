# Load-screen settle: brainstorm

## Player report (2026-11-25)
- Numerous lags shortly after logging in and after getting in and out of instances.
- Loading finishes prematurely. On entering the Litany delve, the player can move while most
  objects in front of them have not loaded yet. Entering the main world is the same.
- The loading should move into the load screen. At world entry the client should also load
  most objects out to a LARGER distance, so looking around and moving right after load does
  not trigger fresh dynamic loading.

## Current state (release/v0.46.0 + combined-governor-deferred), from the recon pass
Line numbers rot; symbols are the anchors.

### Curtain dismissal is timer-bounded, not readiness-driven
- Owner: `src/main.ts` (`showLoadingScreen`, `hideLoadingScreen`, `enterLoadingState`,
  `setLoadingProgressRange`, `setLoadingPercent`; bar `#ls-fill`).
- Online login runs in this order:
  - `watchWorldEntry` (`src/net/entry_watch.ts`) waits for the first snapshot that carries
    the player, then calls `startGame`.
  - `prepareZoneAt` (40 to 70%).
  - `prepareZonesAround` with `ARRIVAL_NEIGHBOR_STREAM_RADIUS` 160 (70 to 88%).
  - `prewarmInitialScene`, which reports NO progress (soft 3000 ms `VIEW_PREWARM_MAX_MS`,
    hard 5000 ms, compile 1500 ms, 12 or 16 views).
  - `settleWorldEntryCover` (`src/game/arrival_warmup.ts`).
- Online settle is hard 0 by design. `worldEntryGpuSettleCoverMs`
  (`src/game/ui_effects_profile.ts`) returns 0 online, and `arrivalRevealSettleMaxMs` returns
  0 online (6 s only for the first-spawn establishing shot). The rationale in the code: "the
  character is live on the server".
- Pinned by `tests/arrival_warmup.test.ts` ("never adds a cosmetic wait for an online
  character", "online: no settle time and no cosmetic wait") and `tests/ui_effects_profile.test.ts`.
- A blocking teleport arrival (`maybeWarmCurrentZone` -> `runBlockingArrivalWarmup`) only
  happens when the displacement is over 30 yd (or on a rift exit) and
  `!renderer.isZoneReadyAt`. Its online reveal wait is still 0.

### Work paid after the curtain lifts
- **Entity views.** Only 12 or 16 are prewarmed. The rest build in `sync()` at 8 per frame
  (2 on low), and at 1 per frame for 0.75 s after any 50 ms frame
  (`view_create_budget_core.ts`). Each sits behind a LIVE_VIEW compile gate. This is the main
  source of the visible pop-in.
- **Prewarm debt.** Dropped prewarm entries and the `programs.compile-post-paint` catalog debt
  resume after `initialPrewarmResumeStartGate.release()` at first paint (2 s backstop).
- **Scenery reveal gates** only start compiling after the first painted frame.
- **Streaming and assets:**
  - The character body GLB stream and the crowd prefetch are kicked at first paint.
  - The far vista settles after reveal.
  - Zones past 160 yd build at idle pace.
  - The entry detail horizon rings (240/360/520/700 yd) only advance in LIVE frames that
    have headroom.
  - Grass, placed assets, textures, water and decals have per-frame budgets and NO settle
    signal.
- **HUD and secondary work:** HUD previews, the icon cache, map backgrounds and SFX decode.
- **Measured drain.** The frame-attribution ledger (fork `feature/frame-attribution`) found
  the entry warm-up debt still draining for minutes after arrival on a tablet. Most frames
  over 100 ms vanish when the queue is paused.

### A longer curtain alone would not help
- `gpuPrepCoverAdmits` (`src/render/gpu_prep_budget_core.ts`) refuses `BOOT_RESUME`,
  `BACKGROUND` and `BOOT_DEBT` under the cover (`cover-not-arrival`, no aging). This is
  deliberate: the debt used to starve the arrival's own keys. The fix is a new "settle"
  admission arm that runs the debt AFTER the arrival keys.
- The detail horizon needs live-frame headroom, so it never advances under a curtain.
- `awaitArrivalReveals` counts imminent held reveal keys only. It does not count views,
  interiors or GLB loads.

### Delves are invisible to arrival logic (the Litany report)
- **No curtain in the delve band.** `dungeonAt` returns null there (`src/sim/data.ts`) and so
  does `zoneIdAt`. So `isZoneReadyAt` is true, `maybeWarmCurrentZone` raises no curtain, and
  `prewarmZoneAt` returns early.
- **Entry builds everything live.**
  - The sim teleports the player instantly (`src/sim/delves/runs.ts`) and emits
    `delveEntered`.
  - Each frame, `ensureDelveInteriorsNear` calls `DelveInteriorTracker.buildAll`, which
    builds all 7 Litany modules fire-and-forget.
  - Each module lazily loads the kit GLBs (no boot preload), the delve props and the marsh
    dressing, then runs a synchronous kit build and a gated attach.
  - Online, `prebuildDelveInteriors` is a no-op until `delveRun` arrives.
  - Delve mobs get no archetype prewarm, and input stays live throughout.
- **Leaving** places the player at the board door. The outdoor zone is usually still
  prepared, so again there is no curtain, and nearby views rebuild live.
- **Static dungeons DO get the blocking arrival** (`prepareDungeon`, `isDungeonSettled`,
  `dungeonCharacterBodiesResident`), but their online reveal wait is still 0.

### No readiness surface
- The queue exposes one summed `pending`. There are no per-lane counts and no single
  "settled" verdict.
- There is no views-settled signal, and the load-queue counts are private
  (`assets/load_queue_core.ts`).

### No post-curtain benchmark
- **Base to build on:** `scripts/profiler/harness.mjs` (`Profiler`).
  - It already runs headed Chrome with `--disable-gpu-vsync --disable-frame-rate-limit`.
  - It handles offline and online login and dev teleport.
  - It has `frameStats` and `attributeFreezes`.
- **Why it misses the first seconds after reveal:** its rAF collector is injected only after
  `window.__game` exists (which is set after the curtain fade), plus a 1.5 s settle.
- **What to borrow:** `scripts/gpu_hitch_capture.mjs` has the `evaluateOnNewDocument`
  curtain observer and the long-task observer.
- **Frame cap:** the in-game frame cap defaults to auto. Append `?fpscap=display`, and verify
  that it adds no pacing with vsync off.

## Research: how WoW handles it
- **The loading screen is asset-driven.** It stays up until the client has loaded terrain,
  buildings and doodads around the player out to view distance, and the bar tracks real
  loading.
- **Login and same-map teleports leave the character exposed.** The character is placed in
  the world immediately and can be hit during a long load. Player reports describe guards
  attacking during the loading screen after a teleport:
  https://us.forums.blizzard.com/en/wow/t/cataclysm-classic-moonglade-guards-attacking-on-teleport/1844546.
  There is no grace or shield.
- **Cross-map transfers (instance portals) are protected.** The server holds the character in
  a transfer-pending state. It adds the character to the destination map only after the
  client confirms it has finished loading (worldport ack).
  - Source: knowledge of the TrinityCore and MaNGOS emulators (`HandleMoveWorldportAck` adds
    the player to the map). The quick search did not surface the exact source line.
  - Marked VERIFY in state.md. It shapes the design, not a balance number.

## Approved design (user decisions 2026-11-25)
1. **Online model = the WoW model.**
   - Login and same-map teleports: a bounded, settle-driven hold with no server change. The
     character stays live, as in WoW.
   - Instance enter and leave (delves, dungeons): a server-authoritative transfer-pending
     state on top of the hold. The character is inactive at the destination (no aggro,
     untargetable, cannot act or move) until the client reports ready or a server-side cap
     expires.
   - The RL env confirms instantly.
2. **Settle-driven curtain** with a cap of about 10 s on desktop tiers and about 15 s on
   constrained or phone tiers. The bar shows real progress.
3. **Warm radius = the tier's full draw set** from the spawn point at ANY camera heading:
   - the detail horizon to its outer ring;
   - terrain and zones to the tier draw ring;
   - every entity view in the interest radius;
   - the zone's mob and NPC archetypes;
   - delve and dungeon kits.
4. **Reuse.**
   - Stack on `origin/perf/combined-governor-deferred`. It brings link pacing, fence-proven
     links, idle-sliced builds that build in one call behind the cover, and a governor that
     ignores load stalls.
   - Cherry-pick `upstream/fix/terrain-chunk-streaming-gap` (4 commits; builds the nearest
     unbuilt chunk first when the player walks in).
   - Not folded in: frame-attribution (we build a lean bench instead), veil first-use links,
     defer-creature-models.

## Ideas considered and parked
- **Pausing the offline sim under the curtain:** superseded by the transfer-pending state,
  which covers offline instance arrivals the same way. Offline login keeps today's live sim.
- **Overlap with the client frame-cost overhaul (PR #4805):** no phase overlaps. The shared
  files are `render_budget.ts` and `compile_arms.ts` (its step 4A) and the matrix walk (its
  step 2C). Coordinate if both programs edit them.
