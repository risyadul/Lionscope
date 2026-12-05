import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

async function noPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

test('Profiler Visits -> Summary -> Wide Span Timeline -> paging -> HTTP detail -> Escape unwind', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/?scenario=screen-timeline');
  await page.evaluate(() => document.fonts.ready);

  // Default #1: Opens on Visits when v16 data exists; "By screen" is one click away.
  const visitsTab = page.getByRole('tab', { name: /Visits \(3\)/ });
  await expect(visitsTab).toHaveAttribute('aria-selected', 'true');
  const byScreenTab = page.getByRole('tab', { name: /By screen/ });
  await expect(byScreenTab).toBeVisible();

  const touch = await page.evaluate(() => innerWidth <= 640 || matchMedia('(any-pointer: coarse)').matches);
  if (touch) {
    const box = await visitsTab.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }

  // Click visit #14 -> Summary opens in Profiler's side panel.
  await page.locator('button[data-visit-id="14"]').click();
  await expect(page.getByText('Top libraries · main-thread self time')).toBeVisible();
  await expect(page.getByText(/Method stats truncated at top 200 rows · 47 methods untracked/)).toBeVisible();
  await noPageOverflow(page);
  await screenshot(page, info, 'screen-summary');

  // Open Span Timeline -> centre canvas turns into Wide Span Timeline with thread lanes, table & inspector.
  const openBtn = page.getByRole('button', { name: 'Open Span Timeline' });
  if (touch) {
    const box = await openBtn.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await openBtn.click();
  await expect(page.getByRole('region', { name: 'Thread swimlanes' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Span list' })).toBeVisible();
  await expect(page.getByText('Session recording')).toBeVisible();

  // Default #2: Background spans shown by default with dashed styling.
  await expect(page.getByRole('checkbox', { name: /During-visit bg/ })).toBeChecked();
  await expect(page.locator('.sv-span-bar[data-approx="true"]').first()).toBeVisible();

  // Paging: Load next 100 appends page 2 and moves focus to the first newly appended span row.
  const loadMore = page.getByRole('button', { name: 'Load next 100' });
  await expect(loadMore).toBeVisible();
  await loadMore.click();
  await expect(page.getByText(/page 2/)).toBeVisible();
  await expect(page.locator('.sv-table').getByText('HomeFragment.bindBadges')).toBeVisible();
  await expect(page.locator('button[data-span-row-id="501"]')).toBeFocused();

  // Select API span #202 -> Span Inspector shows linked HTTP exchange + primary & secondary actions.
  await page.locator('button[data-span-row-id="202"]').click();
  await expect(page.getByText('Linked HTTP exchange (#42)')).toBeVisible();
  const inspectHttpBtn = page.getByRole('button', { name: 'Inspect HTTP detail' });
  const openNetworkBtn = page.getByRole('button', { name: 'Open in Network' });
  await expect(inspectHttpBtn).toBeVisible();
  await expect(openNetworkBtn).toBeVisible();

  await noPageOverflow(page);
  await screenshot(page, info, 'screen-timeline');

  // Primary action: opens HTTP detail inside Profiler with "← Visit #14".
  await inspectHttpBtn.click();
  await expect(page.getByRole('button', { name: '← Visit #14' })).toBeVisible();
  await expect(page.getByText('https://api.shop.example/v2/catalog/featured?limit=20')).toBeVisible();
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await expect(page.getByText(/Trail Pack 28L/)).toBeVisible();
  await noPageOverflow(page);
  await screenshot(page, info, 'screen-timeline-http-detail');

  // Escape unwind with focus restoration: HTTP detail -> Wide Timeline -> Summary -> Visits list.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Thread swimlanes' })).toBeVisible();
  await expect(page.locator('button[data-span-row-id="202"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Top libraries · main-thread self time')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Timeline', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('list', { name: 'Recorded screen visits' })).toBeVisible();
  await expect(page.locator('button[data-visit-id="14"]')).toBeFocused();

  expect(errors).toEqual([]);
});

test('Profiler Visits empty state renders cleanly without overflow', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/?scenario=screen-timeline&state=empty');
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByText('No screen visits recorded yet')).toBeVisible();
  await noPageOverflow(page);
  await screenshot(page, info, 'screen-visits-empty');
  expect(errors).toEqual([]);
});
