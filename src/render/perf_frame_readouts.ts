// The `drawingBuffer`, `calls` and `triangles` fields of `Renderer.perfStats()`, extracted from
// renderer.ts so the coordinator stays under its monolith ceiling. Read-only arithmetic over values the
// renderer hands in; nothing here touches three.
import type { DrawingBufferStats } from './renderer_perf_stats';

/** What the accumulated per-frame counters and three's live `info.render` carry. */
export interface DrawCountSource {
  calls: number;
  triangles: number;
}

/**
 * Composer tiers serve the accumulated per-frame delta (the live counter is monotonic there,
 * so it already includes the off-screen water-simulation passes); other profiles keep the live
 * post-frame read, where three's per-render auto-reset drops those passes, so add them back at
 * 1 draw call and 2 triangles each. (Since r185 that live read would also include the shadow
 * pass; empty on every shipped direct profile, which never enables dynamic shadows, pinned in
 * tests/gfx.test.ts.)
 */
export function perfDrawCounts(
  frame: Readonly<DrawCountSource> | null,
  live: Readonly<DrawCountSource>,
  waterSimulationPasses: number,
): DrawCountSource {
  return frame
    ? { calls: frame.calls, triangles: frame.triangles }
    : {
        calls: live.calls + waterSimulationPasses,
        triangles: live.triangles + waterSimulationPasses * 2,
      };
}

/** The allocated drawing buffer (see DrawingBufferStats). Attribute reads only, no layout: the
 *  1 Hz sampler and the prewarm headroom poll both take this path. */
export function drawingBufferStats(
  canvas: { width: number; height: number },
  viewport: { width: number; height: number },
  dynamicResolution: boolean,
): DrawingBufferStats {
  return {
    width: canvas.width,
    height: canvas.height,
    cssWidth: viewport.width,
    cssHeight: viewport.height,
    dynamicResolution,
  };
}
