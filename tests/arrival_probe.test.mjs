import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { chooseArrivalAnchor } from '../scripts/profiler/arrival_core.mjs';
import {
  ARRIVAL_PROBE_DEFAULTS,
  buildArrivalDoneExpression,
  buildArrivalProbeExpression,
  buildQuietWaitExpression,
  buildStepTookExpression,
  installArrivalProbe,
} from '../scripts/profiler/arrival_probe.mjs';

// A scriptable page: a manual clock, a rAF queue and a fake game, run inside a vm context so the
// probe only sees what a real page would give it (no module scope).
function makeEnv({ online = false, transitions = [], controller = false } = {}) {
  const env = { clock: 1000, raf: [], calls: [], transitions };
  const player = { pos: { x: 0, z: 0 }, prevPos: { x: 0, z: 0 }, dungeonEntrySeq: 0 };
  env.player = player;
  env.moving = false;
  env.runSpeedYdPerFrame = 0.7;
  env.delveRun = null;
  env.world = {
    player,
    get delveRun() {
      return env.delveRun;
    },
    entities: new Map(),
    setPlayerLevel: (l) => env.calls.push(['setPlayerLevel', l]),
    enterDelve: (d, t) => {
      env.calls.push(['enterDelve', d, t]);
      env.delveRun = { delveId: d, tierId: t, slot: 0 };
    },
    leaveDelve: () => {
      env.calls.push(['leaveDelve']);
      env.delveRun = null;
    },
    enterDungeon: (id) => env.calls.push(['enterDungeon', id]),
    leaveDungeon: () => env.calls.push(['leaveDungeon']),
  };
  env.input = {
    camYaw: 1,
    suspendMovement: false,
    setTouchMove: (m) => {
      env.calls.push(['setTouchMove', m]);
      env.moving = m.forward === true;
    },
    clearTouchMove: () => {
      env.calls.push(['clearTouchMove']);
      env.moving = false;
    },
  };
  env.gpuEvents = [];
  const game = {
    world: env.world,
    input: env.input,
    perf: { reset: () => env.calls.push(['reset']) },
    renderer: {
      perfStats: () => ({
        gpuPrep: {
          budget: {},
          events: {
            counts: { 'live-program': env.gpuEvents.length, arrival: 0 },
            events: env.gpuEvents,
            ...(env.gpuRing ?? {}),
          },
        },
      }),
    },
    online: online ? { devCmd: (c) => env.calls.push(['devCmd', c]) } : null,
    hud: { isModalOpen: () => false },
    // the controller seam (main.ts __game.controller): face(f) is the facing override, null clears
    controller: controller
      ? {
          face: (f) => {
            env.calls.push(['face', f]);
            env.facing = typeof f === 'number' ? f : null;
          },
        }
      : undefined,
  };
  // with a facing override the player walks along it (sim convention: (sin, cos)) unless
  // env.blocked(heading) says geometry stops it; without one it walks along +z as before
  env.facing = null;
  env.blocked = () => false;
  env.sandbox = {
    performance: { now: () => env.clock },
    requestAnimationFrame: (cb) => {
      env.raf.push(cb);
      return env.raf.length;
    },
    cancelAnimationFrame: () => {
      env.raf.length = 0;
    },
    __game: game,
    __wocPostLoad: { anchorState: () => ({ transitions: env.transitions, gameAtMs: 0 }) },
    document: { querySelector: () => null },
    getComputedStyle: () => ({ display: 'block' }),
    JSON,
    Math,
    Number,
    Boolean,
    String,
    Object,
    Infinity,
  };
  vm.createContext(env.sandbox);
  env.install = (options = {}) =>
    vm.runInContext(buildArrivalProbeExpression(options, chooseArrivalAnchor), env.sandbox);
  env.probe = () => env.sandbox.__wocArrival;
  // advance one frame: the clock moves, the player walks when moving, queued callbacks run
  env.frame = (dtMs = 10) => {
    env.clock += dtMs;
    if (env.moving && env.facing === null) env.player.pos.z += env.runSpeedYdPerFrame;
    else if (env.moving && !env.blocked(env.facing)) {
      env.player.pos.x += Math.sin(env.facing) * env.runSpeedYdPerFrame;
      env.player.pos.z += Math.cos(env.facing) * env.runSpeedYdPerFrame;
    }
    const queued = env.raf.splice(0);
    for (const cb of queued) cb(env.clock);
  };
  env.frames = (n, dtMs) => {
    for (let i = 0; i < n; i++) env.frame(dtMs);
  };
  return env;
}

describe('installArrivalProbe', () => {
  it('runs in a bare context: it references nothing outside itself', () => {
    const env = makeEnv();
    env.install();
    expect(Object.keys(env.probe()).sort()).toEqual(
      [
        'begin',
        'dismissOverlays',
        'isDone',
        'run',
        'snapshot',
        'startLookNow',
        'state',
        'stop',
      ].sort(),
    );
    // idempotent
    const first = env.probe();
    env.install();
    expect(env.probe()).toBe(first);
  });

  it('keeps the page-side source free of module-scope references', () => {
    // a free identifier would throw ReferenceError the moment a branch ran; run every step type
    const env = makeEnv();
    env.install();
    for (const step of [
      { type: 'level', level: 14 },
      { type: 'teleport', x: 1, z: 2 },
      { type: 'enterDelve', delveId: 'd', tierId: 't' },
      { type: 'leaveDelve' },
      { type: 'enterDungeon', dungeonId: 'x' },
      { type: 'leaveDungeon' },
    ]) {
      expect(env.probe().run(step).ok).toBe(true);
    }
  });

  it('issues each step offline through the world and online through devCmd', () => {
    const off = makeEnv();
    off.install();
    off.probe().run({ type: 'teleport', x: -95, z: 505 });
    expect(off.player.pos).toEqual({ x: -95, z: 505 });
    off.probe().run({ type: 'level', level: 14 });
    expect(off.calls).toContainEqual(['setPlayerLevel', 14]);

    const on = makeEnv({ online: true });
    on.install();
    on.probe().run({ type: 'teleport', x: -95, z: 505 });
    on.probe().run({ type: 'level', level: 14 });
    expect(on.calls).toEqual([
      ['devCmd', { cmd: 'dev_teleport', x: -95, z: 505 }],
      ['devCmd', { cmd: 'dev_level', level: 14 }],
    ]);
    expect(on.player.pos).toEqual({ x: 0, z: 0 }); // the server moves it, never the page
  });

  it('teleportToExit stands beside the nearest dungeon_exit, or reports that none is mirrored', () => {
    const env = makeEnv({ online: true });
    env.install();
    expect(env.probe().run({ type: 'teleportToExit' })).toMatchObject({ ok: false });
    env.world.entities.set(1, { templateId: 'dungeon_exit', pos: { x: 500, z: 100 } });
    env.world.entities.set(2, { templateId: 'dungeon_exit', pos: { x: 5000, z: 0 } });
    env.world.entities.set(3, { templateId: 'wolf', pos: { x: 1, z: 1 } });
    env.probe().run({ type: 'teleportToExit' });
    expect(env.calls.at(-1)).toEqual(['devCmd', { cmd: 'dev_teleport', x: 502, z: 100 }]);
  });

  it('an unknown or throwing step is reported, never thrown', () => {
    const env = makeEnv();
    env.install();
    expect(env.probe().run({ type: 'swim' })).toMatchObject({ ok: false });
    env.world.leaveDelve = () => {
      throw new Error('boom');
    };
    expect(env.probe().run({ type: 'leaveDelve' })).toEqual({ ok: false, info: 'boom' });
  });

  it('begin takes the mark, resets perf and issues the command in one synchronous call', () => {
    const env = makeEnv();
    env.install();
    env.player.pos = { x: 10, z: 20 };
    const out = env
      .probe()
      .begin({ type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' });
    expect(out.transferAtMs).toBe(1000);
    expect(out.before.pos).toEqual({ x: 10, z: 20 });
    expect(out.before.delveRunKey).toBeNull();
    expect(out.command.ok).toBe(true);
    const names = env.calls.map((c) => c[0]);
    expect(names.indexOf('reset')).toBeLessThan(names.indexOf('enterDelve'));
    expect(env.clock).toBe(1000); // no frame ran between the mark and the command
  });

  it('detects a delveRun identity change and anchors on it after the curtain grace', () => {
    const env = makeEnv();
    env.install({ graceMs: 100 });
    env.probe().begin({ type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' });
    env.frames(3, 10);
    let s = env.probe().state();
    expect(s.detections.map((d) => d.kind)).toContain('delve-run');
    expect(s.anchor.state).toBe('pending');
    env.frames(12, 10);
    s = env.probe().state();
    expect(s.anchor).toMatchObject({ state: 'ready', kind: 'delve-run' });
    expect(s.afterAnchor.delveRunKey).toBe('drowned_litany:normal:0');
  });

  it('detects a position jump over the threshold and a dungeonEntrySeq bump', () => {
    const env = makeEnv();
    env.install();
    env.probe().begin({ type: 'enterDungeon', dungeonId: 'hollow_crypt' });
    env.frame(10);
    env.player.pos = { x: 5000, z: 0 };
    env.player.dungeonEntrySeq = 1;
    env.frames(3, 10);
    const kinds = env
      .probe()
      .state()
      .detections.map((d) => d.kind);
    expect(kinds).toContain('position-jump');
    expect(kinds).toContain('dungeon-entry-seq');
  });

  it('counts a position change of at least the threshold as a jump, like arrivalProof', () => {
    const env = makeEnv();
    env.install();
    env.probe().begin(null);
    env.player.pos = { x: 29.9, z: 0 }; // an ordinary step: not a transfer
    env.frame(10);
    expect(env.probe().state().detections).toEqual([]);
    env.player.pos = { x: 59.9, z: 0 }; // exactly 30 yd from the last check: a jump
    env.frame(10);
    expect(
      env
        .probe()
        .state()
        .detections.map((d) => d.kind),
    ).toEqual(['position-jump']);
  });

  it('reads the delveRun identity and the entry seq on EVERY frame, not every third', () => {
    const env = makeEnv();
    env.install();
    env.probe().begin(null);
    env.delveRun = { delveId: 'drowned_litany', tierId: 'normal', slot: 0 };
    env.player.dungeonEntrySeq = 1;
    env.frame(10); // the very first frame after the mark
    const d = env.probe().state().detections;
    expect(d.map((x) => x.kind)).toEqual(['delve-run', 'dungeon-entry-seq']);
    expect(d.map((x) => x.atMs)).toEqual([1010, 1010]);
  });

  it('takes its thresholds from the one source: defaults pinned, a bad option refused loudly', () => {
    expect(ARRIVAL_PROBE_DEFAULTS).toEqual({
      jumpYd: 30,
      graceMs: 1500,
      orbitMs: 3000,
      walkYd: 60,
      walkMaxMs: 12000,
      doorAvoidYd: 40,
      walkStallMs: 750,
      walkStallYd: 2,
      walkTurns: 3,
      exitNearYd: 40,
    });
    // no options: the 1500 ms grace of the shared constant applies. The detection is stamped on
    // the first frame after the mark (1010): 1499.9 ms after it the anchor is still pending,
    // 1500 ms after it it is ready, backdated to the detection
    const env = makeEnv();
    env.install();
    env.probe().begin({ type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' });
    env.frame(10);
    expect(env.probe().state().detections).toEqual([{ kind: 'delve-run', atMs: 1010 }]);
    env.clock = 1010 + 1499.9;
    env.frame(0);
    expect(env.probe().state().anchor.state).toBe('pending');
    env.clock = 1010 + 1500 - 10;
    env.frame(10);
    expect(env.probe().state().anchor).toMatchObject({ state: 'ready', atMs: 1010 });
    expect(() => makeEnv().install({ jumpYd: -1 })).toThrow(/jumpYd/);
    expect(() => makeEnv().install({ graceMs: -1 })).toThrow(/graceMs/);
    expect(() => makeEnv().install({ walkYd: 'far' })).toThrow(/walkYd/);
  });

  it('anchors on the arrival curtain reveal when one rose after the mark', () => {
    const env = makeEnv();
    env.install();
    env.probe().begin({ type: 'teleport', x: 100, z: 100 });
    env.transitions.push({ atMs: 1010, event: 'cover-up' });
    env.frames(2, 10);
    expect(env.probe().state().anchor.state).toBe('pending');
    env.transitions.push({ atMs: 4000, event: 'reveal' });
    env.frame(10);
    expect(env.probe().state().anchor).toMatchObject({
      state: 'ready',
      kind: 'reveal',
      atMs: 4000,
    });
  });

  it('look-around: orbit yaw 360 deg in 3 s, then a forward walk of 60 yd, then clears the move', () => {
    const env = makeEnv();
    env.install({ graceMs: 0 });
    env
      .probe()
      .begin(
        { type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' },
        { lookAround: true },
      );
    env.frames(4, 10); // detection, anchor ready, look starts
    const look0 = env.probe().state().look;
    expect(look0).not.toBeNull();
    expect(look0.yaw0).toBe(1);
    const startAt = look0.startAtMs;
    // halfway through the orbit the yaw has turned half a circle
    while (env.clock < startAt + 1500) env.frame(10);
    expect(env.input.camYaw).toBeCloseTo(1 + Math.PI, 1);
    while (env.clock < startAt + 3010) env.frame(10);
    expect(env.input.camYaw).toBeCloseTo(1 + 2 * Math.PI, 5);
    const mid = env.probe().state().look;
    expect(mid.phase).toBe('walk');
    expect(env.calls).toContainEqual([
      'setTouchMove',
      { forward: true, back: false, strafeLeft: false, strafeRight: false },
    ]);
    // walk until done: 0.7 yd per 10 ms frame, 60 yd takes about 86 frames
    for (let i = 0; i < 200 && env.probe().state().look.phase !== 'done'; i++) env.frame(10);
    const look = env.probe().state().look;
    expect(look.phase).toBe('done');
    const walked = Math.hypot(
      look.walkEndPos.x - look.walkStartPos.x,
      look.walkEndPos.z - look.walkStartPos.z,
    );
    expect(walked).toBeGreaterThanOrEqual(60);
    expect(walked).toBeLessThan(62); // stopped within one frame of the target
    expect(env.moving).toBe(false);
    expect(look.orbitEndAtMs - look.startAtMs).toBeGreaterThanOrEqual(3000);
    expect(look.blockers).toEqual({ suspended: false, modal: false });
  });

  it('the walk stops at the time cap when the player cannot move', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 500 });
    env.runSpeedYdPerFrame = 0;
    env.probe().begin(null, { lookAround: true });
    env.player.pos = { x: 100, z: 0 }; // a jump gives the probe an anchor
    for (let i = 0; i < 200 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    const look = env.probe().state().look;
    expect(look.phase).toBe('done');
    expect(look.walkEndAtMs - look.orbitEndAtMs).toBeGreaterThanOrEqual(500);
  });

  it('records blockers at the walk start (a suspended player did not walk)', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 50, walkMaxMs: 100 });
    env.input.suspendMovement = true;
    env.probe().begin(null, { lookAround: true });
    env.player.pos = { x: 100, z: 0 };
    for (let i = 0; i < 100 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    expect(env.probe().state().look.blockers.suspended).toBe(true);
  });

  it('reads gpuPrep only at the boundaries and records the live-program events with the cost', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 50, walkMaxMs: 100 });
    env.probe().begin(null, { lookAround: true });
    env.gpuEvents.push({ kind: 'live-program', key: 'prog-a', atMs: 1100, ageMs: 0 });
    env.gpuEvents.push({ kind: 'reveal-watchdog', key: 'ignored', atMs: 1100, ageMs: 0 });
    env.player.pos = { x: 100, z: 0 };
    for (let i = 0; i < 100 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    env.probe().stop();
    const reads = env.probe().state().gpuPrep;
    expect(reads.map((r) => r.label)).toEqual([
      'before',
      'look-start',
      'orbit-end',
      'walk-end',
      'end',
    ]);
    expect(reads.at(-1).liveProgram).toBe(2);
    expect(reads.at(-1).events).toEqual([
      { kind: 'live-program', key: 'prog-a', atMs: 1100, ageMs: 0 },
    ]);
    expect(reads.every((r) => typeof r.costMs === 'number')).toBe(true);
    // the ring's own total and dropped counters ride every read (null when it reports none)
    expect(reads.every((r) => r.total === null && r.dropped === null)).toBe(true);
  });

  it('records the ring total and dropped at each read so a truncated ring can be told apart', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 50, walkMaxMs: 100 });
    env.gpuRing = { total: 7, dropped: 0 };
    env.probe().begin(null, { lookAround: true });
    env.gpuRing = { total: 201, dropped: 41 };
    env.player.pos = { x: 100, z: 0 };
    for (let i = 0; i < 100 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    env.probe().stop();
    const reads = env.probe().state().gpuPrep;
    expect(reads[0]).toMatchObject({ label: 'before', total: 7, dropped: 0 });
    expect(reads.at(-1)).toMatchObject({ label: 'end', total: 201, dropped: 41 });
  });

  it('startLookNow starts the look-around without a mark (the login path)', () => {
    const env = makeEnv();
    env.install({ orbitMs: 50, walkMaxMs: 100 });
    const at = env.probe().startLookNow();
    expect(at).toBe(1000);
    for (let i = 0; i < 100 && env.probe().state().look.phase !== 'done'; i++) env.frame(10);
    expect(env.probe().state().look.phase).toBe('done');
  });

  it('isDone needs an anchor of the given age and, with a look-around, a finished walk', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 50, walkMaxMs: 100 });
    env.probe().begin(null, { lookAround: true });
    expect(env.probe().isDone({ needMs: 10, marginMs: 30, lookAround: true })).toBe(false);
    env.player.pos = { x: 100, z: 0 };
    for (let i = 0; i < 100 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    expect(env.probe().isDone({ needMs: 0, marginMs: 1e6, lookAround: true })).toBe(false);
    env.frames(5, 10);
    expect(env.probe().isDone({ needMs: 0, marginMs: 30, lookAround: true })).toBe(true);
    expect(env.probe().isDone({ needMs: 1e9, marginMs: 30, lookAround: true })).toBe(false);
    // a login owns its anchor: no anchor check, only the look-around
    expect(env.probe().isDone({ checkAnchor: false, marginMs: 30, lookAround: true })).toBe(true);
    expect(env.probe().isDone({ checkAnchor: false })).toBe(true);
  });
});

describe('installArrivalProbe anchor freeze and jump threshold', () => {
  it('a ready delve-run anchor is frozen: a later cover-up and reveal never move it', () => {
    const env = makeEnv();
    env.install({ graceMs: 100 });
    env.probe().begin({ type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' });
    env.frame(10); // detection at 1010
    env.frames(12, 10);
    const ready = env.probe().state().anchor;
    expect(ready).toMatchObject({ state: 'ready', kind: 'delve-run', atMs: 1010 });
    // a curtain rises and lifts after the anchor committed (a late Phase 7 curtain)
    env.transitions.push({ atMs: env.clock + 5, event: 'cover-up' });
    env.frames(3, 10);
    env.transitions.push({ atMs: env.clock + 5, event: 'reveal' });
    env.frames(5, 10);
    expect(env.probe().state().anchor).toEqual(ready);
    // the same transitions BEFORE readiness would have produced a reveal anchor: the freeze is
    // what keeps it, not the absence of a curtain
    const fresh = makeEnv({ transitions: [] });
    fresh.install({ graceMs: 100 });
    fresh.probe().begin({ type: 'enterDelve', delveId: 'drowned_litany', tierId: 'normal' });
    fresh.frame(10);
    fresh.transitions.push({ atMs: 1015, event: 'cover-up' }, { atMs: 1040, event: 'reveal' });
    fresh.frames(20, 10);
    expect(fresh.probe().state().anchor).toMatchObject({ state: 'ready', kind: 'reveal' });
  });

  it('small steps on consecutive frames never add up to a jump (0, 20, 40, 60 yd)', () => {
    const env = makeEnv();
    env.install({ graceMs: 0 });
    env.probe().begin(null);
    for (const x of [0, 20, 40, 60]) {
      env.player.pos = { x, z: 0 };
      env.frame(10);
    }
    // 60 yd from the start, but every frame-to-frame step was 20 yd (under 30)
    expect(env.probe().state().detections).toEqual([]);
    expect(env.probe().state().anchor.state).not.toBe('ready');
  });
});

describe('installArrivalProbe walk heading', () => {
  const walkToEnd = (env) => {
    for (let i = 0; i < 2000 && env.probe().state().look?.phase !== 'done'; i++) env.frame(10);
    return env.probe().state().look;
  };
  const arrive = (env, pos = { x: 100, z: 0 }) => {
    env.probe().begin(null, { lookAround: true });
    env.player.pos = { ...pos };
  };

  it('faces straight away from a door or exit entity near the walk start, through the controller', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 5000 });
    env.world.entities.set(7, { templateId: 'dungeon_exit', pos: { x: 110, z: 0 } });
    env.world.entities.set(8, { templateId: 'wolf', pos: { x: 100, z: 5 } });
    arrive(env);
    const look = walkToEnd(env);
    expect(look.heading).toBeCloseTo(-Math.PI / 2, 9); // away from x = 110 is -x
    expect(look.headingSource).toBe('away-from:dungeon_exit');
    expect(look.faced).toBe(true);
    expect(env.calls.find((c) => c[0] === 'face')[1]).toBeCloseTo(-Math.PI / 2, 9);
    // it really walked that way, the full distance, and handed the facing back at the end
    expect(env.player.pos.x).toBeLessThan(100 - 59);
    expect(look.walkedYd).toBeGreaterThanOrEqual(60);
    expect(look.turns).toEqual([]);
    expect(env.calls.filter((c) => c[0] === 'face').at(-1)).toEqual(['face', null]);
    expect(env.facing).toBeNull();
  });

  it('a door farther than doorAvoidYd is ignored and the arrival facing is kept', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 5000 });
    env.player.facing = 0.5;
    env.world.entities.set(7, { templateId: 'dungeon_door', pos: { x: 141, z: 0 } });
    arrive(env);
    const look = walkToEnd(env);
    expect(look).toMatchObject({ heading: 0.5, headingSource: 'facing', faced: true });
  });

  it('a pinned heading wins over the door and the facing, and a junk one fails loudly', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 5000, walkHeading: 1.05 });
    env.player.facing = 0.5;
    env.world.entities.set(7, { templateId: 'dungeon_door', pos: { x: 101, z: 0 } });
    arrive(env);
    const look = walkToEnd(env);
    expect(look).toMatchObject({ heading: 1.05, headingSource: 'pinned', faced: true });
    const bad = makeEnv({ controller: true });
    expect(() => bad.install({ graceMs: 0, walkHeading: 'east' })).toThrow(/walkHeading/);
  });

  it('a stalled walk turns (+90 deg) and then covers the distance', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 5000 });
    env.player.facing = 0;
    env.blocked = (h) => Math.abs(h) < 0.1; // a wall straight ahead
    arrive(env);
    const look = walkToEnd(env);
    expect(look.turns).toHaveLength(1);
    expect(look.turns[0].heading).toBeCloseTo(Math.PI / 2, 9);
    expect(look.turns[0].atMs - look.orbitEndAtMs).toBeGreaterThanOrEqual(750);
    expect(look.turns[0].walkedYd).toBe(0);
    expect(look.walkedYd).toBeGreaterThanOrEqual(60);
    expect(look.walkEndAtMs - look.orbitEndAtMs).toBeLessThan(5000); // ended on distance
  });

  it('a walk blocked every way turns at most walkTurns times (+90, -90, 180) and covers 0', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 4000 });
    env.player.facing = 1;
    env.blocked = () => true;
    arrive(env);
    const look = walkToEnd(env);
    expect(look.turns.map((x) => x.heading)).toEqual([
      1 + Math.PI / 2,
      1 - Math.PI / 2,
      1 + Math.PI,
    ]);
    expect(look.walkedYd).toBe(0);
    expect(look.walkEndAtMs - look.orbitEndAtMs).toBeGreaterThanOrEqual(4000);
  });

  it('without a controller seam the heading is recorded but never applied or turned', () => {
    const env = makeEnv();
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 1000 });
    env.player.facing = 0.25;
    env.runSpeedYdPerFrame = 0;
    arrive(env);
    const look = walkToEnd(env);
    expect(look).toMatchObject({ heading: 0.25, headingSource: 'facing', faced: false });
    expect(look.turns).toEqual([]);
    expect(env.calls.some((c) => c[0] === 'face')).toBe(false);
  });

  it('stop() mid-walk releases the facing override', () => {
    const env = makeEnv({ controller: true });
    env.install({ graceMs: 0, orbitMs: 100, walkMaxMs: 5000 });
    env.player.facing = 0;
    arrive(env);
    for (let i = 0; i < 30; i++) env.frame(10);
    expect(env.probe().state().look.phase).toBe('walk');
    expect(env.facing).toBe(0);
    env.probe().stop();
    expect(env.facing).toBeNull();
  });
});

describe('installArrivalProbe nearDungeonExit', () => {
  const enter = (env) => {
    env.probe().begin({ type: 'enterDungeon', dungeonId: 'hollow_crypt' });
    env.frame(10);
    env.player.pos = { x: 5000, z: 0 };
    env.frames(3, 10);
  };

  it('true when a dungeon_exit stands within exitNearYd of the arrival point, else false', () => {
    const near = makeEnv({ online: true });
    near.install({ graceMs: 0 });
    near.world.entities.set(1, { templateId: 'dungeon_exit', pos: { x: 5039, z: 0 } });
    enter(near);
    expect(near.probe().state()).toMatchObject({ nearDungeonExit: true, dungeonExitYd: 39 });

    const far = makeEnv({ online: true });
    far.install({ graceMs: 0 });
    far.world.entities.set(1, { templateId: 'dungeon_exit', pos: { x: 5041, z: 0 } });
    far.world.entities.set(2, { templateId: 'dungeon_door', pos: { x: 5001, z: 0 } });
    enter(far);
    expect(far.probe().state()).toMatchObject({ nearDungeonExit: false, dungeonExitYd: 41 });

    const none = makeEnv({ online: true });
    none.install({ graceMs: 0 });
    enter(none);
    expect(none.probe().state()).toMatchObject({ nearDungeonExit: false, dungeonExitYd: null });
  });

  it('null when the entity table cannot be read, and null on every other step', () => {
    const unreadable = makeEnv();
    unreadable.install({ graceMs: 0 });
    unreadable.world.entities = null;
    enter(unreadable);
    expect(unreadable.probe().state().anchor.state).toBe('ready');
    expect(unreadable.probe().state().nearDungeonExit).toBeNull();

    const teleport = makeEnv();
    teleport.install({ graceMs: 0 });
    teleport.world.entities.set(1, { templateId: 'dungeon_exit', pos: { x: 100, z: 0 } });
    teleport.probe().begin({ type: 'teleport', x: 100, z: 0 });
    teleport.frames(3, 10);
    expect(teleport.probe().state().anchor.state).toBe('ready');
    expect(teleport.probe().state().nearDungeonExit).toBeNull();
  });

  it('an exit mirrored after the anchor is picked up, and walking away never clears it', () => {
    const env = makeEnv({ online: true });
    env.install({ graceMs: 0 });
    enter(env);
    expect(env.probe().state().nearDungeonExit).toBe(false);
    env.world.entities.set(1, { templateId: 'dungeon_exit', pos: { x: 5010, z: 0 } });
    env.frames(60, 10); // past the 500 ms re-read
    expect(env.probe().state().nearDungeonExit).toBe(true);
    env.player.pos = { x: 5200, z: 0 }; // the look-around walk carries the player away
    env.frames(60, 10);
    expect(env.probe().state()).toMatchObject({ nearDungeonExit: true, dungeonExitYd: 10 });
  });
});

describe('page expression builders', () => {
  const evalIn = (expression, sandbox) => {
    const ctx = { ...sandbox };
    if (!ctx.window) ctx.window = ctx;
    return vm.runInNewContext(expression, ctx);
  };

  it('step-took: each step type reads its own proof', () => {
    const game = (pos, delveRun = null) => ({
      __game: { world: { player: { pos }, delveRun } },
    });
    const pre = { pos: { x: 0, z: 0 } };
    expect(
      evalIn(
        buildStepTookExpression({ type: 'teleport', x: 10, z: 10 }, pre),
        game({ x: 10, z: 12.9 }),
      ),
    ).toBe(true);
    expect(
      evalIn(
        buildStepTookExpression({ type: 'teleport', x: 10, z: 10 }, pre),
        game({ x: 10, z: 13 }),
      ),
    ).toBe(false);
    expect(
      evalIn(buildStepTookExpression({ type: 'teleportToExit' }, pre), game({ x: 1, z: 0 })),
    ).toBe(true);
    expect(
      evalIn(buildStepTookExpression({ type: 'teleportToExit' }, pre), game({ x: 0.9, z: 0 })),
    ).toBe(false);
    expect(
      evalIn(
        buildStepTookExpression({ type: 'enterDelve' }, pre),
        game({ x: 0, z: 0 }, { delveId: 'a' }),
      ),
    ).toBe(true);
    expect(evalIn(buildStepTookExpression({ type: 'enterDelve' }, pre), game({ x: 0, z: 0 }))).toBe(
      false,
    );
    expect(
      evalIn(buildStepTookExpression({ type: 'enterDungeon' }, pre), game({ x: 30, z: 0 })),
    ).toBe(true);
    expect(
      evalIn(buildStepTookExpression({ type: 'enterDungeon' }, pre), game({ x: 29.9, z: 0 })),
    ).toBe(false);
    expect(evalIn(buildStepTookExpression({ type: 'swim' }, pre), game({ x: 99, z: 0 }))).toBe(
      false,
    );
    expect(evalIn(buildStepTookExpression({ type: 'teleport', x: 0, z: 0 }, pre), {})).toBe(false);
  });

  it('quiet-wait: the last transition must be a reveal, aged from the later of reveal and step', () => {
    const run = (transitions, now, needMs, since) =>
      evalIn(buildQuietWaitExpression(needMs, since), {
        performance: { now: () => now },
        window: { __wocPostLoad: { anchorState: () => ({ transitions }) } },
      });
    // vm sandboxes expose `window` only when given; the expression reads window.__wocPostLoad
    expect(run([{ atMs: 100, event: 'reveal' }], 13100, 13000, 0)).toBe(true);
    expect(run([{ atMs: 100, event: 'reveal' }], 13099, 13000, 0)).toBe(false);
    expect(run([{ atMs: 100, event: 'cover-up' }], 99999, 13000, 0)).toBe(false); // curtain up
    expect(run([{ atMs: 100, event: 'reveal' }], 13100, 13000, 5000)).toBe(false); // step is younger
    expect(run([], 13000, 13000, 0)).toBe(true);
  });

  it('done-expression forwards the config to the probe', () => {
    let seen = null;
    const out = evalIn(buildArrivalDoneExpression({ needMs: 5, marginMs: 3, lookAround: true }), {
      window: {
        __wocArrival: {
          isDone: (cfg) => {
            seen = cfg;
            return true;
          },
        },
      },
    });
    expect(out).toBe(true);
    expect(seen).toEqual({ needMs: 5, marginMs: 3, lookAround: true });
  });
});

describe('installArrivalProbe source', () => {
  it('is a plain function (stringifiable) taking the anchor rule as an argument', () => {
    expect(installArrivalProbe.length).toBe(2);
    expect(buildArrivalProbeExpression({}, chooseArrivalAnchor)).toContain(
      'function chooseArrivalAnchor',
    );
  });
});
