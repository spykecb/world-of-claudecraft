// One dev-overlay line for the world settle readout (`perfStats().worldSettle`). Dev
// diagnostic text, English by the perf-overlay carve-out in src/game/CLAUDE.md; never reuse it
// in player-facing chrome.
import type { WorldSettlePerfStats } from '../render/world_settle_probe';

/** Blockers listed before the rest fold into "+N"; the full list is on the perf stats object. */
const OVERLAY_BLOCKER_LIMIT = 3;

export function worldSettleOverlayLine(stats: WorldSettlePerfStats | undefined): string {
  if (!stats) return 'settle -';
  const pct = Math.round(stats.progress * 100);
  if (stats.settled) return `settle yes ${pct}%  r ${stats.radius}`;
  const shown = stats.blockers
    .slice(0, OVERLAY_BLOCKER_LIMIT)
    .map((b) => `${b.kind} ${b.remaining}`)
    .join(', ');
  const more = stats.blockers.length - OVERLAY_BLOCKER_LIMIT;
  return `settle no ${pct}%  ${shown}${more > 0 ? ` +${more}` : ''}`;
}
