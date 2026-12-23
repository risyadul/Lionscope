import { SCREEN_BINARY_KIND } from '@lionscope/protocol/wire';
import { expect, test, type Locator } from '@playwright/test';
import { startCspServer, attachCspViolationTracker, assertCleanCspState } from './reportsCspHarness.ts';
import { createStorageResponder, DATABASE } from './fixture/data.ts';

async function contrast(element: Locator, graphic = false) {
  const ratio = await element.evaluate((el, graphic) => {
    function luminance(rgb: string) {
      const [r = 0, g = 0, b = 0] = (rgb.match(/[\d.]+/g) ?? []).map((n) => {
        const c = Number(n) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const fg = luminance(graphic ? getComputedStyle(el).borderTopColor : getComputedStyle(el).color);
    let ancestor: Element | null = el;
    while (ancestor && getComputedStyle(ancestor).backgroundColor === 'rgba(0, 0, 0, 0)')
      ancestor = ancestor.parentElement;
    if (!ancestor) throw new Error('Missing background');
    const bg = luminance(getComputedStyle(ancestor).backgroundColor);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  }, graphic);
  expect(ratio, element.toString()).toBeGreaterThanOrEqual(graphic ? 3 : 4.5);
}

test('Storage and Device & E2E under production CSP', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Both OS themes run the full width matrix');
  test.setTimeout(120000);
  page.setDefaultTimeout(10000);
  const server = await startCspServer([]);
  try {
    const { cspViolations, pageErrors } = await attachCspViolationTracker(page);
    const target = { serial: 'synthetic-device', packageName: 'com.example.inventory' };
    await page.route('**/api/app-setup/permissions?*', (route) =>
      route.fulfill({
        json: {
          ok: true,
          result: { ...target, permissions: [{ name: 'android.permission.CAMERA', granted: true }] },
        },
      }),
    );
    await page.route('**/api/notifications?*', (route) =>
      route.fulfill({
        json: {
          ok: true,
          result: {
            ...target,
            notifications: [
              { title: 'Order ready for pickup', postTime: '2026-01-01T10:42:12Z', systemRedacted: false },
            ],
          },
        },
      }),
    );
    // A synthetic device frame goes through the real screen decoder and canvas.
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 780;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#faf8f3';
      ctx.fillRect(0, 0, 360, 780);
      ctx.fillStyle = '#232123';
      ctx.font = 'bold 16px sans-serif';
      ctx.fillText('10:42', 24, 36);
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText('Inventory', 24, 108);
      ctx.font = '16px sans-serif';
      ctx.fillText('Example City   /   3 items', 24, 144);
      for (const [i, product] of ['Desk lamp', 'Ceramic vase', 'Coffee mug'].entries()) {
        const y = 184 + i * 116;
        ctx.fillStyle = '#efebe1';
        ctx.fillRect(20, y, 320, 98);
        ctx.fillStyle = ['#b45309', '#146557', '#1f4981'][i]!;
        ctx.beginPath();
        ctx.arc(74, y + 49, 30, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#232123';
        ctx.font = 'bold 18px sans-serif';
        ctx.fillText(product, 128, y + 43);
        ctx.font = '15px monospace';
        ctx.fillText('SYN-' + (i + 2), 128, y + 67);
      }
      return canvas.toDataURL().split(',')[1]!;
    });
    await page.routeWebSocket('**/ws/screen?*', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'screenInfo',
          serial: target.serial,
          codec: 'png',
          displayWidth: 360,
          displayHeight: 780,
          rotation: 0,
          frameWidth: 360,
          frameHeight: 780,
        }),
      );
      ws.send(Buffer.concat([Buffer.from([SCREEN_BINARY_KIND.frame]), Buffer.from(png, 'base64')]));
    });
    await page.route('https://tile.openstreetmap.org/**', (route) => route.abort());
    await page.routeWebSocket('**/ws', (ws) => {
      const answer = createStorageResponder();
      const send = (message: unknown) => ws.send(JSON.stringify(message));
      send({
        type: 'permissions',
        permissions: { deviceControl: true, networkBodies: true, storageRead: true, storageWrite: true },
      });
      send({
        type: 'devices',
        devices: [{ serial: target.serial, state: 'device', model: 'Synthetic Pixel' }],
      });
      send({
        type: 'emulators',
        emulators: [
          {
            avdName: 'Synthetic_Pixel',
            displayName: 'Synthetic Pixel',
            state: 'running',
            serial: target.serial,
            managed: false,
            canMirror: true,
            renderer: 'host',
          },
        ],
      });
      send({
        type: 'session',
        session: {
          ...target,
          status: 'running',
          pid: 42,
          startedAt: Date.now() - 134000,
          sdk: {
            connected: true,
            sdkVersion: '0.14.0',
            protocolVersion: 16,
            processName: target.packageName,
            apiLevel: 34,
            framesActive: false,
            linkGeneration: 1,
          },
        },
      });
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type.startsWith('storage'))
          send({ type: 'storage', requestId: msg.requestId, response: answer(msg) });
      });
    });
    for (const view of ['storage', 'device']) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(server.baseUrl + '/?view=' + view);
      await expect(page.locator('.workspace[data-view=' + view + ']')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      if (view === 'storage') {
        await page.getByRole('button', { name: 'Load storage' }).click();
        await page.getByRole('button', { name: 'Open database ' + DATABASE, exact: true }).click();
        await page.getByRole('button', { name: 'Open table item', exact: true }).click();
        await expect(page.locator('.storage-grid tbody tr')).toHaveCount(50);
      } else await expect(page.getByText('Order ready for pickup')).toBeVisible();
      for (const width of [1440, 1024, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        const close = page.getByRole('button', { name: 'Close the device screen' });
        if (view === 'storage' && width === 1024) await close.click();
        if (view === 'storage') {
          const row = page.locator('.storage-grid tbody tr').first();
          await row.focus();
          await page.keyboard.press('Enter');
          await page.getByRole('button', { name: 'Edit code', exact: true }).click();
          const input = page.getByLabel('New value of code');
          await expect(input).toBeFocused();
          await input.fill('SYN-EDIT');
          await contrast(input, true);
          await contrast(page.locator('.storage-cas strong'));
          await contrast(page.getByRole('button', { name: 'Apply', exact: true }));
        } else {
          await contrast(page.getByLabel('Deep Link', { exact: true }), true);
          const card = await page.locator('.setup-card').boundingBox();
          expect(card?.width).toBeGreaterThan(250);
          if (width > 1024)
            expect(card!.x + card!.width).toBeLessThan(
              (await page.locator('#device-column').boundingBox())!.x,
            );
          await contrast(page.locator('.setup-card h2'));
          await contrast(page.locator('.notifications th').first());
        }
        const name = view + '-' + width;
        await expect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth), {
            message: name,
          })
          .toBe(0);
        await page.screenshot({
          path: info.outputPath(name + '.png'),
          fullPage: true,
          animations: 'disabled',
        });
        if (view === 'storage') {
          await page.getByRole('button', { name: 'Discard', exact: true }).click();
          await page.getByRole('dialog', { name: 'Row' }).getByRole('button', { name: 'Close' }).click();
          await page.getByRole('button', { name: 'SQL Query' }).click();
          const database = page.getByRole('combobox', { name: 'Query database' });
          await database.focus();
          await page.keyboard.press('Enter');
          await expect(page.getByRole('listbox')).toBeVisible();
          await assertCleanCspState(page, cspViolations, name);
          await page.keyboard.press('Escape');
          await page.getByRole('button', { name: 'Tables', exact: true }).click();
        } else {
          if (width === 1440) {
            await expect(page.getByRole('button', { name: 'Power', exact: true })).toBeEnabled();
            await page.getByRole('button', { name: 'Location', exact: true }).click();
            await expect(page.locator('.loc-map-frame')).toHaveAttribute('data-status', 'ready');
            await assertCleanCspState(page, cspViolations, 'Location');
            await page.keyboard.press('Escape');
            await expect(page.locator('.loc-panel')).toHaveCount(0);
            await page.route('**/api/app-setup/install-apk', async (route) => {
              expect(route.request().headers()['x-lionscope-settings']).toBe('1');
              expect(route.request().postDataJSON()).toEqual({
                serial: target.serial,
                apkPath: '/tmp/sample.apk',
                grantPermissions: false,
              });
              await route.fulfill({
                json: {
                  ok: true,
                  result: { serial: target.serial, method: 'adb', durationMs: 812, installed: true },
                },
              });
            });
            await page.locator('.install-trigger').click();
            const quick = page.locator('.command-card');
            await quick.getByLabel('Local APK path').fill('/tmp/sample.apk');
            await quick.getByRole('button', { name: 'Install APK' }).click();
            await expect(quick.getByRole('status')).toHaveText('ADB full install · 812 ms');
            await assertCleanCspState(page, cspViolations, 'Quick install');
            await page.keyboard.press('Escape');
          }
          const trigger = page.locator('.setup-card').getByRole('button', { name: 'Clear App Data' });
          await trigger.focus();
          await page.keyboard.press('Enter');
          const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
          await expect(cancel).toBeFocused();
          expect(
            await cancel.evaluate(
              (el) =>
                el.matches(':focus-visible') &&
                (getComputedStyle(el).outlineStyle !== 'none' || getComputedStyle(el).boxShadow !== 'none'),
            ),
          ).toBe(true);
          await assertCleanCspState(page, cspViolations, name);
          await page.keyboard.press('Escape');
          await expect(trigger).toBeFocused();
        }
        await assertCleanCspState(page, cspViolations, name);
      }
    }
    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
