// What the first seconds after a loading screen felt like, per way of arriving,
// for the perf beacon: how the settle wait ended, and how many slow frames came
// in the 10 s after the curtain lifted. Pure and clock-free: the host
// (post_reveal_hitches.ts) hands it the time.
//
// Why not the monitor's own frame figures: PerfMonitor.reset() clears them at the
// end of the login fade, main.ts clamps a frame at 250 ms (a 3 s freeze and a
// 0.3 s one read alike), and they describe a session, not an arrival. So a gap
// here is the CLOCK distance between two sampled frames.
//
// THE WINDOW opens as the curtain lifts and closes 10 s later, or earlier when
// the next curtain goes up, the renderer is swapped or its context is lost: frames
// behind a curtain are nobody's hitch. `observedMs` says how much of it was watched. A tab hidden
// inside it marks the record `hidden`, and the hidden gap is no frame. A reader
// that compares arrivals uses only full, never-hidden windows.
//
// A gap belongs to the span it STARTED in: a freeze from 1.5 s to 5 s is one bad
// frame of the first two seconds.
//
// SENT ONCE. A beacon repeats every few minutes and the server counts what it
// stores, so a record leaves with one report: `takePostReveals` puts it in
// flight, a stored report settles it, a failed or throttled one gives it back.
//
// Registered in UI_PURE_CORES (tests/architecture.test.ts); tested by
// tests/post_reveal_hitch_core.test.ts. The server's copies of the two
// vocabularies (server/perf_report_entry_blocks.ts) are pinned equal there.

import { BOOT_LINKS_KIND, LOAD_SETTLE_SHADER_KINDS } from './load_settle_core';

export const REVEAL_PATHS = [
  'login',
  'teleport',
  'delve-enter',
  'delve-leave',
  'dungeon-enter',
  'dungeon-leave',
] as const;
/** How the player arrived. A rift exit and a ferry are teleports here. */
export type RevealPath = (typeof REVEAL_PATHS)[number];

/** LoadSettleEnd, with the longer wait's early stop told apart from a real cap
 *  (load_settle_core.ts reports both as `cap`), plus a wait that said nothing. */
export const REVEAL_ENDS = ['settled', 'cap', 'stalled', 'probe-error', 'unknown'] as const;
export type RevealEnd = (typeof REVEAL_ENDS)[number];

export const POST_REVEAL_WINDOW_MS = 10_000;
/** Where each span of the window ends: 0 to 2 s, 2 to 5 s, 5 to 10 s. */
export const POST_REVEAL_SPAN_ENDS_MS = [2_000, 5_000, POST_REVEAL_WINDOW_MS] as const;
/** A frame this long is a freeze a player notices (the bench's own threshold). */
export const POST_REVEAL_FREEZE_MS = 200;
/** Unsent records kept. The oldest goes first; `reveal` numbers show the hole. */
export const POST_REVEAL_KEEP = 4;

export interface PostRevealRecord {
  /** 1 for the session's first reveal (the login), counting up. */
  reveal: number;
  path: RevealPath;
  /** The graphics tier it was seen on: the player may change it before the record is sent. */
  tier: string;
  end: RevealEnd;
  waitedMs: number;
  /** The page was hidden during the wait, so `waitedMs` is mostly the player being away. */
  waitHidden: boolean;
  /** What the lift was still waiting for (`topBlocker`), '' for nothing. */
  blocker: string;
  observedMs: number;
  hidden: boolean;
  frames: number;
  /** Per span of the window. */
  over50: number[];
  over100: number[];
  maxMs: number[];
  /** Summed length of the frames of POST_REVEAL_FREEZE_MS and up. */
  frozenMs: number;
  longTasks: number;
  longTaskMs: number;
}

/** What a settle wait reports about itself (LoadSettleOutcome, structurally). */
export interface RevealWaitOutcome {
  end: string;
  waitedMs: number;
  capMs: number;
  blockersAtLift: string;
}

export interface PostRevealState {
  reveals: number;
  record: PostRevealRecord | null;
  open: boolean;
  openedAtMs: number;
  /** The last sampled frame, or NaN when the next one starts a new gap. */
  lastFrameAtMs: number;
  /** The last time the page went hidden or came back. */
  hiddenAtMs: number;
  waiting: PostRevealRecord[];
}

export function createPostRevealState(): PostRevealState {
  return {
    reveals: 0,
    record: null,
    open: false,
    openedAtMs: 0,
    lastFrameAtMs: Number.NaN,
    hiddenAtMs: Number.NEGATIVE_INFINITY,
    waiting: [],
  };
}

export function revealEndOf(outcome: RevealWaitOutcome | null | undefined): RevealEnd {
  if (!outcome) return 'unknown';
  if (outcome.end === 'cap') return outcome.waitedMs < outcome.capMs ? 'stalled' : 'cap';
  return outcome.end === 'settled' || outcome.end === 'probe-error' ? outcome.end : 'unknown';
}

const isShaderKind = (kind: string): boolean =>
  kind === BOOT_LINKS_KIND || LOAD_SETTLE_SHADER_KINDS.includes(kind);

/** What a lift was waiting for, from `kind:remaining,...` (load_settle.ts): the kind with
 *  the most left, shader work before any other. The counts are in different units: the
 *  boot debt reads 1 for hundreds of units while the far rings, which wait for it, read 3. */
export function topBlocker(blockersAtLift: string): string {
  let top = '';
  let most = 0;
  let shader = false;
  for (const part of blockersAtLift.split(',')) {
    const [kind, remaining] = part.split(':');
    const n = Number(remaining);
    if (!(n > 0)) continue;
    const isShader = isShaderKind(kind);
    if (isShader === shader ? n <= most : shader) continue;
    top = kind;
    most = n;
    shader = isShader;
  }
  return top;
}

export function openPostReveal(
  state: PostRevealState,
  path: RevealPath,
  outcome: RevealWaitOutcome | null | undefined,
  nowMs: number,
  tier = '',
): void {
  closePostReveal(state, nowMs);
  state.reveals++;
  const waitedMs = outcome?.waitedMs ?? 0;
  state.record = {
    reveal: state.reveals,
    path,
    tier,
    end: revealEndOf(outcome),
    waitedMs: Math.round(waitedMs),
    waitHidden: state.hiddenAtMs >= nowMs - waitedMs,
    blocker: topBlocker(outcome?.blockersAtLift ?? ''),
    observedMs: 0,
    hidden: false,
    frames: 0,
    over50: [0, 0, 0],
    over100: [0, 0, 0],
    maxMs: [0, 0, 0],
    frozenMs: 0,
    longTasks: 0,
    longTaskMs: 0,
  };
  state.open = true;
  state.openedAtMs = nowMs;
  state.lastFrameAtMs = nowMs;
}

/** Count the gap since the last frame. NaN after a break: there is no gap to count. */
function countGap(state: PostRevealState, record: PostRevealRecord, nowMs: number): void {
  const startedAt = state.lastFrameAtMs - state.openedAtMs;
  const ms = nowMs - state.lastFrameAtMs;
  state.lastFrameAtMs = nowMs;
  if (!(ms > 0 && startedAt < POST_REVEAL_WINDOW_MS)) return;
  let span = 0;
  while (startedAt >= POST_REVEAL_SPAN_ENDS_MS[span]) span++;
  record.frames++;
  if (ms > 50) record.over50[span]++;
  if (ms > 100) record.over100[span]++;
  if (ms > record.maxMs[span]) record.maxMs[span] = Math.round(ms);
  if (ms >= POST_REVEAL_FREEZE_MS) record.frozenMs += Math.round(ms);
}

/** End the open window now: a curtain is going up, the picture is gone, or its time has
 *  passed. The gap still running counts: a stalled GPU stops the frames, not the timers,
 *  and a window closed by one of those would otherwise read as smooth. */
export function closePostReveal(state: PostRevealState, nowMs: number): void {
  const record = state.record;
  if (!state.open || !record) return;
  countGap(state, record, nowMs);
  state.open = false;
  record.observedMs = Math.round(
    Math.min(POST_REVEAL_WINDOW_MS, Math.max(0, nowMs - state.openedAtMs)),
  );
  state.waiting.push(record);
  if (state.waiting.length > POST_REVEAL_KEEP) state.waiting.shift();
}

/** One frame that counts. Runs every frame: allocates only as a window closes. */
export function samplePostRevealFrame(state: PostRevealState, nowMs: number): void {
  if (!state.open || !state.record) return;
  countGap(state, state.record, nowMs);
  if (nowMs - state.openedAtMs >= POST_REVEAL_WINDOW_MS) closePostReveal(state, nowMs);
}

/** The gap up to now is not a frame: the page was hidden (`hidden`, and what follows is
 *  no frame either), or a debug pass stole the time. */
export function breakPostRevealFrames(
  state: PostRevealState,
  hidden: boolean,
  nowMs: number,
): void {
  if (hidden) state.hiddenAtMs = nowMs;
  if (!state.open || !state.record) return;
  state.lastFrameAtMs = hidden ? Number.NaN : nowMs;
  if (hidden) state.record.hidden = true;
}

/** Long tasks arrive late, so one may land on a window that has just closed. */
export function notePostRevealLongTask(
  state: PostRevealState,
  startedAtMs: number,
  durationMs: number,
): void {
  const record = state.record;
  if (!record) return;
  const at = startedAtMs - state.openedAtMs;
  // One already running at the lift counts: the player waits for its end.
  if (at + durationMs <= 0 || at >= (state.open ? POST_REVEAL_WINDOW_MS : record.observedMs))
    return;
  record.longTasks++;
  record.longTaskMs += Math.round(durationMs);
}

/** The finished records waiting to be sent. Reading changes nothing but a window
 *  whose time has passed, which it closes (no frame may come to do it). */
export function pendingPostReveals(state: PostRevealState, nowMs: number): PostRevealRecord[] {
  if (nowMs - state.openedAtMs >= POST_REVEAL_WINDOW_MS) closePostReveal(state, nowMs);
  return state.waiting.slice();
}

/** These are leaving with a report: nothing else may send them meanwhile. */
export function takePostReveals(
  state: PostRevealState,
  records: readonly PostRevealRecord[],
): void {
  state.waiting = state.waiting.filter((record) => !records.includes(record));
}

/** That report failed: put them back, oldest first, within the same bound. */
export function returnPostReveals(
  state: PostRevealState,
  records: readonly PostRevealRecord[],
): void {
  state.waiting = [...records, ...state.waiting].slice(-POST_REVEAL_KEEP);
}

/** The dev overlay's line about the latest reveal. English on purpose. */
export function postRevealOverlayLine(record: PostRevealRecord | null): string | null {
  if (!record) return null;
  const spans = (counts: readonly number[]): string => counts.join('/');
  return (
    `reveal ${record.path} ${record.end} ${(record.waitedMs / 1000).toFixed(1)}s` +
    `${record.blocker ? ` ${record.blocker}` : ''}  >50 ${spans(record.over50)}` +
    `  max ${spans(record.maxMs)}ms  frozen ${record.frozenMs}ms`
  );
}
