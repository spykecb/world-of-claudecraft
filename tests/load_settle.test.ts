// The settle curtain (src/game/load_settle_core.ts + load_settle.ts): when a
// login or a blocking teleport may lift its loading screen, what the bar shows
// meanwhile, and the record each wait leaves. Every clock, frame and probe is
// faked, so a case drives the whole wait with plain numbers.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorldSettleWait,
  LOAD_SETTLE_OUTCOME_LIMIT,
  type LoadSettleRenderer,
  loadSettleEventKey,
  loadSettleOutcomes,
  resetLoadSettleOutcomesForTest,
  type WorldSettleWaitDeps,
  waitForWorldSettle,
} from '../src/game/load_settle';
import {
  createLoadSettleRun,
  LOAD_SETTLE_FIRST_TRUSTED_POLL,
  LOAD_SETTLE_NEW_BATCH,
  LOAD_SETTLE_POLL_CREDIT_MS,
  LOAD_SETTLE_RADIUS_YD,
  LOAD_SETTLE_STALL_MS,
  LOGIN_SETTLE_BAND,
  loadSettleArrivalWork,
  loadSettleBandPercent,
  loadSettleShaderWork,
  stepLoadSettle,
  TELEPORT_SETTLE_BAND,
} from '../src/game/load_settle_core';
import {
  WORLD_SETTLE_CAP_CONSTRAINED_MS,
  WORLD_SETTLE_CAP_MS,
  WORLD_SETTLE_SHADER_CAP_MS,
} from '../src/game/ui_effects_profile';
import {
  arrivalSettleActive,
  ENTRY_WAIT_ESTABLISHING_EVENT_KEY,
  ENTRY_WAIT_EVENT_KEY,
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalEstablishingShot,
} from '../src/render/arrival_cover';
import { gpuPrepEventsSnapshot, resetGpuPrepEventsForTest } from '../src/render/gpu_prep_events';
import { WORLD_SETTLE_KINDS } from '../src/render/world_settle_core';
import { ensureLocaleLoaded, setLanguage, t } from '../src/ui/i18n';

afterEach(() => {
  resetLoadSettleOutcomesForTest();
  resetArrivalCoverForTest();
  resetGpuPrepEventsForTest();
  vi.restoreAllMocks();
});

const reading = (settled: boolean, weightedRemaining: number) => ({ settled, weightedRemaining });

describe('stepLoadSettle (the decision core)', () => {
  it('lifts early on a settled verdict, from the second poll on', () => {
    const run = createLoadSettleRun(0, 10_000);
    expect(stepLoadSettle(run, 16, reading(false, 40))).toBeNull();
    expect(stepLoadSettle(run, 32, reading(true, 0))).toBe('settled');
    expect(run.endedAtMs).toBe(32);
    expect(run.progress).toBe(1);
  });

  it('never trusts a settled reading on the landing frame', () => {
    // The first poll at a new origin can read settled over a world no cull has
    // looked at yet (world_settle_core.ts "THE LANDING FRAME").
    expect(LOAD_SETTLE_FIRST_TRUSTED_POLL).toBe(2);
    const run = createLoadSettleRun(0, 10_000);
    expect(stepLoadSettle(run, 16, reading(true, 0))).toBeNull();
    expect(run.progress).toBeLessThan(1);
    expect(stepLoadSettle(run, 32, reading(true, 0))).toBe('settled');
  });

  it('lifts at the cap when the world never settles', () => {
    const run = createLoadSettleRun(1_000, 10_000);
    expect(stepLoadSettle(run, 5_000, reading(false, 10))).toBeNull();
    expect(stepLoadSettle(run, 10_999, reading(false, 10))).toBeNull();
    expect(stepLoadSettle(run, 11_000, reading(false, 10))).toBe('cap');
    expect(run.progress).toBe(1);
  });

  it('ends on the cap for a broken clock, and fails open on a probe that cannot be read', () => {
    const nan = createLoadSettleRun(0, 10_000);
    expect(stepLoadSettle(nan, Number.NaN, reading(false, 1))).toBe('cap');
    const broken = createLoadSettleRun(0, 10_000);
    expect(stepLoadSettle(broken, 16, null)).toBe('probe-error');
    // A bad cap lifts on the first unsettled poll rather than never.
    const badCap = createLoadSettleRun(0, Number.NaN);
    expect(stepLoadSettle(badCap, 16, reading(false, 1))).toBe('cap');
  });

  it('keeps its end once ended', () => {
    const run = createLoadSettleRun(0, 100);
    expect(stepLoadSettle(run, 200, reading(false, 1))).toBe('cap');
    expect(stepLoadSettle(run, 300, reading(true, 0))).toBe('cap');
    expect(run.polls).toBe(1);
  });

  it('shows real, monotone progress against the peak of this run, never full while open', () => {
    const run = createLoadSettleRun(0, 10_000);
    stepLoadSettle(run, 16, reading(false, 100));
    expect(run.progress).toBe(0);
    stepLoadSettle(run, 32, reading(false, 25));
    expect(run.progress).toBeCloseTo(0.75, 6);
    // New work raises the peak; the bar holds instead of moving back.
    stepLoadSettle(run, 48, reading(false, 150));
    expect(run.peakWeighted).toBe(150);
    expect(run.progress).toBeCloseTo(0.75, 6);
    stepLoadSettle(run, 64, reading(false, 3));
    expect(run.progress).toBeCloseTo(1 - 3 / 150, 6);
    // Remaining 0 but not yet settled: high, but not full.
    stepLoadSettle(run, 80, reading(false, 0));
    expect(run.progress).toBe(0.99);
  });

  it('treats a bad remaining count as no work, never as negative progress', () => {
    const run = createLoadSettleRun(0, 10_000);
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      stepLoadSettle(run, 16, reading(false, bad));
      expect(run.progress).toBeGreaterThanOrEqual(0);
      expect(run.progress).toBeLessThanOrEqual(1);
      expect(Number.isFinite(run.peakWeighted)).toBe(true);
    }
  });

  it('maps progress onto the loading bar band, clamped', () => {
    expect(loadSettleBandPercent(92, 100, 0)).toBe(92);
    expect(loadSettleBandPercent(92, 100, 0.5)).toBe(96);
    expect(loadSettleBandPercent(92, 100, 1)).toBe(100);
    expect(loadSettleBandPercent(92, 100, 7)).toBe(100);
    expect(loadSettleBandPercent(92, 100, Number.NaN)).toBe(92);
    // The prewarm before the wait owns the band's start: login 88 to 92; a
    // blocking teleport's bar sits at 96 through its prewarm.
    expect(LOGIN_SETTLE_BAND).toEqual({ from: 92, to: 100 });
    expect(TELEPORT_SETTLE_BAND).toEqual({ from: 96, to: 100 });
  });
});

describe('stepLoadSettle: the longer wait for shaders', () => {
  /** `other` is work that is not shaders: far ground, streaming files. */
  const left = (shaderWork: number, other = 0) => ({
    settled: false,
    weightedRemaining: shaderWork + other,
    shaderWork,
  });
  /** Poll every 500 ms from `t` until the run ends; `work` is asked per poll. */
  const endOf = (run: ReturnType<typeof createLoadSettleRun>, t: number, work: () => number) => {
    let n = 0;
    while (stepLoadSettle(run, t, left(work(), 1000 - n++)) === null) t += 500;
    return t;
  };

  it('waits past the cap while shader work moves, and lifts when the world settles', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    let work = 200;
    for (let t = 1_000; t <= 40_000; t += 1_000) {
      expect(stepLoadSettle(run, t, left(work--)), `at ${t}`).toBeNull();
    }
    expect(run.extended).toBe(true);
    expect(stepLoadSettle(run, 41_000, reading(true, 0))).toBe('settled');
  });

  it('ends at the second cap, however busy the world still is', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    let work = 500;
    let t = 500;
    while (stepLoadSettle(run, t, left(work--)) === null) {
      expect(t).toBeLessThan(60_000);
      t += 500;
    }
    expect(run.end).toBe('cap');
    expect(t).toBe(60_000);
    expect(run.capMs).toBe(60_000);
  });

  it('ends early once the shader work has stood still, whatever else moves', () => {
    expect(LOAD_SETTLE_STALL_MS).toBe(15_000);
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 1_000, left(50));
    stepLoadSettle(run, 9_000, left(49));
    expect(endOf(run, 9_500, () => 49)).toBe(9_000 + LOAD_SETTLE_STALL_MS);
    expect(run.end).toBe('cap');
  });

  it('takes a finished debt unit for progress while the count stands at one', () => {
    // The lane runs the boot debt one held unit at a time: `compile-debt` reads 1
    // from the first unit to the last (a cold login lifted at 81 of 655).
    const run = createLoadSettleRun(0, 10_000, 60_000);
    const at = (debtSettled: number) => ({ ...left(1), debtSettled });
    let t = 9_000;
    for (; t < 40_000; t += 500) {
      expect(stepLoadSettle(run, t, at(Math.floor(t / 10_000)))).toBeNull();
    }
    // The unit in flight sticks: the last one finished at the 30 s poll.
    while (stepLoadSettle(run, t, at(3)) === null) t += 500;
    expect(t).toBe(30_000 + LOAD_SETTLE_STALL_MS);
  });

  it('does not take a bouncing count for progress', () => {
    // A neighbour walking in and out of range in a busy hub.
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 16, left(5));
    let n = 0;
    expect(endOf(run, 9_000, () => 5 + (n++ % 2))).toBe(9_000 + LOAD_SETTLE_STALL_MS);
  });

  it('gives a new ring of shaders its own time, and no more once they are done', () => {
    expect(LOAD_SETTLE_NEW_BATCH).toBe(8);
    const run = createLoadSettleRun(0, 10_000, 60_000);
    let t = 9_000;
    for (; t <= 20_000; t += 500) expect(stepLoadSettle(run, t, left(3))).toBeNull();
    for (let work = 40; work > 0; work--, t += 500) {
      expect(stepLoadSettle(run, t, left(work))).toBeNull();
    }
    // The shaders are done at `t`; only far ground is left, still ticking down.
    expect(endOf(run, t, () => 0)).toBe(t + LOAD_SETTLE_STALL_MS);
  });

  it('takes every finished arrival shader for progress, however small its batch', () => {
    // Rings of 6 back to back after a moment without any: too small for a new batch
    // and never below the low, so a healthy login lifted 15 s after its last debt unit.
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 8_000, { ...left(1), arrivalWork: 1 });
    stepLoadSettle(run, 9_000, { ...left(0), arrivalWork: 0 });
    let work = 6;
    for (let t = 9_500; t < 50_000; t += 1_000) {
      expect(stepLoadSettle(run, t, { ...left(work), arrivalWork: work }), `at ${t}`).toBeNull();
      work = work > 1 ? work - 1 : 6;
    }
  });

  it('never measures the shader work against the landing poll', () => {
    // The landing frame has not looked at the world yet: its 1 is not a low.
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 16, left(1));
    // Seven view gates, one finished every 2.5 s, polled twice a second.
    for (let t = 500; t <= 17_000; t += 500) {
      const work = Math.max(1, 7 - Math.floor(t / 2_500));
      expect(stepLoadSettle(run, t, left(work)), `at ${t}`).toBeNull();
    }
    expect(run.extended).toBe(true);
  });

  it('waits on when the poll at the cap falls between two shader jobs', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 9_000, left(1));
    stepLoadSettle(run, 9_600, left(1));
    expect(stepLoadSettle(run, 10_000, left(0, 3))).toBeNull();
    expect(run.extended).toBe(true);
  });

  it('waits on when one long driver stall runs across the cap', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 9_000, left(1));
    stepLoadSettle(run, 9_400, left(1));
    // The thread was blocked for 3 s, and the first poll after it falls between two jobs.
    expect(stepLoadSettle(run, 12_400, left(0, 3))).toBeNull();
    expect(run.extended).toBe(true);
  });

  it('does not take a hidden tab for a stall', () => {
    expect(LOAD_SETTLE_POLL_CREDIT_MS).toBe(1_000);
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 5_000, left(50));
    expect(stepLoadSettle(run, 30_000, left(50))).toBeNull();
    expect(stepLoadSettle(run, 55_000, left(50))).toBeNull();
    // The second cap is wall time: the character is live the whole while.
    expect(stepLoadSettle(run, 60_000, left(49))).toBe('cap');
  });

  it('still lifts at the first cap when only far ground is left', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 9_000, left(0, 3));
    stepLoadSettle(run, 9_500, left(0, 2));
    expect(stepLoadSettle(run, 10_000, left(0, 2))).toBe('cap');
    expect(run.extended).toBe(false);
  });

  it('asks for shader work once: a moment without any does not end the wait', () => {
    const run = createLoadSettleRun(0, 10_000, 60_000);
    stepLoadSettle(run, 9_000, left(5));
    stepLoadSettle(run, 9_500, left(4));
    expect(stepLoadSettle(run, 10_000, left(4))).toBeNull();
    expect(stepLoadSettle(run, 11_000, left(0, 1))).toBeNull();
    expect(stepLoadSettle(run, 12_000, left(9))).toBeNull();
  });

  it('counts as arrival work every shader kind but the views, which walk past', () => {
    expect(
      WORLD_SETTLE_KINDS.filter((kind) => loadSettleArrivalWork([{ kind, remaining: 1 }]) > 0),
    ).toEqual(['reveal-keys', 'visible-prewarm', 'tail-piece', 'compile-debt']);
  });

  it('counts every shader blocker and no other kind', () => {
    const shader = WORLD_SETTLE_KINDS.filter(
      (kind) => loadSettleShaderWork([{ kind, remaining: 1 }]) > 0,
    );
    expect(shader).toEqual([
      'actionable-view',
      'live-view-gate',
      'reveal-keys',
      'visible-prewarm',
      'tail-piece',
      'compile-debt',
    ]);
    expect(
      loadSettleShaderWork([
        { kind: 'compile-debt', remaining: 2 },
        { kind: 'far-bake', remaining: 9 },
        { kind: 'reveal-keys', remaining: 5 },
        { kind: 'tail-piece', remaining: Number.NaN },
      ]),
    ).toBe(7);
  });
});

interface WaitRig {
  frames: (() => void)[];
  snapshots: { radius: number; reset: boolean }[];
  percents: number[];
  /** The status key painted with each entry of `percents`. */
  statuses: string[];
  logs: string[];
  settleCalls: boolean[];
  clock: { t: number };
  /** Run `n` frames, advancing the clock by `dtMs` before each. */
  frame(n?: number, dtMs?: number): void;
  verdict: {
    settled: boolean;
    weightedRemaining: number;
    debtSettled: number;
    bootLinks: number;
    blockers: { kind: string; remaining: number }[];
  };
  deps: WorldSettleWaitDeps;
}

function waitRig(over: Partial<WorldSettleWaitDeps> = {}): WaitRig {
  const frames: (() => void)[] = [];
  const snapshots: { radius: number; reset: boolean }[] = [];
  const percents: number[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const settleCalls: boolean[] = [];
  const clock = { t: 0 };
  const verdict = {
    settled: false,
    weightedRemaining: 10,
    debtSettled: 0,
    bootLinks: 0,
    blockers: [{ kind: 'compile-debt', remaining: 10 }],
  };
  const renderer: LoadSettleRenderer = {
    worldSettleSnapshot: (radius, reset = false) => {
      snapshots.push({ radius, reset });
      return verdict;
    },
  };
  const deps: WorldSettleWaitDeps = {
    renderer: () => renderer,
    online: false,
    tier: { constrainedMemory: false, tightMemory: false },
    setPercent: (percent, status) => {
      percents.push(percent);
      statuses.push(status);
    },
    now: () => clock.t,
    nextFrame: (callback) => frames.push(callback),
    setSettle: (active) => settleCalls.push(active),
    log: (line) => logs.push(line),
    ...over,
  };
  return {
    frames,
    snapshots,
    percents,
    statuses,
    logs,
    settleCalls,
    clock,
    verdict,
    deps,
    frame(n = 1, dtMs = 16) {
      for (let i = 0; i < n; i++) {
        const next = frames.shift();
        if (!next) return;
        clock.t += dtMs;
        next();
      }
    },
  };
}

describe('waitForWorldSettle (the wiring)', () => {
  it('passes an instance door exemption to every poll, and none for a plain teleport', () => {
    for (const nearGroundOnly of [true, undefined]) {
      const r = waitRig();
      const asked: unknown[] = [];
      const wait = createWorldSettleWait({
        ...r.deps,
        renderer: () => ({
          worldSettleSnapshot: (_radius, _reset, near) => {
            asked.push(near);
            return {
              settled: false,
              weightedRemaining: 1,
              debtSettled: 0,
              bootLinks: 0,
              blockers: [],
            };
          },
        }),
      });
      void wait('teleport', nearGroundOnly);
      r.frame();
      r.frame();
      expect(asked).toEqual([nearGroundOnly === true, nearGroundOnly === true]);
    }
  });

  it('settles early: polls once per frame, from the next frame, and lifts on the verdict', async () => {
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    // Nothing is read synchronously: the wait starts before a frame has run.
    expect(r.snapshots).toEqual([]);
    expect(r.frames).toHaveLength(1);
    r.frame();
    // The first poll resets the probe's run (a new load or teleport).
    expect(r.snapshots).toEqual([{ radius: LOAD_SETTLE_RADIUS_YD, reset: true }]);
    r.verdict.settled = true;
    r.verdict.weightedRemaining = 0;
    // The blockers are left set on purpose: a settled lift names none, even
    // when the probe's scratch still carries an earlier poll's list.
    r.frame();
    const outcome = await wait;
    expect(r.snapshots[1]).toEqual({ radius: LOAD_SETTLE_RADIUS_YD, reset: false });
    expect(outcome).toMatchObject({ arrival: 'login', end: 'settled', polls: 2, waitedMs: 32 });
    expect(outcome.blockersAtLift).toBe('');
    // The settle arm is raised once and dropped once, on a settled end too.
    expect(r.settleCalls).toEqual([true, false]);
    // The bar ends full.
    expect(r.percents.at(-1)).toBe(LOGIN_SETTLE_BAND.to);
    expect(r.frames).toHaveLength(0);
  });

  it('hits the cap on a world that never settles, and names what it cut short', async () => {
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'teleport' });
    r.frame(1000, 100);
    const outcome = await wait;
    expect(outcome.end).toBe('cap');
    expect(outcome.capMs).toBe(WORLD_SETTLE_CAP_MS);
    expect(outcome.waitedMs).toBe(WORLD_SETTLE_CAP_MS);
    expect(outcome.blockersAtLift).toBe('compile-debt:10');
    expect(r.logs.at(-1)).toContain('[load-settle] teleport cap');
    expect(r.logs.at(-1)).toContain('blockers=compile-debt:10');
    // The teleport band: 96 to 100.
    expect(Math.min(...r.percents)).toBeGreaterThanOrEqual(TELEPORT_SETTLE_BAND.from);
    expect(r.percents.at(-1)).toBe(TELEPORT_SETTLE_BAND.to);
  });

  it('a login waits on for shaders, a teleport and a constrained device do not', async () => {
    const outcomeOf = async (
      arrival: 'login' | 'teleport',
      tier = { constrainedMemory: false, tightMemory: false },
    ) => {
      const r = waitRig({ tier });
      r.verdict.weightedRemaining = r.verdict.blockers[0].remaining = 1000;
      const wait = waitForWorldSettle({ ...r.deps, arrival });
      for (let i = 0; i < 700; i++) {
        r.verdict.weightedRemaining = --r.verdict.blockers[0].remaining;
        r.frame(1, 100);
      }
      return wait;
    };
    const login = await outcomeOf('login');
    expect(login).toMatchObject({
      end: 'cap',
      waitedMs: WORLD_SETTLE_SHADER_CAP_MS,
      capMs: WORLD_SETTLE_SHADER_CAP_MS,
    });
    expect((await outcomeOf('teleport')).waitedMs).toBe(WORLD_SETTLE_CAP_MS);
    const phone = await outcomeOf('login', { constrainedMemory: true, tightMemory: false });
    expect(phone.waitedMs).toBe(WORLD_SETTLE_CAP_CONSTRAINED_MS);
  });

  it('a login whose debt runs one unit at a time is not lifted as stuck', async () => {
    const r = waitRig();
    r.verdict.weightedRemaining = r.verdict.blockers[0].remaining = 1;
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    for (let i = 0; i < 700; i++) {
      if (i % 50 === 0) r.verdict.debtSettled++;
      r.frame(1, 100);
    }
    expect((await wait).waitedMs).toBe(WORLD_SETTLE_SHADER_CAP_MS);
  });

  it('repaints the bar only when its rounded percent moves', async () => {
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    // A world whose remaining work never changes: the bar holds, so every
    // poll after the first writes nothing.
    r.frame(50, 16);
    expect(r.percents).toEqual([LOGIN_SETTLE_BAND.from]);
    r.verdict.weightedRemaining = 5;
    r.frame();
    expect(r.percents.at(-1)).toBe(loadSettleBandPercent(92, 100, 0.5));
    r.verdict.settled = true;
    r.verdict.weightedRemaining = 0;
    r.verdict.blockers = [];
    r.frame();
    await wait;
    expect(r.percents.at(-1)).toBe(100);
    expect(new Set(r.percents.map(Math.round)).size).toBe(r.percents.length);
  });

  it('gives a constrained device the longer cap (static profile, never the governor)', async () => {
    for (const tier of [
      { constrainedMemory: true, tightMemory: false },
      { constrainedMemory: false, tightMemory: true },
    ]) {
      const r = waitRig({ tier });
      const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
      r.frame(1000, 100);
      const outcome = await wait;
      expect(outcome.capMs).toBe(WORLD_SETTLE_CAP_CONSTRAINED_MS);
      expect(outcome.waitedMs).toBe(WORLD_SETTLE_CAP_CONSTRAINED_MS);
    }
  });

  it('takes the same policy online and offline (the WoW model)', async () => {
    const runs = [];
    for (const online of [false, true]) {
      const r = waitRig({ online });
      const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
      r.frame(3, 16);
      r.verdict.settled = true;
      r.verdict.weightedRemaining = 0;
      r.frame();
      const outcome = await wait;
      runs.push({ end: outcome.end, waitedMs: outcome.waitedMs, capMs: outcome.capMs });
      expect(r.logs.at(-1)).toContain(`online=${online}`);
    }
    // Same end, same time, same cap: online no longer waits 0.
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[1].waitedMs).toBeGreaterThan(0);
  });

  it('raises the settle admission arm for exactly the wait', async () => {
    // The real arm, not a fake: the debt drains behind the arrival only while
    // a settle curtain is up (gpu_prep_admission.ts), under the callers' cover.
    const r = waitRig({ setSettle: undefined });
    setArrivalCover(true);
    expect(arrivalSettleActive()).toBe(false);
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    expect(arrivalSettleActive()).toBe(true);
    r.frame(1000, 100);
    await wait;
    expect(arrivalSettleActive()).toBe(false);
    setArrivalCover(false);
  });

  it('fails open on a probe that throws: the curtain lifts at once, not at the cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = waitRig({
      renderer: () => ({
        worldSettleSnapshot: () => {
          throw new Error('probe exploded');
        },
      }),
    });
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    r.frame();
    const outcome = await wait;
    expect(outcome.end).toBe('probe-error');
    expect(outcome.waitedMs).toBe(16);
    expect(r.settleCalls).toEqual([true, false]);
    const events = gpuPrepEventsSnapshot().events.filter((e) => e.kind === 'arrival');
    expect(events.at(-1)).toMatchObject({ key: ENTRY_WAIT_EVENT_KEY, detail: 'probe-error' });
    expect(warn).toHaveBeenCalledWith(
      'World settle probe failed; lifting the curtain',
      expect.any(Error),
    );
  });

  it('lifts when the frame source cannot be armed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = waitRig({
      nextFrame: () => {
        throw new Error('no frames');
      },
    });
    const outcome = await waitForWorldSettle({ ...r.deps, arrival: 'login' });
    expect(outcome.end).toBe('probe-error');
    expect(r.settleCalls).toEqual([true, false]);
  });

  it('copies the verdict it reads: a reused scratch cannot change the answer after the poll', async () => {
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'teleport' });
    r.frame();
    // The probe reuses its verdict object between calls; rewriting it after a
    // poll must not leak into that poll's reading.
    r.verdict.settled = true;
    r.verdict.weightedRemaining = 0;
    expect(r.snapshots).toHaveLength(1);
    r.verdict.settled = false;
    r.verdict.weightedRemaining = 10;
    r.frame(1000, 100);
    expect((await wait).end).toBe('cap');
  });

  it('reads the renderer afresh on every poll (a graphics rebuild swaps it)', async () => {
    let calls = 0;
    const live = {
      worldSettleSnapshot: () => {
        calls++;
        return {
          settled: calls >= 2,
          weightedRemaining: calls >= 2 ? 0 : 5,
          debtSettled: 0,
          bootLinks: 0,
          blockers: [],
        };
      },
    };
    let current: LoadSettleRenderer = {
      worldSettleSnapshot: () => ({
        settled: false,
        weightedRemaining: 9,
        debtSettled: 0,
        bootLinks: 0,
        blockers: [],
      }),
    };
    const r = waitRig({ renderer: () => current });
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    r.frame();
    current = live;
    r.frame(2);
    expect((await wait).end).toBe('settled');
  });

  it('records the wait under the entry-wait keys the perf beacon summarizes', async () => {
    expect(loadSettleEventKey('login', false)).toBe(ENTRY_WAIT_EVENT_KEY);
    expect(loadSettleEventKey('login', true)).toBe(ENTRY_WAIT_ESTABLISHING_EVENT_KEY);
    expect(loadSettleEventKey('teleport', false)).toBe('entry-wait:teleport');
    expect(loadSettleEventKey('teleport', true)).toBe('entry-wait:teleport');
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'teleport' });
    r.frame(1000, 100);
    await wait;
    const events = gpuPrepEventsSnapshot().events.filter((e) => e.kind === 'arrival');
    expect(events.at(-1)).toMatchObject({
      key: 'entry-wait:teleport',
      ageMs: WORLD_SETTLE_CAP_MS,
      units: WORLD_SETTLE_CAP_MS,
      // The end reason rides the event, so the beacon reads a capped curtain
      // apart from a settled one (perf_entry_reveal_core.ts `end`).
      detail: 'cap',
    });
  });

  it('keeps the establishing shot: a first-spawn login records under its own key', async () => {
    // The first-spawn cinematic opens on a wide view of the village; the entry
    // cover arms the flag (every reveal consult imminent) and the settle wait
    // covers what that shot sees, bounded by the same cap.
    setArrivalCover(true);
    setArrivalEstablishingShot(true);
    const r = waitRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    r.frame();
    r.verdict.settled = true;
    r.verdict.weightedRemaining = 0;
    r.frame();
    const outcome = await wait;
    expect(outcome.end).toBe('settled');
    const events = gpuPrepEventsSnapshot().events.filter((e) => e.kind === 'arrival');
    expect(events.at(-1)?.key).toBe(ENTRY_WAIT_ESTABLISHING_EVENT_KEY);
    expect(events.at(-1)?.detail).toBe('settled');
  });

  it('keeps a bounded record of the outcomes for the bench (window.__wocLoadSettle)', async () => {
    for (let i = 0; i < LOAD_SETTLE_OUTCOME_LIMIT + 3; i++) {
      const r = waitRig();
      const wait = waitForWorldSettle({ ...r.deps, arrival: i === 0 ? 'login' : 'teleport' });
      r.frame(1000, 100);
      await wait;
    }
    const record = loadSettleOutcomes();
    expect(record).toHaveLength(LOAD_SETTLE_OUTCOME_LIMIT);
    // Oldest dropped first: the login fell out, the latest teleports stay.
    expect(record.every((o) => o.arrival === 'teleport')).toBe(true);
    expect(record.at(-1)).toMatchObject({ end: 'cap', blockersAtLift: 'compile-debt:10' });
    expect((globalThis as { __wocLoadSettle?: unknown }).__wocLoadSettle).toBe(record);
  });

  it('a hidden tab keeps the curtain up: no frame, no poll, no lift', async () => {
    const r = waitRig();
    let lifted = false;
    void waitForWorldSettle({ ...r.deps, arrival: 'teleport' }).then(() => {
      lifted = true;
    });
    // Time passes far beyond the cap with no animation frame.
    r.clock.t = WORLD_SETTLE_CAP_MS * 5;
    await Promise.resolve();
    expect(lifted).toBe(false);
    // The first frame after the tab returns, past the cap, lifts it.
    r.frame(1, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(lifted).toBe(true);
  });
});

describe('waitForWorldSettle: boot shaders still linking', () => {
  it('hold a login that has no other shader work, and end the wait once they stand still', async () => {
    const r = waitRig();
    // Handed to the driver before the curtain wait and not queued: no blocker names them.
    r.verdict.blockers = [{ kind: 'horizon', remaining: 3 }];
    r.verdict.bootLinks = 4;
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    r.frame(120, 100);
    expect(r.statuses.at(-1)).toBe('loading.preparingGraphics');
    r.verdict.bootLinks = 3;
    r.frame(400, 100);
    // The link that landed at the 12.1 s poll was the last sign of life.
    expect(await wait).toMatchObject({ end: 'cap', waitedMs: 12_100 + LOAD_SETTLE_STALL_MS });
  });
});

describe('waitForWorldSettle: the status line of the longer wait', () => {
  const ENTERING = 'loading.enteringWorld';
  const PREPARING = 'loading.preparingGraphics';
  // One shader fewer per frame out of many: the rounded percent stands still, so
  // only the change of status can cause the repaint at the cap.
  const slowRig = () => {
    const r = waitRig();
    r.verdict.weightedRemaining = r.verdict.blockers[0].remaining = 100_000;
    const step = (n: number): void => {
      for (let i = 0; i < n; i++) {
        r.verdict.weightedRemaining = --r.verdict.blockers[0].remaining;
        r.frame(1, 100);
      }
    };
    return { r, step };
  };

  it('a login says why it waits from the cap on, and enters the world at the lift', async () => {
    const { r, step } = slowRig();
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    step(WORLD_SETTLE_CAP_MS / 100 - 1);
    expect(new Set(r.statuses)).toEqual(new Set([ENTERING]));
    const before = r.statuses.length;
    step(1);
    expect(r.statuses.slice(before)).toEqual([PREPARING]);
    // Painted once: the status is a DOM write, and the wait polls every frame.
    step(20);
    expect(r.statuses).toHaveLength(before + 1);
    r.verdict.settled = true;
    r.frame(1, 100);
    expect((await wait).end).toBe('settled');
    expect(r.statuses.at(-1)).toBe(ENTERING);
    expect(r.percents.at(-1)).toBe(LOGIN_SETTLE_BAND.to);
  });

  it('a login that lifts within the cap, and a teleport, never show it', async () => {
    const { r, step } = slowRig();
    const login = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    step(20);
    r.verdict.settled = true;
    r.frame(1, 100);
    await login;
    expect(new Set(r.statuses)).toEqual(new Set([ENTERING]));

    const door = slowRig();
    const teleport = waitForWorldSettle({ ...door.r.deps, arrival: 'teleport' });
    door.step(200);
    expect((await teleport).end).toBe('cap');
    expect(new Set(door.r.statuses)).toEqual(new Set([ENTERING]));
  });

  it('the text exists, and no non-Latin locale shows it in English (M16)', async () => {
    const english = t(PREPARING);
    expect(english).toContain('Preparing graphics');
    try {
      for (const lang of ['zh_CN', 'zh_TW', 'ja_JP', 'ko_KR', 'ru_RU'] as const) {
        await ensureLocaleLoaded(lang);
        setLanguage(lang);
        expect(t(PREPARING), lang).not.toBe(english);
      }
    } finally {
      setLanguage('en');
    }
  });
});

describe('waitForWorldSettle: Phase 4 QA', () => {
  it('pins the wire tokens and bounds to literals', () => {
    expect(LOAD_SETTLE_RADIUS_YD).toBe(80);
    expect(LOAD_SETTLE_OUTCOME_LIMIT).toBe(8);
    expect(ENTRY_WAIT_EVENT_KEY).toBe('entry-wait');
    expect(ENTRY_WAIT_ESTABLISHING_EVENT_KEY).toBe('entry-wait:establishing-shot');
  });

  it('never paints a full bar while the screen is still up', async () => {
    for (const arrival of ['login', 'teleport'] as const) {
      const r = waitRig();
      r.verdict.weightedRemaining = r.verdict.blockers[0].remaining = 1000;
      const wait = waitForWorldSettle({ ...r.deps, arrival });
      r.frame();
      // Nearly done: the core holds progress at 0.99, which the bar would
      // round to 100 without the open ceiling.
      r.verdict.weightedRemaining = 1;
      r.frame(5);
      const open = [...r.percents];
      expect(open.length).toBeGreaterThan(0);
      for (const percent of open) expect(Math.round(percent)).toBeLessThan(100);
      expect(Math.max(...open)).toBe(99);
      r.verdict.settled = true;
      r.verdict.weightedRemaining = 0;
      r.frame();
      await wait;
      expect(r.percents.at(-1)).toBe(100);
    }
  });

  it('ends once: a frame source that registers a poll and then throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const frames: (() => void)[] = [];
    let calls = 0;
    const r = waitRig({
      nextFrame: (callback) => {
        calls++;
        frames.push(callback);
        if (calls === 2) throw new Error('frame source broke after registering');
      },
    });
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'teleport' });
    frames.shift()?.();
    const outcome = await wait;
    expect(outcome.end).toBe('probe-error');
    // The registered poll still runs later: it must not end the run again.
    frames.shift()?.();
    expect(r.settleCalls).toEqual([true, false]);
    expect(loadSettleOutcomes()).toHaveLength(1);
  });

  it('lifts even when releasing the settle arm throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = waitRig({
      setSettle: (active) => {
        if (!active) throw new Error('arm broke');
      },
    });
    const wait = waitForWorldSettle({ ...r.deps, arrival: 'login' });
    r.frame(1000, 100);
    expect((await wait).end).toBe('cap');
    expect(loadSettleOutcomes().at(-1)?.end).toBe('cap');
  });

  it('lifts even when a blocker list cannot be described', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const arrival of ['teleport', 'login'] as const) {
      const r = waitRig();
      (r.verdict as { blockers: unknown }).blockers = 7;
      const wait = waitForWorldSettle({ ...r.deps, arrival });
      r.frame(1000, 100);
      expect(await wait).toMatchObject({ end: 'cap', waitedMs: WORLD_SETTLE_CAP_MS });
    }
  });

  it('publishes the outcome record at module load, before any curtain ends', async () => {
    vi.resetModules();
    const g = globalThis as { __wocLoadSettle?: unknown };
    delete g.__wocLoadSettle;
    const fresh = await import('../src/game/load_settle');
    expect(g.__wocLoadSettle).toEqual([]);
    expect(g.__wocLoadSettle).toBe(fresh.loadSettleOutcomes());
  });
});
