// Ingest bounds for the world-entry blocks the client beacon carries in
// rawSummary (JSONB, no DDL): the post-curtain program window
// (src/render/post_reveal_links_core.ts), the boot phase durations
// (src/game/perf_boot_phases_core.ts), and the shader warm-up end state
// (src/render/shader_warm_client.ts). Same treatment as the longtask and
// GPU-queue blocks in perf_report.ts: a fixed key set with a numeric bound per
// field, so a hostile payload cannot plant an absurd number or a list where
// the admin raw-report reader expects a handful of ints. Host-agnostic on
// purpose so the bounds are pinned without the HTTP pipeline.

// A page cannot see more programs than three can hold; the count is a list
// length, never a rate.
const PROGRAMS_MAX = 100_000;
// The client window is 20 s; the bound only defends the ingest.
const WINDOW_MS_MAX = 10 * 60_000;
// One sample per DRAWN frame (the watch samples after the draw, never on a
// skipped frame) for the window's length, with slack for a 240 Hz panel.
const SAMPLES_MAX = 1_000_000;
const REVEALS_MAX = 10_000;
// A phone-class entry can legitimately hold the curtain for minutes; the
// ceiling matches the other "span of a session" bounds in perf_report.ts.
const PHASE_MS_MAX = 30 * 60_000;
// The shader warm hold times accumulate over a whole renderer's life, and the
// summed one counts simultaneous holds once each, so a long session can pass
// the phase bound legitimately; a day is past any real tab.
const SESSION_MS_MAX = 24 * 60 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Non-negative whole number at most `max`; 0 for anything non-numeric. */
function boundedInt(value: unknown, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(Math.min(max, Math.max(0, n)));
}

/** The bound a block's GATING field runs on: only a real finite number opens
 *  the block. Coercion is deliberately absent here, because `Number(false)` and
 *  `Number([])` are both 0, so `{ windowMs: false }` would plant a zero-window
 *  row instead of being dropped. */
function gatingIntOrNull(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.floor(Math.min(max, Math.max(0, value)));
}

/** Same bound, but null / undefined / '' and non-numbers stay null (the
 *  perf_report.ts nullableNumberIn contract). */
function boundedIntOrNull(value: unknown, max: number): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.floor(Math.min(max, Math.max(0, n)));
}

export interface PostRevealLinksBlock {
  reveals: number;
  revealsInWindow: number;
  windowMs: number;
  programsAtReveal: number;
  programsGained: number;
  samples: number;
  unsampledMs: number;
  closed: boolean;
  baselineLost: boolean;
}

/** Undefined without a finite NUMERIC windowMs: an empty record is not a
 *  window, and neither is one whose window is a boolean, a list or a string. */
export function sanitizePostRevealLinks(value: unknown): PostRevealLinksBlock | undefined {
  if (!isRecord(value)) return undefined;
  const windowMs = gatingIntOrNull(value.windowMs, WINDOW_MS_MAX);
  if (windowMs === null) return undefined;
  return {
    reveals: boundedInt(value.reveals, REVEALS_MAX),
    revealsInWindow: boundedInt(value.revealsInWindow, REVEALS_MAX),
    windowMs,
    programsAtReveal: boundedInt(value.programsAtReveal, PROGRAMS_MAX),
    programsGained: boundedInt(value.programsGained, PROGRAMS_MAX),
    samples: boundedInt(value.samples, SAMPLES_MAX),
    unsampledMs: boundedInt(value.unsampledMs, WINDOW_MS_MAX),
    closed: value.closed === true,
    baselineLost: value.baselineLost === true,
  };
}

// The client's vocabularies (src/game/post_reveal_hitch_core.ts), copied because
// server/ cannot import src/game; tests/post_reveal_hitch_core.test.ts pins the pairs
// equal. They are metric labels too, so a value outside them never gets through.
export const REVEAL_PATHS = [
  'login',
  'teleport',
  'delve-enter',
  'delve-leave',
  'dungeon-enter',
  'dungeon-leave',
] as const;
export type RevealPath = (typeof REVEAL_PATHS)[number];
export const REVEAL_ENDS = ['settled', 'cap', 'stalled', 'probe-error', 'unknown'] as const;
export type RevealEnd = (typeof REVEAL_ENDS)[number];
/** Records one report may carry (the client's POST_REVEAL_KEEP). */
export const POST_REVEAL_RECORDS_MAX = 4;
/** The client watches 10 s after each lift, in three spans. */
export const POST_REVEAL_WINDOW_MS = 10_000;
export const POST_REVEAL_SPANS = 3;
const REVEAL_SPAN_MS = [2_000, 3_000, 5_000] as const;
// Twice the longest wait a client makes; a longer one is a page left hidden.
const REVEAL_WAIT_MS_MAX = 120_000;
const REVEAL_TIERS = ['low', 'medium', 'high', 'ultra', 'insane'];
// A freeze that starts inside the window can end long past it.
const REVEAL_FRAME_MS_MAX = 60_000;
const REVEAL_FRAMES_MAX = 10_000;
const REVEAL_BLOCKER_RE = /^[a-z-]{1,32}$/;

export interface PostRevealHitchBlock {
  reveal: number;
  path: RevealPath;
  /** '' from a client whose tier this server does not know. */
  tier: string;
  end: RevealEnd;
  waitedMs: number;
  waitHidden: boolean;
  blocker: string;
  observedMs: number;
  hidden: boolean;
  frames: number;
  over50: number[];
  over100: number[];
  maxMs: number[];
  frozenMs: number;
  longTasks: number;
  longTaskMs: number;
}

const spanAt = (value: unknown, span: number): unknown =>
  Array.isArray(value) ? value[span] : undefined;

/** Frames over `thresholdMs` per span, at most as many as fit in one: these feed counters,
 *  so one forged report must not weigh more than its loading screens can. */
function slowFrames(value: unknown, thresholdMs: number): number[] {
  return REVEAL_SPAN_MS.map((spanMs, i) =>
    boundedInt(spanAt(value, i), Math.floor(spanMs / thresholdMs) + 1),
  );
}

/** The loading screens a report carries. A record of no known path is dropped, not
 *  guessed; undefined when none is left. */
export function sanitizePostRevealHitches(value: unknown): PostRevealHitchBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records: PostRevealHitchBlock[] = [];
  const seen = new Set<number>();
  for (const raw of value.slice(0, POST_REVEAL_RECORDS_MAX)) {
    if (!isRecord(raw)) continue;
    const path = REVEAL_PATHS.find((known) => known === raw.path);
    const reveal = boundedInt(raw.reveal, REVEALS_MAX);
    if (!path || seen.has(reveal)) continue;
    seen.add(reveal);
    const over50 = slowFrames(raw.over50, 50);
    records.push({
      reveal,
      path,
      tier: REVEAL_TIERS.find((known) => known === raw.tier) ?? '',
      end: REVEAL_ENDS.find((known) => known === raw.end) ?? 'unknown',
      waitedMs: boundedInt(raw.waitedMs, REVEAL_WAIT_MS_MAX),
      waitHidden: raw.waitHidden === true,
      blocker:
        typeof raw.blocker === 'string' && REVEAL_BLOCKER_RE.test(raw.blocker) ? raw.blocker : '',
      observedMs: boundedInt(raw.observedMs, POST_REVEAL_WINDOW_MS),
      hidden: raw.hidden === true,
      frames: boundedInt(raw.frames, REVEAL_FRAMES_MAX),
      over50,
      over100: slowFrames(raw.over100, 100).map((n, i) => Math.min(n, over50[i])),
      maxMs: REVEAL_SPAN_MS.map((_, i) => boundedInt(spanAt(raw.maxMs, i), REVEAL_FRAME_MS_MAX)),
      frozenMs: boundedInt(raw.frozenMs, REVEAL_FRAME_MS_MAX),
      longTasks: boundedInt(raw.longTasks, REVEAL_FRAMES_MAX),
      longTaskMs: boundedInt(raw.longTaskMs, REVEAL_FRAME_MS_MAX),
    });
  }
  return records.length > 0 ? records : undefined;
}

export interface BootPhasesBlock {
  entryMs: number;
  rendererCtorMs: number | null;
  prepareZoneMs: number | null;
  prepareNeighborsMs: number | null;
  prewarmInitialMs: number | null;
}

/** Undefined without a finite NUMERIC entry root: the client sends null for
 *  that, and a non-number is not an entry either. */
export function sanitizeBootPhases(value: unknown): BootPhasesBlock | undefined {
  if (!isRecord(value)) return undefined;
  const entryMs = gatingIntOrNull(value.entryMs, PHASE_MS_MAX);
  if (entryMs === null) return undefined;
  return {
    entryMs,
    rendererCtorMs: boundedIntOrNull(value.rendererCtorMs, PHASE_MS_MAX),
    prepareZoneMs: boundedIntOrNull(value.prepareZoneMs, PHASE_MS_MAX),
    prepareNeighborsMs: boundedIntOrNull(value.prepareNeighborsMs, PHASE_MS_MAX),
    prewarmInitialMs: boundedIntOrNull(value.prewarmInitialMs, PHASE_MS_MAX),
  };
}

// One lowercase cause token: the vocabulary the shader warm-up client mints
// ('ready-timeout', 'hold-timeouts:expired-share', 'extension-drift:<name>',
// ...). The beacon is public, so the token is bounded in length and restricted
// to the token charset; anything else is dropped whole rather than stored
// half-sanitized. Lowercasing comes first on purpose: an extension name
// arrives in the driver's own casing, and rejecting it on case would throw
// away the only field that says WHICH extension drifted. The charset is read
// over the WHOLE value before the cut, so a long hostile string cannot pass by
// having a clean first line's worth; the bound then only trims a real token
// that ran long. It fits the longest one the client can mint, an
// extension-drift naming the longest WebGL extension name (50 characters for
// 'extension-drift:webgl_compressed_texture_s3tc_srgb'), so the one field that
// says which extension drifted arrives whole.
const SHADER_WARM_TOKEN_MAX = 64;
const SHADER_WARM_TOKEN_RE = /^[a-z0-9:_-]+$/;

export function shaderWarmToken(value: unknown): string {
  if (typeof value !== 'string') return '';
  const token = value.trim().toLowerCase();
  return SHADER_WARM_TOKEN_RE.test(token) ? token.slice(0, SHADER_WARM_TOKEN_MAX) : '';
}

export interface ShaderWarmBlock {
  active: boolean;
  worker: string;
  refusal: string;
  mode: string;
  setting: string;
  backend: string;
  warmed: number;
  held: number;
  heldTimedOut: number;
  holdMs: number;
  holdWallMs: number;
  releases: number;
  /** The 0.43 D3D11 experiment's arm ('on', 'off', else ''). Clients from 0.44.0
   *  on no longer send it; kept so a lingering 0.43 tab's rows stay splittable. */
  abArm: string;
}

/** Undefined without a `mode` token: the client resolves a mode ('off',
 *  'reveal', 'all') before anything else in this block exists, so a block
 *  without one is not a warm-up readout. */
export function sanitizeShaderWarm(value: unknown): ShaderWarmBlock | undefined {
  if (!isRecord(value)) return undefined;
  const mode = shaderWarmToken(value.mode);
  if (!mode) return undefined;
  return {
    active: value.active === true,
    worker: shaderWarmToken(value.worker),
    refusal: shaderWarmToken(value.refusal),
    mode,
    setting: shaderWarmToken(value.setting),
    backend: shaderWarmToken(value.backend),
    // Program and gate counts, bounded like the post-reveal program counts:
    // a session cannot warm or hold more than a page can hold programs.
    warmed: boundedInt(value.warmed, PROGRAMS_MAX),
    held: boundedInt(value.held, PROGRAMS_MAX),
    heldTimedOut: boundedInt(value.heldTimedOut, PROGRAMS_MAX),
    holdMs: boundedInt(value.holdMs, SESSION_MS_MAX),
    holdWallMs: boundedInt(value.holdWallMs, SESSION_MS_MAX),
    releases: boundedInt(value.releases, PROGRAMS_MAX),
    abArm: shaderWarmArm(value.abArm),
  };
}

function shaderWarmArm(value: unknown): string {
  const arm = shaderWarmToken(value);
  return arm === 'on' || arm === 'off' ? arm : '';
}

export interface CadenceBlock {
  mode: string;
  verdict: string;
  intent: number;
  refreshHz: number;
  divisor: number;
  targetIntervalMs: number;
  missShare: number;
  autoPhase: string;
  autoConfirmed: number;
  autoFailStreak: number;
  autoLateShare: number;
  autoDescents: number;
  autoProbes: number;
  autoProbesFailed: number;
  autoProbesInconclusive: number;
  /** Seconds of play before the first automatic descent; only meaningful
   *  while `autoDescents` is above zero. */
  autoFirstCeilingS: number;
  rendered: number;
  skipped: number;
}

const CADENCE_MODES = ['auto', 'manual'];
const CADENCE_AUTO_PHASES = ['off', 'observe', 'held', 'probe', 'probation'];
// Per-session counts of the automatic mode's moves: a handful by design.
const CADENCE_AUTO_MOVES_MAX = 1000;
export const CADENCE_VERDICTS = ['unknown', 'paced', 'unpaced'];
// A session's callback count: a day at 500 Hz, past any real tab.
const CALLBACKS_MAX = 50_000_000;

function boundedShare(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
}

/** The frame rate ceiling block (src/game/frame_cadence_wiring.ts
 *  frameCadenceBeaconBlock). Undefined without a known `mode`: every token is
 *  a closed vocabulary, so no client text reaches storage through this block. */
export function sanitizeCadence(value: unknown): CadenceBlock | undefined {
  if (!isRecord(value)) return undefined;
  const mode = typeof value.mode === 'string' ? value.mode : '';
  if (!CADENCE_MODES.includes(mode)) return undefined;
  const verdict = typeof value.verdict === 'string' ? value.verdict : '';
  const intent = boundedInt(value.intent, 1000);
  const autoPhase = typeof value.autoPhase === 'string' ? value.autoPhase : '';
  return {
    mode,
    verdict: CADENCE_VERDICTS.includes(verdict) ? verdict : 'unknown',
    intent: intent === 30 || intent === 60 ? intent : 0,
    refreshHz: boundedInt(value.refreshHz, 1000),
    divisor: Math.max(1, boundedInt(value.divisor, 16)),
    targetIntervalMs: boundedInt(value.targetIntervalMs, 1000),
    missShare: boundedShare(value.missShare),
    autoPhase: CADENCE_AUTO_PHASES.includes(autoPhase) ? autoPhase : 'off',
    autoConfirmed: value.autoConfirmed === 1 ? 1 : 0,
    autoFailStreak: boundedInt(value.autoFailStreak, 16),
    autoLateShare: boundedShare(value.autoLateShare),
    autoDescents: boundedInt(value.autoDescents, CADENCE_AUTO_MOVES_MAX),
    autoProbes: boundedInt(value.autoProbes, CADENCE_AUTO_MOVES_MAX),
    autoProbesFailed: boundedInt(value.autoProbesFailed, CADENCE_AUTO_MOVES_MAX),
    autoProbesInconclusive: boundedInt(value.autoProbesInconclusive, CADENCE_AUTO_MOVES_MAX),
    autoFirstCeilingS: boundedInt(value.autoFirstCeilingS, SESSION_MS_MAX / 1000),
    rendered: boundedInt(value.rendered, CALLBACKS_MAX),
    skipped: boundedInt(value.skipped, CALLBACKS_MAX),
  };
}
