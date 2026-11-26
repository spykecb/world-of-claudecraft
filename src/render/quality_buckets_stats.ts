// The `qualityBuckets` readout of `Renderer.perfStats()`: the live level of every graphics bucket
// and the static feature switches of the active tier. Read-only and extracted from renderer.ts so
// the coordinator stays under its monolith ceiling; nothing here decides a quality level.
import { GFX, type GfxBucketLevels } from './gfx';
import type { RendererPerfStats } from './renderer_perf_stats';

/** What the readout needs from the renderer, by value: no renderer reference crosses the seam. */
export interface QualityBucketsInput {
  /** The governor's current levels (`renderBudgetGovernor.state().levels`). */
  levels: Pick<GfxBucketLevels, 'grass' | 'foliage' | 'vfx' | 'lighting' | 'detail' | 'post'>;
  effectiveRenderScale: number;
  lowGfx: boolean;
  mobileRuntime: boolean;
  /** The governor-reduced point light count, or 0 when it has not run yet. */
  effectivePointLights: number;
}

/** The bucket levels as the player's tier and the governor have them right now. */
export function graphicsBucketLevels(input: QualityBucketsInput): GfxBucketLevels {
  const { levels } = input;
  return {
    ...GFX.bucketBaselines,
    resolution: Math.round(input.effectiveRenderScale * 100) / 100,
    grass: levels.grass,
    foliage: levels.foliage,
    vfx: levels.vfx,
    lighting: levels.lighting,
    detail: levels.detail,
    post: levels.post,
    characters: 1,
    weapons: 1,
    worldStreaming: input.lowGfx ? GFX.bucketBaselines.worldStreaming : 1,
    ui: input.mobileRuntime ? Math.min(GFX.bucketBaselines.ui, 0.9) : GFX.bucketBaselines.ui,
  };
}

export function qualityBucketsStats(
  input: QualityBucketsInput,
): RendererPerfStats['qualityBuckets'] {
  return {
    version: GFX.graphicsConfigVersion,
    bands: GFX.bucketBands,
    baseline: GFX.bucketBaselines,
    levels: graphicsBucketLevels(input),
    features: {
      composer: GFX.composer,
      ao: GFX.ao,
      standardMaterials: GFX.standardMaterials,
      lowPlus: GFX.lowPlus,
      leanFoliage: GFX.leanFoliage,
      terrainSplat: GFX.terrainSplat,
      windSway: GFX.windSway,
      maxPointLights: GFX.maxPointLights,
      activePointLights: input.effectivePointLights || GFX.maxPointLights,
      shadowMap: GFX.shadowMap,
      iosMemoryProfile: GFX.iosMemoryProfile,
    },
  };
}
