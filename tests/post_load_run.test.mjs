import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isSelfLaunching, postLoadFlagsFrom, scenarioPostLoad } from '../scripts/profile.mjs';
import { Profiler } from '../scripts/profiler/harness.mjs';
import * as postLoadCollectorModule from '../scripts/profiler/post_load_collector.mjs';
import {
  applyComparability,
  buildAnchorWaitExpression,
  buildModeResult,
  buildPostLoadMetadata,
  compactLoadProfile,
  dirtyPathsFrom,
  effectiveChromiumArgs,
  errorRun,
  fadeEndAfter,
  formatPostLoadResult,
  fpsCapProof,
  governorFromUrl,
  introPlayedFrom,
  normalizePostLoadOptions,
  POST_LOAD_ANTI_THROTTLE_ARGS,
  POST_LOAD_COMPARABLE_KEYS,
  POST_LOAD_DESKTOP_POINTER_ARGS,
  POST_LOAD_DIRTY_PATHS_CAP,
  POST_LOAD_EXTRA_QUERY,
  POST_LOAD_PHONE_TOUCH_QUERY,
  pickAnchorReveal,
  postLoadUrl,
  readGitInfo,
  readLoadProfileSummary,
  readPageEnvironment,
  resolvePostLoadTargets,
  runPostLoad,
  runPostLoadOnce,
  runValidity,
  shapePageEnvironment,
  summarizeCurtain,
  summarizeResult,
  summarizeRun,
} from '../scripts/profiler/post_load_run.mjs';

const { installPostLoadCollector } = postLoadCollectorModule;

const headedProfiler = () => ({
  browserPath: '/chrome',
  userDataDir: undefined,
  headless: false,
  width: 1920,
  height: 1080,
  extraArgs: [...POST_LOAD_ANTI_THROTTLE_ARGS],
});

// A synthetic collector snapshot: frames every 10 ms for 20 s, curtain revealed at 1000 ms, the
// game object seen 350 ms later, and (optionally) a 200 ms gap that starts 1000 ms after reveal.
function fakeRaw({ gap = false, transitions, gameAtMs = 1350 } = {}) {
  const frames = [];
  for (let ts = 0; ts <= 20000; ts += 10) {
    if (gap && ts > 2000 && ts < 2200) continue;
    frames.push(ts);
  }
  return {
    startedAtMs: 5,
    nowMs: 20000,
    frames,
    framesDropped: 0,
    transitions: transitions ?? [
      { atMs: 200, event: 'cover-up' },
      { atMs: 1000, event: 'reveal' },
    ],
    longTasks: [{ startMs: 1500, durationMs: 80 }],
    samples: [],
    cadence: { intent: 0, targetIntervalMs: 0, skipped: 0 },
    gameAtMs,
  };
}

describe('post-load metadata and launch flags', () => {
  it('records the vsync-off flags, the anti-throttle flags and the uncapped URL', () => {
    const flags = effectiveChromiumArgs(headedProfiler());
    expect(flags).toContain('--disable-gpu-vsync');
    expect(flags).toContain('--disable-frame-rate-limit');
    for (const arg of POST_LOAD_ANTI_THROTTLE_ARGS) expect(flags).toContain(arg);
    const url = postLoadUrl('http://localhost:5173', 'high');
    expect(url).toBe('http://localhost:5173/?perf&gfx=high&fpscap=display&governor=0');
    const meta = buildPostLoadMetadata({
      mode: 'offline',
      repeat: 3,
      chromiumFlags: flags,
      url,
      tier: undefined,
      dpr: 1,
      viewport: { width: 1920, height: 1080 },
      browserVersion: 'Chrome/1',
      gitHead: 'abc',
      gitBranch: 'feature/x',
      profile: 'cold',
      fpsCap: fpsCapProof({ intent: 0, targetIntervalMs: 0, skipped: 0 }),
    });
    expect(meta.chromiumFlags).toContain('--disable-gpu-vsync');
    expect(meta.chromiumFlags).toContain('--disable-frame-rate-limit');
    expect(meta.url).toContain('fpscap=display');
    expect(meta).toMatchObject({
      scenario: 'post-load',
      mode: 'offline',
      repeat: 3,
      governor: 0,
      headless: false,
      vsync: 'off',
      frameRateLimit: 'off',
      cache: 'cold (fresh temp profile)',
      tier: 'auto',
      vsyncFlagsPresent: true,
      gitHead: 'abc',
      gitBranch: 'feature/x',
    });
    expect(meta.fpscap.uncapped).toBe(true);
    expect(meta.evidenceClass).toBe('no-vsync attribution, not perceptual');
    expect(POST_LOAD_EXTRA_QUERY).toBe('&fpscap=display&governor=0');
  });

  it('a headless launch lacks the vsync flags and the metadata says so', () => {
    const flags = effectiveChromiumArgs({ ...headedProfiler(), headless: true });
    expect(flags).not.toContain('--disable-gpu-vsync');
    expect(buildPostLoadMetadata({ chromiumFlags: flags }).vsyncFlagsPresent).toBe(false);
  });

  it('derives vsync and frameRateLimit from the flags: off only when BOTH are present', () => {
    const none = buildPostLoadMetadata({ chromiumFlags: [] });
    expect(none.vsync).not.toBe('off');
    expect(none.frameRateLimit).not.toBe('off');
    expect(none.vsyncFlagsPresent).toBe(false);
    for (const only of [['--disable-gpu-vsync'], ['--disable-frame-rate-limit']]) {
      const one = buildPostLoadMetadata({ chromiumFlags: only });
      expect(one.vsyncFlagsPresent).toBe(false);
      expect(one.vsync).not.toBe('off');
      expect(one.frameRateLimit).not.toBe('off');
    }
    const both = buildPostLoadMetadata({
      chromiumFlags: ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
    });
    expect(both).toMatchObject({ vsyncFlagsPresent: true, vsync: 'off', frameRateLimit: 'off' });
    expect(buildPostLoadMetadata({}).vsync).not.toBe('off');
  });

  it('prints what the flags prove: a flagless run does not print vsync off', () => {
    const text = (chromiumFlags) =>
      formatPostLoadResult(
        buildModeResult({
          mode: 'offline',
          metadata: buildPostLoadMetadata({ chromiumFlags }),
          runs: [fakeRun(200)],
        }),
      );
    expect(text([])).not.toContain('vsync off');
    expect(text([])).toContain('vsync on (flags absent)');
    expect(text(['--disable-gpu-vsync', '--disable-frame-rate-limit'])).toContain('vsync off');
  });

  it('derives headless from an explicit value, else from a --headless flag', () => {
    expect(buildPostLoadMetadata({ chromiumFlags: [] }).headless).toBe(false);
    expect(buildPostLoadMetadata({ chromiumFlags: ['--headless=new'] }).headless).toBe(true);
    expect(buildPostLoadMetadata({ chromiumFlags: [], headless: true }).headless).toBe(true);
    expect(buildPostLoadMetadata({ chromiumFlags: ['--headless'], headless: false }).headless).toBe(
      false,
    );
  });

  it('records dirty, buildKind and gpu, and leaves them null when unknown', () => {
    expect(
      buildPostLoadMetadata({ dirty: true, buildKind: 'vite-dev', gpu: 'NVIDIA X' }),
    ).toMatchObject({ dirty: true, buildKind: 'vite-dev', gpu: 'NVIDIA X' });
    expect(buildPostLoadMetadata({})).toMatchObject({ dirty: null, buildKind: null, gpu: null });
  });

  it('shapes the page environment: vite dev client means vite-dev, otherwise bundle', () => {
    expect(
      shapePageEnvironment({ scriptSrcs: ['/@vite/client', '/src/boot.ts'], gpu: 'ANGLE (X)' }),
    ).toEqual({ buildKind: 'vite-dev', gpu: 'ANGLE (X)', entryScript: null, entryHash: null });
    expect(shapePageEnvironment({ scriptSrcs: ['/assets/index-abc.js'], gpu: null })).toEqual({
      buildKind: 'bundle',
      gpu: null,
      entryScript: 'index-abc.js',
      entryHash: 'abc',
    });
    // the production build emits a main-<hash>.js entry
    expect(
      shapePageEnvironment({ scriptSrcs: ['/assets/main-CPMhIXID.js?v=1'], gpu: null }),
    ).toMatchObject({
      buildKind: 'bundle',
      entryScript: 'main-CPMhIXID.js',
      entryHash: 'CPMhIXID',
    });
    expect(
      shapePageEnvironment({ scriptSrcs: ['/assets/domain-abc.js'], gpu: null }).entryScript,
    ).toBeNull();
    expect(shapePageEnvironment({ scriptSrcs: [], gpu: '' })).toEqual({
      buildKind: 'bundle',
      gpu: null,
      entryScript: null,
      entryHash: null,
    });
    expect(shapePageEnvironment(null)).toEqual({
      buildKind: null,
      gpu: null,
      entryScript: null,
      entryHash: null,
    });
  });

  it('prints the evidence class and flags a vite-dev run as smoke only', () => {
    const text = (extra) =>
      formatPostLoadResult(
        buildModeResult({
          mode: 'offline',
          metadata: buildPostLoadMetadata({
            chromiumFlags: [],
            gitHead: 'abcdef0123456789',
            dirty: true,
            ...extra,
          }),
          runs: [fakeRun(200)],
        }),
      );
    const dev = text({ buildKind: 'vite-dev', gpu: 'NVIDIA X' });
    expect(dev).toContain('evidence no-vsync attribution, not perceptual');
    expect(dev).toContain('build vite-dev (smoke only)');
    expect(dev).toContain('gpu NVIDIA X');
    expect(dev).toContain('git abcdef0123 (dirty)');
    const bundle = text({ buildKind: 'bundle' });
    expect(bundle).toContain('build bundle');
    expect(bundle).not.toContain('smoke only');
  });

  it('effectiveChromiumArgs equals the args a real Profiler hands to the browser launcher', async () => {
    let launched = null;
    const p = new Profiler({
      browserPath: '/chrome',
      extraArgs: [...POST_LOAD_ANTI_THROTTLE_ARGS],
      launchBrowser: async (options) => {
        launched = options;
        return { newPage: async () => ({ setViewport: async () => {}, on: () => {} }) };
      },
    });
    await p.launch();
    expect(launched.args).toEqual(effectiveChromiumArgs(p));
    expect(launched.headless).toBe(false);
  });

  it('reads git HEAD, branch and dirty, and tolerates a missing git', () => {
    const execWith = (porcelain) =>
      vi.fn((_cmd, gitArgs) => {
        if (gitArgs[0] === 'status') return porcelain;
        return gitArgs.includes('HEAD') && gitArgs.length === 2 ? 'deadbeef\n' : 'feature/x\n';
      });
    expect(readGitInfo(execWith(' M src/a.ts\n'))).toEqual({
      gitHead: 'deadbeef',
      gitBranch: 'feature/x',
      dirty: true,
      dirtyPaths: ['src/a.ts'],
      dirtyPathCount: 1,
    });
    expect(readGitInfo(execWith('')).dirty).toBe(false);
    expect(
      readGitInfo(() => {
        throw new Error('no git');
      }),
    ).toEqual({
      gitHead: null,
      gitBranch: null,
      dirty: null,
      dirtyPaths: null,
      dirtyPathCount: null,
    });
  });

  it('a failing git status leaves dirty null while head and branch still read', () => {
    const exec = (_cmd, gitArgs) => {
      if (gitArgs[0] === 'status') throw new Error('status failed');
      return 'abc\n';
    };
    expect(readGitInfo(exec)).toEqual({
      gitHead: 'abc',
      gitBranch: 'abc',
      dirty: null,
      dirtyPaths: null,
      dirtyPathCount: null,
    });
  });
});

describe('git dirty check excludes the capture out dir', () => {
  const repo = path.resolve('/woc-repo');
  const outDir = path.join(repo, 'docs', 'perf', 'post-load');
  const execWith = (porcelain, seen = []) =>
    vi.fn((_cmd, gitArgs) => {
      if (gitArgs[0] === 'status') {
        seen.push(gitArgs);
        return porcelain;
      }
      return 'abc\n';
    });

  it('out-dir files alone are not dirty', () => {
    const seen = [];
    const porcelain = [
      '?? docs/perf/post-load/online-login-high.json',
      ' M docs/perf/post-load/summary.json',
      '',
    ].join('\n');
    const info = readGitInfo(execWith(porcelain, seen), repo, { ignoreDirs: [outDir] });
    expect(info).toMatchObject({ dirty: false, dirtyPaths: [], dirtyPathCount: 0 });
    // untracked files are listed one by one, so a collapsed parent dir cannot hide a file
    expect(seen[0]).toEqual(['status', '--porcelain', '--untracked-files=all']);
    // the same listing without the exclusion IS dirty, with both paths listed
    expect(readGitInfo(execWith(porcelain), repo)).toMatchObject({
      dirty: true,
      dirtyPaths: [
        'docs/perf/post-load/online-login-high.json',
        'docs/perf/post-load/summary.json',
      ],
    });
  });

  it('another file is dirty and listed by its path; a sibling with the out-dir prefix is not under it', () => {
    const porcelain = [
      '?? docs/perf/post-load/a.json',
      ' M scripts/profiler/arrival_probe.mjs',
      '?? docs/perf/post-load-old/b.json',
      'R  old/name.mjs -> new/name.mjs',
      '?? "docs/with space.md"',
    ].join('\n');
    const info = readGitInfo(execWith(porcelain), repo, { ignoreDirs: [outDir] });
    expect(info.dirty).toBe(true);
    expect(info.dirtyPaths).toEqual([
      'scripts/profiler/arrival_probe.mjs',
      'docs/perf/post-load-old/b.json',
      'old/name.mjs',
      'new/name.mjs',
      'docs/with space.md',
    ]);
    expect(info.dirtyPathCount).toBe(5);
  });

  it('caps the recorded paths and counts them all', () => {
    const porcelain = Array.from({ length: 60 }, (_, i) => `?? f${i}.txt`).join('\n');
    const info = readGitInfo(execWith(porcelain), repo, { ignoreDirs: [outDir] });
    expect(info.dirtyPaths).toHaveLength(POST_LOAD_DIRTY_PATHS_CAP);
    expect(POST_LOAD_DIRTY_PATHS_CAP).toBe(50);
    expect(info.dirtyPaths[0]).toBe('f0.txt');
    expect(info.dirtyPathCount).toBe(60);
  });

  it('dirtyPathsFrom: a collapsed untracked out dir is the out dir itself', () => {
    expect(dirtyPathsFrom('?? docs/perf/post-load/\n', ['docs/perf/post-load'])).toEqual([]);
    expect(dirtyPathsFrom('?? docs/perf/\n', ['docs/perf/post-load'])).toEqual(['docs/perf']);
  });

  it('runPostLoad passes the out dir to the git read and records dirtyPaths in the metadata', async () => {
    const gitInfo = vi.fn(() => ({
      gitHead: 'abc',
      gitBranch: 'b',
      dirty: true,
      dirtyPaths: ['src/x.ts'],
      dirtyPathCount: 1,
    }));
    const { results } = await runPostLoad({
      mode: 'offline',
      repeat: 1,
      warmup: 0,
      profile: 'cold',
      outDir: 'docs/perf/post-load',
      gitInfo,
      runOnce: async () => ({ noReveal: true, metrics: null, busy: [], curtain: null }),
      log: () => {},
    });
    expect(gitInfo).toHaveBeenCalledWith({ ignoreDirs: ['docs/perf/post-load'] });
    expect(results[0].metadata).toMatchObject({
      dirty: true,
      dirtyPaths: ['src/x.ts'],
      dirtyPathCount: 1,
    });
    // no out dir: nothing is excluded
    await runPostLoad({
      mode: 'offline',
      repeat: 1,
      warmup: 0,
      profile: 'cold',
      gitInfo,
      runOnce: async () => ({ noReveal: true, metrics: null, busy: [], curtain: null }),
      log: () => {},
    });
    expect(gitInfo).toHaveBeenLastCalledWith({ ignoreDirs: [] });
  });
});

describe('post-load loopback guard', () => {
  it('refuses a remote server or game URL in online mode, naming the offender', () => {
    expect(() =>
      resolvePostLoadTargets({
        mode: 'online',
        gameUrl: 'http://localhost:5173',
        server: 'https://realm.example.com',
      }),
    ).toThrow(
      /post-load online mode refused: refusing non-loopback SERVER_URL host "realm.example.com"/,
    );
    expect(() =>
      resolvePostLoadTargets({
        mode: 'online',
        gameUrl: 'https://play.example.com',
        server: 'http://127.0.0.1:8787',
      }),
    ).toThrow(/non-loopback GAME_URL host "play.example.com"/);
  });

  it('accepts loopback targets online and takes the Profiler defaults from env', () => {
    expect(
      resolvePostLoadTargets({
        mode: 'online',
        env: { GAME_URL: 'http://127.0.0.1:5199', SERVER_URL: 'http://[::1]:8799' },
      }),
    ).toEqual({ gameUrl: 'http://127.0.0.1:5199', server: 'http://[::1]:8799' });
    expect(resolvePostLoadTargets({ mode: 'offline', env: {} })).toEqual({
      gameUrl: 'http://localhost:5173',
      server: 'http://localhost:8787',
    });
  });

  it('does not touch a server offline, so a remote SERVER_URL is not refused there', () => {
    expect(() =>
      resolvePostLoadTargets({ mode: 'offline', server: 'https://realm.example.com' }),
    ).not.toThrow();
  });

  it('runPostLoad fails closed before launching anything when the online server is remote', async () => {
    const runOnce = vi.fn();
    await expect(
      runPostLoad({ mode: 'online', server: 'https://realm.example.com', runOnce, log: () => {} }),
    ).rejects.toThrow(/non-loopback SERVER_URL/);
    expect(runOnce).not.toHaveBeenCalled();
  });
});

describe('anchor reveal', () => {
  it('picks the last reveal at or before the game object, ignoring later re-raises', () => {
    const transitions = [
      { atMs: 100, event: 'reveal' }, // boot splash
      { atMs: 4000, event: 'cover-up' },
      { atMs: 4500, event: 'reveal' }, // world load
      { atMs: 9000, event: 'reveal' }, // teleport re-raise
    ];
    expect(pickAnchorReveal(transitions, 4850)).toBe(4500);
  });

  it('falls back to the first reveal when all reveals came after the game, null without a game', () => {
    const transitions = [
      { atMs: 500, event: 'reveal' },
      { atMs: 900, event: 'reveal' },
    ];
    expect(pickAnchorReveal(transitions, 100)).toBe(500);
    expect(pickAnchorReveal(transitions, null)).toBeNull();
    expect(pickAnchorReveal([{ atMs: 5, event: 'cover-up' }], 100)).toBeNull();
  });

  it('a reveal at exactly gameAtMs is the anchor (at or before, not strictly before)', () => {
    const transitions = [
      { atMs: 500, event: 'reveal' },
      { atMs: 900, event: 'reveal' },
    ];
    expect(pickAnchorReveal(transitions, 900)).toBe(900);
    expect(pickAnchorReveal(transitions, 899)).toBe(500);
  });

  it('the page-side wait expression is true only once the anchor reveal is old enough', () => {
    const evaluate = (snapshot, nowMs, needMs) =>
      new Function('window', 'performance', `return ${buildAnchorWaitExpression(needMs)};`)(
        { __wocPostLoad: snapshot ? { anchorState: () => snapshot } : undefined },
        { now: () => nowMs },
      );
    const snap = { transitions: [{ atMs: 1000, event: 'reveal' }], gameAtMs: 1350 };
    expect(evaluate(snap, 14000, 13000)).toBe(true);
    expect(evaluate(snap, 13999, 13000)).toBe(false);
    expect(evaluate({ ...snap, gameAtMs: null }, 99999, 13000)).toBe(false);
    expect(evaluate(undefined, 99999, 13000)).toBe(false);
  });
});

describe('curtain summary', () => {
  it('measures curtain-up from the preceding cover-up and offsets every reveal from the anchor', () => {
    const transitions = [
      { atMs: 200, event: 'cover-up' },
      { atMs: 1000, event: 'reveal' },
      { atMs: 5000, event: 'cover-up' },
      { atMs: 5600, event: 'reveal' },
    ];
    expect(summarizeCurtain(transitions, 1000, 5)).toEqual({
      coverUps: [200, 5000],
      reveals: [
        { atMs: 1000, offsetMs: 0 },
        { atMs: 5600, offsetMs: 4600 },
      ],
      curtainUpMs: 800,
      curtainUpFromDocStart: false,
      laterCoverUps: 1,
    });
  });

  it('curtainUpMs uses the LAST cover-up before the anchor, and a cover-up at the anchor is 0', () => {
    const transitions = [
      { atMs: 200, event: 'cover-up' },
      { atMs: 700, event: 'cover-up' },
      { atMs: 1000, event: 'reveal' },
    ];
    expect(summarizeCurtain(transitions, 1000, 5).curtainUpMs).toBe(300);
    const atAnchor = [
      ...transitions.slice(0, 2),
      { atMs: 1000, event: 'cover-up' },
      transitions[2],
    ];
    const summary = summarizeCurtain(atAnchor, 1000, 5);
    expect(summary.curtainUpMs).toBe(0);
    expect(summary.curtainUpFromDocStart).toBe(false);
    expect(summary.laterCoverUps).toBe(0); // at the anchor is not LATER
  });

  it('counts cover-ups after the anchor only inside the window', () => {
    const transitions = [
      { atMs: 100, event: 'cover-up' },
      { atMs: 1000, event: 'reveal' },
      { atMs: 4000, event: 'cover-up' },
      { atMs: 14000, event: 'cover-up' },
      { atMs: 14001, event: 'cover-up' },
      { atMs: 30000, event: 'cover-up' },
    ];
    expect(summarizeCurtain(transitions, 1000, 5, 13000).laterCoverUps).toBe(2);
    expect(summarizeCurtain(transitions, 1000, 5, 12999).laterCoverUps).toBe(1);
    expect(summarizeCurtain(transitions, 1000, 5).laterCoverUps).toBe(4);
  });

  it('uses document start as the lower bound when no cover-up was observed', () => {
    const summary = summarizeCurtain([{ atMs: 1000, event: 'reveal' }], 1000, 5);
    expect(summary).toMatchObject({ coverUps: [], curtainUpMs: 995, curtainUpFromDocStart: true });
  });

  it('has no curtain-up time without an anchor', () => {
    expect(summarizeCurtain([], null, 5)).toEqual({
      coverUps: [],
      reveals: [],
      curtainUpMs: null,
      curtainUpFromDocStart: false,
      laterCoverUps: 0,
    });
  });
});

describe('fps cap proof', () => {
  it('needs intent 0, target 0 and zero skipped frames', () => {
    const ok = { intent: 0, targetIntervalMs: 0, skipped: 0 };
    expect(fpsCapProof(ok).uncapped).toBe(true);
    expect(fpsCapProof({ ...ok, intent: 60 }).uncapped).toBe(false);
    expect(fpsCapProof({ ...ok, targetIntervalMs: 16.7 }).uncapped).toBe(false);
    expect(fpsCapProof({ ...ok, skipped: 3 }).uncapped).toBe(false);
    expect(fpsCapProof(null).uncapped).toBeNull(); // unknown, not proven capped
    expect(fpsCapProof({ ...ok, auto: true }).uncapped).toBe(false);
    expect(fpsCapProof({ ...ok, auto: false }).uncapped).toBe(true);
    expect(fpsCapProof(ok).snapshot).toEqual(ok);
  });
});

describe('summarizeRun', () => {
  it('turns a snapshot into metrics anchored at the world-load reveal', () => {
    const run = summarizeRun(fakeRaw({ gap: true }));
    expect(run.noReveal).toBe(false);
    expect(run.anchor).toEqual({ revealAtMs: 1000, gameAtMs: 1350, gameOffsetMs: 350 });
    // 10 ms frames, one 200 ms gap ending 1200 ms after the reveal.
    expect(run.metrics.over50).toBe(1);
    expect(run.metrics.over100).toBe(1);
    expect(run.metrics.maxFrameMs).toBe(200);
    expect(run.metrics.timeToSettleMs).toBe(1200);
    expect(run.metrics.longTaskCount).toBe(1);
    expect(run.busy).toHaveLength(3);
    expect(run.curtain.curtainUpMs).toBe(800);
    expect(run.fpsCap.uncapped).toBe(true);
    expect(run.counts).toMatchObject({ longTasks: 1, framesDropped: 0, transitions: 2 });
  });

  it('flags noReveal instead of throwing when the curtain never lifted or no game appeared', () => {
    for (const raw of [
      fakeRaw({ transitions: [] }),
      fakeRaw({ transitions: [{ atMs: 200, event: 'cover-up' }] }),
      fakeRaw({ gameAtMs: null }),
    ]) {
      const run = summarizeRun(raw);
      expect(run.noReveal).toBe(true);
      expect(run.metrics).toBeNull();
      expect(run.busy).toEqual([]);
      expect(run.anchor).toBeNull();
    }
  });
});

const fakeRun = (settleMs, { noReveal = false } = {}) =>
  noReveal
    ? { noReveal: true, metrics: null, busy: [], curtain: { curtainUpMs: null } }
    : {
        noReveal: false,
        metrics: {
          timeToSettleMs: settleMs,
          settled: true,
          over50: settleMs / 100,
          fpsOverall: 100,
        },
        busy: [{ totalMs: settleMs }, { totalMs: 1 }, { totalMs: 2 }],
        curtain: { curtainUpMs: settleMs * 2 },
        chromiumFlags: ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
        url: 'http://localhost:5173/?perf&fpscap=display&governor=0',
        viewport: { width: 1920, height: 1080 },
        browserVersion: 'Chrome/1',
        fpsCap: { uncapped: true },
      };

describe('runPostLoad repeat plumbing', () => {
  it('runs repeat fresh runs, takes the median and labels the result by mode', async () => {
    const settles = [300, 100, 200];
    const runOnce = vi.fn(async () => fakeRun(settles.shift()));
    const { results } = await runPostLoad({
      mode: 'offline',
      repeat: 3,
      tier: 'high',
      warmup: 0,
      profile: 'cold',
      runOnce,
      gitInfo: () => ({ gitHead: 'abc', gitBranch: 'feature/x' }),
      log: () => {},
    });
    expect(runOnce).toHaveBeenCalledTimes(3);
    expect(runOnce.mock.calls[0][0]).toMatchObject({
      mode: 'offline',
      tier: 'high',
      extraQuery: '&fpscap=display&governor=0',
    });
    expect(results).toHaveLength(1);
    const [result] = results;
    expect(result.label).toBe('post-load-offline');
    expect(result.runs).toHaveLength(3);
    expect(result.median.timeToSettleMs).toBe(200);
    expect(result.summary).toMatchObject({
      runs: 3,
      noRevealRuns: 0,
      settleMs: 200,
      curtainUpMs: 400,
      busyMs: [200, 1, 2],
    });
    expect(result.metadata).toMatchObject({
      repeat: 3,
      mode: 'offline',
      gitHead: 'abc',
      gitBranch: 'feature/x',
      tier: 'high',
      browserVersion: 'Chrome/1',
    });
    expect(result.metadata.chromiumFlags).toContain('--disable-frame-rate-limit');
  });

  it('keeps a noReveal run out of the median and counts it', () => {
    const result = buildModeResult({
      mode: 'online',
      metadata: {},
      runs: [fakeRun(100), fakeRun(0, { noReveal: true }), fakeRun(300)],
    });
    expect(result.label).toBe('post-load-online');
    expect(result.median.timeToSettleMs).toBe(200);
    expect(result.summary).toMatchObject({ runs: 3, noRevealRuns: 1, settledRuns: 2 });
  });

  it('reports a null median when every run was noReveal and defaults repeat to 1', async () => {
    const runOnce = vi.fn(async () => fakeRun(0, { noReveal: true }));
    const { results } = await runPostLoad({
      runOnce,
      warmup: 0,
      profile: 'cold',
      gitInfo: () => ({}),
      log: () => {},
    });
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(results[0].median).toBeNull();
    expect(results[0].summary).toMatchObject({ noRevealRuns: 1, settleMs: null });
    expect(results[0].metadata.repeat).toBe(1);
  });

  it('coerces a nonsense repeat to a single run', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    const quiet = { warmup: 0, profile: 'cold', runOnce, gitInfo: () => ({}), log: () => {} };
    await runPostLoad({ repeat: true, ...quiet });
    await runPostLoad({ repeat: 0, ...quiet });
    expect(runOnce).toHaveBeenCalledTimes(2);
  });
});

describe('formatPostLoadResult', () => {
  it('prints settle, hitch counts, windows, curtain, busy and the vsync flags on one line', () => {
    const result = buildModeResult({
      mode: 'offline',
      metadata: buildPostLoadMetadata({
        chromiumFlags: ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
        fpsCap: { uncapped: true },
      }),
      runs: [fakeRun(200)],
    });
    const text = formatPostLoadResult(result);
    expect(text).toContain('post-load-offline');
    expect(text).toContain('settle 200ms');
    expect(text).toContain('curtain 400ms');
    expect(text).toContain('busy [200 1 2]ms');
    expect(text).toContain('vsync off frame-rate-limit off fpscap-uncapped true');
  });

  it('says unsettled for a run that never settled and tolerates a missing summary', () => {
    const unsettled = buildModeResult({
      mode: 'offline',
      metadata: {},
      runs: [fakeRun(0, { noReveal: true })],
    });
    expect(formatPostLoadResult(unsettled)).toContain('settle unsettled');
    expect(formatPostLoadResult({ label: 'post-load-x' })).toContain('post-load-x');
  });
});

describe('post-load desktop input pin', () => {
  it('pins a fine pointer with real hover in the launch flags, in exactly the blink-settings form', () => {
    expect(POST_LOAD_DESKTOP_POINTER_ARGS).toEqual([
      '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
    ]);
    const flags = effectiveChromiumArgs({
      ...headedProfiler(),
      extraArgs: [...POST_LOAD_ANTI_THROTTLE_ARGS, ...POST_LOAD_DESKTOP_POINTER_ARGS],
    });
    expect(flags).toContain(POST_LOAD_DESKTOP_POINTER_ARGS[0]);
  });

  it('mirrors PHONE_TOUCH_QUERY from the game source so the proof asks the game question', () => {
    const src = readFileSync(new URL('../src/game/mobile_controls.ts', import.meta.url), 'utf8');
    const match = src.match(/export const PHONE_TOUCH_QUERY =\s*'([^']+)'/);
    expect(match?.[1]).toBe(POST_LOAD_PHONE_TOUCH_QUERY);
  });

  it('records desktopUi true only when the game saw no phone-touch device', () => {
    const touch = { phoneTouch: true, pointerCoarse: true, hoverNone: true, maxTouchPoints: 2 };
    const desktop = {
      phoneTouch: false,
      pointerCoarse: false,
      hoverNone: false,
      maxTouchPoints: 2,
    };
    expect(buildPostLoadMetadata({ input: desktop }).desktopUi).toBe(true);
    expect(buildPostLoadMetadata({ input: touch }).desktopUi).toBe(false);
    expect(buildPostLoadMetadata({}).desktopUi).toBeNull();
    expect(buildPostLoadMetadata({ input: desktop }).input).toEqual(desktop);
  });

  it('warns when any run measured the touch UI and stays quiet otherwise', async () => {
    const withInput = (phoneTouch) => async () => ({
      ...fakeRun(100),
      input: { phoneTouch, pointerCoarse: phoneTouch, hoverNone: phoneTouch, maxTouchPoints: 2 },
    });
    const noisy = vi.fn();
    await runPostLoad({ runOnce: withInput(true), gitInfo: () => ({}), log: noisy });
    expect(noisy.mock.calls.map((c) => c[0]).some((m) => /phone-touch/.test(m))).toBe(true);
    const quiet = vi.fn();
    const { results } = await runPostLoad({
      runOnce: withInput(false),
      gitInfo: () => ({}),
      log: quiet,
    });
    expect(quiet.mock.calls.map((c) => c[0]).some((m) => /phone-touch/.test(m))).toBe(false);
    expect(results[0].metadata.desktopUi).toBe(true);
  });
});

const validRun = (settleMs, overrides = {}) => ({
  ...fakeRun(settleMs),
  counts: { framesDropped: 0 },
  input: { phoneTouch: false },
  ...overrides,
});

describe('run validity', () => {
  it('a revealed run with nothing wrong is valid, and absent fields are not failures', () => {
    expect(runValidity(validRun(100))).toEqual({ valid: true, invalidReasons: [] });
    expect(runValidity(fakeRun(100))).toEqual({ valid: true, invalidReasons: [] });
    expect(runValidity(fakeRun(0, { noReveal: true }))).toEqual({
      valid: false,
      invalidReasons: ['no-reveal'],
    });
  });

  it.each([
    ['frames-dropped', { counts: { framesDropped: 3 } }],
    ['phone-touch', { input: { phoneTouch: true } }],
    ['fps-capped', { fpsCap: { uncapped: false } }],
    ['later-cover-up', { curtain: { curtainUpMs: 1, laterCoverUps: 1 } }],
  ])('%s excludes a run from the median and is counted as invalid', (reason, overrides) => {
    const bad = validRun(1000, overrides);
    expect(runValidity(bad)).toEqual({ valid: false, invalidReasons: [reason] });
    const result = buildModeResult({
      mode: 'offline',
      metadata: {},
      runs: [validRun(100), bad, validRun(300)],
    });
    expect(result.median.timeToSettleMs).toBe(200); // 1000 would give a median of 300
    expect(result.summary).toMatchObject({ runs: 3, noRevealRuns: 0, invalidRuns: 1 });
    expect(result.summary.settleMs).toBe(200);
    expect(formatPostLoadResult(result)).toContain('(invalid 1)');
  });

  it('keeps noReveal and invalid apart, and reports a null median when no run is valid', () => {
    const result = buildModeResult({
      mode: 'offline',
      metadata: {},
      runs: [validRun(100, { counts: { framesDropped: 1 } }), fakeRun(0, { noReveal: true })],
    });
    expect(result.median).toBeNull();
    expect(result.summary).toMatchObject({
      runs: 2,
      noRevealRuns: 1,
      invalidRuns: 1,
      settleMs: null,
    });
    const text = formatPostLoadResult(result);
    expect(text).toContain('(noReveal 1)');
    expect(text).toContain('(invalid 1)');
  });

  it('summarizeRun marks dropped frames, a capped loop and a later cover-up', () => {
    expect(summarizeRun(fakeRaw())).toMatchObject({ valid: true, invalidReasons: [] });
    expect(summarizeRun({ ...fakeRaw(), framesDropped: 4 })).toMatchObject({
      valid: false,
      invalidReasons: ['frames-dropped'],
    });
    expect(
      summarizeRun({ ...fakeRaw(), cadence: { intent: 60, targetIntervalMs: 16.7, skipped: 0 } }),
    ).toMatchObject({ valid: false, invalidReasons: ['fps-capped'] });
    const withCoverUp = (atMs) =>
      summarizeRun(
        fakeRaw({
          transitions: [
            { atMs: 200, event: 'cover-up' },
            { atMs: 1000, event: 'reveal' },
            { atMs, event: 'cover-up' },
          ],
        }),
      );
    // horizon 10000 + margin 3000 after the 1000 anchor: 14000 is inside, 14001 is outside
    expect(withCoverUp(14000)).toMatchObject({
      valid: false,
      invalidReasons: ['later-cover-up'],
      curtain: { laterCoverUps: 1 },
    });
    expect(withCoverUp(14001)).toMatchObject({ valid: true, curtain: { laterCoverUps: 0 } });
  });

  it('a cover-up BEFORE the anchor does not invalidate the run', () => {
    const run = summarizeRun(fakeRaw());
    expect(run.curtain.coverUps).toEqual([200]);
    expect(run.curtain.laterCoverUps).toBe(0);
    expect(run.valid).toBe(true);
  });
});

describe('summarizeRun anchor offsets, sampler cost and busy wiring', () => {
  it('records the game offset and the sampler cost in the counts', () => {
    const run = summarizeRun({
      ...fakeRaw({ gameAtMs: 1412 }),
      samplerMs: 12.34,
      samplerCalls: 40,
    });
    expect(run.anchor.gameOffsetMs).toBe(412);
    expect(run.counts).toMatchObject({ samplerMs: 12.3, samplerCalls: 40 });
    expect(summarizeRun(fakeRaw()).counts).toMatchObject({ samplerMs: null, samplerCalls: null });
  });

  it('feeds the perf samples straddling the reveal into busy windows anchored at the reveal', () => {
    const sample = (atMs, count, avg) => ({
      atMs,
      mainMs: { sim: { count, avg }, renderer: { count, avg: 2 * avg } },
    });
    const run = summarizeRun({
      ...fakeRaw(),
      // 900 is before the reveal (only advances the baseline); 1500 is window 0-2s;
      // 3000 is window 2-5s. cum busy: 900 -> sim 100 + renderer 200; 1500 -> 200 + 400.
      samples: [sample(900, 100, 1), sample(1500, 200, 1), sample(3000, 300, 1)],
    });
    expect(run.busy[0].totalMs).toBe(300);
    expect(run.busy[0]).toMatchObject({ simMs: 100, rendererMs: 200, samples: 1 });
    expect(run.busy[1].totalMs).toBe(300);
    expect(run.busy[2].totalMs).toBe(0);
  });
});

describe('summarizeResult and formatPostLoadResult mapping', () => {
  const distinctRun = {
    noReveal: false,
    metrics: {
      timeToSettleMs: 111,
      settled: true,
      over50: 7,
      over100: 3,
      maxFrameMs: 222.5,
      p99FrameMs: 88.8,
      fpsOverall: 144,
      fps0to2: 120,
      fps2to5: 150,
      fps5to10: 170,
      longTaskCount: 9,
      revealFrameMs: 12.5,
    },
    busy: [
      { totalMs: 10, perSecondMs: 5, perFrameMs: 0.1 },
      { totalMs: 20, perSecondMs: 6.67, perFrameMs: 0.2 },
      { totalMs: 30, perSecondMs: 6, perFrameMs: 0.3 },
    ],
    curtain: { curtainUpMs: 640 },
    coverToSettledMs: 751,
    fadeEndMs: 400,
    samplerWindowsMs: [1.5, 2.5, 3.5],
    introPlayed: true,
    cacheState: 'warm',
    anchor: { gameOffsetMs: 350 },
  };

  it('maps every metric field to its own summary field', () => {
    expect(summarizeResult([distinctRun])).toEqual({
      runs: 1,
      validRuns: 1,
      noRevealRuns: 0,
      invalidRuns: 0,
      errorRuns: 0,
      settledRuns: 1,
      settleMs: 111,
      settleCensored: false,
      over50: 7,
      over100: 3,
      maxFrameMs: 222.5,
      p99FrameMs: 88.8,
      fpsOverall: 144,
      fps0to2: 120,
      fps2to5: 150,
      fps5to10: 170,
      longTasks: 9,
      revealFrameMs: 12.5,
      curtainUpMs: 640,
      coverToSettledMs: 751,
      coverToSettledCensored: false,
      fadeEndMs: 400,
      busyMs: [10, 20, 30],
      busyPerSecondMs: [5, 6.67, 6],
      busyPerFrameMs: [0.1, 0.2, 0.3],
      samplerMs: [1.5, 2.5, 3.5],
      introPlayedRuns: 1,
      cacheStates: { warm: 1 },
      gameOffsetMs: 350,
    });
  });

  it('prints each segment with its own value and labels the first busy sample honestly', () => {
    const text = formatPostLoadResult(
      buildModeResult({ mode: 'offline', metadata: {}, runs: [distinctRun] }),
    );
    expect(text).toContain('settle 111ms');
    expect(text).toContain('>50ms 7');
    expect(text).toContain('>100ms 3');
    expect(text).toContain('max 222.5ms');
    expect(text).toContain('p99 88.8ms');
    expect(text).toContain('fps 144 [0-2s 120 2-5s 150 5-10s 170]');
    expect(text).toContain('longtasks 9');
    expect(text).toContain('curtain 640ms');
    expect(text).toContain('busy [10 20 30]ms (first sample 350ms after the reveal)');
  });
});

describe('post-load metadata passthrough', () => {
  it('lands the first run input, fpscap and environment in the run metadata', async () => {
    const input = { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 };
    const runOnce = vi.fn(async () => ({
      ...fakeRun(100),
      input,
      buildKind: 'vite-dev',
      gpu: 'NVIDIA X',
      headless: false,
    }));
    const { results } = await runPostLoad({
      repeat: 2,
      runOnce,
      gitInfo: () => ({ gitHead: 'abc', gitBranch: 'b', dirty: true }),
      log: () => {},
    });
    const meta = results[0].metadata;
    expect(meta.fpscap).toEqual({ uncapped: true });
    expect(meta.input).toEqual(input);
    expect(meta.desktopUi).toBe(true);
    expect(meta).toMatchObject({
      dirty: true,
      buildKind: 'vite-dev',
      gpu: 'NVIDIA X',
      headless: false,
      evidenceClass: 'no-vsync attribution, not perceptual',
    });
  });

  it('hands runOnce the resolved game and server URLs', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    await runPostLoad({
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      runOnce,
      gitInfo: () => ({}),
      log: () => {},
    });
    expect(runOnce.mock.calls[0][0]).toMatchObject({
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
    });
  });

  it('refuses a remote SERVER_URL taken from the environment in online mode', () => {
    expect(() =>
      resolvePostLoadTargets({
        mode: 'online',
        env: { SERVER_URL: 'https://realm.example.com' },
      }),
    ).toThrow(/non-loopback SERVER_URL host "realm.example.com"/);
  });

  it('warns when only one of two runs measured the touch UI (any-run semantics)', async () => {
    const inputs = [true, false];
    const runOnce = vi.fn(async () => ({
      ...fakeRun(100),
      input: { phoneTouch: inputs.shift(), pointerCoarse: false, hoverNone: false },
    }));
    const log = vi.fn();
    await runPostLoad({ repeat: 2, warmup: 0, profile: 'cold', runOnce, gitInfo: () => ({}), log });
    expect(log.mock.calls.map((c) => c[0]).some((m) => /phone-touch/.test(m))).toBe(true);
  });
});

function makeFakeProfilerClass({
  log,
  enterError,
  waitError,
  raw,
  input,
  environment,
  loadProfile = null,
}) {
  return class FakeProfiler {
    constructor(opts) {
      log.push(['construct', opts]);
      this.opts = opts;
      this.browserPath = '/chrome';
      this.headless = opts.headless;
      this.width = 1920;
      this.height = 1080;
      this.extraArgs = opts.extraArgs;
      this.browser = { version: async () => 'Chrome/9' };
      this.page = {
        evaluateOnNewDocument: async (fn, options) => {
          log.push(['evaluateOnNewDocument', fn, options]);
        },
        waitForFunction: async (expression, options) => {
          log.push(['wait', expression, options]);
          if (waitError) throw waitError;
        },
        evaluate: async (fn, arg) => {
          if (fn === readPageEnvironment) {
            if (environment instanceof Error) throw environment;
            return environment;
          }
          if (fn === readLoadProfileSummary) return loadProfile;
          return arg === undefined ? raw : input;
        },
      };
    }

    async launch() {
      log.push(['launch']);
    }

    async enter(options) {
      log.push(['enter', options]);
      if (enterError) throw enterError;
    }

    async close() {
      log.push(['close']);
    }
  };
}

describe('runPostLoadOnce', () => {
  const desktopInput = { phoneTouch: false, pointerCoarse: false, hoverNone: false };

  it('launches, registers the collector BEFORE enter, waits, reads the page and closes', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({
      log,
      raw: fakeRaw(),
      input: desktopInput,
      environment: { scriptSrcs: ['/@vite/client'], gpu: 'ANGLE (NVIDIA X)' },
    });
    const seed = () => {};
    const seedFactory = vi.fn(() => seed);
    const run = await runPostLoadOnce({
      ProfilerClass,
      mode: 'offline',
      tier: 'high',
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      collectorOptions: { maxFrames: 5 },
      intro: 'play',
      allowDev: true,
      seedFactory,
    });
    expect(log.map((e) => e[0])).toEqual([
      'construct',
      'launch',
      'evaluateOnNewDocument',
      'evaluateOnNewDocument',
      'enter',
      'wait',
      'close',
    ]);
    // the intro seed is registered FIRST, then the collector, both before navigation
    const registered = log.filter((e) => e[0] === 'evaluateOnNewDocument');
    expect(seedFactory).toHaveBeenCalledWith({ intro: 'play' });
    expect(registered[0][1]).toBe(seed);
    expect(registered[1][1]).toBe(installPostLoadCollector);
    expect(registered[1][2]).toEqual({ maxFrames: 5 });
    const byName = (name) => log.find((e) => e[0] === name);
    expect(byName('construct')[1]).toMatchObject({
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      headless: false,
    });
    expect(byName('construct')[1].extraArgs).toEqual(
      expect.arrayContaining([...POST_LOAD_ANTI_THROTTLE_ARGS, ...POST_LOAD_DESKTOP_POINTER_ARGS]),
    );
    expect(byName('enter')[1]).toEqual({
      mode: 'offline',
      tier: 'high',
      extraQuery: POST_LOAD_EXTRA_QUERY,
      postEntry: false,
    });
    expect(byName('wait')[1]).toContain('anchorState()');
    expect(byName('wait')[2]).toMatchObject({ polling: 500 });
    expect(run).toMatchObject({
      noReveal: false,
      valid: true,
      invalidReasons: [],
      input: desktopInput,
      browserVersion: 'Chrome/9',
      buildKind: 'vite-dev',
      gpu: 'ANGLE (NVIDIA X)',
      headless: false,
      url: 'http://127.0.0.1:5199/?perf&gfx=high&fpscap=display&governor=0',
      viewport: { width: 1920, height: 1080 },
      policy: { intro: 'play', allowDev: true },
      tier: 'high',
      loadProfile: null,
    });
    expect(run.chromiumFlags).toContain('--disable-gpu-vsync');
  });

  it('recomputes validity once the input proof is known (a phone-touch run is invalid)', async () => {
    const ProfilerClass = makeFakeProfilerClass({
      log: [],
      raw: fakeRaw(),
      input: { phoneTouch: true },
      environment: { scriptSrcs: ['/assets/a.js'], gpu: null },
    });
    const run = await runPostLoadOnce({ ProfilerClass });
    expect(run).toMatchObject({
      valid: false,
      invalidReasons: ['phone-touch'],
      buildKind: 'bundle',
      gpu: null,
    });
  });

  it('keeps the run when the environment read fails', async () => {
    const ProfilerClass = makeFakeProfilerClass({
      log: [],
      raw: fakeRaw(),
      input: desktopInput,
      environment: new Error('page gone'),
    });
    const run = await runPostLoadOnce({ ProfilerClass });
    expect(run).toMatchObject({ valid: true, buildKind: null, gpu: null });
  });

  it('closes the browser when enter throws, and rethrows', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({
      log,
      enterError: new Error('enter failed'),
      raw: fakeRaw(),
      input: desktopInput,
      environment: null,
    });
    await expect(runPostLoadOnce({ ProfilerClass })).rejects.toThrow('enter failed');
    expect(log.map((e) => e[0])).toEqual([
      'construct',
      'launch',
      'evaluateOnNewDocument',
      'evaluateOnNewDocument',
      'enter',
      'close',
    ]);
  });

  it('rejects online mode against a remote server before constructing any Profiler', async () => {
    const ProfilerClass = vi.fn();
    await expect(
      runPostLoadOnce({
        ProfilerClass,
        mode: 'online',
        gameUrl: 'http://127.0.0.1:5173',
        server: 'https://realm.example.com',
      }),
    ).rejects.toThrow(/post-load online mode refused/);
    expect(ProfilerClass).not.toHaveBeenCalled();
  });
});

describe('profile.mjs post-load wiring', () => {
  it('forwards mode and --repeat to runPostLoad and returns its results', async () => {
    const run = vi.fn(async () => ({ results: ['r1'] }));
    const results = await scenarioPostLoad(null, 'online', { runPostLoad: run, repeat: 3 });
    expect(results).toEqual(['r1']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({
      mode: 'online',
      repeat: 3,
      launchOpts: { shotDir: null },
    });
  });

  it('treats post-load as self-launching and every other scenario as Profiler-driven', () => {
    expect(isSelfLaunching('post-load')).toBe(true);
    for (const name of ['fps', 'tour', 'combat', 'freeze', 'tiers', 'crowd', 'walk', 'play']) {
      expect(isSelfLaunching(name)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Phase 1 QA: protocol, guards, censoring and comparability
// ---------------------------------------------------------------------------------------

const shortMetrics = (seriesEndMs) => ({
  ...fakeRun(1000).metrics,
  horizonMs: 10000,
  seriesEndMs,
});
const unsettledRun = (overrides = {}) =>
  validRun(0, {
    metrics: { timeToSettleMs: null, settled: false, over50: 9, fpsOverall: 90 },
    coverToSettledMs: null,
    ...overrides,
  });
const quietDriver = {
  gitInfo: () => ({}),
  log: () => {},
  makeProfileDir: () => 'PROFILE',
  removeProfileDir: () => {},
};

describe('run validity reasons (one reason per row)', () => {
  it.each([
    ['error', { error: 'boom', metrics: null }],
    ['long-tasks-dropped', { counts: { framesDropped: 0, longTasksDropped: 2 } }],
    ['fps-cap-unknown', { fpsCap: fpsCapProof(null) }],
    ['short-series', { metrics: shortMetrics(12999) }],
    ['vite-dev-build', { buildKind: 'vite-dev' }],
    ['intro-mismatch', { introPlayed: true, policy: { intro: 'seen', allowDev: false } }],
    [
      'possibly-vsynced',
      { metrics: { ...fakeRun(1000).metrics, medianFrameMs: 16.67, iqrFrameMs: 0.2 } },
    ],
    ['not-comparable', { browserVersion: 'Chrome/2' }],
  ])('%s invalidates a run and keeps it out of every median (S8)', (reason, overrides) => {
    const bad = validRun(1000, overrides);
    const runs = [validRun(100), bad, validRun(300)];
    expect(applyComparability(runs)[1]).toMatchObject({ valid: false, invalidReasons: [reason] });
    const result = buildModeResult({ mode: 'offline', metadata: {}, runs });
    expect(result.median.timeToSettleMs).toBe(200); // 1000 would make it 300
    expect(result.summary).toMatchObject({
      runs: 3,
      validRuns: 2,
      noRevealRuns: 0,
      invalidRuns: 1,
      errorRuns: reason === 'error' ? 1 : 0,
      settleMs: 200,
      // the bad run's busy (1000) and curtain (2000) would move both medians
      busyMs: [200, 1, 2],
      curtainUpMs: 400,
    });
    expect(result.runs[1].invalidReasons).toEqual([reason]);
  });

  it('fps-capped is a proven pace, fps-cap-unknown is a missing snapshot', () => {
    expect(runValidity(validRun(1, { fpsCap: fpsCapProof(null) })).invalidReasons).toEqual([
      'fps-cap-unknown',
    ]);
    expect(
      runValidity(validRun(1, { fpsCap: fpsCapProof({ intent: 60, targetIntervalMs: 16.7 }) }))
        .invalidReasons,
    ).toEqual(['fps-capped']);
    expect(runValidity(validRun(1, { fpsCap: undefined })).valid).toBe(true); // not carried
  });

  it('short-series: exactly horizon + quiet is long enough, one ms less is not', () => {
    expect(runValidity(validRun(1, { metrics: shortMetrics(13000) })).valid).toBe(true);
    expect(runValidity(validRun(1, { metrics: shortMetrics(12999) })).invalidReasons).toEqual([
      'short-series',
    ]);
    // a real metrics object with no series end measured nothing
    expect(runValidity(validRun(1, { metrics: shortMetrics(null) })).invalidReasons).toEqual([
      'short-series',
    ]);
  });

  it('vite-dev-build is waived by --allow-dev', () => {
    const dev = { buildKind: 'vite-dev' };
    expect(runValidity(validRun(1, { ...dev, policy: { allowDev: true } })).valid).toBe(true);
    expect(
      runValidity(validRun(1, { ...dev, policy: { allowDev: false } })).invalidReasons,
    ).toEqual(['vite-dev-build']);
    expect(runValidity(validRun(1, { buildKind: 'bundle' })).valid).toBe(true);
  });

  it('intro-mismatch compares introPlayed to the requested policy in both directions', () => {
    const v = (introPlayed, intro) => runValidity(validRun(1, { introPlayed, policy: { intro } }));
    expect(v(true, 'seen').invalidReasons).toEqual(['intro-mismatch']);
    expect(v(false, 'play').invalidReasons).toEqual(['intro-mismatch']);
    expect(v(false, 'seen').valid).toBe(true);
    expect(v(true, 'play').valid).toBe(true);
    expect(v(null, 'seen').valid).toBe(true); // unknown is never a mismatch
    expect(v(true, undefined).valid).toBe(true); // no policy recorded
  });

  it('N6: a run failing several checks lists every reason in the fixed order', () => {
    const bad = validRun(1, {
      counts: { framesDropped: 2, longTasksDropped: 1 },
      input: { phoneTouch: true },
      fpsCap: fpsCapProof(null),
      curtain: { curtainUpMs: 5, laterCoverUps: 1 },
      metrics: { ...shortMetrics(500), medianFrameMs: 8.33, iqrFrameMs: 0.1 },
      buildKind: 'vite-dev',
      introPlayed: false,
      policy: { intro: 'play' },
    });
    expect(runValidity(bad).invalidReasons).toEqual([
      'frames-dropped',
      'long-tasks-dropped',
      'phone-touch',
      'fps-cap-unknown',
      'later-cover-up',
      'short-series',
      'vite-dev-build',
      'intro-mismatch',
      'possibly-vsynced',
    ]);
    expect(runValidity({ ...bad, comparability: { differs: ['gpu'] } }).invalidReasons).toContain(
      'not-comparable',
    );
  });

  it('error and no-reveal are exclusive, error first', () => {
    expect(runValidity({ error: 'x', noReveal: true, metrics: null }).invalidReasons).toEqual([
      'error',
    ]);
    expect(runValidity(errorRun(new Error('gone')))).toEqual({
      valid: false,
      invalidReasons: ['error'],
    });
    expect(errorRun(new Error('gone')).error).toBe('gone');
    expect(errorRun('plain').error).toBe('plain');
  });
});

describe('per-run comparability', () => {
  it('pins the compared fields', () => {
    expect(POST_LOAD_COMPARABLE_KEYS).toEqual([
      'chromiumFlags',
      'browserVersion',
      'gpu',
      'buildKind',
      'fpsCap',
      'input',
      'tier',
      'path',
      'lookAround',
    ]);
  });

  it.each([
    ['chromiumFlags', ['--other-flag']],
    ['browserVersion', 'Chrome/2'],
    ['gpu', 'GPU B'],
    ['buildKind', 'bundle'],
    ['fpsCap', { uncapped: true, intent: 0, targetIntervalMs: 0.5 }],
    ['input', { phoneTouch: false, pointerCoarse: true }],
    ['tier', 'low'],
  ])('a different %s makes a valid run not-comparable to the first valid run', (key, value) => {
    const runs = applyComparability([
      validRun(100, { runIndex: 4 }),
      validRun(200, { runIndex: 5, [key]: value }),
      validRun(300, { runIndex: 6 }),
    ]);
    expect(runs[0].comparability).toEqual({ referenceRunIndex: 4, differs: [] });
    expect(runs[1].comparability).toEqual({ referenceRunIndex: 4, differs: [key] });
    expect(runs[1].invalidReasons).toEqual(['not-comparable']);
    expect(runs[2]).toMatchObject({ valid: true, comparability: { differs: [] } });
  });

  it('the reference is the first VALID candidate, and invalid runs are not compared', () => {
    const runs = applyComparability([
      validRun(100, { runIndex: 0, counts: { framesDropped: 1 }, gpu: 'GPU A' }),
      validRun(200, { runIndex: 1, gpu: 'GPU B' }),
      validRun(300, { runIndex: 2, gpu: 'GPU B' }),
    ]);
    expect(runs[0]).toMatchObject({ comparability: null, invalidReasons: ['frames-dropped'] });
    expect(runs.slice(1).map((r) => r.valid)).toEqual([true, true]);
    expect(runs[2].comparability.referenceRunIndex).toBe(1);
  });

  it('is idempotent', () => {
    const once = applyComparability([validRun(1), validRun(2, { gpu: 'other' })]);
    expect(applyComparability(once)).toEqual(once);
  });
});

describe('summary censoring and usable busy windows', () => {
  it('busyMs skips a window with usable === false', () => {
    const runs = [
      validRun(100),
      validRun(200, {
        busy: [{ totalMs: 9999, usable: false }, { totalMs: 1 }, { totalMs: 2 }],
      }),
      validRun(300),
    ];
    const s = summarizeResult(runs);
    expect(s.busyMs[0]).toBe(200); // median of 100 and 300; 9999 would make it 300
    expect(s.busyMs.slice(1)).toEqual([1, 2]);
    expect(s.validRuns).toBe(3);
  });

  it('ranks an unsettled valid run as +Infinity for the settle and cover-to-settled medians', () => {
    const runs = [
      validRun(100, { coverToSettledMs: 500 }),
      unsettledRun(),
      validRun(300, { coverToSettledMs: 900 }),
    ];
    const s = summarizeResult(runs);
    expect(s).toMatchObject({
      validRuns: 3,
      settledRuns: 2,
      settleMs: 300, // dropping the unsettled run would give 200
      settleCensored: false,
      coverToSettledMs: 900,
      coverToSettledCensored: false,
    });
    const mostly = summarizeResult([validRun(100), unsettledRun(), unsettledRun()]);
    expect(mostly).toMatchObject({
      validRuns: 3,
      settledRuns: 1,
      settleMs: null,
      settleCensored: true,
      coverToSettledMs: null,
      coverToSettledCensored: true,
    });
    const text = formatPostLoadResult(
      buildModeResult({ mode: 'offline', metadata: {}, runs: [validRun(100), unsettledRun()] }),
    );
    expect(text).toContain('settle unsettled (censored median) (1/2 settled)');
  });

  it('medians the per-run guard metrics over valid runs only', () => {
    const extra = (k) => ({
      metrics: { ...fakeRun(100).metrics, revealFrameMs: 10 * k },
      fadeEndMs: 100 * k,
      samplerWindowsMs: [k, 2 * k, 3 * k],
      introPlayed: k === 1,
      cacheState: k === 1 ? 'cold' : 'warm',
    });
    const s = summarizeResult([
      validRun(100, extra(1)),
      validRun(100, extra(3)),
      validRun(100, { ...extra(50), counts: { framesDropped: 1 } }),
    ]);
    expect(s).toMatchObject({
      revealFrameMs: 20,
      fadeEndMs: 200,
      samplerMs: [2, 4, 6],
      introPlayedRuns: 1,
      cacheStates: { cold: 1, warm: 1 },
    });
  });
});

describe('summarizeRun guard fields', () => {
  it('reads the new collector fields: ui, fade ends, per-call sampler cost, hitch list', () => {
    const run = summarizeRun({
      ...fakeRaw({ gap: true }),
      samplerMs: 9.5,
      samplerCalls: [
        { atMs: 500, ms: 0.5 }, // before the reveal
        { atMs: 1100, ms: 2 },
        { atMs: 3500, ms: 3 },
        { atMs: 7000, ms: 4 },
      ],
      curtain: { fadeEnds: [600, 1450, 2000] },
      ui: { hiddenAtReveal: true, shownAtMs: 2500 },
    });
    expect(run.counts).toMatchObject({ samplerMs: 9.5, samplerCalls: 4 });
    expect(run.samplerWindowsMs).toEqual([2, 3, 4]);
    expect(run.fadeEndMs).toBe(450); // first fade end at or after the 1000 anchor
    expect(run.introPlayed).toBe(true); // HUD back 1500 ms after the reveal
    expect(run.ui).toEqual({ hiddenAtReveal: true, shownAtMs: 2500 });
    // curtain 800 (cover-up 200, reveal 1000) plus settle 1200 (the 200 ms gap)
    expect(run.curtain.curtainUpMs).toBe(800);
    expect(run.metrics.timeToSettleMs).toBe(1200);
    expect(run.coverToSettledMs).toBe(2000);
    expect(run.metrics.hitches).toEqual([{ atMs: 1200, ms: 200 }]);
    expect(JSON.parse(JSON.stringify(run)).metrics.hitches).toEqual([{ atMs: 1200, ms: 200 }]);
    expect(run.busy.map((w) => w.frames)).toEqual(run.metrics.windowFrames);
  });

  it('reports the guard fields as unknown with an older collector shape', () => {
    const run = summarizeRun(fakeRaw());
    expect(run).toMatchObject({
      samplerWindowsMs: null,
      fadeEndMs: null,
      introPlayed: null,
      ui: null,
    });
    expect(run.counts).toMatchObject({ samplerMs: null, samplerCalls: null });
  });

  it('sums samplerMs from the calls when no total was shipped', () => {
    const run = summarizeRun({ ...fakeRaw(), samplerCalls: [{ atMs: 1, ms: 1.25 }, { ms: 2 }] });
    expect(run.counts).toMatchObject({ samplerMs: 3.3, samplerCalls: 2 });
  });

  it('has no cover-to-settled time for an unsettled run', () => {
    // frames stop 12 s after the reveal with a hitch at 11 s: censored
    const raw = fakeRaw();
    raw.frames = raw.frames.filter((ts) => ts <= 13000 && (ts <= 11900 || ts >= 12000));
    const run = summarizeRun(raw);
    expect(run.metrics.settled).toBe(false);
    expect(run.coverToSettledMs).toBeNull();
  });
});

describe('guard helpers', () => {
  it('introPlayedFrom: hidden at the reveal and not back within 1000 ms', () => {
    expect(introPlayedFrom(null, 1000)).toBeNull();
    expect(introPlayedFrom({ hiddenAtReveal: null, shownAtMs: null }, 1000)).toBeNull();
    expect(introPlayedFrom({ hiddenAtReveal: false, shownAtMs: 1000 }, 1000)).toBe(false);
    expect(introPlayedFrom({ hiddenAtReveal: true, shownAtMs: null }, 1000)).toBe(true);
    expect(introPlayedFrom({ hiddenAtReveal: true, shownAtMs: 2000 }, 1000)).toBe(false);
    expect(introPlayedFrom({ hiddenAtReveal: true, shownAtMs: 2001 }, 1000)).toBe(true);
  });

  it('fadeEndAfter: the first fade end at or after the anchor', () => {
    expect(fadeEndAfter(undefined, 1000)).toBeNull();
    expect(fadeEndAfter([], 1000)).toBeNull();
    expect(fadeEndAfter([500], 1000)).toBeNull();
    expect(fadeEndAfter([1000, 1600], 1000)).toBe(0);
    expect(fadeEndAfter([1700, 1250.04], 1000)).toBe(250);
  });

  it('compactLoadProfile keeps names and durations only', () => {
    const summary = {
      totalMs: 3210.456,
      unattributedMs: 12.34,
      phases: [
        {
          name: 'boot',
          ms: 1000.06,
          count: 1,
          startMs: 0,
          selfMs: 10,
          children: [{ name: 'shaders', ms: 400, count: 3, startMs: 5, selfMs: 400, children: [] }],
        },
        { name: 'zone', ms: 2000, count: 2, startMs: 1000, selfMs: 2000, children: [] },
      ],
    };
    expect(compactLoadProfile(summary)).toEqual({
      totalMs: 3210.5,
      unattributedMs: 12.3,
      phases: [
        { name: 'boot', ms: 1000.1, children: [{ name: 'shaders', ms: 400 }] },
        { name: 'zone', ms: 2000 },
      ],
    });
    expect(compactLoadProfile(null)).toBeNull();
    expect(compactLoadProfile({})).toEqual({ totalMs: null, unattributedMs: null, phases: [] });
  });

  it('readLoadProfileSummary reads window.__loadProfile.summary as plain data', () => {
    const prior = globalThis.window;
    try {
      globalThis.window = { __loadProfile: { summary: { totalMs: 5, phases: [] }, context: {} } };
      expect(readLoadProfileSummary()).toEqual({ totalMs: 5, phases: [] });
      globalThis.window = {};
      expect(readLoadProfileSummary()).toBeNull();
    } finally {
      globalThis.window = prior;
    }
  });

  it('governorFromUrl reads the governor the URL asked for', () => {
    expect(governorFromUrl('http://localhost:5173/?perf&fpscap=display&governor=0')).toBe(0);
    expect(governorFromUrl('http://localhost:5173/?perf&governor=2')).toBe(2);
    expect(governorFromUrl('http://localhost:5173/?perf&governor=auto')).toBe('auto');
    expect(governorFromUrl('http://localhost:5173/?perf')).toBeNull();
    expect(governorFromUrl(undefined)).toBeNull();
    expect(buildPostLoadMetadata({ url: 'http://h/?governor=3' }).governor).toBe(3);
    expect(buildPostLoadMetadata({}).governor).toBeNull();
  });

  it('pins the anti-throttle flags to the literal list (S7)', () => {
    expect(POST_LOAD_ANTI_THROTTLE_ARGS).toEqual([
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ]);
  });
});

describe('normalizePostLoadOptions', () => {
  it('defaults: one measured run, one warm-up, warm profile, intro seen, no dev build', () => {
    expect(normalizePostLoadOptions({})).toEqual({
      repeat: 1,
      warmup: 1,
      profile: 'warm',
      intro: 'seen',
      allowDev: false,
      tier: undefined,
      tierExplicit: false,
    });
  });

  it('normalizes counts and flags and refuses unknown policies', () => {
    expect(
      normalizePostLoadOptions({
        repeat: '5',
        warmup: '0',
        profile: 'cold',
        intro: 'play',
        allowDev: true,
        tier: 'high',
      }),
    ).toEqual({
      repeat: 5,
      warmup: 0,
      profile: 'cold',
      intro: 'play',
      allowDev: true,
      tier: 'high',
      tierExplicit: true,
    });
    expect(normalizePostLoadOptions({ repeat: true, warmup: -1 })).toMatchObject({
      repeat: 1,
      warmup: 1,
    });
    expect(normalizePostLoadOptions({ allowDev: 'true' }).allowDev).toBe(true);
    expect(normalizePostLoadOptions({ allowDev: 'no' }).allowDev).toBe(false);
    expect(() => normalizePostLoadOptions({ profile: 'hot' })).toThrow(/--profile/);
    expect(() => normalizePostLoadOptions({ intro: 'skip' })).toThrow(/--intro/);
    expect(() => normalizePostLoadOptions({ profile: 'warm', warmup: 0 })).toThrow(
      /--profile warm needs --warmup 1/,
    );
    expect(normalizePostLoadOptions({ profile: 'warm', warmup: 1 }).warmup).toBe(1);
  });
});

describe('runPostLoad protocol: warm-up, profile, errors, capability', () => {
  it('runs the warm-ups first, keeps them out of every median and records runIndex', async () => {
    const settles = [9000, 100, 200, 300];
    const runOnce = vi.fn(async () => fakeRun(settles.shift()));
    const removed = [];
    const { results } = await runPostLoad({
      ...quietDriver,
      repeat: 3,
      warmup: 1,
      tier: 'high',
      runOnce,
      removeProfileDir: (dir) => removed.push(dir),
    });
    expect(runOnce).toHaveBeenCalledTimes(4);
    const [result] = results;
    expect(result.warmupRuns.map((r) => [r.runIndex, r.warmup, r.cacheState])).toEqual([
      [0, true, 'cold'],
    ]);
    expect(result.runs.map((r) => [r.runIndex, r.warmup, r.cacheState])).toEqual([
      [1, false, 'warm'],
      [2, false, 'warm'],
      [3, false, 'warm'],
    ]);
    expect(result.summary).toMatchObject({ runs: 3, validRuns: 3, settleMs: 200 });
    expect(result.median.timeToSettleMs).toBe(200); // the 9000 warm-up would give 250
    // warm: ONE persistent profile for every launch, removed once at the end
    for (const [call] of runOnce.mock.calls) expect(call.launchOpts.userDataDir).toBe('PROFILE');
    expect(removed).toEqual(['PROFILE']);
    expect(result.metadata).toMatchObject({
      profile: 'warm',
      warmup: 1,
      repeat: 3,
      intro: 'seen',
      tier: 'high',
      tierExplicit: true,
      cache: 'warm (one persistent profile, 1 warm-up run(s) discarded first)',
    });
    expect(result.metadata.metadataSource).toMatch(/^first measured run/);
  });

  it('defaults to one warm-up and the warm profile', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    const makeProfileDir = vi.fn(() => 'PROFILE');
    const { results } = await runPostLoad({ ...quietDriver, runOnce, makeProfileDir });
    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(makeProfileDir).toHaveBeenCalledTimes(1);
    expect(results[0].runs).toHaveLength(1);
    expect(results[0].warmupRuns).toHaveLength(1);
  });

  it('cold gives every run its own fresh profile (no userDataDir) and records it', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    const makeProfileDir = vi.fn(() => 'PROFILE');
    const { results } = await runPostLoad({
      ...quietDriver,
      repeat: 2,
      warmup: 1,
      profile: 'cold',
      runOnce,
      makeProfileDir,
    });
    expect(makeProfileDir).not.toHaveBeenCalled();
    for (const [call] of runOnce.mock.calls) expect(call.launchOpts.userDataDir).toBeUndefined();
    expect(results[0].runs.map((r) => r.cacheState)).toEqual(['cold', 'cold']);
    expect(results[0].metadata.cache).toBe('cold (fresh temp profile)');
  });

  it('hands runOnce the intro and allow-dev policy and records it on every run', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    const { results } = await runPostLoad({
      ...quietDriver,
      warmup: 0,
      profile: 'cold',
      intro: 'play',
      allowDev: true,
      runOnce,
    });
    expect(runOnce.mock.calls[0][0]).toMatchObject({ intro: 'play', allowDev: true });
    expect(results[0].runs[0].policy).toEqual({ intro: 'play', allowDev: true });
    expect(results[0].metadata).toMatchObject({ intro: 'play', allowDev: true });
  });

  it('keeps a run that threw as an error run and still removes the profile', async () => {
    let n = 0;
    const runOnce = vi.fn(async () => {
      n += 1;
      if (n === 3) throw new Error('browser crashed');
      return fakeRun((n - 1) * 100);
    });
    const removed = [];
    const log = vi.fn();
    const { results } = await runPostLoad({
      ...quietDriver,
      log,
      repeat: 3,
      warmup: 1,
      runOnce,
      removeProfileDir: (dir) => removed.push(dir),
    });
    const [result] = results;
    expect(result.runs).toHaveLength(3);
    expect(result.runs[1]).toMatchObject({
      runIndex: 2,
      error: 'browser crashed',
      valid: false,
      invalidReasons: ['error'],
    });
    expect(result.summary).toMatchObject({ runs: 3, validRuns: 2, errorRuns: 1, invalidRuns: 1 });
    expect(result.summary.settleMs).toBe(200); // measured runs 1 and 3 (100, 300)
    expect(removed).toEqual(['PROFILE']);
    expect(log.mock.calls.some(([m]) => /kept as an error run: browser crashed/.test(m))).toBe(
      true,
    );
  });

  it('warns when no tier was given and records the tier as not explicit', async () => {
    const log = vi.fn();
    const { results } = await runPostLoad({
      ...quietDriver,
      log,
      warmup: 0,
      profile: 'cold',
      runOnce: async () => fakeRun(1),
    });
    expect(log.mock.calls.some(([m]) => /WARNING no --tier given/.test(m))).toBe(true);
    expect(results[0].metadata).toMatchObject({ tier: 'auto', tierExplicit: false });
  });

  it('online fails closed unless the GAME_URL proxy reports the profiler capability', async () => {
    const runOnce = vi.fn();
    const checkCapability = vi.fn(async () => {
      throw new Error('online profiler server does not support profiler invulnerability');
    });
    await expect(
      runPostLoad({
        ...quietDriver,
        mode: 'online',
        gameUrl: 'http://127.0.0.1:5199',
        server: 'http://127.0.0.1:8799',
        runOnce,
        checkCapability,
      }),
    ).rejects.toThrow(
      /post-load online mode refused: online profiler server does not support profiler invulnerability/,
    );
    expect(checkCapability).toHaveBeenCalledWith('http://127.0.0.1:5199');
    expect(runOnce).not.toHaveBeenCalled();
  });

  it('online runs once the capability is confirmed, and the loopback check comes first', async () => {
    const runOnce = vi.fn(async () => fakeRun(100));
    const checkCapability = vi.fn(async () => {});
    await runPostLoad({
      ...quietDriver,
      mode: 'online',
      warmup: 0,
      profile: 'cold',
      gameUrl: 'http://127.0.0.1:5199',
      server: 'http://127.0.0.1:8799',
      runOnce,
      checkCapability,
    });
    expect(checkCapability).toHaveBeenCalledTimes(1);
    expect(runOnce).toHaveBeenCalledTimes(1);
    const remote = vi.fn(async () => {});
    await expect(
      runPostLoad({
        ...quietDriver,
        mode: 'online',
        server: 'https://realm.example.com',
        runOnce,
        checkCapability: remote,
      }),
    ).rejects.toThrow(/non-loopback SERVER_URL/);
    expect(remote).not.toHaveBeenCalled();
  });

  it('offline never probes the capability', async () => {
    const checkCapability = vi.fn();
    await runPostLoad({
      ...quietDriver,
      warmup: 0,
      profile: 'cold',
      runOnce: async () => fakeRun(1),
      checkCapability,
    });
    expect(checkCapability).not.toHaveBeenCalled();
  });

  it('lands the bundle identity of the first measured run in the metadata', async () => {
    const runOnce = vi.fn(async () => ({
      ...fakeRun(100),
      buildKind: 'bundle',
      entryScript: 'index-abc123.js',
      entryHash: 'abc123',
    }));
    const { results } = await runPostLoad({ ...quietDriver, warmup: 0, profile: 'cold', runOnce });
    expect(results[0].metadata).toMatchObject({
      buildKind: 'bundle',
      entryScript: 'index-abc123.js',
      entryHash: 'abc123',
      governor: 0,
    });
  });
});

describe('runPostLoadOnce failure paths and the wait (S1, S5)', () => {
  const desktopInput = { phoneTouch: false, pointerCoarse: false, hoverNone: false };
  const timeout = () => Object.assign(new Error('waiting failed'), { name: 'TimeoutError' });

  it('S5: waits on the exact anchor expression for 13000 ms with a 73000 ms timeout', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({ log, raw: fakeRaw(), input: desktopInput });
    await runPostLoadOnce({ ProfilerClass, seedFactory: () => () => {} });
    const wait = log.find((e) => e[0] === 'wait');
    expect(wait[1]).toBe(buildAnchorWaitExpression(13000));
    expect(wait[1]).toContain('>= 13000');
    expect(wait[2]).toEqual({ timeout: 73000, polling: 500 });
  });

  it('S1: a TimeoutError becomes a noReveal run and the browser still closes', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({
      log,
      waitError: timeout(),
      raw: fakeRaw({ transitions: [] }),
      input: desktopInput,
    });
    const run = await runPostLoadOnce({ ProfilerClass, seedFactory: () => () => {} });
    expect(run).toMatchObject({ noReveal: true, valid: false, invalidReasons: ['no-reveal'] });
    expect(log.map((e) => e[0]).at(-1)).toBe('close');
  });

  it('S1: any other wait error is caught per run as an error run, and close is logged', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({
      log,
      waitError: new Error('page crashed'),
      raw: fakeRaw(),
      input: desktopInput,
    });
    const { results } = await runPostLoad({
      ...quietDriver,
      warmup: 0,
      profile: 'cold',
      runOnce: (opts) => runPostLoadOnce({ ...opts, ProfilerClass, seedFactory: () => () => {} }),
    });
    expect(results[0].runs[0]).toMatchObject({
      error: 'page crashed',
      valid: false,
      invalidReasons: ['error'],
    });
    expect(log.map((e) => e[0])).toContain('close');
    expect(log.map((e) => e[0]).at(-1)).toBe('close');
  });

  it('reads and compacts window.__loadProfile after stop', async () => {
    const ProfilerClass = makeFakeProfilerClass({
      log: [],
      raw: fakeRaw(),
      input: desktopInput,
      environment: { scriptSrcs: ['/assets/index-ff00.js'], gpu: 'G' },
      loadProfile: { totalMs: 40, unattributedMs: 1, phases: [{ name: 'boot', ms: 39, count: 1 }] },
    });
    const run = await runPostLoadOnce({ ProfilerClass, seedFactory: () => () => {} });
    expect(run.loadProfile).toEqual({
      totalMs: 40,
      unattributedMs: 1,
      phases: [{ name: 'boot', ms: 39 }],
    });
    expect(run).toMatchObject({ entryScript: 'index-ff00.js', entryHash: 'ff00', valid: true });
  });

  it('warns and registers only the collector when the collector has no seed builder', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({ log, raw: fakeRaw(), input: desktopInput });
    const messages = [];
    await runPostLoadOnce({ ProfilerClass, seedFactory: null, log: (m) => messages.push(m) });
    expect(log.filter((e) => e[0] === 'evaluateOnNewDocument')).toHaveLength(1);
    expect(messages.some((m) => /intro policy not seeded/.test(m))).toBe(true);
  });

  it('uses the real buildPreNavigationSeed by default when the collector exports it', async () => {
    const log = [];
    const ProfilerClass = makeFakeProfilerClass({ log, raw: fakeRaw(), input: desktopInput });
    const messages = [];
    await runPostLoadOnce({ ProfilerClass, log: (m) => messages.push(m) });
    const registered = log.filter((e) => e[0] === 'evaluateOnNewDocument');
    if (typeof postLoadCollectorModule.buildPreNavigationSeed === 'function') {
      expect(registered).toHaveLength(2);
      expect(typeof registered[0][1]).toBe('function');
      expect(registered[1][1]).toBe(installPostLoadCollector);
    } else {
      expect(registered).toHaveLength(1);
    }
  });
});

describe('profile.mjs post-load flags', () => {
  it('forwards the normalized warm-up, profile, intro, allow-dev and tier flags', async () => {
    const run = vi.fn(async () => ({ results: [] }));
    await scenarioPostLoad(null, 'offline', {
      runPostLoad: run,
      repeat: '4',
      warmup: '0',
      profile: 'cold',
      intro: 'play',
      'allow-dev': true,
      tier: 'ultra',
    });
    expect(run.mock.calls[0][0]).toMatchObject({
      mode: 'offline',
      repeat: 4,
      warmup: 0,
      profile: 'cold',
      intro: 'play',
      allowDev: true,
      tier: 'ultra',
    });
  });

  it('records the payload flags normalized, not as raw argv strings', () => {
    expect(postLoadFlagsFrom({ repeat: 'true', warmup: '2', 'allow-dev': true })).toEqual({
      repeat: 1,
      warmup: 2,
      profile: 'warm',
      intro: 'seen',
      allowDev: true,
      tier: undefined,
      tierExplicit: false,
    });
    expect(() => postLoadFlagsFrom({ profile: 'lukewarm' })).toThrow(/--profile/);
  });
});
