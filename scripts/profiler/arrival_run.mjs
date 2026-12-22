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
import { POST_LOAD_EXTRA_QUERY, withBenchSession } from './bench_session.mjs';
import { Profiler } from './harness.mjs';
import * as postLoadCollector from './post_load_collector.mjs';
import { aggregateRuns, POST_LOAD_HORIZON_MS } from './post_load_metrics.mjs';
import {
  applyComparability,
  buildAnchorWaitExpression,
  POST_LOAD_LOAD_ALLOWANCE_MS,
  POST_LOAD_RUN_MARGIN_MS,
  POST_LOAD_WAIT_POLL_MS,
  resolvePostLoadTargets,
  runPostLoad,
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
    walkHeading: plan.walkHeading ?? null,
  };
}

/**
 * How long the page-side wait may take: the series need (horizon, look-around worst case,
 * margin) plus the load allowance for a slow curtain, plus the settle allowance a setup step may
 * have spent. This is a TIMEOUT size only, never a timing: a login look-around starts when the
 * harness sees the observed load reveal (the age-0 anchor wait after enter() returns), and an
 * arrival look-around starts at the observed anchor, page side. LOGIN_LOOK_DELAY_MS is the
 * latest that start was observed after the reveal: enter() returns 0.8 to 5.5 s after it on the
 * Low tier (Phase 2 baseline), arrivals start within 1.9 s of their anchor. The real offset is
 * recorded per run (look.startOffsetMs); a later start only spends the load allowance.
 */
export const LOGIN_LOOK_DELAY_MS = 6000;
export function arrivalWaitTimeoutMs({ horizonMs, marginMs, lookAround, plan }) {
  const need = arrivalSeriesNeedMs({
    horizonMs,
    marginMs,
    lookAround: lookAround ? { ...plan, startOffsetMs: LOGIN_LOOK_DELAY_MS } : null,
  });
  return need + POST_LOAD_LOAD_ALLOWANCE_MS;
}

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * The per-run walk record: requestedYd, coveredYd (the path the walk covered, per-frame steps;
 * null when the walk never began), heading (the first heading in radians, sim convention 0 = +z)
 * with headingSource (away-from:<templateId> | facing | camera | none), faced (the controller took
 * the heading) and turns (how often a stall turned it). null without a started look-around.
 */
export function walkRecordFrom(look, requestedYd) {
  if (!look || typeof look !== 'object') return null;
  return {
    requestedYd,
    coveredYd: Number.isFinite(look.walkedYd) ? round1(look.walkedYd) : null,
    heading: Number.isFinite(look.heading) ? Math.round(look.heading * 1000) / 1000 : null,
    headingSource: look.headingSource ?? null,
    faced: look.faced === true,
    turns: Array.isArray(look.turns) ? look.turns.length : 0,
  };
}

/**
 * nearDungeonExit of a run: the probe's reading after a dungeon-enter arrival (true / false, null
 * when the entity table was unreadable); null on every other path.
 */
export function arrivalNearDungeonExit(probe, path) {
  if (path !== 'dungeon-enter') return null;
  const v = probe?.nearDungeonExit;
  return typeof v === 'boolean' ? v : null;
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
          walkHeadingPinned: plan.walkHeading ?? null,
          walkHeading: Number.isFinite(plan.walkHeading)
            ? 'pinned at walkHeadingPinned radians (--walk-heading); a walk that covers under 2 yd in 750 ms still turns (+90, -90, 180 deg, at most 3 times); coveredYd is the path walked'
            : 'away from the nearest door/exit entity within 40 yd, else the arrival facing; a walk that covers under 2 yd in 750 ms turns (+90, -90, 180 deg, at most 3 times); coveredYd is the path walked',
          horizonExtension:
            'the run lasts until the walk ended plus the settle quiet window, so every segment is covered even when it ends after the primary horizon',
        }
      : null,
    anchors: {
      transfer: 'the mark taken in the same evaluate that issues the command (null for login)',
      observed:
        'first curtain reveal after the mark when a curtain rose, else the first detected change (delveRun identity, dungeonEntrySeq (offline only: the online mirror does not carry it), position jump over 30 yd); login: the load reveal',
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
  const login = path === 'login';
  const timeoutMs = arrivalWaitTimeoutMs({ horizonMs, marginMs, lookAround, plan });
  const session = {
    ProfilerClass,
    targets,
    mode,
    tier,
    dpr,
    extraQuery,
    launchOpts,
    collectorOptions,
    intro,
    allowDev,
    seedFactory,
  };
  return withBenchSession(session, async ({ p, runFields }) => {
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
    const fields = await runFields();
    return withValidity({
      ...summarizeArrivalRun(raw, probe, { path, lookAround, horizonMs, marginMs }),
      walk: lookAround ? walkRecordFrom(probe?.look, plan.walkYd) : null,
      nearDungeonExit: arrivalNearDungeonExit(probe, path),
      ...fields,
    });
  });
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
  walkHeading = null,
  ...rest
} = {}) {
  arrivalSpec(path); // an unknown path fails before anything launches
  const plan = lookAroundPlan({ walkHeading });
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
