import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  CONTENT_SECURITY_POLICY,
  STALE_DASHBOARD_DIST,
  assertCleanCspState,
  attachCspViolationTracker,
  makeShellCspSession,
  readBuiltCssAssets,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  const first = makeShellCspSession('ses_csp_01', 'CSP baseline run', { startedAt: 1_760_100_000_000 });
  const second = makeShellCspSession('ses_csp_02', 'CSP secondary run', {
    startedAt: 1_760_050_000_000,
    endedAt: 1_760_050_360_000,
    kept: true,
    app: {
      packageName: 'com.example.shop',
      versionName: '2.1.0',
      versionCode: 210,
      debuggable: false,
      sdkVersion: '0.14.0',
      sdkOptions: null,
    },
    network: { type: 'cellular', mocksActive: true },
  });
  cspServer = await startCspServer([first, second], {
    recorder: { enabled: false, recording: false, activeSessionId: null, notice: null },
  });
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('loads built /reports shell under production CSP with open Select, Popover, Dialog, and DropdownMenu controls', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);

  expect(cspServer!.distDir).not.toBe(STALE_DASHBOARD_DIST);
  const assets = join(cspServer!.distDir, 'assets');
  for (const chunk of readdirSync(assets).filter((name) => name.endsWith('.js'))) {
    expect(/zod|new\s+Function\b/i.test(readFileSync(join(assets, chunk), 'utf8')), chunk).toBe(false);
  }
  // Proves `@import 'tailwindcss' source(none)` + `@source '../'` excludes `w-[1337px]` canary in reportsPalette.test.ts.
  expect(readBuiltCssAssets(cspServer!.distDir)).not.toContain('1337px');

  const mainRes = await page.goto(`${cspServer!.baseUrl}/reports?menu=overview`);
  expect(mainRes).not.toBeNull();
  expect(mainRes!.status()).toBe(200);
  expect(mainRes!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText('1.4.0');
  await assertCleanCspState(page, cspViolations, 'initial /reports load');

  // Assert zero <style> elements and zero CSP violations WHILE Select popup is OPEN.
  await page.getByRole('combobox', { name: 'Recorded session' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Select popup OPEN');
  await page.getByRole('option', { name: /CSP secondary run/ }).click();

  // Assert WHILE Recorder off Popover is OPEN.
  const recorderBtn = page.getByRole('button', { name: 'Recorder off' });
  await recorderBtn.click();
  await expect(page.getByText(/--allow-session-recording/)).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Recorder off Popover OPEN');
  await page.keyboard.press('Escape');

  // Assert WHILE Session info Dialog is OPEN.
  await page.getByRole('button', { name: 'Session info' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText('2.1.0 (release)')).toBeVisible();
  await expect(page.getByText('Cellular (mocked)')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Session info Dialog OPEN');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Assert WHILE Export DropdownMenu is OPEN, then WHILE Export contents Dialog is OPEN.
  await page.getByRole('button', { name: 'Export' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Export DropdownMenu OPEN');
  await page.getByRole('menuitem', { name: 'See what is included' }).click();
  await expect(page.getByRole('dialog', { name: 'What an export contains' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'What an export contains Dialog OPEN');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: /Color theme:/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: /Color theme:/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await assertCleanCspState(page, cspViolations, 'theme toggle');

  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.desktop-rail [aria-label=Overview]')).toHaveAttribute('aria-current', 'page');
  await assertCleanCspState(page, cspViolations, 'page reload');

  // Trailing-slash /reports/ also serves index.html with exact production CSP headers.
  const slashRes = await page.goto(`${cspServer!.baseUrl}/reports/`);
  expect(slashRes!.status()).toBe(200);
  expect(slashRes!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);
  await assertCleanCspState(page, cspViolations, 'trailing-slash /reports/ navigation');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('records CSP violations triggered on initial load when inline style is injected', async ({ page }) => {
  const { cspViolations } = await attachCspViolationTracker(page);
  await page.goto(`${cspServer!.baseUrl}/reports?menu=overview`);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();
  expect(cspViolations).toEqual([]);

  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = 'body { outline: 2px solid red; }';
    document.head.appendChild(style);
  });

  await expect.poll(() => cspViolations.length).toBeGreaterThan(0);
  expect(cspViolations[0]).toContain('style-src');
});
