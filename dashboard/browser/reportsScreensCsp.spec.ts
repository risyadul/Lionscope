import { expect, test } from '@playwright/test';
import { buildScreensSession } from '../test/reportsScreensFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  focusViaKeyboardTab,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer([buildScreensSession()]);
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Screens view and open evidence tooltips run cleanly under production CSP', async ({ page }) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=screens&session=ses_harbor_screens`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('region', { name: 'Screens and actions in this session' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens initial load');

  const measuredBadge = page.locator('.r-evidence-badge--measured').first();
  await focusViaKeyboardTab(page, measuredBadge);
  await expect(page.locator('.r-tooltip-popup')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens evidence Tooltip OPEN');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Catalog' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens Catalog selected');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
