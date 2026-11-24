# Phase 6: Warm radius, part 2: all headings + zone roster archetypes

Slice: frustum culling means anything behind the camera at spawn is never linked, uploaded
or first-drawn under the curtain. It then hitches on the first camera turn. This phase makes
the warm set heading-independent and warms what is likely to walk into view.

Deliverables:
1. An all-heading preparation pass under the settle cover. For every object in the Phase 5
   draw set, the program is linked, the textures and geometry are uploaded, and the first
   draw state is touched, regardless of camera heading.
   - Prefer the existing prewarm primitives (compile gates, `prewarmZoneAt` groups, the
     offscreen prewarm render) over a new render path. Two candidates:
     - (a) N offscreen prewarm renders at evenly spaced headings (N from the preset);
     - (b) one prewarm compile+upload walk over the draw-set roots, with culling bypassed.
   - Pick by measured cost, and record the choice and the numbers in state.md.
   - Each pass is a client of the GPU queue at a cover lane, never a free draw.
2. A spawn-zone roster prewarm: the mob and NPC archetypes of the zone the player arrives in
   (and the neighbor zones inside the zone ring) via `zone_prewarm_templates_core.ts`, plus
   the common combat VFX for the player's class kit if not already in the boot manifest.
   Also mounts and gear looks visible within the interest radius.
3. `worldSettle` gains an all-heading-done input. The look-around segment of the bench
   shows zero new `live-program` events, and no frame over 100 ms on desktop High.

### Starter Prompt
```
This is Phase 6 of the Load-screen settle feature: Warm radius, all headings + archetypes.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block for effort and fan-out; this prompt names no model.

Goal: make the warm set heading-independent and pre-warm the spawn zone's roster, so
the first camera turn and the first mobs walking in cause no link or upload hitch.

STEP 0 - PRE-FLIGHT: worktree D:/Users/bihta/src/woc-load-settle, clean status (ask if
not), phase-start commit, memory scan. Read .claude/skills/hunt-live-programs/SKILL.md
via the Explore agent (the render rule: prewarm twin or compile gate).

STEP 1 - LOAD CONTEXT (Explore agent):
- docs/load-screen-settle/state.md, progress.md, phase-06-warm-360-archetypes.md
- src/render/CLAUDE.md "GPU work: every new producer is a client of the scheduler",
  prewarm_policy.ts, zone_prewarm_groups.ts, zone_prewarm_templates_core.ts,
  zone_feature_builds.ts, compile_gate.ts + compile_gate_pieces.ts, the offscreen prewarm
  render used by prewarmInitialScene (grep), linked_program_readiness.ts, the
  live-program event source (gpu_prep_events.ts)
- the Phase 5 radius resolver + the worldSettle inputs
Returns: the existing all-heading or culling-bypass prewarm primitives (if any), the cost
per offscreen prewarm render, and how archetype templates are chosen today.

STEP 2 - EXECUTE:
Spike first (you or one agent): measure options (a) and (b) on desktop High at a dense
spawn (a town) with the bench; pick one; record it in state.md.
Then fan out:
Agent A: the all-heading pass behind the GPU queue + tests (every draw-set root visited;
  stops at the cap; no free draws).
Agent B: the roster archetype + class-kit VFX + visible mount/gear prewarm + tests.
Then you: the worldSettle input + the bench (look-around segment).

INVARIANTS: one scheduler; zero new live-program events; every new GPU producer has a
prewarm home or a gate; static preset only; the monolith ratchet; the curtain paint
ceiling.

Out of scope: delves and dungeons (Phase 7).

STEP 3 - VALIDATION + REVIEW DISPATCH:
- state.md "Render" row (including the browser prewarm-program suites), tsc,
  ci:changed, the bench (login + look-around + teleport + look-around).
- Optionally run the hunt-live-programs capture offline (`--offline`) to confirm zero
  live programs after the reveal.
- Reviewers: render-performance-reviewer (required). COVERAGE prompt.

STEP 4 - COMMITS:
- perf(render): prepare the draw set at every heading behind the curtain
- perf(render): warm the arrival zone's roster and class effects before reveal

STEP 5 - ACCEPTANCE:
- [ ] the chosen pass and its measured cost are recorded
- [ ] look-around: zero new live-program events; desktop High has no frame over 100 ms
- [ ] the roster prewarm covers the zone + neighbors; tested
- [ ] the curtain stays within the cap

STEP 6: progress.md; state.md registry row 6.
STEP 7: standard final response.

STOPPING RULES: stop if the all-heading pass costs more than about 2 s of curtain on
desktop High; report the numbers and ask before trimming.
```

### QA Starter Prompt
```
This is Phase 6 (QA) of the Load-screen settle feature: All headings + archetypes.

Harness: Claude Code. Follow the root CLAUDE.md "Working style by model capability"
block; this prompt names no model.

Goal: audit heading independence, scheduler compliance and the real live-program result.

STEP 0: worktree, clean status, memory scan.
STEP 1: an Explore agent summarizes state.md, progress.md, phase-06 (the promise) and the
  Phase 6 diff.
STEP 2 - AUDIT (parallel, COVERAGE):
- Correctness: every draw-set root is visited; no free GPU draw outside the queue; the
  pass is skipped cleanly when no cover is up; the roster choice is right for zone borders.
- Evidence: rerun the look-around bench and an offline hunt-live-programs pass; any
  live program after the reveal is BLOCKING unless it is documented as legitimately
  dynamic.
- Test coverage + dead code.
- Plus render-performance-reviewer, qa-checklist.
STEP 4 - FIX: BLOCKING + SHOULD-FIX, re-run, separate commits.
STEP 6: progress.md + state.md.
FINAL: verdict, counts, deferrals, handoff to Phase 7.
```
