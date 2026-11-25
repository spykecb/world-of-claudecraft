// Post-load bench orchestration: ONE fresh-browser run (`runPostLoadOnce`) and the multi-run
// driver (`runPostLoad`) behind `node scripts/profile.mjs post-load`. The page half is
// post_load_collector.mjs (registered before navigation); the math is post_load_metrics.mjs.
// Everything that does not need a browser is an exported pure helper, unit tested in
// tests/post_load_run.test.mjs.
//
// Why a fresh browser per run: the loading curtain only happens on a fresh load, and a warm
// profile would hide the cold-cache cost the bench exists to measure.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLoopbackUrl } from '../lib/loopback_guard.mjs';
import { Profiler, profilerBrowserLaunchOptions } from './harness.mjs';
import { installPostLoadCollector } from './post_load_collector.mjs';
import {
  aggregateRuns,
  busyWindows,
  median,
  POST_LOAD_HORIZON_MS,
  POST_LOAD_SETTLE_QUIET_MS,
  postLoadMetrics,
} from './post_load_metrics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Appended to the game URL: no frame pacing of its own, and a pinned (non-adaptive) quality. */
export const POST_LOAD_EXTRA_QUERY = '&fpscap=display&governor=0';

/** Headed Chromium can stall rAF when the window is occluded; these keep the loop running. */
export const POST_LOAD_ANTI_THROTTLE_ARGS = Object.freeze([
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
]);

/**
 * A touchscreen Windows box reports `pointer: coarse` and `hover: none` to the game even with a
 * mouse attached, so the client would pick the phone UI (and online entry would stop on the
 * mobile preflight modal). Pin a fine pointer with real hover so every run measures the desktop
 * interface the players compare against. The run records the proof (`input` in each run).
 */
export const POST_LOAD_DESKTOP_POINTER_ARGS = Object.freeze([
  '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
]);

/** Mirror of PHONE_TOUCH_QUERY in src/game/mobile_controls.ts (a test pins the two equal). */
export const POST_LOAD_PHONE_TOUCH_QUERY =
  '(pointer: coarse) and (hover: none), (pointer: coarse) and (max-width: 940px), (pointer: coarse) and (max-height: 760px)';

/** Extra wait past the horizon, so the settle test sees a full quiet window after a late hitch. */
export const POST_LOAD_RUN_MARGIN_MS = POST_LOAD_SETTLE_QUIET_MS;
/** Hard ceiling for the reveal-age wait, on top of horizon + margin (covers a slow cold load). */
export const POST_LOAD_LOAD_ALLOWANCE_MS = 60000;
/** How often the page-side reveal-age wait is polled (it reads the cheap anchorState()). */
export const POST_LOAD_WAIT_POLL_MS = 500;
/** What this bench's numbers are evidence of: attribution with vsync off, never a feel verdict. */
export const POST_LOAD_EVIDENCE_CLASS = 'no-vsync attribution, not perceptual';

// ---------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------

/**
 * Pick the reveal that anchors window 0: the LAST reveal at or before the moment `window.__game`
 * was first seen (the world-load reveal precedes the game object by about 350 ms; later
 * teleport re-raises come after it). If every reveal came after __game, the first reveal.
 * With no __game sighting there is no world, so null. SELF-CONTAINED on purpose: it is also
 * stringified into the page by buildAnchorWaitExpression.
 */
export function pickAnchorReveal(transitions, gameAtMs) {
  if (typeof gameAtMs !== 'number') return null;
  let before = null;
  let first = null;
  for (const tr of transitions ?? []) {
    if (tr?.event !== 'reveal') continue;
    if (first === null) first = tr.atMs;
    if (tr.atMs <= gameAtMs) before = tr.atMs;
  }
  return before !== null ? before : first;
}

/** Page-side predicate (as an expression string): the anchor reveal is at least needMs old. */
export function buildAnchorWaitExpression(needMs) {
  return `(() => {
  const c = window.__wocPostLoad;
  if (!c) return false;
  const s = c.anchorState();
  const at = (${pickAnchorReveal.toString()})(s.transitions, s.gameAtMs);
  return at !== null && performance.now() - at >= ${Number(needMs)};
})()`;
}

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * Curtain summary. coverUps: every cover-up time. reveals: every reveal with its offset from
 * the anchor reveal (negative = before it). curtainUpMs: anchor minus the last cover-up at or
 * before it; when no cover-up was observed (the observer attached to an already-visible
 * curtain) document start is the lower bound and curtainUpFromDocStart is true.
 * laterCoverUps: cover-ups strictly AFTER the anchor and within laterWindowMs of it (every
 * later one when the window is omitted): a graphics-apply or arrival curtain inside the
 * measured window would count covered frames as live, which makes the run invalid.
 */
export function summarizeCurtain(transitions, anchorAtMs, startedAtMs, laterWindowMs) {
  const list = transitions ?? [];
  const coverUps = list.filter((t) => t.event === 'cover-up').map((t) => round1(t.atMs));
  const reveals = list
    .filter((t) => t.event === 'reveal')
    .map((t) => ({
      atMs: round1(t.atMs),
      offsetMs: anchorAtMs === null ? null : round1(t.atMs - anchorAtMs),
    }));
  let curtainUpMs = null;
  let curtainUpFromDocStart = false;
  let laterCoverUps = 0;
  if (anchorAtMs !== null) {
    const until = typeof laterWindowMs === 'number' ? anchorAtMs + laterWindowMs : Infinity;
    laterCoverUps = list.filter(
      (t) => t.event === 'cover-up' && t.atMs > anchorAtMs && t.atMs <= until,
    ).length;
    const preceding = list
      .filter((t) => t.event === 'cover-up' && t.atMs <= anchorAtMs)
      .map((t) => t.atMs);
    if (preceding.length > 0) {
      curtainUpMs = round1(anchorAtMs - preceding[preceding.length - 1]);
    } else {
      curtainUpMs = round1(anchorAtMs - (startedAtMs ?? 0));
      curtainUpFromDocStart = true;
    }
  }
  return { coverUps, reveals, curtainUpMs, curtainUpFromDocStart, laterCoverUps };
}

/**
 * Proof the frame loop was not paced: the cadence snapshot reports no intent, no target, no
 * skips, and was not in auto mode (an absent `auto` is fine).
 */
export function fpsCapProof(cadence) {
  if (!cadence || typeof cadence !== 'object') {
    return { uncapped: false, intent: null, targetIntervalMs: null, skipped: null, snapshot: null };
  }
  return {
    uncapped:
      cadence.intent === 0 &&
      cadence.targetIntervalMs === 0 &&
      cadence.skipped === 0 &&
      cadence.auto !== true,
    intent: cadence.intent ?? null,
    targetIntervalMs: cadence.targetIntervalMs ?? null,
    skipped: cadence.skipped ?? null,
    snapshot: cadence,
  };
}

/** The exact URL Profiler.enter navigates to (it builds `/?perf${gfx}${extraQuery}`). */
export function postLoadUrl(gameUrl, tier, extraQuery = POST_LOAD_EXTRA_QUERY) {
  return `${gameUrl}/?perf${tier ? `&gfx=${tier}` : ''}${extraQuery}`;
}

/**
 * Resolve the game and server URLs (Profiler's own defaults) and, for online mode, refuse
 * anything that is not loopback BEFORE a browser launches: online mode registers accounts and
 * arms dev cheats, so it must only ever hit a LOCAL server. Fails closed.
 */
export function resolvePostLoadTargets({ mode, gameUrl, server, env = process.env }) {
  const resolved = {
    gameUrl: gameUrl ?? env.GAME_URL ?? 'http://localhost:5173',
    server: server ?? env.SERVER_URL ?? 'http://localhost:8787',
  };
  if (mode === 'online') {
    try {
      assertLoopbackUrl(resolved.gameUrl, 'GAME_URL');
      assertLoopbackUrl(resolved.server, 'SERVER_URL');
    } catch (error) {
      throw new Error(`post-load online mode refused: ${error.message}`);
    }
  }
  return resolved;
}

/** The chromium args the Profiler really passes to puppeteer.launch (read off its own fields). */
export function effectiveChromiumArgs(p) {
  return profilerBrowserLaunchOptions({
    browserPath: p.browserPath,
    userDataDir: p.userDataDir,
    headless: p.headless,
    width: p.width,
    height: p.height,
    extraArgs: p.extraArgs,
  }).args;
}

/**
 * git HEAD, branch and dirty flag of the repo this script lives in; nulls when git is
 * unavailable. `dirty` is true when `git status --porcelain` prints anything.
 */
export function readGitInfo(exec = execFileSync, cwd = REPO_ROOT) {
  const read = (gitArgs) => {
    try {
      return (
        String(
          exec('git', gitArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
        ).trim() || null
      );
    } catch {
      return null;
    }
  };
  let dirty = null;
  try {
    dirty =
      String(
        exec('git', ['status', '--porcelain'], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ).trim().length > 0;
  } catch {
    dirty = null;
  }
  return {
    gitHead: read(['rev-parse', 'HEAD']),
    gitBranch: read(['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty,
  };
}

/** Page function (self-contained, run via page.evaluate): script srcs and the WebGL renderer. */
export function readPageEnvironment() {
  const scriptSrcs = Array.from(document.scripts)
    .map((el) => el.getAttribute('src'))
    .filter((src) => typeof src === 'string');
  let gpu = null;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    if (gl && ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    gpu = null;
  }
  return { scriptSrcs, gpu };
}

/**
 * Shape the page environment: a vite dev server serves `/@vite/client`, which makes the run a
 * smoke run (unbundled modules), anything else is a bundle. Null info (the page read failed)
 * leaves both unknown.
 */
export function shapePageEnvironment(info) {
  if (!info || typeof info !== 'object') return { buildKind: null, gpu: null };
  const srcs = Array.isArray(info.scriptSrcs) ? info.scriptSrcs : [];
  return {
    buildKind: srcs.some((src) => String(src).includes('/@vite/client')) ? 'vite-dev' : 'bundle',
    gpu: typeof info.gpu === 'string' && info.gpu ? info.gpu : null,
  };
}

/** Run-level metadata that makes a result reproducible (flags, URL, browser, commit). */
export function buildPostLoadMetadata({
  mode,
  repeat,
  chromiumFlags,
  url,
  tier,
  dpr,
  viewport,
  browserVersion,
  gitHead,
  gitBranch,
  dirty,
  buildKind,
  gpu,
  headless,
  fpsCap,
  input,
}) {
  const flags = chromiumFlags ?? [];
  const vsyncFlagsPresent =
    flags.includes('--disable-gpu-vsync') && flags.includes('--disable-frame-rate-limit');
  // 'off' only when BOTH flags are present; one flag alone does not remove the pacing.
  const pacing = vsyncFlagsPresent ? 'off' : 'on (flags absent)';
  return {
    scenario: 'post-load',
    mode,
    repeat,
    chromiumFlags: flags,
    vsyncFlagsPresent,
    url,
    fpscap: fpsCap ?? null,
    input: input ?? null,
    desktopUi: input ? input.phoneTouch === false : null,
    governor: 0,
    headless: typeof headless === 'boolean' ? headless : flags.some((f) => /^--headless/.test(f)),
    vsync: pacing,
    frameRateLimit: pacing,
    evidenceClass: POST_LOAD_EVIDENCE_CLASS,
    cache: 'cold (fresh temp profile)',
    viewport,
    dpr,
    tier: tier ?? 'auto',
    browserVersion: browserVersion ?? null,
    gitHead: gitHead ?? null,
    gitBranch: gitBranch ?? null,
    dirty: typeof dirty === 'boolean' ? dirty : null,
    buildKind: buildKind ?? null,
    gpu: gpu ?? null,
  };
}

/**
 * Why a run does not count toward the median. A run is VALID when it revealed, dropped no
 * frames, the game saw no phone-touch device, the frame loop was not proven capped, and no
 * cover-up happened after the anchor inside the measured window. Fields a record does not
 * carry are not failures. noReveal is reported on its own (it is counted as noRevealRuns).
 */
export function runValidity(run) {
  const invalidReasons = [];
  if (run.noReveal || !run.metrics) {
    invalidReasons.push('no-reveal');
  } else {
    if ((run.counts?.framesDropped ?? 0) > 0) invalidReasons.push('frames-dropped');
    if (run.input?.phoneTouch === true) invalidReasons.push('phone-touch');
    if (run.fpsCap?.uncapped === false) invalidReasons.push('fps-capped');
    if ((run.curtain?.laterCoverUps ?? 0) > 0) invalidReasons.push('later-cover-up');
  }
  return { valid: invalidReasons.length === 0, invalidReasons };
}

/** The run with `valid` and `invalidReasons` (re)computed from its current fields. */
export function withValidity(run) {
  return { ...run, ...runValidity(run) };
}

/**
 * Fold one collector snapshot into a run record. No reveal anchor (for example a resumed
 * online session that never raised the curtain) yields `noReveal: true` with no metrics
 * instead of an error, so a repeat loop keeps its other runs.
 */
export function summarizeRun(
  raw,
  { horizonMs = POST_LOAD_HORIZON_MS, marginMs = POST_LOAD_RUN_MARGIN_MS } = {},
) {
  const anchorAtMs = pickAnchorReveal(raw.transitions, raw.gameAtMs);
  const counts = {
    frames: raw.frames.length,
    framesDropped: raw.framesDropped,
    longTasks: raw.longTasks.length,
    longTasksDropped: raw.longTasksDropped ?? 0,
    samples: raw.samples.length,
    transitions: raw.transitions.length,
    // the observer's own cost on the page main thread, so a reader can subtract it
    samplerMs: Number.isFinite(raw.samplerMs) ? round1(raw.samplerMs) : null,
    samplerCalls: Number.isFinite(raw.samplerCalls) ? raw.samplerCalls : null,
  };
  const base = {
    counts,
    curtain: summarizeCurtain(raw.transitions, anchorAtMs, raw.startedAtMs, horizonMs + marginMs),
    cadence: raw.cadence ?? null,
    fpsCap: fpsCapProof(raw.cadence),
  };
  if (anchorAtMs === null) {
    return withValidity({ ...base, noReveal: true, anchor: null, metrics: null, busy: [] });
  }
  const metrics = postLoadMetrics(
    { frameTimestampsMs: raw.frames, revealAtMs: anchorAtMs, longTasks: raw.longTasks },
    { horizonMs },
  );
  return withValidity({
    ...base,
    noReveal: false,
    // gameOffsetMs: the first perf sample is taken once __game exists, this long after the reveal
    anchor: {
      revealAtMs: round1(anchorAtMs),
      gameAtMs: round1(raw.gameAtMs),
      gameOffsetMs: round1(raw.gameAtMs - anchorAtMs),
    },
    metrics,
    busy: busyWindows(raw.samples, anchorAtMs),
  });
}

/** The runs that count: revealed and valid (see runValidity). Computed from the fields. */
const validRuns = (runs) => runs.filter((r) => runValidity(r).valid);

/**
 * Flat, frame-free summary of one mode's runs (medians across the VALID runs). noRevealRuns
 * and invalidRuns (revealed but failed validity) are counted apart and never overlap.
 */
export function summarizeResult(runs) {
  const good = validRuns(runs);
  const agg = aggregateRuns(good.map((r) => r.metrics));
  const m = agg.median;
  const busyAt = (k) => median(good.map((r) => r.busy[k]?.totalMs));
  return {
    runs: runs.length,
    noRevealRuns: runs.filter((r) => runValidity(r).invalidReasons.includes('no-reveal')).length,
    invalidRuns: runs.filter((r) => {
      const v = runValidity(r);
      return !v.valid && !v.invalidReasons.includes('no-reveal');
    }).length,
    settledRuns: agg.settledRuns,
    settleMs: m.timeToSettleMs ?? null,
    over50: m.over50 ?? null,
    over100: m.over100 ?? null,
    maxFrameMs: m.maxFrameMs ?? null,
    p99FrameMs: m.p99FrameMs ?? null,
    fpsOverall: m.fpsOverall ?? null,
    fps0to2: m.fps0to2 ?? null,
    fps2to5: m.fps2to5 ?? null,
    fps5to10: m.fps5to10 ?? null,
    longTasks: m.longTaskCount ?? null,
    curtainUpMs: median(good.map((r) => r.curtain.curtainUpMs)),
    busyMs: [busyAt(0), busyAt(1), busyAt(2)],
    gameOffsetMs: median(good.map((r) => r.anchor?.gameOffsetMs)),
  };
}

/** The per-mode result object `profile.mjs` prints and writes (label first, as every scenario). */
export function buildModeResult({ mode, metadata, runs }) {
  const good = validRuns(runs);
  const agg = aggregateRuns(good.map((r) => r.metrics));
  return {
    label: `post-load-${mode}`,
    scenario: 'post-load',
    mode,
    metadata,
    runs,
    median: good.length > 0 ? agg.median : null,
    summary: summarizeResult(runs),
  };
}

const fmt = (x, digits = 1) => (x === null || x === undefined ? '-' : Number(x).toFixed(digits));

/** One-line-per-result printer for profile.mjs (instead of fmtRow, which needs frame/scene data). */
export function formatPostLoadResult(result) {
  const s = result.summary ?? {};
  const meta = result.metadata ?? {};
  const settle =
    s.settleMs === null || s.settleMs === undefined ? 'unsettled' : `${fmt(s.settleMs, 0)}ms`;
  const lines = [
    [
      String(result.label).padEnd(18),
      `runs ${s.runs}${s.noRevealRuns ? ` (noReveal ${s.noRevealRuns})` : ''}${s.invalidRuns ? ` (invalid ${s.invalidRuns})` : ''}`,
      `settle ${settle}`,
      `>50ms ${fmt(s.over50, 0)}`,
      `>100ms ${fmt(s.over100, 0)}`,
      `max ${fmt(s.maxFrameMs)}ms`,
      `p99 ${fmt(s.p99FrameMs)}ms`,
      `fps ${fmt(s.fpsOverall, 0)} [0-2s ${fmt(s.fps0to2, 0)} 2-5s ${fmt(s.fps2to5, 0)} 5-10s ${fmt(s.fps5to10, 0)}]`,
      `longtasks ${fmt(s.longTasks, 0)}`,
      `curtain ${fmt(s.curtainUpMs, 0)}ms`,
      `busy [${(s.busyMs ?? []).map((v) => fmt(v, 0)).join(' ')}]ms${
        s.gameOffsetMs === null || s.gameOffsetMs === undefined
          ? ''
          : ` (first sample ${fmt(s.gameOffsetMs, 0)}ms after the reveal)`
      }`,
    ].join('  '),
    `${' '.repeat(18)}  vsync ${meta.vsync ?? '?'} frame-rate-limit ${meta.frameRateLimit ?? '?'} fpscap-uncapped ${meta.fpscap?.uncapped ?? '?'} desktop-ui ${meta.desktopUi ?? '?'} cache ${meta.cache ?? '?'}`,
    `${' '.repeat(18)}  evidence ${meta.evidenceClass ?? '?'}  build ${meta.buildKind ?? '?'}${meta.buildKind === 'vite-dev' ? ' (smoke only)' : ''}  gpu ${meta.gpu ?? '?'}  git ${meta.gitHead ? String(meta.gitHead).slice(0, 10) : '?'}${meta.dirty ? ' (dirty)' : ''}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------
// Orchestration (needs a browser)
// ---------------------------------------------------------------------------------------

/**
 * One run in a brand-new browser. The collector is registered after launch and BEFORE enter()
 * navigates, so it sees document start. Always closes the browser.
 */
export async function runPostLoadOnce({
  ProfilerClass = Profiler,
  mode = 'offline',
  tier,
  dpr = 1,
  gameUrl,
  server,
  extraQuery = POST_LOAD_EXTRA_QUERY,
  launchOpts = {},
  collectorOptions = {},
  horizonMs = POST_LOAD_HORIZON_MS,
  marginMs = POST_LOAD_RUN_MARGIN_MS,
  timeoutMs = horizonMs + marginMs + POST_LOAD_LOAD_ALLOWANCE_MS,
}) {
  const targets = resolvePostLoadTargets({ mode, gameUrl, server });
  const p = new ProfilerClass({
    ...launchOpts,
    dpr,
    gameUrl: targets.gameUrl,
    server: targets.server,
    headless: false,
    extraArgs: [
      ...POST_LOAD_ANTI_THROTTLE_ARGS,
      ...POST_LOAD_DESKTOP_POINTER_ARGS,
      ...(launchOpts.extraArgs ?? []),
    ],
  });
  const chromiumFlags = effectiveChromiumArgs(p);
  try {
    await p.launch();
    await p.page.evaluateOnNewDocument(installPostLoadCollector, collectorOptions);
    await p.enter({ mode, tier, extraQuery });
    try {
      await p.page.waitForFunction(buildAnchorWaitExpression(horizonMs + marginMs), {
        timeout: timeoutMs,
        polling: POST_LOAD_WAIT_POLL_MS,
      });
    } catch (error) {
      // No reveal old enough in time (for example a resumed online session): summarizeRun
      // reports it as noReveal. Anything else is a real failure.
      if (error?.name !== 'TimeoutError') throw error;
    }
    const raw = await p.page.evaluate(() => window.__wocPostLoad.stop());
    const browserVersion = await p.browser.version();
    const input = await p.page.evaluate((query) => {
      const mq = (q) => matchMedia(q).matches;
      return {
        phoneTouch: mq(query),
        pointerCoarse: mq('(pointer: coarse)'),
        hoverNone: mq('(hover: none)'),
        maxTouchPoints: navigator.maxTouchPoints,
      };
    }, POST_LOAD_PHONE_TOUCH_QUERY);
    let environment = { buildKind: null, gpu: null };
    try {
      environment = shapePageEnvironment(await p.page.evaluate(readPageEnvironment));
    } catch {
      // the environment read is best effort metadata, never a reason to lose the run
    }
    // validity is recomputed here: `input` only exists once the page has been asked
    return withValidity({
      ...summarizeRun(raw, { horizonMs, marginMs }),
      input,
      browserVersion,
      chromiumFlags,
      headless: p.headless === true,
      ...environment,
      url: postLoadUrl(targets.gameUrl, tier, extraQuery),
      viewport: { width: p.width, height: p.height },
    });
  } finally {
    await p.close();
  }
}

/**
 * The multi-run driver for one mode: `repeat` fresh-browser runs, median across them.
 * `runOnce` is injectable so the plumbing is testable without a browser.
 */
export async function runPostLoad({
  mode = 'offline',
  tier,
  dpr = 1,
  repeat = 1,
  gameUrl,
  server,
  extraQuery = POST_LOAD_EXTRA_QUERY,
  launchOpts = {},
  runOnce = runPostLoadOnce,
  gitInfo = readGitInfo,
  log = console.log,
} = {}) {
  const targets = resolvePostLoadTargets({ mode, gameUrl, server }); // fail closed before any launch
  const count = Math.max(1, Math.floor(Number(repeat)) || 1);
  const runs = [];
  for (let i = 0; i < count; i++) {
    log(`post-load: ${mode} run ${i + 1}/${count} (fresh browser)`);
    runs.push(
      await runOnce({
        mode,
        tier,
        dpr,
        gameUrl: targets.gameUrl,
        server: targets.server,
        extraQuery,
        launchOpts,
      }),
    );
  }
  const first = runs[0] ?? {};
  const { gitHead, gitBranch, dirty } = gitInfo();
  const metadata = buildPostLoadMetadata({
    mode,
    repeat: count,
    chromiumFlags: first.chromiumFlags,
    url: first.url ?? postLoadUrl(targets.gameUrl, tier, extraQuery),
    tier,
    dpr,
    viewport: first.viewport,
    browserVersion: first.browserVersion,
    gitHead,
    gitBranch,
    dirty,
    buildKind: first.buildKind,
    gpu: first.gpu,
    headless: first.headless,
    fpsCap: first.fpsCap ?? null,
    input: first.input ?? null,
  });
  if (runs.some((r) => r.input?.phoneTouch)) {
    log('post-load: WARNING the game saw a phone-touch device; this run measured the touch UI');
  }
  return { results: [buildModeResult({ mode, metadata, runs })] };
}
