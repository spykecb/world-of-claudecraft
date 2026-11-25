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
// curtain: { fadeEnds }, ui: { hiddenAtReveal, shownAtMs }, longTasks, longTasksDropped,
// samples, samplerMs, samplerCalls, cadence, gameAtMs }.
//   - curtain.fadeEnds: every time the curtain finished hiding (both `visible` and `fade` gone)
//     after a RECORDED reveal. A curtain already fading when the observer attached has no
//     recorded reveal, so its end is not listed.
//   - ui: `#ui` read once at the anchor-candidate reveal (every reveal before `__game` is first
//     seen overwrites it; after that only the first one if none was recorded, matching the run
//     side's anchor pick). hiddenAtReveal is null when `#ui` is absent at that reveal;
//     shownAtMs is the first sampler tick that found it shown (the reveal time itself when it
//     was not hidden), null while it is still hidden.
//   - samplerCalls: one { atMs, ms } per sampler call that actually invoked perf.report()
//     (early returns before the game exists are not listed), capped at maxSamples. samplerMs
//     stays the total cost of EVERY call.
// `snapshot()` returns the live arrays by reference; treat them as read-only. `anchorState()`
// is the cheap poll for waitForFunction: { transitions, gameAtMs, nowMs } with no cadence clone.
//
// COST: the sampler runs on the page main thread, so every sample() call is timed with
// performance.now and shipped as `samplerMs` (total) and `samplerCalls` (per report call), so
// a reader can subtract the observer's own footprint per window. maxFrames must cover the WHOLE run (the newest
// frames are the measured ones, a full buffer drops them): 400000 is more than an hour at
// 100 fps, far above any real run.

export const POST_LOAD_COLLECTOR_DEFAULTS = Object.freeze({
  maxFrames: 400000,
  sampleEveryMs: 500,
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
  const sampleEveryMs = positive(opts.sampleEveryMs, 500);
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
  const fadeEnds = [];
  const ui = { hiddenAtReveal: null, shownAtMs: null };
  let uiRecorded = false;
  let uiWatching = false;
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
  const record = (event) => {
    const atMs = now();
    transitions.push({ atMs, event });
    return atMs;
  };
  // `#ui` hidden? Inline display first (the spawn intro writes it), computed style only when the
  // inline value does not already answer. null when the element (or the DOM) is missing.
  const readUiHidden = () => {
    try {
      const el = g.document?.querySelector?.('#ui');
      if (!el) return null;
      if (el.style && el.style.display === 'none') return true;
      if (typeof g.getComputedStyle === 'function') {
        return g.getComputedStyle(el).display === 'none';
      }
      return false;
    } catch {
      return null;
    }
  };
  const onReveal = (atMs) => {
    if (uiRecorded && gameAtMs !== null) return;
    uiRecorded = true;
    const hidden = readUiHidden();
    ui.hiddenAtReveal = hidden;
    ui.shownAtMs = hidden === false ? atMs : null;
    uiWatching = hidden === true;
  };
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
    // Already fading at attach: the reveal happened before we could see it, so the page is live
    // (a later drop of `visible` must not read as a fallback reveal).
    let phase = visible && !fading ? 'cover' : 'live';
    let awaitingFadeEnd = false;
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
        onReveal(record('reveal'));
        phase = 'live';
        awaitingFadeEnd = true;
      } else if (!nextVisible && visible && phase === 'cover') {
        onReveal(record('reveal')); // fallback: the curtain went away without a fade being seen
        phase = 'live';
        awaitingFadeEnd = true;
      }
      if (awaitingFadeEnd && !nextVisible && !nextFading) {
        fadeEnds.push(now());
        awaitingFadeEnd = false;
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
  const samplerCalls = [];
  // Returns whether perf.report() was actually invoked (a throwing report still counts).
  const sampleOnce = (at) => {
    if (gameAtMs === null && g.__game) gameAtMs = at;
    if (uiWatching && readUiHidden() === false) {
      ui.shownAtMs = at;
      uiWatching = false;
    }
    let report = null;
    try {
      report = g.__game?.perf?.report;
    } catch {
      report = null;
    }
    if (typeof report !== 'function') return false;
    let mainMs = null;
    try {
      mainMs = report.call(g.__game.perf)?.mainMs ?? null;
    } catch {
      mainMs = null;
    }
    if (!mainMs || typeof mainMs !== 'object' || samples.length >= maxSamples) return true;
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
    return true;
  };
  // Every call is timed (including the early returns), so samplerMs is the sampler's whole cost;
  // samplerCalls lists only the calls that reached perf.report().
  const sample = () => {
    const t0 = now();
    let reported = false;
    try {
      reported = sampleOnce(t0);
    } finally {
      const ms = now() - t0;
      samplerMs += ms;
      if (reported && samplerCalls.length < maxSamples) samplerCalls.push({ atMs: t0, ms });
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
    curtain: { fadeEnds },
    ui,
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

// ---------------------------------------------------------------------------------------
// Pre-navigation seed: makes every run open on the same scene, whatever character it gets.
//
// A fresh level-1 character plays the first-spawn cinematic (src/game/spawn_intro_seen.ts gates
// it per character in localStorage). Offline the old harness skipped it with an Escape press
// after the reveal while online it played in full, so the two modes measured different scenes.
// `buildPreNavigationSeed({ intro })` returns a function for `page.evaluateOnNewDocument(fn)`:
//   - always: marks the (now removed) first-run camera prompt as shown, exactly as
//     scripts/enter_offline_game.mjs and src/game/boss_test_drive.ts do;
//   - intro 'seen': wraps Storage.prototype.getItem so every `woc_spawn_intro_seen:<scope>` key
//     reads as seen. A shim instead of a setItem because the online key carries a character id
//     not known before navigation. Every other key passes through untouched;
//   - intro 'play': no shim, the cinematic plays as it would for a real new player.
// The returned function is self-contained (the intro choice is baked into its source text), so
// stringifying it into the page loses nothing. The literals are pinned against the game source
// by tests/post_load_collector.test.mjs.

export const SPAWN_INTRO_SEEN_PREFIX = 'woc_spawn_intro_seen:';
export const SPAWN_INTRO_SEEN_VALUE = '1';
export const CAMERA_PROMPT_SHOWN_KEY = 'woc.cameraModePrompt.shown';
export const CAMERA_PROMPT_SHOWN_VALUE = '1';
export const PRE_NAVIGATION_INTRO_MODES = Object.freeze(['seen', 'play']);

export function installPreNavigationSeed(config) {
  const g = globalThis;
  const intro = config?.intro === 'seen' ? 'seen' : 'play';
  try {
    g.localStorage.setItem('woc.cameraModePrompt.shown', '1');
  } catch {
    // storage unavailable: nothing to seed
  }
  try {
    // A reused (warm) profile keeps the previous run's saved login, which makes the page
    // restore that account while the harness logs into a fresh one, so the new character is
    // created under the wrong account and never enters. Forget it once per tab; the flag in
    // sessionStorage keeps a reload inside the same run from logging the new account out.
    if (!g.sessionStorage.getItem('__wocSeedSessionCleared')) {
      g.localStorage.removeItem('woc_session');
      g.sessionStorage.setItem('__wocSeedSessionCleared', '1');
    }
  } catch {
    // no session storage: nothing saved to forget
  }
  if (intro !== 'seen') return;
  const proto = g.Storage?.prototype;
  if (!proto || typeof proto.getItem !== 'function' || proto.__wocIntroSeenShim) return;
  const prefix = 'woc_spawn_intro_seen:';
  const original = proto.getItem;
  const getItem = function getItem(key) {
    if (typeof key === 'string' && key.startsWith(prefix)) return '1';
    return original.call(this, key);
  };
  try {
    Object.defineProperty(proto, 'getItem', {
      value: getItem,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    Object.defineProperty(proto, '__wocIntroSeenShim', { value: true, configurable: true });
  } catch {
    // a sealed prototype keeps the real intro behavior
  }
}

export function buildPreNavigationSeed({ intro } = {}) {
  if (!PRE_NAVIGATION_INTRO_MODES.includes(intro)) {
    throw new Error(`buildPreNavigationSeed: intro must be 'seen' or 'play', got ${intro}`);
  }
  // `new Function` keeps only global scope, exactly like the page: the body is the installer's
  // own source called with a JSON literal, so it references nothing from this module.
  return new Function(`(${installPreNavigationSeed.toString()})(${JSON.stringify({ intro })});`);
}
