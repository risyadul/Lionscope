import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

const BASELINE_ID = 'rpt_m100001_aa11bb22';
const AFTER_ID = 'rpt_m100002_cc33dd44';
const MISMATCH_ID = 'rpt_m100003_ee55ff66';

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
  await screenshot(page, info, 'final compare report');
  expect(pageErrors.get(page)).toEqual([]);
});

test('renders Saved vs Saved and Saved Baseline vs Live comparison with Swap, paired/unpaired tables, and sorting', async ({
  page,
}, info) => {
  await ready(page, '/?scenario=report&state=compare');

  // Switch from Single Report to Compare (Before vs After)
  const compareBtn = page.getByRole('button', { name: 'Compare (Before vs After)' });
  const isTouch = await page.evaluate(() => innerWidth <= 640 || matchMedia('(any-pointer: coarse)').matches);
  const compareBtnBox = await compareBtn.boundingBox();
  expect(compareBtnBox).not.toBeNull();
  expect(compareBtnBox!.height).toBeGreaterThanOrEqual(isTouch ? 44 : 28);

  await compareBtn.click();
  await expect(page.getByTestId('report-compare-view')).toBeVisible();

  // Default Saved Baseline vs Live Session when coming from Live Single Report
  await expect(page.getByTestId('condition-matched-banner')).toBeVisible();
  await expect(page.getByText('Conditions matched')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh Live' })).toBeVisible();

  // Switch After candidate to Saved Post-Optimization snapshot (Saved vs Saved)
  await page.getByRole('combobox', { name: 'Select after candidate snapshot' }).click();
  await page.getByRole('option', { name: /Post-Optimization — Deferred ReplaySdk/ }).click();
  await expect(page.getByRole('heading', { name: /Post-Optimization — Deferred ReplaySdk/ })).toBeVisible();

  // Verify Executive KPI delta cards (8 cards with Improved, Regressed, Unchanged)
  const kpiGrid = page.getByTestId('compare-kpi-grid');
  await expect(kpiGrid.locator('article')).toHaveCount(8);
  await expect(kpiGrid.locator('[data-kpi-id="jank"]')).toHaveAttribute('data-kpi-direction', 'improved');
  await expect(kpiGrid.locator('[data-kpi-id="memory"]')).toHaveAttribute('data-kpi-direction', 'regressed');
  await expect(kpiGrid.locator('[data-kpi-id="cpu"]')).toHaveAttribute('data-kpi-direction', 'unchanged');

  // Attribution pp shift section
  await expect(page.getByTestId('compare-attribution')).toContainText('3rd-Party + AndroidX share:');
  await expect(page.getByTestId('compare-attribution')).toContainText('pp');

  // Screen delta table: paired rollup vs visibly separated unpaired Before only / After only section
  await expect(page.getByTestId('screen-paired-rollup')).toContainText('2 matched · excludes 2 unpaired');
  const unpairedScreens = page.getByTestId('screen-unpaired-section');
  await expect(unpairedScreens).toContainText('CartFragment');
  await expect(unpairedScreens).toContainText('Before only');
  await expect(unpairedScreens).toContainText('OrderConfirmationActivity');
  await expect(unpairedScreens).toContainText('After only');

  // Sort paired screen table
  const pairedScreenTable = page.getByRole('region', { name: 'Paired screen deltas' });
  const screenSortBtn = pairedScreenTable.getByRole('button', { name: 'Screen' });
  await screenSortBtn.click();
  await expect(screenSortBtn.locator('..')).toHaveAttribute('aria-sort', 'ascending');

  // Library delta table: paired rollup vs separated unpaired Before only / After only section
  await expect(page.getByTestId('library-paired-rollup')).toContainText('4 matched · excludes 2 unpaired');
  const unpairedLibs = page.getByTestId('library-unpaired-section');
  await expect(unpairedLibs).toContainText('checkout-sdk');
  await expect(unpairedLibs).toContainText('Before only');
  await expect(unpairedLibs).toContainText('coil');
  await expect(unpairedLibs).toContainText('After only');

  await screenshot(page, info, 'compare matched');

  // Swap Before and After -> Jank flips from improved to regressed
  await page.getByRole('button', { name: 'Swap Before and After snapshots' }).click();
  await expect(kpiGrid.locator('[data-kpi-id="jank"]')).toHaveAttribute('data-kpi-direction', 'regressed');

  // Theme toggle works cleanly in Compare mode
  const root = page.getByTestId('report-workspace');
  const initialTheme = await root.getAttribute('data-report-theme');
  await page.getByRole('button', { name: /Switch report to (light|dark) theme/ }).click();
  expect(await root.getAttribute('data-report-theme')).not.toBe(initialTheme);

  await noPageOverflow(page);
});

test('renders grouped critical, warning, and info condition mismatches and same-snapshot guidance without overflow', async ({
  page,
}, info) => {
  await ready(
    page,
    `/?scenario=report&state=compare-mismatch&compare=1&before=${BASELINE_ID}&after=${MISMATCH_ID}`,
  );

  await expect(page.getByTestId('report-compare-view')).toBeVisible();

  const banner = page.getByTestId('condition-mismatch-banner');
  await expect(banner).toBeVisible();
  await expect(banner.locator('[data-severity="critical"]')).toBeVisible();
  await expect(banner.locator('[data-severity="warning"]')).toBeVisible();
  await expect(banner.locator('[data-severity="info"]')).toBeVisible();
  await expect(banner.locator('[data-warning-code="emulator_vs_physical"]')).toBeVisible();
  await expect(banner.locator('[data-warning-code="different_frame_source"]')).toBeVisible();
  await expect(banner.locator('[data-warning-code="different_api_level"]')).toBeVisible();
  await expect(banner.locator('[data-warning-code="data_truncated_or_dropped"]')).toBeVisible();
  await expect(banner.locator('[data-warning-code="duration_skew"]')).toBeVisible();

  await expect(page.getByTestId('compare-verdict')).toContainText('Critical Condition Mismatch');

  await screenshot(page, info, 'compare mismatch');
  await noPageOverflow(page);

  // Selecting the same snapshot on both sides shows graceful same-snapshot card & disables Swap
  await page.getByRole('combobox', { name: 'Select after candidate snapshot' }).click();
  await page.getByRole('option', { name: /Saved Baseline — Pre-Optimization/ }).click();
  await expect(page.getByTestId('compare-same-snapshot')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Swap Before and After snapshots' })).toBeDisabled();

  // Recovery button jumps back to a valid Saved vs Saved comparison
  await page.getByRole('button', { name: 'Select Different Saved Report' }).click();
  await expect(page.getByTestId('report-compare-view')).toBeVisible();
  expect(page.url()).toContain(`before=${BASELINE_ID}`);
  expect(page.url()).not.toContain(`after=${BASELINE_ID}`);
  expect(page.url()).toContain(`after=${AFTER_ID}`);

  await noPageOverflow(page);
});
