// The foliage perf readout's shape and its allocation-free reset, lifted out of
// foliage.ts (a ratcheted monolith) when the load-screen settle Phase 5 grass arm
// grew it. `emptyGrassStats` fills a caller-owned stats object in place (the
// renderer's per-frame readout keeps one), resetting every model and grass field;
// the record helpers clear and copy the per-LOD count tables without reallocating.
//
// Pure and deterministic (RENDER_PURE_CORES): no Three, no DOM, no clock.
// Pinned by tests/foliage_perf_stats_core.test.ts.

export interface FoliagePerfStats {
  modelQuality: number;
  modelBuckets: number;
  modelVisibleBuckets: number;
  modelBucketsByLod: Record<string, number>;
  modelVisibleByLod: Record<string, number>;
  modelDraws: number;
  modelVisibleDraws: number;
  modelDrawsByLod: Record<string, number>;
  modelVisibleDrawsByLod: Record<string, number>;
  modelTriangles: number;
  modelVisibleTriangles: number;
  modelTrianglesByLod: Record<string, number>;
  modelVisibleTrianglesByLod: Record<string, number>;
  grassEnabled: boolean;
  grassQuality: number;
  grassActiveRadius: number;
  grassChunks: number;
  grassReadyChunks: number;
  grassVisibleChunks: number;
  grassQueuedChunks: number;
  grassTufts: number;
  grassVisibleTufts: number;
  grassBuiltChunks: number;
  grassDisposedChunks: number;
  grassLastBuildMs: number;
  grassBuildMs: number;
  grassCacheLimit: number;
}

export function clearNumberRecord(record: Record<string, number>): void {
  for (const key in record) delete record[key];
}

export function copyNumberRecord(
  out: Record<string, number>,
  source: Readonly<Record<string, number>>,
): void {
  clearNumberRecord(out);
  for (const key in source) out[key] = source[key];
}

export function emptyGrassStats(
  enabled: boolean,
  cacheLimit = 0,
  out?: FoliagePerfStats,
): FoliagePerfStats {
  const stats =
    out ??
    ({
      modelQuality: 1,
      modelBuckets: 0,
      modelVisibleBuckets: 0,
      modelBucketsByLod: {},
      modelVisibleByLod: {},
      modelDraws: 0,
      modelVisibleDraws: 0,
      modelDrawsByLod: {},
      modelVisibleDrawsByLod: {},
      modelTriangles: 0,
      modelVisibleTriangles: 0,
      modelTrianglesByLod: {},
      modelVisibleTrianglesByLod: {},
      grassEnabled: enabled,
      grassQuality: enabled ? 1 : 0,
      grassActiveRadius: 0,
      grassChunks: 0,
      grassReadyChunks: 0,
      grassVisibleChunks: 0,
      grassQueuedChunks: 0,
      grassTufts: 0,
      grassVisibleTufts: 0,
      grassBuiltChunks: 0,
      grassDisposedChunks: 0,
      grassLastBuildMs: 0,
      grassBuildMs: 0,
      grassCacheLimit: cacheLimit,
    } satisfies FoliagePerfStats);
  stats.modelQuality = 1;
  stats.modelBuckets = 0;
  stats.modelVisibleBuckets = 0;
  clearNumberRecord(stats.modelBucketsByLod);
  clearNumberRecord(stats.modelVisibleByLod);
  stats.modelDraws = 0;
  stats.modelVisibleDraws = 0;
  clearNumberRecord(stats.modelDrawsByLod);
  clearNumberRecord(stats.modelVisibleDrawsByLod);
  stats.modelTriangles = 0;
  stats.modelVisibleTriangles = 0;
  clearNumberRecord(stats.modelTrianglesByLod);
  clearNumberRecord(stats.modelVisibleTrianglesByLod);
  stats.grassEnabled = enabled;
  stats.grassQuality = enabled ? 1 : 0;
  stats.grassActiveRadius = 0;
  stats.grassChunks = 0;
  stats.grassReadyChunks = 0;
  stats.grassVisibleChunks = 0;
  stats.grassQueuedChunks = 0;
  stats.grassTufts = 0;
  stats.grassVisibleTufts = 0;
  stats.grassBuiltChunks = 0;
  stats.grassDisposedChunks = 0;
  stats.grassLastBuildMs = 0;
  stats.grassBuildMs = 0;
  stats.grassCacheLimit = cacheLimit;
  return stats;
}
