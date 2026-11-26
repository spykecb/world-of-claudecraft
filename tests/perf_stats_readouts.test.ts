// The perfStats readouts extracted from renderer.ts (quality_buckets_stats.ts,
// perf_frame_readouts.ts) and the world settle overlay line (game/world_settle_overlay_line.ts).
// The renderer's call sites are pinned by the wiring scans (dynamic_resolution_wiring,
// post_shed_wiring, terrain_detail_shed_wiring, draw_stats_core); these pin the behavior.
import { describe, expect, it } from 'vitest';
import { worldSettleOverlayLine } from '../src/game/world_settle_overlay_line';
import { GFX } from '../src/render/gfx';
import { drawingBufferStats, perfDrawCounts } from '../src/render/perf_frame_readouts';
import { graphicsBucketLevels, qualityBucketsStats } from '../src/render/quality_buckets_stats';

const LEVELS = { grass: 0.5, foliage: 0.6, vfx: 0.7, lighting: 0.8, detail: 0.9, post: 0.4 };
const input = (over: Partial<Parameters<typeof qualityBucketsStats>[0]> = {}) => ({
  levels: LEVELS,
  effectiveRenderScale: 0.8349,
  lowGfx: false,
  mobileRuntime: false,
  effectivePointLights: 0,
  ...over,
});

describe('graphicsBucketLevels', () => {
  it('takes the governed buckets from the live levels and rounds the resolution to 2 places', () => {
    const levels = graphicsBucketLevels(input());
    expect(levels).toMatchObject({ ...LEVELS, resolution: 0.83, characters: 1, weapons: 1 });
  });

  it('keeps the tier baseline for world streaming on the low preset only', () => {
    expect(graphicsBucketLevels(input({ lowGfx: true })).worldStreaming).toBe(
      GFX.bucketBaselines.worldStreaming,
    );
    expect(graphicsBucketLevels(input({ lowGfx: false })).worldStreaming).toBe(1);
  });

  it('caps the ui bucket at 0.9 on a mobile runtime and never raises it', () => {
    expect(graphicsBucketLevels(input({ mobileRuntime: true })).ui).toBe(
      Math.min(GFX.bucketBaselines.ui, 0.9),
    );
    expect(graphicsBucketLevels(input({ mobileRuntime: false })).ui).toBe(GFX.bucketBaselines.ui);
  });
});

describe('qualityBucketsStats', () => {
  it('reports the governor-reduced point light count, falling back to the tier max at 0', () => {
    expect(qualityBucketsStats(input({ effectivePointLights: 3 })).features.activePointLights).toBe(
      3,
    );
    expect(qualityBucketsStats(input({ effectivePointLights: 0 })).features.activePointLights).toBe(
      GFX.maxPointLights,
    );
  });

  it('carries the config version, bands, baseline and the live levels', () => {
    const stats = qualityBucketsStats(input());
    expect(stats.version).toBe(GFX.graphicsConfigVersion);
    expect(stats.bands).toBe(GFX.bucketBands);
    expect(stats.baseline).toBe(GFX.bucketBaselines);
    expect(stats.levels).toEqual(graphicsBucketLevels(input()));
  });
});

describe('perfDrawCounts', () => {
  const live = { calls: 100, triangles: 5000 };

  it('serves the logical frame verbatim when one exists, ignoring the water passes', () => {
    expect(perfDrawCounts({ calls: 40, triangles: 900 }, live, 3)).toEqual({
      calls: 40,
      triangles: 900,
    });
  });

  it('adds one draw call and two triangles per water simulation pass to the live read', () => {
    expect(perfDrawCounts(null, live, 3)).toEqual({ calls: 103, triangles: 5006 });
    expect(perfDrawCounts(null, live, 0)).toEqual(live);
  });
});

describe('drawingBufferStats', () => {
  it('maps the canvas, the css viewport and the dynamic-resolution flag field for field', () => {
    expect(
      drawingBufferStats({ width: 1920, height: 1080 }, { width: 1280, height: 720 }, true),
    ).toEqual({
      width: 1920,
      height: 1080,
      cssWidth: 1280,
      cssHeight: 720,
      dynamicResolution: true,
    });
  });
});

describe('worldSettleOverlayLine', () => {
  it('prints a dash before the probe has run', () => {
    expect(worldSettleOverlayLine(undefined)).toBe('settle -');
  });

  it('reports a settled world with its rounded progress and radius', () => {
    expect(worldSettleOverlayLine({ radius: 80, settled: true, progress: 1, blockers: [] })).toBe(
      'settle yes 100%  r 80',
    );
  });

  it('lists the first three blockers and folds the rest into a count', () => {
    const blockers = ['a', 'b', 'c', 'd', 'e'].map((kind, i) => ({ kind, remaining: i + 1 }));
    expect(worldSettleOverlayLine({ radius: 80, settled: false, progress: 0.4, blockers })).toBe(
      'settle no 40%  a 1, b 2, c 3 +2',
    );
    expect(
      worldSettleOverlayLine({
        radius: 80,
        settled: false,
        progress: 0.666,
        blockers: blockers.slice(0, 2),
      }),
    ).toBe('settle no 67%  a 1, b 2');
  });
});
