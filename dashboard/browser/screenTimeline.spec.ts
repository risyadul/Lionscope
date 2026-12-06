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
  const asyncSection = page.getByRole('region', { name: 'Async work during visit' });
  await expect(asyncSection).toBeVisible();
  await expect(asyncSection).toContainText('Async · images');
  await expect(asyncSection).toContainText('8 spans · 1.14 s wall');
  await expect(asyncSection).toContainText('max 1.00 s');
  await expect(asyncSection).toContainText('glide 8 (1.14 s wall)');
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

test('Perfetto API 31+ overlays, non-red IO wait, keyboard strip focus, and Export .pftrace', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.route('**/api/system-trace/cap_api36_1/export.pftrace', async (route) => {
    if (route.request().method() === 'HEAD') {
      await route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '23',
        },
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="lionscope-cap_api36_1.pftrace"',
        'X-Lionscope-Export-Notice':
          'Includes unfiltered other-process trace data (sched, binder, system_server).',
      },
      body: Buffer.from('synthetic-pftrace-bytes'),
    });
  });

  await page.goto('/?scenario=screen-timeline&state=perfetto-api31');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  await expect(page.getByText('Perfetto trace')).toBeVisible();
  await expect(page.getByText('API 36', { exact: true })).toBeVisible();
  await expect(page.getByText(/unfiltered other-process data/i)).toBeVisible();
  await expect(page.getByText('Main thread state · Perfetto')).toBeVisible();
  await expect(page.getByText('Garbage collection · Perfetto')).toBeVisible();

  // Verify IO wait uses a non-red token AND a non-color diagonal hatch pattern.
  const ioCheck = await page.evaluate(() => {
    const swatch = document.querySelector<HTMLElement>('.sv-swatch--io_wait');
    if (!swatch) return null;
    const style = getComputedStyle(swatch);
    const match = style.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    return {
      r: match ? Number(match[1]) : -1,
      g: match ? Number(match[2]) : -1,
      b: match ? Number(match[3]) : -1,
      hasPattern: style.backgroundImage !== 'none',
    };
  });
  expect(ioCheck).not.toBeNull();
  expect(ioCheck!.b).toBeGreaterThan(ioCheck!.r);
  expect(ioCheck!.hasPattern).toBe(true);

  // Trigger Export .pftrace download from Visit Summary.
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /Export \.pftrace/i }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('lionscope-cap_api36_1.pftrace');

  await noPageOverflow(page);
  await screenshot(page, info, 'perfetto-api31-summary');

  // Open Wide Span Timeline and check ruler-aligned strips above main lane.
  await page.getByRole('button', { name: 'Open Span Timeline' }).click();
  const canvas = page.locator('.sv-canvas');
  await expect(canvas.locator('[data-strip="frame-timeline"]')).toBeVisible();
  await expect(canvas.locator('[data-strip="gc"]')).toBeVisible();
  await expect(canvas.locator('[data-strip="main-state"]')).toBeVisible();

  // F1: Timeline header Export button has a visible unfiltered-data notice linked via aria-describedby.
  const timelineExportBtn = canvas.getByRole('button', { name: /Export \.pftrace/i });
  const timelineNoticeId = await timelineExportBtn.getAttribute('aria-describedby');
  expect(timelineNoticeId).toBeTruthy();
  const timelineNotice = canvas.locator(`#${timelineNoticeId}`);
  await expect(timelineNotice).toBeVisible();
  await expect(timelineNotice).toContainText(/unfiltered other-process data/i);

  const timelineDownloadPromise = page.waitForEvent('download');
  await timelineExportBtn.click();
  const timelineDownload = await timelineDownloadPromise;
  expect(timelineDownload.suggestedFilename()).toBe('lionscope-cap_api36_1.pftrace');

  const stripOrder = await canvas.evaluate((root) =>
    Array.from(root.querySelectorAll('.sv-gantt-grid > .sv-swimlane')).map(
      (el) => el.getAttribute('data-strip') ?? 'thread',
    ),
  );
  expect(stripOrder.slice(0, 4)).toEqual(['frame-timeline', 'gc', 'main-state', 'thread']);

  // Roving tabindex keyboard navigation across FrameTimeline jank markers.
  const firstFtBtn = canvas.locator('[data-strip="frame-timeline"] button[data-strip-idx="0"]');
  const secondFtBtn = canvas.locator('[data-strip="frame-timeline"] button[data-strip-idx="1"]');
  await firstFtBtn.focus();
  await page.keyboard.press('ArrowRight');
  await expect(secondFtBtn).toBeFocused();
  await secondFtBtn.click();
  await expect(canvas.locator('.sv-perfetto-detail')).toContainText('Frame #4038');

  await noPageOverflow(page);
  await screenshot(page, info, 'perfetto-api31-timeline');
  expect(errors).toEqual([]);
});

test('Perfetto API 29-30 renders CPU frames strip, FrameMetrics note, and slow CPU phases', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/?scenario=screen-timeline&state=perfetto-api29');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  await expect(page.getByText('API 29 · CPU frames')).toBeVisible();
  await expect(page.getByText(/Slow CPU frame phases · > 16\.67 ms \(est\.\)/i)).toBeVisible();
  const jankKpi = page.locator('.sv-kpi').filter({ hasText: 'Jank · FrameMetrics' });
  await expect(jankKpi).toHaveAttribute('data-confidence', 'measured');
  await noPageOverflow(page);

  await page.getByRole('button', { name: 'Open Span Timeline' }).click();
  const canvas = page.locator('.sv-canvas');
  await expect(canvas.locator('[data-strip="frame-timeline"]')).toHaveCount(0);
  await expect(canvas.locator('[data-strip="cpu-frames"]')).toBeVisible();
  await expect(canvas.locator('.sv-notice-strip--api29')).toContainText('FrameMetrics counts jank');
  await expect(canvas.getByRole('button', { name: /Export \.pftrace/i })).toBeVisible();
  await noPageOverflow(page);
  await screenshot(page, info, 'perfetto-api29-timeline');
  expect(errors).toEqual([]);
});

test('Perfetto empty states: optional capture on API 36 and SDK-only unavailable on API 28', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  // No-trace on API 36
  await page.goto('/?scenario=screen-timeline');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  await expect(page.getByText('System trace · Optional')).toBeVisible();
  const captureBtn = page.getByRole('button', { name: /Capture trace/i });
  await expect(captureBtn).toBeVisible();
  await expect(page.getByRole('button', { name: /Export \.pftrace/i })).toHaveCount(0);
  await captureBtn.click();
  await expect(page.getByRole('button', { name: /Stop trace/i })).toBeVisible();
  await noPageOverflow(page);

  await page.getByRole('button', { name: 'Open Span Timeline' }).click();
  await expect(page.locator('.sv-canvas [data-strip]')).toHaveCount(0);
  await noPageOverflow(page);

  // API 28 SDK-only: capture and export both hidden
  await page.goto('/?scenario=screen-timeline&state=perfetto-api28');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  await expect(page.getByText('System trace · Unavailable')).toBeVisible();
  await expect(page.getByText('API 28 · SDK-only')).toBeVisible();
  await expect(page.getByRole('button', { name: /Capture trace/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Export \.pftrace/i })).toHaveCount(0);
  await noPageOverflow(page);
  await screenshot(page, info, 'perfetto-api28-summary');
  expect(errors).toEqual([]);
});

test('Perfetto approximate and truncated findings are visually distinct without overflow', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/?scenario=screen-timeline&state=perfetto-approx');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  await expect(page.getByText('Wall-clock approx')).toBeVisible();
  await expect(page.getByText('Truncated', { exact: true })).toBeVisible();
  await expect(page.getByText('Lower bound').first()).toBeVisible();

  const approxKpi = page.locator('.sv-kpi[data-confidence="approximate"]').first();
  await expect(approxKpi).toBeVisible();
  await expect(approxKpi).toContainText('~');
  const borderStyle = await approxKpi.evaluate((el) => getComputedStyle(el).borderTopStyle);
  expect(borderStyle).toBe('dashed');

  await noPageOverflow(page);
  await page.getByRole('button', { name: 'Open Span Timeline' }).click();
  const canvas = page.locator('.sv-canvas');
  await expect(canvas.getByText(/wall-clock fallback \(approximate\)/i)).toBeVisible();
  await expect(canvas.getByText(/truncated before visit end/i)).toBeVisible();
  await noPageOverflow(page);
  await screenshot(page, info, 'perfetto-approx-timeline');
  expect(errors).toEqual([]);
});

test('Async work section renders approximate badge and mixed heading without overflow (#127)', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/?scenario=screen-timeline&state=async-approx');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('button[data-visit-id="14"]').click();

  const asyncSection = page.getByRole('region', { name: 'Async work during visit' });
  await expect(asyncSection).toBeVisible();
  await expect(asyncSection).toHaveAttribute('data-confidence', 'approximate');
  const heading = asyncSection.locator('h3');
  const approxBadge = asyncSection.locator('.sv-tag--approx');
  await expect(heading).toHaveText('Async · images & other');
  await expect(approxBadge).toHaveText('approx');
  // The approx badge must stay on the heading row rather than wrapping onto its own line.
  const headingBox = await heading.boundingBox();
  const badgeBox = await approxBadge.boundingBox();
  expect(headingBox).not.toBeNull();
  expect(badgeBox).not.toBeNull();
  expect(Math.abs(badgeBox!.y - headingBox!.y)).toBeLessThan(headingBox!.height);
  await expect(asyncSection).toContainText('9 spans (1.28 s wall · max 980 ms)');
  await expect(asyncSection).toContainText('coil 7 (1.12 s wall)');
  await expect(asyncSection).toContainText('sdk 2 (360 ms wall)');

  await noPageOverflow(page);
  await screenshot(page, info, 'async-approx-summary');
  expect(errors).toEqual([]);
});
