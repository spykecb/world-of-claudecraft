// Game-side placement residency streaming (placed_assets.ts): a game host on
// a big authored map materializes only the placements around the player and
// reconciles as they travel, the editor's zone-stream discipline. Editor
// hosts (rebuildAll) never stream.
import { describe, expect, it, vi } from 'vitest';
import {
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalSettle,
} from '../src/render/arrival_cover';
import { PlacedAssetsView } from '../src/render/placed_assets';
import { GRASS_PATCH_PATH } from '../src/sim/map_doc';
import type { PlacedAsset } from '../src/sim/types';

function fakePlacement(x: number, z: number): PlacedAsset {
  return { path: '/models/props/crate_a.glb', x, z, rotY: 0, scale: 1 };
}

/** 2,000 placements on a line: index i sits at x = i * 10. */
function linePlacements(): PlacedAsset[] {
  const out: PlacedAsset[] = [];
  for (let i = 0; i < 2000; i++) out.push(fakePlacement(i * 10, 0));
  return out;
}

function residentCount(view: PlacedAssetsView): number {
  return (view as unknown as { entries: Map<number, unknown> }).entries.size;
}

describe('placed-asset residency streaming', () => {
  it('boots only the spawn area on a streaming host and follows the player', () => {
    const view = new PlacedAssetsView(linePlacements(), 1, { streamAround: { x: 0, z: 0 } });
    // STREAM_RADIUS 650 over 10yd spacing: ~66 of 2,000 resident at boot.
    const atBoot = residentCount(view);
    expect(atBoot).toBeGreaterThan(50);
    expect(atBoot).toBeLessThan(120);

    // Travel to the far end: the amortized per-frame slices swap the whole
    // set within a few dozen reconciles (nothing 2km away survives the
    // hysteresis band; the far end streams in).
    for (let frame = 0; frame < 60; frame++) view.streamResidency(19_990, 0);
    const atFarEnd = residentCount(view);
    expect(atFarEnd).toBeGreaterThan(50);
    expect(atFarEnd).toBeLessThan(120);
    const entries = (view as unknown as { entries: Map<number, unknown> }).entries;
    expect(entries.has(0)).toBe(false);
    expect(entries.has(1999)).toBe(true);

    // One reconcile slice never exceeds its op budget (the stutter guard).
    for (let frame = 0; frame < 60; frame++) view.streamResidency(0, 0);
    const midSwap = residentCount(view);
    view.streamResidency(19_990, 0);
    expect(Math.abs(residentCount(view) - midSwap)).toBeLessThanOrEqual(24);
  });

  it('behind a settle curtain lifts the op cap and settles its count to zero', () => {
    const view = new PlacedAssetsView(linePlacements(), 1, { streamAround: { x: 0, z: 0 } });
    // Boot (force) reconciled the whole map around the spawn: nothing owed.
    expect(view.streamSettlePending()).toBe(0);
    // Live teleport to the middle of the line (~131 slots inside 650 yd):
    // the 24-op cap holds, and the count owes the new keep radius.
    view.streamResidency(10_000, 0);
    expect(view.streamSettlePending()).toBeGreaterThan(0);
    const live = new PlacedAssetsView(linePlacements(), 1, { streamAround: { x: 0, z: 0 } });
    let liveFrames = 0;
    while (live.streamSettlePending() > 0 || liveFrames === 0) {
      live.streamResidency(10_000, 0);
      if (++liveFrames > 200) break;
    }
    expect(liveFrames).toBeGreaterThanOrEqual(6);

    setArrivalCover(true);
    setArrivalSettle(true);
    try {
      let coverFrames = 0;
      while (view.streamSettlePending() > 0 && coverFrames < 200) {
        view.streamResidency(10_000, 0);
        coverFrames++;
      }
      // one pass examines every slot; the time ceiling may split it once
      expect(coverFrames).toBeLessThanOrEqual(3);
      expect(view.streamSettlePending()).toBe(0);
      const entries = (view as unknown as { entries: Map<number, unknown> }).entries;
      for (let i = 935; i <= 1065; i++) expect(entries.has(i)).toBe(true);
      expect(entries.has(0)).toBe(false);
    } finally {
      resetArrivalCoverForTest();
    }
    // With the arm down the live cap is back: one slice moves at most 24.
    const before = residentCount(view);
    view.streamResidency(0, 0);
    expect(Math.abs(residentCount(view) - before)).toBeLessThanOrEqual(24);
    // An editor host owes nothing.
    view.rebuildAll([]);
    expect(view.streamSettlePending()).toBe(0);
  });

  it('stops a covered pass at its time ceiling and owes the rest', () => {
    const view = new PlacedAssetsView(linePlacements(), 1, { streamAround: { x: 0, z: 0 } });
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => ++clock / 10);
    setArrivalCover(true);
    setArrivalSettle(true);
    try {
      view.streamResidency(10_000, 0);
      // Far past the live cap of 24 ops, far short of the whole pass.
      const owed = view.streamSettlePending();
      expect(owed).toBeGreaterThan(0);
      expect(clock).toBeGreaterThan(24);
      expect(clock).toBeLessThan(80);
    } finally {
      now.mockRestore();
      resetArrivalCoverForTest();
    }
  });

  it('never streams on an editor host (rebuildAll owns residency)', () => {
    const view = new PlacedAssetsView(linePlacements(), 1, { streamAround: { x: 0, z: 0 } });
    view.rebuildAll(linePlacements());
    expect(residentCount(view)).toBe(2000);
    // The stream source is cleared: a later reconcile must not evict anything.
    view.streamResidency(0, 0, undefined, true);
    expect(residentCount(view)).toBe(2000);
  });

  it('small maps skip streaming entirely', () => {
    const view = new PlacedAssetsView([fakePlacement(0, 0), fakePlacement(5000, 0)], 1, {
      streamAround: { x: 0, z: 0 },
    });
    expect(residentCount(view)).toBe(2);
  });

  it('settles all resolved placements immediately on the first updateLod pass', () => {
    const placements: PlacedAsset[] = Array.from({ length: 600 }, (_, i) => ({
      path: GRASS_PATCH_PATH,
      x: i === 0 ? 0 : 2000 + i * 5,
      z: 0,
      rotY: 0,
      scale: 1,
    }));
    const view = new PlacedAssetsView(placements, 1);
    view.updateLod(0, 0, 240, 500, 1200);
    const internals = view as unknown as {
      entries: Map<number, { lodHidden: boolean; model: { visible: boolean } | null }>;
      fades: Map<number, unknown>;
    };
    expect(internals.fades.size).toBe(0);
    expect(internals.entries.get(0)?.lodHidden).toBe(false);
    for (let i = 1; i < 600; i++) {
      expect(internals.entries.get(i)?.lodHidden).toBe(true);
      expect(internals.entries.get(i)?.model?.visible).toBe(false);
    }
    view.dispose();
  });
});
