/**
 * Pure statistics and ADR 0005 overhead gate engine.
 *
 * Ports docs/verification/data/timeline-spike-2026-12-04/analyze.py to Node
 * (including the Mann-Whitney U p-value clamp fix from #92) and adds the
 * confirmed Decision 12 overhead gate evaluation.
 */

import { readFileSync } from 'node:fs';
import { createRng } from './rng.mjs';
import {
  isGatedSdk,
  SAMPLE_VARIANTS,
  SPIKE_COMPARISON_PAIRS,
  SPIKE_VARIANT_NAMES,
  SPIKE_VARIANT_ORDER,
} from './variants.mjs';

export const DEFAULT_BOOTSTRAP_SAMPLES = 4000;
export const DEFAULT_PERMUTATIONS = 4000;
export const DEFAULT_SEED = 20261204;
export const DEFAULT_METRICS = ['totalTime', 'ready'];

export const GATE_DEFAULTS = {
  roundsApi36: 80,
  roundsApi28: 32,
  warmup: 2,
  minSamples: 80,
  maxMedianPct: 5,
  maxUpperPct: 10,
  failLowerPct: 5,
  maxErrors: 0,
  metrics: DEFAULT_METRICS,
};

export const EXIT_CODES = {
  PASS: 0,
  FAIL: 1,
  REVIEW: 2,
  ERROR: 3,
};

const INV_SQRT_PI = 1 / Math.sqrt(Math.PI);

/**
 * Complementary error function erfc(x) using W. J. Cody's Chebyshev rational
 * approximation (Math. Comp. 23, 1969, pp. 631-637), accurate to ~1e-15.
 */
export function erfc(x) {
  if (Number.isNaN(x)) return Number.NaN;
  if (x === 0) return 1.0;
  if (x === Number.POSITIVE_INFINITY) return 0.0;
  if (x === Number.NEGATIVE_INFINITY) return 2.0;

  const y = Math.abs(x);
  let result;

  if (y <= 0.46875) {
    const ysq = y * y;
    const p =
      ((((0.18577770618460315 * ysq + 3.1611237438705655) * ysq + 113.86415415105016) * ysq +
        377.485237685302) *
        ysq +
        3209.3775891384694) *
      y;
    const q =
      (((1.0 * ysq + 23.601290952344122) * ysq + 244.02463793444417) * ysq + 1282.6165260773723) * ysq +
      2844.236833439171;
    const erfVal = p / q;
    result = x < 0 ? 1.0 + erfVal : 1.0 - erfVal;
    return result;
  }

  if (y <= 4.0) {
    const p =
      (((((((2.1531153547440383e-8 * y + 0.5641884969886701) * y + 8.883149794388377) * y +
        66.11919063714163) *
        y +
        298.6351381974001) *
        y +
        881.952221241769) *
        y +
        1712.0476126340707) *
        y +
        2051.0783778260716) *
        y +
      1230.3393547979972;
    const q =
      (((((((1.0 * y + 15.744926110709835) * y + 117.6939508913125) * y + 537.1811018620099) * y +
        1621.3895745666903) *
        y +
        3290.7992357334597) *
        y +
        4362.619090143247) *
        y +
        3439.3676741437216) *
        y +
      1230.3393548037495;
    const ysq = Math.floor(y * 16.0) / 16.0;
    const del = (y - ysq) * (y + ysq);
    result = Math.exp(-ysq * ysq) * Math.exp(-del) * (p / q);
  } else if (y > 26.543) {
    result = 0.0;
  } else {
    const z = 1.0 / (y * y);
    const p =
      ((((0.016315387137302097 * z + 0.30532663496123236) * z + 0.36034489994980445) * z +
        0.12578172611122926) *
        z +
        0.016083785148742275) *
        z +
      0.0006587491615298378;
    const q =
      ((((1.0 * z + 2.568520192289822) * z + 1.8729528499234604) * z + 0.5279051029514285) * z +
        0.06051834131244132) *
        z +
      0.0023352049762686918;
    const ysq = Math.floor(y * 16.0) / 16.0;
    const del = (y - ysq) * (y + ysq);
    result = (Math.exp(-ysq * ysq) * Math.exp(-del) * (INV_SQRT_PI - (z * p) / q)) / y;
  }

  return x < 0 ? 2.0 - result : result;
}

export function median(xs) {
  if (!xs || xs.length === 0) {
    throw new RangeError('median requires at least one value');
  }
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Linear-interpolated quantile matching analyze.py's q(xs, p). */
export function quantile(xs, p) {
  if (!xs || xs.length === 0) {
    throw new RangeError('quantile requires at least one value');
  }
  const s = [...xs].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.min(f + 1, s.length - 1);
  return s[f] + (s[c] - s[f]) * (k - f);
}

function medianInPlace(arr) {
  arr.sort((a, b) => a - b);
  const mid = arr.length >> 1;
  return (arr.length & 1) === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

export function bootMedian(xs, rng, B = DEFAULT_BOOTSTRAP_SAMPLES) {
  const meds = new Array(B);
  const n = xs.length;
  const sample = new Array(n);
  for (let i = 0; i < B; i++) {
    for (let j = 0; j < n; j++) sample[j] = xs[rng.nextInt(n)];
    meds[i] = medianInPlace(sample);
  }
  meds.sort((a, b) => a - b);
  const lo = Math.max(0, Math.min(B - 1, Math.floor(0.025 * B)));
  const hi = Math.max(0, Math.min(B - 1, Math.floor(0.975 * B) - 1));
  return [meds[lo], meds[hi]];
}

export function bootPair(x, y, rng, B = DEFAULT_BOOTSTRAP_SAMPLES) {
  const diffs = new Array(B);
  const ratios = new Array(B);
  const nx = x.length;
  const ny = y.length;
  const sx = new Array(nx);
  const sy = new Array(ny);
  for (let i = 0; i < B; i++) {
    for (let j = 0; j < nx; j++) sx[j] = x[rng.nextInt(nx)];
    for (let j = 0; j < ny; j++) sy[j] = y[rng.nextInt(ny)];
    const mx = medianInPlace(sx);
    const my = medianInPlace(sy);
    diffs[i] = mx - my;
    ratios[i] = my === 0 ? Number.NaN : mx / my;
  }
  diffs.sort((a, b) => a - b);
  ratios.sort((a, b) => a - b);
  const lo = Math.max(0, Math.min(B - 1, Math.floor(0.025 * B)));
  const hi = Math.max(0, Math.min(B - 1, Math.floor(0.975 * B) - 1));
  return {
    diffCi: [diffs[lo], diffs[hi]],
    ratioCi: [ratios[lo], ratios[hi]],
  };
}

export function permP(x, y, rng, PERM = DEFAULT_PERMUTATIONS) {
  const obs = Math.abs(median(x) - median(y));
  const pool = [...x, ...y];
  const n1 = x.length;
  const n2 = y.length;
  const s1 = new Array(n1);
  const s2 = new Array(n2);
  let hits = 0;
  for (let i = 0; i < PERM; i++) {
    rng.shuffle(pool);
    for (let j = 0; j < n1; j++) s1[j] = pool[j];
    for (let j = 0; j < n2; j++) s2[j] = pool[n1 + j];
    const m1 = medianInPlace(s1);
    const m2 = medianInPlace(s2);
    if (Math.abs(m1 - m2) >= obs - 1e-9) {
      hits += 1;
    }
  }
  return (hits + 1) / (PERM + 1);
}

/**
 * Two-sided Mann-Whitney U p-value using the tie-corrected normal approximation
 * with continuity correction and [0, 1] clamp (matching analyze.py after #92).
 */
export function mannWhitneyP(x, y) {
  const combined = [...x, ...y].map((v, i) => [v, i]);
  combined.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const ranks = new Array(combined.length).fill(0);
  let i = 0;
  let ties = 0;
  while (i < combined.length) {
    let j = i;
    while (j + 1 < combined.length && combined[j + 1][0] === combined[i][0]) {
      j += 1;
    }
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[combined[k][1]] = r;
    }
    const t = j - i + 1;
    ties += t ** 3 - t;
    i = j + 1;
  }
  const n1 = x.length;
  const n2 = y.length;
  let r1 = 0;
  for (let k = 0; k < n1; k++) r1 += ranks[k];
  const u = r1 - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const n = n1 + n2;
  if (n <= 1) return 1.0;
  const variance = ((n1 * n2) / 12) * (n + 1 - ties / (n * (n - 1)));
  if (variance <= 0) return 1.0;
  const sigma = Math.sqrt(variance);
  const z = Math.max(0.0, (Math.abs(u - mu) - 0.5) / sigma);
  return Math.min(1.0, Math.max(0.0, erfc(z / Math.SQRT2)));
}

export function parseJsonlText(text, sourceLabel = '<input>') {
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (err) {
      throw new Error(`Invalid JSON in ${sourceLabel} line ${idx + 1}: ${err.message}`, { cause: err });
    }
  }
  return rows;
}

export function loadRuns(files) {
  const rows = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    rows.push(...parseJsonlText(text, file));
  }
  return rows;
}

function variantDisplayName(id) {
  return SPIKE_VARIANT_NAMES[id] ?? SAMPLE_VARIANTS[id]?.label ?? id;
}

function orderVariants(presentSet, preferredBaseline) {
  const present = [...presentSet];
  const allSpike = present.every((v) => SPIKE_VARIANT_ORDER.includes(v));
  if (allSpike) {
    return SPIKE_VARIANT_ORDER.filter((v) => presentSet.has(v));
  }
  const order = [];
  const priority = [preferredBaseline, 'plain', 'p', 'extended', 'boundary', 'all', 'candidate'].filter(
    Boolean,
  );
  for (const v of priority) {
    if (presentSet.has(v) && !order.includes(v)) order.push(v);
  }
  for (const v of present) {
    if (!order.includes(v)) order.push(v);
  }
  return order;
}

function orderScreens(presentScreens) {
  const preferred = ['ListActivity', 'ComposeActivity', 'MainActivity', 'ComposeShopActivity'];
  const order = [];
  for (const s of preferred) {
    if (presentScreens.has(s)) order.push(s);
  }
  for (const s of presentScreens) {
    if (!order.includes(s)) order.push(s);
  }
  return order;
}

function buildComparisonPairs(orderedVariants, { baseline, candidate }) {
  if (baseline && candidate) {
    return orderedVariants.includes(baseline) && orderedVariants.includes(candidate)
      ? [[candidate, baseline]]
      : [];
  }
  const allSpike = orderedVariants.every((v) => SPIKE_VARIANT_ORDER.includes(v));
  if (allSpike && !baseline) {
    return SPIKE_COMPARISON_PAIRS.filter(
      ([x, y]) => orderedVariants.includes(x) && orderedVariants.includes(y),
    );
  }
  const base =
    baseline ??
    (orderedVariants.includes('plain') ? 'plain' : orderedVariants.includes('p') ? 'p' : orderedVariants[0]);
  return orderedVariants.filter((v) => v !== base).map((v) => [v, base]);
}

export function analyzeRuns(rows, options = {}) {
  const metrics = options.metrics ?? DEFAULT_METRICS;
  const B = options.bootstrap ?? DEFAULT_BOOTSTRAP_SAMPLES;
  const PERM = options.permutations ?? DEFAULT_PERMUTATIONS;
  const seed = options.seed ?? DEFAULT_SEED;
  const baseline = options.baseline ?? null;
  const candidate = options.candidate ?? null;

  const errors = rows.filter(
    (r) => 'error' in r && r.error !== null && r.error !== undefined && r.error !== '',
  );
  const valid = rows.filter(
    (r) => !('error' in r && r.error !== null && r.error !== undefined && r.error !== ''),
  );

  const data = new Map();
  const sdks = new Set();
  const screens = new Set();
  const variantsByKey = new Map();

  for (const r of valid) {
    const sdk = String(r.sdk ?? 'unknown');
    const screen = String(r.screen ?? 'unknown');
    const variant = String(r.variant ?? 'unknown');
    sdks.add(sdk);
    screens.add(screen);
    for (const m of metrics) {
      if (r[m] !== null && r[m] !== undefined && Number.isFinite(Number(r[m]))) {
        const value = Number(r[m]);
        const bucketKey = `${sdk}\0${screen}\0${m}\0${variant}`;
        if (!data.has(bucketKey)) data.set(bucketKey, []);
        data.get(bucketKey).push(value);

        const groupKey = `${sdk}\0${screen}\0${m}`;
        if (!variantsByKey.has(groupKey)) variantsByKey.set(groupKey, new Set());
        variantsByKey.get(groupKey).add(variant);
      }
    }
  }

  const rng = createRng(seed);
  const sortedSdks = [...sdks].sort((a, b) => a.localeCompare(b));
  const orderedScreens = orderScreens(screens);
  const groups = [];

  for (const sdk of sortedSdks) {
    for (const screen of orderedScreens) {
      for (const metric of metrics) {
        const groupKey = `${sdk}\0${screen}\0${metric}`;
        const presentSet = variantsByKey.get(groupKey);
        if (!presentSet || presentSet.size === 0) continue;

        const orderedVariants = orderVariants(presentSet, baseline);
        const variantSummaries = orderedVariants.map((variant) => {
          const xs = data.get(`${groupKey}\0${variant}`);
          const [ciLow, ciHigh] = bootMedian(xs, rng, B);
          let minVal = xs[0];
          let maxVal = xs[0];
          for (const v of xs) {
            if (v < minVal) minVal = v;
            if (v > maxVal) maxVal = v;
          }
          return {
            variant,
            name: variantDisplayName(variant),
            n: xs.length,
            median: median(xs),
            q25: quantile(xs, 0.25),
            q75: quantile(xs, 0.75),
            ciLow,
            ciHigh,
            min: minVal,
            max: maxVal,
          };
        });

        const pairs = buildComparisonPairs(orderedVariants, { baseline, candidate });
        const comparisons = pairs.map(([x, y]) => {
          const xs = data.get(`${groupKey}\0${x}`);
          const ys = data.get(`${groupKey}\0${y}`);
          const { diffCi, ratioCi } = bootPair(xs, ys, rng, B);
          const mx = median(xs);
          const my = median(ys);
          const diff = mx - my;
          const ratio = my === 0 ? Number.NaN : mx / my;
          return {
            candidate: x,
            baseline: y,
            nCandidate: xs.length,
            nBaseline: ys.length,
            diff,
            diffCi,
            ratio,
            ratioCi,
            medianPct: (ratio - 1) * 100,
            ratioCiPct: [(ratioCi[0] - 1) * 100, (ratioCi[1] - 1) * 100],
            permP: permP(xs, ys, rng, PERM),
            mwuP: mannWhitneyP(xs, ys),
          };
        });

        groups.push({ sdk, screen, metric, variants: variantSummaries, comparisons });
      }
    }
  }

  return {
    totalRows: valid.length,
    errorCount: errors.length,
    sdks: sortedSdks,
    screens: orderedScreens,
    metrics: [...metrics],
    groups,
  };
}

function fmtSigned(value, digits = 1) {
  const fixed = value.toFixed(digits);
  return value >= 0 && !fixed.startsWith('-') ? `+${fixed}` : fixed;
}

export function formatAnalysisReport(report, files = []) {
  const lines = [];
  const filesStr = `[${files.map((f) => `'${f}'`).join(', ')}]`;
  lines.push(`rows=${report.totalRows} errors=${report.errorCount} files=${filesStr}`);

  for (const group of report.groups) {
    lines.push('');
    lines.push(`## API ${group.sdk} ${group.screen} ${group.metric} (ms)`);
    lines.push('variant | n | median | IQR | 95% CI of median | min-max');
    for (const v of group.variants) {
      lines.push(
        `${v.variant} (${v.name}) | ${v.n} | ${v.median.toFixed(1)} | ${v.q25.toFixed(1)}-${v.q75.toFixed(1)} | ` +
          `${v.ciLow.toFixed(1)}-${v.ciHigh.toFixed(1)} | ${v.min}-${v.max}`,
      );
    }
    lines.push('comparison | diff of medians [95% CI] | ratio [95% CI] | perm p | MWU p');
    for (const c of group.comparisons) {
      lines.push(
        `${c.candidate} vs ${c.baseline} | ${fmtSigned(c.diff)} [${fmtSigned(c.diffCi[0])}, ${fmtSigned(c.diffCi[1])}] | ` +
          `${fmtSigned(c.medianPct)}% [${fmtSigned(c.ratioCiPct[0])}%, ${fmtSigned(c.ratioCiPct[1])}%] | ` +
          `${c.permP.toFixed(4)} | ${c.mwuP.toFixed(4)}`,
      );
    }
  }

  return lines.join('\n');
}

/**
 * Evaluates ADR 0005 Confirmed Decision 12 & Risks gate rule:
 * - PASS (exit 0): for all gated (screen, metric) checks, median change < +5% AND 95% CI upper < +10%,
 *   with sufficient samples and errors <= maxErrors.
 * - FAIL (exit 1): any 95% CI lower bound > +5%, missing required metric/screen/variant, insufficient samples,
 *   or errors > maxErrors.
 * - REVIEW (exit 2): neither pass nor definite fail (goes to owner with numbers).
 */
export function evaluateGate(report, options = {}) {
  const baseline = options.baseline ?? 'plain';
  const candidate = options.candidate;
  if (!candidate) {
    throw new Error('evaluateGate requires a candidate variant name.');
  }
  const metrics = options.metrics ?? GATE_DEFAULTS.metrics;
  const minSamples = options.minSamples ?? GATE_DEFAULTS.minSamples;
  const maxMedianPct = options.maxMedianPct ?? GATE_DEFAULTS.maxMedianPct;
  const maxUpperPct = options.maxUpperPct ?? GATE_DEFAULTS.maxUpperPct;
  const failLowerPct = options.failLowerPct ?? GATE_DEFAULTS.failLowerPct;
  const maxErrors = options.maxErrors ?? GATE_DEFAULTS.maxErrors;
  let targetSdk;
  if (options.sdk !== null && options.sdk !== undefined) {
    targetSdk = String(options.sdk);
  } else if (report.sdks.length <= 1) {
    targetSdk = report.sdks[0] ?? null;
  } else {
    const gatedSdks = report.sdks.filter((s) => isGatedSdk(s));
    if (gatedSdks.length === 1) {
      targetSdk = gatedSdks[0];
    } else {
      throw new Error(
        `Multiple API levels found (${report.sdks.join(', ')}); pass --sdk <api> to select which one to gate.`,
      );
    }
  }
  const screens = options.screens && options.screens.length > 0 ? options.screens : report.screens;

  const checks = [];

  if (report.errorCount > maxErrors) {
    checks.push({
      screen: '*',
      metric: 'errors',
      status: 'fail',
      reason: `launch errors ${report.errorCount} exceed allowed maximum ${maxErrors}`,
    });
  }

  if (screens.length === 0) {
    checks.push({
      screen: '*',
      metric: '*',
      status: 'fail',
      reason: 'no screen data found in run logs',
    });
  }

  for (const screen of screens) {
    for (const metric of metrics) {
      const group = report.groups.find(
        (g) => (targetSdk === null || g.sdk === targetSdk) && g.screen === screen && g.metric === metric,
      );
      const cmp = group?.comparisons.find((c) => c.candidate === candidate && c.baseline === baseline);
      if (!cmp) {
        checks.push({
          screen,
          metric,
          status: 'fail',
          reason: `missing comparison ${candidate} vs ${baseline}`,
        });
        continue;
      }

      if (cmp.nBaseline < minSamples || cmp.nCandidate < minSamples) {
        checks.push({
          screen,
          metric,
          status: 'fail',
          nBaseline: cmp.nBaseline,
          nCandidate: cmp.nCandidate,
          medianPct: cmp.medianPct,
          ratioCiPct: cmp.ratioCiPct,
          reason: `insufficient samples (baseline n=${cmp.nBaseline}, candidate n=${cmp.nCandidate}, need >= ${minSamples})`,
        });
        continue;
      }

      if (
        !Number.isFinite(cmp.medianPct) ||
        !Number.isFinite(cmp.ratioCiPct[0]) ||
        !Number.isFinite(cmp.ratioCiPct[1])
      ) {
        checks.push({
          screen,
          metric,
          status: 'fail',
          nBaseline: cmp.nBaseline,
          nCandidate: cmp.nCandidate,
          reason: 'non-finite ratio (baseline median was zero)',
        });
        continue;
      }

      const [lowerPct, upperPct] = cmp.ratioCiPct;
      if (lowerPct > failLowerPct) {
        checks.push({
          screen,
          metric,
          status: 'fail',
          nBaseline: cmp.nBaseline,
          nCandidate: cmp.nCandidate,
          medianPct: cmp.medianPct,
          ratioCiPct: cmp.ratioCiPct,
          permP: cmp.permP,
          mwuP: cmp.mwuP,
          reason: `95% CI lower bound ${fmtSigned(lowerPct)}% exceeds +${failLowerPct}%`,
        });
      } else if (cmp.medianPct < maxMedianPct && upperPct < maxUpperPct) {
        checks.push({
          screen,
          metric,
          status: 'pass',
          nBaseline: cmp.nBaseline,
          nCandidate: cmp.nCandidate,
          medianPct: cmp.medianPct,
          ratioCiPct: cmp.ratioCiPct,
          permP: cmp.permP,
          mwuP: cmp.mwuP,
          reason: `median ${fmtSigned(cmp.medianPct)}% < +${maxMedianPct}% and 95% upper ${fmtSigned(upperPct)}% < +${maxUpperPct}%`,
        });
      } else {
        checks.push({
          screen,
          metric,
          status: 'review',
          nBaseline: cmp.nBaseline,
          nCandidate: cmp.nCandidate,
          medianPct: cmp.medianPct,
          ratioCiPct: cmp.ratioCiPct,
          permP: cmp.permP,
          mwuP: cmp.mwuP,
          reason: `inconclusive (median ${fmtSigned(cmp.medianPct)}%, 95% CI [${fmtSigned(lowerPct)}%, ${fmtSigned(upperPct)}%]) — owner review required`,
        });
      }
    }
  }

  let status = 'pass';
  if (checks.some((c) => c.status === 'fail')) {
    status = 'fail';
  } else if (checks.some((c) => c.status === 'review')) {
    status = 'review';
  }

  const exitCode =
    status === 'pass' ? EXIT_CODES.PASS : status === 'fail' ? EXIT_CODES.FAIL : EXIT_CODES.REVIEW;

  return {
    status,
    exitCode,
    sdk: targetSdk,
    baseline,
    candidate,
    thresholds: { minSamples, maxMedianPct, maxUpperPct, failLowerPct, maxErrors },
    checks,
  };
}

export function formatGateReport(gate) {
  const lines = [];
  lines.push('');
  lines.push(
    `## Overhead gate (${gate.candidate} vs ${gate.baseline}, API ${gate.sdk ?? 'unknown'}): ${gate.status.toUpperCase()} (exit ${gate.exitCode})`,
  );
  lines.push(
    `rules: n>=${gate.thresholds.minSamples}, pass if median < +${gate.thresholds.maxMedianPct}% and 95% upper < +${gate.thresholds.maxUpperPct}%, fail if 95% lower > +${gate.thresholds.failLowerPct}%`,
  );
  lines.push('screen | metric | status | detail');
  for (const c of gate.checks) {
    lines.push(`${c.screen} | ${c.metric} | ${c.status.toUpperCase()} | ${c.reason}`);
  }
  return lines.join('\n');
}
