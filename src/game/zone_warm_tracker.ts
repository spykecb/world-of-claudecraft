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
// A BUSY frame (the optional `busy` predicate: main.ts passes "a zone warmup
// is in flight", and the login curtain is one until its fade ends) is answered
// as usual, but main.ts drops that answer, so a teleport-sized jump or a rift
// exit seen while busy is LATCHED and merged into the first answer after the
// warmup clears. Without it a teleport landing behind the login curtain was
// consumed and never got a blocking curtain of its own. Only a jump past
// TELEPORT_DISPLACEMENT_YD in one frame latches, so a walked crossing during a
// background prepare replays nothing.

// An INSTANCE edge (the optional `instanceAt` predicate) is a change of the dungeon or
// delve the player stands in, entering or leaving, between two visible checks. It is
// reported whatever the destination's readiness, because both sides owe a loading screen:
// the interior builds on arrival, and the way out draws a world the renderer has not
// drawn for the whole visit. It latches while busy like the other two.

import { delveAt, dungeonAt, isRiftPos } from '../sim/data';
import { TELEPORT_DISPLACEMENT_YD } from './zone_transition';

export interface ZoneWarmCheck {
  /** Distance from the last visible check; 0 on the very first check. */
  displacement: number;
  /** True exactly on the frame that left the rift band (edge, not level). */
  riftExit: boolean;
  /** True on the frame that entered or left a dungeon or delve (edge, not level). */
  instanceEdge: boolean;
}

/** The answer of a frame the tracker did not judge (the desktop shell is hidden). */
export const NO_ARRIVAL: Readonly<ZoneWarmCheck> = Object.freeze({
  displacement: 0,
  riftExit: false,
  instanceEdge: false,
});

/** The dungeon or delve at `x` as an identity to compare, or null. Arenas, battlegrounds and
 *  rifts are not in it: they own their arrival (a countdown, the rift exit edge). */
export function instanceIdentityAt(x: number): object | null {
  return dungeonAt(x) ?? delveAt(x);
}

/**
 * One tracker per world session. The returned function is called every frame;
 * it answers null while hidden and a REUSED result object otherwise (the
 * fields are only valid until the next call), so the per-frame path allocates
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
  // The blocking-class arrival seen while busy, replayed once busy clears.
  let latchedDisplacement = 0;
  let latchedRiftExit = false;
  let latchedInstanceEdge = false;
  const check: ZoneWarmCheck = { displacement: 0, riftExit: false, instanceEdge: false };
  return (x, z, hidden) => {
    if (hidden) return null;
    const first = !Number.isFinite(lastX);
    check.displacement = first ? 0 : Math.hypot(x - lastX, z - lastZ);
    lastX = x;
    lastZ = z;
    const wasInRiftBand = inRiftBand;
    inRiftBand = isRiftBand(x);
    check.riftExit = wasInRiftBand && !inRiftBand;
    const wasInstance = instance;
    instance = instanceAt(x);
    check.instanceEdge = !first && instance !== wasInstance;
    if (busy()) {
      if (check.displacement > TELEPORT_DISPLACEMENT_YD) {
        latchedDisplacement = Math.max(latchedDisplacement, check.displacement);
      }
      if (check.riftExit) latchedRiftExit = true;
      if (check.instanceEdge) latchedInstanceEdge = true;
    } else if (latchedDisplacement > 0 || latchedRiftExit || latchedInstanceEdge) {
      check.displacement = Math.max(check.displacement, latchedDisplacement);
      check.riftExit = check.riftExit || latchedRiftExit;
      check.instanceEdge = check.instanceEdge || latchedInstanceEdge;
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
