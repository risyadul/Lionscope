import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { compareRecordedSessions, formatMsPlain, formatSignedDeltaPlain } from '@lionscope/protocol/reports';
import { AFTER_ID, BEFORE_ID, CUT_ID, PHONE_ID } from '../test/reportsCompareFixtures.ts';
import {
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildComparableTrio,
  buildPhoneSession,
} from '../test/reportsCompareFixtures.ts';
import {
  assertNoHorizontalOverflow,
  buildDashboardDist,
  cleanupTempDirs,
  makeTempDir,
  shoot,
  shouldShoot,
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
const notComparable = compareRecordedSessions(buildAfterSession(), buildPhoneSession());

test('Compare renders the R2 comparison of a comparable pair at every width and theme', async ({
  page,
}, info) => {
  const problems = await trackPageProblems(page);
  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByRole('heading', { level: 1, name: 'Compare build 2.3.0 → 2.4.0' })).toBeVisible();
  // A shared compare link selects its "after" session in the URL while Compare owns its own pickers.
  await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toHaveCount(0);
  await expect(page.getByText('Same recording conditions')).toBeVisible();
  await expect(page.getByText(comparable.verdict.headline)).toBeVisible();
  for (const notice of comparable.comparability.notices) {
    await expect(page.getByText(notice.message, { exact: false })).toBeVisible();
  }

  const table = page.getByRole('region', { name: 'Per-screen comparison' });
  const bodyRows = table.locator('tbody tr');
  await expect(bodyRows).toHaveCount(comparable.screens.length);
  for (let i = 0; i < comparable.screens.length; i++) {
    const r2 = comparable.screens[i]!;
    const cells = bodyRows.nth(i).locator('th, td');
    await expect(cells.nth(0)).toHaveText(r2.label);
    if (r2.before) await expect(cells.nth(1)).toContainText(formatMsPlain(r2.before.medianTimeToReadyMs));
    if (r2.after) await expect(cells.nth(1)).toContainText(formatMsPlain(r2.after.medianTimeToReadyMs));
    const decided = r2.verdict === 'faster' || r2.verdict === 'slower' || r2.verdict === 'no_real_change';
    await expect(cells.nth(2)).toHaveText(decided ? formatSignedDeltaPlain(r2.deltaMedianMs) : '—');
    await expect(cells.nth(3)).toContainText(r2.verdictLabel);
  }

  const tiles = page.getByRole('group', { name: 'Comparison highlights' }).locator('.r-cmp-tile');
  await expect(tiles).toHaveCount(5);
  await expect(tiles.nth(0)).toContainText('Search');
  await expect(tiles.nth(0)).toContainText('+0.40 s');
  await expect(tiles.nth(1)).toContainText('−0.70 s');
  await expect(tiles.nth(3)).toContainText('App start (cold)');
  await expect(tiles.nth(3)).toContainText('+0.50 s');

  for (const driver of comparable.measuredDrivers) {
    await expect(page.getByText(driver.summary.replace(`${driver.screenLabel}: `, ''))).toBeVisible();
  }
  for (const driver of comparable.suspectedDrivers) {
    await expect(page.getByText(driver.summary.replace(`${driver.screenLabel}: `, ''))).toBeVisible();
    await expect(page.getByText(`What would confirm it: ${driver.confirmNote}`)).toBeVisible();
  }
  await expect(page.getByText(/Not offered as a fair before/)).toBeVisible();
  await expect(
    page.getByText(/“Lantern stopped early” \(interrupted, so its data is incomplete\)/),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Show details' }).click();
  const technical = page.getByRole('region', { name: 'Technical comparison' });
  await expect(technical.getByRole('row', { name: /App start \(cold\) · median TTID/ })).toContainText(
    '+0.50 s',
  );

  const viewportWidth = page.viewportSize()!.width;
  if (viewportWidth < 760) {
    const scroll = await table.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
  }
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await assertNoHorizontalOverflow(page);
    expect(await textContrast(bodyRows.nth(0).locator('.r-cmp-delta'))).toBeGreaterThanOrEqual(4.5);
    expect(await textContrast(bodyRows.nth(1).locator('.r-cmp-delta'))).toBeGreaterThanOrEqual(4.5);
    for (let i = 0; i < 4; i++) {
      expect(await textContrast(bodyRows.nth(i).locator('.r-status-chip'))).toBeGreaterThanOrEqual(4.5);
    }
    if (shouldShoot(viewportWidth, info.project.name))
      await shoot(page, `compare-${scheme}-${viewportWidth}.png`);
  }
  expect(problems).toEqual([]);
});

test('Compare names every reason and shows no per-screen verdicts for a not-comparable pair', async ({
  page,
}, info) => {
  await page.goto(url(shared!, `menu=compare&before=${AFTER_ID}&after=${PHONE_ID}`));
  const banner = page.getByRole('alert');
  await expect(banner).toContainText('Not comparable');
  for (const reason of notComparable.comparability.reasons) {
    await expect(banner).toContainText(reason.title);
    await expect(banner).toContainText(reason.message);
  }
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Comparison highlights' })).toHaveCount(0);
  await expect(page.getByText('Why it changed')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  const width = page.viewportSize()!.width;
  if (shouldShoot(width, info.project.name)) {
    const scheme = await page.evaluate(() =>
      window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    );
    await shoot(page, `compare-not-comparable-${scheme}-${width}.png`);
  }

  await page.goto(url(shared!, `menu=compare&before=${CUT_ID}&after=${CUT_ID}`));
  await expect(page.getByRole('heading', { name: 'Pick two different sessions' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test('Compare explains that it needs two sessions and is reachable from Sessions by keyboard', async ({
  page,
}) => {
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
  await page.getByRole('button', { name: 'Compare', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText('Lantern stopped early');
});

/** Clicks the header Export and returns the session id inside the downloaded file. */
async function exportedSessionId(page: Page): Promise<string> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'Download this session' }).click();
  const download = await downloadPromise;
  const saved = path.join(makeTempDir('lionscope-compare-download-'), download.suggestedFilename());
  await download.saveAs(saved);
  return (JSON.parse(readFileSync(saved, 'utf8')) as { header: { id: string } }).header.id;
}

test('the header, Export and the pair follow one after session, also across reload (review finding 1)', async ({
  page,
}) => {
  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
  await page.reload();
  await expect(page.getByText('Same recording conditions')).toBeVisible();

  // Picking After session updates ?after= and ?session=; Compare omits the single-session SessionHeader.
  await page.getByRole('combobox', { name: 'After session' }).click();
  await page.getByRole('option', { name: /Lantern on a field phone/ }).click();
  await expect(page).toHaveURL(new RegExp(`after=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`session=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`before=${BEFORE_ID}`));
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern on a field phone',
  );
  await expect(page.locator('.r-cmp-side').nth(1)).toContainText('Lantern on a field phone');

  await page.reload();
  await expect(page.getByRole('combobox', { name: 'After session' })).toContainText(
    'Lantern on a field phone',
  );
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
    'Lantern on a field phone',
  );
  expect(await exportedSessionId(page)).toBe(PHONE_ID);

  // A link whose session disagrees with its after is normalized to the after session.
  await page.goto(url(shared!, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}&session=${PHONE_ID}`));
  await expect(page).toHaveURL(new RegExp(`session=${AFTER_ID}`));
  await expect(page.locator('.r-cmp-side').nth(1)).toContainText('Lantern route check again');
  await page.getByRole('button', { name: 'Overview' }).click();
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
    'Lantern route check again',
  );
  expect(await exportedSessionId(page)).toBe(AFTER_ID);
  await assertNoHorizontalOverflow(page);
});

test('deleting the compared after session falls back to a real pair, also after reload (fix round 2, finding 1)', async ({
  page,
}) => {
  const server = await startReportsServer(distDir, buildComparableTrio());
  try {
    await page.goto(url(server, `menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`));
    await expect(page.getByText('Same recording conditions')).toBeVisible();
    await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Deleted “Lantern route check again”' }),
    ).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`session=${BEFORE_ID}`));
    expect(new URL(page.url()).searchParams.get('before')).toBeNull();

    await page.getByRole('button', { name: 'Compare', exact: true }).click();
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
