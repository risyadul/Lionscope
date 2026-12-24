import { expect, test } from '@playwright/test';
import {
  startCspServer,
  assertCleanCspState,
  attachCspViolationTracker,
  type CspServerHandle,
} from './reportsCspHarness.ts';
let server: CspServerHandle;
test.beforeAll(async () => {
  server = await startCspServer([]);
});
test.afterAll(async () => {
  await server?.close();
});

test('keeps the live recording and socket across history, Reports and Artifacts under production CSP', async ({
  page,
}, info) => {
  const { cspViolations, pageErrors } = await attachCspViolationTracker(page);
  let sockets = 0,
    closed = 0;
  await page.routeWebSocket('**/ws', (ws) => {
    sockets++;
    ws.onClose(() => {
      closed++;
    });
    ws.send(
      JSON.stringify({
        type: 'permissions',
        permissions: { deviceControl: true, networkBodies: true, storageRead: true, storageWrite: true },
      }),
    );
    ws.send(
      JSON.stringify({
        type: 'session',
        session: {
          status: 'running',
          serial: 'emulator-5554',
          packageName: 'com.example.shop',
          pid: 42,
          startedAt: Date.now() - 134000,
        },
      }),
    );
  });
  await page.goto(server.baseUrl + '/?view=network&keep=yes');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.live = 'persisted';
  });
  const narrow = page.viewportSize()!.width < 1024;
  const mirror = page.getByRole('button', { name: 'Close the device screen' });
  if (await mirror.isVisible()) await mirror.click();
  async function select(mode: string, label: string) {
    if (narrow) {
      await page.getByRole('button', { name: /Workspaces/ }).click();
      const drawer = page.locator('.mode-drawer');
      await expect(drawer.locator('.session-btn')).toBeVisible();
      await drawer.getByRole('button', { name: mode, exact: true }).click();
    }
    const link = page
      .locator(narrow ? '.mode-drawer' : '.desktop-rail')
      .getByRole('link', { name: label, exact: true });
    await link.focus();
    await page.keyboard.press('Enter');
    if (narrow) await expect(page.locator('.mode-drawer')).toHaveCount(0);
  }
  await select('Reports', 'Overview');
  await expect(page.locator('#reports-main')).toBeVisible();
  await select('Artifacts', 'APK Analyzer');
  await expect(page).toHaveURL(/artifacts\/analyze.*keep=yes/);
  await page.goBack();
  await expect(page.locator('#reports-main')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.workspace[data-view=network]')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-live', 'persisted');
  expect({ sockets, closed }).toEqual({ sockets: 1, closed: 0 });
  await expect(page.locator('.topbar .record-capsule .status-elapsed')).toHaveText(/02:\d\d/);
  await page.route('**/api/status/android-cli/refresh', (route) =>
    route.fulfill({ status: 503, body: '{}' }),
  );
  if (page.viewportSize()!.width < 1024) await page.locator('.mobile-session').click();
  await page.getByRole('button', { name: 'CLI optional' }).click();
  await page.getByRole('button', { name: 'Re-check' }).click();
  await expect(page.getByText('Could not check Android CLI. Try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss hint' }).click();
  await expect(page.getByText('ADB profiling still works.')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'CLI setup');
  await page.route('**/api/status/android-cli/refresh', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-lionscope-settings']).toBe('1');
    await route.fulfill({
      json: {
        androidCli: {
          installed: true,
          version: '1.1.16919734',
          capabilities: { deltaInstall: true },
          hints: [],
        },
      },
    });
  });
  await page.getByRole('button', { name: 'Re-check' }).click();
  await expect(page.getByText('Delta install', { exact: true })).toBeVisible();
  await expect(page.getByText('Version 1.1.16919734')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'CLI ready');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'CLI v1.1' })).toBeFocused();
  await page.locator('.install-trigger').click();
  await expect(page.getByText('Delta install is supported.')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Install APK');
  await page.keyboard.press('Escape');
  await page.locator('.topbar').getByRole('button', { name: 'Permissions', exact: true }).click();
  await expect(page.getByRole('switch')).toHaveCount(4);
  await assertCleanCspState(page, cspViolations, 'Permissions');
  await page.keyboard.press('Escape');
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: info.outputPath('live.png') });
});

test('fits the unified rail, command bar and drawer at B00 breakpoints', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Desktop projects exercise both OS themes');
  await page.goto(server.baseUrl + '/');
  await page.evaluate(() => document.fonts.ready);
  await page.getByPlaceholder('Tag or message').fill('synthetic filter');
  await page.locator('.desktop-rail').getByRole('link', { name: 'Overview' }).click();
  await expect(page.locator('#reports-main')).toBeVisible();
  await page.locator('.desktop-rail [data-view=profile]').click();
  await expect(page.getByPlaceholder('Tag or message')).toHaveValue('synthetic filter');
  await page.getByPlaceholder('Tag or message').clear();
  await page.mouse.move(600, 500);
  await expect(page.locator('.timeline').first()).toBeVisible();
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('.workspace')).toBeVisible();
    // The media query fires asynchronously after a desktop-to-phone resize.
    await expect(page.locator('.workspace')).toHaveAttribute(
      'data-device',
      width <= 1024 ? 'overlay' : 'docked',
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      String(width),
    ).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath('shell-' + width + '.png') });
    if (width >= 1024) {
      await expect(page.locator('.workspace-navigation')).toHaveCSS('width', '56px');
      continue;
    }
    const trigger = page.locator('.workspace-menu');
    await trigger.focus();
    await page.keyboard.press('Enter');
    const drawer = page.locator('.mode-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveCSS('width', width + 'px');
    await expect(drawer.locator('input')).toHaveCSS('font-size', '16px');
    await expect
      .poll(() =>
        drawer
          .locator('.drawer-head button,.drawer-body button,.drawer-body a')
          .evaluateAll((nodes) => nodes.every((n) => n instanceof HTMLElement && n.offsetHeight >= 44)),
      )
      .toBe(true);
    await page.screenshot({ path: info.outputPath('drawer-' + width + '.png') });
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }
});
