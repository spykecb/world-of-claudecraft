import { describe, expect, it } from 'vitest';
import { formatArrivalResult, formatSpread } from '../scripts/profiler/arrival_format.mjs';
import {
  arrivalAnchors,
  firstDetection,
  lookAroundInvalidReasons,
  summarizeArrivalResult,
  summarizeArrivalRun,
} from '../scripts/profiler/arrival_summary.mjs';
import { quantile, spreadSummary } from '../scripts/profiler/post_load_metrics.mjs';
import {
  applyComparability,
  runValidity,
  summarizeCurtain,
  withValidity,
} from '../scripts/profiler/post_load_run.mjs';

// Frames every 10 ms from 0 to `endMs`, minus the gaps (each gap [from, to) removes the frames
// strictly inside it, so the interval across it is one long frame).
function frames(endMs, gaps = []) {
  const out = [];
  for (let t = 0; t <= endMs; t += 10) {
    if (gaps.some(([a, b]) => t > a && t < b)) continue;
    out.push(t);
  }
  return out;
}

const LOGIN = [
  { atMs: 100, event: 'cover-up' },
  { atMs: 1000, event: 'reveal' },
];

function rawOf({ transitions = [], gaps = [], endMs = 40000, longTasks = [] } = {}) {
  return {
    startedAtMs: 5,
    nowMs: endMs,
    frames: frames(endMs, gaps),
    framesDropped: 0,
    transitions: [...LOGIN, ...transitions],
    curtain: { fadeEnds: [] },
    ui: null,
    longTasks,
    longTasksDropped: 0,
    samples: [],
    samplerMs: 0,
    samplerCalls: [],
    cadence: { intent: 0, targetIntervalMs: 0, skipped: 0 },
    gameAtMs: 1350,
  };
}

const at = (x, z, extra = {}) => ({
  pos: { x, z },
  delveRunKey: null,
  dungeonEntrySeq: null,
  ...extra,
});
const probeOf = (over = {}) => ({
  transferAtMs: 5000,
  before: at(0, 0),
  command: { ok: true },
  detections: [{ kind: 'position-jump', atMs: 5090 }],
  afterAnchor: at(-95, 505),
  look: null,
  gpuPrep: [],
  ...over,
});
const CURTAIN = [
  { atMs: 5100, event: 'cover-up' },
  { atMs: 8000, event: 'reveal' },
];

// what runArrivalOnce adds around the summary so the run is valid on every other check
const complete = (run) =>
  withValidity({
    ...run,
    input: { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 },
    buildKind: 'bundle',
    policy: { intro: 'seen', allowDev: false },
    browserVersion: 'x',
    chromiumFlags: [],
    gpu: 'g',
    tier: 'high',
  });

describe('anchors per arrival', () => {
  it('a curtain arrival anchors on its own reveal and keeps the transfer mark', () => {
    const run = summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), {
      path: 'teleport',
    });
    expect(run.anchor).toMatchObject({ kind: 'reveal', revealAtMs: 8000 });
    expect(run.arrival).toMatchObject({
      transferAtMs: 5000,
      observedAtMs: 8000,
      observedKind: 'reveal',
      coverUpAtMs: 5100,
      observedAfterTransferMs: 3000,
    });
    // curtain time is cover-up to reveal of THIS arrival, not the login curtain's age
    expect(run.curtain.curtainUpMs).toBe(2900);
    // the arrival's own curtain is not a later cover-up
    expect(run.curtain.laterCoverUps).toBe(0);
    expect(run.valid).toBe(true);
    // both windows exist; the transfer-anchored one starts at the mark
    expect(run.metrics.horizonMs).toBe(10000);
    expect(run.transferMetrics.seriesEndMs).toBe(35000);
    expect(run.metrics.seriesEndMs).toBe(32000);
  });

  it('a curtain-less delve enter anchors on the delveRun change, with no curtain time', () => {
    const run = summarizeArrivalRun(
      rawOf(),
      probeOf({
        detections: [{ kind: 'delve-run', atMs: 5200 }],
        before: at(-95, 505),
        afterAnchor: at(9000, 9000, { delveRunKey: 'drowned_litany:normal:0' }),
      }),
      { path: 'delve-enter' },
    );
    expect(run.anchor).toMatchObject({ kind: 'delve-run', revealAtMs: 5200 });
    expect(run.arrival.observedAfterTransferMs).toBe(200);
    expect(run.curtain.curtainUpMs).toBeNull();
    expect(run.curtain.curtainUpFromDocStart).toBe(false);
    // no curtain: the wait starts at the command, so cover-to-settled counts from the transfer
    expect(run.coverToSettledMs).toBe(200);
    expect(run.transferToSettledMs).toBe(200);
    expect(run.valid).toBe(true);
  });

  it('a curtain teleport counts the wait from the cover-up and from the mark, each plus the settle', () => {
    // one 120 ms hitch ending at 9120: settle = 9120 - 8000 (the reveal)
    const run = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN, gaps: [[9000, 9120]] }),
      probeOf(),
      { path: 'teleport' },
    );
    expect(run.metrics.settled).toBe(true);
    expect(run.metrics.timeToSettleMs).toBe(1120);
    // cover-up 5100 to reveal 8000 is 2900, plus the settle
    expect(run.coverToSettledMs).toBe(4020);
    // the mark 5000 to reveal 8000 is 3000, plus the settle
    expect(run.transferToSettledMs).toBe(4120);
  });

  it('the page commits to its detection: a cover-up after detection plus grace never takes the anchor', () => {
    const base = {
      detections: [{ kind: 'delve-run', atMs: 5200 }],
      before: at(-95, 505),
      afterAnchor: at(9000, 9000, { delveRunKey: 'drowned_litany:normal:0' }),
    };
    const later = summarizeArrivalRun(
      rawOf({
        transitions: [
          { atMs: 7000, event: 'cover-up' },
          { atMs: 7200, event: 'reveal' },
        ],
      }),
      probeOf(base),
      { path: 'delve-enter' },
    );
    expect(later.anchor).toMatchObject({ kind: 'delve-run', revealAtMs: 5200 });
    expect(later.arrival.coverUpAtMs).toBeNull();
    expect(later.curtain.laterCoverUps).toBe(1);
    // detection 5200 + grace 1500 = 6700: a cover-up exactly there is still the arrival's own
    const edge = (coverAtMs) =>
      summarizeArrivalRun(
        rawOf({
          transitions: [
            { atMs: coverAtMs, event: 'cover-up' },
            { atMs: 7200, event: 'reveal' },
          ],
        }),
        probeOf(base),
        { path: 'delve-enter' },
      );
    expect(edge(6700).anchor).toMatchObject({ kind: 'reveal', revealAtMs: 7200 });
    expect(edge(6700).arrival.coverUpAtMs).toBe(6700);
    expect(edge(6700.1).anchor).toMatchObject({ kind: 'delve-run', revealAtMs: 5200 });
  });

  it('a cover-up AFTER the arrival anchor is a later cover-up and invalidates the run', () => {
    const run = summarizeArrivalRun(
      rawOf({ transitions: [...CURTAIN, { atMs: 12000, event: 'cover-up' }] }),
      probeOf(),
      { path: 'teleport' },
    );
    expect(run.curtain.laterCoverUps).toBe(1);
    expect(complete(run).invalidReasons).toContain('later-cover-up');
  });

  it('strict boundary: a cover-up exactly at the anchor is not later; the login curtain is never counted', () => {
    const run = summarizeArrivalRun(
      rawOf({ transitions: [...CURTAIN, { atMs: 8000, event: 'cover-up' }] }),
      probeOf(),
      { path: 'teleport' },
    );
    expect(run.curtain.laterCoverUps).toBe(0);
  });

  it('never observed: no curtain and no change is invalid with the named reason', () => {
    const run = summarizeArrivalRun(rawOf(), probeOf({ detections: [] }), { path: 'teleport' });
    expect(run.noReveal).toBe(true);
    expect(run.metrics).toBeNull();
    expect(run.invalidReasons).toEqual(['no-reveal', 'arrival-not-observed']);
  });

  it('a curtain that never lifted is not observed either', () => {
    const run = summarizeArrivalRun(
      rawOf({ transitions: [{ atMs: 5100, event: 'cover-up' }] }),
      probeOf(),
      { path: 'teleport' },
    );
    expect(run.invalidReasons).toContain('arrival-not-observed');
  });

  it('a failed command and a path that did not take are named', () => {
    const failed = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ command: { ok: false, info: 'x' } }),
      {
        path: 'teleport',
      },
    );
    expect(failed.invalidReasons).toContain('command-failed');
    const stayed = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ afterAnchor: at(1, 1) }),
      { path: 'teleport' },
    );
    expect(stayed.invalidReasons).toEqual(['teleport-not-taken']);
    expect(stayed.valid).toBe(false);
    const noDelve = summarizeArrivalRun(
      rawOf(),
      probeOf({ detections: [{ kind: 'delve-run', atMs: 5200 }] }),
      {
        path: 'delve-enter',
      },
    );
    expect(noDelve.invalidReasons).toContain('delve-not-entered');
  });

  it('a transfer window without its quiet tail is a named short series', () => {
    const run = summarizeArrivalRun(rawOf({ transitions: CURTAIN, endMs: 17999 }), probeOf(), {
      path: 'teleport',
    });
    expect(run.arrival.invalidReasons).toContain('short-transfer-series');
    expect(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN, endMs: 18000 }), probeOf(), {
        path: 'teleport',
      }).arrival.invalidReasons,
    ).not.toContain('short-transfer-series');
  });

  it('login keeps the post-load anchor (the load reveal) and has no transfer window', () => {
    const run = summarizeArrivalRun(rawOf(), null, { path: 'login' });
    expect(run.anchor).toMatchObject({ kind: 'reveal', revealAtMs: 1000, gameOffsetMs: 350 });
    expect(run.transferMetrics).toBeNull();
    expect(run.curtain.curtainUpMs).toBe(900);
    expect(run.arrival.transferAtMs).toBeNull();
    expect(run.arrival.invalidReasons).toEqual([]);
  });

  it('arrivalAnchors and firstDetection pick the earliest change', () => {
    expect(
      firstDetection([
        { atMs: 9, kind: 'b' },
        { atMs: 4, kind: 'a' },
        { atMs: 4, kind: 'c' },
      ]),
    ).toEqual({
      atMs: 4,
      kind: 'a',
    });
    expect(firstDetection([])).toBeNull();
    const { observed } = arrivalAnchors(
      rawOf(),
      probeOf({ detections: [{ kind: 'position-jump', atMs: 6000 }] }),
      'teleport',
    );
    expect(observed).toMatchObject({ kind: 'position-jump', atMs: 6000 });
  });
});

describe('summarizeCurtain with a transfer floor', () => {
  const tr = [
    { atMs: 100, event: 'cover-up' },
    { atMs: 1000, event: 'reveal' },
  ];
  it('ignores cover-ups at or before fromMs and reports null instead of the login age', () => {
    expect(summarizeCurtain(tr, 7000, 5, 13000, 5000).curtainUpMs).toBeNull();
    expect(summarizeCurtain(tr, 7000, 5, 13000, 5000).curtainUpFromDocStart).toBe(false);
    // a cover-up strictly after fromMs counts, one exactly at fromMs does not
    expect(
      summarizeCurtain([...tr, { atMs: 5100, event: 'cover-up' }], 7000, 5, 13000, 5000)
        .curtainUpMs,
    ).toBe(1900);
    expect(
      summarizeCurtain([{ atMs: 5000, event: 'cover-up' }], 7000, 5, 13000, 5000).curtainUpMs,
    ).toBeNull();
  });
  it('is unchanged without fromMs (the Phase 1 behavior)', () => {
    expect(summarizeCurtain(tr, 1000, 5, 13000).curtainUpMs).toBe(900);
  });
});

describe('look-around report', () => {
  const look = {
    startAtMs: 8000,
    orbitEndAtMs: 11000,
    walkEndAtMs: 19600,
    walkStartPos: { x: 0, z: 0 },
    walkEndPos: { x: 0, z: 60.2 },
    startPos: { x: 0, z: 0 },
    yaw0: 1,
    blockers: { suspended: false, modal: false },
    moveError: null,
  };
  const gp = (events) => [
    {
      label: 'end',
      atMs: 30000,
      ok: true,
      liveProgram: events.length,
      arrival: 0,
      events,
      costMs: 1,
    },
  ];
  const ev = (key, atMs, kind = 'live-program') => ({ kind, key, atMs, ageMs: 0 });

  it('reports the same metrics per segment, with live-program events cut to each window', () => {
    const run = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN, gaps: [[9000, 9120]] }), // one 120 ms hitch inside the orbit
      probeOf({
        look,
        gpuPrep: gp([
          ev('in-orbit', 9500),
          ev('in-walk', 12000),
          ev('after', 25000),
          ev('edge', 11000),
        ]),
      }),
      { path: 'teleport', lookAround: true },
    );
    expect(run.lookAround).toBe(true);
    const { orbit, walk, lookAround } = run.look.segments;
    expect(orbit).toMatchObject({ over50: 1, over100: 1, startOffsetMs: 0, endOffsetMs: 3000 });
    expect(walk).toMatchObject({ over50: 0, startOffsetMs: 3000, endOffsetMs: 11600 });
    expect(lookAround.over50).toBe(1);
    // (start, end] like the frame series: an event exactly at the orbit end is the ORBIT's only
    expect(orbit.liveProgramEvents).toBe(2); // in-orbit, edge (11000 = orbit end)
    expect(walk.liveProgramEvents).toBe(1); // in-walk (25000 is past the walk end)
    expect(run.look.walk).toMatchObject({ distanceYd: 60.2, finished: true, short: false });
    expect(run.liveProgram.total).toBe(4);
    expect(run.liveProgram.observedWindow).toBe(3); // 'after' (25000) is past the 10 s horizon
  });

  it('flags a walk under 80 percent of the target distance as short without invalidating it', () => {
    const mk = (z) =>
      summarizeArrivalRun(
        rawOf({ transitions: CURTAIN }),
        probeOf({ look: { ...look, walkEndPos: { x: 0, z } } }),
        { path: 'teleport', lookAround: true },
      );
    expect(mk(47.9).look.walk.short).toBe(true);
    expect(mk(48).look.walk.short).toBe(false);
    expect(complete(mk(10)).valid).toBe(true);
  });

  it('collapses whitespace in a live-program key (a double space becomes one)', () => {
    const run = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ look, gpuPrep: gp([ev('skinned  shadow', 9500)]) }),
      { path: 'teleport', lookAround: true },
    );
    expect(run.look.segments.orbit.liveProgramKeys).toEqual(['skinned shadow']);
  });

  it('cuts the live-program windows like the frame series: (start, end], not closed', () => {
    const times = [5000, 5000.1, 8000, 8000.1, 15000, 18000, 18000.1];
    const run = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ gpuPrep: gp(times.map((t) => ev(`k${t}`, t))) }),
      { path: 'teleport' },
    );
    // observed (8000, 18000]: 8000.1, 15000, 18000
    expect(run.liveProgram.observedWindow).toBe(3);
    // transfer (5000, 15000]: 5000.1, 8000, 8000.1, 15000
    expect(run.liveProgram.transferWindow).toBe(4);
    expect(run.liveProgram.total).toBe(7);
  });

  it('segment busy ms starts from the sample at or before the segment start, null with no sample', () => {
    const sample = (atMs, count) => ({
      atMs,
      mainMs: { renderer: { count, avg: 1 }, hud: { count: 0, avg: 0 } },
    });
    const run = summarizeArrivalRun(
      {
        ...rawOf({ transitions: CURTAIN }),
        // 7000 before the orbit, 8000 exactly at its start (a baseline, not in the window)
        samples: [sample(7000, 100), sample(8000, 150), sample(9000, 200), sample(10000, 250)],
      },
      probeOf({ look }),
      { path: 'teleport', lookAround: true },
    );
    const { orbit, walk, lookAround } = run.look.segments;
    // (200 - 150) + (250 - 200), never the first in-window sample against zero
    expect(orbit.busyMs).toBe(100);
    expect(orbit.busySamples).toBe(2);
    expect(lookAround.busyMs).toBe(100);
    // no sample inside (11000, 19600]: no reading, not zero
    expect(walk.busyMs).toBeNull();
    expect(walk.busySamples).toBe(0);
  });

  it('reports the gpuPrep ring truncation without invalidating the run', () => {
    const read = (label, atMs, liveProgram, events, extra = {}) => ({
      label,
      atMs,
      ok: true,
      liveProgram,
      arrival: 0,
      events,
      costMs: 1,
      total: 9,
      dropped: 0,
      ...extra,
    });
    const mk = (end) =>
      summarizeArrivalRun(
        rawOf({ transitions: CURTAIN }),
        probeOf({
          gpuPrep: [read('before', 4000, 2, [ev('a', 900), ev('b', 950)]), end],
        }),
        { path: 'teleport' },
      );
    // the counter rose by 3 but only c and d are in the ring: one event fell out
    const lost = mk(
      read('end', 30000, 5, [ev('b', 950), ev('c', 6000), ev('d', 7000)], { dropped: 41 }),
    );
    expect(lost.gpuPrepTruncation).toEqual({
      truncated: true,
      missedLiveProgramEvents: 1,
      ringDropped: 41,
      reads: 2,
    });
    expect(lost.valid).toBe(true);
    expect(lost.gpuPrep.at(-1)).toMatchObject({ total: 9, dropped: 41 });
    const whole = mk(read('end', 30000, 4, [ev('b', 950), ev('c', 6000), ev('d', 7000)]));
    expect(whole.gpuPrepTruncation).toMatchObject({ truncated: false, missedLiveProgramEvents: 0 });
  });

  it('names a look-around that did not run, was blocked or did not finish', () => {
    expect(lookAroundInvalidReasons({ enabled: false })).toEqual([]);
    expect(lookAroundInvalidReasons({ enabled: true, started: false, segments: {} })).toEqual([
      'look-around-not-run',
    ]);
    expect(
      lookAroundInvalidReasons({
        enabled: true,
        started: true,
        segments: { orbit: {}, walk: {} },
        blockers: { suspended: true, modal: false },
      }),
    ).toEqual(['look-around-blocked']);
    expect(
      lookAroundInvalidReasons({ enabled: true, started: true, segments: { orbit: {} } }),
    ).toEqual(['look-around-incomplete']);
    // every arm of the blocked reason, and a start with no orbit segment
    const ran = { enabled: true, started: true, segments: { orbit: {}, walk: {} } };
    expect(
      lookAroundInvalidReasons({ ...ran, blockers: { suspended: false, modal: true } }),
    ).toEqual(['look-around-blocked']);
    expect(lookAroundInvalidReasons({ ...ran, moveError: 'setTouchMove threw' })).toEqual([
      'look-around-blocked',
    ]);
    expect(
      lookAroundInvalidReasons({ ...ran, blockers: { suspended: false, modal: false } }),
    ).toEqual([]);
    expect(
      lookAroundInvalidReasons({ enabled: true, started: true, segments: { walk: {} } }),
    ).toEqual(['look-around-not-run']);
    expect(lookAroundInvalidReasons({ enabled: true, started: true })).toEqual([
      'look-around-not-run',
    ]);
    expect(
      lookAroundInvalidReasons({
        enabled: true,
        started: true,
        segments: { orbit: {} },
        blockers: { suspended: true, modal: false },
      }),
    ).toEqual(['look-around-blocked', 'look-around-incomplete']);
    // the look-around must start inside [0, 10000] ms of the anchor, both bounds inclusive
    const at = (startOffsetMs) => lookAroundInvalidReasons({ ...ran, startOffsetMs });
    expect(at(0)).toEqual([]);
    expect(at(10000)).toEqual([]);
    expect(at(-0.1)).toEqual(['look-around-outside-window']);
    expect(at(10000.1)).toEqual(['look-around-outside-window']);
    const early = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ look: { ...look, startAtMs: 7000 } }),
      { path: 'teleport', lookAround: true },
    );
    expect(early.look.startOffsetMs).toBe(-1000);
    expect(early.invalidReasons).toEqual(['look-around-outside-window']);
    const none = summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf({ look: null }), {
      path: 'teleport',
      lookAround: true,
    });
    expect(none.invalidReasons).toContain('look-around-not-run');
    const blocked = summarizeArrivalRun(
      rawOf({ transitions: CURTAIN }),
      probeOf({ look: { ...look, blockers: { suspended: true, modal: false } } }),
      { path: 'teleport', lookAround: true },
    );
    expect(blocked.invalidReasons).toEqual(['look-around-blocked']);
  });

  it('look-around off reports nothing but its switch', () => {
    const run = summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), {
      path: 'teleport',
    });
    expect(run.look).toEqual({ enabled: false });
    expect(run.lookAround).toBe(false);
  });
});

describe('runValidity with arrival reasons', () => {
  it('adds the named reasons after the standard checks, in the no-reveal branch too', () => {
    expect(
      runValidity({
        noReveal: true,
        metrics: null,
        arrival: { invalidReasons: ['arrival-not-observed'] },
      }).invalidReasons,
    ).toEqual(['no-reveal', 'arrival-not-observed']);
    expect(
      runValidity({ error: 'x', arrival: { invalidReasons: ['teleport-not-taken'] } })
        .invalidReasons,
    ).toEqual(['error']);
  });

  it('path and look-around are comparability keys: a mixed set is not comparable', () => {
    const a = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), { path: 'teleport' }),
    );
    const b = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), {
        path: 'teleport',
        lookAround: false,
      }),
    );
    const c = {
      ...b,
      lookAround: true,
      look: { enabled: true, started: true, segments: { orbit: {}, walk: {} } },
    };
    const set = applyComparability([a, b, { ...c, arrival: { ...c.arrival } }]);
    expect(set[1].valid).toBe(true);
    expect(set[2].invalidReasons).toContain('not-comparable');
    expect(set[2].comparability.differs).toEqual(['lookAround']);
  });
});

describe('quantile and spreadSummary', () => {
  it('interpolates linearly (type 7) and ignores non-finite values', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantile([1, 2, 3, 4], 0.75)).toBe(3.25);
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([Number.POSITIVE_INFINITY, 4, null, 2], 0.5)).toBe(3);
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([1, 2], 1.1)).toBeNull();
  });

  it('summarizes n, min, q1, median, q3, max and iqr', () => {
    expect(spreadSummary([7, 1, 3, 5, 9, 2, 4])).toEqual({
      n: 7,
      min: 1,
      q1: 2.5,
      median: 4,
      q3: 6,
      max: 9,
      iqr: 3.5,
    });
    expect(spreadSummary([4])).toMatchObject({ n: 1, min: 4, max: 4, iqr: 0 });
    expect(spreadSummary([])).toEqual({
      n: 0,
      min: null,
      q1: null,
      median: null,
      q3: null,
      max: null,
      iqr: null,
    });
    expect(spreadSummary([null, undefined, Number.NaN, 2]).n).toBe(1);
  });
});

describe('summarizeArrivalResult', () => {
  const runWith = (gaps, index) => ({
    ...complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN, gaps }), probeOf(), { path: 'teleport' }),
    ),
    runIndex: index,
  });
  it('prints min / median / max / IQR of the >50 ms count and the censored settle', () => {
    const runs = [
      runWith([[8500, 8600]], 0), // 1 hitch
      runWith(
        [
          [8500, 8600],
          [9000, 9100],
          [9500, 9600],
        ],
        1,
      ), // 3 hitches
      runWith(
        [
          [8500, 8600],
          [9000, 9100],
        ],
        2,
      ), // 2 hitches
    ];
    const s = summarizeArrivalResult(runs);
    expect(s.validRuns).toBe(3);
    expect(s.over50).toBe(2);
    expect(s.spread.over50).toMatchObject({
      n: 3,
      min: 1,
      median: 2,
      max: 3,
      q1: 1.5,
      q3: 2.5,
      iqr: 1,
    });
    // each run settles at its last hitch (the series outlives it by far)
    expect(s.settledRuns).toBe(3);
    expect(s.spread.settleMs.n).toBe(3);
    expect(s.spread.unsettledRuns).toBe(0);
    expect(s.path).toBe('teleport');
    expect(s.transfer.validRuns).toBe(3);
    expect(s.observedAfterTransferMs).toBe(3000);
    expect(s.observedKinds).toEqual(['reveal']);
  });

  it('excludes invalid runs from every statistic and counts an unsettled run apart', () => {
    const late = runWith([[38500, 38600]], 1); // a hitch inside the final 3000 ms: censored
    const bad = {
      ...complete(
        summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf({ afterAnchor: at(1, 1) }), {
          path: 'teleport',
        }),
      ),
      runIndex: 2,
    };
    const s = summarizeArrivalResult([runWith([], 0), late, bad]);
    expect(s.validRuns).toBe(2);
    expect(s.invalidRuns).toBe(1);
    expect(s.spread.unsettledRuns).toBe(1);
    expect(s.spread.settleMs.n).toBe(1);
    expect(s.settleCensored).toBe(true); // ranks [0, Infinity]: the median averages to Infinity
  });

  it('medians the per-segment look-around columns', () => {
    const look = {
      startAtMs: 8000,
      orbitEndAtMs: 11000,
      walkEndAtMs: 19600,
      walkStartPos: { x: 0, z: 0 },
      walkEndPos: { x: 0, z: 60 },
      blockers: { suspended: false, modal: false },
    };
    const mk = (gaps, i) => ({
      ...complete(
        summarizeArrivalRun(rawOf({ transitions: CURTAIN, gaps }), probeOf({ look }), {
          path: 'teleport',
          lookAround: true,
        }),
      ),
      runIndex: i,
    });
    const s = summarizeArrivalResult([
      mk([[9000, 9100]], 0),
      mk(
        [
          [9000, 9100],
          [9500, 9600],
        ],
        1,
      ),
      mk([], 2),
    ]);
    expect(s.segments.orbit.runs).toBe(3);
    expect(s.segments.orbit.over50).toBe(1);
    expect(s.segments.orbit.over50Spread).toMatchObject({ min: 0, max: 2 });
    expect(s.segments.walk.distanceYd).toBe(60);
    expect(Object.keys(s.segments)).toEqual(['orbit', 'walk', 'lookAround']);
  });
});

describe('formatArrivalResult', () => {
  it('prints the anchors, the spread line, the transfer window and the segments', () => {
    const runs = [0, 1, 2].map((i) => ({
      ...complete(
        summarizeArrivalRun(
          rawOf({ transitions: CURTAIN, gaps: i === 0 ? [] : [[8500, 8600]] }),
          probeOf({
            look: {
              startAtMs: 8000,
              orbitEndAtMs: 11000,
              walkEndAtMs: 19600,
              walkStartPos: { x: 0, z: 0 },
              walkEndPos: { x: 0, z: 60 },
              blockers: { suspended: false, modal: false },
            },
          }),
          { path: 'teleport', lookAround: true },
        ),
      ),
      runIndex: i,
    }));
    const summary = summarizeArrivalResult(runs);
    const result = {
      label: 'arrival-teleport-offline-look',
      path: 'teleport',
      lookAround: true,
      metadata: { vsync: 'off', frameRateLimit: 'off' },
      runs: applyComparability(runs),
      summary,
    };
    const text = formatArrivalResult(result);
    expect(text).toContain('path teleport  look-around on  anchors reveal');
    expect(text).toContain('min / median / max (IQR) over 3 valid runs');
    expect(text).toContain('transfer-anchored window');
    expect(text).toContain('segment orbit');
    expect(text).toContain('segment walk');
    expect(text).toContain('walked 60.0yd');
    expect(text).not.toMatch(/[\u2013\u2014]/);
    // a ring that lost live-program events is marked (counts are lower bounds), never silent
    expect(text).not.toContain('gpuPrep ring lost');
    expect(summary.gpuPrepTruncatedRuns).toBe(0);
    const lossy = formatArrivalResult({
      ...result,
      summary: { ...summary, gpuPrepTruncatedRuns: 2 },
    });
    expect(lossy).toContain(
      'gpuPrep ring lost live-program events in 2 runs: live-program counts are lower bounds',
    );
  });

  it('formatSpread handles empty and populated spreads', () => {
    expect(formatSpread(null)).toBe('-');
    expect(formatSpread({ n: 0 })).toBe('-');
    expect(formatSpread(spreadSummary([1, 2, 3, 4]))).toBe('1 / 3 / 4 (IQR 2)');
    expect(formatSpread(spreadSummary([1.5, 2.5]), 1)).toBe('1.5 / 2.0 / 2.5 (IQR 0.5)');
  });
});
