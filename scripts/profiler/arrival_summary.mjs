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
  median,
  POST_LOAD_HORIZON_MS,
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
export function summarizeLookAround(raw, probe, anchorAtMs, enabled) {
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
      finished: typeof look.walkEndAtMs === 'number',
      // informational: a wall or a short corridor ended the walk before the target distance
      short: distanceYd !== null && distanceYd < LOOK_AROUND_DEFAULTS.walkYd * WALK_SHORT_FRACTION,
    };
    out.blockers = look.blockers ?? null;
    out.moveError = look.moveError ?? null;
  }
  return out;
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
  // a look-around that began before the anchor (under the curtain) or long after it is not the
  // plan; a missing offset is never judged here (summarizeLookAround always sets it)
  const start = look.startOffsetMs;
  if (typeof start === 'number' && (start < 0 || start > LOOK_AROUND_MAX_START_MS)) {
    reasons.push('look-around-outside-window');
  }
  return reasons;
}

/**
 * One arrival run as a run record. Fields beyond the post-load run: path, lookAround (boolean,
 * a comparability key), arrival { transferAtMs, observedAtMs, observedKind, coverUpAtMs,
 * proof, before, after, invalidReasons, command }, transferMetrics / transferBusy (the window
 * anchored on the mark, curtain time included), transferToSettledMs, look (look-around report),
 * gpuPrep (compact boundary reads) and liveProgram counts for the two windows.
 */
export function summarizeArrivalRun(
  raw,
  probe,
  {
    path,
    lookAround = false,
    horizonMs = POST_LOAD_HORIZON_MS,
    marginMs = POST_LOAD_RUN_MARGIN_MS,
  },
) {
  const { transferAtMs, observed } = arrivalAnchors(raw, probe, path);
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
    after: probe?.afterAnchor ?? null,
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
      fadeEndMs: null,
      samplerWindowsMs: null,
      introPlayed: null,
    });
  }
  if (!login) {
    arrival.proof = arrivalProof(path, probe?.before, probe?.afterAnchor);
    arrival.invalidReasons.push(...arrival.proof.reasons);
  }
  const frames = raw.frames;
  const metrics = postLoadMetrics(
    { frameTimestampsMs: frames, revealAtMs: anchorAtMs, longTasks: raw.longTasks },
    { horizonMs },
  );
  const transferMetrics =
    transferAtMs === null
      ? null
      : postLoadMetrics(
          { frameTimestampsMs: frames, revealAtMs: transferAtMs, longTasks: raw.longTasks },
          { horizonMs },
        );
  const look = summarizeLookAround(raw, probe, anchorAtMs, lookAround === true);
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
  return withValidity({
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
  });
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
  };
  const withTransfer = good.filter((r) => r.transferMetrics);
  const tAgg = aggregateRuns(withTransfer.map((r) => r.transferMetrics));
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
    transferToSettledMs: median(good.map((r) => r.transferToSettledMs)),
    observedKinds: [...new Set(good.map((r) => r.arrival?.observedKind).filter(Boolean))],
    // runs whose gpuPrep ring lost live-program events: their live-program counts are lower bounds
    gpuPrepTruncatedRuns: good.filter((r) => r.gpuPrepTruncation?.truncated === true).length,
  };
}
