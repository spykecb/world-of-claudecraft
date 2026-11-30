import * as THREE from 'three';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The settle-curtain arm of the streamed grass ring (foliage.ts buildGrassRing
// over src/render/streaming_cover_core.ts), through the real ring: under the
// arm the build slice lifts to the cover budget and the radius stays at the
// static base whatever the governor pushes; with the arm down both live rules
// are unchanged. Also the O(1) settle readout the world-settle probe calls.
// Mock set mirrors tests/grass_build_slicing.test.ts.

vi.mock('../src/render/assets/loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/render/assets/loader')>();
  return {
    ...actual,
    loadGltf: () => new Promise(() => {}),
    loadTexture: () => new Promise(() => {}),
    releaseGltf: () => {},
  };
});
vi.mock('../src/render/assets/preload', () => ({
  registerPreload: () => {},
  registerDeferredPreload: () => {},
}));
vi.mock('../src/render/textures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/render/textures')>();
  return {
    ...actual,
    grassTuftTexture: () => new THREE.Texture(),
    flowerTuftTexture: () => new THREE.Texture(),
  };
});
vi.mock('../src/render/gfx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/render/gfx')>();
  return {
    ...actual,
    GFX: actual.gfxInternalsForTest.settingsFor('low'),
  };
});

import {
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalSettle,
} from '../src/render/arrival_cover';
import { GFX } from '../src/render/gfx';

const SEED = 20_061;
const PX = 15;
const PZ = 45;
const FRAME_CAP = 3000;

// Every clock reading advances 1 ms: each build sub-unit costs about 1 ms.
const makeClock = () => {
  let t = 0;
  return () => {
    const reading = t;
    t += 1;
    return reading;
  };
};

const buildRing = async () => {
  const { foliageGrassInternalsForTest } = await import('../src/render/foliage');
  return foliageGrassInternalsForTest.buildGrassRing(new THREE.Group(), SEED, makeClock());
};
type Ring = Awaited<ReturnType<typeof buildRing>>;

const frame = (ring: Ring): void => ring.update(PX, PZ, 8, 6, 40, 623.54, 1 / 60);

const framesUntilSettled = (ring: Ring): number => {
  let frames = 0;
  while (frames < FRAME_CAP) {
    frame(ring);
    frames++;
    if (ring.settlePending() === 0) return frames;
  }
  return frames;
};

const raiseSettle = (): void => {
  setArrivalCover(true);
  setArrivalSettle(true);
};

afterEach(() => resetArrivalCoverForTest());

// foliage.ts is a large module graph: pay its cold transform once, outside
// any single case's timeout.
beforeAll(async () => {
  await import('../src/render/foliage');
}, 180_000);

describe('grass ring cover arm', () => {
  it('the governor never shrinks the radius under the arm; the live rule returns after', async () => {
    const ring = await buildRing();
    ring.setQuality(0);
    const live = ring.perfStats().grassActiveRadius;
    // live rule: the governor's quality floored at the low tier's 0.48 scale
    expect(live).toBe(Math.round(GFX.grassRadius * 0.48 * 10) / 10);
    raiseSettle();
    expect(ring.perfStats().grassActiveRadius).toBe(GFX.grassRadius);
    ring.setQuality(0.1);
    expect(ring.perfStats().grassActiveRadius).toBe(GFX.grassRadius);
    resetArrivalCoverForTest();
    expect(ring.perfStats().grassActiveRadius).toBe(live);
  });

  it('a settle arm with the cover down is inert (live rule)', async () => {
    const ring = await buildRing();
    ring.setQuality(0);
    setArrivalSettle(true);
    expect(ring.perfStats().grassActiveRadius).toBeLessThan(GFX.grassRadius);
  });

  it('builds the window in far fewer frames under the arm', async () => {
    const liveRing = await buildRing();
    const liveFrames = framesUntilSettled(liveRing);
    raiseSettle();
    const coverRing = await buildRing();
    const coverFrames = framesUntilSettled(coverRing);
    expect(liveFrames).toBeLessThan(FRAME_CAP);
    expect(coverFrames).toBeGreaterThan(0);
    // 2.2 ms vs 16 ms slices on a 1 ms-per-reading clock
    expect(coverFrames * 3).toBeLessThan(liveFrames);
  });

  it('settlePending counts the unbuilt chunks of the window, zero once built', async () => {
    const ring = await buildRing();
    // nothing scanned yet: owed, never a false settled
    expect(ring.settlePending()).toBe(1);
    raiseSettle();
    frame(ring);
    const first = ring.settlePending();
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(ring.perfStats().grassChunks);
    framesUntilSettled(ring);
    expect(ring.settlePending()).toBe(0);
    expect(ring.perfStats().grassQueuedChunks).toBe(0);
    const stats = ring.perfStats();
    expect(stats.grassReadyChunks).toBe(stats.grassChunks);
  });

  it('a dungeon frame owes nothing (the ring is hidden there)', async () => {
    const ring = await buildRing();
    raiseSettle();
    ring.update(1e6, PZ, 8, 6, 40, 623.54, 1 / 60);
    expect(ring.settlePending()).toBe(0);
  });
});
