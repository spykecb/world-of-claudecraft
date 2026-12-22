// The adapter between the queue's admission seam and the budget core
// (src/render/gpu_prep_admission.ts). Its whole job is translation, so these
// cases pin the translation: label to cost KIND, priority to admission CLASS,
// and a spend that both learns the piece's cost and charges the frame.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerRevealGateForArrival,
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalSettle,
} from '../src/render/arrival_cover';
import {
  createBackgroundGpuQueue,
  createGpuLanePending,
  GPU_WORK_PRIORITY,
  type GpuLanePending,
} from '../src/render/background_gpu_queue';
import {
  resetContextRestoreHoldForTest,
  setContextRestorePacing,
} from '../src/render/context_restore_hold';
import { arrivalOutsideWorkOf, createGpuPrepAdmission } from '../src/render/gpu_prep_admission';
import {
  createGpuPrepBudget,
  SETTLE_COVER_DEBT_TAIL_LIMIT,
  SETTLE_COVER_TAIL_LIMIT,
} from '../src/render/gpu_prep_budget_core';
import {
  armLinkPacing,
  noteLink,
  resetLinkPacingForTests,
  setLinkPacingEnabled,
} from '../src/render/link_frame_ledger';

// The loader's counters are the outside-work reading's other half; Node has no loads of its own.
const loads = { demandWaiting: 0, demandActive: 0, backgroundWaiting: 0, backgroundActive: 0 };
vi.mock('../src/render/assets/loader', () => ({
  createAssetLoadCounts: () => ({ ...loads }),
  assetLoadCounts: (out: typeof loads) => Object.assign(out, loads),
}));

afterEach(() => {
  resetArrivalCoverForTest();
  resetContextRestoreHoldForTest();
  resetLinkPacingForTests();
});

describe('createGpuPrepAdmission', () => {
  it('admits an actionable-priority candidate whatever the frame costs', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(90);

    expect(
      admission.admit({
        label: 'live-gate:target',
        priority: GPU_WORK_PRIORITY.ACTIONABLE_VIEW,
        deferredFrames: 0,
      }),
    ).toBe(true);
    expect(budget.snapshot().decisions['actionable-floor']).toBe(1);
  });

  it('prices a candidate by its label KIND, so every piece of a family shares one estimate', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7, minSliceMs: 1.5 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(16.7);

    // The first piece of an unmeasured kind rides the first-sample slot and
    // teaches the ledger what the kind costs...
    expect(
      admission.admit({
        label: 'reveal-gate:tavern:1',
        priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
        deferredFrames: 0,
      }),
    ).toBe(true);
    admission.spend(40, 'reveal-gate:tavern:1');
    expect(budget.snapshot().kinds).toEqual([{ kind: 'reveal-gate', emaMs: 40, samples: 1 }]);

    // ...so a DIFFERENT instance of the same family is priced by it, not by
    // the unknown prior, and 40 ms does not fit a frame already at its target.
    // The frame's one progress slot goes to the first approaching piece; the
    // next one of the family is refused on the headroom.
    budget.noteFrame(16.7);
    budget.spend(0.1);
    expect(
      admission.admit({
        label: 'reveal-gate:forge:7',
        priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
        deferredFrames: 0,
      }),
    ).toBe(true);
    expect(
      admission.admit({
        label: 'reveal-gate:forge:8',
        priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
        deferredFrames: 0,
      }),
    ).toBe(false);
    expect(budget.snapshot().decisions['no-headroom']).toBe(1);
  });

  it('maps a background priority onto the cosmetic class, which pressure defers', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(8);
    budget.record('touch', 0.2);
    budget.notePressure(true);

    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.BACKGROUND,
        deferredFrames: 0,
      }),
    ).toBe(false);
    expect(budget.snapshot().decisions.pressure).toBe(1);
    // The same piece for a LIVE view is the 'visible' class, which pressure
    // never touches: a graphics knob may not delay what a player reacts to.
    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.LIVE_VIEW,
        deferredFrames: 0,
      }),
    ).toBe(true);
  });

  it('honours the starvation bound the queue counts for it', () => {
    const budget = createGpuPrepBudget({
      targetFrameMs: 16.7,
      maxDeferFrames: 4,
      cosmeticMaxDeferFrames: 6,
    });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(60);
    budget.spend(0.1);
    budget.record('touch', 99);

    // BACKGROUND is cosmetic: its own, longer bound applies.
    const candidate = { label: 'touch:program', priority: GPU_WORK_PRIORITY.BACKGROUND };
    expect(admission.admit({ ...candidate, deferredFrames: 4 })).toBe(false);
    expect(admission.admit({ ...candidate, deferredFrames: 6 })).toBe(true);
    // VISIBLE_PREWARM is approaching: the general bound. Its per-frame
    // progress slot comes first, so consume it and let the bound be what the
    // two arms below actually test.
    const approaching = { label: 'touch:program', priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM };
    expect(admission.admit({ ...approaching, deferredFrames: 0 })).toBe(true);
    expect(admission.admit({ ...approaching, deferredFrames: 3 })).toBe(false);
    expect(admission.admit({ ...approaching, deferredFrames: 4 })).toBe(true);
    expect(budget.snapshot().decisions.starvation).toBe(2);
  });

  it('spends the frame it charges, so a second piece sees the smaller headroom', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 30, minSliceMs: 1 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(20);
    expect(budget.headroomMs()).toBe(10);

    admission.spend(4, 'touch:program');

    expect(budget.headroomMs()).toBe(6);
    expect(budget.predictMs('touch:anything')).toBe(4);
  });

  it('admits everything while the legacy kill switch is on, and keeps learning', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(120);
    budget.setLegacy(true);

    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.BOOT_RESUME,
        deferredFrames: 0,
      }),
    ).toBe(true);
    admission.spend(3, 'touch:program');

    const snapshot = budget.snapshot();
    expect(snapshot.decisions.legacy).toBe(1);
    expect(snapshot.kinds).toEqual([{ kind: 'touch', emaMs: 3, samples: 1 }]);
  });
  it('under the arrival curtain admits the arrival lanes and refuses the debt ones', () => {
    // The frame behind a loading screen is not a frame to protect, but it is
    // not a frame to give away either: free admission for everything is what
    // starved the arrival, because the boot-debt and background lanes drained
    // at full speed ahead of the very keys the camera landed among (measured
    // at an online entry: after a full second of hold, 0 of 1 roots ready on
    // every band key and 0 of 12 on the town).
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7, minSliceMs: 1 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(120);
    budget.record('touch', 40);
    budget.record('reveal-gate', 40);
    const debt = {
      label: 'reveal-gate:tavern',
      priority: GPU_WORK_PRIORITY.BOOT_DEBT,
      deferredFrames: 0,
    };
    const imminentPiece = {
      label: 'touch:program',
      priority: GPU_WORK_PRIORITY.TAIL_PIECE,
      deferredFrames: 0,
    };
    const imminentLink = {
      label: 'reveal-gate:tavern',
      priority: GPU_WORK_PRIORITY.LIVE_VIEW,
      deferredFrames: 0,
    };

    setArrivalCover(true);
    // An imminent key's LINK and its tail PIECES both get through, which is
    // the whole point: a held key settles on its pieces, not on its link.
    expect(admission.admit(imminentLink)).toBe(true);
    expect(admission.admit(imminentPiece)).toBe(true);
    // The debt and background lanes wait for the lift.
    expect(admission.admit(debt)).toBe(false);
    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.BACKGROUND,
        deferredFrames: 0,
      }),
    ).toBe(false);
    const covered = budget.snapshot();
    expect(covered.decisions.cover).toBe(2);
    expect(covered.decisions['cover-not-arrival']).toBe(2);
    // The frame budget was not consulted at all, so its per-frame slots are
    // still there for the frames that do need them.
    expect(covered.decisions['first-sample']).toBe(0);
    expect(covered.decisions['no-headroom']).toBe(0);

    // Learning still happens under the cover, in the spend.
    admission.spend(3, 'touch:program');
    expect(budget.snapshot().kinds).toContainEqual({ kind: 'touch', emaMs: 28.9, samples: 2 });

    // Off the cover, the ordinary frame budget is back in charge.
    setArrivalCover(false);
    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.BACKGROUND,
        deferredFrames: 0,
      }),
    ).toBe(false);
    expect(budget.snapshot().decisions['no-headroom']).toBe(1);
  });

  it('stops the deferral clock for exactly the lanes the cover refuses', () => {
    // A `cover-not-arrival` refusal is not a wait for headroom, so it must not
    // age: ticking deferredFrames through a whole curtain left every
    // BOOT_DEBT / BACKGROUND / BOOT_RESUME unit past maxDeferFrames, and the
    // first live frame after the drop admitted the entire debt lane on
    // `starvation`.
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    const ages = (priority: number): boolean =>
      admission.agesDeferral?.({ label: 'touch:program', priority, deferredFrames: 0 }) ?? true;

    setArrivalCover(true);
    expect(ages(GPU_WORK_PRIORITY.BOOT_DEBT)).toBe(false);
    expect(ages(GPU_WORK_PRIORITY.BACKGROUND)).toBe(false);
    expect(ages(GPU_WORK_PRIORITY.BOOT_RESUME)).toBe(false);
    // The lanes the cover ADMITS never reach the ageing question refused, but
    // if the frame budget refuses one of them it is an ordinary wait.
    expect(ages(GPU_WORK_PRIORITY.TAIL_PIECE)).toBe(true);
    expect(ages(GPU_WORK_PRIORITY.LIVE_VIEW)).toBe(true);
    expect(ages(GPU_WORK_PRIORITY.VISIBLE_PREWARM)).toBe(true);
    expect(ages(GPU_WORK_PRIORITY.ACTIONABLE_VIEW)).toBe(true);

    // Cover off, every lane ages again: the pause belongs to the curtain, not
    // to the priority.
    setArrivalCover(false);
    for (const priority of Object.values(GPU_WORK_PRIORITY)) expect(ages(priority)).toBe(true);
  });

  it('the cover never overrules the legacy kill switch', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(120);
    budget.setLegacy(true);
    setArrivalCover(true);
    expect(
      admission.admit({
        label: 'touch:program',
        priority: GPU_WORK_PRIORITY.BOOT_DEBT,
        deferredFrames: 0,
      }),
    ).toBe(true);
    expect(budget.snapshot().decisions.legacy).toBe(1);
    expect(budget.snapshot().decisions['cover-not-arrival']).toBe(0);
  });
});

describe('createGpuPrepAdmission under a context restore hold', () => {
  it('paces what the cover admits: a spent frame refuses the next restore unit, a curtain would not', () => {
    const run = (hold: boolean): boolean[] => {
      const budget = createGpuPrepBudget({ targetFrameMs: 16.7, minSliceMs: 1.5 });
      const admission = createGpuPrepAdmission(budget);
      budget.noteFrame(16.7);
      setArrivalCover(true);
      if (hold) setContextRestorePacing(true);
      const candidate = {
        label: 'restore-link:context-restore-visible:0',
        priority: GPU_WORK_PRIORITY.VISIBLE_PREWARM,
        deferredFrames: 0,
      };
      const first = admission.admit(candidate);
      admission.spend(40, candidate.label);
      const second = admission.admit(candidate);
      // Debt waits for the end of the hold either way.
      const debt = admission.admit({ ...candidate, priority: GPU_WORK_PRIORITY.BOOT_DEBT });
      setArrivalCover(false);
      resetContextRestoreHoldForTest();
      return [first, second, debt];
    };
    expect(run(true)).toEqual([true, false, false]);
    expect(run(false)).toEqual([true, true, false]);
  });
});

describe('createGpuPrepAdmission link pacing', () => {
  it('answers before the budget, so the legacy kill switch keeps it, and pays back on the queue frame', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(8);
    budget.setLegacy(true);
    setLinkPacingEnabled(true);
    armLinkPacing();
    noteLink(1, 'live-gate:wolf');
    const reveal = {
      label: 'live-gate:boar',
      priority: GPU_WORK_PRIORITY.LIVE_VIEW,
      deferredFrames: 0,
    };

    expect(admission.admit(reveal)).toBe(false);
    // the budget was never asked: the refusal is the pacing's
    expect(budget.snapshot().decisions.legacy).toBe(0);
    // the actionable floor still goes, and a kind that never linked is free
    expect(admission.admit({ ...reveal, priority: GPU_WORK_PRIORITY.ACTIONABLE_VIEW })).toBe(true);
    expect(admission.admit({ ...reveal, label: 'upload:chunk' })).toBe(true);

    // the frame's start pays the link back, but its task is still open: a
    // link issued now would sit in front of this frame's present
    expect(admission.noteFrame?.()).toBe(true);
    expect(admission.admit(reveal)).toBe(false);
    admission.frameEnded?.();
    expect(admission.admit(reveal)).toBe(true);
  });

  it('does not age a candidate the link hold refused, and ages a budget refusal as before', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    budget.noteFrame(8);
    setLinkPacingEnabled(true);
    armLinkPacing();
    noteLink(2, 'live-gate:wolf');
    const held = {
      label: 'live-gate:boar',
      priority: GPU_WORK_PRIORITY.LIVE_VIEW,
      deferredFrames: 0,
    };
    const other = { ...held, label: 'reveal-gate:tavern:1' };

    expect(admission.admit(held)).toBe(false);
    // the queue pays the frame back, then asks about ageing each refusal
    admission.noteFrame?.();
    expect(admission.agesDeferral?.(held)).toBe(false);
    expect(admission.agesDeferral?.(other)).toBe(true);
  });
});

describe('createGpuPrepAdmission under a SETTLE curtain', () => {
  const lanesWith = (over: Partial<GpuLanePending> = {}) => {
    const reads: number[] = [];
    const fill = (out: GpuLanePending): GpuLanePending => {
      reads.push(1);
      Object.assign(out, createGpuLanePending(), over);
      return out;
    };
    return { fill, reads };
  };
  const debt = {
    label: 'programs.compile-post-paint:1',
    priority: GPU_WORK_PRIORITY.BOOT_DEBT,
    deferredFrames: 0,
  };
  const resume = { ...debt, label: 'resume:props', priority: GPU_WORK_PRIORITY.BOOT_RESUME };
  const background = { ...debt, label: 'preview:1', priority: GPU_WORK_PRIORITY.BACKGROUND };
  const arrival = {
    label: 'reveal-gate:tavern:1',
    priority: GPU_WORK_PRIORITY.LIVE_VIEW,
    deferredFrames: 0,
  };
  const settleUp = () => {
    setArrivalCover(true);
    setArrivalSettle(true);
  };

  it('holds the debt while an arrival lane is still pending, then runs it once it drains', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    for (const kind of ['programs.compile-post-paint', 'resume', 'reveal-gate']) {
      budget.record(kind, 1);
    }
    const admission = createGpuPrepAdmission(budget);
    settleUp();
    // The progress floor lets ONE debt piece through every covered frame
    // (the progress floor); the drain rule decides the rest.
    const spendFloor = () => expect(admission.admit(debt)).toBe(true);
    for (const lane of ['actionableView', 'liveView', 'visiblePrewarm', 'tailPiece'] as const) {
      budget.noteFrame(16);
      admission.noteFrame?.(lanesWith({ [lane]: 1 }).fill);
      spendFloor();
      expect(admission.admit(debt)).toBe(false);
      expect(admission.admit(resume)).toBe(false);
      // The arrival itself is never held behind its own drain.
      expect(admission.admit(arrival)).toBe(true);
    }
    // An arrival link in flight (a released tail) has left its lane but is
    // still the arrival's: the debt waits for it too.
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill, () => 1);
    spendFloor();
    expect(admission.admit(debt)).toBe(false);
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill, () => 0);
    expect(admission.admit(debt)).toBe(true);
    // Drained: past the floor's one piece, the order admits more.
    expect(admission.admit(debt)).toBe(true);
    expect(admission.admit(resume)).toBe(true);
    // BACKGROUND is cosmetic and endless: still refused.
    expect(admission.admit(background)).toBe(false);
  });

  it('holds the debt while an imminent reveal key is held, whatever the lanes say', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    let imminent = 1;
    const gate = { heldImminentKeys: () => imminent, heldKeys: () => imminent };
    registerRevealGateForArrival(gate);
    settleUp();
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill);
    // The floor's one piece this frame (an unmeasured kind: its first sample).
    expect(admission.admit(debt)).toBe(true);
    expect(admission.admit(debt)).toBe(false);
    imminent = 0;
    // Judged on the frame's reading: the drain is seen on the next frame.
    expect(admission.admit(debt)).toBe(false);
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill);
    expect(admission.admit(debt)).toBe(true);
  });

  it('reads the lanes only under a settle curtain, for a debt candidate, once per frame', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    const lanes = lanesWith();
    admission.noteFrame?.(lanes.fill);
    admission.admit(debt);
    setArrivalCover(true);
    admission.noteFrame?.(lanes.fill);
    admission.admit(debt);
    // The settle flag alone, with the cover down, is inert.
    setArrivalCover(false);
    setArrivalSettle(true);
    admission.noteFrame?.(lanes.fill);
    admission.admit(debt);
    expect(lanes.reads).toEqual([]);
    setArrivalCover(true);
    admission.noteFrame?.(lanes.fill);
    // An arrival candidate never needs the reading.
    admission.admit(arrival);
    expect(lanes.reads).toEqual([]);
    admission.admit(debt);
    admission.admit(resume);
    admission.admit(debt);
    expect(lanes.reads).toEqual([1]);
    admission.noteFrame?.(lanes.fill);
    admission.admit(debt);
    expect(lanes.reads).toEqual([1, 1]);
  });

  it('keeps the plain cover rule when the curtain is not a settle curtain', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    setArrivalCover(true);
    admission.noteFrame?.(lanesWith().fill);
    expect(admission.admit(debt)).toBe(false);
    expect(admission.admit(resume)).toBe(false);
  });

  it('widens the released-tail cap only while a settle curtain is up', () => {
    const admission = createGpuPrepAdmission(createGpuPrepBudget({ targetFrameMs: 16.7 }));
    expect(admission.tailLimit?.()).toBeUndefined();
    setArrivalCover(true);
    // A plain cover (a context restore, a non-settle arrival) keeps the live cap.
    expect(admission.tailLimit?.()).toBeUndefined();
    setArrivalSettle(true);
    expect(admission.tailLimit?.()).toBe(SETTLE_COVER_TAIL_LIMIT);
    // Bounded, not lifted: what is in flight at the lift is what the first live
    // frames wait behind.
    expect(SETTLE_COVER_TAIL_LIMIT).toBe(6);
    setArrivalSettle(false);
    expect(admission.tailLimit?.()).toBeUndefined();
    // The settle arm with the cover down is inert: the live cap again.
    setArrivalCover(false);
    setArrivalSettle(true);
    expect(admission.tailLimit?.()).toBeUndefined();
    setArrivalSettle(false);
  });

  it('never ages a refusal under the settle curtain, so the drop starts no starvation burst', () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const admission = createGpuPrepAdmission(budget);
    settleUp();
    admission.noteFrame?.(lanesWith({ liveView: 1 }).fill);
    for (const candidate of [debt, resume, background, arrival]) {
      expect(admission.agesDeferral?.(candidate)).toBe(false);
    }
  });

  it('drains a real queue: every arrival unit runs before the first debt unit', async () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    const order: string[] = [];
    const queue = createBackgroundGpuQueue({ admission: createGpuPrepAdmission(budget) });
    settleUp();
    queue.noteFrame(0);
    const unit = (priority: number, label: string) =>
      queue.run(
        () => {
          order.push(label);
        },
        priority,
        label,
      );
    const done = [
      unit(GPU_WORK_PRIORITY.BOOT_DEBT, 'debt:1'),
      unit(GPU_WORK_PRIORITY.BOOT_RESUME, 'resume:1'),
      unit(GPU_WORK_PRIORITY.LIVE_VIEW, 'live:1'),
      unit(GPU_WORK_PRIORITY.VISIBLE_PREWARM, 'warm:1'),
    ];
    for (let frame = 1; frame < 12 && order.length < 4; frame++) {
      for (let i = 0; i < 12; i++) await Promise.resolve();
      budget.noteFrame(100);
      queue.noteFrame(frame * 100);
    }
    await Promise.all(done);
    expect(order.slice(0, 2).sort()).toEqual(['live:1', 'warm:1']);
    expect(order.slice(2).sort()).toEqual(['debt:1', 'resume:1']);
  });

  it('keeps the debt waiting while arrival work outside the queue is pending', () => {
    // A view not built yet and a model still loading have queued nothing: the
    // lanes read empty, but the arrival is not drained.
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    budget.record('programs.compile-post-paint', 1);
    let outside = 2;
    const admission = createGpuPrepAdmission(budget, () => outside);
    settleUp();
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill, () => 0);
    // The floor's one piece, then the outside work holds the rest.
    expect(admission.admit(debt)).toBe(true);
    expect(admission.admit(debt)).toBe(false);
    outside = 0;
    budget.noteFrame(16);
    admission.noteFrame?.(lanesWith().fill, () => 0);
    expect(admission.admit(debt)).toBe(true);
    expect(admission.admit(debt)).toBe(true);
  });

  it('reads the outside work as missing views plus demand asset loads', () => {
    let candidates: { id: number }[] = [{ id: 1 }, { id: 2 }];
    const outside = arrivalOutsideWorkOf(() => candidates);
    expect(outside()).toBe(2);
    candidates = [];
    expect(outside()).toBe(0);
    // Demand loads belong to the arrival, waiting or in flight; background ones never do.
    Object.assign(loads, { demandWaiting: 2, demandActive: 1, backgroundActive: 9 });
    try {
      expect(outside()).toBe(3);
      candidates = [{ id: 1 }];
      expect(outside()).toBe(4);
    } finally {
      Object.assign(loads, { demandWaiting: 0, demandActive: 0, backgroundActive: 0 });
    }
  });

  it('a view sitting out its retry cooldown never holds the drain open', () => {
    // A failed build stays in the candidate list for its cooldown; counted, it held
    // the debt at the progress floor for the whole curtain (Phase 5 render review).
    const candidates = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const cooling = new Set([2, 3]);
    const asked: string[] = [];
    const gate = {
      canAttempt: (id: number, slot: string) => {
        asked.push(slot);
        return !cooling.has(id);
      },
    };
    const outside = arrivalOutsideWorkOf(() => candidates, gate);
    expect(outside()).toBe(1);
    cooling.add(1);
    expect(outside()).toBe(0);
    // The create loop's own slot, so the reading and the loop agree on who is cooling.
    expect(new Set(asked)).toEqual(new Set(['view']));
  });

  it('gives the debt a share of the widened cap only while a settle curtain is up', () => {
    const admission = createGpuPrepAdmission(createGpuPrepBudget({ targetFrameMs: 16.7 }));
    const full = Array.from({ length: SETTLE_COVER_DEBT_TAIL_LIMIT }, () => debt.priority);
    // Live: no share, the queue's own cap rules alone.
    expect(admission.tailShareAdmits?.(debt.priority, full)).toBe(true);
    setArrivalCover(true);
    expect(admission.tailShareAdmits?.(debt.priority, full)).toBe(true);
    setArrivalSettle(true);
    expect(admission.tailShareAdmits?.(debt.priority, full)).toBe(false);
    expect(admission.tailShareAdmits?.(resume.priority, full)).toBe(false);
    expect(admission.tailShareAdmits?.(debt.priority, full.slice(1))).toBe(true);
    // An arrival link is never held by the debt's share.
    expect(admission.tailShareAdmits?.(arrival.priority, full)).toBe(true);
    setArrivalSettle(false);
    expect(admission.tailShareAdmits?.(debt.priority, full)).toBe(true);
  });

  it('drains a real queue: debt tails stop at their share, arrival tails fill the rest', async () => {
    const budget = createGpuPrepBudget({ targetFrameMs: 16.7 });
    budget.record('scene', 1);
    budget.record('reveal-gate', 1);
    const queue = createBackgroundGpuQueue({ admission: createGpuPrepAdmission(budget) });
    settleUp();
    const settles: (() => void)[] = [];
    const tailUnit = (priority: number, label: string) =>
      queue.run(
        () =>
          new Promise<void>((resolve) => {
            settles.push(resolve);
          }),
        priority,
        label,
        { releaseTail: true },
      );
    const flush = async () => {
      for (let i = 0; i < 24; i++) await Promise.resolve();
    };
    const runs = Array.from({ length: 8 }, (_, i) =>
      tailUnit(GPU_WORK_PRIORITY.BOOT_DEBT, `scene:0:${i}`),
    );
    queue.noteFrame(0);
    // Frames under the ceiling until the debt reaches its share.
    for (let frame = 1; frame < 10; frame++) {
      await flush();
      budget.noteFrame(100);
      queue.noteFrame(frame * 100);
    }
    await flush();
    const labels = () => queue.stats().waitingTails.map((tail) => tail.label);
    expect(labels().filter((label) => label.startsWith('scene:'))).toHaveLength(
      SETTLE_COVER_DEBT_TAIL_LIMIT,
    );
    // A late arrival link still gets the slots above the share.
    runs.push(tailUnit(GPU_WORK_PRIORITY.LIVE_VIEW, 'reveal-gate:late:0'));
    runs.push(tailUnit(GPU_WORK_PRIORITY.LIVE_VIEW, 'reveal-gate:late:1'));
    await flush();
    budget.noteFrame(100);
    queue.noteFrame(1000);
    await flush();
    expect(labels().filter((label) => label.startsWith('reveal-gate:'))).toHaveLength(2);
    expect(labels()).toHaveLength(SETTLE_COVER_TAIL_LIMIT);
    // The curtain lifts: the live cap of 2 is back, the tails in flight drain
    // and nothing new starts until fewer than two remain.
    setArrivalSettle(false);
    setArrivalCover(false);
    for (const done of settles.splice(0, 3)) done();
    await flush();
    budget.noteFrame(16);
    queue.noteFrame(1100);
    await flush();
    expect(queue.stats().waitingTails.length).toBe(3);
    while (settles.length > 0 || queue.stats().waitingTails.length > 0) {
      for (const done of settles.splice(0)) done();
      await flush();
      budget.noteFrame(16);
      queue.noteFrame(1200);
      await flush();
    }
    await Promise.all(runs);
  });
});
