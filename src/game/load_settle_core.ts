// The SETTLE curtain's decision core: when a loading screen that waits for the
// world around the player (login, a blocking teleport) may lift, and what its
// progress bar shows meanwhile. Pure and clock-free: the wiring
// (load_settle.ts) hands it the time and one reading of the world-settle
// verdict per frame, and acts on the answer.
//
// THE RULE. The curtain lifts on the first of:
//   - 'settled': the verdict says settled, read on the SECOND poll or later.
//     The landing frame (world_settle_core.ts): reveal keys exist only once a
//     cull has consulted them, and the view candidates and the horizon move in
//     the renderer's frame, so the first poll at a new origin can read settled
//     over a world it has not looked at yet. That poll is never trusted.
//   - 'cap': the cap (ui_effects_profile.ts worldSettleCapMs, about 10 s, or 15 s
//     on constrained devices) has passed. The backstop for a world that never
//     settles; a non-finite clock reading ends the wait the same way.
//   - 'probe-error': the reading could not be taken (the probe threw). The
//     curtain fails OPEN: a broken readiness signal must never hold a loading
//     screen to its cap on every arrival.
//
// THE BAR. The verdict's own progress is against a peak the probe keeps; the
// curtain keeps its own peak of `weightedRemaining` for this run instead, so a
// teleport is measured against its own work and never against the boot's. The
// shown figure is monotone (new work raises the peak, which may lower the raw
// figure: a loading bar that moves backwards reads as broken, so the bar holds
// instead) and is 1 exactly when the run ends.
//
// Registered in UI_PURE_CORES (tests/architecture.test.ts); tested by
// tests/load_settle.test.ts.

/** The settle radius around the player, in yards (the perf readout's,
 *  world_settle_probe.ts WORLD_SETTLE_PERF_RADIUS). Never widen it to the draw
 *  set: a build that did held every High teleport to its cap on far zones, and the
 *  user chose not to wait for them (docs/load-screen-settle/state.md, decision 3). */
export const LOAD_SETTLE_RADIUS_YD = 80;

/** The first poll a 'settled' reading is trusted on (see THE RULE). */
export const LOAD_SETTLE_FIRST_TRUSTED_POLL = 2;

export type LoadSettleEnd = 'settled' | 'cap' | 'probe-error';

/** The two numbers the core reads off a verdict, copied by the caller (the
 *  verdict is the probe's reused scratch). */
export interface LoadSettleReading {
  settled: boolean;
  weightedRemaining: number;
}

/** One curtain's running state, owned by the caller. */
export interface LoadSettleRun {
  readonly startedAtMs: number;
  readonly capMs: number;
  polls: number;
  peakWeighted: number;
  /** 0..1, monotone, 1 once ended. */
  progress: number;
  end: LoadSettleEnd | null;
  /** Time the run ended, or NaN while it runs. */
  endedAtMs: number;
}

const finiteNonNegative = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function createLoadSettleRun(startedAtMs: number, capMs: number): LoadSettleRun {
  return {
    startedAtMs,
    capMs: Number.isFinite(capMs) && capMs > 0 ? capMs : 0,
    polls: 0,
    peakWeighted: 0,
    progress: 0,
    end: null,
    endedAtMs: Number.NaN,
  };
}

function finish(run: LoadSettleRun, end: LoadSettleEnd, nowMs: number): LoadSettleEnd {
  run.end = end;
  run.endedAtMs = nowMs;
  run.progress = 1;
  return end;
}

/**
 * Feed one poll. `reading` is null when the probe could not be read. Returns
 * how the run ended, or null while the curtain should stay up. Once ended, the
 * run keeps its end and further polls change nothing.
 */
export function stepLoadSettle(
  run: LoadSettleRun,
  nowMs: number,
  reading: LoadSettleReading | null,
): LoadSettleEnd | null {
  if (run.end !== null) return run.end;
  run.polls++;
  if (reading === null) return finish(run, 'probe-error', nowMs);
  const remaining = finiteNonNegative(reading.weightedRemaining);
  if (remaining > run.peakWeighted) run.peakWeighted = remaining;
  const raw = run.peakWeighted === 0 || remaining === 0 ? 1 : 1 - remaining / run.peakWeighted;
  // Never 1 while the run is open: a full bar under a screen still up reads as
  // a hang. The end sets it to 1.
  const open = Math.min(raw, 0.99);
  if (open > run.progress) run.progress = open;
  if (reading.settled === true && run.polls >= LOAD_SETTLE_FIRST_TRUSTED_POLL) {
    return finish(run, 'settled', nowMs);
  }
  const elapsed = nowMs - run.startedAtMs;
  if (!(elapsed < run.capMs)) return finish(run, 'cap', nowMs);
  return null;
}

/** The loading-bar percent for `progress` inside the band [from, to]. */
export function loadSettleBandPercent(from: number, to: number, progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  return from + (to - from) * p;
}

/** The loading-bar band the settle wait fills, by arrival. The prewarm before
 *  it owns the band's start: at login 88 to 92 (the bar used to jump from 90 to
 *  100 there); a blocking teleport's bar sits at 96 through its prewarm. */
export const LOGIN_SETTLE_BAND = { from: 92, to: 100 } as const;
export const TELEPORT_SETTLE_BAND = { from: 96, to: 100 } as const;
