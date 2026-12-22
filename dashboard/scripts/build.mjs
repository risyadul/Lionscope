import console from 'node:console';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { assertProfilerChunksClean } from './profilerBundleGuard.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(scriptDir, '..');
const configFile = path.join(dashboardDir, 'vite.config.ts');
const reportsSrcDir = path.join(dashboardDir, 'src', 'reports');

function parseOutDir(argv) {
  let outDir = path.join(dashboardDir, 'dist');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out-dir requires a path');
      outDir = path.resolve(dashboardDir, value);
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return outDir;
}

function readAttr(tag, name) {
  const match = new RegExp(`\\b${name}="([^"]+)"`, 'i').exec(tag);
  return match ? match[1] : null;
}

function inspectAsset(outDir, href) {
  const rel = href.replace(/^\/+/, '');
  const abs = path.join(outDir, rel);
  if (!existsSync(abs)) {
    throw new Error(`Built HTML references missing asset: ${href}`);
  }
  const buf = readFileSync(abs);
  return {
    href,
    bytes: buf.length,
    gzipBytes: gzipSync(buf, { level: 9 }).length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function inspectHtmlEntry(outDir, htmlFilename) {
  const htmlPath = path.join(outDir, htmlFilename);
  if (!existsSync(htmlPath)) {
    throw new Error(`Expected built HTML entry at ${htmlPath}`);
  }
  const html = readFileSync(htmlPath, 'utf8');
  const scripts = [];
  const stylesheets = [];
  const modulepreloads = [];

  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = readAttr(match[0], 'src');
    if (src) scripts.push(inspectAsset(outDir, src));
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = readAttr(match[0], 'rel');
    const href = readAttr(match[0], 'href');
    if (!rel || !href) continue;
    if (rel === 'stylesheet') stylesheets.push(inspectAsset(outDir, href));
    else if (rel === 'modulepreload') modulepreloads.push(inspectAsset(outDir, href));
  }

  return { html, scripts, stylesheets, modulepreloads };
}

function assertIdenticalAssets(label, before, after) {
  if (before.length !== after.length) {
    throw new Error(
      `Profiler ${label} count changed after Reports build: ${before.length} -> ${after.length}`,
    );
  }
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    const b = after[i];
    if (a.href !== b.href || a.bytes !== b.bytes || a.gzipBytes !== b.gzipBytes || a.sha256 !== b.sha256) {
      throw new Error(
        `Profiler ${label} asset changed after Reports build: ${a.href} (${a.bytes} B) -> ${b.href} (${b.bytes} B)`,
      );
    }
  }
}

async function main() {
  const outDir = parseOutDir(process.argv.slice(2));

  const previousPass = process.env.LIONSCOPE_BUILD_PASS;
  let profilerBefore;
  try {
    // Pass 1: build the Live Profiler entry alone so Rolldown never splits chunks with Reports.
    process.env.LIONSCOPE_BUILD_PASS = 'profiler';
    const pass1Result = await build({
      configFile,
      root: dashboardDir,
      build: {
        outDir,
        emptyOutDir: true,
      },
    });
    assertProfilerChunksClean(pass1Result, reportsSrcDir);
    profilerBefore = inspectHtmlEntry(outDir, 'index.html');

    // Pass 2: build the standalone /reports entry into the same dist directory without altering Profiler assets.
    process.env.LIONSCOPE_BUILD_PASS = 'reports';
    await build({
      configFile,
      root: dashboardDir,
      build: {
        outDir,
        emptyOutDir: false,
        rolldownOptions: {
          input: {
            reports: path.join(dashboardDir, 'reports.html'),
          },
        },
      },
    });
  } finally {
    if (previousPass === undefined) delete process.env.LIONSCOPE_BUILD_PASS;
    else process.env.LIONSCOPE_BUILD_PASS = previousPass;
  }
  const profilerAfter = inspectHtmlEntry(outDir, 'index.html');
  const reportsAfter = inspectHtmlEntry(outDir, 'reports.html');

  if (profilerAfter.html !== profilerBefore.html) {
    throw new Error('Profiler dist/index.html was modified during the second-pass Reports build');
  }
  assertIdenticalAssets('script', profilerBefore.scripts, profilerAfter.scripts);
  assertIdenticalAssets('stylesheet', profilerBefore.stylesheets, profilerAfter.stylesheets);
  assertIdenticalAssets('modulepreload', profilerBefore.modulepreloads, profilerAfter.modulepreloads);

  if (profilerAfter.scripts.length !== 1 || profilerAfter.stylesheets.length !== 1) {
    throw new Error(
      `Expected Profiler index.html to reference 1 script and 1 stylesheet, got ${profilerAfter.scripts.length} scripts and ${profilerAfter.stylesheets.length} stylesheets`,
    );
  }
  if (profilerAfter.modulepreloads.length !== 0) {
    throw new Error(
      `Expected Profiler index.html to have 0 modulepreload chunks, got ${profilerAfter.modulepreloads.length}`,
    );
  }

  if (reportsAfter.scripts.length === 0 || reportsAfter.stylesheets.length === 0) {
    throw new Error('Expected Reports dist/reports.html to reference JS and CSS bundles');
  }
  const profilerHrefs = new Set([
    ...profilerAfter.scripts.map((s) => s.href),
    ...profilerAfter.stylesheets.map((s) => s.href),
  ]);
  for (const asset of [
    ...reportsAfter.scripts,
    ...reportsAfter.stylesheets,
    ...reportsAfter.modulepreloads,
  ]) {
    if (profilerHrefs.has(asset.href)) {
      throw new Error(`Reports entry shares unexpected asset with Profiler: ${asset.href}`);
    }
  }

  const mainJs = profilerAfter.scripts[0];
  const mainCss = profilerAfter.stylesheets[0];
  const reportsJs = reportsAfter.scripts[0];
  const reportsCss = reportsAfter.stylesheets[0];
  console.info(
    `Two-pass build verified: Profiler ${mainJs.href} (${mainJs.bytes} B raw, ${mainJs.gzipBytes} B gz) + ${mainCss.href} (${mainCss.bytes} B raw); Reports ${reportsJs.href} (${reportsJs.bytes} B raw, ${reportsJs.gzipBytes} B gz) + ${reportsCss.href} (${reportsCss.bytes} B raw).`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
