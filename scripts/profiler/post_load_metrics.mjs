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
// - The measured set is the intervals with t <= horizon (closed at the horizon). The three
//   FPS windows are [lo, hi) on t, except the last one, which is closed at its hi so every
//   measured interval lands in exactly one window with the default windows.
// - FPS is interval based: 1000 * n / sum(d), never frames over wall span.
// - over50 / over100 are STRICT > on d. p99 is index ceil(0.99 n) - 1 of the ascending sort.
// - Settle: hitches are intervals with d > hitchMs (STRICT) over the WHOLE series (not just
//   the horizon). A hitch is located by its END time, the relative end time t of the
//   interval. Start-overlap is deliberately NOT counted: a frame is attributed to the
//   instant it completes, the same convention as every other interval metric here (fps
//   windows, over50, max). So a 120 ms frame ending at t = 3050 (spanning 2930 to 3050) does
//   not break candidate 0's quiet window (0, 3000]. Candidates are c = 0 and every hitch t,
//   ascending. The first candidate with no hitch end in (c, c + quiet] (a hitch exactly at
//   c + quiet DOES break it) and a series that reaches c + quiet wins.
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

const emptyMetrics = (horizonMs, seriesEndMs) => ({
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
});

/**
 * Post-load metrics for one run.
 * @param frameTimestampsMs ascending rAF timestamps
 * @param revealAtMs curtain reveal time on the same clock
 * @param longTasks [{ startMs, durationMs }]
 * @param opts { horizonMs, settleQuietMs, hitchMs, stutterMs, windowsMs }
 */
export function postLoadMetrics({ frameTimestampsMs, revealAtMs, longTasks = [] }, opts = {}) {
  const horizonMs = opts.horizonMs ?? POST_LOAD_HORIZON_MS;
  const quietMs = opts.settleQuietMs ?? POST_LOAD_SETTLE_QUIET_MS;
  const hitchMs = opts.hitchMs ?? POST_LOAD_HITCH_MS;
  const stutterMs = opts.stutterMs ?? POST_LOAD_STUTTER_MS;
  const windowsMs = opts.windowsMs ?? POST_LOAD_WINDOWS_MS;

  const ts = (frameTimestampsMs ?? []).filter((x) => Number.isFinite(x));
  if (ts.length === 0) return emptyMetrics(horizonMs, null);
  const seriesEnd = ts[ts.length - 1] - revealAtMs;
  // A single timestamp has no interval: counts stay 0 and every ratio is null.
  if (ts.length < 2) return emptyMetrics(horizonMs, round(seriesEnd));

  // Every interval that ends after the reveal, with the straddler clipped.
  const intervals = [];
  let revealFrameMs = null;
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i] - revealAtMs;
    if (t <= 0) continue;
    const straddles = ts[i - 1] < revealAtMs;
    if (straddles) revealFrameMs = round(ts[i] - ts[i - 1]);
    const d = straddles ? t : ts[i] - ts[i - 1];
    intervals.push({ t, d });
  }

  const measured = intervals.filter((iv) => iv.t <= horizonMs);
  const durations = measured.map((iv) => iv.d).sort((a, b) => a - b);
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

  // Settle test over the whole series.
  const hitches = intervals.filter((iv) => iv.d > hitchMs).map((iv) => iv.t);
  let timeToSettleMs = null;
  const candidates = [0, ...hitches];
  for (let j = 0; j < candidates.length; j++) {
    const c = candidates[j];
    if (seriesEnd < c + quietMs) break; // later candidates only get later
    const next = hitches[j]; // first hitch strictly after c (hitches[j] follows candidate j)
    if (next === undefined || next > c + quietMs) {
      timeToSettleMs = round(c);
      break;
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
    over50: durations.filter((d) => d > hitchMs).length,
    over100: durations.filter((d) => d > stutterMs).length,
    maxFrameMs: n > 0 ? round(durations[n - 1]) : null,
    p99FrameMs:
      n > 0 ? round(durations[Math.min(n - 1, Math.max(0, Math.ceil(0.99 * n) - 1))]) : null,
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
  };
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
 * Median of every numeric field across runs (null values are ignored by the median; a field
 * null in every run stays null). settledRuns counts runs whose settled flag is true.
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
  return {
    runs: runs.length,
    median: med,
    settledRuns: runs.filter((r) => r?.settled === true).length,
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
 * Precision: the ring exposes avg rounded to 0.01 ms, and cumulative busy is avg * count with
 * count up to 7200, so one cumulative value carries up to 0.005 * 7200 = 36 ms of rounding
 * error, and a delta between two samples can be off by about that much per bucket. The error
 * is bounded per delta but is not cancelled when deltas are summed into a window, so treat
 * busy ms as approximate and compare medians across runs, never single samples.
 */
export function busyWindows(samples, revealAtMs, windowsMs = POST_LOAD_WINDOWS_MS) {
  const out = windowsMs.map((w) => ({
    window: windowLabel(w),
    rendererMs: 0,
    hudMs: 0,
    eventsMs: 0,
    simMs: 0,
    totalMs: 0,
    samples: 0,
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
      if (cur.some((b) => b.count >= PERF_RING_CAP)) w.truncated = true;
    }
    prev = cur;
  }
  for (const w of out) {
    w.usable = !w.truncated;
    w.totalMs = round(w.rendererMs + w.hudMs + w.eventsMs + w.simMs);
    w.rendererMs = round(w.rendererMs);
    w.hudMs = round(w.hudMs);
    w.eventsMs = round(w.eventsMs);
    w.simMs = round(w.simMs);
  }
  return out;
}
