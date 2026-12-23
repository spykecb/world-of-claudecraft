import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startEntryCoverChores } from '../src/game/entry_cover_chores';

afterEach(() => {
  vi.restoreAllMocks();
});

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('startEntryCoverChores', () => {
  it("starts the probe, draws the preview once and warms the player's own portrait", () => {
    const startAdapterProbe = vi.fn();
    const drawCharPreviewOnce = vi.fn(async () => {});
    const warmPortrait = vi.fn(async () => {});
    startEntryCoverChores({
      playerClass: 'mage',
      hud: { drawCharPreviewOnce },
      tightMemory: false,
      startAdapterProbe,
      warmPortrait,
    });
    expect(startAdapterProbe).toHaveBeenCalledTimes(1);
    expect(drawCharPreviewOnce).toHaveBeenCalledTimes(1);
    expect(warmPortrait.mock.calls).toEqual([['mage']]);
  });

  it('draws on no secondary context on the tight-memory profile, and still probes', () => {
    const startAdapterProbe = vi.fn();
    const drawCharPreviewOnce = vi.fn(async () => {});
    const warmPortrait = vi.fn(async () => {});
    startEntryCoverChores({
      playerClass: 'mage',
      hud: { drawCharPreviewOnce },
      tightMemory: true,
      startAdapterProbe,
      warmPortrait,
    });
    expect(startAdapterProbe).toHaveBeenCalledTimes(1);
    expect(drawCharPreviewOnce).not.toHaveBeenCalled();
    expect(warmPortrait).not.toHaveBeenCalled();
  });

  it('never throws at the loading chain, and one failure does not stop the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warmPortrait = vi.fn(() => Promise.reject(new Error('no context')));
    expect(() =>
      startEntryCoverChores({
        playerClass: 'mage',
        hud: { drawCharPreviewOnce: () => Promise.reject(new Error('lost')) },
        tightMemory: false,
        startAdapterProbe: () => {
          throw new Error('no gpu');
        },
        warmPortrait,
      }),
    ).not.toThrow();
    await flush();
    expect(warmPortrait).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(() =>
      startEntryCoverChores({
        playerClass: 'mage',
        // No preview built yet: nothing to draw, nothing to report.
        hud: { drawCharPreviewOnce: () => undefined },
        tightMemory: false,
        startAdapterProbe: () => {},
        warmPortrait: () => {
          throw new Error('sync');
        },
      }),
    ).not.toThrow();
  });

  it('runs behind the loading screen: inside main.ts startUnderCover, before the settle wait', () => {
    const main = readFileSync('src/main.ts', 'utf8');
    const start = main.indexOf('startUnderCover: () => {');
    const end = main.indexOf('waitForSettle,', start);
    expect(start).toBeGreaterThan(-1);
    expect(main.slice(start, end)).toContain('startEntryCoverChores({');
  });
});
