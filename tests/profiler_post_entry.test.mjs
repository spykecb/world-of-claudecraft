import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler } from '../scripts/profiler/harness.mjs';

// Profiler.enter({ postEntry }) against a scripted page: every page call is logged in order, so
// the test can prove what the harness does AFTER the world-boot wait resolves. The post-load
// bench measures the frames right after the loading curtain, so with postEntry false nothing may
// evaluate, type, click or move the mouse once the boot wait returns.

const INPUT_KINDS = new Set(['evaluate', 'keyboard', 'mouse', 'click']);

function makeFakePage({ evaluateResult = () => ({}) } = {}) {
  const calls = [];
  const log = (kind, detail = {}) => calls.push({ kind, ...detail });
  const page = {
    calls,
    goto: async (url) => log('goto', { url }),
    waitForSelector: async (selector, options) => {
      log('waitForSelector', { selector, options });
      return {};
    },
    waitForFunction: async (fn, options) => {
      log('waitForFunction', { src: String(fn), options });
      return {};
    },
    evaluate: async (fn) => {
      log('evaluate', { src: String(fn) });
      return evaluateResult(String(fn));
    },
    evaluateOnNewDocument: async (fn) => log('evaluateOnNewDocument', { src: String(fn) }),
    click: async (selector) => log('click', { selector }),
    keyboard: {
      press: async (key) => log('keyboard', { key }),
      down: async (key) => log('keyboard', { key }),
      up: async (key) => log('keyboard', { key }),
      type: async (key) => log('keyboard', { key }),
    },
    mouse: {
      move: async () => log('mouse'),
      down: async () => log('mouse'),
      up: async () => log('mouse'),
      click: async () => log('mouse'),
      wheel: async () => log('mouse'),
    },
    on: () => {},
  };
  return page;
}

// The harness's own boot wait is the one that also requires perf.report.
const harnessBootWaitIndex = (calls) =>
  calls.findLastIndex((c) => c.kind === 'waitForFunction' && c.src.includes('perf?.report'));
const offlineBootWaitIndex = (calls) =>
  calls.findIndex((c) => c.kind === 'waitForFunction' && c.src.includes('__game?.sim?.player'));
const inputCallsAfter = (calls, index) =>
  calls.slice(index + 1).filter((c) => INPUT_KINDS.has(c.kind));

function makeProfiler(page) {
  const p = new Profiler({ gameUrl: 'http://127.0.0.1:5173', server: 'http://127.0.0.1:8787' });
  p.quiet = true;
  p.page = page;
  return p;
}

// Drive enter() to completion under fake timers (the default path sleeps 1.5 s plus the overlay
// poll), so the suite stays fast while still running the real timer-ordered code.
async function enter(p, opts) {
  const pending = p.enter(opts);
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let i = 0; i < 200 && !settled; i++) await vi.advanceTimersByTimeAsync(250);
  return pending;
}

const ONLINE_FIXTURE = { username: 'u', token: 't', characterName: 'Pcam' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ profiler_invulnerability: true }) })),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Profiler.enter offline', () => {
  it('postEntry false: no evaluate, key, mouse or click after the boot wait, 500 ms polls', async () => {
    const page = makeFakePage();
    const p = makeProfiler(page);
    await enter(p, { mode: 'offline', postEntry: false });
    const { calls } = page;
    const harnessBoot = harnessBootWaitIndex(calls);
    const offlineBoot = offlineBootWaitIndex(calls);
    expect(harnessBoot).toBeGreaterThan(-1);
    expect(offlineBoot).toBeGreaterThan(-1);
    expect(calls[harnessBoot].options.polling).toBe(500);
    expect(calls[offlineBoot].options.polling).toBe(500);
    // nothing after either boot wait: no overlay poll, no Escape, no collector, no invulnerability
    expect(inputCallsAfter(calls, offlineBoot)).toEqual([]);
    expect(inputCallsAfter(calls, harnessBoot)).toEqual([]);
    // the desktop-only preflight wait (rAF polled, up to 5 s across the load) is skipped
    expect(calls.some((c) => c.selector === '#mobile-preflight-continue')).toBe(false);
    // the pre-curtain entry still ran: navigation, the camera-prompt seed and the entry clicks
    expect(calls[0]).toMatchObject({ kind: 'goto' });
    expect(calls.some((c) => c.kind === 'evaluate' && c.src.includes('#btn-start-offline'))).toBe(
      true,
    );
    expect(calls.some((c) => c.kind === 'evaluate' && c.src.includes('cameraModePrompt'))).toBe(
      true,
    );
    expect(p.center).toBeUndefined();
  });

  it('default postEntry keeps the overlay dismissal, collector, center read and invulnerability', async () => {
    const page = makeFakePage({
      evaluateResult: (src) => (src.includes('pos.x') ? { x: 1, z: 2 } : {}),
    });
    const p = makeProfiler(page);
    await enter(p, { mode: 'offline' });
    const { calls } = page;
    const harnessBoot = harnessBootWaitIndex(calls);
    const offlineBoot = offlineBootWaitIndex(calls);
    expect(calls[harnessBoot].options.polling).toBe(300);
    expect(calls[offlineBoot].options).not.toHaveProperty('polling'); // puppeteer's own (rAF)
    expect(calls.some((c) => c.selector === '#mobile-preflight-continue')).toBe(true);
    // dismissEntryOverlays polled between the two boot waits
    expect(inputCallsAfter(calls.slice(0, harnessBoot), offlineBoot).length).toBeGreaterThan(0);
    const after = inputCallsAfter(calls, harnessBoot).map((c) => c.src);
    expect(after.some((src) => src.includes('tut-skip'))).toBe(true);
    expect(after.some((src) => src.includes('window.__prof'))).toBe(true);
    expect(after.some((src) => src.includes('__godTimer'))).toBe(true);
    expect(p.center).toEqual({ x: 1, z: 2 });
  });
});

describe('Profiler.enter online', () => {
  it('postEntry false: no evaluate, key, mouse or click after the boot wait, 500 ms poll', async () => {
    const page = makeFakePage({ evaluateResult: () => 'world' });
    const p = makeProfiler(page);
    await enter(p, { mode: 'online', onlineFixture: ONLINE_FIXTURE, postEntry: false });
    const { calls } = page;
    const harnessBoot = harnessBootWaitIndex(calls);
    expect(harnessBoot).toBeGreaterThan(-1);
    expect(calls[harnessBoot].options.polling).toBe(500);
    expect(inputCallsAfter(calls, harnessBoot)).toEqual([]);
    expect(calls.some((c) => c.src?.includes('dev_profiler_invulnerable'))).toBe(false);
    expect(p.onlineInvulnerabilityArmed).toBe(false);
    // the pre-curtain entry still ran (fixture session seed, Online click, Welcome Continue)
    expect(calls.some((c) => c.kind === 'evaluateOnNewDocument')).toBe(true);
    expect(calls.some((c) => c.kind === 'evaluate' && c.src.includes('#ws-continue'))).toBe(true);
  });

  it('default postEntry still arms invulnerability and injects the collector', async () => {
    const page = makeFakePage({ evaluateResult: () => 'world' });
    const p = makeProfiler(page);
    await enter(p, { mode: 'online', onlineFixture: ONLINE_FIXTURE });
    const { calls } = page;
    const harnessBoot = harnessBootWaitIndex(calls);
    expect(calls[harnessBoot].options.polling).toBe(300);
    const after = inputCallsAfter(calls, harnessBoot).map((c) => c.src);
    expect(after.some((src) => src.includes('window.__prof'))).toBe(true);
    expect(after.some((src) => src.includes('dev_profiler_invulnerable'))).toBe(true);
    expect(p.onlineInvulnerabilityArmed).toBe(true);
  });
});
