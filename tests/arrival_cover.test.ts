// The arrival curtain flag plus the registry the reveal gates join
// (src/render/arrival_cover.ts): who reads the flag is tested where they read
// it (gpu_prep_admission), so these cases pin the flag's own contract, the
// aggregate held-key view, and the settle arm's depth. The curtain's wait is
// src/game/load_settle.ts (tests/load_settle.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ArrivalRevealGate,
  arrivalCoverActive,
  arrivalEstablishingShotActive,
  arrivalHeldImminentKeys,
  arrivalHeldKeys,
  arrivalSettleActive,
  noteArrivalEvent,
  noteArrivalIfTeleported,
  registerRevealGateForArrival,
  resetArrivalCoverForTest,
  setArrivalCover,
  setArrivalEstablishingShot,
  setArrivalSettle,
} from '../src/render/arrival_cover';
import { gpuPrepEventsSnapshot, resetGpuPrepEventsForTest } from '../src/render/gpu_prep_events';

/** A gate whose held count the test drives. */
function fakeGate(
  held: number,
  heldAll: number = held,
): ArrivalRevealGate & { held: number; heldAll: number } {
  return {
    held,
    heldAll,
    heldImminentKeys(): number {
      return this.held;
    },
    heldKeys(): number {
      return this.heldAll;
    },
  };
}

afterEach(() => {
  resetArrivalCoverForTest();
  resetGpuPrepEventsForTest();
});

describe('noteArrivalEvent', () => {
  it('records one arrival event naming the cover state, missing views and held keys', () => {
    const gate = fakeGate(3);
    registerRevealGateForArrival(gate);
    setArrivalCover(true);
    noteArrivalEvent(17);
    setArrivalCover(false);
    gate.held = 0;
    noteArrivalEvent(2);
    const events = gpuPrepEventsSnapshot().events;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'arrival',
      key: 'cover',
      units: 17,
      totalRoots: 3,
      readyRoots: 0,
      ageMs: 0,
    });
    expect(events[1]).toMatchObject({ kind: 'arrival', key: 'no-cover', units: 2, totalRoots: 0 });
    expect(gpuPrepEventsSnapshot().counts.arrival).toBe(2);
  });

  it('records the per-frame position only on the frame it jumps by a teleport', () => {
    noteArrivalIfTeleported(100, 100, 5);
    noteArrivalIfTeleported(101, 100.5, 5);
    expect(gpuPrepEventsSnapshot().counts.arrival).toBe(0);
    setArrivalCover(true);
    noteArrivalIfTeleported(900, -200, 12);
    const events = gpuPrepEventsSnapshot().events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'arrival', key: 'cover', units: 12 });
    noteArrivalIfTeleported(900.4, -200, 3);
    expect(gpuPrepEventsSnapshot().counts.arrival).toBe(1);
  });
});

describe('arrival cover flag', () => {
  it('is down by default and follows the curtain', () => {
    expect(arrivalCoverActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalCoverActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalCoverActive()).toBe(false);
  });

  it('counts depth, so an overlapping owner cannot cut the other one short', () => {
    // The blocking arrival and the world-entry settle raise the same curtain
    // and can overlap (a teleport-sized reposition landing inside the entry
    // settle window). The cover must stand until the LAST of them drops it.
    setArrivalCover(true);
    setArrivalCover(true);
    expect(arrivalCoverActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalCoverActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalCoverActive()).toBe(false);
  });

  it('floors the depth at zero, so a redundant drop cannot bank a negative', () => {
    // The warmup's finally always runs, including on a path that never raised
    // the curtain: an unmatched drop must not make the NEXT raise a no-op.
    setArrivalCover(false);
    setArrivalCover(false);
    expect(arrivalCoverActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalCoverActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalCoverActive()).toBe(false);
  });

  it('sums the held imminent keys across every gate', () => {
    const props = fakeGate(3);
    const town = fakeGate(1);
    registerRevealGateForArrival(props);
    registerRevealGateForArrival(town);
    expect(arrivalHeldImminentKeys()).toBe(4);
    props.held = 0;
    town.held = 0;
    expect(arrivalHeldImminentKeys()).toBe(0);
  });

  it('sums every held key, imminent or not, across every gate', () => {
    const props = fakeGate(1, 5);
    const town = fakeGate(0, 2);
    registerRevealGateForArrival(props);
    registerRevealGateForArrival(town);
    expect(arrivalHeldKeys()).toBe(7);
    // The imminent twin is untouched by the wider count.
    expect(arrivalHeldImminentKeys()).toBe(1);
    props.heldAll = 0;
    expect(arrivalHeldKeys()).toBe(2);
    town.heldAll = 0;
    expect(arrivalHeldKeys()).toBe(0);
  });

  it('ignores a collected gate, as the imminent twin does', () => {
    const live = fakeGate(1, 3);
    const dead = fakeGate(2, 4);
    const RealWeakRef = globalThis.WeakRef;
    // A ref whose target has been collected: deref() answers undefined.
    class CollectedRef {
      deref(): undefined {
        return undefined;
      }
    }
    vi.stubGlobal('WeakRef', CollectedRef);
    registerRevealGateForArrival(dead);
    vi.stubGlobal('WeakRef', RealWeakRef);
    registerRevealGateForArrival(live);
    expect(arrivalHeldKeys()).toBe(3);
    expect(arrivalHeldImminentKeys()).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe('arrival settle arm', () => {
  it('is inert while the cover is down, and depth-counted like the cover', () => {
    expect(arrivalSettleActive()).toBe(false);
    setArrivalSettle(true);
    // A settle curtain always rides a raised cover; alone it changes nothing.
    expect(arrivalSettleActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalSettleActive()).toBe(true);
    // Two overlapping settle owners (a teleport landing inside the login wait):
    // the arm stands until the last of them drops it.
    setArrivalSettle(true);
    setArrivalSettle(false);
    expect(arrivalSettleActive()).toBe(true);
    setArrivalSettle(false);
    expect(arrivalSettleActive()).toBe(false);
    // A drop with no matching raise never goes negative.
    setArrivalSettle(false);
    setArrivalSettle(true);
    expect(arrivalSettleActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalSettleActive()).toBe(false);
  });

  it('is cleared by the test reset', () => {
    setArrivalCover(true);
    setArrivalSettle(true);
    resetArrivalCoverForTest();
    setArrivalCover(true);
    expect(arrivalSettleActive()).toBe(false);
  });
});

describe('arrival establishing shot', () => {
  it('is inert while the cover is down, whatever its owner last wrote', () => {
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalEstablishingShot(true);
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalEstablishingShotActive()).toBe(false);
  });

  it('clears with its owner, so a later plain cover is not an establishing shot', () => {
    setArrivalCover(true);
    setArrivalEstablishingShot(true);
    setArrivalEstablishingShot(false);
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalCover(false);
  });

  it('a teleport cover nested inside the entry cover keeps the shot readable until the entry drops', () => {
    setArrivalCover(true);
    setArrivalEstablishingShot(true);
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(true);
    setArrivalCover(false);
    expect(arrivalEstablishingShotActive()).toBe(true);
    setArrivalEstablishingShot(false);
    setArrivalCover(false);
    expect(arrivalEstablishingShotActive()).toBe(false);
  });

  it('resets with the cover for tests', () => {
    setArrivalCover(true);
    setArrivalEstablishingShot(true);
    resetArrivalCoverForTest();
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(false);
  });
});
