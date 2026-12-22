// A delve as an arrival (src/render/delve_arrival.ts, delve_stack_core.ts): which stack the
// player stands in, when it counts as ready, and what an arrival waits for.
import type * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELVE_PREPARE_MAX_MS, DELVE_RUN_WAIT_MS, DelveArrival } from '../src/render/delve_arrival';
import { DelveInteriorTracker } from '../src/render/delve_interior_tracker';
import { type DelveStackRun, delveRunStack, delveStackAt } from '../src/render/delve_stack_core';
import type { DungeonInteriors } from '../src/render/dungeon';
import { DELVE_MODULE_Z_START, DELVES, defaultDelveModules, delveOrigin } from '../src/sim/data';

const build = vi.hoisted(() => vi.fn());
vi.mock('../src/render/delve_interiors', () => ({ buildDelveModule: build }));
vi.mock('../src/render/interior_kit', () => ({
  ensureDelveInteriorKit: vi.fn(async () => undefined),
}));

const LITANY = DELVES.drowned_litany;
const origin = delveOrigin(LITANY.index, 1);
const run: DelveStackRun = {
  delveId: LITANY.id,
  slot: 1,
  origin,
  modules: ['litany_sluice', 'litany_ring', 'litany_apse'],
};
const at = { x: origin.x, z: origin.z + 10 };
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

interface Pending {
  moduleId: string;
  resolve: () => void;
  reject: () => void;
}

function harness(current: DelveStackRun | null = run) {
  const builds: Pending[] = [];
  build.mockImplementation(
    (_d: unknown, moduleId: string) =>
      new Promise<THREE.Group>((resolve, reject) => {
        builds.push({
          moduleId,
          resolve: () => resolve({ name: moduleId } as THREE.Group),
          reject: () => reject(new Error('no file')),
        });
      }),
  );
  const state = { run: current, now: 0, x: at.x };
  const loadAssets = vi.fn(async () => undefined);
  const loadBodies = vi.fn(async () => undefined);
  const sleeps: (() => void)[] = [];
  const arrival = new DelveArrival({
    tracker: new DelveInteriorTracker(
      () => ({}) as DungeonInteriors,
      () => undefined,
      new Set(),
      () => state.now,
    ),
    run: () => state.run,
    playerX: () => state.x,
    loadAssets,
    loadBodies,
    now: () => state.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        sleeps.push(() => {
          state.now += ms;
          resolve();
        });
      }),
  });
  return { arrival, builds, state, loadAssets, loadBodies, sleeps };
}

describe('delve stack', () => {
  it("names the active run's modules, slot and origin", () => {
    expect(delveStackAt(run, at.x, at.z)).toEqual({
      delveId: LITANY.id,
      slot: 1,
      origin,
      modules: run.modules,
    });
  });

  it('falls back to the default layout of the slot under the player with no run', () => {
    const stack = delveStackAt(null, at.x, at.z);
    expect(stack?.slot).toBe(1);
    expect(stack?.modules).toEqual(defaultDelveModules(LITANY.id));
  });

  it("ignores another delve's run", () => {
    const other = { ...run, delveId: 'collapsed_reliquary' };
    expect(delveRunStack(other, LITANY.id)).toBeNull();
    expect(delveStackAt(other, at.x, at.z)?.modules).toEqual(defaultDelveModules(LITANY.id));
  });

  it('is null outside the band, beside the stack and past its end', () => {
    expect(delveStackAt(run, 0, 0)).toBeNull();
    expect(delveStackAt(run, origin.x + 121, at.z)).toBeNull();
    expect(delveStackAt(run, at.x, origin.z + 5000)).toBeNull();
    expect(delveStackAt(run, at.x, origin.z + DELVE_MODULE_Z_START - 31)).toBeNull();
  });
});

describe('DelveArrival', () => {
  beforeEach(() => {
    build.mockReset();
  });

  it('is not ready before anything is scheduled, and owes every module', () => {
    const h = harness();
    expect(h.arrival.isReadyAt(at.x, at.z)).toBe(false);
    expect(h.arrival.owedAt(at.x, at.z)).toBe(3);
    expect(h.arrival.isReadyAt(0, 0)).toBe(true);
    expect(h.arrival.owedAt(0, 0)).toBe(0);
  });

  it('prepares until the LAST module stands, reporting progress', async () => {
    const h = harness();
    const progress: string[] = [];
    let done = false;
    const task = h.arrival
      .prepare(at.x, at.z, (n, total) => progress.push(`${n}/${total}`))
      .then(() => {
        done = true;
      });
    await flush();
    expect(h.builds.map((b) => b.moduleId)).toEqual(run.modules);
    expect(h.loadAssets).toHaveBeenCalledWith(LITANY.id);
    expect(h.loadBodies).toHaveBeenCalledWith(LITANY.id);
    h.builds[0].resolve();
    h.builds[1].resolve();
    await flush();
    expect(done).toBe(false);
    expect(h.arrival.isReadyAt(at.x, at.z)).toBe(false);
    expect(h.arrival.owedAt(at.x, at.z)).toBe(1);
    h.builds[2].resolve();
    await task;
    expect(h.arrival.isReadyAt(at.x, at.z)).toBe(true);
    expect(progress).toEqual(['0/4', '1/4', '2/4', '3/4', '4/4', '1/1']);
  });

  it('waits for the bodies too', async () => {
    const h = harness();
    let land = (): void => undefined;
    h.loadBodies.mockImplementation(
      () =>
        new Promise((resolve) => {
          land = () => resolve(undefined);
        }),
    );
    let done = false;
    const task = h.arrival.prepare(at.x, at.z).then(() => {
      done = true;
    });
    await flush();
    for (const b of h.builds) b.resolve();
    await flush();
    expect(done).toBe(false);
    land();
    await task;
  });

  it('waits for the run record and never builds the default layout meanwhile', async () => {
    const h = harness(null);
    const task = h.arrival.prepare(at.x, at.z);
    await flush();
    h.arrival.ensureNear(at.x, at.z);
    expect(h.builds).toHaveLength(0);
    h.state.run = run;
    h.sleeps.shift()?.();
    await flush();
    expect(h.builds.map((b) => b.moduleId)).toEqual(run.modules);
    for (const b of h.builds) b.resolve();
    await task;
  });

  it('gives up on a run that never starts and builds what the frame loop would', async () => {
    expect(DELVE_RUN_WAIT_MS).toBe(3000);
    const h = harness(null);
    const task = h.arrival.prepare(at.x, at.z);
    await flush();
    while (h.builds.length === 0) {
      h.sleeps.shift()?.();
      await flush();
    }
    expect(h.state.now).toBe(DELVE_RUN_WAIT_MS);
    expect(h.builds.map((b) => b.moduleId)).toEqual(defaultDelveModules(LITANY.id));
    for (const b of h.builds) b.resolve();
    await task;
  });

  it('survives a failed module and failed files: resolves, and still owes the room', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = harness();
    h.loadAssets.mockRejectedValue(new Error('offline'));
    const task = h.arrival.prepare(at.x, at.z);
    await flush();
    h.builds[0].resolve();
    h.builds[1].reject();
    h.builds[2].resolve();
    await task;
    expect(h.arrival.owedAt(at.x, at.z)).toBe(1);
    // The frame loop waits out the cooldown; an arrival asks again at once.
    h.arrival.ensureNear(at.x, at.z);
    expect(h.builds).toHaveLength(3);
    h.state.now += 15_000;
    h.arrival.ensureNear(at.x, at.z);
    expect(h.builds.map((b) => b.moduleId)).toEqual([...run.modules, 'litany_ring']);
    h.builds[3].reject();
    await flush();
    const again = h.arrival.prepare(at.x, at.z);
    await flush();
    expect(h.builds).toHaveLength(5);
    h.builds[4].resolve();
    await again;
    expect(h.arrival.isReadyAt(at.x, at.z)).toBe(true);
    warn.mockRestore();
  });

  it("does not count a previous run's room in the same position as ready", async () => {
    const h = harness();
    const first = h.arrival.prepare(at.x, at.z);
    await flush();
    for (const b of h.builds) b.resolve();
    await first;
    h.state.run = { ...run, modules: ['litany_sluice', 'litany_ring', 'litany_ledger'] };
    expect(h.arrival.isReadyAt(at.x, at.z)).toBe(false);
    expect(h.arrival.owedAt(at.x, at.z)).toBe(1);
  });

  it("does not hold another run's room back for a failure at the same position", async () => {
    const h = harness();
    const first = h.arrival.prepare(at.x, at.z);
    await flush();
    h.builds[0].resolve();
    h.builds[1].reject();
    h.builds[2].resolve();
    await first;
    h.state.run = { ...run, modules: ['litany_sluice', 'litany_ledger', 'litany_apse'] };
    h.arrival.ensureNear(at.x, at.z);
    expect(h.builds.map((b) => b.moduleId)).toContain('litany_ledger');
  });

  it('stops waiting on a stalled file at its limit, and never moves the bar after it', async () => {
    expect(DELVE_PREPARE_MAX_MS).toBe(10_000);
    const h = harness();
    h.loadBodies.mockImplementation(() => new Promise(() => undefined));
    const progress: string[] = [];
    const task = h.arrival.prepare(at.x, at.z, (n, total) => progress.push(`${n}/${total}`));
    await flush();
    h.builds[0].resolve();
    await flush();
    h.sleeps.shift()?.();
    await task;
    expect(h.state.now).toBe(DELVE_PREPARE_MAX_MS);
    const painted = [...progress];
    expect(painted.at(-1)).toBe('1/1');
    // The rooms still count for the settle verdict, and land without repainting.
    expect(h.arrival.owedAt(at.x, at.z)).toBe(2);
    h.builds[1].resolve();
    h.builds[2].resolve();
    await flush();
    expect(progress).toEqual(painted);
    expect(h.arrival.owedAt(at.x, at.z)).toBe(0);
  });

  it('stops when the player is moved out before the run starts, and builds nothing', async () => {
    const h = harness(null);
    const task = h.arrival.prepare(at.x, at.z);
    await flush();
    h.state.x = 0;
    h.sleeps.shift()?.();
    await task;
    expect(h.state.now).toBeLessThan(DELVE_RUN_WAIT_MS);
    expect(h.builds).toHaveLength(0);
  });

  it('still owes the rooms in flight to a player who walked out on them', async () => {
    const h = harness();
    const task = h.arrival.prepare(at.x, at.z);
    await flush();
    h.state.x = 0;
    h.state.run = null;
    expect(h.arrival.owedAt(0, 0)).toBe(3);
    for (const b of h.builds) b.resolve();
    await task;
    expect(h.arrival.owedAt(0, 0)).toBe(0);
  });

  it("an open board loads the delve's files and bodies", () => {
    const h = harness();
    h.arrival.preload(LITANY.id);
    expect(h.loadAssets).toHaveBeenCalledWith(LITANY.id);
    expect(h.loadBodies).toHaveBeenCalledWith(LITANY.id);
    expect(h.builds).toHaveLength(0);
  });

  it('prebuilds the rooms of a started run, and nothing for a run with no rooms yet', () => {
    const empty = harness({ ...run, modules: [] });
    empty.arrival.prebuild(LITANY.id);
    expect(empty.builds).toHaveLength(0);
    const h = harness();
    h.arrival.prebuild(LITANY.id);
    expect(h.builds.map((b) => b.moduleId)).toEqual(run.modules);
  });

  it('resolves at once outside every delve', async () => {
    const h = harness();
    const progress = vi.fn();
    await h.arrival.prepare(0, 0, progress);
    expect(progress).toHaveBeenLastCalledWith(1, 1);
    expect(h.builds).toHaveLength(0);
  });
});
