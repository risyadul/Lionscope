#!/usr/bin/env node
/**
 * Statistics and ADR 0005 overhead gate CLI (port of analyze.py).
 *
 * Usage:
 *   node scripts/overhead/analyze.mjs <runs.jsonl>... [options]
 *
 * Options:
 *   --metrics <list>         Comma-separated metrics (default: totalTime,ready)
 *   --seed <int>             PRNG seed for bootstrap & permutations (default: 20261204)
 *   --bootstrap <int>        Bootstrap resamples (default: 4000)
 *   --permutations <int>     Permutation iterations (default: 4000)
 *   --baseline <id>          Baseline variant id (e.g. plain or p)
 *   --candidate <id>         Candidate variant id (e.g. extended or e)
 *   --screens <list>         Comma-separated required screens for --gate
 *   --sdk <api>              Target API level for --gate (default: first SDK in log)
 *   --gate                   Evaluate ADR 0005 overhead gate and return its exit code (0=pass, 1=fail, 2=review)
 *   --min-samples <int>      Minimum samples per build/screen for --gate (default: 80)
 *   --max-median-pct <num>   Pass median % threshold (default: 5)
 *   --max-upper-pct <num>    Pass 95% CI upper % threshold (default: 10)
 *   --fail-lower-pct <num>   Fail 95% CI lower % threshold (default: 5)
 *   --max-errors <int>       Allowed launch errors for --gate (default: 0)
 *   --json                   Emit machine-readable JSON instead of text tables
 */

import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseIntOption, parseNumberOption } from './variants.mjs';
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
  loadRuns,
} from './stats.mjs';

export function parseAnalyzeArgs(argv) {
  const opts = {
    files: [],
    metrics: DEFAULT_METRICS,
    seed: DEFAULT_SEED,
    bootstrap: DEFAULT_BOOTSTRAP_SAMPLES,
    permutations: DEFAULT_PERMUTATIONS,
    baseline: null,
    candidate: null,
    screens: null,
    sdk: null,
    gate: false,
    minSamples: GATE_DEFAULTS.minSamples,
    maxMedianPct: GATE_DEFAULTS.maxMedianPct,
    maxUpperPct: GATE_DEFAULTS.maxUpperPct,
    failLowerPct: GATE_DEFAULTS.failLowerPct,
    maxErrors: GATE_DEFAULTS.maxErrors,
    json: false,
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
    } else if (arg === '--metrics') {
      opts.metrics = next()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--seed') {
      opts.seed = parseIntOption('--seed', next());
    } else if (arg === '--bootstrap') {
      opts.bootstrap = parseIntOption('--bootstrap', next(), { min: 1 });
    } else if (arg === '--permutations') {
      opts.permutations = parseIntOption('--permutations', next(), { min: 1 });
    } else if (arg === '--baseline') {
      opts.baseline = next();
    } else if (arg === '--candidate') {
      opts.candidate = next();
    } else if (arg === '--screens') {
      opts.screens = next()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--sdk') {
      opts.sdk = next();
    } else if (arg === '--gate') {
      opts.gate = true;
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
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }
  return opts;
}

function inferGateVariants(report, baseline, candidate) {
  const firstGroup = report.groups[0];
  const variants = firstGroup ? firstGroup.variants.map((v) => v.variant) : [];
  const resolvedBase =
    baseline ??
    (variants.includes('plain') ? 'plain' : variants.includes('p') ? 'p' : (variants[0] ?? 'plain'));
  let resolvedCand = candidate;
  if (!resolvedCand) {
    const others = variants.filter((v) => v !== resolvedBase);
    if (others.length === 1) {
      resolvedCand = others[0];
    } else {
      throw new Error(
        `--gate requires --candidate when multiple non-baseline variants are present (${others.join(', ') || 'none'}).`,
      );
    }
  }
  return { baseline: resolvedBase, candidate: resolvedCand };
}

export function runAnalyzeCli(argv) {
  let opts;
  try {
    opts = parseAnalyzeArgs(argv);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  if (opts.help || opts.files.length === 0) {
    console.error(
      'usage: node scripts/overhead/analyze.mjs <runs.jsonl>... [--metrics totalTime,ready] [--seed 20261204] ' +
        '[--baseline <id>] [--candidate <id>] [--gate] [--min-samples 80] [--json]',
    );
    return opts.help ? EXIT_CODES.PASS : EXIT_CODES.ERROR;
  }

  let rows;
  try {
    rows = loadRuns(opts.files);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  const report = analyzeRuns(rows, {
    metrics: opts.metrics,
    seed: opts.seed,
    bootstrap: opts.bootstrap,
    permutations: opts.permutations,
    baseline: opts.baseline,
    candidate: opts.candidate,
  });

  let gate = null;
  if (opts.gate) {
    try {
      const { baseline, candidate } = inferGateVariants(report, opts.baseline, opts.candidate);
      gate = evaluateGate(report, {
        baseline,
        candidate,
        screens: opts.screens,
        metrics: opts.metrics,
        sdk: opts.sdk,
        minSamples: opts.minSamples,
        maxMedianPct: opts.maxMedianPct,
        maxUpperPct: opts.maxUpperPct,
        failLowerPct: opts.failLowerPct,
        maxErrors: opts.maxErrors,
      });
    } catch (err) {
      console.error(err.message);
      return EXIT_CODES.ERROR;
    }
  }

  if (opts.json) {
    console.info(JSON.stringify({ report, gate }, null, 2));
  } else {
    console.info(formatAnalysisReport(report, opts.files));
    if (gate) {
      console.info(formatGateReport(gate));
    }
  }

  return gate ? gate.exitCode : EXIT_CODES.PASS;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = runAnalyzeCli(process.argv.slice(2));
}
