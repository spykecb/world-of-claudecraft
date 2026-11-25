import { describe, expect, it, vi } from 'vitest';
import { main, parseArgs, planFromArgs } from '../scripts/post_load_baseline.mjs';
import { ARRIVAL_PATHS } from '../scripts/profiler/arrival_core.mjs';
import {
  summarizeArrivalResult,
  summarizeArrivalRun,
} from '../scripts/profiler/arrival_summary.mjs';
import {
  BASELINE_DEFAULT_RUNS,
  baselineTable,
  buildBaselineSummary,
  cellId,
  compactCell,
  expandCells,
  parseCellSpec,
  runMatrix,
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

  it('parses path[+look][@tier][:mode] and refuses typos', () => {
    expect(parseCellSpec('delve-enter+look@high:offline')).toMatchObject({
      mode: 'offline',
      path: 'delve-enter',
      lookAround: true,
      tier: 'high',
      id: 'offline-delve-enter-look-high',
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
    expect(plan.cells.map((c) => c.id)).toEqual([
      'online-login-high',
      'online-login-look-high',
      'online-teleport-high',
      'online-teleport-look-high',
    ]);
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

// a finished arrival result with `n` valid runs
const frames = (endMs) => Array.from({ length: endMs / 10 + 1 }, (_, i) => i * 10);
function resultFor(path, over50s) {
  const runs = over50s.map((count, i) => {
    const gaps = Array.from({ length: count }, (_, k) => [9000 + k * 200, 9100 + k * 200]);
    const fr = frames(40000).filter((t) => !gaps.some(([a, b]) => t > a && t < b));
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
      gpuPrep: [],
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
    metadata: { buildKind: 'bundle', profile: 'warm' },
    runs,
    summary: summarizeArrivalResult(runs),
  };
}

describe('compactCell and the table', () => {
  it('keeps the frozen statistic: median >50 with min, max, IQR; settle with settled/N; the guards', () => {
    const c = compactCell(resultFor('teleport', [1, 3, 2, 5, 4, 2, 3]));
    expect(c.validRuns).toBe(7);
    expect(c.over50).toBe(3);
    expect(c.over50Spread).toMatchObject({ n: 7, min: 1, max: 5, iqr: 1.5 });
    expect(c.settledRuns).toBe(7);
    expect(c.observedKinds).toEqual(['reveal']);
    expect(c.coverToSettledMs).toEqual(expect.any(Number));
    expect(c.curtainUpMs).toBe(2900);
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

  it('formats a markdown row per cell with no dashes or emojis', () => {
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
        { cell, file: 'online-teleport-high.json', result: resultFor('teleport', [1, 3, 2]) },
      ],
    });
    const table = baselineTable(summary);
    const lines = table.split('\n');
    expect(lines[0]).toContain('>50ms median (min-max, IQR)');
    expect(lines[1]).toBe(`| ${Array(9).fill('---').join(' | ')} |`);
    expect(lines[2]).toContain('online-teleport-high');
    expect(lines[2]).toContain('3/3');
    expect(lines[2]).toContain('2.0 (1-3, IQR 1.0)');
    expect(table).not.toMatch(/[\u2013\u2014]/u);
    expect(baselineTable({ cells: [] }).split('\n')).toHaveLength(2);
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

describe('runMatrix (resumable)', () => {
  const memFs = (initial = {}) => {
    const files = new Map(Object.entries(initial));
    return {
      files,
      exists: (f) => files.has(f.replaceAll('\\', '/')),
      read: (f) => files.get(f.replaceAll('\\', '/')),
      write: (f, text) => files.set(f.replaceAll('\\', '/'), text),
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
      'out/online-login-high.json': JSON.stringify({ results: [resultFor('login', [1])] }),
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
