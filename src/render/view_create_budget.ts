// The renderer's live feed of the view-create budget: the one place that reads
// the tier, the chosen cadence and the arrival cover for it, and the caller-
// owned input and backoff state the pure core (view_create_budget_core.ts)
// decides on. Lifted out of renderer.ts under the monolith ratchet; the
// renderer keeps a one-line delegate.
import { arrivalSettleActive } from './arrival_cover';
import { frameLoadMs } from './chosen_cadence';
import { GFX } from './gfx';
import {
  runtimeViewCreateBudget,
  type ViewCreateBudgetInput,
  type ViewCreateBudgetState,
  viewCreateDeadlineMs,
} from './view_create_budget_core';

export interface LiveViewCreateBudget {
  /** How many optional entity views this frame may create. Allocation-free. */
  next(lowGfx: boolean, entryElapsedMs: number, dt: number, frameMsEma: number): number;
  /** The wall-clock deadline for the builds `next` just counted, judged by the
   *  cover state `next` read: Infinity live, `nowMs` plus the covered slice
   *  behind a settle curtain. Call it after `next` in the same frame. */
  deadlineMs(nowMs: number): number;
}

export function createLiveViewCreateBudget(): LiveViewCreateBudget {
  const state: ViewCreateBudgetState = { backoffSeconds: 0 };
  const input: ViewCreateBudgetInput = {
    lowGfx: false,
    constrainedMemory: false,
    entryElapsedMs: 0,
    dt: 0,
    frameMsEma: 0,
    dropFrameMs: 0,
    covered: false,
  };
  return {
    next(lowGfx, entryElapsedMs, dt, frameMsEma) {
      input.lowGfx = lowGfx;
      input.constrainedMemory = GFX.constrainedMemory;
      input.entryElapsedMs = entryElapsedMs;
      input.dt = dt;
      input.frameLoadMs = frameLoadMs(dt * 1000);
      input.frameMsEma = frameMsEma;
      input.dropFrameMs = GFX.budget.dropFrameMs;
      // Behind a settle curtain the hitch rule is off: no player to stutter for.
      input.covered = arrivalSettleActive();
      return runtimeViewCreateBudget(input, state);
    },
    deadlineMs(nowMs) {
      return viewCreateDeadlineMs(input.covered === true, nowMs);
    },
  };
}
