// Pure policy for how the client materializes the place the player just entered:
// an unprepared zone, or the far side of an instance or rift door. A WALKED boundary crossing warms up in the background (no
// loading screen, no input freeze: sim collision is procedural math, so
// gameplay on not-yet-rendered ground stays correct while the chunks nearest
// the player stream in first). A TELEPORT (rift exit, dungeon door,
// hearthstone, dev command) can land anywhere, so it keeps the classic
// blocking loading screen rather than dropping the player into a void.

import { ARRIVAL_NEIGHBOR_STREAM_RADIUS } from '../render/zone_streaming';
import { LOAD_SETTLE_RADIUS_YD } from './load_settle_core';
import type { RevealPath } from './post_reveal_hitch_core';

/** Largest per-frame displacement (yards) still attributable to movement.
 *  Sim locomotion tops out around 14 yd/s (~0.7 yd per 20 Hz tick, a handful
 *  of yards even on a long stalled frame); anything bigger is a teleport. */
export const TELEPORT_DISPLACEMENT_YD = 30;

/** How far around the landing point a blocking arrival streams behind its screen. A rift
 *  exit streams widest: the instance band sits outside the overworld, so the whole ring
 *  around the exit may have been evicted. Coming back OUT of an instance onto ground already
 *  drawn (`seenGround`) waits only on what the settle verdict judges: farther zones stream on
 *  after the reveal. Every other landing is a teleport, an instance exit included when it
 *  lands elsewhere (a hearthstone, a spirit release, a login inside): skipping the far-ground
 *  wait there put the opening rings in view (docs/load-screen-settle/progress.md, Phase 7).
 *  A neighbour that fails to load ends a teleport in the fatal overlay; an instance edge
 *  runs this chain on ground that is often ready already, so there it is not fatal. */
export const RIFT_EXIT_STREAM_RADIUS = 240;
export function arrivalReach(edge: {
  riftExit: boolean;
  instanceEdge: boolean;
  seenGround: boolean;
  path: RevealPath;
}): {
  neighborRadiusYd: number;
  nearGroundOnly: boolean;
  neighborsOptional: boolean;
  path: RevealPath;
} {
  const nearGroundOnly = edge.seenGround && !edge.riftExit;
  let neighborRadiusYd = ARRIVAL_NEIGHBOR_STREAM_RADIUS;
  if (edge.riftExit) neighborRadiusYd = RIFT_EXIT_STREAM_RADIUS;
  else if (nearGroundOnly) neighborRadiusYd = LOAD_SETTLE_RADIUS_YD;
  return {
    neighborRadiusYd,
    nearGroundOnly,
    neighborsOptional: edge.instanceEdge,
    path: edge.path,
  };
}

export type ZoneWarmupMode = 'background' | 'blocking';

/** Classify an unprepared-zone entry by how far the player moved this frame. */
export function zoneWarmupMode(displacementYd: number): ZoneWarmupMode {
  return displacementYd > TELEPORT_DISPLACEMENT_YD ? 'blocking' : 'background';
}
