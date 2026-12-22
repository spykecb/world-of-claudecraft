// How far each streaming system builds out behind the loading curtain.
//
// Behind the curtain every streaming system warms the tier's full draw set
// around the spawn, so the first live frame pays no catch-up builds. This core
// says HOW FAR, per system, as a pure function of the STATIC graphics preset
// (GFX, the profile the player picked or the device was assigned). It never
// reads the frame-budget governor, a live quality level, or frame time: two
// players on the same preset standing in the same spot warm the same world
// (docs/design/graphics-settings-fairness.md).
//
// THE RULE (two laws, in force together):
//
// 1. LIVE PARITY. On every tier, each warm radius is at most the radius the
//    SAME tier keeps resident in live play at that spot (liveResidencyRadii).
//    Warming behind the curtain can therefore never raise peak residency above
//    what walking to the spawn already does; it only moves WHEN the work runs.
//
// 2. THE MEMORY GUARD. On a constrained memory profile (constrainedMemory, the
//    iOS WebKit profile, or its tight 4 GB-class rung) the zone-scale systems
//    (zones, placed assets, decals, and every other band) are additionally
//    capped at ARRIVAL_NEIGHBOR_STREAM_RADIUS, the neighbourhood the curtain
//    already prepares today, and the entry detail horizon at its first ring.
//    Why the cap and not live parity alone: the entry moment is the residency
//    PEAK on those hosts (the tight rung's marker is stamped after a foreground
//    ENTRY kill), because the curtain build stacks GLB decode, texture upload
//    and program link transients on top of the boot set at once, while live
//    play admits the outer ring over the idle-paced background lane with
//    zone eviction (zone_eviction_core.ts) interleaved. So on constrained hosts
//    the curtain warms nothing it did not already warm; the static preset
//    decides that, never the governor.
//
// WHERE EACH RADIUS IS ENFORCED. The arms change WHEN a system builds, and the
// radius a system builds to is its own static one, so most fields record a
// bound the system already keeps rather than steer it:
//   - zoneRingYd is CONSUMED: under the curtain the visible-zone lane queues the
//     live request capped at it (zone_streaming.ts `warmZoneRingYd`), which is
//     what holds a constrained host to the arrival radius (law 2). On desktop it
//     is at least the live request, so the curtain queues what live play would.
//     The world settle verdict waits only on the zones inside its probe radius;
//     the outer ones keep building at the idle pace after the reveal.
//   - grassRadiusYd equals GFX.grassRadius on every preset (pinned), and the
//     grass arm builds to exactly that static base (streaming_cover_core.ts
//     `grassRadiusScale`), so law 1 holds by construction and law 2 never binds
//     (every base is under 160 yd).
//   - horizonOuterYd is 0 wherever the far vista is off, which includes every
//     constrained profile today, so the horizon arm never runs there; on vista
//     tiers it equals the horizon's own target (FOGLESS_DETAIL_FAR).
//   - placedAssetRadiusYd, decalRadiusYd, bladeCarpetRadiusYd and
//     cityClutterRadiusYd are NOT consumed: placed-asset streaming is dormant in
//     the shipped game (the whole map builds at boot), decals build every pick in
//     the frame they land, the blade carpet is a fixed pool, and city clutter is
//     one synchronous rebuild. A system that starts streaming by distance under
//     the curtain reads its field here first.
//   - viewInterestYd equals the view create range (80), which the view arm
//     already builds out to (view_create_budget_core.ts).
//
// Fairness: entity views (viewInterestYd) are actionable information, so the
// view ring is the renderer's create range on EVERY preset (it sits inside the
// player interest drop radius and is never tier-scaled or memory-capped). Every
// other band is cosmetic residency timing only: what the first live frame shows
// is identical; only how much was prebuilt differs.
//
// Pure: no three, no DOM, no clocks. Registered in RENDER_PURE_CORES
// (tests/architecture.test.ts); tested by tests/warm_radius_core.test.ts.

import { DECAL_RANGE_MAX } from './decal_stream_core';
import { ENTRY_DETAIL_HORIZON_STEPS } from './entry_detail_horizon_core';
import { FOGLESS_DETAIL_FAR, farFieldPolicy } from './far_terrain_core';
import type { GfxSettings, GfxTier } from './gfx';
import { BIOME_FOG, LOW_FOG } from './outdoor_biome_presets';
import { ARRIVAL_NEIGHBOR_STREAM_RADIUS, MAX_OUTDOOR_FOG_FAR } from './zone_streaming';

/**
 * placed_assets.ts STREAM_RADIUS: authored-map placed assets stay resident
 * within this of the player on every tier. Its owner imports three, so a pure
 * core cannot import it; tests/warm_radius_core.test.ts source-pins this value
 * against that declaration so the two cannot drift.
 */
export const WARM_PLACED_ASSET_STREAM_RADIUS_YD = 650;

/**
 * renderer.ts ENTITY_DRAW_RANGE: entity views are only created inside this
 * (ENTITY_VIEW_CREATE_RANGE_SQ). Private to the renderer monolith, so it is
 * source-pinned by the test the same way.
 */
export const WARM_ENTITY_VIEW_RANGE_YD = 80;

/** The static preset fields the resolver reads. Deliberately no governor,
 *  quality level, frame time or budget field: the warm set is a pure function
 *  of the preset (pinned by a key-list and a type-level test). */
export interface WarmRadiusPreset {
  readonly tier: GfxTier;
  /** The fog-free far vista stands (farFieldPolicy(GFX.vistaTier, GFX).vista.enabled,
   *  the exact rule the renderer's this.farVista.enabled comes from). */
  readonly farVista: boolean;
  /** GFX.standardMaterials; false is the renderer's lowGfx arm (LOW_FOG). */
  readonly standardMaterials: boolean;
  readonly constrainedMemory: boolean;
  readonly tightMemory: boolean;
  readonly iosMemoryProfile: boolean;
  /** GFX.grassRadius, the BASE radius (foliage.ts only ever scales it DOWN by a
   *  governor quality in [minRadiusScale, 1]; the warm set uses the base). */
  readonly grassRadius: number;
  readonly bladeCarpetRadius: number;
  readonly cityClutter: boolean;
  readonly cityClutterRadius: number;
}

/** Per-system radii in yards, all finite and >= 0. 0 means "this system warms
 *  nothing" (the preset does not run it, or the arm is inactive). */
export interface WarmRadii {
  /** Zones (terrain + water + zone features) whose rectangle reaches within this. */
  readonly zoneRingYd: number;
  /** The entry detail horizon's ring to admit behind the curtain; 0 when the
   *  horizon arm is inactive (no far vista: the live fog owns the detail far). */
  readonly horizonOuterYd: number;
  readonly grassRadiusYd: number;
  readonly bladeCarpetRadiusYd: number;
  /** 0 when the preset draws no painted city clutter. */
  readonly cityClutterRadiusYd: number;
  /** Authored-map placed assets (placed_assets.ts streamResidency). */
  readonly placedAssetRadiusYd: number;
  /** Ground decals (decal_stream_core.ts; decalViewRange clamps to the fog far). */
  readonly decalRadiusYd: number;
  /** Entity views: the renderer's create range, identical on every preset. */
  readonly viewInterestYd: number;
  /** The radius the settle verdict counts pending zones and views in. */
  readonly settleProbeYd: number;
}

/** The GFX fields the adapter reads (a structural subset of the static settings). */
export type WarmRadiusGfxSource = Pick<
  GfxSettings,
  | 'tier'
  | 'vistaTier'
  | 'standardMaterials'
  | 'leanFoliage'
  | 'constrainedMemory'
  | 'tightMemory'
  | 'iosMemoryProfile'
  | 'grassRadius'
  | 'bladeCarpetRadius'
  | 'cityClutter'
  | 'cityClutterRadius'
>;

/** The widest fog far a fogged standard-material session can request outdoors
 *  on the built-in world (the clearest biome preset at full day, farScale 1),
 *  clamped to the outdoor envelope. */
const FOGGED_ZONE_RING_YD = Math.min(
  MAX_OUTDOOR_FOG_FAR,
  Math.max(...Object.values(BIOME_FOG).map((fog) => fog.far)),
);

const finiteNonNeg = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0);

/** Read the static preset off GFX. Reads only the WarmRadiusGfxSource keys. */
export function warmRadiusPresetFromGfx(gfx: WarmRadiusGfxSource): WarmRadiusPreset {
  return {
    tier: gfx.tier,
    farVista: farFieldPolicy(gfx.vistaTier, gfx).vista.enabled,
    standardMaterials: gfx.standardMaterials,
    constrainedMemory: gfx.constrainedMemory,
    tightMemory: gfx.tightMemory,
    iosMemoryProfile: gfx.iosMemoryProfile,
    grassRadius: gfx.grassRadius,
    bladeCarpetRadius: gfx.bladeCarpetRadius,
    cityClutter: gfx.cityClutter,
    cityClutterRadius: gfx.cityClutterRadius,
  };
}

/** Whether THE MEMORY GUARD applies (any of the three memory profiles). */
export function warmMemoryGuarded(preset: WarmRadiusPreset): boolean {
  return preset.constrainedMemory || preset.iosMemoryProfile || preset.tightMemory;
}

/**
 * What the SAME preset keeps resident in live play, per system (the upper
 * bound law 1 holds every warm radius under). Zones: the renderer streams
 * within max(detail cull far, requested fog far): FOGLESS_DETAIL_FAR on the
 * vista arm, LOW_FOG on the lowGfx arm, the clearest biome preset otherwise.
 */
export function liveResidencyRadii(preset: WarmRadiusPreset): WarmRadii {
  const zoneRingYd = preset.farVista
    ? FOGLESS_DETAIL_FAR
    : preset.standardMaterials
      ? FOGGED_ZONE_RING_YD
      : LOW_FOG.far;
  const horizonOuterYd = preset.farVista
    ? ENTRY_DETAIL_HORIZON_STEPS[ENTRY_DETAIL_HORIZON_STEPS.length - 1]
    : 0;
  const viewInterestYd = WARM_ENTITY_VIEW_RANGE_YD;
  return {
    zoneRingYd,
    horizonOuterYd,
    grassRadiusYd: finiteNonNeg(preset.grassRadius),
    bladeCarpetRadiusYd: finiteNonNeg(preset.bladeCarpetRadius),
    cityClutterRadiusYd: preset.cityClutter ? finiteNonNeg(preset.cityClutterRadius) : 0,
    placedAssetRadiusYd: WARM_PLACED_ASSET_STREAM_RADIUS_YD,
    decalRadiusYd: Math.min(DECAL_RANGE_MAX, zoneRingYd),
    viewInterestYd,
    settleProbeYd: Math.max(zoneRingYd, viewInterestYd),
  };
}

/** THE RULE: live parity on every preset, plus the memory guard on constrained ones. */
export function resolveWarmRadii(preset: WarmRadiusPreset): WarmRadii {
  const live = liveResidencyRadii(preset);
  if (!warmMemoryGuarded(preset)) return live;
  const cap = (v: number): number => Math.min(v, ARRIVAL_NEIGHBOR_STREAM_RADIUS);
  const zoneRingYd = cap(live.zoneRingYd);
  return {
    zoneRingYd,
    horizonOuterYd: Math.min(live.horizonOuterYd, ENTRY_DETAIL_HORIZON_STEPS[0]),
    grassRadiusYd: cap(live.grassRadiusYd),
    bladeCarpetRadiusYd: cap(live.bladeCarpetRadiusYd),
    cityClutterRadiusYd: cap(live.cityClutterRadiusYd),
    placedAssetRadiusYd: cap(live.placedAssetRadiusYd),
    decalRadiusYd: cap(live.decalRadiusYd),
    // Never tier-scaled or memory-capped: views are actionable information.
    viewInterestYd: live.viewInterestYd,
    settleProbeYd: Math.max(zoneRingYd, live.viewInterestYd),
  };
}

let memoSource: WarmRadiusGfxSource | null = null;
let memoRadii: WarmRadii | null = null;

/**
 * The warm radii of a GFX settings object, resolved once per object. `gfx.ts` replaces `GFX`
 * with a new object on every preset change (`activateGfxProfile`, the `?gfxo=` overrides), so
 * identity is the change signal and a per-frame reader allocates nothing. Deterministic: the
 * memo only caches `resolveWarmRadii(warmRadiusPresetFromGfx(gfx))`.
 */
export function warmRadiiOf(gfx: WarmRadiusGfxSource): WarmRadii {
  if (gfx !== memoSource || memoRadii === null) {
    memoSource = gfx;
    memoRadii = resolveWarmRadii(warmRadiusPresetFromGfx(gfx));
  }
  return memoRadii;
}
