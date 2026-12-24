import { assertDetailsContrast } from './waterfallContrast.ts';
import { expect, test } from '@playwright/test';
import {
  assertCleanCspState,
  attachCspViolationTracker,
  startCspServer,
  CONTENT_SECURITY_POLICY,
} from './reportsCspHarness.ts';

test('Live visits open the shared waterfall and synchronized strips under production CSP', async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Each theme covers all five widths.');
  test.setTimeout(90000);
  // Reuse the synthetic API responses, but exercise the actual production entry point and WebSocket.
  await page.goto('/?scenario=screen-timeline&state=perfetto-api31');
  await expect(page.locator('[data-visit-id="14"]')).toBeVisible();
  const responses = await page.evaluate(async () =>
    Promise.all(
      ['/api/screens/visits', '/api/screens/visits/14/summary', '/api/screens/visits/14/timeline'].map(
        async (path) => [path, await (await fetch(path)).text()] as const,
      ),
    ),
  );
  const fixtures = new Map(responses);
  const server = await startCspServer([]);
  try {
    await page.route('**/api/screens/visits**', (route) =>
      route.fulfill({
        contentType: 'application/json',
        body: fixtures.get(new URL(route.request().url()).pathname),
      }),
    );
    // Live Performance polls the crash count while this synthetic recording is active.
    await page.route('**/api/crashes?count', (route) => route.fulfill({ json: { ok: true, count: 0 } }));
    await page.routeWebSocket('**/ws', (ws) =>
      ws.send(
        JSON.stringify({
          type: 'session',
          session: {
            status: 'running',
            serial: 'emulator-5554',
            packageName: 'com.example.shop',
            pid: 42,
            startedAt: Date.now() - 10000,
            sdk: {
              connected: true,
              protocolVersion: 16,
              apiLevel: 36,
              sdkVersion: '0.14.0',
              processName: 'com.example.shop',
              framesActive: true,
              network: 'active',
            },
          },
        }),
      ),
    );
    const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
    const response = await page.goto(server.baseUrl);
    expect(response?.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
    const row = page.locator('[data-visit-id="14"]');
    await row.focus();
    await page.keyboard.press('Enter');
    const tree = page.getByRole('tree');
    await expect(tree).toBeVisible();
    const compose = page.locator('[data-strip="compose"]');
    await expect(compose).toContainText('Compose recomposition (API 31+)');
    await expect(page.locator('.sv-perfetto-legend')).toContainText('Recompose');
    await expect(page.locator('.sv-perfetto-legend')).toContainText('Skipped');
    await compose
      .getByRole('button', { name: /Recomposed.*42 ms.*count 3.*Untrusted app data: CartRow/ })
      .press('Enter');
    await expect(page.locator('.sv-perfetto-detail')).toContainText('CartRow <synthetic>');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(page.locator('.sv-perfetto-detail')).toContainText('Skipped');
    await page.getByRole('button', { name: 'Clear selected Perfetto marker' }).click();
    await expect(page.locator('.sv-ts-seg--io_wait').first()).toHaveCSS('background-image', /gradient/);
    await tree.focus();
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Zoom to this step' })).toBeVisible();
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => document.fonts.ready);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const track = document.querySelector('.sv-track-area')!.getBoundingClientRect();
            const axis = document
              .querySelector('.waterfall-scroll .sticky > span:last-child')!
              .getBoundingClientRect();
            return Math.max(Math.abs(track.left - axis.left), Math.abs(track.right - axis.right));
          }),
        )
        .toBeLessThan(1.1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      if (width < 640) {
        const filters = page.getByRole('button', { name: 'Filters' });
        await filters.click();
        await expect(page.locator('.sv-lib-input')).toHaveCSS('font-size', '16px');
        await expect
          .poll(async () => (await page.locator('.sv-check').boundingBox())?.height)
          .toBeGreaterThanOrEqual(44);
        await filters.click();
      }
      await assertDetailsContrast(page, 'Live waterfall ' + width, '.sv-canvas .report-panel');
      await expect(page.locator('.device-col')).toHaveCount(0);
      await assertCleanCspState(page, cspViolations, 'Live waterfall ' + width);
      await page.screenshot({ path: info.outputPath('live-waterfall-' + width + '.png'), fullPage: true });
    }
    await page.getByRole('button', { name: 'Zoom to this step' }).click();
    await expect(compose.getByRole('button')).toHaveCount(0);
    await page.getByRole('button', { name: 'Show the whole visit' }).click();
    await expect(compose.getByRole('button')).toHaveCount(2);
    await page.locator('[data-span-id="103"]').click();
    await page.getByRole('button', { name: 'HomeFragment.onCreateView' }).click();
    await expect(page.getByRole('region', { name: 'Facts about HomeFragment.onCreateView' })).toBeVisible();

    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(tree).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Open visit waterfall', exact: true })).toBeFocused();
    await assertCleanCspState(page, cspViolations, 'Live charts');
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
