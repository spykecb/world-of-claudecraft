// Schedules delve module interior builds and retires stale geometry. Extracted
// out of renderer.ts (the monolith ratchet) rather than grown there.
import type * as THREE from 'three';
import { delveModuleZOffset } from '../sim/data';
import type { DelveModuleId } from '../sim/delve_layout';
import { BuildRetryGate } from './build_retry_gate';
import { type DelveInteriorPlacement, delveInteriorBuildAction } from './delve_interior_cache_core';
import { buildDelveModule } from './delve_interiors';
import type { DungeonInteriors } from './dungeon';
import { ensureDelveInteriorKit } from './interior_kit';

const positionKey = (delveId: string, slot: number, index: number): string =>
  `delve:${delveId}:${slot}:${index}`;

/**
 * Delve interiors are keyed by z-stacked POSITION (delveId:slot:moduleIndex),
 * not moduleId: pickDelveModules randomizes which module occupies which
 * position every run, so the same slot's position can host a different room
 * shape next run. Tracking per position lets a later run detect that mismatch
 * and retire the stale geometry instead of leaving it standing (walls in the
 * wrong place while this run's mobs/puzzle/boss spawn against the true,
 * current module).
 */
export class DelveInteriorTracker {
  private pending = new Set<string>();
  private placementAt = new Map<string, DelveInteriorPlacement>();
  private groups = new Map<string, THREE.Group>();
  private tasks = new Map<string, Promise<void>>();
  /** A room that failed waits here before the frame loop tries it again (keyed by room, so
   *  another run's room at the same position is not held back). */
  private readonly retry = new BuildRetryGate(15000);

  constructor(
    private readonly dungeons: () => DungeonInteriors,
    private readonly retire: (group: THREE.Group) => void,
    // Shared with the renderer's other interior kinds (dungeon/arena/rift),
    // so a build here also marks the shared "has this key been built" cache.
    private readonly built: Set<string>,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Module builds scheduled and not yet resolved or rejected (O(1)). */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Resolves once no build is in flight at this position (built or failed). Never rejects. */
  whenIdle(delveId: string, slot: number, index: number): Promise<void> {
    return this.tasks.get(positionKey(delveId, slot, index)) ?? Promise.resolve();
  }

  /** Modules of the stack that do not stand yet: absent, building, or another run's room. */
  missingCount(
    delveId: string,
    slot: number,
    origin: { x: number; z: number },
    modules: readonly DelveModuleId[],
  ): number {
    let missing = 0;
    for (let mi = 0; mi < modules.length; mi++) {
      const key = positionKey(delveId, slot, mi);
      const placement = {
        moduleId: modules[mi],
        ox: origin.x,
        oz: origin.z + delveModuleZOffset(modules, mi),
      };
      const standing = this.placementAt.get(key);
      if (!standing || this.pending.has(key)) missing++;
      else if (delveInteriorBuildAction(standing, placement, false) !== 'skip') missing++;
    }
    return missing;
  }

  private schedule(
    key: string,
    moduleId: DelveModuleId,
    ox: number,
    oz: number,
    retryNow: boolean,
  ): void {
    const placement: DelveInteriorPlacement = { moduleId, ox, oz };
    const action = delveInteriorBuildAction(
      this.placementAt.get(key),
      placement,
      this.pending.has(key),
    );
    if (action === 'skip') return;
    const retryKey = `${key}:${moduleId}`;
    if (!retryNow && !this.retry.shouldAttempt(retryKey, this.now())) return;
    if (action === 'rebuild') {
      const stale = this.groups.get(key);
      if (stale) this.retire(stale);
      this.placementAt.delete(key);
      this.groups.delete(key);
      this.built.delete(key);
    }
    this.pending.add(key);
    const task = buildDelveModule(this.dungeons(), moduleId, ox, oz)
      .then((group) => {
        this.placementAt.set(key, placement);
        this.groups.set(key, group);
        this.built.add(key);
        this.pending.delete(key);
      })
      .catch((err) => {
        this.pending.delete(key);
        this.retry.markFailed(retryKey, this.now());
        if (import.meta.env?.DEV) {
          console.warn('Failed to build delve interior:', moduleId, 'at', ox, oz, err);
        }
      })
      .finally(() => {
        if (this.tasks.get(key) === task) this.tasks.delete(key);
      });
    this.tasks.set(key, task);
  }

  /** Build every module in a delve run at its stacked z offset (parallel async). A room that
   *  failed waits out its cooldown unless `retryNow` (an arrival) asks for it at once. */
  buildAll(
    delveId: string,
    slot: number,
    origin: { x: number; z: number },
    modules: readonly DelveModuleId[],
    retryNow = false,
  ): void {
    void ensureDelveInteriorKit().catch(() => undefined);
    for (let mi = 0; mi < modules.length; mi++) {
      const moduleId = modules[mi];
      const key = positionKey(delveId, slot, mi);
      const zOff = delveModuleZOffset(modules, mi);
      this.schedule(key, moduleId, origin.x, origin.z + zOff, retryNow);
    }
  }
}
