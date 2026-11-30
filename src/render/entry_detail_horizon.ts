// Stateful adapter for the pure post-entry detail-horizon admission policy.
// Renderer supplies readiness samples; this object owns the reveal reset and
// monotone ring state so the coordinator carries no policy bookkeeping.

import {
  advanceEntryDetailHorizon,
  createEntryDetailHorizonState,
  ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS,
  ENTRY_DETAIL_HORIZON_SHED_MS,
  ENTRY_DETAIL_HORIZON_STEPS,
  type EntryDetailHorizonState,
  entryDetailHorizonHeadroomMs,
  entryDetailHorizonRemainingSteps,
  entrySceneryCullFar,
} from './entry_detail_horizon_core';
import { type InitialFrameCompileRecord, initialFrameDeferral } from './initial_frame_core';

export interface EntryDetailHorizonSample {
  enabled: boolean;
  targetFar: number;
  compileReady: boolean;
  terrainReadyFar: number;
  frameMs: number;
  externallyPaced?: boolean;
  covered?: boolean;
  shedExempt?: boolean;
}

export type EntryDetailHorizonHoldReason =
  | 'inactive'
  | 'compile-debt'
  | 'terrain'
  | 'frame'
  | 'stabilizing'
  | 'advanced'
  | 'complete';

export interface EntryDetailHorizonSnapshot {
  active: boolean;
  cap: number;
  /** The ring the reveal-gated scenery culled at this frame (`sceneryCullFar`),
   *  null once the horizon is inactive. Distinct from `cap`: before the far
   *  stand-in is complete the horizon cannot tick and `cap` reads the target,
   *  while scenery already culls at the open ring. */
  sceneryCap: number | null;
  targetFar: number;
  nextCap: number | null;
  stableFrames: number;
  armedAtMs: number | null;
  holdReason: EntryDetailHorizonHoldReason;
  transitions: { from: number; to: number; atMs: number }[];
}

export class EntryDetailHorizonAdmission {
  private state: EntryDetailHorizonState;
  private active = false;
  private compileSettled = false;
  private demand: number;
  private armedAtMs: number | null = null;
  private holdReason: EntryDetailHorizonHoldReason = 'inactive';
  private liveTargetFar: number;
  // Fed frame time left in the post-cover reveal grace (0 outside it).
  private revealGraceLeftMs = 0;
  private readonly transitions: { from: number; to: number; atMs: number }[] = [];

  constructor(
    private readonly targetFar: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.state = createEntryDetailHorizonState(targetFar);
    this.demand = targetFar;
    this.liveTargetFar = targetFar;
  }

  arm(liveFar: number, enabled: boolean): number {
    if (!enabled) {
      this.active = false;
      this.compileSettled = false;
      this.demand = liveFar;
      this.armedAtMs = null;
      this.holdReason = 'inactive';
      this.transitions.length = 0;
      this.revealGraceLeftMs = 0;
      this.liveTargetFar = this.targetFar;
      return liveFar;
    }
    this.state = createEntryDetailHorizonState(this.targetFar);
    this.active = !this.state.complete;
    this.compileSettled = false;
    this.demand = this.state.cap;
    this.armedAtMs = this.now();
    this.holdReason = this.active ? 'stabilizing' : 'complete';
    this.transitions.length = 0;
    this.revealGraceLeftMs = 0;
    this.liveTargetFar = this.targetFar;
    return Math.min(liveFar, this.demand);
  }

  advanceFromFrame(
    enabled: boolean,
    targetFar: number,
    records: readonly InitialFrameCompileRecord[] | null,
    terrainReadyFar: number,
    frameMs: number,
    externallyPaced = false,
    covered = false,
  ): number {
    // The reveal grace: every covered frame re-arms it, and each uncovered frame
    // after the drop spends its fed frame time, so the shed waits out the
    // reveal's transient frames (no clock: the frames themselves are the meter).
    let shedExempt = false;
    if (covered) {
      this.revealGraceLeftMs = ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS;
    } else if (this.revealGraceLeftMs > 0) {
      shedExempt = true;
      this.revealGraceLeftMs = Math.max(
        0,
        this.revealGraceLeftMs - (Number.isFinite(frameMs) ? Math.max(0, frameMs) : 0),
      );
    }
    // Disarmed or healthy completed horizons avoid walking retained compile
    // diagnostics or allocating a sample on every outdoor frame.
    if (!enabled || this.armedAtMs === null) {
      this.demand = targetFar;
      return this.demand;
    }
    this.liveTargetFar = targetFar;
    if (
      !this.active &&
      this.state.stableFrames === 0 &&
      (covered ||
        shedExempt ||
        externallyPaced ||
        !Number.isFinite(frameMs) ||
        frameMs <= ENTRY_DETAIL_HORIZON_SHED_MS)
    ) {
      this.demand = targetFar;
      return this.demand;
    }
    const compileReady =
      this.compileSettled || records === null || initialFrameDeferral(records) === null;
    if (compileReady) this.compileSettled = true;
    return this.advance({
      enabled,
      targetFar,
      compileReady,
      terrainReadyFar,
      frameMs,
      externallyPaced,
      covered,
      shedExempt,
    });
  }

  private advance(sample: EntryDetailHorizonSample): number {
    if (sample.enabled && (this.active || this.armedAtMs !== null)) {
      const previousCap = this.state.cap;
      const wasActive = this.active;
      if (wasActive) this.holdReason = this.reasonFor(sample);
      this.state = advanceEntryDetailHorizon(this.state, sample);
      this.active = !this.state.complete;
      if (this.state.cap > previousCap) {
        this.transitions.push({ from: previousCap, to: this.state.cap, atMs: this.now() });
        this.holdReason = 'advanced';
      } else if (this.state.cap < previousCap) {
        this.transitions.push({ from: previousCap, to: this.state.cap, atMs: this.now() });
        this.holdReason = 'frame';
      } else if (!this.active) {
        this.holdReason = 'complete';
      }
    }
    this.demand = sample.enabled && this.active ? this.state.cap : sample.targetFar;
    return this.demand;
  }

  private reasonFor(sample: EntryDetailHorizonSample): EntryDetailHorizonHoldReason {
    if (!sample.compileReady) return 'compile-debt';
    if (sample.terrainReadyFar < this.nextCap(sample.targetFar)) return 'terrain';
    // A covered frame has no frame rule: its hold is compile, terrain, or the
    // short confirming count, never 'frame'.
    if (sample.covered) return 'stabilizing';
    if (
      !sample.externallyPaced &&
      (!Number.isFinite(sample.frameMs) ||
        sample.frameMs > entryDetailHorizonHeadroomMs(this.state.step))
    ) {
      return 'frame';
    }
    return 'stabilizing';
  }

  private nextCap(targetFar: number): number {
    const step = Math.min(this.state.step + 1, ENTRY_DETAIL_HORIZON_STEPS.length - 1);
    return Math.min(targetFar, ENTRY_DETAIL_HORIZON_STEPS[step]);
  }

  /** Ring openings left before the horizon completes (O(1), no allocation): 0
   *  while inactive. The settle verdict weighs the horizon blocker by it. */
  remainingSteps(): number {
    return this.active ? entryDetailHorizonRemainingSteps(this.state, this.liveTargetFar) : 0;
  }

  demandFar(): number {
    return this.demand;
  }

  /** The cull far reveal-gated scenery consults this frame (entry_detail_horizon_core).
   *  Holds at the open ring while the horizon is active even on the frames the
   *  horizon cannot tick (before the far stand-in is complete `advanceFromFrame`
   *  is not fed): that window is the one the rule exists for. */
  sceneryCullFar(cullFar: number): number {
    return this.active ? entrySceneryCullFar(cullFar, this.state) : cullFar;
  }

  /** Whether the horizon is still holding the open ring (O(1), no allocation). */
  isActive(): boolean {
    return this.active;
  }

  /** Why the horizon last held or moved (O(1), no allocation). */
  currentHoldReason(): EntryDetailHorizonHoldReason {
    return this.holdReason;
  }

  snapshot(): EntryDetailHorizonSnapshot {
    return {
      active: this.active,
      cap: this.demand,
      sceneryCap: this.active ? this.state.cap : null,
      targetFar: this.targetFar,
      nextCap: this.active ? this.nextCap(this.targetFar) : null,
      stableFrames: Math.max(0, this.state.stableFrames),
      armedAtMs: this.armedAtMs,
      holdReason: this.holdReason,
      transitions: this.transitions.slice(),
    };
  }
}
