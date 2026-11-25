// The baseline capture matrix (pure planning + a resumable runner + the table formatter) behind
// `node scripts/post_load_baseline.mjs`. A CELL is one measured configuration: mode x path x
// look-around x tier. Every cell is its own raw JSON under --out-dir, so a long capture can be
// stopped and resumed (a cell whose JSON already parses is skipped), and a combined
// summary.json is rebuilt from whatever cell files exist. `baselineTable(summary)` turns that
// summary into the markdown table of docs/perf/post-load/baseline.md (the caller writes the doc).
import fs from 'node:fs';
import path from 'node:path';
import { ARRIVAL_PATHS } from './arrival_core.mjs';
import { formatSpread } from './arrival_format.mjs';
import { rederiveArrivalResult } from './arrival_summary.mjs';

/** Discarded warm-up runs and measured runs per cell unless the CLI says otherwise. */
export const BASELINE_DEFAULT_RUNS = 7;
export const BASELINE_DEFAULT_WARMUP = 1;
export const BASELINE_DEFAULT_TIERS = Object.freeze(['high', 'low']);
export const BASELINE_MODES = Object.freeze(['offline', 'online']);
/** The protocol knobs a cell carries (the post-load flags); the first of each is the default. */
export const BASELINE_PROFILES = Object.freeze(['warm', 'cold']);
export const BASELINE_INTROS = Object.freeze(['seen', 'play']);

const slug = (s) => String(s).replace(/[^a-z0-9]+/gi, '_');

/**
 * `<mode>-<path>[-look]-<tier>[-cold][-play]`: the cell id and (plus .json) its file name. The
 * protocol is part of the identity: a cold-profile or intro-play capture is a different
 * measurement and must never be skipped as "already captured" by (or mixed into the summary
 * with) the warm / seen default, whose ids stay unsuffixed.
 */
export function cellId({ mode, path: arrivalPath, lookAround, tier, profile, intro }) {
  const proto =
    (profile && profile !== BASELINE_PROFILES[0] ? `-${slug(profile)}` : '') +
    (intro && intro !== BASELINE_INTROS[0] ? `-${slug(intro)}` : '');
  return `${mode}-${arrivalPath}${lookAround ? '-look' : ''}-${slug(tier ?? 'auto')}${proto}`;
}

/**
 * One cell from the compact text form `path[+look][@tier][:mode]` (for example
 * `delve-enter+look@high:online`). Unspecified parts take the defaults. Throws on an unknown
 * path or mode so a typo never silently drops a cell.
 */
export function parseCellSpec(text, defaults = {}) {
  const m = /^([a-z-]+)(\+look)?(?:@([a-z0-9]+))?(?::([a-z]+))?$/.exec(String(text).trim());
  if (!m) throw new Error(`bad cell "${text}": expected path[+look][@tier][:mode]`);
  const [, p, look, tier, mode] = m;
  if (!ARRIVAL_PATHS.includes(p)) {
    throw new Error(`bad cell "${text}": path must be one of ${ARRIVAL_PATHS.join('|')}`);
  }
  const resolvedMode = mode ?? defaults.mode ?? 'online';
  if (!BASELINE_MODES.includes(resolvedMode)) {
    throw new Error(`bad cell "${text}": mode must be ${BASELINE_MODES.join('|')}`);
  }
  const cell = {
    mode: resolvedMode,
    path: p,
    lookAround: look === '+look',
    tier: tier ?? defaults.tier,
    profile: defaults.profile ?? BASELINE_PROFILES[0],
    intro: defaults.intro ?? BASELINE_INTROS[0],
  };
  if (!cell.tier) throw new Error(`bad cell "${text}": a tier is required (@tier or --tiers)`);
  return { ...cell, id: cellId(cell) };
}

/**
 * The cell list: explicit `cells` (specs, or objects) when given, else the cross product of
 * paths x look-around x tiers in one mode. `look` is 'both' (default), 'on' or 'off'. Order is
 * stable (path, then look-around off before on, then tier) and duplicates are dropped. `profile`
 * and `intro` are the protocol every cell carries (and its id, when not the default). An object
 * cell is validated like a text one: an unknown path or mode throws, a missing mode, profile or
 * intro takes the plan's.
 */
export function expandCells({
  cells,
  paths = ARRIVAL_PATHS,
  look = 'both',
  tiers = BASELINE_DEFAULT_TIERS,
  mode = 'online',
  profile = BASELINE_PROFILES[0],
  intro = BASELINE_INTROS[0],
} = {}) {
  if (!BASELINE_PROFILES.includes(profile)) {
    throw new Error(`--profile must be ${BASELINE_PROFILES.join('|')}, got ${profile}`);
  }
  if (!BASELINE_INTROS.includes(intro)) {
    throw new Error(`--intro must be ${BASELINE_INTROS.join('|')}, got ${intro}`);
  }
  let out;
  if (Array.isArray(cells) && cells.length > 0) {
    out = cells.map((c) => {
      if (typeof c === 'string') return parseCellSpec(c, { mode, tier: tiers[0], profile, intro });
      const cell = { mode, profile, intro, ...c };
      if (!ARRIVAL_PATHS.includes(cell.path)) {
        throw new Error(
          `bad cell: unknown path "${cell.path}", expected ${ARRIVAL_PATHS.join('|')}`,
        );
      }
      if (!BASELINE_MODES.includes(cell.mode)) {
        throw new Error(`bad cell: mode must be ${BASELINE_MODES.join('|')}, got ${cell.mode}`);
      }
      return { ...cell, id: cellId(cell) };
    });
  } else {
    if (!['both', 'on', 'off'].includes(look))
      throw new Error(`--look must be both|on|off, got ${look}`);
    if (!BASELINE_MODES.includes(mode))
      throw new Error(`--mode must be ${BASELINE_MODES.join('|')}`);
    const looks = look === 'both' ? [false, true] : [look === 'on'];
    out = [];
    for (const p of paths) {
      if (!ARRIVAL_PATHS.includes(p)) throw new Error(`unknown path "${p}"`);
      for (const lookAround of looks) {
        for (const tier of tiers) {
          const cell = { mode, path: p, lookAround, tier, profile, intro };
          out.push({ ...cell, id: cellId(cell) });
        }
      }
    }
  }
  const seen = new Set();
  return out.filter((c) => (seen.has(c.id) ? false : seen.add(c.id)));
}

/** The compact, table-ready summary of one cell result (what summary.json keeps per cell). */
export function compactCell(result) {
  const s = result?.summary ?? {};
  const sp = s.spread ?? {};
  const reasons = {};
  for (const run of result?.runs ?? []) {
    for (const reason of run.invalidReasons ?? []) reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    runs: s.runs ?? 0,
    validRuns: s.validRuns ?? 0,
    invalidRuns: s.invalidRuns ?? 0,
    noRevealRuns: s.noRevealRuns ?? 0,
    errorRuns: s.errorRuns ?? 0,
    invalidReasons: reasons,
    observedKinds: s.observedKinds ?? [],
    over50: s.over50 ?? null,
    over50Spread: sp.over50 ?? null,
    over100: s.over100 ?? null,
    settleMs: s.settleMs ?? null,
    settleCensored: s.settleCensored === true,
    settledRuns: s.settledRuns ?? 0,
    settleSpread: sp.settleMs ?? null,
    coverToSettledMs: s.coverToSettledMs ?? null,
    coverToSettledCensored: s.coverToSettledCensored === true,
    coverToSettledSpread: sp.coverToSettledMs ?? null,
    curtainUpMs: s.curtainUpMs ?? null,
    curtainUpSpread: sp.curtainUpMs ?? null,
    revealFrameMs: s.revealFrameMs ?? null,
    revealFrameSpread: sp.revealFrameMs ?? null,
    observedAfterTransferMs: s.observedAfterTransferMs ?? null,
    // mark to observed settle, censored (unsettled ranks +Infinity); NOT transfer.settleMs, which is
    // the last hitch after the mark in the mark-anchored window (see summarizeArrivalResult)
    transferToSettledMs: s.transferToSettledMs ?? null,
    transferToSettledCensored: s.transferToSettledCensored === true,
    transferToSettledRuns: s.transferToSettledRuns ?? null,
    transferToSettledN: s.transferToSettledN ?? null,
    transferToSettledSpread: sp.transferToSettledMs ?? null,
    visibleOver50: s.visibleOver50 ?? null,
    visibleOver50Spread: sp.visibleOver50 ?? null,
    visibleOver100: s.visibleOver100 ?? null,
    visibleMaxMs: s.visibleMaxMs ?? null,
    visibleMaxSpread: sp.visibleMaxMs ?? null,
    transfer: s.transfer
      ? {
          over50: s.transfer.over50,
          over50Spread: s.transfer.over50Spread,
          settleMs: s.transfer.settleMs,
          settleCensored: s.transfer.settleCensored,
          settledRuns: s.transfer.settledRuns,
          validRuns: s.transfer.validRuns,
        }
      : null,
    liveProgram: s.liveProgram ?? null,
    segments: Object.fromEntries(
      Object.entries(s.segments ?? {}).map(([name, seg]) => [
        name,
        {
          over50: seg.over50,
          over50Spread: seg.over50Spread,
          maxFrameMs: seg.maxFrameMs,
          fps: seg.fps,
          liveProgramEvents: seg.liveProgramEvents,
          distanceYd: seg.distanceYd ?? null,
        },
      ]),
    ),
  };
}

/** The commit a cell was captured at: gitHead, dirty and (when the run recorded it) dirtyPaths. */
export function cellCommit(result) {
  const meta = result?.metadata ?? {};
  const out = {
    gitHead: typeof meta.gitHead === 'string' ? meta.gitHead : null,
    dirty: typeof meta.dirty === 'boolean' ? meta.dirty : null,
  };
  if (Array.isArray(meta.dirtyPaths)) out.dirtyPaths = meta.dirtyPaths;
  return out;
}

/**
 * The combined summary.json: the method block plus one compact entry per finished cell. Every
 * row carries its commit (cellCommit); gitHeads lists the distinct known heads and mixedCommits
 * is true when the rows span more than one (a table that mixes code under test). duplicates
 * (from summarizeOutDir) names cell ids found in more than one file.
 */
export function buildBaselineSummary({ method, cells, duplicates = [] }) {
  const rows = cells.map(({ cell, file, result }) => ({
    id: cell.id,
    mode: cell.mode,
    path: cell.path,
    lookAround: cell.lookAround,
    tier: cell.tier,
    cellProfile: cell.profile ?? null,
    intro: cell.intro ?? null,
    file,
    label: result?.label ?? null,
    buildKind: result?.metadata?.buildKind ?? null,
    profile: result?.metadata?.profile ?? null,
    ...cellCommit(result),
    compact: compactCell(result),
  }));
  const gitHeads = [...new Set(rows.map((r) => r.gitHead).filter(Boolean))];
  return {
    generatedAt: method?.generatedAt ?? null,
    method,
    gitHeads,
    mixedCommits: gitHeads.length > 1,
    duplicates,
    cells: rows,
  };
}

/** Warning lines for a summary: mixed commits and duplicate cell ids (empty when clean). */
export function baselineWarnings(summary) {
  const out = [];
  if (summary?.mixedCommits) {
    const byHead = summary.gitHeads.map(
      (h) => `${h.slice(0, 10)} (${summary.cells.filter((c) => c.gitHead === h).length} cells)`,
    );
    out.push(`WARNING: the summary mixes code commits: ${byHead.join(', ')}`);
  }
  for (const d of summary?.duplicates ?? []) {
    out.push(`WARNING: duplicate cell ${d.id}: kept ${d.kept}, ignored ${d.dropped.join(', ')}`);
  }
  return out;
}

const n0 = (x) =>
  x === null || x === undefined || !Number.isFinite(x) ? '-' : String(Math.round(x));
const n1 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(1));

/** ` [min / median / max (IQR q)]` when the spread has values, else nothing. */
const withSpread = (spread, digits = 0) => (spread?.n ? ` [${formatSpread(spread, digits)}]` : '');

/** `median (min-max, IQR q)` of a count, '-' with no value. */
const countCell = (value, spread) =>
  spread?.n ? `${n1(value)} (${n0(spread.min)}-${n0(spread.max)}, IQR ${n1(spread.iqr)})` : '-';

/** The table header (also the column contract the tests pin). */
export const BASELINE_TABLE_HEAD = Object.freeze([
  'cell',
  'valid/runs',
  '>50ms median (min-max, IQR)',
  'visible >50ms median (min-max, IQR), max ms',
  'settle ms median (settled/N) [min / median / max (IQR)]',
  'transfer-to-settled ms, mark to observed settle (settled/N)',
  'cover-to-settled ms [min / median / max (IQR)]',
  'curtain-up ms [min / median / max (IQR)]',
  'reveal-frame ms [min / median / max (IQR)]',
  'transfer >50ms',
  'live-program',
]);

/**
 * The markdown table of the baseline. One row per cell: valid/runs, the primary statistic
 * (median >50 ms count in (0, 10 s] after the observed anchor, with min-max and IQR), the
 * visible-hitch count (visibleHitches: what the player sees from the mark, unclipped, with the
 * median longest visible frame), the censored settle median with settledRuns/N, the censored
 * mark-to-settled median with its settled/N (the observed anchor offset plus the observed settle;
 * NOT the transfer window's own settle), the guards (cover-to-settled, curtain-up, reveal frame)
 * and the transfer-anchored >50 count. Settle, cover-to-settled, curtain-up and reveal-frame each
 * carry their `[min / median / max (IQR)]` (the settle one over the settled runs only). A
 * censored median prints "unsettled". No em dashes, no emojis.
 */
export function baselineTable(summary) {
  const head = BASELINE_TABLE_HEAD;
  const rows = (summary?.cells ?? []).map((c) => {
    const k = c.compact;
    const settle =
      (k.settleCensored
        ? `unsettled (${k.settledRuns}/${k.validRuns})`
        : `${n0(k.settleMs)} (${k.settledRuns}/${k.validRuns})`) + withSpread(k.settleSpread);
    const visible = k.visibleOver50Spread?.n
      ? `${countCell(k.visibleOver50, k.visibleOver50Spread)}, max ${n1(k.visibleMaxMs)}`
      : '-';
    const ttsN = k.transferToSettledN;
    const tts = !ttsN
      ? '-'
      : `${k.transferToSettledCensored ? 'unsettled' : n0(k.transferToSettledMs)} (${k.transferToSettledRuns ?? 0}/${ttsN})`;
    const cover = k.coverToSettledCensored
      ? 'unsettled'
      : `${n0(k.coverToSettledMs)}${withSpread(k.coverToSettledSpread)}`;
    return [
      c.id,
      `${k.validRuns}/${k.runs}`,
      countCell(k.over50, k.over50Spread),
      visible,
      settle,
      tts,
      cover,
      `${n0(k.curtainUpMs)}${withSpread(k.curtainUpSpread)}`,
      `${n1(k.revealFrameMs)}${withSpread(k.revealFrameSpread, 1)}`,
      k.transfer ? n1(k.transfer.over50) : '-',
      k.liveProgram ? n1(k.liveProgram.observedWindow) : '-',
    ];
  });
  const line = (cols) => `| ${cols.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

const defaultFs = {
  exists: (file) => fs.existsSync(file),
  read: (file) => fs.readFileSync(file, 'utf8'),
  write: (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  },
  list: (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []),
};

/** Every cell file in outDir: { name, parsed, cell, result, at } (summary.json and junk skipped). */
function readCellFiles(outDir, fsApi) {
  const found = [];
  for (const name of fsApi.list(outDir)) {
    if (!name.endsWith('.json') || name === 'summary.json') continue;
    try {
      const parsed = JSON.parse(fsApi.read(path.join(outDir, name)));
      const result = parsed?.results?.[0];
      if (parsed?.cell?.id && result) {
        found.push({ name, parsed, cell: parsed.cell, result, at: String(parsed.at ?? '') });
      }
    } catch {
      // not a cell file
    }
  }
  return found;
}

// capture time, then file name: the order of the table and of "newer" for duplicates
const byCaptureTime = (a, b) =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * The combined summary over EVERY captured cell file in outDir (not just the cells of one
 * invocation), ordered by capture time (`at`, ties by file name), so warm, cold and per-tier
 * runs share one table. summary.json itself and any unreadable or cell-less file are ignored.
 * The same cell id in two files is a duplicate: the newer by `at` is kept (equal `at`: the later
 * file name) and the summary's duplicates list names both. Rows spanning more than one gitHead
 * set mixedCommits (baselineWarnings prints it).
 */
export function summarizeOutDir({
  outDir,
  method,
  fsApi = defaultFs,
  now = () => new Date().toISOString(),
}) {
  const found = readCellFiles(outDir, fsApi).sort(byCaptureTime);
  const byId = new Map();
  for (const f of found) {
    if (!byId.has(f.cell.id)) byId.set(f.cell.id, []);
    byId.get(f.cell.id).push(f);
  }
  const duplicates = [];
  const kept = [];
  for (const [id, files] of byId) {
    const newest = files[files.length - 1];
    kept.push(newest);
    if (files.length > 1) {
      duplicates.push({ id, kept: newest.name, dropped: files.slice(0, -1).map((f) => f.name) });
    }
  }
  kept.sort(byCaptureTime);
  return buildBaselineSummary({
    method: { ...method, generatedAt: now() },
    cells: kept.map(({ cell, name, result }) => ({ cell, file: name, result })),
    duplicates,
  });
}

/**
 * The top-level flags a cell file records: the matrix flags with tierExplicit taken from the
 * cell's own run metadata (the matrix-level options carry no tier, every cell carries its own),
 * falling back to whether the cell names a tier.
 */
export function cellFlags(flags, cell, result) {
  if (!flags) return null;
  const meta = result?.metadata?.tierExplicit;
  return {
    ...flags,
    tierExplicit: typeof meta === 'boolean' ? meta : typeof cell?.tier === 'string',
  };
}

/**
 * Run (or resume) the matrix. For every cell: skip when `<outDir>/<id>.json` already holds a
 * result captured at `currentGitHead`; a result captured at ANOTHER commit (or with no recorded
 * commit) is rerun and overwritten, so a resumed table never mixes code under test. With
 * currentGitHead null (git unavailable) any existing result is skipped. Else `runCell(cell)` (a
 * function returning the profile.mjs-shaped result) and write the cell file. A cell that throws
 * is logged, written as nothing, and the matrix continues, so one bad cell never costs the rest.
 * Returns { ran, skipped, rerun, failed, summary } with summary.json rewritten from every cell
 * file present. Injectable `runCell`, `fsApi`, `log` and `now`.
 */
export async function runMatrix({
  cells,
  outDir,
  method,
  runCell,
  currentGitHead = null,
  fsApi = defaultFs,
  log = console.log,
  now = () => new Date().toISOString(),
}) {
  const ran = [];
  const skipped = [];
  const rerun = [];
  const failed = [];
  const load = (file) => {
    if (!fsApi.exists(file)) return null;
    try {
      const parsed = JSON.parse(fsApi.read(file));
      return parsed?.results?.[0] ?? null;
    } catch {
      return null;
    }
  };
  for (const cell of cells) {
    const file = path.join(outDir, `${cell.id}.json`);
    const existing = load(file);
    if (existing) {
      const head = cellCommit(existing).gitHead;
      if (typeof currentGitHead !== 'string' || head === currentGitHead) {
        skipped.push(cell.id);
        log(`baseline: skip ${cell.id} (already captured)`);
        continue;
      }
      rerun.push(cell.id);
      log(
        `baseline: rerun ${cell.id} (captured at ${head ?? 'an unknown commit'}, now ${currentGitHead})`,
      );
    } else {
      log(`baseline: run ${cell.id}`);
    }
    try {
      const result = await runCell(cell);
      fsApi.write(
        file,
        JSON.stringify(
          { cell, at: now(), flags: cellFlags(method?.flags, cell, result), results: [result] },
          null,
          2,
        ),
      );
      ran.push(cell.id);
    } catch (error) {
      failed.push({ id: cell.id, error: String(error?.message ?? error) });
      log(`baseline: ${cell.id} failed: ${error?.message ?? error}`);
    }
  }
  const summary = summarizeOutDir({ outDir, method, fsApi, now });
  fsApi.write(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  return { ran, skipped, rerun, failed, summary };
}

/**
 * Re-derive every cell in outDir from its STORED per-run data with the current rules
 * (rederiveArrivalResult), without recapturing: each cell file's results[0] (runs, median,
 * summary) is rewritten, its top-level flags.tierExplicit is corrected from the metadata, and
 * summary.json is rebuilt (keeping its method block, whose flags.tierExplicit becomes true when
 * every re-derived cell's metadata says so). Files that are not arrival cell files are
 * left alone. Returns { rederived: [ids], summary }.
 */
export function rederiveOutDir({
  outDir,
  fsApi = defaultFs,
  now = () => new Date().toISOString(),
}) {
  const at = now();
  const rederived = [];
  let allTiersExplicit = true;
  for (const f of readCellFiles(outDir, fsApi)) {
    if (f.result.scenario !== 'arrival') continue;
    if (f.result.metadata?.tierExplicit !== true) allTiersExplicit = false;
    const next = {
      ...f.parsed,
      flags: cellFlags(f.parsed.flags, f.cell, f.result),
      results: [rederiveArrivalResult(f.result, { at }), ...f.parsed.results.slice(1)],
    };
    fsApi.write(path.join(outDir, f.name), JSON.stringify(next, null, 2));
    rederived.push(f.cell.id);
  }
  let method = {};
  const summaryFile = path.join(outDir, 'summary.json');
  if (fsApi.exists(summaryFile)) {
    try {
      method = JSON.parse(fsApi.read(summaryFile))?.method ?? {};
    } catch {
      method = {};
    }
  }
  // the matrix-level flags carry no tier; they agree with the cells when every cell named one
  if (method.flags && rederived.length > 0) {
    method = { ...method, flags: { ...method.flags, tierExplicit: allTiersExplicit } };
  }
  const summary = summarizeOutDir({
    outDir,
    method: { ...method, rederivedAt: at },
    fsApi,
    now: () => at,
  });
  fsApi.write(summaryFile, JSON.stringify(summary, null, 2));
  return { rederived, summary };
}
