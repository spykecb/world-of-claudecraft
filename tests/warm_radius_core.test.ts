import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GraphicsSettingsSnapshot } from '../src/game/graphics_rebuild_core';
import { DECAL_RANGE_MAX } from '../src/render/decal_stream_core';
import { ENTRY_DETAIL_HORIZON_STEPS } from '../src/render/entry_detail_horizon_core';
import { FOGLESS_DETAIL_FAR, farFieldPolicy } from '../src/render/far_terrain_core';
import { type GfxCapabilities, type GfxSettings, resolveGfxProfile } from '../src/render/gfx';
import { BIOME_FOG, LOW_FOG } from '../src/render/outdoor_biome_presets';
import {
  liveResidencyRadii,
  resolveWarmRadii,
  WARM_ENTITY_VIEW_RANGE_YD,
  WARM_PLACED_ASSET_STREAM_RADIUS_YD,
  type WarmRadii,
  type WarmRadiusGfxSource,
  type WarmRadiusPreset,
  warmMemoryGuarded,
  warmRadiusPresetFromGfx,
} from '../src/render/warm_radius_core';
import { ARRIVAL_NEIGHBOR_STREAM_RADIUS } from '../src/render/zone_streaming';
import { PLAYER_INTEREST_DROP_RADIUS } from '../src/sim/types';

const repoRoot = join(__dirname, '..');
const source = (rel: string): string => readFileSync(join(repoRoot, rel), 'utf8');
const constIn = (rel: string, name: string): number => {
  const m = source(rel).match(new RegExp(`\\bconst ${name} = (\\d+);`));
  if (!m) throw new Error(`${name} not declared as a numeric const in ${rel}`);
  return Number(m[1]);
};

const desktop: GfxCapabilities = Object.freeze({
  deviceMemory: 8,
  hardwareConcurrency: 12,
  maxTouchPoints: 0,
  coarsePointer: false,
  narrowViewport: false,
  gpuRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080)',
  nativeApp: false,
  tightMemory: false,
  platform: 'other',
  softwareRendering: false,
});
const android: GfxCapabilities = Object.freeze({
  ...desktop,
  deviceMemory: 4,
  maxTouchPoints: 5,
  coarsePointer: true,
  narrowViewport: true,
  gpuRenderer: 'Adreno (TM) 740',
  platform: 'android',
});
const ios: GfxCapabilities = Object.freeze({
  ...desktop,
  maxTouchPoints: 5,
  coarsePointer: true,
  narrowViewport: true,
  gpuRenderer: 'Apple GPU',
  nativeApp: true,
  platform: 'ios',
});
const iosTight: GfxCapabilities = Object.freeze({ ...ios, tightMemory: true });
const weakIgpu: GfxCapabilities = Object.freeze({
  ...desktop,
  gpuRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11)',
});

const prefs: GraphicsSettingsSnapshot = {
  graphicsPreset: 2,
  terrainDetail: 1,
  foliageDensity: 1,
  surfaceDetail: 1,
  effectsQuality: 1,
  shadowQuality: 1,
  antiAliasing: 1,
  bloomQuality: 1,
  ambientOcclusion: 1,
  viewDistance: 1,
  waterQuality: 1,
  characterDetail: 1,
  dynamicLights: 1,
  particleEffects: 1,
  ghostFade: 1,
};

const settingsFor = (caps: GfxCapabilities, tier: string): Readonly<GfxSettings> =>
  resolveGfxProfile(caps, prefs, `?gfx=${tier}`).settings;

// THE PER-PRESET TABLE (what the curtain warms), from the REAL static GFX
// derivation (resolveGfxProfile with a forced tier), never a hand-built preset.
const CASES: readonly { name: string; caps: GfxCapabilities; tier: string; warm: WarmRadii }[] = [
  {
    name: 'low',
    caps: desktop,
    tier: 'low',
    warm: {
      zoneRingYd: 340,
      horizonOuterYd: 0,
      grassRadiusYd: 72,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 0,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 340,
      viewInterestYd: 80,
      settleProbeYd: 340,
    },
  },
  {
    name: 'medium',
    caps: desktop,
    tier: 'medium',
    warm: {
      zoneRingYd: 700,
      horizonOuterYd: 700,
      grassRadiusYd: 76,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 30,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 420,
      viewInterestYd: 80,
      settleProbeYd: 700,
    },
  },
  {
    name: 'high',
    caps: desktop,
    tier: 'high',
    warm: {
      zoneRingYd: 700,
      horizonOuterYd: 700,
      grassRadiusYd: 82,
      bladeCarpetRadiusYd: 24,
      cityClutterRadiusYd: 45,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 420,
      viewInterestYd: 80,
      settleProbeYd: 700,
    },
  },
  {
    name: 'ultra',
    caps: desktop,
    tier: 'ultra',
    warm: {
      zoneRingYd: 700,
      horizonOuterYd: 700,
      grassRadiusYd: 82,
      bladeCarpetRadiusYd: 34,
      cityClutterRadiusYd: 60,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 420,
      viewInterestYd: 80,
      settleProbeYd: 700,
    },
  },
  {
    name: 'insane',
    caps: desktop,
    tier: 'insane',
    warm: {
      zoneRingYd: 700,
      horizonOuterYd: 700,
      grassRadiusYd: 82,
      bladeCarpetRadiusYd: 34,
      cityClutterRadiusYd: 75,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 420,
      viewInterestYd: 80,
      settleProbeYd: 700,
    },
  },
  {
    // lean medium: fogged standard materials, no vista, live ring = clearest biome fog
    name: 'weak-iGPU medium',
    caps: weakIgpu,
    tier: 'medium',
    warm: {
      zoneRingYd: 700,
      horizonOuterYd: 0,
      grassRadiusYd: 76,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 30,
      placedAssetRadiusYd: 650,
      decalRadiusYd: 420,
      viewInterestYd: 80,
      settleProbeYd: 700,
    },
  },
  {
    name: 'constrained medium (Android phone)',
    caps: android,
    tier: 'medium',
    warm: {
      zoneRingYd: 160,
      horizonOuterYd: 0,
      grassRadiusYd: 62,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 30,
      placedAssetRadiusYd: 160,
      decalRadiusYd: 160,
      viewInterestYd: 80,
      settleProbeYd: 160,
    },
  },
  {
    name: 'iOS (high)',
    caps: ios,
    tier: 'high',
    warm: {
      zoneRingYd: 160,
      horizonOuterYd: 0,
      grassRadiusYd: 52,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 0,
      placedAssetRadiusYd: 160,
      decalRadiusYd: 160,
      viewInterestYd: 80,
      settleProbeYd: 160,
    },
  },
  {
    name: 'iOS tight (high)',
    caps: iosTight,
    tier: 'high',
    warm: {
      zoneRingYd: 160,
      horizonOuterYd: 0,
      grassRadiusYd: 34,
      bladeCarpetRadiusYd: 0,
      cityClutterRadiusYd: 0,
      placedAssetRadiusYd: 160,
      decalRadiusYd: 160,
      viewInterestYd: 80,
      settleProbeYd: 160,
    },
  },
];

const presetOf = (c: (typeof CASES)[number]): WarmRadiusPreset =>
  warmRadiusPresetFromGfx(settingsFor(c.caps, c.tier));

describe('warm radius: the per-preset table', () => {
  it.each(CASES)('$name warms exactly its pinned radii', (c) => {
    const s = settingsFor(c.caps, c.tier);
    expect(s.tier).toBe(c.tier);
    expect(resolveWarmRadii(presetOf(c))).toEqual(c.warm);
  });

  it('the fixtures reach the profiles they are named for', () => {
    const by = (name: string): WarmRadiusPreset => {
      const c = CASES.find((row) => row.name === name);
      if (!c) throw new Error(`no case ${name}`);
      return presetOf(c);
    };
    expect(by('medium').farVista).toBe(true);
    expect(by('low').farVista).toBe(false);
    expect(by('weak-iGPU medium')).toMatchObject({ farVista: false, standardMaterials: true });
    expect(by('constrained medium (Android phone)')).toMatchObject({
      constrainedMemory: true,
      iosMemoryProfile: false,
    });
    expect(by('iOS (high)')).toMatchObject({ iosMemoryProfile: true, tightMemory: false });
    expect(by('iOS tight (high)')).toMatchObject({ iosMemoryProfile: true, tightMemory: true });
  });
});

describe('warm radius: the constants come from their owners', () => {
  it('vista zone ring and horizon outer ring are the detail horizon', () => {
    expect(ENTRY_DETAIL_HORIZON_STEPS[ENTRY_DETAIL_HORIZON_STEPS.length - 1]).toBe(
      FOGLESS_DETAIL_FAR,
    );
    const live = liveResidencyRadii(presetOf(CASES[2]));
    expect(live.zoneRingYd).toBe(FOGLESS_DETAIL_FAR);
    expect(live.horizonOuterYd).toBe(FOGLESS_DETAIL_FAR);
  });

  it('fogged rings are LOW_FOG on the lowGfx arm and the clearest biome otherwise', () => {
    expect(liveResidencyRadii(presetOf(CASES[0])).zoneRingYd).toBe(LOW_FOG.far);
    const clearest = Math.max(...Object.values(BIOME_FOG).map((f) => f.far));
    expect(liveResidencyRadii(presetOf(CASES[5])).zoneRingYd).toBe(clearest);
  });

  it('source-pins the constants that live in impure modules', () => {
    expect(WARM_PLACED_ASSET_STREAM_RADIUS_YD).toBe(
      constIn('src/render/placed_assets.ts', 'STREAM_RADIUS'),
    );
    expect(WARM_ENTITY_VIEW_RANGE_YD).toBe(constIn('src/render/renderer.ts', 'ENTITY_DRAW_RANGE'));
  });

  it('the adapter reads the far vista through the one far-field decision', () => {
    for (const c of CASES) {
      const s = settingsFor(c.caps, c.tier);
      expect(presetOf(c).farVista).toBe(farFieldPolicy(s.vistaTier, s).vista.enabled);
    }
  });
});

describe('warm radius: THE RULE', () => {
  const keys = Object.keys(CASES[0].warm) as (keyof WarmRadii)[];

  it.each(CASES)('$name: law 1, every warm radius <= the same tier live residency', (c) => {
    const preset = presetOf(c);
    const warm = resolveWarmRadii(preset);
    const live = liveResidencyRadii(preset);
    for (const k of keys) expect(warm[k], k).toBeLessThanOrEqual(live[k]);
    if (!warmMemoryGuarded(preset)) expect(warm).toEqual(live);
  });

  it.each(CASES)('$name: grass chunks the warm ring implies fit the tier chunk cache', (c) => {
    const chunk = constIn('src/render/foliage.ts', 'GRASS_CHUNK_SIZE');
    const s = settingsFor(c.caps, c.tier);
    const limit = constIn(
      'src/render/foliage.ts',
      s.leanFoliage ? 'GRASS_CHUNK_CACHE_LIMIT_LOW' : 'GRASS_CHUNK_CACHE_LIMIT_HIGH',
    );
    // Conservative: every chunk whose half-diagonal-padded box meets the disc.
    const reach = resolveWarmRadii(presetOf(c)).grassRadiusYd + Math.SQRT2 * chunk * 0.5;
    const perAxis = Math.ceil((2 * reach) / chunk) + 1;
    expect(perAxis * perAxis).toBeLessThanOrEqual(limit);
  });

  it('law 2: a guarded profile warms no zone-scale band past the arrival radius', () => {
    for (const c of CASES) {
      const preset = presetOf(c);
      if (!warmMemoryGuarded(preset)) continue;
      const warm = resolveWarmRadii(preset);
      for (const k of keys) {
        if (k === 'horizonOuterYd') continue;
        expect(warm[k], `${c.name} ${k}`).toBeLessThanOrEqual(ARRIVAL_NEIGHBOR_STREAM_RADIUS);
      }
    }
  });

  it('law 2 caps the horizon at its first ring even if a guarded preset claimed the vista', () => {
    const vista = presetOf(CASES[2]);
    expect(resolveWarmRadii(vista).horizonOuterYd).toBe(700);
    for (const flag of ['constrainedMemory', 'iosMemoryProfile', 'tightMemory'] as const) {
      const guarded = { ...vista, [flag]: true };
      const warm = resolveWarmRadii(guarded);
      expect(warm.horizonOuterYd, flag).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
      expect(warm.zoneRingYd, flag).toBe(ARRIVAL_NEIGHBOR_STREAM_RADIUS);
      expect(warm.placedAssetRadiusYd, flag).toBe(ARRIVAL_NEIGHBOR_STREAM_RADIUS);
      expect(warm.decalRadiusYd, flag).toBe(ARRIVAL_NEIGHBOR_STREAM_RADIUS);
    }
  });

  it('the settle probe covers the zone ring and the view ring', () => {
    for (const c of CASES) {
      const warm = resolveWarmRadii(presetOf(c));
      expect(warm.settleProbeYd).toBe(Math.max(warm.zoneRingYd, warm.viewInterestYd));
    }
  });

  it('decals never warm past their own range cap or the zone ring', () => {
    for (const c of CASES) {
      const warm = resolveWarmRadii(presetOf(c));
      expect(warm.decalRadiusYd).toBeLessThanOrEqual(DECAL_RANGE_MAX);
      expect(warm.decalRadiusYd).toBeLessThanOrEqual(warm.zoneRingYd);
    }
  });
});

describe('warm radius: fairness', () => {
  it('the entity view ring is identical on every preset and inside the interest drop radius', () => {
    const views = new Set(CASES.map((c) => resolveWarmRadii(presetOf(c)).viewInterestYd));
    expect([...views]).toEqual([WARM_ENTITY_VIEW_RANGE_YD]);
    expect(WARM_ENTITY_VIEW_RANGE_YD).toBeLessThanOrEqual(PLAYER_INTEREST_DROP_RADIUS);
  });

  it('the resolver input carries no governor, quality, frame or budget field', () => {
    const preset = presetOf(CASES[2]);
    expect(Object.keys(preset).sort()).toEqual(
      [
        'tier',
        'farVista',
        'standardMaterials',
        'constrainedMemory',
        'tightMemory',
        'iosMemoryProfile',
        'grassRadius',
        'bladeCarpetRadius',
        'cityClutter',
        'cityClutterRadius',
      ].sort(),
    );
    for (const k of Object.keys(preset)) {
      expect(k).not.toMatch(/governor|quality|frame|fps|budget|level|scale/i);
    }
    type Forbidden = Extract<
      keyof WarmRadiusPreset | keyof WarmRadiusGfxSource,
      `${string}${'overnor' | 'uality' | 'rame' | 'udget' | 'evel'}${string}`
    >;
    expectTypeOf<Forbidden>().toEqualTypeOf<never>();
  });

  it('the adapter reads only the static keys it declares', () => {
    const s = settingsFor(desktop, 'high');
    const read = new Set<string>();
    const spy = new Proxy(s, {
      get(target, key, recv) {
        if (typeof key === 'string') read.add(key);
        return Reflect.get(target, key, recv);
      },
    });
    warmRadiusPresetFromGfx(spy);
    expect([...read].sort()).toEqual(
      [
        'tier',
        'vistaTier',
        'standardMaterials',
        'leanFoliage',
        'constrainedMemory',
        'tightMemory',
        'iosMemoryProfile',
        'grassRadius',
        'bladeCarpetRadius',
        'cityClutter',
        'cityClutterRadius',
      ].sort(),
    );
  });

  it('every radius is finite and >= 0, even from a malformed preset', () => {
    const bad: WarmRadiusPreset = {
      ...presetOf(CASES[2]),
      grassRadius: Number.NaN,
      bladeCarpetRadius: -5,
      cityClutterRadius: Number.POSITIVE_INFINITY,
    };
    for (const p of [...CASES.map(presetOf), bad]) {
      for (const v of Object.values(resolveWarmRadii(p))) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('is deterministic: same preset, same radii', () => {
    for (const c of CASES) {
      expect(resolveWarmRadii(presetOf(c))).toEqual(resolveWarmRadii(presetOf(c)));
    }
  });
});

describe('warmRadiiOf: resolved once per GFX object', () => {
  it('returns the same radii object for the same settings and re-resolves on a swap', async () => {
    const core = await import('../src/render/warm_radius_core');
    const gfx = await import('../src/render/gfx');
    const a = core.warmRadiiOf(gfx.GFX);
    expect(core.warmRadiiOf(gfx.GFX)).toBe(a);
    expect(a).toEqual(core.resolveWarmRadii(core.warmRadiusPresetFromGfx(gfx.GFX)));
    const swapped = { ...gfx.GFX, grassRadius: gfx.GFX.grassRadius + 1 };
    const b = core.warmRadiiOf(swapped);
    expect(b).not.toBe(a);
    expect(b).toEqual(core.resolveWarmRadii(core.warmRadiusPresetFromGfx(swapped)));
  });
});
