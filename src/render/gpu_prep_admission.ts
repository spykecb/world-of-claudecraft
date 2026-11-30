// The adapter between the two halves of GPU-preparation pacing: the queue's
// admission seam (background_gpu_queue.ts, which knows a candidate only by its
// label and priority) and the budget core (gpu_prep_budget_core.ts, which
// decides in terms of a cost KIND and an admission CLASS).
//
// It is deliberately the only place the two vocabularies meet, so the queue
// never learns what a class is and the core never learns what a queue unit is.
import { arrivalCoverActive, arrivalHeldImminentKeys, arrivalSettleActive } from './arrival_cover';
import { assetLoadCounts, createAssetLoadCounts } from './assets/loader';
import {
  createGpuLanePending,
  type GpuLanePending,
  type GpuWorkAdmission,
} from './background_gpu_queue';
import { contextRestorePacingActive } from './context_restore_hold';
import {
  type GpuPrepBudget,
  gpuPrepArrivalDrained,
  gpuPrepClassForPriority,
  gpuPrepCoverAdmits,
  gpuPrepIsDebtLane,
  gpuPrepKindOfLabel,
  gpuPrepSettleTailShareAdmits,
  SETTLE_COVER_TAIL_LIMIT,
} from './gpu_prep_budget_core';
import {
  linkHeldSinceLastFrame,
  linkHoldsCandidate,
  noteLinkFrame,
  noteLinkFrameEnded,
} from './link_frame_ledger';

/**
 * The settle arm's outside-arrival reading (gpuPrepArrivalDrained
 * `arrivalOutsidePending`) from the renderer's own readouts: the missing views
 * of the last candidate scan (view_candidate_scan_core.ts; the list is bounded
 * by the view create range, the same list the settle verdict counts as
 * `viewsMissing`) plus the DEMAND asset loads waiting or on the wire (the
 * verdict's `assetDemandPending`; a background load is nobody's arrival). Read
 * at most once per frame, lazily, and only while a settle curtain weighs a debt
 * candidate. Non-allocating: one count object for the provider's life.
 *
 * Only candidates the next create pass would ATTEMPT count (`retryGate`, the
 * renderer's view-create retry gate, the same `canAttempt(id, 'view', now)` its
 * create loop asks): a view whose build failed sits out its cooldown in the list,
 * and counting it held the drain open for the whole curtain, so the debt crawled
 * at the progress floor (the Phase 5 render review). The verdict still sees such a
 * view as `view-missing`; only the debt's order stops waiting on it.
 */
export function arrivalOutsideWorkOf(
  viewCandidates: () => ArrayLike<{ id: number }>,
  retryGate?: { canAttempt(entityId: number, slot: string, now: number): boolean },
): () => number {
  const loads = createAssetLoadCounts();
  return () => {
    assetLoadCounts(loads);
    const list = viewCandidates();
    const now = performance.now();
    let views = 0;
    for (let i = 0; i < list.length; i++) {
      if (!retryGate || retryGate.canAttempt(list[i].id, 'view', now)) views++;
    }
    return views + loads.demandWaiting + loads.demandActive;
  };
}

/** Wrap a budget as the queue's admission: label to kind, priority to class,
 *  and a spend that both LEARNS the piece's real cost and charges the frame.
 *  The deferred link pacing (link_frame_ledger.ts) answers first: while issued
 *  links still owe frames, or the frame's own task is still running, a unit of a
 *  kind known to link waits for the gap after a frame that owes none, whatever
 *  the budget would say (so `?prep=legacy` keeps it), and that wait does not
 *  age it toward the budget's starvation bound. */
export function createGpuPrepAdmission(
  budget: GpuPrepBudget,
  /** Arrival work the queue cannot see (a view not built yet, a model still
   *  loading), for the settle arm's drained test; absent reads zero, the
   *  historical queue-only answer. The renderer passes `arrivalOutsideWorkOf`. */
  arrivalOutsideWork?: () => number,
): GpuWorkAdmission {
  // The settle cover's arrival-first rule, read at most ONCE per frame, only
  // while a settle curtain is up, and only when a debt candidate asks (reading
  // the lanes walks the queue's pending set). Read lazily rather than at the
  // frame's start, so the arrival units queued during the frame are counted
  // before any debt is weighed against them. The frame keeps the answer: a
  // drain seen mid-frame admits the debt from the next frame.
  const lanes = createGpuLanePending();
  let pendingByLaneOf: ((out: GpuLanePending) => GpuLanePending) | undefined;
  let arrivalTailsOf: (() => number) | undefined;
  let drainedRead = false;
  let arrivalDrained = false;
  const arrivalDrainedThisFrame = (): boolean => {
    if (!drainedRead) {
      drainedRead = true;
      arrivalDrained =
        pendingByLaneOf !== undefined &&
        gpuPrepArrivalDrained(
          pendingByLaneOf(lanes),
          arrivalHeldImminentKeys(),
          arrivalTailsOf?.() ?? 0,
          arrivalOutsideWork?.() ?? 0,
        );
    }
    return arrivalDrained;
  };
  return {
    noteFrame(pendingByLane, arrivalTailsInFlight): boolean {
      pendingByLaneOf = pendingByLane;
      arrivalTailsOf = arrivalTailsInFlight;
      drainedRead = false;
      return noteLinkFrame();
    },
    frameEnded(): void {
      noteLinkFrameEnded();
    },
    tailLimit(): number | undefined {
      // Behind a settle curtain the drain is bound by the released-tail cap, and
      // no live frame waits behind the driver's link queue: widen it, bounded.
      return arrivalSettleActive() ? SETTLE_COVER_TAIL_LIMIT : undefined;
    },
    tailShareAdmits(priority, tailPriorities): boolean {
      // Inside the widened cap the debt lanes get a share of their own, so the
      // slots above it stay free for an arrival link that comes late. Live
      // (the arm down) there is no share: the queue's own cap of 2 rules alone.
      return !arrivalSettleActive() || gpuPrepSettleTailShareAdmits(priority, tailPriorities);
    },
    admit(candidate): boolean {
      const cls = gpuPrepClassForPriority(candidate.priority);
      if (linkHoldsCandidate(candidate.label, cls === 'actionable')) return false;
      // Under the arrival curtain there is no frame to protect: the player is
      // looking at a loading screen, and every unit admitted now is one that
      // does not link inside a live frame after it lifts. The budget still
      // decides, but on the COVER rule rather than on headroom
      // (gpuPrepCoverAdmits): free admission for everything is what starved
      // the arrival, because the boot-debt and background lanes drained at
      // full speed ahead of the very keys the camera landed among. The boot
      // cover has its own pacing lane and does not come through here. A
      // SETTLE curtain (arrivalSettleActive) runs the settle arm instead:
      // the same order, then the debt once the arrival has drained, under the
      // cover's frame ceiling.
      const settle = arrivalSettleActive();
      return budget.admit({
        kind: gpuPrepKindOfLabel(candidate.label),
        cls,
        deferredFrames: candidate.deferredFrames,
        cover: arrivalCoverActive(),
        coverPaced: contextRestorePacingActive(),
        priority: candidate.priority,
        settle,
        arrivalDrained:
          settle && gpuPrepIsDebtLane(candidate.priority) && arrivalDrainedThisFrame(),
      }).admit;
    },
    agesDeferral(candidate): boolean {
      // A link hold is a wait for the GPU process, not for headroom: ageing it
      // would make the unit starvation-admissible, past the budget's headroom,
      // the moment the hold lifts (link_frame_ledger.ts).
      if (linkHeldSinceLastFrame(candidate.label)) return false;
      // A `cover-not-arrival` refusal is not a wait for headroom: the unit is
      // refused because the curtain's budget belongs to the arrival, and it
      // will be reconsidered on its own terms the moment the cover drops.
      // Ageing it meanwhile ticked deferredFrames through the whole curtain,
      // so at the drop every BOOT_DEBT / BACKGROUND / BOOT_RESUME unit was
      // already past maxDeferFrames and admitted as `starvation` on the first
      // live frame: the entire debt lane, unpaced, into the frame the player
      // just got back.
      if (!arrivalCoverActive()) return true;
      // Under a SETTLE curtain nothing ages: its refusals are either the
      // arrival-first order or the cover's frame ceiling, and the first unit of
      // every frame runs, so nothing there starves. An aged ceiling refusal
      // would reach the drop past maxDeferFrames and admit as `starvation`,
      // the same burst the rule above exists to prevent.
      if (arrivalSettleActive()) return false;
      return gpuPrepCoverAdmits(candidate.priority);
    },
    spend(syncMs, label): void {
      // Record BEFORE spending: both are per-piece bookkeeping, but only the
      // record survives the frame, and it is what prices the next candidate of
      // this kind rather than the unknown prior.
      budget.record(gpuPrepKindOfLabel(label), syncMs);
      budget.spend(syncMs);
    },
  };
}
