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
//     A LOGIN that still has shaders to prepare at the cap goes on (THE LONGER
//     WAIT below).
//   - 'probe-error': the reading could not be taken (the probe threw). The
//     curtain fails OPEN: a broken readiness signal must never hold a loading
//     screen to its cap on every arrival.
//
// THE LONGER WAIT. A driver that has never seen the game's shaders cannot prepare
// them in 10 s, and what the curtain leaves over freezes the first seconds of play
// (docs/load-screen-settle/progress.md, "Low login freeze, attribution"). So a run
// given a `shaderCapMs` above its cap, with shader work left at the cap, waits on
// until the world settles, that second cap passes, or the shader work has made no
// progress for LOAD_SETTLE_STALL_MS: a stuck link must not hold the screen a minute.
// Progress is any of:
//   - a boot unit finished (`debtSettled`): the debt runs mostly one unit at a time, so
//     its count reads 1 from the first of some hundred units to the last;
//   - fewer ARRIVAL shaders than at the last poll (`arrivalWork`, every kind but the
//     entity views, though a view's link tail counts here): a ring of six is progress six times;
//   - a new low of all shader work, or a jump of LOAD_SETTLE_NEW_BATCH above it. The views
//     count only here, because they come and go as players walk past in a busy hub. The
//     landing poll sets no low: it has not looked at the world yet.
// Far ground ticking down is not progress. A burst of views of that size every few seconds
// can hold a stuck login to the second cap, which is what that cap is for.
// The stall is measured in POLLED time: a hidden tab polls nothing and prepares
// little, so its gap counts as one short poll, never as a stall.
// Whether shader work is left is asked at the cap, of the last LOAD_SETTLE_SHADER_GAP_MS
// of POLLED time and not of one instant: between two units nothing is queued, and one driver
// stall can swallow seconds. The last rings open only
// after the debt is paid and bring shaders of their own, so a moment without any
// is not the end of them. A login held only by far ground still lifts at the cap.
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

/** How long the remaining work may stand still in the longer wait. Twice the
 *  longest single driver stall measured with cold shaders (7.5 s). */
export const LOAD_SETTLE_STALL_MS = 15_000;

/** A rise this far above the low is new shader work, not a neighbour's bounce. */
export const LOAD_SETTLE_NEW_BATCH = 8;

/** Shader work seen this shortly before the cap still counts as left at it. */
export const LOAD_SETTLE_SHADER_GAP_MS = 1_000;

/** The most one gap between polls may add to the stall. */
export const LOAD_SETTLE_POLL_CREDIT_MS = 1_000;

/** The verdict's blockers that are shaders waiting for the driver
 *  (world_settle_core.ts WORLD_SETTLE_KINDS). */
export const LOAD_SETTLE_SHADER_KINDS: readonly string[] = [
  'actionable-view',
  'live-view-gate',
  'reveal-keys',
  'visible-prewarm',
  'tail-piece',
  'compile-debt',
];

/** What an outcome calls the boot's own links, which are in no queue and so no blocker. */
export const BOOT_LINKS_KIND = 'boot-links';

/** Of those, the ones that belong to entities, which walk in and out of range. */
const VIEW_KINDS: readonly string[] = ['actionable-view', 'live-view-gate'];

const finiteNonNegative = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function loadSettleShaderWork(
  blockers: readonly { kind: string; remaining: number }[],
): number {
  let work = 0;
  for (const b of blockers) {
    if (LOAD_SETTLE_SHADER_KINDS.includes(b.kind)) work += finiteNonNegative(b.remaining);
  }
  return work;
}

/** The shader work that only shrinks by being done (see THE LONGER WAIT). */
export function loadSettleArrivalWork(
  blockers: readonly { kind: string; remaining: number }[],
): number {
  return loadSettleShaderWork(blockers.filter((b) => !VIEW_KINDS.includes(b.kind)));
}

export type LoadSettleEnd = 'settled' | 'cap' | 'probe-error';

/** The numbers the core reads off a verdict, copied by the caller (the
 *  verdict is the probe's reused scratch). */
export interface LoadSettleReading {
  settled: boolean;
  weightedRemaining: number;
  /** Shader items still waiting for the driver (`loadSettleShaderWork`). */
  shaderWork?: number;
  /** The part of it that is not entity views (`loadSettleArrivalWork`). */
  arrivalWork?: number;
  /** Boot shader units finished so far (WorldSettleVerdict.debtSettled). */
  debtSettled?: number;
}

/** One curtain's running state, owned by the caller. */
export interface LoadSettleRun {
  readonly startedAtMs: number;
  /** The cap in force: raised once, to `shaderCapMs`, by the longer wait. */
  capMs: number;
  /** 0 when this run may not wait longer. */
  readonly shaderCapMs: number;
  extended: boolean;
  /** The lowest shader work seen, the last arrival work, the boot units finished, and
   *  the polled time since any of them last moved. */
  shaderLow: number;
  arrivalWork: number;
  debtSettled: number;
  stalledMs: number;
  /** Polled time since a poll last saw shader work. */
  shaderlessMs: number;
  polledAtMs: number;
  polls: number;
  peakWeighted: number;
  /** 0..1, monotone, 1 once ended. */
  progress: number;
  end: LoadSettleEnd | null;
  /** Time the run ended, or NaN while it runs. */
  endedAtMs: number;
}

export function createLoadSettleRun(
  startedAtMs: number,
  capMs: number,
  shaderCapMs = 0,
): LoadSettleRun {
  return {
    startedAtMs,
    capMs: finiteNonNegative(capMs),
    shaderCapMs: finiteNonNegative(shaderCapMs),
    extended: false,
    shaderLow: Number.POSITIVE_INFINITY,
    arrivalWork: 0,
    debtSettled: 0,
    stalledMs: 0,
    shaderlessMs: Number.POSITIVE_INFINITY,
    polledAtMs: startedAtMs,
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
  const shaderWork = finiteNonNegative(reading.shaderWork ?? 0);
  const gap = finiteNonNegative(nowMs - run.polledAtMs);
  run.polledAtMs = nowMs;
  const debtSettled = finiteNonNegative(reading.debtSettled ?? 0);
  const arrivalWork = finiteNonNegative(reading.arrivalWork ?? 0);
  const lowMoved =
    run.polls >= LOAD_SETTLE_FIRST_TRUSTED_POLL &&
    (shaderWork < run.shaderLow || shaderWork >= run.shaderLow + LOAD_SETTLE_NEW_BATCH);
  if (lowMoved) run.shaderLow = shaderWork;
  const workMoved = lowMoved || arrivalWork < run.arrivalWork;
  run.arrivalWork = arrivalWork;
  const credit = Math.min(gap, LOAD_SETTLE_POLL_CREDIT_MS);
  run.shaderlessMs = shaderWork > 0 ? 0 : run.shaderlessMs + credit;
  if (workMoved || debtSettled !== run.debtSettled) run.stalledMs = 0;
  else run.stalledMs += credit;
  run.debtSettled = debtSettled;
  const elapsed = nowMs - run.startedAtMs;
  const moving = run.stalledMs < LOAD_SETTLE_STALL_MS;
  if (elapsed < run.capMs) return run.extended && !moving ? finish(run, 'cap', nowMs) : null;
  const shadersLeft = run.shaderlessMs <= LOAD_SETTLE_SHADER_GAP_MS;
  if (!run.extended && moving && shadersLeft && elapsed < run.shaderCapMs) {
    run.extended = true;
    run.capMs = run.shaderCapMs;
    return null;
  }
  return finish(run, 'cap', nowMs);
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
