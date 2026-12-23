// The session's one post-reveal record (post_reveal_hitch_core.ts) and its clock.
// A module, not PerfMonitor state, because its writers do not know each other:
// arrival_warmup.ts opens and closes the window, PerfMonitor feeds the frames and
// survives a reset() in the middle of it, perf_reporter.ts sends the records.

import { GFX } from '../render/gfx';
import {
  breakPostRevealFrames,
  closePostReveal,
  createPostRevealState,
  notePostRevealLongTask,
  openPostReveal,
  type PostRevealRecord,
  pendingPostReveals,
  type RevealPath,
  type RevealWaitOutcome,
  returnPostReveals,
  samplePostRevealFrame,
  takePostReveals,
} from './post_reveal_hitch_core';

let state = createPostRevealState();
const clock = (): number => performance.now();

export interface PostRevealSnapshot {
  /** The latest reveal, still open or not: the overlay's readout. */
  last: PostRevealRecord | null;
  /** Finished and not yet sent: the beacon's. */
  pending: PostRevealRecord[];
}

/** The curtain is lifting. Never throws: telemetry must not keep a screen up. */
export function noteReveal(
  path: RevealPath,
  outcome: RevealWaitOutcome | null | undefined,
  now = clock(),
): void {
  try {
    openPostReveal(state, path, outcome, now, GFX.tier);
  } catch (err) {
    console.warn('Post-reveal record failed', err);
  }
}

/** A curtain is going up, the renderer is being swapped, or its context was lost. */
export const noteRevealWindowOver = (now = clock()): void => closePostReveal(state, now);
export const noteRevealFrame = (now: number): void => samplePostRevealFrame(state, now);
export const noteRevealFrameBreak = (hidden: boolean, now: number): void =>
  breakPostRevealFrames(state, hidden, now);
export const noteRevealLongTask = (startedAt: number, duration: number): void =>
  notePostRevealLongTask(state, startedAt, duration);

export function postRevealSnapshot(now = clock()): PostRevealSnapshot {
  const pending = pendingPostReveals(state, now);
  return { last: state.record, pending };
}

export const takeReveals = (records: readonly PostRevealRecord[]): void =>
  takePostReveals(state, records);
export const returnReveals = (records: readonly PostRevealRecord[]): void =>
  returnPostReveals(state, records);

export function resetPostRevealsForTest(): void {
  state = createPostRevealState();
}
