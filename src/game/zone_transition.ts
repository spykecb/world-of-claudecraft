// Pure policy for how the client materializes a zone the player just entered
// unprepared. A WALKED boundary crossing warms up in the background (no
// loading screen, no input freeze: sim collision is procedural math, so
// gameplay on not-yet-rendered ground stays correct while the chunks nearest
// the player stream in first). A TELEPORT (rift exit, dungeon door,
// hearthstone, dev command) can land anywhere, so it keeps the classic
// blocking loading screen rather than dropping the player into a void.

import { ARRIVAL_NEIGHBOR_STREAM_RADIUS } from '../render/zone_streaming';
import { LOAD_SETTLE_RADIUS_YD } from './load_settle_core';

/** Largest per-frame displacement (yards) still attributable to movement.
 *  Sim locomotion tops out around 14 yd/s (~0.7 yd per 20 Hz tick, a handful
 *  of yards even on a long stalled frame); anything bigger is a teleport. */
export const TELEPORT_DISPLACEMENT_YD = 30;

/** How far around the landing point a blocking arrival streams behind its screen. A rift
 *  exit streams widest: the instance band sits outside the overworld, so the whole ring
 *  around the exit may have been evicted. A dungeon or delve door waits only on what the
 *  settle verdict judges: farther zones stream on after the reveal (the user's call, no
 *  curtain is held for them). */
export const RIFT_EXIT_STREAM_RADIUS = 240;
export function arrivalReach(edge: { riftExit: boolean; instanceEdge: boolean }): {
  neighborRadiusYd: number;
  nearGroundOnly: boolean;
} {
  if (edge.riftExit) return { neighborRadiusYd: RIFT_EXIT_STREAM_RADIUS, nearGroundOnly: false };
  return edge.instanceEdge
    ? { neighborRadiusYd: LOAD_SETTLE_RADIUS_YD, nearGroundOnly: true }
    : { neighborRadiusYd: ARRIVAL_NEIGHBOR_STREAM_RADIUS, nearGroundOnly: false };
}

export type ZoneWarmupMode = 'background' | 'blocking';

/** Classify an unprepared-zone entry by how far the player moved this frame. */
export function zoneWarmupMode(displacementYd: number): ZoneWarmupMode {
  return displacementYd > TELEPORT_DISPLACEMENT_YD ? 'blocking' : 'background';
}
