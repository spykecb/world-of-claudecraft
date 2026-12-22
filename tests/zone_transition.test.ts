import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOAD_SETTLE_RADIUS_YD } from '../src/game/load_settle_core';
import {
  arrivalReach,
  RIFT_EXIT_STREAM_RADIUS,
  TELEPORT_DISPLACEMENT_YD,
  zoneWarmupMode,
} from '../src/game/zone_transition';
import { ARRIVAL_NEIGHBOR_STREAM_RADIUS } from '../src/render/zone_streaming';

describe('zone transition warmup policy', () => {
  it('a walked crossing warms up in the background', () => {
    expect(zoneWarmupMode(0)).toBe('background');
    expect(zoneWarmupMode(0.7)).toBe('background');
    // A stalled 250ms frame at full sprint is still a walk, not a teleport.
    expect(zoneWarmupMode(14 * 0.25)).toBe('background');
    expect(zoneWarmupMode(TELEPORT_DISPLACEMENT_YD)).toBe('background');
  });

  it('a teleport-sized jump keeps the blocking loading screen', () => {
    expect(zoneWarmupMode(TELEPORT_DISPLACEMENT_YD + 0.1)).toBe('blocking');
    expect(zoneWarmupMode(500)).toBe('blocking');
  });

  it('the threshold clears any legitimate movement speed with margin', () => {
    // Fastest sustained locomotion is ~14 yd/s; even a 1s frame stall moves
    // less than the threshold plus its safety margin.
    expect(TELEPORT_DISPLACEMENT_YD).toBeGreaterThan(14);
  });

  it('streams widest for a rift exit, and only the settle ring for an instance door', () => {
    expect(RIFT_EXIT_STREAM_RADIUS).toBe(240);
    const reach = (riftExit: boolean, instanceEdge: boolean) =>
      Object.values(arrivalReach({ riftExit, instanceEdge }));
    expect(reach(true, false)).toEqual([RIFT_EXIT_STREAM_RADIUS, false]);
    expect(reach(true, true)).toEqual([RIFT_EXIT_STREAM_RADIUS, false]);
    expect(reach(false, true)).toEqual([LOAD_SETTLE_RADIUS_YD, true]);
    expect(reach(false, false)).toEqual([ARRIVAL_NEIGHBOR_STREAM_RADIUS, false]);
  });

  it('main.ts forces the curtain on an instance edge, whatever the destination reads', () => {
    const src = readFileSync('src/main.ts', 'utf8');
    expect(src).toContain('const forced = riftExit || ferryRide || edge.instanceEdge;');
    expect(src).toContain('if (!forced && renderer.isZoneReadyAt(');
    expect(src).toContain("if (!forced && zoneWarmupMode(displacement) === 'background') {");
    expect(src).toContain('...arrivalReach(edge),');
  });
});
