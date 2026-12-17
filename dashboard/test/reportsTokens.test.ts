import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REPORTS_CONTRAST_PAIRS,
  REPORTS_DARK_TOKENS,
  REPORTS_LIGHT_TOKENS,
  contrastRatio,
  type ReportsTokenName,
} from '../src/reports/styles/tokenDefinitions.ts';

function parseCssCustomProperties(blockBody: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of blockBody.matchAll(/--r-([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const key = match[1];
    const value = match[2];
    if (key && value) result[key] = value.trim().toLowerCase();
  }
  return result;
}

function resolveTokensCssPath(): string {
  const fromRoot = path.resolve(process.cwd(), 'dashboard/src/reports/styles/tokens.css');
  if (existsSync(fromRoot)) return fromRoot;
  return path.resolve(process.cwd(), 'src/reports/styles/tokens.css');
}

function extractCssBlocks() {
  const css = readFileSync(resolveTokensCssPath(), 'utf8');
  const lightRootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  const darkMediaMatch =
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme='light'\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/.exec(
      css,
    );
  const lightAttrMatch = /:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/.exec(css);
  const darkAttrMatch = /:root\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/.exec(css);
  if (!lightRootMatch?.[1] || !darkMediaMatch?.[1] || !lightAttrMatch?.[1] || !darkAttrMatch?.[1]) {
    throw new Error('Could not locate expected theme blocks in dashboard/src/reports/styles/tokens.css');
  }
  return {
    lightRoot: parseCssCustomProperties(lightRootMatch[1]),
    darkMedia: parseCssCustomProperties(darkMediaMatch[1]),
    lightAttr: parseCssCustomProperties(lightAttrMatch[1]),
    darkAttr: parseCssCustomProperties(darkAttrMatch[1]),
  };
}

describe('Reports tokens and WCAG AA contrast', () => {
  it('keeps tokens.css light and dark blocks synchronized with tokenDefinitions.ts', () => {
    const blocks = extractCssBlocks();
    const lightKeys = Object.keys(REPORTS_LIGHT_TOKENS) as ReportsTokenName[];
    const darkKeys = Object.keys(REPORTS_DARK_TOKENS) as ReportsTokenName[];
    expect(darkKeys).toEqual(lightKeys);

    for (const key of lightKeys) {
      expect(blocks.lightRoot[key], `lightRoot --r-${key}`).toBe(REPORTS_LIGHT_TOKENS[key].toLowerCase());
      expect(blocks.lightAttr[key], `lightAttr --r-${key}`).toBe(REPORTS_LIGHT_TOKENS[key].toLowerCase());
      expect(blocks.darkMedia[key], `darkMedia --r-${key}`).toBe(REPORTS_DARK_TOKENS[key].toLowerCase());
      expect(blocks.darkAttr[key], `darkAttr --r-${key}`).toBe(REPORTS_DARK_TOKENS[key].toLowerCase());
    }
  });

  it('passes WCAG AA contrast ratios for every foreground/background pair in both light and dark themes', () => {
    const failures: string[] = [];

    for (const [fg, bg, minRatio, label] of REPORTS_CONTRAST_PAIRS) {
      const lightRatio = contrastRatio(REPORTS_LIGHT_TOKENS[fg], REPORTS_LIGHT_TOKENS[bg]);
      if (lightRatio < minRatio) {
        failures.push(
          `LIGHT ${label} (${fg} ${REPORTS_LIGHT_TOKENS[fg]} on ${bg} ${REPORTS_LIGHT_TOKENS[bg]}): ${lightRatio.toFixed(2)} < ${minRatio}`,
        );
      }
      const darkRatio = contrastRatio(REPORTS_DARK_TOKENS[fg], REPORTS_DARK_TOKENS[bg]);
      if (darkRatio < minRatio) {
        failures.push(
          `DARK ${label} (${fg} ${REPORTS_DARK_TOKENS[fg]} on ${bg} ${REPORTS_DARK_TOKENS[bg]}): ${darkRatio.toFixed(2)} < ${minRatio}`,
        );
      }
    }

    expect(failures).toEqual([]);
  });

  it('keeps test-only Tailwind utilities out of production reports source CSS scanning', () => {
    // Canary utility (`w-[1337px]`): `tailwind.css` uses `@import 'tailwindcss' source(none)` + `@source '../'`,
    // so test files like this one must never inject utilities into built production CSS (verified in reportsCsp.spec.ts).
    const testOnlyUtilityCanary = 'w-[1337px]';
    const cssPath = path.resolve(path.dirname(resolveTokensCssPath()), 'tailwind.css');
    const tailwindCss = readFileSync(cssPath, 'utf8');
    expect(tailwindCss).toContain('source(none)');
    expect(tailwindCss).not.toContain('overflow-x: clip');
    expect(testOnlyUtilityCanary).toBe('w-[1337px]');
  });
});
