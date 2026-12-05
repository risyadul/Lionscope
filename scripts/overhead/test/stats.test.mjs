import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runAnalyzeCli } from '../analyze.mjs';
import { createRng } from '../rng.mjs';
import {
  analyzeRuns,
  erfc,
  evaluateGate,
  EXIT_CODES,
  loadRuns,
  mannWhitneyP,
  median,
  quantile,
} from '../stats.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SPIKE_DIR = path.join(REPO_ROOT, 'docs', 'verification', 'data', 'timeline-spike-2026-12-04');

/**
 * Parses the spike's recorded stats-*.txt into structured expected values so the test checks
 * every group, variant, and comparison against Python's saved output.
 */
function parseSpikeStats(filePath) {
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  const groups = [];
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    const header = line.match(/^## API (\d+) (\w+) (\w+) \(ms\)$/);
    if (header) {
      current = { sdk: header[1], screen: header[2], metric: header[3], variants: [], comparisons: [] };
      groups.push(current);
      continue;
    }
    if (!current || !line || line.startsWith('variant |') || line.startsWith('comparison |')) continue;

    const variantRow = line.match(
      /^(\w+) \((.+)\) \| (\d+) \| ([\d.]+) \| ([\d.]+)-([\d.]+) \| ([\d.]+)-([\d.]+) \| (\d+)-(\d+)$/,
    );
    if (variantRow) {
      current.variants.push({
        variant: variantRow[1],
        n: Number(variantRow[3]),
        median: Number(variantRow[4]),
        q25: Number(variantRow[5]),
        q75: Number(variantRow[6]),
        ciLow: Number(variantRow[7]),
        ciHigh: Number(variantRow[8]),
        min: Number(variantRow[9]),
        max: Number(variantRow[10]),
      });
      continue;
    }

    const cmpRow = line.match(
      /^(\w+) vs (\w+) \| ([+-][\d.]+) \[([+-][\d.]+), ([+-][\d.]+)\] \| ([+-][\d.]+)% \[([+-][\d.]+)%, ([+-][\d.]+)%\] \| ([\d.]+) \| ([\d.]+)$/,
    );
    if (cmpRow) {
      current.comparisons.push({
        candidate: cmpRow[1],
        baseline: cmpRow[2],
        diff: Number(cmpRow[3]),
        diffCi: [Number(cmpRow[4]), Number(cmpRow[5])],
        medianPct: Number(cmpRow[6]),
        ratioCiPct: [Number(cmpRow[7]), Number(cmpRow[8])],
        permP: Number(cmpRow[9]),
        mwuP: Number(cmpRow[10]),
      });
    }
  }
  return groups;
}

describe('erfc reference accuracy', () => {
  it('matches known IEEE-754 reference values across all approximation regimes', () => {
    const cases = [
      [-5, 1.9999999999984626],
      [-1, 1.8427007929497148],
      [-0.3, 1.3286267594591274],
      [0, 1.0],
      [0.2, 0.7772974107895215],
      [0.46875, 0.5073865267820621],
      [0.5, 0.4795001221869535],
      [1, 0.15729920705028513],
      [2, 0.004677734981047266],
      [3, 0.00002209049699858544],
      [5, 1.537459794428035e-12],
      [30, 0],
    ];
    for (const [x, expected] of cases) {
      expect(erfc(x)).toBeCloseTo(expected, 12);
    }
  });
});

describe('mannWhitneyP clamp regression (#92)', () => {
  it('clamps p-values to [0, 1] for identical and near-identical samples', () => {
    expect(mannWhitneyP([100, 100, 100], [100, 100, 100])).toBe(1.0);
    expect(mannWhitneyP([10, 20, 30, 40], [10, 20, 30, 40])).toBe(1.0);
    // |u - mu| < 0.5 must never produce a negative z or p > 1.
    const pNearTie = mannWhitneyP([1, 4, 5, 8], [2, 3, 6, 7]);
    expect(pNearTie).toBeGreaterThanOrEqual(0);
    expect(pNearTie).toBeLessThanOrEqual(1);
    expect(pNearTie).toBe(1.0);
  });

  it('produces small p-values for well-separated distributions', () => {
    const low = Array.from({ length: 20 }, (_, i) => 100 + i);
    const high = Array.from({ length: 20 }, (_, i) => 200 + i);
    const p = mannWhitneyP(low, high);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1e-6);
  });
});

describe('spike reproduction parity (runs-api36.jsonl & runs-api28.jsonl)', () => {
  for (const api of ['36', '28']) {
    it(`reproduces stats-api${api}.txt medians, IQRs, MWU p-values, and perm p-values within resampling error`, () => {
      const runsFile = path.join(SPIKE_DIR, `runs-api${api}.jsonl`);
      const statsFile = path.join(SPIKE_DIR, `stats-api${api}.txt`);
      const rows = loadRuns([runsFile]);
      const actual = analyzeRuns(rows, { seed: 20261204, bootstrap: 4000, permutations: 4000 });
      const expectedGroups = parseSpikeStats(statsFile);

      expect(actual.errorCount).toBe(0);
      expect(actual.groups).toHaveLength(expectedGroups.length);

      for (let gi = 0; gi < expectedGroups.length; gi++) {
        const expGroup = expectedGroups[gi];
        const actGroup = actual.groups[gi];
        expect(actGroup.sdk).toBe(expGroup.sdk);
        expect(actGroup.screen).toBe(expGroup.screen);
        expect(actGroup.metric).toBe(expGroup.metric);
        expect(actGroup.variants).toHaveLength(expGroup.variants.length);

        for (let vi = 0; vi < expGroup.variants.length; vi++) {
          const ev = expGroup.variants[vi];
          const av = actGroup.variants[vi];
          expect(av.variant).toBe(ev.variant);
          expect(av.n).toBe(ev.n);
          expect(av.median).toBeCloseTo(ev.median, 6);
          expect(Math.abs(av.q25 - ev.q25)).toBeLessThanOrEqual(0.1);
          expect(Math.abs(av.q75 - ev.q75)).toBeLessThanOrEqual(0.1);
          expect(av.min).toBe(ev.min);
          expect(av.max).toBe(ev.max);
        }

        expect(actGroup.comparisons).toHaveLength(expGroup.comparisons.length);
        for (let ci = 0; ci < expGroup.comparisons.length; ci++) {
          const ec = expGroup.comparisons[ci];
          const ac = actGroup.comparisons[ci];
          expect(ac.candidate).toBe(ec.candidate);
          expect(ac.baseline).toBe(ec.baseline);
          expect(ac.diff).toBeCloseTo(ec.diff, 6);
          expect(Math.abs(ac.medianPct - ec.medianPct)).toBeLessThanOrEqual(0.1);
          // Mann-Whitney U is deterministic and must match Python's 4-decimal output exactly.
          expect(Math.abs(ac.mwuP - ec.mwuP)).toBeLessThanOrEqual(0.0002);
          // Permutation p-value with 4000 permutations (binomial SE <= 0.008; 5-sigma + small margin).
          const se = Math.sqrt((ec.permP * (1 - ec.permP)) / 4000);
          const permTolerance = Math.max(0.025, 5 * se);
          expect(Math.abs(ac.permP - ec.permP)).toBeLessThanOrEqual(permTolerance);
          // Bootstrap ratio CI bounds match within resampling noise (~3 percentage points for n=8..20).
          const ciTol = api === '28' ? 3.5 : 1.5;
          expect(Math.abs(ac.ratioCiPct[0] - ec.ratioCiPct[0])).toBeLessThanOrEqual(ciTol);
          expect(Math.abs(ac.ratioCiPct[1] - ec.ratioCiPct[1])).toBeLessThanOrEqual(ciTol);
        }
      }
    }, 60_000);
  }
});

describe('ADR 0005 overhead gate rule (Confirmed Decision 12)', () => {
  function syntheticRuns({ n = 80, offsetPct = 0, jitterMs = 4, errors = 0, sdk = '36' }) {
    const rng = createRng(99);
    const rows = [];
    for (let r = 1; r <= n; r++) {
      for (const screen of ['MainActivity', 'ComposeShopActivity']) {
        const baseTt = screen === 'MainActivity' ? 400 : 460;
        const baseReady = screen === 'MainActivity' ? 560 : 620;
        const factor = 1 + offsetPct / 100;
        rows.push({
          variant: 'plain',
          screen,
          sdk,
          round: r,
          totalTime: Math.round(baseTt + (rng.next() - 0.5) * 2 * jitterMs),
          ready: Math.round(baseReady + (rng.next() - 0.5) * 2 * jitterMs),
        });
        rows.push({
          variant: 'extended',
          screen,
          sdk,
          round: r,
          totalTime: Math.round(baseTt * factor + (rng.next() - 0.5) * 2 * jitterMs),
          ready: Math.round(baseReady * factor + (rng.next() - 0.5) * 2 * jitterMs),
        });
      }
    }
    for (let e = 0; e < errors; e++) {
      rows.push({
        variant: 'extended',
        screen: 'MainActivity',
        sdk,
        round: n + 1 + e,
        error: 'no ready line',
      });
    }
    return rows;
  }

  it('passes (exit 0) when median < +5% and 95% upper < +10% on both screens at n=80', () => {
    const report = analyzeRuns(syntheticRuns({ n: 80, offsetPct: 1.5, jitterMs: 5 }), {
      seed: 42,
      bootstrap: 1000,
      permutations: 500,
    });
    const gate = evaluateGate(report, {
      baseline: 'plain',
      candidate: 'extended',
      screens: ['MainActivity', 'ComposeShopActivity'],
    });
    expect(gate.status).toBe('pass');
    expect(gate.exitCode).toBe(EXIT_CODES.PASS);
    expect(gate.checks).toHaveLength(4);
    expect(gate.checks.every((c) => c.status === 'pass')).toBe(true);
  });

  it('fails (exit 1) when any 95% lower bound exceeds +5%', () => {
    const report = analyzeRuns(syntheticRuns({ n: 80, offsetPct: 8.5, jitterMs: 4 }), {
      seed: 42,
      bootstrap: 1000,
      permutations: 500,
    });
    const gate = evaluateGate(report, {
      baseline: 'plain',
      candidate: 'extended',
      screens: ['MainActivity', 'ComposeShopActivity'],
    });
    expect(gate.status).toBe('fail');
    expect(gate.exitCode).toBe(EXIT_CODES.FAIL);
  });

  it('returns review (exit 2) when median >= +5% or upper >= +10% while lower <= +5%', () => {
    const fakeReport = {
      totalRows: 320,
      errorCount: 0,
      sdks: ['36'],
      screens: ['MainActivity', 'ComposeShopActivity'],
      metrics: ['totalTime', 'ready'],
      groups: [
        {
          sdk: '36',
          screen: 'MainActivity',
          metric: 'totalTime',
          comparisons: [
            {
              candidate: 'extended',
              baseline: 'plain',
              nCandidate: 80,
              nBaseline: 80,
              medianPct: 2.0,
              ratioCiPct: [-1.0, 5.0],
              permP: 0.2,
              mwuP: 0.2,
            },
          ],
        },
        {
          sdk: '36',
          screen: 'MainActivity',
          metric: 'ready',
          comparisons: [
            {
              candidate: 'extended',
              baseline: 'plain',
              nCandidate: 80,
              nBaseline: 80,
              medianPct: 4.5,
              ratioCiPct: [-0.5, 10.2], // upper >= +10%, lower <= +5% -> review
              permP: 0.1,
              mwuP: 0.1,
            },
          ],
        },
        {
          sdk: '36',
          screen: 'ComposeShopActivity',
          metric: 'totalTime',
          comparisons: [
            {
              candidate: 'extended',
              baseline: 'plain',
              nCandidate: 80,
              nBaseline: 80,
              medianPct: 1.0,
              ratioCiPct: [-2.0, 4.0],
              permP: 0.5,
              mwuP: 0.5,
            },
          ],
        },
        {
          sdk: '36',
          screen: 'ComposeShopActivity',
          metric: 'ready',
          comparisons: [
            {
              candidate: 'extended',
              baseline: 'plain',
              nCandidate: 80,
              nBaseline: 80,
              medianPct: 5.0, // boundary: not strictly < +5% -> review
              ratioCiPct: [1.0, 9.0],
              permP: 0.04,
              mwuP: 0.04,
            },
          ],
        },
      ],
    };
    const gate = evaluateGate(fakeReport, { baseline: 'plain', candidate: 'extended' });
    expect(gate.status).toBe('review');
    expect(gate.exitCode).toBe(EXIT_CODES.REVIEW);
  });

  it('fails (exit 1) when sample size is below minSamples or errors exceed maxErrors', () => {
    const shortReport = analyzeRuns(syntheticRuns({ n: 20, offsetPct: 0.5, jitterMs: 3 }), {
      seed: 42,
      bootstrap: 500,
      permutations: 500,
    });
    const shortGate = evaluateGate(shortReport, { baseline: 'plain', candidate: 'extended', minSamples: 80 });
    expect(shortGate.status).toBe('fail');
    expect(shortGate.exitCode).toBe(EXIT_CODES.FAIL);

    const errReport = analyzeRuns(syntheticRuns({ n: 80, offsetPct: 0.5, jitterMs: 3, errors: 1 }), {
      seed: 42,
      bootstrap: 500,
      permutations: 500,
    });
    const errGate = evaluateGate(errReport, { baseline: 'plain', candidate: 'extended', minSamples: 80 });
    expect(errGate.status).toBe('fail');
    expect(errGate.exitCode).toBe(EXIT_CODES.FAIL);
  });

  it('classifies spike API 36 runs correctly through analyze CLI --gate', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const runsFile = path.join(SPIKE_DIR, 'runs-api36.jsonl');
      // Spike `a` vs `p` had Compose ready +14.0% [+7.5%, +19.7%] -> FAIL (exit 1).
      const codeA = runAnalyzeCli([
        runsFile,
        '--gate',
        '--baseline',
        'p',
        '--candidate',
        'a',
        '--min-samples',
        '20',
        '--bootstrap',
        '1000',
        '--permutations',
        '500',
        '--json',
      ]);
      expect(codeA).toBe(EXIT_CODES.FAIL);

      // Spike `e` vs `p` at n=20 had Compose upper bound ~10.0-10.2% -> REVIEW (exit 2).
      const codeE = runAnalyzeCli([
        runsFile,
        '--gate',
        '--baseline',
        'p',
        '--candidate',
        'e',
        '--min-samples',
        '20',
        '--bootstrap',
        '4000',
        '--permutations',
        '500',
        '--json',
      ]);
      expect(codeE).toBe(EXIT_CODES.REVIEW);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('defaults to the sole gated SDK when multiple SDKs are present and rejects ambiguous gated SDKs', () => {
    const rows = loadRuns([
      path.join(SPIKE_DIR, 'runs-api36.jsonl'),
      path.join(SPIKE_DIR, 'runs-api28.jsonl'),
    ]);
    const report = analyzeRuns(rows, { seed: 20261204, bootstrap: 400, permutations: 200 });
    const gate = evaluateGate(report, { baseline: 'p', candidate: 'a', minSamples: 20 });
    expect(gate.sdk).toBe('36');
    expect(gate.status).toBe('fail');

    const ambiguousReport = { ...report, sdks: ['35', '36'] };
    expect(() => evaluateGate(ambiguousReport, { baseline: 'p', candidate: 'a', minSamples: 20 })).toThrow(
      /pass --sdk/,
    );
  });

  it('rejects blank, NaN, or out-of-range numeric CLI options with exit 3', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const runsFile = path.join(SPIKE_DIR, 'runs-api36.jsonl');
      expect(runAnalyzeCli([runsFile, '--min-samples', ''])).toBe(EXIT_CODES.ERROR);
      expect(runAnalyzeCli([runsFile, '--bootstrap', 'abc'])).toBe(EXIT_CODES.ERROR);
      expect(runAnalyzeCli([runsFile, '--permutations', '0'])).toBe(EXIT_CODES.ERROR);
      expect(runAnalyzeCli([runsFile, '--max-median-pct', ''])).toBe(EXIT_CODES.ERROR);
      expect(runAnalyzeCli([runsFile, '--max-errors', '-1'])).toBe(EXIT_CODES.ERROR);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('median and quantile helpers', () => {
  it('computes exact odd/even medians and interpolated quantiles without mutating input', () => {
    const arr = [40, 10, 30, 20];
    expect(median(arr)).toBe(25);
    expect(quantile(arr, 0.25)).toBe(17.5);
    expect(quantile(arr, 0.75)).toBe(32.5);
    expect(arr).toEqual([40, 10, 30, 20]);
  });
});
