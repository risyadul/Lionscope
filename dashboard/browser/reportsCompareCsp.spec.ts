import { expect, test } from '@playwright/test';
import { AFTER_ID, BEFORE_ID, buildAllSessions } from '../test/reportsCompareFixtures.ts';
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

test('Compare view runs under production CSP with Before/After Select popups and Technical comparison Disclosure OPEN', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(
    `${cspServer!.baseUrl}/reports?menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`,
  );
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('region', { name: 'Per-screen comparison' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Compare initial load');

  // Assert WHILE Before and After Select popups are OPEN.
  await page.getByRole('combobox', { name: 'Before session' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Compare Before Select OPEN');
  await page.keyboard.press('Escape');

  await page.getByRole('combobox', { name: 'After session' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Compare After Select OPEN');
  await page.keyboard.press('Escape');

  // Assert WHILE Technical comparison Disclosure is OPEN.
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('region', { name: 'Technical comparison' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Compare Technical Disclosure OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
