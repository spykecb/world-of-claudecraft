// The BACKGROUND half of the zone-warm lane: finish building the place the player walked
// into, with no loading screen and no input freeze. The visible-zone streaming lane normally
// has it resident long before the boundary, so running this means the build is still catching
// up, or an earlier one failed. Sim collision is procedural math, so gameplay on ground that is
// not rendered yet stays correct; the chunks under the player stream in first (prepareZoneAt
// priority) and the fog residency clamp keeps the unbuilt remainder hidden.

/** How long a warmup that did not make its place ready holds the lane before a retry. */
export const BACKGROUND_WARMUP_BACKOFF_MS = 5000;

export interface BackgroundWarmupRenderer {
  isZonePreparedAt(x: number, z: number): boolean;
  isZoneReadyAt(x: number, z: number): boolean;
  prepareZoneAt(
    x: number,
    z: number,
    onProgress?: undefined,
    opts?: { pace: 'idle' },
  ): Promise<unknown>;
  prewarmZoneAt(x: number, z: number, opts: { background: true }): Promise<unknown>;
}

/**
 * Never rejects. Resolves once the place is ready, or after the back-off when it is not: a
 * persistent failure (an asset fetch while offline) must not re-kick every frame. A delve room
 * that will not build REPORTS nothing (delve_arrival.ts resolves around it), so the place itself
 * is asked, not only the promise.
 */
export async function runBackgroundZoneWarmup(
  renderer: BackgroundWarmupRenderer,
  x: number,
  z: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<void> {
  try {
    // A PREPARED zone only reaches here when its sky was evicted: that sky-only recovery must
    // take prepareZoneSky's idle arm, because there is no curtain and the fast arm pays a
    // synchronous PMREM plus full uploads in live play. An unprepared zone keeps the historic
    // escalating join so the ground under the player still fills fast.
    const skyOnlyRecovery = renderer.isZonePreparedAt(x, z);
    await renderer.prepareZoneAt(x, z, undefined, skyOnlyRecovery ? { pace: 'idle' } : undefined);
    await renderer.prewarmZoneAt(x, z, { background: true });
    if (renderer.isZoneReadyAt(x, z)) return;
  } catch (err) {
    console.warn('Background zone warmup failed', err);
  }
  await sleep(BACKGROUND_WARMUP_BACKOFF_MS);
}
