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
    transferToSettledMs: s.transferToSettledMs ?? null,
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

/** The combined summary.json: the method block plus one compact entry per finished cell. */
export function buildBaselineSummary({ method, cells }) {
  return {
    generatedAt: method?.generatedAt ?? null,
    method,
    cells: cells.map(({ cell, file, result }) => ({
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
      compact: compactCell(result),
    })),
  };
}

const n0 = (x) =>
  x === null || x === undefined || !Number.isFinite(x) ? '-' : String(Math.round(x));
const n1 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(1));

/** ` [min / median / max (IQR q)]` when the spread has values, else nothing. */
const withSpread = (spread, digits = 0) => (spread?.n ? ` [${formatSpread(spread, digits)}]` : '');

/**
 * The markdown table of the baseline. One row per cell: valid/runs, the primary statistic
 * (median >50 ms count in (0, 10 s] with min-max and IQR), the censored settle median with
 * settledRuns/N, the guards (cover-to-settled, curtain-up, reveal frame) and the
 * transfer-anchored >50 count. The frozen statistic is min, max and IQR always, so settle,
 * cover-to-settled, curtain-up and reveal-frame each carry their `[min / median / max (IQR)]`
 * (the settle one over the settled runs only). A censored settle prints "unsettled". No em
 * dashes, no emojis.
 */
export function baselineTable(summary) {
  const head = [
    'cell',
    'valid/runs',
    '>50ms median (min-max, IQR)',
    'settle ms median (settled/N) [min / median / max (IQR)]',
    'cover-to-settled ms [min / median / max (IQR)]',
    'curtain-up ms [min / median / max (IQR)]',
    'reveal-frame ms [min / median / max (IQR)]',
    'transfer >50ms',
    'live-program',
  ];
  const rows = (summary?.cells ?? []).map((c) => {
    const k = c.compact;
    const spread = k.over50Spread;
    const over50 = spread?.n
      ? `${n1(k.over50)} (${n0(spread.min)}-${n0(spread.max)}, IQR ${n1(spread.iqr)})`
      : '-';
    const settle =
      (k.settleCensored
        ? `unsettled (${k.settledRuns}/${k.validRuns})`
        : `${n0(k.settleMs)} (${k.settledRuns}/${k.validRuns})`) + withSpread(k.settleSpread);
    const cover = k.coverToSettledCensored
      ? 'unsettled'
      : `${n0(k.coverToSettledMs)}${withSpread(k.coverToSettledSpread)}`;
    return [
      c.id,
      `${k.validRuns}/${k.runs}`,
      over50,
      settle,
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

/**
 * The combined summary over EVERY captured cell file in outDir (not just the cells of one
 * invocation), ordered by capture time, so warm, cold and per-tier runs share one table.
 * summary.json itself and any unreadable or cell-less file are ignored.
 */
export function summarizeOutDir({
  outDir,
  method,
  fsApi = defaultFs,
  now = () => new Date().toISOString(),
}) {
  const found = [];
  for (const name of fsApi.list(outDir)) {
    if (!name.endsWith('.json') || name === 'summary.json') continue;
    try {
      const parsed = JSON.parse(fsApi.read(path.join(outDir, name)));
      const result = parsed?.results?.[0];
      if (parsed?.cell?.id && result) {
        found.push({ cell: parsed.cell, file: name, result, at: String(parsed.at ?? '') });
      }
    } catch {
      // not a cell file
    }
  }
  found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.file < b.file ? -1 : 1));
  return buildBaselineSummary({
    method: { ...method, generatedAt: now() },
    cells: found.map(({ cell, file, result }) => ({ cell, file, result })),
  });
}

/**
 * Run (or resume) the matrix. For every cell: skip when `<outDir>/<id>.json` already holds a
 * result; else `runCell(cell)` (a function returning the profile.mjs-shaped result) and write the
 * cell file. A cell that throws is logged, written as nothing, and the matrix continues, so one
 * bad cell never costs the rest. Returns { ran, skipped, failed, summary } with summary.json
 * rewritten from every cell file present. Injectable `runCell`, `fsApi` and `log`.
 */
export async function runMatrix({
  cells,
  outDir,
  method,
  runCell,
  fsApi = defaultFs,
  log = console.log,
  now = () => new Date().toISOString(),
}) {
  const ran = [];
  const skipped = [];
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
    if (load(file)) {
      skipped.push(cell.id);
      log(`baseline: skip ${cell.id} (already captured)`);
      continue;
    }
    log(`baseline: run ${cell.id}`);
    try {
      const result = await runCell(cell);
      fsApi.write(
        file,
        JSON.stringify(
          { cell, at: now(), flags: method?.flags ?? null, results: [result] },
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
  return { ran, skipped, failed, summary };
}
