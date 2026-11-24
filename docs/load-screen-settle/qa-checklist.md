# Load-screen settle: whole-feature QA checklist

Verified ONCE by the final QA phase (Phase 11 QA), across the whole branch diff against
`release/v0.46.0` (excluding the stacked combined-governor-deferred commits, which have their
own PRs).

## Outcome (the point of the feature)
- [ ] The post-load bench vs `docs/perf/post-load/baseline.md` shows, for every scenario
      (offline login, online login, same-map blocking teleport, Litany enter, Litany leave,
      static dungeon enter and leave, look-around): fewer frames over 50 ms and over 100 ms
      in the first 10 s, a lower max frame, an earlier time-to-settle after reveal, and
      uncapped FPS (vsync off) no worse. Results are recorded in
      `docs/perf/post-load/results.md`, with busy ms.
- [ ] Load time: the median curtain duration stays within the cap (10 s desktop, 15 s
      constrained), and the cap-hit rate in the bench is reported.
- [ ] Zero new `live-program` events during the look-around scenario.

## Three-host parity
- [ ] Offline Sim and online ClientWorld both take the same settle path (online login no
      longer waits 0; offline keeps its own bounds).
- [ ] Transfer-pending behaves identically in the offline Sim, on the server, and in the
      headless env (where it auto-acks). `cross-platform-sync` verdict recorded.
- [ ] `tests/world_api_parity.test.ts` is updated if any IWorld member was added.

## Determinism
- [ ] Transfer-pending is tick-counted with no wall clock; rng draw order is unchanged for
      players who are never pending; the determinism test is green;
      `tests/architecture.test.ts` is green.

## Server authority and abuse
- [ ] The client ack only ends pending early; the server cap is enforced; another player's
      state cannot be touched; a pending player cannot act, move, cast, loot or interact;
      repeated transfers do not stack; pending ends on leave and on disconnect.
      `privacy-security-review` verdict recorded.
- [ ] The per-tick cap sweep has a named bound (pending players only); the
      `server-hot-path-reviewer` verdict is recorded.

## i18n
- [ ] Every new loading label is a `t()` key in the English catalog; no overlay edits; M16
      fills done if any value is wordy; `tests/localization_fixes.test.ts` is green.

## Seams and hygiene
- [ ] No monolith grew (`tests/monolith_budget.test.ts`); ceilings lowered where extraction
      happened.
- [ ] One scheduler: no second queue or admission path; every new GPU producer has a prewarm
      home or a compile gate.
- [ ] New pure cores are registered (`RENDER_PURE_CORES` / `UI_PURE_CORES`) and tested.
- [ ] No dead code, unused imports or leftover TODOs; no generated file was hand-edited.

## Fairness and client
- [ ] Tier radii read the static preset, never the governor; nothing after the reveal hides
      actionable information.
- [ ] Phone loading screen: safe areas intact, labels fit (`node scripts/mobile_visual.mjs`).
- [ ] Before/after screenshots of the loading screen progress (desktop + mobile) under
      `docs/screenshots`, referenced from the PR body.

## Copy and gate
- [ ] No em dashes, en dashes or emojis anywhere in the diff.
- [ ] `node scripts/gate_select.mjs` is green; `npm run gate` is green if run.
- [ ] The PR follows `.github/PULL_REQUEST_TEMPLATE.md`, targets `release/v0.46.0`, and states
      the stacked dependency on #4772 / #4774 (or is rebased after they land).

## Deploy
- Not part of this packet. Verify only if a deploy happens (`DEPLOY.md`, `/api/status`).
