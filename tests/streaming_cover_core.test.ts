// The settle-curtain arm of the streaming budgets (src/render/streaming_cover_core.ts):
// covered vs live decisions, the grass radius never shrunk by the governor
// under the arm, the live rules unchanged with the arm down, and the O(1)
// residency ledger the world-settle probe reads.
import { describe, expect, it } from 'vitest';
import { SETTLE_COVER_FRAME_CEILING_MS } from '../src/render/gpu_prep_budget_core';
import {
  bladePlaceBudget,
  createResidencyLedger,
  GRASS_COVER_BUILD_BUDGET_MS,
  grassBuildBudgetMs,
  grassRadiusScale,
  PLACED_COVER_STREAM_MS,
  type PlacedStreamPlan,
  placedStreamPlanInto,
  RESIDENCY_RECENTER_YD,
  residencyLedgerObserve,
  residencyLedgerPending,
  residencyLedgerRecenter,
} from '../src/render/streaming_cover_core';
import { VIEW_CREATE_COVERED_SLICE_MS } from '../src/render/view_create_budget_core';

describe('grass build budget', () => {
  it('lifts to the cover slice only under the arm', () => {
    expect(GRASS_COVER_BUILD_BUDGET_MS).toBe(10);
    expect(grassBuildBudgetMs(true, 2.2)).toBe(10);
    expect(grassBuildBudgetMs(false, 2.2)).toBe(2.2);
  });

  it('never lowers a live slice that is already larger', () => {
    expect(grassBuildBudgetMs(true, 40)).toBe(40);
    expect(grassBuildBudgetMs(false, 40)).toBe(40);
  });

  it('every covered streaming slice together shares half the GPU admission ceiling', () => {
    // A covered frame can carry the admission's 70 ms AND every streaming slice at once
    // (grass, placed assets, views), so the slices are budgeted as ONE sum, never each
    // against the ceiling alone (Phase 5 frontend and render reviews): the curtain keeps
    // painting near 10 fps in the worst frame.
    expect(
      GRASS_COVER_BUILD_BUDGET_MS + PLACED_COVER_STREAM_MS + VIEW_CREATE_COVERED_SLICE_MS,
    ).toBeLessThanOrEqual(SETTLE_COVER_FRAME_CEILING_MS / 2);
  });
});

describe('grass radius scale', () => {
  it('is the full static base radius under the arm, whatever the governor says', () => {
    for (const quality of [0, 0.2, 0.5, 0.9, 1]) {
      expect(grassRadiusScale(true, quality, 0.58)).toBe(1);
      expect(grassRadiusScale(true, quality, 0.48)).toBe(1);
    }
  });

  it('keeps the live rule with the arm down: quality floored at the tier minimum', () => {
    expect(grassRadiusScale(false, 0.2, 0.58)).toBe(0.58);
    expect(grassRadiusScale(false, 0.2, 0.48)).toBe(0.48);
    expect(grassRadiusScale(false, 0.75, 0.58)).toBe(0.75);
    expect(grassRadiusScale(false, 1, 0.48)).toBe(1);
  });
});

describe('blade carpet place budget', () => {
  it('places at the fast-refill budget under the arm', () => {
    expect(bladePlaceBudget(true, false, 560, 6400)).toBe(1600);
    expect(bladePlaceBudget(true, true, 560, 6400)).toBe(1600);
    // a pool whose quarter is below the live budget keeps the live budget
    expect(bladePlaceBudget(true, false, 560, 400)).toBe(560);
  });

  it('keeps the live rule with the arm down', () => {
    expect(bladePlaceBudget(false, false, 560, 6400)).toBe(560);
    expect(bladePlaceBudget(false, true, 560, 6400)).toBe(1600);
    expect(bladePlaceBudget(false, false, 1200, 6400)).toBe(1200);
  });
});

describe('placed-asset stream plan', () => {
  const plan = (): PlacedStreamPlan => ({ slots: -1, opsCap: -1, budgetMs: -1 });

  it('live: the shipped slice and op cap, no wall-time bound', () => {
    expect(placedStreamPlanInto(plan(), false, false, 9000, 800, 24)).toEqual({
      slots: 800,
      opsCap: 24,
      budgetMs: Infinity,
    });
    expect(placedStreamPlanInto(plan(), false, false, 300, 800, 24).slots).toBe(300);
  });

  it('covered: every slot, the op cap lifted, bounded by the cover ms ceiling', () => {
    expect(placedStreamPlanInto(plan(), true, false, 9000, 800, 24)).toEqual({
      slots: 9000,
      opsCap: Infinity,
      budgetMs: PLACED_COVER_STREAM_MS,
    });
  });

  it('force (the boot pass) is unbounded whatever the arm', () => {
    for (const covered of [false, true]) {
      expect(placedStreamPlanInto(plan(), covered, true, 9000, 800, 24)).toEqual({
        slots: 9000,
        opsCap: Infinity,
        budgetMs: Infinity,
      });
    }
  });

  it('fills the caller-owned plan (allocation-free)', () => {
    const out = plan();
    expect(placedStreamPlanInto(out, true, false, 10, 800, 24)).toBe(out);
  });
});

describe('residency ledger', () => {
  it('owes a full pass until every slot is seen once at the center', () => {
    const ledger = createResidencyLedger(4);
    expect(residencyLedgerPending(ledger)).toBe(4);
    residencyLedgerRecenter(ledger, 0, 0);
    residencyLedgerObserve(ledger, 0, false);
    residencyLedgerObserve(ledger, 1, true);
    expect(residencyLedgerPending(ledger)).toBe(2 + 1);
    residencyLedgerObserve(ledger, 2, false);
    residencyLedgerObserve(ledger, 3, false);
    expect(residencyLedgerPending(ledger)).toBe(1);
    // slot 1 becomes resident on the next visit
    residencyLedgerObserve(ledger, 1, false);
    expect(residencyLedgerPending(ledger)).toBe(0);
  });

  it('counts a missing slot once however often it is seen', () => {
    const ledger = createResidencyLedger(2);
    residencyLedgerRecenter(ledger, 0, 0);
    for (let i = 0; i < 5; i++) residencyLedgerObserve(ledger, 0, true);
    expect(ledger.missingCount).toBe(1);
    expect(residencyLedgerPending(ledger)).toBe(1);
  });

  it('a standing center keeps its pass; a moved center re-owes one', () => {
    const ledger = createResidencyLedger(3);
    residencyLedgerRecenter(ledger, 100, 100);
    for (let s = 0; s < 3; s++) residencyLedgerObserve(ledger, s, false);
    expect(residencyLedgerPending(ledger)).toBe(0);
    residencyLedgerRecenter(ledger, 100 + RESIDENCY_RECENTER_YD / 2, 100);
    expect(residencyLedgerPending(ledger)).toBe(0);
    // a teleport: the new keep radius is unknown until the cursor passes
    residencyLedgerRecenter(ledger, 5000, 100);
    expect(residencyLedgerPending(ledger)).toBe(3);
    residencyLedgerObserve(ledger, 0, false);
    expect(residencyLedgerPending(ledger)).toBe(2);
  });
});
