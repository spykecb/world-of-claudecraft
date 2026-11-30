// Pure arrival-bench core: the path table, the anchor choice, the per-path proof of entry, the
// look-around plan and the per-segment windows. No DOM, no puppeteer: every input is plain data,
// so it unit-tests directly (tests/arrival_core.test.mjs). The page half is arrival_probe.mjs,
// the orchestration is arrival_run.mjs.
//
// Two anchors per arrival run, both on the page performance.now() clock:
//   transferAt  the mark taken in the SAME evaluate that issues the arrival command;
//   observedAt  when the player can first see the arrival: the first curtain `reveal` after the
//               mark when a curtain rose, else the first detected change (a delveRun identity
//               change, a dungeonEntrySeq bump, a position jump over ARRIVAL_JUMP_YD).
// Windows are measured from BOTH (postLoadMetrics is anchor agnostic).

import { POST_LOAD_SETTLE_QUIET_MS } from './post_load_metrics.mjs';

/** The arrival paths, in the order the matrix runs them. `login` is the Phase 1 path. */
export const ARRIVAL_PATHS = Object.freeze([
  'login',
  'teleport',
  'delve-enter',
  'delve-leave',
  'dungeon-enter',
  'dungeon-leave',
]);

/** A position change of at least this many yards between two checks is a transfer. */
export const ARRIVAL_JUMP_YD = 30;
/** The login window must be this old before the arrival mark, so login cost is not measured. */
export const ARRIVAL_LOGIN_QUIET_MS = 13000;
/** Quiet time after an unmeasured setup step (teleport, enter) before the next one or the mark. */
export const ARRIVAL_SETUP_QUIET_MS = 13000;
/** A change with no curtain rising within this long is a curtain-less arrival (a delve enter). */
export const ARRIVAL_CURTAIN_GRACE_MS = 1500;
/** The level the delve needs (minLevel 12) and the dungeon is comfortable at. */
export const ARRIVAL_PLAYER_LEVEL = 14;

export const LITANY_DOOR = Object.freeze({ x: -95, z: 505 });
export const LITANY_ID = 'drowned_litany';
export const LITANY_TIER = 'normal';
export const CRYPT_ID = 'hollow_crypt';
export const CRYPT_DOOR = Object.freeze({ x: 80, z: 90 });
/** Standing point a few yards from the door entity (the server requires < 8 yd). */
export const CRYPT_DOOR_STAND = Object.freeze({ x: 80, z: 84 });

const step = (type, extra = {}) => ({ type, ...extra });
const teleportTo = ({ x, z }) => step('teleport', { x, z });
const enterDelve = step('enterDelve', { delveId: LITANY_ID, tierId: LITANY_TIER });
const enterDungeon = step('enterDungeon', { dungeonId: CRYPT_ID });

/**
 * Per path: `setup` (unmeasured steps, each followed by a quiet wait) and `command` (the one step
 * issued in the same evaluate as the mark; null for login, which is the page load itself).
 * dungeon-leave's second setup step (walk to the exit) is resolved page side: the exit entity is
 * found at run time (`teleportToExit`).
 */
export const ARRIVAL_SPECS = Object.freeze({
  login: Object.freeze({ path: 'login', setup: [], command: null }),
  teleport: Object.freeze({
    path: 'teleport',
    setup: [],
    command: teleportTo(LITANY_DOOR),
  }),
  'delve-enter': Object.freeze({
    path: 'delve-enter',
    setup: [teleportTo(LITANY_DOOR)],
    command: enterDelve,
  }),
  'delve-leave': Object.freeze({
    path: 'delve-leave',
    setup: [teleportTo(LITANY_DOOR), enterDelve],
    command: step('leaveDelve'),
  }),
  'dungeon-enter': Object.freeze({
    path: 'dungeon-enter',
    setup: [teleportTo(CRYPT_DOOR_STAND)],
    command: enterDungeon,
  }),
  'dungeon-leave': Object.freeze({
    path: 'dungeon-leave',
    setup: [teleportTo(CRYPT_DOOR_STAND), enterDungeon, step('teleportToExit')],
    command: step('leaveDungeon'),
  }),
});

export function arrivalSpec(path) {
  const spec = ARRIVAL_SPECS[path];
  if (!spec)
    throw new Error(`arrival --path must be one of ${ARRIVAL_PATHS.join('|')}, got "${path}"`);
  return spec;
}

/**
 * Pick the observed anchor. SELF-CONTAINED on purpose: the probe stringifies it into the page, so
 * the page decides when to start a look-around with the very rule the summary uses afterwards.
 *   transitions: the collector's [{atMs, event}] ('cover-up' | 'reveal'), transferAtMs: the mark,
 *   detection: the first detected change after the mark ({atMs, kind}) or null,
 *   nowMs: the clock now (Infinity for a finished run), graceMs: ARRIVAL_CURTAIN_GRACE_MS.
 * Result { state, kind, atMs, coverUpAtMs }:
 *   - a cover-up after the mark, then a reveal: ready, kind 'reveal', atMs = that reveal;
 *   - a cover-up after the mark, no reveal yet: pending (the curtain is still up);
 *   - no curtain, a detected change at least graceMs old: ready, kind = detection.kind;
 *   - no curtain, a younger change: pending (a curtain may still rise);
 *   - nothing happened: state 'none'.
 * A transition at or before the mark is never the arrival's (strictly after).
 */
export function chooseArrivalAnchor(transitions, transferAtMs, detection, nowMs, graceMs) {
  if (typeof transferAtMs !== 'number') {
    return { state: 'none', kind: null, atMs: null, coverUpAtMs: null };
  }
  let coverUpAtMs = null;
  let revealAtMs = null;
  for (const tr of transitions ?? []) {
    if (!tr || typeof tr.atMs !== 'number' || !(tr.atMs > transferAtMs)) continue;
    if (tr.event === 'cover-up' && coverUpAtMs === null) coverUpAtMs = tr.atMs;
    else if (tr.event === 'reveal' && coverUpAtMs !== null && revealAtMs === null) {
      revealAtMs = tr.atMs;
    }
  }
  if (revealAtMs !== null) return { state: 'ready', kind: 'reveal', atMs: revealAtMs, coverUpAtMs };
  if (coverUpAtMs !== null) return { state: 'pending', kind: 'reveal', atMs: null, coverUpAtMs };
  if (detection && typeof detection.atMs === 'number') {
    const ready = nowMs - detection.atMs >= graceMs;
    return {
      state: ready ? 'ready' : 'pending',
      kind: detection.kind ?? 'change',
      atMs: ready ? detection.atMs : null,
      coverUpAtMs: null,
    };
  }
  return { state: 'none', kind: null, atMs: null, coverUpAtMs: null };
}

const dist = (a, b) =>
  a && b && Number.isFinite(a.x) && Number.isFinite(b.x) ? Math.hypot(a.x - b.x, a.z - b.z) : null;

/**
 * Proof the path really took effect, from the state just before the mark (`before`) and at the
 * observed anchor (`after`), both { pos: {x,z}, delveRunKey, dungeonEntrySeq }; `after` may also
 * carry nearDungeonExit (true / false / null: a mirrored dungeon_exit entity near the player
 * after a dungeon enter, null when unknown). Returns { ok, reasons, movedYd, proof }: reasons
 * are NAMED so a run that did not take is invalid with a reason, never silently measured as a
 * quiet window. proof names the evidence a dungeon enter rests on ('dungeon-exit' or
 * 'movement-only'); null for every other path.
 *   teleport      moved >= ARRIVAL_JUMP_YD                              teleport-not-taken
 *   delve-enter   no run before, a drowned_litany run after              delve-not-entered
 *   delve-leave   a litany run before (setup-not-inside), none after     delve-not-left
 *   dungeon-enter moved >= jump, entrySeq up when both reads exist, and   dungeon-not-entered
 *                 nearDungeonExit === true when it is known (false fails; null or absent falls
 *                 back to the movement proof alone, flagged proof 'movement-only': online the
 *                 client mirror does not carry dungeonEntrySeq, so the seq check is dead there)
 *   dungeon-leave started far from the door (setup-not-inside), moved >= jump, landed within
 *                 ARRIVAL_JUMP_YD of the door                            dungeon-not-left
 */
export function arrivalProof(path, before, after) {
  const reasons = [];
  const movedYd = dist(before?.pos, after?.pos);
  const jumped = movedYd !== null && movedYd >= ARRIVAL_JUMP_YD;
  let proof = null;
  const key = (state) => (typeof state?.delveRunKey === 'string' ? state.delveRunKey : null);
  switch (path) {
    case 'login':
      break;
    case 'teleport':
      if (!jumped) reasons.push('teleport-not-taken');
      break;
    case 'delve-enter':
      if (key(before) !== null) reasons.push('setup-not-outside');
      if (!(key(after)?.startsWith(`${LITANY_ID}:`) ?? false)) reasons.push('delve-not-entered');
      break;
    case 'delve-leave':
      if (!(key(before)?.startsWith(`${LITANY_ID}:`) ?? false)) reasons.push('setup-not-inside');
      if (key(after) !== null) reasons.push('delve-not-left');
      break;
    case 'dungeon-enter': {
      const seqUp =
        Number.isFinite(before?.dungeonEntrySeq) && Number.isFinite(after?.dungeonEntrySeq)
          ? after.dungeonEntrySeq > before.dungeonEntrySeq
          : null;
      const near = typeof after?.nearDungeonExit === 'boolean' ? after.nearDungeonExit : null;
      proof = near === null ? 'movement-only' : 'dungeon-exit';
      if (!jumped || seqUp === false || near === false) reasons.push('dungeon-not-entered');
      break;
    }
    case 'dungeon-leave': {
      const fromDoor = dist(before?.pos, CRYPT_DOOR);
      if (fromDoor === null || fromDoor < ARRIVAL_JUMP_YD) reasons.push('setup-not-inside');
      const toDoor = dist(after?.pos, CRYPT_DOOR);
      if (!jumped || toDoor === null || toDoor >= ARRIVAL_JUMP_YD) {
        reasons.push('dungeon-not-left');
      }
      break;
    }
    default:
      reasons.push('unknown-path');
  }
  return {
    ok: reasons.length === 0,
    reasons,
    movedYd: movedYd === null ? null : Math.round(movedYd * 10) / 10,
    proof,
  };
}

// ---------------------------------------------------------------------------------------
// Look-around
// ---------------------------------------------------------------------------------------

export const LOOK_AROUND_DEFAULTS = Object.freeze({
  orbitMs: 3000,
  walkYd: 60,
  /** Walk cap: 60 yd at RUN_SPEED 7 yd/s is about 8.6 s; the cap covers a slower or blocked walk. */
  walkMaxMs: 12000,
  /** A pinned first walk heading in radians (sim convention, 0 = +z), or null for the page's
   *  own pick (away from a door, else the arrival facing). The login spawn's arrival facing
   *  (-x) walks into geometry after about 24 yd, so a login look-around pins a clear route
   *  (`--walk-heading`); the stall turns still apply after it. */
  walkHeading: null,
});

/**
 * The look-around timeline relative to its own start (the arrival anchor, or the moment the
 * harness got control back for a login). The walk ends when walkYd is covered OR walkMaxMs
 * passed, so the series must run walkMaxMs past the orbit in the worst case.
 */
export function lookAroundPlan(opts = {}) {
  const o = { ...LOOK_AROUND_DEFAULTS, ...opts };
  return {
    orbitMs: o.orbitMs,
    walkYd: o.walkYd,
    walkMaxMs: o.walkMaxMs,
    walkHeading: Number.isFinite(o.walkHeading) ? o.walkHeading : null,
    // the nominal end; the real one is recorded (walkEndAtMs) when the walk finishes
    maxEndMs: o.orbitMs + o.walkMaxMs,
  };
}

/**
 * Wait needed after the anchor for a run to be fully covered: the larger of the primary horizon
 * and the look-around worst case (look-around start offset + plan), plus the settle quiet window.
 */
export function arrivalSeriesNeedMs({
  horizonMs,
  marginMs = POST_LOAD_SETTLE_QUIET_MS,
  lookAround,
}) {
  const lookEnd = lookAround ? (lookAround.startOffsetMs ?? 0) + lookAround.maxEndMs : 0;
  return Math.max(horizonMs, lookEnd) + marginMs;
}

/**
 * Per-segment windows (absolute clock) from what the page recorded. orbit: [start, orbitEnd],
 * walk: [orbitEnd, walkEnd], lookAround: [start, walkEnd]. A segment that never finished (the
 * page stopped it, or no end time) is dropped. Offsets are relative to `anchorAtMs`.
 */
export function lookAroundSegments(look, anchorAtMs) {
  if (!look || typeof look.startAtMs !== 'number') return [];
  const rel = (t) =>
    typeof anchorAtMs === 'number' ? Math.round((t - anchorAtMs) * 10) / 10 : null;
  const seg = (name, from, to) =>
    typeof from === 'number' && typeof to === 'number' && to > from
      ? { name, startAtMs: from, endAtMs: to, startOffsetMs: rel(from), endOffsetMs: rel(to) }
      : null;
  return [
    seg('orbit', look.startAtMs, look.orbitEndAtMs),
    seg('walk', look.orbitEndAtMs, look.walkEndAtMs),
    seg('lookAround', look.startAtMs, look.walkEndAtMs),
  ].filter(Boolean);
}

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * Metrics of one window [startAtMs, endAtMs] of the frame series: the intervals ENDING in
 * (start, end] (an interval ending exactly at the start is excluded, one ending exactly at the
 * end is included, the same boundary rule as postLoadMetrics), clipped at the start. STRICT >50
 * and >100 ms. FPS is interval based (1000 n / sum d). Long tasks count by start in [start, end).
 */
export function windowMetrics(
  frames,
  longTasks,
  startAtMs,
  endAtMs,
  hitchMs = 50,
  stutterMs = 100,
) {
  const ts = (frames ?? []).filter((x) => Number.isFinite(x));
  const ds = [];
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i];
    if (!(t > startAtMs) || t > endAtMs) continue;
    ds.push(ts[i - 1] < startAtMs ? t - startAtMs : t - ts[i - 1]);
  }
  const sorted = [...ds].sort((a, b) => a - b);
  const sum = ds.reduce((a, d) => a + d, 0);
  const n = ds.length;
  const long = (longTasks ?? []).filter((lt) => lt.startMs >= startAtMs && lt.startMs < endAtMs);
  return {
    durationMs: round1(endAtMs - startAtMs),
    frames: n,
    over50: ds.filter((d) => d > hitchMs).length,
    over100: ds.filter((d) => d > stutterMs).length,
    maxFrameMs: n > 0 ? round1(sorted[n - 1]) : null,
    p99FrameMs:
      n > 0 ? round1(sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.99 * n) - 1))]) : null,
    fps: n > 0 && sum > 0 ? Math.round((100000 * n) / sum) / 100 : null,
    longTaskCount: long.length,
    longTaskTotalMs: round1(
      long.reduce((a, lt) => a + (Number.isFinite(lt.durationMs) ? lt.durationMs : 0), 0),
    ),
  };
}

/**
 * The gpuPrep events that fall inside a window: kind is 'live-program' or 'arrival' (both are
 * shipped), atMs on the page performance.now clock, the window (start, end] (exclusive start,
 * inclusive end: the boundary rule of the frame series, so an event on the shared edge of two
 * adjacent windows belongs to exactly one of them). Events from
 * several snapshots may overlap (the ring is bounded, the page reads it at boundaries), so the
 * union is deduplicated on kind + key + atMs.
 */
export function gpuPrepEventsInWindow(
  events,
  startAtMs,
  endAtMs,
  kinds = ['live-program', 'arrival'],
) {
  const seen = new Set();
  const out = [];
  for (const ev of events ?? []) {
    if (!ev || !kinds.includes(ev.kind) || !Number.isFinite(ev.atMs)) continue;
    if (!(ev.atMs > startAtMs) || ev.atMs > endAtMs) continue;
    const id = `${ev.kind}|${ev.key}|${ev.atMs}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(ev);
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/**
 * Did the bounded gpuPrep event ring lose live-program events between the page's reads? Each read
 * is { ok, liveProgram (the lifetime counter), events, dropped }. For consecutive ok reads the
 * counter's rise is how many live-program events happened between them; the events NEW in the
 * later read (deduplicated on kind + key + atMs, like the union) are how many survived in the
 * ring. A rise bigger than that is lost evidence: the run's live-program counts are then lower
 * bounds. Informational, never a validity reason. ringDropped is the last read's total fallen out
 * of the ring (every kind, so it alone proves nothing).
 */
export function gpuPrepTruncation(reads) {
  const seen = new Set();
  let prevCount = null;
  let missed = 0;
  let okReads = 0;
  let ringDropped = null;
  for (const read of reads ?? []) {
    if (!read || read.ok !== true) continue;
    okReads++;
    let fresh = 0;
    for (const ev of read.events ?? []) {
      if (ev?.kind !== 'live-program' || !Number.isFinite(ev.atMs)) continue;
      const id = `${ev.key}|${ev.atMs}`;
      if (seen.has(id)) continue;
      seen.add(id);
      fresh++;
    }
    if (Number.isFinite(read.liveProgram)) {
      if (prevCount !== null && read.liveProgram - prevCount > fresh) {
        missed += read.liveProgram - prevCount - fresh;
      }
      prevCount = read.liveProgram;
    }
    if (Number.isFinite(read.dropped)) ringDropped = read.dropped;
  }
  return { truncated: missed > 0, missedLiveProgramEvents: missed, ringDropped, reads: okReads };
}

/** The deduplicated union of the events of several gpuPrep snapshots (each { events: [...] }). */
export function unionGpuPrepEvents(snapshots) {
  const seen = new Set();
  const out = [];
  for (const snap of snapshots ?? []) {
    for (const ev of snap?.events ?? []) {
      if (!ev || !Number.isFinite(ev.atMs)) continue;
      const id = `${ev.kind}|${ev.key}|${ev.atMs}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(ev);
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}
