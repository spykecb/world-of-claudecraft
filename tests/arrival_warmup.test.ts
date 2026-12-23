// The blocking arrival chain lifted out of main.ts
// (src/game/arrival_warmup.ts). Every dependency is faked, so these cases pin
// the ORDER the steps run in, the curtain flag's lifetime (including on a
// failure), the settle wait (load_settle.ts, the same online and offline per
// the WoW model), and the frame-loop state main.ts gets back.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BlockingArrivalWarmupDeps,
  runBlockingArrivalWarmup,
  settleWorldEntryCover,
} from '../src/game/arrival_warmup';
import {
  noteReveal,
  postRevealSnapshot,
  resetPostRevealsForTest,
} from '../src/game/post_reveal_hitches';
import {
  arrivalCoverActive,
  arrivalEstablishingShotActive,
  resetArrivalCoverForTest,
  setArrivalCover,
} from '../src/render/arrival_cover';

interface Rig {
  calls: string[];
  waited: string[];
  deps: BlockingArrivalWarmupDeps;
  revealed: number;
  settled: number;
}

function rig(overrides: Partial<BlockingArrivalWarmupDeps> = {}): Rig {
  const calls: string[] = [];
  const waited: string[] = [];
  const state = { revealed: 0, settled: 0 };
  const deps: BlockingArrivalWarmupDeps = {
    renderer: {
      prepareZoneAt: async (x, z, onProgress) => {
        calls.push(`prepareZoneAt:${x},${z}`);
        onProgress?.(1, 2);
      },
      prepareZonesAround: async (x, z, radiusYd, onProgress) => {
        calls.push(`prepareZonesAround:${x},${z},${radiusYd}`);
        onProgress?.(2, 2);
      },
      prewarmZoneAt: async (x, z) => {
        calls.push(`prewarmZoneAt:${x},${z}`);
      },
      markGpuHitchReveal: () => calls.push('markGpuHitchReveal'),
    },
    ui: {
      showLoadingScreen: (text) => calls.push(`showLoadingScreen:${text}`),
      setLoadingProgressRange: (done, total, from, to) =>
        calls.push(`progress:${done}/${total}:${from}-${to}`),
      setLoadingPercent: (percent) => calls.push(`percent:${percent}`),
      hideLoadingScreen: () => calls.push('hideLoadingScreen'),
      nextPaint: async () => {
        calls.push('nextPaint');
      },
      fatalOverlay: (message) => calls.push(`fatalOverlay:${message}`),
    },
    t: (key, values) => (values ? `${key}(${JSON.stringify(values)})` : key),
    technicalErrorMessage: (error) => String(error),
    zoneX: 120,
    zoneZ: -40,
    waitForSettle: async (arrival) => {
      waited.push(arrival);
      calls.push('waitForSettle');
    },
    neighborRadiusYd: 240,
    onRevealed: () => {
      state.revealed++;
      calls.push('onRevealed');
    },
    onSettled: () => {
      state.settled++;
      calls.push('onSettled');
    },
    setCover: (active) => calls.push(`cover:${active}`),
    holdWorldDraw: (held) => calls.push(`worldDraw:${held ? 'held' : 'free'}`),
    ...overrides,
  };
  return {
    calls,
    waited,
    deps,
    get revealed() {
      return state.revealed;
    },
    get settled() {
      return state.settled;
    },
  };
}

afterEach(() => {
  resetArrivalCoverForTest();
  vi.restoreAllMocks();
});

describe('runBlockingArrivalWarmup', () => {
  it('runs the arrival under the curtain, in order, and lifts it once the world settles', async () => {
    const r = rig();
    await runBlockingArrivalWarmup(r.deps);

    expect(r.calls).toEqual([
      'showLoadingScreen:loading.world',
      'cover:true',
      'worldDraw:held',
      'nextPaint',
      'prepareZoneAt:120,-40',
      'progress:1/2:0-55',
      'prepareZonesAround:120,-40,240',
      'progress:2/2:55-94',
      // The empty-neighbourhood fill: a dungeon or rift interior reports no
      // progress above, so the band is closed explicitly.
      'progress:1/1:55-94',
      'percent:96',
      'prewarmZoneAt:120,-40',
      // The settle wait paints the 96 to 100 band itself (load_settle.ts).
      'waitForSettle',
      'markGpuHitchReveal',
      // Released before the last paint, so the frame under the lifting screen
      // already shows the destination; released again when the chain ends.
      'worldDraw:free',
      'percent:100',
      'nextPaint',
      'hideLoadingScreen',
      'onRevealed',
      'worldDraw:free',
      'cover:false',
      'onSettled',
    ]);
    expect(r.waited).toEqual(['teleport']);
    expect(r.revealed).toBe(1);
    expect(r.settled).toBe(1);
  });

  it('marks the reveal exactly once, after the wait and before the last paint', () => {
    const r = rig();
    return runBlockingArrivalWarmup(r.deps).then(() => {
      expect(r.calls.filter((call) => call === 'markGpuHitchReveal')).toHaveLength(1);
      expect(r.calls.indexOf('markGpuHitchReveal')).toBeGreaterThan(
        r.calls.indexOf('waitForSettle'),
      );
      expect(r.calls.indexOf('markGpuHitchReveal')).toBeLessThan(r.calls.lastIndexOf('nextPaint'));
    });
  });

  it('holds the real cover flag up for the whole chain and drops it at the end', async () => {
    const seen: boolean[] = [];
    const r = rig({
      setCover: undefined,
      waitForSettle: async () => {
        seen.push(arrivalCoverActive());
      },
    });
    expect(arrivalCoverActive()).toBe(false);
    const chain = runBlockingArrivalWarmup(r.deps);
    expect(arrivalCoverActive()).toBe(true);
    await chain;

    expect(seen).toEqual([true]);
    expect(arrivalCoverActive()).toBe(false);
  });

  it('drops the real cover flag when the chain fails', async () => {
    // A stuck flag would suspend every reveal gate's escape bound for the rest
    // of the session, so the failure path matters more than the happy one.
    const r = rig({
      setCover: undefined,
      renderer: {
        prepareZoneAt: async () => {
          throw new Error('prepare exploded');
        },
        prepareZonesAround: async () => undefined,
        prewarmZoneAt: async () => undefined,
        markGpuHitchReveal: () => undefined,
      },
    });
    await runBlockingArrivalWarmup(r.deps);

    expect(arrivalCoverActive()).toBe(false);
    expect(r.calls).toContain(
      'fatalOverlay:loading.rendererFailed({"error":"Error: prepare exploded"})',
    );
    // The screen stays up on a fatal, and the frame loop is not resumed.
    expect(r.calls).not.toContain('hideLoadingScreen');
    expect(r.revealed).toBe(0);
    expect(r.settled).toBe(1);
    // The world draw was held at the top and is released by the end, so a
    // failed arrival never leaves the world undrawn behind the fatal overlay.
    expect(r.calls.indexOf('worldDraw:held')).toBeGreaterThan(-1);
    expect(r.calls.lastIndexOf('worldDraw:free')).toBeGreaterThan(
      r.calls.indexOf('worldDraw:held'),
    );
  });

  it('survives a failed prewarm and still reveals', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = rig();
    r.deps.renderer.prewarmZoneAt = async () => {
      throw new Error('prewarm exploded');
    };
    await runBlockingArrivalWarmup(r.deps);

    expect(warn).toHaveBeenCalled();
    expect(r.calls).toContain('waitForSettle');
    expect(r.calls).toContain('hideLoadingScreen');
    expect(r.revealed).toBe(1);
  });

  it('streams the radius it is given, so a rift exit keeps its wider ring', async () => {
    const r = rig({ neighborRadiusYd: 999 });
    await runBlockingArrivalWarmup(r.deps);

    expect(r.calls).toContain('prepareZonesAround:120,-40,999');
  });

  it('tells the settle wait whether far ground may hold the screen (an instance door)', async () => {
    const asked: unknown[] = [];
    const waitForSettle = async (arrival: string, nearGroundOnly?: boolean) => {
      asked.push([arrival, nearGroundOnly]);
      return undefined;
    };
    await runBlockingArrivalWarmup(rig({ waitForSettle, nearGroundOnly: true }).deps);
    await runBlockingArrivalWarmup(rig({ waitForSettle }).deps);
    expect(asked).toEqual([
      ['teleport', true],
      ['teleport', undefined],
    ]);
  });

  it('ends a teleport on a failed neighbour, but not an instance door', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fail = async () => {
      throw new Error('neighbour offline');
    };
    const door = rig({ neighborsOptional: true });
    door.deps.renderer.prepareZonesAround = fail;
    await runBlockingArrivalWarmup(door.deps);
    expect(door.calls.some((call) => call.startsWith('fatalOverlay'))).toBe(false);
    expect(door.calls).toContain('waitForSettle');
    expect(door.revealed).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const teleport = rig();
    teleport.deps.renderer.prepareZonesAround = fail;
    await runBlockingArrivalWarmup(teleport.deps);
    expect(teleport.calls.some((call) => call.startsWith('fatalOverlay'))).toBe(true);
    expect(teleport.revealed).toBe(0);
  });

  it('releases the hold and drops the cover when the RAISE itself throws', () => {
    // The raise runs before the promise chain exists, so a synchronous throw
    // there has no `finally` behind it: it must undo itself on the spot or the
    // world draw stays held and the curtain stays up for the rest of the
    // session.
    const held: boolean[] = [];
    const r = rig({
      setCover: undefined,
      holdWorldDraw: (value) => {
        held.push(value);
        if (value) throw new Error('hold exploded');
      },
    });
    expect(() => runBlockingArrivalWarmup(r.deps)).toThrow('hold exploded');
    expect(held).toEqual([true, false]);
    expect(arrivalCoverActive()).toBe(false);
  });

  it("leaves another owner's cover alone when the raise throws before its own", () => {
    // Only what this chain actually raised is undone: a blind drop would
    // decrement the world-entry owner's depth and strip ITS cover.
    setArrivalCover(true);
    const r = rig({
      setCover: undefined,
      ui: {
        ...rig().deps.ui,
        showLoadingScreen: () => {
          throw new Error('screen exploded');
        },
      },
    });
    expect(() => runBlockingArrivalWarmup(r.deps)).toThrow('screen exploded');
    expect(arrivalCoverActive()).toBe(true);
  });

  it('keeps the real cover up until BOTH overlapping owners have dropped it', async () => {
    // A teleport-sized reposition landing inside the world-entry settle window
    // puts the two owners on the same curtain. Whichever finishes first must
    // not un-refuse the boot-debt and background admission lanes mid-arrival.
    const entryCalls: string[] = [];
    let releaseEntry = (): void => {};
    settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: () =>
        new Promise<undefined>((resolve) => {
          releaseEntry = () => resolve(undefined);
        }),
      revealWorld: () => entryCalls.push('revealWorld'),
    });
    expect(arrivalCoverActive()).toBe(true);

    let releaseArrival = (): void => {};
    const arrivalWait = new Promise<undefined>((resolve) => {
      releaseArrival = () => resolve(undefined);
    });
    const r = rig({ setCover: undefined, waitForSettle: () => arrivalWait });
    const chain = runBlockingArrivalWarmup(r.deps);

    releaseEntry();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(entryCalls).toEqual(['revealWorld']);
    expect(arrivalCoverActive()).toBe(true);

    releaseArrival();
    await chain;
    expect(arrivalCoverActive()).toBe(false);
  });

  it('online teleports wait for the world to settle like offline ones (the WoW model)', async () => {
    // Online used to wait 0: the character is live on the server, so no
    // cosmetic wait was allowed. The WoW model holds a teleport's loading
    // screen until the client has the world it lands in, with no server
    // change, bounded by the cap; the chain no longer knows online from offline.
    const src = readFileSync(new URL('../src/game/arrival_warmup.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export interface BlockingArrivalWarmupDeps {');
    const end = src.indexOf('\n}', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const deps = src.slice(start, end).replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '');
    // No online input reaches the chain: the wait is the one policy for both.
    expect(deps).not.toMatch(/\bonline\b/);
    expect(deps).toContain('waitForSettle: WorldSettleWait;');
    const r = rig();
    await runBlockingArrivalWarmup(r.deps);
    expect(r.waited).toEqual(['teleport']);
    // The cover spans the wait: raised first, dropped last.
    expect(r.calls.indexOf('cover:true')).toBeLessThan(r.calls.indexOf('waitForSettle'));
    expect(r.calls.at(-1)).toBe('onSettled');
    expect(r.calls.at(-2)).toBe('cover:false');
  });

  it('holds the world draw through the settle wait and releases it before the lift', async () => {
    let releaseSettle = (): void => {};
    const r = rig({
      waitForSettle: () =>
        new Promise<undefined>((resolve) => {
          releaseSettle = () => resolve(undefined);
        }),
    });
    const chain = runBlockingArrivalWarmup(r.deps);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(r.calls.at(-1)).toBe('prewarmZoneAt:120,-40');
    expect(r.calls.filter((c) => c === 'worldDraw:free')).toEqual([]);
    expect(r.calls).not.toContain('hideLoadingScreen');
    releaseSettle();
    await chain;
    expect(r.calls.indexOf('worldDraw:free')).toBeLessThan(r.calls.indexOf('hideLoadingScreen'));
  });

  it('lifts the screen even when the settle wait rejects', async () => {
    const r = rig({
      waitForSettle: async () => {
        throw new Error('settle exploded');
      },
    });
    await runBlockingArrivalWarmup(r.deps);
    // A rejected wait is a fatal like any other step: the overlay explains it,
    // and the cover and the world draw are still released.
    expect(r.calls).toContain(
      'fatalOverlay:loading.rendererFailed({"error":"Error: settle exploded"})',
    );
    expect(r.calls.at(-2)).toBe('cover:false');
    expect(r.calls.lastIndexOf('worldDraw:free')).toBeGreaterThan(
      r.calls.indexOf('worldDraw:held'),
    );
  });
});

describe('settleWorldEntryCover', () => {
  afterEach(() => resetArrivalCoverForTest());

  function entryRig(establishingShot?: boolean) {
    const calls: string[] = [];
    const waited: string[] = [];
    let release = (): void => {};
    settleWorldEntryCover({
      establishingShot,
      startUnderCover: () => calls.push(`startUnderCover:cover=${arrivalCoverActive()}`),
      revealWorld: () => calls.push(`revealWorld:shot=${arrivalEstablishingShotActive()}`),
      setCover: (active) => {
        calls.push(active ? 'cover:on' : 'cover:off');
        setArrivalCover(active);
      },
      waitForSettle: (arrival) => {
        waited.push(arrival);
        calls.push(`waitForSettle:shot=${arrivalEstablishingShotActive()}`);
        return new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        });
      },
    });
    return { calls, waited, release: () => release() };
  }

  it('raises the cover, starts the deferred work under it, then waits for the login settle', async () => {
    const r = entryRig();
    expect(r.calls).toEqual([
      'cover:on',
      // The resume gate, the character stream and the far vista start BEHIND
      // the curtain now, not at first paint or after the reveal.
      'startUnderCover:cover=true',
      'waitForSettle:shot=false',
    ]);
    expect(r.waited).toEqual(['login']);
    r.release();
    await Promise.resolve();
    await Promise.resolve();
    expect(r.calls.slice(3)).toEqual(['revealWorld:shot=false', 'cover:off']);
  });

  it('online and offline login take the same settle wait (no 0-ms online arm)', () => {
    // The world entry no longer takes an `online` input at all: the WoW model
    // holds the login screen until the world settles, up to the cap, whoever
    // is authoritative for the character.
    const src = readFileSync(new URL('../src/game/arrival_warmup.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export function settleWorldEntryCover(');
    const end = src.indexOf('): Promise<void> {', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const signature = src.slice(start, end).replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '');
    expect(signature).toContain('waitForSettle: WorldSettleWait;');
    expect(signature).not.toContain('online');
    expect(signature).not.toContain('adaptiveBudget');
    expect(src).not.toContain('arrivalRevealSettleMaxMs');
  });

  it('still waits and reveals when the start under the cover throws', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls: string[] = [];
    settleWorldEntryCover({
      startUnderCover: () => {
        throw new Error('start failed');
      },
      waitForSettle: async () => {
        calls.push('waitForSettle');
      },
      revealWorld: () => calls.push('revealWorld'),
      setCover: (active) => calls.push(active ? 'cover:on' : 'cover:off'),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['cover:on', 'waitForSettle', 'revealWorld', 'cover:off']);
    expect(report).toHaveBeenCalledWith(
      'World entry start under the cover failed',
      expect.any(Error),
    );
  });

  it('drops the cover even when revealWorld throws, and reports the throw', async () => {
    const calls: string[] = [];
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: async () => undefined,
      revealWorld: () => {
        throw new Error('reveal failed');
      },
      setCover: (active) => calls.push(active ? 'cover:on' : 'cover:off'),
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['cover:on', 'cover:off']);
    expect(report).toHaveBeenCalledWith('World reveal failed', expect.any(Error));
  });

  it('settles only once the curtain is over: the reveal, then its fade', async () => {
    // main.ts holds this promise as its in-flight warmup, so no second chain
    // races it (one captured the input flag while it was still off); a jump
    // landing meanwhile is latched by the zone warm tracker and replayed.
    const calls: string[] = [];
    let releaseWait = (): void => {};
    let fadeDone = (): void => {};
    const fades: number[] = [];
    let over = false;
    const curtain = settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: () =>
        new Promise<undefined>((resolve) => {
          releaseWait = () => resolve(undefined);
        }),
      revealWorld: () => calls.push('revealWorld'),
      setCover: (active) => calls.push(active ? 'cover:on' : 'cover:off'),
      afterRevealMs: 350,
      schedule: (callback, ms) => {
        fades.push(ms);
        fadeDone = callback;
      },
    });
    void curtain.then(() => {
      over = true;
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(over).toBe(false);
    releaseWait();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toEqual(['cover:on', 'revealWorld', 'cover:off']);
    // Revealed, but the fade still owns the screen.
    expect(over).toBe(false);
    expect(fades).toEqual([350]);
    fadeDone();
    await curtain;
    expect(over).toBe(true);
  });

  it('settles even when the reveal throws, so the warmup slot is never wedged', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: async () => undefined,
      revealWorld: () => {
        throw new Error('reveal failed');
      },
      setCover: () => undefined,
      schedule: (callback) => callback(),
    });
    expect(arrivalCoverActive()).toBe(false);
  });

  it('main.ts holds the login curtain as its in-flight warmup until it is over', () => {
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(src).toContain('zoneWarmup = settleWorldEntryCover({');
    // The fade delay is read at the reveal, the moment revealWorld reads its own.
    expect(src).toContain('afterRevealMs: loadingCurtainFadeDelayMs,');
    expect(src).not.toContain('afterRevealMs: loadingCurtainFadeDelayMs()');
    // The teleport trigger defers to any warmup in flight, and the tracker
    // latches a jump seen meanwhile so the trigger replays it once it clears.
    expect(src).toContain('if (zoneWarmup) return;');
    expect(src).toContain('createArrivalTracker(() => zoneWarmup !== null)');
  });

  it('main.ts waits for settle on the teleport chain too, with no online arm', () => {
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    const start = src.indexOf('zoneWarmup = runBlockingArrivalWarmup({');
    expect(start).toBeGreaterThan(-1);
    const call = src.slice(start, src.indexOf('\n    });', start));
    expect(call).toContain('\n      waitForSettle,\n');
    expect(call).not.toMatch(/\bonline\b/);
    // The cap reads the static device profile, both flags, unswapped.
    expect(src).toContain(
      'tier: { constrainedMemory: GFX.constrainedMemory, tightMemory: GFX.tightMemory },',
    );
  });

  it('main.ts blocks every gameplay key while the loading curtain is up', () => {
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    const start = src.indexOf('isGameplayInputBlocked({');
    expect(start).toBeGreaterThan(-1);
    const call = src.slice(start, src.indexOf('});', start));
    expect(call).toContain("loadingCurtainUp: $('#loading-screen').classList.contains('visible'),");
    // The pad's Cancel cannot clear the target from behind the curtain either.
    const cancel = src.slice(src.indexOf('if (id === GAMEPAD_CANCEL) {'));
    expect(cancel.slice(0, cancel.indexOf('return;\n    }'))).toContain(
      "if (!$('#loading-screen').classList.contains('visible')) world.targetEntity(null);",
    );
  });

  it('reads a fade-delay function after the reveal, not when the wait starts', async () => {
    const calls: string[] = [];
    let release = (): void => {};
    const curtain = settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
      revealWorld: () => calls.push('revealWorld'),
      setCover: () => undefined,
      afterRevealMs: () => {
        calls.push('afterRevealMs');
        return 350;
      },
      schedule: (callback, ms) => {
        calls.push(`schedule:${ms}`);
        callback();
      },
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toEqual([]);
    release();
    await curtain;
    expect(calls).toEqual(['revealWorld', 'afterRevealMs', 'schedule:350']);
  });

  it('a throwing fade-delay function still ends the curtain', async () => {
    const fades: number[] = [];
    await settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: async () => undefined,
      revealWorld: () => undefined,
      setCover: () => undefined,
      afterRevealMs: () => {
        throw new Error('settings broke');
      },
      schedule: (callback, ms) => {
        fades.push(ms);
        callback();
      },
    });
    expect(fades).toEqual([0]);
  });

  it('reveals when the wait throws synchronously', async () => {
    const calls: string[] = [];
    settleWorldEntryCover({
      startUnderCover: () => undefined,
      waitForSettle: () => {
        throw new Error('wait threw');
      },
      revealWorld: () => calls.push('revealWorld'),
      setCover: (active) => calls.push(active ? 'cover:on' : 'cover:off'),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['cover:on', 'revealWorld', 'cover:off']);
  });
});

describe('the entry cover on the establishing shot', () => {
  afterEach(() => resetArrivalCoverForTest());

  function shotRig(establishingShot: boolean | undefined) {
    const calls: string[] = [];
    let release = (): void => {};
    settleWorldEntryCover({
      establishingShot,
      startUnderCover: () => undefined,
      revealWorld: () => calls.push(`revealWorld:shot=${arrivalEstablishingShotActive()}`),
      waitForSettle: () => {
        calls.push(`waitForSettle:shot=${arrivalEstablishingShotActive()}`);
        return new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        });
      },
    });
    return { calls, release: () => release() };
  }

  it('arms the flag for the whole cover: through the settle wait and the reveal', async () => {
    const r = shotRig(true);
    expect(arrivalCoverActive()).toBe(true);
    expect(arrivalEstablishingShotActive()).toBe(true);
    r.release();
    await Promise.resolve();
    await Promise.resolve();
    // The flag stands through the wait and the reveal, and drops with the cover.
    expect(r.calls).toEqual(['waitForSettle:shot=true', 'revealWorld:shot=true']);
    expect(arrivalCoverActive()).toBe(false);
    expect(arrivalEstablishingShotActive()).toBe(false);
  });

  it('without the shot: no flag, the same settle wait', async () => {
    const r = shotRig(undefined);
    expect(arrivalEstablishingShotActive()).toBe(false);
    r.release();
    await Promise.resolve();
    await Promise.resolve();
    expect(r.calls).toEqual(['waitForSettle:shot=false', 'revealWorld:shot=false']);
  });

  it('never leaves the flag armed for a later plain cover', async () => {
    const r = shotRig(true);
    r.release();
    await Promise.resolve();
    await Promise.resolve();
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalCover(false);
  });

  it('drops the flag with the cover when revealWorld throws', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    settleWorldEntryCover({
      establishingShot: true,
      startUnderCover: () => undefined,
      revealWorld: () => {
        throw new Error('reveal failed');
      },
      waitForSettle: async () => undefined,
    });
    expect(arrivalEstablishingShotActive()).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(report).toHaveBeenCalled();
    expect(arrivalCoverActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalCover(false);
  });

  it('drops the flag with the cover when the wait itself rejects', async () => {
    const calls: string[] = [];
    settleWorldEntryCover({
      establishingShot: true,
      startUnderCover: () => undefined,
      revealWorld: () => calls.push('revealWorld'),
      waitForSettle: async () => {
        throw new Error('wait failed');
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['revealWorld']);
    expect(arrivalCoverActive()).toBe(false);
    setArrivalCover(true);
    expect(arrivalEstablishingShotActive()).toBe(false);
    setArrivalCover(false);
  });

  it('main.ts arms the shot exactly when the intro cinematic is about to play', () => {
    // Comments stripped, so a commented-out line cannot satisfy the pin.
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    const start = src.indexOf('settleWorldEntryCover({');
    expect(start).toBeGreaterThan(-1);
    const call = src.slice(start, src.indexOf('\n      });', start));
    expect(call).toContain('establishingShot: intro !== null');
    expect(call).toContain('waitForSettle,');
    // The work that used to start at first paint now starts under the cover.
    expect(call).toContain('initialPrewarmResumeStartGate.release();');
    expect(call).toContain('kickCharacterPreloadStream({');
    expect(call).toContain('void runPostEntryWarmups({');
    // The intro is decided (and `intro` assigned) before the cover call.
    expect(src.indexOf('intro = {')).toBeGreaterThan(-1);
    expect(src.indexOf('intro = {')).toBeLessThan(start);
    // Both halves of the seen marker read the same per-character scope.
    expect(src).toContain('readSpawnIntroSeen(keybindScope)');
    expect(src).toContain('markSpawnIntroSeen(keybindScope)');
  });

  it('main.ts releases the resume gate only under the cover, and arms the backstop for the rest', () => {
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    // One release, inside the cover's start; the 2 s backstop stays armed after
    // the prewarm for an entry whose first paint never comes.
    expect(src.split('initialPrewarmResumeStartGate.release();')).toHaveLength(2);
    expect(src).toContain('initialPrewarmResumeStartGate.armBackstop();');
    const releaseAt = src.indexOf('initialPrewarmResumeStartGate.release();');
    expect(releaseAt).toBeGreaterThan(src.indexOf('startUnderCover: () => {'));
    // The far vista no longer starts in the reveal's fade timeout.
    const revealAt = src.indexOf('const revealWorld = (): void => {');
    const coverAt = src.indexOf('settleWorldEntryCover({', revealAt);
    expect(src.slice(revealAt, coverAt)).not.toContain('runPostEntryWarmups');
  });
});

describe('the post-reveal record of each curtain', () => {
  beforeEach(() => resetPostRevealsForTest());
  afterEach(() => resetPostRevealsForTest());
  const outcome = {
    arrival: 'login',
    end: 'cap',
    waitedMs: 25_000,
    capMs: 60_000,
    polls: 9,
    blockersAtLift: 'compile-debt:3',
  } as const;

  it('opens at the login lift with how its wait ended', async () => {
    let atReveal: unknown = null;
    await settleWorldEntryCover({
      startUnderCover: () => {
        expect(postRevealSnapshot().last).toBeNull();
      },
      waitForSettle: async () => outcome,
      revealWorld: () => {
        atReveal = postRevealSnapshot().last?.path;
      },
      setCover: () => undefined,
    });
    // Already open when the reveal work runs: its cost is a frame the player sees.
    expect(atReveal).toBe('login');
    expect(postRevealSnapshot().last).toMatchObject({
      end: 'stalled',
      waitedMs: 25_000,
      blocker: 'compile-debt',
    });
  });

  it('a door cuts the open window short, then opens its own under its own name', async () => {
    noteReveal('login', outcome);
    const r = rig({ path: 'delve-enter', waitForSettle: async () => outcome });
    await runBlockingArrivalWarmup(r.deps);
    const { last, pending } = postRevealSnapshot();
    expect(pending.map((record) => record.path)).toEqual(['login']);
    expect(pending[0].observedMs).toBeLessThan(10_000);
    expect(last).toMatchObject({ reveal: 2, path: 'delve-enter' });
  });
});
