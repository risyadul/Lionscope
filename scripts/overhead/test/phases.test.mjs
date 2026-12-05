import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { analyzePhases, formatPhaseReport, runPhasesCli } from '../phases.mjs';
import { EXIT_CODES, loadRuns } from '../stats.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SPIKE_DIR = path.join(REPO_ROOT, 'docs', 'verification', 'data', 'timeline-spike-2026-12-04');

function parseSpikePhases(filePath) {
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  const screens = [];
  let current = null;
  for (const raw of lines) {
    const header = raw.match(/^## (\w+): phase durations/);
    if (header) {
      current = { screen: header[1], steps: [], readyByVariant: {}, outliers: [] };
      screens.push(current);
      continue;
    }
    if (!current) continue;
    const step = raw.match(/^(\w+)->(\w+): all (\d+) \| slow (\d+) \| plain (\d+) \| max (\d+)$/);
    if (step) {
      current.steps.push({
        from: step[1],
        to: step[2],
        all: Number(step[3]),
        slow: Number(step[4]),
        plain: Number(step[5]),
        max: Number(step[6]),
      });
      continue;
    }
    const readyLine = raw.match(/^\s+(\w+) \[([^\]]+)\]$/);
    if (readyLine) {
      current.readyByVariant[readyLine[1]] = readyLine[2].split(',').map((s) => Number(s.trim()));
      continue;
    }
    const outlier = raw.match(
      /^\s+outlier (\w+) round=(\d+) ready=(\d+) \(median (\d+)\) largest step ->(\w+) (\d+) ms; app0=(\d+)$/,
    );
    if (outlier) {
      current.outliers.push({
        variant: outlier[1],
        round: Number(outlier[2]),
        ready: Number(outlier[3]),
        worstPhase: outlier[5],
        worstMs: Number(outlier[6]),
        app0: Number(outlier[7]),
      });
    }
  }
  return screens;
}

describe('phases.mjs spike reproduction', () => {
  for (const api of ['36', '28']) {
    it(`reproduces phases-api${api}.txt phase medians, sorted ready lists, and outliers`, () => {
      const rows = loadRuns([path.join(SPIKE_DIR, `runs-api${api}.jsonl`)]);
      const expected = parseSpikePhases(path.join(SPIKE_DIR, `phases-api${api}.txt`));
      const actual = analyzePhases(rows);

      expect(actual).toHaveLength(expected.length);
      for (let i = 0; i < expected.length; i++) {
        const es = expected[i];
        const as = actual[i];
        expect(as.screen).toBe(es.screen);
        expect(as.steps).toHaveLength(es.steps.length);

        for (let si = 0; si < es.steps.length; si++) {
          const est = es.steps[si];
          const ast = as.steps[si];
          expect(ast.from).toBe(est.from);
          expect(ast.to).toBe(est.to);
          // Python `:.0f` rounds half-to-even; medians match within 0.5 ms of the formatted integer.
          expect(Math.abs(ast.allMedian - est.all)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(ast.slowMedian - est.slow)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(ast.plainMedian - est.plain)).toBeLessThanOrEqual(0.5);
          expect(ast.max).toBe(est.max);
        }

        expect(as.readyByVariant).toEqual(es.readyByVariant);
        expect(
          as.outliers.map((o) => ({
            variant: o.variant,
            round: o.round,
            ready: o.ready,
            worstPhase: o.worstPhase,
            worstMs: o.worstMs,
            app0: o.app0,
          })),
        ).toEqual(es.outliers);
      }
    });
  }
});

describe('phases.mjs sample screens', () => {
  it('splits MainActivity and ComposeShopActivity phases and flags outliers', () => {
    const rows = [
      {
        variant: 'plain',
        screen: 'MainActivity',
        round: 1,
        app0: 180,
        app1: 190,
        act: 210,
        content: 250,
        fragment: 290,
        ready: 340,
      },
      {
        variant: 'plain',
        screen: 'MainActivity',
        round: 2,
        app0: 185,
        app1: 195,
        act: 215,
        content: 255,
        fragment: 295,
        ready: 350,
      },
      {
        variant: 'plain',
        screen: 'MainActivity',
        round: 3,
        app0: 190,
        app1: 200,
        act: 220,
        content: 260,
        fragment: 520,
        ready: 570, // outlier: > 350 + 150, largest step ->fragment (260 ms)
      },
      {
        variant: 'plain',
        screen: 'ComposeShopActivity',
        round: 1,
        app0: 180,
        app1: 190,
        act: 205,
        composed: 340,
        ready: 420,
      },
    ];

    const result = analyzePhases(rows);
    expect(result.map((s) => s.screen)).toEqual(['MainActivity', 'ComposeShopActivity']);
    expect(result[0].steps.map((s) => `${s.from}->${s.to}`)).toEqual([
      'start->app0',
      'app0->app1',
      'app1->act',
      'act->content',
      'content->fragment',
      'fragment->ready',
    ]);
    expect(result[0].outliers).toHaveLength(1);
    expect(result[0].outliers[0].worstPhase).toBe('fragment');
    expect(result[0].outliers[0].worstMs).toBe(260);
    expect(result[1].steps.map((s) => `${s.from}->${s.to}`)).toEqual([
      'start->app0',
      'app0->app1',
      'app1->act',
      'act->composed',
      'composed->ready',
    ]);
    const text = formatPhaseReport(result);
    expect(text).toContain('## MainActivity:');
    expect(text).toContain('## ComposeShopActivity:');
  });

  it('rejects blank or negative --outlier-ms with exit 3', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const runsFile = path.join(SPIKE_DIR, 'runs-api36.jsonl');
      expect(runPhasesCli([runsFile, '--outlier-ms', ''])).toBe(EXIT_CODES.ERROR);
      expect(runPhasesCli([runsFile, '--outlier-ms', '-10'])).toBe(EXIT_CODES.ERROR);
      expect(runPhasesCli([runsFile, '--outlier-ms', 'abc'])).toBe(EXIT_CODES.ERROR);
    } finally {
      errSpy.mockRestore();
    }
  });
});
