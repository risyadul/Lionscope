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

test('Show details waterfall, open Select popups, StepFacts, and Time per function run cleanly under production CSP', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(
    `${cspServer!.baseUrl}/reports?menu=screens&session=ses_details_01&screen=${encodeURIComponent(ORDERS_KEY)}`,
  );
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('tree')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details waterfall OPEN');

  // Assert zero <style> injection WHILE Visit, Thread, and Order Select popups are OPEN.
  for (const [label, phase] of [
    ['Visit shown in details', 'Show details Visit Select OPEN'],
    ['Thread', 'Show details Thread Select OPEN'],
    ['Order', 'Show details Order Select OPEN'],
  ] as const) {
    await page.getByRole('combobox', { name: label }).click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await assertCleanCspState(page, cspViolations, phase);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
  }

  // Open StepFacts and zoom to step under strict CSP.
  await page.getByRole('treeitem', { name: /^OrdersActivity\.onCreate/ }).click();
  await expect(page.getByRole('region', { name: 'Facts about OrdersActivity.onCreate' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details StepFacts OPEN');
  await page.getByRole('button', { name: 'Zoom to this step' }).click();
  await expect(page.getByRole('button', { name: 'Show the whole visit' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Show details zoomed');

  // Open Time per function and mark a function under strict CSP.
  await page.getByRole('button', { name: /^Time per function/ }).click();
  await page.getByRole('button', { name: 'ItemAdapter.bind' }).click();
  await expect(page.getByRole('treeitem', { name: /, marked$/ })).toHaveCount(4);
  await assertCleanCspState(page, cspViolations, 'Show details Time per function OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
