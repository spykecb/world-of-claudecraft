// Folds ONE arrival run (the collector snapshot plus the arrival probe state) into the same
// run record shape the post-load bench uses, so runValidity / applyComparability / summarizeResult
// from post_load_run.mjs apply unchanged. Also the cross-run summary with min / max / IQR per
// statistic and the per-segment (look-around) medians. Pure: no browser, no filesystem.
import {
  ARRIVAL_CURTAIN_GRACE_MS,
  arrivalProof,
  chooseArrivalAnchor,
  gpuPrepEventsInWindow,
  gpuPrepTruncation,
  LOOK_AROUND_DEFAULTS,
  lookAroundSegments,
  unionGpuPrepEvents,
  windowMetrics,
} from './arrival_core.mjs';
import {
  aggregateRuns,
  busyWindows,
  censoredMedian,
  median,
  POST_LOAD_HITCH_MS,
  POST_LOAD_HORIZON_MS,
  POST_LOAD_SETTLE_QUIET_MS,
  POST_LOAD_STUTTER_MS,
  postLoadMetrics,
  samplerCostWindows,
  spreadSummary,
} from './post_load_metrics.mjs';
import {
  applyComparability,
  fadeEndAfter,
  fpsCapProof,
  introPlayedFrom,
  POST_LOAD_RUN_MARGIN_MS,
  pickAnchorReveal,
  summarizeCurtain,
  summarizeResult,
  withValidity,
} from './post_load_run.mjs';

const round1 = (x) => Math.round(x * 10) / 10;
/** The look-around must start within this long after the anchor (inclusive). */
export const LOOK_AROUND_MAX_START_MS = 10000;
/** A walk under this fraction of the target distance is flagged short (not invalid). */
export const WALK_SHORT_FRACTION = 0.8;
/**
 * A walk under this fraction of the requested distance did not walk (the character ran into
 * geometry), so the walk segment measured standing still: the run is invalid, walk-blocked.
 * Exactly the fraction is still a walk.
 */
export const WALK_BLOCKED_FRACTION = 0.5;

/** The earliest detected change (ties keep the probe's priority order). */
export function firstDetection(detections) {
  let best = null;
  for (const d of detections ?? []) {
    if (d && typeof d.atMs === 'number' && (best === null || d.atMs < best.atMs)) best = d;
  }
  return best;
}

/**
 * The anchors of one run. login: transfer null (the page load is the transfer), observed the
 * anchor reveal exactly as post-load picks it. Every other path: transfer = the probe's mark,
 * observed = chooseArrivalAnchor over the whole run (nowMs Infinity, the run is over), null when
 * the arrival never became observable (a curtain still up, or no change at all).
 *
 * The page commits to a detected change once it is graceMs old, so the summary replays the same
 * decision: a cover-up later than the detection plus the grace is NOT the arrival's (it is a
 * later, unrelated curtain, counted by summarizeCurtain), while a reveal is never capped (it
 * only counts after an accepted cover-up).
 */
export function arrivalAnchors(raw, probe, path) {
  if (path === 'login') {
    const at = pickAnchorReveal(raw.transitions, raw.gameAtMs);
    return {
      transferAtMs: null,
      observed: at === null ? null : { kind: 'reveal', atMs: at, coverUpAtMs: null },
    };
  }
  const transferAtMs = typeof probe?.transferAtMs === 'number' ? probe.transferAtMs : null;
  const detection = firstDetection(probe?.detections);
  const coverUpCutoffMs = detection ? detection.atMs + ARRIVAL_CURTAIN_GRACE_MS : Infinity;
  const transitions = (raw.transitions ?? []).filter(
    (tr) => !(tr?.event === 'cover-up' && tr.atMs > coverUpCutoffMs),
  );
  const chosen = chooseArrivalAnchor(
    transitions,
    transferAtMs,
    detection,
    Number.POSITIVE_INFINITY,
    ARRIVAL_CURTAIN_GRACE_MS,
  );
  return { transferAtMs, observed: chosen.state === 'ready' ? chosen : null };
}

const compactGpuReads = (reads) =>
  (reads ?? []).map((r) => ({
    label: r.label,
    atMs: round1(r.atMs),
    ok: r.ok === true,
    liveProgram: r.liveProgram ?? null,
    arrival: r.arrival ?? null,
    costMs: Number.isFinite(r.costMs) ? round1(r.costMs) : null,
    total: Number.isFinite(r.total) ? r.total : null,
    dropped: Number.isFinite(r.dropped) ? r.dropped : null,
  }));

const distance = (a, b) => (a && b ? round1(Math.hypot(a.x - b.x, a.z - b.z)) : null);

/** The look-around report of one run: per-segment metrics, busy, live-program events, proof. */
export function summarizeLookAround(
  raw,
  probe,
  anchorAtMs,
  enabled,
  walkYd = LOOK_AROUND_DEFAULTS.walkYd,
) {
  if (!enabled) return { enabled: false };
  const look = probe?.look ?? null;
  const segments = lookAroundSegments(look, anchorAtMs);
  const events = unionGpuPrepEvents(probe?.gpuPrep);
  const out = { enabled: true, started: look !== null, segments: {} };
  for (const seg of segments) {
    const dur = seg.endAtMs - seg.startAtMs;
    const metrics = windowMetrics(raw.frames, raw.longTasks, seg.startAtMs, seg.endAtMs);
    // (start, end] like the frame series: a sample exactly at the start is the baseline of the
    // first in-window delta, never part of it (the epsilon moves it just before the window)
    const busy = busyWindows(raw.samples, seg.startAtMs + 1e-6, [[0, dur]], [metrics.frames])[0];
    const inWindow = gpuPrepEventsInWindow(events, seg.startAtMs, seg.endAtMs);
    out.segments[seg.name] = {
      startOffsetMs: seg.startOffsetMs,
      endOffsetMs: seg.endOffsetMs,
      ...metrics,
      busyMs: busy.usable && busy.samples > 0 ? busy.totalMs : null,
      busySamples: busy.samples,
      liveProgramEvents: inWindow.filter((e) => e.kind === 'live-program').length,
      liveProgramKeys: inWindow
        .filter((e) => e.kind === 'live-program')
        .map((e) => String(e.key).replace(/\s+/g, ' ').slice(0, 120)),
      arrivalEvents: inWindow.filter((e) => e.kind === 'arrival').length,
    };
  }
  if (look) {
    out.startOffsetMs = typeof anchorAtMs === 'number' ? round1(look.startAtMs - anchorAtMs) : null;
    out.orbit = { yawStart: look.yaw0, startPos: look.startPos };
    const distanceYd = distance(look.walkStartPos, look.walkEndPos);
    out.walk = {
      startPos: look.walkStartPos,
      endPos: look.walkEndPos,
      distanceYd,
      requestedYd: walkYd,
      finished: typeof look.walkEndAtMs === 'number',
      // informational: a wall or a short corridor ended the walk before the target distance
      // (under WALK_BLOCKED_FRACTION it is not a walk at all: lookAroundInvalidReasons)
      short: distanceYd !== null && distanceYd < walkYd * WALK_SHORT_FRACTION,
    };
    out.blockers = look.blockers ?? null;
    out.moveError = look.moveError ?? null;
  }
  return out;
}

/**
 * The walk covered under WALK_BLOCKED_FRACTION of the requested distance. Unknown (no distance or
 * no requested distance) is never judged; a record from before requestedYd existed is judged
 * against LOOK_AROUND_DEFAULTS.walkYd.
 */
export function walkBlocked(walk) {
  const done = walk?.distanceYd;
  const want = walk?.requestedYd ?? LOOK_AROUND_DEFAULTS.walkYd;
  if (typeof done !== 'number' || !(typeof want === 'number' && want > 0)) return false;
  return done < want * WALK_BLOCKED_FRACTION;
}

/** Named reasons the look-around itself did not run as planned (empty when it is off). */
export function lookAroundInvalidReasons(look) {
  if (!look?.enabled) return [];
  if (!look.started || !look.segments?.orbit) return ['look-around-not-run'];
  const reasons = [];
  if (look.blockers?.suspended === true || look.blockers?.modal === true || look.moveError) {
    reasons.push('look-around-blocked');
  }
  if (!look.segments.walk) reasons.push('look-around-incomplete');
  if (walkBlocked(look.walk)) reasons.push('walk-blocked');
  // a look-around that began before the anchor (under the curtain) or long after it is not the
  // plan; a missing offset is never judged here (summarizeLookAround always sets it)
  const start = look.startOffsetMs;
  if (typeof start === 'number' && (start < 0 || start > LOOK_AROUND_MAX_START_MS)) {
    reasons.push('look-around-outside-window');
  }
  return reasons;
}

/** 'clip' for a curtain reveal anchor, 'count' for any other (see summarizeArrivalRun). */
export const straddlerRuleFor = (kind) => (kind === 'reveal' ? 'clip' : 'count');

const nearExitOf = (probe) => {
  const v = probe?.nearDungeonExit ?? probe?.afterAnchor?.nearDungeonExit;
  return typeof v === 'boolean' ? v : null;
};

/**
 * The observed-window hitches with the anchor-straddling frame at its UNCLIPPED length (the
 * revealFrameMs). A clipped straddler that was itself a hitch is the first hitch, ending at the
 * same t as its clipped length; otherwise it is added at endMs (the caller's straddler end, or
 * metrics.straddlerEndMs; null when unknown). Already-counted metrics pass through.
 */
export function unclippedObservedHitches(m, endMs = m?.straddlerEndMs ?? null) {
  const hitches = [...(m?.hitches ?? [])];
  const rf = m?.revealFrameMs;
  if (m?.straddlerCounted === true || !Number.isFinite(rf) || rf <= POST_LOAD_HITCH_MS) {
    return hitches;
  }
  const first = hitches[0];
  if (first && first.atMs === first.ms && first.ms <= rf) {
    hitches[0] = { atMs: first.atMs, ms: rf };
  } else {
    hitches.unshift({ atMs: typeof endMs === 'number' ? endMs : null, ms: rf });
  }
  return hitches;
}

/**
 * Visible hitches of one run record: the frames over 50 / 100 ms the PLAYER sees, unclipped.
 * Those ending in (transfer mark, cover-up] (before a curtain hid the screen) plus those ending
 * in (observed, observed + horizon]; with no curtain the two join into (mark, observed +
 * horizon]. Read from the transfer-anchored hitch list, which covers the whole series and holds
 * every frame after the mark at full length, so it re-derives from a stored record. Login (no
 * mark) uses the observed hitches with the reveal frame unclipped. maxMs is the longest visible
 * frame: exact whenever it is over 50 ms (frames under 50 ms before a cover-up are not stored).
 * null when the run has no observed anchor or no metrics.
 * Returns { over50, over100, maxMs, windows: [[fromAtMs, toAtMs], ...] (absolute clock) }.
 */
export function visibleHitches(run, horizonMs = POST_LOAD_HORIZON_MS) {
  const m = run?.metrics;
  const a = run?.arrival ?? null;
  const observedAt = a?.observedAtMs ?? run?.anchor?.revealAtMs ?? null;
  if (!m || typeof observedAt !== 'number') return null;
  const transferAt = typeof a?.transferAtMs === 'number' ? a.transferAtMs : null;
  const kind = a?.observedKind ?? run?.anchor?.kind ?? 'reveal';
  const rf = Number.isFinite(m.revealFrameMs) ? m.revealFrameMs : null;
  const tm = run?.transferMetrics;
  const maxes = [m.maxFrameMs, rf];
  let list;
  let windows;
  if (transferAt !== null && Array.isArray(tm?.hitches)) {
    const coverUp = kind === 'reveal' && typeof a.coverUpAtMs === 'number' ? a.coverUpAtMs : null;
    windows =
      coverUp === null
        ? [[transferAt, observedAt + horizonMs]]
        : [
            [transferAt, coverUp],
            [observedAt, observedAt + horizonMs],
          ];
    // no curtain: the transfer window (mark, mark + horizon] lies inside the visible span
    if (coverUp === null) maxes.push(tm.maxFrameMs);
    list = tm.hitches.map((h) => ({ endAtMs: transferAt + h.atMs, ms: h.ms }));
  } else {
    windows = [[observedAt, observedAt + horizonMs]];
    // an unknown straddler end lies in (0, 50], inside the window by construction
    list = unclippedObservedHitches(m).map((h) => ({
      endAtMs: observedAt + (h.atMs ?? POST_LOAD_HITCH_MS),
      ms: h.ms,
    }));
  }
  const inside = list.filter((h) => windows.some(([lo, hi]) => h.endAtMs > lo && h.endAtMs <= hi));
  const finite = [...maxes, ...inside.map((h) => h.ms)].filter((x) => Number.isFinite(x));
  return {
    over50: inside.filter((h) => h.ms > POST_LOAD_HITCH_MS).length,
    over100: inside.filter((h) => h.ms > POST_LOAD_STUTTER_MS).length,
    maxMs: finite.length > 0 ? round1(Math.max(...finite)) : null,
    windows: windows.map(([lo, hi]) => [round1(lo), round1(hi)]),
  };
}

/**
 * One arrival run as a run record. Fields beyond the post-load run: path, lookAround (boolean,
 * a comparability key), arrival { transferAtMs, observedAtMs, observedKind, coverUpAtMs,
 * proof, before, after, invalidReasons, command }, transferMetrics / transferBusy (the window
 * anchored on the mark, curtain time included), transferToSettledMs, visible (visibleHitches),
 * look (look-around report), gpuPrep (compact boundary reads) and liveProgram counts for the two
 * windows. The observed window counts the frame that straddles a NON-reveal anchor (a position
 * jump, a delveRun or entry change) unclipped (postLoadMetrics straddler 'count'): with no
 * curtain the player sees that stall. A reveal anchor keeps the clip (that frame ran under the
 * curtain), its full length is the revealFrameMs guard.
 */
export function summarizeArrivalRun(
  raw,
  probe,
  {
    path,
    lookAround = false,
    horizonMs = POST_LOAD_HORIZON_MS,
    marginMs = POST_LOAD_RUN_MARGIN_MS,
    walkYd = LOOK_AROUND_DEFAULTS.walkYd,
  },
) {
  const { transferAtMs, observed } = arrivalAnchors(raw, probe, path);
  // the probe reports nearDungeonExit at top level (or on the anchor state); unknown stays null
  const afterState =
    probe?.afterAnchor == null
      ? null
      : { ...probe.afterAnchor, nearDungeonExit: nearExitOf(probe) };
  const anchorAtMs = observed?.atMs ?? null;
  const callList = Array.isArray(raw.samplerCalls) ? raw.samplerCalls : null;
  const samplerMs = Number.isFinite(raw.samplerMs)
    ? round1(raw.samplerMs)
    : callList
      ? round1(callList.reduce((acc, c) => acc + (Number.isFinite(c?.ms) ? c.ms : 0), 0))
      : null;
  const counts = {
    frames: raw.frames.length,
    framesDropped: raw.framesDropped,
    longTasks: raw.longTasks.length,
    longTasksDropped: raw.longTasksDropped ?? 0,
    samples: raw.samples.length,
    transitions: raw.transitions.length,
    samplerMs,
    samplerCalls: callList ? callList.length : null,
  };
  const login = path === 'login';
  const base = {
    path,
    lookAround: lookAround === true,
    counts,
    curtain: summarizeCurtain(
      raw.transitions,
      anchorAtMs,
      raw.startedAtMs,
      horizonMs + marginMs,
      login ? undefined : transferAtMs,
    ),
    cadence: raw.cadence ?? null,
    fpsCap: fpsCapProof(raw.cadence),
    ui: login ? (raw.ui ?? null) : null,
  };
  const arrival = {
    transferAtMs: transferAtMs === null ? null : round1(transferAtMs),
    observedAtMs: anchorAtMs === null ? null : round1(anchorAtMs),
    observedKind: observed?.kind ?? null,
    coverUpAtMs: observed?.coverUpAtMs == null ? null : round1(observed.coverUpAtMs),
    // transfer to observed: the wait before the player can see the arrival
    observedAfterTransferMs:
      transferAtMs !== null && anchorAtMs !== null ? round1(anchorAtMs - transferAtMs) : null,
    command: probe?.command ?? null,
    before: probe?.before ?? null,
    after: afterState,
    proof: null,
    invalidReasons: [],
  };
  const gpuPrep = compactGpuReads(probe?.gpuPrep);
  if (!login) {
    if (probe?.command && probe.command.ok === false) arrival.invalidReasons.push('command-failed');
  }
  if (anchorAtMs === null) {
    if (!login) arrival.invalidReasons.push('arrival-not-observed');
    const look = lookAround
      ? { enabled: true, started: probe?.look != null, segments: {} }
      : { enabled: false };
    if (lookAround) arrival.invalidReasons.push('look-around-not-run');
    return withValidity({
      ...base,
      arrival,
      look,
      gpuPrep,
      gpuPrepTruncation: gpuPrepTruncation(probe?.gpuPrep),
      noReveal: true,
      anchor: null,
      metrics: null,
      transferMetrics: null,
      busy: [],
      coverToSettledMs: null,
      transferToSettledMs: null,
      visible: null,
      fadeEndMs: null,
      samplerWindowsMs: null,
      introPlayed: null,
    });
  }
  if (!login) {
    arrival.proof = arrivalProof(path, probe?.before, afterState);
    arrival.invalidReasons.push(...arrival.proof.reasons);
  }
  const frames = raw.frames;
  const metrics = postLoadMetrics(
    { frameTimestampsMs: frames, revealAtMs: anchorAtMs, longTasks: raw.longTasks },
    { horizonMs, straddler: straddlerRuleFor(observed.kind) },
  );
  const transferMetrics =
    transferAtMs === null
      ? null
      : postLoadMetrics(
          { frameTimestampsMs: frames, revealAtMs: transferAtMs, longTasks: raw.longTasks },
          { horizonMs },
        );
  const look = summarizeLookAround(raw, probe, anchorAtMs, lookAround === true, walkYd);
  arrival.invalidReasons.push(...lookAroundInvalidReasons(look));
  const gpuPrepNote = gpuPrepTruncation(probe?.gpuPrep);
  // the transfer window needs its own full quiet tail, or its settle would be a lie
  if (transferMetrics && transferMetrics.seriesEndMs < horizonMs + 3000) {
    arrival.invalidReasons.push('short-transfer-series');
  }
  const events = unionGpuPrepEvents(probe?.gpuPrep);
  const liveIn = (from, to) => gpuPrepEventsInWindow(events, from, to, ['live-program']).length;
  const curtainUpMs = base.curtain.curtainUpMs;
  const settleOf = (m) => (m?.settled ? m.timeToSettleMs : null);
  const startOfWait = observed.coverUpAtMs ?? transferAtMs;
  const record = {
    ...base,
    arrival,
    look,
    gpuPrep,
    gpuPrepTruncation: gpuPrepNote,
    liveProgram: {
      observedWindow: liveIn(anchorAtMs, anchorAtMs + horizonMs),
      transferWindow: transferAtMs === null ? null : liveIn(transferAtMs, transferAtMs + horizonMs),
      total: events.filter((e) => e.kind === 'live-program').length,
    },
    noReveal: false,
    anchor: {
      kind: observed.kind,
      revealAtMs: round1(anchorAtMs),
      gameAtMs: round1(raw.gameAtMs),
      // login only: how long after the reveal the first perf sample was taken
      gameOffsetMs: login ? round1(raw.gameAtMs - anchorAtMs) : null,
    },
    metrics,
    transferMetrics,
    busy: busyWindows(raw.samples, anchorAtMs, undefined, metrics.windowFrames),
    transferBusy:
      transferAtMs === null
        ? null
        : busyWindows(raw.samples, transferAtMs, undefined, transferMetrics.windowFrames),
    // the whole wait a player sees: curtain up (or the command, with no curtain) to settled
    coverToSettledMs: login
      ? typeof curtainUpMs === 'number' && metrics.settled
        ? round1(curtainUpMs + metrics.timeToSettleMs)
        : null
      : metrics.settled
        ? round1(anchorAtMs - startOfWait + metrics.timeToSettleMs)
        : null,
    transferToSettledMs:
      transferAtMs !== null && settleOf(metrics) !== null
        ? round1(anchorAtMs - transferAtMs + metrics.timeToSettleMs)
        : null,
    fadeEndMs: fadeEndAfter(raw.curtain?.fadeEnds, anchorAtMs),
    samplerWindowsMs: samplerCostWindows(callList, anchorAtMs),
    introPlayed: login ? introPlayedFrom(raw.ui, anchorAtMs) : null,
  };
  record.visible = visibleHitches(record, horizonMs);
  return withValidity(record);
}

// ---------------------------------------------------------------------------------------
// Cross-run summary
// ---------------------------------------------------------------------------------------

const SEGMENT_FIELDS = [
  'over50',
  'over100',
  'maxFrameMs',
  'p99FrameMs',
  'fps',
  'longTaskCount',
  'busyMs',
  'liveProgramEvents',
];

const spreadOf = (good, pick) => spreadSummary(good.map(pick));

/**
 * summarizeResult(runs) plus what the arrival baseline needs: min / max / IQR per statistic
 * (spread), the transfer-anchored window medians, the per-segment medians and the live-program
 * medians. A settle spread covers only the runs that settled (unsettledRuns counts the rest).
 */
export function summarizeArrivalResult(runs) {
  const annotated = applyComparability(runs ?? []);
  const base = summarizeResult(annotated);
  const good = annotated.filter((r) => r.valid);
  const settleValues = good.map((r) => (r.metrics?.settled ? r.metrics.timeToSettleMs : null));
  const spread = {
    over50: spreadOf(good, (r) => r.metrics?.over50),
    over100: spreadOf(good, (r) => r.metrics?.over100),
    maxFrameMs: spreadOf(good, (r) => r.metrics?.maxFrameMs),
    settleMs: spreadSummary(settleValues),
    unsettledRuns: good.filter((r) => r.metrics && r.metrics.settled === false).length,
    coverToSettledMs: spreadOf(good, (r) => r.coverToSettledMs),
    curtainUpMs: spreadOf(good, (r) => r.curtain?.curtainUpMs),
    revealFrameMs: spreadOf(good, (r) => r.metrics?.revealFrameMs),
    observedAfterTransferMs: spreadOf(good, (r) => r.arrival?.observedAfterTransferMs),
    transferToSettledMs: spreadOf(good, (r) => r.transferToSettledMs),
    visibleOver50: spreadOf(good, (r) => r.visible?.over50),
    visibleOver100: spreadOf(good, (r) => r.visible?.over100),
    visibleMaxMs: spreadOf(good, (r) => r.visible?.maxMs),
  };
  // mark to settled, curtain included, CENSORED like the settle median: a valid run that never
  // settled ranks +Infinity (never dropped), so read it with transferToSettledRuns / N
  const withMark = good.filter((r) => typeof r.arrival?.transferAtMs === 'number' && r.metrics);
  const tts = censoredMedian(
    withMark.map((r) =>
      r.metrics.settled === false ? Number.POSITIVE_INFINITY : r.transferToSettledMs,
    ),
  );
  const withTransfer = good.filter((r) => r.transferMetrics);
  const tAgg = aggregateRuns(withTransfer.map((r) => r.transferMetrics));
  // transfer.* is the window anchored on the MARK: transfer.settleMs is the end of the last hitch
  // after the mark (hitches between the mark and the observed anchor included, the mark frame
  // clipped). transferToSettledMs (below) is a different quantity: observed anchor offset plus
  // the OBSERVED window's settle. They agree only when no hitch sits between mark and anchor.
  const transfer =
    withTransfer.length === 0
      ? null
      : {
          validRuns: withTransfer.length,
          settledRuns: tAgg.settledRuns,
          settleMs: tAgg.median.timeToSettleMs ?? null,
          settleCensored: tAgg.settleCensored,
          over50: tAgg.median.over50 ?? null,
          over100: tAgg.median.over100 ?? null,
          maxFrameMs: tAgg.median.maxFrameMs ?? null,
          fpsOverall: tAgg.median.fpsOverall ?? null,
          over50Spread: spreadOf(withTransfer, (r) => r.transferMetrics.over50),
        };
  const segments = {};
  for (const name of ['orbit', 'walk', 'lookAround']) {
    const have = good.filter((r) => r.look?.segments?.[name]);
    if (have.length === 0) continue;
    const entry = { runs: have.length };
    for (const field of SEGMENT_FIELDS) {
      entry[field] = median(have.map((r) => r.look.segments[name][field]));
      entry[`${field}Spread`] = spreadOf(have, (r) => r.look.segments[name][field]);
    }
    if (name === 'walk') {
      entry.distanceYd = median(have.map((r) => r.look.walk?.distanceYd));
    }
    segments[name] = entry;
  }
  return {
    ...base,
    path: good[0]?.path ?? annotated[0]?.path ?? null,
    spread,
    transfer,
    segments,
    liveProgram: {
      observedWindow: median(good.map((r) => r.liveProgram?.observedWindow)),
      transferWindow: median(good.map((r) => r.liveProgram?.transferWindow)),
      total: median(good.map((r) => r.liveProgram?.total)),
    },
    observedAfterTransferMs: median(good.map((r) => r.arrival?.observedAfterTransferMs)),
    transferToSettledMs: tts.value,
    transferToSettledCensored: tts.censored,
    transferToSettledRuns: withMark.filter((r) => r.metrics.settled === true).length,
    transferToSettledN: withMark.length,
    // the Phase 7 comparison statistic: frames the player sees (visibleHitches), per run median
    visibleOver50: median(good.map((r) => r.visible?.over50)),
    visibleOver100: median(good.map((r) => r.visible?.over100)),
    visibleMaxMs: median(good.map((r) => r.visible?.maxMs)),
    observedKinds: [...new Set(good.map((r) => r.arrival?.observedKind).filter(Boolean))],
    // runs whose gpuPrep ring lost live-program events: their live-program counts are lower bounds
    gpuPrepTruncatedRuns: good.filter((r) => r.gpuPrepTruncation?.truncated === true).length,
  };
}

// ---------------------------------------------------------------------------------------
// Re-derivation from a stored record (no recapture)
// ---------------------------------------------------------------------------------------

/** The rules a re-derivation applies (recorded in the result metadata as rederived.rules). */
export const ARRIVAL_REDERIVE_RULES = Object.freeze([
  'straddler-counted-on-non-reveal-anchor',
  'visible-hitches',
  'censored-transfer-to-settled',
  'walk-blocked',
  'dungeon-enter-proof-movement-only',
]);

const round2 = (x) => Math.round(x * 100) / 100;
const STRADDLER_END_SLACK_MS = 0.2;
const settleOfMetrics = (m) => (m?.settled === true ? m.timeToSettleMs : null);

/**
 * Observed metrics of a STORED record re-derived under straddler 'count', without the frames:
 * revealFrameMs is the straddler's unclipped length. When the clipped straddler was itself a
 * hitch it is the first hitch (its end t equals its clipped length); otherwise, if the unclipped
 * frame is a hitch, its end is read from the transfer-anchored hitch list (same rounded length,
 * ending just after the observed anchor). over50, over100, maxFrameMs, the hitch list and settle
 * follow; the distribution statistics (fps, p99, medianFrameMs, iqrFrameMs) are clipped by
 * definition and stay. Equal to postLoadMetrics(..., { straddler: 'count' }) on the same frames
 * (pinned by a test). Metrics already counted pass through unchanged.
 */
export function countStraddlerInStoredMetrics(
  m,
  { transferAtMs = null, observedAtMs = null, transferHitches = [] } = {},
) {
  if (!m || m.straddlerCounted === true) return m;
  const rf = m.revealFrameMs;
  if (!Number.isFinite(rf)) return { ...m, straddlerCounted: true };
  const hitches = [...(m.hitches ?? [])];
  const out = {
    ...m,
    straddlerCounted: true,
    maxFrameMs: Number.isFinite(m.maxFrameMs) ? Math.max(m.maxFrameMs, rf) : m.maxFrameMs,
  };
  const first = hitches[0];
  if (first && first.atMs === first.ms && first.ms <= rf) {
    // the clipped straddler was already a hitch: only its length changes
    if (rf > POST_LOAD_STUTTER_MS && first.ms <= POST_LOAD_STUTTER_MS) out.over100 = m.over100 + 1;
    hitches[0] = { atMs: first.atMs, ms: rf };
    out.hitches = hitches;
    out.straddlerEndMs = m.straddlerEndMs ?? first.atMs;
    return out;
  }
  if (rf <= POST_LOAD_HITCH_MS) return out;
  out.over50 = m.over50 + 1;
  if (rf > POST_LOAD_STUTTER_MS) out.over100 = m.over100 + 1;
  let endMs = typeof m.straddlerEndMs === 'number' ? m.straddlerEndMs : null;
  if (endMs === null && typeof transferAtMs === 'number' && typeof observedAtMs === 'number') {
    let best = null;
    for (const h of transferHitches ?? []) {
      if (!h || Math.abs(h.ms - rf) > 0.011) continue;
      const rel = transferAtMs + h.atMs - observedAtMs;
      // anchors are stored to 0.1 ms, so allow that much on the early side
      if (rel <= -STRADDLER_END_SLACK_MS || rel > POST_LOAD_HITCH_MS + STRADDLER_END_SLACK_MS) {
        continue;
      }
      if (best === null || Math.abs(rel) < Math.abs(best)) best = rel;
    }
    if (best !== null) endMs = round2(Math.max(0.01, best));
  }
  out.straddlerEndMs = endMs;
  out.hitches = [{ atMs: endMs, ms: rf }, ...hitches];
  // the new hitch is the earliest: it moves settle only when the run had no hitch at all
  if (hitches.length === 0 && m.settled === true && typeof endMs === 'number') {
    const quiet =
      Number.isFinite(m.seriesEndMs) && m.seriesEndMs - endMs >= POST_LOAD_SETTLE_QUIET_MS;
    out.timeToSettleMs = quiet ? endMs : null;
    out.settled = quiet;
  }
  return out;
}

/**
 * One stored arrival run record re-derived with the current rules, without recapturing: the
 * observed metrics count a non-reveal straddler (countStraddlerInStoredMetrics, with the settle
 * change carried into coverToSettledMs and transferToSettledMs), the visible hitches, the
 * walk-blocked reason and the dungeon-enter proof (nearDungeonExit was not captured before it
 * existed, so such a proof reads 'movement-only'). Validity is recomputed. Error runs and runs
 * with no observed metrics only gain the proof and walk checks. Idempotent.
 */
export function rederiveArrivalRun(
  run,
  { walkYd = LOOK_AROUND_DEFAULTS.walkYd, horizonMs = POST_LOAD_HORIZON_MS } = {},
) {
  if (!run || run.error) return run;
  const next = { ...run };
  const kind = run.arrival?.observedKind ?? run.anchor?.kind ?? null;
  if (run.metrics && kind && kind !== 'reveal') {
    const m = countStraddlerInStoredMetrics(run.metrics, {
      transferAtMs: run.arrival?.transferAtMs,
      observedAtMs: run.arrival?.observedAtMs,
      transferHitches: run.transferMetrics?.hitches,
    });
    const before = settleOfMetrics(run.metrics);
    const after = settleOfMetrics(m);
    next.metrics = m;
    if (before !== after) {
      const shift = (v) =>
        typeof v === 'number' && after !== null && before !== null
          ? round1(v + after - before)
          : null;
      next.coverToSettledMs = shift(run.coverToSettledMs);
      next.transferToSettledMs = shift(run.transferToSettledMs);
    }
  }
  if (run.arrival) {
    const arrival = { ...run.arrival };
    let reasons = [...(arrival.invalidReasons ?? [])];
    if (run.path !== 'login' && arrival.proof) {
      const old = arrival.proof.reasons ?? [];
      arrival.proof = arrivalProof(run.path, arrival.before, arrival.after);
      reasons = reasons.filter((r) => !old.includes(r));
      reasons.push(...arrival.proof.reasons);
    }
    if (run.look?.enabled && run.look.walk) {
      next.look = { ...run.look, walk: { requestedYd: walkYd, ...run.look.walk } };
      if (walkBlocked(next.look.walk) && !reasons.includes('walk-blocked')) {
        reasons.push('walk-blocked');
      }
    }
    arrival.invalidReasons = reasons;
    next.arrival = arrival;
  }
  next.visible = next.metrics ? visibleHitches(next, horizonMs) : null;
  return withValidity(next);
}

/**
 * A stored arrival result (one cell's results[0]) re-derived: every measured run through
 * rederiveArrivalRun, then comparability, the median block and summarizeArrivalResult again.
 * metadata.rederived records the rules, `at` (the caller's clock) and what could NOT be
 * re-derived from stored data. Warm-up runs are left as captured (never part of a median).
 */
export function rederiveArrivalResult(result, { at = null } = {}) {
  const meta = result?.metadata ?? {};
  const walkYd = meta.lookAroundPlan?.walkYd ?? LOOK_AROUND_DEFAULTS.walkYd;
  const horizonMs = meta.horizonMs ?? POST_LOAD_HORIZON_MS;
  const runs = applyComparability(
    (result?.runs ?? []).map((r) => rederiveArrivalRun(r, { walkYd, horizonMs })),
  );
  const good = runs.filter((r) => r.valid);
  return {
    ...result,
    metadata: {
      ...meta,
      rederived: {
        at,
        rules: [...ARRIVAL_REDERIVE_RULES],
        notRederived: [
          'nearDungeonExit (not captured: dungeon-enter proofs read movement-only)',
          'visibleMaxMs under 50 ms before a cover-up (sub-50 ms frames are not stored)',
          'dirtyPaths (not captured: dirty included the capture out dir)',
        ],
      },
    },
    runs,
    median: good.length > 0 ? aggregateRuns(good.map((r) => r.metrics)).median : null,
    summary: summarizeArrivalResult(runs),
  };
}
