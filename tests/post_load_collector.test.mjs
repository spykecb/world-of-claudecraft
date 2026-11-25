import { afterEach, describe, expect, it } from 'vitest';
import {
  installPostLoadCollector,
  POST_LOAD_COLLECTOR_DEFAULTS,
} from '../scripts/profiler/post_load_collector.mjs';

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
    querySelector: (selector) => (selector === '#loading-screen' ? env.document.curtain : null),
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
      sampleEveryMs: 250,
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
  it('times every sample() call and ships samplerMs and samplerCalls', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    expect(raw()).toMatchObject({ samplerMs: 0, samplerCalls: 0 });
    stub('__game', {
      perf: {
        report: () => {
          env.clock += 3; // the report call costs 3 ms of page time
          return { mainMs: { sim: { count: 1, avg: 1 } } };
        },
      },
    });
    env.sample();
    env.sample();
    expect(raw().samplerCalls).toBe(2);
    expect(raw().samplerMs).toBe(6);
    // the stop() sample is counted too
    globalThis.__wocPostLoad.stop();
    expect(raw().samplerCalls).toBe(3);
    expect(raw().samplerMs).toBe(9);
  });

  it('counts a sample that returns early (no game yet) as a call with zero cost', () => {
    const env = installFakeBrowser();
    installPostLoadCollector({});
    env.sample();
    expect(raw()).toMatchObject({ samplerCalls: 1, samplerMs: 0 });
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
    expect(stopped.samplerCalls).toBe(2);
    expect(globalThis.__wocPostLoad.anchorState().transitions).toHaveLength(1);
  });
});
