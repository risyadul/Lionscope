import { expect, test } from '@playwright/test';
import { AFTER_ID, buildAllSessions, buildImportedSession } from '../test/reportsSessionsFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer([buildImportedSession(), ...buildAllSessions()]);
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Sessions view runs under production CSP with AlertDialog, Collapsible, Select, and Recorder off Popover OPEN', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=sessions&session=${AFTER_ID}`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('region', { name: 'Recorded sessions' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions initial load');

  // Assert WHILE Recorder off Popover in header is OPEN.
  await page.getByRole('button', { name: 'Recorder off' }).click();
  await expect(page.getByText(/--allow-session-recording/)).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions Recorder off Popover OPEN');
  await page.keyboard.press('Escape');

  // Assert WHILE Compare with SessionPicker Select popup is OPEN.
  await page.getByRole('combobox', { name: 'Compare with' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions Compare with Select OPEN');
  await page.keyboard.press('Escape');

  // Assert WHILE Delete AlertDialog is OPEN.
  await page.getByRole('button', { name: 'Delete this session…', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions Delete AlertDialog OPEN');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);

  // Assert WHILE Everything recorded about it Collapsible is OPEN.
  await page.getByRole('button', { name: 'Everything recorded about it' }).click();
  await expect(page.locator('#session-panel dl')).toContainText(AFTER_ID);
  await assertCleanCspState(page, cspViolations, 'Sessions details Collapsible OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
