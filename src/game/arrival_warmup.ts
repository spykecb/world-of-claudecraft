// The BLOCKING arrival: a teleport-sized jump (hearth, a dev teleport) into a zone
// the renderer has not built yet, and every dungeon, delve or rift door whatever
// the destination reads, keeps the classic loading screen up while the destination
// and its neighbourhood stream in, rather than dropping the player into a void (src/game/zone_transition.ts
// classifies which entries land here).
//
// The screen is a CURTAIN, so this module treats it as one, exactly like boot:
// it raises the arrival cover for the whole chain, which puts the GPU-prep
// queue on the cover admission rule (everything the camera is arriving at, no
// boot debt and no background warmers), then waits for the world around the
// player to SETTLE (load_settle.ts: the world-settle verdict, bounded by the
// cap, with the debt drained behind the arrival's own keys), and only then
// marks the reveal and lifts the screen. Without that wait the decor stayed
// hidden into the live frames after the lift and linked its programs there,
// which is the stall the curtain was there to hide in the first place.
//
// main.ts is a firewall: it owns the frame loop state (the input flag and the
// tick accumulator, restored through `onRevealed`) and nothing else here.

import {
  setArrivalEstablishingShot,
  setArrivalCover as setCoverDefault,
} from '../render/arrival_cover';
import type { LoadSettleArrival, LoadSettleOutcome } from './load_settle';
import type { RevealPath } from './post_reveal_hitch_core';
import { noteReveal, noteRevealWindowOver } from './post_reveal_hitches';

/** Waits for the world around the player to settle, or the cap
 *  (load_settle.ts createWorldSettleWait). The same policy online and offline,
 *  per the WoW model: the character is live on the server while the screen is
 *  up, and nothing about it changes. Never rejects. */
export type WorldSettleWait = (
  arrival: LoadSettleArrival,
  nearGroundOnly?: boolean,
) => Promise<LoadSettleOutcome | undefined>;

/** The loading-screen strings this chain renders. */
export type ArrivalWarmupTextKey =
  | 'loading.world'
  | 'loading.enteringWorld'
  | 'loading.rendererFailed';

/** The renderer slice a blocking arrival drives. */
export interface ArrivalWarmupRenderer {
  prepareZoneAt(
    x: number,
    z: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<unknown>;
  prepareZonesAround(
    x: number,
    z: number,
    radiusYd: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<unknown>;
  prewarmZoneAt(x: number, z: number): Promise<unknown>;
  markGpuHitchReveal(): void;
}

/** The loading-screen slice, all owned by main.ts. */
export interface ArrivalWarmupUi {
  showLoadingScreen(statusText: string): void;
  setLoadingProgressRange(done: number, total: number, from: number, to: number): void;
  setLoadingPercent(percent: number, statusText: string): void;
  hideLoadingScreen(): void;
  nextPaint(): Promise<void>;
  fatalOverlay(message: string): void;
}

export interface BlockingArrivalWarmupDeps {
  renderer: ArrivalWarmupRenderer;
  ui: ArrivalWarmupUi;
  /** The i18n lookup, narrowed to the keys this chain renders, so the module
   *  stays language-agnostic without widening main.ts's typed `t`. */
  t: (key: ArrivalWarmupTextKey, values?: Record<string, string | number>) => string;
  technicalErrorMessage: (error: unknown) => string;
  zoneX: number;
  zoneZ: number;
  /** Holds the screen until the world settles (paints the 96 to 100 band). */
  waitForSettle: WorldSettleWait;
  /** How far around the arrival point to stream behind the same screen. A
   *  rift exit passes a wider radius: the instance band sits outside the
   *  overworld, so the whole ring around the exit may have been evicted. */
  neighborRadiusYd: number;
  /** How the player got here, for the post-reveal telemetry (zone_warm_tracker.ts). */
  path?: RevealPath;
  /** Back on ground already drawn: the settle wait skips ground past the open ring. */
  nearGroundOnly?: boolean;
  /** A neighbour that fails to load is reported, not fatal (an instance edge): the settle
   *  verdict still counts it and the visible-zone lane retries it. */
  neighborsOptional?: boolean;
  /** The screen has lifted: restore input and reset the frame clock. */
  onRevealed: () => void;
  /** The chain is over, however it ended. Required: it carries main.ts's
   *  reentrancy guard (it clears the in-flight warmup), and a chain that
   *  forgot it would wedge every later arrival. */
  onSettled: () => void;
  /** Hold (true) or release (false) the world draw while the screen is up:
   *  held from the landing frame, released once the reveals have settled so
   *  the paint before the lift already shows the destination (see
   *  presentation_gate.ts, worldDrawHeld). Released again when the chain ends,
   *  however it ended, so a failed arrival never leaves the world undrawn.
   *  Required: it is the only release of the hold. */
  holdWorldDraw: (held: boolean) => void;
  /** Injected by tests; defaults to the real arrival cover. */
  setCover?: (active: boolean) => void;
}

/**
 * Run one blocking arrival. Returns the promise main.ts holds as its in-flight
 * warmup, so a second arrival cannot start on top of this one.
 */
export function runBlockingArrivalWarmup(deps: BlockingArrivalWarmupDeps): Promise<void> {
  const { renderer, ui, t, zoneX, zoneZ } = deps;
  const setCover = deps.setCover ?? setCoverDefault;
  // The raise sits in its own try: a synchronous throw out of it (a broken
  // loading screen, a broken cover) happens before the promise chain exists,
  // so nothing downstream would ever release the hold or drop the curtain.
  // Undo exactly what went up, then let the caller see the failure.
  let raised = false;
  let held = false;
  let settled: LoadSettleOutcome | undefined;
  noteRevealWindowOver();
  try {
    ui.showLoadingScreen(t('loading.world'));
    setCover(true);
    raised = true;
    // Marked BEFORE the call: a hold that threw halfway is still a hold that
    // may be up, and only what was raised is undone (a blind drop would
    // decrement the world-entry owner's cover depth instead of this chain's).
    held = true;
    deps.holdWorldDraw(true);
  } catch (err) {
    if (held) {
      try {
        deps.holdWorldDraw(false);
      } catch (releaseErr) {
        console.warn('Arrival world-draw release failed', releaseErr);
      }
    }
    if (raised) setCover(false);
    throw err;
  }
  return (
    ui
      .nextPaint()
      .then(() =>
        renderer.prepareZoneAt(zoneX, zoneZ, (done, total) =>
          ui.setLoadingProgressRange(done, total, 0, 55),
        ),
      )
      .then(() =>
        renderer
          .prepareZonesAround(zoneX, zoneZ, deps.neighborRadiusYd, (done, total) =>
            ui.setLoadingProgressRange(done, total, 55, 94),
          )
          .catch((err) => {
            if (!deps.neighborsOptional) throw err;
            console.warn('Arrival neighbour prepare failed', err);
          }),
      )
      // An arrival with no overworld neighbourhood at all (a dungeon or rift
      // interior, 99k yards off the strip) reports no progress above, so fill
      // the band explicitly rather than letting the bar sit at 55.
      .then(() => ui.setLoadingProgressRange(1, 1, 55, 94))
      .then(async () => {
        ui.setLoadingPercent(96, t('loading.enteringWorld'));
        try {
          await renderer.prewarmZoneAt(zoneX, zoneZ);
        } catch (err) {
          console.warn('Zone shader prewarm failed', err);
        }
        settled = await deps.waitForSettle('teleport', deps.nearGroundOnly);
        renderer.markGpuHitchReveal();
        deps.holdWorldDraw(false);
      })
      .then(() => ui.setLoadingPercent(100, t('loading.enteringWorld')))
      .then(() => ui.nextPaint())
      .then(() => {
        noteReveal(deps.path ?? 'teleport', settled);
        ui.hideLoadingScreen();
        deps.onRevealed();
      })
      .catch((err) => {
        ui.fatalOverlay(t('loading.rendererFailed', { error: deps.technicalErrorMessage(err) }));
      })
      .finally(() => {
        // Never leave the cover raised: it holds the GPU-prep admission on the
        // arrival rule, and a stuck flag would keep the boot-debt and
        // background lanes refused for the rest of the session.
        deps.holdWorldDraw(false);
        setCover(false);
        deps.onSettled();
      })
  );
}

/**
 * The WORLD-ENTRY cover, the boot's twin of the blocking arrival: the band
 * reveal gate arms at the end of the initial prewarm, still under the entry
 * curtain, and the bands and town the camera stands among consult as IMMINENT
 * on the first frames, so their compiles go to the front of the reveal lane.
 * Raising the arrival cover here puts the admission on its arrival rule for as
 * long as the curtain is up, and the settle wait (load_settle.ts) holds the
 * curtain until the world around the player has settled, or the cap, online
 * and offline alike (the WoW model).
 *
 * `startUnderCover` runs right after the cover goes up and before the wait: the
 * work that used to start at first paint or after the reveal (the prewarm resume
 * gate, the character stream, the far vista) starts behind the curtain, so the
 * settle arm can drain it there instead of in the first live frames. A throw out
 * of it is reported and the wait still runs, so the curtain always lifts.
 *
 * An entry that opens on the cinematic's establishing shot (`establishingShot`)
 * arms the flag for as long as this cover is up: every reveal consult is then
 * imminent (arrival_cover.ts arrivalEstablishingShotActive), so the wait covers
 * what that wide opening view sees, not only what the chase camera would.
 *
 * The returned promise settles once the curtain is OVER: `afterRevealMs` (the
 * fade, after which main.ts re-enables input) past the reveal, however the
 * wait ended. main.ts holds it as its in-flight warmup, so no second,
 * overlapping curtain chain starts inside it (one captured the input flag
 * while it was still off and restored it off for good). A teleport-sized jump
 * that lands meanwhile is not lost: the zone warm tracker latches it while a
 * warmup is in flight (zone_warm_tracker.ts, the busy latch) and main.ts takes
 * the blocking arm for it once this promise clears. It never rejects.
 */
export function settleWorldEntryCover(deps: {
  /** The curtain lifts on the first-spawn cinematic's wide opening view. */
  establishingShot?: boolean;
  startUnderCover: () => void;
  waitForSettle: WorldSettleWait;
  revealWorld: () => void;
  /** How long after the reveal the curtain still owns the screen (its fade).
   *  A function is read right after `revealWorld`, the same moment the reveal
   *  reads its own fade delay, so a reduced-motion flip during the wait cannot
   *  end this promise before main.ts re-enables input (a teleport in that gap
   *  captured the input flag off and restored it off for good). */
  afterRevealMs?: number | (() => number);
  setCover?: (active: boolean) => void;
  /** Injected by tests; defaults to `setTimeout`. */
  schedule?: (callback: () => void, ms: number) => void;
}): Promise<void> {
  const setCover = deps.setCover ?? setCoverDefault;
  const establishingShot = deps.establishingShot === true;
  setCover(true);
  if (establishingShot) setArrivalEstablishingShot(true);
  const reveal = (outcome?: LoadSettleOutcome): void => {
    noteReveal('login', outcome);
    try {
      deps.revealWorld();
    } finally {
      setCover(false);
      if (establishingShot) setArrivalEstablishingShot(false);
    }
  };
  try {
    deps.startUnderCover();
  } catch (err) {
    console.error('World entry start under the cover failed', err);
  }
  // The wait never rejects on its own; a throw out of revealWorld is a real
  // bug the console must show, but the cover has already been dropped above.
  let waited: Promise<LoadSettleOutcome | undefined>;
  try {
    waited = deps.waitForSettle('login');
  } catch (err) {
    waited = Promise.reject(err);
  }
  const schedule =
    deps.schedule ??
    ((callback: () => void, ms: number): void => {
      setTimeout(callback, ms);
    });
  const afterRevealMs = (): number => {
    let ms: unknown = deps.afterRevealMs;
    try {
      if (typeof ms === 'function') ms = ms();
    } catch {
      ms = 0;
    }
    return typeof ms === 'number' && ms > 0 ? ms : 0;
  };
  return waited
    .then(reveal, () => reveal())
    .catch((err) => console.error('World reveal failed', err))
    .then(() => new Promise<void>((done) => schedule(done, afterRevealMs())));
}
