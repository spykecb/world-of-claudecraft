import { describe, expect, it } from 'vitest';
import {
  createWorldSettleVerdict,
  judgeWorldSettle,
  resetWorldSettle,
  WORLD_SETTLE_KINDS,
  WORLD_SETTLE_WEIGHTS,
  type WorldSettleBlockerKind,
  type WorldSettleInputs,
  type WorldSettleVerdict,
  worldSettleProgress,
} from '../src/render/world_settle_core';

function quiet(): WorldSettleInputs {
  return {
    gpu: {
      bootResume: 0,
      background: 0,
      tailPiece: 0,
      bootDebt: 0,
      visiblePrewarm: 0,
      liveView: 0,
      actionableView: 0,
      waitingTails: 0,
      debtTails: 0,
    },
    farBakeLanePending: 0,
    revealKeysHeld: 0,
    viewsMissing: 0,
    liveGatesPending: 0,
    assetDemandPending: 0,
    characterStreamPending: 0,
    zonesPending: 0,
    grassChunksPending: 0,
    placedAssetsPending: 0,
    horizonActive: false,
    horizonRingsLeft: 0,
    horizonHoldReason: 'inactive',
    nearGroundOnly: false,
    farVistaReady: true,
    delveInteriorsPending: 0,
    staticInteriorsInFlight: 0,
  };
}

function judge(mutate: (i: WorldSettleInputs) => void): WorldSettleVerdict {
  const inputs = quiet();
  mutate(inputs);
  return judgeWorldSettle(inputs, createWorldSettleVerdict());
}

const summary = (v: WorldSettleVerdict) => v.blockers.map((b) => [b.kind, b.remaining]);

describe('world settle core: settled', () => {
  it('zeroed inputs on the first call are settled, progress 1, no blockers', () => {
    const v = judge(() => {});
    expect(v.settled).toBe(true);
    expect(v.progress).toBe(1);
    expect(v.blockers).toEqual([]);
    expect(v.weightedRemaining).toBe(0);
    expect(v.peakWeighted).toBe(0);
  });

  it('a fresh unjudged verdict is not settled and has progress 0', () => {
    const v = createWorldSettleVerdict();
    expect(v.settled).toBe(false);
    expect(v.progress).toBe(0);
    expect(v.blockers).toEqual([]);
  });
});

describe('world settle core: each blocker kind alone', () => {
  const cases: Array<[WorldSettleBlockerKind, (i: WorldSettleInputs) => void, number]> = [
    ['actionable-view', (i) => (i.gpu.actionableView = 3), 3],
    ['view-missing', (i) => (i.viewsMissing = 4), 4],
    ['live-view-gate', (i) => (i.liveGatesPending = 5), 5],
    ['reveal-keys', (i) => (i.revealKeysHeld = 6), 6],
    ['visible-prewarm', (i) => (i.gpu.visiblePrewarm = 7), 7],
    ['tail-piece', (i) => (i.gpu.tailPiece = 2), 2],
    ['compile-debt', (i) => (i.gpu.bootDebt = 9), 9],
    ['far-bake', (i) => (i.farBakeLanePending = 10), 10],
    ['asset-demand', (i) => (i.assetDemandPending = 11), 11],
    ['character-stream', (i) => (i.characterStreamPending = 12), 12],
    ['zones', (i) => (i.zonesPending = 2), 2],
    ['grass', (i) => (i.grassChunksPending = 4), 4],
    ['placed-assets', (i) => (i.placedAssetsPending = 30), 30],
    [
      'horizon',
      (i) => {
        i.horizonActive = true;
        i.horizonHoldReason = 'frame';
      },
      1,
    ],
    ['far-vista', (i) => (i.farVistaReady = false), 1],
    ['delve-interior', (i) => (i.delveInteriorsPending = 3), 3],
    ['static-interior', (i) => (i.staticInteriorsInFlight = 2), 2],
  ];

  it('covers every kind exactly once', () => {
    expect(cases.map((c) => c[0])).toEqual([...WORLD_SETTLE_KINDS]);
  });

  for (const [kind, mutate, remaining] of cases) {
    it(`${kind} alone blocks with remaining ${remaining}`, () => {
      const v = judge(mutate);
      expect(v.settled).toBe(false);
      expect(summary(v)).toEqual([[kind, remaining]]);
      expect(v.weightedRemaining).toBe(WORLD_SETTLE_WEIGHTS[kind] * remaining);
      expect(v.progress).toBe(0);
    });
  }

  it('tail-piece sums tailPiece and waitingTails', () => {
    const v = judge((i) => {
      i.gpu.tailPiece = 2;
      i.gpu.waitingTails = 3;
    });
    expect(summary(v)).toEqual([['tail-piece', 5]]);
  });

  it('waitingTails alone is a tail-piece blocker', () => {
    const v = judge((i) => (i.gpu.waitingTails = 4));
    expect(summary(v)).toEqual([['tail-piece', 4]]);
  });

  it('a released boot-debt tail is compile-debt, never tail-piece', () => {
    // The debt's own driver links in flight (prewarm resume pieces release their
    // tails at BOOT_DEBT). Filed under tail-piece, a capped login blamed the
    // arrival for what was the debt (Phase 4 QA).
    const v = judge((i) => (i.gpu.debtTails = 2));
    expect(summary(v)).toEqual([['compile-debt', 2]]);
  });

  it('compile-debt sums the queued debt and its released tails', () => {
    const v = judge((i) => {
      i.gpu.bootDebt = 3;
      i.gpu.debtTails = 2;
    });
    expect(summary(v)).toEqual([['compile-debt', 5]]);
  });
});

describe('world settle core: live-view-gate takes the max, not the sum', () => {
  it('gpu.liveView alone reports its count', () => {
    const v = judge((i) => (i.gpu.liveView = 4));
    expect(summary(v)).toEqual([['live-view-gate', 4]]);
  });

  it('both counts set report the larger one', () => {
    expect(
      summary(
        judge((i) => {
          i.gpu.liveView = 4;
          i.liveGatesPending = 2;
        }),
      ),
    ).toEqual([['live-view-gate', 4]]);
    expect(
      summary(
        judge((i) => {
          i.gpu.liveView = 1;
          i.liveGatesPending = 6;
        }),
      ),
    ).toEqual([['live-view-gate', 6]]);
  });
});

describe('world settle core: ordering', () => {
  it('blockers come out in pipeline order whatever the input order', () => {
    const v = judge((i) => {
      i.staticInteriorsInFlight = 1;
      i.farVistaReady = false;
      i.zonesPending = 2;
      i.gpu.bootDebt = 3;
      i.revealKeysHeld = 4;
      i.viewsMissing = 5;
      i.gpu.actionableView = 6;
    });
    expect(summary(v)).toEqual([
      ['actionable-view', 6],
      ['view-missing', 5],
      ['reveal-keys', 4],
      ['compile-debt', 3],
      ['zones', 2],
      ['far-vista', 1],
      ['static-interior', 1],
    ]);
    const order = v.blockers.map((b) => WORLD_SETTLE_KINDS.indexOf(b.kind));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('world settle core: ignored lanes', () => {
  it('large background and bootResume alone stay settled', () => {
    const v = judge((i) => {
      i.gpu.background = 5000;
      i.gpu.bootResume = 800;
    });
    expect(v.settled).toBe(true);
    expect(v.progress).toBe(1);
    expect(v.blockers).toEqual([]);
  });

  it('they do not appear in blockers when another blocker is present', () => {
    const v = judge((i) => {
      i.gpu.background = 5000;
      i.gpu.bootResume = 800;
      i.gpu.bootDebt = 2;
    });
    expect(summary(v)).toEqual([['compile-debt', 2]]);
    expect(v.weightedRemaining).toBe(2 * WORLD_SETTLE_WEIGHTS['compile-debt']);
  });
});

describe('world settle core: horizon rule', () => {
  const horizon = (active: boolean, reason: string) =>
    judge((i) => {
      i.horizonActive = active;
      i.horizonHoldReason = reason;
    });
  const horizonRings = (active: boolean, reason: string, rings: number) =>
    judge((i) => {
      i.horizonActive = active;
      i.horizonHoldReason = reason;
      i.horizonRingsLeft = rings;
    });

  for (const reason of ['compile-debt', 'terrain', 'frame', 'stabilizing', 'advanced']) {
    it(`active with '${reason}' blocks with remaining 1`, () => {
      expect(summary(horizon(true, reason))).toEqual([['horizon', 1]]);
    });
  }

  it('an instance door skips the terrain hold and nothing else', () => {
    const door = (reason: string) =>
      judge((i) => {
        i.horizonActive = true;
        i.horizonHoldReason = reason;
        i.nearGroundOnly = true;
      });
    expect(door('terrain').settled).toBe(true);
    for (const reason of ['compile-debt', 'frame', 'stabilizing', 'advanced', 'new']) {
      expect(summary(door(reason)), reason).toEqual([['horizon', 1]]);
    }
  });

  for (const reason of ['inactive', 'complete']) {
    it(`active with '${reason}' does not block`, () => {
      const v = horizon(true, reason);
      expect(v.settled).toBe(true);
      expect(v.blockers).toEqual([]);
    });
  }

  it('a blocking horizon counts the rings it still has to open', () => {
    const v = judge((i) => {
      i.horizonActive = true;
      i.horizonHoldReason = 'compile-debt';
      i.horizonRingsLeft = 3;
    });
    expect(summary(v)).toEqual([['horizon', 3]]);
    expect(v.weightedRemaining).toBe(3 * WORLD_SETTLE_WEIGHTS.horizon);
  });

  it('a blocking horizon counts at least one ring whatever the readout says', () => {
    for (const rings of [0, -2, Number.NaN, 0.4]) {
      const v = judge((i) => {
        i.horizonActive = true;
        i.horizonHoldReason = 'compile-debt';
        i.horizonRingsLeft = rings;
      });
      expect(summary(v)).toEqual([['horizon', 1]]);
    }
  });

  it('rings left never make a done or inactive horizon block', () => {
    expect(horizonRings(true, 'complete', 3).settled).toBe(true);
    expect(horizonRings(false, 'frame', 3).settled).toBe(true);
  });

  it('an unknown reason while active blocks (fail toward waiting)', () => {
    expect(summary(horizon(true, 'something-new'))).toEqual([['horizon', 1]]);
  });

  for (const reason of ['inactive', 'complete', 'frame', 'terrain', 'stabilizing', 'advanced']) {
    it(`inactive horizon with '${reason}' never blocks`, () => {
      expect(horizon(false, reason).settled).toBe(true);
    });
  }
});

describe('world settle core: far vista', () => {
  it('not ready blocks with remaining 1', () => {
    expect(summary(judge((i) => (i.farVistaReady = false)))).toEqual([['far-vista', 1]]);
  });

  it('ready does not block', () => {
    expect(judge((i) => (i.farVistaReady = true)).settled).toBe(true);
  });
});

describe('world settle core: progress', () => {
  it('worldSettleProgress edge cases', () => {
    expect(worldSettleProgress(0, 0)).toBe(1);
    expect(worldSettleProgress(5, 0)).toBe(1);
    expect(worldSettleProgress(0, 10)).toBe(1);
    expect(worldSettleProgress(10, 10)).toBe(0);
    expect(worldSettleProgress(5, 10)).toBe(0.5);
    expect(worldSettleProgress(20, 10)).toBe(0);
    expect(worldSettleProgress(-3, 10)).toBe(1);
    expect(worldSettleProgress(Number.NaN, 10)).toBe(1);
    expect(worldSettleProgress(5, Number.NaN)).toBe(1);
  });

  it('a draining world never lowers progress and ends at exactly 1', () => {
    const verdict = createWorldSettleVerdict();
    const inputs = quiet();
    inputs.gpu.actionableView = 4;
    inputs.viewsMissing = 3;
    inputs.zonesPending = 2;
    inputs.farVistaReady = false;
    inputs.assetDemandPending = 5;
    const steps: Array<() => void> = [
      () => inputs.assetDemandPending--,
      () => inputs.assetDemandPending--,
      () => inputs.gpu.actionableView--,
      () => inputs.viewsMissing--,
      () => inputs.zonesPending--,
      () => inputs.gpu.actionableView--,
      () => (inputs.farVistaReady = true),
      () => inputs.viewsMissing--,
      () => inputs.zonesPending--,
      () => inputs.assetDemandPending--,
      () => inputs.gpu.actionableView--,
      () => inputs.viewsMissing--,
      () => inputs.assetDemandPending--,
      () => inputs.gpu.actionableView--,
      () => inputs.assetDemandPending--,
    ];
    judgeWorldSettle(inputs, verdict);
    expect(verdict.progress).toBe(0);
    let previous = verdict.progress;
    for (const step of steps) {
      step();
      judgeWorldSettle(inputs, verdict);
      expect(verdict.progress).toBeGreaterThanOrEqual(previous);
      expect(verdict.progress).toBeGreaterThanOrEqual(0);
      expect(verdict.progress).toBeLessThanOrEqual(1);
      previous = verdict.progress;
    }
    expect(verdict.settled).toBe(true);
    expect(verdict.progress).toBe(1);
  });

  it('is bounded to 0..1 for wild inputs', () => {
    const verdict = createWorldSettleVerdict();
    for (const n of [0, 1, 1e9, 3, 0, 250]) {
      const inputs = quiet();
      inputs.zonesPending = n;
      inputs.gpu.bootDebt = n * 2;
      judgeWorldSettle(inputs, verdict);
      expect(verdict.progress).toBeGreaterThanOrEqual(0);
      expect(verdict.progress).toBeLessThanOrEqual(1);
    }
  });

  it('new work raises the peak and progress may drop; reset zeroes the peak', () => {
    const verdict = createWorldSettleVerdict();
    const inputs = quiet();
    inputs.gpu.bootDebt = 10;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.peakWeighted).toBe(10);
    inputs.gpu.bootDebt = 5;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.progress).toBe(0.5);
    expect(verdict.peakWeighted).toBe(10);
    // new work: 5 compile debt + 8 view-missing units of weight 3 each = 5 + 24
    inputs.viewsMissing = 8;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.weightedRemaining).toBe(5 + 8 * WORLD_SETTLE_WEIGHTS['view-missing']);
    expect(verdict.peakWeighted).toBe(verdict.weightedRemaining);
    expect(verdict.progress).toBe(0);
    // the peak never falls on its own
    inputs.viewsMissing = 0;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.peakWeighted).toBe(29);
    resetWorldSettle(verdict);
    expect(verdict.peakWeighted).toBe(0);
    expect(verdict.settled).toBe(false);
    expect(verdict.progress).toBe(0);
    expect(verdict.blockers).toEqual([]);
    judgeWorldSettle(inputs, verdict);
    expect(verdict.peakWeighted).toBe(5);
    expect(verdict.progress).toBe(0);
  });
});

describe('world settle core: reuse', () => {
  it('returns the same verdict, array and blocker objects with no stale blockers', () => {
    const verdict = createWorldSettleVerdict();
    const blockersArray = verdict.blockers;
    const inputs = quiet();
    inputs.viewsMissing = 2;
    inputs.zonesPending = 1;
    const first = judgeWorldSettle(inputs, verdict);
    expect(first).toBe(verdict);
    const viewMissing = verdict.blockers[0];
    const zones = verdict.blockers[1];
    expect(viewMissing.kind).toBe('view-missing');
    expect(zones.kind).toBe('zones');

    inputs.viewsMissing = 7;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.blockers).toBe(blockersArray);
    expect(verdict.blockers[0]).toBe(viewMissing);
    expect(verdict.blockers[1]).toBe(zones);
    expect(viewMissing.remaining).toBe(7);

    inputs.viewsMissing = 0;
    judgeWorldSettle(inputs, verdict);
    expect(summary(verdict)).toEqual([['zones', 1]]);
    expect(verdict.blockers[0]).toBe(zones);

    inputs.zonesPending = 0;
    judgeWorldSettle(inputs, verdict);
    expect(verdict.blockers).toBe(blockersArray);
    expect(verdict.blockers.length).toBe(0);
    expect(verdict.settled).toBe(true);
  });
});

describe('world settle core: bad readings', () => {
  it('negative, NaN and infinite counts are treated as 0', () => {
    const v = judge((i) => {
      i.gpu.actionableView = -3;
      i.viewsMissing = Number.NaN;
      i.gpu.liveView = Number.POSITIVE_INFINITY;
      i.liveGatesPending = -1;
      i.revealKeysHeld = Number.NEGATIVE_INFINITY;
      i.gpu.tailPiece = -5;
      i.gpu.waitingTails = Number.NaN;
      i.zonesPending = -2;
    });
    expect(v.settled).toBe(true);
    expect(v.blockers).toEqual([]);
    expect(v.progress).toBe(1);
  });

  // Every numeric field, each alone: without its clamp a NaN or an infinite reading would push a
  // blocker with a non-finite remainder, so each must read as no work.
  const numericFields: [string, (i: WorldSettleInputs, n: number) => void][] = [
    ['gpu.tailPiece', (i, n) => (i.gpu.tailPiece = n)],
    ['gpu.bootDebt', (i, n) => (i.gpu.bootDebt = n)],
    ['gpu.visiblePrewarm', (i, n) => (i.gpu.visiblePrewarm = n)],
    ['gpu.liveView', (i, n) => (i.gpu.liveView = n)],
    ['gpu.actionableView', (i, n) => (i.gpu.actionableView = n)],
    ['gpu.waitingTails', (i, n) => (i.gpu.waitingTails = n)],
    ['gpu.debtTails', (i, n) => (i.gpu.debtTails = n)],
    ['farBakeLanePending', (i, n) => (i.farBakeLanePending = n)],
    ['revealKeysHeld', (i, n) => (i.revealKeysHeld = n)],
    ['viewsMissing', (i, n) => (i.viewsMissing = n)],
    ['liveGatesPending', (i, n) => (i.liveGatesPending = n)],
    ['assetDemandPending', (i, n) => (i.assetDemandPending = n)],
    ['characterStreamPending', (i, n) => (i.characterStreamPending = n)],
    ['zonesPending', (i, n) => (i.zonesPending = n)],
    ['grassChunksPending', (i, n) => (i.grassChunksPending = n)],
    ['placedAssetsPending', (i, n) => (i.placedAssetsPending = n)],
    ['delveInteriorsPending', (i, n) => (i.delveInteriorsPending = n)],
    ['staticInteriorsInFlight', (i, n) => (i.staticInteriorsInFlight = n)],
  ];
  it.each(
    numericFields.flatMap(([name, set]) => [
      [name, 'NaN', Number.NaN, set] as const,
      [name, 'Infinity', Number.POSITIVE_INFINITY, set] as const,
    ]),
  )('%s reading %s alone is no work', (_name, _label, value, set) => {
    const v = judge((i) => set(i, value));
    expect(v.settled).toBe(true);
    expect(v.blockers).toEqual([]);
    expect(v.progress).toBe(1);
  });

  it('a negative count cannot cancel another kind or the same kind other half', () => {
    const v = judge((i) => {
      i.gpu.tailPiece = -4;
      i.gpu.waitingTails = 3;
      i.zonesPending = -9;
      i.gpu.bootDebt = 2;
    });
    expect(summary(v)).toEqual([
      ['tail-piece', 3],
      ['compile-debt', 2],
    ]);
    expect(v.progress).toBe(0);
  });
});

describe('world settle core: weights', () => {
  it('has a positive finite weight for every kind and no extra kinds', () => {
    expect(Object.keys(WORLD_SETTLE_WEIGHTS).sort()).toEqual([...WORLD_SETTLE_KINDS].sort());
    for (const kind of WORLD_SETTLE_KINDS) {
      const w = WORLD_SETTLE_WEIGHTS[kind];
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThan(0);
    }
  });

  it('pins the documented relative cost of every kind', () => {
    expect(WORLD_SETTLE_WEIGHTS).toEqual({
      'actionable-view': 1,
      'view-missing': 3,
      'live-view-gate': 1,
      'reveal-keys': 2,
      'visible-prewarm': 1,
      'tail-piece': 1,
      'compile-debt': 1,
      'far-bake': 1,
      'asset-demand': 2,
      'character-stream': 2,
      zones: 8,
      grass: 1,
      'placed-assets': 0.1,
      horizon: 2,
      'far-vista': 2,
      'delve-interior': 4,
      'static-interior': 4,
    });
  });

  it('kinds are unique', () => {
    expect(new Set(WORLD_SETTLE_KINDS).size).toBe(WORLD_SETTLE_KINDS.length);
  });
});
