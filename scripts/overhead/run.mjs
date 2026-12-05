#!/usr/bin/env node
/**
 * End-to-end ADR 0005 overhead harness runner.
 *
 * Builds the sample plain control and chosen scope (extended, boundary, all) — or
 * runs a plain-against-plain dry run (`--scope plain` / `--dry-run`) — installs the
 * APKs on the target emulator, runs interleaved cold starts while recording host
 * uptime/load, computes statistics and phase splits, and exits with the gate code:
 *   0 = pass (or report-only on API 28)
 *   1 = fail (any 95% CI lower bound > +5%, missing metrics, or launch errors)
 *   2 = inconclusive / needs owner review (median >= +5% or 95% upper >= +10%)
 *   3 = CLI / build / runtime error
 *
 * Usage:
 *   node scripts/overhead/run.mjs --serial <serial> [--scope extended|boundary|all|plain] [--out <dir>] [options]
 */

import { execFile } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAdbRunner, measureInterleaved, resolveAdbPath } from './measure.mjs';
import { analyzePhases, formatPhaseReport } from './phases.mjs';
import {
  analyzeRuns,
  DEFAULT_BOOTSTRAP_SAMPLES,
  DEFAULT_METRICS,
  DEFAULT_PERMUTATIONS,
  DEFAULT_SEED,
  evaluateGate,
  EXIT_CODES,
  formatAnalysisReport,
  formatGateReport,
  GATE_DEFAULTS,
} from './stats.mjs';
import {
  DEFAULT_LOG_TAG,
  DEFAULT_SCREENS,
  defaultRoundsForSdk,
  getSampleVariant,
  isGatedSdk,
  parseIntOption,
  parseNumberOption,
  SAMPLE_ACTIVITY_PACKAGE,
  validateScreenName,
} from './variants.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function parseRunArgs(argv) {
  const opts = {
    serial: null,
    scope: 'extended',
    dryRun: false,
    outDir: null,
    rounds: null,
    warmup: GATE_DEFAULTS.warmup,
    seed: DEFAULT_SEED,
    screens: DEFAULT_SCREENS,
    bootstrap: DEFAULT_BOOTSTRAP_SAMPLES,
    permutations: DEFAULT_PERMUTATIONS,
    minSamples: null,
    maxMedianPct: GATE_DEFAULTS.maxMedianPct,
    maxUpperPct: GATE_DEFAULTS.maxUpperPct,
    failLowerPct: GATE_DEFAULTS.failLowerPct,
    maxErrors: GATE_DEFAULTS.maxErrors,
    gate: null, // null = auto (gated on API != 28, report-only on API 28)
    skipBuild: false,
    skipInstall: false,
    uninstall: false,
    noDaemon: false,
    settleMs: 1000,
    readyTimeoutMs: 30_000,
    pollMs: 250,
    adb: null,
    help: false,
  };
  let explicitScope = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--serial') {
      opts.serial = next();
    } else if (arg === '--scope') {
      explicitScope = next().trim().toLowerCase();
      opts.scope = explicitScope;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--out') {
      opts.outDir = next();
    } else if (arg === '--rounds') {
      opts.rounds = parseIntOption('--rounds', next(), { min: 1 });
    } else if (arg === '--warmup') {
      opts.warmup = parseIntOption('--warmup', next(), { min: 0 });
    } else if (arg === '--seed') {
      opts.seed = parseIntOption('--seed', next());
    } else if (arg === '--screens') {
      opts.screens = next()
        .split(',')
        .map((s) => validateScreenName(s))
        .filter(Boolean);
      if (opts.screens.length === 0) throw new Error('--screens must contain at least one screen.');
    } else if (arg === '--bootstrap') {
      opts.bootstrap = parseIntOption('--bootstrap', next(), { min: 1 });
    } else if (arg === '--permutations') {
      opts.permutations = parseIntOption('--permutations', next(), { min: 1 });
    } else if (arg === '--min-samples') {
      opts.minSamples = parseIntOption('--min-samples', next(), { min: 1 });
    } else if (arg === '--max-median-pct') {
      opts.maxMedianPct = parseNumberOption('--max-median-pct', next());
    } else if (arg === '--max-upper-pct') {
      opts.maxUpperPct = parseNumberOption('--max-upper-pct', next());
    } else if (arg === '--fail-lower-pct') {
      opts.failLowerPct = parseNumberOption('--fail-lower-pct', next());
    } else if (arg === '--max-errors') {
      opts.maxErrors = parseIntOption('--max-errors', next(), { min: 0 });
    } else if (arg === '--gate') {
      opts.gate = true;
    } else if (arg === '--no-gate') {
      opts.gate = false;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--skip-install') {
      opts.skipInstall = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--no-daemon') {
      opts.noDaemon = true;
    } else if (arg === '--settle-ms') {
      opts.settleMs = parseIntOption('--settle-ms', next(), { min: 0 });
    } else if (arg === '--ready-timeout-ms') {
      opts.readyTimeoutMs = parseIntOption('--ready-timeout-ms', next(), { min: 1 });
    } else if (arg === '--poll-ms') {
      opts.pollMs = parseIntOption('--poll-ms', next(), { min: 0 });
    } else if (arg === '--adb') {
      opts.adb = next();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.dryRun) {
    if (explicitScope && explicitScope !== 'plain') {
      throw new Error(
        `Cannot combine --dry-run with --scope ${explicitScope}; omit --scope or use --scope plain.`,
      );
    }
    opts.scope = 'plain';
  } else if (opts.scope === 'plain') {
    opts.dryRun = true;
  }
  return opts;
}

export function buildExecutionPlan(opts, repoRoot = REPO_ROOT) {
  const plainDef = getSampleVariant('plain');
  const candidateDef = getSampleVariant(opts.scope);
  const isPlainDryRun = opts.dryRun || opts.scope === 'plain';

  const builds = [plainDef];
  if (!isPlainDryRun) {
    builds.push(candidateDef);
  }

  const gradleCommands = builds.map((v) => ({
    variant: v.id,
    cwd: path.join(repoRoot, 'android-sdk'),
    executable: process.platform === 'win32' ? 'gradlew.bat' : './gradlew',
    args: ['--console=plain', ...(opts.noDaemon ? ['--no-daemon'] : []), v.gradleTask, ...v.gradleProps],
    apkPath: path.join(repoRoot, v.apkRelPath),
  }));

  const measureVariants = isPlainDryRun
    ? [
        { id: 'plain', pkg: plainDef.pkg, label: 'plain (control A)' },
        { id: 'candidate', pkg: plainDef.pkg, label: 'plain (control B)' },
      ]
    : [
        { id: 'plain', pkg: plainDef.pkg, label: plainDef.label },
        { id: candidateDef.id, pkg: candidateDef.pkg, label: candidateDef.label },
      ];

  return {
    isPlainDryRun,
    baselineId: 'plain',
    candidateId: isPlainDryRun ? 'candidate' : candidateDef.id,
    gradleCommands,
    apksToInstall: gradleCommands.map((g) => ({ variant: g.variant, apkPath: g.apkPath })),
    packages: [...new Set(measureVariants.map((v) => v.pkg))],
    measureVariants,
  };
}

async function runGradleBuild(cmd) {
  console.info(`Building ${cmd.variant}: ${cmd.executable} ${cmd.args.join(' ')}`);
  await execFileAsync(cmd.executable, cmd.args, {
    cwd: cmd.cwd,
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  if (!existsSync(cmd.apkPath)) {
    throw new Error(`Expected APK not found after Gradle build: ${cmd.apkPath}`);
  }
}

export async function runHarnessCli(argv, deps = {}) {
  let opts;
  try {
    opts = parseRunArgs(argv);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  if (opts.help || !opts.serial) {
    console.error(
      'usage: node scripts/overhead/run.mjs --serial <serial> [--scope extended|boundary|all|plain] ' +
        '[--dry-run] [--out <dir>] [--rounds <n>] [--warmup 2] [--seed 20261204] ' +
        '[--skip-build] [--skip-install] [--no-daemon] [--gate|--no-gate]',
    );
    return opts.help ? EXIT_CODES.PASS : EXIT_CODES.ERROR;
  }

  let plan;
  try {
    plan = buildExecutionPlan(opts, deps.repoRoot ?? REPO_ROOT);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(
    opts.outDir ??
      path.join(
        deps.repoRoot ?? REPO_ROOT,
        'android-sdk',
        'sample',
        'build',
        'reports',
        'overhead',
        `${opts.scope}-${timestamp}`,
      ),
  );
  mkdirSync(outDir, { recursive: true });

  const runsPath = path.join(outDir, 'runs.jsonl');
  const hostwatchPath = path.join(outDir, 'hostwatch.txt');
  const statsPath = path.join(outDir, 'stats.txt');
  const phasesPath = path.join(outDir, 'phases.txt');
  const gatePath = path.join(outDir, 'gate.json');

  // Clear previous outputs in the same directory so a failed rerun never leaves stale results behind.
  for (const artifact of [runsPath, hostwatchPath, statsPath, phasesPath, gatePath]) {
    rmSync(artifact, { force: true });
  }

  const adb = deps.adb ?? createAdbRunner(resolveAdbPath(opts.adb));
  const runGradle = deps.runGradle ?? runGradleBuild;

  try {
    if (!opts.skipBuild) {
      for (const cmd of plan.gradleCommands) {
        await runGradle(cmd);
      }
    }

    if (!opts.skipInstall) {
      for (const item of plan.apksToInstall) {
        if (!existsSync(item.apkPath) && !deps.adb) {
          throw new Error(`APK not found for install: ${item.apkPath}`);
        }
        console.info(`Installing ${item.variant}: ${item.apkPath}`);
        await adb(opts.serial, ['install', '-r', '-t', item.apkPath], 120_000);
      }
    }

    const sdk = (await adb(opts.serial, ['shell', 'getprop', 'ro.build.version.sdk'])).trim();
    const effectiveRounds = opts.rounds ?? defaultRoundsForSdk(sdk);
    const shouldGate = opts.gate === null ? isGatedSdk(sdk) : opts.gate;
    const effectiveMinSamples =
      opts.minSamples ??
      (plan.isPlainDryRun || !isGatedSdk(sdk) ? effectiveRounds : GATE_DEFAULTS.minSamples);

    console.info(
      `Starting overhead batch: scope=${opts.scope} api=${sdk} rounds=${effectiveRounds} ` +
        `warmup=${opts.warmup} seed=${opts.seed} gated=${shouldGate} out=${outDir}`,
    );

    const measured = await measureInterleaved({
      adb,
      serial: opts.serial,
      variants: plan.measureVariants,
      screens: opts.screens,
      activityPackage: SAMPLE_ACTIVITY_PACKAGE,
      rounds: effectiveRounds,
      warmup: opts.warmup,
      seed: opts.seed,
      outPath: runsPath,
      hostwatchPath,
      tag: DEFAULT_LOG_TAG,
      settleMs: opts.settleMs,
      readyTimeoutMs: opts.readyTimeoutMs,
      pollMs: opts.pollMs,
      sleep: deps.sleep,
      now: deps.now,
      runShell: deps.runShell,
      onRecord: (rec) => {
        console.info(
          `[r${rec.round}/${effectiveRounds} p${rec.position}] ${rec.variant} ${rec.screen} ` +
            `totalTime=${rec.totalTime ?? 'null'} ready=${rec.ready ?? 'null'}${rec.error ? ` error=${rec.error}` : ''}`,
        );
      },
    });

    const report = analyzeRuns(measured.records, {
      metrics: DEFAULT_METRICS,
      seed: opts.seed,
      bootstrap: opts.bootstrap,
      permutations: opts.permutations,
      baseline: plan.baselineId,
      candidate: plan.candidateId,
    });
    const statsText = formatAnalysisReport(report, [runsPath]);
    writeFileSync(statsPath, `${statsText}\n`, 'utf8');
    console.info(statsText);

    const phaseReports = analyzePhases(measured.records, { baseline: plan.baselineId });
    const phasesText = formatPhaseReport(phaseReports);
    writeFileSync(phasesPath, `${phasesText}\n`, 'utf8');

    const gate = evaluateGate(report, {
      baseline: plan.baselineId,
      candidate: plan.candidateId,
      screens: opts.screens,
      metrics: DEFAULT_METRICS,
      sdk,
      minSamples: effectiveMinSamples,
      maxMedianPct: opts.maxMedianPct,
      maxUpperPct: opts.maxUpperPct,
      failLowerPct: opts.failLowerPct,
      maxErrors: opts.maxErrors,
    });
    const gateText = formatGateReport(gate);
    console.info(gateText);
    writeFileSync(
      gatePath,
      `${JSON.stringify({ sdk, scope: opts.scope, rounds: effectiveRounds, gated: shouldGate, gate }, null, 2)}\n`,
      'utf8',
    );

    if (!shouldGate) {
      console.info(`API ${sdk} is report-only (not gated per ADR 0005); exiting 0.`);
      return EXIT_CODES.PASS;
    }
    return gate.exitCode;
  } catch (err) {
    console.error(`Overhead harness failed: ${err.message}`);
    return EXIT_CODES.ERROR;
  } finally {
    if (opts.uninstall) {
      for (const pkg of plan.packages) {
        try {
          await adb(opts.serial, ['uninstall', pkg], 30_000);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await runHarnessCli(process.argv.slice(2));
}
