// Readiness-driven admission of detailed scenery after world entry.
//
// Vista tiers already have a coarse far-terrain stand-in. The first live frame
// therefore does not need to admit every detailed subsystem out to 700 yards.
// This policy opens a small useful near field first, then expands one ring only
// when shader debt is settled, terrain exists through that ring, and several
// consecutive frame intervals show headroom. It is deliberately not a timer:
// a slow machine may hold a ring as long as needed without dumping the rest of
// the debt into one frame.
//
// COVERED frames (a settle curtain is up, `arrivalSettleActive()`) walk the
// ladder on evidence alone: compile and terrain still gate every ring, but the
// frame-headroom rule and the overload shed do not apply, because there is no
// live frame to protect and a curtain frame's time is the GPU admission's cover
// ceiling by design (about 70 ms), which the headroom rule would read as load
// forever. The stable count drops to ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES:
// the eight-frame rule exists to observe live headroom, which a covered frame
// cannot show; the one confirming frame only guards a single-frame terrain
// reading. After the cover drops the live rules apply unchanged, except that
// the overload shed is waived for ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS of fed
// frame time (`shedExempt`, the adapter's reveal grace), so the reveal's own
// transient frames (the curtain fade, the HUD's first layout) cannot undo a
// ring the curtain opened; a box that is genuinely slow past the grace still
// sheds as before.

export const ENTRY_DETAIL_HORIZON_STEPS = [240, 360, 520, 700] as const;
export const ENTRY_DETAIL_HORIZON_STABLE_FRAMES = 8;
export const ENTRY_DETAIL_HORIZON_HEADROOM_MS = 20;
export const ENTRY_DETAIL_HORIZON_FAR_HEADROOM_MS = 12.5;
export const ENTRY_DETAIL_HORIZON_SHED_MS = 18.5;
export const ENTRY_DETAIL_HORIZON_SHED_FRAMES = 12;
export const ENTRY_DETAIL_HORIZON_MIN_SHED_STEP = 1;
/** Consecutive healthy COVERED frames that open the next ring. */
export const ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES = 2;
/** Fed frame time after a cover drops during which the overload shed is waived.
 *  Mirrors render_budget.ts REVEAL_GRACE_S (pinned equal by the core test). */
export const ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS = 2000;

export interface EntryDetailHorizonState {
  cap: number;
  step: number;
  stableFrames: number;
  complete: boolean;
}

export interface EntryDetailHorizonInput {
  targetFar: number;
  compileReady: boolean;
  terrainReadyFar: number;
  frameMs: number;
  /** The renderer governor identified display pacing rather than render load. */
  externallyPaced?: boolean;
  /** A settle curtain is up: no frame rule, no shed, the covered stable count. */
  covered?: boolean;
  /** The overload shed is waived this frame (the post-cover reveal grace). */
  shedExempt?: boolean;
}

const targetAt = (step: number, targetFar: number): number =>
  Math.min(
    targetFar,
    ENTRY_DETAIL_HORIZON_STEPS[Math.min(step, ENTRY_DETAIL_HORIZON_STEPS.length - 1)],
  );

export function entryDetailHorizonHeadroomMs(step: number): number {
  return step >= ENTRY_DETAIL_HORIZON_MIN_SHED_STEP
    ? ENTRY_DETAIL_HORIZON_FAR_HEADROOM_MS
    : ENTRY_DETAIL_HORIZON_HEADROOM_MS;
}

export function createEntryDetailHorizonState(targetFar: number): EntryDetailHorizonState {
  const cap = Math.max(0, targetAt(0, targetFar));
  return { cap, step: 0, stableFrames: 0, complete: cap >= targetFar };
}

export function advanceEntryDetailHorizon(
  state: EntryDetailHorizonState,
  input: EntryDetailHorizonInput,
): EntryDetailHorizonState {
  const canShed =
    state.step > ENTRY_DETAIL_HORIZON_MIN_SHED_STEP &&
    targetAt(ENTRY_DETAIL_HORIZON_MIN_SHED_STEP, input.targetFar) < state.cap;
  const overloaded =
    canShed &&
    !input.covered &&
    !input.shedExempt &&
    !input.externallyPaced &&
    Number.isFinite(input.frameMs) &&
    input.frameMs > ENTRY_DETAIL_HORIZON_SHED_MS;
  if (overloaded) {
    const overloadFrames = (state.stableFrames < 0 ? -state.stableFrames : 0) + 1;
    if (overloadFrames >= ENTRY_DETAIL_HORIZON_SHED_FRAMES) {
      const prevStep = Math.max(ENTRY_DETAIL_HORIZON_MIN_SHED_STEP, state.step - 1);
      const prevCap = targetAt(prevStep, input.targetFar);
      return {
        cap: prevCap,
        step: prevStep,
        stableFrames: 0,
        complete: prevCap >= input.targetFar,
      };
    }
    return {
      ...state,
      cap: Math.min(state.cap, input.targetFar),
      stableFrames: -overloadFrames,
    };
  }
  if (state.complete || state.cap >= input.targetFar) {
    const decayedOverload = state.stableFrames < 0 ? state.stableFrames + 1 : 0;
    return { ...state, cap: input.targetFar, stableFrames: decayedOverload, complete: true };
  }
  const nextStep = Math.min(state.step + 1, ENTRY_DETAIL_HORIZON_STEPS.length - 1);
  const nextCap = targetAt(nextStep, input.targetFar);
  const headroomMs = entryDetailHorizonHeadroomMs(state.step);
  const healthy =
    input.compileReady &&
    input.terrainReadyFar >= nextCap &&
    (input.covered === true ||
      (Number.isFinite(input.frameMs) && (input.externallyPaced || input.frameMs <= headroomMs)));
  const stableFrames = healthy
    ? Math.max(0, state.stableFrames) + 1
    : state.stableFrames < 0
      ? state.stableFrames + 1
      : 0;
  const neededFrames = input.covered
    ? ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES
    : ENTRY_DETAIL_HORIZON_STABLE_FRAMES;
  if (stableFrames < neededFrames) {
    return { ...state, stableFrames };
  }
  return {
    cap: nextCap,
    step: nextStep,
    stableFrames: 0,
    complete: nextCap >= input.targetFar,
  };
}

/**
 * Ring openings left before the horizon completes at `targetFar` (0 once
 * complete). Constant work: one pass over the fixed four-step ladder, counting
 * each distinct clamped cap still beyond the open one.
 */
export function entryDetailHorizonRemainingSteps(
  state: EntryDetailHorizonState,
  targetFar: number,
): number {
  if (state.complete) return 0;
  let remaining = 0;
  let previous = state.cap;
  for (let step = state.step + 1; step < ENTRY_DETAIL_HORIZON_STEPS.length; step++) {
    const cap = targetAt(step, targetFar);
    if (cap > previous) {
      remaining++;
      previous = cap;
    }
  }
  return remaining;
}

/**
 * The cull far the reveal-gated scenery (props, towns, foliage) consults while
 * the entry horizon is still expanding: the horizon's cap wins over a wider
 * cull far. Before the far-terrain stand-in is complete the renderer culls at
 * scene fog instead of the horizon, and one such frame under the entry cover
 * requested every scenery key out to that fog (measured: 81 keys, 46 of them
 * beyond the 240 yd first ring, the two mainland towns included), clogging the
 * reveal lane the spawn's own decor waits in and starting their watchdogs
 * while the horizon then hid them. Terrain keeps the wide far: the stand-in
 * question is its own, and nothing it draws rides the reveal lane. The bound
 * is on REAL-GEOMETRY keys: foliage sprite rows cull against the atmospheric
 * far (foliage.ts `spriteFar`), which this cap does not shrink, so an impostor
 * bucket beyond the ring still consults its gate.
 */
export function entrySceneryCullFar(cullFar: number, state: EntryDetailHorizonState): number {
  return state.complete ? cullFar : Math.min(cullFar, state.cap);
}
