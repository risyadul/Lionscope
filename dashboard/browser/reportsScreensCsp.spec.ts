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
  cspServer = await startCspServer([buildScreensSession()], {
    recorder: { enabled: true, recording: false, activeSessionId: null, notice: null },
  });
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Screens redesigned view, open evidence tooltips, search, and Show details run cleanly under production CSP', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=screens&session=ses_harbor_screens`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('region', { name: 'Screens and actions in this session' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Orders' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens initial load');

  await page.getByText('Evidence & advice').click();
  const measuredBadge = page.getByRole('button', { name: /^Measured:/ }).first();
  await focusViaKeyboardTab(page, measuredBadge, 30);
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await expect(tooltip).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens Measured Tooltip OPEN');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);

  const suspectedBadge = page.getByRole('button', { name: /^Suspected:/ }).first();
  await focusViaKeyboardTab(page, suspectedBadge, 15);
  await expect(tooltip).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens Suspected Tooltip OPEN');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);

  const search = page.getByRole('searchbox', { name: 'Find a screen' });
  await search.fill('cat');
  await page.getByRole('button', { name: 'Catalog' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Catalog' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens Catalog selected');

  await search.fill('');
  await page.getByRole('button', { name: 'Orders' }).click();
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('tree')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Screens Show details OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
