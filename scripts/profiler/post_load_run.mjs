// Post-load bench orchestration: ONE fresh-browser run (`runPostLoadOnce`) and the multi-run
// driver (`runPostLoad`) behind `node scripts/profile.mjs post-load`. The page half is
// post_load_collector.mjs (registered before navigation); the math is post_load_metrics.mjs.
// Everything that does not need a browser is an exported pure helper, unit tested in
// tests/post_load_run.test.mjs.
//
// Why a fresh browser per run: the loading curtain only happens on a fresh load. What the
// browser profile keeps between runs is the `--profile` choice: `warm` (the default) reuses
// ONE persistent userDataDir across the warm-up and measured runs, so the GPU program cache
// and HTTP cache are warm like a returning player's; `cold` gives every run a fresh temp
// profile (puppeteer's own, removed at close). `--warmup N` runs are discarded before the
// measured repeats (they still land in the JSON, with their runIndex).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLoopbackUrl } from '../lib/loopback_guard.mjs';
import { requireOnlineProfilerCapability } from './capability.mjs';
import { Profiler, profilerBrowserLaunchOptions } from './harness.mjs';
// A namespace import on purpose: buildPreNavigationSeed may be absent from an older
// collector, and a named import of a missing export would fail the whole module at link time.
import * as postLoadCollector from './post_load_collector.mjs';
import {
  aggregateRuns,
  busyWindows,
  censoredMedian,
  median,
  POST_LOAD_HORIZON_MS,
  POST_LOAD_SETTLE_QUIET_MS,
  possiblyVsynced,
  postLoadMetrics,
  samplerCostWindows,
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

/** `--profile`: what the browser profile keeps between runs (see the file header). */
export const POST_LOAD_PROFILES = Object.freeze(['cold', 'warm']);
/** `--intro`: `seen` seeds a returning player (no intro), `play` lets the first-spawn intro run. */
export const POST_LOAD_INTROS = Object.freeze(['seen', 'play']);
/** Discarded warm-up runs before the measured repeats when `--warmup` is not given. */
export const POST_LOAD_DEFAULT_WARMUP = 1;
/** The HUD hidden at the reveal and not back within this long means the intro really played. */
export const POST_LOAD_INTRO_UI_HIDDEN_MS = 1000;
/** The fields every valid run must share with the first valid run (per-run comparability). */
export const POST_LOAD_COMPARABLE_KEYS = Object.freeze([
  'chromiumFlags',
  'browserVersion',
  'gpu',
  'buildKind',
  'fpsCap',
  'input',
  'tier',
  // arrival runs (arrival_run.mjs): the path and the look-around switch are part of the cell
  'path',
  'lookAround',
]);

// ---------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------

/**
 * Validate and normalize the bench options (the CLI flags and runPostLoad's arguments).
 * repeat: an integer >= 1, else 1. warmup: an integer >= 0, else POST_LOAD_DEFAULT_WARMUP.
 * profile defaults to warm, intro to seen; anything else throws. allowDev is true only for
 * true / 'true' / '1'. tierExplicit records whether a tier was asked for at all.
 */
export function normalizePostLoadOptions({ repeat, warmup, profile, intro, allowDev, tier } = {}) {
  const count = (value, fallback, min) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const pick = (value, allowed, fallback, flag) => {
    if (value === undefined || value === null || value === true) return fallback;
    if (!allowed.includes(value)) {
      throw new Error(`post-load --${flag} must be one of ${allowed.join('|')}, got "${value}"`);
    }
    return value;
  };
  const resolvedTier = typeof tier === 'string' && tier ? tier : undefined;
  const resolvedWarmup = count(warmup, POST_LOAD_DEFAULT_WARMUP, 0);
  const resolvedProfile = pick(profile, POST_LOAD_PROFILES, 'warm', 'profile');
  // a warm profile is empty on its first launch, so without a warm-up the first measured run
  // would be cold and the median would mix cache states
  if (resolvedProfile === 'warm' && resolvedWarmup < 1) {
    throw new Error('post-load --profile warm needs --warmup 1 or more');
  }
  return {
    repeat: count(repeat, 1, 1),
    warmup: resolvedWarmup,
    profile: resolvedProfile,
    intro: pick(intro, POST_LOAD_INTROS, 'seen', 'intro'),
    allowDev: allowDev === true || allowDev === 'true' || allowDev === '1',
    tier: resolvedTier,
    tierExplicit: resolvedTier !== undefined,
  };
}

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
 * measured window would count covered frames as live, which makes the run invalid. For an
 * ARRIVAL run the anchor is the arrival's own reveal, so its own curtain precedes the anchor and
 * is never counted; only later ones are. fromMs (arrival runs: the transfer mark) drops every
 * cover-up at or before it from curtainUpMs, so a curtain-less arrival has curtainUpMs null
 * instead of the age of the login curtain (curtainUpFromDocStart stays false then).
 */
export function summarizeCurtain(transitions, anchorAtMs, startedAtMs, laterWindowMs, fromMs) {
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
      .filter(
        (t) =>
          t.event === 'cover-up' &&
          t.atMs <= anchorAtMs &&
          (typeof fromMs !== 'number' || t.atMs > fromMs),
      )
      .map((t) => t.atMs);
    if (preceding.length > 0) {
      curtainUpMs = round1(anchorAtMs - preceding[preceding.length - 1]);
    } else if (typeof fromMs === 'number') {
      curtainUpMs = null; // an arrival with no curtain of its own
    } else {
      curtainUpMs = round1(anchorAtMs - (startedAtMs ?? 0));
      curtainUpFromDocStart = true;
    }
  }
  return { coverUps, reveals, curtainUpMs, curtainUpFromDocStart, laterCoverUps };
}

/**
 * Proof the frame loop was not paced: the cadence snapshot reports no intent, no target, no
 * skips, and was not in auto mode (an absent `auto` is fine). No snapshot at all proves
 * nothing either way: uncapped is null there (validity reason fps-cap-unknown, not fps-capped).
 */
export function fpsCapProof(cadence) {
  if (!cadence || typeof cadence !== 'object') {
    return { uncapped: null, intent: null, targetIntervalMs: null, skipped: null, snapshot: null };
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

/**
 * Whether the first-spawn intro really played: the HUD was hidden at the reveal and did not
 * come back within POST_LOAD_INTRO_UI_HIDDEN_MS of it (a null shownAtMs means it never came
 * back inside the run). null when the collector shipped no UI proof (unknown, not false).
 */
export function introPlayedFrom(ui, revealAtMs) {
  if (!ui || typeof ui !== 'object' || typeof ui.hiddenAtReveal !== 'boolean') return null;
  if (ui.hiddenAtReveal !== true) return false;
  if (ui.shownAtMs === null || ui.shownAtMs === undefined) return true;
  if (!Number.isFinite(ui.shownAtMs) || typeof revealAtMs !== 'number') return null;
  return ui.shownAtMs - revealAtMs > POST_LOAD_INTRO_UI_HIDDEN_MS;
}

/** The first curtain fade end at or after the anchor, as ms after it; null when none known. */
export function fadeEndAfter(fadeEnds, anchorAtMs) {
  if (!Array.isArray(fadeEnds) || typeof anchorAtMs !== 'number') return null;
  const after = fadeEnds.filter((t) => Number.isFinite(t) && t >= anchorAtMs);
  return after.length > 0 ? round1(Math.min(...after) - anchorAtMs) : null;
}

/** The exact URL Profiler.enter navigates to (it builds `/?perf${gfx}${extraQuery}`). */
export function postLoadUrl(gameUrl, tier, extraQuery = POST_LOAD_EXTRA_QUERY) {
  return `${gameUrl}/?perf${tier ? `&gfx=${tier}` : ''}${extraQuery}`;
}

/** One query parameter of a URL (string), or null when absent or the URL does not parse. */
export function queryParam(url, name) {
  try {
    return new URL(String(url)).searchParams.get(name);
  } catch {
    return null;
  }
}

/** The governor the run URL asked for: a number when numeric, the raw string otherwise. */
export function governorFromUrl(url) {
  const raw = queryParam(url, 'governor');
  if (raw === null) return null;
  const n = Number(raw);
  return raw !== '' && Number.isFinite(n) ? n : raw;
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
 * smoke run (unbundled modules), anything else is a bundle. entryScript is the basename of the
 * hashed `index-<hash>.js` or `main-<hash>.js` entry the page loaded (the production build
 * emits `main-<hash>.js`) and entryHash its hash part (the bundle identity); both null when no
 * such script tag exists (a dev server). Null info (the page read failed) leaves everything
 * unknown.
 */
export function shapePageEnvironment(info) {
  if (!info || typeof info !== 'object') {
    return { buildKind: null, gpu: null, entryScript: null, entryHash: null };
  }
  const srcs = Array.isArray(info.scriptSrcs) ? info.scriptSrcs.map(String) : [];
  const entry = srcs.find((src) => /(^|\/)(index|main)-[^/?#]+\.js([?#]|$)/.test(src));
  const entryScript = entry ? (entry.split(/[?#]/)[0].split('/').pop() ?? null) : null;
  return {
    buildKind: srcs.some((src) => src.includes('/@vite/client')) ? 'vite-dev' : 'bundle',
    gpu: typeof info.gpu === 'string' && info.gpu ? info.gpu : null,
    entryScript,
    entryHash: entryScript ? entryScript.replace(/^(index|main)-/, '').replace(/\.js$/, '') : null,
  };
}

/** Page function (self-contained): the `window.__loadProfile` phase summary, or null. */
export function readLoadProfileSummary() {
  const summary = window.__loadProfile?.summary;
  return summary ? JSON.parse(JSON.stringify(summary)) : null;
}

/**
 * Compact a load-profile summary to names and durations only (the phase tree keeps its nesting;
 * counts, start offsets and self times are dropped). null for anything that is not a summary.
 */
export function compactLoadProfile(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const ms = (v) => (Number.isFinite(v) ? round1(v) : null);
  const phase = (p) => {
    const out = { name: String(p?.name ?? ''), ms: ms(p?.ms) };
    const children = Array.isArray(p?.children) ? p.children.map(phase) : [];
    if (children.length > 0) out.children = children;
    return out;
  };
  return {
    totalMs: ms(summary.totalMs),
    unattributedMs: ms(summary.unattributedMs),
    phases: Array.isArray(summary.phases) ? summary.phases.map(phase) : [],
  };
}

const cacheDescription = (profile, warmup) => {
  if (profile === 'warm') {
    return `warm (one persistent profile, ${warmup ?? 0} warm-up run(s) discarded first)`;
  }
  if (profile === 'cold') return 'cold (fresh temp profile)';
  return null;
};

/**
 * Run-level metadata that makes a result reproducible (flags, URL, browser, commit). It is
 * sourced from the FIRST measured run (metadataSource says so); every other valid run is
 * checked against the first valid one per run (validity reason not-comparable).
 */
export function buildPostLoadMetadata({
  mode,
  repeat,
  warmup,
  profile,
  intro,
  allowDev,
  tierExplicit,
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
  entryScript,
  entryHash,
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
    warmup: warmup ?? null,
    profile: profile ?? null,
    intro: intro ?? null,
    allowDev: allowDev === true,
    chromiumFlags: flags,
    vsyncFlagsPresent,
    url,
    fpscap: fpsCap ?? null,
    input: input ?? null,
    desktopUi: input ? input.phoneTouch === false : null,
    governor: governorFromUrl(url),
    headless: typeof headless === 'boolean' ? headless : flags.some((f) => /^--headless/.test(f)),
    vsync: pacing,
    frameRateLimit: pacing,
    evidenceClass: POST_LOAD_EVIDENCE_CLASS,
    cache: cacheDescription(profile, warmup),
    viewport,
    dpr,
    tier: tier ?? 'auto',
    tierExplicit: tierExplicit === true,
    browserVersion: browserVersion ?? null,
    gitHead: gitHead ?? null,
    gitBranch: gitBranch ?? null,
    dirty: typeof dirty === 'boolean' ? dirty : null,
    buildKind: buildKind ?? null,
    entryScript: entryScript ?? null,
    entryHash: entryHash ?? null,
    gpu: gpu ?? null,
    metadataSource: 'first measured run (every valid run is compared to the first valid run)',
  };
}

// A metrics object that carries seriesEndMs (a real postLoadMetrics output) and ends before
// horizon + quiet cannot have seen a full quiet window after the horizon.
const isShortSeries = (m) => {
  if (!Object.hasOwn(m, 'seriesEndMs')) return false;
  if (typeof m.seriesEndMs !== 'number') return true;
  return m.seriesEndMs < (m.horizonMs ?? POST_LOAD_HORIZON_MS) + POST_LOAD_SETTLE_QUIET_MS;
};

const introMismatch = (run) => {
  const wanted = run.policy?.intro;
  if (typeof run.introPlayed !== 'boolean' || !POST_LOAD_INTROS.includes(wanted)) return false;
  return (wanted === 'play') !== run.introPlayed;
};

/**
 * Why a run does not count toward the median. `error` (the run threw) and `no-reveal` are
 * exclusive. Otherwise, in this order: frames-dropped, long-tasks-dropped, phone-touch,
 * fps-capped (proven paced) or fps-cap-unknown (no cadence snapshot), later-cover-up,
 * short-series (seriesEnd < horizon + quiet), vite-dev-build (unless policy.allowDev),
 * intro-mismatch (introPlayed disagrees with policy.intro), possibly-vsynced (a tight interval
 * distribution on a refresh period), not-comparable (comparability.differs is non-empty; see
 * applyComparability). An arrival run (run.arrival, arrival_summary.mjs) also fails with the
 * NAMED reasons in run.arrival.invalidReasons (arrival-not-observed, teleport-not-taken,
 * delve-not-entered, ...), in the no-reveal branch too, so a path that did not take is never
 * measured as a quiet window. Fields a record does not carry are not failures.
 */
export function runValidity(run) {
  const invalidReasons = [];
  if (run.error) {
    invalidReasons.push('error');
  } else if (run.noReveal || !run.metrics) {
    invalidReasons.push('no-reveal');
    for (const reason of run.arrival?.invalidReasons ?? []) invalidReasons.push(reason);
  } else {
    const m = run.metrics;
    if ((run.counts?.framesDropped ?? 0) > 0) invalidReasons.push('frames-dropped');
    if ((run.counts?.longTasksDropped ?? 0) > 0) invalidReasons.push('long-tasks-dropped');
    if (run.input?.phoneTouch === true) invalidReasons.push('phone-touch');
    if (run.fpsCap && typeof run.fpsCap === 'object') {
      if (run.fpsCap.uncapped === false) invalidReasons.push('fps-capped');
      else if (run.fpsCap.uncapped !== true) invalidReasons.push('fps-cap-unknown');
    }
    if ((run.curtain?.laterCoverUps ?? 0) > 0) invalidReasons.push('later-cover-up');
    if (isShortSeries(m)) invalidReasons.push('short-series');
    if (run.buildKind === 'vite-dev' && run.policy?.allowDev !== true) {
      invalidReasons.push('vite-dev-build');
    }
    if (introMismatch(run)) invalidReasons.push('intro-mismatch');
    for (const reason of run.arrival?.invalidReasons ?? []) invalidReasons.push(reason);
    if (possiblyVsynced(m.medianFrameMs, m.iqrFrameMs)) invalidReasons.push('possibly-vsynced');
    if ((run.comparability?.differs?.length ?? 0) > 0) invalidReasons.push('not-comparable');
  }
  return { valid: invalidReasons.length === 0, invalidReasons };
}

/** The run with `valid` and `invalidReasons` (re)computed from its current fields. */
export function withValidity(run) {
  return { ...run, ...runValidity(run) };
}

const comparableValue = (run, key) => {
  if (key === 'fpsCap') {
    const f = run.fpsCap;
    return JSON.stringify(
      f ? [f.uncapped ?? null, f.intent ?? null, f.targetIntervalMs ?? null] : null,
    );
  }
  if (key === 'input') {
    const v = run.input;
    return JSON.stringify(
      v
        ? [
            v.phoneTouch ?? null,
            v.pointerCoarse ?? null,
            v.hoverNone ?? null,
            v.maxTouchPoints ?? null,
          ]
        : null,
    );
  }
  return JSON.stringify(run[key] ?? null);
};

/**
 * Per-run comparability. The reference is the first run that is valid on every other check;
 * every other such run records `comparability: { referenceRunIndex, differs }`, where differs
 * names each POST_LOAD_COMPARABLE_KEYS field that is not equal to the reference's (a non-empty
 * list makes the run not-comparable). Runs already invalid for another reason get null.
 * Idempotent; returns new run objects with validity recomputed.
 */
export function applyComparability(runs) {
  const list = runs ?? [];
  const candidate = (run) => runValidity({ ...run, comparability: null }).valid;
  const refIndex = list.findIndex(candidate);
  return list.map((run, i) => {
    if (refIndex < 0 || !candidate(run)) return withValidity({ ...run, comparability: null });
    const ref = list[refIndex];
    const differs =
      i === refIndex
        ? []
        : POST_LOAD_COMPARABLE_KEYS.filter(
            (key) => comparableValue(run, key) !== comparableValue(ref, key),
          );
    return withValidity({
      ...run,
      comparability: { referenceRunIndex: ref.runIndex ?? refIndex, differs },
    });
  });
}

/**
 * Fold one collector snapshot into a run record. No reveal anchor (for example a resumed
 * online session that never raised the curtain) yields `noReveal: true` with no metrics
 * instead of an error, so a repeat loop keeps its other runs. Every collector field the
 * current collector may not ship yet (ui, curtain.fadeEnds, per-call samplerCalls) is read
 * defensively and reported as unknown (null) when absent.
 */
export function summarizeRun(
  raw,
  { horizonMs = POST_LOAD_HORIZON_MS, marginMs = POST_LOAD_RUN_MARGIN_MS } = {},
) {
  const anchorAtMs = pickAnchorReveal(raw.transitions, raw.gameAtMs);
  const callList = Array.isArray(raw.samplerCalls) ? raw.samplerCalls : null;
  const samplerMs = Number.isFinite(raw.samplerMs)
    ? round1(raw.samplerMs)
    : callList
      ? round1(callList.reduce((acc, c) => acc + (Number.isFinite(c?.ms) ? c.ms : 0), 0))
      : null;
  const counts = {
    frames: raw.frames.length,
    framesDropped: raw.framesDropped,
    longTasks: raw.longTasks.length,
    longTasksDropped: raw.longTasksDropped ?? 0,
    samples: raw.samples.length,
    transitions: raw.transitions.length,
    // the observer's own cost on the page main thread, so a reader can subtract it
    samplerMs,
    samplerCalls: callList
      ? callList.length
      : Number.isFinite(raw.samplerCalls)
        ? raw.samplerCalls
        : null,
  };
  const base = {
    counts,
    curtain: summarizeCurtain(raw.transitions, anchorAtMs, raw.startedAtMs, horizonMs + marginMs),
    cadence: raw.cadence ?? null,
    fpsCap: fpsCapProof(raw.cadence),
    ui: raw.ui ?? null,
  };
  if (anchorAtMs === null) {
    return withValidity({
      ...base,
      noReveal: true,
      anchor: null,
      metrics: null,
      busy: [],
      coverToSettledMs: null,
      fadeEndMs: null,
      samplerWindowsMs: null,
      introPlayed: null,
    });
  }
  const metrics = postLoadMetrics(
    { frameTimestampsMs: raw.frames, revealAtMs: anchorAtMs, longTasks: raw.longTasks },
    { horizonMs },
  );
  const curtainUpMs = base.curtain.curtainUpMs;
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
    busy: busyWindows(raw.samples, anchorAtMs, undefined, metrics.windowFrames),
    // cover-up to settled: the whole wait a player sees, curtain plus post-curtain hitches
    coverToSettledMs:
      typeof curtainUpMs === 'number' && metrics.settled
        ? round1(curtainUpMs + metrics.timeToSettleMs)
        : null,
    fadeEndMs: fadeEndAfter(raw.curtain?.fadeEnds, anchorAtMs),
    samplerWindowsMs: samplerCostWindows(callList, anchorAtMs),
    introPlayed: introPlayedFrom(raw.ui, anchorAtMs),
  });
}

/**
 * Flat, frame-free summary of one mode's runs (medians across the VALID runs, after
 * applyComparability). noRevealRuns and invalidRuns (revealed but failed validity, error runs
 * included; errorRuns counts those) never overlap. The settle and cover-to-settled medians are
 * censored: an unsettled valid run ranks as +Infinity, so the median can be null with
 * settleCensored / coverToSettledCensored true; settledRuns and validRuns always sit beside
 * them. Busy medians skip windows with usable === false.
 */
export function summarizeResult(runs) {
  const annotated = applyComparability(runs ?? []);
  const good = annotated.filter((r) => r.valid);
  const agg = aggregateRuns(good.map((r) => r.metrics));
  const m = agg.median;
  const busyAt = (k, field) =>
    median(
      good.map((r) => {
        const w = r.busy?.[k];
        return w && w.usable !== false ? w[field] : null;
      }),
    );
  const windows = [0, 1, 2];
  const cover = censoredMedian(
    good.map((r) => (r.metrics?.settled === false ? Number.POSITIVE_INFINITY : r.coverToSettledMs)),
  );
  const withReason = (reason) => annotated.filter((r) => r.invalidReasons.includes(reason));
  const cacheStates = {};
  for (const r of good) {
    if (typeof r.cacheState === 'string')
      cacheStates[r.cacheState] = (cacheStates[r.cacheState] ?? 0) + 1;
  }
  return {
    runs: annotated.length,
    validRuns: good.length,
    noRevealRuns: withReason('no-reveal').length,
    invalidRuns: annotated.filter((r) => !r.valid && !r.invalidReasons.includes('no-reveal'))
      .length,
    errorRuns: withReason('error').length,
    settledRuns: agg.settledRuns,
    settleMs: m.timeToSettleMs ?? null,
    settleCensored: agg.settleCensored,
    over50: m.over50 ?? null,
    over100: m.over100 ?? null,
    maxFrameMs: m.maxFrameMs ?? null,
    p99FrameMs: m.p99FrameMs ?? null,
    fpsOverall: m.fpsOverall ?? null,
    fps0to2: m.fps0to2 ?? null,
    fps2to5: m.fps2to5 ?? null,
    fps5to10: m.fps5to10 ?? null,
    longTasks: m.longTaskCount ?? null,
    revealFrameMs: m.revealFrameMs ?? null,
    curtainUpMs: median(good.map((r) => r.curtain?.curtainUpMs)),
    coverToSettledMs: cover.value,
    coverToSettledCensored: cover.censored,
    fadeEndMs: median(good.map((r) => r.fadeEndMs)),
    busyMs: windows.map((k) => busyAt(k, 'totalMs')),
    busyPerSecondMs: windows.map((k) => busyAt(k, 'perSecondMs')),
    busyPerFrameMs: windows.map((k) => busyAt(k, 'perFrameMs')),
    samplerMs: windows.map((k) => median(good.map((r) => r.samplerWindowsMs?.[k]))),
    introPlayedRuns: good.filter((r) => r.introPlayed === true).length,
    cacheStates,
    gameOffsetMs: median(good.map((r) => r.anchor?.gameOffsetMs)),
  };
}

/**
 * The per-mode result object `profile.mjs` prints and writes (label first, as every scenario).
 * runs are the measured runs with comparability and validity applied; warmupRuns are the
 * discarded warm-ups (never part of any median).
 */
export function buildModeResult({ mode, metadata, runs, warmupRuns = [] }) {
  const annotated = applyComparability(runs ?? []);
  const good = annotated.filter((r) => r.valid);
  const agg = aggregateRuns(good.map((r) => r.metrics));
  return {
    label: `post-load-${mode}`,
    scenario: 'post-load',
    mode,
    metadata,
    runs: annotated,
    warmupRuns,
    median: good.length > 0 ? agg.median : null,
    summary: summarizeResult(annotated),
  };
}

const fmt = (x, digits = 1) => (x === null || x === undefined ? '-' : Number(x).toFixed(digits));

/** One-line-per-result printer for profile.mjs (instead of fmtRow, which needs frame/scene data). */
export function formatPostLoadResult(result) {
  const s = result.summary ?? {};
  const meta = result.metadata ?? {};
  const settle =
    s.settleMs === null || s.settleMs === undefined
      ? s.settleCensored
        ? 'unsettled (censored median)'
        : 'unsettled'
      : `${fmt(s.settleMs, 0)}ms`;
  const lines = [
    [
      String(result.label).padEnd(18),
      `runs ${s.runs}${s.noRevealRuns ? ` (noReveal ${s.noRevealRuns})` : ''}${s.invalidRuns ? ` (invalid ${s.invalidRuns})` : ''}${s.errorRuns ? ` (error ${s.errorRuns})` : ''}`,
      `settle ${settle} (${s.settledRuns ?? '?'}/${s.validRuns ?? '?'} settled)`,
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
    `${' '.repeat(18)}  cover-to-settled ${s.coverToSettledCensored ? 'unsettled (censored median)' : `${fmt(s.coverToSettledMs, 0)}ms`}  reveal-frame ${fmt(s.revealFrameMs)}ms  fade-end ${fmt(s.fadeEndMs, 0)}ms  busy/s [${(s.busyPerSecondMs ?? []).map((v) => fmt(v, 0)).join(' ')}]ms  busy/frame [${(s.busyPerFrameMs ?? []).map((v) => fmt(v, 2)).join(' ')}]ms  sampler [${(s.samplerMs ?? []).map((v) => fmt(v, 1)).join(' ')}]ms`,
    `${' '.repeat(18)}  vsync ${meta.vsync ?? '?'} frame-rate-limit ${meta.frameRateLimit ?? '?'} fpscap-uncapped ${meta.fpscap?.uncapped ?? '?'} desktop-ui ${meta.desktopUi ?? '?'} cache ${meta.cache ?? '?'} intro ${meta.intro ?? '?'} tier ${meta.tier ?? '?'}${meta.tierExplicit === false ? ' (not explicit)' : ''}`,
    `${' '.repeat(18)}  evidence ${meta.evidenceClass ?? '?'}  build ${meta.buildKind ?? '?'}${meta.buildKind === 'vite-dev' ? ' (smoke only)' : ''}${meta.entryScript ? ` ${meta.entryScript}` : ''}  gpu ${meta.gpu ?? '?'}  git ${meta.gitHead ? String(meta.gitHead).slice(0, 10) : '?'}${meta.dirty ? ' (dirty)' : ''}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------
// Orchestration (needs a browser)
// ---------------------------------------------------------------------------------------

/**
 * One run in a brand-new browser. The pre-navigation seed (intro policy) and then the
 * collector are registered after launch and BEFORE enter() navigates, so both see document
 * start. enter() runs with postEntry: false so none of the harness's post-entry work (the 1500
 * ms settle sleep, overlay re-dismissal, its own `__prof` collector script, invulnerability)
 * runs inside the measured window. Always closes the browser.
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
  intro = 'seen',
  allowDev = false,
  seedFactory = postLoadCollector.buildPreNavigationSeed,
  log = console.log,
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
  const policy = { intro, allowDev: allowDev === true };
  try {
    await p.launch();
    if (typeof seedFactory === 'function') {
      await p.page.evaluateOnNewDocument(seedFactory({ intro }));
    } else {
      log('post-load: WARNING no buildPreNavigationSeed in the collector; intro policy not seeded');
    }
    await p.page.evaluateOnNewDocument(
      postLoadCollector.installPostLoadCollector,
      collectorOptions,
    );
    await p.enter({ mode, tier, extraQuery, postEntry: false });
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
    let environment = shapePageEnvironment(null);
    try {
      environment = shapePageEnvironment(await p.page.evaluate(readPageEnvironment));
    } catch {
      // the environment read is best effort metadata, never a reason to lose the run
    }
    let loadProfile = null;
    try {
      loadProfile = compactLoadProfile(await p.page.evaluate(readLoadProfileSummary));
    } catch {
      // best effort, like the environment read
    }
    // validity is recomputed here: `input` and the policy only exist once the page was asked
    return withValidity({
      ...summarizeRun(raw, { horizonMs, marginMs }),
      input,
      browserVersion,
      chromiumFlags,
      headless: p.headless === true,
      ...environment,
      loadProfile,
      policy,
      tier: tier ?? null,
      url: postLoadUrl(targets.gameUrl, tier, extraQuery),
      viewport: { width: p.width, height: p.height },
    });
  } finally {
    await p.close();
  }
}

const defaultMakeProfileDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'woc-post-load-'));
const defaultRemoveProfileDir = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // a leftover temp profile is harmless; never fail the bench over it
  }
};

/** The record of a run whose runOnce threw: kept in the set, invalid with reason `error`. */
export function errorRun(error) {
  return {
    error: String(error?.message ?? error),
    noReveal: false,
    metrics: null,
    busy: [],
    curtain: null,
  };
}

/**
 * The multi-run driver for one mode: `warmup` discarded runs, then `repeat` measured runs,
 * each in a fresh browser; medians across the valid measured runs. A run that throws is kept
 * as an `error` run (the set is never discarded). Online mode fails closed before any launch
 * unless the targets are loopback AND the GAME_URL proxy's `/api/status` reports the profiler
 * capability (`checkCapability`). `runOnce`, `checkCapability` and the profile-dir hooks are
 * injectable so the plumbing is testable without a browser.
 */
export async function runPostLoad({
  mode = 'offline',
  tier,
  dpr = 1,
  repeat = 1,
  warmup = POST_LOAD_DEFAULT_WARMUP,
  profile = 'warm',
  intro = 'seen',
  allowDev = false,
  gameUrl,
  server,
  extraQuery = POST_LOAD_EXTRA_QUERY,
  launchOpts = {},
  runOnce = runPostLoadOnce,
  gitInfo = readGitInfo,
  checkCapability = requireOnlineProfilerCapability,
  makeProfileDir = defaultMakeProfileDir,
  removeProfileDir = defaultRemoveProfileDir,
  log = console.log,
} = {}) {
  const targets = resolvePostLoadTargets({ mode, gameUrl, server }); // fail closed before any launch
  const opts = normalizePostLoadOptions({ repeat, warmup, profile, intro, allowDev, tier });
  if (mode === 'online') {
    try {
      await checkCapability(targets.gameUrl);
    } catch (error) {
      throw new Error(`post-load online mode refused: ${error?.message ?? error}`, {
        cause: error,
      });
    }
  }
  if (!opts.tierExplicit) {
    log(
      'post-load: WARNING no --tier given; the auto tier is recorded but not comparable across machines',
    );
  }
  const policy = { intro: opts.intro, allowDev: opts.allowDev };
  const userDataDir = opts.profile === 'warm' ? makeProfileDir() : undefined;
  const total = opts.warmup + opts.repeat;
  const warmupRuns = [];
  const runs = [];
  try {
    for (let i = 0; i < total; i++) {
      const isWarmup = i < opts.warmup;
      // the persistent profile is empty on its first launch, warm from the second on
      const cacheState = opts.profile === 'warm' && i > 0 ? 'warm' : 'cold';
      const which = isWarmup
        ? `warm-up ${i + 1}/${opts.warmup}`
        : `run ${i - opts.warmup + 1}/${opts.repeat}`;
      log(`post-load: ${mode} ${which} (fresh browser, ${cacheState} profile)`);
      let run;
      try {
        run = await runOnce({
          mode,
          tier: opts.tier,
          dpr,
          gameUrl: targets.gameUrl,
          server: targets.server,
          extraQuery,
          launchOpts: userDataDir ? { ...launchOpts, userDataDir } : launchOpts,
          intro: opts.intro,
          allowDev: opts.allowDev,
        });
      } catch (error) {
        run = errorRun(error);
        log(`post-load: ${which} failed, kept as an error run: ${run.error}`);
      }
      const record = withValidity({
        tier: opts.tier ?? null,
        policy,
        ...run,
        runIndex: i,
        warmup: isWarmup,
        cacheState,
      });
      (isWarmup ? warmupRuns : runs).push(record);
    }
  } finally {
    if (userDataDir) removeProfileDir(userDataDir);
  }
  const first = runs[0] ?? {};
  const { gitHead, gitBranch, dirty } = gitInfo();
  const metadata = buildPostLoadMetadata({
    mode,
    repeat: opts.repeat,
    warmup: opts.warmup,
    profile: opts.profile,
    intro: opts.intro,
    allowDev: opts.allowDev,
    tierExplicit: opts.tierExplicit,
    chromiumFlags: first.chromiumFlags,
    url: first.url ?? postLoadUrl(targets.gameUrl, opts.tier, extraQuery),
    tier: opts.tier,
    dpr,
    viewport: first.viewport,
    browserVersion: first.browserVersion,
    gitHead,
    gitBranch,
    dirty,
    buildKind: first.buildKind,
    entryScript: first.entryScript,
    entryHash: first.entryHash,
    gpu: first.gpu,
    headless: first.headless,
    fpsCap: first.fpsCap ?? null,
    input: first.input ?? null,
  });
  if (runs.some((r) => r.input?.phoneTouch)) {
    log('post-load: WARNING the game saw a phone-touch device; this run measured the touch UI');
  }
  return { results: [buildModeResult({ mode, metadata, runs, warmupRuns })] };
}
