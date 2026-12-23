// The per-frame decision state for the zone-warm lane (main.ts's
// maybeWarmCurrentZone): how far the player moved since the last VISIBLE
// check, and whether this frame crossed the rift-band exit edge. Extracted so
// the freeze semantics are testable directly; main.ts holds only the thin
// consumer.
//
// The hidden argument is the desktop shell's presentation latch. A hidden
// frame is a full freeze: no tracker update, no answer. That is what makes
// the reveal frame honest: it computes the displacement accumulated across
// the whole hidden span, so the blocking-versus-background decision
// downstream keeps its meaning (an accumulated teleport-sized jump takes the
// blocking arm exactly as a live teleport would).
//
// The rift-exit edge survives a hidden span whenever any part of the crossing
// was seen: entered visible and exited hidden, or still inside the band at
// the reveal. A crossing contained ENTIRELY in one hidden span (entered and
// left the band with no visible frame in between) is deliberately not
// reported: no rift session was rendered during the span, so nothing near
// the exit was evicted, and the accumulated displacement still routes a
// teleport-sized reveal to the blocking arm.
//
// A BUSY frame (the optional `busy` predicate: main.ts passes "a CURTAIN is up",
// a blocking arrival or the login one until its fade ends) is answered
// as usual, but main.ts drops that answer, so a teleport-sized jump or a rift
// exit seen while busy is LATCHED and merged into the first answer after the
// warmup clears. Without it a teleport landing behind the login curtain was
// consumed and never got a blocking curtain of its own. Only a jump past
// TELEPORT_DISPLACEMENT_YD in one frame latches. A BACKGROUND warmup is not busy:
// a door crossed while one runs gets its curtain at once, never seconds later over
// a room that already stands.

// An INSTANCE edge (the optional `instanceAt` predicate) is an arrival into a dungeon or
// delve, or out of one into the overworld, between two visible checks. It is reported
// whatever the destination's readiness, because both sides owe a loading screen: the
// interior builds on arrival, and the way out draws a world the renderer has not drawn for
// the whole visit. It latches while busy like the other two. A battleground, arena or rift
// that seats the player straight out of a dungeon is NOT one: it owns its arrival (a
// countdown the curtain would eat, or the rift exit edge).
//
// SEEN GROUND says the way out landed beside the last outdoor point the player was seen at,
// so the scenery there was drawn before. A hearthstone, a spirit release or a login inside
// lands on ground nobody drew, and must be treated as the teleport it is.

import { DUNGEON_X_THRESHOLD, delveAt, dungeonAt, isRiftPos } from '../sim/data';
import type { RevealPath } from './post_reveal_hitch_core';
import { TELEPORT_DISPLACEMENT_YD } from './zone_transition';

/** How close to the last outdoor point a way out counts as seen ground (yards). A door drops
 *  the player within a few yards of where they went in; the nearest graveyard is over 100. */
export const SEEN_GROUND_YD = 40;

export interface ZoneWarmCheck {
  /** Distance from the last visible check; 0 on the very first check. */
  displacement: number;
  /** True exactly on the frame that left the rift band (edge, not level). */
  riftExit: boolean;
  /** True on the frame that entered or left a dungeon or delve (edge, not level). */
  instanceEdge: boolean;
  /** With `instanceEdge`: the player is back outdoors where they went in. */
  seenGround: boolean;
  /** Which arrival this is if it is one, for telemetry only: nothing decides on it. */
  path: RevealPath;
}

/** The answer of a frame the tracker did not judge (the desktop shell is hidden). */
export const NO_ARRIVAL: Readonly<ZoneWarmCheck> = Object.freeze({
  displacement: 0,
  riftExit: false,
  instanceEdge: false,
  seenGround: false,
  path: 'teleport',
});

/** The overworld as an instance identity. */
export const OVERWORLD: Readonly<Record<string, never>> = Object.freeze({});

/** What stands at `x` as an identity to compare: a dungeon, a delve, OVERWORLD, or null for a
 *  band that owns its arrival (arenas, battlegrounds, rifts, mazes). */
export function instanceIdentityAt(x: number): object | null {
  if (x <= DUNGEON_X_THRESHOLD) return OVERWORLD;
  return dungeonAt(x) ?? delveAt(x);
}

/** The door an instance edge went through: into what stands at `x`, or out of what stood
 *  at `fromX`. */
function doorPath(x: number, fromX: number, outdoors: boolean): RevealPath {
  if (outdoors) return dungeonAt(fromX) ? 'dungeon-leave' : 'delve-leave';
  return dungeonAt(x) ? 'dungeon-enter' : 'delve-enter';
}

/**
 * One tracker per world session. The returned function is called every frame;
 * it answers null while hidden and a REUSED result object otherwise (the
 * fields are only valid until the next call), so the overworld path allocates
 * nothing.
 */
export function createZoneWarmTracker(
  isRiftBand: (x: number) => boolean,
  busy: () => boolean = () => false,
  instanceAt: (x: number) => object | null = () => null,
): (x: number, z: number, hidden: boolean) => ZoneWarmCheck | null {
  let lastX = Number.NaN;
  let lastZ = Number.NaN;
  let inRiftBand = false;
  let instance: object | null = null;
  let outdoorX = Number.NaN;
  let outdoorZ = Number.NaN;
  // The blocking-class arrival seen while busy, replayed once busy clears.
  let latchedDisplacement = 0;
  let latchedRiftExit = false;
  let latchedInstanceEdge = false;
  let latchedSeenGround = false;
  let latchedPath: RevealPath = 'teleport';
  const check: ZoneWarmCheck = {
    displacement: 0,
    riftExit: false,
    instanceEdge: false,
    seenGround: false,
    path: 'teleport',
  };
  return (x, z, hidden) => {
    if (hidden) return null;
    const first = !Number.isFinite(lastX);
    check.displacement = first ? 0 : Math.hypot(x - lastX, z - lastZ);
    const fromX = lastX;
    lastX = x;
    lastZ = z;
    const wasInRiftBand = inRiftBand;
    inRiftBand = isRiftBand(x);
    check.riftExit = wasInRiftBand && !inRiftBand;
    const wasInstance = instance;
    instance = instanceAt(x);
    const outdoors = instance === OVERWORLD;
    check.instanceEdge =
      !first &&
      instance !== null &&
      instance !== wasInstance &&
      (wasInstance !== null || !outdoors);
    // NaN (no outdoor point seen yet: a login inside) compares false.
    check.seenGround =
      check.instanceEdge && outdoors && Math.hypot(x - outdoorX, z - outdoorZ) <= SEEN_GROUND_YD;
    if (outdoors) {
      outdoorX = x;
      outdoorZ = z;
    }
    const jumped = check.displacement > TELEPORT_DISPLACEMENT_YD;
    check.path = check.instanceEdge ? doorPath(x, fromX, outdoors) : 'teleport';
    if (check.instanceEdge) latchedSeenGround = check.seenGround;
    else if (jumped) latchedSeenGround = false;
    if (check.instanceEdge || jumped || check.riftExit) latchedPath = check.path;
    if (busy()) {
      if (jumped) latchedDisplacement = Math.max(latchedDisplacement, check.displacement);
      if (check.riftExit) latchedRiftExit = true;
      if (check.instanceEdge) latchedInstanceEdge = true;
    } else if (latchedDisplacement > 0 || latchedRiftExit || latchedInstanceEdge) {
      check.displacement = Math.max(check.displacement, latchedDisplacement);
      check.riftExit = check.riftExit || latchedRiftExit;
      check.instanceEdge = check.instanceEdge || latchedInstanceEdge;
      check.seenGround = check.instanceEdge && latchedSeenGround;
      check.path = latchedPath;
      latchedDisplacement = 0;
      latchedRiftExit = false;
      latchedInstanceEdge = false;
    }
    return check;
  };
}

/** The live world's tracker: rift, dungeon and delve bands from the instance plane. */
export function createArrivalTracker(
  busy: () => boolean,
): (x: number, z: number, hidden: boolean) => ZoneWarmCheck | null {
  return createZoneWarmTracker(isRiftPos, busy, instanceIdentityAt);
}
