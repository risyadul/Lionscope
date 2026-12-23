import { assertDisclosureTargets } from './reportsDisclosures.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { compareRecordedSessions, formatReadyTimePlain } from '@lionscope/protocol/reports';
import { formatDelta } from '../src/reports/lib/formatDelta.ts';
import { CONTENT_SECURITY_POLICY } from '../../server/src/http/securityHeaders.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CHECKOUT_KEY,
  CUT_ID,
  EARLY_ID,
  IMPORTED_BEFORE_ID,
  NO_CHANGE_AFTER_ID,
  NO_CHANGE_BEFORE_ID,
  PHONE_ID,
  TOO_FEW_VISITS_AFTER_ID,
  TOO_FEW_VISITS_BEFORE_ID,
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildComparableTrio,
  buildImportedBeforeSession,
  buildNoChangePair,
  buildNotEnoughDataPair,
  buildSdkVsAdbStartPair,
} from '../test/reportsCompareFixtures.ts';
import {
  assertNoHorizontalOverflow,
  box,
  buildDashboardDist,
  cleanupTempDirs,
  isTouchLayout,
  makeTempDir,
  reportsLink,
  startReportsServer,
  textContrast,
  trackPageProblems,
  url,
  type RunningServer,
} from './reportsSessionsServer.ts';

let distDir = '';
let shared: RunningServer | null = null;

test.beforeAll(async () => {
  distDir = buildDashboardDist();
  shared = await startReportsServer(distDir, buildAllSessions());
});

test.afterAll(async () => {
  if (shared) await shared.close();
  cleanupTempDirs();
});

const comparable = compareRecordedSessions(buildBeforeSession(), buildAfterSession());
const notComparable = compareRecordedSessions(buildPhoneSessionForSpec(), buildAfterSession());

function buildPhoneSessionForSpec() {
  return buildAllSessions().find((item) => item.header.id === PHONE_ID)!;
}

async function checkHelp(page: Page, label: string, expected: string | RegExp) {
  const trigger = page.getByRole('button', { name: label, exact: true });
  await trigger.click();
  const popup = page.getByRole('dialog', { name: label, exact: true });
  await expect(popup).toBeVisible();
  await expect(popup).toContainText(expected);
  await assertNoHorizontalOverflow(page);
  expect(await page.locator('style').count()).toBe(0);
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
}

async function assertNoDirectionWordsInCompareUi(page: Page) {
  const mainText = (await page.getByRole('main').textContent()) ?? '';
  const headerText = (await page.locator('.report-wrap > header').textContent()) ?? '';
  expect(mainText).not.toMatch(/\b(slower|faster)\b/i);
  for (const popup of await page.getByRole('dialog').all())
    await expect(popup).not.toContainText(/\b(slower|faster)\b/i);
  expect(headerText).not.toMatch(/\b(slower|faster)\b/i);
}

test('Compare renders header pickers, plain answer first, screen table, causes, details, and contrast across projects', async ({
  page,
}) => {
  const problems = await trackPageProblems(page);
  const response = await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
  expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);

  await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
  const header = page.locator('.report-wrap > header');
  await expect(header.getByRole('combobox', { name: 'Before session' })).toContainText('Lantern route check');
  await expect(header.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern route check again',
  );
  await expect(header.getByRole('button', { name: 'Swap before and after' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toHaveCount(0);

  await expect(page.getByRole('heading', { level: 1, name: comparable.verdict.headline })).toBeVisible();
  await expect(page.locator('.figure-hero')).toHaveText('+~0.40 s');
  await expect(page.locator('.compare-metrics .metric-bars')).toHaveCount(3);
  await assertDisclosureTargets(page);
  await checkHelp(page, 'Comparison explanation', 'Pixel 8 (emulator), API 35, Wi-Fi, debuggable build');
  await checkHelp(page, 'Visit counts and versions', '~0.91 s in 2.3.0, ~1.31 s in 2.4.0');
  await checkHelp(page, 'App start calculation', '1.40 s before (+0.50 s). From 3 and 3 cold starts.');
  await checkHelp(page, 'Late frames calculation', '3.0% before (+2.0 pp). From 1,200 and 1,200 frames.');
  await checkHelp(page, 'Reading the bars', 'Time to ready on a typical visit.');
  const verdict = page.getByRole('button', { name: 'Search verdict' });
  const verdictGap = await verdict.evaluate((button) => {
    const icon = button.querySelector(':scope > span > svg')!;
    return icon.getBoundingClientRect().left - icon.previousElementSibling!.getBoundingClientRect().right;
  });
  expect(verdictGap).toBeGreaterThanOrEqual(4);
  await checkHelp(page, 'Search verdict', 'Its times are estimates');

  const table = page.getByRole('region', { name: 'Per-screen comparison' });
  const bodyRows = table.locator('tbody tr');
  await expect(bodyRows).toHaveCount(comparable.screens.length);
  const viewportWidth = page.viewportSize()!.width;
  for (let i = 0; i < comparable.screens.length; i++) {
    const r2 = comparable.screens[i]!;
    const cells = bodyRows.nth(i).locator('th, td');
    await expect(cells.nth(0).getByRole('button', { name: r2.label, exact: true })).toHaveText(r2.label);
    if (r2.before) {
      await expect(cells.nth(2)).toContainText(
        formatReadyTimePlain(r2.before.medianTimeToReadyMs, r2.before.timeToReadyEvidence === 'SUSPECTED'),
      );
    }
    if (r2.after) {
      await expect(cells.nth(3)).toContainText(
        formatReadyTimePlain(r2.after.medianTimeToReadyMs, r2.after.timeToReadyEvidence === 'SUSPECTED'),
      );
    }
    const decided = r2.verdict === 'faster' || r2.verdict === 'slower' || r2.verdict === 'no_real_change';
    await expect(cells.nth(4)).toHaveText(
      decided ? formatDelta(r2.deltaMedianMs, { estimated: r2.isEstimated }) : '–',
    );
    await expect(viewportWidth < 768 ? cells.nth(0) : cells.nth(5)).toContainText(r2.verdictLabel);
  }

  await expect(page.getByRole('heading', { level: 2, name: 'Changed steps' })).toBeVisible();
  await expect(page.getByText('API requests', { exact: true })).toBeVisible();
  await expect(page.getByText('Database queries', { exact: true })).toBeVisible();
  await checkHelp(page, 'Search evidence', /To confirm:/);
  for (const notice of comparable.comparability.notices) {
    await checkHelp(page, 'Comparison notices', notice.message);
  }

  await page.getByRole('button', { name: /Show details/ }).click();
  const technical = page.getByRole('region', { name: 'Technical comparison' });
  await expect(technical.getByRole('row', { name: /App start, cold \(TTID\)/ })).toContainText('+0.50 s');

  if (await isTouchLayout(page)) {
    for (const target of [
      header.getByRole('combobox', { name: 'Before session' }),
      header.getByRole('combobox', { name: 'After session' }),
      header.getByRole('button', { name: 'Swap before and after' }),
      page.getByRole('button', { name: /Show details/ }),
      bodyRows.nth(0).getByRole('button', { name: comparable.screens[0]!.label, exact: true }),
      page.getByRole('button', { name: 'Open screen' }).first(),
    ]) {
      expect((await box(target)).height).toBeGreaterThanOrEqual(44);
    }
  }

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('body')).toHaveCSS(
      'background-color',
      scheme === 'light' ? 'rgb(248, 247, 244)' : 'rgb(11, 11, 13)',
    );
    await assertNoHorizontalOverflow(page);
    expect(await textContrast(page.locator('#answer-heading'))).toBeGreaterThanOrEqual(4.5);
    expect(await textContrast(page.locator('.figure-hero'))).toBeGreaterThanOrEqual(3);
    expect(await textContrast(bodyRows.nth(0).locator('td').nth(3))).toBeGreaterThanOrEqual(4.5);
    expect(
      await textContrast(page.getByRole('button', { name: 'Open screen' }).first()),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      await textContrast(header.getByRole('combobox', { name: 'Before session' })),
    ).toBeGreaterThanOrEqual(4.5);
  }

  expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
  expect(problems).toEqual([]);
});

test('Compare handles all outcomes, SDK vs adb app start, deleted-session link, and 320/390/768/1024/1440 px in light and dark', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'full 5x2 viewport matrix runs once');
  test.setTimeout(90_000);
  const problems = await trackPageProblems(page);
  const noChangeServer = await startReportsServer(distDir, buildNoChangePair({ sameVersion: false }));
  const notEnoughServer = await startReportsServer(distDir, buildNotEnoughDataPair());
  const sdkVsAdbServer = await startReportsServer(distDir, buildSdkVsAdbStartPair());

  try {
    // 1. Real change across 320, 390, 768, 1024, 1440 px (dark + light)
    for (const width of [320, 390, 768, 1024, 1440] as const) {
      await page.setViewportSize({ width, height: width === 768 ? 1024 : width <= 390 ? 844 : 900 });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
        await page.evaluate(() => document.fonts.ready);
        await expect(page.locator('.figure-hero')).toBeVisible();
        await assertNoHorizontalOverflow(page);

        if (width === 390) {
          const heroBox = await box(page.locator('.figure-hero'));
          expect(heroBox.y + heroBox.height).toBeLessThanOrEqual(844);
        }
        await assertDisclosureTargets(page);
        const tableMetrics = await page
          .getByRole('region', { name: 'Per-screen comparison' })
          .evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const clippedCells = Array.from(el.querySelectorAll('th, td')).filter((cell) => {
              const box = cell.getBoundingClientRect();
              return (
                box.width > 0 &&
                box.height > 0 &&
                (box.right > rect.right + 1 || cell.scrollWidth > cell.clientWidth + 1)
              );
            }).length;
            return {
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              clippedCells,
            };
          });
        expect(tableMetrics.scrollWidth).toBeLessThanOrEqual(tableMetrics.clientWidth + 1);
        expect(tableMetrics.clippedCells).toBe(0);
        if (width <= 390) {
          expect(
            (await box(page.getByRole('combobox', { name: 'Before session' }))).height,
          ).toBeGreaterThanOrEqual(44);
          expect(
            (await box(page.getByRole('button', { name: 'Swap before and after' }))).height,
          ).toBeGreaterThanOrEqual(44);
        }
      }
    }

    // 2. Not comparable across 5 widths x 2 themes (plus fair-pair recovery)
    for (const width of [320, 390, 768, 1024, 1440] as const) {
      await page.setViewportSize({ width, height: 900 });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(url(shared!, `menu=compare&before=${PHONE_ID}&after=${AFTER_ID}`));
        await expect(
          page.getByRole('heading', { level: 1, name: 'These two cannot be compared' }),
        ).toBeVisible();
        await expect(page.locator('.compare-metrics')).toHaveCount(0);
        const diffTable = page.getByRole('region', { name: 'What is different' });
        for (const reason of notComparable.comparability.reasons) {
          await expect(diffTable).toContainText(reason.title);
        }
        await assertDisclosureTargets(page);
        const diffMetrics = await diffTable.evaluate((el) => {
          const right = el.getBoundingClientRect().right + 1;
          const clipped = Array.from(el.querySelectorAll('th, td')).some(
            (cell) => cell.getBoundingClientRect().right > right,
          );
          return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, clipped };
        });
        expect(diffMetrics.scrollWidth).toBeLessThanOrEqual(diffMetrics.clientWidth + 1);
        expect(diffMetrics.clipped).toBe(false);
        await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Changed steps' })).toHaveCount(0);
        await assertNoDirectionWordsInCompareUi(page);
        await assertNoHorizontalOverflow(page);
      }
    }
    for (const reason of notComparable.comparability.reasons)
      await checkHelp(page, reason.title + ' explanation', reason.message);
    await page.getByRole('button', { name: 'Compare with Lantern route check · 2.3.0' }).click();
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

    // 3. No real change across 5 widths x 2 themes
    for (const width of [320, 390, 768, 1024, 1440] as const) {
      await page.setViewportSize({ width, height: 900 });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(
          url(noChangeServer, `menu=compare&before=${NO_CHANGE_BEFORE_ID}&after=${NO_CHANGE_AFTER_ID}`),
        );
        await expect(page.getByRole('heading', { level: 1, name: /No real change/ })).toBeVisible();
        await page.getByLabel('Comparison explanation').click();
        await expect(page.getByRole('button', { name: 'open Checkout' })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Changed steps' })).toHaveCount(0);
        await assertNoDirectionWordsInCompareUi(page);
        await assertNoHorizontalOverflow(page);
      }
    }

    // 4. Not enough data across 5 widths x 2 themes
    for (const width of [320, 390, 768, 1024, 1440] as const) {
      await page.setViewportSize({ width, height: 900 });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(
          url(
            notEnoughServer,
            `menu=compare&before=${TOO_FEW_VISITS_BEFORE_ID}&after=${TOO_FEW_VISITS_AFTER_ID}`,
          ),
        );
        await expect(page.getByRole('heading', { level: 1, name: /Not enough data/ })).toBeVisible();
        await expect(page.locator('.compare-metrics .metric-bars')).toHaveCount(0);
        await checkHelp(page, 'Comparison explanation', 'A screen needs 3 timed visits in both sessions.');
        await page.getByRole('button', { name: 'App start calculation' }).click();
        await expect(page.getByText('4.76 s before. 1 cold start in each, needs 3.')).toBeVisible();
        await assertNoDirectionWordsInCompareUi(page);
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Late frames calculation' }).click();
        await expect(page.getByText('3.5% before. Only 400 frames on one side, needs 1,000.')).toBeVisible();
        await assertNoDirectionWordsInCompareUi(page);
        await assertNoHorizontalOverflow(page);
      }
    }

    // 5. App start Not comparable (SDK vs adb)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(sdkVsAdbServer, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    await expect(page.getByRole('main')).toContainText('Not comparable');
    await checkHelp(
      page,
      'App start calculation',
      'Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session.',
    );

    // 6. Link to a deleted session
    for (const width of [390, 1440] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(url(shared!, `menu=compare&before=ses_deleted&after=${AFTER_ID}`));
      await expect(page.getByRole('heading', { level: 1, name: 'Session not found' })).toBeVisible();
      await expect(page.locator('.reports-route').getByRole('status')).toContainText('ses_deleted');
      await assertNoDirectionWordsInCompareUi(page);
      await assertNoHorizontalOverflow(page);
    }
    await page.getByRole('combobox', { name: 'After session' }).click();
    await page.getByRole('option', { name: /Lantern stopped early/ }).click();
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Pick a session to compare with' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Session not found' })).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('before')).toBeNull();
    await expect(page).toHaveURL(new RegExp(`after=${CUT_ID}`));

    await page.goto(url(shared!, `menu=compare&before=ses_deleted&after=${AFTER_ID}`));
    await expect(page.getByRole('heading', { level: 1, name: 'Session not found' })).toBeVisible();
    await page.getByRole('button', { name: 'Compare with Lantern route check · 2.3.0' }).click();
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

    expect(problems).toEqual([]);
  } finally {
    await noChangeServer.close();
    await notEnoughServer.close();
    await sdkVsAdbServer.close();
  }
});

test('never auto-selects an imported copy as default before in the real store', async ({ page }) => {
  const after = buildAfterSession();
  const newerImported = buildImportedBeforeSession(after.header.startedAt + 60_000, {
    startedAt: after.header.startedAt - 60_000,
    endedAt: after.header.startedAt + 540_000,
  });
  const serverWithBaseline = await startReportsServer(distDir, [after, newerImported, buildBeforeSession()]);
  const serverOnlyImported = await startReportsServer(distDir, [after, newerImported]);
  try {
    await page.goto(url(serverWithBaseline, `menu=compare&session=${AFTER_ID}`));
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText(
      'Lantern route check · 2.3.0',
    );
    await expect(page.getByRole('combobox', { name: 'Before session' })).not.toContainText('(copy)');

    await page.goto(url(serverOnlyImported, `menu=compare&session=${AFTER_ID}`));
    await expect(
      page.getByRole('heading', { level: 1, name: 'Pick a session to compare with' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Swap before and after' })).toBeDisabled();
    await page.getByRole('combobox', { name: 'Before session' }).click();
    const importedOpt = page.getByRole('option', { name: /Lantern route check \(copy\)/ });
    await expect(importedOpt).toContainText('Imported copy');
    await importedOpt.click();
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`before=${IMPORTED_BEFORE_ID}`));
  } finally {
    await serverWithBaseline.close();
    await serverOnlyImported.close();
  }
});

test('keyboard traversal reaches pickers, swap, details disclosure, and Open screen with visible focus', async ({
  page,
}) => {
  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

  const tabTo = async (target: ReturnType<Page['locator']>) => {
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      if (await target.evaluate((el) => document.activeElement === el)) return;
    }
    throw new Error('Could not reach target control via Tab');
  };

  for (const control of [
    page.getByRole('combobox', { name: 'Before session' }),
    page.getByRole('button', { name: 'Swap before and after' }),
    page.getByRole('combobox', { name: 'After session' }),
    page.getByRole('button', { name: 'Open screen' }).first(),
    page.getByRole('button', { name: /Show details/ }),
  ]) {
    await tabTo(control);
    const focusIndicator = await control.evaluate((el) => {
      const style = getComputedStyle(el);
      return { outlineStyle: style.outlineStyle, boxShadow: style.boxShadow };
    });
    expect(focusIndicator.outlineStyle !== 'none' || focusIndicator.boxShadow !== 'none').toBe(true);
  }

  const detailsBtn = page.getByRole('button', { name: /Show details/ });
  await detailsBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Technical comparison' })).toBeVisible();

  const swapBtn = page.getByRole('button', { name: 'Swap before and after' });
  await swapBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`before=${AFTER_ID}&after=${BEFORE_ID}`));

  const openCheckout = page.getByRole('button', { name: 'Open screen' }).nth(0);
  await openCheckout.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(new RegExp(`screen=${encodeURIComponent(CHECKOUT_KEY)}`));
  await expect(page.getByRole('heading', { level: 1, name: 'Screens' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Checkout' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page).toHaveURL(new RegExp(`before=${AFTER_ID}&after=${BEFORE_ID}`));
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText(
    'Lantern route check again',
  );
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText('Lantern route check');
});

test('Compare explains same session twice, fewer than two sessions, and is reachable from Sessions by keyboard', async ({
  page,
}) => {
  await page.goto(url(shared!, `menu=compare&before=${CUT_ID}&after=${CUT_ID}`));
  await expect(page.getByRole('heading', { name: 'Pick two different sessions' })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  const server = await startReportsServer(distDir, [buildAfterSession()]);
  try {
    await page.goto(url(server, 'menu=compare'));
    await expect(page.getByRole('heading', { name: 'Compare needs two recorded sessions' })).toBeVisible();
    await page.getByRole('button', { name: 'Open Sessions' }).click();
    await expect(page).toHaveURL(/menu=sessions/);
    await assertNoHorizontalOverflow(page);
  } finally {
    await server.close();
  }
});

test('the Compare menu picks up the session selected in Sessions as after', async ({ page }) => {
  await page.goto(url(shared!, `menu=sessions&session=${CUT_ID}`));
  await (await reportsLink(page, 'Compare')).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText('Lantern stopped early');
});

/** Clicks the header Export on Overview and returns the session id inside the downloaded file. */
async function exportedSessionId(page: Page): Promise<string> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'Download this session' }).click();
  const download = await downloadPromise;
  const saved = path.join(makeTempDir('lionscope-compare-download-'), download.suggestedFilename());
  await download.saveAs(saved);
  return (JSON.parse(readFileSync(saved, 'utf8')) as { header: { id: string } }).header.id;
}

test('the header, Export and the pair follow one after session, also across reload', async ({ page }) => {
  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
  await page.reload();
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();

  await page.getByRole('combobox', { name: 'After session' }).click();
  await page.getByRole('option', { name: /Lantern on a field phone/ }).click();
  await expect(page).toHaveURL(new RegExp(`after=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`session=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`before=${BEFORE_ID}`));
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern on a field phone',
  );
  await expect(page.getByRole('heading', { level: 1, name: 'These two cannot be compared' })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern on a field phone',
  );
  await (await reportsLink(page, 'Overview')).click();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
    'Lantern on a field phone',
  );
  expect(await exportedSessionId(page)).toBe(PHONE_ID);

  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}&session=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern route check again',
  );
  await (await reportsLink(page, 'Overview')).click();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
    'Lantern route check again',
  );
  expect(await exportedSessionId(page)).toBe(AFTER_ID);
  await assertNoHorizontalOverflow(page);
});

test('deleting the compared after session falls back to a real pair, also after reload', async ({ page }) => {
  const server = await startReportsServer(distDir, buildComparableTrio());
  try {
    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await (await reportsLink(page, 'Sessions')).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect(
      page
        .locator('.reports-route')
        .getByRole('status')
        .filter({ hasText: 'Deleted “Lantern route check again”' }),
    ).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`session=${BEFORE_ID}`));
    expect(new URL(page.url()).searchParams.get('before')).toBeNull();

    await (await reportsLink(page, 'Compare')).click();
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Pick two different sessions' })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'After session' })).toContainText('Lantern route check');
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText('Lantern first run');

    await page.reload();
    await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Pick two different sessions' })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText('Lantern first run');
  } finally {
    await server.close();
  }
});

test('a delayed DELETE response never overrides a newer Compare selection', async ({ page }) => {
  const server = await startReportsServer(distDir, buildComparableTrio());
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let deleteSeen = false;
  await page.route(`**/api/reports/sessions/${AFTER_ID}`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleteSeen = true;
    await held;
    return route.continue();
  });
  try {
    await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
    await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
    const deleteResponse = page.waitForResponse(
      (response) => response.request().method() === 'DELETE' && response.url().endsWith(AFTER_ID),
    );
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect.poll(() => deleteSeen).toBe(true);

    await (await reportsLink(page, 'Compare')).click();
    await page.getByRole('combobox', { name: 'Before session' }).click();
    await page.getByRole('option', { name: /Lantern first run/ }).click();
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await page.getByRole('combobox', { name: 'After session' }).click();
    await page.getByRole('option', { name: /Lantern route check ·/ }).click();
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: /No real change/ })).toBeVisible();

    const refreshed = page.waitForResponse((response) => response.url().endsWith('/api/reports/sessions'));
    release();
    expect((await deleteResponse).status()).toBe(200);
    await refreshed;

    await expect(page).toHaveURL(new RegExp(`before=${EARLY_ID}`));
    await expect(page).toHaveURL(new RegExp(`after=${BEFORE_ID}`));
    await expect(page).toHaveURL(new RegExp(`session=${BEFORE_ID}`));
    await expect(page.getByRole('combobox', { name: 'Before session' })).toContainText('Lantern first run');
    await expect(page.getByRole('combobox', { name: 'After session' })).toContainText('Lantern route check');
  } finally {
    await server.close();
  }
});
