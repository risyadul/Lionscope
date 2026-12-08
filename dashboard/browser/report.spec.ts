import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { buildSyntheticReportSnapshot } from './fixture/reportData.ts';

async function noPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

async function ready(page: Page, path: string) {
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
});

test.afterEach(async ({ page }, info) => {
  if (page.isClosed()) return;
  await screenshot(page, info, 'final report');
  expect(pageErrors.get(page)).toEqual([]);
});

test('renders populated Editorial Brief with filters, flame switching, and evidence tabs', async ({
  page,
}, info) => {
  await ready(page, '/?scenario=report');

  await expect(page.getByRole('heading', { name: /ShopApp v4\.18\.0-debug/ })).toBeVisible();
  await expect(page.getByTestId('report-kpi-grid').locator('article')).toHaveCount(5);
  await expect(page.getByTestId('report-bottlenecks').locator('article')).toHaveCount(3);

  // Touch / narrow control target contract (DESIGN.md)
  const isTouch = await page.evaluate(() => innerWidth <= 640 || matchMedia('(any-pointer: coarse)').matches);
  const saveBtnBox = await page.getByRole('button', { name: 'Save Snapshot' }).boundingBox();
  expect(saveBtnBox).not.toBeNull();
  expect(saveBtnBox!.height).toBeGreaterThanOrEqual(isTouch ? 44 : 30);

  await screenshot(page, info, 'report overview');

  // Filter by screen & attribution
  await page
    .getByRole('group', { name: 'Screen filter' })
    .getByRole('button', { name: 'HomeFeedActivity' })
    .click();
  await expect(page.getByText(/Filtered to HomeFeedActivity/)).toBeVisible();
  await page
    .getByRole('group', { name: 'Attribution filter' })
    .getByRole('button', { name: '3rd-Party SDK' })
    .click();
  await expect(
    page.getByRole('group', { name: 'Attribution filter' }).getByRole('button', { name: '3rd-Party SDK' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('group', { name: 'Attribution filter' }).getByRole('button', { name: 'All' }).click();
  await page
    .getByRole('group', { name: 'Screen filter' })
    .getByRole('button', { name: /All \(/ })
    .click();

  // Bottleneck jump CTA switches FlameView to Time Order / Left-Heavy
  await page.getByRole('button', { name: 'Open Left-Heavy Flame' }).first().click();
  await expect(
    page.getByRole('heading', { name: /3\. Per-Screen Flame View — CheckoutActivity/ }),
  ).toBeVisible();

  // Clicking linked API span -> Inspect HTTP detail opens Slow HTTP & DB and highlights the request
  await page.getByRole('button', { name: /POST \/v1\/risk\/score/ }).click();
  await page.getByRole('button', { name: 'Inspect HTTP detail' }).click();
  await expect(
    page
      .getByRole('region', { name: 'Slow HTTP and DB table' })
      .locator('tr[data-evidence-row-id="http-1"][data-selected="true"]'),
  ).toBeVisible();

  await page
    .getByRole('radiogroup', { name: 'Flame visualization mode' })
    .getByRole('radio', { name: 'Side-by-Side' })
    .click();
  await expect(
    page
      .getByRole('radiogroup', { name: 'Flame visualization mode' })
      .getByRole('radio', { name: 'Side-by-Side' }),
  ).toHaveAttribute('aria-checked', 'true');

  // Supporting Evidence tabs
  const evidenceTabs = page.getByRole('tablist', { name: 'Supporting evidence tabs' });
  await evidenceTabs.getByRole('tab', { name: /Slow HTTP & DB/ }).click();
  await expect(
    page.getByRole('region', { name: 'Slow HTTP and DB table' }).getByText('POST /v1/risk/score'),
  ).toBeVisible();
  await evidenceTabs.getByRole('tab', { name: /Layout Inflations/ }).click();
  await expect(
    page.getByRole('region', { name: 'Layout inflations table' }).getByText('activity_checkout.xml'),
  ).toBeVisible();
  await evidenceTabs.getByRole('tab', { name: /Startup Phases/ }).click();
  await expect(
    page.getByRole('region', { name: 'Startup phases table' }).getByText('First Frame Rendered (TTID)'),
  ).toBeVisible();

  // Theme preview toggle flips data-report-theme without errors
  const root = page.getByTestId('report-workspace');
  const initialTheme = await root.getAttribute('data-report-theme');
  await page.getByRole('button', { name: /Switch report to (light|dark) theme/ }).click();
  const toggledTheme = await root.getAttribute('data-report-theme');
  expect(toggledTheme).not.toBe(initialTheme);

  await noPageOverflow(page);
});

test('supports Save, Edit metadata, Export link, Delete, and Import JSON flows', async ({ page }) => {
  await ready(page, '/?scenario=report');

  // Save current live snapshot
  await page.getByRole('button', { name: 'Save Snapshot' }).click();
  await expect(page.getByRole('heading', { name: 'Save Profiling Report Snapshot' })).toBeVisible();
  await page.getByLabel('Title').fill('Checkout Baseline v2');
  await page.getByLabel('Notes').fill('Captured before ReplaySdk fix.');
  await page.getByRole('dialog').getByRole('button', { name: 'Save Snapshot' }).click();

  await expect(page.getByRole('heading', { name: 'Checkout Baseline v2' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Export JSON' })).toHaveAttribute(
    'href',
    /^\/api\/reports\/rpt_[^/]+\/export$/,
  );

  // Edit saved snapshot metadata
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Title').fill('Checkout Baseline v2 (Renamed)');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByRole('heading', { name: 'Checkout Baseline v2 (Renamed)' })).toBeVisible();

  // Delete saved snapshot
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Delete Saved Report?' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete Report' }).click();
  await expect(page.getByText(/Deleted report "Checkout Baseline v2 \(Renamed\)"/)).toBeVisible();

  // Import JSON snapshot
  const importedPayload = JSON.stringify(
    buildSyntheticReportSnapshot({
      id: 'rpt_m999999_12345678',
      title: 'Imported External Trace',
    }),
  );
  await page.locator('input[type="file"]').setInputFiles({
    name: 'imported.lionscope-report.json',
    mimeType: 'application/json',
    buffer: Buffer.from(importedPayload, 'utf8'),
  });
  await expect(page.getByRole('heading', { name: 'Imported External Trace' })).toBeVisible();

  await noPageOverflow(page);
});

test('renders graceful empty and ADB-only states without overflow', async ({ page }) => {
  await ready(page, '/?scenario=report&state=empty');
  await expect(page.getByTestId('report-empty-state')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No profiling session captured yet' })).toBeVisible();
  await noPageOverflow(page);

  await ready(page, '/?scenario=report&state=adb-only');
  await expect(page.getByText(/ADB-only \(no SDK\)/)).toBeVisible();
  await expect(page.getByText(/ADB-only snapshot: per-screen visit flame graphs require/)).toBeVisible();
  await noPageOverflow(page);
});
