// Which stack of delve modules stands at an instance position. Pure: the renderer builds
// from it, the arrival waits on it, and both must name the SAME modules, or a curtain
// lifts over a room nobody asked for.
//
// Registered in RENDER_PURE_CORES (tests/architecture.test.ts); tested by
// tests/delve_arrival.test.ts.
import {
  DELVE_MODULE_Z_START,
  defaultDelveModules,
  delveAt,
  delveModuleStackEndRelZ,
  delveOrigin,
  delveSlotAt,
} from '../sim/data';
import type { DelveModuleId } from '../sim/delve_layout';

/** The slice of IWorld.delveRun the stack reads. */
export interface DelveStackRun {
  delveId: string;
  slot: number;
  origin: { x: number; z: number };
  modules: readonly string[];
}

export interface DelveStack {
  delveId: string;
  slot: number;
  origin: { x: number; z: number };
  modules: readonly DelveModuleId[];
}

/** The stack of a run that already names its modules, or null. */
export function delveRunStack(run: DelveStackRun | null, delveId: string): DelveStack | null {
  if (!run || run.delveId !== delveId || run.modules.length === 0) return null;
  return {
    delveId,
    slot: run.slot,
    origin: run.origin,
    modules: run.modules as readonly DelveModuleId[],
  };
}

/** The stack the player at (x, z) stands in: the active run's, or the delve's default layout
 *  while no run names one. Null outside every stack. */
export function delveStackAt(run: DelveStackRun | null, x: number, z: number): DelveStack | null {
  const delve = delveAt(x);
  if (!delve) return null;
  const own = run?.delveId === delve.id ? run : null;
  const modules = (
    own && own.modules.length > 0 ? own.modules : defaultDelveModules(delve.id)
  ) as readonly DelveModuleId[];
  const slot = own ? own.slot : delveSlotAt(delve.index, z, modules);
  const origin = own ? own.origin : delveOrigin(delve.index, slot);
  // Slot origins are 500u apart on z; nearest-slot heuristics mis-pick slot 1+
  // once the player advances past module 1 (interiors build at the wrong oz).
  if (Math.abs(x - origin.x) >= 120) return null;
  if (z < origin.z + DELVE_MODULE_Z_START - 30) return null;
  if (z > origin.z + delveModuleStackEndRelZ(modules)) return null;
  return { delveId: delve.id, slot, origin, modules };
}
