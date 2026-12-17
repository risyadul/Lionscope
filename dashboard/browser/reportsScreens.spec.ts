import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  analyzeRecordedSession,
  formatMsPlain,
  serializeRecordedSessionJsonl,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { handleReportsHttp, handlesReportsPath } from '../../server/src/http/reports.ts';
import { CONTENT_SECURITY_POLICY, applySecurityHeaders } from '../../server/src/http/securityHeaders.ts';
import { createStaticHandler } from '../../server/src/http/staticFiles.ts';
import { RecordedSessionStore } from '../../server/src/reports/sessionStore.ts';
import { REPORTS_DARK_TOKENS, REPORTS_LIGHT_TOKENS } from '../src/reports/styles/tokenDefinitions.ts';
import {
  CATALOG_KEY,
  HELP_KEY,
  NETWORK_THREAD,
  ORDERS_KEY,
  PROFILE_KEY,
  buildScreensSession,
} from '../test/reportsScreensFixtures.ts';

const dashboardDir = fileURLToPath(new URL('..', import.meta.url));
const shotsDir = process.env.LIONSCOPE_SCREENS_SHOTS_DIR?.trim() || null;

const session = buildScreensSession();
const analysis = analyzeRecordedSession(session);
const sessionId = session.header.id;

let distDir: string | null = null;
let workDir: string | null = null;
let baseUrl = '';
let closeServer: (() => Promise<void>) | null = null;

function writeSession(dir: string, recorded: RecordedSessionV1) {
  writeFileSync(path.join(dir, `${recorded.header.id}.jsonl`), serializeRecordedSessionJsonl(recorded), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${recorded.header.id}.meta.json`), `${JSON.stringify(recorded.header)}\n`, {
    mode: 0o600,
  });
}

test.beforeAll(async () => {
  distDir = mkdtempSync(path.join(tmpdir(), 'lionscope-screens-dist-'));
  execFileSync(process.execPath, [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', distDir], {
    cwd: dashboardDir,
    stdio: 'pipe',
  });
  workDir = mkdtempSync(path.join(tmpdir(), 'lionscope-screens-store-'));
  const sessionsDir = path.join(workDir, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeSession(sessionsDir, session);

  const store = new RecordedSessionStore({ dir: sessionsDir, activeSessionId: () => null });
  const staticHandler = createStaticHandler(distDir, false);
  const server = createServer((req, res) => {
    applySecurityHeaders(res);
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (handlesReportsPath(pathname)) {
      void handleReportsHttp(req, res, pathname, {
        port: (server.address() as AddressInfo).port,
        allowedOrigins: () => new Set([baseUrl]),
        store,
        recorderStatus: () => ({ enabled: true, recording: false, activeSessionId: null, notice: null }),
      });
      return;
    }
    void staticHandler(req, res, pathname);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () =>
    new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test.afterAll(async () => {
  if (closeServer) await closeServer();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  if (distDir) rmSync(distDir, { recursive: true, force: true });
});

function screensUrl(screenKey?: string): string {
  const screen = screenKey ? `&screen=${encodeURIComponent(screenKey)}` : '';
  return `${baseUrl}/reports?menu=screens&session=${sessionId}${screen}`;
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error(`Expected a visible box for ${String(locator)}`);
  return result;
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width - 0.5 &&
    b.x < a.x + a.width - 0.5 &&
    a.y < b.y + b.height - 0.5 &&
    b.y < a.y + a.height - 0.5
  );
}

async function assertWaterfallLabelsSeparate(page: Page) {
  const rows = page.locator('.r-screen-wf .r-wf-row');
  const count = await rows.count();
  expect(count).toBeGreaterThan(0);
  const viewport = page.viewportSize()!;
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const label = await box(row.locator('.r-wf-label'));
    const duration = await box(row.locator('.r-wf-dur'));
    const track = await box(row.locator('.r-wf-track'));
    expect(overlaps(label, duration)).toBe(false);
    expect(overlaps(label, track)).toBe(false);
    expect(overlaps(duration, track)).toBe(false);
    expect(track.width).toBeGreaterThan(80);
    expect(track.x + track.width).toBeLessThanOrEqual(viewport.width + 1);
  }
}

async function countCanvasColor(canvas: Locator, hex: string): Promise<number> {
  return canvas.evaluate((element, color) => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error('Expected a canvas');
    const ctx = element.getContext('2d');
    if (!ctx) return 0;
    const r = Number.parseInt(color.slice(1, 3), 16);
    const g = Number.parseInt(color.slice(3, 5), 16);
    const b = Number.parseInt(color.slice(5, 7), 16);
    const data = ctx.getImageData(0, 0, element.width, element.height).data;
    let matched = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i]! - r) <= 2 && Math.abs(data[i + 1]! - g) <= 2 && Math.abs(data[i + 2]! - b) <= 2) {
        matched += 1;
      }
    }
    return matched;
  }, hex);
}

function relativeLuminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** While zoomed into a child, the parent bar keeps its opaque token fill, so AA label and fill contrast hold. */
async function assertZoomParentContrast(page: Page) {
  const scheme = await page.evaluate(
    () =>
      document.documentElement.getAttribute('data-theme') ??
      (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  const tokens = scheme === 'dark' ? REPORTS_DARK_TOKENS : REPORTS_LIGHT_TOKENS;
  const sampled = await page.getByTestId('flame-canvas').evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;
    const dpr = canvas.width / canvas.clientWidth;
    // Row 0 (the zoom parent) spans the whole zoomed view; sample right of its label, at the bar's middle.
    const [r, g, b, a] = ctx.getImageData(
      Math.round(canvas.clientWidth * 0.9 * dpr),
      Math.round(37 * dpr),
      1,
      1,
    ).data;
    const hex = (v: number) => v.toString(16).padStart(2, '0');
    return { hex: `#${hex(r!)}${hex(g!)}${hex(b!)}`, alpha: a };
  });
  expect(sampled.alpha).toBe(255);
  expect(sampled.hex.toLowerCase()).toBe(tokens['flame-main'].toLowerCase());
  expect(contrastRatio(tokens['flame-text'], sampled.hex)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(sampled.hex, tokens.panel)).toBeGreaterThanOrEqual(3);
}

async function trackPageProblems(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  await page.exposeBinding('__screensCspViolation', (_source, detail: string) => {
    problems.push(`csp: ${detail}`);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __screensCspViolation?: (detail: string) => void })
        .__screensCspViolation;
      report?.(`${event.violatedDirective}: ${event.blockedURI || 'inline'}`);
    });
  });
  return problems;
}

async function shoot(page: Page, name: string, target?: Locator) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  if (target) await target.screenshot({ path: path.join(shotsDir, name) });
  else await page.screenshot({ path: path.join(shotsDir, name), fullPage: true });
}

test('Screens renders R2 numbers through the real API at every width and theme without overflow', async ({
  page,
}, info) => {
  const problems = await trackPageProblems(page);
  const response = await page.goto(screensUrl());
  expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);

  const table = page.getByRole('region', { name: 'Screens and actions in this session' });
  await expect(table).toBeVisible();
  const bodyRows = table.locator('tbody tr');
  await expect(bodyRows).toHaveCount(analysis.screens.length);
  for (let i = 0; i < analysis.screens.length; i++) {
    const screen = analysis.screens[i]!;
    const cells = bodyRows.nth(i).locator('th, td');
    await expect(cells.nth(0)).toHaveText(screen.label);
    await expect(cells.nth(1)).toHaveText(formatMsPlain(screen.medianTimeToReadyMs));
    await expect(cells.nth(2)).toHaveText(formatMsPlain(screen.slowestTimeToReadyMs));
    await expect(cells.nth(3)).toHaveText(`${screen.visitCount}×`);
    await expect(cells.nth(4)).toHaveText(screen.statusLabel);
    const bars = cells.nth(5).locator('rect');
    await expect(bars).toHaveCount(screen.visitCount);
  }
  await expect(
    page.getByText(/^4 screens and actions · 1 slow, 1 a bit slow, 1 OK · 1 without a time to ready/),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Time range:/ })).toHaveCount(0);

  const orders = analysis.screens.find((s) => s.screenKey === ORDERS_KEY)!;
  const tiles = page.getByLabel('Timings for Orders');
  await expect(tiles.locator('.r-stat-tile').nth(0)).toContainText(
    (orders.medianTimeToReadyMs! / 1000).toFixed(2),
  );
  await expect(tiles.locator('.r-stat-tile').nth(1)).toContainText(
    (orders.slowestTimeToReadyMs! / 1000).toFixed(2),
  );
  await expect(tiles.locator('.r-stat-tile').nth(2)).toContainText(
    (orders.fastestTimeToReadyMs! / 1000).toFixed(2),
  );
  await expect(tiles.locator('.r-stat-tile').nth(3)).toContainText(orders.biggestTimeCost!.label);
  await expect(page.getByText('Waiting path: 1.35 + 0.40 = 1.75 s')).toBeVisible();
  for (const claim of orders.claims) {
    await expect(page.getByText(claim.summary, { exact: false })).toBeVisible();
  }

  const viewportWidth = page.viewportSize()!.width;
  if (viewportWidth < 760) {
    const scroll = await table.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
  }
  const tableBox = await box(table);
  expect(tableBox.x + tableBox.width).toBeLessThanOrEqual(viewportWidth + 1);

  const isTouch = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  if (isTouch) {
    expect((await box(page.getByRole('button', { name: 'Catalog' }))).height).toBeGreaterThanOrEqual(44);
    expect((await box(page.getByRole('button', { name: /Show details/ }))).height).toBeGreaterThanOrEqual(44);
  }

  await page.getByRole('button', { name: /Show details/ }).click();
  const spans = page.getByRole('region', { name: 'Spans recorded for this visit' });
  await expect(spans).toBeVisible();
  await expect(spans.locator('tbody tr')).toHaveCount(session.details[0]!.spans.length);
  await expect(page.locator('.r-detail-notes')).toHaveCSS('list-style-type', 'disc');
  const canvas = page.getByTestId('flame-canvas');
  await expect(canvas).toBeVisible();

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('body')).toHaveCSS(
      'background-color',
      scheme === 'light' ? 'rgb(239, 241, 244)' : 'rgb(20, 20, 20)',
    );
    const tokens = scheme === 'light' ? REPORTS_LIGHT_TOKENS : REPORTS_DARK_TOKENS;
    await expect.poll(() => countCanvasColor(canvas, tokens['flame-main'])).toBeGreaterThan(200);
    await expect.poll(() => countCanvasColor(canvas, tokens['flame-other'])).toBeGreaterThan(200);
    await assertNoHorizontalOverflow(page);
    await assertWaterfallLabelsSeparate(page);
    const canvasBox = await box(canvas);
    expect(canvasBox.x + canvasBox.width).toBeLessThanOrEqual(viewportWidth + 1);

    const width = viewportWidth;
    if ((width === 1440 || width === 430) && !info.project.name.startsWith('wide')) {
      await shoot(page, `screens-table-${scheme}-${width}.png`, page.locator('.r-screens-table-panel'));
      await shoot(page, `screens-waterfall-${scheme}-${width}.png`, page.locator('.r-screen-wf'));
      await shoot(page, `screens-details-${scheme}-${width}.png`, page.locator('.r-screen-details'));
      await shoot(page, `screens-page-${scheme}-${width}.png`);
    }
  }

  expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
  expect(problems).toEqual([]);
});

test('Screens keeps the selected row in ?screen= across reload and supports the keyboard path', async ({
  page,
}) => {
  await page.goto(screensUrl());
  const catalogButton = page.getByRole('button', { name: 'Catalog' });
  await catalogButton.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`screen=${encodeURIComponent(CATALOG_KEY)}`));
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  // Row, ruler and path sum share one rounding rule (565 ms -> 0.57 s).
  const catalogWaterfall = page.locator('.r-screen-wf');
  await expect(catalogWaterfall.locator('.r-wf-dur')).toHaveText(['0.57 s']);
  await expect(catalogWaterfall.locator('.r-wf-ticks span').last()).toHaveText('0.57 s');
  await expect(catalogWaterfall.getByText('Waiting path: 0.57 s')).toBeVisible();
  await expect(catalogWaterfall.getByText(/starts at/)).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Catalog' })).toHaveAttribute('aria-pressed', 'true');

  await page.goto(screensUrl(ORDERS_KEY));
  await page.getByRole('button', { name: /Show details/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /Hide details/ })).toHaveAttribute('aria-expanded', 'true');

  const surface = page.getByRole('application', { name: /Flame graph, time order/ });
  await surface.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.r-flame-readout')).toContainText('OrdersActivity.onCreate');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.r-flame-readout')).toContainText('inflate activity_orders');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toBeVisible();
  await assertZoomParentContrast(page);
  const crumbs = page.getByRole('navigation', { name: /zoom path/ });
  await expect(crumbs.locator('[aria-current="location"]')).toHaveText('inflate activity_orders');
  // Only real ancestors of the zoomed frame are zoom parents; a frame beside them on the same row is not.
  const readout = page.locator('.r-flame-readout');
  await page.keyboard.press('ArrowUp');
  await expect(readout).toContainText('OrdersActivity.onCreate');
  await expect(readout).toContainText('zoom parent');
  await page.keyboard.press('ArrowRight');
  await expect(readout).toContainText('OrderDao.recent()');
  await expect(readout).not.toContainText('zoom parent');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  await expect(readout).toContainText('inflate activity_orders');
  // Escape zooms out one level at a time, then leaves the graph unzoomed.
  await page.keyboard.press('Escape');
  await expect(crumbs.locator('[aria-current="location"]')).toHaveText('OrdersActivity.onCreate');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveCount(0);

  await page.getByRole('tab', { name: 'Left-heavy' }).click();
  await expect(page.getByRole('region', { name: 'Functions by own time', exact: true })).toBeVisible();

  // Selecting the network span in the table switches the flame graph to its thread.
  await page.getByRole('tab', { name: 'Time order' }).click();
  await page
    .getByRole('region', { name: 'Spans recorded for this visit' })
    .getByRole('button', { name: /GET \/v1\/orders/ })
    .click();
  await expect(page.locator('.r-flame-meta')).toContainText(`thread ${NETWORK_THREAD}`);
  const scheme = await page.evaluate(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  const tokens = scheme === 'dark' ? REPORTS_DARK_TOKENS : REPORTS_LIGHT_TOKENS;
  await expect
    .poll(() => countCanvasColor(page.getByTestId('flame-canvas'), tokens['flame-hot']))
    .toBeGreaterThan(200);
});

test('Screens explains missing time to ready, single visits, unknown screens and missing details', async ({
  page,
}) => {
  await page.goto(screensUrl(HELP_KEY));
  await expect(
    page.getByText(/^Not available yet: none of the 2 visits recorded a time to ready/),
  ).toBeVisible();
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByText(/No details were captured for Help/)).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.goto(screensUrl(PROFILE_KEY));
  await expect(page.getByText(/Only one visit has a time to ready/)).toBeVisible();
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByText(/No details were captured for Profile/)).toBeVisible();

  await page.goto(screensUrl('activity:com.example.harbor.GoneActivity:Gone'));
  await expect(page.getByText(/This session has no screen/)).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test.describe('HiDPI flame canvas', () => {
  test.use({ deviceScaleFactor: 2 });

  test('draws the flame graph at device pixel density', async ({ page }) => {
    await page.goto(screensUrl(ORDERS_KEY));
    await page.getByRole('button', { name: /Show details/ }).click();
    const canvas = page.getByTestId('flame-canvas');
    await expect(canvas).toBeVisible();
    await expect
      .poll(() =>
        canvas.evaluate((el) => {
          const c = el as HTMLCanvasElement;
          return { ratio: c.width / c.clientWidth, dpr: window.devicePixelRatio };
        }),
      )
      .toEqual({ ratio: 2, dpr: 2 });
  });
});
