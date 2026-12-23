import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { DEFAULT_PERMISSIONS, PROTOCOL_VERSION, type ServerMessage } from '@lionscope/protocol/wire';
import { exchange, exchangeDetail, SDK_V9, session, mockRule } from '../test/fixtures.ts';
import { editableSnapshot } from '../test/inspectorFixtures.ts';
import { startCspServer, assertCleanCspState, attachCspViolationTracker } from './reportsCspHarness.ts';

async function fixture(page: Page) {
  const serial = 'emulator-5554';
  const [png, labels] = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 540;
    canvas.height = 1200;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#faf8f4';
    ctx.fillRect(0, 0, 540, 1200);
    ctx.fillStyle = '#181715';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('Checkout', 48, 64);
    ctx.fillStyle = '#9c370b';
    ctx.fillRect(50, 100, 200, 50);
    ctx.fillStyle = 'white';
    ctx.font = '22px sans-serif';
    ctx.fillText('Place order', 90, 132);
    ctx.fillStyle = '#181715';
    ctx.fillText('Standard shipping', 50, 240);
    ctx.fillText('$12.00', 412, 240);
    const plain = canvas.toDataURL().split(',')[1]!;
    for (const [i, y] of [125, 230].entries()) {
      ctx.fillStyle = '#943600';
      ctx.beginPath();
      ctx.arc(48, y, 22, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = 'white';
      ctx.fillText(String(i + 1), 42, y + 8);
    }
    return [plain, canvas.toDataURL().split(',')[1]!] as const;
  });
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        androidCli: {
          installed: true,
          version: '1.1',
          capabilities: { annotatedScreenshot: true, screenResolve: true },
        },
      },
    }),
  );
  await page.route('**/inspector/*.png', (route) =>
    route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') }),
  );
  await page.route('**/api/screenshot/*', (route) => {
    const req = route.request();
    expect(req.method()).toBe('POST');
    expect(req.headers()['x-lionscope-settings']).toBe('1');
    return route.fulfill({
      json: req.url().endsWith('/annotate')
        ? {
            ok: true,
            result: {
              serial,
              width: 540,
              height: 1200,
              deviceWidth: 1080,
              deviceHeight: 2400,
              annotated: true,
            },
            image: { mimeType: 'image/png', data: labels },
          }
        : {
            ok: true,
            result: {
              serial,
              resolved: {
                '#1': { deviceX: 96, deviceY: 250, shotX: 48, shotY: 125 },
                '#2': { deviceX: 96, deviceY: 460, shotX: 48, shotY: 230 },
              },
            },
          },
    });
  });
  await page.routeWebSocket('**/ws/screen?*', (socket) => {
    socket.send(
      JSON.stringify({
        type: 'screenInfo',
        serial,
        codec: 'png',
        displayWidth: 1080,
        displayHeight: 2400,
        rotation: 0,
        frameWidth: 540,
        frameHeight: 1200,
      }),
    );
    socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(png, 'base64')]));
  });
  await page.routeWebSocket('**/ws', (socket) => {
    const now = Date.now();
    const send = (message: ServerMessage) => socket.send(JSON.stringify(message));
    const rows = Array.from({ length: 10 }, (_, i) =>
      exchange(i + 1, now - 12000 + i * 1000, {
        status: i === 3 ? 409 : 200,
        method: i % 2 ? 'POST' : 'GET',
        mockId: i === 4 ? 'm1' : null,
        lib: i % 2 ? 'io.coil:coil' : undefined,
      }),
    );
    send({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: '0.14.0',
      bufferWindowMs: 600000,
      permissions: DEFAULT_PERMISSIONS,
    });
    send({ type: 'devices', devices: [{ serial, state: 'device', model: 'Pixel 9' }] });
    send({
      type: 'emulators',
      emulators: [
        {
          serial,
          displayName: 'Pixel 9',
          avdName: 'Pixel_9',
          state: 'running',
          managed: false,
          canMirror: true,
          renderer: 'host',
        },
      ],
    });
    send({ type: 'session', session: session({ startedAt: now - 60000, sdk: SDK_V9 }) });
    send({ type: 'networkMocks', mocks: { rules: [mockRule('m1')], rev: 1, appliedRev: 1 } });
    for (const row of rows) send({ type: 'http', exchange: row });
    socket.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'inspect') {
        send({ type: 'inspection', snapshot: editableSnapshot() });
        send({
          type: 'inspectorSelection',
          selection: { snapshotId: 'snap-1', nodeId: 2, origin: 'user', ts: now },
        });
      }
      if (msg.type === 'getHttpExchange')
        send({
          type: 'httpExchange',
          id: msg.id,
          exchange: exchangeDetail(rows[msg.id - 1]!, { originalValues: true, requestComplete: true }),
        });
    });
  });
}

async function verify(page: Page, info: TestInfo, violations: string[], name: string, selector: string) {
  await page.evaluate(() => document.fonts.ready);
  await assertCleanCspState(page, violations, name);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), name).toBe(0);
  const contrast = await page
    .locator(selector)
    .first()
    .evaluate((node) => {
      function luminance(rgb: string) {
        const [r, g, b] = rgb
          .match(/[\d.]+/g)!
          .map(Number)
          .map((channel) => channel / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      }
      const style = getComputedStyle(node);
      let background = node;
      while (background.parentElement && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)')
        background = background.parentElement;
      const panel = luminance(getComputedStyle(background).backgroundColor);
      const ratio = (value: string) => {
        const l = luminance(value);
        return (Math.max(l, panel) + 0.05) / (Math.min(l, panel) + 0.05);
      };
      return {
        text: ratio(style.color),
        focus: ratio(style.outlineColor),
        visible: style.outlineStyle !== 'none' && node.matches(':focus-visible'),
      };
    });
  expect(contrast.text, name).toBeGreaterThanOrEqual(4.5);
  expect(contrast.focus, name).toBeGreaterThanOrEqual(3);
  expect(contrast.visible, name).toBe(true);
  await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true, animations: 'disabled' });
}

test('Inspector and Network production layouts, keyboard focus and CSP', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Each theme runs the entire width matrix');
  test.setTimeout(90000);
  const server = await startCspServer([]);
  try {
    const { cspViolations, pageErrors } = await attachCspViolationTracker(page);
    await fixture(page);
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(server.baseUrl + '/?view=inspect');
      await page.getByRole('button', { name: 'Inspect', exact: true }).click();
      const tree = page.getByRole('tree');
      await expect(tree).toBeVisible();
      await page.getByRole('searchbox', { name: 'Search the hierarchy' }).focus();
      await page.keyboard.press('Tab');
      await expect(tree.locator(':focus')).toHaveCount(1);
      await verify(page, info, cspViolations, 'inspector-' + width, '.inspect-row:focus');
      await page.getByRole('button', { name: 'Screenshot options' }).press('Enter');
      await page.getByRole('button', { name: /Switch to Annotated/ }).press('Enter');
      await expect(page.getByAltText('Annotated screenshot')).toBeVisible();
      await page.getByRole('button', { name: '#1' }).press('Enter');
      await verify(page, info, cspViolations, 'annotated-' + width, '.annotation-table button:focus');
      await page.goto(server.baseUrl + '/?view=network');
      const hide = page.getByRole('button', { name: 'Hide mirror' });
      if (width < 1280) await page.getByRole('button', { name: 'Close the device screen' }).click();
      const list = page.locator('.net-row[tabindex="0"]');
      await list.press('Home');
      await expect(page.getByRole('button', { name: 'Copy cURL' })).toBeEnabled();
      await verify(page, info, cspViolations, 'network-' + width, '.net-row:focus');
      if (width >= 1280) {
        await hide.click();
        await expect(page.locator('.device-col')).toBeHidden();
        await expect(page.locator('.net-columns-head .net-host')).toBeVisible();
        await page.screenshot({ path: info.outputPath('network-expanded.png') });
      }
      await page.getByRole('button', { name: 'Mock this response' }).press('Enter');
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByLabel('URL')).toBeFocused();
      expect(await dialog.evaluate((element) => element.clientWidth)).toBeLessThanOrEqual(
        Math.min(560, width - 32),
      );
      await expect(dialog.getByRole('button', { name: 'Save mock' })).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      await page.screenshot({ path: info.outputPath('mock-' + width + '.png'), animations: 'disabled' });
      await dialog.getByRole('combobox').press('Enter');
      await expect(page.getByRole('option', { name: 'POST' })).toBeVisible();
      await assertCleanCspState(page, cspViolations, 'mock select');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(page.getByRole('button', { name: 'Mock this response' })).toBeFocused();
    }
    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
