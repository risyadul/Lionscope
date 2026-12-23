import { expect, test } from '@playwright/test';
import { DEFAULT_PERMISSIONS, PROTOCOL_VERSION, type ServerMessage } from '@lionscope/protocol/wire';
import { session, exchange, SDK_V9 } from '../test/fixtures.ts';
import {
  assertCleanCspState,
  assertFocusedContrast,
  attachCspViolationTracker,
  focusViaKeyboardTab,
  makeShellCspSession,
  startCspServer,
} from './reportsCspHarness.ts';
import { mockDeviceRoutes } from './fixture/deviceRoutes.ts';
import { assertDetailsContrast } from './waterfallContrast.ts';

const routes = [
  ['Live', 'Performance', 'profile', '.timeline'],
  ['Live', 'Layout Inspector', 'inspect', '.inspect-empty'],
  ['Live', 'Network', 'network', '.net-search'],
  ['Live', 'Storage', 'storage', '.storage'],
  ['Live', 'Device & E2E', 'device', '.device-workspace'],
  ['Reports', 'Overview', 'overview', '.report-wrap header h1'],
  ['Reports', 'Screens', 'screens', '#r-h-screens'],
  ['Reports', 'Sessions', 'sessions', '[aria-label="Recorded sessions"]'],
  ['Reports', 'Compare', 'compare', '#compare-too-few-heading'],
  ['Artifacts', 'APK Analyzer', 'analyze', '.artifact-route h1'],
] as const;

test('all workspaces retain one live connection under production CSP', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Each color scheme covers all five widths');
  test.setTimeout(120000);
  page.setDefaultTimeout(5000);
  const server = await startCspServer([makeShellCspSession('ses_sweep_01', 'Checkout baseline')]);
  try {
    const { cspViolations, pageErrors } = await attachCspViolationTracker(page);
    const target = { serial: 'emulator-5554', packageName: 'com.example.inventory' };
    let connections = 0;
    let closes = 0;
    server.sockets.on('connection', (socket) => {
      connections++;
      socket.on('close', () => closes++);
      const send = (msg: ServerMessage) => socket.send(JSON.stringify(msg));
      send({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: '0.14.0',
        bufferWindowMs: 600000,
        permissions: DEFAULT_PERMISSIONS,
      });
      send({ type: 'devices', devices: [{ serial: target.serial, state: 'device', model: 'Pixel 8' }] });
      send({ type: 'permissions', permissions: DEFAULT_PERMISSIONS });
      send({
        type: 'session',
        session: session({
          ...target,
          startedAt: Date.now() - 134000,
          sdk: {
            ...SDK_V9,
            processName: target.packageName,
            protocolVersion: 13,
            sdkVersion: '0.13.0',
            linkGeneration: 1,
          },
        }),
      });
      send({ type: 'http', exchange: exchange(1, Date.now() - 5000, { status: 302 }) });
    });
    const external: string[] = [];
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === server.baseUrl) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    await mockDeviceRoutes(page, target);
    await page.goto(server.baseUrl);
    await expect(page.locator('.device-canvas')).toHaveAttribute('width', '360');
    const recording = page.locator('.topbar [data-status=running]');
    await expect(recording).toHaveAttribute('title', 'Recording · PID 1234');
    const documentId = await page.evaluate(() => performance.timeOrigin);
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const mobile = width < 1024;
      for (const [group, label, id, content] of routes) {
        const phase = label + ' at ' + width;
        if (mobile) {
          await page.locator('.workspace-menu').press('Enter');
          const drawer = page.locator('.mode-drawer');
          await drawer.getByRole('button', { name: group, exact: true }).click();
          if (id === 'profile') {
            await drawer.getByRole('searchbox').fill('or');
            await drawer.locator('[data-view=profile]').press('ArrowUp');
            await expect(drawer.locator('[data-view=storage]')).toBeFocused();
            await drawer.getByRole('searchbox').clear();
          }
        }
        const root = mobile ? '.mode-drawer' : '.desktop-rail';
        const selector =
          root + (group === 'Live' ? ' [data-view=' + id + ']' : ' [aria-label="' + label + '"]');
        const link = page.locator(selector);
        if (mobile) {
          await page.locator('.mode-drawer input').focus();
          await focusViaKeyboardTab(page, link, 5);
        } else if (group === 'Live') {
          const selected = page.locator('.desktop-rail [role=radio][tabindex="0"]');
          await selected.press(id === 'profile' ? 'Home' : 'ArrowDown');
          if (width < 1280 && (id === 'network' || id === 'storage')) {
            await page.getByRole('button', { name: 'Close the device screen' }).press('Escape');
            // The overlay returns focus to the mirror toggle. Tab back into the rail.
            await page.locator('.topbar .theme-trigger').focus();
            await focusViaKeyboardTab(page, link);
          }
        } else {
          await focusViaKeyboardTab(page, link, 8);
        }
        await expect(link).toBeFocused();
        await assertFocusedContrast(page, selector, phase);
        await page.keyboard.press(group === 'Live' ? 'Space' : 'Enter');
        await expect(page.locator('.mode-drawer')).toHaveCount(0);
        const mirror = page.getByRole('button', { name: 'Close the device screen' });
        if (await mirror.isVisible()) await mirror.click();
        await expect(page.locator(content).first()).toBeVisible();
        await expect(page.locator('.desktop-rail [aria-current=page] .rail-label')).toHaveText(label);
        await expect(recording).toBeVisible();
        await expect(recording).toHaveAttribute('title', 'Recording · PID 1234');
        await expect(page.locator('.topbar .session-btn--stop')).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(() => performance.timeOrigin), phase).toBe(documentId);
        expect({ connections, closes }, phase).toEqual({ connections: 1, closes: 0 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), phase).toBe(0);
        await assertDetailsContrast(page, phase, '.app');
        await assertCleanCspState(page, cspViolations, phase);
        expect(external, phase).toEqual([]);
        expect(pageErrors, phase).toEqual([]);
        await page.screenshot({ path: info.outputPath(id + '-' + width + '.png') });
      }
    }
  } finally {
    await server.close();
  }
});
