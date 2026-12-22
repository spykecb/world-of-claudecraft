// The walked-crossing warmup (src/game/background_zone_warmup.ts): its pacing, and the back-off
// that keeps a place that will not become ready from being asked again every frame.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_WARMUP_BACKOFF_MS,
  runBackgroundZoneWarmup,
} from '../src/game/background_zone_warmup';

function rig(over: { prepared?: boolean; ready?: boolean; fail?: boolean } = {}) {
  const renderer = {
    isZonePreparedAt: vi.fn(() => over.prepared ?? false),
    isZoneReadyAt: vi.fn(() => over.ready ?? true),
    prepareZoneAt: vi.fn(async () => {
      if (over.fail) throw new Error('offline');
    }),
    prewarmZoneAt: vi.fn(async () => undefined),
  };
  const sleep = vi.fn(async () => undefined);
  return { renderer, sleep, run: () => runBackgroundZoneWarmup(renderer, 5, -7, sleep) };
}

describe('runBackgroundZoneWarmup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds an unprepared zone at the escalating pace, then prewarms it in the background', async () => {
    const r = rig();
    await r.run();
    expect(r.renderer.prepareZoneAt).toHaveBeenCalledWith(5, -7, undefined, undefined);
    expect(r.renderer.prewarmZoneAt).toHaveBeenCalledWith(5, -7, { background: true });
    expect(r.sleep).not.toHaveBeenCalled();
  });

  it('takes the idle arm for a prepared zone that only lost its sky', async () => {
    const r = rig({ prepared: true });
    await r.run();
    expect(r.renderer.prepareZoneAt).toHaveBeenCalledWith(5, -7, undefined, { pace: 'idle' });
  });

  it('backs off after a failure without rejecting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = rig({ fail: true });
    await r.run();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(r.sleep).toHaveBeenCalledWith(5000);
    expect(BACKGROUND_WARMUP_BACKOFF_MS).toBe(5000);
  });

  it('backs off when everything resolved but the place is still not ready (a delve room)', async () => {
    const r = rig({ ready: false });
    await r.run();
    expect(r.renderer.isZoneReadyAt).toHaveBeenCalledWith(5, -7);
    expect(r.sleep).toHaveBeenCalledWith(5000);
  });
});
