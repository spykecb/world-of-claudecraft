// Pure post-load (post-curtain) metric math for the profiler. No DOM, no puppeteer: every
// input is plain data, so it unit-tests directly (tests/post_load_metrics.test.mjs).
//
// All times are ms on the page performance.now() clock. Frame timestamps are rAF callback
// timestamps in ascending order. "Relative" times are measured from the curtain reveal.
//
// Definitions (each pinned by a test):
// - Interval i (i >= 1) ends at ts[i] with duration d = ts[i] - ts[i-1] and relative end
//   time t = ts[i] - reveal. Only intervals with t > 0 count (an interval ending exactly AT
//   the reveal is excluded). The one interval that straddles the reveal
//   (ts[i-1] < reveal < ts[i]) is CLIPPED to d = t so curtain time never counts as a frame.
//   Its UNCLIPPED duration is reported separately as revealFrameMs (informational only: it is
//   not part of over50 / over100 / max, which stay clipped); null when nothing straddles.
//   straddlerEndMs is that interval's relative end t (null when nothing straddles).
// - opts.straddler 'count' (default 'clip'): for an anchor that is NOT a curtain reveal (an
//   arrival detected by a position jump or a state change), the straddling frame IS the stall
//   the player sees, so the COUNTING statistics take it UNCLIPPED: over50, over100, maxFrameMs,
//   the hitch list and therefore settle. The distribution statistics (fps, p99, medianFrameMs,
//   iqrFrameMs) keep the clipped value so curtain or pre-anchor time never inflates a rate.
//   straddlerCounted records which rule ran.
// - The measured set is the intervals with t <= horizon (closed at the horizon). The three
//   FPS windows are [lo, hi) on t, except the last one, which is closed at its hi so every
//   measured interval lands in exactly one window with the default windows.
// - FPS is interval based: 1000 * n / sum(d), never frames over wall span.
// - over50 / over100 are STRICT > on d. p99 is index ceil(0.99 n) - 1 of the ascending sort.
// - Settle: hitches are intervals with d > hitchMs (STRICT; the straddler clipped, or
//   unclipped under straddler 'count') whose end time t is after the reveal, over the WHOLE
//   series (not just the horizon). A hitch is located by its END time t: a frame is
//   attributed to the instant it completes, the same convention as every other interval metric here (fps windows, over50, max).
//   No hitch at all: settle = 0. Otherwise L = the end time of the LAST hitch; when the
//   series runs at least quiet ms past it (seriesEnd - L >= quiet, so exactly quiet settles)
//   settle = L, else settle = null (censored: not settled within the series). A run that is
//   quiet for its first 3 s and then hitches at 6 s settles at that 6 s hitch, never at 0.
//   A series with no post-reveal interval at all measures nothing, so settle is null there.
// - medianFrameMs / iqrFrameMs describe the measured set's interval distribution (median,
//   and the nearest-rank q75 minus q25), the input of the possibly-vsynced guard.
// - windowFrames[k] counts the measured intervals of FPS window k (the per-frame busy divisor).
// - hitches lists every hitch over the whole series as { atMs: t, ms: d } (audit trail).
// - Long tasks count when start is in [reveal, reveal + horizon).

export const POST_LOAD_HITCH_MS = 50;
export const POST_LOAD_STUTTER_MS = 100;
export const POST_LOAD_SETTLE_QUIET_MS = 3000;
export const POST_LOAD_HORIZON_MS = 10000;
export const POST_LOAD_WINDOWS_MS = [
  [0, 2000],
  [2000, 5000],
  [5000, 10000],
];
/** Common display refresh rates: a tight interval distribution on one of them means vsync. */
export const POST_LOAD_VSYNC_RATES_HZ = Object.freeze([60, 120, 144, 165]);
/** Relative tolerance of the median interval to a refresh period, and the IQR ceiling (ms). */
export const POST_LOAD_VSYNC_TOLERANCE = 0.02;
export const POST_LOAD_VSYNC_MAX_IQR_MS = 0.5;

// The perf ring holds this many samples per bucket; a count at the cap means truncation.
const PERF_RING_CAP = 7200;

const round = (v, digits = 2) => {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
};

// Index of the window holding relative time t: [lo, hi), last window closed at its hi.
const windowIndex = (t, windowsMs) => {
  for (let k = 0; k < windowsMs.length; k++) {
    const [lo, hi] = windowsMs[k];
    if (t >= lo && (t < hi || (k === windowsMs.length - 1 && t === hi))) return k;
  }
  return -1;
};

const windowLabel = ([lo, hi]) => `${lo / 1000}-${hi / 1000}s`;

const emptyMetrics = (horizonMs, seriesEndMs, windowCount) => ({
  frames: 0,
  horizonMs,
  seriesEndMs,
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
  windowFrames: Array.from({ length: windowCount }, () => 0),
  hitches: [],
});

// Nearest-rank quantile of an ascending array: index ceil(p n) - 1, clamped.
const nearestRank = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];

/**
 * Post-load metrics for one run.
 * @param frameTimestampsMs ascending rAF timestamps
 * @param revealAtMs curtain reveal time on the same clock
 * @param longTasks [{ startMs, durationMs }]
 * @param opts { horizonMs, settleQuietMs, hitchMs, stutterMs, windowsMs, straddler }
 */
export function postLoadMetrics({ frameTimestampsMs, revealAtMs, longTasks = [] }, opts = {}) {
  const horizonMs = opts.horizonMs ?? POST_LOAD_HORIZON_MS;
  const quietMs = opts.settleQuietMs ?? POST_LOAD_SETTLE_QUIET_MS;
  const hitchMs = opts.hitchMs ?? POST_LOAD_HITCH_MS;
  const stutterMs = opts.stutterMs ?? POST_LOAD_STUTTER_MS;
  const windowsMs = opts.windowsMs ?? POST_LOAD_WINDOWS_MS;
  const countStraddler = opts.straddler === 'count';

  const ts = (frameTimestampsMs ?? []).filter((x) => Number.isFinite(x));
  if (ts.length === 0) return emptyMetrics(horizonMs, null, windowsMs.length);
  const seriesEnd = ts[ts.length - 1] - revealAtMs;
  // A single timestamp has no interval: counts stay 0 and every ratio is null.
  if (ts.length < 2) return emptyMetrics(horizonMs, round(seriesEnd), windowsMs.length);

  // Every interval that ends after the reveal, with the straddler clipped (d). c is the value
  // the counting statistics use: d, or the unclipped duration of the straddler under 'count'.
  const intervals = [];
  let revealFrameMs = null;
  let straddlerEndMs = null;
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i] - revealAtMs;
    if (t <= 0) continue;
    const straddles = ts[i - 1] < revealAtMs;
    if (straddles) {
      revealFrameMs = round(ts[i] - ts[i - 1]);
      straddlerEndMs = round(t);
    }
    const d = straddles ? t : ts[i] - ts[i - 1];
    const c = straddles && countStraddler ? ts[i] - ts[i - 1] : d;
    intervals.push({ t, d, c });
  }

  const measured = intervals.filter((iv) => iv.t <= horizonMs);
  const durations = measured.map((iv) => iv.d).sort((a, b) => a - b);
  const counted = measured.map((iv) => iv.c).sort((a, b) => a - b);
  const n = durations.length;

  const fpsOf = (set) => {
    if (set.length === 0) return null;
    const sum = set.reduce((acc, iv) => acc + iv.d, 0);
    return sum > 0 ? round((1000 * set.length) / sum) : null;
  };
  const perWindow = windowsMs.map(() => []);
  for (const iv of measured) {
    const k = windowIndex(iv.t, windowsMs);
    if (k >= 0) perWindow[k].push(iv);
  }

  // Settle over the whole series: the end of the last hitch, if the series outlives it by
  // the quiet window; 0 with no hitch; null (censored) otherwise.
  const hitches = intervals.filter((iv) => iv.c > hitchMs);
  let timeToSettleMs = null;
  if (intervals.length > 0) {
    if (hitches.length === 0) {
      timeToSettleMs = 0;
    } else {
      const last = hitches[hitches.length - 1].t;
      if (seriesEnd - last >= quietMs) timeToSettleMs = round(last);
    }
  }

  const longInHorizon = (longTasks ?? []).filter(
    (lt) => lt.startMs >= revealAtMs && lt.startMs < revealAtMs + horizonMs,
  );

  return {
    frames: n,
    horizonMs,
    seriesEndMs: round(seriesEnd),
    timeToSettleMs,
    settled: timeToSettleMs !== null,
    over50: counted.filter((d) => d > hitchMs).length,
    over100: counted.filter((d) => d > stutterMs).length,
    maxFrameMs: n > 0 ? round(counted[n - 1]) : null,
    p99FrameMs: n > 0 ? round(nearestRank(durations, 0.99)) : null,
    fpsOverall: fpsOf(measured),
    fps0to2: fpsOf(perWindow[0] ?? []),
    fps2to5: fpsOf(perWindow[1] ?? []),
    fps5to10: fpsOf(perWindow[2] ?? []),
    longTaskCount: longInHorizon.length,
    longTaskTotalMs: round(
      longInHorizon.reduce(
        (acc, lt) => acc + (Number.isFinite(lt.durationMs) ? lt.durationMs : 0),
        0,
      ),
      1,
    ),
    revealFrameMs,
    straddlerEndMs,
    straddlerCounted: countStraddler,
    medianFrameMs: n > 0 ? round(median(durations)) : null,
    iqrFrameMs: n > 0 ? round(nearestRank(durations, 0.75) - nearestRank(durations, 0.25)) : null,
    windowFrames: perWindow.map((set) => set.length),
    hitches: hitches.map((iv) => ({ atMs: round(iv.t), ms: round(iv.c) })),
  };
}

/**
 * The possibly-vsynced guard: the median interval sits within 2% of a common refresh
 * period (60, 120, 144, 165 Hz) AND the interquartile range is under 0.5 ms. A no-vsync run
 * jitters far more than that, so such a tight distribution means the flags did not take.
 * Unknown inputs (null) are never flagged.
 */
export function possiblyVsynced(medianFrameMs, iqrFrameMs) {
  if (typeof medianFrameMs !== 'number' || typeof iqrFrameMs !== 'number') return false;
  if (!(iqrFrameMs < POST_LOAD_VSYNC_MAX_IQR_MS)) return false;
  return POST_LOAD_VSYNC_RATES_HZ.some((hz) => {
    const period = 1000 / hz;
    return Math.abs(medianFrameMs - period) <= POST_LOAD_VSYNC_TOLERANCE * period;
  });
}

/** Median of the finite values; null when none. Even length averages the two middle values. */
export function median(values) {
  const v = (values ?? []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (v.length === 0) return null;
  v.sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 === 1 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Linear-interpolation quantile (the "type 7" rule: position (n - 1) p of the ascending sort) of
 * the finite values; null when none. quantile(v, 0.5) equals median(v).
 */
export function quantile(values, p) {
  const v = (values ?? []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (v.length === 0 || !(p >= 0 && p <= 1)) return null;
  v.sort((a, b) => a - b);
  const pos = (v.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

/**
 * Across-run spread of the finite values: n, min, q1, median, q3, max and iqr (q3 - q1, linear
 * interpolation, see quantile). Every field but n is null when there is no finite value.
 */
export function spreadSummary(values) {
  const v = (values ?? []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (v.length === 0) {
    return { n: 0, min: null, q1: null, median: null, q3: null, max: null, iqr: null };
  }
  const q1 = quantile(v, 0.25);
  const q3 = quantile(v, 0.75);
  return {
    n: v.length,
    min: Math.min(...v),
    q1,
    median: median(v),
    q3,
    max: Math.max(...v),
    iqr: q3 - q1,
  };
}

/**
 * Censored median: +Infinity entries (a run that never settled) RANK above every finite value
 * instead of being dropped, so unsettled runs pull the median up. null, undefined and NaN are
 * ignored. When the median lands on (or averages with) an Infinity it is not a number of ms:
 * value is null and censored is true. No usable entry: { value: null, censored: false }.
 */
export function censoredMedian(values) {
  const v = (values ?? []).filter(
    (x) => typeof x === 'number' && (Number.isFinite(x) || x === Number.POSITIVE_INFINITY),
  );
  if (v.length === 0) return { value: null, censored: false };
  v.sort((a, b) => a - b);
  const mid = v.length >> 1;
  const m = v.length % 2 === 1 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return Number.isFinite(m) ? { value: m, censored: false } : { value: null, censored: true };
}

/**
 * Median of every numeric field across runs (null values are ignored by the median; a field
 * null in every run stays null), EXCEPT timeToSettleMs: a run with settled === false ranks as
 * +Infinity there (censoredMedian), so the settle median can be censored (null plus
 * settleCensored: true). settledRuns counts runs whose settled flag is true; validRuns is the
 * number of runs aggregated (callers pass only the valid ones).
 */
export function aggregateRuns(runMetrics) {
  const runs = runMetrics ?? [];
  const keys = [];
  for (const run of runs) {
    for (const [key, value] of Object.entries(run ?? {})) {
      if ((typeof value === 'number' || value === null) && !keys.includes(key)) keys.push(key);
    }
  }
  const med = {};
  for (const key of keys) med[key] = median(runs.map((run) => run?.[key]));
  const settle = censoredMedian(
    runs.map((run) => (run?.settled === false ? Number.POSITIVE_INFINITY : run?.timeToSettleMs)),
  );
  if (keys.includes('timeToSettleMs')) med.timeToSettleMs = settle.value;
  return {
    runs: runs.length,
    median: med,
    settledRuns: runs.filter((r) => r?.settled === true).length,
    validRuns: runs.length,
    settleCensored: settle.censored,
  };
}

const BUCKETS = ['renderer', 'hud', 'events', 'sim'];

/**
 * Busy ms per bucket per window from the windowed perf ring samples. Cumulative busy per
 * bucket is avg * count. A sample's delta from the previous sample goes to the window holding
 * the CURRENT sample's atMs - reveal. If any bucket's count falls below the previous sample's
 * (perf.reset, about reveal + 350 ms), the previous baseline is 0 for every bucket. Samples
 * before the reveal only advance the baseline.
 *
 * truncated: a bucket count hit the ring cap (7200), so older samples fell out of the ring and
 * the window's busy ms undercounts. usable is the inverse (!truncated): callers MUST leave a
 * window with usable === false out of any median across runs.
 *
 * spanMs is the wall time the window's deltas cover: each attributed sample adds its atMs minus
 * the previous sample's atMs (minus the reveal for the very first sample, since perf.reset runs
 * after the reveal). With a reset inside a gap it is an upper bound, so perSecondMs
 * (totalMs * 1000 / spanMs) is then a lower bound. With frameCounts (postLoadMetrics
 * windowFrames) each window also carries frames and perFrameMs (totalMs / frames). Both rates
 * are null when their divisor is 0 or unknown, and perFrameMs is null for a window with no
 * sample (no busy reading at all is not "0 ms per frame").
 *
 * Precision: the ring exposes avg rounded to 0.01 ms, and cumulative busy is avg * count with
 * count up to 7200, so one cumulative value carries up to 0.005 * 7200 = 36 ms of rounding
 * error, and a delta between two samples can be off by about that much per bucket. The error
 * is bounded per delta but is not cancelled when deltas are summed into a window, so treat
 * busy ms as approximate and compare medians across runs, never single samples.
 */
export function busyWindows(
  samples,
  revealAtMs,
  windowsMs = POST_LOAD_WINDOWS_MS,
  frameCounts = null,
) {
  const out = windowsMs.map((w) => ({
    window: windowLabel(w),
    rendererMs: 0,
    hudMs: 0,
    eventsMs: 0,
    simMs: 0,
    totalMs: 0,
    samples: 0,
    spanMs: 0,
    truncated: false,
    usable: true,
  }));
  const readBucket = (sample, name) => {
    const b = sample?.mainMs?.[name];
    const count = Number.isFinite(b?.count) ? b.count : 0;
    const avg = Number.isFinite(b?.avg) ? b.avg : 0;
    return { count, cum: avg * count };
  };
  let prev = null;
  let prevAtMs = null;
  for (const sample of samples ?? []) {
    const cur = BUCKETS.map((name) => readBucket(sample, name));
    const reset = prev !== null && cur.some((b, i) => b.count < prev[i].count);
    const base = prev === null || reset ? cur.map(() => 0) : prev.map((b) => b.cum);
    const k = windowIndex(sample.atMs - revealAtMs, windowsMs);
    if (k >= 0) {
      const w = out[k];
      const delta = cur.map((b, i) => Math.max(0, b.cum - base[i]));
      w.rendererMs += delta[0];
      w.hudMs += delta[1];
      w.eventsMs += delta[2];
      w.simMs += delta[3];
      w.samples += 1;
      w.spanMs += Math.max(0, sample.atMs - (prevAtMs ?? revealAtMs));
      if (cur.some((b) => b.count >= PERF_RING_CAP)) w.truncated = true;
    }
    prev = cur;
    prevAtMs = sample.atMs;
  }
  for (let k = 0; k < out.length; k++) {
    const w = out[k];
    w.usable = !w.truncated;
    w.totalMs = round(w.rendererMs + w.hudMs + w.eventsMs + w.simMs);
    w.rendererMs = round(w.rendererMs);
    w.hudMs = round(w.hudMs);
    w.eventsMs = round(w.eventsMs);
    w.simMs = round(w.simMs);
    w.spanMs = round(w.spanMs);
    w.perSecondMs = w.spanMs > 0 ? round((w.totalMs * 1000) / w.spanMs) : null;
    const frames = Array.isArray(frameCounts) ? frameCounts[k] : undefined;
    w.frames = Number.isFinite(frames) ? frames : null;
    w.perFrameMs = w.samples > 0 && w.frames > 0 ? round(w.totalMs / w.frames, 3) : null;
  }
  return out;
}

/**
 * The collector's own sampler cost per window: the sum of ms of every sampler call (the
 * collector ships only the calls that ran perf.report()) whose atMs - reveal falls in the
 * window ([lo, hi), last window closed). null when the collector shipped no per-call timings.
 */
export function samplerCostWindows(samplerCalls, revealAtMs, windowsMs = POST_LOAD_WINDOWS_MS) {
  if (!Array.isArray(samplerCalls)) return null;
  const out = windowsMs.map(() => 0);
  for (const call of samplerCalls) {
    if (!Number.isFinite(call?.atMs) || !Number.isFinite(call?.ms)) continue;
    const k = windowIndex(call.atMs - revealAtMs, windowsMs);
    if (k >= 0) out[k] += call.ms;
  }
  return out.map((ms) => round(ms, 3));
}
