// Console printer for an arrival result: the post-load lines (formatPostLoadResult) plus the
// anchors, the min / median / max / IQR line per frozen statistic, the transfer-anchored window and
// the look-around segments. Pure text from the result object (tests/arrival_summary.test.mjs).
import { formatPostLoadResult } from './post_load_run.mjs';

const fmt = (x, digits = 0) =>
  x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(digits);

/** `min / median / max (IQR q)` from a spreadSummary object; '-' when there is no value. */
export function formatSpread(s, digits = 0) {
  if (!s || !s.n) return '-';
  return `${fmt(s.min, digits)} / ${fmt(s.median, digits)} / ${fmt(s.max, digits)} (IQR ${fmt(s.iqr, digits)})`;
}

const PAD = ' '.repeat(20);

export function formatArrivalResult(result) {
  const s = result.summary ?? {};
  const spread = s.spread ?? {};
  const lines = [formatPostLoadResult(result)];
  lines.push(
    `${PAD}path ${result.path ?? '?'}  look-around ${result.lookAround ? 'on' : 'off'}  anchors ${(s.observedKinds ?? []).join(',') || '-'}  observed after transfer ${fmt(s.observedAfterTransferMs)}ms  transfer-to-settled ${s.transferToSettledCensored ? 'unsettled' : `${fmt(s.transferToSettledMs)}ms`} (${s.transferToSettledRuns ?? 0}/${s.transferToSettledN ?? 0} settled)`,
  );
  lines.push(
    `${PAD}min / median / max (IQR) over ${s.validRuns ?? '?'} valid runs: >50ms ${formatSpread(spread.over50)}  settle ${formatSpread(spread.settleMs)}ms (${s.settledRuns ?? '?'}/${s.validRuns ?? '?'} settled, ${spread.unsettledRuns ?? 0} unsettled)  cover-to-settled ${formatSpread(spread.coverToSettledMs)}ms  curtain-up ${formatSpread(spread.curtainUpMs)}ms  reveal-frame ${formatSpread(spread.revealFrameMs, 1)}ms`,
  );
  lines.push(
    `${PAD}visible hitches (mark to cover-up plus 10 s after the observed anchor, unclipped): >50ms ${fmt(s.visibleOver50)} (${formatSpread(spread.visibleOver50)})  >100ms ${fmt(s.visibleOver100)}  max ${fmt(s.visibleMaxMs, 1)}ms`,
  );
  if (s.transfer) {
    const t = s.transfer;
    lines.push(
      `${PAD}transfer-anchored window: >50ms ${fmt(t.over50)} (${formatSpread(t.over50Spread)})  >100ms ${fmt(t.over100)}  max ${fmt(t.maxFrameMs, 1)}ms  settle ${t.settleCensored ? 'unsettled (censored median)' : `${fmt(t.settleMs)}ms`} (${t.settledRuns}/${t.validRuns} settled)  live-program ${fmt(s.liveProgram?.transferWindow)}`,
    );
  }
  lines.push(
    `${PAD}live-program events in the observed window: ${fmt(s.liveProgram?.observedWindow)} (run total ${fmt(s.liveProgram?.total)})`,
  );
  if (s.gpuPrepTruncatedRuns > 0) {
    lines.push(
      `${PAD}gpuPrep ring lost live-program events in ${s.gpuPrepTruncatedRuns} runs: live-program counts are lower bounds`,
    );
  }
  for (const [name, seg] of Object.entries(s.segments ?? {})) {
    lines.push(
      `${PAD}segment ${name.padEnd(10)} >50ms ${fmt(seg.over50)} (${formatSpread(seg.over50Spread)})  >100ms ${fmt(seg.over100)}  max ${fmt(seg.maxFrameMs, 1)}ms  p99 ${fmt(seg.p99FrameMs, 1)}ms  fps ${fmt(seg.fps)}  busy ${fmt(seg.busyMs)}ms  longtasks ${fmt(seg.longTaskCount)}  live-program ${fmt(seg.liveProgramEvents)}${name === 'walk' ? `  walked ${fmt(seg.distanceYd, 1)}yd` : ''}`,
    );
  }
  const invalid = (result.runs ?? []).filter((r) => !r.valid);
  if (invalid.length > 0) {
    lines.push(
      `${PAD}invalid runs: ${invalid.map((r) => `#${r.runIndex} [${r.invalidReasons.join(',')}]`).join(' ')}`,
    );
  }
  return lines.join('\n');
}
