#!/usr/bin/env node
/**
 * Interleaved cold-start measurement loop (port of measure.py + hostwatch.sh).
 *
 * Each round launches every (variant, screen) pair once in a seeded shuffled order
 * so host baseline drift spreads evenly across variants. Every launch carries a
 * unique nonce (`--es run <nonce>`) so logcat phase marks can only match the launch
 * that produced them (even on API 28 images where `logcat -c` does not clear).
 *
 * Usage:
 *   node scripts/overhead/measure.mjs --serial <serial> --out <runs.jsonl> [options]
 */

import { execFile } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRng } from './rng.mjs';
import { DEFAULT_SEED, EXIT_CODES } from './stats.mjs';
import {
  DEFAULT_LOG_TAG,
  DEFAULT_SCREENS,
  defaultRoundsForSdk,
  parseIntOption,
  parseVariantSpecs,
  resolveComponent,
  SAMPLE_ACTIVITY_PACKAGE,
  validateScreenName,
  validateTag,
} from './variants.mjs';

const execFileAsync = promisify(execFile);

export function resolveAdbPath(explicitPath = null, env = process.env) {
  if (explicitPath) return explicitPath;
  const sdkHome =
    env.ANDROID_HOME || env.ANDROID_SDK_ROOT || path.join(os.homedir(), 'Library', 'Android', 'sdk');
  const candidate = path.join(sdkHome, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  if (existsSync(candidate)) return candidate;
  return 'adb';
}

export function createAdbRunner(adbPath = resolveAdbPath()) {
  return async (serial, args, timeoutMs = 60_000) => {
    const fullArgs = serial ? ['-s', serial, ...args] : args;
    const { stdout } = await execFileAsync(adbPath, fullArgs, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  };
}

export function parseTotalTime(amStartOutput) {
  const match = String(amStartOutput).match(/TotalTime:\s*(\d+)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

/**
 * Extracts a fatal `am start -W` error line (e.g. missing package or bad activity component)
 * so launchOnce fails immediately instead of waiting for readyTimeoutMs.
 */
export function parseAmStartError(amStartOutput) {
  const lines = String(amStartOutput)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine = lines.find((l) => /^Error(?:\s+type\s+\d+)?:/i.test(l));
  return errLine ?? null;
}

/**
 * Finds the latest logcat line matching the exact `run=<nonce> ` token and `ready=`,
 * returning all numeric `key=value` marks on that line or null if not yet present.
 */
export function parseReadyLine(logcatOutput, nonce) {
  const needle = `run=${nonce} `;
  let matched = null;
  for (const line of String(logcatOutput).split(/\r?\n/)) {
    if (line.includes(needle) && line.includes('ready=')) {
      matched = line;
    }
  }
  if (!matched) return null;
  const marks = {};
  for (const match of matched.matchAll(/(\w+)=(-?\d+)/g)) {
    marks[match[1]] = Number.parseInt(match[2], 10);
  }
  return marks;
}

export async function captureHostSnapshot({ adb, runShell } = {}) {
  const ts = Math.floor(Date.now() / 1000);
  const runCmd =
    runShell ??
    (async (cmd, args) => {
      try {
        const { stdout } = await execFileAsync(cmd, args, { timeout: 5_000 });
        return stdout;
      } catch {
        return '';
      }
    });

  const uptimeLine = (await runCmd('uptime', [])).trim();
  const load = os
    .loadavg()
    .map((n) => n.toFixed(2))
    .join(' ');

  let devices = [];
  if (adb) {
    try {
      const devOut = await adb(null, ['devices'], 10_000);
      devices = devOut
        .split(/\r?\n/)
        .slice(1)
        .map((l) => l.trim().split(/\s+/)[0])
        .filter(Boolean);
    } catch {
      devices = [];
    }
  }

  let qemuAvds = [];
  let gradleProcs = 0;
  if (process.platform !== 'win32') {
    const psOut = await runCmd('ps', ['-ax', '-o', 'command=']);
    for (const line of psOut.split(/\r?\n/)) {
      if (line.includes('qemu-system')) {
        const m = line.match(/-avd\s+(\S+)/);
        qemuAvds.push(m ? m[1] : 'qemu');
      }
      if (/GradleDaemon|KotlinCompileDaemon|GradleWorkerMain/.test(line)) {
        gradleProcs += 1;
      }
    }
  }

  const summary =
    `${ts} qemu=[${qemuAvds.join(',')}] devices=[${devices.join(',')}] ` +
    `gradleProcs=${gradleProcs} load=${load}` +
    (uptimeLine ? ` uptime="${uptimeLine}"` : '');

  return { ts, qemuAvds, devices, gradleProcs, load, uptimeLine, summary };
}

function defaultSleep(ms) {
  return delay(ms);
}

export async function launchOnce({
  adb,
  serial,
  variant,
  screen,
  component,
  nonce,
  tag = DEFAULT_LOG_TAG,
  settleMs = 1000,
  readyTimeoutMs = 30_000,
  pollMs = 250,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  await adb(serial, ['shell', 'am', 'force-stop', variant.pkg]);
  if (settleMs > 0) await sleep(settleMs);
  try {
    await adb(serial, ['logcat', '-c']);
  } catch {
    // Some API 28 images reject or ignore logcat -c; nonce matching keeps lines isolated.
  }
  const startOut = await adb(serial, ['shell', 'am', 'start', '-W', '-n', component, '--es', 'run', nonce]);
  const rec = {
    variant: variant.id,
    screen,
    nonce,
    totalTime: parseTotalTime(startOut),
  };

  const startError = parseAmStartError(startOut);
  if (startError) {
    rec.error = startError;
    return rec;
  }

  const deadline = now() + readyTimeoutMs;
  let marks;
  while (true) {
    const logOut = await adb(serial, ['logcat', '-d', '-v', 'raw', '-s', `${tag}:I`]);
    marks = parseReadyLine(logOut, nonce);
    if (marks) break;
    if (now() >= deadline) break;
    await sleep(pollMs);
  }

  if (marks) {
    Object.assign(rec, marks);
  } else {
    rec.error = 'no ready line';
  }
  return rec;
}

export async function measureInterleaved({
  adb,
  serial,
  variants,
  screens = DEFAULT_SCREENS,
  activityPackage = SAMPLE_ACTIVITY_PACKAGE,
  rounds = null,
  warmup = 2,
  seed = DEFAULT_SEED,
  outPath = null,
  hostwatchPath = null,
  hostwatchIntervalMs = 20_000,
  tag = DEFAULT_LOG_TAG,
  settleMs = 1000,
  readyTimeoutMs = 30_000,
  pollMs = 250,
  sleep = defaultSleep,
  now = () => Date.now(),
  onRecord = null,
  onHostSnapshot = null,
  runShell = null,
  batchId = null,
}) {
  const validTag = validateTag(tag);
  const validScreens = screens.map((s) => validateScreenName(s));
  const effectiveBatchId = batchId ?? randomBytes(3).toString('hex');
  const sdk = (await adb(serial, ['shell', 'getprop', 'ro.build.version.sdk'])).trim();
  const effectiveRounds = rounds ?? defaultRoundsForSdk(sdk);
  const rng = createRng(seed);

  const pairs = [];
  for (const variant of variants) {
    for (const screen of validScreens) {
      pairs.push({
        variant,
        screen,
        component: resolveComponent(variant.pkg, screen, activityPackage),
      });
    }
  }

  if (outPath) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  }
  if (hostwatchPath) {
    mkdirSync(path.dirname(path.resolve(hostwatchPath)), { recursive: true });
  }

  const hostSnapshots = [];
  const recordHost = async () => {
    const snap = await captureHostSnapshot({ adb, runShell });
    hostSnapshots.push(snap);
    if (hostwatchPath) {
      appendFileSync(hostwatchPath, `${snap.summary}\n`, 'utf8');
    }
    if (onHostSnapshot) onHostSnapshot(snap);
    return snap;
  };

  for (let w = 0; w < warmup; w++) {
    for (const pair of pairs) {
      await launchOnce({
        adb,
        serial,
        variant: pair.variant,
        screen: pair.screen,
        component: pair.component,
        nonce: `warm${w}-${pair.variant.id}-${pair.screen}-${seed}-${effectiveBatchId}`,
        tag: validTag,
        settleMs,
        readyTimeoutMs,
        pollMs,
        sleep,
        now,
      });
    }
  }

  let lastHostSampleAt = now();
  await recordHost();

  const records = [];
  for (let r = 1; r <= effectiveRounds; r++) {
    const order = [...pairs];
    rng.shuffle(order);
    for (let pos = 0; pos < order.length; pos++) {
      const pair = order[pos];
      const rec = await launchOnce({
        adb,
        serial,
        variant: pair.variant,
        screen: pair.screen,
        component: pair.component,
        nonce: `r${r}-${pair.variant.id}-${pair.screen}-${seed}-${effectiveBatchId}`,
        tag: validTag,
        settleMs,
        readyTimeoutMs,
        pollMs,
        sleep,
        now,
      });
      rec.round = r;
      rec.position = pos;
      rec.sdk = sdk;
      rec.seed = seed;
      rec.wall = now() / 1000;
      records.push(rec);
      if (outPath) {
        appendFileSync(outPath, `${JSON.stringify(rec)}\n`, 'utf8');
      }
      if (onRecord) onRecord(rec);

      if (hostwatchIntervalMs > 0 && now() - lastHostSampleAt >= hostwatchIntervalMs) {
        lastHostSampleAt = now();
        await recordHost();
      }
    }
  }

  await recordHost();

  return { sdk, rounds: effectiveRounds, warmup, seed, records, hostSnapshots };
}

export function parseMeasureArgs(argv) {
  const opts = {
    serial: null,
    out: null,
    rounds: null,
    warmup: 2,
    seed: DEFAULT_SEED,
    variants: 'plain,extended',
    screens: DEFAULT_SCREENS,
    activityPackage: SAMPLE_ACTIVITY_PACKAGE,
    tag: DEFAULT_LOG_TAG,
    hostwatch: null,
    settleMs: 1000,
    readyTimeoutMs: 30_000,
    pollMs: 250,
    adb: null,
    help: false,
  };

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
    } else if (arg === '--out') {
      opts.out = next();
    } else if (arg === '--rounds') {
      opts.rounds = parseIntOption('--rounds', next(), { min: 1 });
    } else if (arg === '--warmup') {
      opts.warmup = parseIntOption('--warmup', next(), { min: 0 });
    } else if (arg === '--seed') {
      opts.seed = parseIntOption('--seed', next());
    } else if (arg === '--variants') {
      opts.variants = next();
    } else if (arg === '--screens') {
      opts.screens = next()
        .split(',')
        .map((s) => validateScreenName(s))
        .filter(Boolean);
      if (opts.screens.length === 0) throw new Error('--screens must contain at least one screen.');
    } else if (arg === '--activity-pkg') {
      opts.activityPackage = next();
    } else if (arg === '--tag') {
      opts.tag = validateTag(next());
    } else if (arg === '--hostwatch') {
      opts.hostwatch = next();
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
  return opts;
}

export async function runMeasureCli(argv, deps = {}) {
  let opts;
  try {
    opts = parseMeasureArgs(argv);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  if (opts.help || !opts.serial || !opts.out) {
    console.error(
      'usage: node scripts/overhead/measure.mjs --serial <serial> --out <runs.jsonl> ' +
        '[--rounds 80] [--warmup 2] [--seed 20261204] [--variants plain,extended] ' +
        '[--screens MainActivity,ComposeShopActivity] [--tag LionscopeOverhead] [--hostwatch <file>]',
    );
    return opts.help ? EXIT_CODES.PASS : EXIT_CODES.ERROR;
  }

  let variants;
  try {
    variants = parseVariantSpecs(opts.variants);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  const adb = deps.adb ?? createAdbRunner(resolveAdbPath(opts.adb));
  try {
    await measureInterleaved({
      adb,
      serial: opts.serial,
      variants,
      screens: opts.screens,
      activityPackage: opts.activityPackage,
      rounds: opts.rounds,
      warmup: opts.warmup,
      seed: opts.seed,
      outPath: opts.out,
      hostwatchPath: opts.hostwatch,
      tag: opts.tag,
      settleMs: opts.settleMs,
      readyTimeoutMs: opts.readyTimeoutMs,
      pollMs: opts.pollMs,
      sleep: deps.sleep,
      now: deps.now,
      runShell: deps.runShell,
      onRecord: (rec) => {
        console.info(
          `${rec.round} ${rec.position} ${rec.variant} ${rec.screen} ` +
            `totalTime=${rec.totalTime ?? 'null'} ready=${rec.ready ?? 'null'}${rec.error ? ` error=${rec.error}` : ''}`,
        );
      },
    });
    return EXIT_CODES.PASS;
  } catch (err) {
    console.error(`Measurement failed: ${err.message}`);
    return EXIT_CODES.ERROR;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await runMeasureCli(process.argv.slice(2));
}
