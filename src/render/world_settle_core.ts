// World settle verdict: the pure answer to "is the world around the player
// ready?". The load screen, the arrival curtain and the post-load probe each
// need the same question answered from the same evidence, and the evidence is
// scattered across the GPU work queue, the reveal gates, the view candidate
// scan, the asset load queues, zone streaming, the entry horizon, the far
// vista and the interior builds. This core takes ONE flat snapshot of those
// counts (`WorldSettleInputs`, filled by a host adapter that owns the reads)
// and returns a verdict: settled or not, which blockers remain in pipeline
// order, and a 0..1 progress figure.
//
// SETTLE RULE. The world is settled iff the blocker list is empty. Two inputs
// are IGNORED ON PURPOSE and never become blockers:
//   - `gpu.background`: a cosmetic lane that legitimately never ends. The
//     background shader corpus record starts 25 s after the reveal and refills
//     the BACKGROUND lane, and the preview, spirit and scenery detail lanes
//     ride it too, so waiting on it would never return.
//   - `gpu.bootResume`: the arrival cover refuses BOOT_RESUME and BACKGROUND
//     by design (`cover-not-arrival`), so a curtain that waited on them would
//     deadlock behind work it forbids itself to run.
// Their touch and upload pieces ride TAIL_PIECE, but the queue counts every
// gate piece in its GATE's lane (`GpuWorkRunOptions.settleLane`), so a cosmetic
// gate's tail lands in these two ignored fields and never in `tail-piece`;
// `gpu.tailPiece` is therefore the work queued at TAIL_PIECE in its own right.
// RELEASED TAILS (driver links in flight) are counted by the lane they belong to:
// an arrival or gate tail joins `tail-piece` (`gpu.waitingTails`), and the boot
// debt's own tails (the resume's debt pieces release theirs) join `compile-debt`
// (`gpu.debtTails`), so a curtain cut short by its cap names the debt it waited
// on instead of blaming the arrival.
// Crowd prefetch is not an input at all: it is background work that is never
// awaited by design and can take minutes.
//
// COMPILE DEBT IS A BLOCKER THE COVER REFUSES. `gpuPrepCoverAdmits` also refuses
// BOOT_DEBT under an arrival cover (`cover-not-arrival`), and a refused unit stays
// pending, so `compile-debt` cannot reach 0 while only the arrival cover is up.
// That is deliberate: draining the post-reveal debt wave behind the curtain is the
// whole point of the feature, so the verdict must see it. The curtain that waits on
// `settled` (src/game/load_settle.ts) therefore raises the SETTLE admission arm
// (arrival_cover.ts setArrivalSettle, gpu_prep_budget_core.ts
// gpuPrepSettleCoverAdmits), which runs the debt once the arrival keys have
// drained; a curtain that waited on this verdict without that arm would idle to
// its cap. This core cannot know the cover state, so it does not hide the lane.
//
// INPUTS THAT CAN OUTLAST THE WORLD'S OWN READINESS. None of these is excluded here
// (an exclusion would be a false settle); the host's curtain cap is the backstop:
//   - 'view-missing': a candidate whose build keeps failing sits out its retry
//     cooldown and stays in the ranked list.
//   - 'far-bake': the far bake lane is world-wide, not radius-limited, and refills
//     as bodies cross the far band in a crowded hub.
//   - 'character-stream': the post-entry creature stream is bulk on constrained
//     profiles and can take minutes.
//   - 'horizon': a 'frame' hold on slow hardware lasts until frame time recovers.
//   - 'far-vista': never ready if the vista bake fails.
//   - 'reveal-keys': counts every held key across every gate, with no radius,
//     and a key still COLD (noted but never requested) counts as held.
//   - 'live-view-gate': the view flags are read over every live view, with no
//     radius, and a view gate's timeout is diagnostic only, so a link that never
//     settles holds its flag.
//   - a paused GPU queue drains no lane.
//
// THE LANDING FRAME. Reveal keys exist only once a cull has consulted them, and
// the view candidate list and the horizon advance in the renderer's frame, so a
// poll taken before one frame has run at a new origin can read settled over a
// world it has not looked at yet. A curtain polls from the second frame at the
// new origin onward (src/game/load_settle_core.ts LOAD_SETTLE_FIRST_TRUSTED_POLL);
// this core cannot see frames.
// 'delve-interior' and 'static-interior' count the builds in flight OR the ones the
// player's own dungeon or delve still owes, whichever is larger, so an interior nothing
// has scheduled yet never reads as "no work" (delve_arrival.ts and
// static_interior_tracker.ts `owedAt`).
//
// STREAMING INPUTS (Phase 5). Behind the settle curtain every streaming system builds toward
// the tier's warm ring (warm_radius_core.ts). The verdict waits for the zones inside the probe
// radius (terrain, water and zone features build per zone), grass chunks inside the grass
// window, and placed-asset slots inside an authored map's stream radius. Views keep the probe
// radius (the create range), and the horizon weighs by the rings it still has to open. It does
// NOT wait for the farther zones the visible-zone lane still has queued: each is seconds of
// idle-paced building, and holding a teleport for them ran every curtain to its cap without
// removing a single visible hitch (docs/load-screen-settle/progress.md, Phase 5). No input of
// their own, on purpose: decals
// (every pick builds in the frame it lands), water (it rides the zone prepare), city clutter
// (one synchronous rebuild per 5 yd of camera travel) and the blade carpets (a fixed pool whose
// matrices fill at the fast-refill budget in a few covered frames; cosmetic, and a carpet that
// is still filling draws the blades it has).
//
// HORIZON RULE. The entry horizon blocks (counted per ring left, at least 1) iff it is active
// AND its hold reason is not 'inactive' or 'complete'. Every other reason
// ('compile-debt', 'terrain', 'frame', 'stabilizing', 'advanced', and any
// reason string this core has not heard of) blocks while the horizon is
// active: an unknown reason means the horizon has not said it is done, and the
// safe direction is to keep waiting, never to settle early. An inactive
// horizon never blocks whatever its reason string says.
// `nearGroundOnly` is the one exemption: the curtain of a player back outdoors where they
// entered an instance does not wait on a 'terrain' hold (ground past the open ring). That
// scenery was already drawn, and the wait ran the curtain to its cap. Every other landing
// keeps the wait: without it the rings opened in view (progress.md, Phase 7).
//
// BAD READINGS. Every count is clamped on the way in: a negative, NaN or
// infinite reading is treated as 0. A bad probe therefore never invents a
// blocker (a negative count cannot cancel another kind's work either, since
// each kind is judged alone) and never reports negative progress. The price is
// that a broken probe reads as "no work here"; the host's own timeout is the
// backstop for a world that never settles, not this core.
//
// PROGRESS and the peak. The core keeps no history and takes no clock. All
// running state lives in the CALLER-OWNED verdict: `weightedRemaining` is the
// sum of weight * remaining over the current blockers, and `peakWeighted` is
// the largest `weightedRemaining` any `judgeWorldSettle` call has seen on that
// verdict since `resetWorldSettle`. Progress is
// `worldSettleProgress(weightedRemaining, peakWeighted)`, a pure function of
// those two numbers: 1 when settled or when the peak is 0, otherwise
// 1 - remaining / peak, clamped to 0..1. For a fixed peak, draining work never
// lowers progress. When NEW work arrives the peak rises with it, so progress
// may drop (honest: there is more to do than there was); it never exceeds 1.
// The probe or curtain that owns the verdict decides when to reset the peak
// (a new load, a new teleport).
//
// The verdict is allocation-free after `createWorldSettleVerdict`: the
// blockers array and one blocker object per kind are reused across calls.
// A blocker object read from a previous call is overwritten by the next, so a
// reader copies what it needs before judging again.
//
// Pure core contract: no three import, no DOM, no clocks, no randomness.
// Registered in RENDER_PURE_CORES (tests/architecture.test.ts); tested by
// tests/world_settle_core.test.ts.

/** Blocker kinds in pipeline-importance order: what the player stands on and
 *  reacts to first, bulk and cosmetic readiness last. */
export const WORLD_SETTLE_KINDS = [
  'actionable-view',
  'view-missing',
  'live-view-gate',
  'reveal-keys',
  'visible-prewarm',
  'tail-piece',
  'compile-debt',
  'far-bake',
  'asset-demand',
  'character-stream',
  'zones',
  'grass',
  'placed-assets',
  'horizon',
  'far-vista',
  'delve-interior',
  'static-interior',
] as const;

export type WorldSettleBlockerKind = (typeof WORLD_SETTLE_KINDS)[number];

/** Relative cost of one work unit of each kind, in plain units where one
 *  queued GPU piece is 1. They only weigh blockers against each other for the
 *  progress figure; they are not milliseconds and not a tuned curve. */
export const WORLD_SETTLE_WEIGHTS: Readonly<Record<WorldSettleBlockerKind, number>> = {
  // one queued GPU piece, the unit everything else is priced against
  'actionable-view': 1,
  // a missing view costs a build plus its compile gate
  'view-missing': 3,
  // one queued live unit (a gate is also a view flag: see the max rule below)
  'live-view-gate': 1,
  // a held reveal key is a link piece plus its touch tail
  'reveal-keys': 2,
  'visible-prewarm': 1,
  'tail-piece': 1,
  'compile-debt': 1,
  // one far bake unit is one queue piece
  'far-bake': 1,
  // a demand load is a fetch plus a decode
  'asset-demand': 2,
  // a streamed character load is a fetch plus a decode
  'character-stream': 2,
  // a zone prepare is a build of a whole zone's features
  zones: 8,
  // one grass chunk is one budgeted build slice
  grass: 1,
  // one placed-asset slot is a single instance add, a fraction of a queued piece
  'placed-assets': 0.1,
  // one horizon step is a ring advance plus its terrain handoff (counted per ring left)
  horizon: 2,
  // the far vista is a bake pass plus its first draw
  'far-vista': 2,
  // an interior module is a build plus its attach gate
  'delve-interior': 4,
  'static-interior': 4,
};

export interface WorldSettleInputs {
  gpu: {
    bootResume: number;
    background: number;
    tailPiece: number;
    bootDebt: number;
    visiblePrewarm: number;
    liveView: number;
    actionableView: number;
    /** Released non-debt, non-cosmetic tails in flight (GpuLanePending.waitingTails). */
    waitingTails: number;
    /** Released BOOT_DEBT tails in flight: counted under compile-debt. */
    debtTails: number;
  };
  /** SerialGateLane.pending. */
  farBakeLanePending: number;
  /** ALL non-warm reveal keys. */
  revealKeysHeld: number;
  /** Missing view candidates inside the probe radius. */
  viewsMissing: number;
  /** Views whose LIVE_VIEW compile gate is unresolved. */
  liveGatesPending: number;
  /** Demand-class asset loads waiting plus active. */
  assetDemandPending: number;
  /** Background character-stream loads outstanding. */
  characterStreamPending: number;
  /** Zones inside the probe radius not yet prepared (never the visible-zone lane's outer
   *  queue; see STREAMING INPUTS). */
  zonesPending: number;
  /** Grass chunks queued or building inside the grass warm radius (foliage settle readout). */
  grassChunksPending: number;
  /** Placed-asset slots inside the stream radius not yet resident (authored maps only). */
  placedAssetsPending: number;
  horizonActive: boolean;
  /** Rings the entry horizon still has to open (EntryDetailHorizonAdmission.remainingSteps).
   *  Weighs the horizon blocker only; a blocking horizon always counts at least 1. */
  horizonRingsLeft: number;
  /** 'inactive' | 'compile-debt' | 'terrain' | 'frame' | 'stabilizing' | 'advanced' | 'complete' */
  horizonHoldReason: string;
  /** An instance door's curtain: ground past the open ring never holds it (HORIZON RULE). */
  nearGroundOnly: boolean;
  farVistaReady: boolean;
  delveInteriorsPending: number;
  staticInteriorsInFlight: number;
}

export interface WorldSettleBlocker {
  kind: WorldSettleBlockerKind;
  /** Work units left for this kind (the far vista counts 1, the horizon its rings left). */
  remaining: number;
}

export interface WorldSettleVerdict {
  settled: boolean;
  /** 0..1, from `worldSettleProgress(weightedRemaining, peakWeighted)`. */
  progress: number;
  /** Blockers in WORLD_SETTLE_KINDS order. Reused: do not hold across calls. */
  blockers: WorldSettleBlocker[];
  /** Sum of weight * remaining over the current blockers. */
  weightedRemaining: number;
  /** Running peak of weightedRemaining since the last reset (caller-owned state). */
  peakWeighted: number;
  /** Boot shader units finished so far: the queue's settledDebtUnits plus the links the
   *  prewarm submitted itself. Written by the probe and not judged: it tells a caller that
   *  a standing count is moving. */
  debtSettled: number;
  /** Links the prewarm submitted itself and the driver still holds
   *  (prewarm_compile_submission_core.ts bootCompileLinks). Not judged either: they are in
   *  no queue, and only the horizon waits on some of them. */
  bootLinks: number;
  /** One reusable blocker object per kind, indexed like WORLD_SETTLE_KINDS. Internal. */
  pool: WorldSettleBlocker[];
}

const KIND_WEIGHTS: readonly number[] = WORLD_SETTLE_KINDS.map((k) => WORLD_SETTLE_WEIGHTS[k]);

const IDX_ACTIONABLE = 0;
const IDX_VIEW_MISSING = 1;
const IDX_LIVE_GATE = 2;
const IDX_REVEAL_KEYS = 3;
const IDX_VISIBLE_PREWARM = 4;
const IDX_TAIL_PIECE = 5;
const IDX_COMPILE_DEBT = 6;
const IDX_FAR_BAKE = 7;
const IDX_ASSET_DEMAND = 8;
const IDX_CHARACTER_STREAM = 9;
const IDX_ZONES = 10;
const IDX_GRASS = 11;
const IDX_PLACED_ASSETS = 12;
const IDX_HORIZON = 13;
const IDX_FAR_VISTA = 14;
const IDX_DELVE_INTERIOR = 15;
const IDX_STATIC_INTERIOR = 16;

/** A fresh, unjudged verdict: not settled, progress 0, no blockers. */
export function createWorldSettleVerdict(): WorldSettleVerdict {
  const pool: WorldSettleBlocker[] = [];
  for (let i = 0; i < WORLD_SETTLE_KINDS.length; i++) {
    pool.push({ kind: WORLD_SETTLE_KINDS[i], remaining: 0 });
  }
  return {
    settled: false,
    progress: 0,
    blockers: [],
    weightedRemaining: 0,
    peakWeighted: 0,
    debtSettled: 0,
    bootLinks: 0,
    pool,
  };
}

/** Forget the running peak and return the verdict to its unjudged state. */
export function resetWorldSettle(out: WorldSettleVerdict): WorldSettleVerdict {
  out.settled = false;
  out.progress = 0;
  out.blockers.length = 0;
  out.weightedRemaining = 0;
  out.peakWeighted = 0;
  return out;
}

/** 1 when settled (no remaining work) or when no work was ever seen (peak 0),
 *  otherwise 1 - remaining / peak clamped to 0..1. Non-finite readings count
 *  as 0 work. Pure: the same two numbers always give the same answer. */
export function worldSettleProgress(
  weightedRemaining: number,
  peakWeightedRemaining: number,
): number {
  const remaining =
    weightedRemaining > 0 && Number.isFinite(weightedRemaining) ? weightedRemaining : 0;
  const peak =
    peakWeightedRemaining > 0 && Number.isFinite(peakWeightedRemaining) ? peakWeightedRemaining : 0;
  if (peak === 0 || remaining === 0) return 1;
  const progress = 1 - remaining / peak;
  return progress < 0 ? 0 : progress > 1 ? 1 : progress;
}

function clampCount(n: number): number {
  return n > 0 && Number.isFinite(n) ? n : 0;
}

function addBlocker(out: WorldSettleVerdict, kindIndex: number, remaining: number): void {
  if (remaining <= 0) return;
  const blocker = out.pool[kindIndex];
  blocker.remaining = remaining;
  out.blockers.push(blocker);
  out.weightedRemaining += KIND_WEIGHTS[kindIndex] * remaining;
}

/**
 * Judge one snapshot into the caller-owned verdict. Zero allocation after the
 * verdict was created. Raises `out.peakWeighted` to the largest weighted
 * remainder seen (see the PROGRESS note at the top) and returns `out`.
 */
export function judgeWorldSettle(
  inputs: WorldSettleInputs,
  out: WorldSettleVerdict,
): WorldSettleVerdict {
  const gpu = inputs.gpu;
  out.blockers.length = 0;
  out.weightedRemaining = 0;

  addBlocker(out, IDX_ACTIONABLE, clampCount(gpu.actionableView));
  addBlocker(out, IDX_VIEW_MISSING, clampCount(inputs.viewsMissing));
  // A live-view gate shows up twice: as queued LIVE_VIEW units (gpu.liveView, one per
  // material group piece, and imminent reveal pieces ride that lane too) and as a flag
  // on its view (liveGatesPending, one per view). The units and the views are different
  // units of work, so they cannot be summed or compared exactly; the larger of the two
  // keeps `settled` honest (either side open blocks) and avoids the worst double count.
  // Progress still counts some work twice (an imminent reveal piece is also in
  // `reveal-keys`); `settled` is unaffected, since every input must reach 0 anyway.
  addBlocker(
    out,
    IDX_LIVE_GATE,
    Math.max(clampCount(gpu.liveView), clampCount(inputs.liveGatesPending)),
  );
  addBlocker(out, IDX_REVEAL_KEYS, clampCount(inputs.revealKeysHeld));
  addBlocker(out, IDX_VISIBLE_PREWARM, clampCount(gpu.visiblePrewarm));
  addBlocker(out, IDX_TAIL_PIECE, clampCount(gpu.tailPiece) + clampCount(gpu.waitingTails));
  addBlocker(out, IDX_COMPILE_DEBT, clampCount(gpu.bootDebt) + clampCount(gpu.debtTails));
  addBlocker(out, IDX_FAR_BAKE, clampCount(inputs.farBakeLanePending));
  addBlocker(out, IDX_ASSET_DEMAND, clampCount(inputs.assetDemandPending));
  addBlocker(out, IDX_CHARACTER_STREAM, clampCount(inputs.characterStreamPending));
  addBlocker(out, IDX_ZONES, clampCount(inputs.zonesPending));
  addBlocker(out, IDX_GRASS, clampCount(inputs.grassChunksPending));
  addBlocker(out, IDX_PLACED_ASSETS, clampCount(inputs.placedAssetsPending));
  const reason = inputs.horizonHoldReason;
  const horizonBlocks =
    inputs.horizonActive === true &&
    reason !== 'inactive' &&
    reason !== 'complete' &&
    !(inputs.nearGroundOnly && reason === 'terrain');
  addBlocker(
    out,
    IDX_HORIZON,
    horizonBlocks ? Math.max(1, Math.floor(clampCount(inputs.horizonRingsLeft))) : 0,
  );
  addBlocker(out, IDX_FAR_VISTA, inputs.farVistaReady === true ? 0 : 1);
  addBlocker(out, IDX_DELVE_INTERIOR, clampCount(inputs.delveInteriorsPending));
  addBlocker(out, IDX_STATIC_INTERIOR, clampCount(inputs.staticInteriorsInFlight));

  if (out.weightedRemaining > out.peakWeighted) out.peakWeighted = out.weightedRemaining;
  out.settled = out.blockers.length === 0;
  out.progress = out.settled ? 1 : worldSettleProgress(out.weightedRemaining, out.peakWeighted);
  return out;
}
