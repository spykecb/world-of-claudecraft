import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_CURTAIN_GRACE_MS,
  ARRIVAL_JUMP_YD,
  ARRIVAL_LOGIN_QUIET_MS,
  ARRIVAL_PATHS,
  ARRIVAL_PLAYER_LEVEL,
  ARRIVAL_SETUP_QUIET_MS,
  ARRIVAL_SPECS,
  arrivalProof,
  arrivalSeriesNeedMs,
  arrivalSpec,
  CRYPT_DOOR,
  chooseArrivalAnchor,
  gpuPrepEventsInWindow,
  gpuPrepTruncation,
  LITANY_DOOR,
  LOOK_AROUND_DEFAULTS,
  lookAroundPlan,
  lookAroundSegments,
  unionGpuPrepEvents,
  windowMetrics,
} from '../scripts/profiler/arrival_core.mjs';

const G = ARRIVAL_CURTAIN_GRACE_MS;

describe('arrival constants', () => {
  it('pins every tuning constant to its literal', () => {
    expect(ARRIVAL_JUMP_YD).toBe(30);
    expect(ARRIVAL_CURTAIN_GRACE_MS).toBe(1500);
    expect(ARRIVAL_LOGIN_QUIET_MS).toBe(13000);
    expect(ARRIVAL_SETUP_QUIET_MS).toBe(13000);
    expect(ARRIVAL_PLAYER_LEVEL).toBe(14);
  });
});

describe('arrival path table', () => {
  it('lists the six paths and a spec for each', () => {
    expect(ARRIVAL_PATHS).toEqual([
      'login',
      'teleport',
      'delve-enter',
      'delve-leave',
      'dungeon-enter',
      'dungeon-leave',
    ]);
    for (const p of ARRIVAL_PATHS) expect(arrivalSpec(p).path).toBe(p);
  });

  it('pins the issued command and the unmeasured setup per path', () => {
    const types = (p) => ARRIVAL_SPECS[p].setup.map((s) => s.type);
    expect(ARRIVAL_SPECS.login.command).toBeNull();
    expect(ARRIVAL_SPECS.teleport.command).toEqual({ type: 'teleport', x: -95, z: 505 });
    expect(ARRIVAL_SPECS.teleport.setup).toEqual([]);
    expect(ARRIVAL_SPECS['delve-enter'].command).toEqual({
      type: 'enterDelve',
      delveId: 'drowned_litany',
      tierId: 'normal',
    });
    expect(types('delve-enter')).toEqual(['teleport']);
    expect(ARRIVAL_SPECS['delve-leave'].command).toEqual({ type: 'leaveDelve' });
    expect(types('delve-leave')).toEqual(['teleport', 'enterDelve']);
    expect(ARRIVAL_SPECS['dungeon-enter'].command).toEqual({
      type: 'enterDungeon',
      dungeonId: 'hollow_crypt',
    });
    expect(types('dungeon-leave')).toEqual(['teleport', 'enterDungeon', 'teleportToExit']);
    expect(ARRIVAL_SPECS['dungeon-leave'].command).toEqual({ type: 'leaveDungeon' });
    // the Litany setup stands ON the door; the Crypt setup stands inside the 8 yd door reach
    expect(ARRIVAL_SPECS['delve-enter'].setup[0]).toMatchObject(LITANY_DOOR);
    const stand = ARRIVAL_SPECS['dungeon-enter'].setup[0];
    expect(Math.hypot(stand.x - CRYPT_DOOR.x, stand.z - CRYPT_DOOR.z)).toBeLessThan(8);
  });

  it('rejects an unknown path with the allowed list', () => {
    expect(() => arrivalSpec('swim')).toThrow(/login\|teleport\|delve-enter/);
  });
});

describe('chooseArrivalAnchor', () => {
  const mark = 1000;
  const pick = (transitions, detection, nowMs = 1e9) =>
    chooseArrivalAnchor(transitions, mark, detection, nowMs, G);

  it('anchors on the first reveal that follows a cover-up after the mark', () => {
    const a = pick([
      { atMs: 200, event: 'cover-up' },
      { atMs: 900, event: 'reveal' }, // the login curtain
      { atMs: 1100, event: 'cover-up' },
      { atMs: 4100, event: 'reveal' },
      { atMs: 9000, event: 'reveal' },
    ]);
    expect(a).toEqual({ state: 'ready', kind: 'reveal', atMs: 4100, coverUpAtMs: 1100 });
  });

  it('is pending while the arrival curtain is still up', () => {
    const a = pick([{ atMs: 1100, event: 'cover-up' }], { kind: 'position-jump', atMs: 1080 });
    expect(a).toMatchObject({ state: 'pending', kind: 'reveal', atMs: null, coverUpAtMs: 1100 });
  });

  it('never takes a transition at or before the mark (strict)', () => {
    const a = pick([
      { atMs: 1000, event: 'cover-up' }, // exactly the mark: not the arrival's
      { atMs: 1500, event: 'reveal' },
    ]);
    expect(a.state).toBe('none');
    expect(
      pick([
        { atMs: 1000.1, event: 'cover-up' },
        { atMs: 1500, event: 'reveal' },
      ]).kind,
    ).toBe('reveal');
  });

  it('ignores a reveal with no cover-up after the mark and falls back to the detected change', () => {
    const a = pick([{ atMs: 1500, event: 'reveal' }], { kind: 'delve-run', atMs: 1200 });
    expect(a).toEqual({ state: 'ready', kind: 'delve-run', atMs: 1200, coverUpAtMs: null });
  });

  it('waits out the curtain grace for a curtain-less change, boundary inclusive', () => {
    const det = { kind: 'delve-run', atMs: 2000 };
    expect(pick([], det, 2000 + G - 0.1)).toMatchObject({ state: 'pending', atMs: null });
    expect(pick([], det, 2000 + G)).toMatchObject({ state: 'ready', atMs: 2000 });
  });

  it('reports none with neither a curtain nor a change, or without a mark', () => {
    expect(pick([], null).state).toBe('none');
    expect(chooseArrivalAnchor([], null, null, 5, G).state).toBe('none');
    expect(chooseArrivalAnchor([{ atMs: 5, event: 'reveal' }], undefined, null, 5, G).state).toBe(
      'none',
    );
  });

  it('is self-contained so the probe can stringify it into the page', () => {
    const fn = new Function(`return (${chooseArrivalAnchor.toString()});`)();
    expect(
      fn(
        [
          { atMs: 1100, event: 'cover-up' },
          { atMs: 4100, event: 'reveal' },
        ],
        mark,
        null,
        9e9,
        G,
      ).atMs,
    ).toBe(4100);
  });
});

describe('arrivalProof', () => {
  const at = (x, z, extra = {}) => ({
    pos: { x, z },
    delveRunKey: null,
    dungeonEntrySeq: null,
    ...extra,
  });
  const LITANY_KEY = 'drowned_litany:normal:0';

  it('teleport: needs a jump of at least the threshold (strict boundary)', () => {
    expect(arrivalProof('teleport', at(0, 0), at(ARRIVAL_JUMP_YD, 0)).ok).toBe(true);
    const short = arrivalProof('teleport', at(0, 0), at(ARRIVAL_JUMP_YD - 0.1, 0));
    expect(short).toMatchObject({ ok: false, reasons: ['teleport-not-taken'] });
  });

  it('delve-enter: no run before, a litany run after', () => {
    const before = at(-95, 505);
    expect(
      arrivalProof('delve-enter', before, at(9000, 9000, { delveRunKey: LITANY_KEY })).ok,
    ).toBe(true);
    expect(arrivalProof('delve-enter', before, at(-95, 505)).reasons).toEqual([
      'delve-not-entered',
    ]);
    expect(
      arrivalProof(
        'delve-enter',
        at(1, 1, { delveRunKey: LITANY_KEY }),
        at(2, 2, { delveRunKey: LITANY_KEY }),
      ).reasons,
    ).toEqual(['setup-not-outside']);
    expect(
      arrivalProof('delve-enter', before, at(9000, 9000, { delveRunKey: 'other_delve:normal:0' }))
        .reasons,
    ).toEqual(['delve-not-entered']);
  });

  it('delve-leave: a litany run before, none after', () => {
    const inside = at(9000, 9000, { delveRunKey: LITANY_KEY });
    expect(arrivalProof('delve-leave', inside, at(-95, 505)).ok).toBe(true);
    expect(
      arrivalProof('delve-leave', inside, at(9000, 9000, { delveRunKey: LITANY_KEY })).reasons,
    ).toEqual(['delve-not-left']);
    expect(arrivalProof('delve-leave', at(-95, 505), at(-95, 505)).reasons).toEqual([
      'setup-not-inside',
    ]);
  });

  it('dungeon-enter: a jump, and the entry seq must rise when both reads exist', () => {
    const before = at(80, 84, { dungeonEntrySeq: 0 });
    expect(arrivalProof('dungeon-enter', before, at(5000, 0, { dungeonEntrySeq: 1 })).ok).toBe(
      true,
    );
    expect(
      arrivalProof('dungeon-enter', before, at(5000, 0, { dungeonEntrySeq: 0 })).reasons,
    ).toEqual(['dungeon-not-entered']);
    // online reads no seq: the jump alone proves it
    expect(arrivalProof('dungeon-enter', at(80, 84), at(5000, 0)).ok).toBe(true);
    expect(arrivalProof('dungeon-enter', before, at(80, 84, { dungeonEntrySeq: 0 })).ok).toBe(
      false,
    );
  });

  it('dungeon-enter: a nearby dungeon_exit is required when known, else movement-only', () => {
    const before = at(80, 84);
    const near = arrivalProof('dungeon-enter', before, at(5000, 0, { nearDungeonExit: true }));
    expect(near).toMatchObject({ ok: true, reasons: [], proof: 'dungeon-exit' });
    // a jump with no exit entity nearby is not a dungeon enter
    const far = arrivalProof('dungeon-enter', before, at(5000, 0, { nearDungeonExit: false }));
    expect(far).toMatchObject({
      ok: false,
      reasons: ['dungeon-not-entered'],
      proof: 'dungeon-exit',
    });
    // unknown (null or absent): the jump alone still proves it, flagged movement-only
    for (const extra of [{ nearDungeonExit: null }, {}]) {
      expect(arrivalProof('dungeon-enter', before, at(5000, 0, extra))).toMatchObject({
        ok: true,
        proof: 'movement-only',
      });
    }
    // an exit nearby never stands in for the jump
    expect(
      arrivalProof('dungeon-enter', before, at(80, 90, { nearDungeonExit: true })).reasons,
    ).toEqual(['dungeon-not-entered']);
    // every other path carries no proof basis
    expect(arrivalProof('teleport', at(0, 0), at(100, 0)).proof).toBeNull();
    expect(arrivalProof('dungeon-leave', at(5000, 0), at(80, 88)).proof).toBeNull();
  });

  it('dungeon-leave: starts inside, jumps, lands within the threshold of the door', () => {
    const inside = at(5000, 0);
    expect(arrivalProof('dungeon-leave', inside, at(80, 88)).ok).toBe(true);
    expect(arrivalProof('dungeon-leave', inside, at(5000, 5)).reasons).toEqual([
      'dungeon-not-left',
    ]);
    expect(arrivalProof('dungeon-leave', at(80, 84), at(80, 88)).reasons).toContain(
      'setup-not-inside',
    );
    // lands too far from the door
    expect(arrivalProof('dungeon-leave', inside, at(80 + ARRIVAL_JUMP_YD, 90)).reasons).toEqual([
      'dungeon-not-left',
    ]);
  });

  it('reads missing positions as not taken, never as proof', () => {
    expect(arrivalProof('teleport', null, null)).toMatchObject({ ok: false, movedYd: null });
    expect(arrivalProof('nope', at(0, 0), at(0, 0)).reasons).toEqual(['unknown-path']);
    expect(arrivalProof('login', null, null).ok).toBe(true);
  });
});

describe('look-around plan and segments', () => {
  it('pins the defaults: 3 s orbit, 60 yd walk, 12 s walk cap', () => {
    expect(LOOK_AROUND_DEFAULTS).toEqual({
      orbitMs: 3000,
      walkYd: 60,
      walkMaxMs: 12000,
      walkHeading: null,
    });
    expect(lookAroundPlan()).toMatchObject({
      orbitMs: 3000,
      walkYd: 60,
      walkMaxMs: 12000,
      maxEndMs: 15000,
    });
    expect(lookAroundPlan({ orbitMs: 2000 }).maxEndMs).toBe(14000);
  });

  it('carries a pinned walk heading, and only a finite one', () => {
    expect(lookAroundPlan().walkHeading).toBeNull();
    expect(lookAroundPlan({ walkHeading: 1.05 }).walkHeading).toBe(1.05);
    expect(lookAroundPlan({ walkHeading: Number.NaN }).walkHeading).toBeNull();
    expect(lookAroundPlan({ walkHeading: undefined }).walkHeading).toBeNull();
  });

  it('sizes the wait: the larger of the horizon and the look-around end, plus the margin', () => {
    expect(arrivalSeriesNeedMs({ horizonMs: 10000, marginMs: 3000, lookAround: null })).toBe(13000);
    expect(
      arrivalSeriesNeedMs({
        horizonMs: 10000,
        marginMs: 3000,
        lookAround: { startOffsetMs: 1000, maxEndMs: 15000 },
      }),
    ).toBe(19000);
    // a look-around that ends inside the horizon changes nothing
    expect(
      arrivalSeriesNeedMs({
        horizonMs: 10000,
        marginMs: 3000,
        lookAround: { startOffsetMs: 0, maxEndMs: 8000 },
      }),
    ).toBe(13000);
  });

  it('cuts the three explicit segments from the recorded times, offsets from the anchor', () => {
    const segs = lookAroundSegments(
      { startAtMs: 5000, orbitEndAtMs: 8000, walkEndAtMs: 16600 },
      4000,
    );
    expect(segs.map((s) => s.name)).toEqual(['orbit', 'walk', 'lookAround']);
    expect(segs[0]).toMatchObject({ startOffsetMs: 1000, endOffsetMs: 4000 });
    expect(segs[1]).toMatchObject({ startAtMs: 8000, endAtMs: 16600, startOffsetMs: 4000 });
    expect(segs[2]).toMatchObject({ startAtMs: 5000, endAtMs: 16600 });
  });

  it('drops a segment that never finished or has no length', () => {
    expect(
      lookAroundSegments({ startAtMs: 5000, orbitEndAtMs: 8000 }, 4000).map((s) => s.name),
    ).toEqual(['orbit']);
    expect(
      lookAroundSegments({ startAtMs: 5000, orbitEndAtMs: 5000, walkEndAtMs: 5000 }, 0),
    ).toEqual([]);
    expect(lookAroundSegments(null, 0)).toEqual([]);
  });
});

describe('windowMetrics boundaries', () => {
  const frames = (from, to, step) => {
    const out = [];
    for (let t = from; t <= to; t += step) out.push(t);
    return out;
  };

  it('counts intervals ending in (start, end]: exclusive start, inclusive end', () => {
    const m = windowMetrics(frames(0, 300, 10), [], 100, 200);
    expect(m.frames).toBe(10); // ends 110 .. 200
    expect(m.fps).toBe(100);
  });

  it('clips the interval that straddles the start', () => {
    const m = windowMetrics([95, 105, 115], [], 100, 200);
    expect(m.frames).toBe(2);
    expect(m.maxFrameMs).toBe(10); // 105 - 95 clipped to 5, next is 10
  });

  it('uses STRICT thresholds: exactly 50 ms is not a hitch, exactly 100 ms is not a stutter', () => {
    const m = windowMetrics([0, 50, 100, 200, 300.1], [], 0, 400);
    expect(m.over50).toBe(2); // 100 and 100.1, not the 50s
    expect(m.over100).toBe(1); // only 100.1
  });

  it('counts long tasks by start in [start, end)', () => {
    const lt = [
      { startMs: 99.9, durationMs: 60 },
      { startMs: 100, durationMs: 70 },
      { startMs: 199.9, durationMs: 80 },
      { startMs: 200, durationMs: 90 },
    ];
    const m = windowMetrics(frames(0, 300, 10), lt, 100, 200);
    expect(m.longTaskCount).toBe(2);
    expect(m.longTaskTotalMs).toBe(150);
  });

  it('is empty-safe', () => {
    expect(windowMetrics([], [], 0, 10)).toMatchObject({ frames: 0, fps: null, maxFrameMs: null });
  });
});

describe('gpuPrep event windows', () => {
  const ev = (kind, key, atMs) => ({ kind, key, atMs });

  it('keeps live-program and arrival events inside (start, end], deduplicated', () => {
    const events = [
      ev('live-program', 'a', 99.9),
      ev('live-program', 'edge-start', 100),
      ev('live-program', 'b', 100.1),
      ev('live-program', 'b', 100.1),
      ev('arrival', 'cover', 150),
      ev('live-program', 'c', 200),
      ev('live-program', 'd', 200.1),
      ev('reveal-watchdog', 'x', 150),
    ];
    const got = gpuPrepEventsInWindow(events, 100, 200);
    expect(got.map((e) => e.key)).toEqual(['b', 'cover', 'c']);
    expect(gpuPrepEventsInWindow(events, 100, 200, ['live-program']).length).toBe(2);
    // an event on the shared edge of two adjacent windows is in exactly one of them
    expect(gpuPrepEventsInWindow(events, 0, 100).map((e) => e.key)).toEqual(['a', 'edge-start']);
    expect(gpuPrepEventsInWindow(events, 100, 150).map((e) => e.key)).toEqual(['b', 'cover']);
  });

  it('flags a live-program counter that rose by more than the ring still holds', () => {
    const read = (liveProgram, events, extra = {}) => ({ ok: true, liveProgram, events, ...extra });
    const lp = (key, atMs) => ev('live-program', key, atMs);
    expect(
      gpuPrepTruncation([
        read(2, [lp('a', 1), lp('b', 2)]),
        read(3, [lp('b', 2), lp('c', 3)], { dropped: 4 }),
        read(6, [lp('d', 4)], { dropped: 9 }),
      ]),
    ).toEqual({ truncated: true, missedLiveProgramEvents: 2, ringDropped: 9, reads: 3 });
    // every rise is fully seen: not truncated, whatever the ring dropped of other kinds
    expect(
      gpuPrepTruncation([read(0, [], { dropped: 0 }), read(1, [lp('a', 5)], { dropped: 120 })]),
    ).toEqual({ truncated: false, missedLiveProgramEvents: 0, ringDropped: 120, reads: 2 });
    // an unread (not ok) snapshot is skipped, no counter on a read never compares
    expect(
      gpuPrepTruncation([read(0, []), { ok: false }, read(null, [lp('z', 1)]), null]).reads,
    ).toBe(2);
    expect(gpuPrepTruncation(undefined)).toEqual({
      truncated: false,
      missedLiveProgramEvents: 0,
      ringDropped: null,
      reads: 0,
    });
  });

  it('unions the ring snapshots read at different boundaries', () => {
    const u = unionGpuPrepEvents([
      { events: [ev('live-program', 'a', 1), ev('live-program', 'b', 2)] },
      { events: [ev('live-program', 'b', 2), ev('live-program', 'c', 3)] },
      null,
    ]);
    expect(u.map((e) => e.key)).toEqual(['a', 'b', 'c']);
  });
});
