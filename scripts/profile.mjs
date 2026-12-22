// Unified game performance profiler CLI (headed, real GPU).
//
// Drives the real game through a named scenario and prints rich metrics: FPS +
// 1%/0.1% lows + frame percentiles + jank, renderer/main-loop phase split, draw
// calls / triangles / views, and FREEZE ATTRIBUTION (which hitches were shader
// compiles vs view builds vs long tasks). Supports A/B: save a baseline, re-run
// after a change, get the diff.
//
//   npm run dev                                 # :5173  (always)
//   ALLOW_DEV_COMMANDS=1 npm run server         # :8787  (crowd or --mode online)
//   node scripts/profile.mjs <scenario> [opts]
//
// Scenarios:  fps | tour | combat | freeze | tiers | crowd | walk | play | post-load | arrival
//   play = walk + RMB camera look + jump + cast every ability (finds first-cast
//          ability VFX compiles and camera-reveal hitches a plain walk misses)
//   post-load = what the first 10 s after the loading curtain lifts feel like: a FRESH browser
//          per run (vsync off, uncapped frame loop, governor off), frame intervals from the
//          reveal, settle time (end of the last >50 ms frame, followed by 3 s quiet), >50/>100
//          ms counts, FPS per window, long tasks, busy ms per window. Online mode needs a LOCAL
//          ALLOW_DEV_COMMANDS=1 server whose /api/status (through GAME_URL) reports the
//          profiler capability.
//          e.g. node scripts/profile.mjs post-load --mode offline --tier high --repeat 5 \
//            --out tmp/pl.json
//   arrival = post-load for every entry path, not just login: the first 10 s after a teleport,
//          a Drowned Litany delve enter or leave, or a Hollow Crypt dungeon enter or leave, plus an
//          optional look-around (camera orbit, then a 60 yd walk). Same protocol and flags as
//          post-load; both the observed (curtain reveal or detected change) and the transfer
//          (command) anchored windows are reported. Needs a LOCAL ALLOW_DEV_COMMANDS=1 server
//          online, and --allow-dev against a vite dev server (smoke only).
//          e.g. node scripts/profile.mjs arrival --path delve-enter --mode online --look-around
//            --tier high --repeat 7 --out tmp/arrival.json
//          (matrix capture: node scripts/post_load_baseline.mjs)
// Options:
//   --path login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave   arrival only
//   --look-around                  arrival only: orbit the camera 360 deg in 3 s, then walk 60 yd
//   --walk-heading <rad>           arrival look-around only: pin the walk's first heading (sim
//                                  convention, 0 = +z); the login spawn walks clear at 1.05
//   --tier low|medium|high|ultra|insane   force a tier (default: auto-detect; post-load records
//                                  it, and cross-machine comparisons need it explicit)
//   --dpr 1|2                       device pixel ratio (default 1)
//   --mode offline|online          (crowd forces online; others default offline)
//   --repeat N                     post-load only: N measured fresh-browser runs, median reported
//                                  (default 1)
//   --warmup N                     post-load only: N discarded runs before the measured ones
//                                  (default 1; recorded in the JSON, never in a median)
//   --profile warm|cold            post-load only: warm (default) reuses ONE persistent browser
//                                  profile (GPU program + HTTP caches warm, a returning player);
//                                  cold gives every run a fresh temp profile
//   --intro seen|play              post-load only: seen (default) seeds a returning player with
//                                  no first-spawn intro; play lets the intro run
//   --allow-dev                    post-load only: count runs against a vite dev server as valid
//                                  (otherwise invalid: vite-dev-build)
//   --crowd N                      crowd size for the crowd scenario (default 40)
//   --ms N                         sample window per step (default 4000)
//   --out file.json                write the full result JSON
//   --compare baseline.json        diff this run against a saved baseline
//   --label tag                    label the run
//   BROWSER_PATH=/path/to/chrome   browser binary
//
// Exact one-off 40-player sample used alongside the curve gate above:
//   node scripts/profile.mjs crowd --crowd 40 --tier ultra --dpr 1 --ms 4000 \
//     --label pr-2789-head --out tmp/profile-crowd-40-head.json
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveProfileMode } from './lib/profile_mode.mjs';
import { formatArrivalResult } from './profiler/arrival_format.mjs';
import { runArrival } from './profiler/arrival_run.mjs';
import { Profiler } from './profiler/harness.mjs';
import { diffMetrics } from './profiler/metrics.mjs';
import {
  formatPostLoadResult,
  normalizePostLoadOptions,
  runPostLoad,
} from './profiler/post_load_run.mjs';

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--'))
      a[t.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else a._.push(t);
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));
const scenario = args._[0] ?? 'fps';
const TIER = args.tier || undefined;
const DPR = Number(args.dpr ?? 1);
const MS = Number(args.ms ?? 4000);
const CROWD = Number(args.crowd ?? 40);
const PROFILE_MODE = resolveProfileMode(args.mode);

// Open-world waypoints from the starting region outward (cross-biome traversal).
const WAYPOINTS = [
  { x: 0, z: -14, facing: 0, name: 'town' },
  { x: 0, z: 40, facing: Math.PI, name: 'town-edge' },
  { x: 30, z: 120, facing: Math.PI, name: 'open-field' },
  { x: -40, z: 200, facing: Math.PI, name: 'far-north' },
  { x: 120, z: 80, facing: Math.PI / 2, name: 'east' },
];

export async function scenarioFps(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  const out = [];
  await p.teleport(0, -14, 0);
  out.push(await p.sample({ ms: MS, label: 'town-idle' }));
  await p.teleport(0, 60, Math.PI);
  out.push(await p.sample({ ms: MS, label: 'open-idle' }));
  await p.teleport(0, 60, Math.PI);
  await p.setMove({ forward: true });
  out.push(await p.sample({ ms: MS, label: 'open-run' }));
  await p.stopMove();
  return out;
}

export async function scenarioTour(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  const out = [];
  for (const wp of WAYPOINTS) {
    await p.teleport(wp.x, wp.z, wp.facing);
    await p.setMove({ forward: true });
    out.push(await p.sample({ ms: MS, label: `tour-${wp.name}` }));
    await p.stopMove();
  }
  return out;
}

export async function scenarioCombat(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  const out = [];
  // a spot with hostile mobs near the start zone
  await p.teleport(30, 90, Math.PI);
  out.push(await p.sample({ ms: 2500, label: 'pre-combat' }));
  // sample WHILE cycling the action bar so VFX (and first-use shader programs) fire
  const fire = p.combat({ ms: MS });
  out.push(await p.sample({ ms: MS, label: 'combat-vfx' }));
  await fire;
  return out;
}

export async function scenarioFreeze(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  const out = [];
  // cold traversal into ungenerated terrain - the classic streaming/compile stalls
  await p.teleport(0, 30, Math.PI);
  await p.setMove({ forward: true });
  out.push(await p.sample({ ms: Math.max(MS, 7000), label: 'cold-run' }));
  await p.stopMove();
  return out;
}

export async function scenarioTiers(p, mode = PROFILE_MODE) {
  const out = [];
  for (const tier of ['low', 'medium', 'high', 'ultra', 'insane']) {
    await p.enter({ mode, tier });
    await p.teleport(0, 60, Math.PI);
    await p.setMove({ forward: true });
    out.push(await p.sample({ ms: MS, label: `tier-${tier}` }));
    await p.stopMove();
  }
  return out;
}

export async function scenarioCrowd(p) {
  await p.enter({ mode: 'online', tier: TIER });
  const out = [];
  out.push(await p.sample({ ms: MS, label: 'solo' }));
  for (const target of [Math.round(CROWD / 2), CROWD]) {
    const got = await p.spawnCrowd(target, { radius: 28 });
    if (got !== target) throw new Error(`crowd ramp stopped at ${got}/${target} players`);
    await sleep(3000);
    out.push(await p.sample({ ms: MS, label: `crowd-${got}` }));
  }
  await p.setMove({ forward: true });
  out.push(await p.sample({ ms: MS, label: 'crowd-run' }));
  await p.stopMove();
  return out;
}

// Walk continuously across the world on foot (no teleports), crossing zones, and
// collect every freeze with its position + cause as it happens.
export async function scenarioWalk(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  return [await p.walk({ ms: Number(args.ms ?? 70000), heading: Number(args.heading ?? 0) })];
}

// Realistic play session: walk + turn the camera (RMB look) + jump + cast every
// ability. Surfaces first-cast ability VFX compiles and camera-reveal hitches that
// a straight `walk` (camera fixed forward, no abilities) cannot.
export async function scenarioPlay(p, mode = PROFILE_MODE) {
  await p.enter({ mode, tier: TIER });
  return [await p.play({ ms: Number(args.ms ?? 60000), keys: String(args.keys ?? '1234567890') })];
}

// Post-load measures the first seconds after a fresh page load, so every run needs its OWN
// browser: the scenario launches and closes them itself and receives no Profiler.
/** The post-load CLI flags, validated and normalized (also what the JSON payload records). */
export const postLoadFlagsFrom = (a) =>
  normalizePostLoadOptions({
    repeat: a.repeat,
    warmup: a.warmup,
    profile: a.profile,
    intro: a.intro,
    allowDev: a.allowDev ?? a['allow-dev'],
    tier: a.tier,
  });

export async function scenarioPostLoad(
  _p,
  mode = PROFILE_MODE,
  { runPostLoad: run = runPostLoad, ...overrides } = {},
) {
  const flags = postLoadFlagsFrom({ ...args, ...overrides });
  const { results } = await run({
    mode,
    tier: flags.tier,
    dpr: DPR,
    repeat: flags.repeat,
    warmup: flags.warmup,
    profile: flags.profile,
    intro: flags.intro,
    allowDev: flags.allowDev,
    launchOpts: { shotDir: null },
  });
  return results;
}

/** The arrival CLI flags: the post-load flags plus the path and the look-around switch. */
export const arrivalFlagsFrom = (a) => {
  if (typeof a.path !== 'string') {
    throw new Error(
      'arrival needs --path login|teleport|delve-enter|delve-leave|dungeon-enter|dungeon-leave',
    );
  }
  const look = a.lookAround ?? a['look-around'];
  const heading = a.walkHeading ?? a['walk-heading'];
  // A bare flag parses as true and an empty one as '': Number() would read them as 1 and 0.
  const blank = typeof heading === 'boolean' || (typeof heading === 'string' && !heading.trim());
  const walkHeading = heading === undefined || heading === null ? null : Number(heading);
  if (walkHeading !== null && (blank || !Number.isFinite(walkHeading))) {
    throw new Error(`arrival --walk-heading must be a number of radians, got ${heading}`);
  }
  return {
    ...postLoadFlagsFrom(a),
    path: a.path,
    lookAround: look === true || look === 'true' || look === '1',
    walkHeading,
  };
};

export async function scenarioArrival(
  _p,
  mode = PROFILE_MODE,
  { runArrival: run = runArrival, ...overrides } = {},
) {
  const flags = arrivalFlagsFrom({ ...args, ...overrides });
  const { results } = await run({
    mode,
    path: flags.path,
    lookAround: flags.lookAround,
    walkHeading: flags.walkHeading,
    tier: flags.tier,
    dpr: DPR,
    repeat: flags.repeat,
    warmup: flags.warmup,
    profile: flags.profile,
    intro: flags.intro,
    allowDev: flags.allowDev,
    launchOpts: { shotDir: null },
  });
  return results;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SELF_LAUNCHING = new Set(['post-load', 'arrival']);

/** A self-launching scenario opens its own browsers and receives no Profiler. */
export const isSelfLaunching = (name) => SELF_LAUNCHING.has(name);
const SCENARIOS = {
  fps: scenarioFps,
  tour: scenarioTour,
  combat: scenarioCombat,
  freeze: scenarioFreeze,
  tiers: scenarioTiers,
  crowd: scenarioCrowd,
  walk: scenarioWalk,
  play: scenarioPlay,
  'post-load': scenarioPostLoad,
  arrival: scenarioArrival,
};

function printWalk(s) {
  const ev = s.events ?? [];
  const fz = s.freezes ?? {};
  console.log(`\n  walked ~${s.distance} units over ${s.trail?.length ?? 0} checkpoints`);
  console.log(
    `  total hitches (>=50ms): ${fz.hitchCount ?? 0}  worst ${fz.worstMs ?? 0}ms  by cause: ${JSON.stringify(fz.byCause ?? {})}`,
  );
  if (ev.length) {
    console.log('  freezes as they happened (ms / cause / where):');
    for (const e of ev)
      console.log(
        `    ${String(e.ms).padStart(6)}ms  ${e.cause.padEnd(13)} @ (${e.x}, ${e.z})${e.zone ? ` ${e.zone}` : ''}`,
      );
  } else {
    console.log('  no >=50ms freezes recorded during the walk');
  }
  const np = s.newPrograms ?? [];
  if (np.length) {
    console.log(`  NEW SHADERS that linked mid-walk (${np.length}):`);
    for (const k of np) console.log(`    - ${String(k).replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  console.log(`  trail: ${(s.trail ?? []).map((t) => `(${t.x},${t.z})`).join(' -> ')}`);
}

function fmtRow(s) {
  const f = s.frame ?? {};
  const z = s.freezes ?? {};
  const sc = s.scene ?? {};
  const causes =
    Object.entries(z.byCause ?? {})
      .map(([c, n]) => `${c}:${n}`)
      .join(',') || '-';
  const kinds =
    Object.entries(sc.entitiesByKind ?? {})
      .map(([k, n]) => `${k}:${n}`)
      .join(' ') || '-';
  const line1 = [
    s.label.padEnd(14),
    `fps ${String(f.fpsMean ?? s.fps).padStart(6)}`,
    `1%low ${String(f.fpsLow1 ?? '-').padStart(6)}`,
    `p99 ${String(f.p99Ms ?? s.frameP99).padStart(6)}ms`,
    `max ${String(f.maxMs ?? s.frameMax).padStart(6)}ms`,
    `jank ${String(f.jankPct ?? '-').padStart(5)}%`,
    `np ${String(s.phaseNameplatesMs).padStart(5)}ms`,
    `sub ${String(s.phaseSubmitMs).padStart(5)}ms`,
    `hitch[${z.worstMs ?? 0}ms ${causes}]`,
  ].join('  ');
  const tris = sc.render ? (sc.render.triangles / 1e6).toFixed(2) : '?';
  const line2 = `${' '.repeat(14)}  scene: ents ${sc.entityCount ?? s.entities ?? '?'} [${kinds}]  views ${sc.viewCount ?? s.views}  models ${sc.modelCount ?? '?'}  shaders ${sc.programs ?? s.programs}/${sc.shaderVariants ?? '?'}var  tex ${sc.textures ?? '?'}  geo ${sc.geometries ?? '?'}  draws ${sc.render?.calls ?? s.calls}  tris ${tris}M`;
  const np = s.newPrograms ?? [];
  const line3 = np.length
    ? `${' '.repeat(14)}  NEW SHADERS (${np.length}) that linked this window:\n` +
      np.map((k) => `${' '.repeat(16)}- ${String(k).replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')
    : '';
  return [line1, line2, line3].filter(Boolean).join('\n');
}

export async function main() {
  const run = SCENARIOS[scenario];
  if (!run) {
    console.error(`unknown scenario '${scenario}'. one of: ${Object.keys(SCENARIOS).join(', ')}`);
    process.exit(1);
  }
  const effectiveMode = resolveProfileMode(PROFILE_MODE, scenario === 'crowd');
  console.log(
    `profiler: scenario=${scenario} mode=${effectiveMode} tier=${TIER ?? 'auto'} dpr=${DPR} ms=${MS} (HEADED, vsync OFF)`,
  );
  const selfLaunching = isSelfLaunching(scenario);
  let results = [];
  if (selfLaunching) {
    results = await run(null);
  } else {
    const p = new Profiler({
      dpr: DPR,
      shotDir: typeof args.shot === 'string' ? args.shot : args.shot ? 'tmp/profiler-shots' : null,
    });
    try {
      await p.launch();
      results = await run(p);
    } finally {
      await p.close();
    }
  }

  console.log('\n========== RESULTS ==========');
  const formatSelfLaunching = scenario === 'arrival' ? formatArrivalResult : formatPostLoadResult;
  for (const s of results) console.log(selfLaunching ? formatSelfLaunching(s) : fmtRow(s));
  if (scenario === 'walk' || scenario === 'play') for (const s of results) printWalk(s);

  const payload = {
    scenario,
    mode: effectiveMode,
    tier: TIER ?? 'auto',
    dpr: DPR,
    label: args.label ?? '',
    at: new Date().toISOString(),
    results,
    ...(selfLaunching
      ? { flags: scenario === 'arrival' ? arrivalFlagsFrom(args) : postLoadFlagsFrom(args) }
      : {}),
  };
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out) || '.', { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(payload, null, 2));
    console.log(`\nwrote ${args.out}`);
  }

  if (args.compare && selfLaunching) {
    console.log(`\n--compare is not supported for ${scenario}; diff the --out files instead`);
  } else if (args.compare) {
    const base = JSON.parse(fs.readFileSync(args.compare, 'utf8'));
    console.log(`\n========== A/B vs ${args.compare} ==========`);
    const byLabel = new Map(base.results.map((r) => [r.label, r]));
    for (const after of results) {
      const before = byLabel.get(after.label);
      if (!before) continue;
      const a = {
        fps: after.frame?.fpsMean ?? after.fps,
        fpsLow1: after.frame?.fpsLow1 ?? 0,
        p99Ms: after.frame?.p99Ms ?? after.frameP99,
        calls: after.calls,
        phaseNameplatesMs: after.phaseNameplatesMs,
        phaseSubmitMs: after.phaseSubmitMs,
      };
      const b = {
        fps: before.frame?.fpsMean ?? before.fps,
        fpsLow1: before.frame?.fpsLow1 ?? 0,
        p99Ms: before.frame?.p99Ms ?? before.frameP99,
        calls: before.calls,
        phaseNameplatesMs: before.phaseNameplatesMs,
        phaseSubmitMs: before.phaseSubmitMs,
      };
      const d = diffMetrics(b, a);
      const cell = (k) =>
        d[k]
          ? `${k} ${d[k].before}->${d[k].after} (${d[k].delta > 0 ? '+' : ''}${d[k].pct}% ${d[k].better})`
          : '';
      console.log(
        `${after.label.padEnd(14)} ${cell('fps')}  ${cell('fpsLow1')}  ${cell('p99Ms')}  ${cell('calls')}  ${cell('phaseNameplatesMs')}`,
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
