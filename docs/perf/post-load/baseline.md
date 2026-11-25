# Post-load hitch baseline (Phase 2)

The reference every later Load-screen settle phase is judged against. It measures the frames
after the player lands in a place: login, a blocking teleport, a Litany delve enter and leave,
a static dungeon enter and leave, each with and without a look-around. Evidence class: **no-vsync
attribution, not perceptual** (vsync and the frame-rate limit are off, so the numbers attribute
cost; they are not what a vsynced player sees).

## Method

- **Bench:** `node scripts/post_load_baseline.mjs` over `scripts/profiler/arrival_*.mjs` and the
  Phase 1 post-load core. One fresh headed browser per run (the curtain only happens on a fresh
  load). Raw per-cell JSON sits beside this file (`online-<path>[-look]-<tier>[-cold].json`),
  `summary.json` is the combined compact form.
- **Build:** a PRODUCTION bundle (`npm run build:bundle`, entry `main-BsIFgQC2.js`), served by
  `vite preview`, against a LOCAL `ALLOW_DEV_COMMANDS=1` server on loopback with its own throwaway
  Postgres. A production bundle has no offline mode, so every cell here is online. The offline
  login numbers from Phase 1 are Vite dev smoke only and are NOT part of this baseline.
- **Flags (also in every cell's metadata):** `--disable-gpu-vsync --disable-frame-rate-limit`,
  `?perf&gfx=<tier>&fpscap=display&governor=0` (the loop is uncapped; each run records the
  frame-cadence proof), the anti-throttle set, `--window-size=1920,1200` (viewport 1920x1080, DPR
  1) and the fine-pointer pin
  `--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`
  (this machine has a touchscreen and would otherwise measure the phone UI; every run records
  `desktopUi: true`).
- **Machine:** Windows 11 Home, NVIDIA GeForce RTX 3070 (ANGLE, Direct3D11), Microsoft Edge
  158.0.4370.33, headed. Phone or tablet: **not captured**, no device was available to the harness
  (the bench is desktop only; a device run would also have to drop the fine-pointer pin).
- **Commit:** the code under test is `2e168a51f4` on `feature/load-screen-settle` (the metadata
  reads `dirty` only because the capture output files sat untracked in the tree while the cells ran).
  Phase 3 onward must rebuild the bundle at its own commit and compare like with like.
- **Protocol:** `--intro seen`, explicit `--tier high` and `--tier low` (desktop presets), one
  discarded warm-up per cell, then **7 measured runs per cell**. `--profile warm` (one persistent
  browser profile, a returning player) is the primary cell; `--profile cold` (a fresh temp profile
  per run) is a secondary set, captured at High without look-around only (id suffix `-cold`).
- **Per arrival run:** log in, wait 13 s so the login is not measured, set level 14 and
  invulnerability, do any unmeasured setup (each followed by a 13 s quiet wait; leave paths enter
  first), then ONE evaluate takes the mark (the transfer anchor), resets `perf` and issues the
  command. Paths: teleport is `dev_teleport` to (-95, 505) (an unprepared zone, over 30 yd);
  delve is `drowned_litany` normal through `online.enterDelve` / `leaveDelve` after a teleport to
  the door; dungeon is `hollow_crypt` through `online.enterDungeon` / `leaveDungeon`.
- **Anchors:** `transferAt` is the command mark. `observedAt` is the first curtain reveal after a
  cover-up after the mark, else the first detected change (a `delveRun` identity change, a dungeon
  entry sequence change, or a player position jump of at least 30 yd). Delve enter and every leave
  raise NO curtain, so they anchor on the position jump (a few hundred ms after the command). The
  headline columns are the **observed-anchored** window `(0, 10 s]`; `transfer >50ms` is the same
  count over the transfer-anchored window, which also contains any curtain time.
- **Look-around:** from the anchor, camera yaw 360 degrees in 3 s standing still, then a forward
  walk of 60 yd (capped at 12 s). Its segments are reported per run in each cell's JSON (orbit,
  walk, whole, with live-program events from `renderer.perfStats().gpuPrep`); the table below is the
  primary window, which contains the look-around.

## Frozen statistic

- **Primary:** the median count of frames over 50 ms in `(0, 10 s]` after the observed anchor, and
  the censored settle median with `settledRuns/N`. Settle is the end of the last frame over 50 ms
  after the anchor, provided the series runs at least 3000 ms past it; a hitch inside the final
  3000 ms leaves the run unsettled (censored). A cell whose median run is unsettled prints
  "unsettled". The settle median is taken over the SETTLED runs only, so read it with `(settled/N)`.
- **Guards:** `cover-to-settled` (curtain up plus settle), `curtain-up`, `reveal-frame` (the one
  frame that crosses the reveal, unclipped).
- **Always print** min, max and IQR (the table does).
- **An improvement** means the A/B medians separate beyond BOTH IQRs, or a rank test over the
  per-run >50 ms counts agrees. A median move inside either IQR is noise.

## Table

| cell | valid/runs | >50ms median (min-max, IQR) | settle ms median (settled/N) [min / median / max (IQR)] | cover-to-settled ms [min / median / max (IQR)] | curtain-up ms [min / median / max (IQR)] | reveal-frame ms [min / median / max (IQR)] | transfer >50ms | live-program |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| online-login-high | 7/7 | 28.0 (18-35, IQR 4.5) | 5626 (7/7) [4716 / 5626 / 8239 (IQR 699)] | 31330 [29549 / 31330 / 36045 (IQR 939)] | 25526 [24833 / 25526 / 27806 (IQR 744)] | 311.5 [112.8 / 311.5 / 678.1 (IQR 103.9)] | - | 1.0 |
| online-login-look-high | 7/7 | 36.0 (26-43, IQR 7.0) | unsettled (0/7) | unsettled | 25394 [24946 / 25394 / 27619 (IQR 822)] | 294.0 [78.9 / 294.0 / 385.0 (IQR 209.0)] | - | 2.0 |
| online-teleport-high | 7/7 | 3.0 (1-3, IQR 1.5) | 1325 (7/7) [393 / 1325 / 10007 (IQR 6165)] | 12796 [12174 / 12796 / 21911 (IQR 6716)] | 11781 [11439 / 11781 / 12572 (IQR 232)] | 21.4 [19.2 / 21.4 / 33.8 (IQR 9.2)] | 13.0 | 0.0 |
| online-teleport-look-high | 7/7 | 2.0 (1-32, IQR 2.0) | 6955 (6/7) [168 / 4236 / 9984 (IQR 8666)] | 19471 [11609 / 16306 / 21925 (IQR 8081)] | 11766 [10615 / 11766 / 12516 (IQR 455)] | 31.6 [19.1 / 31.6 / 54.0 (IQR 12.8)] | 14.0 | 1.0 |
| online-delve-enter-high | 7/7 | 1.0 (1-2, IQR 0.5) | 1840 (7/7) [1697 / 1840 / 2497 (IQR 148)] | 1992 [1849 / 1992 / 2708 (IQR 172)] | - | 31.2 [22.3 / 31.2 / 146.6 (IQR 23.5)] | 2.0 | 0.0 |
| online-delve-enter-look-high | 7/7 | 1.0 (1-2, IQR 0.5) | 1840 (7/7) [1733 / 1840 / 15387 (IQR 514)] | 1992 [1871 / 1992 / 15566 (IQR 532)] | - | 39.7 [24.0 / 39.7 / 112.8 (IQR 39.5)] | 2.0 | 0.0 |
| online-delve-leave-high | 7/7 | 3.0 (3-4, IQR 1.0) | 447 (7/7) [369 / 447 / 1392 (IQR 544)] | 644 [543 / 644 / 1575 (IQR 702)] | - | 220.6 [208.9 / 220.6 / 270.2 (IQR 10.1)] | 4.0 | 0.0 |
| online-delve-leave-look-high | 7/7 | 3.0 (3-4, IQR 1.0) | 399 (7/7) [368 / 399 / 3647 (IQR 1521)] | 589 [532 / 589 / 3824 (IQR 1530)] | - | 210.8 [201.1 / 210.8 / 223.2 (IQR 12.7)] | 4.0 | 1.0 |
| online-dungeon-enter-high | 7/7 | 1.0 (1-1, IQR 0.0) | 2903 (7/7) [2217 / 2903 / 5109 (IQR 1790)] | 6386 [5820 / 6386 / 9463 (IQR 2158)] | 3567 [3484 / 3567 / 4354 (IQR 425)] | 6.9 [6.1 / 6.9 / 26.4 (IQR 8.9)] | 4.0 | 0.0 |
| online-dungeon-enter-look-high | 7/7 | 1.0 (1-2, IQR 0.0) | 3161 (7/7) [2092 / 3161 / 4914 (IQR 1361)] | 6997 [5786 / 6997 / 8910 (IQR 1610)] | 3960 [3598 / 3960 / 4327 (IQR 463)] | 23.3 [6.0 / 23.3 / 25.4 (IQR 9.1)] | 4.0 | 0.0 |
| online-dungeon-leave-high | 7/7 | 3.0 (3-3, IQR 0.0) | 351 (7/7) [341 / 351 / 360 (IQR 9)] | 511 [480 / 511 / 545 (IQR 32)] | - | 207.8 [121.4 / 207.8 / 213.4 (IQR 7.8)] | 4.0 | 0.0 |
| online-dungeon-leave-look-high | 7/7 | 3.0 (3-6, IQR 0.0) | 356 (7/7) [343 / 356 / 2651 (IQR 10)] | 515 [510 / 515 / 2778 (IQR 13)] | - | 207.2 [121.3 / 207.2 / 216.3 (IQR 10.4)] | 4.0 | 0.0 |
| online-login-low | 7/7 | 8.0 (6-11, IQR 1.0) | 3747 (7/7) [2210 / 3747 / 9901 (IQR 1970)] | 18861 [16709 / 18861 / 24482 (IQR 1777)] | 14688 [14418 / 14688 / 15871 (IQR 568)] | 82.7 [61.5 / 82.7 / 225.3 (IQR 155.6)] | - | 2.0 |
| online-login-look-low | 7/7 | 8.0 (4-13, IQR 2.5) | 5158 (7/7) [936 / 5158 / 12151 (IQR 6044)] | 19674 [16669 / 19674 / 26864 (IQR 6278)] | 14713 [14516 / 14713 / 15734 (IQR 586)] | 66.4 [55.5 / 66.4 / 226.1 (IQR 91.2)] | - | 2.0 |
| online-teleport-low | 7/7 | 1.0 (0-3, IQR 1.5) | 2055 (7/7) [0 / 2055 / 2868 (IQR 1482)] | 4894 [2818 / 4894 / 5733 (IQR 1471)] | 2818 [2717 / 2818 / 3234 (IQR 220)] | 28.1 [8.8 / 28.1 / 47.6 (IQR 17.8)] | 7.0 | 0.0 |
| online-teleport-look-low | 7/7 | 1.0 (1-5, IQR 2.5) | 2363 (7/7) [1600 / 2363 / 9780 (IQR 4476)] | 6092 [4235 / 6092 / 12447 (IQR 4428)] | 2711 [2635 / 2711 / 4048 (IQR 234)] | 15.0 [12.1 / 15.0 / 30.3 (IQR 16.1)] | 8.0 | 1.0 |
| online-delve-enter-low | 7/7 | 1.0 (1-2, IQR 0.5) | 1502 (7/7) [1441 / 1502 / 8542 (IQR 68)] | 1595 [1504 / 1595 / 8637 (IQR 84)] | - | 16.0 [4.0 / 16.0 / 24.9 (IQR 9.7)] | 1.0 | 0.0 |
| online-delve-enter-look-low | 7/7 | 1.0 (1-1, IQR 0.0) | 1532 (7/7) [1336 / 1532 / 1808 (IQR 137)] | 1625 [1428 / 1625 / 1902 (IQR 161)] | - | 22.1 [3.3 / 22.1 / 43.8 (IQR 1.7)] | 1.0 | 0.0 |
| online-delve-leave-low | 7/7 | 0.0 (0-0, IQR 0.0) | 0 (7/7) [0 / 0 / 0 (IQR 0)] | 70 [47 / 70 / 105 (IQR 20)] | - | 34.5 [20.2 / 34.5 / 46.9 (IQR 14.6)] | 0.0 | 0.0 |
| online-delve-leave-look-low | 7/7 | 0.0 (0-2, IQR 0.5) | 0 (7/7) [0 / 0 / 3560 (IQR 1726)] | 98 [73 / 98 / 3647 (IQR 1747)] | - | 38.3 [19.3 / 38.3 / 47.7 (IQR 16.1)] | 0.0 | 1.0 |
| online-dungeon-enter-low | 7/7 | 0.0 (0-0, IQR 0.0) | 0 (7/7) [0 / 0 / 0 (IQR 0)] | 3982 [2888 / 3982 / 4472 (IQR 777)] | 3982 [2888 / 3982 / 4472 (IQR 777)] | 6.7 [5.3 / 6.7 / 23.3 (IQR 16.8)] | 3.0 | 0.0 |
| online-dungeon-enter-look-low | 7/7 | 0.0 (0-0, IQR 0.0) | 0 (7/7) [0 / 0 / 0 (IQR 0)] | 3467 [2914 / 3467 / 3629 (IQR 330)] | 3467 [2914 / 3467 / 3629 (IQR 330)] | 5.4 [4.8 / 5.4 / 23.2 (IQR 16.5)] | 3.0 | 0.0 |
| online-dungeon-leave-low | 7/7 | 0.0 (0-1, IQR 0.0) | 0 (7/7) [0 / 0 / 571 (IQR 0)] | 127 [113 / 127 / 678 (IQR 13)] | - | 25.3 [4.1 / 25.3 / 72.7 (IQR 48.8)] | 1.0 | 0.0 |
| online-dungeon-leave-look-low | 7/7 | 0.0 (0-0, IQR 0.0) | 0 (7/7) [0 / 0 / 0 (IQR 0)] | 130 [91 / 130 / 145 (IQR 14)] | - | 17.8 [4.2 / 17.8 / 70.0 (IQR 7.4)] | 1.0 | 0.0 |
| online-login-high-cold | 7/7 | 19.0 (13-36, IQR 4.0) | unsettled (1/7) [10143 / 10143 / 10143 (IQR 0)] | unsettled | 35091 [34866 / 35091 / 35440 (IQR 60)] | 756.2 [721.1 / 756.2 / 782.9 (IQR 40.9)] | - | 2.0 |
| online-teleport-high-cold | 7/7 | 3.0 (1-5, IQR 1.5) | 9278 (7/7) [105 / 9278 / 9899 (IQR 8695)] | 23849 [14241 / 23849 / 24597 (IQR 8777)] | 14163 [13794 / 14163 / 15061 (IQR 895)] | 108.7 [57.0 / 108.7 / 129.6 (IQR 30.9)] | 13.0 | 0.0 |
| online-delve-enter-high-cold | 7/7 | 3.0 (2-3, IQR 1.0) | 2967 (7/7) [2636 / 2967 / 3339 (IQR 228)] | 3093 [2740 / 3093 / 3549 (IQR 237)] | - | 32.5 [20.7 / 32.5 / 56.9 (IQR 14.6)] | 4.0 | 0.0 |
| online-delve-leave-high-cold | 7/7 | 5.0 (3-7, IQR 0.5) | 1392 (7/7) [365 / 1392 / 4581 (IQR 1457)] | 1543 [538 / 1543 / 4761 (IQR 1456)] | - | 218.8 [201.0 / 218.8 / 248.1 (IQR 15.2)] | 6.0 | 0.0 |
| online-dungeon-enter-high-cold | 6/7 | 0.0 (0-0, IQR 0.0) | 0 (6/6) [0 / 0 / 0 (IQR 0)] | 6384 [6274 / 6384 / 6685 (IQR 80)] | 6384 [6274 / 6384 / 6685 (IQR 80)] | 6.8 [6.3 / 6.8 / 25.6 (IQR 12.4)] | 3.0 | 0.0 |
| online-dungeon-leave-high-cold | 7/7 | 4.0 (3-5, IQR 2.0) | 1528 (7/7) [387 / 1528 / 3282 (IQR 1284)] | 1728 [570 / 1728 / 3455 (IQR 1270)] | - | 218.7 [203.7 / 218.7 / 224.9 (IQR 10.4)] | 5.0 | 0.0 |

Cell ids read `online-<path>[-look]-<tier>[-cold]`. Counts are frames over 50 ms in `(0, 10 s]`
after the observed anchor, unless the column says `transfer`. `live-program` is the median count of
`live-program` GPU-prep events in the observed window (a lower bound if the 160-event ring
dropped some; each cell's JSON flags that).

## How to read it

- **The three worst cells** by the primary statistic, the targets for Phases 4 to 6:
  1. `online-login-look-high`: median 36 frames over 50 ms (26 to 43), and it never settled (0 of
     7). Looking around right after login keeps hitching through the whole window.
  2. `online-login-high`: median 28 (18 to 35), settle 5.6 s (7 of 7), cover-to-settled 31.3 s;
     the reveal frame itself is 311 ms.
  3. `online-login-high-cold`: median 19 (13 to 36), settled in 1 of 7, curtain up 35 s, reveal
     frame 756 ms.
- **Next after those:** `online-teleport-look-high` (settle 6955 ms, 6 of 7, wide spread) and
  `online-teleport-high-cold` (settle median 9278 ms; the runs are bimodal, from 105 ms to 9899 ms).
- **Every delve or dungeon LEAVE at High has one long arrival frame (about 210 ms)** and 3 to 4
  frames over 50 ms, though it raises no curtain. Enter paths have about 1 hitch. At Low the leave
  hitches shrink to about 25 to 35 ms and the counts to 0.
- **Teleport** shows few hitches after the reveal (median 3 at High, 1 at Low) but 13 over 50 ms
  in the transfer-anchored window at High: the rest is the 12 s curtain itself. The post-reveal
  hitch is not where its pain is; the 12 s wait is.
- **Low tier is much calmer at every path** (login median 8 against 28; teleport 1 against 3; the
  leave and dungeon-enter paths 0). A Phase 4 to 6 win should be quoted per tier.
- **Warm against cold:** warm login curtain is 25.5 s against 35.1 s cold. Warm is the primary
  cell; cold is the first-visit view.

## Caveats and validity

- **Settle medians are fragile where the spread is wide.** The teleport settle IQR is 6165 ms
  (High) because runs are either settled almost immediately or hitch late. Judge those cells by the
  hitch counts and the guards, and quote the spread with any settle number.
- **Censoring:** a run whose last hitch lands in the final 3000 ms of the series is unsettled. All
  unsettled runs are valid and ranked at +infinity; read `settled/N`.
- **One invalid run:** `online-dungeon-enter-high-cold` has 6 of 7 valid (run 3 threw an error and
  is kept as an error run). Every other cell is 7 of 7.
- **Delve and dungeon-leave anchor on a position jump**, so their window starts a few hundred ms
  after the command; their `transfer` window also contains that offset.
- **Offline login** is not a baseline cell (dev server only). The Phase 1 dev-smoke numbers are in
  `docs/load-screen-settle/progress.md`.
- **Loopback server with a throwaway database;** the server cost is local, not production network
  latency. Per-run busy ms, the sampler cost, `__loadProfile` and the hitch list are in the JSON.
- **Machine noise:** another application on this box can move a cell. Re-run a cell, never mix
  builds or commits, and re-capture the whole baseline if the machine, browser or driver changes.

## Reproduce

```
npm run build:bundle
npx vite preview --port 5181 --strictPort
ALLOW_DEV_COMMANDS=1 npm run server            # local only, loopback
GAME_URL=http://localhost:5181 SERVER_URL=http://localhost:8787 \
  node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --mode online \
  --tiers high,low --runs 7 --warmup 1 --profile warm --intro seen
GAME_URL=http://localhost:5181 SERVER_URL=http://localhost:8787 \
  node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --mode online --runs 7 \
  --warmup 1 --profile cold --intro seen --cells "login@high:online,teleport@high:online"
node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --table
```

A re-run skips every cell whose JSON exists (delete a file to recapture it). To judge a change,
capture the same cells at the new commit into a different directory and compare against this one
with the frozen statistic above.
