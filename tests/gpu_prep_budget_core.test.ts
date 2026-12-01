import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GPU_WORK_PRIORITY } from '../src/render/background_gpu_queue';
import {
  createGpuPrepBudget,
  DEFAULT_GPU_PREP_BUDGET_CONFIG,
  type GpuPrepBudgetConfig,
  gpuPrepArrivalDrained,
  gpuPrepClassForPriority,
  gpuPrepCoverAdmits,
  gpuPrepDebtPieceWidth,
  gpuPrepKindOfLabel,
  gpuPrepSettleCoverAdmits,
  gpuPrepSettleTailShareAdmits,
  SETTLE_COVER_DEBT_FLOOR_FRAMES,
  SETTLE_COVER_DEBT_PIECE_WIDTH,
  SETTLE_COVER_DEBT_TAIL_LIMIT,
  SETTLE_COVER_FRAME_CEILING_MS,
  SETTLE_COVER_TAIL_LIMIT,
} from '../src/render/gpu_prep_budget_core';
import { LINKED_PROGRAM_TOUCH_LABEL } from '../src/render/linked_program_touch_lane';
import {
  PREVIEW_TEXTURE_PREP_LABEL,
  TEXTURE_PREP_LABEL,
  texturePieceLabel,
  texturePrepPriority,
} from '../src/render/texture_prep_lane';

/** texturePieceLabel reads only these four fields off a texture. */
const sizedTexture = (width: number, height: number): THREE.Texture =>
  ({ image: { width, height }, name: 'slab', uuid: 'abcdef0123' }) as unknown as THREE.Texture;

// targetFrameMs 24 with a 2 ms floor makes every headroom below an exact
// integer, so a wrong clamp or a missed spend shows up as a number, not as a
// tolerance. frameEmaAlpha 1 makes noteFrame set the average outright.
const CONFIG: GpuPrepBudgetConfig = {
  targetFrameMs: 24,
  minSliceMs: 2,
  // The proportional overrun floor is exercised on its own below; zero here
  // keeps every headroom an exact integer.
  overrunSliceShare: 0,
  maxDeferFrames: 5,
  cosmeticMaxDeferFrames: 5,
  unknownCostMs: 9,
  emaAlpha: 0.5,
  frameEmaAlpha: 1,
};

const budgetAt = (frameMs: number, over: Partial<GpuPrepBudgetConfig> = {}) => {
  const budget = createGpuPrepBudget({ ...CONFIG, ...over });
  budget.noteFrame(frameMs);
  return budget;
};

describe('gpu prep class mapping', () => {
  it('maps every queue priority constant onto its admission class', () => {
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.ACTIONABLE_VIEW)).toBe('actionable');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.LIVE_VIEW)).toBe('visible');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.VISIBLE_PREWARM)).toBe('approaching');
    // The load-bearing one: unpaid link debt surfaces as a live first-draw
    // stall, so it must NOT fall in with the cosmetic warmers below it.
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.BOOT_DEBT)).toBe('approaching');
    // A gate's tail pieces queue below the debt but are never cosmetic.
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.TAIL_PIECE)).toBe('approaching');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.TAIL_PIECE - 1)).toBe('cosmetic');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.BACKGROUND)).toBe('cosmetic');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.BOOT_RESUME)).toBe('cosmetic');
  });

  it('puts each boundary on the lower class and survives junk priorities', () => {
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.ACTIONABLE_VIEW - 1)).toBe('visible');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.LIVE_VIEW - 1)).toBe('approaching');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.BOOT_DEBT - 1)).toBe('cosmetic');
    expect(gpuPrepClassForPriority(GPU_WORK_PRIORITY.ACTIONABLE_VIEW + 100)).toBe('actionable');
    expect(gpuPrepClassForPriority(-5)).toBe('cosmetic');
    expect(gpuPrepClassForPriority(Number.NaN)).toBe('cosmetic');
  });
});

describe('gpu prep cover rule', () => {
  it('admits the arrival lanes and refuses the debt and background ones', () => {
    // What an arrival curtain's frames are for: the keys the camera landed
    // among, their links and the tail pieces those keys settle on. The lanes
    // that pay old debt or warm what nobody is looking at wait for the lift.
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.ACTIONABLE_VIEW)).toBe(true);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.LIVE_VIEW)).toBe(true);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.VISIBLE_PREWARM)).toBe(true);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.TAIL_PIECE)).toBe(true);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.BOOT_DEBT)).toBe(false);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.BACKGROUND)).toBe(false);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.BOOT_RESUME)).toBe(false);
  });

  it('draws the line right below VISIBLE_PREWARM, tail pieces excepted', () => {
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.VISIBLE_PREWARM - 1)).toBe(false);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.TAIL_PIECE + 1)).toBe(false);
    expect(gpuPrepCoverAdmits(GPU_WORK_PRIORITY.TAIL_PIECE - 1)).toBe(false);
  });

  it('admits a candidate with no usable priority, the cover historical answer', () => {
    expect(gpuPrepCoverAdmits(undefined)).toBe(true);
    expect(gpuPrepCoverAdmits(Number.NaN)).toBe(true);
  });
});

describe('gpu prep kind of label', () => {
  it('keeps the prefix up to the first colon, so instances share one estimate', () => {
    expect(gpuPrepKindOfLabel('live-gate:Group')).toBe('live-gate');
    expect(gpuPrepKindOfLabel('reveal-gate:eastbrookBuilding:x')).toBe('reveal-gate');
    expect(gpuPrepKindOfLabel('preview:char-skin:0')).toBe('preview');
  });

  it('leaves a colon-free label alone and falls back to unlabeled on nothing', () => {
    expect(gpuPrepKindOfLabel('texture-chunk-upload')).toBe('texture-chunk-upload');
    expect(gpuPrepKindOfLabel('unlabeled')).toBe('unlabeled');
    expect(gpuPrepKindOfLabel('')).toBe('unlabeled');
    expect(gpuPrepKindOfLabel(':x')).toBe('unlabeled');
    expect(gpuPrepKindOfLabel('   :x')).toBe('unlabeled');
  });

  it('bounds the key length, because the label is caller-supplied', () => {
    const kind = gpuPrepKindOfLabel('k'.repeat(200));
    expect(kind.length).toBe(48);
    expect(gpuPrepKindOfLabel(`${'k'.repeat(200)}:tail`).length).toBe(48);
  });
});

describe('gpu prep budget: the gate upload pieces (upload:texture)', () => {
  const label = TEXTURE_PREP_LABEL;
  const kind = gpuPrepKindOfLabel(label);

  it('prices the uploads apart from the touch tail and the sky chunk path', () => {
    expect(kind).toBe('upload');
    expect(kind).not.toBe(gpuPrepKindOfLabel(LINKED_PROGRAM_TOUCH_LABEL));
    expect(kind).not.toBe(gpuPrepKindOfLabel('texture-chunk-upload'));
    expect(gpuPrepKindOfLabel(PREVIEW_TEXTURE_PREP_LABEL)).toBe('upload-preview');
  });

  it('classes a gate upload piece approaching at TAIL_PIECE, actionable on the floor', () => {
    expect(gpuPrepClassForPriority(texturePrepPriority(GPU_WORK_PRIORITY.VISIBLE_PREWARM))).toBe(
      'approaching',
    );
    expect(gpuPrepClassForPriority(texturePrepPriority(GPU_WORK_PRIORITY.ACTIONABLE_VIEW))).toBe(
      'actionable',
    );
  });

  it('takes the unknown prior and exactly one first-sample slot per frame', () => {
    const budget = budgetAt(20);
    const cls = gpuPrepClassForPriority(GPU_WORK_PRIORITY.TAIL_PIECE);
    expect(budget.predictMs(label)).toBe(CONFIG.unknownCostMs);

    const first = budget.admit({ kind: label, cls, deferredFrames: 0 });
    const second = budget.admit({ kind: label, cls, deferredFrames: 0 });

    expect(first).toMatchObject({ admit: true, reason: 'first-sample' });
    expect(second).toMatchObject({ admit: false, reason: 'unknown-cap' });

    // One sample is all it takes: the kind now has a learned cost, and a
    // sibling label of the same kind reads it too.
    budget.record(label, 3);
    expect(budget.predictMs(label)).toBe(3);
    expect(budget.predictMs('upload:whatever')).toBe(3);
  });

  it('gives every upload size class its own kind, straight off texturePieceLabel', () => {
    expect(gpuPrepKindOfLabel(texturePieceLabel(label, sizedTexture(1024, 1024)))).toBe(
      'upload-big',
    );
    expect(gpuPrepKindOfLabel(texturePieceLabel(label, sizedTexture(512, 512)))).toBe('upload-mid');
    expect(gpuPrepKindOfLabel(texturePieceLabel(label, sizedTexture(64, 64)))).toBe('upload');
    expect(gpuPrepKindOfLabel('upload-big:texture:slab:1024x1024u')).toBe('upload-big');
    expect(gpuPrepKindOfLabel('upload-mid:texture:slab:512x512u')).toBe('upload-mid');
  });

  it('keeps the size classes separate ledgers, in both directions', () => {
    const small = budgetAt(20);
    small.record(label, 3);
    expect(small.predictMs('upload-big:texture:slab:1024x1024u')).toBe(CONFIG.unknownCostMs);
    expect(small.predictMs('upload:texture:pebble:64x64u')).toBe(3);

    const big = budgetAt(20);
    big.record('upload-big:texture:slab:1024x1024u', 300);
    expect(big.predictMs('upload-big:texture:other:2048x2048c')).toBe(300);
    expect(big.predictMs(label)).toBe(CONFIG.unknownCostMs);
  });
});

describe('gpu prep headroom arithmetic', () => {
  it('is the target minus the measured frame', () => {
    expect(budgetAt(20).headroomMs()).toBe(4);
  });

  it('floors at minSliceMs when the frame already overruns the target', () => {
    expect(budgetAt(40).headroomMs()).toBe(2);
    // Not the negative the raw subtraction would give, and not zero either:
    // the slowest machine is the one carrying the most preparation debt.
    expect(budgetAt(24).headroomMs()).toBe(2);
  });

  it('shrinks as the frame is charged and never goes below zero', () => {
    const budget = budgetAt(20);
    budget.spend(1.5);
    expect(budget.headroomMs()).toBe(2.5);
    budget.spend(10);
    expect(budget.headroomMs()).toBe(0);
  });

  it('resets the frame spend on the next frame', () => {
    const budget = budgetAt(20);
    budget.spend(4);
    expect(budget.headroomMs()).toBe(0);
    budget.noteFrame(20);
    expect(budget.headroomMs()).toBe(4);
  });

  it('ignores a junk spend and a junk frame duration', () => {
    const budget = budgetAt(20);
    budget.spend(Number.NaN);
    budget.spend(-5);
    expect(budget.headroomMs()).toBe(4);
    budget.noteFrame(Number.NaN);
    expect(budget.snapshot().frameEmaMs).toBe(20);
    budget.noteFrame(-3);
    expect(budget.snapshot().frameEmaMs).toBe(20);
  });

  it('seeds the frame average at the target, so nothing is spent on an unmeasured frame', () => {
    expect(createGpuPrepBudget(CONFIG).headroomMs()).toBe(2);
  });

  it('smooths later frames instead of tracking the last one', () => {
    const budget = createGpuPrepBudget({ ...CONFIG, frameEmaAlpha: 0.5 });
    budget.noteFrame(20);
    expect(budget.snapshot().frameEmaMs).toBe(20);
    budget.noteFrame(16);
    expect(budget.snapshot().frameEmaMs).toBe(18);
  });
});

describe('gpu prep cost ledger', () => {
  it('predicts the unknown prior until a kind has a sample', () => {
    const budget = createGpuPrepBudget(CONFIG);
    expect(budget.predictMs('reveal-gate:tavern')).toBe(9);
    budget.record('reveal-gate:tavern', 3);
    expect(budget.predictMs('reveal-gate:tavern')).toBe(3);
    // The estimate is per KIND, so a sibling instance inherits it and an
    // unrelated kind does not.
    expect(budget.predictMs('reveal-gate:forge:2')).toBe(3);
    expect(budget.predictMs('texture-chunk-upload')).toBe(9);
  });

  it('sets on the first sample, then blends at emaAlpha', () => {
    const budget = createGpuPrepBudget(CONFIG);
    budget.record('live-gate:Group', 10);
    expect(budget.predictMs('live-gate:Group')).toBe(10);
    budget.record('live-gate:Other', 20);
    expect(budget.predictMs('live-gate:x')).toBe(15);
    budget.record('live-gate:x', 5);
    expect(budget.predictMs('live-gate:x')).toBe(10);
    expect(budget.snapshot().kinds).toEqual([{ kind: 'live-gate', emaMs: 10, samples: 3 }]);
  });

  it('ignores a non-finite or negative sample rather than poisoning the estimate', () => {
    const budget = createGpuPrepBudget(CONFIG);
    budget.record('preview:0', 4);
    budget.record('preview:1', Number.NaN);
    budget.record('preview:2', Number.POSITIVE_INFINITY);
    budget.record('preview:3', -2);
    expect(budget.predictMs('preview')).toBe(4);
    expect(budget.snapshot().kinds).toEqual([{ kind: 'preview', emaMs: 4, samples: 1 }]);
  });

  it('bounds the kinds map and keeps learning the kinds it already holds', () => {
    const budget = createGpuPrepBudget(CONFIG);
    for (let index = 0; index < 64; index++) budget.record(`kind-${index}`, 1);
    expect(budget.snapshot().kinds.length).toBe(64);
    budget.record('kind-overflow', 7);
    expect(budget.snapshot().kinds.length).toBe(64);
    expect(budget.predictMs('kind-overflow')).toBe(9);
    // The bound drops the new kind, never the learning on a resident one.
    budget.record('kind-0', 3);
    expect(budget.predictMs('kind-0')).toBe(2);
  });
});

describe('gpu prep admission rules, in order', () => {
  it('admits actionable work with no headroom at all', () => {
    const budget = budgetAt(40);
    budget.spend(2);
    expect(budget.headroomMs()).toBe(0);
    budget.record('live-gate:Group', 8);
    expect(budget.admit({ kind: 'live-gate:Group', cls: 'actionable', deferredFrames: 0 })).toEqual(
      { admit: true, reason: 'actionable-floor', predictedMs: 8 },
    );
    // Same kind, same ZERO headroom: the visible class is refused too, since
    // the progress slot needs some headroom left (an exhausted frame takes no
    // oversized piece); with a little headroom left it takes the slot once.
    expect(budget.admit({ kind: 'live-gate:Group', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: false,
      reason: 'no-headroom',
      predictedMs: 8,
      headroomMs: 0,
    });
    budget.noteFrame(40);
    budget.spend(1);
    expect(budget.admit({ kind: 'live-gate:Group', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'progress',
      predictedMs: 8,
    });
    expect(budget.admit({ kind: 'live-gate:Group', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: false,
      reason: 'no-headroom',
      predictedMs: 8,
      headroomMs: 1,
    });
  });

  it('admits at exactly maxDeferFrames and not one frame earlier', () => {
    const budget = budgetAt(40);
    budget.spend(2);
    budget.record('bg-warm:0', 8);
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 4 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 5 })).toEqual({
      admit: true,
      reason: 'starvation',
      predictedMs: 8,
    });
  });

  it('defers cosmetic work under pressure, and only cosmetic work', () => {
    const budget = budgetAt(20);
    budget.record('bg-warm:0', 1);
    budget.record('live-gate:0', 1);
    budget.notePressure(true);
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 0 })).toEqual({
      admit: false,
      reason: 'pressure',
      predictedMs: 1,
      headroomMs: 4,
    });
    expect(budget.admit({ kind: 'live-gate:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'fits',
    });
    expect(
      budget.admit({ kind: 'live-gate:1', cls: 'approaching', deferredFrames: 0 }),
    ).toMatchObject({ admit: true, reason: 'fits' });
    expect(
      budget.admit({ kind: 'live-gate:1', cls: 'actionable', deferredFrames: 0 }),
    ).toMatchObject({ admit: true, reason: 'actionable-floor' });
    // Pressure delays; the starvation bound still ends the delay.
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 5 })).toMatchObject({
      admit: true,
      reason: 'starvation',
    });
    budget.notePressure(false);
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'fits',
    });
  });

  it('lets one unmeasured kind through per frame, then caps the rest', () => {
    const budget = budgetAt(40);
    budget.spend(2);
    // Zero headroom, and the prior (9 ms) would never fit: the first-sample
    // slot is what turns a guess into a measurement.
    expect(budget.headroomMs()).toBe(0);
    expect(budget.admit({ kind: 'reveal-gate:a', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'first-sample',
      predictedMs: 9,
    });
    expect(
      budget.admit({ kind: 'texture-chunk-upload', cls: 'visible', deferredFrames: 0 }),
    ).toEqual({ admit: false, reason: 'unknown-cap', predictedMs: 9, headroomMs: 0 });
    // Still unknown until something is recorded, slot spent either way.
    expect(
      budget.admit({ kind: 'reveal-gate:b', cls: 'visible', deferredFrames: 0 }),
    ).toMatchObject({ admit: false, reason: 'unknown-cap' });
    budget.noteFrame(20);
    expect(
      budget.admit({ kind: 'texture-chunk-upload', cls: 'visible', deferredFrames: 0 }),
    ).toMatchObject({ admit: true, reason: 'first-sample' });
    // Once measured, the kind is priced instead of slotted.
    budget.record('texture-chunk-upload', 1);
    budget.noteFrame(20);
    expect(
      budget.admit({ kind: 'texture-chunk-upload', cls: 'visible', deferredFrames: 0 }),
    ).toMatchObject({ admit: true, reason: 'fits' });
    expect(
      budget.admit({ kind: 'reveal-gate:c', cls: 'visible', deferredFrames: 0 }),
    ).toMatchObject({ admit: true, reason: 'first-sample' });
  });

  it('flips from fits to no-headroom exactly at predicted === headroom', () => {
    const budget = budgetAt(20);
    budget.record('reveal-gate:a', 4);
    budget.record('texture-chunk-upload', 4.5);
    expect(budget.headroomMs()).toBe(4);
    // Equality admits.
    expect(budget.admit({ kind: 'reveal-gate:b', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'fits',
      predictedMs: 4,
    });
    // Half a millisecond over the same headroom does not (cosmetic: the visible
    // and approaching classes would take the per-frame progress slot instead).
    expect(
      budget.admit({ kind: 'texture-chunk-upload', cls: 'cosmetic', deferredFrames: 0 }),
    ).toEqual({ admit: false, reason: 'no-headroom', predictedMs: 4.5, headroomMs: 4 });
    // ...and the charged frame moves the line under the kind that just fitted:
    // the visible piece takes the frame's progress slot once (a spend does not
    // close it), and the one behind it is refused on the smaller headroom.
    budget.spend(0.5);
    expect(budget.admit({ kind: 'reveal-gate:b', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'progress',
      predictedMs: 4,
    });
    expect(budget.admit({ kind: 'reveal-gate:b', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: false,
      reason: 'no-headroom',
      predictedMs: 4,
      headroomMs: 3.5,
    });
  });

  it('treats a junk deferredFrames as zero rather than as starvation', () => {
    const budget = budgetAt(40);
    budget.spend(2);
    budget.record('bg-warm:0', 8);
    expect(
      budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: Number.NaN }),
    ).toMatchObject({ admit: false, reason: 'no-headroom' });
  });
});

describe('gpu prep legacy switch', () => {
  it('admits everything while on and still learns, and restores the policy when off', () => {
    const budget = budgetAt(40);
    budget.spend(2);
    budget.notePressure(true);
    budget.setLegacy(true);
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'legacy',
      predictedMs: 9,
    });
    budget.record('bg-warm:1', 6);
    expect(budget.predictMs('bg-warm')).toBe(6);
    expect(budget.snapshot()).toMatchObject({ legacy: true, degrading: true });
    budget.setLegacy(false);
    expect(budget.admit({ kind: 'bg-warm:1', cls: 'cosmetic', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'pressure',
    });
  });
});

describe('gpu prep snapshot', () => {
  it('counts decisions per reason since creation and leads with the costliest kind', () => {
    const budget = budgetAt(20);
    budget.record('cheap:0', 1);
    budget.record('dear:0', 12);
    budget.admit({ kind: 'cheap:1', cls: 'visible', deferredFrames: 0 });
    budget.admit({ kind: 'dear:1', cls: 'visible', deferredFrames: 0 });
    budget.admit({ kind: 'dear:1', cls: 'actionable', deferredFrames: 0 });
    budget.admit({ kind: 'fresh:1', cls: 'visible', deferredFrames: 0 });
    budget.admit({ kind: 'fresh:2', cls: 'visible', deferredFrames: 0 });
    budget.admit({ kind: 'dear:1', cls: 'visible', deferredFrames: 5 });
    budget.notePressure(true);
    budget.admit({ kind: 'cheap:1', cls: 'cosmetic', deferredFrames: 0 });
    budget.admit({
      kind: 'cheap:1',
      cls: 'cosmetic',
      deferredFrames: 0,
      cover: true,
      priority: GPU_WORK_PRIORITY.BOOT_DEBT,
    });
    budget.admit({
      kind: 'cheap:1',
      cls: 'approaching',
      deferredFrames: 0,
      cover: true,
      priority: GPU_WORK_PRIORITY.TAIL_PIECE,
    });
    const settle = { cover: true, settle: true, arrivalDrained: true } as const;
    budget.admit({
      kind: 'cheap:1',
      cls: 'approaching',
      deferredFrames: 0,
      priority: GPU_WORK_PRIORITY.BOOT_DEBT,
      ...settle,
    });
    budget.spend(SETTLE_COVER_FRAME_CEILING_MS);
    budget.admit({
      kind: 'cheap:1',
      cls: 'approaching',
      deferredFrames: 0,
      priority: GPU_WORK_PRIORITY.BOOT_DEBT,
      ...settle,
    });
    // A fresh frame (same 20 ms) clears the ceiling spend for the readout below.
    budget.noteFrame(20);
    budget.setLegacy(true);
    budget.admit({ kind: 'cheap:1', cls: 'cosmetic', deferredFrames: 0 });
    budget.spend(0.5);

    const snapshot = budget.snapshot();
    expect(snapshot.decisions).toEqual({
      'actionable-floor': 1,
      fits: 1,
      progress: 1,
      starvation: 1,
      legacy: 1,
      'first-sample': 1,
      cover: 1,
      'settle-cover': 1,
      'no-headroom': 0,
      'unknown-cap': 1,
      pressure: 1,
      'cover-not-arrival': 1,
      'cover-ceiling': 1,
    });
    expect(snapshot.kinds).toEqual([
      { kind: 'dear', emaMs: 12, samples: 1 },
      { kind: 'cheap', emaMs: 1, samples: 1 },
    ]);
    expect(snapshot).toMatchObject({
      frameEmaMs: 20,
      headroomMs: 3.5,
      spentThisFrameMs: 0.5,
      legacy: true,
      degrading: true,
    });
  });
});

describe('gpu prep defaults', () => {
  it('keeps a frame-rate-agnostic target and a pessimistic unknown prior', () => {
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.targetFrameMs).toBeCloseTo(1000 / 60, 6);
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.minSliceMs).toBeGreaterThan(0);
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.unknownCostMs).toBeGreaterThan(
      DEFAULT_GPU_PREP_BUDGET_CONFIG.minSliceMs,
    );
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.maxDeferFrames).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.emaAlpha).toBeGreaterThan(
      DEFAULT_GPU_PREP_BUDGET_CONFIG.frameEmaAlpha,
    );
  });

  it('falls back to a default for every junk config field', () => {
    const budget = createGpuPrepBudget({
      targetFrameMs: Number.NaN,
      minSliceMs: -1,
      overrunSliceShare: 2,
      maxDeferFrames: 0,
      unknownCostMs: Number.POSITIVE_INFINITY,
      emaAlpha: 0,
      frameEmaAlpha: 2,
    });
    budget.noteFrame(1000);
    expect(budget.headroomMs()).toBe(1000 * DEFAULT_GPU_PREP_BUDGET_CONFIG.overrunSliceShare);
    expect(budget.predictMs('anything')).toBe(DEFAULT_GPU_PREP_BUDGET_CONFIG.unknownCostMs);
    expect(
      budget.admit({
        kind: 'anything',
        cls: 'cosmetic',
        deferredFrames: DEFAULT_GPU_PREP_BUDGET_CONFIG.cosmeticMaxDeferFrames,
      }),
    ).toMatchObject({ admit: true, reason: 'starvation' });
  });
});

describe('gpu prep budget: progress and class-specific starvation', () => {
  it('lets one oversized visible piece through per frame', () => {
    const budget = budgetAt(40); // headroom = floor 2 ms
    budget.record('touch:0', 15);
    expect(budget.admit({ kind: 'touch:1', cls: 'visible', deferredFrames: 0 })).toEqual({
      admit: true,
      reason: 'progress',
      predictedMs: 15,
    });
    // The second oversized visible piece of the frame waits.
    expect(budget.admit({ kind: 'touch:2', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
    // The next frame re-arms the rule.
    budget.noteFrame(40);
    expect(budget.admit({ kind: 'touch:3', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'progress',
    });
  });

  it('keeps the progress slot open on a frame that already spent, never for cosmetic', () => {
    // The slot is per FRAME, not per unspent frame: gating it on a frame that
    // had spent nothing let any actionable unit that ran first close it for
    // every visible and approaching piece behind it.
    const budget = budgetAt(40);
    budget.record('touch:0', 15);
    budget.spend(0.5);
    expect(budget.admit({ kind: 'touch:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'progress',
    });
    // Still one per frame: the second oversized piece of the frame waits.
    expect(budget.admit({ kind: 'touch:2', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
    // Approaching work (a reveal-gate compile, a tail piece) shares the slot:
    // a band's escape draws it cold if its compile waits behind the frame.
    const fresh = budgetAt(40);
    fresh.record('touch:0', 15);
    expect(fresh.admit({ kind: 'touch:1', cls: 'approaching', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'progress',
    });
    const cosmetic = budgetAt(40);
    cosmetic.record('touch:0', 15);
    expect(cosmetic.admit({ kind: 'touch:1', cls: 'cosmetic', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
    // ...but never on a frame an earlier piece already exhausted: the cheap
    // link submissions behind it would lose the whole frame.
    const exhausted = budgetAt(40);
    exhausted.record('touch:0', 15);
    exhausted.spend(2); // headroom floor 2 -> 0 left
    expect(exhausted.headroomMs()).toBe(0);
    expect(exhausted.admit({ kind: 'touch:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
  });

  it('leaves an unmeasured visible kind to the first-sample slot, not to progress', () => {
    const budget = budgetAt(40);
    expect(budget.admit({ kind: 'fresh:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'first-sample',
    });
    expect(budget.admit({ kind: 'other:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: false,
      reason: 'unknown-cap',
    });
    // The progress slot is still free for a MEASURED oversized visible piece.
    budget.record('touch:0', 15);
    expect(budget.admit({ kind: 'touch:1', cls: 'visible', deferredFrames: 0 })).toMatchObject({
      admit: true,
      reason: 'progress',
    });
  });

  it('takes a live frame target from noteFrame, so a tier change moves the headroom', () => {
    // GFX is REASSIGNED on a tier change, so a target captured once at
    // construction leaves the session pacing against the tier it booted on.
    const budget = budgetAt(20); // 24 ms target, 20 ms frames: 4 ms of headroom
    expect(budget.headroomMs()).toBe(4);
    budget.noteFrame(20, 30);
    expect(budget.headroomMs()).toBe(10);
    // Junk keeps the target that is running.
    budget.noteFrame(20, Number.NaN);
    expect(budget.headroomMs()).toBe(10);
    budget.noteFrame(20, -5);
    expect(budget.headroomMs()).toBe(10);
    budget.noteFrame(20);
    expect(budget.headroomMs()).toBe(10);
  });

  it('gives cosmetic work its own, longer starvation bound', () => {
    const budget = budgetAt(40, { maxDeferFrames: 5, cosmeticMaxDeferFrames: 8 });
    budget.record('warm:0', 30);
    expect(budget.admit({ kind: 'warm:1', cls: 'cosmetic', deferredFrames: 5 })).toMatchObject({
      admit: false,
      reason: 'no-headroom',
    });
    expect(budget.admit({ kind: 'warm:1', cls: 'cosmetic', deferredFrames: 8 })).toMatchObject({
      admit: true,
      reason: 'starvation',
    });
    expect(budget.admit({ kind: 'warm:1', cls: 'approaching', deferredFrames: 5 })).toMatchObject({
      admit: true,
      reason: 'starvation',
    });
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.cosmeticMaxDeferFrames).toBeGreaterThan(
      DEFAULT_GPU_PREP_BUDGET_CONFIG.maxDeferFrames,
    );
  });
});

describe('gpu prep budget: the overrun floor is a share of the frame', () => {
  it('gives a slow machine a proportional slice instead of the fixed floor', () => {
    const budget = createGpuPrepBudget({ ...CONFIG, overrunSliceShare: 0.1 });
    // 40 ms frames against a 24 ms target: the fixed floor would be 2 ms, the
    // share gives 4 ms, and spend still comes off it.
    budget.noteFrame(40);
    expect(budget.headroomMs()).toBe(4);
    budget.spend(1);
    expect(budget.headroomMs()).toBe(3);
    // Under the target the real headroom wins over the share.
    budget.noteFrame(10);
    expect(budget.headroomMs()).toBe(14);
    // A tiny frame keeps the fixed floor.
    budget.noteFrame(1);
    expect(budget.headroomMs()).toBe(23);
  });

  it('never lets the share fall below minSliceMs', () => {
    const budget = createGpuPrepBudget({ ...CONFIG, minSliceMs: 5, overrunSliceShare: 0.1 });
    budget.noteFrame(30);
    expect(budget.headroomMs()).toBe(5);
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.overrunSliceShare).toBeGreaterThan(0);
    expect(DEFAULT_GPU_PREP_BUDGET_CONFIG.overrunSliceShare).toBeLessThan(0.5);
  });
});

describe('gpu prep budget: the context restore hold paces the cover', () => {
  it('still refuses what the cover refuses, but runs what it admits under the frame budget', () => {
    // A frame spending 22 of its 24 ms leaves the 2 ms floor.
    const budget = budgetAt(22);
    const hold = { cover: true, coverPaced: true } as const;
    // The debt lanes wait for the hold to end, exactly as under a curtain.
    expect(
      budget.admit({
        kind: 'debt:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: GPU_WORK_PRIORITY.BOOT_DEBT,
        ...hold,
      }),
    ).toMatchObject({ admit: false, reason: 'cover-not-arrival' });
    // An admitted candidate takes its turn in the frame instead of running
    // on the cover reason: the HUD keeps painting under a restore hold.
    const first = budget.admit({
      kind: 'restore-link:1',
      cls: 'approaching',
      deferredFrames: 0,
      priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
      ...hold,
    });
    expect(first.admit).toBe(true);
    expect(first.reason).not.toBe('cover');
    budget.spend(20);
    const second = budget.admit({
      kind: 'restore-link:1',
      cls: 'approaching',
      deferredFrames: 0,
      priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
      ...hold,
    });
    expect(second).toMatchObject({ admit: false });
    // A blocking arrival's curtain keeps the historical answer.
    expect(
      budget.admit({
        kind: 'restore-link:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
        cover: true,
      }),
    ).toMatchObject({ admit: true, reason: 'cover' });
  });
});

describe('gpu prep budget: the settle cover drains the debt AFTER the arrival', () => {
  const P = GPU_WORK_PRIORITY;
  const DEBT_LANES = [P.BOOT_DEBT, P.BOOT_RESUME];
  const ARRIVAL_LANES = [P.TAIL_PIECE, P.VISIBLE_PREWARM, P.LIVE_VIEW, P.ACTIONABLE_VIEW];

  it('holds the debt lanes to the floor while the arrival keys are still pending', () => {
    // The reason the plain cover refuses debt at all: admitted freely, the
    // boot-debt resume lane drained ahead of every imminent reveal key and
    // not one of them ran (0 of 1 ready per band key, 0 of 12 on the town).
    // The order rule still refuses; only the progress floor's one piece per
    // frame gets through, never a second.
    for (const priority of DEBT_LANES) {
      expect(gpuPrepSettleCoverAdmits(priority, false)).toBe(false);
      const budget = budgetAt(16);
      budget.record('debt', 2);
      const ask = () =>
        budget.admit({
          kind: 'debt:1',
          cls: 'approaching',
          deferredFrames: 0,
          priority,
          cover: true,
          settle: true,
          arrivalDrained: false,
        });
      expect(ask()).toMatchObject({ admit: true, reason: 'settle-cover' });
      budget.spend(2);
      expect(ask()).toMatchObject({ admit: false, reason: 'cover-not-arrival' });
      expect(budget.snapshot().settleFloorAdmits).toBe(1);
    }
  });

  it('admits the debt lanes once the arrival has drained', () => {
    for (const priority of DEBT_LANES) {
      expect(gpuPrepSettleCoverAdmits(priority, true)).toBe(true);
      const budget = budgetAt(16);
      budget.record('debt:0', 2);
      expect(
        budget.admit({
          kind: 'debt:1',
          cls: 'approaching',
          deferredFrames: 0,
          priority,
          cover: true,
          settle: true,
          arrivalDrained: true,
        }),
      ).toMatchObject({ admit: true, reason: 'settle-cover' });
    }
    // The plain cover (no settle) keeps refusing it: only a settle curtain
    // brings the arm.
    expect(
      budgetAt(16).admit({
        kind: 'debt:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.BOOT_DEBT,
        cover: true,
        arrivalDrained: true,
      }),
    ).toMatchObject({ admit: false, reason: 'cover-not-arrival' });
  });

  it('always admits the arrival lanes, drained or not', () => {
    for (const priority of ARRIVAL_LANES) {
      expect(gpuPrepSettleCoverAdmits(priority, false)).toBe(true);
      expect(gpuPrepSettleCoverAdmits(priority, true)).toBe(true);
    }
  });

  it('keeps BACKGROUND refused even after the arrival drains', () => {
    // Cosmetic and endless: a curtain that ran it would only lengthen itself.
    expect(gpuPrepSettleCoverAdmits(P.BACKGROUND, true)).toBe(false);
    expect(gpuPrepSettleCoverAdmits(P.BACKGROUND, false)).toBe(false);
    expect(gpuPrepSettleCoverAdmits(undefined, false)).toBe(true);
  });

  it('paces by the cover ceiling, not the live frame budget', () => {
    // A 40 ms frame leaves the live budget only its floor; the settle cover
    // ignores that and spends up to its ceiling.
    const budget = budgetAt(40);
    budget.record('link:0', 20);
    const ask = () =>
      budget.admit({
        kind: 'link:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.VISIBLE_PREWARM,
        cover: true,
        settle: true,
      });
    let admitted = 0;
    while (ask().admit) {
      admitted++;
      budget.spend(20);
      if (admitted > 10) break;
    }
    // 20 ms pieces under a 70 ms ceiling: three fit, the fourth would cross it.
    expect(admitted).toBe(Math.floor(SETTLE_COVER_FRAME_CEILING_MS / 20));
    expect(ask()).toMatchObject({ admit: false, reason: 'cover-ceiling' });
    // A new frame re-opens the ceiling.
    budget.noteFrame(40);
    expect(ask()).toMatchObject({ admit: true, reason: 'settle-cover' });
  });

  it('lets the first unit of every frame through, however dear, so the drain never stops', () => {
    const budget = budgetAt(16);
    budget.record('huge:0', SETTLE_COVER_FRAME_CEILING_MS * 3);
    const ask = () =>
      budget.admit({
        kind: 'huge:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.BOOT_DEBT,
        cover: true,
        settle: true,
        arrivalDrained: true,
      });
    expect(ask()).toMatchObject({ admit: true, reason: 'settle-cover' });
    budget.spend(SETTLE_COVER_FRAME_CEILING_MS * 3);
    expect(ask()).toMatchObject({ admit: false, reason: 'cover-ceiling' });
  });

  it('keeps the first-sample cap: one unmeasured kind per frame, whatever the ceiling', () => {
    // An unknown kind is priced at the prior; a burst of them under the
    // ceiling would run as one long main-thread slice.
    const budget = budgetAt(16);
    const ask = (kind: string) =>
      budget.admit({
        kind,
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.BOOT_DEBT,
        cover: true,
        settle: true,
        arrivalDrained: true,
      });
    expect(ask('fresh-a:1')).toMatchObject({ admit: true, reason: 'first-sample' });
    expect(ask('fresh-b:1')).toMatchObject({ admit: false, reason: 'unknown-cap' });
    budget.noteFrame(16);
    expect(ask('fresh-b:1')).toMatchObject({ admit: true, reason: 'first-sample' });
  });

  it('paces a context restore during a settle curtain by the cover ceiling', () => {
    const budget = budgetAt(16);
    budget.record('restore-link:0', 30);
    const ask = () =>
      budget.admit({
        kind: 'restore-link:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.VISIBLE_PREWARM,
        cover: true,
        coverPaced: true,
        settle: true,
      });
    expect(ask()).toMatchObject({ admit: true, reason: 'settle-cover' });
    budget.spend(30);
    expect(ask()).toMatchObject({ admit: true, reason: 'settle-cover' });
    budget.spend(30);
    expect(ask()).toMatchObject({ admit: false, reason: 'cover-ceiling' });
  });

  it('never paces the actionable floor', () => {
    const budget = budgetAt(16);
    budget.spend(SETTLE_COVER_FRAME_CEILING_MS * 2);
    expect(
      budget.admit({
        kind: 'target:1',
        cls: 'actionable',
        deferredFrames: 0,
        priority: P.ACTIONABLE_VIEW,
        cover: true,
        settle: true,
      }),
    ).toMatchObject({ admit: true, reason: 'actionable-floor' });
  });

  it('keeps the curtain painting: the ceiling leaves room for a 10 fps curtain', () => {
    // 100 ms is 10 fps; the frame's own work rides on top of the ceiling.
    expect(SETTLE_COVER_FRAME_CEILING_MS).toBe(70);
    expect(SETTLE_COVER_FRAME_CEILING_MS).toBeLessThan(100);
  });

  it('reads the arrival as drained only when every lane and every imminent key is clear', () => {
    const clear = { actionableView: 0, liveView: 0, visiblePrewarm: 0, tailPiece: 0 };
    expect(gpuPrepArrivalDrained(clear, 0)).toBe(true);
    expect(gpuPrepArrivalDrained(clear, 0, 0)).toBe(true);
    expect(gpuPrepArrivalDrained(clear, 1)).toBe(false);
    // A tail piece queued below the debt lane would lose to the debt on strict
    // priority, and an arrival link in flight has left its lane: both pend.
    expect(gpuPrepArrivalDrained({ ...clear, tailPiece: 1 }, 0)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, 0, 1)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, 0, Number.NaN)).toBe(false);
    expect(gpuPrepArrivalDrained({ ...clear, actionableView: 1 }, 0)).toBe(false);
    expect(gpuPrepArrivalDrained({ ...clear, liveView: 1 }, 0)).toBe(false);
    expect(gpuPrepArrivalDrained({ ...clear, visiblePrewarm: 1 }, 0)).toBe(false);
    // A bad reading keeps the debt waiting rather than letting it in early.
    expect(gpuPrepArrivalDrained({ ...clear, liveView: Number.NaN }, 0)).toBe(false);
    expect(gpuPrepArrivalDrained({ ...clear, liveView: -1 }, 0)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, Number.NaN)).toBe(false);
  });

  it('reads arrival work outside the queue as not drained (a missing view, a demand load)', () => {
    // The queue sees only units it holds: a view not built yet and a model
    // still loading have queued nothing, and the debt must not jump them.
    const clear = { actionableView: 0, liveView: 0, visiblePrewarm: 0, tailPiece: 0 };
    expect(gpuPrepArrivalDrained(clear, 0, 0, 0)).toBe(true);
    expect(gpuPrepArrivalDrained(clear, 0, 0, 1)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, 0, 0, 3)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, 0, 0, Number.NaN)).toBe(false);
    expect(gpuPrepArrivalDrained(clear, 0, 0, -1)).toBe(false);
  });

  it('gives the debt lanes a share of the widened tail cap and keeps the rest for the arrival', () => {
    expect(SETTLE_COVER_TAIL_LIMIT).toBe(6);
    expect(SETTLE_COVER_DEBT_TAIL_LIMIT).toBe(4);
    // The share leaves at least the live cap (2) free for arrival links.
    expect(SETTLE_COVER_TAIL_LIMIT - SETTLE_COVER_DEBT_TAIL_LIMIT).toBeGreaterThanOrEqual(2);
    const tails = (n: number, lane: number = P.BOOT_DEBT): number[] =>
      Array.from({ length: n }, () => lane);
    for (const priority of DEBT_LANES) {
      expect(gpuPrepSettleTailShareAdmits(priority, tails(3))).toBe(true);
      expect(gpuPrepSettleTailShareAdmits(priority, tails(4))).toBe(false);
      // BOOT_RESUME tails count against the same share as BOOT_DEBT tails.
      expect(
        gpuPrepSettleTailShareAdmits(priority, [...tails(2), ...tails(2, P.BOOT_RESUME)]),
      ).toBe(false);
      // Arrival tails in flight do not count against the debt's share.
      expect(
        gpuPrepSettleTailShareAdmits(priority, [...tails(3), P.LIVE_VIEW, P.VISIBLE_PREWARM]),
      ).toBe(true);
    }
    // An arrival candidate is bounded by the overall cap alone, however many
    // debt tails are in flight: the slots above the share are its own.
    for (const priority of ARRIVAL_LANES) {
      expect(gpuPrepSettleTailShareAdmits(priority, tails(4))).toBe(true);
    }
    // BACKGROUND is not a debt lane (the settle arm refuses it anyway).
    expect(gpuPrepSettleTailShareAdmits(P.BACKGROUND, tails(4))).toBe(true);
  });

  it('runs a debt unit wide only behind a settle curtain, serial live', () => {
    expect(gpuPrepDebtPieceWidth(false)).toBe(1);
    expect(gpuPrepDebtPieceWidth(true)).toBe(SETTLE_COVER_DEBT_PIECE_WIDTH);
    // A wider pool would only queue pieces the tail share parks.
    expect(SETTLE_COVER_DEBT_PIECE_WIDTH).toBe(SETTLE_COVER_DEBT_TAIL_LIMIT);
  });

  const debtAsk = (budget: ReturnType<typeof createGpuPrepBudget>, drained = false) =>
    budget.admit({
      kind: 'scene:0:1',
      cls: 'approaching',
      deferredFrames: 0,
      priority: P.BOOT_DEBT,
      cover: true,
      settle: true,
      arrivalDrained: drained,
    });
  const arrivalAsk = (budget: ReturnType<typeof createGpuPrepBudget>) =>
    budget.admit({
      kind: 'reveal-gate:1',
      cls: 'visible',
      deferredFrames: 0,
      priority: P.LIVE_VIEW,
      cover: true,
      settle: true,
    });

  it('debt floor: admits one debt unit every covered frame while the arrival keeps refilling', () => {
    const budget = budgetAt(16);
    budget.record('scene', 2);
    budget.record('reveal-gate', 2);
    const admittedAt: number[] = [];
    for (let frame = 0; frame < 6; frame++) {
      // The arrival never drains: a new unit every frame.
      expect(arrivalAsk(budget).admit).toBe(true);
      budget.spend(2);
      const first = debtAsk(budget);
      if (first.admit) {
        admittedAt.push(frame);
        budget.spend(2);
        // ONE unit per frame, never a burst in the same frame.
        expect(debtAsk(budget)).toMatchObject({ admit: false, reason: 'cover-not-arrival' });
      } else {
        expect(first.reason).toBe('cover-not-arrival');
      }
      budget.noteFrame(16);
    }
    // One unit every covered frame beside the arrival (the floor run is zero frames),
    // never a burst: the Phase 5 bench measured the old five-frame trickle leaving
    // seven of thirteen boot scene units to run live after the cap.
    expect(SETTLE_COVER_DEBT_FLOOR_FRAMES).toBe(0);
    expect(admittedAt).toEqual([0, 1, 2, 3, 4, 5]);
    expect(budget.snapshot().settleFloorAdmits).toBe(6);
  });

  it('debt floor: one piece per frame, never a second, and absent live', () => {
    const budget = budgetAt(16);
    budget.record('scene', 2);
    for (let frame = 0; frame < 5; frame++) {
      expect(debtAsk(budget)).toMatchObject({ admit: true, reason: 'settle-cover' });
      budget.spend(2);
      expect(debtAsk(budget)).toMatchObject({ admit: false, reason: 'cover-not-arrival' });
      budget.noteFrame(16);
    }
    expect(budget.snapshot().settleFloorAdmits).toBe(5);
    // Live (no cover): the ordinary budget decides and the floor never runs;
    // deferredFrames stays the only starvation clock there.
    const live = budgetAt(16);
    live.record('scene', 2);
    for (let i = 0; i < 10; i++) {
      live.admit({ kind: 'scene:0', cls: 'approaching', deferredFrames: 0, priority: P.BOOT_DEBT });
      live.noteFrame(16);
    }
    expect(live.snapshot().settleFloorAdmits).toBe(0);
  });

  it('debt floor: stays under the cover ceiling and keeps its run across a full frame', () => {
    const budget = budgetAt(16);
    budget.record('scene', 2);
    budget.spend(SETTLE_COVER_FRAME_CEILING_MS);
    expect(debtAsk(budget)).toMatchObject({ admit: false, reason: 'cover-ceiling' });
    budget.noteFrame(16);
    expect(debtAsk(budget)).toMatchObject({ admit: true, reason: 'settle-cover' });
    expect(budget.snapshot().settleFloorAdmits).toBe(1);
  });

  it('runs an over-ceiling unit only as the first of its frame, never beside another piece', () => {
    // A unit's synchronous part (one root's compileAsync prologue) cannot be
    // split, so the bound is the frame: it runs alone on a frame where nothing
    // has run yet, and is refused on any frame that already spent something.
    const budget = budgetAt(16);
    budget.record('huge', SETTLE_COVER_FRAME_CEILING_MS * 3);
    budget.record('reveal-gate', 1);
    const huge = () =>
      budget.admit({
        kind: 'huge:1',
        cls: 'approaching',
        deferredFrames: 0,
        priority: P.BOOT_DEBT,
        cover: true,
        settle: true,
        arrivalDrained: true,
      });
    expect(arrivalAsk(budget).admit).toBe(true);
    budget.spend(1);
    expect(huge()).toMatchObject({ admit: false, reason: 'cover-ceiling' });
    budget.noteFrame(16);
    expect(huge()).toMatchObject({ admit: true, reason: 'settle-cover' });
    budget.spend(SETTLE_COVER_FRAME_CEILING_MS * 3);
    expect(arrivalAsk(budget)).toMatchObject({ admit: false, reason: 'cover-ceiling' });
  });
});
