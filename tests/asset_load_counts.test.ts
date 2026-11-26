// The loader's read-only queue depth (assets/loader.ts assetLoadCounts) and the character
// stream's outstanding background loads (characters/assets.ts characterStreamPending): both
// are non-allocating readouts for a sampler. The per-queue getters they sum are pinned in
// tests/load_queue_core.test.ts; here the loader's own queues and the stream's set.
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('../src/render/assets/loader');
  vi.resetModules();
});

describe('assetLoadCounts', () => {
  it('starts zeroed and refills the caller-owned object it is handed', async () => {
    const { assetLoadCounts, createAssetLoadCounts } = await import('../src/render/assets/loader');
    const fresh = createAssetLoadCounts();
    expect(fresh).toEqual({
      demandWaiting: 0,
      demandActive: 0,
      backgroundWaiting: 0,
      backgroundActive: 0,
    });
    const out = createAssetLoadCounts();
    out.demandWaiting = 7;
    out.demandActive = 7;
    out.backgroundWaiting = 7;
    out.backgroundActive = 7;
    const returned = assetLoadCounts(out);
    expect(returned).toBe(out);
    expect(out).toEqual(fresh);
  });
});

describe('characterStreamPending', () => {
  it('equals the distinct urls asked of the loader as background loads, boot set included', async () => {
    vi.resetModules();
    const loadGltf = vi.fn(
      (_url: string, _opts?: { priority?: string }) => new Promise(() => undefined),
    );
    vi.doMock('../src/render/assets/loader', () => ({
      loadGltf,
      loadTexture: vi.fn(() => new Promise(() => undefined)),
      loadKtx2Texture: vi.fn(() => new Promise(() => undefined)),
      releaseGltf: vi.fn(),
    }));
    const gfx = await import('../src/render/gfx');
    const restoreGfx = gfx.gfxInternalsForTest.overrideSettings({ iosMemoryProfile: true });
    try {
      const assets = await import('../src/render/characters/assets');
      const backgroundUrls = () =>
        new Set(
          loadGltf.mock.calls
            .filter(([, opts]) => opts?.priority === 'background')
            .map(([url]) => url),
        );
      // The boot set registers as background loads at import, so it is outstanding already.
      const atImport = backgroundUrls().size;
      expect(atImport).toBeGreaterThan(0);
      expect(assets.characterStreamPending()).toBe(atImport);
      // Nothing settles in this fixture, so starting the stream can only add to the count.
      assets.startStreamedCharacterPreloads();
      expect(assets.characterStreamPending()).toBe(backgroundUrls().size);
      expect(assets.characterStreamPending()).toBeGreaterThanOrEqual(atImport);
    } finally {
      restoreGfx();
    }
  });
});
