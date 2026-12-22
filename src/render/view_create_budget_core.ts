import { constrainedEntryViewCreateBudget } from './prewarm_policy';

export const VIEW_CREATE_BUDGET_LOW = 2;
export const VIEW_CREATE_BUDGET_HIGH = 8;
export const VIEW_CREATE_SLOW_FRAME_MS = 33;
export const VIEW_CREATE_HITCH_FRAME_MS = 50;
export const VIEW_CREATE_BACKOFF_SECONDS = 0.75;
/** The per-frame view count under a SETTLE curtain, on every preset: well above
 *  any crowd inside the create range, so the count never decides how fast the
 *  warm set builds. The covered frame's TIME slice below is the real bound.
 *  A constrained-memory device keeps its live count instead: the entry is its
 *  memory peak, and a burst of builds stacks their clone and upload transients
 *  on it. Which views exist is the same either way; only the pace differs. */
export const VIEW_CREATE_BUDGET_COVERED = 256;
/** Wall-clock ms a covered frame may spend building entity views. Behind the
 *  curtain a frame carries this slice AND the GPU admission's own pacing
 *  (gpu_prep_budget_core.ts SETTLE_COVER_FRAME_CEILING_MS, 70 ms) AND the grass
 *  and placed-asset slices (streaming_cover_core.ts), which together share half
 *  that ceiling, so the curtain keeps painting. The check runs before each
 *  build, so a covered frame overruns by at most one build (a composed look
 *  builds whole under a cover, decals included). */
export const VIEW_CREATE_COVERED_SLICE_MS = 20;

export interface ViewCreateBudgetInput {
  lowGfx: boolean;
  constrainedMemory: boolean;
  /** Wall-clock ms since the runtime entry (the constrained-memory ramp). */
  entryElapsedMs: number;
  /** The frame's delta in seconds. */
  dt: number;
  /** The delta as a load reading in ms (chosen_cadence.ts frameLoadMs), when the
   *  client paces its own frames; absent, the delta itself is the reading. */
  frameLoadMs?: number;
  /** The governor's smoothed frame ms. */
  frameMsEma: number;
  /** The tier's drop-frame threshold (GFX.budget.dropFrameMs). */
  dropFrameMs: number;
  /** A SETTLE curtain covers the world (arrival_cover.ts arrivalSettleActive):
   *  there is no player to stutter for, so the hitch backoff and the slow-frame
   *  halving do not apply, and the count is VIEW_CREATE_BUDGET_COVERED (the
   *  frame's time slice, viewCreateDeadlineMs, bounds it instead). On a
   *  constrained-memory device the live count and the entry ramp still apply:
   *  they guard the process's memory ceiling during the entry spike, not the
   *  frame. */
  covered?: boolean;
}

/** Caller-owned so the per-frame call allocates nothing. */
export interface ViewCreateBudgetState {
  backoffSeconds: number;
}

/** How many optional entity views this frame may create: the tier's base
 *  count, throttled by the constrained-memory entry ramp, halved on a slow
 *  frame or under governor pressure, and held at one view per frame for a
 *  backoff window after a hitch frame. Under a settle curtain the count is the
 *  covered one (the tier's own where memory is constrained), only the ramp
 *  throttles it, and the backoff is cleared so a
 *  covered hitch never throttles the first live frames. */
export function runtimeViewCreateBudget(
  input: ViewCreateBudgetInput,
  state: ViewCreateBudgetState,
): number {
  const covered = input.covered === true;
  const tierBase = input.lowGfx ? VIEW_CREATE_BUDGET_LOW : VIEW_CREATE_BUDGET_HIGH;
  const base = constrainedEntryViewCreateBudget(
    input.constrainedMemory,
    input.entryElapsedMs,
    covered && !input.constrainedMemory ? VIEW_CREATE_BUDGET_COVERED : tierBase,
  );
  if (base === 0) return 0;
  if (covered) {
    state.backoffSeconds = 0;
    return base;
  }
  const dt = input.dt;
  if (!Number.isFinite(dt) || dt <= 0) return base;
  const frameMs = Math.min(250, input.frameLoadMs ?? dt * 1000);
  if (frameMs >= VIEW_CREATE_HITCH_FRAME_MS) state.backoffSeconds = VIEW_CREATE_BACKOFF_SECONDS;
  if (state.backoffSeconds > 0) {
    state.backoffSeconds = Math.max(0, state.backoffSeconds - dt);
    return 1;
  }
  if (frameMs >= VIEW_CREATE_SLOW_FRAME_MS || input.frameMsEma >= input.dropFrameMs) {
    return Math.max(1, Math.ceil(base / 2));
  }
  return base;
}

/** The wall-clock deadline (performance.now() ms) for this frame's entity view
 *  builds: none live (the count above is the whole live rule, unchanged), and
 *  `nowMs` plus VIEW_CREATE_COVERED_SLICE_MS under a settle curtain, where the
 *  count is no longer the bound. */
export function viewCreateDeadlineMs(covered: boolean, nowMs: number): number {
  return covered ? nowMs + VIEW_CREATE_COVERED_SLICE_MS : Number.POSITIVE_INFINITY;
}
