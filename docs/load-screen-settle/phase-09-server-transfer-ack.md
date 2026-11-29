# Phase 9: Server ack, wire, ClientWorld, client ack

Slice: online, the authoritative server runs the Phase 8 state. The client tells the server
it is ready when the instance curtain lifts, the server cap protects against a client that
never does, and ClientWorld mirrors the state so the client knows it is pending.

Deliverables:
1. A server command handler for `transferReady` in the existing WS command dispatch
   (`server/game.ts` dispatch, or its extracted per-domain command module; never grow the
   monolith).
   - Validated: own player, currently pending, rate-limited by the existing per-session
     command limiter.
   - It forwards to the sim command, so the sim, not the handler, decides.
   - Malformed or unexpected acks are ignored silently, with a counter for moderation
     telemetry if a pattern for that exists.
   - The cap runs in the sim tick (Phase 8). The server adds no wall-clock timer. The
     server-side per-tick cost is bounded by the number of pending players only.
2. Wire and mirror:
   - The pending flag (and the remaining ticks, if the HUD needs them) is on the SELF wire
     path only (`selfWireJson` or equivalent), delta-guarded. Other players do not need it,
     because untargetability already flows through the existing entity state, or add the
     minimal bit with a bandwidth check.
   - `ClientWorld` mirrors it and implements the Phase 8 facet member, if one was added.
   - Update `tests/snapshots.test.ts` and `tests/bandwidth.test.ts`, plus the parity pin.
3. Client ack: when the Phase 7 instance curtain lifts (settled or capped), the client sends
   `transferReady` once per transfer. It is idempotent, and on reconnect a pending player
   re-acks after its own settle. Until the server clears pending, input movement stays
   suspended client-side, to avoid rubber-banding.
4. Tests:
   - the server handler (valid ack, wrong player, not pending, flood);
   - an integration test: transfer, then the curtain, then the ack, then active;
   - a never-ack client is released at the cap;
   - disconnect while pending.

### Starter Prompt
```
This is Phase 9 of the Load-screen settle feature: Server ack + wire + client ack.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: the authoritative server runs transfer-pending online; the client acks when its
instance curtain lifts; ClientWorld mirrors the state; the server cap protects against
silent clients.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md (registry rows 7-8: the command name, facet member,
  cap), progress.md, phase-09-server-transfer-ack.md
- server/CLAUDE.md "Hot paths", the WS command dispatch (grep the command switch in
  server/game.ts or its extracted modules; excerpts only), the per-session rate limiter,
  selfWireJson / self snapshot building, server/http/CLAUDE.md (only if REST were needed;
  it should not be)
- src/net/CLAUDE.md, src/net/online.ts command send + snapshot apply (grep), ClientWorld
  applyWire, src/world_api/CLAUDE.md, tests/world_api_parity.test.ts,
  tests/snapshots.test.ts, tests/bandwidth.test.ts, existing server command tests
- the Phase 7 instance curtain lift point (load_settle / arrival wiring)
Returns: the dispatch insertion point, the limiter API, the self-wire field pattern, the
ClientWorld mirror pattern, and the curtain lift hook.

STEP 2 - EXECUTE (named split, ONLY the summary to each):
Agent A (server): the command handler + limiter + tests (valid, wrong player, not
  pending, flood, never-ack cap, disconnect).
Agent B (net + client): the self wire field + ClientWorld mirror + facet implementation +
  the client ack on curtain lift + reconnect re-ack + the movement-suspend rule + the
  snapshot/bandwidth/parity tests.
Then you: one online end-to-end run against a local server (Litany enter: curtain, then
  ack, then active) and the bench.

INVARIANTS THIS PHASE MUST KEEP:
- SERVER AUTHORITY: the client never decides; the ack only ends pending early; own
  player only; the cap is enforced in the sim tick.
- SECURITY: the new command is validated and rate-limited; no information leak about
  other players' pending state beyond what targeting already shows.
- Hot path: bounded per-tick cost; serialize-once / delta-guarded self field.
- Seam: render/ui consume through IWorld only; the monolith ratchet (server/game.ts,
  online.ts).
- i18n: any server-sent player text uses a stable key + a matcher in
  src/ui/server_i18n.ts in the SAME change.
- Never ALLOW_DEV_COMMANDS=1 outside the local test server.

Out of scope: telemetry (Phase 10), tuning (Phase 11).

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md "Server / wire" + "Headless / RL" rows, world_api_parity, tsc, ci:changed;
  the online E2E run; the bench for the online Litany enter/leave.
- Reviewers: privacy-security-review, cross-platform-sync, server-hot-path-reviewer.
  COVERAGE prompts.

STEP 4 - COMMITS:
- feat(server): accept the arrival ready ack for instance transfers
- feat(net): mirror transfer-pending and ack it when the loading screen lifts
- test(server): pin the arrival ack validation, limits and cap release

STEP 5 - ACCEPTANCE:
- [ ] the handler is validated, rate-limited and tested, including the abuse cases
- [ ] the self wire field is delta-guarded, with bandwidth pinned
- [ ] the client acks once per transfer; reconnect re-acks; a never-ack is released at the cap
- [ ] online Litany E2E: no mob aggro during the curtain; active after the ack

STEP 6: progress.md; state.md registry row 9.
STEP 7: standard final response.

STOPPING RULES: stop if the state cannot reach ClientWorld without a broadcast field
visible to other players, or if the command dispatch requires growing server/game.ts
past its ceiling with no extraction path.
```

### QA Starter Prompt
```
This is Phase 9 (QA) of the Load-screen settle feature: Server ack + wire + client.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: adversarially audit the online transfer ack for authority, abuse, parity and wire
cost.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-09 (the promise) and the
  Phase 9 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Security (privacy-security-review): forged acks, acks for others, ack floods, replay
  after leave, a modified client that never acks (it stays attackable and inert, and the cap
  ends it, so withholding the ack buys nothing; verify), a reconnect loop.
- Parity (cross-platform-sync): offline Sim vs server vs headless; facet implemented in
  both worlds; matchers.
- Hot path (server-hot-path-reviewer): per-tick cost, self-wire serialization, bandwidth.
- Test coverage + dead code.
- Plus qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 10.
```
