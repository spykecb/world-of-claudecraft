// The zone-warm lane's per-frame decision state (src/game/zone_warm_tracker.ts):
// displacement since the last VISIBLE check plus the rift-band exit edge, with
// the desktop hidden latch as a full freeze. The freeze semantics are the
// point: a hidden span must neither consume movement nor eat the rift edge,
// so the reveal frame's blocking-versus-background decision reads exactly as
// if the transition had just happened.

import { describe, expect, it } from 'vitest';
import { TELEPORT_DISPLACEMENT_YD } from '../src/game/zone_transition';
import { createZoneWarmTracker } from '../src/game/zone_warm_tracker';

const RIFT_X = 90_000;
const inRift = (x: number) => x >= RIFT_X;

describe('zone_warm_tracker', () => {
  it('answers displacement 0 and no rift exit on the very first check', () => {
    const track = createZoneWarmTracker(inRift);
    expect(track(123, -456, false)).toEqual({ displacement: 0, riftExit: false });
  });

  it('measures per-frame displacement between consecutive visible checks', () => {
    const track = createZoneWarmTracker(inRift);
    track(0, 0, false);
    expect(track(3, 4, false)?.displacement).toBe(5);
    // and the baseline advances: the next frame measures from (3, 4)
    expect(track(3, 4, false)?.displacement).toBe(0);
  });

  it('answers null while hidden and accumulates the displacement across the whole span', () => {
    const track = createZoneWarmTracker(inRift);
    track(0, 0, false);
    // hidden frames: no answer, and CRITICALLY no baseline consumption
    expect(track(10, 0, true)).toBeNull();
    expect(track(20, 0, true)).toBeNull();
    // the reveal frame measures from the last VISIBLE position, not from the
    // last hidden one: 5 zones walked while minimized reads as 5 zones
    expect(track(30, 40, false)?.displacement).toBe(50);
  });

  it('keeps the rift-exit edge through a hidden span instead of eating it', () => {
    const track = createZoneWarmTracker(inRift);
    track(RIFT_X + 10, 0, false);
    // the exit itself happens while hidden
    expect(track(100, 0, true)).toBeNull();
    // the reveal frame still reports the edge: without it the player lands
    // inside the residency fog clamp with no loading screen
    expect(track(100, 0, false)?.riftExit).toBe(true);
    // an edge, not a level: the next frame is an ordinary overworld frame
    expect(track(100, 0, false)?.riftExit).toBe(false);
  });

  it('reports the exit edge exactly once and never on entry or while inside', () => {
    const track = createZoneWarmTracker(inRift);
    expect(track(0, 0, false)?.riftExit).toBe(false);
    // entering the band is not an exit
    expect(track(RIFT_X + 5, 0, false)?.riftExit).toBe(false);
    // staying inside is not an exit
    expect(track(RIFT_X + 6, 0, false)?.riftExit).toBe(false);
    // leaving is, once
    expect(track(10, 0, false)?.riftExit).toBe(true);
    expect(track(10, 0, false)?.riftExit).toBe(false);
  });

  it('does not report an exit for a crossing contained entirely in one hidden span', () => {
    // Deliberate bound, not an oversight (phase 8 QA): hidden frames sample
    // nothing, so a band entered AND left while hidden was never seen. No rift
    // session was rendered during the span (nothing near the exit was
    // evicted), and the whole-span displacement still routes a teleport-sized
    // reveal to the blocking arm, so the wider rift-exit stream radius is not
    // needed here.
    const track = createZoneWarmTracker(inRift);
    track(0, 0, false);
    expect(track(RIFT_X + 5, 0, true)).toBeNull();
    expect(track(100, 0, true)).toBeNull();
    const reveal = track(100, 0, false);
    expect(reveal?.riftExit).toBe(false);
    // the whole-span displacement still lands
    expect(reveal?.displacement).toBe(100);
  });

  it('reuses one result object across calls (the per-frame path allocates nothing)', () => {
    const track = createZoneWarmTracker(inRift);
    const first = track(0, 0, false);
    const second = track(3, 4, false);
    expect(second).toBe(first);
    // consequence a consumer must respect: the fields are only valid until
    // the next call
    expect(first?.displacement).toBe(5);
  });

  it('stays frozen for arbitrarily long hidden runs', () => {
    const track = createZoneWarmTracker(inRift);
    track(0, 0, false);
    for (let i = 0; i < 1000; i++) expect(track(i, i, true)).toBeNull();
    expect(track(0, 0, false)?.displacement).toBe(0);
  });
  describe('a jump that lands while a warmup is in flight', () => {
    // main.ts drops the frame's answer while a warmup is in flight (the login
    // curtain is one until its fade ends), and the tracker had already consumed
    // the jump: once that warmup cleared, the next frame read 0 and a teleport
    // that landed behind the login curtain got no blocking curtain of its own.
    it('replays a teleport-sized jump on the first frame after the warmup clears', () => {
      let busy = false;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(0, 0, false);
      busy = true;
      // the jump frame: answered as usual (the camera still aligns) but latched
      expect(track(500, 0, false)?.displacement).toBe(500);
      expect(track(500, 0, false)?.displacement).toBe(0);
      busy = false;
      expect(track(500, 0, false)).toEqual({ displacement: 500, riftExit: false });
      // replayed once, then gone
      expect(track(500, 0, false)?.displacement).toBe(0);
    });

    it('replays a rift exit seen while busy', () => {
      let busy = false;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(RIFT_X + 10, 0, false);
      busy = true;
      expect(track(RIFT_X - 10, 0, false)?.riftExit).toBe(true);
      expect(track(RIFT_X - 10, 0, false)?.riftExit).toBe(false);
      busy = false;
      expect(track(RIFT_X - 10, 0, false)?.riftExit).toBe(true);
      expect(track(RIFT_X - 10, 0, false)?.riftExit).toBe(false);
    });

    it('keeps the largest jump of the busy span', () => {
      let busy = true;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(0, 0, false);
      track(400, 0, false);
      track(400, 100, false);
      busy = false;
      expect(track(400, 100, false)?.displacement).toBe(400);
    });

    it('never latches walking: a background warmup replays nothing', () => {
      // A walked crossing moves a few yards per frame for the whole background
      // prepare; only a teleport-sized frame (TELEPORT_DISPLACEMENT_YD) latches.
      let busy = true;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(0, 0, false);
      for (let i = 1; i <= 100; i++) track(i * 5, 0, false);
      busy = false;
      expect(track(505, 0, false)).toEqual({ displacement: 5, riftExit: false });
    });

    it('a jump exactly at the teleport threshold is walking, one past it latches', () => {
      let busy = true;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(0, 0, false);
      track(TELEPORT_DISPLACEMENT_YD, 0, false);
      busy = false;
      expect(track(TELEPORT_DISPLACEMENT_YD, 0, false)?.displacement).toBe(0);
      busy = true;
      track(2 * TELEPORT_DISPLACEMENT_YD + 1, 0, false);
      busy = false;
      expect(track(2 * TELEPORT_DISPLACEMENT_YD + 1, 0, false)?.displacement).toBe(
        TELEPORT_DISPLACEMENT_YD + 1,
      );
    });

    it('a hidden frame neither replays nor drops the latch', () => {
      let busy = true;
      const track = createZoneWarmTracker(inRift, () => busy);
      track(0, 0, false);
      track(500, 0, false);
      busy = false;
      expect(track(500, 0, true)).toBeNull();
      expect(track(500, 0, false)?.displacement).toBe(500);
    });

    it('without a busy predicate nothing is latched (the historic tracker)', () => {
      const track = createZoneWarmTracker(inRift);
      track(0, 0, false);
      expect(track(500, 0, false)?.displacement).toBe(500);
      expect(track(500, 0, false)?.displacement).toBe(0);
    });
  });
});
