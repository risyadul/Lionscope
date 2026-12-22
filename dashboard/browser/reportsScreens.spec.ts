import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { analyzeRecordedSession, formatReadyTimePlain } from '@lionscope/protocol/reports';
import {
  CATALOG_KEY,
  EDGE_CART_KEY,
  EDGE_CHECKOUT_KEY,
  EDGE_INBOX_KEY,
  EDGE_SESSION_ID,
  EDGE_SETTINGS_KEY,
  HELP_KEY,
  ORDERS_KEY,
  PROFILE_KEY,
  STRESS_LONG_LABEL,
  STRESS_MEDIUM_LABEL,
  STRESS_SESSION_ID,
  STRESS_ULTRA_LONG_KEY,
  STRESS_ULTRA_LONG_LABEL,
  buildScreensEdgeCasesSession,
  buildScreensSession,
  buildScreensStressSession,
} from '../test/reportsScreensFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  focusViaKeyboardTab,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

const shotsDir = process.env.LIONSCOPE_SCREENS_SHOTS_DIR?.trim() || null;
const SWEEP_VIEWPORTS = [
  { width: 320, height: 740 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 900 },
  { width: 1440, height: 900 },
] as const;

const session = buildScreensSession();
const edgeSession = buildScreensEdgeCasesSession();
const stressSession = buildScreensStressSession();
const analysis = analyzeRecordedSession(session);
const sessionId = session.header.id;

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer([session, edgeSession, stressSession], {
    recorder: { enabled: true, recording: false, activeSessionId: null, notice: null },
  });
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

function screensUrl(screenKey?: string, targetSessionId = sessionId): string {
  const screen = screenKey ? `&screen=${encodeURIComponent(screenKey)}` : '';
  return `${cspServer!.baseUrl}/reports?menu=screens&session=${encodeURIComponent(targetSessionId)}${screen}`;
}

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error(`Expected visible box for ${String(locator)}`);
  return result;
}

async function assertNoHorizontalOverflow(page: Page) {
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(pageOverflow).toBeLessThanOrEqual(1);

  const clipped = await page.evaluate(() => {
    const main = document.querySelector('#reports-main');
    if (!main) return ['missing #reports-main'];
    const tableScroll = main.querySelector('[aria-label="Screens and actions in this session"]');
    const bad: string[] = [];
    for (const el of main.querySelectorAll('*')) {
      if (el.closest('.sr-only')) continue;
      if (tableScroll && tableScroll.contains(el) && el !== tableScroll) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right > window.innerWidth + 1) {
        bad.push(
          `${el.tagName}.${String(el.className)}: right=${Math.round(rect.right)} > ${window.innerWidth}`,
        );
        if (bad.length >= 5) break;
      }
    }
    return bad;
  });
  expect(clipped).toEqual([]);
}

async function assertSrOnlyContainedInTableRegion(page: Page) {
  const containment = await page.evaluate(() => {
    const region = document.querySelector('[aria-label="Screens and actions in this session"]');
    if (!region) return { totalVisible: 0, escaped: 1 };
    const visibleSrOnly = [...region.querySelectorAll<HTMLElement>('.sr-only')].filter(
      (el) => el.offsetParent !== null,
    );
    const escaped = visibleSrOnly.filter((el) => !region.contains(el.offsetParent)).length;
    return { totalVisible: visibleSrOnly.length, escaped };
  });
  expect(containment.totalVisible).toBeGreaterThan(0);
  expect(containment.escaped).toBe(0);
}

async function assertMainContrast(page: Page, phase: string) {
  const failures = await page.evaluate(() => {
    const root = document.querySelector('#reports-main');
    if (!root) return ['missing #reports-main'];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return ['no 2d context'];

    const parseColor = (color: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { rgb: [r!, g!, b!] as [number, number, number], a: a! / 255 };
    };
    const blend = (top: { rgb: [number, number, number]; a: number }, under: [number, number, number]) =>
      [
        top.rgb[0] * top.a + under[0] * (1 - top.a),
        top.rgb[1] * top.a + under[1] * (1 - top.a),
        top.rgb[2] * top.a + under[2] * (1 - top.a),
      ] as [number, number, number];
    const luminance = (rgb: [number, number, number]) => {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const backgroundOf = (el: Element) => {
      const layers: { rgb: [number, number, number]; a: number }[] = [];
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        layers.unshift(parseColor(getComputedStyle(cur).backgroundColor));
      }
      return layers.reduce<[number, number, number]>((under, layer) => blend(layer, under), [255, 255, 255]);
    };

    const bad: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let checked = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.trim() ?? '';
      const el = walker.currentNode.parentElement;
      if (!text || !el || el.closest('.sr-only, script, title')) continue;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.visibility === 'hidden' || rect.width < 1 || rect.height < 1) continue;
      const bg = backgroundOf(el);
      const fg = blend(parseColor(style.color), bg);
      const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (hi! + 0.05) / (lo! + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const isLarge = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      const needed = isLarge ? 3.0 : 4.5;
      checked += 1;
      if (ratio < needed) {
        bad.push(`"${text.slice(0, 32)}" ratio=${ratio.toFixed(2)} < ${needed} (${style.color} on bg)`);
      }
    }
    if (checked < 15) bad.push(`expected >= 15 text nodes checked, saw ${checked}`);
    return bad;
  });
  expect(failures, `AA contrast failures during ${phase}`).toEqual([]);
}

async function saveShot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, name), fullPage: true });
}

test('Screens renders across 320, 390, 768, 1024, and 1440 px in light and dark with AA contrast and zero overflow', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'Full 5-viewport × 2-theme sweep runs once on mouse-light');
  test.setTimeout(90_000);

  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const viewport of SWEEP_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const res = await page.goto(screensUrl());
      expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
      await page.evaluate(() => document.fonts.ready);

      await expect(page.getByRole('region', { name: 'Screens and actions in this session' })).toBeVisible();
      await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();

      if (viewport.width < 768) {
        await expect(page.getByLabel('Timings for Orders')).toBeVisible();
        await expect(page.locator('section[aria-labelledby="screen-heading"] [data-visit-id]')).toHaveCount(
          3,
        );
      }
      await saveShot(page, `screens-${scheme}-${viewport.width}.png`);

      await assertNoHorizontalOverflow(page);
      await assertMainContrast(page, `${scheme}-${viewport.width}`);
      await assertCleanCspState(page, cspViolations, `${scheme}-${viewport.width}`);

      if (viewport.width < 640) {
        const search = page.getByRole('searchbox', { name: 'Find a screen' });
        expect((await box(search)).height).toBeGreaterThanOrEqual(44);
        const searchFontPx = await search.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
        expect(searchFontPx).toBeGreaterThanOrEqual(16);
        expect((await box(page.getByRole('button', { name: 'Catalog' }))).height).toBeGreaterThanOrEqual(44);
        expect((await box(page.getByRole('button', { name: /Show details/ }))).height).toBeGreaterThanOrEqual(
          44,
        );
      }
    }
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Screens renders R2/R12 data verbatim and supports search, sort, keyboard selection, and ?screen= reload', async ({
  page,
}, info) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(screensUrl());
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);

  const tableRegion = page.getByRole('region', { name: 'Screens and actions in this session' });
  await expect(tableRegion).toBeVisible();
  const bodyRows = tableRegion.locator('tbody tr');
  await expect(bodyRows).toHaveCount(analysis.screens.length);

  const viewportWidth = page.viewportSize()!.width;
  for (let i = 0; i < analysis.screens.length; i++) {
    const screen = analysis.screens[i]!;
    const estimated = screen.timeToReadyEvidence === 'SUSPECTED';
    const cells = bodyRows.nth(i).locator('th, td');
    await expect(cells.nth(0)).toHaveText(screen.label);
    await expect(cells.nth(1)).toHaveText(screen.statusLabel);
    if (screen.medianTimeToReadyMs !== null) {
      await expect(cells.nth(2)).toHaveText(formatReadyTimePlain(screen.medianTimeToReadyMs, estimated));
    } else {
      await expect(cells.nth(2).locator('.sr-only')).toHaveText('Not available yet');
    }
    if (viewportWidth >= 640) {
      if (screen.slowestTimeToReadyMs !== null) {
        await expect(cells.nth(3)).toHaveText(formatReadyTimePlain(screen.slowestTimeToReadyMs, estimated));
      }
      await expect(cells.nth(4)).toHaveText(String(screen.visitCount));
    }
    if (viewportWidth >= 768) {
      if (screen.readyVisitCount > 0) {
        await expect(cells.nth(5).locator('svg')).toBeVisible();
        await expect(cells.nth(5).locator('svg [data-visit-id]')).toHaveCount(
          Math.min(screen.visitCount, 12),
        );
      } else {
        await expect(cells.nth(5).locator('.sr-only')).toHaveText('Not available yet');
      }
    }
    if (viewportWidth >= 1024 && screen.fastestTimeToReadyMs !== null)
      await expect(cells.nth(7)).toHaveText(formatReadyTimePlain(screen.fastestTimeToReadyMs, estimated));
    if (viewportWidth >= 1024 && screen.biggestTimeCost) {
      await expect(cells.nth(6)).toContainText(screen.biggestTimeCost.label);
      if (screen.biggestTimeCost.evidence !== 'MEASURED') {
        await expect(cells.nth(6)).toContainText('~');
      }
    }
  }

  // Orders detail panel content & every claim summary
  await page.getByText('Evidence & advice').click();
  const orders = analysis.screens.find((s) => s.screenKey === ORDERS_KEY)!;
  await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 3, name: /Where the time goes.*average of 3 visits/ }),
  ).toBeVisible();
  await expect(page.getByText('No step recorded', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: 'Why' })).toBeVisible();
  for (const claim of orders.claims) {
    await expect(page.getByText(claim.summary, { exact: false })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: /^Measured:/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Suspected:/ })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: 'What to try' })).toBeVisible();
  await expect(page.getByText('Unattributed', { exact: true })).toBeVisible();
  // Restore 44 px touch-target assertions on narrow viewports and coarse-pointer devices (tablet-touch, wide-touch)
  const isTouch = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  const expectsTouch = info.project.name.startsWith('phone') || info.project.name.includes('touch');
  if (expectsTouch) expect(isTouch).toBe(true);
  if (isTouch) {
    expect((await box(page.getByRole('searchbox', { name: 'Find a screen' }))).height).toBeGreaterThanOrEqual(
      44,
    );
    expect((await box(page.getByRole('button', { name: 'Catalog' }))).height).toBeGreaterThanOrEqual(44);
    expect((await box(page.getByRole('button', { name: /Show details/ }))).height).toBeGreaterThanOrEqual(44);
  }

  // Search filtering and reset
  const search = page.getByRole('searchbox', { name: 'Find a screen' });
  await search.fill('cat');
  await expect(bodyRows).toHaveCount(1);
  await expect(bodyRows.first().locator('th')).toHaveText('Catalog');
  await search.fill('no-such-screen');
  await expect(page.getByText(/No screen is called “no-such-screen”\./)).toBeVisible();
  await page.getByRole('button', { name: 'Show all screens' }).click();
  await expect(bodyRows).toHaveCount(analysis.screens.length);

  // Sort by Visits (when visible >= 640px), Screen, and Typical
  if (viewportWidth >= 640) {
    await tableRegion.getByRole('button', { name: /^Visits/ }).click();
    await expect(tableRegion.getByRole('columnheader', { name: /Visits/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    await expect(bodyRows.first().locator('th')).toHaveText('Orders');
  }

  await tableRegion.getByRole('button', { name: /^Screen/ }).click();
  await expect(tableRegion.getByRole('columnheader', { name: /Screen/ })).toHaveAttribute(
    'aria-sort',
    'ascending',
  );
  await expect(bodyRows.first().locator('th')).toHaveText('Catalog');

  await tableRegion.getByRole('button', { name: /^Typical/ }).click();
  await expect(tableRegion.getByRole('columnheader', { name: /Typical/ })).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  await expect(bodyRows.first().locator('th')).toHaveText('Orders');
  await expect(bodyRows.last().locator('th')).toHaveText('Help');

  // Keyboard Tab reach + visible :focus-visible ring + ArrowDown selection into ?screen=
  const ordersBtn = page.getByRole('button', { name: 'Orders' });
  await focusViaKeyboardTab(page, ordersBtn, 30);
  const focusOutlineWidth = await ordersBtn.evaluate((el) =>
    Number.parseFloat(getComputedStyle(el).outlineWidth),
  );
  expect(focusOutlineWidth).toBeGreaterThanOrEqual(2);

  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(new RegExp(`screen=${encodeURIComponent(CATALOG_KEY)}`));
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Catalog' })).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Catalog' })).toHaveAttribute('aria-pressed', 'true');

  // Keyboard Enter on Show details opens R15 VisitWaterfall
  await page.goto(screensUrl(ORDERS_KEY));
  const showDetailsBtn = page.getByRole('button', { name: /Show details/ });
  await showDetailsBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/details=1/);
  await expect(tableRegion).toBeHidden();
  await page.goBack();
  await expect(tableRegion).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('button', { name: /Hide details/ })).toBeVisible();
  await expect(page.getByRole('tree')).toBeVisible();

  await assertNoHorizontalOverflow(page);
  await assertCleanCspState(page, cspViolations, 'Screens interactive');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Screens renders Sometimes slow, overlapping steps, timed-visit counts, estimated parallel claims, and empty/unknown states', async ({
  page,
}) => {
  await page.goto(screensUrl(EDGE_CHECKOUT_KEY, EDGE_SESSION_ID));
  await page.getByText('Evidence & advice').click();
  await expect(page.getByRole('heading', { level: 2, name: 'Checkout' })).toBeVisible();
  await expect(
    page.getByText(/Some waiting steps ran at the same time \(0\.30 s of overlap on average\)/),
  ).toBeVisible();
  await expect(page.getByText('Ran at the same time (overlap)')).toBeVisible();
  await expect(page.getByText('−0.30 s')).toBeVisible();
  const overlapBars = page.locator('[data-overlap="true"] rect');
  const overlapCount = await overlapBars.count();
  expect(overlapCount).toBe(2);
  for (let i = 0; i < overlapCount; i++) {
    await expect(overlapBars.nth(i)).toHaveAttribute('x', '0.00%');
  }
  await expect(page.getByRole('button', { name: 'Product' }).locator('..').locator('..')).toContainText(
    'Sometimes slow',
  );
  await assertNoHorizontalOverflow(page);

  await page.goto(screensUrl(EDGE_INBOX_KEY, EDGE_SESSION_ID));
  await page.getByText('Evidence & advice').click();
  await expect(
    page.getByRole('heading', { level: 3, name: /Where the time goes.*average of 2 timed visits/ }),
  ).toBeVisible();

  await page.goto(screensUrl(EDGE_SETTINGS_KEY, EDGE_SESSION_ID));
  await page.getByText('Evidence & advice').click();
  await expect(page.getByText('No step recorded', { exact: true })).toBeVisible();
  await expect(page.getByText(/No waiting-path steps were recorded/)).toBeVisible();

  await page.goto(screensUrl(EDGE_CART_KEY, EDGE_SESSION_ID));
  await page.getByText('Evidence & advice').click();
  await expect(page.getByText(/^~0\.42 s ran off the waiting path/)).toBeVisible();

  await page.goto(screensUrl(HELP_KEY));
  await page.getByText('Evidence & advice').click();
  await expect(
    page.getByText(
      /^Not available yet\. Help was opened 2 times, but the app never reported when it was ready\./,
    ),
  ).toBeVisible();
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByText(/No step-by-step timings were kept for Help/)).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.goto(screensUrl(PROFILE_KEY));
  await page.getByText('Evidence & advice').click();
  await expect(
    page.getByText('Only 1 visit was recorded, so typical, fastest and slowest are the same.'),
  ).toBeVisible();

  await page.goto(screensUrl('activity:com.example.harbor.GoneActivity:Gone'));
  await expect(page.getByText(/This session has no screen/)).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test('Screens renders 60 screens with long unbroken labels and untimed NoValue rows at 320 px without page overflow', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  await page.goto(screensUrl(undefined, STRESS_SESSION_ID));
  await page.evaluate(() => document.fonts.ready);

  const tableRegion = page.getByRole('region', { name: 'Screens and actions in this session' });
  await expect(tableRegion.locator('tbody tr')).toHaveCount(60);
  await expect(page.getByRole('heading', { level: 2, name: STRESS_LONG_LABEL })).toBeVisible();

  const viewportWidth = page.viewportSize()!.width;
  if (viewportWidth >= 768) {
    const highTrafficRow = tableRegion.getByRole('button', { name: 'HighTrafficFeed' }).locator('../..');
    await expect(highTrafficRow.locator('svg [data-visit-id]')).toHaveCount(12);
    await expect(highTrafficRow).toContainText('12 of 40');
  }
  await assertNoHorizontalOverflow(page);
  await assertSrOnlyContainedInTableRegion(page);

  if (info.project.name === 'mouse-light') {
    await page.goto(screensUrl(STRESS_ULTRA_LONG_KEY, STRESS_SESSION_ID));
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole('heading', { level: 2, name: STRESS_ULTRA_LONG_LABEL })).toBeVisible();
    const ultra1440Box = await box(page.getByRole('heading', { level: 2, name: STRESS_ULTRA_LONG_LABEL }));
    expect(ultra1440Box.x + ultra1440Box.width).toBeLessThanOrEqual(1441);
    await assertNoHorizontalOverflow(page);
    await assertSrOnlyContainedInTableRegion(page);

    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto(screensUrl(undefined, STRESS_SESSION_ID));
    await page.evaluate(() => document.fonts.ready);
    await expect(tableRegion.locator('tbody tr')).toHaveCount(60);
    const screen09BtnBox = await box(tableRegion.getByRole('button', { name: 'Screen09' }));
    expect(screen09BtnBox.width).toBeGreaterThanOrEqual(100);
    expect(screen09BtnBox.height).toBeLessThanOrEqual(40);
    await assertNoHorizontalOverflow(page);
    await assertSrOnlyContainedInTableRegion(page);

    await page.setViewportSize({ width: 320, height: 740 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(screensUrl(undefined, STRESS_SESSION_ID));
      await page.evaluate(() => document.fonts.ready);
      await expect(tableRegion.locator('tbody tr')).toHaveCount(60);
      await expect(tableRegion.getByRole('button', { name: STRESS_MEDIUM_LABEL })).toBeVisible();
      await assertNoHorizontalOverflow(page);

      const headingBox = await box(page.getByRole('heading', { level: 2, name: STRESS_LONG_LABEL }));
      expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(321);
      await assertSrOnlyContainedInTableRegion(page);
      await saveShot(page, `screens-stress-${scheme}-320.png`);
    }

    await page.goto(screensUrl(STRESS_ULTRA_LONG_KEY, STRESS_SESSION_ID));
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole('heading', { level: 2, name: STRESS_ULTRA_LONG_LABEL })).toBeVisible();
    const ultra320Box = await box(page.getByRole('heading', { level: 2, name: STRESS_ULTRA_LONG_LABEL }));
    expect(ultra320Box.x + ultra320Box.width).toBeLessThanOrEqual(321);
    await assertNoHorizontalOverflow(page);
  }
});
