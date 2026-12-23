import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REPORTS_PALETTE_CONTRAST_RULES,
  REPORTS_PALETTE_DARK,
  REPORTS_PALETTE_DISTINCT_PAIRS,
  REPORTS_PALETTE_LIGHT,
  contrastRatio,
  oklabDistance,
  type PaletteTokenName,
} from '../src/styles/paletteTokens.ts';

function parseColorTokens(blockBody: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of blockBody.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    const key = match[1];
    const value = match[2];
    if (key && value) result[key] = value.toLowerCase();
  }
  return result;
}

function resolvePaletteCssPath(): string {
  const fromRoot = path.resolve(process.cwd(), 'dashboard/src/styles/palette.css');
  if (existsSync(fromRoot)) return fromRoot;
  return path.resolve(process.cwd(), 'src/styles/palette.css');
}

function extractPaletteBlocks() {
  const css = readFileSync(resolvePaletteCssPath(), 'utf8');
  const lightRootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  const darkMediaMatch =
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme='light'\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/.exec(
      css,
    );
  const lightAttrMatch = /:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/.exec(css);
  const darkAttrMatch = /:root\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/.exec(css);

  if (!lightRootMatch?.[1] || !darkMediaMatch?.[1] || !lightAttrMatch?.[1] || !darkAttrMatch?.[1]) {
    throw new Error('Could not locate expected theme blocks in dashboard/src/styles/palette.css');
  }

  return {
    lightRoot: parseColorTokens(lightRootMatch[1]),
    darkMedia: parseColorTokens(darkMediaMatch[1]),
    lightAttr: parseColorTokens(lightAttrMatch[1]),
    darkAttr: parseColorTokens(darkAttrMatch[1]),
  };
}

describe('Reports redesigned palette tokens, WCAG AA contrast, and CVD separation', () => {
  it('keeps palette.css light and dark blocks synchronized with paletteTokens.ts', () => {
    const blocks = extractPaletteBlocks();
    const lightKeys = Object.keys(REPORTS_PALETTE_LIGHT) as PaletteTokenName[];
    const darkKeys = Object.keys(REPORTS_PALETTE_DARK) as PaletteTokenName[];
    expect(darkKeys).toEqual(lightKeys);

    for (const key of lightKeys) {
      expect(blocks.lightRoot[key], `lightRoot --${key}`).toBe(REPORTS_PALETTE_LIGHT[key].toLowerCase());
      expect(blocks.lightAttr[key], `lightAttr --${key}`).toBe(REPORTS_PALETTE_LIGHT[key].toLowerCase());
      expect(blocks.darkMedia[key], `darkMedia --${key}`).toBe(REPORTS_PALETTE_DARK[key].toLowerCase());
      expect(blocks.darkAttr[key], `darkAttr --${key}`).toBe(REPORTS_PALETTE_DARK[key].toLowerCase());
    }
  });

  it('passes WCAG AA contrast ratios for every token pair in both light and dark themes', () => {
    const failures: string[] = [];

    for (const [themeName, tokens] of [
      ['light', REPORTS_PALETTE_LIGHT],
      ['dark', REPORTS_PALETTE_DARK],
    ] as const) {
      for (const [fg, surfaces, minRatio] of REPORTS_PALETTE_CONTRAST_RULES) {
        for (const bg of surfaces) {
          const ratio = contrastRatio(tokens[fg], tokens[bg]);
          if (ratio < minRatio) {
            failures.push(
              `${themeName}: ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) is ${ratio.toFixed(2)}:1 < ${minRatio}:1`,
            );
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it('covers selected Compose tags, redirects and navigation on accent wash', () => {
    for (const token of ['db', 'data-1', 'accent']) {
      expect(
        REPORTS_PALETTE_CONTRAST_RULES.some(
          ([ink, surfaces, ratio]) => ink === token && surfaces.includes('accent-wash') && ratio >= 4.5,
        ),
      ).toBe(true);
    }
  });

  it('maintains OKLab separation across status, accent, and series pairs for normal and CVD vision', () => {
    const failures: string[] = [];
    const NORMAL_MIN = 10;
    const CVD_MIN = 6;

    for (const [themeName, tokens] of [
      ['light', REPORTS_PALETTE_LIGHT],
      ['dark', REPORTS_PALETTE_DARK],
    ] as const) {
      for (const [a, b] of REPORTS_PALETTE_DISTINCT_PAIRS) {
        const normal = oklabDistance(tokens[a], tokens[b], 'normal');
        const protan = oklabDistance(tokens[a], tokens[b], 'protan');
        const deutan = oklabDistance(tokens[a], tokens[b], 'deutan');
        if (normal < NORMAL_MIN) {
          failures.push(`${themeName}: ${a}/${b} normal distance ${normal.toFixed(1)} < ${NORMAL_MIN}`);
        }
        const tritan = oklabDistance(tokens[a], tokens[b], 'tritan');
        if (Math.min(protan, deutan, tritan) < CVD_MIN) {
          failures.push(
            `${themeName}: ${a}/${b} CVD distance min(${protan.toFixed(1)}, ${deutan.toFixed(1)},${tritan.toFixed(1)}) < ${CVD_MIN}`,
          );
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it('keeps test-only Tailwind utilities out of production reports source CSS scanning', () => {
    // Canary utility (`w-[1337px]`): `tailwind.css` uses `@import 'tailwindcss' source(none)` + `@source '../'`,
    // so test files like this one must never inject utilities into built production CSS (verified in reportsCsp.spec.ts).
    const testOnlyUtilityCanary = 'w-[1337px]';
    const cssPath = path.resolve(path.dirname(resolvePaletteCssPath()), '../reports/styles/tailwind.css');
    const tailwindCss = readFileSync(cssPath, 'utf8');
    expect(tailwindCss).toContain('source(none)');
    expect(tailwindCss).not.toContain('overflow-x: clip');
    expect(testOnlyUtilityCanary).toBe('w-[1337px]');
  });
});
