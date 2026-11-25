import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPreNavigationSeed,
  CAMERA_PROMPT_SHOWN_KEY,
  CAMERA_PROMPT_SHOWN_VALUE,
  installPostLoadCollector,
  installPreNavigationSeed,
  POST_LOAD_COLLECTOR_DEFAULTS,
  SPAWN_INTRO_SEEN_PREFIX,
  SPAWN_INTRO_SEEN_VALUE,
} from '../scripts/profiler/post_load_collector.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every global the collector touches is stubbed through one helper that remembers the original
// property descriptor, so afterEach restores even accessor properties such as `performance`.
const saved = new Map();
function stub(name, value) {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name) ?? null);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
  saved.clear();
  delete globalThis.__wocPostLoad;
});

function makeCurtain(initial = []) {
  const classes = new Set(initial);
  return {
    classes,
    classList: { contains: (name) => classes.has(name) },
  };
}

// A scriptable browser: a manual clock, a rAF queue, a timer registry and fake observers.
function installFakeBrowser({ curtain = makeCurtain(), documentElement = {} } = {}) {
  const env = {
    clock: 0,
    rafQueue: [],
    intervals: [],
    timeouts: [],
    clearedTimeouts: [],
    mutationObservers: [],
  };
  env.curtain = curtain;
  env.document = {
    documentElement,
    curtain,
    ui: null,
    querySelector: (selector) => {
      if (selector === '#loading-screen') return env.document.curtain;
      if (selector === '#ui') return env.document.ui;
      return null;
    },
  };
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      env.mutationObservers.push(this);
    }

    observe(target) {
      this.target = target;
    }

    disconnect() {
      this.target = null;
    }
  }
  env.perfObserver = null;
  class FakePerformanceObserver {
    constructor(callback) {
      this.callback = callback;
      this.options = null;
      this.disconnected = false;
      this.queued = [];
      env.perfObserver = this;
    }

    takeRecords() {
      return this.queued.splice(0);
    }

    observe(options) {
      this.options = options;
    }

    disconnect() {
      this.disconnected = true;
    }
  }
  stub('performance', { now: () => env.clock });
  stub('document', env.document);
  stub('MutationObserver', FakeMutationObserver);
  stub('PerformanceObserver', FakePerformanceObserver);
  stub('requestAnimationFrame', (callback) => {
    env.rafQueue.push(callback);
    return env.rafQueue.length;
  });
  stub('cancelAnimationFrame', () => {
    env.rafQueue.length = 0;
  });
  stub('setInterval', (callback, ms) => {
    env.intervals.push({ callback, ms, cleared: false });
    return env.intervals.length;
  });
  stub('clearInterval', (id) => {
    if (env.intervals[id - 1]) env.intervals[id - 1].cleared = true;
  });
  stub('setTimeout', (callback, ms) => {
    env.timeouts.push({ callback, ms });
    return env.timeouts.length;
  });
  stub('clearTimeout', (id) => {
    env.clearedTimeouts.push(id);
  });
  // Run the queued rAF callbacks with the given timestamp argument.
  env.frame = (ts) => {
    const queue = env.rafQueue.splice(0);
    for (const callback of queue) callback(ts);
  };
  // Mutate the curtain's classes, then notify the observers watching it (microtask stand-in).
  env.mutateCurtain = (fn) => {
    fn(env.document.curtain.classes);
    for (const observer of env.mutationObservers) {
      if (observer.target === env.document.curtain) observer.callback([]);
    }
  };
  env.sample = () => env.intervals[0].callback();
  return env;
}

const raw = () => globalThis.__wocPostLoad.snapshot();

describe('installPostLoadCollector frames', () => {
  it('records the rAF callback argument on the performance.now clock, in order', () => {
    const env = installFakeBrowser();
    env.clock = 5;
    installPostLoadCollector({});
    expect(raw().startedAtMs).toBe(5);
    env.clock = 17;
    env.frame(16.7);
    env.clock = 34;
    env.frame(33.4);
    expect(raw().frames).toEqual([16.7, 33.4]);
  });

  it('falls back to performance.now() when the callback gets no numeric timestamp', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 40;
    env.frame(undefined);
    env.clock = 57;
    env.frame(Number.NaN);
    expect(raw().frames).toEqual([40, 57]);
  });

  it('caps the frame list at maxFrames and counts what it dropped', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxFrames: 3 });
    for (let i = 1; i <= 5; i++) env.frame(i * 10);
    expect(raw().frames).toEqual([10, 20, 30]);
    expect(raw().framesDropped).toBe(2);
  });

  it('pins the whole defaults object, and a no-options install uses exactly those values', () => {
    expect(POST_LOAD_COLLECTOR_DEFAULTS).toEqual({
      maxFrames: 400000,
      sampleEveryMs: 500,
      maxLongTasks: 2000,
      maxSamples: 4000,
    });
    const env = installFakeBrowser();
    installPostLoadCollector(undefined);
    expect(env.intervals[0].ms).toBe(POST_LOAD_COLLECTOR_DEFAULTS.sampleEveryMs);
    // frames: fill to the exported cap, then one more is the only drop
    for (let i = 1; i <= POST_LOAD_COLLECTOR_DEFAULTS.maxFrames + 1; i++) env.frame(i);
    expect(raw().frames).toHaveLength(POST_LOAD_COLLECTOR_DEFAULTS.maxFrames);
    expect(raw().framesDropped).toBe(1);
    // long tasks: the default cap
    const entries = [];
    for (let i = 0; i < POST_LOAD_COLLECTOR_DEFAULTS.maxLongTasks + 3; i++) {
      entries.push({ startTime: i, duration: 60 });
    }
    env.perfObserver.callback({ getEntries: () => entries });
    expect(raw().longTasks).toHaveLength(POST_LOAD_COLLECTOR_DEFAULTS.maxLongTasks);
    expect(raw().longTasksDropped).toBe(3);
    // samples: the default cap
    stub('__game', { perf: { report: () => ({ mainMs: { sim: { count: 1, avg: 1 } } }) } });
    for (let i = 0; i < POST_LOAD_COLLECTOR_DEFAULTS.maxSamples + 5; i++) env.sample();
    expect(raw().samples).toHaveLength(POST_LOAD_COLLECTOR_DEFAULTS.maxSamples);
  });

  it('keeps a 60001 frame run intact (the old cap dropped the newest frames)', () => {
    const env = installFakeBrowser();
    installPostLoadCollector(undefined);
    for (let i = 1; i <= 60001; i++) env.frame(i);
    expect(raw().frames).toHaveLength(60001);
    expect(raw().framesDropped).toBe(0);
  });

  it('honors a custom sampler cadence', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ sampleEveryMs: 100 });
    expect(env.intervals[0].ms).toBe(100);
  });
});

describe('installPostLoadCollector curtain transitions', () => {
  it('records cover-up then reveal, and RE-ARMS for a second raise', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 100;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    env.clock = 550; // the fade-out ends: visible and fade are removed together
    env.mutateCurtain((c) => {
      c.delete('visible');
      c.delete('fade');
    });
    env.clock = 1000; // a teleport raises the curtain again
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 1200;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([
      { atMs: 100, event: 'cover-up' },
      { atMs: 200, event: 'reveal' },
      { atMs: 1000, event: 'cover-up' },
      { atMs: 1200, event: 'reveal' },
    ]);
  });

  it('records a fallback reveal when the curtain goes away with no fade seen', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 10;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 90;
    env.mutateCurtain((c) => c.delete('visible'));
    expect(raw().transitions).toEqual([
      { atMs: 10, event: 'cover-up' },
      { atMs: 90, event: 'reveal' },
    ]);
  });

  it('does not invent a cover-up for a curtain that was already visible when attached', () => {
    const env = installFakeBrowser({ curtain: makeCurtain(['visible']) });
    installPostLoadCollector({});
    env.clock = 300;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([{ atMs: 300, event: 'reveal' }]);
  });

  it('counts a raise during a running fade-out as a cover-up, then a reveal on the next fade', () => {
    const env = installFakeBrowser({ curtain: makeCurtain(['visible', 'fade']) });
    installPostLoadCollector({});
    env.clock = 50;
    env.mutateCurtain((c) => c.delete('fade'));
    env.clock = 80;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([
      { atMs: 50, event: 'cover-up' },
      { atMs: 80, event: 'reveal' },
    ]);
  });

  it('waits for a curtain that does not exist yet, then attaches and disconnects the root watch', () => {
    const env = installFakeBrowser();
    env.document.curtain = null;
    installPostLoadCollector({});
    expect(env.mutationObservers).toHaveLength(1);
    const rootObserver = env.mutationObservers[0];
    expect(rootObserver.target).toBe(env.document.documentElement);
    // the curtain element is inserted
    env.document.curtain = makeCurtain();
    rootObserver.callback([]);
    expect(rootObserver.target).toBeNull();
    env.clock = 70;
    env.mutateCurtain((c) => c.add('visible'));
    expect(raw().transitions).toEqual([{ atMs: 70, event: 'cover-up' }]);
  });

  it('retries on a timer while the document has no root element yet', () => {
    const env = installFakeBrowser({ documentElement: null });
    env.document.curtain = null;
    installPostLoadCollector({});
    expect(env.timeouts).toHaveLength(1);
    expect(env.mutationObservers).toHaveLength(0);
    env.document.documentElement = {};
    env.timeouts[0].callback();
    expect(env.mutationObservers).toHaveLength(1);
    expect(env.mutationObservers[0].target).toBe(env.document.documentElement);
  });
});

describe('installPostLoadCollector long tasks', () => {
  it('registers a longtask observer and stores rounded start and duration', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    expect(env.perfObserver.options).toEqual({ entryTypes: ['longtask'] });
    env.perfObserver.callback({
      getEntries: () => [
        { startTime: 1234.5678, duration: 61.04 },
        { startTime: 2000, duration: 120.26 },
      ],
    });
    expect(raw().longTasks).toEqual([
      { startMs: 1234.6, durationMs: 61 },
      { startMs: 2000, durationMs: 120.3 },
    ]);
  });

  it('caps stored long tasks and counts the overflow', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxLongTasks: 1 });
    env.perfObserver.callback({
      getEntries: () => [
        { startTime: 1, duration: 60 },
        { startTime: 2, duration: 70 },
        { startTime: 3, duration: 80 },
      ],
    });
    expect(raw().longTasks).toHaveLength(1);
    expect(raw().longTasksDropped).toBe(2);
  });
});

describe('installPostLoadCollector sampler', () => {
  it('stays empty until the game exists, then stamps gameAtMs and compacts each bucket', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 250;
    env.sample();
    expect(raw().samples).toEqual([]);
    expect(raw().gameAtMs).toBeNull();

    stub('__game', {
      perf: {
        report: () => ({
          mainMs: {
            renderer: { count: 100, avg: 4.5, p95: 9, max: 30 },
            hud: { count: 100, avg: 0.5, p95: 1, max: 2 },
            sim: { count: 100, avg: 1.25, p95: 2, max: 3 },
            // events is missing on purpose: busyWindows treats a missing bucket as 0
          },
        }),
      },
    });
    env.clock = 500;
    env.sample();
    expect(raw().gameAtMs).toBe(500);
    expect(raw().samples).toEqual([
      {
        atMs: 500,
        mainMs: {
          renderer: { count: 100, avg: 4.5 },
          hud: { count: 100, avg: 0.5 },
          sim: { count: 100, avg: 1.25 },
        },
      },
    ]);
    env.clock = 750;
    env.sample();
    expect(raw().gameAtMs).toBe(500); // the first sighting sticks
  });

  it('stamps gameAtMs from the frame loop when no sampler tick has run yet', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    stub('__game', {});
    env.clock = 33;
    env.frame(30);
    expect(raw().gameAtMs).toBe(33);
  });

  it('survives a perf.report that throws and respects maxSamples', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxSamples: 1 });
    let boom = true;
    stub('__game', {
      perf: {
        report: () => {
          if (boom) throw new Error('report failed');
          return { mainMs: { sim: { count: 1, avg: 2 } } };
        },
      },
    });
    env.sample();
    expect(raw().samples).toEqual([]);
    boom = false;
    env.clock = 1;
    env.sample();
    env.clock = 2;
    env.sample();
    expect(raw().samples).toHaveLength(1);
  });
});

describe('installPostLoadCollector sampler cost', () => {
  it('times every sample() call: samplerMs totals them, samplerCalls lists each report call', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    expect(raw()).toMatchObject({ samplerMs: 0, samplerCalls: [] });
    stub('__game', {
      perf: {
        report: () => {
          env.clock += 3; // the report call costs 3 ms of page time
          return { mainMs: { sim: { count: 1, avg: 1 } } };
        },
      },
    });
    env.clock = 100;
    env.sample();
    env.clock = 600;
    env.sample();
    expect(raw().samplerCalls).toEqual([
      { atMs: 100, ms: 3 },
      { atMs: 600, ms: 3 },
    ]);
    expect(raw().samplerMs).toBe(6);
    // the stop() sample is listed too
    env.clock = 1000;
    globalThis.__wocPostLoad.stop();
    expect(raw().samplerCalls).toEqual([
      { atMs: 100, ms: 3 },
      { atMs: 600, ms: 3 },
      { atMs: 1000, ms: 3 },
    ]);
    expect(raw().samplerMs).toBe(9);
  });

  it('lists no call for a sample that returns early (no game yet), and costs it in samplerMs', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.sample();
    expect(raw()).toMatchObject({ samplerCalls: [], samplerMs: 0 });
    stub('__game', {}); // the game exists but has no perf.report yet: still an early return
    env.sample();
    expect(raw().samplerCalls).toEqual([]);
  });

  it('lists a call whose report throws (the report was still invoked)', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    stub('__game', {
      perf: {
        report: () => {
          env.clock += 2;
          throw new Error('report failed');
        },
      },
    });
    env.clock = 50;
    env.sample();
    expect(raw().samplerCalls).toEqual([{ atMs: 50, ms: 2 }]);
    expect(raw().samples).toEqual([]);
  });

  it('caps samplerCalls at maxSamples', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxSamples: 2 });
    stub('__game', { perf: { report: () => ({ mainMs: { sim: { count: 1, avg: 1 } } }) } });
    for (let i = 0; i < 5; i++) env.sample();
    expect(raw().samplerCalls).toHaveLength(2);
  });
});

describe('installPostLoadCollector curtain edge cases', () => {
  it('a fade added to a curtain that is not visible records nothing', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 10;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([]);
  });
});

describe('installPostLoadCollector snapshot, stop and install', () => {
  it('reports the frame cadence snapshot as plain JSON, null when absent', () => {
    installFakeBrowser();
    installPostLoadCollector({});
    expect(raw().cadence).toBeNull();
    const live = { intent: 0, targetIntervalMs: 0, skipped: 0, rendered: 12 };
    stub('__wocFrameCadence', { snapshot: () => live });
    const cadence = raw().cadence;
    expect(cadence).toEqual(live);
    expect(cadence).not.toBe(live);
  });

  it('is idempotent: a second install keeps the first collector and queues no second loop', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxFrames: 2 });
    const first = globalThis.__wocPostLoad;
    installPostLoadCollector({ maxFrames: 999 });
    expect(globalThis.__wocPostLoad).toBe(first);
    expect(env.rafQueue).toHaveLength(1);
    expect(env.intervals).toHaveLength(1);
    expect(env.mutationObservers).toHaveLength(1);
  });

  it('stop() takes a final sample, tears everything down and ignores later frames', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    stub('__game', { perf: { report: () => ({ mainMs: { sim: { count: 4, avg: 1 } } }) } });
    env.frame(16);
    const stopped = globalThis.__wocPostLoad.stop();
    expect(stopped.frames).toEqual([16]);
    expect(stopped.samples).toHaveLength(1);
    expect(env.intervals[0].cleared).toBe(true);
    expect(env.perfObserver.disconnected).toBe(true);
    expect(env.mutationObservers.every((o) => o.target === null)).toBe(true);
    expect(env.rafQueue).toHaveLength(0);
    env.frame(32);
    expect(globalThis.__wocPostLoad.stop().frames).toEqual([16]);
  });

  it('stop() drains long tasks the observer had queued but not yet delivered', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.perfObserver.queued.push(
      { startTime: 100.04, duration: 77.7 },
      { startTime: 300, duration: 55 },
    );
    expect(raw().longTasks).toEqual([]);
    const stopped = globalThis.__wocPostLoad.stop();
    expect(stopped.longTasks).toEqual([
      { startMs: 100, durationMs: 77.7 },
      { startMs: 300, durationMs: 55 },
    ]);
    expect(env.perfObserver.disconnected).toBe(true);
  });

  it('stop() counts drained long tasks against the cap too', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({ maxLongTasks: 1 });
    env.perfObserver.queued.push({ startTime: 1, duration: 60 }, { startTime: 2, duration: 60 });
    const stopped = globalThis.__wocPostLoad.stop();
    expect(stopped.longTasks).toHaveLength(1);
    expect(stopped.longTasksDropped).toBe(1);
  });

  it('stop() tolerates an observer without takeRecords', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.perfObserver.takeRecords = undefined;
    expect(() => globalThis.__wocPostLoad.stop()).not.toThrow();
  });

  it('stop() clears the attach retry timer when the document has no root element yet', () => {
    const env = installFakeBrowser({ documentElement: null });
    env.document.curtain = null;
    installPostLoadCollector({});
    expect(env.timeouts).toHaveLength(1);
    globalThis.__wocPostLoad.stop();
    expect(env.clearedTimeouts).toEqual([1]);
  });

  it('anchorState() is the cheap poll: live transitions, gameAtMs and now, no cadence read', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    let cadenceReads = 0;
    stub('__wocFrameCadence', {
      snapshot: () => {
        cadenceReads++;
        return { intent: 0 };
      },
    });
    env.clock = 40;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 90;
    const state = globalThis.__wocPostLoad.anchorState();
    expect(state).toEqual({
      transitions: [{ atMs: 40, event: 'cover-up' }],
      gameAtMs: null,
      nowMs: 90,
    });
    expect(cadenceReads).toBe(0);
    expect(state.transitions).toBe(raw().transitions); // by reference, no clone
  });

  it('is serialization-safe: re-evaluated from its source text it samples, records and stops', () => {
    const source = installPostLoadCollector.toString();
    // Comment-stripped scan with a positive control: the stripper must keep code and drop
    // comments, so a real module-level reference could hide in neither direction.
    const stripComments = (text) =>
      text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(stripComments('const a = POST_LOAD_COLLECTOR_DEFAULTS; // x\n/* y */')).toContain(
      'POST_LOAD_COLLECTOR_DEFAULTS',
    );
    expect(stripComments('// POST_LOAD_COLLECTOR_DEFAULTS\nconst c = 1;')).not.toContain(
      'POST_LOAD_COLLECTOR_DEFAULTS',
    );
    expect(stripComments(source)).not.toContain('POST_LOAD_COLLECTOR_DEFAULTS');
    expect(stripComments(source)).not.toMatch(/\bimport\b/);
    // `new Function` scopes the text to the global object only, exactly like a page's
    // evaluateOnNewDocument: any reference to a module-level binding would throw here.
    const detached = new Function(`return (${source});`)();
    const env = installFakeBrowser();
    stub('__game', { perf: { report: () => ({ mainMs: { sim: { count: 4, avg: 2 } } }) } });
    stub('__wocFrameCadence', { snapshot: () => ({ intent: 0, targetIntervalMs: 0, skipped: 0 }) });
    detached({ maxFrames: 2 });
    env.frame(10);
    env.frame(20);
    env.frame(30);
    env.mutateCurtain((c) => c.add('visible'));
    env.sample();
    env.perfObserver.callback({ getEntries: () => [{ startTime: 5, duration: 70 }] });
    env.perfObserver.queued.push({ startTime: 9, duration: 80 });
    const stopped = globalThis.__wocPostLoad.stop();
    expect(stopped.frames).toEqual([10, 20]);
    expect(stopped.framesDropped).toBe(1);
    expect(stopped.transitions.map((t) => t.event)).toEqual(['cover-up']);
    expect(stopped.samples).toHaveLength(2); // the explicit sample plus the stop() sample
    expect(stopped.longTasks).toEqual([
      { startMs: 5, durationMs: 70 },
      { startMs: 9, durationMs: 80 },
    ]);
    expect(stopped.cadence).toEqual({ intent: 0, targetIntervalMs: 0, skipped: 0 });
    expect(stopped.samplerCalls).toHaveLength(2);
    expect(globalThis.__wocPostLoad.anchorState().transitions).toHaveLength(1);
  });
});

describe('installPostLoadCollector option and compaction edges', () => {
  it('keeps the events bucket through compaction', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    stub('__game', {
      perf: {
        report: () => ({
          mainMs: {
            events: { count: 7, avg: 0.75, p95: 2, max: 4 },
            sim: { count: 7, avg: 1 },
          },
        }),
      },
    });
    env.clock = 10;
    env.sample();
    expect(raw().samples).toEqual([
      { atMs: 10, mainMs: { events: { count: 7, avg: 0.75 }, sim: { count: 7, avg: 1 } } },
    ]);
  });

  for (const bad of [0, -5, Number.NaN, '2']) {
    it(`falls back to the defaults for ${typeof bad} ${String(bad)} on every option`, () => {
      const env = installFakeBrowser();
      installPostLoadCollector({
        maxFrames: bad,
        sampleEveryMs: bad,
        maxLongTasks: bad,
        maxSamples: bad,
      });
      expect(env.intervals[0].ms).toBe(POST_LOAD_COLLECTOR_DEFAULTS.sampleEveryMs);
      // Used raw, every bad value would cap at 2 or fewer (0, negative and NaN at zero).
      for (let i = 1; i <= 3; i++) env.frame(i);
      expect(raw().frames).toEqual([1, 2, 3]);
      expect(raw().framesDropped).toBe(0);
      env.perfObserver.callback({
        getEntries: () => [1, 2, 3].map((startTime) => ({ startTime, duration: 60 })),
      });
      expect(raw().longTasks).toHaveLength(3);
      expect(raw().longTasksDropped).toBe(0);
      stub('__game', { perf: { report: () => ({ mainMs: { sim: { count: 1, avg: 1 } } }) } });
      for (let i = 0; i < 3; i++) env.sample();
      expect(raw().samples).toHaveLength(3);
      expect(raw().samplerCalls).toHaveLength(3);
    });
  }
});

describe('installPostLoadCollector curtain batches, attach state and fade ends', () => {
  it('one mutation batch from none to visible+fade records cover-up then reveal at one time', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 420;
    env.mutateCurtain((c) => {
      c.add('visible');
      c.add('fade');
    });
    expect(raw().transitions).toEqual([
      { atMs: 420, event: 'cover-up' },
      { atMs: 420, event: 'reveal' },
    ]);
  });

  it('attaching to a curtain already visible+fade starts live: no spurious reveal later', () => {
    const env = installFakeBrowser({ curtain: makeCurtain(['visible', 'fade']) });
    installPostLoadCollector({});
    env.clock = 300; // the running fade-out ends
    env.mutateCurtain((c) => {
      c.delete('visible');
      c.delete('fade');
    });
    expect(raw().transitions).toEqual([]);
    expect(raw().curtain.fadeEnds).toEqual([]); // no recorded reveal, so no listed end
    // still armed for a real raise afterwards
    env.clock = 900;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 950;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([
      { atMs: 900, event: 'cover-up' },
      { atMs: 950, event: 'reveal' },
    ]);
  });

  it('re-arms after a fallback reveal: the next raise records cover-up and reveal again', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.clock = 10;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 90;
    env.mutateCurtain((c) => c.delete('visible')); // fallback reveal
    env.clock = 500;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 650;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().transitions).toEqual([
      { atMs: 10, event: 'cover-up' },
      { atMs: 90, event: 'reveal' },
      { atMs: 500, event: 'cover-up' },
      { atMs: 650, event: 'reveal' },
    ]);
  });

  it('records when the curtain finishes hiding after each reveal', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    expect(raw().curtain).toEqual({ fadeEnds: [] });
    env.clock = 100;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    env.clock = 550;
    env.mutateCurtain((c) => {
      c.delete('visible');
      c.delete('fade');
    });
    // a second raise that ends in a fallback reveal: that same edge is its end
    env.clock = 1000;
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 1100;
    env.mutateCurtain((c) => c.delete('visible'));
    expect(raw().curtain.fadeEnds).toEqual([550, 1100]);
  });

  it('does not list a fade end while the curtain is only half hidden', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    env.clock = 300;
    env.mutateCurtain((c) => c.delete('visible')); // fade still on
    expect(raw().curtain.fadeEnds).toEqual([]);
    env.clock = 400;
    env.mutateCurtain((c) => c.delete('fade'));
    expect(raw().curtain.fadeEnds).toEqual([400]);
  });
});

describe('installPostLoadCollector ui at reveal', () => {
  const makeUi = (display = '') => ({ style: { display } });

  it('starts null on both fields before any reveal', () => {
    installFakeBrowser();
    installPostLoadCollector({});
    expect(raw().ui).toEqual({ hiddenAtReveal: null, shownAtMs: null });
  });

  it('records #ui hidden at the reveal, then the first sampler tick that finds it shown', () => {
    const env = installFakeBrowser();
    env.document.ui = makeUi('none');
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: null });
    env.clock = 700;
    env.sample();
    expect(raw().ui.shownAtMs).toBeNull();
    env.document.ui.style.display = '';
    env.clock = 1200;
    env.sample();
    env.clock = 1700;
    env.sample();
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: 1200 });
  });

  it('treats a computed display none as hidden when the inline style is clear', () => {
    const env = installFakeBrowser();
    env.document.ui = makeUi('');
    let computed = 'none';
    stub('getComputedStyle', () => ({ display: computed }));
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: null });
    computed = 'block';
    env.clock = 900;
    env.sample();
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: 900 });
  });

  it('a #ui shown at the reveal is shown at the reveal time', () => {
    const env = installFakeBrowser();
    env.document.ui = makeUi('');
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 250;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: false, shownAtMs: 250 });
  });

  it('is null when #ui is absent at the reveal', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.mutateCurtain((c) => c.add('fade'));
    env.sample();
    expect(raw().ui).toEqual({ hiddenAtReveal: null, shownAtMs: null });
  });

  it('a later reveal after the game exists does not overwrite the load reveal reading', () => {
    const env = installFakeBrowser();
    env.document.ui = makeUi('none');
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 200;
    env.mutateCurtain((c) => c.add('fade'));
    env.mutateCurtain((c) => {
      c.delete('visible');
      c.delete('fade');
    });
    stub('__game', {});
    env.document.ui.style.display = '';
    env.clock = 700;
    env.sample(); // stamps gameAtMs and sees #ui shown
    env.clock = 2000; // a teleport re-raise while #ui is hidden again
    env.document.ui.style.display = 'none';
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 2100;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: 700 });
  });

  it('a second reveal before the game exists overwrites the reading (the run anchors on it)', () => {
    const env = installFakeBrowser();
    env.document.ui = makeUi('');
    installPostLoadCollector({});
    env.mutateCurtain((c) => c.add('visible'));
    env.clock = 100;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: false, shownAtMs: 100 });
    env.document.ui.style.display = 'none';
    env.clock = 300;
    env.mutateCurtain((c) => c.delete('fade')); // re-raised mid fade-out
    env.clock = 400;
    env.mutateCurtain((c) => c.add('fade'));
    expect(raw().ui).toEqual({ hiddenAtReveal: true, shownAtMs: null });
  });
});

// A minimal Web Storage: getItem/setItem on the prototype, like the browser's Storage.
function installFakeStorage(initial = {}) {
  class FakeStorage {
    constructor(entries) {
      this.map = new Map(Object.entries(entries));
    }
  }
  FakeStorage.prototype.getItem = function getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  };
  FakeStorage.prototype.setItem = function setItem(key, value) {
    this.map.set(key, String(value));
  };
  FakeStorage.prototype.removeItem = function removeItem(key) {
    this.map.delete(key);
  };
  const storage = new FakeStorage(initial);
  stub('Storage', FakeStorage);
  stub('localStorage', storage);
  stub('sessionStorage', new FakeStorage({}));
  return storage;
}

describe('pre-navigation seed: saved login', () => {
  it('pins the saved-login key to the one src/net/online.ts restores', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/net/online.ts'), 'utf8');
    expect(source).toContain("SESSION_KEY = 'woc_session'");
    expect(installPreNavigationSeed.toString()).toContain("removeItem('woc_session')");
  });

  for (const intro of ['seen', 'play']) {
    it(`forgets a saved login once per tab (${intro})`, () => {
      const storage = installFakeStorage({ woc_session: 'old-account-token', keep: 'y' });
      buildPreNavigationSeed({ intro })();
      expect(storage.getItem('woc_session')).toBeNull();
      expect(storage.getItem('keep')).toBe('y');
      // a reload inside the same run must not log the fresh account out again
      storage.setItem('woc_session', 'fresh-account-token');
      buildPreNavigationSeed({ intro })();
      expect(storage.getItem('woc_session')).toBe('fresh-account-token');
    });
  }
});

describe('buildPreNavigationSeed', () => {
  it('pins the intro key prefix and seen value to src/game/spawn_intro_seen.ts', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/game/spawn_intro_seen.ts'), 'utf8');
    const prefix = source.match(/return `([^`$]+)\$\{keybindScope\}`;/);
    expect(prefix?.[1]).toBe(SPAWN_INTRO_SEEN_PREFIX);
    const seen = source.match(/getItem\(spawnIntroSeenKey\(keybindScope\)\) === '([^']*)'/);
    expect(seen?.[1]).toBe(SPAWN_INTRO_SEEN_VALUE);
    const marked = source.match(/setItem\(spawnIntroSeenKey\(keybindScope\), '([^']*)'\)/);
    expect(marked?.[1]).toBe(SPAWN_INTRO_SEEN_VALUE);
    // the self-contained installer repeats the literals inline
    const installer = installPreNavigationSeed.toString();
    expect(installer).toContain(`'${SPAWN_INTRO_SEEN_PREFIX}'`);
    expect(installer).toContain(`return '${SPAWN_INTRO_SEEN_VALUE}'`);
    expect(installer).toContain(`'${CAMERA_PROMPT_SHOWN_KEY}', '${CAMERA_PROMPT_SHOWN_VALUE}'`);
  });

  it('pins the camera prompt key and value to the game source that seeds it', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/game/boss_test_drive.ts'), 'utf8');
    expect(source).toContain(
      `localStorage.setItem('${CAMERA_PROMPT_SHOWN_KEY}', '${CAMERA_PROMPT_SHOWN_VALUE}')`,
    );
  });

  it('rejects an unknown intro mode', () => {
    expect(() => buildPreNavigationSeed({ intro: 'skip' })).toThrow(/intro must be/);
    expect(() => buildPreNavigationSeed()).toThrow(/intro must be/);
  });

  it("'seen' shims getItem: every intro key reads seen, other keys pass through", () => {
    const storage = installFakeStorage({ other: 'x', [`${SPAWN_INTRO_SEEN_PREFIX}abc`]: '0' });
    buildPreNavigationSeed({ intro: 'seen' })();
    expect(storage.getItem(CAMERA_PROMPT_SHOWN_KEY)).toBe(CAMERA_PROMPT_SHOWN_VALUE);
    expect(storage.getItem(`${SPAWN_INTRO_SEEN_PREFIX}offline:warrior`)).toBe('1');
    expect(storage.getItem(`${SPAWN_INTRO_SEEN_PREFIX}abc`)).toBe('1');
    expect(storage.getItem(`${SPAWN_INTRO_SEEN_PREFIX}char-1234`)).toBe(SPAWN_INTRO_SEEN_VALUE);
    expect(storage.getItem('other')).toBe('x');
    expect(storage.getItem('missing')).toBeNull();
    expect(storage.getItem(`x${SPAWN_INTRO_SEEN_PREFIX}`)).toBeNull(); // prefix, not substring
    // a second install does not wrap twice
    const shimmed = globalThis.Storage.prototype.getItem;
    buildPreNavigationSeed({ intro: 'seen' })();
    expect(globalThis.Storage.prototype.getItem).toBe(shimmed);
  });

  it("'play' seeds only the camera prompt and leaves getItem untouched", () => {
    const storage = installFakeStorage();
    const original = globalThis.Storage.prototype.getItem;
    buildPreNavigationSeed({ intro: 'play' })();
    expect(globalThis.Storage.prototype.getItem).toBe(original);
    expect(storage.getItem(CAMERA_PROMPT_SHOWN_KEY)).toBe(CAMERA_PROMPT_SHOWN_VALUE);
    expect(storage.getItem(`${SPAWN_INTRO_SEEN_PREFIX}offline:warrior`)).toBeNull();
  });

  for (const intro of ['seen', 'play']) {
    it(`survives serialization (${intro}): its source text alone installs the same seed`, () => {
      const stripComments = (text) =>
        text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      const source = buildPreNavigationSeed({ intro }).toString();
      const code = stripComments(source);
      expect(code).not.toMatch(/\bimport\b/);
      for (const name of [
        'SPAWN_INTRO_SEEN_PREFIX',
        'SPAWN_INTRO_SEEN_VALUE',
        'CAMERA_PROMPT_SHOWN_KEY',
        'PRE_NAVIGATION_INTRO_MODES',
      ]) {
        expect(code).not.toContain(name);
      }
      // What evaluateOnNewDocument does with a function: `(${fn})()` in global scope only.
      const detached = new Function(`return (${source});`)();
      const storage = installFakeStorage({ keep: 'y' });
      detached();
      expect(storage.getItem(CAMERA_PROMPT_SHOWN_KEY)).toBe(CAMERA_PROMPT_SHOWN_VALUE);
      expect(storage.getItem(`${SPAWN_INTRO_SEEN_PREFIX}c42`)).toBe(intro === 'seen' ? '1' : null);
      expect(storage.getItem('keep')).toBe('y');
    });
  }

  it('tolerates a host without storage', () => {
    stub('localStorage', undefined);
    stub('Storage', undefined);
    expect(() => buildPreNavigationSeed({ intro: 'seen' })()).not.toThrow();
  });
});
