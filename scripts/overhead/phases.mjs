#!/usr/bin/env node
/**
 * Splits "ready" into phases (ms since process start) and identifies where slow runs lose time.
 *
 * Ports docs/verification/data/timeline-spike-2026-12-04/phases.py to Node, supporting both the
 * spike's screens (ListActivity, ComposeActivity) and Lionscope sample screens
 * (MainActivity, ComposeShopActivity).
 *
 * Usage:
 *   node scripts/overhead/phases.mjs <runs.jsonl>... [--baseline <id>] [--outlier-ms 150] [--json]
 */

import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { EXIT_CODES, loadRuns, median } from './stats.mjs';
import { BUILTIN_PHASES, parseNumberOption, SPIKE_VARIANT_ORDER } from './variants.mjs';

const META_FIELDS = new Set([
  'variant',
  'screen',
  'nonce',
  'totalTime',
  'round',
  'position',
  'sdk',
  'seed',
  'wall',
  'error',
  'dump',
  'table',
  'tracerEvents',
  'over1ms',
]);

function detectPhasesForScreen(screen, screenRows, customPhases) {
  if (customPhases && customPhases[screen]) return customPhases[screen];
  if (BUILTIN_PHASES[screen]) {
    const known = BUILTIN_PHASES[screen].filter((p) => screenRows.every((r) => typeof r[p] === 'number'));
    if (known.length > 0) return known;
  }
  // Auto-detect numeric phase fields present on every row, sorted by median timestamp (with 'ready' last).
  const first = screenRows[0];
  if (!first) return [];
  const candidates = Object.keys(first).filter(
    (k) => !META_FIELDS.has(k) && screenRows.every((r) => typeof r[k] === 'number'),
  );
  return candidates.sort((a, b) => {
    if (a === 'ready') return 1;
    if (b === 'ready') return -1;
    return median(screenRows.map((r) => r[a])) - median(screenRows.map((r) => r[b]));
  });
}

function orderVariantsForPhases(rows, baseline) {
  const present = new Set(rows.map((r) => String(r.variant)));
  if ([...present].every((v) => SPIKE_VARIANT_ORDER.includes(v))) {
    return SPIKE_VARIANT_ORDER.filter((v) => present.has(v));
  }
  const order = [];
  for (const v of [baseline, 'plain', 'p', 'extended', 'boundary', 'all', 'candidate'].filter(Boolean)) {
    if (present.has(v) && !order.includes(v)) order.push(v);
  }
  for (const v of present) {
    if (!order.includes(v)) order.push(v);
  }
  return order;
}

export function analyzePhases(rows, options = {}) {
  const outlierThresholdMs = options.outlierMs ?? 150;
  const customPhases = options.phases ?? null;
  const valid = rows.filter((r) => typeof r.ready === 'number' && !r.error);

  const screensSeen = [];
  const preferredOrder = ['ListActivity', 'ComposeActivity', 'MainActivity', 'ComposeShopActivity'];
  const presentScreens = new Set(valid.map((r) => String(r.screen)));
  for (const s of preferredOrder) {
    if (presentScreens.has(s)) screensSeen.push(s);
  }
  for (const s of presentScreens) {
    if (!screensSeen.includes(s)) screensSeen.push(s);
  }

  const results = [];
  for (const screen of screensSeen) {
    const rs = valid.filter((r) => String(r.screen) === screen);
    if (rs.length === 0) continue;

    const phases = detectPhasesForScreen(screen, rs, customPhases);
    const variants = orderVariantsForPhases(rs, options.baseline);
    const plainVariant =
      options.baseline ?? (variants.includes('p') ? 'p' : variants.includes('plain') ? 'plain' : variants[0]);

    const sortedReady = rs.map((r) => r.ready).sort((a, b) => a - b);
    const cut = sortedReady[Math.min(sortedReady.length - 1, Math.floor(rs.length * 0.8))];
    const slow = rs.filter((r) => r.ready >= cut);
    const plain = rs.filter((r) => String(r.variant) === plainVariant);

    const steps = [];
    let prev = null;
    for (const p of phases) {
      const dur = (r) => r[p] - (prev ? r[prev] : 0);
      const allDurs = rs.map(dur);
      const slowDurs = slow.map(dur);
      const plainDurs = plain.map(dur);
      let maxDur = allDurs[0];
      for (const d of allDurs) {
        if (d > maxDur) maxDur = d;
      }
      steps.push({
        from: prev ?? 'start',
        to: p,
        allMedian: median(allDurs),
        slowMedian: slowDurs.length > 0 ? median(slowDurs) : null,
        plainMedian: plainDurs.length > 0 ? median(plainDurs) : null,
        max: maxDur,
      });
      prev = p;
    }

    const readyByVariant = {};
    const outliers = [];
    const anchor = phases[0];

    for (const v of variants) {
      const vr = rs.filter((r) => String(r.variant) === v);
      if (vr.length === 0) continue;
      const readySorted = vr.map((r) => r.ready).sort((a, b) => a - b);
      readyByVariant[v] = readySorted;
      const m = median(readySorted);
      for (const r of vr) {
        if (r.ready > m + outlierThresholdMs) {
          const prevs = [anchor, ...phases.slice(0, -1)];
          let worstPhase = phases[0];
          let worstMs = Number.NEGATIVE_INFINITY;
          for (let i = 0; i < phases.length; i++) {
            const p1 = prevs[i];
            const p2 = phases[i];
            if (typeof r[p1] === 'number' && typeof r[p2] === 'number') {
              const delta = r[p2] - r[p1];
              if (delta > worstMs) {
                worstMs = delta;
                worstPhase = p2;
              }
            }
          }
          outliers.push({
            variant: v,
            round: r.round,
            ready: r.ready,
            variantMedian: m,
            worstPhase,
            worstMs,
            app0: r.app0 ?? null,
          });
        }
      }
    }

    results.push({
      screen,
      plainVariant,
      phases,
      steps,
      variants,
      readyByVariant,
      outliers,
    });
  }

  return results;
}

export function formatPhaseReport(screenReports) {
  const lines = [];
  for (const s of screenReports) {
    lines.push('');
    lines.push(
      `## ${s.screen}: phase durations (ms), median over all variants / median of the slowest 20% by ready / ${s.plainVariant === 'p' ? 'plain' : s.plainVariant} only`,
    );
    for (const st of s.steps) {
      const plainStr = st.plainMedian === null ? 'n/a' : Math.round(st.plainMedian).toString();
      const slowStr = st.slowMedian === null ? 'n/a' : Math.round(st.slowMedian).toString();
      lines.push(
        `${st.from}->${st.to}: all ${Math.round(st.allMedian)} | slow ${slowStr} | plain ${plainStr} | max ${st.max}`,
      );
    }
    lines.push('ready values sorted per variant:');
    for (const v of s.variants) {
      if (s.readyByVariant[v]) {
        lines.push(`  ${v} [${s.readyByVariant[v].join(', ')}]`);
      }
    }
    for (const o of s.outliers) {
      const app0Str = o.app0 === null ? '' : `; app0=${o.app0}`;
      lines.push(
        `  outlier ${o.variant} round=${o.round} ready=${o.ready} (median ${Math.round(o.variantMedian)}) ` +
          `largest step ->${o.worstPhase} ${o.worstMs} ms${app0Str}`,
      );
    }
  }
  return lines.join('\n');
}

export function parsePhasesArgs(argv) {
  const opts = { files: [], baseline: null, outlierMs: 150, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--baseline') {
      opts.baseline = next();
    } else if (arg === '--outlier-ms') {
      opts.outlierMs = parseNumberOption('--outlier-ms', next(), { min: 0 });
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

export function runPhasesCli(argv) {
  let opts;
  try {
    opts = parsePhasesArgs(argv);
  } catch (err) {
    console.error(err.message);
    return EXIT_CODES.ERROR;
  }

  if (opts.help || opts.files.length === 0) {
    console.error(
      'usage: node scripts/overhead/phases.mjs <runs.jsonl>... [--baseline <id>] [--outlier-ms 150] [--json]',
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

  const report = analyzePhases(rows, { baseline: opts.baseline, outlierMs: opts.outlierMs });
  if (opts.json) {
    console.info(JSON.stringify(report, null, 2));
  } else {
    console.info(formatPhaseReport(report));
  }
  return EXIT_CODES.PASS;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = runPhasesCli(process.argv.slice(2));
}
