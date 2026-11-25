// Post-load collector: the page half of the post-curtain hitch bench.
//
// `installPostLoadCollector` is registered with `page.evaluateOnNewDocument(...)` BEFORE the
// navigation, so it is stringified into the page: its body must reference NOTHING outside
// itself (no imports, no module constants; the defaults are repeated inline and pinned equal
// to POST_LOAD_COLLECTOR_DEFAULTS by tests/post_load_collector.test.mjs). It is read-only: it
// observes the loading curtain, the frame loop and the long-task queue and never touches
// gameplay state.
//
// CLOCK: every time it records is on the page `performance.now()` clock.
//   - Frame timestamps are the rAF callback ARGUMENT (the frame's begin time). That is the
//     clock the compositor paces on, so intervals between them are true frame periods and do
//     not absorb the jitter of when the callback happened to be dispatched. It is the same
//     origin as performance.now(), long-task `startTime` and the curtain transitions, so all
//     four series line up with no conversion. If a host calls the callback without a numeric
//     argument it falls back to performance.now().
//   - Curtain transitions, sampler ticks and `gameAtMs` use performance.now() at the moment
//     the observer or timer ran (the "observed at" time, which is never earlier than the
//     real change).
//
// Raw shape (plain JSON): { startedAtMs, nowMs, frames, framesDropped, transitions,
// longTasks, longTasksDropped, samples, samplerMs, samplerCalls, cadence, gameAtMs }.
// `snapshot()` returns the live arrays by reference; treat them as read-only. `anchorState()`
// is the cheap poll for waitForFunction: { transitions, gameAtMs, nowMs } with no cadence clone.
//
// COST: the sampler runs on the page main thread, so every sample() call is timed with
// performance.now and shipped as `samplerMs` (total) and `samplerCalls`, so a reader can
// subtract the observer's own footprint. maxFrames must cover the WHOLE run (the newest
// frames are the measured ones, a full buffer drops them): 400000 is more than an hour at
// 100 fps, far above any real run.

export const POST_LOAD_COLLECTOR_DEFAULTS = Object.freeze({
  maxFrames: 400000,
  sampleEveryMs: 250,
  maxLongTasks: 2000,
  maxSamples: 4000,
});

export function installPostLoadCollector(options) {
  const g = globalThis;
  if (g.__wocPostLoad) return; // idempotent: a second install is a no-op
  const opts = options && typeof options === 'object' ? options : {};
  const positive = (value, fallback) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  const maxFrames = positive(opts.maxFrames, 400000);
  const sampleEveryMs = positive(opts.sampleEveryMs, 250);
  const maxLongTasks = positive(opts.maxLongTasks, 2000);
  const maxSamples = positive(opts.maxSamples, 4000);
  const now = () => g.performance.now();

  const startedAtMs = now();
  const frames = [];
  let framesDropped = 0;
  const transitions = [];
  const longTasks = [];
  let longTasksDropped = 0;
  const samples = [];
  let gameAtMs = null;
  let running = true;
  let stopped = false;

  // rAF loop. Guarded: a host without rAF simply records no frames.
  let rafId = 0;
  const onFrame = (ts) => {
    if (!running) return;
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
    if (gameAtMs === null && g.__game) gameAtMs = now();
    if (frames.length < maxFrames) frames.push(t);
    else framesDropped++;
    rafId = g.requestAnimationFrame(onFrame);
  };
  if (typeof g.requestAnimationFrame === 'function') {
    rafId = g.requestAnimationFrame(onFrame);
  }

  // Curtain observer: cover-up on the `visible` rising edge, reveal on the `fade` rising edge
  // while visible (plus a fallback when `visible` drops with no fade seen). The observer stays
  // attached, so a later raise (teleport warmup) records a second cover-up and reveal.
  const record = (event) => transitions.push({ atMs: now(), event });
  let rootObserver = null;
  let curtainObserver = null;
  let attachTimer = null;
  let attached = false;
  const attachCurtainObserver = () => {
    if (attached || stopped || typeof g.MutationObserver !== 'function') return;
    const doc = g.document;
    if (!doc) return;
    const curtain = doc.querySelector('#loading-screen');
    if (!curtain) {
      if (!doc.documentElement) {
        attachTimer = g.setTimeout(attachCurtainObserver, 0);
        return;
      }
      if (!rootObserver) {
        rootObserver = new g.MutationObserver(attachCurtainObserver);
        rootObserver.observe(doc.documentElement, { childList: true, subtree: true });
      }
      return;
    }
    attached = true;
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
    let visible = curtain.classList.contains('visible');
    let fading = curtain.classList.contains('fade');
    let phase = visible ? 'cover' : 'live';
    curtainObserver = new g.MutationObserver(() => {
      const nextVisible = curtain.classList.contains('visible');
      const nextFading = curtain.classList.contains('fade');
      if (nextVisible && !visible) {
        record('cover-up');
        phase = 'cover';
      } else if (nextVisible && fading && !nextFading) {
        // re-raised while the previous fade-out was still running
        record('cover-up');
        phase = 'cover';
      }
      if (nextVisible && nextFading && !fading) {
        record('reveal');
        phase = 'live';
      } else if (!nextVisible && visible && phase === 'cover') {
        record('reveal'); // fallback: the curtain went away without a fade being seen
        phase = 'live';
      }
      visible = nextVisible;
      fading = nextFading;
    });
    curtainObserver.observe(curtain, { attributes: true, attributeFilter: ['class'] });
  };
  try {
    attachCurtainObserver();
  } catch {
    // a host without the DOM pieces records no transitions
  }

  // Long tasks on the same clock. An older Chromium without the entry type leaves it empty.
  let longTaskObserver = null;
  const addLongTasks = (entries) => {
    for (const entry of entries) {
      if (longTasks.length >= maxLongTasks) {
        longTasksDropped++;
        continue;
      }
      longTasks.push({
        startMs: Math.round(entry.startTime * 10) / 10,
        durationMs: Math.round(entry.duration * 10) / 10,
      });
    }
  };
  if (typeof g.PerformanceObserver === 'function') {
    try {
      longTaskObserver = new g.PerformanceObserver((list) => addLongTasks(list.getEntries()));
      longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch {
      longTaskObserver = null;
    }
  }

  // Periodic sampler of the windowed per-phase main-loop timings, compacted to {count, avg}
  // per bucket (busy ms since the perf reset is avg * count). Starts yielding rows once the
  // game object exists; the first sighting also stamps gameAtMs.
  const buckets = ['renderer', 'hud', 'events', 'sim'];
  let samplerMs = 0;
  let samplerCalls = 0;
  const sampleOnce = () => {
    const at = now();
    if (gameAtMs === null && g.__game) gameAtMs = at;
    let mainMs = null;
    try {
      mainMs = g.__game?.perf?.report?.()?.mainMs ?? null;
    } catch {
      mainMs = null;
    }
    if (!mainMs || typeof mainMs !== 'object' || samples.length >= maxSamples) return;
    const compact = {};
    let any = false;
    for (const bucket of buckets) {
      const entry = mainMs[bucket];
      if (!entry || typeof entry !== 'object') continue;
      compact[bucket] = {
        count: Number.isFinite(entry.count) ? entry.count : 0,
        avg: Number.isFinite(entry.avg) ? entry.avg : 0,
      };
      any = true;
    }
    if (any) samples.push({ atMs: at, mainMs: compact });
  };
  // Every call is timed (including the early returns), so samplerMs is the sampler's whole cost.
  const sample = () => {
    const t0 = now();
    try {
      sampleOnce();
    } finally {
      samplerMs += now() - t0;
      samplerCalls++;
    }
  };
  const intervalId =
    typeof g.setInterval === 'function' ? g.setInterval(sample, sampleEveryMs) : null;

  const cadence = () => {
    try {
      const snap = g.__wocFrameCadence?.snapshot?.();
      return snap ? JSON.parse(JSON.stringify(snap)) : null;
    } catch {
      return null;
    }
  };
  const snapshot = () => ({
    startedAtMs,
    nowMs: now(),
    frames,
    framesDropped,
    transitions,
    longTasks,
    longTasksDropped,
    samples,
    samplerMs,
    samplerCalls,
    cadence: cadence(),
    gameAtMs,
  });
  // Cheap poll for the page-side wait: no cadence clone, live arrays by reference.
  const anchorState = () => ({ transitions, gameAtMs, nowMs: now() });
  const stop = () => {
    if (!stopped) {
      try {
        sample();
      } catch {
        // the final sample is best effort
      }
      stopped = true;
      running = false;
      try {
        // Entries queued but not yet delivered to the callback would otherwise be lost.
        if (longTaskObserver && typeof longTaskObserver.takeRecords === 'function') {
          addLongTasks(longTaskObserver.takeRecords());
        }
      } catch {
        // best effort
      }
      try {
        if (rafId && typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(rafId);
        if (intervalId !== null) g.clearInterval(intervalId);
        if (attachTimer !== null) g.clearTimeout(attachTimer);
        rootObserver?.disconnect();
        curtainObserver?.disconnect();
        longTaskObserver?.disconnect();
      } catch {
        // teardown is best effort; the recorded data is already complete
      }
    }
    return snapshot();
  };
  g.__wocPostLoad = { snapshot, anchorState, stop };
}
