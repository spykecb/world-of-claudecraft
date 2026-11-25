import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main, parseArgs, planFromArgs } from '../scripts/post_load_baseline.mjs';
import { ARRIVAL_PATHS } from '../scripts/profiler/arrival_core.mjs';
import {
  summarizeArrivalResult,
  summarizeArrivalRun,
} from '../scripts/profiler/arrival_summary.mjs';
import {
  BASELINE_DEFAULT_RUNS,
  BASELINE_TABLE_HEAD,
  baselineTable,
  baselineWarnings,
  buildBaselineSummary,
  cellFlags,
  cellId,
  compactCell,
  expandCells,
  parseCellSpec,
  rederiveOutDir,
  runMatrix,
  summarizeOutDir,
} from '../scripts/profiler/baseline_matrix.mjs';
import { withValidity } from '../scripts/profiler/post_load_run.mjs';

describe('cell planning', () => {
  it('names a cell mode-path[-look]-tier', () => {
    expect(cellId({ mode: 'online', path: 'teleport', lookAround: false, tier: 'high' })).toBe(
      'online-teleport-high',
    );
    expect(cellId({ mode: 'offline', path: 'delve-enter', lookAround: true, tier: 'low' })).toBe(
      'offline-delve-enter-look-low',
    );
    expect(cellId({ mode: 'online', path: 'login', lookAround: false })).toBe('online-login-auto');
  });

  it('keeps the protocol in the id: a cold or play cell never shares a name with the warm default', () => {
    const base = { mode: 'online', path: 'teleport', lookAround: false, tier: 'high' };
    expect(cellId({ ...base, profile: 'warm', intro: 'seen' })).toBe('online-teleport-high');
    expect(cellId({ ...base, profile: 'cold', intro: 'seen' })).toBe('online-teleport-high-cold');
    expect(cellId({ ...base, profile: 'warm', intro: 'play' })).toBe('online-teleport-high-play');
    expect(cellId({ ...base, profile: 'cold', intro: 'play' })).toBe(
      'online-teleport-high-cold-play',
    );
    expect(cellId({ ...base, lookAround: true, profile: 'cold' })).toBe(
      'online-teleport-look-high-cold',
    );
  });

  it('parses path[+look][@tier][:mode] and refuses typos', () => {
    expect(parseCellSpec('delve-enter+look@high:offline')).toMatchObject({
      mode: 'offline',
      path: 'delve-enter',
      lookAround: true,
      tier: 'high',
      profile: 'warm',
      intro: 'seen',
      id: 'offline-delve-enter-look-high',
    });
    expect(parseCellSpec('login@low', { profile: 'cold', intro: 'play' })).toMatchObject({
      profile: 'cold',
      intro: 'play',
      id: 'online-login-low-cold-play',
    });
    expect(parseCellSpec('login', { mode: 'online', tier: 'low' })).toMatchObject({
      mode: 'online',
      tier: 'low',
      lookAround: false,
    });
    expect(() => parseCellSpec('swim@high')).toThrow(/path must be one of/);
    expect(() => parseCellSpec('login@high:onlin')).toThrow(/bad cell|mode must be/);
    expect(() => parseCellSpec('login')).toThrow(/a tier is required/);
    expect(() => parseCellSpec('Login@high')).toThrow(/bad cell/);
  });

  it('expands the full cross product: 6 paths x look on/off x 2 tiers, stable order', () => {
    const cells = expandCells({ mode: 'online' });
    expect(cells).toHaveLength(ARRIVAL_PATHS.length * 2 * 2);
    expect(cells[0].id).toBe('online-login-high');
    expect(cells[1].id).toBe('online-login-low');
    expect(cells[2].id).toBe('online-login-look-high');
    expect(cells.at(-1).id).toBe('online-dungeon-leave-look-low');
    expect(new Set(cells.map((c) => c.id)).size).toBe(cells.length);
  });

  it('narrows by paths, look and tiers; explicit cells override the product and dedupe', () => {
    expect(
      expandCells({ paths: ['teleport'], look: 'on', tiers: ['high'], mode: 'offline' }).map(
        (c) => c.id,
      ),
    ).toEqual(['offline-teleport-look-high']);
    expect(expandCells({ paths: ['teleport'], look: 'off', tiers: ['high', 'low'] })).toHaveLength(
      2,
    );
    const explicit = expandCells({
      cells: ['login@high', 'login@high', 'teleport+look@low:offline'],
      mode: 'online',
    });
    expect(explicit.map((c) => c.id)).toEqual(['online-login-high', 'offline-teleport-look-low']);
  });

  it('refuses a bad look, mode or path', () => {
    expect(() => expandCells({ look: 'maybe' })).toThrow(/--look must be/);
    expect(() => expandCells({ mode: 'sideways' })).toThrow(/--mode must be/);
    expect(() => expandCells({ paths: ['swim'] })).toThrow(/unknown path/);
    expect(() => expandCells({ profile: 'tepid' })).toThrow(/--profile must be warm\|cold/);
    expect(() => expandCells({ intro: 'skip' })).toThrow(/--intro must be seen\|play/);
  });

  it('validates object cells like text cells: a typo in path or mode never drops or mislabels one', () => {
    const ok = { mode: 'offline', path: 'teleport', lookAround: false, tier: 'high' };
    expect(expandCells({ cells: [ok] })[0]).toMatchObject({
      ...ok,
      profile: 'warm',
      intro: 'seen',
      id: 'offline-teleport-high',
    });
    expect(() => expandCells({ cells: [{ ...ok, path: 'swim' }] })).toThrow(/unknown path "swim"/);
    expect(() => expandCells({ cells: [{ ...ok, mode: 'sideways' }] })).toThrow(
      /mode must be offline\|online/,
    );
    // an object cell without a mode takes the plan's mode, never an id with "undefined" in it
    expect(
      expandCells({
        cells: [{ path: 'login', lookAround: false, tier: 'low' }],
        mode: 'online',
      })[0],
    ).toMatchObject({ mode: 'online', id: 'online-login-low' });
  });

  it('carries profile and intro on every cell, so warm and cold plans never collide', () => {
    const plan = (profile) =>
      expandCells({ paths: ['login'], look: 'off', tiers: ['high'], mode: 'online', profile });
    expect(plan('warm').map((c) => c.id)).toEqual(['online-login-high']);
    expect(plan('cold').map((c) => c.id)).toEqual(['online-login-high-cold']);
    expect(plan('cold')[0]).toMatchObject({ profile: 'cold', intro: 'seen' });
    expect(
      expandCells({ cells: ['login@high'], profile: 'cold', intro: 'play' }).map((c) => c.id),
    ).toEqual(['online-login-high-cold-play']);
  });
});

describe('CLI planning', () => {
  it('parses flags; runs default to 7 with one warm-up and the warm profile', () => {
    expect(parseArgs(['--out-dir', 'x', '--table', '--runs', '3'])).toMatchObject({
      'out-dir': 'x',
      table: true,
      runs: '3',
    });
    const plan = planFromArgs(
      parseArgs(['--out-dir', 'x', '--paths', 'login,teleport', '--tiers', 'high']),
    );
    expect(BASELINE_DEFAULT_RUNS).toBe(7);
    expect(plan.opts).toMatchObject({
      repeat: 7,
      warmup: 1,
      profile: 'warm',
      intro: 'seen',
      allowDev: false,
    });
    expect(plan.mode).toBe('online');
    // every cell names its tier, so the matrix-level flags say so (QA: they used to read false)
    expect(plan.opts.tierExplicit).toBe(true);
    expect(plan.cells.map((c) => c.id)).toEqual([
      'online-login-high',
      'online-login-look-high',
      'online-teleport-high',
      'online-teleport-look-high',
    ]);
  });

  it('puts the CLI profile and intro into every cell id', () => {
    const plan = planFromArgs(
      parseArgs([
        '--paths',
        'login',
        '--look',
        'off',
        '--tiers',
        'high',
        '--profile',
        'cold',
        '--intro',
        'play',
      ]),
    );
    expect(plan.cells.map((c) => c.id)).toEqual(['online-login-high-cold-play']);
    expect(plan.cells[0]).toMatchObject({ profile: 'cold', intro: 'play' });
  });

  it('a warm profile with no warm-up is refused (the first run would be cold)', () => {
    expect(() => planFromArgs(parseArgs(['--warmup', '0', '--profile', 'warm']))).toThrow(
      /--profile warm needs --warmup/,
    );
  });

  it('needs --out-dir', async () => {
    await expect(main([])).rejects.toThrow(/--out-dir/);
  });
});

// a finished arrival result, one run per spec: a number is that many 100 ms hitches after the
// reveal (k-th at 9000 + 200 k), an array is explicit [from, to] frame gaps. `events` are
// live-program events every run recorded.
const frames = (endMs) => Array.from({ length: endMs / 10 + 1 }, (_, i) => i * 10);
function resultFor(path, specs, { events = [], meta = {} } = {}) {
  const runs = specs.map((spec, i) => {
    const gaps = Array.isArray(spec)
      ? spec
      : Array.from({ length: spec }, (_, k) => [9000 + k * 200, 9100 + k * 200]);
    // a 40 ms frame straddles the reveal (8000): that is revealFrameMs, below the 50 ms hitch bar
    const allGaps = [[7990, 8030], ...gaps];
    const fr = frames(40000).filter((t) => !allGaps.some(([a, b]) => t > a && t < b));
    const raw = {
      startedAtMs: 5,
      nowMs: 40000,
      frames: fr,
      framesDropped: 0,
      transitions: [
        { atMs: 100, event: 'cover-up' },
        { atMs: 1000, event: 'reveal' },
        { atMs: 5100, event: 'cover-up' },
        { atMs: 8000, event: 'reveal' },
      ],
      curtain: { fadeEnds: [] },
      ui: null,
      longTasks: [],
      longTasksDropped: 0,
      samples: [],
      samplerMs: 0,
      samplerCalls: [],
      cadence: { intent: 0, targetIntervalMs: 0, skipped: 0 },
      gameAtMs: 1350,
    };
    const probe = {
      transferAtMs: 5000,
      before: { pos: { x: 0, z: 0 } },
      command: { ok: true },
      detections: [],
      afterAnchor: { pos: { x: -95, z: 505 } },
      look: null,
      gpuPrep:
        events.length > 0
          ? [{ label: 'end', atMs: 30000, ok: true, liveProgram: events.length, events }]
          : [],
    };
    return withValidity({
      ...summarizeArrivalRun(raw, probe, { path }),
      input: { phoneTouch: false, pointerCoarse: false, hoverNone: false, maxTouchPoints: 0 },
      buildKind: 'bundle',
      policy: { intro: 'seen', allowDev: false },
      browserVersion: 'x',
      chromiumFlags: [],
      gpu: 'g',
      tier: 'high',
      runIndex: i,
    });
  });
  return {
    label: `arrival-${path}-online`,
    scenario: 'arrival',
    metadata: { buildKind: 'bundle', profile: 'warm', ...meta },
    runs,
    summary: summarizeArrivalResult(runs),
  };
}

// the cells of one table row (rows never contain the column separator inside a value)
const columns = (row) => row.slice(2, -2).split(' | ');
const LIVE = [{ kind: 'live-program', key: 'k', atMs: 8500, ageMs: 0 }];

describe('compactCell and the table', () => {
  it('keeps the frozen statistic: median >50 with min, max, IQR; settle with settled/N; the guards', () => {
    const c = compactCell(resultFor('teleport', [1, 3, 2, 5, 4, 2, 3]));
    expect(c.validRuns).toBe(7);
    expect(c.over50).toBe(3);
    expect(c.over50Spread).toMatchObject({ n: 7, min: 1, max: 5, iqr: 1.5 });
    expect(c.settledRuns).toBe(7);
    expect(c.observedKinds).toEqual(['reveal']);
    // last hitch k ends at 9100 + 200 k: settle 1100 + 200 k; cover-up 5100 to reveal 8000 is 2900
    expect(c.settleMs).toBe(1500);
    expect(c.settleSpread).toMatchObject({ n: 7, min: 1100, max: 1100 + 200 * 4, median: 1500 });
    expect(c.coverToSettledMs).toBe(4400);
    expect(c.coverToSettledSpread).toMatchObject({ n: 7, min: 4000, max: 4800 });
    expect(c.curtainUpMs).toBe(2900);
    expect(c.curtainUpSpread).toMatchObject({ n: 7, min: 2900, max: 2900, iqr: 0 });
    expect(c.revealFrameMs).toBe(40);
    expect(c.revealFrameSpread).toMatchObject({ n: 7, min: 40, max: 40, iqr: 0 });
    expect(c.transfer.validRuns).toBe(7);
  });

  it('tallies the invalid reasons across the runs of a cell', () => {
    const res = resultFor('teleport', [1, 1]);
    res.runs[1] = withValidity({
      ...res.runs[1],
      arrival: { ...res.runs[1].arrival, invalidReasons: ['teleport-not-taken'] },
    });
    expect(compactCell(res).invalidReasons).toEqual({ 'teleport-not-taken': 1 });
  });

  it('formats a markdown row per cell, every statistic with its min / median / max (IQR)', () => {
    const cell = {
      mode: 'online',
      path: 'teleport',
      lookAround: false,
      tier: 'high',
      id: 'online-teleport-high',
    };
    const summary = buildBaselineSummary({
      method: { generatedAt: 'now' },
      cells: [
        {
          cell,
          file: 'online-teleport-high.json',
          result: resultFor('teleport', [1, 3, 2], { events: LIVE }),
        },
      ],
    });
    const table = baselineTable(summary);
    const lines = table.split('\n');
    expect(lines[0]).toBe(`| ${BASELINE_TABLE_HEAD.join(' | ')} |`);
    expect(lines[0]).toContain('| >50ms median (min-max, IQR) | visible >50ms median');
    expect(lines[0]).toContain('transfer-to-settled ms, mark to observed settle (settled/N)');
    expect(lines[1]).toBe(`| ${Array(11).fill('---').join(' | ')} |`);
    // settle 1100 / 1300 / 1500 (hitches end at 9100, 9300, 9500, the reveal is 8000), cover-up
    // to reveal is 2900 so cover-to-settled is 4000 / 4200 / 4400, the frame across the reveal is 40 ms
    expect(columns(lines[2])).toEqual([
      'online-teleport-high',
      '3/3',
      '2.0 (1-3, IQR 1.0)',
      // the same three post-reveal hitch sets are all the player sees (nothing before cover-up)
      '2.0 (1-3, IQR 1.0), max 100.0',
      '1300 (3/3) [1100 / 1300 / 1500 (IQR 200)]',
      // mark to reveal 3000 plus each settle: 4100 / 4300 / 4500
      '4300 (3/3)',
      '4200 [4000 / 4200 / 4400 (IQR 200)]',
      '2900 [2900 / 2900 / 2900 (IQR 0)]',
      '40.0 [40.0 / 40.0 / 40.0 (IQR 0.0)]',
      '2.0',
      '1.0',
    ]);
    expect(table).not.toMatch(/[\u2013\u2014]/u);
    expect(baselineTable({ cells: [] }).split('\n')).toHaveLength(2);
  });

  it('a cell with unsettled runs prints a numeric censored median, with settled/N below valid', () => {
    // two valid runs hitch inside the final 3 s of the series: they never settle
    const res = resultFor('teleport', [1, 3, 2, [[38500, 38600]], [[38400, 38500]]]);
    const k = compactCell(res);
    expect(k.validRuns).toBe(5);
    expect(k.settledRuns).toBe(3);
    expect(k.settleCensored).toBe(false);
    // ranks [1100, 1300, 1500, Infinity, Infinity]: the median is the third, a number
    expect(k.settleMs).toBe(1500);
    expect(k.settleSpread).toMatchObject({ n: 3, min: 1100, max: 1500 });
    const cell = { mode: 'online', path: 'teleport', lookAround: false, tier: 'high', id: 'c' };
    const table = baselineTable(
      buildBaselineSummary({ method: {}, cells: [{ cell, file: 'f', result: res }] }),
    );
    const row = columns(table.split('\n')[2]);
    expect(row[1]).toBe('5/5');
    expect(row[4]).toBe('1500 (3/5) [1100 / 1300 / 1500 (IQR 200)]');
    // censored too: ranks [4100, 4300, 4500, Infinity, Infinity], settled 3 of 5
    expect(k.transferToSettledMs).toBe(4500);
    expect(row[5]).toBe('4500 (3/5)');
    expect(row[6]).toBe('4400 [4000 / 4200 / 4400 (IQR 200)]');
  });

  it('prints an unsettled median as unsettled, never as a number', () => {
    const cell = {
      mode: 'online',
      path: 'login',
      lookAround: false,
      tier: 'low',
      id: 'online-login-low',
    };
    const summary = buildBaselineSummary({
      method: {},
      cells: [
        {
          cell,
          file: 'f',
          result: {
            runs: [],
            summary: {
              runs: 4,
              validRuns: 4,
              settledRuns: 1,
              settleCensored: true,
              settleMs: null,
              coverToSettledCensored: true,
            },
          },
        },
      ],
    });
    const row = baselineTable(summary).split('\n')[2];
    expect(row).toContain('unsettled (1/4)');
    expect(row).toContain('| unsettled |');
  });
});

describe('summarizeOutDir (one table over every captured file)', () => {
  const file = (id, at, extra = {}) =>
    JSON.stringify({
      cell: { id, mode: 'online', path: 'login', lookAround: false, tier: 'high', ...extra },
      at,
      results: [resultFor('login', [1, 2, 3])],
    });
  const files = new Map([
    [
      'out/online-login-high-cold.json',
      file('online-login-high-cold', '2026-11-26T02:00:00Z', { profile: 'cold' }),
    ],
    ['out/online-login-high.json', file('online-login-high', '2026-11-25T12:00:00Z')],
    [
      'out/online-login-low.json',
      file('online-login-low', '2026-11-25T18:00:00Z', { tier: 'low' }),
    ],
    // a VALID-shaped cell file named summary.json: it must still never become a row
    ['out/summary.json', file('stale', '2026-11-27T00:00:00Z')],
    ['out/readme.txt', file('not-json-name', '2026-11-25T00:00:00Z')],
    ['out/no-results.json', JSON.stringify({ cell: { id: 'empty' }, at: 'x', results: [] })],
    ['out/notes.json', '{not json'],
    ['out/other.json', JSON.stringify({ hello: 1 })],
  ]);
  const fsApi = {
    list: (dir) =>
      [...files.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)),
    read: (f) => files.get(f.replaceAll('\\', '/')),
  };

  it('keeps warm, cold and per-tier cells together in capture order and ignores non-cell files', () => {
    const summary = summarizeOutDir({ outDir: 'out', method: { a: 1 }, fsApi, now: () => 'T' });
    expect(summary.cells.map((c) => c.id)).toEqual([
      'online-login-high',
      'online-login-low',
      'online-login-high-cold',
    ]);
    expect(summary.generatedAt).toBe('T');
    expect(summary.method).toEqual({ a: 1, generatedAt: 'T' });
    expect(summary.cells[2].cellProfile).toBe('cold');
    expect(baselineTable(summary).split('\n')).toHaveLength(5);
    for (const skipped of ['stale', 'not-json-name', 'empty']) {
      expect(summary.cells.map((c) => c.id)).not.toContain(skipped);
    }
    // these fixtures carry no commit: unknown, never mixed
    expect(summary.cells[0]).toMatchObject({ gitHead: null, dirty: null });
    expect(summary.mixedCommits).toBe(false);
  });

  it('is empty for a directory with no cell files', () => {
    expect(summarizeOutDir({ outDir: 'nowhere', method: {}, fsApi }).cells).toEqual([]);
  });
});

describe('runMatrix (resumable)', () => {
  const memFs = (initial = {}) => {
    const files = new Map(Object.entries(initial));
    return {
      files,
      exists: (f) => files.has(f.replaceAll('\\', '/')),
      read: (f) => files.get(f.replaceAll('\\', '/')),
      write: (f, text) => files.set(f.replaceAll('\\', '/'), text),
      list: (dir) =>
        [...files.keys()]
          .filter((k) => k.startsWith(`${dir}/`))
          .map((k) => k.slice(dir.length + 1)),
    };
  };
  const cells = expandCells({
    paths: ['login', 'teleport'],
    look: 'off',
    tiers: ['high'],
    mode: 'online',
  });

  it('runs every cell, writes one JSON each plus summary.json', async () => {
    const fsApi = memFs();
    const runCell = vi.fn(async (cell) => resultFor(cell.path, [1, 2, 3]));
    const out = await runMatrix({
      cells,
      outDir: 'out',
      method: { flags: { repeat: 3 } },
      runCell,
      fsApi,
      log: () => {},
      now: () => 'T',
    });
    expect(out.ran).toEqual(['online-login-high', 'online-teleport-high']);
    expect([...fsApi.files.keys()].sort()).toEqual([
      'out/online-login-high.json',
      'out/online-teleport-high.json',
      'out/summary.json',
    ]);
    const cellFile = JSON.parse(fsApi.files.get('out/online-teleport-high.json'));
    expect(cellFile).toMatchObject({
      cell: { id: 'online-teleport-high' },
      at: 'T',
      flags: { repeat: 3 },
    });
    expect(cellFile.results).toHaveLength(1);
    const summary = JSON.parse(fsApi.files.get('out/summary.json'));
    expect(summary.cells.map((c) => c.id)).toEqual(['online-login-high', 'online-teleport-high']);
    expect(summary.generatedAt).toBe('T');
  });

  it('resumes: a cell whose JSON parses is skipped, a corrupt one is rerun', async () => {
    const fsApi = memFs({
      'out/online-login-high.json': JSON.stringify({
        cell: {
          id: 'online-login-high',
          mode: 'online',
          path: 'login',
          lookAround: false,
          tier: 'high',
        },
        results: [resultFor('login', [1])],
      }),
      'out/online-teleport-high.json': '{not json',
    });
    const runCell = vi.fn(async (cell) => resultFor(cell.path, [2]));
    const out = await runMatrix({
      cells,
      outDir: 'out',
      method: {},
      runCell,
      fsApi,
      log: () => {},
    });
    expect(out.skipped).toEqual(['online-login-high']);
    expect(out.ran).toEqual(['online-teleport-high']);
    expect(runCell).toHaveBeenCalledTimes(1);
    // the summary still includes the resumed cell
    expect(out.summary.cells.map((c) => c.id)).toEqual([
      'online-login-high',
      'online-teleport-high',
    ]);
  });

  it('resume skips only the matching profile: a cold cell is not served by a warm capture', async () => {
    const fsApi = memFs({
      'out/online-login-high.json': JSON.stringify({
        cell: {
          id: 'online-login-high',
          mode: 'online',
          path: 'login',
          lookAround: false,
          tier: 'high',
        },
        results: [resultFor('login', [1])],
      }),
    });
    const runCell = vi.fn(async (cell) => resultFor(cell.path, [2]));
    const plan = (profile) =>
      expandCells({ paths: ['login'], look: 'off', tiers: ['high'], mode: 'online', profile });
    const run = (profile) =>
      runMatrix({ cells: plan(profile), outDir: 'out', method: {}, runCell, fsApi, log: () => {} });
    const cold = await run('cold');
    expect(cold.skipped).toEqual([]);
    expect(cold.ran).toEqual(['online-login-high-cold']);
    expect([...fsApi.files.keys()].sort()).toEqual([
      'out/online-login-high-cold.json',
      'out/online-login-high.json',
      'out/summary.json',
    ]);
    expect(JSON.parse(fsApi.files.get('out/online-login-high-cold.json')).cell).toMatchObject({
      profile: 'cold',
      id: 'online-login-high-cold',
    });
    // the summary covers every captured file in the dir (the warm file first, it has no
    // timestamp), each cell keeping its own profile and result
    expect(cold.summary.cells.map((c) => c.id)).toEqual([
      'online-login-high',
      'online-login-high-cold',
    ]);
    expect(cold.summary.cells[1].cellProfile).toBe('cold');
    // the same cold plan again skips its own file, and the warm plan still skips the warm one
    expect((await run('cold')).skipped).toEqual(['online-login-high-cold']);
    expect((await run('warm')).skipped).toEqual(['online-login-high']);
    expect(runCell).toHaveBeenCalledTimes(1);
  });

  it('a failing cell is reported and does not stop the others or get a file', async () => {
    const fsApi = memFs();
    const runCell = vi.fn(async (cell) => {
      if (cell.path === 'login') throw new Error('browser died');
      return resultFor(cell.path, [1]);
    });
    const out = await runMatrix({
      cells,
      outDir: 'out',
      method: {},
      runCell,
      fsApi,
      log: () => {},
    });
    expect(out.failed).toEqual([{ id: 'online-login-high', error: 'browser died' }]);
    expect(out.ran).toEqual(['online-teleport-high']);
    expect(fsApi.files.has('out/online-login-high.json')).toBe(false);
    expect(out.summary.cells.map((c) => c.id)).toEqual(['online-teleport-high']);
  });
});

// ---------------------------------------------------------------------------------------
// Phase 2 QA: commit mixing, duplicates, tierExplicit, re-derivation, the CLI table path
// ---------------------------------------------------------------------------------------

const memStore = (initial = {}) => {
  const files = new Map(Object.entries(initial));
  return {
    files,
    exists: (f) => files.has(f.replaceAll('\\', '/')),
    read: (f) => files.get(f.replaceAll('\\', '/')),
    write: (f, text) => files.set(f.replaceAll('\\', '/'), text),
    list: (dir) =>
      [...files.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)),
  };
};
const cellJson = (id, at, meta = {}, extra = {}, path = 'login') =>
  JSON.stringify({
    cell: { id, mode: 'online', path, lookAround: false, tier: 'high', ...extra },
    at,
    results: [resultFor(path, [1], { meta })],
  });

describe('commit mixing in the combined summary', () => {
  it('every row carries its commit; two gitHeads set mixedCommits and a warning line', () => {
    const fsApi = memStore({
      'out/online-login-high.json': cellJson('online-login-high', '2026-01-01T00:00:00Z', {
        gitHead: 'aaa',
        dirty: false,
      }),
      'out/online-login-low.json': cellJson(
        'online-login-low',
        '2026-01-02T00:00:00Z',
        { gitHead: 'bbb', dirty: true, dirtyPaths: ['src/x.ts'] },
        { tier: 'low' },
      ),
    });
    const s = summarizeOutDir({ outDir: 'out', method: {}, fsApi, now: () => 'T' });
    expect(s.cells[0]).toMatchObject({ gitHead: 'aaa', dirty: false });
    expect('dirtyPaths' in s.cells[0]).toBe(false);
    expect(s.cells[1]).toMatchObject({ gitHead: 'bbb', dirty: true, dirtyPaths: ['src/x.ts'] });
    expect(s.gitHeads).toEqual(['aaa', 'bbb']);
    expect(s.mixedCommits).toBe(true);
    expect(baselineWarnings(s)).toEqual([
      'WARNING: the summary mixes code commits: aaa (1 cells), bbb (1 cells)',
    ]);
    const same = memStore({
      'out/a.json': cellJson('online-login-high', '2026-01-01T00:00:00Z', { gitHead: 'aaa' }),
      'out/b.json': cellJson('online-login-low', '2026-01-02T00:00:00Z', { gitHead: 'aaa' }),
    });
    const clean = summarizeOutDir({ outDir: 'out', method: {}, fsApi: same });
    expect(clean.mixedCommits).toBe(false);
    expect(baselineWarnings(clean)).toEqual([]);
  });

  it('the same cell id in two files is a duplicate: the newer by `at` is kept and flagged', () => {
    const fsApi = memStore({
      'out/new.json': cellJson('online-login-high', '2026-01-02T00:00:00Z', { gitHead: 'new' }),
      'out/old.json': cellJson('online-login-high', '2026-01-01T00:00:00Z', { gitHead: 'old' }),
    });
    const s = summarizeOutDir({ outDir: 'out', method: {}, fsApi });
    expect(s.cells).toHaveLength(1);
    expect(s.cells[0]).toMatchObject({ file: 'new.json', gitHead: 'new' });
    expect(s.duplicates).toEqual([
      { id: 'online-login-high', kept: 'new.json', dropped: ['old.json'] },
    ]);
    // the dropped duplicate's commit never counts toward mixing
    expect(s.mixedCommits).toBe(false);
    expect(baselineWarnings(s)).toEqual([
      'WARNING: duplicate cell online-login-high: kept new.json, ignored old.json',
    ]);
  });

  it('equal `at`: duplicates keep the later file name, distinct cells order by file name', () => {
    const at = '2026-01-01T00:00:00Z';
    const dup = memStore({
      'out/b.json': cellJson('online-login-high', at, { gitHead: 'b' }),
      'out/a.json': cellJson('online-login-high', at, { gitHead: 'a' }),
    });
    expect(summarizeOutDir({ outDir: 'out', method: {}, fsApi: dup }).cells[0].file).toBe('b.json');
    const order = memStore({
      'out/b-cell.json': cellJson('cell-b', at),
      'out/a-cell.json': cellJson('cell-a', at),
    });
    expect(
      summarizeOutDir({ outDir: 'out', method: {}, fsApi: order }).cells.map((c) => c.id),
    ).toEqual(['cell-a', 'cell-b']);
  });
});

describe('runMatrix never resumes across commits', () => {
  const plan = expandCells({
    paths: ['login', 'teleport'],
    look: 'off',
    tiers: ['high'],
    mode: 'online',
  });
  const stored = (path, gitHead) =>
    cellJson(`online-${path}-high`, '2026-01-01T00:00:00Z', gitHead ? { gitHead } : {}, {}, path);

  it('reruns a cell captured at another gitHead and skips one captured at the current head', async () => {
    const fsApi = memStore({
      'out/online-login-high.json': stored('login', 'old'),
      'out/online-teleport-high.json': stored('teleport', 'cur'),
    });
    const lines = [];
    const runCell = vi.fn(async (cell) =>
      resultFor(cell.path, [2], { meta: { gitHead: 'cur', tierExplicit: true } }),
    );
    const out = await runMatrix({
      cells: plan,
      outDir: 'out',
      method: {},
      runCell,
      currentGitHead: 'cur',
      fsApi,
      log: (l) => lines.push(l),
      now: () => 'T',
    });
    expect(out.rerun).toEqual(['online-login-high']);
    expect(out.ran).toEqual(['online-login-high']);
    expect(out.skipped).toEqual(['online-teleport-high']);
    expect(runCell).toHaveBeenCalledTimes(1);
    expect(lines).toContain('baseline: rerun online-login-high (captured at old, now cur)');
    const rewritten = JSON.parse(fsApi.files.get('out/online-login-high.json'));
    expect(rewritten.results[0].metadata.gitHead).toBe('cur');
    expect(out.summary.mixedCommits).toBe(false);
    expect(out.summary.gitHeads).toEqual(['cur']);
  });

  it('a cell with no recorded commit is rerun when the head is known; unknown git skips', async () => {
    const mk = () =>
      memStore({
        'out/online-login-high.json': stored('login', null),
        'out/online-teleport-high.json': stored('teleport', 'cur'),
      });
    const runCell = vi.fn(async (cell) => resultFor(cell.path, [2], { meta: { gitHead: 'cur' } }));
    const known = await runMatrix({
      cells: plan,
      outDir: 'out',
      method: {},
      runCell,
      currentGitHead: 'cur',
      fsApi: mk(),
      log: () => {},
    });
    expect(known.rerun).toEqual(['online-login-high']);
    const unknown = await runMatrix({
      cells: plan,
      outDir: 'out',
      method: {},
      runCell,
      currentGitHead: null,
      fsApi: mk(),
      log: () => {},
    });
    expect(unknown.rerun).toEqual([]);
    expect(unknown.skipped).toEqual(['online-login-high', 'online-teleport-high']);
  });

  it('cell files record tierExplicit from the run metadata, not the tier-less matrix options', async () => {
    const fsApi = memStore();
    await runMatrix({
      cells: plan.slice(0, 1),
      outDir: 'out',
      method: { flags: { repeat: 3, tierExplicit: false } },
      runCell: async (cell) => resultFor(cell.path, [1], { meta: { tierExplicit: true } }),
      fsApi,
      log: () => {},
    });
    const cellFile = JSON.parse(fsApi.files.get('out/online-login-high.json'));
    expect(cellFile.flags).toEqual({ repeat: 3, tierExplicit: true });
    expect(cellFile.results[0].metadata.tierExplicit).toBe(true);
    expect(cellFlags(null, {}, {})).toBeNull();
    expect(cellFlags({ a: 1 }, { tier: 'high' }, {})).toEqual({ a: 1, tierExplicit: true });
    expect(cellFlags({ a: 1 }, {}, {})).toEqual({ a: 1, tierExplicit: false });
  });
});

// a stored Phase 2 cell: no visible block in any run or the summary, flags.tierExplicit false
const phase2Cell = (id, path, gitHead = 'aaa') => {
  const result = resultFor(path, [1, 2, 3], { meta: { gitHead, tierExplicit: true } });
  const runs = result.runs.map(({ visible, ...r }) => r);
  const { visibleOver50, visibleOver100, visibleMaxMs, ...summary } = result.summary;
  return JSON.stringify({
    cell: { id, mode: 'online', path, lookAround: false, tier: 'high' },
    at: `2026-01-0${path === 'login' ? 1 : 2}T00:00:00Z`,
    flags: { repeat: 3, tierExplicit: false },
    results: [{ ...result, runs, summary }],
  });
};

describe('rederiveOutDir (no recapture)', () => {
  it('rewrites every arrival cell from its stored runs, fixes flags, keeps the summary method', () => {
    const fsApi = memStore({
      'out/online-login-high.json': phase2Cell('online-login-high', 'login'),
      'out/online-teleport-high.json': phase2Cell('online-teleport-high', 'teleport'),
      'out/post-load.json': JSON.stringify({
        cell: { id: 'pl' },
        results: [{ scenario: 'post-load', runs: [] }],
      }),
      'out/summary.json': JSON.stringify({
        method: { note: 'kept', flags: { repeat: 7, tierExplicit: false } },
        cells: [],
      }),
    });
    const before = JSON.parse(fsApi.files.get('out/online-teleport-high.json'));
    expect(before.results[0].summary.visibleOver50).toBeUndefined();
    const postLoad = fsApi.files.get('out/post-load.json');
    const { rederived, summary } = rederiveOutDir({ outDir: 'out', fsApi, now: () => 'T' });
    expect(rederived.sort()).toEqual(['online-login-high', 'online-teleport-high']);
    const after = JSON.parse(fsApi.files.get('out/online-teleport-high.json'));
    expect(after.flags).toEqual({ repeat: 3, tierExplicit: true });
    expect(after.results[0].summary.visibleOver50).toBe(2);
    expect(after.results[0].runs[0].visible).toMatchObject({ over50: 1 });
    expect(after.results[0].metadata.rederived.at).toBe('T');
    // not an arrival cell: byte for byte untouched
    expect(fsApi.files.get('out/post-load.json')).toBe(postLoad);
    const written = JSON.parse(fsApi.files.get('out/summary.json'));
    expect(written.method).toEqual({
      note: 'kept',
      // every cell named its tier, so the matrix flags now agree with the cells
      flags: { repeat: 7, tierExplicit: true },
      rederivedAt: 'T',
      generatedAt: 'T',
    });
    expect(written.cells.find((c) => c.id === 'online-teleport-high').compact.visibleOver50).toBe(
      2,
    );
    expect(summary.cells.map((c) => c.id)).toContain('pl');
  });
});

describe('post_load_baseline CLI on a real directory', () => {
  it('--table prints every cell file (never a stale summary.json) and warns on mixed commits', async () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'post-load-baseline-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      fs.writeFileSync(
        nodePath.join(dir, 'online-login-high.json'),
        phase2Cell('online-login-high', 'login', 'aaa'),
      );
      fs.writeFileSync(
        nodePath.join(dir, 'online-teleport-high.json'),
        phase2Cell('online-teleport-high', 'teleport', 'bbb'),
      );
      // stale and valid-shaped: a cell file body under the summary.json name
      fs.writeFileSync(nodePath.join(dir, 'summary.json'), phase2Cell('stale-cell', 'teleport'));
      await main(['--out-dir', dir, '--table']);
      const out = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(out).toContain('| online-login-high |');
      expect(out).toContain('| online-teleport-high |');
      expect(out).not.toContain('stale-cell');
      expect(warn.mock.calls.map((c) => c.join(' '))).toEqual([
        'WARNING: the summary mixes code commits: aaa (1 cells), bbb (1 cells)',
      ]);
      log.mockClear();
      await main(['--out-dir', dir, '--rederive']);
      const reOut = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(reOut).toContain('baseline: re-derived 2 cells');
      expect(reOut).toContain('| online-teleport-high |');
      const summary = JSON.parse(fs.readFileSync(nodePath.join(dir, 'summary.json'), 'utf8'));
      expect(summary.cells.map((c) => c.id)).toEqual(['online-login-high', 'online-teleport-high']);
      expect(summary.mixedCommits).toBe(true);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
