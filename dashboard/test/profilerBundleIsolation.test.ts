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
import { assertProfilerChunksClean, findForbiddenProfilerModules } from '../scripts/profilerBundleGuard.mjs';

const dashboardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reportsSrcDir = path.join(dashboardDir, 'src', 'reports');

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
      const soloResult = await build({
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
      if (!Array.isArray(soloResult) && !('output' in soloResult)) {
        throw new Error('Expected Vite build to produce bundle output');
      }
      expect(findForbiddenProfilerModules(soloResult, reportsSrcDir)).toEqual([]);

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
      expect(jsText).not.toContain('ConsoleShell');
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

  it('flags forbidden Reports and UI-kit module IDs in entry or lazy Profiler chunks', () => {
    const cleanOutput = {
      output: [
        {
          type: 'chunk',
          fileName: 'assets/index-clean.js',
          moduleIds: [
            '\0rolldown/runtime.js',
            '/repo/dashboard/src/main.tsx',
            '/repo/node_modules/@fontsource/ibm-plex-sans/latin-400.css',
          ],
          modules: {
            '/repo/dashboard/src/App.tsx': {},
          },
        },
        {
          type: 'chunk',
          fileName: 'assets/leaflet-src-clean.js',
          moduleIds: ['/repo/node_modules/leaflet/dist/leaflet-src.js'],
          modules: {},
        },
      ],
    };
    expect(findForbiddenProfilerModules(cleanOutput, reportsSrcDir)).toEqual([]);
    expect(() => assertProfilerChunksClean(cleanOutput, reportsSrcDir)).not.toThrow();

    const dirtyOutput = {
      output: [
        {
          type: 'chunk',
          fileName: 'assets/index-dirty.js',
          moduleIds: [
            '/repo/dashboard/src/main.tsx',
            '/repo/dashboard/src/reports/ui/Panel.tsx',
            '/repo/dashboard/src/reports/styles/tokens.css?used',
            '/repo/node_modules/@base-ui/react/esm/select/index.js',
            'C:\\repo\\dashboard\\src\\reports\\ReportsApp.tsx',
          ],
          modules: {
            '/repo/node_modules/@tanstack/react-table/build/lib/index.mjs': {},
          },
        },
        {
          type: 'chunk',
          fileName: 'assets/lazy-dirty.js',
          moduleIds: ['C:\\repo\\node_modules\\lucide-react\\dist\\esm\\icons\\moon.js'],
          modules: {},
        },
      ],
    };

    const violations = findForbiddenProfilerModules(dirtyOutput, reportsSrcDir);
    expect(violations).toEqual([
      {
        chunk: 'assets/index-dirty.js',
        rule: 'dashboard/src/reports/',
        moduleId: '/repo/dashboard/src/reports/ui/Panel.tsx',
      },
      {
        chunk: 'assets/index-dirty.js',
        rule: 'dashboard/src/reports/',
        moduleId: '/repo/dashboard/src/reports/styles/tokens.css',
      },
      {
        chunk: 'assets/index-dirty.js',
        rule: '@base-ui/*',
        moduleId: '/repo/node_modules/@base-ui/react/esm/select/index.js',
      },
      {
        chunk: 'assets/index-dirty.js',
        rule: 'dashboard/src/reports/',
        moduleId: 'C:/repo/dashboard/src/reports/ReportsApp.tsx',
      },
      {
        chunk: 'assets/index-dirty.js',
        rule: '@tanstack/*',
        moduleId: '/repo/node_modules/@tanstack/react-table/build/lib/index.mjs',
      },
      {
        chunk: 'assets/lazy-dirty.js',
        rule: 'lucide-react',
        moduleId: 'C:/repo/node_modules/lucide-react/dist/esm/icons/moon.js',
      },
    ]);

    expect(() => assertProfilerChunksClean(dirtyOutput, reportsSrcDir)).toThrow(
      /Profiler build included 6 forbidden module\(s\):/,
    );
  });

  it.each([
    {
      label: 'createColumnHelper re-export inside @tanstack/table-core',
      moduleId: '/repo/node_modules/@tanstack/table-core/build/lib/columnHelper.mjs',
      expectedRule: '@tanstack/*',
    },
    {
      label: 'direct @tanstack/table-core import',
      moduleId: '/repo/node_modules/@tanstack/table-core/build/lib/index.mjs',
      expectedRule: '@tanstack/*',
    },
    {
      label: '@floating-ui/react-dom',
      moduleId: '/repo/node_modules/@floating-ui/react-dom/dist/floating-ui.react-dom.mjs',
      expectedRule: '@floating-ui/*',
    },
    {
      label: '@base-ui/utils',
      moduleId: '/repo/node_modules/@base-ui/utils/esm/useIsoLayoutEffect.js',
      expectedRule: '@base-ui/*',
    },
    {
      label: 'class-variance-authority',
      moduleId: '/repo/node_modules/class-variance-authority/dist/index.mjs',
      expectedRule: 'class-variance-authority',
    },
    {
      label: 'clsx',
      moduleId: '/repo/node_modules/clsx/dist/clsx.mjs',
      expectedRule: 'clsx',
    },
    {
      label: 'tailwind-merge',
      moduleId: '/repo/node_modules/tailwind-merge/dist/bundle-mjs.mjs',
      expectedRule: 'tailwind-merge',
    },
    {
      label: 'tailwindcss',
      moduleId: '/repo/node_modules/tailwindcss/index.css',
      expectedRule: 'tailwindcss',
    },
    {
      label: 'tw-animate-css',
      moduleId: '/repo/node_modules/tw-animate-css/dist/tw-animate.css',
      expectedRule: 'tw-animate-css',
    },
  ])('catches transitive and scoped Reports dependency leaks: $label', ({ moduleId, expectedRule }) => {
    const leakOutput = {
      output: [
        {
          type: 'chunk',
          fileName: 'assets/index-leak.js',
          moduleIds: ['/repo/dashboard/src/main.tsx', moduleId],
          modules: {},
        },
      ],
    };

    expect(findForbiddenProfilerModules(leakOutput, reportsSrcDir)).toEqual([
      {
        chunk: 'assets/index-leak.js',
        rule: expectedRule,
        moduleId,
      },
    ]);
    expect(() => assertProfilerChunksClean(leakOutput, reportsSrcDir)).toThrow(
      /Profiler build included 1 forbidden module\(s\):/,
    );
  });
});
