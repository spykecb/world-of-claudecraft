import { afterEach, describe, expect, it } from 'vitest';
import {
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalSettle,
} from '../src/render/arrival_cover';
import { createLiveViewCreateBudget } from '../src/render/view_create_budget';
import {
  VIEW_CREATE_BUDGET_COVERED,
  VIEW_CREATE_BUDGET_HIGH,
  VIEW_CREATE_COVERED_SLICE_MS,
} from '../src/render/view_create_budget_core';

// The renderer's live feed: the cover arm reaches the count AND the frame's
// build deadline through the one arrivalSettleActive() read `next` makes.
describe('createLiveViewCreateBudget', () => {
  afterEach(() => resetArrivalCoverForTest());

  it('gives a live frame the tier count and no build deadline', () => {
    const budget = createLiveViewCreateBudget();
    expect(budget.next(false, 5000, 1 / 60, 16.7)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(budget.deadlineMs(1000)).toBe(Number.POSITIVE_INFINITY);
  });

  it('gives a covered frame the covered count bounded by the time slice', () => {
    const budget = createLiveViewCreateBudget();
    setArrivalCover(true);
    setArrivalSettle(true);
    expect(budget.next(false, 5000, 0.1, 90)).toBe(VIEW_CREATE_BUDGET_COVERED);
    expect(budget.deadlineMs(1000)).toBe(1000 + VIEW_CREATE_COVERED_SLICE_MS);
  });

  it('a raised cover without the settle arm is still the live rule', () => {
    const budget = createLiveViewCreateBudget();
    setArrivalCover(true);
    expect(budget.next(false, 5000, 1 / 60, 16.7)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(budget.deadlineMs(1000)).toBe(Number.POSITIVE_INFINITY);
  });

  it('returns to the live rule on the first frame after the reveal', () => {
    const budget = createLiveViewCreateBudget();
    setArrivalCover(true);
    setArrivalSettle(true);
    budget.next(false, 5000, 0.05, 16.7);
    setArrivalSettle(false);
    setArrivalCover(false);
    expect(budget.next(false, 5000, 1 / 60, 16.7)).toBe(VIEW_CREATE_BUDGET_HIGH);
    expect(budget.deadlineMs(1000)).toBe(Number.POSITIVE_INFINITY);
  });
});
