// The renderer's side of an instance arrival: the real methods, on stubs, so a delve that is
// disconnected from readiness, prepare, prewarm or the settle wait fails here.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DELVES, delveOrigin } from '../src/sim/data';

vi.mock('../src/render/assets/loader', async (original) => ({
  ...(await original<typeof import('../src/render/assets/loader')>()),
  loadGltf: vi.fn(async () => {
    throw new Error('no files in this test');
  }),
  loadTexture: vi.fn(async () => undefined),
  loadKtx2Texture: vi.fn(async () => undefined),
}));

type RendererClass = typeof import('../src/render/renderer').Renderer;
let proto: RendererClass['prototype'];
beforeAll(async () => {
  proto = (await import('../src/render/renderer')).Renderer.prototype;
}, 120_000);

const at = delveOrigin(DELVES.drowned_litany.index, 0);
const call = (name: string, self: unknown, ...args: unknown[]): unknown =>
  (proto as unknown as Record<string, (...a: unknown[]) => unknown>)[name].call(self, ...args);

describe('a delve arrival through the renderer', () => {
  it('reads ready only when the delve says so', () => {
    for (const ready of [false, true]) {
      const self = { zoneIdAt: () => null, delveArrival: { isReadyAt: vi.fn(() => ready) } };
      expect(call('isZoneReadyAt', self, at.x, at.z)).toBe(ready);
      expect(call('isZonePreparedAt', self, at.x, at.z)).toBe(ready);
      expect(self.delveArrival.isReadyAt).toHaveBeenCalledWith(at.x, at.z);
    }
  });

  it('prepares through the delve, with the progress callback', async () => {
    const prepare = vi.fn(async () => undefined);
    const progress = vi.fn();
    await call(
      'prepareZoneAt',
      { zoneIdAt: () => null, delveArrival: { prepare } },
      at.x,
      at.z,
      progress,
    );
    expect(prepare).toHaveBeenCalledWith(at.x, at.z, progress);
  });

  it('prewarms the delve under its own id, not as "no zone"', async () => {
    const has = vi.fn(() => true);
    await call(
      'prewarmZoneAt',
      { zoneIdAt: () => null, prewarmedZonePrograms: { has } },
      at.x,
      at.z,
    );
    expect(has).toHaveBeenCalledTimes(1);
    expect(String(has.mock.calls[0])).toContain('drowned_litany');
  });
});

describe('the settle snapshot', () => {
  it('hands the probe the radius and the near-ground exemption, and resets on request', () => {
    const probe = { reset: vi.fn(), snapshot: vi.fn(() => 'verdict') };
    const self = { worldSettleProbe: () => probe };
    expect(call('worldSettleSnapshot', self, 80, false, true)).toBe('verdict');
    expect(probe.snapshot).toHaveBeenLastCalledWith(80, true);
    expect(probe.reset).not.toHaveBeenCalled();
    call('worldSettleSnapshot', self, 80, true);
    expect(probe.snapshot).toHaveBeenLastCalledWith(80, false);
    expect(probe.reset).toHaveBeenCalledTimes(1);
  });
});

describe('the visible-zone queue across an instance visit', () => {
  it('requeues the far zones after leaving by the same door, with the camera unmoved', () => {
    const zone = {
      id: 'far',
      biome: 'vale',
      xMin: -50,
      xMax: 50,
      zMin: -50,
      zMax: 50,
      hub: { x: 0, z: 0 },
    };
    const self = {
      sim: { player: { pos: { x: 0, z: 0 } }, cfg: { world: { zones: [zone] } } },
      zoneIdAt: () => 'here',
      fogState: 'outdoor',
      visibleZonePrepareQueue: [] as unknown[],
      visibleZoneCheck: { x: Number.NaN, z: Number.NaN, horizon: Number.NaN },
      camera: { position: { x: 0, z: 0 } },
      cameraLookAt: { x: 1, z: 0 },
      preparedZones: new Set<string>(),
      pendingZonePrepares: new Map(),
      editor: { zoneResidencyFilter: null },
      evictFarZoneIfConstrained: vi.fn(),
      skyResidency: { updateSkyResidency: vi.fn() },
      pumpVisibleZonePrepareQueue: vi.fn(),
    };
    const frame = (fogState: string) => {
      self.fogState = fogState;
      call('queueVisibleZonePrepares', self, 300);
      return self.visibleZonePrepareQueue.length;
    };
    expect(frame('outdoor')).toBe(1);
    expect(frame('dungeon')).toBe(0);
    expect(frame('outdoor')).toBe(1);
    // And an unmoved camera outdoors does not walk the zones again.
    expect(frame('outdoor')).toBe(1);
    expect(self.pumpVisibleZonePrepareQueue).toHaveBeenCalledTimes(2);
  });
});

describe('the delve board preload', () => {
  it('reaches the live delve arrival from the HUD', () => {
    const hud = readFileSync('src/ui/hud.ts', 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(hud).toContain(
      'preloadDelve: (delveId) => this.renderer.delveArrival.preload(delveId),',
    );
  });

  it('keeps the frame loop and the run start wired to it', () => {
    const src = readFileSync('src/render/renderer.ts', 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src).toContain('this.delveArrival.ensureNear(px, pz);');
    expect(src).toContain('this.delveArrival.prebuild(ev.delveId);');
    expect(src).toContain('loadAssets: ensureDelveAssets,');
    expect(src).toContain('loadBodies: prepareDelveCharacterBodies,');
  });
});
