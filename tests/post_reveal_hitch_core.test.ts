// The post-reveal record (src/game/post_reveal_hitch_core.ts): what the 10 s after a
// loading screen felt like, sent once. Every time is a plain number.
import { describe, expect, it } from 'vitest';
import {
  POST_REVEAL_RECORDS_MAX,
  POST_REVEAL_SPANS,
  REVEAL_ENDS as SERVER_ENDS,
  REVEAL_PATHS as SERVER_PATHS,
  POST_REVEAL_WINDOW_MS as SERVER_WINDOW_MS,
  sanitizePostRevealHitches,
} from '../server/perf_report_entry_blocks';
import {
  breakPostRevealFrames,
  closePostReveal,
  createPostRevealState,
  notePostRevealLongTask,
  openPostReveal,
  POST_REVEAL_KEEP,
  POST_REVEAL_SPAN_ENDS_MS,
  POST_REVEAL_WINDOW_MS,
  type PostRevealState,
  pendingPostReveals,
  postRevealOverlayLine,
  REVEAL_ENDS,
  REVEAL_PATHS,
  type RevealWaitOutcome,
  returnPostReveals,
  revealEndOf,
  samplePostRevealFrame,
  takePostReveals,
  topBlocker,
} from '../src/game/post_reveal_hitch_core';

const outcome = (over: Partial<RevealWaitOutcome> = {}): RevealWaitOutcome => ({
  end: 'settled',
  waitedMs: 1234.4,
  capMs: 10_000,
  blockersAtLift: '',
  ...over,
});

/** Frames of `ms` from `from` until `to`. */
function frames(state: PostRevealState, from: number, to: number, ms = 16): void {
  for (let t = from + ms; t <= to; t += ms) samplePostRevealFrame(state, t);
}

describe('the post-reveal window', () => {
  it('counts slow frames in the span each one started in', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 1_000);
    samplePostRevealFrame(state, 1_051); // 51 ms at 0
    samplePostRevealFrame(state, 2_900); // 1849 ms at 0.05 s
    samplePostRevealFrame(state, 4_900); // 2000 ms at 1.9 s: still the first span
    samplePostRevealFrame(state, 5_020); // 120 ms at 3.9 s
    samplePostRevealFrame(state, 6_100); // 1080 ms at 4.02 s
    samplePostRevealFrame(state, 6_150); // 50 ms is not over 50
    samplePostRevealFrame(state, 14_000); // 7850 ms at 5.15 s, past the end
    const [record] = pendingPostReveals(state, 14_000);
    expect(record).toEqual({
      reveal: 1,
      path: 'login',
      tier: '',
      end: 'settled',
      waitedMs: 1234,
      waitHidden: false,
      blocker: '',
      observedMs: 10_000,
      hidden: false,
      frames: 7,
      over50: [3, 2, 1],
      over100: [2, 2, 1],
      maxMs: [2000, 1080, 7850],
      frozenMs: 1849 + 2000 + 1080 + 7850,
      longTasks: 0,
      longTaskMs: 0,
    });
  });

  it('closes after 10 s with a frame or without one, and takes no frame after', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'teleport', outcome(), 0);
    frames(state, 0, 9_990);
    expect(pendingPostReveals(state, 9_999)).toEqual([]);
    const [record] = pendingPostReveals(state, 10_000);
    const seen = record.frames;
    samplePostRevealFrame(state, 30_000);
    expect(record).toMatchObject({ frames: seen, maxMs: [16, 16, 16], observedMs: 10_000 });
  });

  it('is cut short by the next curtain, and says by how much', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'dungeon-enter', outcome(), 0);
    samplePostRevealFrame(state, 3_990);
    closePostReveal(state, 4_000);
    samplePostRevealFrame(state, 9_000); // behind the curtain
    openPostReveal(state, 'dungeon-leave', outcome(), 9_500);
    expect(pendingPostReveals(state, 9_600)).toEqual([
      expect.objectContaining({ reveal: 1, observedMs: 4_000, frames: 2, maxMs: [3990, 10, 0] }),
    ]);
    expect(state.record).toMatchObject({ reveal: 2, path: 'dungeon-leave' });
  });

  it('marks a hidden page and never counts the gap', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 0);
    samplePostRevealFrame(state, 16);
    breakPostRevealFrames(state, true, 20);
    samplePostRevealFrame(state, 6_000);
    samplePostRevealFrame(state, 6_016);
    expect(state.record).toMatchObject({ hidden: true, frames: 2, maxMs: [16, 0, 16] });
  });

  it('counts the freeze still running when the window closes', () => {
    // The GPU stalls: timers run, frames do not, and the reporter asks at 10.5 s.
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 0);
    frames(state, 0, 7_000, 10);
    const [record] = pendingPostReveals(state, 10_500);
    expect(record).toMatchObject({ observedMs: 10_000, over100: [0, 0, 1], maxMs: [10, 10, 3500] });
    expect(record.frozenMs).toBe(3_500);
  });

  it('takes no gap for a freeze while the page is hidden at the close', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 0);
    breakPostRevealFrames(state, true, 5);
    expect(pendingPostReveals(state, 20_000)).toEqual([
      expect.objectContaining({ hidden: true, frames: 0, frozenMs: 0 }),
    ]);
  });

  it('loses only the burst to a debug pass, not the frame after it', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 0);
    breakPostRevealFrames(state, false, 900);
    samplePostRevealFrame(state, 1_000);
    expect(state.record).toMatchObject({ hidden: false, frames: 1, maxMs: [100, 0, 0] });
  });

  it('says when the page was hidden during the wait itself: its length is not the wait', () => {
    const state = createPostRevealState();
    breakPostRevealFrames(state, true, 5_000);
    openPostReveal(state, 'login', outcome({ waitedMs: 8_000 }), 12_000);
    expect(state.record).toMatchObject({ waitHidden: true, hidden: false });
    openPostReveal(state, 'teleport', outcome({ waitedMs: 1_000 }), 30_000);
    expect(state.record?.waitHidden).toBe(false);
  });

  it('keeps the tier the player saw it on, not the one the report leaves with', () => {
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome(), 0, 'high');
    expect(state.record?.tier).toBe('high');
  });

  it('takes long tasks by when they started, even just after the window closed', () => {
    const state = createPostRevealState();
    notePostRevealLongTask(state, 5, 80);
    openPostReveal(state, 'login', outcome(), 1_000);
    notePostRevealLongTask(state, 900, 80);
    // Already running at the lift: the player waits for its end.
    notePostRevealLongTask(state, 990, 60);
    samplePostRevealFrame(state, 11_100);
    notePostRevealLongTask(state, 10_999, 90.4);
    notePostRevealLongTask(state, 11_000, 90);
    expect(state.record).toMatchObject({ longTasks: 2, longTaskMs: 150 });
  });
});

describe('how the wait ended', () => {
  it('tells a login that gave up on stuck shaders from a real cap', () => {
    expect(revealEndOf(outcome({ end: 'cap', waitedMs: 10_004, capMs: 10_000 }))).toBe('cap');
    expect(revealEndOf(outcome({ end: 'cap', waitedMs: 25_010, capMs: 60_000 }))).toBe('stalled');
    expect(revealEndOf(outcome({ end: 'probe-error' }))).toBe('probe-error');
    expect(revealEndOf(outcome({ end: 'something-new' }))).toBe('unknown');
    expect(revealEndOf(undefined)).toBe('unknown');
  });

  it('names shader work before anything else: the rest waits on it', () => {
    expect(topBlocker('compile-debt:1,reveal-keys:12,horizon:3')).toBe('reveal-keys');
    // The debt reads 1 for hundreds of units, and the far rings wait for it.
    expect(topBlocker('compile-debt:1,horizon:3')).toBe('compile-debt');
    expect(topBlocker('horizon:3,boot-links:1')).toBe('boot-links');
    expect(topBlocker('grass:2,horizon:3')).toBe('horizon');
    expect(topBlocker('')).toBe('');
  });
});

describe('sent once', () => {
  it('leaves with one report, comes back in order when that report fails', () => {
    const state = createPostRevealState();
    for (const path of ['login', 'teleport'] as const) openPostReveal(state, path, outcome(), 0);
    closePostReveal(state, 1);
    const first = pendingPostReveals(state, 1);
    expect(first.map((r) => r.path)).toEqual(['login', 'teleport']);
    takePostReveals(state, first);
    expect(pendingPostReveals(state, 1)).toEqual([]);
    openPostReveal(state, 'delve-enter', outcome(), 2);
    closePostReveal(state, 3);
    returnPostReveals(state, first);
    expect(pendingPostReveals(state, 4).map((r) => r.reveal)).toEqual([1, 2, 3]);
  });

  it('keeps the newest few', () => {
    const state = createPostRevealState();
    for (let i = 0; i < POST_REVEAL_KEEP + 3; i++) openPostReveal(state, 'teleport', outcome(), i);
    const kept = pendingPostReveals(state, 50).map((r) => r.reveal);
    expect(kept).toEqual([3, 4, 5, 6]);
  });
});

describe('the server side of the record', () => {
  /** The fullest report the client can build, every number at a realistic worst. */
  const full = () => {
    const state = createPostRevealState();
    for (let i = 0; i < POST_REVEAL_KEEP; i++) {
      openPostReveal(
        state,
        'dungeon-leave',
        outcome({ end: 'probe-error', waitedMs: 60_004, blockersAtLift: 'static-interior:999' }),
        0,
        'medium',
      );
      frames(state, 0, 9_900, 110);
      notePostRevealLongTask(state, 5, 9_999);
      closePostReveal(state, POST_REVEAL_WINDOW_MS);
    }
    return pendingPostReveals(state, 0);
  };

  it('speaks the client vocabulary', () => {
    expect(SERVER_PATHS).toEqual(REVEAL_PATHS);
    expect(SERVER_ENDS).toEqual(REVEAL_ENDS);
    expect(POST_REVEAL_RECORDS_MAX).toBe(POST_REVEAL_KEEP);
    expect(POST_REVEAL_SPANS).toBe(POST_REVEAL_SPAN_ENDS_MS.length);
    expect(SERVER_WINDOW_MS).toBe(POST_REVEAL_WINDOW_MS);
  });

  it('stores what the client sent, unchanged, in under a kilobyte and a half', () => {
    const sent = JSON.parse(JSON.stringify(full()));
    expect(sanitizePostRevealHitches(sent)).toEqual(sent);
    expect(JSON.stringify(sent).length).toBeLessThan(1_400);
  });

  it('bounds a hostile record and drops one of no known path', () => {
    const stored = sanitizePostRevealHitches([
      { path: 'player-4711', end: 'settled' },
      {
        path: 'login',
        end: 'nope',
        tier: 'cinematic',
        reveal: 3,
        waitedMs: 1e12,
        blocker: 'DROP TABLE; ',
        observedMs: 1e9,
        hidden: 'yes',
        frames: Number.NaN,
        over50: 'x',
        over100: [1e9, null, 2, 3, 4],
        maxMs: [1e9],
        frozenMs: 1e12,
        planted: 'x'.repeat(5000),
      },
    ]);
    expect(stored).toEqual([
      {
        reveal: 3,
        path: 'login',
        tier: '',
        end: 'unknown',
        waitedMs: 120_000,
        waitHidden: false,
        blocker: '',
        observedMs: 10_000,
        hidden: false,
        frames: 0,
        over50: [0, 0, 0],
        over100: [0, 0, 0],
        maxMs: [60_000, 0, 0],
        frozenMs: 60_000,
        longTasks: 0,
        longTaskMs: 0,
      },
    ]);
    for (const nothing of [null, {}, [], [null], [{ path: 'login2' }]]) {
      expect(sanitizePostRevealHitches(nothing)).toBeUndefined();
    }
    const many = Array.from({ length: 50 }, (_, reveal) => ({ path: 'login', reveal }));
    expect(sanitizePostRevealHitches(many)).toHaveLength(4);
    // One loading screen is one record, however often a report repeats it.
    expect(sanitizePostRevealHitches(Array(4).fill({ path: 'login', reveal: 1 }))).toHaveLength(1);
  });

  it('takes no more slow frames than a span has room for', () => {
    const all = [10_000, 10_000, 10_000];
    const [record] = sanitizePostRevealHitches([{ path: 'login', over50: all, over100: all }])!;
    expect(record.over50).toEqual([41, 61, 101]);
    expect(record.over100).toEqual([21, 31, 51]);
    const [odd] = sanitizePostRevealHitches([{ path: 'login', over50: [1], over100: [9] }])!;
    expect(odd.over100[0]).toBe(1);
  });
});

describe('the overlay line', () => {
  it('says how the latest reveal went', () => {
    expect(postRevealOverlayLine(null)).toBeNull();
    const state = createPostRevealState();
    openPostReveal(state, 'login', outcome({ end: 'cap', blockersAtLift: 'horizon:2' }), 0, 'low');
    samplePostRevealFrame(state, 300);
    expect(postRevealOverlayLine(state.record)).toBe(
      'reveal login stalled 1.2s horizon  >50 1/0/0  max 300/0/0ms  frozen 300ms',
    );
  });
});
