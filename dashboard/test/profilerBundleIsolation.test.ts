// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const dashboardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readAttr(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]+)"`, 'i').exec(tag);
  return match ? match[1]! : null;
}

function readBuiltHtml(dir: string, filename: string) {
  const html = readFileSync(path.join(dir, filename), 'utf8');
  const scripts: string[] = [];
  const stylesheets: string[] = [];
  const modulepreloads: string[] = [];

  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = readAttr(match[0], 'src');
    if (src) scripts.push(src);
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = readAttr(match[0], 'rel');
    const href = readAttr(match[0], 'href');
    if (!rel || !href) continue;
    if (rel === 'stylesheet') stylesheets.push(href);
    else if (rel === 'modulepreload') modulepreloads.push(href);
  }
  return { html, scripts, stylesheets, modulepreloads };
}

function readAsset(dir: string, href: string) {
  const buf = readFileSync(path.join(dir, href.replace(/^\/+/, '')));
  return {
    raw: buf,
    bytes: buf.length,
    gzipBytes: gzipSync(buf, { level: 9 }).length,
  };
}

describe('Profiler bundle isolation under two-pass dashboard build', () => {
  it('keeps Profiler entry index.html, JS, and CSS byte-identical to a solo Profiler build', async () => {
    const workRoot = mkdtempSync(path.join(tmpdir(), 'lionscope-bundle-check-'));
    const soloDir = path.join(workRoot, 'solo');
    const twoPassDir = path.join(workRoot, 'two-pass');

    try {
      await build({
        configFile: false,
        root: dashboardDir,
        plugins: [react()],
        logLevel: 'silent',
        build: {
          outDir: soloDir,
          emptyOutDir: true,
          assetsInlineLimit: 0,
        },
      });

      execFileSync(
        process.execPath,
        [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', twoPassDir],
        {
          cwd: dashboardDir,
          stdio: 'pipe',
        },
      );

      const soloIndex = readBuiltHtml(soloDir, 'index.html');
      const combinedIndex = readBuiltHtml(twoPassDir, 'index.html');

      expect(combinedIndex.html).toBe(soloIndex.html);
      expect(combinedIndex.scripts).toEqual(soloIndex.scripts);
      expect(combinedIndex.stylesheets).toEqual(soloIndex.stylesheets);
      expect(combinedIndex.modulepreloads).toEqual([]);
      expect(combinedIndex.scripts).toHaveLength(1);
      expect(combinedIndex.stylesheets).toHaveLength(1);

      const soloJs = readAsset(soloDir, soloIndex.scripts[0]!);
      const combinedJs = readAsset(twoPassDir, combinedIndex.scripts[0]!);
      expect(combinedJs.bytes).toBe(soloJs.bytes);
      expect(combinedJs.gzipBytes).toBe(soloJs.gzipBytes);

      const soloCss = readAsset(soloDir, soloIndex.stylesheets[0]!);
      const combinedCss = readAsset(twoPassDir, combinedIndex.stylesheets[0]!);
      expect(combinedCss.bytes).toBe(soloCss.bytes);
      expect(combinedCss.gzipBytes).toBe(soloCss.gzipBytes);

      const jsText = combinedJs.raw.toString('utf8');
      expect(jsText).not.toContain('ReportsShell');
      expect(jsText).not.toContain('r-shell');

      expect(existsSync(path.join(twoPassDir, 'reports.html'))).toBe(true);
      const reportsEntry = readBuiltHtml(twoPassDir, 'reports.html');
      expect(reportsEntry.scripts.length).toBeGreaterThanOrEqual(1);
      expect(reportsEntry.stylesheets.length).toBeGreaterThanOrEqual(1);
      expect(reportsEntry.scripts[0]).not.toBe(combinedIndex.scripts[0]);
      expect(reportsEntry.stylesheets[0]).not.toBe(combinedIndex.stylesheets[0]);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 45_000);
});
