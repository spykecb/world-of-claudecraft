// Streaming systems behind the settle curtain: the cover arm of every
// per-frame streaming budget (grass chunks, the blade carpets, placed-asset
// residency), plus the O(1) residency ledger the world-settle probe reads.
//
// While the login/teleport curtain waits on its settle arm
// (`arrivalSettleActive()` in arrival_cover.ts) no player watches the world,
// so the streaming systems should build out to their warm radius around the
// spawn instead of trickling in at the live per-frame budgets that exist only
// to keep a WATCHED frame smooth. The curtain itself must still paint: GPU
// admission already spends up to SETTLE_COVER_FRAME_CEILING_MS (70 ms,
// gpu_prep_budget_core.ts) per covered frame, so the cover budgets here are
// bounded slices that add to it, never another 70.
//
// Fairness (root CLAUDE.md, graphics settings are gameplay-neutral): every
// decision here reads only the cover flag and static tier values (the base
// radius, the live budgets, the pool size). Never the render-budget
// governor's quality, never frame time. With the arm down every function
// returns exactly the live rule, so behavior after the reveal is unchanged.
//
// Pure and deterministic (RENDER_PURE_CORES): no Three, no DOM, no clock.
// Pinned by tests/streaming_cover_core.test.ts.

/** Grass chunk-build slice per covered frame. The live slice is 2.2 ms
 *  (foliage.ts GRASS_CHUNK_BUILD_BUDGET_MS), sized for a watched 60 fps
 *  frame. Behind the curtain 10 ms, about 4.5x the live slice. A covered frame
 *  carries every streaming slice at once ON TOP of the GPU admission's own
 *  70 ms ceiling (gpu_prep_budget_core.ts SETTLE_COVER_FRAME_CEILING_MS), so
 *  the three slices (grass, placed assets, views:
 *  view_create_budget_core.ts VIEW_CREATE_COVERED_SLICE_MS) SHARE half that
 *  ceiling between them (pinned as a sum in tests/streaming_cover_core.test.ts):
 *  the worst covered frame stays near 105 ms, the curtain keeps painting near
 *  10 fps. The slicer checks the deadline before each sub-unit, so the honest
 *  bound is this plus one sub-unit (grass_build_slicer_core.ts). */
export const GRASS_COVER_BUILD_BUDGET_MS = 10;

/** The grass build slice for this frame: the cover slice under the arm,
 *  never below the live one; the live slice unchanged otherwise. */
export function grassBuildBudgetMs(covered: boolean, liveBudgetMs: number): number {
  return covered ? Math.max(liveBudgetMs, GRASS_COVER_BUILD_BUDGET_MS) : liveBudgetMs;
}

/** The grass ring's radius scale over its static base radius. Live: the
 *  governor's quality, floored at the tier's minimum scale (the shipped
 *  rule). Under the arm: 1, the full static base radius, so the governor can
 *  never shrink the warm set the curtain is building. */
export function grassRadiusScale(covered: boolean, quality: number, minScale: number): number {
  return covered ? 1 : Math.max(minScale, quality);
}

/** Blade-carpet re-placements this frame (blade_grass.ts, and the meadow
 *  band in blade_grass_band.ts). The live rule raises the budget to a quarter
 *  pool only on a fast refill (a jump past the whole grid); under the arm the
 *  carpet always places at that fast-refill budget so it fills behind the
 *  curtain. Placement is CPU matrix writes into an existing pool, so this
 *  moves only WHEN slots fill, never what they hold. */
export function bladePlaceBudget(
  covered: boolean,
  fastRefill: boolean,
  liveBudget: number,
  pool: number,
): number {
  return covered || fastRefill ? Math.max(liveBudget, Math.ceil(pool / 4)) : liveBudget;
}

/** Placed-asset residency (placed_assets.ts) per covered frame: wall time
 *  the add/remove ops may spend. The live cap is a fixed op count per slot
 *  slice; under the arm the whole source is examined and ops run until this
 *  ceiling, so a covered settle reconciles in one or a few frames while one
 *  frame is never seconds. Its 5 ms is its share of the covered streaming
 *  slices (see GRASS_COVER_BUILD_BUDGET_MS). */
export const PLACED_COVER_STREAM_MS = 5;

/** One residency reconcile call's limits. `opsCap` and `budgetMs` are
 *  Infinity when that limit is off. */
export interface PlacedStreamPlan {
  slots: number;
  opsCap: number;
  /** Wall-time budget in ms for the ops of this call (Infinity: none). */
  budgetMs: number;
}

/** Fills `out` with this call's reconcile limits. `force` (the boot pass)
 *  runs the whole map with no limit, as before. Under the arm: every slot,
 *  ops bounded by PLACED_COVER_STREAM_MS. Live: the shipped slice and op cap. */
export function placedStreamPlanInto(
  out: PlacedStreamPlan,
  covered: boolean,
  force: boolean,
  sourceLength: number,
  liveSlice: number,
  liveOps: number,
): PlacedStreamPlan {
  if (force) {
    out.slots = sourceLength;
    out.opsCap = Infinity;
    out.budgetMs = Infinity;
  } else if (covered) {
    out.slots = sourceLength;
    out.opsCap = Infinity;
    out.budgetMs = PLACED_COVER_STREAM_MS;
  } else {
    out.slots = Math.min(sourceLength, liveSlice);
    out.opsCap = liveOps;
    out.budgetMs = Infinity;
  }
  return out;
}

/** Center travel (yards, per axis) that invalidates the ledger's last full
 *  pass. The settle readout is meaningful for a standing player (the
 *  curtain's case); a walking player re-arms it every frame, which costs one
 *  assignment. */
export const RESIDENCY_RECENTER_YD = 1;

/**
 * Running count of residency work still owed around the stream center,
 * maintained by the reconcile loop itself (no extra walk): `missing[slot]` is
 * 1 when the slot was last seen inside the keep radius and still not
 * resident, `missingCount` their sum, and `unvisited` the slots not yet seen
 * since the center last moved (a slot newly inside the keep radius is only
 * known once the cursor reaches it, so an unfinished pass is owed work).
 */
export interface ResidencyLedger {
  missing: Uint8Array;
  missingCount: number;
  unvisited: number;
  centerX: number;
  centerZ: number;
}

export function createResidencyLedger(slots: number): ResidencyLedger {
  return {
    missing: new Uint8Array(slots),
    missingCount: 0,
    unvisited: slots,
    centerX: Number.NaN,
    centerZ: Number.NaN,
  };
}

/** Call once per reconcile with its center: a move past
 *  RESIDENCY_RECENTER_YD re-owes a full pass. */
export function residencyLedgerRecenter(ledger: ResidencyLedger, x: number, z: number): void {
  if (
    Math.abs(x - ledger.centerX) <= RESIDENCY_RECENTER_YD &&
    Math.abs(z - ledger.centerZ) <= RESIDENCY_RECENTER_YD
  ) {
    return;
  }
  ledger.centerX = x;
  ledger.centerZ = z;
  ledger.unvisited = ledger.missing.length;
}

/** Record one visited slot's state after its op: `missing` when it sits
 *  inside the keep radius and is still not resident. O(1). */
export function residencyLedgerObserve(
  ledger: ResidencyLedger,
  slot: number,
  missing: boolean,
): void {
  const next = missing ? 1 : 0;
  const prev = ledger.missing[slot];
  if (prev !== next) {
    ledger.missing[slot] = next;
    ledger.missingCount += next - prev;
  }
  if (ledger.unvisited > 0) ledger.unvisited--;
}

/** Work still owed: known-missing slots plus slots not yet seen this pass.
 *  Zero means the keep radius around the current center is fully resident. */
export function residencyLedgerPending(ledger: ResidencyLedger): number {
  return ledger.missingCount + ledger.unvisited;
}
