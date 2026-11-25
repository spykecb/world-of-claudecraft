import { describe, expect, it } from 'vitest';
import {
  aggregateRuns,
  busyWindows,
  censoredMedian,
  median,
  POST_LOAD_HITCH_MS,
  POST_LOAD_HORIZON_MS,
  POST_LOAD_SETTLE_QUIET_MS,
  POST_LOAD_STUTTER_MS,
  POST_LOAD_VSYNC_RATES_HZ,
  POST_LOAD_WINDOWS_MS,
  possiblyVsynced,
  postLoadMetrics,
  samplerCostWindows,
} from '../scripts/profiler/post_load_metrics.mjs';

const REVEAL = 5000;

// Frame timestamps: the first frame at the reveal, 20 ms steps, and for each [t, d] hitch a
// frame ending at relative time t after an interval of d ms. Everything stays on integers.
function series({ hitches = [], endMs = 14000, step = 20, reveal = REVEAL }) {
  const out = [reveal];
  let cur = 0;
  const fill = (until) => {
    while (cur < until) {
      cur += step;
      out.push(reveal + cur);
    }
  };
  for (const [t, d] of [...hitches].sort((a, b) => a[0] - b[0])) {
    fill(t - d);
    cur = t;
    out.push(reveal + t);
  }
  fill(endMs);
  return out;
}

const metricsOf = (frameTimestampsMs, extra = {}, opts = {}) =>
  postLoadMetrics({ frameTimestampsMs, revealAtMs: REVEAL, ...extra }, opts);

describe('postLoadMetrics constants', () => {
  it('pins the agreed thresholds and windows', () => {
    expect(POST_LOAD_HITCH_MS).toBe(50);
    expect(POST_LOAD_STUTTER_MS).toBe(100);
    expect(POST_LOAD_SETTLE_QUIET_MS).toBe(3000);
    expect(POST_LOAD_HORIZON_MS).toBe(10000);
    expect(POST_LOAD_WINDOWS_MS).toEqual([
      [0, 2000],
      [2000, 5000],
      [5000, 10000],
    ]);
  });
});

describe('postLoadMetrics clean series', () => {
  it('settles at 0 with no hitches and exact fps in every window', () => {
    // 700 frames of 20 ms: 14 s. Intervals end at t = 20..14000.
    const m = metricsOf(series({}));
    expect(m.horizonMs).toBe(10000);
    expect(m.seriesEndMs).toBe(14000);
    expect(m.frames).toBe(500); // t = 20..10000 inclusive of the closed horizon
    expect(m.settled).toBe(true);
    expect(m.timeToSettleMs).toBe(0);
    expect(m.over50).toBe(0);
    expect(m.over100).toBe(0);
    expect(m.maxFrameMs).toBe(20);
    expect(m.p99FrameMs).toBe(20);
    expect(m.fpsOverall).toBe(50);
    expect(m.fps0to2).toBe(50);
    expect(m.fps2to5).toBe(50);
    expect(m.fps5to10).toBe(50);
    expect(m.longTaskCount).toBe(0);
    expect(m.longTaskTotalMs).toBe(0);
  });
});

describe('postLoadMetrics single spike', () => {
  const m = metricsOf(series({ hitches: [[1000, 120]] }));

  it('counts the spike and reports max and p99', () => {
    expect(m.frames).toBe(495);
    expect(m.over50).toBe(1);
    expect(m.over100).toBe(1);
    expect(m.maxFrameMs).toBe(120);
    // n = 495, index ceil(0.99 * 495) - 1 = 490 is still a 20 ms frame (the spike is index 494)
    expect(m.p99FrameMs).toBe(20);
  });

  it('settles exactly at the end of the spike', () => {
    expect(m.settled).toBe(true);
    expect(m.timeToSettleMs).toBe(1000);
  });

  it('lowers only the spike window fps, by the exact computed amount', () => {
    // window 0: 44 + 49 clean 20 ms intervals plus the 120 ms one: 94 over 1980 ms
    expect(m.fps0to2).toBe(47.47);
    expect(m.fps2to5).toBe(50);
    expect(m.fps5to10).toBe(50);
    expect(50 - m.fps0to2).toBeCloseTo(2.53, 10);
    expect(m.fpsOverall).toBe(49.5); // 495 intervals over exactly 10000 ms
  });
});

describe('postLoadMetrics hitch trains', () => {
  it('counts 60 ms frames as over50 only and never settles when the train runs to the end', () => {
    // 50 clean frames (to t = 1000), then 200 frames of 60 ms (t = 1060..13000)
    const hitches = Array.from({ length: 200 }, (_, k) => [1060 + 60 * k, 60]);
    const m = metricsOf(series({ hitches, endMs: 13000 }));
    expect(m.seriesEndMs).toBe(13000);
    expect(m.over50).toBe(150); // t = 1060..10000
    expect(m.over100).toBe(0);
    expect(m.maxFrameMs).toBe(60);
    expect(m.settled).toBe(false);
    expect(m.timeToSettleMs).toBeNull();
    // window 0: 50 intervals of 20 ms plus 16 of 60 ms (t = 1060..1960): 66 over 1960 ms
    expect(m.fps0to2).toBe(33.67);
  });

  it('settles at the last hitch when the train ends at 4 s and the series runs on', () => {
    // 50 hitches of 60 ms at t = 1060..4000, then 20 ms frames to 14 s
    const hitches = Array.from({ length: 50 }, (_, k) => [1060 + 60 * k, 60]);
    const m = metricsOf(series({ hitches }));
    expect(m.over50).toBe(50);
    expect(m.over100).toBe(0);
    expect(m.settled).toBe(true);
    expect(m.timeToSettleMs).toBe(4000);
  });
});

describe('postLoadMetrics late spikes', () => {
  it('settles at a spike after 9 s even with a clean first 9 s, and counts it in over50', () => {
    // the old "first quiet window" rule scored this 0; the last hitch decides now
    const m = metricsOf(series({ hitches: [[9120, 120]] }));
    expect(m.timeToSettleMs).toBe(9120);
    expect(m.settled).toBe(true);
    expect(m.over50).toBe(1);
    expect(m.over100).toBe(1);
  });

  it('keeps a spike at 11 s out of over50 but still feeds the settle test', () => {
    // hitches chain within 3 s of each other: 1000, 3500, 6000, 8500, then 11000 (past the horizon)
    const hitches = [1000, 3500, 6000, 8500, 11000].map((t) => [t, 120]);
    const m = metricsOf(series({ hitches }));
    expect(m.over50).toBe(4);
    expect(m.over100).toBe(4);
    expect(m.maxFrameMs).toBe(120);
    // without the 11 s hitch the answer would be 8500
    expect(m.timeToSettleMs).toBe(11000);
    expect(m.settled).toBe(true);
  });

  it('does not settle when the last hitch is within 3 s of the series end', () => {
    const hitches = [1000, 3500, 6000, 8500, 11000].map((t) => [t, 120]);
    const m = metricsOf(series({ hitches, endMs: 13999 - (13999 % 20) }));
    expect(m.seriesEndMs).toBe(13980);
    expect(m.settled).toBe(false);
    expect(m.timeToSettleMs).toBeNull();
  });
});

describe('postLoadMetrics degenerate series', () => {
  it('returns zeros and nulls for an empty series', () => {
    expect(metricsOf([])).toEqual({
      frames: 0,
      horizonMs: 10000,
      seriesEndMs: null,
      timeToSettleMs: null,
      settled: false,
      over50: 0,
      over100: 0,
      maxFrameMs: null,
      p99FrameMs: null,
      fpsOverall: null,
      fps0to2: null,
      fps2to5: null,
      fps5to10: null,
      longTaskCount: 0,
      longTaskTotalMs: 0,
      revealFrameMs: null,
      straddlerEndMs: null,
      straddlerCounted: false,
      medianFrameMs: null,
      iqrFrameMs: null,
      windowFrames: [0, 0, 0],
      hitches: [],
    });
  });

  it('has no interval from a single timestamp', () => {
    const m = metricsOf([REVEAL + 10], { longTasks: [{ startMs: REVEAL + 5, durationMs: 90 }] });
    expect(m.seriesEndMs).toBe(10);
    expect(m.frames).toBe(0);
    expect(m.fpsOverall).toBeNull();
    expect(m.maxFrameMs).toBeNull();
    expect(m.settled).toBe(false);
    expect(m.timeToSettleMs).toBeNull();
    expect(m.longTaskCount).toBe(0);
  });

  it('measures nothing for a series entirely before the reveal', () => {
    const ts = Array.from({ length: 51 }, (_, k) => k * 20); // 0..1000, reveal at 5000
    const m = metricsOf(ts);
    expect(m.seriesEndMs).toBe(-4000);
    expect(m.frames).toBe(0);
    expect(m.over50).toBe(0);
    expect(m.maxFrameMs).toBeNull();
    expect(m.p99FrameMs).toBeNull();
    expect(m.fpsOverall).toBeNull();
    expect(m.fps0to2).toBeNull();
    expect(m.settled).toBe(false);
    expect(m.timeToSettleMs).toBeNull();
  });

  it('ignores non-finite timestamps', () => {
    const m = metricsOf([REVEAL, Number.NaN, REVEAL + 20, Number.POSITIVE_INFINITY, REVEAL + 40]);
    expect(m.frames).toBe(2);
    expect(m.fpsOverall).toBe(50);
  });
});

describe('postLoadMetrics reveal straddle', () => {
  it('clips the interval that straddles the reveal to the post-reveal part', () => {
    // 4950 -> 5030 straddles 5000: clipped to 30 ms (unclipped it would be an 80 ms hitch)
    const m = metricsOf([4900, 4950, 5030, 5050]);
    expect(m.frames).toBe(2);
    expect(m.maxFrameMs).toBe(30);
    expect(m.over50).toBe(0);
    expect(m.fpsOverall).toBe(40); // 2 intervals over 30 + 20 ms
    expect(m.seriesEndMs).toBe(50);
  });

  it('excludes a huge interval that ends before the reveal', () => {
    const m = metricsOf([0, 4500, 5020, 5040]);
    expect(m.frames).toBe(2);
    expect(m.maxFrameMs).toBe(20);
    expect(m.over50).toBe(0);
    expect(m.over100).toBe(0);
    expect(m.fpsOverall).toBe(50);
  });

  it('does not treat an interval that starts exactly at the reveal as a straddler', () => {
    // clipping an interval starting AT the reveal changes nothing numerically (d = t either
    // way), so the observable difference is revealFrameMs: no straddler, null
    const m = metricsOf([REVEAL, REVEAL + 70]);
    expect(m.frames).toBe(1);
    expect(m.maxFrameMs).toBe(70);
    expect(m.over50).toBe(1);
    expect(m.revealFrameMs).toBeNull();
  });

  it('excludes an interval that ends exactly at the reveal', () => {
    const m = metricsOf([REVEAL - 200, REVEAL, REVEAL + 20]);
    expect(m.frames).toBe(1);
    expect(m.maxFrameMs).toBe(20);
    expect(m.over50).toBe(0);
    expect(m.fpsOverall).toBe(50);
  });

  it('reports the unclipped straddler as revealFrameMs while the counts stay clipped', () => {
    // 4950 -> 5030 is 80 ms unclipped, 30 ms clipped
    const m = metricsOf([4900, 4950, 5030, 5050]);
    expect(m.revealFrameMs).toBe(80);
    expect(m.maxFrameMs).toBe(30);
    expect(m.over50).toBe(0);
    expect(m.over100).toBe(0);
    expect(m.frames).toBe(2);
  });

  it('reports revealFrameMs null when no interval straddles the reveal', () => {
    expect(metricsOf([0, 4500, 5000, 5020, 5040]).revealFrameMs).toBeNull();
    expect(metricsOf(series({})).revealFrameMs).toBeNull();
    expect(metricsOf([]).revealFrameMs).toBeNull();
    expect(metricsOf([REVEAL + 10]).revealFrameMs).toBeNull();
  });
});

describe('postLoadMetrics window and horizon boundaries', () => {
  it('puts an interval ending exactly at 2000 in the 2-5 s window', () => {
    const m = metricsOf([0, 500, 2000, 2500].map((o) => REVEAL + o));
    expect(m.frames).toBe(3);
    expect(m.fps0to2).toBe(2); // only the t = 500 interval: 1 over 500 ms
    expect(m.fps2to5).toBe(1); // t = 2000 (1500 ms) and t = 2500 (500 ms): 2 over 2000 ms
    expect(m.fps5to10).toBeNull();
  });

  it('puts an interval ending exactly at 5000 in the 5-10 s window', () => {
    const m = metricsOf([0, 4000, 5000, 6000].map((o) => REVEAL + o));
    expect(m.fps0to2).toBeNull();
    expect(m.fps2to5).toBe(0.25); // t = 4000 only: 1 over 4000 ms
    expect(m.fps5to10).toBe(1); // t = 5000 and 6000: 2 over 2000 ms
  });

  it('includes an interval ending exactly at the horizon and excludes the next one', () => {
    const m = metricsOf([0, 9980, 10000, 10020].map((o) => REVEAL + o));
    expect(m.frames).toBe(2);
    expect(m.fpsOverall).toBe(0.2); // 2 over 10000 ms
    expect(m.fps5to10).toBe(0.2); // the last window is closed at its upper bound
    expect(m.maxFrameMs).toBe(9980);
  });

  it('honors a custom horizon', () => {
    const m = metricsOf(series({ endMs: 6000 }), {}, { horizonMs: 4000 });
    expect(m.horizonMs).toBe(4000);
    expect(m.frames).toBe(200);
  });
});

describe('postLoadMetrics fps is interval based', () => {
  it('uses 1000 * n / sum(d) across a long gap', () => {
    const m = metricsOf([0, 100, 200, 300, 2300].map((o) => REVEAL + o));
    // 4 intervals totalling 2300 ms: 1.74 fps, not frames / the 10 s horizon (0.4)
    expect(m.fpsOverall).toBe(1.74);
    expect(m.fpsOverall).not.toBe(0.4);
  });

  it('is not intervals over the window wall span', () => {
    // window 2-5 s holds the t = 2100 interval (2000 ms, starting in window 0) and t = 2200
    const m = metricsOf([0, 100, 2100, 2200].map((o) => REVEAL + o));
    expect(m.fps2to5).toBe(0.95); // 2 over 2100 ms
    // the span between its first and last frame (100 ms) would give 10, a 3 s window 0.67
    expect(m.fps2to5).not.toBe(10);
    expect(m.fps0to2).toBe(10); // t = 100 only: 1 over 100 ms
  });
});

describe('postLoadMetrics long tasks', () => {
  it('counts only tasks starting in [reveal, reveal + horizon)', () => {
    const longTasks = [
      { startMs: REVEAL - 0.1, durationMs: 500 }, // before the reveal
      { startMs: REVEAL, durationMs: 100.04 }, // at the reveal: in
      { startMs: REVEAL + 2000, durationMs: 60.06 }, // in
      { startMs: REVEAL + 9999.9, durationMs: 50 }, // in
      { startMs: REVEAL + 10000, durationMs: 700 }, // at reveal + horizon: out
      { startMs: REVEAL + 20000, durationMs: 900 }, // after
    ];
    const m = metricsOf(series({}), { longTasks });
    expect(m.longTaskCount).toBe(3);
    expect(m.longTaskTotalMs).toBe(210.1);
  });
});

describe('postLoadMetrics strict thresholds', () => {
  it('counts over50 only above 50 ms and over100 only above 100 ms', () => {
    // intervals of exactly 50, 50.0625, 100, 100.0625 (binary-exact, so no float noise)
    const m = metricsOf([0, 50, 100.0625, 200.0625, 300.125].map((o) => REVEAL + o));
    expect(m.frames).toBe(4);
    expect(m.over50).toBe(3); // 50.0625, 100, 100.0625; not the exact 50
    expect(m.over100).toBe(1); // 100.0625 only; not the exact 100
    expect(m.maxFrameMs).toBe(100.06);
  });

  it('counts nothing for intervals of exactly 50 ms', () => {
    const m = metricsOf([0, 50, 100].map((o) => REVEAL + o));
    expect(m.over50).toBe(0);
    expect(m.over100).toBe(0);
  });

  it('does not let an interval of exactly 50 ms break the settle quiet window', () => {
    const m = metricsOf(series({ hitches: [[1000, 50]], step: 10 }));
    expect(m.over50).toBe(0);
    expect(m.timeToSettleMs).toBe(0);
  });

  it('lets an interval just over 50 ms break the settle quiet window', () => {
    const m = metricsOf(series({ hitches: [[1000, 60]], step: 10 }));
    expect(m.over50).toBe(1);
    expect(m.timeToSettleMs).toBe(1000);
  });
});

describe('postLoadMetrics settle boundaries', () => {
  it('a hitch exactly 3000 ms after a candidate breaks that candidate quiet window', () => {
    const m = metricsOf(
      series({
        hitches: [
          [1000, 120],
          [4000, 120],
        ],
      }),
    );
    expect(m.timeToSettleMs).toBe(4000);
  });

  it('a hitch just past 3000 ms after an earlier one still moves settle to the later hitch', () => {
    // the old rule settled at 1000 here (a 3000 ms quiet window followed it); the last
    // hitch (4001) decides now, however long the quiet stretch before it was
    const m = metricsOf(
      series({
        hitches: [
          [1000, 120],
          [4001, 120],
        ],
      }),
    );
    expect(m.over50).toBe(2);
    expect(m.timeToSettleMs).toBe(4001);
  });

  it('settles on a series reaching exactly c + quiet and not on one a frame short', () => {
    const at = (endMs) => metricsOf(series({ hitches: [[1000, 120]], endMs })).timeToSettleMs;
    expect(at(4000)).toBe(1000);
    expect(at(3980)).toBeNull();
  });

  it('locates a hitch by its END time: a frame from 2930 to 3050 settles at 3050', () => {
    const offsets = [];
    for (let o = 0; o <= 2920; o += 20) offsets.push(o);
    offsets.push(2930, 3050);
    for (let o = 3070; o <= 14000; o += 20) offsets.push(o);
    const m = metricsOf(offsets.map((o) => REVEAL + o));
    expect(m.over50).toBe(1);
    expect(m.seriesEndMs).toBe(13990);
    expect(m.timeToSettleMs).toBe(3050); // the end, not the start (2930)
    expect(m.hitches).toEqual([{ atMs: 3050, ms: 120 }]);
    expect(m.settled).toBe(true);
  });
});

describe('postLoadMetrics settle definition (last hitch plus a full quiet window)', () => {
  it('no hitch at all settles at 0', () => {
    const m = metricsOf(series({ endMs: 4000 }));
    expect(m.timeToSettleMs).toBe(0);
    expect(m.settled).toBe(true);
    expect(m.hitches).toEqual([]);
  });

  it('hitches only between 4 and 8 s settle at the last hitch end, never 0', () => {
    // the first 3 s are quiet, which the old rule scored as settle 0
    const hitches = [4000, 5500, 7000, 8000].map((t) => [t, 100]);
    const m = metricsOf(series({ hitches }));
    expect(m.timeToSettleMs).toBe(8000);
    expect(m.timeToSettleMs).not.toBe(0);
    expect(m.settled).toBe(true);
    expect(m.hitches).toEqual(hitches.map(([atMs, ms]) => ({ atMs, ms })));
  });

  it('a hitch inside the final 3000 ms of the series is censored (null)', () => {
    const m = metricsOf(series({ hitches: [[11500, 90]], endMs: 14000 }));
    expect(m.seriesEndMs).toBe(14000);
    expect(m.timeToSettleMs).toBeNull();
    expect(m.settled).toBe(false);
  });

  it('settles when seriesEnd - L is exactly 3000, and not one frame short', () => {
    const at = (endMs) => metricsOf(series({ hitches: [[6000, 90]], endMs }));
    expect(at(9000).seriesEndMs - 6000).toBe(3000);
    expect(at(9000).timeToSettleMs).toBe(6000);
    expect(at(8980).timeToSettleMs).toBeNull();
  });

  it('counts a clipped straddler that is still over 50 ms (over50 and settle)', () => {
    // 4900 -> 5070 straddles the 5000 reveal: clipped to 70 ms, still a hitch ending at t = 70
    const ts = [4900, 5070];
    for (let o = 90; o <= 4000; o += 20) ts.push(REVEAL + o);
    const m = metricsOf(ts);
    expect(m.revealFrameMs).toBe(170);
    expect(m.maxFrameMs).toBe(70);
    expect(m.over50).toBe(1);
    expect(m.hitches).toEqual([{ atMs: 70, ms: 70 }]);
    expect(m.timeToSettleMs).toBe(70);
  });

  it('straddler count: a non-reveal anchor counts the straddling stall unclipped', () => {
    // 4900 -> 5050 straddles the anchor: 150 ms unclipped, 50 ms clipped (not a hitch clipped)
    const ts = [4900, 5050];
    for (let o = 70; o <= 4000; o += 20) ts.push(REVEAL + o);
    const clip = metricsOf(ts);
    const count = metricsOf(ts, {}, { straddler: 'count' });
    expect(clip.straddlerCounted).toBe(false);
    expect(count.straddlerCounted).toBe(true);
    expect(clip.straddlerEndMs).toBe(50);
    expect(count.straddlerEndMs).toBe(50);
    expect([clip.over50, count.over50]).toEqual([0, 1]);
    expect([clip.over100, count.over100]).toEqual([0, 1]);
    expect([clip.maxFrameMs, count.maxFrameMs]).toEqual([50, 150]);
    expect(count.hitches).toEqual([{ atMs: 50, ms: 150 }]);
    // the stall is a hitch now, so settle is its end instead of 0
    expect([clip.timeToSettleMs, count.timeToSettleMs]).toEqual([0, 50]);
    // the distribution statistics keep the clipped value either way
    expect(count.revealFrameMs).toBe(150);
    expect(count.p99FrameMs).toBe(clip.p99FrameMs);
    expect(count.fpsOverall).toBe(clip.fpsOverall);
    expect(count.fps0to2).toBe(clip.fps0to2);
    expect(count.medianFrameMs).toBe(clip.medianFrameMs);
  });

  it('straddler count changes nothing when nothing straddles, or the straddler is short', () => {
    const none = series({ hitches: [[3000, 90]] });
    expect(metricsOf(none, {}, { straddler: 'count' })).toEqual({
      ...metricsOf(none),
      straddlerCounted: true,
    });
    // 4990 -> 5030: 40 ms unclipped, never a hitch
    const short = [4990, 5030, 5050, 5070];
    const c = metricsOf(short, {}, { straddler: 'count' });
    expect(c.over50).toBe(0);
    expect(c.maxFrameMs).toBe(40);
    expect(metricsOf(short).maxFrameMs).toBe(30);
  });

  it('a clipped straddler at or under 50 ms is not a hitch', () => {
    const ts = [4900, 5050];
    for (let o = 70; o <= 4000; o += 20) ts.push(REVEAL + o);
    const m = metricsOf(ts);
    expect(m.revealFrameMs).toBe(150);
    expect(m.over50).toBe(0);
    expect(m.timeToSettleMs).toBe(0);
  });
});

describe('postLoadMetrics distribution and per-window frame counts', () => {
  it('reports the median interval, the nearest-rank IQR and the frames per window', () => {
    const m = metricsOf(series({}));
    expect(m.medianFrameMs).toBe(20);
    expect(m.iqrFrameMs).toBe(0);
    expect(m.windowFrames).toEqual([99, 150, 251]); // t in [20,2000), [2000,5000), [5000,10000]
    expect(m.windowFrames.reduce((a, b) => a + b, 0)).toBe(m.frames);
  });

  it('computes the IQR from ceil(p n) - 1 ranks', () => {
    // intervals 1..8 ms in order: q25 = index 1 (2 ms), q75 = index 5 (6 ms)
    const ts = [REVEAL];
    for (let k = 1; k <= 8; k++) ts.push(ts[ts.length - 1] + k);
    const m = metricsOf(ts);
    expect(m.iqrFrameMs).toBe(4);
    expect(m.medianFrameMs).toBe(4.5);
  });
});

describe('possiblyVsynced', () => {
  it('flags a tight distribution on each common refresh period', () => {
    for (const hz of POST_LOAD_VSYNC_RATES_HZ) expect(possiblyVsynced(1000 / hz, 0.1)).toBe(true);
    expect(POST_LOAD_VSYNC_RATES_HZ).toEqual([60, 120, 144, 165]);
  });

  it('honors the 2% tolerance and the 0.5 ms IQR ceiling exactly', () => {
    const p60 = 1000 / 60;
    expect(possiblyVsynced(p60 * 1.019, 0.1)).toBe(true);
    expect(possiblyVsynced(p60 * 1.021, 0.1)).toBe(false);
    expect(possiblyVsynced(p60, 0.49)).toBe(true);
    expect(possiblyVsynced(p60, 0.5)).toBe(false); // strictly under 0.5 ms
  });

  it('never flags an unknown or an uncapped-looking distribution', () => {
    expect(possiblyVsynced(null, 0.1)).toBe(false);
    expect(possiblyVsynced(16.67, null)).toBe(false);
    expect(possiblyVsynced(11.2, 0.1)).toBe(false); // 89 fps: no refresh period near it
    expect(possiblyVsynced(16.67, 3)).toBe(false); // jittery: not a vsync lock
  });
});

describe('postLoadMetrics p99 index', () => {
  // n distinct durations (1..n times unit) in a deterministic non-ascending order, as one run
  // of ascending timestamps from the reveal. Multiplier 7 is coprime to each modulus used.
  const permuted = (n, unit) => {
    const out = [REVEAL];
    let cur = REVEAL;
    for (let k = 1; k <= n; k++) {
      cur += ((7 * k) % (n + 1)) * unit;
      out.push(cur);
    }
    return out;
  };

  it('takes ceil(0.99 n) - 1 for n = 100: the 99th smallest of 1..100 ms', () => {
    const m = metricsOf(permuted(100, 1));
    expect(m.frames).toBe(100);
    expect(m.maxFrameMs).toBe(100);
    expect(m.p99FrameMs).toBe(99);
  });

  it('separates ceil from round for n = 170 (0.99 n = 168.3)', () => {
    // ceil -> index 168 -> 169 * 0.25; round or floor -> index 167 -> 168 * 0.25
    const m = metricsOf(permuted(170, 0.25));
    expect(m.frames).toBe(170);
    expect(m.p99FrameMs).toBe(42.25);
  });

  it('separates ceil from floor for n = 110 (0.99 n = 108.9)', () => {
    // ceil and round -> index 108 -> 109 * 0.25; floor -> index 107 -> 108 * 0.25
    const m = metricsOf(permuted(110, 0.25));
    expect(m.frames).toBe(110);
    expect(m.p99FrameMs).toBe(27.25);
  });
});

describe('postLoadMetrics edge inputs', () => {
  it('counts a long task with a non-finite duration but adds nothing to the total', () => {
    const m = metricsOf(series({}), {
      longTasks: [
        { startMs: REVEAL + 1, durationMs: Number.NaN },
        { startMs: REVEAL + 2, durationMs: Number.POSITIVE_INFINITY },
        { startMs: REVEAL + 3, durationMs: 40 },
      ],
    });
    expect(m.longTaskCount).toBe(3);
    expect(m.longTaskTotalMs).toBe(40);
    const only = metricsOf(series({}), {
      longTasks: [{ startMs: REVEAL + 1, durationMs: Number.NaN }],
    });
    expect(only.longTaskCount).toBe(1);
    expect(only.longTaskTotalMs).toBe(0);
  });

  it('reports fps null, not Infinity, when every measured interval has zero length', () => {
    // equal timestamps after the reveal: two intervals ending at t = 10, each d = 0
    const m = metricsOf([REVEAL + 10, REVEAL + 10, REVEAL + 10]);
    expect(m.frames).toBe(2);
    expect(m.fpsOverall).toBeNull();
    expect(m.fps0to2).toBeNull();
    expect(m.maxFrameMs).toBe(0);
  });
});

describe('median', () => {
  it('handles odd, even, empty and non-finite input', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    expect(median([])).toBeNull();
    expect(median(undefined)).toBeNull();
    expect(median([Number.NaN, Number.POSITIVE_INFINITY, 5, 1])).toBe(3);
    expect(median([Number.NaN, null, undefined])).toBeNull();
  });
});

describe('aggregateRuns', () => {
  const runs = [
    {
      frames: 500,
      timeToSettleMs: 0,
      settled: true,
      over50: 0,
      maxFrameMs: 20,
      p99FrameMs: null,
      fpsOverall: 50,
    },
    {
      frames: 495,
      timeToSettleMs: 1000,
      settled: true,
      over50: 1,
      maxFrameMs: 120,
      p99FrameMs: null,
      fpsOverall: 49.5,
    },
    {
      frames: 400,
      timeToSettleMs: null,
      settled: false,
      over50: 150,
      maxFrameMs: 60,
      p99FrameMs: null,
      fpsOverall: null,
    },
  ];

  it('takes the median of every numeric field and counts settled runs', () => {
    const agg = aggregateRuns(runs);
    expect(agg.runs).toBe(3);
    expect(agg.validRuns).toBe(3);
    expect(agg.settledRuns).toBe(2);
    expect(agg.settleCensored).toBe(false);
    expect(agg.median).toEqual({
      frames: 495,
      // censored: the unsettled run ranks as +Infinity, so the median of 0, 1000, Inf is 1000
      // (dropping it would give 500)
      timeToSettleMs: 1000,
      over50: 1,
      maxFrameMs: 60,
      p99FrameMs: null, // null in every run stays null
      fpsOverall: 49.75, // median of 50 and 49.5
    });
  });

  it('aggregates real postLoadMetrics outputs and drops no numeric field', () => {
    const clean = metricsOf(series({}));
    const agg = aggregateRuns([clean, clean, metricsOf(series({ hitches: [[1000, 120]] }))]);
    expect(agg.runs).toBe(3);
    expect(agg.settledRuns).toBe(3);
    expect(agg.median.over50).toBe(0);
    expect(agg.median.timeToSettleMs).toBe(0);
    expect(agg.median.maxFrameMs).toBe(20);
    expect(agg.median.frames).toBe(500);
    expect(agg.median.revealFrameMs).toBeNull();
    // a literal list of the numeric or null keys of a real output (everything but settled)
    const NUMERIC_OR_NULL_KEYS = [
      'frames',
      'fps0to2',
      'fps2to5',
      'fps5to10',
      'fpsOverall',
      'horizonMs',
      'iqrFrameMs',
      'longTaskCount',
      'longTaskTotalMs',
      'maxFrameMs',
      'medianFrameMs',
      'over100',
      'over50',
      'p99FrameMs',
      'revealFrameMs',
      'seriesEndMs',
      'straddlerEndMs',
      'timeToSettleMs',
    ].sort();
    const NON_NUMERIC_KEYS = ['hitches', 'settled', 'straddlerCounted', 'windowFrames'];
    expect(
      Object.keys(clean)
        .filter((k) => !NON_NUMERIC_KEYS.includes(k))
        .sort(),
    ).toEqual(NUMERIC_OR_NULL_KEYS);
    expect(Object.keys(agg.median).sort()).toEqual(NUMERIC_OR_NULL_KEYS);
  });

  it('handles an empty list', () => {
    expect(aggregateRuns([])).toEqual({
      runs: 0,
      median: {},
      settledRuns: 0,
      validRuns: 0,
      settleCensored: false,
    });
  });

  it('censors the settle median on a mixed set and serializes it as null plus a flag', () => {
    const run = (settleMs) => ({
      timeToSettleMs: settleMs,
      settled: settleMs !== null,
      over50: 1,
    });
    // 2 unsettled of 3: the middle value is +Infinity
    const mostly = aggregateRuns([run(400), run(null), run(null)]);
    expect(mostly.median.timeToSettleMs).toBeNull();
    expect(mostly.settleCensored).toBe(true);
    expect(mostly.settledRuns).toBe(1);
    expect(mostly.validRuns).toBe(3);
    expect(JSON.parse(JSON.stringify(mostly)).median.timeToSettleMs).toBeNull();
    // 1 unsettled of 3: ranked last, the median is the larger settled value
    const once = aggregateRuns([run(400), run(null), run(100)]);
    expect(once.median.timeToSettleMs).toBe(400);
    expect(once.settleCensored).toBe(false);
    expect(once.settledRuns).toBe(2);
    // an even set whose middle pair includes Infinity is censored too
    const even = aggregateRuns([run(100), run(200), run(null), run(null)]);
    expect(even.median.timeToSettleMs).toBeNull();
    expect(even.settleCensored).toBe(true);
  });
});

describe('censoredMedian', () => {
  it('ranks Infinity above finite values and ignores null and NaN', () => {
    const inf = Number.POSITIVE_INFINITY;
    expect(censoredMedian([5, inf, 1])).toEqual({ value: 5, censored: false });
    expect(censoredMedian([inf, inf, 1])).toEqual({ value: null, censored: true });
    expect(censoredMedian([1, 3, null, Number.NaN])).toEqual({ value: 2, censored: false });
    expect(censoredMedian([])).toEqual({ value: null, censored: false });
    expect(censoredMedian([Number.NEGATIVE_INFINITY, 4])).toEqual({ value: 4, censored: false });
  });
});

describe('busyWindows', () => {
  const REV = 1000;
  const bucket = (count, avg) => ({ count, avg });

  it('attributes normal deltas to the window of the current sample', () => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: bucket(10, 2), hud: bucket(10, 1), sim: bucket(10, 0.5) } },
      {
        atMs: 2500,
        mainMs: { renderer: bucket(20, 2.5), hud: bucket(20, 1), sim: bucket(20, 0.5) },
      },
      { atMs: 3500, mainMs: { renderer: bucket(30, 3), hud: bucket(30, 1), sim: bucket(30, 0.5) } },
      {
        atMs: 7000,
        mainMs: { renderer: bucket(40, 3.5), hud: bucket(40, 1), sim: bucket(40, 0.5) },
      },
    ];
    expect(busyWindows(samples, REV)).toEqual([
      {
        window: '0-2s',
        rendererMs: 50,
        hudMs: 20,
        eventsMs: 0, // missing bucket counts as 0
        simMs: 10,
        totalMs: 80,
        samples: 2,
        spanMs: 1500, // 1500 - reveal (first sample), then 2500 - 1500
        perSecondMs: 53.33,
        frames: null, // no frame counts passed
        perFrameMs: null,
        truncated: false,
        usable: true,
      },
      {
        window: '2-5s',
        rendererMs: 40,
        hudMs: 10,
        eventsMs: 0,
        simMs: 5,
        totalMs: 55,
        samples: 1,
        spanMs: 1000,
        perSecondMs: 55,
        frames: null,
        perFrameMs: null,
        truncated: false,
        usable: true,
      },
      {
        window: '5-10s',
        rendererMs: 50,
        hudMs: 10,
        eventsMs: 0,
        simMs: 5,
        totalMs: 65,
        samples: 1,
        spanMs: 3500,
        perSecondMs: 18.57,
        frames: null,
        perFrameMs: null,
        truncated: false,
        usable: true,
      },
    ]);
  });

  it('treats a count drop (perf.reset) as a baseline of 0', () => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: bucket(100, 2), hud: bucket(100, 1) } }, // 200 + 100
      { atMs: 2300, mainMs: { renderer: bucket(5, 4), hud: bucket(5, 1) } }, // reset: +20 and +5
    ];
    const [w0] = busyWindows(samples, REV);
    expect(w0.rendererMs).toBe(220);
    expect(w0.hudMs).toBe(105);
    expect(w0.totalMs).toBe(325);
  });

  it('resets every bucket when any one bucket count drops', () => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: bucket(100, 2), hud: bucket(50, 1) } },
      { atMs: 2300, mainMs: { renderer: bucket(5, 4), hud: bucket(60, 1) } },
    ];
    const [w0] = busyWindows(samples, REV);
    expect(w0.rendererMs).toBe(220); // 200 + 20
    expect(w0.hudMs).toBe(110); // 50 + the whole 60, not 50 + 10
  });

  it('flags truncated only when a bucket count reaches 7200 in that window', () => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: bucket(7199, 1) } }, // w0, just under the cap
      { atMs: 3500, mainMs: { renderer: bucket(7200, 1) } }, // w1, at the cap
    ];
    const ws = busyWindows(samples, REV);
    expect(ws.map((w) => w.truncated)).toEqual([false, true, false]);
    expect(ws.map((w) => w.usable)).toEqual([true, false, true]); // callers skip unusable ones
    expect(ws[0].rendererMs).toBe(7199);
    expect(ws[1].rendererMs).toBe(1);
  });

  it('only advances the baseline for pre-reveal samples and ignores post-horizon ones', () => {
    const samples = [
      { atMs: 500, mainMs: { renderer: bucket(10, 1) } }, // t = -500
      { atMs: 1500, mainMs: { renderer: bucket(30, 1) } }, // delta 20 in window 0
      { atMs: 12000, mainMs: { renderer: bucket(50, 1) } }, // t = 11000: no window
    ];
    const ws = busyWindows(samples, REV);
    expect(ws.map((w) => w.rendererMs)).toEqual([20, 0, 0]);
    expect(ws.map((w) => w.samples)).toEqual([1, 0, 0]);
  });

  it('puts a sample at exactly 2000 ms in the 2-5 s window', () => {
    const ws = busyWindows([{ atMs: REV + 2000, mainMs: { sim: bucket(4, 2.5) } }], REV);
    expect(ws.map((w) => w.simMs)).toEqual([0, 10, 0]);
  });

  it('returns three zeroed windows for empty samples', () => {
    const zero = {
      rendererMs: 0,
      hudMs: 0,
      eventsMs: 0,
      simMs: 0,
      totalMs: 0,
      samples: 0,
      spanMs: 0,
      perSecondMs: null,
      frames: null,
      perFrameMs: null,
      truncated: false,
      usable: true,
    };
    expect(busyWindows([], REV)).toEqual([
      { window: '0-2s', ...zero },
      { window: '2-5s', ...zero },
      { window: '5-10s', ...zero },
    ]);
    expect(busyWindows(undefined, REV)).toHaveLength(3);
  });
});

describe('busyWindows per-bucket truncation and reset (every bucket, not only renderer)', () => {
  const REV = 1000;
  const field = { hud: 'hudMs', events: 'eventsMs', sim: 'simMs' };

  it.each(['hud', 'events', 'sim'])('flags truncation when only %s reaches 7200', (name) => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: { count: 10, avg: 1 }, [name]: { count: 7199, avg: 1 } } },
      { atMs: 3500, mainMs: { renderer: { count: 20, avg: 1 }, [name]: { count: 7200, avg: 1 } } },
    ];
    const ws = busyWindows(samples, REV);
    expect(ws.map((w) => w.truncated)).toEqual([false, true, false]);
    expect(ws.map((w) => w.usable)).toEqual([true, false, true]);
    expect(ws[1][field[name]]).toBe(1);
  });

  it.each(['hud', 'events', 'sim'])(
    'resets every bucket baseline when only %s count drops',
    (name) => {
      const samples = [
        { atMs: 1500, mainMs: { renderer: { count: 100, avg: 2 }, [name]: { count: 50, avg: 1 } } },
        { atMs: 2300, mainMs: { renderer: { count: 110, avg: 2 }, [name]: { count: 5, avg: 1 } } },
      ];
      const [w0] = busyWindows(samples, REV);
      // renderer 200 then the whole 220 (baseline 0), not 200 + 20
      expect(w0.rendererMs).toBe(420);
      expect(w0[field[name]]).toBe(55); // 50 + the whole 5
    },
  );
});

describe('busyWindows rates', () => {
  const REV = 1000;
  it('divides busy by the covered span and by the window frame count', () => {
    const samples = [
      { atMs: 1500, mainMs: { renderer: { count: 10, avg: 4 } } }, // 40 over 500 ms
      { atMs: 2000, mainMs: { renderer: { count: 20, avg: 4 } } }, // +40 over 500 ms
      { atMs: 4000, mainMs: { renderer: { count: 30, avg: 4 } } }, // w1: +40 over 2000 ms
    ];
    const ws = busyWindows(samples, REV, POST_LOAD_WINDOWS_MS, [80, 200, 0]);
    expect(ws[0]).toMatchObject({ totalMs: 80, spanMs: 1000, perSecondMs: 80, frames: 80 });
    expect(ws[0].perFrameMs).toBe(1);
    expect(ws[1]).toMatchObject({ totalMs: 40, spanMs: 2000, perSecondMs: 20, frames: 200 });
    expect(ws[1].perFrameMs).toBe(0.2);
    // no sample and no frames: both rates unknown, never 0
    expect(ws[2]).toMatchObject({ samples: 0, frames: 0, perSecondMs: null, perFrameMs: null });
  });
});

describe('samplerCostWindows', () => {
  const REV = 1000;
  it('sums the per-call cost into the window of each call start', () => {
    const calls = [
      { atMs: 900, ms: 50 }, // before the reveal: no window
      { atMs: 1000, ms: 1.5 }, // t = 0: window 0
      { atMs: 2999, ms: 2 }, // window 0
      { atMs: 3000, ms: 3 }, // t = 2000: window 1
      { atMs: 11000, ms: 4 }, // t = 10000: the closed end of window 2
      { atMs: 11001, ms: 99 }, // past the horizon
      { atMs: Number.NaN, ms: 7 }, // ignored
    ];
    expect(samplerCostWindows(calls, REV)).toEqual([3.5, 3, 4]);
  });

  it('is null when the collector shipped no per-call timings', () => {
    expect(samplerCostWindows(undefined, REV)).toBeNull();
    expect(samplerCostWindows(40, REV)).toBeNull();
    expect(samplerCostWindows([], REV)).toEqual([0, 0, 0]);
  });
});
