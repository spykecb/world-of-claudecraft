// Resumable capture of the post-load baseline matrix (path x look-around x tier). One raw JSON per
// cell under --out-dir plus a combined summary.json; re-running the same command skips every cell
// whose JSON already exists. It does NOT write docs/perf/post-load/baseline.md: print the table
// with --table and paste it.
//
//   node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --mode online \
//     --tiers high,low --runs 7 --profile warm --intro seen
//   node scripts/post_load_baseline.mjs --out-dir tmp/b --cells login,teleport+look@high:online
//   node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --table   (print only)
//   node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --rederive
//     (recompute every cell from its stored per-run data with the current rules, no recapture;
//      rewrites the cell files' results and summary.json, then prints the table)
//
// A resumed capture reruns any cell captured at another git HEAD than the current one, and the
// table warns when the cells in --out-dir span more than one commit or repeat a cell id.
// A cell id carries a non-default --profile (-cold) and --intro (-play), so a cold or intro-play
// capture in the same --out-dir is its own cell, never resumed from or mixed with the warm one.
// Flags: --mode online|offline (default online; a production bundle has no offline mode, offline
// cells are dev smoke and need --allow-dev), --paths a,b (default all), --look both|on|off,
// --tiers high,low, --cells <spec,spec> (path[+look][@tier][:mode], overrides the cross product),
// --runs N (default 7), --warmup N (default 1, discarded), --profile warm|cold (default warm),
// --intro seen|play, --allow-dev, --dpr 1|2, --out-dir DIR (required), --table, --rederive.
// Env: GAME_URL, SERVER_URL (loopback only online), BROWSER_PATH.
import { pathToFileURL } from 'node:url';
import { ARRIVAL_PATHS } from './profiler/arrival_core.mjs';
import { runArrival } from './profiler/arrival_run.mjs';
import {
  BASELINE_DEFAULT_RUNS,
  BASELINE_DEFAULT_TIERS,
  BASELINE_DEFAULT_WARMUP,
  baselineTable,
  baselineWarnings,
  expandCells,
  rederiveOutDir,
  runMatrix,
  summarizeOutDir,
} from './profiler/baseline_matrix.mjs';
import { normalizePostLoadOptions, readGitInfo } from './profiler/post_load_run.mjs';

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      a[t.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else a._.push(t);
  }
  return a;
}

const list = (value) =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

/** The matrix plan from CLI args: cells plus the shared run options (validated). */
export function planFromArgs(a) {
  const mode = a.mode ?? 'online';
  const opts = normalizePostLoadOptions({
    repeat: a.runs ?? BASELINE_DEFAULT_RUNS,
    warmup: a.warmup ?? BASELINE_DEFAULT_WARMUP,
    profile: a.profile,
    intro: a.intro,
    allowDev: a['allow-dev'] ?? a.allowDev,
  });
  const cells = expandCells({
    cells: list(a.cells),
    paths: list(a.paths) ?? ARRIVAL_PATHS,
    look: a.look ?? 'both',
    tiers: list(a.tiers) ?? BASELINE_DEFAULT_TIERS,
    mode,
    // the protocol is part of each cell id, so a cold capture never resumes as a warm one
    profile: opts.profile,
    intro: opts.intro,
  });
  // the matrix options carry no tier (each cell carries its own), so tierExplicit here says
  // whether every cell names one; each cell file's flags take it from that run's metadata
  return {
    cells,
    opts: { ...opts, tierExplicit: cells.every((c) => typeof c.tier === 'string') },
    dpr: Number(a.dpr ?? 1),
    mode,
  };
}

/** Print the summary's warnings (mixed commits, duplicate cells) and then its table. */
function printSummary(summary, log) {
  for (const line of baselineWarnings(summary)) console.warn(line);
  log(baselineTable(summary));
}

export async function main(argv = process.argv.slice(2), { gitHead = undefined } = {}) {
  const a = parseArgs(argv);
  const log = (...x) => console.log(...x);
  const outDir = typeof a['out-dir'] === 'string' ? a['out-dir'] : null;
  if (!outDir) throw new Error('post_load_baseline needs --out-dir DIR');
  if (a.rederive) {
    const { rederived, summary } = rederiveOutDir({ outDir });
    log(`baseline: re-derived ${rederived.length} cells in ${outDir} (no recapture)`);
    printSummary(summary, log);
    return;
  }
  if (a.table) {
    printSummary(summarizeOutDir({ outDir, method: {} }), log);
    return;
  }
  const { cells, opts, dpr } = planFromArgs(a);
  const method = {
    flags: opts,
    dpr,
    cellCount: cells.length,
    note: 'evidence class: no-vsync attribution, not perceptual; flags and machine are recorded per cell in metadata',
  };
  console.log(`baseline: ${cells.length} cells -> ${outDir} (resumable)`);
  const { ran, skipped, rerun, failed, summary } = await runMatrix({
    cells,
    outDir,
    method,
    currentGitHead: gitHead === undefined ? readGitInfo().gitHead : gitHead,
    runCell: async (cell) => {
      const { results } = await runArrival({
        mode: cell.mode,
        path: cell.path,
        lookAround: cell.lookAround,
        tier: cell.tier,
        dpr,
        repeat: opts.repeat,
        warmup: opts.warmup,
        profile: cell.profile ?? opts.profile,
        intro: cell.intro ?? opts.intro,
        allowDev: opts.allowDev,
        launchOpts: { shotDir: null },
        // the cell files this run writes must not mark the tree dirty
        outDir,
      });
      return results[0];
    },
  });
  console.log(
    `baseline: ran ${ran.length} (${rerun.length} rerun at a new commit), skipped ${skipped.length}, failed ${failed.length}`,
  );
  for (const f of failed) console.log(`  FAILED ${f.id}: ${f.error}`);
  printSummary(summary, log);
  if (failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
