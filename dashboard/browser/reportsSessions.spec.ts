import { assertDisclosureTargets } from './reportsDisclosures.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  REPORT_STATUS_LABELS,
  analyzeRecordedSession,
  formatMsPlain,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY } from '../../server/src/http/securityHeaders.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  IMPORTED_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildImportedSession,
} from '../test/reportsSessionsFixtures.ts';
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
  shared = await startReportsServer(distDir, [buildImportedSession(), ...buildAllSessions()]);
});

test.afterAll(async () => {
  if (shared) await shared.close();
  cleanupTempDirs();
});

const afterAnalysis = analyzeRecordedSession(buildAfterSession());

test('Sessions lists the real store with imported marker, R2 facts, contrast, and zero overflow across projects', async ({
  page,
}) => {
  const problems = await trackPageProblems(page);
  const response = await page.goto(url(shared!, `menu=sessions&session=${AFTER_ID}`));
  expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);

  const header = page.locator('.report-wrap > header');
  await expect(header).toContainText('5 of 30 sessions');
  await expect(header).toContainText(
    'When this is full, the oldest one you have not kept is removed first: “Lantern stopped early”.',
  );

  const table = page.getByRole('region', { name: 'Recorded sessions' });
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(5);

  const phoneRow = rows.filter({ hasText: 'Lantern on a field phone' });
  const afterRow = rows.filter({ hasText: 'Lantern route check again' });
  const cutRow = rows.filter({ hasText: 'Lantern stopped early' });
  const importedRow = rows.filter({ hasText: 'Imported' });
  await expect(afterRow).toContainText('Kept');
  await expect(cutRow).toContainText('Interrupted');
  await expect(importedRow).toContainText('Imported');

  const viewportWidth = page.viewportSize()!.width;
  if (viewportWidth >= 768) {
    await expect(phoneRow).toContainText('No: different phone or emulator, model, Android, network');
    await expect(afterRow.getByTitle('2.4.0 debug')).toHaveText('2.4.0');
    await expect(afterRow.getByRole('img', { name: 'Selected' })).toBeVisible();
    await expect(importedRow.getByRole('img', { name: 'Yes' })).toBeVisible();
  }

  await expect(page.getByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeVisible();
  await assertDisclosureTargets(page);
  await expect(page.getByRole('list', { name: 'Slowest screens by median time to ready' })).toBeHidden();
  await page.getByLabel('Session summary').click();
  const slowCount = afterAnalysis.screens.reduce((sum, s) => sum + s.slowVisitCount, 0);
  await expect(afterRow.getByRole('img', { name: new RegExp('^' + slowCount + ' slow of ') })).toBeVisible();
  await expect(page.getByText(afterAnalysis.headline, { exact: true })).toBeVisible();
  const slowest = page
    .getByRole('list', { name: 'Slowest screens by median time to ready' })
    .getByRole('listitem');
  const expectedSlowest = afterAnalysis.screens.filter((s) => s.medianTimeToReadyMs !== null).slice(0, 3);
  await expect(slowest).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    const item = expectedSlowest[i]!;
    await expect(slowest.nth(i)).toContainText(item.label);
    await expect(slowest.nth(i)).toContainText(REPORT_STATUS_LABELS[item.status]);
    await expect(slowest.nth(i)).toContainText(
      formatMsPlain(item.medianTimeToReadyMs, { estimated: item.timeToReadyEvidence !== 'MEASURED' }),
    );
  }

  // Open Everything recorded about it and verify Imported row appears on the imported session.
  await page.getByRole('button', { name: 'Everything recorded about it' }).click();
  await expect(page.locator('#session-panel')).toContainText(AFTER_ID);
  await importedRow.getByRole('button').click();
  await expect(page).toHaveURL(new RegExp(`session=${IMPORTED_ID}`));
  await expect(page.locator('#session-panel')).toContainText(
    'It keeps the name and start time of the original.',
  );
  await page.getByRole('button', { name: 'Everything recorded about it' }).click();
  await expect(page.locator('#session-panel dl')).toContainText('Imported');

  if (await isTouchLayout(page)) {
    for (const target of [
      page.getByRole('button', { name: 'Import a session' }),
      page.getByRole('button', { name: 'Open overview' }),
      page.getByRole('button', { name: 'Rename' }),
      page.getByRole('button', { name: 'Export' }),
      page.getByRole('button', { name: 'Delete this session…' }),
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
    expect(
      await textContrast(page.getByRole('button', { name: 'Delete this session…' })),
    ).toBeGreaterThanOrEqual(4.5);
    expect(await textContrast(page.getByRole('button', { name: 'Open overview' }))).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(await textContrast(importedRow.getByText('Imported', { exact: true }))).toBeGreaterThanOrEqual(
      4.5,
    );
  }

  expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
  expect(problems).toEqual([]);
});

test('fits 320, 390, 768, 1024, and 1440 px in dark and light with Recorder off in header and storage-full alert', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'full 5x2 viewport sweep runs once');
  const problems = await trackPageProblems(page);
  const keptAll = [
    buildAfterSession(),
    ...buildAllSessions()
      .slice(0, 1)
      .map((s) => ({
        ...s,
        header: { ...s.header, kept: true },
      })),
  ];
  const server = await startReportsServer(distDir, keptAll, {
    recorder: { enabled: false, recording: false, activeSessionId: null, notice: null },
  });
  await page.route('**/api/reports/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { limits: { maxStoredSessions: number } };
    body.limits.maxStoredSessions = keptAll.length;
    return route.fulfill({ response, json: body });
  });
  try {
    for (const width of [320, 390, 768, 1024, 1440] as const) {
      await page.setViewportSize({ width, height: 900 });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
        await page.evaluate(() => document.fonts.ready);

        // Recorder off sits inside <header> only (never in <aside>) with >= 4.5:1 contrast.
        const recorderButtons = page.getByRole('button', { name: 'Recorder off' });
        await expect(recorderButtons).toHaveCount(1);
        expect(
          await recorderButtons.evaluate((el) => Boolean(el.closest('header')) && !el.closest('aside')),
        ).toBe(true);
        expect(await textContrast(recorderButtons)).toBeGreaterThanOrEqual(4.5);

        const fullAlert = page.getByRole('alert').filter({ hasText: 'New sessions cannot be saved' });
        await expect(fullAlert).toBeVisible();
        await expect(page.locator('.report-wrap > header')).toContainText('2 of 2 sessions');
        expect(await textContrast(fullAlert)).toBeGreaterThanOrEqual(4.5);
        await assertNoHorizontalOverflow(page);

        await assertDisclosureTargets(page);
        const storageBox = await box(page.locator('header summary[aria-label="Storage usage"]'));
        const recorderBox = await box(recorderButtons);
        const importButton = page.getByRole('button', { name: 'Import a session' });
        const importBox = await box(importButton);
        if (width === 320) {
          expect(storageBox.y + storageBox.height).toBeLessThanOrEqual(recorderBox.y + 1);
          expect(storageBox.y + storageBox.height).toBeLessThanOrEqual(importBox.y + 1);
          if (scheme === 'dark') {
            await recorderButtons.click();
            await expect(page.getByText(/--allow-session-recording/)).toBeVisible();
            await assertNoHorizontalOverflow(page);
            await page.keyboard.press('Escape');
          }
        }
        if (width <= 390) {
          expect(recorderBox.height).toBeGreaterThanOrEqual(44);
          expect(importBox.height).toBeGreaterThanOrEqual(44);
        }
      }
    }
    await page.getByRole('button', { name: 'Recorder off' }).click();
    await expect(page.getByText(/--allow-session-recording/)).toBeVisible();
    expect(problems).toEqual([]);
  } finally {
    await server.close();
  }
});

test('the keyboard reaches row selection, details disclosure, rename, and delete dialog with focus return', async ({
  page,
}) => {
  await page.goto(url(shared!, `menu=sessions&session=${AFTER_ID}`));
  const table = page.getByRole('region', { name: 'Recorded sessions' });
  const afterBtn = table.getByRole('button', { name: 'Lantern route check again' });
  await afterBtn.focus();
  const focusOutline = await afterBtn.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(focusOutline).not.toBe('none');

  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(new RegExp(`session=${IMPORTED_ID}`));
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(new RegExp(`session=${BEFORE_ID}`));
  await expect(page.getByRole('heading', { level: 2, name: 'Lantern route check' })).toBeVisible();

  const detailsToggle = page.getByRole('button', { name: 'Everything recorded about it' });
  await detailsToggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-panel dl')).toContainText(BEFORE_ID);

  const renameButton = page.getByRole('button', { name: 'Rename' });
  await renameButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Session name' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(renameButton).toBeFocused();

  const deleteButton = page.getByRole('button', { name: 'Delete this session…' });
  await deleteButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  await expect(table.locator('tbody tr')).toHaveCount(5);
});

test('export, import with real imported marker, rename, keep switch, and delete round-trip through the real store', async ({
  page,
}, info) => {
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
    expect(exported.header.importedAt).toBeUndefined();
    expect(exported.visits.length).toBe(buildAfterSession().visits.length);
    await expect(
      page.getByText('Exported as Lantern-route-check-again.lionscope-session.json.'),
    ).toBeVisible();

    const input = page.getByTestId('session-import-input');
    await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not json') });
    await expect(page.getByRole('alert').filter({ hasText: '“notes.txt” was not imported' })).toBeVisible();
    await input.setInputFiles({
      name: 'broken.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ header: { id: 'x' } })),
    });
    await expect(
      page.getByRole('alert').filter({ hasText: 'is not a valid Lionscope session' }),
    ).toBeVisible();

    await input.setInputFiles(saved);
    await expect(
      page.getByRole('status').filter({ hasText: 'Imported “Lantern route check again”' }),
    ).toBeVisible();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(page).not.toHaveURL(new RegExp(`session=${AFTER_ID}`));
    const importedId = new URL(page.url()).searchParams.get('session')!;
    expect(importedId).toMatch(/^ses_/);
    await expect(page.locator('#session-panel')).toContainText('Imported');
    await expect(page.locator('#session-panel')).toContainText(
      'It keeps the name and start time of the original.',
    );

    await page.getByRole('button', { name: 'Rename' }).click();
    await page.getByRole('textbox', { name: 'Session name' }).fill('Imported Lantern copy');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Imported Lantern copy' })).toBeVisible();
    await expect(table.getByRole('button', { name: 'Imported Lantern copy' })).toBeVisible();

    // The exported file carried `kept: true`, so the imported copy starts kept.
    const keepSwitch = page.getByRole('switch', { name: 'Keep this session' });
    await expect(keepSwitch).toHaveAttribute('aria-checked', 'true');
    await keepSwitch.click();
    await expect(keepSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(table.getByRole('row', { name: /Imported Lantern copy/ })).not.toContainText('Kept');
    await keepSwitch.click();
    await expect(keepSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(table.getByRole('row', { name: /Imported Lantern copy/ })).toContainText('Kept');

    await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    const deletedNotice = page.getByRole('status').filter({ hasText: 'Deleted “Imported Lantern copy”' });
    await expect(deletedNotice).toBeFocused();
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(page).not.toHaveURL(new RegExp(`session=${importedId}`));
    await assertNoHorizontalOverflow(page);
  } finally {
    await server.close();
  }
});

test('deleting the last session clears the selection and shows the empty state across reload (review finding 2)', async ({
  page,
}) => {
  const server = await startReportsServer(distDir, [buildAfterSession()]);
  try {
    await page.goto(url(server, `menu=sessions&session=${AFTER_ID}`));
    await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
    await page.getByRole('button', { name: 'Delete session' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Deleted “Lantern route check again”' }),
    ).toBeFocused();
    await expect(page.getByRole('heading', { name: 'No recorded sessions yet' })).toBeVisible();
    await expect(page.getByText('Session not found')).toHaveCount(0);
    await expect(page.locator('.report-wrap > header')).toContainText('0 of 30 sessions');
    expect(new URL(page.url()).searchParams.get('session')).toBeNull();
    await assertNoHorizontalOverflow(page);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'No recorded sessions yet' })).toBeVisible();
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

    const table = page.getByRole('region', { name: 'Recorded sessions' });
    await table.getByRole('button', { name: 'Lantern on a field phone' }).click();
    await (await reportsLink(page, 'Overview')).click();
    await expect(page).toHaveURL(new RegExp(`menu=overview&session=${PHONE_ID}`));

    const refreshed = page.waitForResponse((response) => response.url().endsWith('/api/reports/sessions'));
    release();
    expect((await deleteResponse).status()).toBe(200);
    await refreshed;
    await expect(page).toHaveURL(new RegExp(`menu=overview&session=${PHONE_ID}`));
    expect(new URL(page.url()).searchParams.get('session')).not.toBe(BEFORE_ID);
    await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText(
      'Lantern on a field phone',
    );

    await (await reportsLink(page, 'Sessions')).click();
    await expect(page.getByRole('region', { name: 'Recorded sessions' }).locator('tbody tr')).toHaveCount(3);
    await expect(page).toHaveURL(new RegExp(`session=${PHONE_ID}`));
  } finally {
    await server.close();
  }
});
