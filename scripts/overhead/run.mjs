#!/usr/bin/env node
/**
 * End-to-end ADR 0005 overhead harness runner.
 *
 * Builds the sample plain control (full SDK, probes off) and chosen scope (extended, boundary, all) —
 * or runs a plain-against-plain dry run (`--scope plain` / `--dry-run`) or the informational report-only
 * SDK-startup comparison (`--info-noop` / `--scope noop`: `:lionscope-noop` baseline vs full SDK with
 * probes off, where positive means the full SDK costs more) — verifies each APK's method-probe presence
 * before installing or measuring, runs interleaved cold starts while recording host uptime/load, computes
 * statistics and phase splits, and exits with the gate code:
 *   0 = pass (or report-only on API 28 / `--info-noop`)
 *   1 = fail (any 95% CI lower bound > +5%, missing metrics, or launch errors)
 *   2 = inconclusive / needs owner review (median >= +5% or 95% upper >= +10%)
 *   3 = CLI / build / APK-guard / runtime error
 *
 * Usage:
 *   node scripts/overhead/run.mjs --serial <serial> [--scope extended|boundary|all|plain] [--out <dir>] [options]
 *   node scripts/overhead/run.mjs --serial <serial> --info-noop [--out <dir>] [options]
 */

import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import console from 'node:console';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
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

export const METHOD_LABELS_APK_ENTRY = 'assets/lionscope/method-labels.tsv';

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_MIN_LEN = 22;
const ZIP_MAX_COMMENT_LEN = 0xffff;

/**
 * Reads the ZIP Central Directory of an APK without external tools and returns whether `entryName` is present.
 */
export function apkContainsEntry(apkPath, entryName) {
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const fd = openSync(apkPath, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < ZIP_EOCD_MIN_LEN) {
      throw new Error(`Invalid APK (too small to be a ZIP archive): ${apkPath}`);
    }
    const tailLen = Math.min(fileSize, ZIP_EOCD_MIN_LEN + ZIP_MAX_COMMENT_LEN);
    const tail = Buffer.allocUnsafe(tailLen);
    readSync(fd, tail, 0, tailLen, fileSize - tailLen);

    let eocdOffset = -1;
    for (let i = tailLen - ZIP_EOCD_MIN_LEN; i >= 0; i--) {
      if (tail.readUInt32LE(i) === ZIP_EOCD_SIG) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + ZIP_EOCD_MIN_LEN + commentLen === tailLen) {
          eocdOffset = i;
          break;
        }
      }
    }
    if (eocdOffset < 0) {
      throw new Error(`Invalid APK (ZIP end-of-central-directory not found): ${apkPath}`);
    }

    const cdSize = tail.readUInt32LE(eocdOffset + 12);
    const cdOffset = tail.readUInt32LE(eocdOffset + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new Error(`Unsupported ZIP64 APK central directory: ${apkPath}`);
    }
    if (cdOffset + cdSize > fileSize) {
      throw new Error(`Invalid APK (central directory out of bounds): ${apkPath}`);
    }

    const cd = Buffer.allocUnsafe(cdSize);
    if (cdSize > 0) {
      readSync(fd, cd, 0, cdSize, cdOffset);
    }

    let pos = 0;
    while (pos + 46 <= cdSize) {
      if (cd.readUInt32LE(pos) !== ZIP_CD_SIG) {
        throw new Error(`Invalid APK (corrupt central directory header at offset ${pos}): ${apkPath}`);
      }
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const nameStart = pos + 46;
      const nextPos = nameStart + nameLen + extraLen + commentLen;
      if (nextPos > cdSize) {
        throw new Error(`Invalid APK (truncated central directory entry): ${apkPath}`);
      }
      if (cd.toString('utf8', nameStart, nameStart + nameLen) === entryName) {
        return true;
      }
      pos = nextPos;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

function assertApkProbePresence(item, apkPath, displayPath, checkEntry) {
  const hasLabels = checkEntry(apkPath, METHOD_LABELS_APK_ENTRY);
  if (!item.expectProbes && hasLabels) {
    throw new Error(
      `APK probe guard failed: ${item.variant} (${item.role}) APK must NOT contain ` +
        `${METHOD_LABELS_APK_ENTRY}, but it does (${displayPath}). ` +
        `Rebuild ${item.variant} with method probes disabled before measuring.`,
    );
  }
  if (item.expectProbes && !hasLabels) {
    throw new Error(
      `APK probe guard failed: ${item.variant} (${item.role}) APK must contain ` +
        `${METHOD_LABELS_APK_ENTRY}, but it is missing (${displayPath}). ` +
        `Rebuild ${item.variant} with method probes enabled before measuring.`,
    );
  }
}

/**
 * Verifies every planned local APK exists and matches its expected probe-presence contract (baseline/noop must
 * lack `assets/lionscope/method-labels.tsv`; instrumented scope candidates must contain it) before any
 * installation or measurement begins.
 */
export function verifyPlannedApks(plan, { checkEntry = apkContainsEntry } = {}) {
  for (const item of plan.apksToInstall) {
    if (!existsSync(item.apkPath)) {
      throw new Error(`APK not found for ${item.variant} (${item.role}): ${item.apkPath}`);
    }
    assertApkProbePresence(item, item.apkPath, item.apkPath, checkEntry);
  }
}

/**
 * Verifies the actual APKs installed on the target device (via `adb shell pm path` + `adb pull`) when running a
 * report-only batch with `--skip-install`, so `--skip-install` can never bypass the APK probe guard.
 */
export async function verifyInstalledApks(plan, { adb, serial, checkEntry = apkContainsEntry }) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-apk-guard-'));
  try {
    for (const item of plan.apksToInstall) {
      const pmOut = await adb(serial, ['shell', 'pm', 'path', item.pkg], 30_000);
      const paths = pmOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('package:'))
        .map((line) => line.slice('package:'.length).trim())
        .filter(Boolean);
      const remotePath = paths.find((p) => p.endsWith('/base.apk')) ?? paths[0];
      if (!remotePath) {
        throw new Error(
          `APK probe guard failed: package ${item.pkg} for ${item.variant} (${item.role}) is not installed on ${serial}. ` +
            'Omit --skip-install to install and verify it.',
        );
      }
      const localCopy = path.join(tmpDir, `${item.variant}-${item.role}.apk`);
      await adb(serial, ['pull', remotePath, localCopy], 60_000);
      if (!existsSync(localCopy)) {
        throw new Error(
          `APK probe guard failed: could not pull installed APK for ${item.variant} (${item.pkg}) from ${remotePath}.`,
        );
      }
      assertApkProbePresence(item, localCopy, `${item.pkg} (${remotePath})`, checkEntry);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function parseRunArgs(argv) {
  const opts = {
    serial: null,
    scope: 'extended',
    dryRun: false,
    infoNoop: false,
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
    } else if (arg === '--info-noop') {
      opts.infoNoop = true;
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
  if (opts.infoNoop && opts.dryRun) {
    throw new Error('Cannot combine --info-noop with --dry-run.');
  }
  if (opts.infoNoop) {
    if (explicitScope && explicitScope !== 'noop') {
      throw new Error(
        `Cannot combine --info-noop with --scope ${explicitScope}; omit --scope or use --scope noop.`,
      );
    }
    opts.scope = 'noop';
  } else if (opts.scope === 'noop') {
    opts.infoNoop = true;
  }
  if (opts.infoNoop) {
    if (opts.gate === true) {
      throw new Error(
        'Cannot combine --gate with noop SDK-startup comparison; noop mode is always report-only (ADR 0005).',
      );
    }
    opts.gate = false;
  }
  if (opts.skipInstall && opts.gate === true) {
    throw new Error(
      'Cannot combine --skip-install with --gate: gated runs must install and verify the APKs being measured.',
    );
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
  const isInfoNoop = Boolean(opts.infoNoop || opts.scope === 'noop');
  const isPlainDryRun = !isInfoNoop && Boolean(opts.dryRun || opts.scope === 'plain');

  let builds;
  let baselineId;
  let candidateId;
  let measureVariants;
  let apksToInstall;

  if (isInfoNoop) {
    const noopDef = getSampleVariant('noop');
    builds = [noopDef, plainDef];
    baselineId = 'noop';
    candidateId = 'plain';
    measureVariants = [
      { id: 'noop', pkg: noopDef.pkg, label: noopDef.label },
      { id: 'plain', pkg: plainDef.pkg, label: plainDef.label },
    ];
    apksToInstall = [
      {
        variant: noopDef.id,
        role: 'baseline',
        pkg: noopDef.pkg,
        apkPath: path.join(repoRoot, noopDef.apkRelPath),
        expectProbes: noopDef.expectProbes,
      },
      {
        variant: plainDef.id,
        role: 'candidate',
        pkg: plainDef.pkg,
        apkPath: path.join(repoRoot, plainDef.apkRelPath),
        expectProbes: plainDef.expectProbes,
      },
    ];
  } else if (isPlainDryRun) {
    builds = [plainDef];
    baselineId = 'plain';
    candidateId = 'candidate';
    measureVariants = [
      { id: 'plain', pkg: plainDef.pkg, label: 'plain (control A)' },
      { id: 'candidate', pkg: plainDef.pkg, label: 'plain (control B)' },
    ];
    apksToInstall = [
      {
        variant: plainDef.id,
        role: 'baseline',
        pkg: plainDef.pkg,
        apkPath: path.join(repoRoot, plainDef.apkRelPath),
        expectProbes: plainDef.expectProbes,
      },
    ];
  } else {
    const candidateDef = getSampleVariant(opts.scope);
    builds = [plainDef, candidateDef];
    baselineId = 'plain';
    candidateId = candidateDef.id;
    measureVariants = [
      { id: 'plain', pkg: plainDef.pkg, label: plainDef.label },
      { id: candidateDef.id, pkg: candidateDef.pkg, label: candidateDef.label },
    ];
    apksToInstall = [
      {
        variant: plainDef.id,
        role: 'baseline',
        pkg: plainDef.pkg,
        apkPath: path.join(repoRoot, plainDef.apkRelPath),
        expectProbes: plainDef.expectProbes,
      },
      {
        variant: candidateDef.id,
        role: 'candidate',
        pkg: candidateDef.pkg,
        apkPath: path.join(repoRoot, candidateDef.apkRelPath),
        expectProbes: candidateDef.expectProbes,
      },
    ];
  }

  const gradleCommands = builds.map((v) => ({
    variant: v.id,
    cwd: path.join(repoRoot, 'android-sdk'),
    executable: process.platform === 'win32' ? 'gradlew.bat' : './gradlew',
    args: ['--console=plain', ...(opts.noDaemon ? ['--no-daemon'] : []), v.gradleTask, ...v.gradleProps],
    apkPath: path.join(repoRoot, v.apkRelPath),
  }));

  return {
    isPlainDryRun,
    isInfoNoop,
    isReportOnly: isInfoNoop,
    baselineId,
    candidateId,
    gradleCommands,
    apksToInstall,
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
      'usage: node scripts/overhead/run.mjs --serial <serial> [--scope extended|boundary|all|plain|noop] ' +
        '[--dry-run] [--info-noop] [--out <dir>] [--rounds <n>] [--warmup 2] [--seed 20261204] ' +
        '[--skip-build] [--skip-install] [--uninstall] [--no-daemon] [--gate|--no-gate]\n' +
        '  --info-noop (or --scope noop): report-only SDK-startup comparison (:lionscope-noop baseline vs\n' +
        '    full SDK with probes off; positive = full SDK costs more; never gates).',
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
    let sdk;
    let shouldGate;

    if (opts.skipInstall) {
      sdk = (await adb(opts.serial, ['shell', 'getprop', 'ro.build.version.sdk'])).trim();
      shouldGate = plan.isReportOnly ? false : opts.gate === null ? isGatedSdk(sdk) : opts.gate;
      if (shouldGate) {
        throw new Error(
          `Cannot use --skip-install on a gated run (API ${sdk}): gated runs must install and verify ` +
            'the APKs being measured (omit --skip-install or pass --no-gate).',
        );
      }
      await verifyInstalledApks(plan, {
        adb,
        serial: opts.serial,
        checkEntry: deps.checkApkEntry ?? apkContainsEntry,
      });
    } else {
      if (!opts.skipBuild) {
        for (const cmd of plan.gradleCommands) {
          await runGradle(cmd);
        }
      }

      verifyPlannedApks(plan, {
        checkEntry: deps.checkApkEntry ?? apkContainsEntry,
      });

      for (const item of plan.apksToInstall) {
        console.info(`Installing ${item.variant}: ${item.apkPath}`);
        await adb(opts.serial, ['install', '-r', '-t', item.apkPath], 120_000);
      }

      sdk = (await adb(opts.serial, ['shell', 'getprop', 'ro.build.version.sdk'])).trim();
      shouldGate = plan.isReportOnly ? false : opts.gate === null ? isGatedSdk(sdk) : opts.gate;
    }

    const effectiveRounds = opts.rounds ?? defaultRoundsForSdk(sdk);
    const effectiveMinSamples =
      opts.minSamples ??
      (plan.isPlainDryRun || plan.isReportOnly || !isGatedSdk(sdk)
        ? effectiveRounds
        : GATE_DEFAULTS.minSamples);

    console.info(
      `Starting overhead batch: scope=${opts.scope} baseline=${plan.baselineId} candidate=${plan.candidateId} ` +
        `api=${sdk} rounds=${effectiveRounds} warmup=${opts.warmup} seed=${opts.seed} gated=${shouldGate} out=${outDir}`,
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

    if (plan.isInfoNoop) {
      const errorCount = measured.records.filter((r) => Boolean(r.error)).length;
      writeFileSync(
        gatePath,
        `${JSON.stringify(
          {
            sdk,
            scope: 'noop',
            mode: 'info-noop',
            baseline: plan.baselineId,
            candidate: plan.candidateId,
            rounds: effectiveRounds,
            errors: errorCount,
            gated: false,
            gate: null,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      console.info(
        'SDK-startup comparison (plain [SDK, probes off] vs noop [no SDK, uninstrumented]; positive = full SDK costs more) ' +
          'is informational and never gated (ADR 0005); exiting 0.',
      );
      return EXIT_CODES.PASS;
    }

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
