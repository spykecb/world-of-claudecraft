// World settle probe: gathers the read-only readiness evidence the renderer already owns
// into one `WorldSettleInputs`, judges it with the pure core and hands back the verdict.
// Nothing here mutates the renderer or the world, and nothing runs unless a caller polls, so
// there is no per-frame cost while no one asks. `perfStats()` is one such caller on every
// session (the forensics sample, the headroom poll): it reads `stats`, cached for
// WORLD_SETTLE_STATS_CACHE_MS, so even a per-frame reader walks at most once a second.
//
// The radius is capped in practice by the view candidate scan: it collects missing views only
// out to the renderer's view create range, so a radius past that range counts no more of them.
//
// Near-zero allocation per poll: the inputs, the verdict and the lane counters are reused
// scratch owned by the probe, and every count is a loop or a getter over state that already
// exists. The one allocation is the generator `arrivalHeldKeys` walks the gate registry with.
// The returned verdict is that scratch (see world_settle_core.ts: do not hold it across polls);
// `worldSettlePerfStats` is the one allocating copy, for `perfStats()` and the dev overlay.
//
// The sources are handed over once by the renderer as closures and plain objects, so this
// module needs no renderer import and a unit test drives it with fakes. Reads that have no
// public renderer accessor (the view candidates, the view map, the prepared zone set) come in
// as closures; the queues and trackers come in as the objects whose counters were added in
// this phase (`pendingByLane`, `heldKeys`, `isActive`, `pendingCount`, `inFlightCount`).
import { arrivalHeldKeys } from './arrival_cover';
import { assetLoadCounts, createAssetLoadCounts } from './assets/loader';
import { createGpuLanePending, type GpuLanePending } from './background_gpu_queue';
import { characterStreamPending } from './characters/assets';
import { islandIsolationActive, islandScopeStreamsZone } from './island_isolation_core';
import { bootCompileLinks } from './prewarm_compile_submission_core';
import {
  createWorldSettleVerdict,
  judgeWorldSettle,
  resetWorldSettle,
  type WorldSettleInputs,
  type WorldSettleVerdict,
} from './world_settle_core';
import { distanceSqToZone } from './zone_streaming';

/** A zone rectangle as the streaming policy reads it (a structural `ZoneDef`). */
export interface SettleZone {
  id: string;
  zMin: number;
  zMax: number;
  xMin?: number;
  xMax?: number;
}

/** The four LIVE_VIEW gated swaps of an entity view: its own build, a mount (a gated attach), a
 *  visual-key swap (race, skin) and a lazy form rig. Any one unresolved keeps the view pending. */
export interface SettleView {
  compilePending: boolean;
  mountCompilePending: boolean;
  visualCompilePending: boolean;
  /** The form rig root behind its gate, or null (truthy while pending). */
  formCompilePending: unknown;
}

/** `Z` is the host's own zone record, so `zoneSettled` reads it with its real type, no cast. */
export interface WorldSettleSources<Z extends SettleZone = SettleZone> {
  gpuQueue: {
    pendingByLane(out: GpuLanePending): GpuLanePending;
    settledDebtUnits(): number;
  };
  farBakeLane: { readonly pending: number };
  horizon: {
    isActive(): boolean;
    currentHoldReason(): string;
    /** Rings the horizon still has to open (weighs its blocker); absent reads 1. */
    remainingSteps?(): number;
  };
  /** Whether the host advances the horizon this frame. Inside an instance it is frozen and
   *  hides nothing, so a ring left open outside must not hold that arrival. */
  horizonLive(): boolean;
  /** Interior builds owed to a player at the origin, scheduled or not. */
  delveInteriors: { owedAt(x: number, z: number): number };
  staticInteriors: { owedAt(x: number, z: number): number };
  /** The last ranked missing-view list (at most a few frames stale; see view_candidate_scan_core). */
  viewCandidates(): ArrayLike<{ d2: number }>;
  /** Every live view; a view whose LIVE_VIEW compile gate is unresolved reads `compilePending`. */
  views(): ReadonlyMap<number, SettleView>;
  /** The active world's zone rectangles. */
  zones(): readonly Z[];
  /** Whether a zone no longer needs preparing: prepared, or refused by the residency filter. */
  zoneSettled(zone: Z): boolean;
  /** The point the ring and the view radius are measured from. */
  origin(): { x: number; z: number };
  farVistaReady(): boolean;
  /** The Phase 5 streaming readouts (absent on a host with no streaming lane: grass and
   *  placed assets then read 0). */
  streaming?: StreamingSettleSources;
}

/**
 * What the warm-radius drain reports to the verdict, each an O(1) readout of work the system
 * itself still has to do inside its own ring:
 * - `grassPending`: grass chunks inside the grass window not yet built.
 * - `placedAssetsPending`: placed-asset slots inside the stream radius not yet resident.
 */
export interface StreamingSettleSources {
  grassPending(): number;
  placedAssetsPending(): number;
}

export type { WorldSettleVerdict };

export interface WorldSettleProbe {
  /**
   * Judge the world inside `radius` yards of the origin now. Returns the probe's own verdict
   * scratch, overwritten by the next call. Near allocation-free (see the header). The progress
   * peak of THIS verdict belongs to the curtain that polls it; `stats` never touches it.
   * `nearGroundOnly` drops the wait for ground past the open ring (an instance door).
   */
  snapshot(radius: number, nearGroundOnly?: boolean): WorldSettleVerdict;
  /** Forget the progress peaks, the curtain's and the perf readout's (a new load or teleport
   *  starts a new run of work). */
  reset(): void;
  /**
   * The dev readout `perfStats()` carries: a plain copy (one object shared by every caller
   * while it is cached, so callers treat it as read-only), judged on a verdict of its own
   * (so every perf reader cannot move the curtain's peak) and cached for
   * `WORLD_SETTLE_STATS_CACHE_MS`, because perfStats has several callers (1 Hz sampler,
   * forensics, the headroom poll, a per-frame dev trace) and the walk is wasted at that rate.
   * `reset` resets that verdict too and drops the cached copy, so its progress follows the
   * same run as the curtain's.
   */
  stats(radius: number): WorldSettlePerfStats;
}

/** A cached `stats()` is served this long before the walk runs again. */
export const WORLD_SETTLE_STATS_CACHE_MS = 1000;

/** Yards the dev overlay and `perfStats` judge by: the view create range the renderer streams
 *  entity views in (ENTITY_DRAW_RANGE), the ring a player can see creatures arrive in. */
export const WORLD_SETTLE_PERF_RADIUS = 80;

/** Missing view candidates whose squared distance is inside the radius. Pure. */
export function countCandidatesWithin(
  candidates: ArrayLike<{ d2: number }>,
  radius: number,
): number {
  const radiusSq = radius * radius;
  let n = 0;
  for (let i = 0; i < candidates.length; i++) if (candidates[i].d2 <= radiusSq) n++;
  return n;
}

/** Views with any LIVE_VIEW gated swap unresolved. Pure; a plain loop over the map. */
export function countCompilePending(views: ReadonlyMap<number, SettleView>): number {
  let n = 0;
  for (const view of views.values()) {
    if (
      view.compilePending ||
      view.mountCompilePending ||
      view.visualCompilePending ||
      view.formCompilePending
    ) {
      n++;
    }
  }
  return n;
}

/**
 * Zones whose rectangle reaches within `radius` of the origin and are not settled. Mirrors the
 * streaming scope (the Proving Shore streams alone) without its allocating helpers. A zone the
 * Drakelands kit lane is holding is NOT excluded here: it stays pending until prepared, which
 * is honest, and a curtain's own cap is the backstop (recorded as an open item for Phase 5).
 */
export function countZonesPending<Z extends SettleZone>(
  zones: readonly Z[],
  isSettled: (zone: Z) => boolean,
  x: number,
  z: number,
  radius: number,
): number {
  const radiusSq = radius * radius;
  const isolated = islandIsolationActive(x, z);
  let n = 0;
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i];
    if (isolated && !islandScopeStreamsZone(zone.id)) continue;
    if (distanceSqToZone(zone, x, z) > radiusSq) continue;
    if (!isSettled(zone)) n++;
  }
  return n;
}

export function createWorldSettleProbe<Z extends SettleZone>(
  sources: WorldSettleSources<Z>,
): WorldSettleProbe {
  const lanes = createGpuLanePending();
  const loads = createAssetLoadCounts();
  const verdict = createWorldSettleVerdict();
  const statsVerdict = createWorldSettleVerdict();
  let statsAtMs = Number.NEGATIVE_INFINITY;
  let statsCache: WorldSettlePerfStats | null = null;
  let statsRadius = Number.NaN;
  const inputs: WorldSettleInputs = {
    gpu: {
      bootResume: 0,
      background: 0,
      tailPiece: 0,
      bootDebt: 0,
      visiblePrewarm: 0,
      liveView: 0,
      actionableView: 0,
      waitingTails: 0,
      debtTails: 0,
    },
    farBakeLanePending: 0,
    revealKeysHeld: 0,
    viewsMissing: 0,
    liveGatesPending: 0,
    assetDemandPending: 0,
    characterStreamPending: 0,
    zonesPending: 0,
    grassChunksPending: 0,
    placedAssetsPending: 0,
    horizonActive: false,
    horizonRingsLeft: 0,
    horizonHoldReason: 'inactive',
    nearGroundOnly: false,
    farVistaReady: true,
    delveInteriorsPending: 0,
    staticInteriorsInFlight: 0,
  };
  /** Fill the scratch inputs from the sources and judge them into `into`. */
  const judge = (
    radius: number,
    into: WorldSettleVerdict,
    nearGroundOnly = false,
  ): WorldSettleVerdict => {
    inputs.nearGroundOnly = nearGroundOnly;
    sources.gpuQueue.pendingByLane(lanes);
    const gpu = inputs.gpu;
    gpu.bootResume = lanes.bootResume;
    gpu.background = lanes.background;
    gpu.tailPiece = lanes.tailPiece;
    gpu.bootDebt = lanes.bootDebt;
    gpu.visiblePrewarm = lanes.visiblePrewarm;
    gpu.liveView = lanes.liveView;
    gpu.actionableView = lanes.actionableView;
    gpu.waitingTails = lanes.waitingTails;
    gpu.debtTails = lanes.debtTails;
    inputs.farBakeLanePending = sources.farBakeLane.pending;
    inputs.revealKeysHeld = arrivalHeldKeys();
    inputs.viewsMissing = countCandidatesWithin(sources.viewCandidates(), radius);
    inputs.liveGatesPending = countCompilePending(sources.views());
    assetLoadCounts(loads);
    inputs.assetDemandPending = loads.demandWaiting + loads.demandActive;
    inputs.characterStreamPending = characterStreamPending();
    const origin = sources.origin();
    // The near ring only, never the visible-zone lane's queue (world_settle_core.ts STREAMING
    // INPUTS): a farther zone is idle-paced scenery the lane keeps building after the reveal.
    inputs.zonesPending = countZonesPending(
      sources.zones(),
      sources.zoneSettled,
      origin.x,
      origin.z,
      radius,
    );
    inputs.grassChunksPending = sources.streaming?.grassPending() ?? 0;
    inputs.placedAssetsPending = sources.streaming?.placedAssetsPending() ?? 0;
    inputs.horizonActive = sources.horizonLive() && sources.horizon.isActive();
    inputs.horizonRingsLeft = sources.horizon.remainingSteps?.() ?? 1;
    inputs.horizonHoldReason = sources.horizon.currentHoldReason();
    inputs.farVistaReady = sources.farVistaReady();
    inputs.delveInteriorsPending = sources.delveInteriors.owedAt(origin.x, origin.z);
    inputs.staticInteriorsInFlight = sources.staticInteriors.owedAt(origin.x, origin.z);
    const boot = bootCompileLinks();
    into.debtSettled = sources.gpuQueue.settledDebtUnits() + boot.finished;
    into.bootLinks = boot.inFlight;
    return judgeWorldSettle(inputs, into);
  };
  return {
    snapshot: (radius, nearGroundOnly) => judge(radius, verdict, nearGroundOnly),
    reset() {
      // Both peaks belong to the run that just ended, the overlay's included: a smaller run after
      // a big boot would otherwise read near 100% from its first poll.
      resetWorldSettle(verdict);
      resetWorldSettle(statsVerdict);
      statsCache = null;
    },
    stats(radius) {
      const at = performance.now();
      if (statsCache && radius === statsRadius && at - statsAtMs < WORLD_SETTLE_STATS_CACHE_MS) {
        return statsCache;
      }
      statsAtMs = at;
      statsRadius = radius;
      statsCache = worldSettlePerfStats(judge(radius, statsVerdict), radius);
      return statsCache;
    },
  };
}

/** The dev-facing readout `perfStats()` carries: a fresh plain object, never the live scratch. */
export interface WorldSettlePerfStats {
  radius: number;
  settled: boolean;
  progress: number;
  blockers: { kind: string; remaining: number }[];
}

export function worldSettlePerfStats(
  verdict: WorldSettleVerdict,
  radius: number,
): WorldSettlePerfStats {
  return {
    radius,
    settled: verdict.settled,
    progress: verdict.progress,
    blockers: verdict.blockers.map((b) => ({ kind: b.kind, remaining: b.remaining })),
  };
}
