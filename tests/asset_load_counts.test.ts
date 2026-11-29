// The loader's read-only queue depth (assets/loader.ts assetLoadCounts) and the character
// stream's outstanding background loads (characters/assets.ts characterStreamPending): both
// are non-allocating readouts for a sampler. The per-queue getters they sum are pinned in
// tests/load_queue_core.test.ts; here the loader's own queues and the stream's set.
import { afterEach, describe, expect, it, vi } from 'vitest';

// The character asset tests import the whole character asset tree fresh (vi.resetModules), which
// takes well past vitest's default timeout on a cold transform cache under a loaded box.
const IMPORT_HEAVY_TIMEOUT_MS = 60_000;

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

describe('assetLoadCounts sums every loader queue by class', () => {
  it('adds the glTF, texture and large-texture queues, each class into its own field', async () => {
    vi.resetModules();
    // Each queue the loader builds reports distinct powers of ten per getter, so a dropped queue,
    // a queue summed twice or two swapped classes all give a different total.
    const built: number[] = [];
    vi.doMock('../src/render/assets/load_queue_core', () => ({
      LoadQueue: class {
        private readonly scale: number;
        constructor() {
          this.scale = 10 ** built.length;
          built.push(this.scale);
        }
        get waitingDemand() {
          return 1 * this.scale;
        }
        get activeDemandCount() {
          return 2 * this.scale;
        }
        get waitingBackground() {
          return 3 * this.scale;
        }
        get activeBackgroundCount() {
          return 4 * this.scale;
        }
      },
    }));
    try {
      const { assetLoadCounts, createAssetLoadCounts } = await import(
        '../src/render/assets/loader'
      );
      // the glTF, texture and large-texture queues, in construction order
      expect(built).toEqual([1, 10, 100]);
      expect(assetLoadCounts(createAssetLoadCounts())).toEqual({
        demandWaiting: 111,
        demandActive: 222,
        backgroundWaiting: 333,
        backgroundActive: 444,
      });
    } finally {
      vi.doUnmock('../src/render/assets/load_queue_core');
    }
  });
});

describe('characterStreamPending', () => {
  it(
    'equals the distinct urls asked of the loader as background loads, boot set included',
    async () => {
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
    },
    IMPORT_HEAVY_TIMEOUT_MS,
  );

  it(
    'drains as each load lands, fails, or is demanded',
    async () => {
      vi.resetModules();
      const settlers = new Map<
        string,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const loadGltf = vi.fn(
        (url: string, _opts?: { priority?: string }) =>
          new Promise((resolve, reject) => {
            if (!settlers.has(url)) settlers.set(url, { resolve, reject });
          }),
      );
      vi.doMock('../src/render/assets/loader', () => ({
        loadGltf,
        loadTexture: vi.fn(() => new Promise(() => undefined)),
        loadKtx2Texture: vi.fn(() => new Promise(() => undefined)),
        releaseGltf: vi.fn(),
      }));
      const gfx = await import('../src/render/gfx');
      const restoreGfx = gfx.gfxInternalsForTest.overrideSettings({ iosMemoryProfile: true });
      const flush = async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
      };
      try {
        const assets = await import('../src/render/characters/assets');
        const background = [
          ...new Set(
            loadGltf.mock.calls
              .filter(([, opts]) => opts?.priority === 'background')
              .map(([url]) => url),
          ),
        ];
        expect(background.length).toBeGreaterThanOrEqual(3);
        const [landed, failed, demanded] = background;
        const start = assets.characterStreamPending();
        expect(start).toBe(background.length);
        // a load that lands leaves the count
        settlers.get(landed)?.resolve({ scene: {} });
        await flush();
        expect(assets.characterStreamPending()).toBe(start - 1);
        // so does one that fails
        settlers.get(failed)?.reject(new Error('gone'));
        await flush();
        expect(assets.characterStreamPending()).toBe(start - 2);
        // and one somebody demands: it is a demand load now, counted by the loader instead
        assets.ensureCharacterUrl(demanded);
        expect(assets.characterStreamPending()).toBe(start - 3);
        expect(
          loadGltf.mock.calls.some(([url, opts]) => url === demanded && opts === undefined),
        ).toBe(true);
      } finally {
        restoreGfx();
      }
    },
    IMPORT_HEAVY_TIMEOUT_MS,
  );
});
