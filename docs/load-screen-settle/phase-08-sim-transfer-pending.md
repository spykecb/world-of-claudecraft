# Phase 8: Sim transfer-pending state (the WoW worldport-ack model)

Slice: the sim gains a deterministic, bounded "transfer pending" state for a player who has
just been moved by an instance transfer (delve enter or leave, static dungeon enter or
leave). While pending, the player is inactive at the destination. The state ends on a ready
ack command, on the cap, or when the player leaves or disconnects. All three hosts run the
same code; the headless env acks on the same tick, so RL behavior is unchanged.

Deliverables:
1. `src/sim/transfer_pending.ts`, a SimContext module (see `src/sim/CLAUDE.md`), with its
   backing state on `Sim` as a live `ctx` view, never a method cluster on `sim.ts`:
   - Start: only inside the existing instance transfer paths (`src/sim/delves/runs.ts`
     enter/leave, and the dungeon enter/leave). The time never stacks: a new transfer while
     pending restarts the cap.
   - While pending (AMENDED by the user, 2026-11-29: WoW LOGIN logic, see state.md decision 1):
     - the player stays in the world, visible, targetable and attackable by players and mobs
       (mob AI treats them as any other player: aggro, threat, damage, death);
     - they cannot move, cast, use items, loot, interact, or start trades or duels.
   - End:
     - the ready ack command (own player only);
     - the cap (20 s = 400 ticks, locked in state.md);
     - leaving the instance;
     - disconnect / despawn;
     - death is impossible while pending; assert it in a test.
   - It is a gameplay-neutral shield only at a fresh arrival. Check that it cannot escape
     combat: resolve the state.md OPEN item on whether instance entry already requires being
     out of combat, and if it does not, keep the existing threat and leash behavior on the
     old map unchanged.
2. A command shape for the ack, `transferReady` (wire handling comes in Phase 9), plus the
   offline host wiring: offline, the client sends it when the curtain lifts (Phase 7
   curtain), through the normal command path. Headless (`headless/env_server.ts`): auto-ack
   on the same tick, so `tests/env_protocol.test.ts` observations stay identical.
3. Tests:
   - a determinism assertion (the same seed and commands give the same state hash with and
     without a transfer, where the ack arrives on a fixed tick);
   - the rng draw order is unchanged for never-pending players;
   - every inert rule;
   - every end condition;
   - the cap;
   - no stacking;
   - no immunity exploit (pending players cannot act, stay attackable, and cannot be a
     combat escape: a pending player in combat stays in combat).
   Run `tests/architecture.test.ts`.
   - If the HUD or input needs to know (for example to keep movement suspended, or to show
     "Entering..."), add ONE member to the matching `src/world_api/<domain>.ts` facet,
     implement it in BOTH `Sim` and `ClientWorld` (the ClientWorld side is wired in Phase 9),
     and update `tests/world_api_parity.test.ts`.

### Starter Prompt
```
This is Phase 8 of the Load-screen settle feature: Sim transfer-pending state.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: a deterministic, bounded, exploit-proof transfer-pending state for instance
transfers, the same in all three hosts, auto-acked in the RL env.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan.

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md (locked cap, OPEN combat-escape item), progress.md,
  phase-08-sim-transfer-pending.md, brainstorm.md "Research: how WoW handles it"
- src/sim/CLAUDE.md (SimContext recipe), src/sim/sim_context.ts, src/sim/delves/runs.ts
  (enter/leave), the dungeon enter/leave path (grep enterDungeon/leaveDungeon), targeting
  and mob aggro acquisition (grep the threat/aggro modules), the command dispatch for
  player actions (where move/cast/use/loot/interact are validated), headless/env_server.ts
  command flow, an existing small SimContext module as the template
- tests/architecture.test.ts, tests/env_protocol.test.ts, an existing determinism test
  as the pattern, tests/world_api_parity.test.ts
Optional web-research agent: confirm the emulator worldport-ack behavior
(HandleMoveWorldportAck adds the player to the map after the client ack). Mark it OPEN
if unverifiable; it does not change the design.
Returns: the transfer call sites, every action-validation choke point, the aggro
acquisition choke point, and the template module.

STEP 2 - EXECUTE: one implementation agent for the module + its choke-point hooks (they
are coupled), then a separate test agent with ONLY the summary + the module API, writing
the determinism, inert-rule, end-condition and exploit tests. If a facet member is needed,
the implementation agent adds it plus the Sim side and leaves a typed stub contract for
ClientWorld (Phase 9).

INVARIANTS THIS PHASE MUST KEEP:
- DETERMINISM: tick-counted only; no Date.now / performance.now / Math.random; rng draw
  order unchanged for never-pending players.
- SERVER AUTHORITY: the ack only ends the state early; it never starts or extends it;
  own player only.
- NO IMMUNITY EXPLOIT: a pending player is inert but never protected (visible, targetable,
  attackable: WoW login logic); the state cannot be self-started; bounded by the cap.
- Seam: a SimContext module, not a sim.ts method cluster; the monolith ratchet (sim.ts).
- i18n: any refusal text the sim emits ("You are still arriving") is a stable key or
  English plus a matcher rule in src/ui/sim_i18n.ts in the SAME change
  (implementation-plan.md section 4).

Out of scope: server command handling, wire, ClientWorld (Phase 9); any curtain change.

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md "Sim" + "Headless / RL" rows (architecture, the new tests, delve/dungeon sim
  tests, env_protocol, world_api_parity if touched, localization_fixes if text); tsc;
  ci:changed.
- Reviewers: architecture-reviewer, cross-platform-sync, privacy-security-review (a new
  client-triggerable state). COVERAGE prompts.

STEP 4 - COMMITS:
- feat(sim): hold an instance arrival inactive until the client is ready
- test(sim): pin transfer-pending determinism, limits and inert rules

STEP 5 - ACCEPTANCE:
- [ ] the module behind SimContext; starts only on instance transfers; every end
      condition works
- [ ] inert (no own actions) but visible, targetable and attackable (WoW login logic); no combat escape (OPEN item resolved)
- [ ] the determinism test is green; env_protocol unchanged with the auto-ack
- [ ] the facet member (if any) is in both worlds' contracts, with the parity pin updated

STEP 6: progress.md; state.md registry row 8 (the command name, facet member, cap).
STEP 7: standard final response.

STOPPING RULES: stop if determinism cannot be preserved, or if the inert rules cannot be
enforced at shared choke points without touching every ability.
```

### QA Starter Prompt
```
This is Phase 8 (QA) of the Load-screen settle feature: Sim transfer-pending.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: adversarially audit transfer-pending for determinism, exploits and parity.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-08 (the promise) and the
  Phase 8 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Exploit hunt: can a player self-start pending (re-entering, leaving and entering
  rapidly, a party member's transfer)? Act while pending through any command path
  (pets, auto-attack, queued casts, channeled spells started before the teleport, DoTs
  they applied)? Use it to drop combat or threat? Stay pending forever? Be damaged by
  already-ticking effects?
- Determinism: architecture-reviewer on the rng order and tick phase.
- Parity: cross-platform-sync on the three hosts; the headless auto-ack keeps RL
  observations identical.
- Test coverage (test-coverage-auditor) + dead code.
- Plus privacy-security-review, qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 9.
```
