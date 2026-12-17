import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { analyzeRecordedSession, formatMsPlain, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY } from '../../server/src/http/securityHeaders.ts';
import { AFTER_ID, BEFORE_ID, CUT_ID, PHONE_ID } from '../test/reportsSessionsFixtures.ts';
import { buildAfterSession, buildAllSessions, buildBeforeSession } from '../test/reportsSessionsFixtures.ts';
import {
  assertNoHorizontalOverflow,
  box,
  buildDashboardDist,
  cleanupTempDirs,
  isTouchLayout,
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

const afterAnalysis = analyzeRecordedSession(buildAfterSession());

test('Sessions lists the real store with R2 facts at every width and theme without overflow', async ({
  page,
}, info) => {
  const problems = await trackPageProblems(page);
  const response = await page.goto(url(shared!, `menu=sessions&session=${AFTER_ID}`));
  expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);

  const table = page.getByRole('region', { name: 'Recorded sessions' });
  await expect(table.locator('tbody tr')).toHaveCount(4);
  await expect(page.getByText(/^4 recordings · .* of 256\.0 MiB used · Recorder ready$/)).toBeVisible();
  const rows = table.locator('tbody tr');
  await expect(rows.nth(0)).toContainText('Lantern on a field phone');
  await expect(rows.nth(0)).toContainText('Not comparable');
  await expect(rows.nth(0)).toContainText('Emulator vs physical device');
  await expect(rows.nth(1)).toContainText('Kept');
  await expect(rows.nth(1)).toContainText('2.4.0 (240)');
  await expect(rows.nth(1)).toContainText('Selected');
  await expect(rows.nth(2)).toContainText('Comparable');
  await expect(rows.nth(3)).toContainText('Interrupted');

  await expect(page.getByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeVisible();
  await expect(page.getByText(afterAnalysis.headline, { exact: true })).toBeVisible();
  const slowest = page.getByRole('list', { name: /Slowest screens by median/ }).getByRole('listitem');
  const expectedSlowest = afterAnalysis.screens.filter((s) => s.medianTimeToReadyMs !== null).slice(0, 3);
  await expect(slowest).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await expect(slowest.nth(i)).toContainText(expectedSlowest[i]!.label);
    await expect(slowest.nth(i)).toContainText(formatMsPlain(expectedSlowest[i]!.medianTimeToReadyMs));
  }
  await page.getByRole('button', { name: 'Show details' }).click();
  await expect(page.getByRole('region', { name: 'Session details' })).toContainText(AFTER_ID);

  const viewportWidth = page.viewportSize()!.width;
  if (viewportWidth < 1100) {
    const scroll = await table.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
  }
  if (await isTouchLayout(page)) {
    for (const name of ['Open its overview', 'Keep', 'Rename', 'Export', 'Delete', 'Import session']) {
      const target = page.getByRole('button', { name: name === 'Keep' ? 'Unkeep' : name, exact: true });
      expect((await box(target)).height).toBeGreaterThanOrEqual(44);
    }
  }

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('body')).toHaveCSS(
      'background-color',
      scheme === 'light' ? 'rgb(239, 241, 244)' : 'rgb(20, 20, 20)',
    );
    await assertNoHorizontalOverflow(page);
    expect(
      await textContrast(page.getByRole('button', { name: 'Delete', exact: true })),
    ).toBeGreaterThanOrEqual(4.5);
    expect(await textContrast(rows.nth(3).locator('.r-status-chip').first())).toBeGreaterThanOrEqual(4.5);
    expect(await textContrast(rows.nth(2).locator('.r-status-chip').last())).toBeGreaterThanOrEqual(4.5);
    if (shouldShoot(viewportWidth, info.project.name))
      await shoot(page, `sessions-${scheme}-${viewportWidth}.png`);
  }

  expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
  expect(problems).toEqual([]);
});

test('the keyboard reaches row selection, the delete confirm and Escape with focus return', async ({
  page,
}) => {
  await page.goto(url(shared!, `menu=sessions&session=${AFTER_ID}`));
  const table = page.getByRole('region', { name: 'Recorded sessions' });
  const cutRow = table.getByRole('button', { name: /Lantern stopped early/ });
  await cutRow.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`session=${CUT_ID}`));
  await expect(page.getByRole('heading', { level: 2, name: 'Lantern stopped early' })).toBeVisible();
  await expect(page.locator('.r-sess-detail-head .r-status-chip')).toHaveText('Interrupted');

  const detailsToggle = page.getByRole('button', { name: /Show details/ });
  await detailsToggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Session details' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Hide details/ })).toBeVisible();

  const deleteButton = page.getByRole('button', { name: 'Delete', exact: true });
  await deleteButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  await expect(table.locator('tbody tr')).toHaveCount(4);
});

test('export, import, rename, keep and delete round-trip through the real store', async ({ page }, info) => {
  test.skip(
    info.project.name !== 'mouse-light' && info.project.name !== 'phone-dark',
    'one mouse and one phone run',
  );
  const server = await startReportsServer(distDir, [buildBeforeSession(), buildAfterSession()]);
  const downloadDir = makeTempDir('lionscope-sessions-download-');
  try {
    await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
    const table = page.getByRole('region', { name: 'Recorded sessions' });
    await expect(table.locator('tbody tr')).toHaveCount(2);

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('Lantern-route-check-again.lionscope-session.json');
    const saved = path.join(downloadDir, download.suggestedFilename());
    await download.saveAs(saved);
    const exported = JSON.parse(readFileSync(saved, 'utf8')) as RecordedSessionV1;
    expect(exported.header.id).toBe(AFTER_ID);
    expect(exported.visits.length).toBe(buildAfterSession().visits.length);
    await expect(
      page.getByText('Exported as Lantern-route-check-again.lionscope-session.json.'),
    ).toBeVisible();

    const input = page.getByTestId('session-import-input');
    await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not json') });
    await expect(page.getByRole('alert').filter({ hasText: '"notes.txt" is not JSON' })).toBeVisible();
    await input.setInputFiles({
      name: 'broken.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ header: { id: 'x' } })),
    });
    await expect(
      page.getByRole('alert').filter({ hasText: 'is not a valid Lionscope session' }),
    ).toBeVisible();

    await input.setInputFiles(saved);
    await expect(page.getByText('Imported "Lantern route check again" as a new session.')).toBeVisible();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(page).not.toHaveURL(new RegExp(`session=${AFTER_ID}`));
    const importedId = new URL(page.url()).searchParams.get('session')!;
    expect(importedId).toMatch(/^ses_/);

    await page.getByRole('button', { name: 'Rename' }).click();
    await page.getByRole('textbox', { name: 'Session name' }).fill('Imported Lantern copy');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Imported Lantern copy' })).toBeVisible();
    await expect(table.getByRole('button', { name: /Imported Lantern copy/ })).toBeVisible();

    // The exported file carried `kept: true`, so the imported copy starts kept.
    await expect(page.getByRole('button', { name: 'Unkeep' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Unkeep' }).click();
    await expect(page.getByRole('button', { name: 'Keep', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(table.getByRole('row', { name: /Imported Lantern copy/ })).not.toContainText('Kept');
    await page.getByRole('button', { name: 'Keep', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unkeep' })).toHaveAttribute('aria-pressed', 'true');
    await expect(table.getByRole('row', { name: /Imported Lantern copy/ })).toContainText('Kept');

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect(page.getByText('Deleted "Imported Lantern copy".')).toBeFocused();
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(page).not.toHaveURL(new RegExp(`session=${importedId}`));
    await assertNoHorizontalOverflow(page);
  } finally {
    await server.close();
  }
});

test('deleting the last session clears the selection and shows the empty state (review finding 2)', async ({
  page,
}) => {
  const server = await startReportsServer(distDir, [buildAfterSession()]);
  try {
    await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect(page.getByText('Deleted "Lantern route check again".')).toBeFocused();
    await expect(page.getByText(/^No recorded sessions yet\./)).toBeVisible();
    await expect(page.getByText('Session not found')).toHaveCount(0);
    await expect(page.getByText(/^0 recordings/)).toBeVisible();
    expect(new URL(page.url()).searchParams.get('session')).toBeNull();
    await assertNoHorizontalOverflow(page);

    await page.reload();
    await expect(page.getByText(/^No recorded sessions yet\./)).toBeVisible();
    await expect(page.getByText('Session not found')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('session')).toBeNull();
  } finally {
    await server.close();
  }
});

test('a delayed DELETE response keeps the session picked meanwhile (fix round 2, finding 2)', async ({
  page,
}) => {
  const server = await startReportsServer(distDir, buildAllSessions());
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let deleteSeen = false;
  await page.route(`**/api/reports/sessions/${AFTER_ID}`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleteSeen = true;
    await held;
    // The real store commits the delete only now, so the response arrives after the new selection.
    return route.continue();
  });
  try {
    await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    const deleteResponse = page.waitForResponse(
      (response) => response.request().method() === 'DELETE' && response.url().endsWith(AFTER_ID),
    );
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect.poll(() => deleteSeen).toBe(true);

    const table = page.getByRole('region', { name: 'Recorded sessions' });
    await table.getByRole('button', { name: /Lantern on a field phone/ }).click();
    await page.getByRole('button', { name: 'Overview', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`menu=overview&session=${PHONE_ID}`));

    // Nothing above refetches the listing, so the next listing response is the refresh after the late delete.
    const refreshed = page.waitForResponse((response) => response.url().endsWith('/api/reports/sessions'));
    release();
    expect((await deleteResponse).status()).toBe(200);
    await refreshed;
    await expect(page).toHaveURL(new RegExp(`menu=overview&session=${PHONE_ID}`));
    expect(new URL(page.url()).searchParams.get('session')).not.toBe(BEFORE_ID);
    await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
      'Lantern on a field phone',
    );

    await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Recorded sessions' }).locator('tbody tr')).toHaveCount(3);
    await expect(page).toHaveURL(new RegExp(`session=${PHONE_ID}`));
  } finally {
    await server.close();
  }
});
