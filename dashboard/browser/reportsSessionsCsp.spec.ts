import { expect, test } from '@playwright/test';
import { AFTER_ID, buildAllSessions } from '../test/reportsSessionsFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer(buildAllSessions());
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Sessions view runs under production CSP with Delete AlertDialog and Session details Disclosure OPEN', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=sessions&session=${AFTER_ID}`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('region', { name: 'Recorded sessions' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions initial load');

  // Assert WHILE Delete AlertDialog is OPEN.
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions Delete AlertDialog OPEN');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);

  // Assert WHILE Session details Disclosure is OPEN.
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('button', { name: /Hide details/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Session details' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Sessions details Disclosure OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
