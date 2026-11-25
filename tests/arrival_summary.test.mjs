import { describe, expect, it } from 'vitest';
import { formatArrivalResult, formatSpread } from '../scripts/profiler/arrival_format.mjs';
import {
  arrivalAnchors,
  countStraddlerInStoredMetrics,
  firstDetection,
  lookAroundInvalidReasons,
  rederiveArrivalResult,
  rederiveArrivalRun,
  summarizeArrivalResult,
  summarizeArrivalRun,
  visibleHitches,
  WALK_BLOCKED_FRACTION,
  walkBlocked,
} from '../scripts/profiler/arrival_summary.mjs';
import {
  postLoadMetrics,
  quantile,
  spreadSummary,
} from '../scripts/profiler/post_load_metrics.mjs';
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
    // short but at least half the requested 60 yd: still a valid walk
    expect(complete(mk(30)).valid).toBe(true);
    expect(mk(30).look.walk.requestedYd).toBe(60);
  });

  it('a walk under half the requested distance is invalid, walk-blocked (50 percent boundary)', () => {
    const mk = (z, opts = {}) =>
      complete(
        summarizeArrivalRun(
          rawOf({ transitions: CURTAIN }),
          probeOf({ look: { ...look, walkEndPos: { x: 0, z } } }),
          { path: 'teleport', lookAround: true, ...opts },
        ),
      );
    expect(mk(30).invalidReasons).toEqual([]);
    expect(mk(29.9).valid).toBe(false);
    expect(mk(29.9).invalidReasons).toEqual(['walk-blocked']);
    // the stuck-against-a-wall case the baseline captured (0.7 yd)
    expect(mk(0.7).invalidReasons).toEqual(['walk-blocked']);
    // the boundary follows the requested distance
    expect(mk(20, { walkYd: 40 }).invalidReasons).toEqual([]);
    expect(mk(19.9, { walkYd: 40 }).invalidReasons).toEqual(['walk-blocked']);
    expect(walkBlocked({ distanceYd: 30, requestedYd: 60 })).toBe(false);
    expect(walkBlocked({ distanceYd: 29.9 })).toBe(true); // an old record: the default 60 yd
    expect(walkBlocked({ distanceYd: null, requestedYd: 60 })).toBe(false);
    expect(WALK_BLOCKED_FRACTION).toBe(0.5);
  });

  it('walk-blocked never touches a cell without a look-around', () => {
    const run = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), {
        path: 'teleport',
      }),
    );
    expect(run.valid).toBe(true);
    expect(
      lookAroundInvalidReasons({ enabled: false, walk: { distanceYd: 0, requestedYd: 60 } }),
    ).toEqual([]);
  });

  it('a full run whose look-around starts 10000.1 ms after the anchor is invalid', () => {
    const mk = (offset) =>
      complete(
        summarizeArrivalRun(
          rawOf({ transitions: CURTAIN, endMs: 50000 }),
          probeOf({
            look: {
              ...look,
              startAtMs: 8000 + offset,
              orbitEndAtMs: 11000 + offset,
              walkEndAtMs: 19600 + offset,
            },
          }),
          { path: 'teleport', lookAround: true },
        ),
      );
    expect(mk(10000).invalidReasons).toEqual([]);
    expect(mk(10000.1).look.startOffsetMs).toBe(10000.1);
    expect(mk(10000.1).invalidReasons).toEqual(['look-around-outside-window']);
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

// ---------------------------------------------------------------------------------------
// Phase 2 QA fixes: the arrival straddler, visible hitches, censored mark-to-settled, the
// dungeon-enter proof and the re-derivation of stored records
// ---------------------------------------------------------------------------------------

const r1 = (x) => Math.round(x * 10) / 10;
// mark 5000, no curtain, a 250 ms stall 5050 -> 5300 detected (position jump) at `detAt`
const jumpRun = (gaps, detAt = 5290, over = {}) =>
  complete(
    summarizeArrivalRun(
      rawOf({ gaps }),
      probeOf({ detections: [{ kind: 'position-jump', atMs: detAt }], ...over }),
      { path: 'teleport' },
    ),
  );

describe('A1: the frame straddling a non-reveal anchor is the stall the player sees', () => {
  it('a jump-anchored series counts its straddling stall unclipped in over50, over100 and max', () => {
    const run = jumpRun([[5050, 5300]]);
    expect(run.anchor.kind).toBe('position-jump');
    expect(run.metrics.straddlerCounted).toBe(true);
    // clipped it would be the 10 ms after the anchor; the player saw the whole 250 ms freeze
    expect(run.metrics.over50).toBe(1);
    expect(run.metrics.over100).toBe(1);
    expect(run.metrics.maxFrameMs).toBe(250);
    expect(run.metrics.revealFrameMs).toBe(250);
    expect(run.metrics.hitches).toEqual([{ atMs: 10, ms: 250 }]);
    expect(run.metrics.timeToSettleMs).toBe(10);
    expect(run.valid).toBe(true);
  });

  it('a reveal-anchored series keeps the clip (that frame ran under the curtain)', () => {
    // 7900 -> 8010 straddles the 8000 reveal: 110 ms unclipped, 10 ms clipped
    const run = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN, gaps: [[7900, 8010]] }), probeOf(), {
        path: 'teleport',
      }),
    );
    expect(run.anchor.kind).toBe('reveal');
    expect(run.metrics.straddlerCounted).toBe(false);
    expect(run.metrics.over50).toBe(0);
    expect(run.metrics.over100).toBe(0);
    expect(run.metrics.maxFrameMs).toBe(10);
    expect(run.metrics.revealFrameMs).toBe(110);
  });
});

describe('visible hitches (the Phase 7 comparison statistic)', () => {
  it('with a curtain: mark to cover-up, plus 10 s after the reveal, never the curtain time', () => {
    // 5000 -> 5080 before the 5100 cover-up (seen), 6000 -> 6100 under the curtain (hidden),
    // 9000 -> 9100 after the 8000 reveal (seen)
    const run = complete(
      summarizeArrivalRun(
        rawOf({
          transitions: CURTAIN,
          gaps: [
            [5000, 5080],
            [6000, 6100],
            [9000, 9100],
          ],
        }),
        probeOf(),
        { path: 'teleport' },
      ),
    );
    expect(run.visible).toEqual({
      over50: 2,
      over100: 0,
      maxMs: 100,
      windows: [
        [5000, 5100],
        [8000, 18000],
      ],
    });
    // the other two windows disagree with it in both directions
    expect(run.transferMetrics.over50).toBe(3);
    expect(run.metrics.over50).toBe(1);
  });

  it('a reveal straddler counts unclipped in the visible set', () => {
    const run = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN, gaps: [[7900, 8010]] }), probeOf(), {
        path: 'teleport',
      }),
    );
    expect(run.visible).toMatchObject({ over50: 1, over100: 1, maxMs: 110 });
  });

  it('with no curtain: mark to observed anchor plus 10 s, the pre-anchor stall included', () => {
    const run = jumpRun([
      [5000, 5060], // 60 ms, ends before the anchor: visible, not in the observed window
      [5060, 5300], // 240 ms across the 5290 anchor
      [6000, 6100],
      [15300, 15400], // ends after 5290 + 10000: outside
    ]);
    expect(run.visible).toEqual({ over50: 3, over100: 1, maxMs: 240, windows: [[5000, 15290]] });
    expect(run.metrics.over50).toBe(2);
    expect(run.transferMetrics.over50).toBe(3);
  });

  it('login (no mark): the observed window with the reveal frame unclipped', () => {
    // 950 -> 1020 straddles the 1000 login reveal: 70 ms, clipped to 20
    const run = summarizeArrivalRun(rawOf({ gaps: [[950, 1020]] }), probeOf(), { path: 'login' });
    expect(run.metrics.over50).toBe(0);
    expect(run.visible).toEqual({ over50: 1, over100: 0, maxMs: 70, windows: [[1000, 11000]] });
  });

  it('is null without an observed anchor and medians per summary', () => {
    expect(visibleHitches({ metrics: null })).toBeNull();
    const none = summarizeArrivalRun(rawOf(), probeOf({ detections: [] }), { path: 'teleport' });
    expect(none.visible).toBeNull();
    const runs = [1, 2, 3].map((k, i) => ({
      ...jumpRun(Array.from({ length: k }, (_, j) => [6000 + 400 * j, 6100 + 400 * j])),
      runIndex: i,
    }));
    const s = summarizeArrivalResult(runs);
    expect(s.visibleOver50).toBe(2);
    expect(s.spread.visibleOver50).toMatchObject({ n: 3, min: 1, max: 3 });
    expect(s.visibleMaxMs).toBe(100);
  });
});

describe('censored mark-to-settled', () => {
  const run = (gaps, i) => ({
    ...complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN, gaps }), probeOf(), { path: 'teleport' }),
    ),
    runIndex: i,
  });

  it('an unsettled run ranks +Infinity instead of being dropped, with settled/N beside it', () => {
    // 3000 (mark to reveal) + settle 600 / 1100 / unsettled (a hitch in the final 3 s)
    const s = summarizeArrivalResult([
      run([[8500, 8600]], 0),
      run([[9000, 9100]], 1),
      run([[38500, 38600]], 2),
    ]);
    // ranks [3600, 4100, Infinity]: the median is 4100 (the old drop-the-unsettled rule said 3850)
    expect(s.transferToSettledMs).toBe(4100);
    expect(s.transferToSettledCensored).toBe(false);
    expect(s.transferToSettledRuns).toBe(2);
    expect(s.transferToSettledN).toBe(3);
    expect(s.spread.transferToSettledMs).toMatchObject({ n: 2, min: 3600, max: 4100 });
    const most = summarizeArrivalResult([
      run([[8500, 8600]], 0),
      run([[38500, 38600]], 1),
      run([[38400, 38500]], 2),
    ]);
    expect(most.transferToSettledMs).toBeNull();
    expect(most.transferToSettledCensored).toBe(true);
    expect(most.transferToSettledRuns).toBe(1);
  });

  it('differs from transfer.settleMs: a hitch between mark and reveal moves only the latter', () => {
    const s = summarizeArrivalResult([run([[6000, 6100]], 0)]);
    // transfer window: the last hitch ends 1100 ms after the mark
    expect(s.transfer.settleMs).toBe(1100);
    // mark to reveal 3000, then the observed window is clean (settle 0)
    expect(s.transferToSettledMs).toBe(3000);
    expect(s.transfer.over50).toBe(1);
    expect(s.over50).toBe(0);
  });

  it('login has no mark: no mark-to-settled at all, never censored', () => {
    const s = summarizeArrivalResult([
      { ...summarizeArrivalRun(rawOf(), probeOf(), { path: 'login' }), runIndex: 0 },
    ]);
    expect(s.transferToSettledN).toBe(0);
    expect(s.transferToSettledMs).toBeNull();
    expect(s.transferToSettledCensored).toBe(false);
  });
});

describe('dungeon-enter proof in the run record', () => {
  const enter = (over = {}) =>
    complete(
      summarizeArrivalRun(
        rawOf(),
        probeOf({ before: at(80, 84), afterAnchor: at(5000, 0), ...over }),
        { path: 'dungeon-enter' },
      ),
    );
  it('requires the nearby exit when the probe knows, else flags movement-only', () => {
    expect(enter({ nearDungeonExit: true }).arrival.proof.proof).toBe('dungeon-exit');
    expect(enter({ nearDungeonExit: true }).valid).toBe(true);
    const far = enter({ nearDungeonExit: false });
    expect(far.valid).toBe(false);
    expect(far.invalidReasons).toEqual(['dungeon-not-entered']);
    expect(far.arrival.after.nearDungeonExit).toBe(false);
    const unknown = enter();
    expect(unknown.valid).toBe(true);
    expect(unknown.arrival.proof.proof).toBe('movement-only');
    expect(unknown.arrival.after.nearDungeonExit).toBeNull();
  });
});

describe('re-derivation from a stored record (no frames)', () => {
  // what a Phase 2 capture stored: clipped observed metrics with no straddler fields, the old
  // settle-derived waits, no visible block and no walk-blocked reason
  const asStored = (run, raw) => {
    const m = postLoadMetrics(
      { frameTimestampsMs: raw.frames, revealAtMs: run.arrival.observedAtMs, longTasks: [] },
      { horizonMs: 10000 },
    );
    delete m.straddlerEndMs;
    delete m.straddlerCounted;
    const { visible, ...rest } = run;
    const settle = m.settled ? m.timeToSettleMs : null;
    const wait = (from) => (settle === null ? null : r1(run.arrival.observedAtMs - from + settle));
    return {
      ...rest,
      metrics: m,
      coverToSettledMs: wait(run.arrival.coverUpAtMs ?? run.arrival.transferAtMs),
      transferToSettledMs: wait(run.arrival.transferAtMs),
    };
  };
  const live = (gaps, detAt) => {
    const raw = rawOf({ gaps });
    const run = jumpRun(gaps, detAt);
    return { raw, run, stored: asStored(run, raw) };
  };

  it('reproduces the live rule exactly when the clipped straddler was not a hitch', () => {
    // the stall is the only hitch: settle moves from 0 to its end, both waits with it
    const { run, stored } = live([[5050, 5300]], 5290);
    expect(stored.metrics.over50).toBe(0);
    expect(stored.transferToSettledMs).toBe(290);
    const again = rederiveArrivalRun(stored);
    expect(again.metrics).toEqual(run.metrics);
    expect(again.visible).toEqual(run.visible);
    expect(again.transferToSettledMs).toBe(300);
    expect(again.coverToSettledMs).toBe(run.coverToSettledMs);
    expect(again.valid).toBe(true);
  });

  it('reproduces the live rule when the clipped straddler was already a hitch', () => {
    // detected at 5200: clipped 100 (a hitch, not over 100), unclipped 250 (over 100)
    const { run, stored } = live(
      [
        [5050, 5300],
        [6000, 6100],
      ],
      5200,
    );
    expect(stored.metrics).toMatchObject({ over50: 2, over100: 0, maxFrameMs: 100 });
    const again = rederiveArrivalRun(stored);
    expect(again.metrics).toEqual(run.metrics);
    expect(again.metrics).toMatchObject({ over50: 2, over100: 1, maxFrameMs: 250 });
    expect(again.transferToSettledMs).toBe(run.transferToSettledMs);
  });

  it('leaves a reveal-anchored record clipped and only adds its visible block', () => {
    const raw = rawOf({ transitions: CURTAIN, gaps: [[7900, 8010]] });
    const run = complete(summarizeArrivalRun(raw, probeOf(), { path: 'teleport' }));
    const stored = asStored(run, raw);
    const again = rederiveArrivalRun(stored);
    expect(again.metrics).toEqual(stored.metrics);
    expect(again.visible).toEqual(run.visible);
  });

  it('an unknown straddler end still counts the stall but never invents a settle', () => {
    const m = countStraddlerInStoredMetrics({
      over50: 0,
      over100: 0,
      maxFrameMs: 20,
      revealFrameMs: 120,
      hitches: [],
      settled: true,
      timeToSettleMs: 0,
      seriesEndMs: 20000,
    });
    expect(m).toMatchObject({ over50: 1, over100: 1, maxFrameMs: 120, timeToSettleMs: 0 });
    expect(m.hitches).toEqual([{ atMs: null, ms: 120 }]);
  });

  const lookFix = {
    startAtMs: 8000,
    orbitEndAtMs: 11000,
    walkEndAtMs: 19600,
    walkStartPos: { x: 0, z: 0 },
    walkEndPos: { x: 0, z: 0.7 },
    blockers: { suspended: false, modal: false },
  };

  it('a stored look cell whose walk did not walk becomes invalid, walk-blocked; idempotent', () => {
    const run = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf({ look: lookFix }), {
        path: 'teleport',
        lookAround: true,
      }),
    );
    const { requestedYd, ...oldWalk } = run.look.walk;
    const stored = withValidity({
      ...run,
      runIndex: 0,
      look: { ...run.look, walk: oldWalk },
      arrival: { ...run.arrival, invalidReasons: [] },
    });
    expect(stored.valid).toBe(true);
    const result = {
      scenario: 'arrival',
      metadata: { lookAroundPlan: { walkYd: 60 }, horizonMs: 10000 },
      runs: [stored],
    };
    const again = rederiveArrivalResult(result, { at: 'T' });
    expect(again.runs[0].invalidReasons).toEqual(['walk-blocked']);
    expect(again.summary.validRuns).toBe(0);
    expect(again.median).toBeNull();
    expect(again.metadata.rederived).toMatchObject({ at: 'T' });
    expect(again.metadata.rederived.rules).toContain('walk-blocked');
    expect(rederiveArrivalResult(again, { at: 'T' })).toEqual(again);
    // a cell without a look-around is never walk-blocked
    const plain = complete(
      summarizeArrivalRun(rawOf({ transitions: CURTAIN }), probeOf(), { path: 'teleport' }),
    );
    expect(rederiveArrivalRun(plain).valid).toBe(true);
  });

  it('a stored dungeon-enter proof re-derives as movement-only; error runs pass through', () => {
    const run = complete(
      summarizeArrivalRun(rawOf(), probeOf({ before: at(80, 84), afterAnchor: at(5000, 0) }), {
        path: 'dungeon-enter',
      }),
    );
    const { proof, ...oldProof } = run.arrival.proof;
    const stored = { ...run, arrival: { ...run.arrival, proof: oldProof } };
    const again = rederiveArrivalRun(stored);
    expect(again.arrival.proof.proof).toBe('movement-only');
    expect(again.valid).toBe(true);
    const err = { error: 'boom', runIndex: 3 };
    expect(rederiveArrivalRun(err)).toBe(err);
  });
});
