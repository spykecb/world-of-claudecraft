import { describe, expect, it, vi } from 'vitest';
import { StaticInteriorTracker } from '../src/render/static_interior_tracker';
import { DUNGEON_LIST, instanceOrigin } from '../src/sim/data';

describe('static interior loading', () => {
  it('retries a failed dungeon load after cooldown without duplicating pending or built rooms', async () => {
    let now = 0;
    const built = new Set<string>();
    const error = new Error('Temporary asset failure');
    const build = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({});
    const failed = vi.fn();
    const tracker = new StaticInteriorTracker(built, build, () => now, failed);
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(error));
    expect(build).toHaveBeenCalledTimes(1);
    expect(built.has('crypt:0')).toBe(false);
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    expect(build).toHaveBeenCalledTimes(1);
    now = 14999;
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    await Promise.resolve();
    expect(build).toHaveBeenCalledTimes(1);
    now = 15000;
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    tracker.schedule('crypt:0', 'crypt', 100300, -1250);
    expect(build).toHaveBeenCalledTimes(2);
    expect(built.has('crypt:0')).toBe(true);
  });

  it('inFlightCount rises on schedule and falls on a resolved and on a rejected build', async () => {
    const built = new Set<string>();
    const resolvers: Array<{ ok: () => void; fail: (e: Error) => void }> = [];
    const build = vi.fn(
      () =>
        new Promise<void>((ok, fail) => {
          resolvers.push({ ok, fail });
        }),
    );
    const failed = vi.fn();
    const tracker = new StaticInteriorTracker(built, build, () => 0, failed);
    expect(tracker.inFlightCount()).toBe(0);

    tracker.schedule('crypt:0', 'crypt', 1, 2);
    tracker.schedule('arena:0', 'arena', 3, 4);
    // A duplicate schedule shares the in-flight build rather than counting twice.
    tracker.schedule('crypt:0', 'crypt', 1, 2);
    expect(tracker.inFlightCount()).toBe(2);

    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[0]?.ok();
    await vi.waitFor(() => expect(tracker.inFlightCount()).toBe(1));

    resolvers[1]?.fail(new Error('asset failure'));
    await vi.waitFor(() => expect(tracker.inFlightCount()).toBe(0));
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('holds dungeon readiness until prepareDungeon settles and shares in-flight builds with schedule', async () => {
    const built = new Set<string>();
    let resolveBuild!: () => void;
    const build = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveBuild = resolve;
        }),
    );
    const tracker = new StaticInteriorTracker(
      built,
      build,
      () => 0,
      () => {},
    );
    const dungeon = { id: 'hollow_crypt', index: 0, interior: 'hollow_crypt' };
    const progress: Array<[number, number]> = [];

    expect(tracker.isDungeonSettled(dungeon, -1250)).toBe(false);
    const prepare = tracker.prepareDungeon(dungeon, -1250, (done, total) =>
      progress.push([done, total]),
    );
    tracker.schedule('hollow_crypt:0', 'hollow_crypt', 100300, -1250);
    await Promise.resolve();
    expect(build).toHaveBeenCalledTimes(1);
    expect(tracker.isDungeonSettled(dungeon, -1250)).toBe(false);

    resolveBuild();
    await prepare;
    expect(tracker.isDungeonSettled(dungeon, -1250)).toBe(true);
    expect(progress).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it("owes the player's own dungeon before anything schedules it, and nothing once it stands", async () => {
    const tracker = new StaticInteriorTracker(
      new Set(),
      async () => ({}),
      () => 0,
      vi.fn(),
    );
    const dungeon = DUNGEON_LIST[0];
    const at = instanceOrigin(dungeon.index, 0);
    expect(tracker.inFlightCount()).toBe(0);
    expect(tracker.owedAt(at.x, at.z)).toBe(1);
    expect(tracker.owedAt(0, 0)).toBe(0);
    // A build in flight counts wherever the player stands (an arena has no dungeon of its own).
    const building = tracker.prepareDungeon(dungeon, at.z);
    expect(tracker.owedAt(0, 0)).toBe(1);
    await building;
    expect(tracker.owedAt(0, 0)).toBe(0);
    expect(tracker.owedAt(at.x, at.z)).toBe(0);
  });
});
