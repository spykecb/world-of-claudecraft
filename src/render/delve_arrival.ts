// A delve as an ARRIVAL: builds the run's module stack around the player, and answers
// whether it stands (built, attached and linked). The delve band belongs to no overworld
// zone and to no static dungeon, so arrival readiness used to read "ready" there, no
// loading screen went up, and the player walked into rooms still being built.
//
// A failed module build is not fatal: the arrival stops waiting on it, the frame loop
// retries it as before, and the settle verdict counts it as missing until the curtain's
// cap. A delve with one room late is playable; a fatal overlay is not.
import { delveAt } from '../sim/data';
import type { DelveInteriorTracker } from './delve_interior_tracker';
import {
  type DelveStack,
  type DelveStackRun,
  delveRunStack,
  delveStackAt,
} from './delve_stack_core';

/** The longest an arrival waits for the run record. The server sends it in the same self
 *  record as the position, so this only covers a run that never starts. */
export const DELVE_RUN_WAIT_MS = 3000;
const DELVE_RUN_POLL_MS = 50;
/** The longest an arrival waits here for files and rooms. A download has no timeout of its own
 *  and a stalled one would hold the screen over a live character for good; past this the settle
 *  verdict takes over (`owedAt` still counts the room) and its cap ends the wait. */
export const DELVE_PREPARE_MAX_MS = 10_000;

export interface DelveArrivalDeps {
  tracker: Pick<DelveInteriorTracker, 'buildAll' | 'pendingCount' | 'missingCount' | 'whenIdle'>;
  /** IWorld.delveRun, read live. */
  run: () => DelveStackRun | null;
  /** The player's x now: an arrival stops when they are moved out of the delve. */
  playerX: () => number;
  /** Load the files the delve's modules build from. */
  loadAssets: (delveId: string) => Promise<unknown>;
  /** Load the bodies its mobs draw. */
  loadBodies: (delveId: string) => Promise<unknown>;
  /** Injected by tests; default to the wall clock and setTimeout. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const wallSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export class DelveArrival {
  /** An arrival is waiting for its run record: the default layout must not build meanwhile. */
  private awaitingRun = false;

  constructor(private readonly deps: DelveArrivalDeps) {}

  /** Prebuild the whole stack when a run starts (offline and online). */
  prebuild(delveId: string): void {
    const stack = delveRunStack(this.deps.run(), delveId);
    if (stack) this.build(stack);
  }

  /** The frame loop's arm: keep the stack around the player built. */
  ensureNear(x: number, z: number): void {
    if (this.awaitingRun) return;
    const stack = delveStackAt(this.deps.run(), x, z);
    if (stack) this.build(stack);
  }

  /** Every module of the stack at (x, z) is built and linked. True outside every stack. */
  isReadyAt(x: number, z: number): boolean {
    return this.missingAt(x, z) === 0;
  }

  /** Module builds still owed to the player at (x, z), scheduled or not (world settle). Builds
   *  in flight count wherever the player is: one they walked out on still lands in a frame. */
  owedAt(x: number, z: number): number {
    return Math.max(this.deps.tracker.pendingCount(), this.missingAt(x, z));
  }

  /** Start loading a delve's files early (its board is open). Never throws. */
  preload(delveId: string): void {
    void this.load(delveId);
  }

  /** Build the stack at (x, z) and wait until every module stands or has failed, the player has
   *  left the delve, or DELVE_PREPARE_MAX_MS. Never rejects. */
  async prepare(
    x: number,
    z: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    const delve = delveAt(x);
    if (delve) {
      const loaded = this.load(delve.id);
      await this.waitForRun(delve.id);
      const inside = delveAt(this.deps.playerX()) === delve;
      const stack = inside ? delveStackAt(this.deps.run(), x, z) : null;
      const waits: Promise<unknown>[] = inside ? [loaded] : [];
      if (stack) {
        // An arrival always tries again, like a static dungeon's, whatever failed before.
        this.build(stack, true);
        for (let index = 0; index < stack.modules.length; index++) {
          waits.push(this.deps.tracker.whenIdle(stack.delveId, stack.slot, index));
        }
      }
      let done = 0;
      let open = true;
      onProgress?.(0, Math.max(1, waits.length));
      const sleep = this.deps.sleep ?? wallSleep;
      await Promise.race([
        Promise.all(
          waits.map((wait) =>
            wait.then(() => {
              if (open) onProgress?.(++done, waits.length);
            }),
          ),
        ),
        sleep(DELVE_PREPARE_MAX_MS),
      ]);
      // A room that lands after the limit must not move the bar of the stage that follows.
      open = false;
    }
    onProgress?.(1, 1);
  }

  private missingAt(x: number, z: number): number {
    const stack = delveStackAt(this.deps.run(), x, z);
    return stack
      ? this.deps.tracker.missingCount(stack.delveId, stack.slot, stack.origin, stack.modules)
      : 0;
  }

  private build(stack: DelveStack, retryNow = false): void {
    this.deps.tracker.buildAll(stack.delveId, stack.slot, stack.origin, stack.modules, retryNow);
  }

  private async load(delveId: string): Promise<void> {
    const tasks = [this.deps.loadAssets, this.deps.loadBodies].map(async (task) => task(delveId));
    for (const result of await Promise.allSettled(tasks)) {
      if (result.status === 'rejected') console.warn('Delve preload failed', result.reason);
    }
  }

  private async waitForRun(delveId: string): Promise<void> {
    const now = this.deps.now ?? (() => performance.now());
    const sleep = this.deps.sleep ?? wallSleep;
    const inside = (): boolean => delveAt(this.deps.playerX())?.id === delveId;
    const deadline = now() + DELVE_RUN_WAIT_MS;
    this.awaitingRun = true;
    try {
      while (!delveRunStack(this.deps.run(), delveId) && inside() && now() < deadline) {
        await sleep(DELVE_RUN_POLL_MS);
      }
    } finally {
      this.awaitingRun = false;
    }
  }
}
