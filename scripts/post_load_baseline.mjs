// Resumable capture of the post-load baseline matrix (path x look-around x tier). One raw JSON per
// cell under --out-dir plus a combined summary.json; re-running the same command skips every cell
// whose JSON already exists. It does NOT write docs/perf/post-load/baseline.md: print the table
// with --table and paste it.
//
//   node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --mode online \
//     --tiers high,low --runs 7 --profile warm --intro seen
//   node scripts/post_load_baseline.mjs --out-dir tmp/b --cells login,teleport+look@high:online
//   node scripts/post_load_baseline.mjs --out-dir docs/perf/post-load --table   (print only)
//
// A cell id carries a non-default --profile (-cold) and --intro (-play), so a cold or intro-play
// capture in the same --out-dir is its own cell, never resumed from or mixed with the warm one.
// Flags: --mode online|offline (default online; a production bundle has no offline mode, offline
// cells are dev smoke and need --allow-dev), --paths a,b (default all), --look both|on|off,
// --tiers high,low, --cells <spec,spec> (path[+look][@tier][:mode], overrides the cross product),
// --runs N (default 7), --warmup N (default 1, discarded), --profile warm|cold (default warm),
// --intro seen|play, --allow-dev, --dpr 1|2, --out-dir DIR (required), --table.
// Env: GAME_URL, SERVER_URL (loopback only online), BROWSER_PATH.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ARRIVAL_PATHS } from './profiler/arrival_core.mjs';
import { runArrival } from './profiler/arrival_run.mjs';
import {
  BASELINE_DEFAULT_RUNS,
  BASELINE_DEFAULT_TIERS,
  BASELINE_DEFAULT_WARMUP,
  baselineTable,
  expandCells,
  runMatrix,
} from './profiler/baseline_matrix.mjs';
import { normalizePostLoadOptions } from './profiler/post_load_run.mjs';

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
  return { cells, opts, dpr: Number(a.dpr ?? 1), mode };
}

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  const outDir = typeof a['out-dir'] === 'string' ? a['out-dir'] : null;
  if (!outDir) throw new Error('post_load_baseline needs --out-dir DIR');
  if (a.table) {
    const summaryFile = path.join(outDir, 'summary.json');
    console.log(baselineTable(JSON.parse(fs.readFileSync(summaryFile, 'utf8'))));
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
  const { ran, skipped, failed, summary } = await runMatrix({
    cells,
    outDir,
    method,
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
      });
      return results[0];
    },
  });
  console.log(`baseline: ran ${ran.length}, skipped ${skipped.length}, failed ${failed.length}`);
  for (const f of failed) console.log(`  FAILED ${f.id}: ${f.error}`);
  console.log(baselineTable(summary));
  if (failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
