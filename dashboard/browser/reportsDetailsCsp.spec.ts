import { expect, test } from '@playwright/test';
import { ORDERS_KEY, buildDetailsSession } from '../test/reportsDetailsFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer([buildDetailsSession()]);
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Show details flame canvas, open Select popups, tabs, and detail notes run cleanly under production CSP', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(
    `${cspServer!.baseUrl}/reports?menu=screens&session=ses_details_01&screen=${encodeURIComponent(ORDERS_KEY)}`,
  );
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByTestId('flame-canvas')).toBeVisible();
  await expect(page.locator('.r-detail-notes')).toHaveCSS('list-style-type', 'disc');
  await assertCleanCspState(page, cspViolations, 'Show details Disclosure OPEN');

  // Assert zero <style> injection WHILE Visit Select and Thread Select popups are OPEN.
  const visitSelect = page.getByRole('combobox', { name: 'Visit shown in details' });
  await visitSelect.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details Visit Select OPEN');
  await page.keyboard.press('Escape');

  const threadSelect = page.getByRole('combobox', { name: 'Flame graph thread' });
  await threadSelect.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details Thread Select OPEN');
  await page.keyboard.press('Escape');

  await page.getByRole('tab', { name: 'Left-heavy' }).click();
  await expect(page.getByRole('region', { name: 'Functions by own time', exact: true })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details Left-heavy tab');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
