// One-off jobs that hold the browser's GPU process and that the first seconds of
// play used to pay for. Every WebGL and WebGPU context of the page shares that
// process, so a job on a hidden canvas stops the world's frames too. Both run
// behind the loading screen now (main.ts startUnderCover), where nothing is felt:
//   - the WebGPU adapter probe (gpu_adapter_probe.ts): about 90 ms, 890 ms once,
//     0.36 s after the reveal, for a report not due until 75 s;
//   - the first draw of the character window's preview and of the first portrait:
//     ANGLE recompiles the skinned shaders of a context at their first DRAW,
//     whatever was linked before. The preview's cost a 65 to 104 ms frame about
//     2.7 s into nearly every Low login. Drawn here: the preview, and the class's
//     default portrait (not the player's own look; a female body's files may not be
//     in yet, and then it draws nothing). preview_prewarm_core.ts does the rest later.
// Fire and forget: nothing waits on either, and a failure is only a cold cache.

import { prewarmPlayerPortrait } from '../render/characters/portrait';
import { GFX } from '../render/gfx';
import type { PlayerClass } from '../sim/types';
import { entryGpuAdapterProbe } from './gpu_adapter_probe';

export interface EntryCoverChoreDeps {
  playerClass: PlayerClass;
  /** Owns the character window's preview; undefined when it has none yet. */
  hud: { drawCharPreviewOnce(): Promise<void> | undefined };
  /** Injected by tests; default to the live profile, probe and portrait. */
  tightMemory?: boolean;
  startAdapterProbe?: () => void;
  warmPortrait?: (playerClass: PlayerClass) => Promise<void>;
}

export function startEntryCoverChores(deps: EntryCoverChoreDeps): void {
  const startAdapterProbe = deps.startAdapterProbe ?? ((): void => entryGpuAdapterProbe.start());
  const warmPortrait = deps.warmPortrait ?? ((cls: PlayerClass) => prewarmPlayerPortrait(cls));
  const attempt = (what: string, run: () => Promise<void> | undefined | void): void => {
    const failed = (err: unknown): void => console.warn(`${what} failed`, err);
    try {
      void run()?.catch(failed);
    } catch (err) {
      failed(err);
    }
  };
  attempt('Adapter probe start', startAdapterProbe);
  // The 4 GB-class profile builds no secondary context ahead of need.
  if (deps.tightMemory ?? GFX.tightMemory) return;
  attempt('Character preview first draw', () => deps.hud.drawCharPreviewOnce());
  attempt('First portrait prewarm', () => warmPortrait(deps.playerClass));
}
