// The zone-warm lane's per-frame decision state (src/game/zone_warm_tracker.ts):
// displacement since the last VISIBLE check plus the rift-band exit edge, with
// the desktop hidden latch as a full freeze. The freeze semantics are the
// point: a hidden span must neither consume movement nor eat the rift edge,
// so the reveal frame's blocking-versus-background decision reads exactly as
// if the transition had just happened.

import { describe, expect, it } from 'vitest';
import { TELEPORT_DISPLACEMENT_YD } from '../src/game/zone_transition';
import {
  createArrivalTracker,
  createZoneWarmTracker,
  instanceIdentityAt,
  OVERWORLD,
  SEEN_GROUND_YD,
} from '../src/game/zone_warm_tracker';
import {
  arenaOrigin,
  bgOriginAt,
  DELVES,
  DUNGEON_LIST,
  delveOrigin,
  instanceOrigin,
  RIFT_X_MIN,
  yumiMazeOrigin,
  ZONES,
} from '../src/sim/data';

const RIFT_X = 90_000;
const inRift = (x: number) => x >= RIFT_X;

describe('zone_warm_tracker', () => {
  it('answers displacement 0 and no rift exit on the very first check', () => {
    const track = createZoneWarmTracker(inRift);
    expect(track(123, -456, false)).toEqual({
      displacement: 0,
      riftExit: false,
      instanceEdge: false,
      seenGround: false,
      path: 'teleport',
    });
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
      expect(track(500, 0, false)).toEqual({
        displacement: 500,
        riftExit: false,
        instanceEdge: false,
        seenGround: false,
        path: 'teleport',
      });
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
      expect(track(505, 0, false)).toEqual({
        displacement: 5,
        riftExit: false,
        instanceEdge: false,
        seenGround: false,
        path: 'teleport',
      });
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

  describe('the instance edge', () => {
    const dungeonX = instanceOrigin(DUNGEON_LIST[0].index, 0).x;
    const otherDungeonX = instanceOrigin(DUNGEON_LIST[1].index, 0).x;
    const litanyX = delveOrigin(DELVES.drowned_litany.index, 0).x;
    const reliquaryX = delveOrigin(DELVES.collapsed_reliquary.index, 0).x;

    it('fires once entering and once leaving, for a dungeon and for a delve', () => {
      for (const x of [dungeonX, litanyX]) {
        const track = createArrivalTracker(() => false);
        expect(track(0, 0, false)?.instanceEdge).toBe(false);
        expect(track(x, 0, false)?.instanceEdge).toBe(true);
        expect(track(x, 60, false)?.instanceEdge).toBe(false);
        expect(track(0, 0, false)?.instanceEdge).toBe(true);
        expect(track(0, 0, false)?.instanceEdge).toBe(false);
      }
    });

    it('fires between two different instances', () => {
      const track = createArrivalTracker(() => false);
      track(dungeonX, 0, false);
      expect(track(otherDungeonX, 0, false)?.instanceEdge).toBe(true);
      expect(track(litanyX, 0, false)?.instanceEdge).toBe(true);
      expect(track(reliquaryX, 0, false)?.instanceEdge).toBe(true);
    });

    it('names the door for the telemetry, and any other jump a teleport', () => {
      const track = createArrivalTracker(() => false);
      track(0, 0, false);
      const path = (x: number) => track(x, 0, false)?.path;
      expect(path(dungeonX)).toBe('dungeon-enter');
      expect(path(0)).toBe('dungeon-leave');
      expect(path(litanyX)).toBe('delve-enter');
      // Straight from one instance into another is an entry of the second.
      expect(path(dungeonX)).toBe('dungeon-enter');
      expect(path(litanyX)).toBe('delve-enter');
      expect(path(0)).toBe('delve-leave');
      expect(path(700)).toBe('teleport');
      expect(path(700)).toBe('teleport');
    });

    it('replays a door taken behind a curtain under its own name', () => {
      let busy = false;
      const track = createArrivalTracker(() => busy);
      track(litanyX, 0, false);
      busy = true;
      track(0, 0, false);
      track(0, 0, false);
      busy = false;
      expect(track(0, 0, false)).toMatchObject({ instanceEdge: true, path: 'delve-leave' });
      expect(track(0, 0, false)?.path).toBe('teleport');
    });

    it('is not an edge on the first check: a login inside is the world entry', () => {
      expect(createArrivalTracker(() => false)(litanyX, 0, false)?.instanceEdge).toBe(false);
    });

    it('stays silent for the next module of the same delve, an arena and a rift', () => {
      const track = createArrivalTracker(() => false);
      track(litanyX, 0, false);
      expect(track(litanyX, 200, false)?.instanceEdge).toBe(false);
      expect(instanceIdentityAt(arenaOrigin(0).x)).toBeNull();
      expect(instanceIdentityAt(RIFT_X_MIN)).toBeNull();
      expect(instanceIdentityAt(bgOriginAt(0).x)).toBeNull();
      expect(instanceIdentityAt(yumiMazeOrigin(0).x)).toBeNull();
      expect(instanceIdentityAt(0)).toBe(OVERWORLD);
    });

    it('stays silent when a battleground seats the player out of a dungeon, and sends them home', () => {
      // The queue survives a dungeon pull, so the pop lands from inside; its form-up countdown
      // is shorter than the curtain's cap.
      for (const inside of [dungeonX, litanyX]) {
        const track = createArrivalTracker(() => false);
        track(0, 0, false);
        track(inside, 0, false);
        expect(track(bgOriginAt(0).x, bgOriginAt(0).z, false)?.instanceEdge).toBe(false);
        expect(track(0, 0, false)?.instanceEdge).toBe(false);
      }
    });

    it('fires into a dungeon from a band that owns its own arrival', () => {
      const track = createArrivalTracker(() => false);
      track(arenaOrigin(0).x, 0, false);
      expect(track(dungeonX, 0, false)?.instanceEdge).toBe(true);
    });

    it('carries the live rift band too', () => {
      const track = createArrivalTracker(() => false);
      track(RIFT_X_MIN, 0, false);
      expect(track(0, 0, false)).toMatchObject({ riftExit: true, instanceEdge: false });
    });

    it('survives a hidden span and latches while a warmup is in flight', () => {
      let busy = false;
      const track = createArrivalTracker(() => busy);
      track(0, 0, false);
      expect(track(litanyX, 0, true)).toBeNull();
      expect(track(litanyX, 0, false)?.instanceEdge).toBe(true);
      busy = true;
      track(0, 0, false);
      track(0, 0, false);
      busy = false;
      expect(track(0, 0, false)?.instanceEdge).toBe(true);
      expect(track(0, 0, false)?.instanceEdge).toBe(false);
    });

    it('latches an edge that did not move the player a teleport distance', () => {
      let busy = false;
      const rooms = [{}, {}];
      const track = createZoneWarmTracker(
        () => false,
        () => busy,
        (x) => rooms[x < 1 ? 0 : 1],
      );
      track(0, 0, false);
      busy = true;
      track(1, 0, false);
      busy = false;
      expect(track(1, 0, false)).toMatchObject({ displacement: 0, instanceEdge: true });
    });
  });

  describe('seen ground', () => {
    const inside = instanceOrigin(DUNGEON_LIST[0].index, 0).x;
    const leave = (steps: readonly [number, number][], busyFrom = Number.POSITIVE_INFINITY) => {
      let busy = false;
      const track = createArrivalTracker(() => busy);
      steps.forEach(([x, z], i) => {
        busy = i >= busyFrom;
        track(x, z, false);
      });
      busy = false;
      const [x, z] = steps[steps.length - 1];
      return (nx = x, nz = z) => ({ ...track(nx, nz, false) });
    };

    it('is the way out landing beside the way in, and only on that frame', () => {
      const next = leave([
        [100, 50],
        [inside, 0],
      ]);
      expect(next(100, 46)).toMatchObject({ instanceEdge: true, seenGround: true });
      expect(next(100, 46)).toMatchObject({ instanceEdge: false, seenGround: false });
    });

    it('is false for a way out that lands elsewhere (hearthstone, spirit release)', () => {
      const from: [number, number][] = [
        [100, 50],
        [inside, 0],
      ];
      expect(leave(from)(100 + SEEN_GROUND_YD + 1, 50).seenGround).toBe(false);
      expect(leave(from)(100 + SEEN_GROUND_YD, 50).seenGround).toBe(true);
    });

    it('is false after a login inside, where nothing outdoors was ever drawn', () => {
      expect(leave([[inside, 0]])(100, 46)).toMatchObject({
        instanceEdge: true,
        seenGround: false,
      });
    });

    it('is false on the way in', () => {
      expect(leave([[100, 50]])(inside, 0)).toMatchObject({
        instanceEdge: true,
        seenGround: false,
      });
    });

    it('is latched with its edge, and dropped by a teleport seen after it', () => {
      const out: [number, number][] = [
        [100, 50],
        [inside, 0],
        [100, 46],
      ];
      expect(leave(out, 2)()).toMatchObject({ instanceEdge: true, seenGround: true });
      expect(leave([...out, [900, 900]], 2)()).toMatchObject({
        instanceEdge: true,
        seenGround: false,
      });
      // The teleport can also land on the very frame the latch is replayed.
      expect(leave(out, 2)(900, 900)).toMatchObject({ instanceEdge: true, seenGround: false });
    });

    it('holds for every shipped door and for no graveyard', () => {
      for (const dungeon of DUNGEON_LIST) {
        if (dungeon.overworldDoor === false) continue;
        const { doorPos, leaveOffset = { x: 0, z: -4 } } = dungeon;
        expect(Math.hypot(leaveOffset.x, leaveOffset.z), dungeon.id).toBeLessThan(
          SEEN_GROUND_YD / 2,
        );
        for (const { graveyard } of ZONES) {
          const yd = Math.hypot(graveyard.x - doorPos.x, graveyard.z - doorPos.z);
          expect(yd, dungeon.id).toBeGreaterThan(SEEN_GROUND_YD);
        }
      }
    });
  });
});
