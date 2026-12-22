import { describe, expect, it } from 'vitest';
import { SETTLE_COVER_FRAME_CEILING_MS } from '../src/render/gpu_prep_budget_core';
import {
  runtimeViewCreateBudget,
  VIEW_CREATE_BACKOFF_SECONDS,
  VIEW_CREATE_BUDGET_COVERED,
  VIEW_CREATE_BUDGET_HIGH,
  VIEW_CREATE_BUDGET_LOW,
  VIEW_CREATE_COVERED_SLICE_MS,
  type ViewCreateBudgetInput,
  viewCreateDeadlineMs,
} from '../src/render/view_create_budget_core';

const input = (over: Partial<ViewCreateBudgetInput> = {}): ViewCreateBudgetInput => ({
  lowGfx: false,
  constrainedMemory: false,
  entryElapsedMs: 5000,
  dt: 1 / 60,
  frameMsEma: 16.7,
  dropFrameMs: 22,
  ...over,
});

describe('runtimeViewCreateBudget', () => {
  it('returns the tier base on a healthy frame', () => {
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input(), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(runtimeViewCreateBudget(input({ lowGfx: true }), state)).toBe(VIEW_CREATE_BUDGET_LOW);
    expect(state.backoffSeconds).toBe(0);
  });

  it('halves the base on a slow frame or under governor pressure, never below one', () => {
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt: 0.034 }), state)).toBe(4);
    expect(runtimeViewCreateBudget(input({ frameMsEma: 22 }), state)).toBe(4);
    expect(runtimeViewCreateBudget(input({ frameMsEma: 21.9 }), state)).toBe(8);
    expect(runtimeViewCreateBudget(input({ lowGfx: true, dt: 0.034 }), state)).toBe(1);
  });

  it('arms the backoff on a hitch frame and holds one view per frame until it drains', () => {
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt: 0.05 }), state)).toBe(1);
    expect(state.backoffSeconds).toBeCloseTo(VIEW_CREATE_BACKOFF_SECONDS - 0.05, 6);
    // Healthy 20 ms frames drain the window one view per frame, then the base returns.
    let held = 0;
    while (state.backoffSeconds > 0) {
      expect(runtimeViewCreateBudget(input({ dt: 0.02 }), state)).toBe(1);
      held++;
    }
    expect(held).toBe(35);
    expect(runtimeViewCreateBudget(input(), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
  });

  it('judges the load reading instead of the delta when the client paces its own frames', () => {
    // One held 30 fps interval, read three ways.
    const dt = 1 / 30;
    const held = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt, frameLoadMs: 16.7 }), held)).toBe(
      VIEW_CREATE_BUDGET_HIGH,
    );
    expect(held.backoffSeconds).toBe(0);

    const late = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt, frameLoadMs: 50 }), late)).toBe(1);
    expect(late.backoffSeconds).toBeCloseTo(VIEW_CREATE_BACKOFF_SECONDS - dt, 6);

    const raw = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt }), raw)).toBe(4);
    expect(raw.backoffSeconds).toBe(0);
    // The backoff still drains by the real delta, never by the load reading.
    const hitch = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt: 0.05, frameLoadMs: 16.7 }), hitch)).toBe(
      VIEW_CREATE_BUDGET_HIGH,
    );
    expect(hitch.backoffSeconds).toBe(0);
  });

  it('follows the constrained-memory entry ramp and ignores a non-finite dt', () => {
    const state = { backoffSeconds: 0 };
    expect(
      runtimeViewCreateBudget(input({ constrainedMemory: true, entryElapsedMs: 0 }), state),
    ).toBe(0);
    expect(
      runtimeViewCreateBudget(input({ constrainedMemory: true, entryElapsedMs: 100 }), state),
    ).toBe(1);
    expect(runtimeViewCreateBudget(input({ dt: Number.NaN }), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(runtimeViewCreateBudget(input({ dt: 0 }), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
  });

  it('drops the one-per-frame hitch rule under a settle curtain, and clears the backoff', () => {
    // Behind the curtain there is no player to stutter for: a 50 ms frame
    // would otherwise hold the views the curtain is waiting on to one a frame.
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ dt: 0.05, covered: true }), state)).toBe(
      VIEW_CREATE_BUDGET_COVERED,
    );
    expect(state.backoffSeconds).toBe(0);
    // Slow frames and governor pressure do not halve it either.
    expect(runtimeViewCreateBudget(input({ dt: 0.1, frameMsEma: 90, covered: true }), state)).toBe(
      VIEW_CREATE_BUDGET_COVERED,
    );
    // A backoff armed before the curtain went up is cleared, not carried into
    // the first live frames after the reveal.
    expect(runtimeViewCreateBudget(input({ dt: 0.05 }), state)).toBe(1);
    expect(state.backoffSeconds).toBeGreaterThan(0);
    expect(runtimeViewCreateBudget(input({ covered: true }), state)).toBe(
      VIEW_CREATE_BUDGET_COVERED,
    );
    expect(state.backoffSeconds).toBe(0);
    expect(runtimeViewCreateBudget(input(), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
    // The live rule is untouched once the curtain drops.
    expect(runtimeViewCreateBudget(input({ dt: 0.05, covered: false }), state)).toBe(1);
  });

  it('keeps the constrained-memory entry ramp under the curtain: it guards memory, not frames', () => {
    const state = { backoffSeconds: 0 };
    const early = input({ constrainedMemory: true, entryElapsedMs: 0, covered: true });
    const live = input({ constrainedMemory: true, entryElapsedMs: 0 });
    expect(runtimeViewCreateBudget(early, state)).toBe(runtimeViewCreateBudget(live, state));
  });

  it('raises the covered count far above the live tiers, except where memory is constrained', () => {
    // The warm set builds every candidate inside the create range behind the
    // curtain; the count is not the bound there, the time slice is.
    expect(VIEW_CREATE_BUDGET_COVERED).toBeGreaterThanOrEqual(16 * VIEW_CREATE_BUDGET_HIGH);
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ lowGfx: true, covered: true }), state)).toBe(
      VIEW_CREATE_BUDGET_COVERED,
    );
    expect(runtimeViewCreateBudget(input({ lowGfx: false, covered: true }), state)).toBe(
      VIEW_CREATE_BUDGET_COVERED,
    );
    // A constrained-memory device keeps its live count past the ramp: the entry is its
    // memory peak, and a burst of view builds stacks their transients on it.
    expect(
      runtimeViewCreateBudget(
        input({ constrainedMemory: true, entryElapsedMs: 5000, dt: 0.1, covered: true }),
        state,
      ),
    ).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(
      runtimeViewCreateBudget(
        input({ lowGfx: true, constrainedMemory: true, entryElapsedMs: 5000, covered: true }),
        state,
      ),
    ).toBe(VIEW_CREATE_BUDGET_LOW);
    // Inside the ramp it still builds one a frame (the ramp is a memory guard).
    expect(
      runtimeViewCreateBudget(
        input({ constrainedMemory: true, entryElapsedMs: 100, covered: true }),
        state,
      ),
    ).toBe(1);
  });

  it('bounds a covered frame by a time slice inside the cover frame ceiling', () => {
    expect(VIEW_CREATE_COVERED_SLICE_MS).toBeGreaterThan(0);
    // The covered frame also carries the GPU admission's own pacing to the
    // ceiling, so the view builds take at most half of it.
    expect(VIEW_CREATE_COVERED_SLICE_MS).toBeLessThanOrEqual(SETTLE_COVER_FRAME_CEILING_MS / 2);
    expect(viewCreateDeadlineMs(true, 1000)).toBe(1000 + VIEW_CREATE_COVERED_SLICE_MS);
    expect(viewCreateDeadlineMs(true, 0)).toBe(VIEW_CREATE_COVERED_SLICE_MS);
  });

  it('leaves the live frame with no deadline and the live counts unchanged', () => {
    // The live rule is the count alone, exactly as before the cover arm.
    expect(viewCreateDeadlineMs(false, 0)).toBe(Number.POSITIVE_INFINITY);
    expect(viewCreateDeadlineMs(false, 123456.7)).toBe(Number.POSITIVE_INFINITY);
    const state = { backoffSeconds: 0 };
    expect(runtimeViewCreateBudget(input({ covered: false }), state)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(runtimeViewCreateBudget(input({ lowGfx: true, covered: false }), state)).toBe(
      VIEW_CREATE_BUDGET_LOW,
    );
    expect(runtimeViewCreateBudget(input({ dt: 0.034, covered: false }), state)).toBe(4);
    expect(runtimeViewCreateBudget(input({ dt: 0.05, covered: false }), state)).toBe(1);
  });
});
