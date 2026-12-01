// Per-frame ADMISSION budget and learned COST LEDGER for post-curtain GPU
// preparation work (shader link submissions, program touches, texture chunk
// uploads, bounded first draws).
//
// Why this exists, stated as the defect it removes. background_gpu_queue.ts
// arbitrates ORDER: which lane's unit runs next. Nothing arbitrates AMOUNT.
// Once the curtain is up the queue keeps handing units to the main thread at
// whatever rate they arrive, so a burst of preparation lands inside live frames
// and the frame-gap numbers the queue reports are the post-mortem of a decision
// nobody made. This core is that decision: given what the last frames cost and
// what this KIND of piece has historically cost, is there room for it in the
// frame that is about to be drawn.
//
// The ledger half is what makes the admission half honest. A predicted cost per
// kind (the label prefix, so 'reveal-gate:eastbrookBuilding:3' and
// 'reveal-gate:tavern:1' share one estimate) is learned from what actually ran,
// because the same piece costs wildly different milliseconds on an iGPU and a
// discrete card and no constant can stand in for both.
//
// Three properties are deliberate. It is CLOCK-FREE: the host passes the frame
// duration it measured, so a test drives the whole policy with plain numbers
// and the determinism rules hold for free. It NEVER blocks: no timers, no
// promises, no queue of its own; the caller asks and acts on the answer. And it
// never withholds ACTIONABLE work: a budget that can delay something a player
// reacts to is a fairness defect, not a pacing win, so the actionable floor is
// the first rule and no configuration can switch it off.
import { GPU_WORK_PRIORITY } from './background_gpu_queue';

/** How much a piece of preparation is allowed to cost a live frame, by what
 *  seeing it late would cost the player. */
export type GpuPrepClass = 'actionable' | 'visible' | 'approaching' | 'cosmetic';

/**
 * Map a queue priority onto its admission class.
 *
 * Read against GPU_WORK_PRIORITY rather than the raw numbers, and read INSIDE
 * the function on purpose: background_gpu_queue.ts imports this module, so a
 * module-level constant derived from GPU_WORK_PRIORITY would evaluate while the
 * queue is still initializing and hit the temporal dead zone.
 */
export function gpuPrepClassForPriority(priority: number): GpuPrepClass {
  if (!Number.isFinite(priority)) return 'cosmetic';
  if (priority >= GPU_WORK_PRIORITY.ACTIONABLE_VIEW) return 'actionable';
  if (priority >= GPU_WORK_PRIORITY.LIVE_VIEW) return 'visible';
  // BOOT_DEBT sits with VISIBLE_PREWARM rather than with the cosmetic warmers:
  // unpaid link debt surfaces as a first-draw stall in a live frame, so it is
  // work the player is about to arrive at, not work for its own sake. A gate's
  // tail pieces queue BELOW the debt (a piece finishes a link, a submission
  // starts one) but are the same kind of work: approaching, never cosmetic.
  if (priority >= GPU_WORK_PRIORITY.BOOT_DEBT) return 'approaching';
  if (priority === GPU_WORK_PRIORITY.TAIL_PIECE) return 'approaching';
  return 'cosmetic';
}

/**
 * Whether an ARRIVAL CURTAIN admits this candidate. The cover has no live
 * frame to protect, so it used to admit everything, and that is what starved
 * the arrival: measured at an online entry, a full second of free admission
 * drained the boot-debt resume lane at full speed and not one piece of an
 * imminent reveal key ever ran (0 of 1 ready on every band, 0 of 12 on the
 * town). Under a cover the frames belong to what the camera LANDED AMONG, so
 * the debt and background lanes wait: BOOT_RESUME, BACKGROUND and BOOT_DEBT
 * are refused, and everything from TAIL_PIECE up is admitted (a gate's tail
 * pieces are what a held key needs to settle, so refusing them would defeat
 * the whole arrangement). A candidate with no usable priority is admitted,
 * which is the cover's historical answer.
 */
export function gpuPrepCoverAdmits(priority: number | undefined): boolean {
  if (typeof priority !== 'number' || !Number.isFinite(priority)) return true;
  if (priority === GPU_WORK_PRIORITY.TAIL_PIECE) return true;
  return priority >= GPU_WORK_PRIORITY.VISIBLE_PREWARM;
}

/**
 * The SETTLE arm of the cover rule: a curtain that waits for the world to
 * settle (src/game/load_settle.ts) must drain the debt behind it, or the debt
 * the cover refuses keeps the verdict's `compile-debt` blocker up until the cap.
 * The original reason for refusing it still holds, so the order is kept rather
 * than dropped: the debt lanes (BOOT_DEBT, and BOOT_RESUME, which carries the
 * dropped manifest entries and `programs.compile-post-paint`) are admitted only
 * once the arrival's own keys have drained (`arrivalDrained`: no imminent held
 * reveal key and nothing pending at ACTIONABLE_VIEW, LIVE_VIEW or
 * VISIBLE_PREWARM, `gpuPrepArrivalDrained`). BACKGROUND link units stay
 * refused: they are cosmetic and never end, so a curtain that ran them would
 * only lengthen itself. The rule decides on the RUN priority, so every gate's
 * touch and upload pieces (TAIL_PIECE, whatever their gate's lane) are
 * admitted as `gpuPrepCoverAdmits` admits them, ahead of the debt only by
 * their own rank; they exist only once their gate's link has run.
 */
export function gpuPrepSettleCoverAdmits(
  priority: number | undefined,
  arrivalDrained: boolean,
): boolean {
  if (gpuPrepCoverAdmits(priority)) return true;
  return arrivalDrained && gpuPrepIsDebtLane(priority);
}

/** The lanes the settle arm drains behind the arrival: BOOT_DEBT and
 *  BOOT_RESUME (never BACKGROUND). */
export function gpuPrepIsDebtLane(priority: number | undefined): boolean {
  return priority === GPU_WORK_PRIORITY.BOOT_DEBT || priority === GPU_WORK_PRIORITY.BOOT_RESUME;
}

/** The lanes the settle arm waits on before it admits debt. */
export interface GpuPrepArrivalLanes {
  actionableView: number;
  liveView: number;
  visiblePrewarm: number;
  /** Work queued at TAIL_PIECE in its own right: BELOW the debt lane, so once
   *  the debt is in, strict priority would run it ahead of these. */
  tailPiece: number;
}

/** Whether the arrival's own work has drained: every imminent reveal key has
 *  warmed, the actionable, live, visible-prewarm and tail-piece lanes are
 *  empty, and no arrival link is still in flight (`arrivalTailsInFlight`: a
 *  released tail has left its lane, and debt links admitted in that gap would
 *  take the tail-cap slots the arrival's next piece needs). The queue sees only
 *  units it holds, so `arrivalOutsidePending` counts the arrival work that is
 *  not queue-resident yet: a view still missing (not built, so its gate has not
 *  queued a unit) and a demand asset load in flight (a model whose view, and
 *  then whose gate, is still to come). Without it the debt read those as
 *  drained and jumped ahead of them. A bad reading (NaN, negative) counts as
 *  work still pending, so a broken probe keeps the debt waiting (the progress
 *  floor and the curtain cap are the backstops) rather than letting it in
 *  ahead of the arrival. */
export function gpuPrepArrivalDrained(
  lanes: GpuPrepArrivalLanes,
  heldImminentKeys: number,
  arrivalTailsInFlight = 0,
  arrivalOutsidePending = 0,
): boolean {
  return (
    heldImminentKeys === 0 &&
    arrivalTailsInFlight === 0 &&
    arrivalOutsidePending === 0 &&
    lanes.actionableView === 0 &&
    lanes.liveView === 0 &&
    lanes.visiblePrewarm === 0 &&
    lanes.tailPiece === 0
  );
}

/** The settle cover's per-frame ceiling on preparation, in ms. Under a
 *  settle curtain there is no live frame to protect, so the cover budget
 *  replaces the frame budget, but the curtain itself still paints (its
 *  animation and the progress bar): with the frame's own work on top, about
 *  70 ms of preparation keeps the curtain at roughly 10 fps or better. */
export const SETTLE_COVER_FRAME_CEILING_MS = 70;

/** The released-tail cap behind a settle curtain: driver links allowed in
 *  flight at once, against the queue's live cap of 2. The live cap keeps the
 *  driver's link queue shallow so a live frame's draws never wait behind it;
 *  behind the curtain no live frame draws for the player, and the curtain's
 *  drain was measured bound by exactly this cap (the login curtain reached its
 *  cap with the arrival lanes still full while it painted at 60 to 90 fps).
 *  Bounded, not lifted: what is still in flight when the curtain lifts is at
 *  most this many links for the first live frames to wait behind. */
export const SETTLE_COVER_TAIL_LIMIT = 6;

/** The debt lanes' share of `SETTLE_COVER_TAIL_LIMIT`: released tails of
 *  BOOT_DEBT and BOOT_RESUME units in flight at once behind a settle curtain.
 *  The widened cap is shared by every lane, so once the arrival drained, debt
 *  could take all of it and a late arrival link (a view built after the drain)
 *  parked behind six debt links; the remainder (two, the queue's own live cap)
 *  stays reserved for the arrival class. It also bounds what a `cap` lift can
 *  leave in the driver from the debt: at most this many links. Live the queue
 *  applies no share (the arm is down and the live cap of 2 rules). */
export const SETTLE_COVER_DEBT_TAIL_LIMIT = 4;

/** Root pieces of one debt resume unit in flight at once behind a settle
 *  curtain (prewarm_resume_runner.ts): sized to the debt tail share, since a
 *  piece is one released link and a wider pool would only queue pieces the
 *  share parks. Live the pieces stay strictly serial (width 1). */
export const SETTLE_COVER_DEBT_PIECE_WIDTH = SETTLE_COVER_DEBT_TAIL_LIMIT;

/** Resume UNITS of one entry in flight at once behind a settle curtain (one,
 *  live). Units ran strictly one after another, so one slow unit (the first boot
 *  scene unit, about 4 s of slow roots in the Phase 5 bench) held every unit
 *  behind it while the debt's tail slots sat idle. The driver load stays bounded
 *  by the debt's tail share (SETTLE_COVER_DEBT_TAIL_LIMIT), whatever this width:
 *  overlapping units only fill slots a slow unit leaves free. */
export const SETTLE_COVER_RESUME_UNIT_WIDTH = 3;

/** The piece width a debt resume unit runs at: the settle width while a settle
 *  curtain waits, else 1 (the live, serial shape). Re-read before each piece
 *  launch, so a cover dropping mid-unit falls back to serial at once. */
export function gpuPrepDebtPieceWidth(settleActive: boolean): number {
  return settleActive ? SETTLE_COVER_DEBT_PIECE_WIDTH : 1;
}

/**
 * Whether a released-tail candidate at `priority` may add a tail now behind a
 * settle curtain, given the run priorities of the released tails in flight.
 * Asked only when the overall cap (`SETTLE_COVER_TAIL_LIMIT`) has room: a debt
 * candidate (BOOT_DEBT, BOOT_RESUME) also needs its lanes' share to have room
 * (`SETTLE_COVER_DEBT_TAIL_LIMIT`); every other lane is bounded by the overall
 * cap alone, so the slots above the share are the arrival's.
 */
export function gpuPrepSettleTailShareAdmits(
  priority: number,
  tailPriorities: readonly number[],
): boolean {
  if (!gpuPrepIsDebtLane(priority)) return true;
  let debt = 0;
  for (let i = 0; i < tailPriorities.length; i++) {
    if (gpuPrepIsDebtLane(tailPriorities[i])) debt++;
  }
  return debt < SETTLE_COVER_DEBT_TAIL_LIMIT;
}

/** The settle arm's debt progress floor: after this many CONSECUTIVE frames in
 *  which a debt candidate was refused because the arrival had not drained (and
 *  no debt unit ran), the next such candidate is admitted (counted as
 *  `settleFloorAdmits` in the snapshot), still under the cover's frame
 *  ceiling, and the count restarts. Zero: the debt moves at least ONE piece
 *  every covered frame, beside the arrival, never a burst. It was 4 (one piece
 *  per five frames) until the Phase 5 bench: the arrival never read drained
 *  through a login curtain, so the boot debt rode that trickle at about two
 *  roots a second and seven of its thirteen scene units ran live after the
 *  cap; at one per frame all thirteen settled inside the curtain. Safe since
 *  the debt has its own share of the widened tail cap
 *  (SETTLE_COVER_DEBT_TAIL_LIMIT), so an arrival link always keeps its slots.
 *  Nothing AGES under the arm: the floor is a fixed cadence, so the drop can
 *  never meet a backlog of units past the starvation bound. */
export const SETTLE_COVER_DEBT_FLOOR_FRAMES = 0;

/** Longest kind key retained. A label is caller-supplied, so the ledger's key
 *  space is bounded here rather than trusted. */
const MAX_KIND_LENGTH = 48;

/** Distinct kinds the ledger stores. Past this, a new kind still gets a
 *  prediction (the unknown prior) but no slot, so a caller minting unique
 *  labels can never grow the map without bound. */
const MAX_KINDS = 64;

const UNLABELED_KIND = 'unlabeled';

/** The KIND of a piece: the label prefix up to the first ':'. Callers label
 *  units per instance ('reveal-gate:eastbrookBuilding:3'); costs are learned
 *  per family. */
export function gpuPrepKindOfLabel(label: string): string {
  if (typeof label !== 'string') return UNLABELED_KIND;
  const colon = label.indexOf(':');
  const head = (colon >= 0 ? label.slice(0, colon) : label).trim();
  if (head.length === 0) return UNLABELED_KIND;
  return head.length > MAX_KIND_LENGTH ? head.slice(0, MAX_KIND_LENGTH) : head;
}

export interface GpuPrepBudgetConfig {
  /** The tier's frame target, derived by the host. The core never assumes a
   *  refresh rate: a 30 fps tier budget and a 120 Hz one are the same policy
   *  with a different target. */
  targetFrameMs: number;
  /** Headroom kept for preparation even when the measured frame already
   *  overruns the target. Without it a machine that never hits its target
   *  would admit nothing forever, which is exactly the machine carrying the
   *  most preparation debt. */
  minSliceMs: number;
  /** The floor's share of a frame that already overruns the target: a machine
   *  running 40 ms frames still gives preparation this fraction of each frame
   *  (max with minSliceMs), because starving preparation on a slow frame does
   *  not make the frame faster and only pushes the debt to a first draw. */
  overrunSliceShare: number;
  /** A candidate deferred this many frames is admitted regardless of headroom
   *  or pressure. The starvation bound: pacing may delay a piece, never drop
   *  it. Applies to the approaching class; the visible class has the per-frame
   *  progress rule below and the cosmetic class its own longer bound. */
  maxDeferFrames: number;
  /** The cosmetic starvation bound. Long on purpose: a cosmetic piece that
   *  cannot fit (a whole preview warm on a slow machine) should wait for a
   *  quiet frame rather than be forced into a busy one every half second. */
  cosmeticMaxDeferFrames: number;
  /** Predicted cost of a kind with no sample yet. Pessimistic on purpose: an
   *  unmeasured kind is admitted on the first-sample slot below, not on a
   *  flattering guess. */
  unknownCostMs: number;
  /** Blend weight of a new cost sample. */
  emaAlpha: number;
  /** Blend weight of a new frame duration. Lower than emaAlpha: frame times
   *  are the noisier signal, and one GC frame must not shut the lane. */
  frameEmaAlpha: number;
}

export const DEFAULT_GPU_PREP_BUDGET_CONFIG: GpuPrepBudgetConfig = {
  targetFrameMs: 1000 / 60,
  minSliceMs: 1.5,
  overrunSliceShare: 0.12,
  maxDeferFrames: 30,
  cosmeticMaxDeferFrames: 240,
  unknownCostMs: 4,
  emaAlpha: 0.3,
  frameEmaAlpha: 0.2,
};

export interface GpuPrepAdmitInput {
  kind: string;
  cls: GpuPrepClass;
  /** Frames this candidate has already been refused, counted by the caller. */
  deferredFrames: number;
  /** An arrival curtain covers the world: the cover rule below decides, and
   *  the frame budget is not consulted at all. */
  cover?: boolean;
  /** The cover is a WebGL context restore's world-draw hold
   *  (context_restore.ts): only the 3D view is withheld and the HUD keeps
   *  painting, so what the cover rule admits still takes its turn under the
   *  frame budget instead of all of it running in one task. */
  coverPaced?: boolean;
  /** The candidate's queue priority. Read only by the cover rule
   *  (gpuPrepCoverAdmits); the ordinary path decides on `cls`. */
  priority?: number;
  /** The cover is a SETTLE curtain (src/game/load_settle.ts): the settle arm
   *  decides (gpuPrepSettleCoverAdmits) and the cover's frame ceiling paces
   *  it. Read only with `cover`. */
  settle?: boolean;
  /** The arrival's own keys have drained (gpuPrepArrivalDrained). Read only
   *  by the settle arm; absent means not drained. */
  arrivalDrained?: boolean;
}

export type GpuPrepAdmitReason =
  | 'actionable-floor'
  | 'fits'
  | 'progress'
  | 'starvation'
  | 'legacy'
  | 'first-sample'
  | 'cover'
  | 'settle-cover'
  | 'no-headroom'
  | 'unknown-cap'
  | 'pressure'
  | 'cover-not-arrival'
  | 'cover-ceiling';

type GpuPrepAdmitted =
  | 'actionable-floor'
  | 'fits'
  | 'progress'
  | 'starvation'
  | 'legacy'
  | 'first-sample'
  | 'cover'
  | 'settle-cover';

type GpuPrepDeferred =
  | 'no-headroom'
  | 'unknown-cap'
  | 'pressure'
  | 'cover-not-arrival'
  | 'cover-ceiling';

export type GpuPrepAdmitDecision =
  | {
      admit: true;
      reason: GpuPrepAdmitted;
      predictedMs: number;
    }
  | {
      admit: false;
      reason: GpuPrepDeferred;
      predictedMs: number;
      headroomMs: number;
    };

export interface GpuPrepKindStat {
  kind: string;
  emaMs: number;
  samples: number;
}

export interface GpuPrepBudgetSnapshot {
  frameEmaMs: number;
  headroomMs: number;
  spentThisFrameMs: number;
  legacy: boolean;
  degrading: boolean;
  /** Costliest kind first, so the readout leads with what pacing is deciding
   *  about. */
  kinds: GpuPrepKindStat[];
  decisions: Record<GpuPrepAdmitReason, number>;
  /** Debt units the settle arm's progress floor let through ahead of the
   *  arrival's drain (SETTLE_COVER_DEBT_FLOOR_FRAMES); each is also counted
   *  under its admission reason (`settle-cover`, or `first-sample` for an
   *  unmeasured kind). Optional for readers built before it existed; the
   *  budget always fills it. */
  settleFloorAdmits?: number;
}

export interface GpuPrepBudget {
  /** The last rendered frame's duration. Opens a new frame: the frame's spend
   *  and its first-sample slot both reset here. The optional target is the
   *  tier's live drop-frame threshold: GFX is REASSIGNED on a tier change, so
   *  a target captured once at construction leaves a session pacing against
   *  the tier it booted on. Junk values keep the current target. */
  noteFrame(frameMs: number, targetFrameMs?: number): void;
  /** The frame governor's pressure. While degrading, cosmetic candidates
   *  defer; actionable and visible work is never touched by it. */
  notePressure(degrading: boolean): void;
  headroomMs(): number;
  predictMs(kind: string): number;
  record(kind: string, syncMs: number): void;
  admit(input: GpuPrepAdmitInput): GpuPrepAdmitDecision;
  /** Charge the current frame after a piece ran, so a second piece in the same
   *  frame sees the smaller headroom it actually has. */
  spend(ms: number): void;
  /** Kill switch: admit everything, keep learning. */
  setLegacy(on: boolean): void;
  snapshot(): GpuPrepBudgetSnapshot;
}

interface KindLedger {
  emaMs: number;
  samples: number;
}

const positiveMs = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

const alpha = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback;

const frameCount = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

const share = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : fallback;

const round2 = (value: number): number => Math.round(value * 100) / 100;

export function createGpuPrepBudget(config?: Partial<GpuPrepBudgetConfig>): GpuPrepBudget {
  const defaults = DEFAULT_GPU_PREP_BUDGET_CONFIG;
  const cfg: GpuPrepBudgetConfig = {
    targetFrameMs: positiveMs(config?.targetFrameMs, defaults.targetFrameMs),
    minSliceMs: positiveMs(config?.minSliceMs, defaults.minSliceMs),
    overrunSliceShare: share(config?.overrunSliceShare, defaults.overrunSliceShare),
    maxDeferFrames: frameCount(config?.maxDeferFrames, defaults.maxDeferFrames),
    cosmeticMaxDeferFrames: frameCount(
      config?.cosmeticMaxDeferFrames,
      defaults.cosmeticMaxDeferFrames,
    ),
    unknownCostMs: positiveMs(config?.unknownCostMs, defaults.unknownCostMs),
    emaAlpha: alpha(config?.emaAlpha, defaults.emaAlpha),
    frameEmaAlpha: alpha(config?.frameEmaAlpha, defaults.frameEmaAlpha),
  };
  const kinds = new Map<string, KindLedger>();
  const decisions: Record<GpuPrepAdmitReason, number> = {
    'actionable-floor': 0,
    fits: 0,
    progress: 0,
    starvation: 0,
    legacy: 0,
    'first-sample': 0,
    cover: 0,
    'settle-cover': 0,
    'no-headroom': 0,
    'unknown-cap': 0,
    pressure: 0,
    'cover-not-arrival': 0,
    'cover-ceiling': 0,
  };
  // Before a single frame is measured, assume the frame is already spending its
  // whole target: preparation then starts from the minSliceMs floor and grows
  // as evidence arrives, rather than spending a budget nobody has observed.
  let frameEmaMs = cfg.targetFrameMs;
  let frameSamples = 0;
  let spentThisFrameMs = 0;
  let firstSampleUsedThisFrame = false;
  let progressUsedThisFrame = false;
  let degrading = false;
  let legacy = false;
  // The settle arm's debt progress floor (SETTLE_COVER_DEBT_FLOOR_FRAMES): a
  // debt candidate refused this frame because the arrival had not drained, a
  // debt unit admitted this frame, and the run of frames with the first and
  // not the second. Rolled in noteFrame; only the settle arm sets the flags, so
  // live the run is always zero.
  let debtRefusedThisFrame = false;
  let debtAdmittedThisFrame = false;
  let debtStarvedFrames = 0;
  let settleFloorAdmits = 0;

  const headroom = (): number => {
    const floor = Math.max(cfg.minSliceMs, frameEmaMs * cfg.overrunSliceShare);
    const slice = Math.max(floor, cfg.targetFrameMs - frameEmaMs) - spentThisFrameMs;
    return slice > 0 ? slice : 0;
  };
  const ledgerOf = (kind: string): KindLedger | undefined => kinds.get(gpuPrepKindOfLabel(kind));
  const predict = (kind: string): number => ledgerOf(kind)?.emaMs ?? cfg.unknownCostMs;
  const admitted = (reason: GpuPrepAdmitted, predictedMs: number): GpuPrepAdmitDecision => {
    decisions[reason]++;
    return { admit: true, reason, predictedMs };
  };
  const deferred = (reason: GpuPrepDeferred, predictedMs: number): GpuPrepAdmitDecision => {
    decisions[reason]++;
    return { admit: false, reason, predictedMs, headroomMs: headroom() };
  };

  return {
    noteFrame(frameMs: number, targetFrameMs?: number): void {
      if (
        typeof targetFrameMs === 'number' &&
        Number.isFinite(targetFrameMs) &&
        targetFrameMs > 0
      ) {
        cfg.targetFrameMs = targetFrameMs;
      }
      spentThisFrameMs = 0;
      firstSampleUsedThisFrame = false;
      progressUsedThisFrame = false;
      if (debtAdmittedThisFrame || !debtRefusedThisFrame) debtStarvedFrames = 0;
      else debtStarvedFrames++;
      debtRefusedThisFrame = false;
      debtAdmittedThisFrame = false;
      if (!Number.isFinite(frameMs) || frameMs < 0) return;
      // The first measurement SETS the average. Blending it against the
      // target-derived seed would make the first several frames report a frame
      // cost no frame ever had.
      frameEmaMs =
        frameSamples === 0 ? frameMs : frameEmaMs + (frameMs - frameEmaMs) * cfg.frameEmaAlpha;
      frameSamples++;
    },
    notePressure(value: boolean): void {
      degrading = value === true;
    },
    headroomMs: headroom,
    predictMs: predict,
    record(kind: string, syncMs: number): void {
      if (!Number.isFinite(syncMs) || syncMs < 0) return;
      const key = gpuPrepKindOfLabel(kind);
      const ledger = kinds.get(key);
      if (ledger) {
        ledger.emaMs = ledger.emaMs + (syncMs - ledger.emaMs) * cfg.emaAlpha;
        ledger.samples++;
        return;
      }
      if (kinds.size >= MAX_KINDS) return;
      kinds.set(key, { emaMs: syncMs, samples: 1 });
    },
    admit(input: GpuPrepAdmitInput): GpuPrepAdmitDecision {
      const predictedMs = predict(input.kind);
      if (legacy) return admitted('legacy', predictedMs);
      // The cover answers BEFORE the frame budget and instead of it: there is
      // no live frame to protect behind a loading screen, only an order to
      // impose. Nothing below is consulted, so the frame's first-sample and
      // progress slots stay unspent for the frames that do need them.
      if (input.cover === true && input.settle === true) {
        // The SETTLE cover: the arrival first, then the debt behind it, all
        // paced by the cover's ceiling instead of the live frame budget (there
        // is no player to stutter for, only a curtain that must keep
        // painting). The first unit of a frame always runs, so the ceiling
        // can slow the drain but never stop it, and the actionable floor is
        // never paced at all. The hitch-era rules (progress slot, pressure) do
        // not apply here; the first-sample cap does. A context restore during
        // a settle curtain is paced by this ceiling too (the curtain covers the
        // HUD the restore hold keeps live).
        const debt = gpuPrepIsDebtLane(input.priority);
        // The debt progress floor: a debt candidate the order would refuse is
        // let through once the debt has been refused for the floor's run of
        // frames, so an arrival that keeps refilling cannot hold the debt at
        // zero until the cap. It still passes the first-sample and ceiling
        // rules below; a refusal there keeps the run going.
        const floor =
          debt &&
          input.arrivalDrained !== true &&
          debtStarvedFrames >= SETTLE_COVER_DEBT_FLOOR_FRAMES &&
          !debtAdmittedThisFrame;
        if (!floor && !gpuPrepSettleCoverAdmits(input.priority, input.arrivalDrained === true)) {
          if (debt) debtRefusedThisFrame = true;
          return deferred('cover-not-arrival', predictedMs);
        }
        if (input.cls === 'actionable') return admitted('actionable-floor', predictedMs);
        // An unmeasured kind is priced by a guess, so the first-sample rule
        // holds here too: one per frame, whatever the ceiling says. A burst of
        // unknowns priced at the prior would otherwise run as one long
        // main-thread slice under a 70 ms ceiling (the iOS responsiveness
        // watchdog's trigger, prewarm_policy.ts header).
        if (ledgerOf(input.kind) === undefined) {
          if (firstSampleUsedThisFrame) {
            if (floor) debtRefusedThisFrame = true;
            return deferred('unknown-cap', predictedMs);
          }
          firstSampleUsedThisFrame = true;
          if (debt) debtAdmittedThisFrame = true;
          if (floor) {
            debtStarvedFrames = 0;
            settleFloorAdmits++;
          }
          return admitted('first-sample', predictedMs);
        }
        // The ceiling. The FIRST unit of a frame (nothing spent yet) always
        // runs, whatever its price: that is the drain's progress guarantee,
        // and it is also the bound on an over-ceiling unit, which therefore
        // runs only on a frame where nothing else has run yet and never takes
        // a second slice beside it. That bound is the finest there is: a
        // unit's synchronous part is one compileAsync prologue (three r165
        // walks the root and creates and submits its programs before the first
        // await) and cannot be cut below one root, which is what a debt resume
        // piece already is. In practice the learned `scene` price IS that
        // prologue (1 to 3 ms); the seconds a debt piece takes are its released
        // TAIL (colour link, shadow compile, variant settle, touch), which the
        // queue books as wall time and never as syncMs, so the ledger cannot
        // learn them as a main-thread slice.
        if (
          spentThisFrameMs > 0 &&
          spentThisFrameMs + predictedMs > SETTLE_COVER_FRAME_CEILING_MS
        ) {
          if (floor) debtRefusedThisFrame = true;
          return deferred('cover-ceiling', predictedMs);
        }
        if (debt) debtAdmittedThisFrame = true;
        if (floor) {
          debtStarvedFrames = 0;
          settleFloorAdmits++;
        }
        return admitted('settle-cover', predictedMs);
      }
      if (input.cover === true) {
        if (!gpuPrepCoverAdmits(input.priority)) return deferred('cover-not-arrival', predictedMs);
        if (input.coverPaced !== true) return admitted('cover', predictedMs);
      }
      if (input.cls === 'actionable') return admitted('actionable-floor', predictedMs);
      const deferredFrames = Number.isFinite(input.deferredFrames) ? input.deferredFrames : 0;
      const starvationBound =
        input.cls === 'cosmetic' ? cfg.cosmeticMaxDeferFrames : cfg.maxDeferFrames;
      if (deferredFrames >= starvationBound) return admitted('starvation', predictedMs);
      if (input.cls === 'cosmetic' && degrading) return deferred('pressure', predictedMs);
      // Visible and approaching work (a live gate, a reveal-gate compile, and
      // their pieces: the body or the band the player is about to see) always
      // makes progress: one piece per frame even when it does not fit,
      // because delaying it never makes the frame faster and a gated root
      // revealed by an escape before its pieces are done pays the whole link
      // on the live path, which costs more than the piece.
      //
      // The slot is per frame, NOT per unspent frame: gating it on a frame
      // that had spent nothing let any actionable unit that ran first close
      // it for every visible and approaching piece behind it, which on a busy
      // frame is all of them. It does need SOME headroom left, though: a frame
      // already exhausted by an earlier piece must not take a second oversized
      // one, or the cheap link submissions behind it lose the whole frame
      // (measured on the iGPU crowd: the props bands' compiles slipped and
      // their first draw raced).
      if (
        (input.cls === 'visible' || input.cls === 'approaching') &&
        !progressUsedThisFrame &&
        ledgerOf(input.kind) !== undefined &&
        headroom() > 0 &&
        predictedMs > headroom()
      ) {
        progressUsedThisFrame = true;
        return admitted('progress', predictedMs);
      }
      if (ledgerOf(input.kind) === undefined) {
        // An unmeasured kind is priced by a guess, so let exactly one through
        // per frame: that is what turns the guess into a sample without letting
        // a whole burst of unknowns in on the strength of it.
        if (firstSampleUsedThisFrame) return deferred('unknown-cap', predictedMs);
        firstSampleUsedThisFrame = true;
        return admitted('first-sample', predictedMs);
      }
      if (predictedMs <= headroom()) return admitted('fits', predictedMs);
      return deferred('no-headroom', predictedMs);
    },
    spend(ms: number): void {
      if (!Number.isFinite(ms) || ms <= 0) return;
      spentThisFrameMs += ms;
    },
    setLegacy(on: boolean): void {
      legacy = on === true;
    },
    snapshot(): GpuPrepBudgetSnapshot {
      return {
        frameEmaMs: round2(frameEmaMs),
        headroomMs: round2(headroom()),
        spentThisFrameMs: round2(spentThisFrameMs),
        legacy,
        degrading,
        kinds: [...kinds.entries()]
          .map(([kind, ledger]) => ({
            kind,
            emaMs: round2(ledger.emaMs),
            samples: ledger.samples,
          }))
          .sort((a, b) => b.emaMs - a.emaMs || a.kind.localeCompare(b.kind)),
        decisions: { ...decisions },
        settleFloorAdmits,
      };
    },
  };
}
