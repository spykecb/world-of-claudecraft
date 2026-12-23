// The SETTLE curtain's wiring: holds a loading screen (login, a blocking
// teleport) until the world around the player has settled or the cap passes,
// polling the renderer's world-settle verdict once per animation frame. The
// decisions are load_settle_core.ts's; this module owns the clock, the frame
// source, the settle admission arm and the record of how each wait ended.
//
// The WoW model, online and offline alike: a WoW loading screen holds until the
// client has the world it lands in, while the character is already live on the
// server. Here the same: the server is never told, nothing about the character
// changes, the player is not controllable until the reveal (movement through
// main.ts gameInputReady, every gameplay key through gameplay_input_gate.ts
// loadingCurtainUp), and
// the cap bounds how long a live character can sit behind the screen. The one
// documented difference online is that the world may change around the player
// during the wait (entities arrive with the snapshots), which is exactly what
// the verdict watches.
//
// While it waits it raises the SETTLE arm of the GPU-prep admission
// (arrival_cover.ts setArrivalSettle): under the cover its callers already hold,
// the boot debt then drains behind the arrival's own keys instead of being
// refused for the whole curtain, which is what lets the verdict's compile-debt
// blocker reach zero at all (world_settle_core.ts "COMPILE DEBT").
//
// A HIDDEN TAB keeps the curtain up: no animation frame runs, so no poll is
// taken, exactly as nothing renders. The cap is measured on the wall clock at
// each poll, so the first frame after the tab returns past the cap lifts it.

import {
  arrivalEstablishingShotActive,
  arrivalHeldImminentKeys,
  ENTRY_WAIT_ESTABLISHING_EVENT_KEY,
  ENTRY_WAIT_EVENT_KEY,
  setArrivalSettle,
} from '../render/arrival_cover';
import { gpuPrepNow, recordGpuPrepEvent } from '../render/gpu_prep_events';
import {
  BOOT_LINKS_KIND,
  createLoadSettleRun,
  LOAD_SETTLE_RADIUS_YD,
  LOGIN_SETTLE_BAND,
  type LoadSettleEnd,
  type LoadSettleReading,
  loadSettleArrivalWork,
  loadSettleBandPercent,
  loadSettleShaderWork,
  stepLoadSettle,
  TELEPORT_SETTLE_BAND,
} from './load_settle_core';
import { worldSettleCapMs, worldSettleShaderCapMs } from './ui_effects_profile';

/** Which curtain is waiting: the world entry or a blocking teleport. */
export type LoadSettleArrival = 'login' | 'teleport';

/** The loading screen's line during the wait. `preparingGraphics` while a login waits
 *  on past the cap for shaders (load_settle_core.ts THE LONGER WAIT): a minute with
 *  no reason given reads as a hang. Its text holds for any such wait, not only a
 *  first one: nothing here can tell a new driver from a slow one. */
export type LoadSettleStatus = 'loading.enteringWorld' | 'loading.preparingGraphics';

/** The renderer slice the wait reads (Renderer.worldSettleSnapshot). */
export interface LoadSettleRenderer {
  worldSettleSnapshot(
    radius: number,
    reset?: boolean,
    nearGroundOnly?: boolean,
  ): {
    settled: boolean;
    weightedRemaining: number;
    debtSettled: number;
    bootLinks: number;
    blockers: readonly { kind: string; remaining: number }[];
  };
}

export interface LoadSettleOutcome {
  arrival: LoadSettleArrival;
  end: LoadSettleEnd;
  waitedMs: number;
  /** The cap in force at the lift: the longer one when the wait was extended. */
  capMs: number;
  polls: number;
  /** The blockers still up when the curtain lifted (`kind:remaining`, comma
   *  separated, empty when settled): what the cap had to cut short. */
  blockersAtLift: string;
}

export interface WorldSettleWaitDeps {
  /** Read per poll: a graphics rebuild swaps the live renderer. */
  renderer: () => LoadSettleRenderer;
  online: boolean;
  /** The STATIC device profile (GFX.constrainedMemory / GFX.tightMemory),
   *  never the governor: it picks the cap. */
  tier: { constrainedMemory: boolean; tightMemory: boolean };
  /** Paints the loading-bar percent and the status line (main.ts setLoadingPercent). */
  setPercent: (percent: number, status: LoadSettleStatus) => void;
  /** Injected by tests; default to the GPU-prep clock, requestAnimationFrame,
   *  the real settle arm and the dev console. */
  now?: () => number;
  nextFrame?: (callback: () => void) => void;
  setSettle?: (active: boolean) => void;
  log?: (line: string) => void;
}

/** The event key a wait's outcome rides under (gpu_prep_events `arrival`), the
 *  same prefix the perf beacon's entry-reveal summary reads
 *  (src/game/perf_entry_reveal_core.ts). */
export function loadSettleEventKey(arrival: LoadSettleArrival, establishingShot: boolean): string {
  if (arrival === 'teleport') return `${ENTRY_WAIT_EVENT_KEY}:teleport`;
  return establishingShot ? ENTRY_WAIT_ESTABLISHING_EVENT_KEY : ENTRY_WAIT_EVENT_KEY;
}

const waitedMs = (ms: number): number => (Number.isFinite(ms) && ms > 0 ? ms : 0);

/** How many outcomes the debug record keeps (a login plus a few teleports). */
export const LOAD_SETTLE_OUTCOME_LIMIT = 8;
const outcomes: LoadSettleOutcome[] = [];
// Published from module load, so a capture reads `[]` (a settle build with no
// curtain ended yet) apart from `undefined` (a build without the settle curtain).
(globalThis as { __wocLoadSettle?: readonly LoadSettleOutcome[] }).__wocLoadSettle = outcomes;

/** The last waits' outcomes, oldest first: the bench reads them as
 *  `window.__wocLoadSettle` (scripts/profiler/bench_session.mjs), because the
 *  end reason and the blockers cut short at a cap are what a capture must
 *  attribute. Debug surface only; plain data. */
export function loadSettleOutcomes(): readonly LoadSettleOutcome[] {
  return outcomes;
}

function rememberOutcome(outcome: LoadSettleOutcome): void {
  outcomes.push(outcome);
  if (outcomes.length > LOAD_SETTLE_OUTCOME_LIMIT) outcomes.shift();
  (globalThis as { __wocLoadSettle?: readonly LoadSettleOutcome[] }).__wocLoadSettle = outcomes;
}

/** Test reset for the outcome record. */
export function resetLoadSettleOutcomesForTest(): void {
  outcomes.length = 0;
}

function describeBlockers(
  blockers: readonly { kind: string; remaining: number }[],
  bootLinks: number,
): string {
  // In no queue, so in no blocker: see readShaderWork.
  let out = bootLinks > 0 ? `${BOOT_LINKS_KIND}:${bootLinks}` : '';
  for (const blocker of blockers) {
    out += `${out.length > 0 ? ',' : ''}${blocker.kind}:${blocker.remaining}`;
  }
  return out;
}

/** The shader part of a verdict. The boot's own links still with the driver are in no
 *  queue, so no blocker names them; they are arrival work all the same. A list that
 *  cannot be read is no reason to wait longer, nor a broken probe. */
function readShaderWork(
  into: LoadSettleReading,
  blockers: readonly { kind: string; remaining: number }[],
  bootLinks: number,
): void {
  into.shaderWork = into.arrivalWork = 0;
  try {
    into.shaderWork = loadSettleShaderWork(blockers) + bootLinks;
    into.arrivalWork = loadSettleArrivalWork(blockers) + bootLinks;
  } catch {
    // Both stay 0.
  }
}

/**
 * Wait for the world around the player to settle, or for the cap. Never
 * rejects: a probe that throws ends the wait at once ('probe-error'), so the
 * curtain always lifts. The caller holds the arrival cover for the duration.
 */
export function waitForWorldSettle(
  deps: WorldSettleWaitDeps & { arrival: LoadSettleArrival; nearGroundOnly?: boolean },
): Promise<LoadSettleOutcome> {
  const now = deps.now ?? gpuPrepNow;
  const nextFrame =
    deps.nextFrame ??
    ((callback: () => void): void => {
      requestAnimationFrame(() => callback());
    });
  const setSettle = deps.setSettle ?? setArrivalSettle;
  const log = deps.log ?? ((line: string): void => console.info(line));
  const band = deps.arrival === 'login' ? LOGIN_SETTLE_BAND : TELEPORT_SETTLE_BAND;
  const capMs = worldSettleCapMs(deps.tier);
  const establishingShot = arrivalEstablishingShotActive();
  // Only a login may wait longer for shaders: a teleport or a door is mid-play.
  const shaderCapMs = deps.arrival === 'login' ? worldSettleShaderCapMs(deps.tier) : 0;
  const run = createLoadSettleRun(now(), capMs, shaderCapMs);
  const reading: LoadSettleReading = { settled: false, weightedRemaining: 0, shaderWork: 0 };
  // The last poll's blockers, described only at the lift (the verdict is reused
  // scratch, so the description is built before any later poll could reuse it).
  let blocked: readonly { kind: string; remaining: number }[] = [];
  let links = 0;
  let warned = false;
  // The bar repaints only when its rounded percent or its status moves: the loading screen
  // writes the DOM on every call, and the wait polls once per frame.
  let paintedPercent = Number.NaN;
  let paintedStatus: LoadSettleStatus | null = null;
  const paint = (percent: number): void => {
    const rounded = Math.round(percent);
    const status: LoadSettleStatus =
      run.extended && run.end === null ? 'loading.preparingGraphics' : 'loading.enteringWorld';
    if (rounded === paintedPercent && status === paintedStatus) return;
    paintedPercent = rounded;
    paintedStatus = status;
    deps.setPercent(percent, status);
  };
  // While the run is open the painted bar stays below full: the loading screen
  // rounds the percent, and 99.6 painted as 100 is the full bar under a screen
  // still up that the core's 0.99 clamp exists to prevent.
  const openCeiling = band.to - 1;
  setSettle(true);
  return new Promise<LoadSettleOutcome>((resolve) => {
    let finished = false;
    const done = (end: LoadSettleEnd): void => {
      // Once only: a frame source that registered a poll and then threw would
      // otherwise end the run twice and drop another owner's settle arm.
      if (finished) return;
      finished = true;
      let outcome: LoadSettleOutcome = {
        arrival: deps.arrival,
        end,
        waitedMs: waitedMs(run.endedAtMs - run.startedAtMs),
        capMs: run.capMs,
        polls: run.polls,
        blockersAtLift: '',
      };
      try {
        setSettle(false);
      } catch (err) {
        console.warn('Load settle arm release failed', err);
      }
      try {
        if (end !== 'settled')
          outcome = { ...outcome, blockersAtLift: describeBlockers(blocked, links) };
        rememberOutcome(outcome);
      } catch (err) {
        console.warn('Load settle outcome record failed', err);
      }
      try {
        paint(band.to);
      } catch (err) {
        console.warn('Load settle progress failed', err);
      }
      try {
        recordGpuPrepEvent({
          kind: 'arrival',
          key: loadSettleEventKey(deps.arrival, establishingShot),
          ageMs: outcome.waitedMs,
          units: run.capMs,
          totalRoots: arrivalHeldImminentKeys(),
          detail: end,
        });
        // Dev channel, English on purpose (like [load-profile]).
        log(
          `[load-settle] ${deps.arrival} ${end} ${Math.round(outcome.waitedMs)}ms ` +
            `cap=${run.capMs} polls=${run.polls} online=${deps.online}` +
            (outcome.blockersAtLift ? ` blockers=${outcome.blockersAtLift}` : ''),
        );
      } catch (err) {
        console.warn('Load settle report failed', err);
      }
      // The curtain must always lift, whatever the record above did.
      resolve(outcome);
    };
    const poll = (): void => {
      let ok = true;
      try {
        // The first poll starts a new run in the probe: its progress peak and
        // the perf readout restart, so a teleport is not read against the boot.
        const verdict = deps
          .renderer()
          .worldSettleSnapshot(
            LOAD_SETTLE_RADIUS_YD,
            run.polls === 0,
            deps.nearGroundOnly === true,
          );
        // The verdict is the probe's reused scratch: copy before the next poll.
        reading.settled = verdict.settled;
        reading.weightedRemaining = verdict.weightedRemaining;
        reading.debtSettled = verdict.debtSettled;
        blocked = verdict.blockers;
        links = verdict.bootLinks;
        if (shaderCapMs > 0) readShaderWork(reading, blocked, verdict.bootLinks);
      } catch (err) {
        ok = false;
        if (!warned) {
          warned = true;
          console.warn('World settle probe failed; lifting the curtain', err);
        }
      }
      const end = stepLoadSettle(run, now(), ok ? reading : null);
      if (end !== null) {
        done(end);
        return;
      }
      try {
        paint(Math.min(openCeiling, loadSettleBandPercent(band.from, band.to, run.progress)));
      } catch (err) {
        console.warn('Load settle progress failed', err);
      }
      schedule();
    };
    // A frame source that cannot be armed ends the wait like a broken probe:
    // the curtain must always lift.
    const schedule = (): void => {
      try {
        nextFrame(poll);
      } catch (err) {
        console.warn('Load settle frame source failed; lifting the curtain', err);
        done(stepLoadSettle(run, now(), null) ?? 'probe-error');
      }
    };
    // The first poll waits for a frame: the wait starts before the renderer has
    // run a frame for this curtain (see the landing frame in the core).
    schedule();
  });
}

/** Bind the session-wide inputs once (main.ts), so each curtain only names its
 *  arrival, and whether it skips the wait for far ground (an instance door). */
export function createWorldSettleWait(
  deps: WorldSettleWaitDeps,
): (arrival: LoadSettleArrival, nearGroundOnly?: boolean) => Promise<LoadSettleOutcome> {
  return (arrival, nearGroundOnly) => waitForWorldSettle({ ...deps, arrival, nearGroundOnly });
}
