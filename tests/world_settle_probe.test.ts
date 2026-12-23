// The world settle probe (render/world_settle_probe.ts): every input the verdict reads, driven
// through fake sources, so a source wired to the wrong field, the wrong radius or the wrong
// sign fails here. The pure judgement is pinned in tests/world_settle_core.test.ts; the
// counters the probe reads are pinned beside the code that owns them.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ArrivalRevealGate,
  registerRevealGateForArrival,
  resetArrivalCoverForTest,
} from '../src/render/arrival_cover';
import { createGpuLanePending, type GpuLanePending } from '../src/render/background_gpu_queue';
import { createPrewarmCompileLifecycle } from '../src/render/prewarm_compile_lifecycle';
import {
  resetBootCompileLinksForTest,
  submitPrewarmCompileUnit,
} from '../src/render/prewarm_compile_submission_core';
import {
  countCandidatesWithin,
  countCompilePending,
  countZonesPending,
  createWorldSettleProbe,
  type SettleView,
  type SettleZone,
  type StreamingSettleSources,
  WORLD_SETTLE_STATS_CACHE_MS,
  type WorldSettleSources,
  worldSettlePerfStats,
} from '../src/render/world_settle_probe';

// The two module readers that need a DOM, a loader or a store to be real: the probe only
// reads their counters, so their values are the test's to set.
const loads = { demandWaiting: 0, demandActive: 0, backgroundWaiting: 0, backgroundActive: 0 };
let streamPending = 0;
vi.mock('../src/render/assets/loader', () => ({
  createAssetLoadCounts: () => ({
    demandWaiting: 0,
    demandActive: 0,
    backgroundWaiting: 0,
    backgroundActive: 0,
  }),
  assetLoadCounts: (out: typeof loads) => Object.assign(out, loads),
}));
vi.mock('../src/render/characters/assets', () => ({
  characterStreamPending: () => streamPending,
}));

const LANES = [
  'bootResume',
  'background',
  'tailPiece',
  'bootDebt',
  'visiblePrewarm',
  'liveView',
  'actionableView',
  'waitingTails',
  'debtTails',
] as const;

interface Fake {
  sources: WorldSettleSources;
  lanes: Partial<GpuLanePending>;
  farBake: { pending: number };
  horizon: { active: boolean; reason: string; live: boolean };
  delve: { n: number };
  statics: { n: number };
  candidates: { d2: number }[];
  views: Map<number, SettleView>;
  zones: SettleZone[];
  settledZones: Set<string>;
  origin: { x: number; z: number };
  vista: { ready: boolean };
}

// Two zones a long way from the island scope, 0 to 100 and 500 to 600 along z.
const NEAR_ZONE: SettleZone = { id: 'near', zMin: -100, zMax: 100, xMin: -100, xMax: 100 };
const FAR_ZONE: SettleZone = { id: 'far', zMin: 500, zMax: 600, xMin: -100, xMax: 100 };

function fake(): Fake {
  const f: Fake = {
    lanes: {},
    farBake: { pending: 0 },
    horizon: { active: false, reason: 'inactive', live: true },
    delve: { n: 0 },
    statics: { n: 0 },
    candidates: [],
    views: new Map(),
    zones: [NEAR_ZONE, FAR_ZONE],
    settledZones: new Set(['near', 'far']),
    origin: { x: 0, z: 0 },
    vista: { ready: true },
    sources: undefined as unknown as WorldSettleSources,
  };
  f.sources = {
    gpuQueue: {
      pendingByLane(out) {
        for (const lane of LANES) out[lane] = f.lanes[lane] ?? 0;
        return out;
      },
      settledDebtUnits: () => 41,
    },
    farBakeLane: f.farBake,
    horizon: { isActive: () => f.horizon.active, currentHoldReason: () => f.horizon.reason },
    horizonLive: () => f.horizon.live,
    // Owed only at the player's own position, so a probe that asks elsewhere reads nothing.
    delveInteriors: { owedAt: (x, z) => (x === f.origin.x && z === f.origin.z ? f.delve.n : 0) },
    staticInteriors: {
      owedAt: (x, z) => (x === f.origin.x && z === f.origin.z ? f.statics.n : 0),
    },
    viewCandidates: () => f.candidates,
    views: () => f.views,
    zones: () => f.zones,
    zoneSettled: (zone) => f.settledZones.has(zone.id),
    origin: () => f.origin,
    farVistaReady: () => f.vista.ready,
  };
  return f;
}

/** A view with every LIVE_VIEW gated swap resolved, plus whatever the test leaves pending. */
const view = (pending: Partial<SettleView> = {}): SettleView => ({
  compilePending: false,
  mountCompilePending: false,
  visualCompilePending: false,
  formCompilePending: null,
  ...pending,
});

const gates: ArrivalRevealGate[] = [];
afterEach(() => {
  gates.length = 0;
  resetArrivalCoverForTest();
  loads.demandWaiting = loads.demandActive = loads.backgroundWaiting = loads.backgroundActive = 0;
  streamPending = 0;
});

/** Not the origin and not symmetric: a dropped or swapped coordinate shows. */
const OFF_ORIGIN = { x: 12, z: -34 };

function kindsOf(v: ReturnType<ReturnType<typeof createWorldSettleProbe>['snapshot']>) {
  return v.blockers.map((b) => `${b.kind}:${b.remaining}`);
}

describe('createWorldSettleProbe', () => {
  it('reports the links the boot submitted itself without judging them', async () => {
    const noop = (): void => {};
    let settle!: () => void;
    const unit = submitPrewarmCompileUnit(
      { id: 'scene:0', run: () => new Promise<void>((resolve) => (settle = resolve)) },
      'programs.compile-submit',
      {
        lifecycle: createPrewarmCompileLifecycle(() => 0),
        pacing: { markSubmitted: noop, markSyncEnd: noop, markSettled: noop } as never,
        programCount: () => 0,
        onError: noop,
      },
    );
    const probe = createWorldSettleProbe(fake().sources);
    expect(probe.snapshot(80)).toMatchObject({ settled: true, bootLinks: 1, debtSettled: 41 });
    settle();
    await unit.done;
    expect(probe.snapshot(80)).toMatchObject({ bootLinks: 0, debtSettled: 42 });
    resetBootCompileLinksForTest();
  });

  it('reads an idle world as settled at progress 1', () => {
    const verdict = createWorldSettleProbe(fake().sources).snapshot(80);
    expect(verdict.settled).toBe(true);
    expect(verdict.progress).toBe(1);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.debtSettled).toBe(41);
    expect(verdict.bootLinks).toBe(0);
  });

  it.each([
    [
      'actionable-view',
      (f: Fake) => {
        f.lanes.actionableView = 3;
      },
      'actionable-view:3',
    ],
    [
      'live units queued',
      (f: Fake) => {
        f.lanes.liveView = 2;
      },
      'live-view-gate:2',
    ],
    [
      'visible prewarm',
      (f: Fake) => {
        f.lanes.visiblePrewarm = 4;
      },
      'visible-prewarm:4',
    ],
    [
      'tail piece + waiting tails',
      (f: Fake) => {
        f.lanes.tailPiece = 2;
        f.lanes.waitingTails = 1;
      },
      'tail-piece:3',
    ],
    [
      'compile debt',
      (f: Fake) => {
        f.lanes.bootDebt = 5;
      },
      'compile-debt:5',
    ],
    [
      'compile debt + its released tails',
      (f: Fake) => {
        f.lanes.bootDebt = 1;
        f.lanes.debtTails = 2;
      },
      'compile-debt:3',
    ],
    [
      'far bake lane',
      (f: Fake) => {
        f.farBake.pending = 2;
      },
      'far-bake:2',
    ],
    [
      'delve interiors',
      (f: Fake) => {
        f.delve.n = 3;
        f.origin = OFF_ORIGIN;
      },
      'delve-interior:3',
    ],
    [
      'static interiors',
      (f: Fake) => {
        f.statics.n = 1;
        f.origin = OFF_ORIGIN;
      },
      'static-interior:1',
    ],
    [
      'far vista',
      (f: Fake) => {
        f.vista.ready = false;
      },
      'far-vista:1',
    ],
    [
      'views missing in range',
      (f: Fake) => f.candidates.push({ d2: 400 }, { d2: 6400 }),
      'view-missing:2',
    ],
    [
      'views with a pending gate',
      (f: Fake) => f.views.set(1, view({ compilePending: true })),
      'live-view-gate:1',
    ],
    [
      'an unprepared zone in the ring',
      (f: Fake) => f.zones.push({ ...NEAR_ZONE, id: 'n2' }),
      'zones:1',
    ],
  ])('%s alone blocks with exactly that blocker', (_name, arm, expected) => {
    const f = fake();
    arm(f);
    const verdict = createWorldSettleProbe(f.sources).snapshot(80);
    expect(verdict.settled).toBe(false);
    expect(kindsOf(verdict)).toEqual([expected]);
  });

  it.each([
    ['its own build', { compilePending: true }],
    ['a mount swap', { mountCompilePending: true }],
    ['a visual-key swap', { visualCompilePending: true }],
    ['a form rig', { formCompilePending: {} }],
  ])('holds a view whose %s gate is unresolved', (_name, pending) => {
    const f = fake();
    f.views.set(1, view(pending));
    f.views.set(2, view());
    expect(kindsOf(createWorldSettleProbe(f.sources).snapshot(80))).toEqual(['live-view-gate:1']);
  });

  it('counts a held reveal key that is not imminent, summed over every gate', () => {
    gates.push(
      { heldImminentKeys: () => 0, heldKeys: () => 2 },
      { heldImminentKeys: () => 1, heldKeys: () => 3 },
    );
    for (const gate of gates) registerRevealGateForArrival(gate);
    const verdict = createWorldSettleProbe(fake().sources).snapshot(80);
    expect(kindsOf(verdict)).toEqual(['reveal-keys:5']);
  });

  it('counts demand loads waiting and active, never the background class', () => {
    loads.demandWaiting = 2;
    loads.demandActive = 1;
    loads.backgroundWaiting = 40;
    loads.backgroundActive = 9;
    const verdict = createWorldSettleProbe(fake().sources).snapshot(80);
    expect(kindsOf(verdict)).toEqual(['asset-demand:3']);
  });

  it('counts the outstanding character stream loads', () => {
    streamPending = 7;
    const verdict = createWorldSettleProbe(fake().sources).snapshot(80);
    expect(kindsOf(verdict)).toEqual(['character-stream:7']);
  });

  it('blocks on an active horizon and passes the reason through, not on an inactive one', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    f.horizon.active = true;
    f.horizon.reason = 'frame';
    expect(kindsOf(probe.snapshot(80))).toEqual(['horizon:1']);
    // Inside an instance the horizon is frozen: a ring left open outside holds nothing.
    f.horizon.live = false;
    expect(kindsOf(probe.snapshot(80))).toEqual([]);
    f.horizon.live = true;
    f.horizon.reason = 'complete';
    expect(probe.snapshot(80).settled).toBe(true);
    f.horizon.active = false;
    f.horizon.reason = 'frame';
    expect(probe.snapshot(80).settled).toBe(true);
  });

  it('drops the terrain hold only for the snapshot that asks (an instance door)', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    f.horizon.active = true;
    f.horizon.reason = 'terrain';
    expect(kindsOf(probe.snapshot(80, true))).toEqual([]);
    expect(kindsOf(probe.snapshot(80))).toEqual(['horizon:1']);
  });

  it('weighs a blocking horizon by the rings it still has to open', () => {
    const f = fake();
    let rings = 3;
    f.sources.horizon = { ...f.sources.horizon, remainingSteps: () => rings };
    f.horizon.active = true;
    f.horizon.reason = 'compile-debt';
    const probe = createWorldSettleProbe(f.sources);
    expect(kindsOf(probe.snapshot(80))).toEqual(['horizon:3']);
    rings = 1;
    expect(kindsOf(probe.snapshot(80))).toEqual(['horizon:1']);
  });

  it('ignores the lanes that legitimately never drain', () => {
    const f = fake();
    f.lanes.background = 500;
    f.lanes.bootResume = 120;
    expect(createWorldSettleProbe(f.sources).snapshot(80).settled).toBe(true);
  });

  it('judges the ring by the radius it is asked for', () => {
    const f = fake();
    f.candidates.push({ d2: 100 * 100 });
    f.zones = [FAR_ZONE];
    f.settledZones.delete('far');
    const probe = createWorldSettleProbe(f.sources);
    expect(probe.snapshot(80).settled).toBe(true);
    expect(kindsOf(probe.snapshot(100))).toEqual(['view-missing:1']);
    expect(kindsOf(probe.snapshot(1000))).toEqual(['view-missing:1', 'zones:1']);
  });

  it('measures the ring and the zones from the origin, on the right axes', () => {
    const f = fake();
    f.settledZones.clear();
    const probe = createWorldSettleProbe(f.sources);
    // standing inside the far zone, 550 yd down z: only the far zone is in an 80 yd ring
    f.origin = { x: 0, z: 550 };
    expect(kindsOf(probe.snapshot(80))).toEqual(['zones:1']);
    f.settledZones.add('far');
    expect(probe.snapshot(80).settled).toBe(true);
    // the same 550 yd along x reaches neither zone: an x/z swap would read the far zone
    f.settledZones.clear();
    f.origin = { x: 550, z: 0 };
    expect(probe.snapshot(80).settled).toBe(true);
    f.origin = { x: 150, z: 0 };
    expect(kindsOf(probe.snapshot(80))).toEqual(['zones:1']);
  });

  it('is behavior-neutral: it writes nothing back to the sources', () => {
    const f = fake();
    f.lanes.actionableView = 2;
    f.candidates.push({ d2: 1 });
    const gated = view({ compilePending: true });
    f.views.set(1, gated);
    const before = JSON.stringify({ ...f, sources: null, views: null });
    createWorldSettleProbe(f.sources).snapshot(80);
    expect(JSON.stringify({ ...f, sources: null, views: null })).toBe(before);
    // JSON drops a Map, so the views are checked by hand
    expect([...f.views.entries()]).toEqual([[1, gated]]);
    expect(gated).toEqual(view({ compilePending: true }));
  });

  it('reuses one verdict and keeps progress against the run peak until reset', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    f.lanes.visiblePrewarm = 10;
    const first = probe.snapshot(80);
    expect(first.progress).toBe(0);
    f.lanes.visiblePrewarm = 5;
    const second = probe.snapshot(80);
    expect(second).toBe(first);
    expect(second.progress).toBe(0.5);
    f.lanes.visiblePrewarm = 0;
    expect(probe.snapshot(80).progress).toBe(1);
    probe.reset();
    f.lanes.visiblePrewarm = 2;
    expect(probe.snapshot(80).progress).toBe(0);
  });
});

describe('probe counters', () => {
  it('counts candidates whose squared distance is inside the radius, edge included', () => {
    const list = [{ d2: 99 }, { d2: 100 }, { d2: 101 }];
    expect(countCandidatesWithin(list, 10)).toBe(2);
    expect(countCandidatesWithin([], 10)).toBe(0);
  });

  it('counts only views whose gate is unresolved', () => {
    const views = new Map([
      [1, view({ compilePending: true })],
      [2, view({ compilePending: false })],
      [3, view({ compilePending: true })],
    ]);
    expect(countCompilePending(views)).toBe(2);
  });

  it('counts zones in the ring that are not settled', () => {
    const settled = (z: SettleZone) => z.id === 'near';
    expect(countZonesPending([NEAR_ZONE, FAR_ZONE], settled, 0, 0, 1000)).toBe(1);
    expect(countZonesPending([NEAR_ZONE, FAR_ZONE], settled, 0, 0, 10)).toBe(0);
    expect(countZonesPending([NEAR_ZONE, FAR_ZONE], () => false, 0, 0, 10)).toBe(1);
    // the far zone's edge is exactly 400 yd away: inside a 400 yd ring, outside a 399 yd one
    expect(countZonesPending([FAR_ZONE], () => false, 0, 100, 400)).toBe(1);
    expect(countZonesPending([FAR_ZONE], () => false, 0, 100, 399)).toBe(0);
  });

  it('streams the Proving Shore alone: zones across the water do not count from the island', () => {
    const island: SettleZone = {
      id: 'proving_shore',
      zMin: -180,
      zMax: 180,
      xMin: -540,
      xMax: -180,
    };
    const vale: SettleZone = {
      id: 'eastbrook_vale',
      zMin: -100,
      zMax: 100,
      xMin: -170,
      xMax: -100,
    };
    const never = () => false;
    // Standing on the island, the vale is across the water: only the island zone is judged.
    expect(countZonesPending([island, vale], never, -300, 0, 500)).toBe(1);
    // Off the island, both count.
    expect(countZonesPending([island, vale], never, -100, 0, 500)).toBe(2);
  });
});

describe('probe stats', () => {
  it('judges on its own verdict, so perf readers never move the curtain peak', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    f.lanes.visiblePrewarm = 10;
    expect(probe.snapshot(80).progress).toBe(0);
    f.lanes.visiblePrewarm = 5;
    expect(probe.snapshot(80).progress).toBe(0.5);
    // a perf read with a huge backlog raises ITS peak only
    f.lanes.visiblePrewarm = 1000;
    probe.stats(80);
    f.lanes.visiblePrewarm = 2.5;
    expect(probe.snapshot(80).progress).toBe(0.75);
  });

  it('reset starts the perf readout on a new run too, cache included', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    let clock = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      // a big boot sets the readout peak
      f.lanes.visiblePrewarm = 100;
      expect(probe.stats(80).progress).toBe(0);
      // a small teleport inside the cache window: reset drops the cached copy and the peak
      f.lanes.visiblePrewarm = 4;
      probe.reset();
      expect(probe.stats(80).progress).toBe(0);
      clock += WORLD_SETTLE_STATS_CACHE_MS;
      f.lanes.visiblePrewarm = 2;
      expect(probe.stats(80).progress).toBe(0.5);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('serves a cached copy for a second and walks again after', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    let clock = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      f.lanes.visiblePrewarm = 2;
      const first = probe.stats(80);
      f.lanes.visiblePrewarm = 0;
      expect(probe.stats(80)).toBe(first);
      expect(first.blockers).toEqual([{ kind: 'visible-prewarm', remaining: 2 }]);
      // a different radius is a different question
      const wide = probe.stats(120);
      expect(wide).not.toBe(first);
      expect(wide.settled).toBe(true);
      // the world changes, but the cached copy is served until a full second has passed
      f.lanes.visiblePrewarm = 3;
      clock += WORLD_SETTLE_STATS_CACHE_MS - 1;
      expect(probe.stats(120)).toBe(wide);
      clock += 1;
      const fresh = probe.stats(120);
      expect(fresh).not.toBe(wide);
      expect(fresh.blockers).toEqual([{ kind: 'visible-prewarm', remaining: 3 }]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('the renderer hands the probe the right sources', () => {
  // The closures live in renderer.ts (they read renderer-private state), so they are pinned by
  // source: the method body with comments stripped and whitespace collapsed.
  const source = readFileSync(
    fileURLToPath(new URL('../src/render/renderer.ts', import.meta.url)),
    'utf8',
  );
  const start = source.indexOf('private worldSettleProbe(): WorldSettleProbe {');
  const end = source.indexOf('return this.worldSettle;', start);
  const body = source
    .slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/\s+/g, ' ');

  it('finds the method', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it.each([
    'gpuQueue: this.backgroundGpuWork,',
    'farBakeLane: this.farBakeLane,',
    'horizon: this.entryDetailHorizon,',
    "horizonLive: () => this.fogState === 'outdoor',",
    'delveInteriors: this.delveArrival,',
    'staticInteriors: this.staticInteriors,',
    'viewCandidates: () => this.viewCandidates,',
    'views: () => this.views,',
    'zones: () => this.sim.cfg.world?.zones ?? ZONES,',
    'zoneSettled: (zone) => this.preparedZones.has(zone.id) || !zoneAllowedByResidencyFilter(this.editor.zoneResidencyFilter, zone),',
    'origin: () => this.sim.player.pos,',
    'farVistaReady: () => !this.farVista.enabled || this.vistaLive(),',
    'grassPending: () => this.foliage.settlePending(),',
    'placedAssetsPending: () => this.placedAssetsView?.streamSettlePending() ?? 0,',
  ])('wires %s', (wiring) => {
    expect(body).toContain(wiring);
  });
});

describe('worldSettlePerfStats', () => {
  it('copies the verdict so a later poll cannot rewrite a stored readout', () => {
    const f = fake();
    const probe = createWorldSettleProbe(f.sources);
    f.lanes.actionableView = 2;
    const stats = worldSettlePerfStats(probe.snapshot(80), 80);
    expect(stats).toEqual({
      radius: 80,
      settled: false,
      progress: 0,
      blockers: [{ kind: 'actionable-view', remaining: 2 }],
    });
    f.lanes.actionableView = 0;
    probe.snapshot(80);
    expect(stats.blockers).toEqual([{ kind: 'actionable-view', remaining: 2 }]);
    expect(createGpuLanePending().actionableView).toBe(0);
  });
});

describe('world settle probe: the warm-radius streaming inputs (Phase 5)', () => {
  const streaming = (over: Partial<Record<keyof StreamingSettleSources, number>> = {}) => {
    const values = { grassPending: 0, placedAssetsPending: 0, ...over };
    const src: StreamingSettleSources = {
      grassPending: () => values.grassPending,
      placedAssetsPending: () => values.placedAssetsPending,
    };
    return { values, src };
  };

  it('waits on an unprepared zone in the near ring and never on a farther one', () => {
    const f = fake();
    f.sources.streaming = streaming().src;
    f.settledZones.delete('far');
    const probe = createWorldSettleProbe(f.sources);
    // The far zone is what the visible-zone lane is still building: it streams on after the
    // reveal, so it must not hold the curtain.
    expect(probe.snapshot(80).settled).toBe(true);
    // The same just past the radius: 100 yd out is already a farther zone.
    f.zones = [NEAR_ZONE, { id: 'far', zMin: 100, zMax: 200, xMin: -100, xMax: 100 }];
    expect(probe.snapshot(80).settled).toBe(true);
    f.settledZones.delete('near');
    expect(kindsOf(probe.snapshot(80))).toEqual(['zones:1']);
  });

  it('reads the grass and placed-asset counts into their own blockers', () => {
    const f = fake();
    f.sources.streaming = streaming({ grassPending: 5, placedAssetsPending: 40 }).src;
    expect(kindsOf(createWorldSettleProbe(f.sources).snapshot(80))).toEqual([
      'grass:5',
      'placed-assets:40',
    ]);
  });

  it('a host with no streaming source counts zones in the probe radius and no grass', () => {
    const f = fake();
    f.zones = [FAR_ZONE];
    f.settledZones.delete('far');
    expect(createWorldSettleProbe(f.sources).snapshot(80).settled).toBe(true);
    f.settledZones.delete('near');
    f.zones = [NEAR_ZONE];
    expect(kindsOf(createWorldSettleProbe(f.sources).snapshot(80))).toEqual(['zones:1']);
  });
});
