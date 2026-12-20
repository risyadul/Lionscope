import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { resolveUiTestPort } from './testPort.ts';

/** Links between the live Profiler and the separate Reports page (ADR 0006): plain navigation both ways. */

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

async function isTouchOrNarrow(page: Page): Promise<boolean> {
  return page.evaluate(() => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches);
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page)).toEqual([]);
});

test('the Profiler top bar links to Reports, fits every viewport and is reachable by keyboard', async ({
  page,
}, info) => {
  const viewportWidth = info.project.use.viewport!.width;
  await page.goto('/?scenario=permissions');
  await page.evaluate(() => document.fonts.ready);

  const reports = page.locator('header.topbar').getByRole('link', { name: 'Reports', exact: true });
  const permissions = page.getByRole('button', { name: 'Permissions', exact: true });
  await expect(reports).toBeVisible();
  await expect(reports).toHaveAttribute('href', '/reports');

  const box = await bounds(reports);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(box.height).toBeGreaterThanOrEqual((await isTouchOrNarrow(page)) ? 44 : 30);
  for (const neighbour of [permissions, page.locator('.topbar-link'), page.locator('.topbar-brand')]) {
    expect(overlaps(box, await bounds(neighbour))).toBe(false);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await expect(reports).toHaveCSS('text-decoration-line', 'none');
  await page.locator('header.topbar').screenshot({ path: info.outputPath('profiler-topbar-reports.png') });

  // Keyboard: the link sits just before Permissions in the tab order and opens with Enter.
  await permissions.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(reports).toBeFocused();
  await page.route('**/reports', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Reports</title><h1>Reports</h1>' }),
  );
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();
});

test('Reports links back to the live Profiler from its menu', async ({ page }, info) => {
  const viewportWidth = info.project.use.viewport!.width;
  await page.route('**/api/reports/sessions', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sessions: [],
        totalBytes: 0,
        limits: { maxStoredSessions: 30, maxStoreBytes: 268_435_456, maxSessionBytes: 8_388_608 },
      }),
    }),
  );
  await page.goto('/?scenario=reports&menu=overview');
  await page.evaluate(() => document.fonts.ready);

  const profiler = page.getByRole('navigation', { name: 'Reports menu' }).getByRole('link', {
    name: 'Live Profiler',
  });
  await expect(profiler).toBeVisible();
  await expect(profiler).toHaveAttribute('href', '/');
  const box = await bounds(profiler);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth + 1);
  if (await isTouchOrNarrow(page)) expect(box.height).toBeGreaterThanOrEqual(44);

  if (viewportWidth <= 520) {
    const nav = page.locator('.reports-nav');
    await nav.evaluate((el) => {
      el.style.marginTop = '32px';
    });
    expect((await bounds(profiler)).y).toBe((await bounds(nav)).y);
  }
  await profiler.focus();
  await expect(profiler).toBeFocused();
  await page.route(
    (url) => url.pathname === '/' && !url.search,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<title>Profiler</title><h1>Profiler</h1>',
      }),
  );
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`127\\.0\\.0\\.1:${resolveUiTestPort()}\\/$`));
  await expect(page.getByRole('heading', { name: 'Profiler' })).toBeVisible();
});
