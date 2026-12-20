import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  AFTER_ID,
  BEFORE_ID,
  buildAfterSession,
  buildBeforeSession,
} from '../test/reportsCompareFixtures.ts';
import {
  buildMaxSpansDetailsSession,
  MAX_SPANS_SESSION_ID,
  NETWORK_THREAD,
} from '../test/reportsDetailsFixtures.ts';
import {
  assertNoHorizontalOverflow,
  buildDashboardDist,
  cleanupTempDirs,
  startReportsServer,
  trackPageProblems,
  url,
} from './reportsSessionsServer.ts';

const checkout = 'CheckoutShippingAddressSummaryFragment';
const search = 'OrderTrackingSearchByKeywordFragment';

function recordings() {
  const before = buildBeforeSession();
  const after = buildAfterSession();
  for (const session of [before, after]) {
    for (const visit of session.visits) {
      if (visit.label === 'Checkout') visit.label = checkout;
      if (visit.label === 'Search') visit.label = search;
    }
  }
  for (const visit of after.visits) {
    if (visit.label === checkout) visit.timeToReadyConfidence = 'approximate';
  }
  // One outlier pulls Search's mean above Checkout while its median remains lower.
  const outlier = after.visits.find((visit) => visit.label === search)!;
  outlier.timeToReadyMs = 9000;
  outlier.durationMs = 9500;
  outlier.exitMs = outlier.enterMs + outlier.durationMs;
  for (const [index, launch] of after.startups.entries()) {
    launch.launchType = index === 0 ? 'warm' : 'cold';
    launch.ttidMs = 18000;
    launch.ttfdMs = 18500;
    launch.atMs = 500000 + index * 20000;
  }
  const details = buildMaxSpansDetailsSession();
  details.visits[0]!.timeToReadyConfidence = 'approximate';
  const detail = details.details[0]!;
  detail.spansTruncated = true;
  detail.spans.find((span) => span.thread === NETWORK_THREAD)!.thread = 164;
  return [before, after, details];
}

async function capture(page: Page, name: string) {
  await assertNoHorizontalOverflow(page);
  await expect(page.locator('style')).toHaveCount(0);
  const dir = process.env.LIONSCOPE_REPORTS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, name + '.png'), fullPage: true });
}

test('Reports keeps long labels, multi-thread visits and mixed launch types readable', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-dark', 'Explicit desktop and mobile viewport sweep');
  test.setTimeout(60000);
  const server = await startReportsServer(buildDashboardDist(), recordings());
  const problems = await trackPageProblems(page);
  try {
    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    const table = page.getByRole('region', { name: 'Per-screen comparison' });
    await expect(table).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const name of [checkout, search]) {
        const label = table.getByRole('button', { name, exact: true });
        await expect(label).toHaveAttribute('title', name);
        const gap = await label.evaluate((button) => {
          const bar = button.closest('tr')!.querySelector('td svg')!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          return bar.left - range.getBoundingClientRect().right;
        });
        expect(gap).toBeGreaterThan(0);
      }
      await assertNoHorizontalOverflow(page);
    }
    await expect(table.getByText('−~0.70 s')).toBeVisible();
    await capture(page, 'compare-longnames-1440-dark');

    await page.goto(url(server, 'menu=overview&session=' + AFTER_ID));
    const findings = page.locator('[aria-labelledby="findings-heading"]');
    await expect(findings.getByText('App start (cold)')).toBeVisible();
    await expect(findings.getByText('App start (warm)')).toBeVisible();
    const ranking = page.locator('[aria-labelledby="ranking-heading"] a');
    const fractions = await ranking.evaluateAll((links) =>
      links.slice(0, 2).map((link) => {
        const track = link.querySelector('svg.bg-track')!;
        const total = Array.from(track.querySelectorAll(':scope > rect')).reduce(
          (sum, segment) => sum + segment.getBoundingClientRect().width,
          0,
        );
        return total / track.getBoundingClientRect().width;
      }),
    );
    await expect(ranking.nth(0)).toContainText('~1.73 s');
    await expect(ranking.nth(1)).toContainText('~1.33 s');
    expect(fractions[0]).toBeGreaterThan(0.95);
    expect(fractions[1]! / fractions[0]!).toBeCloseTo(1.33 / 1.73);

    await page.goto(url(server, 'menu=screens&session=' + AFTER_ID));
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('#screen-heading')).toHaveText(checkout);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await document.fonts.ready;
      });
      for (const label of [
        page.locator('#screen-heading'),
        page.locator('button[data-row]').filter({ hasText: checkout }),
        page.locator('button[data-row]').filter({ hasText: search }),
      ]) {
        await expect(label.locator('wbr').first()).toBeAttached();
        const words = await label.evaluate((el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const lines: number[] = [];
          const split: string[] = [];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const range = document.createRange();
            range.selectNodeContents(node);
            lines.push(range.getBoundingClientRect().top);
            if (new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size > 1)
              split.push(node.textContent!);
          }
          return { split, lineCount: new Set(lines).size };
        });
        expect(words.split).toEqual([]);
        expect(words.lineCount).toBeGreaterThan(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
      expect(
        await page
          .getByRole('region', { name: 'Screens and actions in this session' })
          .evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
    }
    await capture(page, 'screens-longnames-390-light');

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(url(server, 'menu=screens&details=1&session=' + MAX_SPANS_SESSION_ID));
    const thread = page.getByRole('tree').getByText('thread 164', { exact: true });
    await expect(thread).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      // Resizing replaces the thread label inside the virtual row. Wait on the row itself.
      await expect(page.getByRole('treeitem', { name: /thread 164/ })).toHaveCSS(
        'height',
        width === 390 ? '52px' : '36px',
      );
      expect(await thread.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (width === 390)
        expect(
          await thread.evaluate(
            (el) => el.nextElementSibling!.getBoundingClientRect().left - el.getBoundingClientRect().right,
          ),
        ).toBeGreaterThanOrEqual(8);
      await expect(page.getByText('Select a step')).toBeVisible();
      const scroller = page.locator('.waterfall-scroll');
      expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
      expect(
        await scroller.evaluate(
          (el) =>
            (el.clientHeight - el.firstElementChild!.getBoundingClientRect().height) %
            el.querySelector('[role="treeitem"]')!.getBoundingClientRect().height,
        ),
      ).toBe(0);
    }
    const tiles = page.getByLabel('Technical metrics for this visit').locator('dt');
    await expect(tiles).toHaveCount(5);
    expect(
      new Set(await tiles.evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().top)))
        .size,
    ).toBe(1);
    await capture(page, 'details-3digit-thread-1440-dark');

    await page.goto(url(server, 'menu=sessions&session=' + MAX_SPANS_SESSION_ID));
    const trigger = page.getByRole('button', { name: 'Partial details' });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(trigger).toBeVisible();
      const box = await trigger.boundingBox();
      expect(Math.min(box!.height, box!.width)).toBeGreaterThanOrEqual(44);
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'Partial details' });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Step capture reached the limit');
      await expect(dialog).toBeInViewport({ ratio: 1 });
      if (width === 1440) await capture(page, 'sessions-partial-popover-open-1440-dark');
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
    }
    expect(problems).toEqual([]);
  } finally {
    await server.close();
    cleanupTempDirs();
  }
});
