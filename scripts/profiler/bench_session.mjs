// The browser session every post-load bench run shares: the post-load runner
// (post_load_run.mjs runPostLoadOnce) and the arrival runner (arrival_run.mjs runArrivalOnce) both
// open ONE fresh headed browser through `withBenchSession`, so a launch arg, a pre-navigation seed
// or a recorded field added here reaches both, and their comparability keys cannot diverge.
//
// The session, in this exact order (the baseline was measured with it; tests/bench_session.test.mjs
// pins both runners to the same launch options and evaluateOnNewDocument sequence):
//   construct the Profiler (anti-throttle + desktop pointer args, headed) -> launch ->
//   pre-navigation seed (intro policy) -> post-load collector -> enter({ postEntry: false }) ->
//   the runner's own body -> close (always).
// The body ends with `session.runFields()`: browser version, the input proof, the page
// environment and the load profile, plus the launch facts, in the run record's field order.
//
// Target resolution (the loopback guard) stays with the caller: this module never talks to a
// server, and resolving before construction keeps "refused before any browser" true.
import { profilerBrowserLaunchOptions } from './harness.mjs';
// A namespace import on purpose: buildPreNavigationSeed may be absent from an older
// collector, and a named import of a missing export would fail the whole module at link time.
import * as postLoadCollector from './post_load_collector.mjs';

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

const round1 = (x) => Math.round(x * 10) / 10;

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

/** The exact URL Profiler.enter navigates to (it builds `/?perf${gfx}${extraQuery}`). */
export function postLoadUrl(gameUrl, tier, extraQuery = POST_LOAD_EXTRA_QUERY) {
  return `${gameUrl}/?perf${tier ? `&gfx=${tier}` : ''}${extraQuery}`;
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

/** Page function (self-contained): the settle curtain's recorded outcomes
 *  (src/game/load_settle.ts `window.__wocLoadSettle`: arrival, end reason, waited ms, cap,
 *  polls, the blockers at the lift), or null on a build without the settle curtain. */
export function readLoadSettleOutcomes() {
  const outcomes = window.__wocLoadSettle;
  return Array.isArray(outcomes) ? JSON.parse(JSON.stringify(outcomes)) : null;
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

/** The Profiler constructor options of a bench browser: headed, anti-throttle, desktop pointer. */
export function benchProfilerOptions({ launchOpts = {}, dpr = 1, targets }) {
  return {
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
  };
}

/**
 * Read the end-of-run page facts (after the runner stopped its collectors): the browser version,
 * the input proof (the game's own phone-touch question), the page environment and the load
 * profile. The environment and load-profile reads are best effort and never lose the run.
 */
async function readSessionTail(p) {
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
  let loadSettle = null;
  try {
    loadSettle = await p.page.evaluate(readLoadSettleOutcomes);
  } catch {
    // best effort, like the environment read
  }
  return { browserVersion, input, environment, loadProfile, loadSettle };
}

/**
 * One fresh bench browser around `body(session)` (see the file header for the order). Options:
 * ProfilerClass, targets ({ gameUrl, server }, already resolved and guarded by the caller), mode,
 * tier, dpr, extraQuery, launchOpts, collectorOptions, intro, allowDev, seedFactory (null or
 * absent: no seed, `onMissingSeed` is called instead). session: { p, chromiumFlags, policy,
 * runFields() } where runFields() reads the end-of-run page facts and returns the shared run
 * record fields in order (input, browserVersion, chromiumFlags, headless, environment,
 * loadProfile, loadSettle, policy, tier, url, viewport). Returns whatever body returns; always
 * closes.
 */
export async function withBenchSession(
  {
    ProfilerClass,
    targets,
    mode,
    tier,
    dpr = 1,
    extraQuery = POST_LOAD_EXTRA_QUERY,
    launchOpts = {},
    collectorOptions = {},
    intro = 'seen',
    allowDev = false,
    seedFactory = postLoadCollector.buildPreNavigationSeed,
    onMissingSeed,
  },
  body,
) {
  const p = new ProfilerClass(benchProfilerOptions({ launchOpts, dpr, targets }));
  const chromiumFlags = effectiveChromiumArgs(p);
  const policy = { intro, allowDev: allowDev === true };
  const runFields = async () => {
    const { browserVersion, input, environment, loadProfile, loadSettle } =
      await readSessionTail(p);
    return {
      input,
      browserVersion,
      chromiumFlags,
      headless: p.headless === true,
      ...environment,
      loadProfile,
      loadSettle,
      policy,
      tier: tier ?? null,
      url: postLoadUrl(targets.gameUrl, tier, extraQuery),
      viewport: { width: p.width, height: p.height },
    };
  };
  try {
    await p.launch();
    if (typeof seedFactory === 'function') {
      await p.page.evaluateOnNewDocument(seedFactory({ intro }));
    } else {
      onMissingSeed?.();
    }
    await p.page.evaluateOnNewDocument(
      postLoadCollector.installPostLoadCollector,
      collectorOptions,
    );
    await p.enter({ mode, tier, extraQuery, postEntry: false });
    return await body({ p, chromiumFlags, policy, runFields });
  } finally {
    await p.close();
  }
}
