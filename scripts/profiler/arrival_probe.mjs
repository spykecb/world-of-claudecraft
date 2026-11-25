// Page half of the arrival bench. `installArrivalProbe` is stringified into the page (it is
// handed `chooseArrivalAnchor` as an argument, so its body references NOTHING outside itself;
// tests/arrival_probe.test.mjs pins that by running it in a vm with no module scope).
//
// What it does, all on the page performance.now() clock:
//   - run(step): execute one arrival step (teleport, enter/leave delve, enter/leave dungeon) or an
//     unmeasured setup step, offline or online, through window.__game only;
//   - begin(step, opts): the SAME call takes the mark (transferAt), snapshots the state before,
//     resets the perf ring, starts the per-frame change watcher and issues the command;
//   - the watcher records the first change (delveRun identity, dungeonEntrySeq, a position jump)
//     and decides the observed anchor with the pure rule the summary uses afterwards;
//   - the look-around (optional) starts at that anchor: a camera orbit while standing still, then
//     a forward walk, with the gpuPrep live-program events read only at the segment boundaries.
// Read-only apart from the movement intent, the camera yaw and the dev commands the step names.

import {
  ARRIVAL_CURTAIN_GRACE_MS,
  ARRIVAL_JUMP_YD,
  LOOK_AROUND_DEFAULTS,
} from './arrival_core.mjs';

/**
 * The page's thresholds, assembled from the ONE source (arrival_core). The page function itself
 * carries no literal defaults (it must stay self-contained); buildArrivalProbeExpression merges
 * these under whatever options the caller passes and the page refuses an invalid value.
 */
export const ARRIVAL_PROBE_DEFAULTS = Object.freeze({
  jumpYd: ARRIVAL_JUMP_YD,
  graceMs: ARRIVAL_CURTAIN_GRACE_MS,
  orbitMs: LOOK_AROUND_DEFAULTS.orbitMs,
  walkYd: LOOK_AROUND_DEFAULTS.walkYd,
  walkMaxMs: LOOK_AROUND_DEFAULTS.walkMaxMs,
});

export function installArrivalProbe(options, chooseAnchor) {
  const g = globalThis;
  if (g.__wocArrival) return;
  const o = options && typeof options === 'object' ? options : {};
  // every threshold arrives in the options (buildArrivalProbeExpression fills the shared
  // defaults); an invalid one fails loudly rather than silently measuring with another value
  const finite = (name) => {
    const v = o[name];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`arrival probe: option ${name} must be a finite number, got ${String(v)}`);
    }
    return v;
  };
  const positive = (name) => {
    const v = finite(name);
    if (!(v > 0)) throw new Error(`arrival probe: option ${name} must be positive, got ${v}`);
    return v;
  };
  const jumpYd = positive('jumpYd');
  const graceMs = finite('graceMs');
  if (graceMs < 0) throw new Error(`arrival probe: option graceMs must be >= 0, got ${graceMs}`);
  const orbitMs = positive('orbitMs');
  const walkYd = positive('walkYd');
  const walkMaxMs = positive('walkMaxMs');
  const now = () => g.performance.now();

  const world = () => g.__game?.world ?? g.__game?.sim ?? null;
  const online = () => g.__game?.online ?? null;
  const isOnline = () => Boolean(g.__game?.online);
  const player = () => world()?.player ?? null;
  const delveKey = () => {
    try {
      const run = world()?.delveRun;
      return run ? `${run.delveId}:${run.tierId}:${run.slot}` : null;
    } catch {
      return null;
    }
  };
  const snapshot = () => {
    const p = player();
    const input = g.__game?.input;
    let modal = false;
    try {
      modal = Boolean(g.__game?.hud?.isModalOpen?.());
    } catch {
      modal = false;
    }
    return {
      atMs: now(),
      pos: p ? { x: p.pos.x, z: p.pos.z } : null,
      delveRunKey: delveKey(),
      dungeonEntrySeq: p && Number.isFinite(p.dungeonEntrySeq) ? p.dungeonEntrySeq : null,
      suspended: Boolean(input?.suspendMovement),
      modal,
    };
  };

  // The gpuPrep escape ring, read ONLY at boundaries (perfStats is heavy): the live-program and
  // arrival events with their own clock, plus the lifetime counters and the ring's total and
  // dropped. The ring holds 160 events, so a long gap between reads can lose events: the summary
  // compares the counter's rise with the events seen. The read cost is recorded.
  const gpuReads = [];
  const readGpuPrep = (label) => {
    const t0 = now();
    let rec = {
      label,
      atMs: t0,
      ok: false,
      liveProgram: null,
      arrival: null,
      total: null,
      dropped: null,
      events: [],
    };
    try {
      const gp = g.__game?.renderer?.perfStats?.()?.gpuPrep;
      const snap = gp?.events ?? gp ?? null;
      const events = [];
      for (const ev of snap?.events ?? []) {
        if (ev && (ev.kind === 'live-program' || ev.kind === 'arrival')) {
          events.push({
            kind: ev.kind,
            key: String(ev.key ?? '').slice(0, 240),
            atMs: ev.atMs,
            ageMs: ev.ageMs ?? null,
          });
        }
      }
      rec = {
        label,
        atMs: t0,
        ok: Boolean(snap),
        liveProgram: Number.isFinite(snap?.counts?.['live-program'])
          ? snap.counts['live-program']
          : null,
        arrival: Number.isFinite(snap?.counts?.arrival) ? snap.counts.arrival : null,
        // the ring's lifetime total and how many fell out of it: with the counters, what the
        // summary needs to flag a read that lost live-program events (gpuPrepTruncation)
        total: Number.isFinite(snap?.total) ? snap.total : null,
        dropped: Number.isFinite(snap?.dropped) ? snap.dropped : null,
        events,
      };
    } catch {
      // perfStats missing or throwing: the read is reported as not ok
    }
    rec.costMs = now() - t0;
    gpuReads.push(rec);
    return rec;
  };

  // One arrival or setup step. Returns { ok, info }; never throws.
  const run = (step) => {
    try {
      const w = world();
      const p = player();
      const on = online();
      switch (step?.type) {
        case 'level':
          if (isOnline()) on.devCmd({ cmd: 'dev_level', level: step.level });
          else w.setPlayerLevel(step.level);
          return { ok: true };
        case 'teleport':
          if (isOnline()) {
            on.devCmd({ cmd: 'dev_teleport', x: step.x, z: step.z });
          } else {
            p.pos.x = step.x;
            p.pos.z = step.z;
            if (p.prevPos) p.prevPos = { ...p.pos };
          }
          return { ok: true };
        case 'teleportToExit': {
          // the dungeon_exit ground object is within the instance; stand beside it (< 8 yd)
          let best = null;
          let bestD = Infinity;
          for (const e of w.entities.values()) {
            if (e.templateId !== 'dungeon_exit') continue;
            const d = Math.hypot(e.pos.x - p.pos.x, e.pos.z - p.pos.z);
            if (d < bestD) {
              best = e;
              bestD = d;
            }
          }
          if (!best) return { ok: false, info: 'no dungeon_exit entity mirrored' };
          return run({ type: 'teleport', x: best.pos.x + 2, z: best.pos.z });
        }
        case 'enterDelve':
          w.enterDelve(step.delveId, step.tierId);
          return { ok: true };
        case 'leaveDelve':
          w.leaveDelve();
          return { ok: true };
        case 'enterDungeon':
          w.enterDungeon(step.dungeonId);
          return { ok: true };
        case 'leaveDungeon':
          w.leaveDungeon();
          return { ok: true };
        default:
          return { ok: false, info: `unknown step ${step?.type}` };
      }
    } catch (error) {
      return { ok: false, info: String(error?.message ?? error) };
    }
  };

  // Known entry overlays only (the harness's own traversal rule): a first-run prompt must not
  // hold movement mid look-around. Anything else stays visible and is reported as a blocker.
  const dismissOverlays = () => {
    let count = 0;
    for (const selector of ['button.tut-skip', '.camera-prompt-confirm']) {
      const button = g.document?.querySelector?.(selector);
      if (button && g.getComputedStyle(button).display !== 'none') {
        button.click();
        count++;
      }
    }
    return count;
  };

  const st = {
    transferAtMs: null,
    before: null,
    commandResult: null,
    detections: [],
    anchor: null,
    afterAnchor: null,
    look: null,
    lookEnabled: false,
    frames: 0,
    lastPos: null,
    lastKey: null,
    lastSeq: null,
    running: false,
  };
  let rafId = 0;
  let stopped = false;
  const input = () => g.__game?.input;

  const recordDetection = (kind, atMs) => {
    st.detections.push({ kind, atMs });
  };
  const firstDetection = () => {
    let best = null;
    for (const d of st.detections) if (best === null || d.atMs < best.atMs) best = d;
    return best;
  };

  const startLook = (atMs) => {
    const p = player();
    const inp = input();
    st.look = {
      startAtMs: atMs,
      phase: 'orbit',
      yaw0: inp ? inp.camYaw : null,
      startPos: p ? { x: p.pos.x, z: p.pos.z } : null,
      orbitEndAtMs: null,
      walkStartPos: null,
      walkEndAtMs: null,
      walkEndPos: null,
      blockers: null,
      moveError: null,
    };
    readGpuPrep('look-start');
  };

  const stepLook = (t) => {
    const look = st.look;
    if (!look || look.phase === 'done') return;
    const inp = input();
    const p = player();
    if (!inp || !p) return;
    if (look.phase === 'orbit') {
      const el = t - look.startAtMs;
      inp.camYaw = look.yaw0 + 2 * Math.PI * Math.min(1, el / orbitMs);
      if (el >= orbitMs) {
        look.orbitEndAtMs = t;
        look.phase = 'walk';
        look.walkStartPos = { x: p.pos.x, z: p.pos.z };
        const snap = snapshot();
        look.blockers = { suspended: snap.suspended, modal: snap.modal };
        readGpuPrep('orbit-end');
        try {
          inp.setTouchMove({ forward: true, back: false, strafeLeft: false, strafeRight: false });
        } catch (error) {
          look.moveError = String(error?.message ?? error);
        }
      }
      return;
    }
    // walk
    const walked = Math.hypot(p.pos.x - look.walkStartPos.x, p.pos.z - look.walkStartPos.z);
    if (walked >= walkYd || t - look.orbitEndAtMs >= walkMaxMs) {
      try {
        inp.clearTouchMove();
      } catch {
        // the walk is over either way
      }
      look.walkEndAtMs = t;
      look.walkEndPos = { x: p.pos.x, z: p.pos.z };
      look.phase = 'done';
      readGpuPrep('walk-end');
    }
  };

  const onFrame = () => {
    if (!st.running) return;
    rafId = g.requestAnimationFrame(onFrame);
    const t = now();
    st.frames++;
    const p = player();
    if (p && st.transferAtMs !== null) {
      if (st.lastPos && Math.hypot(p.pos.x - st.lastPos.x, p.pos.z - st.lastPos.z) >= jumpYd) {
        recordDetection('position-jump', t);
      }
      st.lastPos = { x: p.pos.x, z: p.pos.z };
      // the identity reads are cheap property reads and run EVERY frame: a throttled read
      // could stamp a change up to two frames late, shifting the anchor of a curtain-less arrival
      const key = delveKey();
      if (key !== st.lastKey) {
        recordDetection('delve-run', t);
        st.lastKey = key;
      }
      const seq = Number.isFinite(p.dungeonEntrySeq) ? p.dungeonEntrySeq : null;
      if (seq !== st.lastSeq) {
        if (st.lastSeq !== null || seq !== null) recordDetection('dungeon-entry-seq', t);
        st.lastSeq = seq;
      }
    }
    if (st.anchor?.state !== 'ready' && st.transferAtMs !== null) {
      const transitions = g.__wocPostLoad?.anchorState?.().transitions ?? [];
      // detections in one frame arrive in priority order; the earliest atMs wins
      st.anchor = chooseAnchor(transitions, st.transferAtMs, firstDetection(), t, graceMs);
      if (st.anchor.state === 'ready') {
        st.afterAnchor = snapshot();
        if (st.lookEnabled && !st.look) startLook(t);
      }
    }
    stepLook(t);
  };

  const begin = (step, opts) => {
    const lookEnabled = Boolean(opts?.lookAround);
    // the unmeasured reads happen BEFORE the mark
    st.before = snapshot();
    readGpuPrep('before');
    st.lastPos = st.before.pos ? { ...st.before.pos } : null;
    st.lastKey = st.before.delveRunKey;
    st.lastSeq = st.before.dungeonEntrySeq;
    st.lookEnabled = lookEnabled;
    st.running = true;
    // mark, perf reset and the command in one synchronous turn: nothing renders in between
    st.transferAtMs = now();
    try {
      g.__game?.perf?.reset?.();
    } catch {
      // a missing reset only affects the busy attribution
    }
    st.commandResult = step ? run(step) : { ok: true, info: 'no command (page load)' };
    rafId = g.requestAnimationFrame(onFrame);
    return { transferAtMs: st.transferAtMs, before: st.before, command: st.commandResult };
  };

  // Login: the anchor is a reveal the harness only sees after the fact; start the look-around now.
  const startLookNow = () => {
    st.lookEnabled = true;
    st.running = true;
    st.transferAtMs = st.transferAtMs ?? now();
    if (!rafId) rafId = g.requestAnimationFrame(onFrame);
    if (!st.look) startLook(now());
    return st.look.startAtMs;
  };

  const state = () => ({
    transferAtMs: st.transferAtMs,
    before: st.before,
    command: st.commandResult,
    detections: st.detections,
    anchor: st.anchor,
    afterAnchor: st.afterAnchor,
    look: st.look,
    gpuPrep: gpuReads,
    frames: st.frames,
    nowMs: now(),
  });

  const stop = () => {
    if (!stopped) {
      stopped = true;
      st.running = false;
      try {
        input()?.clearTouchMove?.();
      } catch {
        // best effort
      }
      if (rafId && typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(rafId);
      readGpuPrep('end');
    }
    return state();
  };

  // The run is complete: the anchor is needMs old (skipped for a login, whose anchor the harness
  // owns) and, with a look-around, the walk ended at least marginMs ago.
  const isDone = (cfg) => {
    const t = now();
    if (cfg?.checkAnchor !== false) {
      const a = st.anchor;
      if (!a || a.state !== 'ready' || t - a.atMs < cfg.needMs) return false;
    }
    if (cfg?.lookAround) {
      const look = st.look;
      if (!look || look.phase !== 'done' || t - look.walkEndAtMs < cfg.marginMs) return false;
    }
    return true;
  };

  g.__wocArrival = { run, begin, startLookNow, dismissOverlays, snapshot, state, stop, isDone };
}

/** The expression `page.evaluate` runs to install the probe (the pure anchor rule rides along). */
export function buildArrivalProbeExpression(options, chooseAnchor) {
  const merged = { ...ARRIVAL_PROBE_DEFAULTS, ...(options ?? {}) };
  return `(${installArrivalProbe.toString()})(${JSON.stringify(merged)}, ${chooseAnchor.toString()});`;
}

/**
 * Page-side predicate (expression): the run is complete (see isDone in the probe). cfg:
 * { needMs, marginMs, lookAround, checkAnchor } (checkAnchor false for a login).
 */
export function buildArrivalDoneExpression(cfg) {
  return `Boolean(window.__wocArrival?.isDone(${JSON.stringify(cfg)}))`;
}

/**
 * Page-side predicate (expression): no curtain is up and the last reveal, or sinceAtMs when that
 * is later (the moment the previous setup step was issued), is at least needMs old, i.e. the
 * step has fully settled. A curtain-less step (a delve enter) is covered by sinceAtMs.
 */
export function buildQuietWaitExpression(needMs, sinceAtMs = 0) {
  return `(() => {
  const c = window.__wocPostLoad;
  if (!c) return false;
  const tr = c.anchorState().transitions;
  const last = tr.length > 0 ? tr[tr.length - 1] : null;
  if (last && last.event !== 'reveal') return false;
  return performance.now() - Math.max(last ? last.atMs : 0, ${Number(sinceAtMs)}) >= ${Number(needMs)};
})()`;
}

/**
 * Page-side predicate (expression): the unmeasured setup step took effect. `pre` is the probe
 * snapshot taken just before the step. teleport: the player stands within 3 yd of the target
 * (online this is the server's ack); teleportToExit: the player moved; enterDelve: a delve run
 * exists; enterDungeon: the player moved at least 30 yd; leaveDelve / leaveDungeon: the run is
 * gone / the player moved at least 30 yd. An unknown step is never "took".
 */
export function buildStepTookExpression(step, pre) {
  return `(() => {
  const g = window.__game;
  const w = g && (g.world ?? g.sim);
  const p = w && w.player;
  if (!p) return false;
  const step = ${JSON.stringify(step)};
  const pre = ${JSON.stringify(pre ?? null)};
  const moved = pre && pre.pos ? Math.hypot(p.pos.x - pre.pos.x, p.pos.z - pre.pos.z) : 0;
  switch (step.type) {
    case 'teleport':
      return Math.hypot(p.pos.x - step.x, p.pos.z - step.z) < 3;
    case 'teleportToExit':
      return moved >= 1;
    case 'enterDelve':
      return Boolean(w.delveRun);
    case 'leaveDelve':
      return !w.delveRun;
    case 'enterDungeon':
    case 'leaveDungeon':
      return moved >= ${ARRIVAL_PROBE_DEFAULTS.jumpYd};
    default:
      return false;
  }
})()`;
}
