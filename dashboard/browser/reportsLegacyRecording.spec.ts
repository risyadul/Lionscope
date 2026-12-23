/**
 * Integrated UI + pre-redesign (`cd89480`) recording verification for the Reports Console stack.
 *
 * Covers issue #176 acceptance:
 *  - Opening the committed pre-redesign recording fixture (`reports-detail-slots-7f437d9` / `cd89480` format)
 *    across Overview, Screens + Show details (Waterfall + Time per function), Sessions, and Compare.
 *  - Export + Import creating `<id>.import.json` while leaving original files untouched and ensuring neither
 *    Overview's comparison link nor Compare's default Before picks an imported copy.
 *  - Compare screen link navigation through `ReportsShell` (+ `Back`), and picking a Before session on a
 *    deleted-After Compare link falling cleanly into `pick_after` instead of older/imported/unfair sessions.
 *  - Full integrated sweep at 320 / 390 / 768 / 1024 / 1440 px in light and dark themes across all pages:
 *    production CSP (`style-src 'self'`, 0 violations, 0 `<style>` tags), zero horizontal overflow, WCAG AA
 *    text/control contrast, and keyboard `Tab` focus visibility.
 */
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import { RECORDED_SESSION_SCHEMA_VERSION, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY } from '../../server/src/http/securityHeaders.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CHECKOUT_KEY,
  buildAfterSession,
  buildBeforeSession,
} from '../test/reportsCompareFixtures.ts';
import { ORDERS_KEY, buildDetailsSession } from '../test/reportsDetailsFixtures.ts';
import {
  assertNoHorizontalOverflow,
  buildDashboardDist,
  cleanupTempDirs,
  makeTempDir,
  startReportsServer,
  trackPageProblems,
  url,
} from './reportsSessionsServer.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const legacyFixtureId = 'ses_mj44k740_98a9d36e';
const legacyBaselineId = 'ses_mj44k100_00000001';
const VIEWPORTS = [
  { width: 320, height: 740 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 900 },
  { width: 1440, height: 900 },
] as const;

let distDir = '';

test.beforeAll(() => {
  distDir = buildDashboardDist();
});

test.afterAll(() => {
  cleanupTempDirs();
});

function readCommittedLegacyFixture(): { name: string; content: Buffer }[] {
  const jsonlPath = path.join(repoRoot, 'server/test/fixtures/reports-detail-slots-7f437d9.jsonl');
  const metaPath = path.join(repoRoot, 'server/test/fixtures/reports-detail-slots-7f437d9.meta.json');
  return [
    { name: `${legacyFixtureId}.jsonl`, content: readFileSync(jsonlPath) },
    { name: `${legacyFixtureId}.meta.json`, content: readFileSync(metaPath) },
  ];
}

/** Strict pre-redesign (cd89480) 12-key comparable baseline for `reports-detail-slots-7f437d9`. */
function buildLegacyShopBaseline(): RecordedSessionV1 {
  const screen0 = 'activity:com.example.shop.Screen0Activity:Screen0';
  const screen1 = 'activity:com.example.shop.Screen1Activity:Screen1';
  const startedAt = 1_765_610_000_000;
  return {
    header: {
      type: 'header',
      id: legacyBaselineId,
      schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
      startedAt,
      endedAt: startedAt + 24_000,
      status: 'complete',
      title: 'com.example.shop baseline',
      kept: false,
      app: {
        packageName: 'com.example.shop',
        versionName: '2.3.0',
        versionCode: 20300,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
      device: {
        model: 'Pixel_9a',
        apiLevel: 35,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
      network: { type: 'wifi', mocksActive: false },
      privacy: { storageRead: true, networkBodies: true },
    },
    startups: [],
    visits: [
      {
        type: 'visit',
        visitId: 1,
        screenKey: screen0,
        label: 'Screen0',
        enterMs: 0,
        exitMs: 1_900,
        timeToReadyMs: 1_250,
        timeToReadyConfidence: 'approximate',
        durationMs: 1_900,
        ongoing: false,
        frames: { total: 45, late: 1, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: { other: { waitingMs: 2.0, parallelMs: 0, confidence: 'measured' } },
      },
      {
        type: 'visit',
        visitId: 2,
        screenKey: screen1,
        label: 'Screen1',
        enterMs: 4_000,
        exitMs: 5_400,
        timeToReadyMs: 920,
        timeToReadyConfidence: 'approximate',
        durationMs: 1_400,
        ongoing: false,
        frames: { total: 38, late: 0, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: { other: { waitingMs: 1.5, parallelMs: 0, confidence: 'measured' } },
      },
    ],
    buckets: [],
    crashes: [],
    anrs: [],
    truncations: [],
    details: [
      {
        type: 'detail',
        visitId: 1,
        screenKey: screen0,
        slot: 'slowest',
        labels: ['screen0_baseline_step', 'Screen.bind'],
        libraries: ['app'],
        spans: [
          {
            id: 1,
            parent: null,
            kind: 'custom',
            nameIdx: 0,
            libIdx: 0,
            thread: 'main',
            startOffsetMs: 120,
            durationMs: 1.2,
            selfMs: 1.2,
            attribution: 'causal',
            confidence: 'measured',
          },
        ],
        spansTruncated: false,
        methodStats: {
          truncated: false,
          calls: 20,
          rows: [{ libIdx: 0, methodIdx: 1, count: 2, totalMs: 28, maxMs: 16 }],
        },
      },
    ],
  };
}

/** Checks WCAG AA contrast with proper alpha compositing across ancestor elements. */
async function assertIntegratedContrast(page: Page, contextLabel: string) {
  const failures = await page.evaluate((label) => {
    const parseColor = (raw: string) => {
      const m = /rgba?\(([^)]+)\)/.exec(raw);
      if (!m) return { r: 0, g: 0, b: 0, a: 0 };
      const parts = m[1]!
        .split(/[\s,/]+/)
        .filter((p) => p.length > 0)
        .map((p) => Number.parseFloat(p));
      return { r: parts[0] ?? 0, g: parts[1] ?? 0, b: parts[2] ?? 0, a: parts[3] ?? 1 };
    };
    const compositeOver = (
      top: { r: number; g: number; b: number; a: number },
      bottom: { r: number; g: number; b: number; a: number },
    ) => {
      const a = top.a + bottom.a * (1 - top.a);
      if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
      return {
        r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
        g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
        b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
        a,
      };
    };
    const luminance = (c: { r: number; g: number; b: number }) => {
      const ch = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
    };
    const bgFor = (el: Element) => {
      const chain: { r: number; g: number; b: number; a: number }[] = [];
      let cur: Element | null = el;
      while (cur) {
        const c = parseColor(getComputedStyle(cur).backgroundColor);
        if (c.a > 0) chain.push(c);
        if (c.a >= 0.999) break;
        cur = cur.parentElement;
      }
      const bodyBg = parseColor(getComputedStyle(document.body).backgroundColor);
      let acc = bodyBg.a >= 0.999 ? bodyBg : { r: 255, g: 255, b: 255, a: 1 };
      for (let i = chain.length - 1; i >= 0; i--) {
        acc = compositeOver(chain[i]!, acc);
      }
      return acc;
    };

    const issues: string[] = [];
    const candidates = document.querySelectorAll(
      'summary, .status-pill, .metrics strong, header button, header [role="combobox"], aside nav a, aside nav button, #reports-main h1, #reports-main h2, #reports-main h3, #reports-main a, #reports-main button:not(:disabled), #reports-main [role="combobox"], #reports-main [role="switch"]',
    );
    for (const el of candidates) {
      if (el.closest('.sr-only')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const text = (el.textContent ?? '').trim();
      if (!text) continue;

      const fgRaw = parseColor(style.color);
      const bg = bgFor(el);
      const fg = fgRaw.a < 0.999 ? compositeOver(fgRaw, bg) : fgRaw;
      const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (hi! + 0.05) / (lo! + 0.05);
      const required = 4.5;
      if (ratio < required) {
        issues.push(`${label} ${el.tagName} "${text.slice(0, 40)}" ratio=${ratio.toFixed(2)} < ${required}`);
      }
    }
    return issues;
  }, contextLabel);
  expect(failures).toEqual([]);
}

interface FocusPaintSnapshot {
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  boxShadow: string;
}

function parseColorAlpha(raw: string): number {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'transparent' || clean === 'none') return 0;
  const slashMatch = /\/\s*([0-9.]+%?)\s*\)$/.exec(clean);
  if (slashMatch) {
    const val = slashMatch[1]!;
    return val.endsWith('%') ? Number.parseFloat(val) / 100 : Number.parseFloat(val);
  }
  const rgbaMatch = /^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+%?)\s*\)$/.exec(clean);
  if (rgbaMatch) {
    const val = rgbaMatch[1]!;
    return val.endsWith('%') ? Number.parseFloat(val) / 100 : Number.parseFloat(val);
  }
  return 1;
}

function splitShadowLayers(boxShadow: string): string[] {
  const trimmed = boxShadow.trim();
  if (!trimmed || trimmed === 'none') return [];
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      layers.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  layers.push(trimmed.slice(start).trim());
  return layers.filter((layer) => layer.length > 0);
}

function extractVisibleShadows(boxShadow: string): string[] {
  const visible: string[] = [];
  for (const layer of splitShadowLayers(boxShadow)) {
    const colorMatch =
      /(?:rgba?|oklab|oklch|lab|lch|hsla?|color)\([^)]*\)|#[0-9a-fA-F]{3,8}|\btransparent\b/i.exec(layer);
    const alpha = colorMatch ? parseColorAlpha(colorMatch[0]) : 1;
    if (alpha <= 0.01) continue;
    const lengthsText = colorMatch
      ? `${layer.slice(0, colorMatch.index)} ${layer.slice(colorMatch.index + colorMatch[0].length)}`
      : layer;
    const pxValues = Array.from(lengthsText.matchAll(/-?[0-9.]+px/g)).map((m) => Number.parseFloat(m[0]));
    const blur = pxValues[2] ?? 0;
    const spread = pxValues[3] ?? 0;
    const offset = Math.max(Math.abs(pxValues[0] ?? 0), Math.abs(pxValues[1] ?? 0));
    if (spread > 0 || blur > 0 || offset > 0) {
      visible.push(layer);
    }
  }
  return visible;
}

function visibleOutlineKey(snapshot: FocusPaintSnapshot): string | null {
  const width = Number.parseFloat(snapshot.outlineWidth || '0');
  if (snapshot.outlineStyle === 'none' || width < 1 || parseColorAlpha(snapshot.outlineColor) <= 0.01) {
    return null;
  }
  return `${snapshot.outlineStyle}|${width}|${snapshot.outlineColor}`;
}

function hasVisibleFocusChange(focused: FocusPaintSnapshot, unfocused: FocusPaintSnapshot): boolean {
  const fOutline = visibleOutlineKey(focused);
  const uOutline = visibleOutlineKey(unfocused);
  if (fOutline !== null && fOutline !== uOutline) return true;

  const fShadows = extractVisibleShadows(focused.boxShadow);
  const uShadows = extractVisibleShadows(unfocused.boxShadow);
  return fShadows.length > 0 && fShadows.join(';') !== uShadows.join(';');
}

/** Tabs through interactive controls and verifies settled non-transparent focus rings against unfocused paint. */
async function assertReportCards(page: Page, view: string, width: number) {
  if (view === 'details') return;
  const cards = page.locator('#reports-main .report-panel, .metrics > section');
  const layout = await cards.evaluateAll((elements) =>
    elements.map((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        radius: style.borderRadius,
        border: style.borderTopWidth,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        position: style.position,
      };
    }),
  );
  expect(layout.length).toBeGreaterThanOrEqual(2);
  for (const card of layout) {
    expect(card.radius).toBe('12px');
    expect(card.border).toBe('1px');
  }
  const metrics = view === 'overview' ? 4 : view === 'compare' ? 3 : 0;
  await expect(page.locator('.metrics > section')).toHaveCount(metrics);
  if (metrics && width >= 1024) {
    for (let i = 1; i < metrics; i++) {
      expect(layout[i]!.top).toBe(layout[0]!.top);
      expect(layout[i]!.left - layout[i - 1]!.right).toBeCloseTo(12);
    }
  }
  const master = layout[metrics]!;
  const detail = layout[metrics + 1]!;
  const split = view === 'overview' ? width >= 1024 : view !== 'screens' && width >= 1280;
  if (split) {
    expect(detail.left - master.right).toBeCloseTo(12);
    if (view === 'sessions') expect(detail.position).toBe('sticky');
  } else {
    expect(detail.top - master.bottom).toBeGreaterThanOrEqual(12);
  }
}

async function assertKeyboardFocusPath(page: Page, pageLabel: string) {
  await page.locator('body').evaluate((body) => body.focus());
  let visitedControls = 0;
  for (let step = 0; step < 12; step++) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      for (const anim of el.getAnimations()) anim.finish();
      const fStyle = getComputedStyle(el);
      const focused = {
        outlineStyle: fStyle.outlineStyle,
        outlineWidth: fStyle.outlineWidth,
        outlineColor: fStyle.outlineColor,
        boxShadow: fStyle.boxShadow,
      };
      el.blur();
      for (const anim of el.getAnimations()) anim.finish();
      const uStyle = getComputedStyle(el);
      const unfocused = {
        outlineStyle: uStyle.outlineStyle,
        outlineWidth: uStyle.outlineWidth,
        outlineColor: uStyle.outlineColor,
        boxShadow: uStyle.boxShadow,
      };
      el.focus();
      for (const anim of el.getAnimations()) anim.finish();
      return {
        tag: el.tagName,
        label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
        focused,
        unfocused,
      };
    });
    if (!state) continue;
    visitedControls++;
    expect(
      hasVisibleFocusChange(state.focused, state.unfocused),
      `${pageLabel} focusable element ${state.tag} "${state.label}" missing visible focus ring diff (focused=${JSON.stringify(state.focused)}, unfocused=${JSON.stringify(state.unfocused)})`,
    ).toBe(true);
  }
  expect(visitedControls, `${pageLabel} expected keyboard Tab focus progression`).toBeGreaterThanOrEqual(4);
}

test('pre-redesign (cd89480) recording renders across all Reports views, import sidecar, Compare link, and missing-After recovery', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'End-to-end integration flow runs once under mouse-light');

  const rawFiles = readCommittedLegacyFixture();
  const baseline = buildLegacyShopBaseline();
  const server = await startReportsServer(distDir, [baseline, buildBeforeSession(), buildAfterSession()], {
    rawFiles,
  });
  const problems = await trackPageProblems(page);
  const downloadDir = makeTempDir('lionscope-legacy-download-');

  try {
    // 1. Overview renders the committed pre-redesign `7f437d9` / `cd89480` fixture (`com.example.shop`).
    const overviewResponse = await page.goto(url(server, `menu=overview&session=${legacyFixtureId}`));
    expect(overviewResponse!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
    await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
      'com.example.shop session',
    );
    await expect(page.locator('#slowest-heading')).toContainText('Screen0');
    const overviewCompareLink = page.locator('#reports-main a[href*="menu=compare"]');
    await expect(overviewCompareLink).toHaveAttribute('href', new RegExp(`before=${legacyBaselineId}`));
    await assertNoHorizontalOverflow(page);

    // 2. Screens + Show details renders both waterfall spans and Time per function from the pre-redesign fixture.
    await page.goto(url(server, `menu=screens&session=${legacyFixtureId}`));
    await expect(page.locator('#screen-heading')).toHaveText('Screen0');
    await page.getByRole('button', { name: /Show details/ }).click();
    await expect(page.getByRole('tree')).toBeVisible();
    await page.getByRole('treeitem', { name: /3 short steps/ }).click();
    await expect(page.getByRole('treeitem', { name: /screen0_visit1_bind_section_0/ })).toBeVisible();
    await page.getByRole('button', { name: /^Time per function/ }).click();
    await expect(page.getByRole('rowheader', { name: /Screen\.bind/ })).toBeVisible();

    // 3. Compare renders the pre-redesign pair cleanly.
    await page.goto(url(server, `menu=compare&before=${legacyBaselineId}&after=${legacyFixtureId}`));
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText(
      'com.example.shop baseline',
    );
    await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
      'com.example.shop session',
    );
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

    // 4. Export + Import `baseline` creates `<newId>.import.json` while leaving original files clean,
    //    and neither Overview nor Compare ever auto-picks the imported copy as default `before`.
    await page.goto(url(server, `menu=sessions&session=${legacyBaselineId}`));
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const download = await downloadPromise;
    const savedPath = path.join(downloadDir, download.suggestedFilename());
    await download.saveAs(savedPath);

    // Nudge startedAt between baseline and legacyFixtureId so only the import marker keeps it excluded.
    const exportedJson = JSON.parse(readFileSync(savedPath, 'utf8')) as RecordedSessionV1;
    exportedJson.header.startedAt = baseline.header.startedAt + 5_000;
    const mutatedImportPath = path.join(downloadDir, 'legacy-baseline-copy.json');
    const fs = await import('node:fs');
    fs.writeFileSync(mutatedImportPath, JSON.stringify(exportedJson));

    await page.getByTestId('session-import-input').setInputFiles(mutatedImportPath);
    await expect(
      page.getByRole('status').filter({ hasText: 'Imported “com.example.shop baseline”' }),
    ).toBeVisible();
    const importedId = new URL(page.url()).searchParams.get('session')!;
    expect(importedId).toMatch(/^ses_/);
    expect(importedId).not.toBe(legacyBaselineId);
    expect(existsSync(path.join(server.sessionsDir, `${importedId}.import.json`))).toBe(true);
    expect(existsSync(path.join(server.sessionsDir, `${legacyBaselineId}.import.json`))).toBe(false);
    expect(existsSync(path.join(server.sessionsDir, `${legacyFixtureId}.import.json`))).toBe(false);

    await page.goto(url(server, `menu=overview&session=${legacyFixtureId}`));
    await expect(page.locator('#reports-main a[href*="menu=compare"]')).toHaveAttribute(
      'href',
      new RegExp(`before=${legacyBaselineId}`),
    );
    await expect(page.locator('#reports-main a[href*="menu=compare"]')).not.toHaveAttribute(
      'href',
      new RegExp(`before=${importedId}`),
    );

    await page.goto(url(server, `menu=compare&after=${legacyFixtureId}`));
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText(
      'com.example.shop baseline',
    );
    expect(new URL(page.url()).searchParams.get('before')).toBeNull();

    // 5. Compare's screen link routes through ReportsShell into Screens and supports browser Back,
    //    and picking the newest comparable session as Before on a deleted-After link enters pick_after cleanly.
    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await page
      .getByRole('region', { name: 'Per-screen comparison' })
      .getByRole('button', { name: 'Checkout' })
      .click();
    await expect(page).toHaveURL(/menu=screens/);
    await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
    expect(new URL(page.url()).searchParams.get('screen')).toBe(CHECKOUT_KEY);
    await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/menu=compare/);
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

    await page.getByRole('button', { name: 'Open screen' }).first().click();
    await expect(page).toHaveURL(/menu=screens/);
    await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
    await page.goBack();
    await expect(page).toHaveURL(/menu=compare/);

    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=ses_deleted_after`));
    await expect(page.getByRole('heading', { level: 1, name: 'Session not found' })).toBeVisible();
    await page.getByRole('combobox', { name: 'Before session' }).click();
    await page.getByRole('option', { name: /Lantern route check again · 2\.4\.0/ }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Pick a session to compare with' }),
    ).toBeVisible();
    await expect(page.getByText(/No newer session was recorded the same way/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Session not found' })).toHaveCount(0);

    expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
    expect(problems).toEqual([]);
  } finally {
    await server.close();
  }
});

test('integrated stack passes 320/390/768/1024/1440 px dark & light sweeps with AA contrast, CSP, no scroll, and keyboard focus', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'Full integrated 5x2x5 matrix runs once under mouse-light');
  test.setTimeout(90_000);

  const server = await startReportsServer(distDir, [
    buildBeforeSession(),
    buildAfterSession(),
    buildDetailsSession(),
  ]);
  const problems = await trackPageProblems(page);

  // Reject transparent or unchanged shadows so missing focus rings cannot pass silently.
  expect(
    hasVisibleFocusChange(
      {
        outlineStyle: 'none',
        outlineWidth: '3px',
        outlineColor: 'rgb(117, 128, 140)',
        boxShadow:
          'rgba(0, 0, 0, 0) 0px 0px 0px 0px, rgba(0, 0, 0, 0) 0px 0px 0px 0px, oklab(0 0 0 / 0) 0px 0px 0px 0px',
      },
      {
        outlineStyle: 'none',
        outlineWidth: '3px',
        outlineColor: 'rgb(117, 128, 140)',
        boxShadow: 'none',
      },
    ),
  ).toBe(false);
  expect(
    hasVisibleFocusChange(
      {
        outlineStyle: 'none',
        outlineWidth: '2px',
        outlineColor: 'rgb(10, 89, 173)',
        boxShadow: 'oklab(0.470832 -0.0380439 -0.146276 / 0.5) 0px 0px 0px 3px',
      },
      {
        outlineStyle: 'none',
        outlineWidth: '2px',
        outlineColor: 'rgb(10, 89, 173)',
        boxShadow: 'oklab(0.470832 -0.0380439 -0.146276 / 0.5) 0px 0px 0px 3px',
      },
    ),
  ).toBe(false);
  expect(
    hasVisibleFocusChange(
      {
        outlineStyle: 'none',
        outlineWidth: '2px',
        outlineColor: 'rgb(117, 128, 140)',
        boxShadow:
          'rgba(0, 0, 0, 0) 0px 0px 0px 0px, oklab(0.470832 -0.0380439 -0.146276 / 0.5) 0px 0px 0px 3px',
      },
      {
        outlineStyle: 'none',
        outlineWidth: '3px',
        outlineColor: 'rgb(117, 128, 140)',
        boxShadow: 'none',
      },
    ),
  ).toBe(true);

  const pages = [
    { name: 'overview', search: `menu=overview&session=${AFTER_ID}`, readyLocator: '#slowest-heading' },
    {
      name: 'screens',
      search: `menu=screens&session=ses_details_01&screen=${encodeURIComponent(ORDERS_KEY)}`,
      readyLocator: '#screen-heading',
    },
    {
      name: 'details',
      search: `menu=screens&session=ses_details_01&screen=${encodeURIComponent(ORDERS_KEY)}`,
      expandDetails: true,
      readyLocator: '#screen-heading',
    },
    { name: 'sessions', search: `menu=sessions&session=${AFTER_ID}`, readyRole: 'Recorded sessions' },
    {
      name: 'compare',
      search: `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`,
      readyRole: 'Per-screen comparison',
    },
  ] as const;

  try {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        for (const target of pages) {
          const response = await page.goto(url(server, target.search));
          expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
          await page.evaluate(() => document.fonts.ready);
          if ('readyRole' in target) {
            await expect(page.getByRole('region', { name: target.readyRole })).toBeVisible();
          } else {
            await expect(page.locator(target.readyLocator)).toBeVisible();
          }

          if ('expandDetails' in target && target.expandDetails) {
            await page.getByRole('button', { name: /Show details/ }).click();
            await expect(page.getByRole('tree')).toBeVisible();
          }
          if (target.name === 'sessions')
            await expect(page.getByRole('img', { name: /slow of/ })).toHaveCount(3);
          if (target.name === 'overview')
            await expect(page.locator('#reports-main a[href*="menu=compare"]')).toBeVisible();
          await assertReportCards(page, target.name, viewport.width);
          await page.mouse.move(0, 0);
          await page.evaluate(() => window.scrollTo(0, 0));
          await assertIntegratedContrast(page, `${target.name}-default-${scheme}-${viewport.width}`);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          ).toBeLessThanOrEqual(0);
          if (viewport.width === 390 || viewport.width === 1440) {
            // Full body innerText captured on 3256133 with the same three store records and selections.
            const baseline = {
              overview: [281, 321],
              screens: [268, 340],
              details: [369, 466],
              sessions: [128, 194],
              compare: [290, 371],
            };
            const transcript = await page.locator('body').innerText();
            const words = transcript.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
            const maximum = baseline[target.name][viewport.width === 390 ? 0 : 1]! * 0.4;
            expect(words, `${target.name}-${scheme}-${viewport.width}`).toBeLessThanOrEqual(maximum);
            const dir = process.env.LIONSCOPE_REPORTS_SHOTS_DIR;
            if (dir) {
              mkdirSync(dir, { recursive: true });
              const base = path.join(dir, `${target.name}-${viewport.width}-${scheme}`);
              writeFileSync(base + '.txt', transcript);
              await page.screenshot({ path: base + '.png', fullPage: true });
            }
          }
          if (target.name === 'details') {
            await page.getByRole('button', { name: /^Time per function/ }).click();
            await expect(page.getByRole('button', { name: 'ItemAdapter.bind' })).toBeVisible();
          }

          await assertNoHorizontalOverflow(page);
          await assertIntegratedContrast(page, `${target.name}-${scheme}-${viewport.width}`);
          expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);

          await assertKeyboardFocusPath(page, `${target.name}-${scheme}-${viewport.width}`);
        }
      }
    }
    expect(problems).toEqual([]);
  } finally {
    await server.close();
  }
});

test('390 px Overview chart clears y-axis and late-frames edge, and 320 px Compare table shows full Change column', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light',
    'Chart canvas and narrow Compare layout checks run once on mouse-light',
  );

  const rawFiles = readCommittedLegacyFixture();
  const server = await startReportsServer(distDir, [buildBeforeSession(), buildAfterSession()], { rawFiles });
  try {
    await page.addInitScript(() => {
      interface DrawnText {
        slot: string;
        text: string;
        left: number;
        right: number;
        top: number;
        bottom: number;
        canvasWidth: number;
      }
      interface DrawnReticle {
        slot: string;
        cx: number;
        cy: number;
        radius: number;
        left: number;
        right: number;
        top: number;
        bottom: number;
        canvasWidth: number;
      }
      interface PathState {
        minX: number;
        maxX: number;
        minY: number;
        maxY: number;
        hasArc: boolean;
        maxRadius: number;
        cx: number;
        cy: number;
      }
      const recorded: DrawnText[] = [];
      const reticles: DrawnReticle[] = [];
      const paths = new WeakMap<CanvasRenderingContext2D, PathState>();
      (window as unknown as { __drawnChartTexts?: DrawnText[] }).__drawnChartTexts = recorded;
      (window as unknown as { __drawnChartReticles?: DrawnReticle[] }).__drawnChartReticles = reticles;

      const emptyPath = (): PathState => ({
        minX: Infinity,
        maxX: -Infinity,
        minY: Infinity,
        maxY: -Infinity,
        hasArc: false,
        maxRadius: 0,
        cx: 0,
        cy: 0,
      });
      const includePoint = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        const state = paths.get(ctx);
        if (!state) return;
        state.minX = Math.min(state.minX, x);
        state.maxX = Math.max(state.maxX, x);
        state.minY = Math.min(state.minY, y);
        state.maxY = Math.max(state.maxY, y);
      };

      const origBeginPath = CanvasRenderingContext2D.prototype.beginPath;
      CanvasRenderingContext2D.prototype.beginPath = function () {
        paths.set(this, emptyPath());
        return origBeginPath.call(this);
      };
      const origMoveTo = CanvasRenderingContext2D.prototype.moveTo;
      CanvasRenderingContext2D.prototype.moveTo = function (x: number, y: number) {
        includePoint(this, x, y);
        return origMoveTo.call(this, x, y);
      };
      const origLineTo = CanvasRenderingContext2D.prototype.lineTo;
      CanvasRenderingContext2D.prototype.lineTo = function (x: number, y: number) {
        includePoint(this, x, y);
        return origLineTo.call(this, x, y);
      };
      const origArc = CanvasRenderingContext2D.prototype.arc;
      CanvasRenderingContext2D.prototype.arc = function (
        x: number,
        y: number,
        radius: number,
        startAngle: number,
        endAngle: number,
        counterclockwise?: boolean,
      ) {
        const state = paths.get(this);
        if (state) {
          state.minX = Math.min(state.minX, x - radius);
          state.maxX = Math.max(state.maxX, x + radius);
          state.minY = Math.min(state.minY, y - radius);
          state.maxY = Math.max(state.maxY, y + radius);
          state.hasArc = true;
          if (radius > state.maxRadius) {
            state.maxRadius = radius;
            state.cx = x;
            state.cy = y;
          }
        }
        return origArc.call(this, x, y, radius, startAngle, endAngle, counterclockwise);
      };
      const origStroke = CanvasRenderingContext2D.prototype.stroke;
      CanvasRenderingContext2D.prototype.stroke = function (path?: Path2D) {
        const state = paths.get(this);
        const minReticleRadius = 9 * (window.devicePixelRatio || 1);
        if (!path && state?.hasArc && state.maxRadius >= minReticleRadius) {
          const halfStroke = this.lineWidth / 2;
          const slot = this.canvas?.closest('[data-slot]')?.getAttribute('data-slot') ?? 'unknown';
          reticles.push({
            slot,
            cx: state.cx,
            cy: state.cy,
            radius: state.maxRadius,
            left: state.minX - halfStroke,
            right: state.maxX + halfStroke,
            top: state.minY - halfStroke,
            bottom: state.maxY + halfStroke,
            canvasWidth: this.canvas?.width ?? 0,
          });
        }
        if (path) {
          return (origStroke as (this: CanvasRenderingContext2D, p: Path2D) => void).call(this, path);
        }
        return (origStroke as (this: CanvasRenderingContext2D) => void).call(this);
      };

      const origFillText = CanvasRenderingContext2D.prototype.fillText;
      const origMeasure = CanvasRenderingContext2D.prototype.measureText;
      CanvasRenderingContext2D.prototype.fillText = function (text: string, x: number, y: number, ...rest) {
        const metrics = origMeasure.call(this, text);
        const align = this.textAlign;
        const left =
          align === 'center'
            ? x - metrics.width / 2
            : align === 'right' || align === 'end'
              ? x - metrics.width
              : x;
        const right = left + metrics.width;
        const baseline = this.textBaseline;
        const ascent = metrics.actualBoundingBoxAscent || 8;
        const descent = metrics.actualBoundingBoxDescent || 3;
        const top = baseline === 'middle' ? y - (ascent + descent) / 2 : baseline === 'top' ? y : y - ascent;
        const bottom = top + ascent + descent;
        const slot = this.canvas?.closest('[data-slot]')?.getAttribute('data-slot') ?? 'unknown';
        recorded.push({
          slot,
          text,
          left,
          right,
          top,
          bottom,
          canvasWidth: this.canvas?.width ?? 0,
        });
        return origFillText.call(this, text, x, y, ...rest);
      };
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(url(server, `menu=overview&session=${legacyFixtureId}`));
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator('#slowest-heading')).toBeVisible();

    const chartSnapshot = async () =>
      page.evaluate(() => {
        const dpr = window.devicePixelRatio || 1;
        const visitsCanvas = document.querySelector<HTMLCanvasElement>(
          '[data-slot="timeline-visits-canvas"] canvas',
        );
        const lateCanvas = document.querySelector<HTMLCanvasElement>(
          '[data-slot="timeline-late-canvas"] canvas',
        );
        const texts =
          (
            window as unknown as {
              __drawnChartTexts?: Array<{
                slot: string;
                text: string;
                left: number;
                right: number;
                top: number;
                bottom: number;
                canvasWidth: number;
              }>;
            }
          ).__drawnChartTexts ?? [];
        const drawnReticles =
          (
            window as unknown as {
              __drawnChartReticles?: Array<{
                slot: string;
                cx: number;
                cy: number;
                radius: number;
                left: number;
                right: number;
                top: number;
                bottom: number;
                canvasWidth: number;
              }>;
            }
          ).__drawnChartReticles ?? [];
        const vWidth = visitsCanvas?.width ?? Math.round((visitsCanvas?.clientWidth ?? 0) * dpr);
        const lWidth = lateCanvas?.width ?? Math.round((lateCanvas?.clientWidth ?? 0) * dpr);
        const visits15 = texts.findLast(
          (item) =>
            item.slot === 'timeline-visits-canvas' && item.text === '1.5 s' && item.canvasWidth === vWidth,
        );
        const screen0Label = texts.findLast(
          (item) =>
            item.slot === 'timeline-visits-canvas' &&
            item.text.startsWith('Screen0') &&
            item.canvasWidth === vWidth,
        );
        const reticle = drawnReticles.findLast(
          (item) => item.slot === 'timeline-visits-canvas' && item.canvasWidth === vWidth,
        );
        const late100 = texts.findLast(
          (item) =>
            item.slot === 'timeline-late-canvas' && item.text === '1:00' && item.canvasWidth === lWidth,
        );
        return {
          ready: Boolean(vWidth > 0 && lWidth > 0 && visits15 && screen0Label && reticle && late100),
          visits15: visits15 ?? null,
          screen0Label: screen0Label ?? null,
          reticle: reticle ?? null,
          late100: late100 ?? null,
        };
      });

    await expect.poll(async () => (await chartSnapshot()).ready).toBe(true);
    const { visits15, screen0Label, reticle, late100 } = await chartSnapshot();
    expect(visits15).toBeTruthy();
    expect(screen0Label).toBeTruthy();
    expect(reticle).toBeTruthy();
    expect(late100).toBeTruthy();

    const boxesOverlap = (
      a: { left: number; right: number; top: number; bottom: number },
      b: { left: number; right: number; top: number; bottom: number },
    ) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    // Slowest visit reticle (circle + left whisker) and label stay strictly clear of the 1.5 s y-axis tick.
    expect(visits15!.left).toBeGreaterThanOrEqual(0);
    expect(reticle!.left).toBeGreaterThan(visits15!.right);
    expect(boxesOverlap(reticle!, visits15!)).toBe(false);
    expect(screen0Label!.left).toBeGreaterThan(visits15!.right + 4);
    expect(screen0Label!.right).toBeLessThanOrEqual(screen0Label!.canvasWidth - 2);
    expect(boxesOverlap(screen0Label!, visits15!)).toBe(false);
    expect(boxesOverlap(screen0Label!, reticle!)).toBe(false);
    // Late-frames trailing "1:00" x-axis tick is never clipped on the right canvas edge at 390 px.
    expect(late100!.left).toBeGreaterThanOrEqual(0);
    expect(late100!.right).toBeLessThanOrEqual(late100!.canvasWidth - 1);

    // 320 px Compare table shows full Before, After, and Change columns without sliver or overflow.
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    await page.evaluate(() => document.fonts.ready);
    const region = page.getByRole('region', { name: 'Per-screen comparison' });
    await expect(region).toBeVisible();
    await assertNoHorizontalOverflow(page);
    const tableAudit = await region.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const changeHead = Array.from(el.querySelectorAll('th')).find(
        (cell) => cell.textContent?.trim() === 'Change',
      );
      const changeCell = Array.from(el.querySelectorAll('td')).find(
        (cell) => cell.textContent?.trim() === '+~0.40 s',
      );
      const cellIssues = Array.from(el.querySelectorAll('th, td')).filter((cell) => {
        const b = cell.getBoundingClientRect();
        return (
          b.width > 0 && b.height > 0 && (b.right > rect.right + 1 || cell.scrollWidth > cell.clientWidth + 1)
        );
      });
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        hasChangeHead: Boolean(changeHead),
        hasChangeCell: Boolean(changeCell),
        changeCellRight: changeCell ? Math.round(changeCell.getBoundingClientRect().right) : -1,
        regionRight: Math.round(rect.right),
        cellIssueCount: cellIssues.length,
      };
    });
    expect(tableAudit.scrollWidth).toBeLessThanOrEqual(tableAudit.clientWidth + 1);
    expect(tableAudit.hasChangeHead).toBe(true);
    expect(tableAudit.hasChangeCell).toBe(true);
    expect(tableAudit.changeCellRight).toBeLessThanOrEqual(tableAudit.regionRight + 1);
    expect(tableAudit.cellIssueCount).toBe(0);
  } finally {
    await server.close();
  }
});
