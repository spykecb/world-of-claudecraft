// Pure spatial policy for renderer zone streaming: WHICH zones to materialize,
// and in what order. zonesWithinStreamingHorizon feeds the renderer's
// background prepare queue, so a zone becomes resident before its rectangle can
// enter the relaxed fog horizon.
//
// The safety net for when streaming loses that race (a teleport, a sprint that
// outruns the build) is no longer here. It used to be fogFarForPreparedZones,
// which contracted the fog ahead of the nearest unprepared zone RECTANGLE and
// so waited on 36 to 54 chunks plus an HDRI to clear a wall that one or two
// chunk rows would have lifted. It now lives in chunk_residency_core.ts and
// keys off the nearest unbuilt CHUNK. The fog envelope constants stay here
// because the biome presets are written against them.

import { STRIP_MAX_X, STRIP_MIN_X } from '../sim/data';
import type { ZoneDef } from '../sim/types';
import { streamableZones } from './island_isolation_core';

// The outdoor visibility envelope: no biome fog preset may exceed this, and
// terrain/prop/foliage culling all key off the live fog far, so this is the
// hard ceiling on how much world one camera can request.
export const MAX_OUTDOOR_FOG_FAR = 850;
export const MIN_OUTDOOR_FOG_FAR = 45;
export const ZONE_STREAM_RECHECK_DISTANCE = 24;
// How much of the landing NEIGHBOURHOOD a blocking teleport (a realm portal, a
// hearthstone, a dungeon door) materializes before the loading screen lifts.
// Preparing the destination rectangle alone is not enough near a border: the
// fog clamp pins outdoor visibility at MIN_OUTDOOR_FOG_FAR while unbuilt ground
// sits within a few dozen yards, and the background lane that would clear it is
// idle-paced, so the player stares at a 45-yard wall for as long as building the
// neighbouring ground takes. Deliberately
// well under the rift-exit radius: zone rectangles are 360 yd across, so this
// reaches the one or two borders a landing point is actually standing next to
// rather than a whole ring of realms.
export const ARRIVAL_NEIGHBOR_STREAM_RADIUS = 160;
// GPU texture uploads are synchronous in WebGL. The loading-screen prewarm
// covers only this immediate radius: enough for the first normal travel
// transition without fetching the world's long tail of realm sky HDRIs.
export const INITIAL_SKY_PREWARM_RADIUS = 240;
// Camera-direction urgency, in world units, subtracted from a zone's rectangle
// distance when it sits in the camera's projected forward direction (added
// when behind). Pure nearest-first ordering let a marginally nearer sideways
// zone (Farshore, 178 yd east of spawn) occupy the sequential prepare lane
// for tens of seconds while the player walked into the next-nearest zone
// (Mirefen, 182 yd north) unprepared - the walked-crossing blocking warmup.
export const STREAM_FORWARD_BIAS = 64;

interface Candidate {
  zone: ZoneDef;
  distanceSq: number;
  alignment: number;
  /** Rectangle distance biased by the camera direction: lower prepares first. */
  urgency: number;
  order: number;
}

/** Where the visible-zone lane last rechecked its queue (NaN until the first). */
export interface ZoneStreamRecheck {
  x: number;
  z: number;
  far: number;
}

export function createZoneStreamRecheck(): ZoneStreamRecheck {
  return { x: Number.NaN, z: Number.NaN, far: Number.NaN };
}

/**
 * The visible-zone lane's frame-loop cadence: a recheck is due once the camera
 * has travelled ZONE_STREAM_RECHECK_DISTANCE from the last claimed position or
 * the horizon moved by a yard (always on the first call, and after a caller
 * resets `x` to NaN to force one). A due recheck is claimed: its position is
 * recorded and true is returned.
 */
export function claimZoneStreamRecheck(
  check: ZoneStreamRecheck,
  cameraX: number,
  cameraZ: number,
  horizon: number,
): boolean {
  const moved = Math.hypot(cameraX - check.x, cameraZ - check.z);
  if (
    Number.isFinite(check.x) &&
    moved < ZONE_STREAM_RECHECK_DISTANCE &&
    Math.abs(horizon - check.far) < 1
  ) {
    return false;
  }
  check.x = cameraX;
  check.z = cameraZ;
  check.far = horizon;
  return true;
}

/** Squared XZ distance from a point to a zone's exact rectangle. */
export function distanceSqToZone(
  zone: Pick<ZoneDef, 'zMin' | 'zMax' | 'xMin' | 'xMax'>,
  x: number,
  z: number,
): number {
  const minX = zone.xMin ?? STRIP_MIN_X;
  const maxX = zone.xMax ?? STRIP_MAX_X;
  const dx = x < minX ? minX - x : x > maxX ? x - maxX : 0;
  const dz = z < zone.zMin ? zone.zMin - z : z > zone.zMax ? z - zone.zMax : 0;
  return dx * dx + dz * dz;
}

/**
 * Zones whose rectangles intersect a radial camera horizon, most urgent first.
 * Urgency is the rectangle distance biased by STREAM_FORWARD_BIAS along the
 * camera's projected forward direction, so the zone the player is heading
 * into reaches the sequential prepare lane before a marginally nearer zone
 * off to the side. Remaining ties break toward the forward direction, then
 * world declaration order, so the terrain currently on screen wins.
 */
export function zonesWithinStreamingHorizon(
  zones: readonly ZoneDef[],
  cameraX: number,
  cameraZ: number,
  horizon: number,
  forwardX = 0,
  forwardZ = 0,
): ZoneDef[] {
  // The Proving Shore streams alone. A tutorial arrival sits 101 yd from
  // Eastbrook Vale's rectangle, well inside every radius this function is
  // called with, so without this the island's first load pays for the vale
  // as well (island_isolation_core.ts). Presentation scope only.
  const scoped = streamableZones(zones, cameraX, cameraZ);
  const radius = Math.max(0, horizon);
  const radiusSq = radius * radius;
  const forwardLength = Math.hypot(forwardX, forwardZ);
  const fx = forwardLength > 0 ? forwardX / forwardLength : 0;
  const fz = forwardLength > 0 ? forwardZ / forwardLength : 0;
  const candidates: Candidate[] = [];

  for (let order = 0; order < scoped.length; order++) {
    const zone = scoped[order];
    const distanceSq = distanceSqToZone(zone, cameraX, cameraZ);
    if (distanceSq > radiusSq) continue;
    const minX = zone.xMin ?? STRIP_MIN_X;
    const maxX = zone.xMax ?? STRIP_MAX_X;
    const nearestX = Math.max(minX, Math.min(maxX, cameraX));
    const nearestZ = Math.max(zone.zMin, Math.min(zone.zMax, cameraZ));
    const dx = nearestX - cameraX;
    const dz = nearestZ - cameraZ;
    const distance = Math.sqrt(distanceSq);
    const alignment = distance > 0 ? (dx * fx + dz * fz) / distance : 1;
    candidates.push({
      zone,
      distanceSq,
      alignment,
      urgency: distance - alignment * STREAM_FORWARD_BIAS,
      order,
    });
  }

  candidates.sort(
    (a, b) =>
      a.urgency - b.urgency ||
      a.distanceSq - b.distanceSq ||
      b.alignment - a.alignment ||
      a.order - b.order,
  );
  return candidates.map((candidate) => candidate.zone);
}

/**
 * The point of `zone`'s rectangle nearest (x, z), inset one yard inside every
 * edge. This is the likely entry point of an approaching camera, used as a
 * zone prepare's build-priority anchor. The inset is load-bearing: zone
 * rectangles are exclusive on their max edges (zoneAt resolves the exact
 * boundary to the neighbour), so an un-inset nearest point can resolve to the
 * WRONG zone, no-op the prepare, and silently starve the streaming queue
 * entry it was consumed by.
 */
export function zoneEntryPoint(zone: ZoneDef, x: number, z: number): { x: number; z: number } {
  const minX = zone.xMin ?? STRIP_MIN_X;
  const maxX = zone.xMax ?? STRIP_MAX_X;
  return {
    x: Math.max(minX + 1, Math.min(maxX - 1, x)),
    z: Math.max(zone.zMin + 1, Math.min(zone.zMax - 1, z)),
  };
}

/**
 * The radius the visible-zone lane queues against. Live, it is the caller's
 * relaxed fog request, untouched. Under a settle curtain (`covered`) it is that
 * request capped at the tier's warm zone ring (warm_radius_core.ts `zoneRingYd`),
 * never widened: the live request IS the ring this tier keeps resident at this
 * spot (the biome's fog far, or the detail far on a vista tier), so warming past
 * it would hold zones live play there never streams (the Phase 5 reviews'
 * live-parity finding). The verdict does not wait on this queue at all. The cap is what a
 * constrained profile's memory guard needs: the curtain warms only the arrival
 * radius there, and the outer zones stream at the live idle pace after the
 * reveal, as before. On every desktop tier the warm ring is at least the live
 * request, so the curtain queues exactly what live play would. Reads the cover
 * flag and static radii only, never the frame governor. A non-finite or
 * non-positive ring reads as no cap.
 */
export function warmZoneRingYd(
  liveRequestFar: number,
  warmRingYd: number,
  covered: boolean,
): number {
  if (!covered || !Number.isFinite(warmRingYd) || warmRingYd <= 0) return liveRequestFar;
  return Math.min(liveRequestFar, warmRingYd);
}

/**
 * Whether every pending background zone prepare is escalated to fast terrain
 * pacing this frame (terrain.ts `escalateZone`). Live, only on the vista arm
 * while the detail horizon is starved by unbuilt ground (the renderer's
 * existing rule, see detail_horizon_core.ts). Under a settle curtain only while
 * the entry horizon is still opening (`coveredHorizonWaits`): its terrain gate
 * cannot open a ring until that ground is built, and there is no live frame for
 * idle-slot pacing to protect. A curtain with no horizon to open (a teleport)
 * does not wait for the outer zones (world_settle_core.ts STREAMING INPUTS).
 * Escalation touches only the
 * terrain build's yields; the prepare keeps its idle pace, so its water and
 * feature programs still link hidden before they draw (see `prepareZoneAt`: a
 * 'fast' prepare skips that compile).
 */
export function escalatesAllPendingZones(
  coveredHorizonWaits: boolean,
  vistaOutdoor: boolean,
  detailHorizonStarved: boolean,
): boolean {
  return coveredHorizonWaits || (vistaOutdoor && detailHorizonStarved);
}

/**
 * The renderer's per-frame zone escalation, allocation-free. The player
 * standing in a zone whose background prepare is still running escalates that
 * build to fast pacing: the ground under their feet must not keep crawling in
 * at idle-slot speed (a border walk arrives before the neighbour's idle
 * prepare finishes by design; this is its handoff). With `escalateAll`
 * (`escalatesAllPendingZones`) every prepare in flight is escalated too: live,
 * that is a NEIGHBOUR's unbuilt ground holding the detail horizon in on the
 * vista arm (standing-zone-only escalation left that common case unserved: the
 * mid-field collapsed to the coarse vista mesh, which carries no splat texture
 * and takes no shadows; the clamp is directional, so this fires on ground
 * actually in frame), and under a settle curtain it is while the entry horizon
 * is still opening. Every pending
 * prepare rather than the one owning the binding chunk: the queue is
 * urgency-ordered nearest-first and runs one zone at a time, so that is the
 * same zone in all but a race, at no spatial-query cost. See
 * detail_horizon_core.ts for why this is safe to leave on. The fogged arm
 * stays out of the live rule deliberately: it hides the same clamp behind its
 * murk wall, so the artifact the trade buys back does not exist there, and its
 * tiers are the ones least able to afford it. A live escalation is sticky
 * (terrain.ts never de-escalates a zone); an escalate-all under a settle curtain
 * (`covered`) is scoped to the curtain, so a cap lift returns the build in flight
 * to idle pacing instead of carrying its fast slices into the first live frames.
 */
export function escalatePendingZonePrepares(
  pending: { has(zoneId: string): boolean; keys(): Iterable<string> },
  standingZoneId: string | null,
  escalateAll: boolean,
  terrain: { escalateZone(zoneId: string, whileCovered?: boolean): void },
  covered = false,
): void {
  if (escalateAll) {
    for (const zoneId of pending.keys()) terrain.escalateZone(zoneId, covered);
    return;
  }
  if (standingZoneId !== null && pending.has(standingZoneId)) {
    terrain.escalateZone(standingZoneId);
  }
}
