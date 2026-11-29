import { describe, expect, it, vi } from 'vitest';
import { runArrivalOnce } from '../scripts/profiler/arrival_run.mjs';
import {
  benchProfilerOptions,
  POST_LOAD_ANTI_THROTTLE_ARGS,
  POST_LOAD_DESKTOP_POINTER_ARGS,
  postLoadUrl,
  readLoadSettleOutcomes,
  withBenchSession,
} from '../scripts/profiler/bench_session.mjs';
import * as postLoadCollector from '../scripts/profiler/post_load_collector.mjs';
import * as postLoadRun from '../scripts/profiler/post_load_run.mjs';
import { runPostLoadOnce } from '../scripts/profiler/post_load_run.mjs';

const raw = () => ({
  startedAtMs: 5,
  nowMs: 40000,
  frames: Array.from({ length: 4001 }, (_, i) => i * 10),
  framesDropped: 0,
  transitions: [
    { atMs: 100, event: 'cover-up' },
    { atMs: 1000, event: 'reveal' },
  ],
  curtain: { fadeEnds: [] },
  ui: null,
  longTasks: [],
  longTasksDropped: 0,
  samples: [],
  samplerMs: 0,
  samplerCalls: [],
  cadence: { intent: 0, targetIntervalMs: 0, skipped: 0 },
  gameAtMs: 1350,
});
const probe = () => ({
  transferAtMs: 5000,
  before: { pos: { x: 0, z: 0 }, delveRunKey: null, dungeonEntrySeq: null },
  command: { ok: true },
  detections: [{ kind: 'position-jump', atMs: 5090 }],
  afterAnchor: { pos: { x: -95, z: 505 }, delveRunKey: null, dungeonEntrySeq: null },
  look: null,
  gpuPrep: [],
});

// One fake Profiler that serves BOTH runners: it logs the construction options, every
// evaluateOnNewDocument (function and argument), enter and close, and answers each runner's
// page reads by their source text.
function makeFake(log) {
  return class FakeProfiler {
    constructor(opts) {
      log.push(['construct', opts]);
      this.headless = false;
      this.width = 1920;
      this.height = 1080;
      this.browserPath = '/chrome';
      this.userDataDir = opts.userDataDir;
      this.extraArgs = opts.extraArgs;
      this.browser = { version: async () => 'Chrome/9' };
      this.page = {
        evaluateOnNewDocument: async (fn, arg) => log.push(['evaluateOnNewDocument', fn, arg]),
        waitForFunction: async () => {},
        evaluate: async (fn, ...args) => {
          const text = typeof fn === 'string' ? fn : fn.toString();
          if (text.includes('__wocPostLoad.stop')) return raw();
          if (text.includes('__wocArrival.stop')) return probe();
          if (text.includes('__wocArrival.run')) return { ok: true };
          if (text.includes('__wocArrival.snapshot')) return { pos: { x: 0, z: 0 } };
          if (text.includes('matchMedia')) {
            log.push(['input-query', args[0]]);
            return { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 };
          }
          if (text.includes('scriptSrcs')) return { scriptSrcs: ['/assets/main-abc.js'], gpu: 'G' };
          if (text.includes('__loadProfile')) return { totalMs: 5, unattributedMs: 0, phases: [] };
          if (text.includes('__wocLoadSettle')) {
            return [{ arrival: 'login', end: 'cap', waitedMs: 10000, blockersAtLift: 'horizon:1' }];
          }
          if (text.includes('performance.now')) return 0;
          return null;
        },
      };
    }

    async launch() {
      log.push(['launch']);
    }

    async enter(options) {
      log.push(['enter', options]);
    }

    async _startProfilerInvulnerability() {}

    async close() {
      log.push(['close']);
    }
  };
}

const SHARED_FIELDS = [
  'input',
  'browserVersion',
  'chromiumFlags',
  'headless',
  'buildKind',
  'gpu',
  'entryScript',
  'entryHash',
  'loadProfile',
  'loadSettle',
  'policy',
  'tier',
  'url',
  'viewport',
];

describe('readLoadSettleOutcomes', () => {
  it('reads window.__wocLoadSettle as plain data, null on a build without it', () => {
    const prior = globalThis.window;
    try {
      const outcomes = [
        { arrival: 'teleport', end: 'settled', waitedMs: 1200, blockersAtLift: '' },
      ];
      globalThis.window = { __wocLoadSettle: outcomes };
      const read = readLoadSettleOutcomes();
      expect(read).toEqual(outcomes);
      expect(read).not.toBe(outcomes);
      globalThis.window = {};
      expect(readLoadSettleOutcomes()).toBeNull();
    } finally {
      globalThis.window = prior;
    }
  });
});

describe('bench session: both runners share it', () => {
  it('issues identical launch options, pre-navigation registrations and enter for the same options', async () => {
    const seed = () => {};
    const options = {
      mode: 'offline',
      tier: 'high',
      dpr: 2,
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      launchOpts: { userDataDir: '/tmp/woc-profile', shotDir: null, extraArgs: ['--x-extra'] },
      collectorOptions: { maxFrames: 5 },
      intro: 'play',
      allowDev: true,
      seedFactory: vi.fn(() => seed),
      log: () => {},
    };
    const postLog = [];
    const postRecord = await runPostLoadOnce({ ...options, ProfilerClass: makeFake(postLog) });
    const arrivalLog = [];
    const arrivalRecord = await runArrivalOnce({
      ...options,
      path: 'teleport',
      ProfilerClass: makeFake(arrivalLog),
      sleep: async () => {},
    });

    const pick = (log, name) => log.filter((e) => e[0] === name);
    // the construction options, byte for byte, and their literal shape
    expect(pick(arrivalLog, 'construct')).toEqual(pick(postLog, 'construct'));
    expect(pick(postLog, 'construct')[0][1]).toEqual({
      userDataDir: '/tmp/woc-profile',
      shotDir: null,
      extraArgs: [
        '--disable-backgrounding-occluded-windows',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
        '--x-extra',
      ],
      dpr: 2,
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      headless: false,
    });
    // the same evaluateOnNewDocument sequence: the intro seed, then the collector with its options
    const docs = (log) => pick(log, 'evaluateOnNewDocument').map((e) => [e[1], e[2]]);
    expect(docs(arrivalLog)).toEqual(docs(postLog));
    expect(docs(postLog)).toEqual([
      [seed, undefined],
      [postLoadCollector.installPostLoadCollector, { maxFrames: 5 }],
    ]);
    expect(options.seedFactory.mock.calls).toEqual([[{ intro: 'play' }], [{ intro: 'play' }]]);
    // the same session prefix and the same enter, and both close last
    const prefix = (log) => log.slice(0, 5).map((e) => e[0]);
    expect(prefix(arrivalLog)).toEqual(prefix(postLog));
    expect(prefix(postLog)).toEqual([
      'construct',
      'launch',
      'evaluateOnNewDocument',
      'evaluateOnNewDocument',
      'enter',
    ]);
    expect(pick(arrivalLog, 'enter')).toEqual(pick(postLog, 'enter'));
    expect(pick(postLog, 'enter')[0][1]).toEqual({
      mode: 'offline',
      tier: 'high',
      extraQuery: '&fpscap=display&governor=0',
      postEntry: false,
    });
    expect(postLog.at(-1)).toEqual(['close']);
    expect(arrivalLog.at(-1)).toEqual(['close']);
    // the same input question and the same shared record fields
    expect(pick(arrivalLog, 'input-query')).toEqual(pick(postLog, 'input-query'));
    for (const key of SHARED_FIELDS)
      expect([key, arrivalRecord[key]]).toEqual([key, postRecord[key]]);
    expect(postRecord).toMatchObject({
      browserVersion: 'Chrome/9',
      buildKind: 'bundle',
      entryScript: 'main-abc.js',
      policy: { intro: 'play', allowDev: true },
      tier: 'high',
      url: 'http://127.0.0.1:5199/?perf&gfx=high&fpscap=display&governor=0',
      viewport: { width: 1920, height: 1080 },
      loadProfile: { totalMs: 5, unattributedMs: 0, phases: [] },
      // The end reason and the blockers cut short at the cap ride every run record.
      loadSettle: [{ arrival: 'login', end: 'cap', waitedMs: 10000, blockersAtLift: 'horizon:1' }],
    });
  });

  it('keeps the run record field order of the pre-extraction runner', async () => {
    const record = await runPostLoadOnce({
      ProfilerClass: makeFake([]),
      seedFactory: () => () => {},
      log: () => {},
    });
    const keys = Object.keys(record);
    const tail = keys.slice(keys.indexOf('input'), keys.indexOf('viewport') + 1);
    expect(tail).toEqual([
      'input',
      'browserVersion',
      'chromiumFlags',
      'headless',
      'buildKind',
      'gpu',
      'entryScript',
      'entryHash',
      'loadProfile',
      // The settle curtain's outcomes (window.__wocLoadSettle), after the load profile.
      'loadSettle',
      'policy',
      'tier',
      'url',
      'viewport',
    ]);
  });

  it('post_load_run re-exports the moved session leaves as the same bindings', () => {
    expect(postLoadRun.POST_LOAD_ANTI_THROTTLE_ARGS).toBe(POST_LOAD_ANTI_THROTTLE_ARGS);
    expect(postLoadRun.POST_LOAD_DESKTOP_POINTER_ARGS).toBe(POST_LOAD_DESKTOP_POINTER_ARGS);
    expect(postLoadRun.postLoadUrl).toBe(postLoadUrl);
  });
});

describe('withBenchSession', () => {
  const targets = { gameUrl: 'http://127.0.0.1:5199', server: 'http://127.0.0.1:8799' };

  it('closes the browser when the body throws, and rethrows', async () => {
    const log = [];
    await expect(
      withBenchSession(
        { ProfilerClass: makeFake(log), targets, seedFactory: () => () => {} },
        async () => {
          throw new Error('body failed');
        },
      ),
    ).rejects.toThrow('body failed');
    expect(log.at(-1)).toEqual(['close']);
  });

  it('without a seed builder registers only the collector and reports it once', async () => {
    const log = [];
    const onMissingSeed = vi.fn();
    const out = await withBenchSession(
      { ProfilerClass: makeFake(log), targets, seedFactory: null, onMissingSeed },
      async ({ policy }) => policy,
    );
    expect(out).toEqual({ intro: 'seen', allowDev: false });
    expect(onMissingSeed).toHaveBeenCalledTimes(1);
    expect(log.filter((e) => e[0] === 'evaluateOnNewDocument')).toHaveLength(1);
  });

  it('benchProfilerOptions: headed, anti-throttle first, pointer pin, then the caller args', () => {
    expect(
      benchProfilerOptions({ launchOpts: { extraArgs: ['--a'] }, dpr: 1, targets }).extraArgs,
    ).toEqual([...POST_LOAD_ANTI_THROTTLE_ARGS, ...POST_LOAD_DESKTOP_POINTER_ARGS, '--a']);
    expect(benchProfilerOptions({ targets }).headless).toBe(false);
  });
});
