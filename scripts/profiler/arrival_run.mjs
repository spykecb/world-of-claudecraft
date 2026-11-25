// Arrival bench orchestration: ONE fresh-browser arrival run (`runArrivalOnce`) and the
// multi-run driver (`runArrival`) behind `node scripts/profile.mjs arrival --path P`.
// It reuses the post-load protocol wholesale (warm-up, warm/cold profile, loopback and capability
// guards, run validity, comparability) by handing runPostLoad its own `runOnce`; the page half is
// arrival_probe.mjs, the anchors and windows are arrival_core.mjs / arrival_summary.mjs.
//
// Per run (every path except login): fresh headed browser, login with enter({ postEntry: false }),
// wait ARRIVAL_LOGIN_QUIET_MS after the login reveal so the login cost is NOT in the arrival window,
// prerequisites (level, profiler invulnerability), the unmeasured setup steps (each followed by a
// quiet wait), then ONE evaluate that takes the mark, resets the perf ring and issues the command.
// The run is complete when the observed anchor is horizon + margin old (and, with a look-around,
// the walk ended a margin ago). Dev commands only ever reach a LOOPBACK server
// (resolvePostLoadTargets refuses anything else before a browser launches).

import {
  ARRIVAL_CURTAIN_GRACE_MS,
  ARRIVAL_JUMP_YD,
  ARRIVAL_LOGIN_QUIET_MS,
  ARRIVAL_PLAYER_LEVEL,
  ARRIVAL_SETUP_QUIET_MS,
  arrivalSeriesNeedMs,
  arrivalSpec,
  chooseArrivalAnchor,
  lookAroundPlan,
} from './arrival_core.mjs';
import {
  buildArrivalDoneExpression,
  buildArrivalProbeExpression,
  buildQuietWaitExpression,
  buildStepTookExpression,
} from './arrival_probe.mjs';
import { summarizeArrivalResult, summarizeArrivalRun } from './arrival_summary.mjs';
import { Profiler } from './harness.mjs';
import * as postLoadCollector from './post_load_collector.mjs';
import { aggregateRuns, POST_LOAD_HORIZON_MS } from './post_load_metrics.mjs';
import {
  applyComparability,
  buildAnchorWaitExpression,
  compactLoadProfile,
  effectiveChromiumArgs,
  POST_LOAD_ANTI_THROTTLE_ARGS,
  POST_LOAD_DESKTOP_POINTER_ARGS,
  POST_LOAD_EXTRA_QUERY,
  POST_LOAD_LOAD_ALLOWANCE_MS,
  POST_LOAD_PHONE_TOUCH_QUERY,
  POST_LOAD_RUN_MARGIN_MS,
  POST_LOAD_WAIT_POLL_MS,
  postLoadUrl,
  readLoadProfileSummary,
  readPageEnvironment,
  resolvePostLoadTargets,
  runPostLoad,
  shapePageEnvironment,
  withValidity,
} from './post_load_run.mjs';

/** Quiet time after the level / invulnerability prerequisites, before the first setup step. */
export const ARRIVAL_PREREQ_QUIET_MS = 5000;
/** Pause after an unmeasured step, so a curtain it raises is up before the quiet check. */
export const ARRIVAL_STEP_GRACE_MS = 2500;
/** How long an unmeasured setup step has to take effect (a blocking curtain can take a while). */
export const ARRIVAL_STEP_TIMEOUT_MS = 45000;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The probe options the page gets (also recorded in the run metadata). */
export function arrivalProbeOptions(plan = lookAroundPlan()) {
  return {
    jumpYd: ARRIVAL_JUMP_YD,
    graceMs: ARRIVAL_CURTAIN_GRACE_MS,
    orbitMs: plan.orbitMs,
    walkYd: plan.walkYd,
    walkMaxMs: plan.walkMaxMs,
  };
}

/**
 * How long the page-side wait may take: the series need (horizon, look-around worst case,
 * margin) plus the load allowance for a slow curtain, plus the settle allowance a setup step may
 * have spent. Login look-around starts about LOGIN_LOOK_DELAY_MS after the reveal at the latest.
 */
export const LOGIN_LOOK_DELAY_MS = 2000;
export function arrivalWaitTimeoutMs({ horizonMs, marginMs, lookAround, plan }) {
  const need = arrivalSeriesNeedMs({
    horizonMs,
    marginMs,
    lookAround: lookAround ? { ...plan, startOffsetMs: LOGIN_LOOK_DELAY_MS } : null,
  });
  return need + POST_LOAD_LOAD_ALLOWANCE_MS;
}

/** The metadata block every arrival result carries on top of the post-load metadata. */
export function arrivalMetadataExtras({ path, lookAround, plan, horizonMs, marginMs }) {
  return {
    scenario: 'arrival',
    path,
    lookAround: lookAround === true,
    lookAroundPlan: lookAround
      ? {
          orbitMs: plan.orbitMs,
          walkYd: plan.walkYd,
          walkMaxMs: plan.walkMaxMs,
          segments:
            'orbit = [anchor, anchor + orbitMs] standing still, yaw 360 deg; walk = [orbit end, walk end] forward until walkYd or walkMaxMs; lookAround = both; the primary window stays (0, horizonMs] from the anchor and CONTAINS them',
          horizonExtension:
            'the run lasts until the walk ended plus the settle quiet window, so every segment is covered even when it ends after the primary horizon',
        }
      : null,
    anchors: {
      transfer: 'the mark taken in the same evaluate that issues the command (null for login)',
      observed:
        'first curtain reveal after the mark when a curtain rose, else the first detected change (delveRun identity, dungeonEntrySeq, position jump over 30 yd); login: the load reveal',
      windows: 'metrics are reported for the observed-anchored AND the transfer-anchored window',
      curtainGraceMs: ARRIVAL_CURTAIN_GRACE_MS,
    },
    horizonMs,
    marginMs,
    loginQuietMs: path === 'login' ? null : ARRIVAL_LOGIN_QUIET_MS,
    setupQuietMs: ARRIVAL_SETUP_QUIET_MS,
    playerLevel: path === 'login' ? null : ARRIVAL_PLAYER_LEVEL,
  };
}

/** Drive one unmeasured setup step and wait until it took effect and the page is quiet again. */
async function runSetupStep(p, step, { log, sleep }) {
  const pre = await p.page.evaluate(() => window.__wocArrival.snapshot());
  const res = await p.page.evaluate((s) => window.__wocArrival.run(s), step);
  if (!res.ok) throw new Error(`setup step ${step.type} failed: ${res.info ?? 'unknown'}`);
  await p.page.waitForFunction(buildStepTookExpression(step, pre), {
    timeout: ARRIVAL_STEP_TIMEOUT_MS,
    polling: 200,
  });
  await sleep(ARRIVAL_STEP_GRACE_MS);
  const sinceAtMs = await p.page.evaluate(() => performance.now());
  await p.page.waitForFunction(buildQuietWaitExpression(ARRIVAL_SETUP_QUIET_MS, sinceAtMs), {
    timeout: ARRIVAL_STEP_TIMEOUT_MS + ARRIVAL_SETUP_QUIET_MS,
    polling: 500,
  });
  log?.(`arrival: setup ${step.type} done`);
}

/**
 * One arrival run in a brand-new browser (see the file header). `ProfilerClass`, the seed
 * factory and `log` are injectable so the plumbing is testable without a browser.
 */
export async function runArrivalOnce({
  path = 'teleport',
  lookAround = false,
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
  sleep = realSleep,
  horizonMs = POST_LOAD_HORIZON_MS,
  marginMs = POST_LOAD_RUN_MARGIN_MS,
  plan = lookAroundPlan(),
}) {
  const spec = arrivalSpec(path);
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
  const login = path === 'login';
  const timeoutMs = arrivalWaitTimeoutMs({ horizonMs, marginMs, lookAround, plan });
  try {
    await p.launch();
    if (typeof seedFactory === 'function') {
      await p.page.evaluateOnNewDocument(seedFactory({ intro }));
    }
    await p.page.evaluateOnNewDocument(
      postLoadCollector.installPostLoadCollector,
      collectorOptions,
    );
    await p.enter({ mode, tier, extraQuery, postEntry: false });
    await p.page.evaluate(
      buildArrivalProbeExpression(arrivalProbeOptions(plan), chooseArrivalAnchor),
    );

    const waitDone = async (cfg, waitTimeout) => {
      try {
        await p.page.waitForFunction(buildArrivalDoneExpression(cfg), {
          timeout: waitTimeout,
          polling: POST_LOAD_WAIT_POLL_MS,
        });
      } catch (error) {
        // the run is summarized as it stands (no anchor reads as arrival-not-observed)
        if (error?.name !== 'TimeoutError') throw error;
      }
    };

    if (login) {
      // the look-around starts only after the load curtain has lifted: enter() can return before
      // the reveal, and an orbit or walk under the curtain would be measured as covered frames
      let lookStarted = false;
      if (lookAround) {
        try {
          await p.page.waitForFunction(buildAnchorWaitExpression(0), {
            timeout: timeoutMs,
            polling: POST_LOAD_WAIT_POLL_MS,
          });
          await p.page.evaluate(() => window.__wocArrival.startLookNow());
          lookStarted = true;
        } catch (error) {
          // never revealed: no look-around starts, and the run reads as no-reveal
          if (error?.name !== 'TimeoutError') throw error;
        }
      }
      try {
        await p.page.waitForFunction(buildAnchorWaitExpression(horizonMs + marginMs), {
          timeout: timeoutMs,
          polling: POST_LOAD_WAIT_POLL_MS,
        });
      } catch (error) {
        if (error?.name !== 'TimeoutError') throw error;
      }
      if (lookStarted) {
        await waitDone({ checkAnchor: false, lookAround: true, marginMs }, timeoutMs);
      }
    } else {
      // login cost must not land in the arrival window
      try {
        await p.page.waitForFunction(buildAnchorWaitExpression(ARRIVAL_LOGIN_QUIET_MS), {
          timeout: timeoutMs,
          polling: POST_LOAD_WAIT_POLL_MS,
        });
      } catch (error) {
        if (error?.name !== 'TimeoutError') throw error;
        throw new Error('arrival: the login reveal never aged past the quiet window');
      }
      await p.page.evaluate(() => window.__wocArrival.dismissOverlays());
      // prerequisites: level 14 (delve minLevel 12) and the profiler-only invulnerability
      const lv = await p.page.evaluate(
        (level) => window.__wocArrival.run({ type: 'level', level }),
        ARRIVAL_PLAYER_LEVEL,
      );
      if (!lv.ok) throw new Error(`arrival: setting the level failed: ${lv.info ?? 'unknown'}`);
      await p._startProfilerInvulnerability();
      await sleep(ARRIVAL_PREREQ_QUIET_MS);
      for (const step of spec.setup) await runSetupStep(p, step, { log, sleep });
      await p.page.evaluate(() => window.__wocArrival.dismissOverlays());
      // the mark, the perf reset and the command share ONE evaluate
      await p.page.evaluate((cmd, opts) => window.__wocArrival.begin(cmd, opts), spec.command, {
        lookAround,
      });
      await waitDone({ needMs: horizonMs + marginMs, marginMs, lookAround }, timeoutMs);
    }
    // the collector stops first: the probe's final gpuPrep read must not land in a recorded frame
    const raw = await p.page.evaluate(() => window.__wocPostLoad.stop());
    const probe = await p.page.evaluate(() => window.__wocArrival.stop());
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
      // best effort metadata
    }
    let loadProfile = null;
    try {
      loadProfile = compactLoadProfile(await p.page.evaluate(readLoadProfileSummary));
    } catch {
      // best effort
    }
    return withValidity({
      ...summarizeArrivalRun(raw, probe, { path, lookAround, horizonMs, marginMs }),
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

/**
 * The multi-run driver for one cell (path x look-around x tier): runPostLoad's protocol (warm-up,
 * profile, capability handshake, error runs kept) with this module's runOnce, then the arrival
 * result shape. Returns { results: [one result] }.
 */
export async function runArrival({
  path = 'teleport',
  lookAround = false,
  runOnce = runArrivalOnce,
  ...rest
} = {}) {
  arrivalSpec(path); // an unknown path fails before anything launches
  const plan = lookAroundPlan();
  const { results } = await runPostLoad({
    ...rest,
    runOnce: (args) => runOnce({ ...args, path, lookAround, plan }),
  });
  const base = results[0];
  const withPath = (r) => ({ path, lookAround, ...r });
  const runs = applyComparability((base.runs ?? []).map(withPath));
  const warmupRuns = (base.warmupRuns ?? []).map(withPath);
  const metadata = {
    ...base.metadata,
    ...arrivalMetadataExtras({
      path,
      lookAround,
      plan,
      horizonMs: POST_LOAD_HORIZON_MS,
      marginMs: POST_LOAD_RUN_MARGIN_MS,
    }),
  };
  const good = runs.filter((r) => r.valid);
  return {
    results: [
      {
        label: `arrival-${path}-${base.mode}${lookAround ? '-look' : ''}`,
        scenario: 'arrival',
        path,
        lookAround,
        mode: base.mode,
        metadata,
        runs,
        warmupRuns,
        median: good.length > 0 ? aggregateRuns(good.map((r) => r.metrics)).median : null,
        summary: summarizeArrivalResult(runs),
      },
    ],
  };
}
