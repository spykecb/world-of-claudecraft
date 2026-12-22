import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EntryDetailHorizonAdmission } from '../src/render/entry_detail_horizon';
import {
  advanceEntryDetailHorizon,
  createEntryDetailHorizonState,
  ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES,
  ENTRY_DETAIL_HORIZON_FAR_HEADROOM_MS,
  ENTRY_DETAIL_HORIZON_HEADROOM_MS,
  ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS,
  ENTRY_DETAIL_HORIZON_SHED_FRAMES,
  ENTRY_DETAIL_HORIZON_SHED_MS,
  ENTRY_DETAIL_HORIZON_STABLE_FRAMES,
  ENTRY_DETAIL_HORIZON_STEPS,
  entryDetailHorizonRemainingSteps,
  entrySceneryCullFar,
} from '../src/render/entry_detail_horizon_core';
import { REVEAL_GRACE_S } from '../src/render/render_budget';
import { sceneryFar } from '../src/render/scenery_detail';

describe('entry detail horizon admission', () => {
  it('starts with a useful near field rather than the full 700-yard detail bill', () => {
    expect(createEntryDetailHorizonState(700)).toEqual({
      cap: ENTRY_DETAIL_HORIZON_STEPS[0],
      step: 0,
      stableFrames: 0,
      complete: false,
    });
  });

  it('does not expand for elapsed time alone: compile, terrain and frame headroom must agree', () => {
    const initial = createEntryDetailHorizonState(700);
    const blocked = [
      { compileReady: false, terrainReadyFar: 700, frameMs: 10 },
      { compileReady: true, terrainReadyFar: ENTRY_DETAIL_HORIZON_STEPS[1] - 1, frameMs: 10 },
      {
        compileReady: true,
        terrainReadyFar: 700,
        frameMs: ENTRY_DETAIL_HORIZON_HEADROOM_MS + 1,
      },
    ];
    for (const input of blocked) {
      let state = initial;
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 3; i++) {
        state = advanceEntryDetailHorizon(state, { ...input, targetFar: 700 });
      }
      expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
    }
  });

  it('opens one ring only after consecutive healthy frames, then reaches the target monotonically', () => {
    let state = createEntryDetailHorizonState(700);
    const seen = [state.cap];
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES - 1; i++) {
      state = advanceEntryDetailHorizon(state, {
        targetFar: 700,
        compileReady: true,
        terrainReadyFar: 700,
        frameMs: 12,
      });
    }
    expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
    state = advanceEntryDetailHorizon(state, {
      targetFar: 700,
      compileReady: true,
      terrainReadyFar: 700,
      frameMs: 12,
    });
    expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[1]);

    while (!state.complete) {
      state = advanceEntryDetailHorizon(state, {
        targetFar: 700,
        compileReady: true,
        terrainReadyFar: 700,
        frameMs: 12,
      });
      seen.push(state.cap);
    }
    expect(state.cap).toBe(700);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
  });

  it('clamps the ladder to a smaller atmospheric target', () => {
    let state = createEntryDetailHorizonState(310);
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES; i++) {
      state = advanceEntryDetailHorizon(state, {
        targetFar: 310,
        compileReady: true,
        terrainReadyFar: 700,
        frameMs: 10,
      });
    }
    expect(state.cap).toBe(310);
    expect(state.complete).toBe(true);
  });

  it('arms before presentation and reports why each ring is still held', () => {
    let nowMs = 100;
    const admission = new EntryDetailHorizonAdmission(700, () => nowMs);

    expect(admission.snapshot()).toMatchObject({ active: false, cap: 700, holdReason: 'inactive' });
    expect(admission.arm(700, true)).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
    expect(admission.snapshot()).toMatchObject({
      active: true,
      cap: ENTRY_DETAIL_HORIZON_STEPS[0],
      nextCap: ENTRY_DETAIL_HORIZON_STEPS[1],
      armedAtMs: 100,
      holdReason: 'stabilizing',
      transitions: [],
    });

    admission.advanceFromFrame(
      true,
      700,
      [{ id: 'scene:0', submittedAtMs: 1, settledAtMs: null, failedAtMs: null }],
      700,
      10,
    );
    expect(admission.snapshot().holdReason).toBe('compile-debt');

    nowMs = 250;
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES; i++) {
      admission.advanceFromFrame(true, 700, [], 700, 10);
    }
    expect(admission.snapshot()).toMatchObject({
      cap: ENTRY_DETAIL_HORIZON_STEPS[1],
      holdReason: 'advanced',
      transitions: [
        { from: ENTRY_DETAIL_HORIZON_STEPS[0], to: ENTRY_DETAIL_HORIZON_STEPS[1], atMs: 250 },
      ],
    });
  });

  it('exposes O(1) getters that track arm, hold reasons and completion', () => {
    const admission = new EntryDetailHorizonAdmission(700);
    expect(admission.isActive()).toBe(false);
    expect(admission.currentHoldReason()).toBe('inactive');

    admission.arm(700, true);
    expect(admission.isActive()).toBe(true);
    expect(admission.currentHoldReason()).toBe('stabilizing');

    admission.advanceFromFrame(
      true,
      700,
      [{ id: 'scene:0', submittedAtMs: 1, settledAtMs: null, failedAtMs: null }],
      700,
      10,
    );
    expect(admission.isActive()).toBe(true);
    expect(admission.currentHoldReason()).toBe('compile-debt');

    // Terrain behind the next ring holds it for the terrain reason.
    admission.advanceFromFrame(true, 700, [], 0, 10);
    expect(admission.currentHoldReason()).toBe('terrain');

    // Healthy frames walk the rings out until the horizon completes.
    for (
      let i = 0;
      i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * ENTRY_DETAIL_HORIZON_STEPS.length;
      i++
    ) {
      admission.advanceFromFrame(true, 700, [], 700, 10);
    }
    expect(admission.isActive()).toBe(false);
    // The final ring opening is what completed it, so the last reason stays 'advanced'.
    expect(admission.currentHoldReason()).toBe('advanced');
    expect(admission.isActive()).toBe(admission.snapshot().active);
    expect(admission.currentHoldReason()).toBe(admission.snapshot().holdReason);

    // A disarm (feature off) returns both to the inactive reading.
    admission.arm(700, true);
    expect(admission.isActive()).toBe(true);
    admission.arm(700, false);
    expect(admission.isActive()).toBe(false);
    expect(admission.currentHoldReason()).toBe('inactive');

    // A target no wider than the first ring completes at arm time.
    const narrow = new EntryDetailHorizonAdmission(ENTRY_DETAIL_HORIZON_STEPS[0]);
    narrow.arm(ENTRY_DETAIL_HORIZON_STEPS[0], true);
    expect(narrow.isActive()).toBe(false);
    expect(narrow.currentHoldReason()).toBe('complete');
  });

  it('does not inspect compile lifecycle records after the entry horizon is inactive', () => {
    const admission = new EntryDetailHorizonAdmission(700);
    const records = new Proxy([] as never[], {
      get() {
        throw new Error('inactive horizon scanned compile records');
      },
    });

    expect(admission.advanceFromFrame(true, 700, records, 700, 16)).toBe(700);
    expect(admission.snapshot().holdReason).toBe('inactive');
  });

  it('accepts a healthy externally paced 30 Hz display as frame headroom', () => {
    let state = createEntryDetailHorizonState(700);
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES; i++) {
      state = advanceEntryDetailHorizon(state, {
        targetFar: 700,
        compileReady: true,
        terrainReadyFar: 700,
        frameMs: 1000 / 30,
        externallyPaced: true,
      });
    }
    expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[1]);
  });

  it('requires high-refresh headroom to expand beyond 360 yards and sheds back to 360 yards under sustained load', () => {
    const admission = new EntryDetailHorizonAdmission(700);
    admission.arm(700, true);
    // 17 ms (~58.8 FPS) opens the 240 -> 360 yd ring, then holds at 360 yd.
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 4; i++) {
      admission.advanceFromFrame(true, 700, null, 700, ENTRY_DETAIL_HORIZON_FAR_HEADROOM_MS + 4.5);
    }
    expect(admission.snapshot()).toMatchObject({
      active: true,
      cap: 360,
      sceneryCap: 360,
      holdReason: 'frame',
    });

    // High-refresh headroom (<= 12.5 ms) expands through 520 yd to 700 yd (complete).
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 2; i++) {
      admission.advanceFromFrame(true, 700, null, 700, 10);
    }
    expect(admission.snapshot()).toMatchObject({
      active: false,
      cap: 700,
      sceneryCap: null,
      holdReason: 'advanced',
    });

    // Returning to a heavy zone (> 18.5 ms) sheds 700 -> 520 -> 360 yd and floors at 360 yd
    // without touching compile records.
    const poisonRecords = new Proxy([] as never[], {
      get() {
        throw new Error('settled horizon scanned compile records during shed');
      },
    });
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES; i++) {
      admission.advanceFromFrame(true, 700, poisonRecords, 700, ENTRY_DETAIL_HORIZON_SHED_MS + 2);
    }
    expect(admission.snapshot()).toMatchObject({
      active: true,
      cap: 520,
      sceneryCap: 520,
      holdReason: 'frame',
    });
    for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES * 3; i++) {
      admission.advanceFromFrame(true, 700, poisonRecords, 700, ENTRY_DETAIL_HORIZON_SHED_MS + 2);
    }
    expect(admission.snapshot()).toMatchObject({
      active: true,
      cap: 360,
      sceneryCap: 360,
      holdReason: 'frame',
    });
  });

  describe('scenery cull far while the horizon expands', () => {
    const healthy = { targetFar: 700, compileReady: true, terrainReadyFar: 700, frameMs: 10 };
    const ringOne = (): ReturnType<typeof createEntryDetailHorizonState> => {
      let state = createEntryDetailHorizonState(700);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES; i++) {
        state = advanceEntryDetailHorizon(state, healthy);
      }
      return state;
    };

    it('pins the ring ladder the cap is read from', () => {
      expect([...ENTRY_DETAIL_HORIZON_STEPS]).toEqual([240, 360, 520, 700]);
    });

    it('caps a cull far wider than the ring the horizon has opened, at the CURRENT ring', () => {
      expect(entrySceneryCullFar(574, createEntryDetailHorizonState(700))).toBe(240);
      const advanced = ringOne();
      expect(advanced.cap).toBe(360);
      expect(entrySceneryCullFar(574, advanced)).toBe(360);
    });

    it('leaves a cull far already inside the ring alone', () => {
      expect(entrySceneryCullFar(230, createEntryDetailHorizonState(700))).toBe(230);
    });

    it('passes the cull far through once the horizon is complete', () => {
      const state = { ...createEntryDetailHorizonState(700), cap: 700, complete: true };
      expect(entrySceneryCullFar(950, state)).toBe(950);
    });

    it('caps on the admission only between arm and completion, following each ring', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      expect(admission.sceneryCullFar(574)).toBe(574);
      admission.arm(700, true);
      expect(admission.sceneryCullFar(574)).toBe(240);
      let frames = 0;
      while (admission.snapshot().cap === 240) {
        admission.advanceFromFrame(true, 700, null, 700, 10);
        expect(frames++).toBeLessThan(ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 2);
      }
      expect(admission.sceneryCullFar(574)).toBe(360);
      while (admission.snapshot().active) {
        admission.advanceFromFrame(true, 700, null, 700, 10);
        expect(frames++).toBeLessThan(ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 8);
      }
      expect(admission.sceneryCullFar(950)).toBe(950);
      admission.arm(700, false);
      expect(admission.sceneryCullFar(574)).toBe(574);
    });

    it('holds at the open ring on the frames the horizon cannot tick, and reports it', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      admission.arm(700, true);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 2; i++) {
        admission.advanceFromFrame(false, 700, null, 700, 10);
      }
      expect(admission.snapshot().cap).toBe(700);
      expect(admission.snapshot().sceneryCap).toBe(240);
      expect(admission.sceneryCullFar(574)).toBe(240);
      admission.arm(700, false);
      expect(admission.snapshot().sceneryCap).toBeNull();
    });

    it('preserves the entry admission cap through the scenery-distance adapter', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      expect(sceneryFar(admission, 574)).toBe(574);
      admission.arm(700, true);
      expect(sceneryFar(admission, 574)).toBe(240);
      expect(sceneryFar(admission, 120)).toBe(120);
    });

    it('composes scenery distance with the entry horizon at both frame sites', () => {
      const source = readFileSync('src/render/renderer.ts', 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      const prewarmStart = source.indexOf('private prewarmWorldFrame(');
      const prewarmFrame = source.slice(
        prewarmStart,
        source.indexOf('this.fish.update(', prewarmStart),
      );
      const liveStart = source.indexOf(
        'const sceneryFar = sceneryDetail.sceneryFar(this.entryDetailHorizon, fogFar);',
      );
      expect(liveStart).toBeGreaterThan(prewarmStart);
      const liveFrame = source.slice(liveStart, source.indexOf('this.fish.update(', liveStart));
      // The rebuilt towns (Eastbrook, Fenbridge, Highwatch) are one painter:
      // a loop over the town views at each frame site.
      const painters = ['this.propsView', 'town', 'this.foliage'];
      for (const painter of painters) {
        const inPrewarm = prewarmFrame.slice(prewarmFrame.indexOf(`${painter}.update(`));
        expect(inPrewarm.slice(0, inPrewarm.indexOf(');'))).toContain(
          'sceneryDetail.sceneryFar(this.entryDetailHorizon, fogFar)',
        );
        const inLive = liveFrame.slice(liveFrame.indexOf(`${painter}.update(`));
        expect(inLive.slice(0, inLive.indexOf(');'))).toContain('sceneryFar');
      }
      expect(prewarmFrame).toContain('for (const town of this.townViews) {');
      expect(liveFrame).toContain('for (const town of this.townViews) {');
      // Exactly the three painters, no raw fogFar left in their calls, at each site.
      expect(
        prewarmFrame.split('sceneryDetail.sceneryFar(this.entryDetailHorizon, fogFar)').length - 1,
      ).toBe(painters.length);
      expect(liveFrame.split('sceneryFar,').length - 1).toBe(painters.length);
      // Terrain keeps the wide cull far at both sites: the same literal call, twice
      // (the trailing focus is the player the zone build follows, not a far).
      const terrainCall =
        'this.terrainView.update(this.camera.position.x, this.camera.position.z, fogFar, focusX, focusZ);';
      expect(source.split(terrainCall).length - 1).toBe(2);
      expect(source).not.toContain(
        'this.terrainView.update(this.camera.position.x, this.camera.position.z, sceneryFar',
      );
    });
  });

  describe('covered ring walk (settle curtain up)', () => {
    // A curtain frame is paced to the GPU admission's cover ceiling.
    const COVER_FRAME_MS = 70;
    const covered = {
      targetFar: 700,
      compileReady: true,
      terrainReadyFar: 700,
      frameMs: COVER_FRAME_MS,
      covered: true,
    };

    it('pins the covered constants against the live ones they relax', () => {
      expect(ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES).toBe(2);
      expect(ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES).toBeLessThan(
        ENTRY_DETAIL_HORIZON_STABLE_FRAMES,
      );
      expect(ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS).toBe(REVEAL_GRACE_S * 1000);
    });

    it('steps every ring at 70 ms covered frames, one ring per confirming pair', () => {
      let state = createEntryDetailHorizonState(700);
      const caps = [state.cap];
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES * 3; i++) {
        state = advanceEntryDetailHorizon(state, covered);
        if (state.cap !== caps[caps.length - 1]) caps.push(state.cap);
      }
      expect(caps).toEqual([...ENTRY_DETAIL_HORIZON_STEPS]);
      expect(state.complete).toBe(true);
    });

    it('holds the same 70 ms frames uncovered: the live rule is unchanged', () => {
      let state = createEntryDetailHorizonState(700);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 4; i++) {
        state = advanceEntryDetailHorizon(state, { ...covered, covered: false });
      }
      expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
    });

    it('still gates every covered ring on compile and on terrain through the next ring', () => {
      for (const blocked of [
        { compileReady: false },
        { terrainReadyFar: ENTRY_DETAIL_HORIZON_STEPS[1] - 1 },
      ]) {
        let state = createEntryDetailHorizonState(700);
        for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 4; i++) {
          state = advanceEntryDetailHorizon(state, { ...covered, ...blocked });
        }
        expect(state.cap).toBe(ENTRY_DETAIL_HORIZON_STEPS[0]);
      }
      // Terrain built through 520 only: the walk stops at 520, not 700.
      let state = createEntryDetailHorizonState(700);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 4; i++) {
        state = advanceEntryDetailHorizon(state, { ...covered, terrainReadyFar: 520 });
      }
      expect(state.cap).toBe(520);
      expect(state.complete).toBe(false);
    });

    it('never sheds under the cover, even at frames far past the shed line', () => {
      let state = { cap: 700, step: 3, stableFrames: 0, complete: true };
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES * 4; i++) {
        state = advanceEntryDetailHorizon(state, { ...covered, frameMs: 250 });
      }
      expect(state).toEqual({ cap: 700, step: 3, stableFrames: 0, complete: true });
      let open = { cap: 520, step: 2, stableFrames: 0, complete: false };
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES * 4; i++) {
        open = advanceEntryDetailHorizon(open, { ...covered, frameMs: 250, terrainReadyFar: 520 });
      }
      expect(open.cap).toBe(520);
      // The same frames uncovered do shed: the waiver is the cover's alone.
      let live = { cap: 700, step: 3, stableFrames: 0, complete: true };
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES; i++) {
        live = advanceEntryDetailHorizon(live, { ...covered, covered: false, frameMs: 250 });
      }
      expect(live.cap).toBe(520);
    });

    it('counts the rings left, constant work, zero once complete', () => {
      expect(entryDetailHorizonRemainingSteps(createEntryDetailHorizonState(700), 700)).toBe(3);
      expect(entryDetailHorizonRemainingSteps(createEntryDetailHorizonState(310), 310)).toBe(1);
      expect(
        entryDetailHorizonRemainingSteps(
          { cap: 520, step: 2, stableFrames: 0, complete: false },
          700,
        ),
      ).toBe(1);
      expect(
        entryDetailHorizonRemainingSteps(
          { cap: 700, step: 3, stableFrames: 0, complete: true },
          700,
        ),
      ).toBe(0);
    });

    it('reads a covered hold as terrain or compile-debt, never frame, and walks to completion', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      expect(admission.remainingSteps()).toBe(0);
      admission.arm(700, true);
      expect(admission.remainingSteps()).toBe(3);
      const pending = [{ id: 'scene:0', submittedAtMs: 1, settledAtMs: null, failedAtMs: null }];
      admission.advanceFromFrame(true, 700, pending, 700, COVER_FRAME_MS, false, true);
      expect(admission.currentHoldReason()).toBe('compile-debt');
      admission.advanceFromFrame(true, 700, [], 300, COVER_FRAME_MS, false, true);
      expect(admission.currentHoldReason()).toBe('terrain');
      admission.advanceFromFrame(true, 700, [], 700, COVER_FRAME_MS, false, true);
      expect(admission.currentHoldReason()).toBe('stabilizing');
      let frames = 0;
      while (admission.isActive()) {
        admission.advanceFromFrame(true, 700, [], 700, COVER_FRAME_MS, false, true);
        expect(admission.currentHoldReason()).not.toBe('frame');
        expect(frames++).toBeLessThan(ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES * 3);
      }
      expect(admission.remainingSteps()).toBe(0);
      expect(admission.snapshot()).toMatchObject({ active: false, cap: 700, sceneryCap: null });
      expect(admission.snapshot().transitions.map((t) => t.to)).toEqual([360, 520, 700]);
    });

    it('waits for the visible scene only: hidden catalog units never hold a ring', () => {
      // A slow boot resumes the staged catalogs (props, great-tree, npcs...) as post-paint
      // debt. Counting them kept every ring shut to the cap in 6 of 21 logins.
      const catalog = ['props:0', 'great-tree:0', 'npcs:0', 'scenery:0'].map((id, i) => ({
        id,
        submittedAtMs: i === 0 ? 1 : null,
        settledAtMs: null,
        failedAtMs: null,
      }));
      const scene = { id: 'scene:3', submittedAtMs: null, settledAtMs: null, failedAtMs: null };
      const admission = new EntryDetailHorizonAdmission(700);
      admission.arm(700, true);
      const blocked = [...catalog, scene];
      admission.advanceFromFrame(true, 700, blocked, 700, COVER_FRAME_MS, false, true);
      expect(admission.currentHoldReason()).toBe('compile-debt');
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_COVERED_STABLE_FRAMES; i++) {
        admission.advanceFromFrame(true, 700, catalog, 700, COVER_FRAME_MS, false, true);
      }
      expect(admission.snapshot()).toMatchObject({ cap: 360, holdReason: 'advanced' });
    });

    it('a cap lift keeps the rings the curtain opened through the reveal grace', () => {
      // The horizon is still ACTIVE here (terrain holds the last ring), so the core itself
      // must honour the grace; a completed horizon never asks it.
      const admission = new EntryDetailHorizonAdmission(700);
      admission.arm(700, true);
      while (admission.snapshot().cap < 520) {
        admission.advanceFromFrame(true, 700, null, 520, COVER_FRAME_MS, false, true);
      }
      expect(admission.isActive()).toBe(true);
      const slowMs = ENTRY_DETAIL_HORIZON_SHED_MS + 30;
      const graceFrames = Math.floor(ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS / slowMs);
      for (let i = 0; i < graceFrames; i++) {
        expect(admission.advanceFromFrame(true, 700, null, 520, slowMs)).toBe(520);
      }
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES + 1; i++) {
        admission.advanceFromFrame(true, 700, null, 520, slowMs);
      }
      expect(admission.snapshot().cap).toBe(360);
    });

    it('hands a covered ring to the live rules at the reveal, after a grace of fed frame time', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      admission.arm(700, true);
      while (admission.isActive()) {
        admission.advanceFromFrame(true, 700, null, 700, COVER_FRAME_MS, false, true);
      }
      // The reveal's transient frames do not shed the ring the curtain opened.
      const slowMs = ENTRY_DETAIL_HORIZON_SHED_MS + 30;
      const graceFrames = Math.floor(ENTRY_DETAIL_HORIZON_REVEAL_GRACE_MS / slowMs);
      expect(graceFrames).toBeGreaterThan(ENTRY_DETAIL_HORIZON_SHED_FRAMES);
      for (let i = 0; i < graceFrames; i++) {
        expect(admission.advanceFromFrame(true, 700, null, 700, slowMs)).toBe(700);
      }
      expect(admission.isActive()).toBe(false);
      // Past the grace a genuinely slow box sheds exactly as before.
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES + 1; i++) {
        admission.advanceFromFrame(true, 700, null, 700, slowMs);
      }
      expect(admission.snapshot()).toMatchObject({ active: true, cap: 520, holdReason: 'frame' });
      // A fast box after the reveal stays complete.
      const fast = new EntryDetailHorizonAdmission(700);
      fast.arm(700, true);
      while (fast.isActive()) {
        fast.advanceFromFrame(true, 700, null, 700, COVER_FRAME_MS, false, true);
      }
      for (let i = 0; i < 200; i++) fast.advanceFromFrame(true, 700, null, 700, 8);
      expect(fast.snapshot()).toMatchObject({ active: false, cap: 700 });
    });

    it('an uncovered admission never enters the grace (live behaviour unchanged)', () => {
      const admission = new EntryDetailHorizonAdmission(700);
      admission.arm(700, true);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_STABLE_FRAMES * 4; i++) {
        admission.advanceFromFrame(true, 700, null, 700, 10);
      }
      expect(admission.isActive()).toBe(false);
      for (let i = 0; i < ENTRY_DETAIL_HORIZON_SHED_FRAMES; i++) {
        admission.advanceFromFrame(true, 700, null, 700, ENTRY_DETAIL_HORIZON_SHED_MS + 2);
      }
      expect(admission.snapshot().cap).toBe(520);
    });
  });
});
