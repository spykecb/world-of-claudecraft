// The foliage perf readout's reset (render/foliage_perf_stats_core.ts): fills a
// caller-owned stats object in place and resets every field.
import { describe, expect, it } from 'vitest';
import {
  clearNumberRecord,
  copyNumberRecord,
  emptyGrassStats,
} from '../src/render/foliage_perf_stats_core';

describe('foliage perf stats core', () => {
  it('builds a zeroed readout, grass on or off', () => {
    const on = emptyGrassStats(true, 128);
    expect(on.grassEnabled).toBe(true);
    expect(on.grassQuality).toBe(1);
    expect(on.grassCacheLimit).toBe(128);
    expect(on.grassChunks).toBe(0);
    expect(on.modelBucketsByLod).toEqual({});
    const off = emptyGrassStats(false);
    expect(off.grassEnabled).toBe(false);
    expect(off.grassQuality).toBe(0);
    expect(off.grassCacheLimit).toBe(0);
  });

  it('resets a caller-owned readout in place, its count tables included', () => {
    const out = emptyGrassStats(true, 96);
    const lods = out.modelBucketsByLod;
    out.grassChunks = 12;
    out.grassBuildMs = 3.5;
    out.modelQuality = 0.4;
    lods.near = 4;
    const again = emptyGrassStats(false, 0, out);
    expect(again).toBe(out);
    expect(again.modelBucketsByLod).toBe(lods);
    expect(lods).toEqual({});
    expect(again.grassChunks).toBe(0);
    expect(again.grassBuildMs).toBe(0);
    expect(again.modelQuality).toBe(1);
    expect(again.grassEnabled).toBe(false);
  });

  it('clears and copies a count table without replacing it', () => {
    const table: Record<string, number> = { a: 1, b: 2 };
    copyNumberRecord(table, { c: 3 });
    expect(table).toEqual({ c: 3 });
    clearNumberRecord(table);
    expect(table).toEqual({});
  });
});
