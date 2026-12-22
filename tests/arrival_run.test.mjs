import { describe, expect, it, vi } from 'vitest';
import { arrivalFlagsFrom, isSelfLaunching, scenarioArrival } from '../scripts/profile.mjs';
import { ARRIVAL_SPECS, lookAroundPlan } from '../scripts/profiler/arrival_core.mjs';
import {
  ARRIVAL_STEP_GRACE_MS,
  arrivalMetadataExtras,
  arrivalNearDungeonExit,
  arrivalProbeOptions,
  arrivalWaitTimeoutMs,
  LOGIN_LOOK_DELAY_MS,
  runArrival,
  runArrivalOnce,
  walkRecordFrom,
} from '../scripts/profiler/arrival_run.mjs';
import { summarizeArrivalRun } from '../scripts/profiler/arrival_summary.mjs';

const CURTAIN = [
  { atMs: 100, event: 'cover-up' },
  { atMs: 1000, event: 'reveal' },
  { atMs: 5100, event: 'cover-up' },
  { atMs: 8000, event: 'reveal' },
];
const rawFor = () => ({
  startedAtMs: 5,
  nowMs: 40000,
  frames: Array.from({ length: 4001 }, (_, i) => i * 10),
  framesDropped: 0,
  transitions: CURTAIN,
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
const probeFor = () => ({
  transferAtMs: 5000,
  before: { pos: { x: 0, z: 0 }, delveRunKey: null, dungeonEntrySeq: null },
  command: { ok: true },
  detections: [{ kind: 'position-jump', atMs: 5090 }],
  afterAnchor: { pos: { x: -95, z: 505 }, delveRunKey: null, dungeonEntrySeq: null },
  look: null,
  gpuPrep: [],
});

// A Profiler whose page recognizes the arrival bench's evaluates by their source text and logs
// every call in order, so the sequence (the contract) can be asserted without a browser.
function makeFakeProfiler(log) {
  return class FakeProfiler {
    constructor(opts) {
      this.opts = opts;
      this.headless = false;
      this.width = 1920;
      this.height = 1080;
      this.browserPath = '/chrome';
      this.extraArgs = opts.extraArgs;
      this.page = {
        evaluateOnNewDocument: async () => log.push('evaluateOnNewDocument'),
        evaluate: async (fn, ...args) => {
          const text = typeof fn === 'string' ? fn : fn.toString();
          if (typeof fn === 'string' && text.includes('installArrivalProbe')) {
            log.push('install-probe');
            return undefined;
          }
          if (text.includes('__wocArrival.snapshot')) return { pos: { x: 0, z: 0 } };
          if (text.includes('__wocArrival.run(s)')) {
            log.push(`setup:${args[0].type}`);
            return { ok: true };
          }
          if (text.includes('__wocArrival.run({ type')) {
            log.push(`prereq:${args[0]}`);
            return { ok: true };
          }
          if (text.includes('__wocArrival.begin')) {
            log.push(`begin:${args[0]?.type}:${args[1]?.lookAround}`);
            return {};
          }
          if (text.includes('__wocArrival.startLookNow')) {
            log.push('startLookNow');
            return 1;
          }
          if (text.includes('dismissOverlays')) return 0;
          if (text.includes('performance.now')) return 123;
          if (text.includes('__wocPostLoad.stop')) {
            log.push('collector-stop');
            return rawFor();
          }
          if (text.includes('__wocArrival.stop')) {
            log.push('probe-stop');
            return probeFor();
          }
          if (text.includes('matchMedia')) {
            return { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 };
          }
          if (text.includes('scriptSrcs')) return { scriptSrcs: ['/assets/main-abc.js'], gpu: 'g' };
          return null;
        },
        waitForFunction: async (expression) => {
          log.push(`wait:${String(expression).slice(0, 60).replace(/\s+/g, ' ')}`);
          // the anchor-age waits carry their needed age, so the ORDER against the look-around
          // start can be pinned: `anchor-wait:<needMs>`
          const age = /performance\.now\(\) - at >= (\d+)/.exec(String(expression));
          if (age) log.push(`anchor-wait:${age[1]}`);
        },
      };
      this.browser = { version: async () => 'Chrome/1' };
    }

    async launch() {
      log.push('launch');
    }

    async enter(o) {
      log.push(`enter:${o.mode}:postEntry=${o.postEntry}`);
    }

    async _startProfilerInvulnerability() {
      log.push('invulnerable');
    }

    async close() {
      log.push('close');
    }
  };
}

describe('runArrivalOnce plumbing', () => {
  const run = (path, extra = {}) => {
    const log = [];
    return runArrivalOnce({
      path,
      ProfilerClass: makeFakeProfiler(log),
      mode: 'offline',
      tier: 'high',
      seedFactory: () => () => {},
      log: () => {},
      sleep: async () => {},
      ...extra,
    }).then((record) => ({ record, log }));
  };

  it('login: enters without post-entry work, never marks or runs a command', async () => {
    const { record, log } = await run('login');
    expect(log).toContain('enter:offline:postEntry=false');
    expect(log.some((l) => l.startsWith('begin'))).toBe(false);
    expect(log.some((l) => l.startsWith('setup') || l.startsWith('prereq'))).toBe(false);
    expect(log).not.toContain('invulnerable');
    expect(record.path).toBe('login');
    expect(log.at(-1)).toBe('close');
  });

  it('login with look-around waits for the reveal BEFORE starting it, never under the curtain', async () => {
    const { log } = await run('login', { lookAround: true });
    const order = log.filter((l) => l === 'startLookNow' || l.startsWith('anchor-wait:'));
    // reveal first (age 0), then the look-around, then the horizon plus margin wait
    expect(order).toEqual(['anchor-wait:0', 'startLookNow', 'anchor-wait:13000']);
    expect(log.indexOf('startLookNow')).toBeGreaterThan(log.indexOf('install-probe'));
  });

  it('login look-around never starts when the reveal does not come, and does not wait for it', async () => {
    const log = [];
    const Fake = makeFakeProfiler(log);
    class NoReveal extends Fake {
      constructor(opts) {
        super(opts);
        const wait = this.page.waitForFunction;
        this.page.waitForFunction = async (expression, ...rest) => {
          await wait(expression, ...rest);
          if (/performance\.now\(\) - at >= 0/.test(String(expression))) {
            const error = new Error('timeout');
            error.name = 'TimeoutError';
            throw error;
          }
        };
      }
    }
    const record = await runArrivalOnce({
      path: 'login',
      lookAround: true,
      ProfilerClass: NoReveal,
      seedFactory: () => () => {},
      log: () => {},
      sleep: async () => {},
    });
    expect(log).not.toContain('startLookNow');
    expect(log.filter((l) => l.startsWith('anchor-wait:'))).toEqual([
      'anchor-wait:0',
      'anchor-wait:13000',
    ]);
    expect(record.path).toBe('login');
    // the record says the look-around did not run: never started, named, the run invalid
    expect(record.look).toMatchObject({ enabled: true, started: false });
    expect(record.invalidReasons).toContain('look-around-not-run');
    expect(record.valid).toBe(false);
    expect(record.walk).toBeNull();
  });

  it('records the walk (requested, covered, heading) and nearDungeonExit on the run', async () => {
    const log = [];
    const Fake = makeFakeProfiler(log);
    class Walked extends Fake {
      constructor(opts) {
        super(opts);
        const evaluate = this.page.evaluate;
        this.page.evaluate = async (fn, ...args) => {
          const text = typeof fn === 'string' ? fn : fn.toString();
          if (text.includes('__wocArrival.stop')) {
            return {
              ...probeFor(),
              nearDungeonExit: true,
              look: {
                startAtMs: 5100,
                walkedYd: 42.26,
                heading: 1.23456,
                headingSource: 'away-from:dungeon_exit',
                faced: true,
                turns: [{ atMs: 9000, heading: 2.8, walkedYd: 1 }],
              },
            };
          }
          return evaluate(fn, ...args);
        };
      }
    }
    const record = await runArrivalOnce({
      path: 'dungeon-enter',
      lookAround: true,
      ProfilerClass: Walked,
      seedFactory: () => () => {},
      log: () => {},
      sleep: async () => {},
    });
    expect(record.walk).toEqual({
      requestedYd: 60,
      coveredYd: 42.3,
      heading: 1.235,
      headingSource: 'away-from:dungeon_exit',
      faced: true,
      turns: 1,
    });
    expect(record.nearDungeonExit).toBe(true);
    // without a look-around there is no walk record; a non dungeon-enter path has no exit proof
    const plain = await run('teleport');
    expect(plain.record.walk).toBeNull();
    expect(plain.record.nearDungeonExit).toBeNull();
  });

  it('login without a look-around never starts one and waits only for the horizon', async () => {
    const { log } = await run('login');
    expect(log.filter((l) => l === 'startLookNow' || l.startsWith('anchor-wait:'))).toEqual([
      'anchor-wait:13000',
    ]);
  });

  it('a delve leave: prerequisites, the unmeasured setup in order, THEN the mark with the command', async () => {
    const { record, log } = await run('delve-leave', { lookAround: true });
    const order = log.filter((l) =>
      /^(prereq|setup|begin|invulnerable|collector-stop|probe-stop)/.test(l),
    );
    expect(order).toEqual([
      'prereq:14',
      'invulnerable',
      'setup:teleport',
      'setup:enterDelve',
      'begin:leaveDelve:true',
      'collector-stop',
      'probe-stop',
    ]);
    // the login window is waited out before anything is driven
    const firstWait = log.findIndex((l) => l.startsWith('wait:'));
    expect(firstWait).toBeLessThan(log.indexOf('prereq:14'));
    expect(record.path).toBe('delve-leave');
    expect(record.lookAround).toBe(true);
    expect(record.arrival.transferAtMs).toBe(5000);
    expect(record.policy).toEqual({ intro: 'seen', allowDev: false });
    expect(record.buildKind).toBe('bundle');
  });

  it('every setup list of the spec is driven, and a path with no setup goes straight to the mark', async () => {
    const dungeonLeave = await run('dungeon-leave');
    expect(dungeonLeave.log.filter((l) => l.startsWith('setup:'))).toEqual(
      ARRIVAL_SPECS['dungeon-leave'].setup.map((s) => `setup:${s.type}`),
    );
    const teleport = await run('teleport');
    expect(teleport.log.some((l) => l.startsWith('setup:'))).toBe(false);
    expect(teleport.log).toContain('begin:teleport:false');
  });

  it('closes the browser even when a step throws', async () => {
    const log = [];
    const Fake = makeFakeProfiler(log);
    class Broken extends Fake {
      async enter() {
        throw new Error('no entry');
      }
    }
    await expect(
      runArrivalOnce({
        path: 'teleport',
        ProfilerClass: Broken,
        seedFactory: () => () => {},
        log: () => {},
      }),
    ).rejects.toThrow('no entry');
    expect(log.at(-1)).toBe('close');
  });

  it('refuses a remote online target before any browser launches', async () => {
    const log = [];
    await expect(
      runArrivalOnce({
        path: 'teleport',
        mode: 'online',
        server: 'https://realm.example.com',
        ProfilerClass: makeFakeProfiler(log),
      }),
    ).rejects.toThrow(/post-load online mode refused/);
    expect(log).toEqual([]);
  });

  it('rejects an unknown path before launching', async () => {
    const log = [];
    await expect(
      runArrivalOnce({ path: 'swim', ProfilerClass: makeFakeProfiler(log) }),
    ).rejects.toThrow(/--path must be one of/);
    expect(log).toEqual([]);
  });
});

describe('runArrival (the multi-run driver)', () => {
  const okRun = (path, lookAround) => ({
    ...summarizeArrivalRun(rawFor(), probeFor(), { path, lookAround }),
    input: { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 },
    buildKind: 'bundle',
    browserVersion: 'x',
    chromiumFlags: ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
    gpu: 'g',
    headless: false,
    viewport: { width: 1920, height: 1080 },
    url: 'http://localhost:5173/?perf',
    tier: 'high',
  });

  it('builds the arrival result: path, metadata, per-run path, spread summary', async () => {
    const runOnce = vi.fn(async ({ path, lookAround }) => okRun(path, lookAround));
    const { results } = await runArrival({
      path: 'teleport',
      lookAround: false,
      mode: 'offline',
      tier: 'high',
      repeat: 3,
      warmup: 1,
      profile: 'cold',
      allowDev: true,
      runOnce,
      log: () => {},
    });
    const [res] = results;
    expect(runOnce).toHaveBeenCalledTimes(4);
    expect(runOnce.mock.calls[0][0]).toMatchObject({
      path: 'teleport',
      lookAround: false,
      mode: 'offline',
    });
    expect(runOnce.mock.calls[0][0].plan).toEqual(lookAroundPlan());
    expect(res.label).toBe('arrival-teleport-offline');
    expect(res.scenario).toBe('arrival');
    expect(res.metadata).toMatchObject({
      scenario: 'arrival',
      path: 'teleport',
      lookAround: false,
      vsyncFlagsPresent: true,
      evidenceClass: 'no-vsync attribution, not perceptual',
    });
    expect(res.metadata.anchors.windows).toContain('observed-anchored AND the transfer-anchored');
    expect(res.runs).toHaveLength(3);
    expect(res.warmupRuns).toHaveLength(1);
    expect(res.runs.every((r) => r.path === 'teleport' && r.valid)).toBe(true);
    expect(res.summary.validRuns).toBe(3);
    expect(res.summary.spread.over50.n).toBe(3);
    expect(res.median).toMatchObject({ frames: expect.any(Number) });
  });

  it('labels a look-around cell and records the plan', async () => {
    const { results } = await runArrival({
      path: 'delve-enter',
      lookAround: true,
      mode: 'offline',
      repeat: 1,
      warmup: 0,
      profile: 'cold',
      allowDev: true,
      runOnce: async ({ path, lookAround }) => okRun(path, lookAround),
      log: () => {},
    });
    expect(results[0].label).toBe('arrival-delve-enter-offline-look');
    expect(results[0].metadata.lookAroundPlan).toMatchObject({
      orbitMs: 3000,
      walkYd: 60,
      walkMaxMs: 12000,
    });
  });

  it('an error run is kept invalid with its reason and a run that did not take is excluded', async () => {
    let i = 0;
    const { results } = await runArrival({
      path: 'teleport',
      mode: 'offline',
      repeat: 3,
      warmup: 0,
      profile: 'cold',
      allowDev: true,
      runOnce: async ({ path, lookAround }) => {
        i++;
        if (i === 1) throw new Error('browser died');
        const r = okRun(path, lookAround);
        if (i === 2) {
          return { ...r, arrival: { ...r.arrival, invalidReasons: ['teleport-not-taken'] } };
        }
        return r;
      },
      log: () => {},
    });
    const res = results[0];
    expect(res.summary).toMatchObject({ runs: 3, validRuns: 1, errorRuns: 1, invalidRuns: 2 });
    expect(res.runs[0].invalidReasons).toEqual(['error']);
    expect(res.runs[1].invalidReasons).toEqual(['teleport-not-taken']);
  });

  it('fails closed: an unknown path or a remote online server never reaches runOnce', async () => {
    const runOnce = vi.fn();
    await expect(runArrival({ path: 'swim', runOnce, log: () => {} })).rejects.toThrow(
      /--path must be one of/,
    );
    await expect(
      runArrival({
        path: 'teleport',
        mode: 'online',
        server: 'https://realm.example.com',
        runOnce,
        log: () => {},
      }),
    ).rejects.toThrow(/non-loopback SERVER_URL/);
    expect(runOnce).not.toHaveBeenCalled();
  });
});

describe('arrival helpers', () => {
  it('walkRecordFrom: null without a look, null coveredYd before the walk began', () => {
    expect(walkRecordFrom(null, 60)).toBeNull();
    expect(walkRecordFrom({ walkedYd: null, heading: null, turns: [] }, 60)).toEqual({
      requestedYd: 60,
      coveredYd: null,
      heading: null,
      headingSource: null,
      faced: false,
      turns: 0,
    });
    expect(walkRecordFrom({ walkedYd: 0.7, heading: -1.5707963, faced: true }, 60)).toMatchObject({
      coveredYd: 0.7,
      heading: -1.571,
      faced: true,
      turns: 0,
    });
  });

  it('arrivalNearDungeonExit: the probe boolean on dungeon-enter only, else null', () => {
    expect(arrivalNearDungeonExit({ nearDungeonExit: true }, 'dungeon-enter')).toBe(true);
    expect(arrivalNearDungeonExit({ nearDungeonExit: false }, 'dungeon-enter')).toBe(false);
    expect(arrivalNearDungeonExit({ nearDungeonExit: null }, 'dungeon-enter')).toBeNull();
    expect(arrivalNearDungeonExit({}, 'dungeon-enter')).toBeNull();
    expect(arrivalNearDungeonExit({ nearDungeonExit: true }, 'dungeon-leave')).toBeNull();
  });

  it('sizes the page-side wait for the look-around worst case plus the load allowance', () => {
    const plan = lookAroundPlan();
    const off = arrivalWaitTimeoutMs({ horizonMs: 10000, marginMs: 3000, lookAround: false, plan });
    const on = arrivalWaitTimeoutMs({ horizonMs: 10000, marginMs: 3000, lookAround: true, plan });
    // the login look-around can start up to 5.5 s after the reveal (Phase 2 Low tier): sized 6 s
    expect(LOGIN_LOOK_DELAY_MS).toBe(6000);
    expect(on - off).toBe(6000 + 15000 + 3000 - 13000);
    expect(off).toBe(13000 + 60000);
  });

  it('hands the probe the plan and the thresholds, and records them in the metadata', () => {
    expect(arrivalProbeOptions()).toEqual({
      jumpYd: 30,
      graceMs: 1500,
      orbitMs: 3000,
      walkYd: 60,
      walkMaxMs: 12000,
      walkHeading: null,
    });
    expect(arrivalProbeOptions(lookAroundPlan({ walkHeading: 1.05 })).walkHeading).toBe(1.05);
    const extras = arrivalMetadataExtras({
      path: 'login',
      lookAround: false,
      plan: lookAroundPlan(),
      horizonMs: 10000,
      marginMs: 3000,
    });
    expect(extras).toMatchObject({
      scenario: 'arrival',
      path: 'login',
      loginQuietMs: null,
      playerLevel: null,
    });
    expect(extras.lookAroundPlan).toBeNull();
    const planOf = (walkHeading) =>
      arrivalMetadataExtras({
        path: 'login',
        lookAround: true,
        plan: lookAroundPlan({ walkHeading }),
        horizonMs: 10000,
        marginMs: 3000,
      }).lookAroundPlan;
    expect(planOf(1.05)).toMatchObject({ walkHeadingPinned: 1.05 });
    expect(planOf(1.05).walkHeading).toMatch(/^pinned/);
    expect(planOf(null)).toMatchObject({ walkHeadingPinned: null });
    expect(planOf(null).walkHeading).toMatch(/^away from the nearest door/);
    expect(
      arrivalMetadataExtras({
        path: 'teleport',
        lookAround: true,
        plan: lookAroundPlan(),
        horizonMs: 10000,
        marginMs: 3000,
      }).loginQuietMs,
    ).toBe(13000);
    expect(ARRIVAL_STEP_GRACE_MS).toBe(2500);
  });
});

describe('profile.mjs arrival wiring', () => {
  it('is a self-launching scenario and requires --path', () => {
    expect(isSelfLaunching('arrival')).toBe(true);
    expect(() => arrivalFlagsFrom({})).toThrow(/arrival needs --path/);
  });

  it('parses the post-load flags plus path and look-around (both spellings)', () => {
    expect(
      arrivalFlagsFrom({
        path: 'delve-enter',
        'look-around': true,
        repeat: '7',
        tier: 'low',
        'allow-dev': true,
      }),
    ).toMatchObject({
      path: 'delve-enter',
      lookAround: true,
      repeat: 7,
      tier: 'low',
      allowDev: true,
      profile: 'warm',
      warmup: 1,
    });
    expect(arrivalFlagsFrom({ path: 'login', lookAround: 'true' }).lookAround).toBe(true);
    expect(arrivalFlagsFrom({ path: 'login' }).lookAround).toBe(false);
  });

  it('takes a walk heading as a number and refuses a bare or empty flag', () => {
    const heading = (v) => arrivalFlagsFrom({ path: 'login', 'walk-heading': v }).walkHeading;
    expect(heading(undefined)).toBeNull();
    expect(heading('1.05')).toBe(1.05);
    expect(heading('0')).toBe(0);
    expect(heading(-2)).toBe(-2);
    // parseArgs reads a flag with no value as true, and Number(true) is a plausible 1 rad.
    for (const bad of [true, '', '  ', 'north']) {
      expect(() => heading(bad), String(bad)).toThrow(/--walk-heading/);
    }
  });

  it('scenarioArrival forwards the validated flags to the driver', async () => {
    const run = vi.fn(async () => ({ results: [{ label: 'x' }] }));
    const out = await scenarioArrival(null, 'offline', {
      runArrival: run,
      path: 'dungeon-leave',
      lookAround: true,
      tier: 'high',
      repeat: 2,
      warmup: 1,
      profile: 'cold',
      allowDev: true,
    });
    expect(out).toEqual([{ label: 'x' }]);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'offline',
        path: 'dungeon-leave',
        lookAround: true,
        tier: 'high',
        repeat: 2,
        profile: 'cold',
        allowDev: true,
      }),
    );
  });
});
