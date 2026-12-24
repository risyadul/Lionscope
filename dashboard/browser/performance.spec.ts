import { test, expect, type Page } from '@playwright/test';
import { PROTOCOL_VERSION, SCREEN_BINARY_KIND } from '@lionscope/protocol/wire';
import { session, frame, cpu, memory, exchange, log, span } from '../test/fixtures.ts';
import { startCspServer, assertCleanCspState, attachCspViolationTracker } from './reportsCspHarness.ts';

async function setup(page: Page) {
  const target = { serial: 'emulator-5554', packageName: 'com.example.shop' };
  // Exercise the real PNG mirror path with a synthetic checkout screen.
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 760;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#faf8f5';
    ctx.fillRect(0, 0, 360, 760);
    ctx.fillStyle = '#252020';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText('‹     Checkout', 22, 72);
    ctx.fillStyle = '#f3e3d2';
    ctx.beginPath();
    ctx.roundRect(22, 105, 316, 255, 20);
    ctx.fill();
    ctx.fillStyle = '#824b32';
    ctx.fillRect(173, 213, 14, 82);
    ctx.beginPath();
    ctx.ellipse(180, 296, 52, 9, 0, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = '#bb6636';
    ctx.beginPath();
    ctx.arc(180, 217, 80, Math.PI, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = '#fff4d7';
    ctx.beginPath();
    ctx.ellipse(180, 217, 80, 9, 0, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = '#252020';
    ctx.fillText('Dome lamp', 22, 405);
    ctx.fillText('$84.00', 258, 405);
    ctx.font = '17px sans-serif';
    ctx.fillText('Walnut   ·   Qty 1', 22, 437);
    ctx.fillText('Standard delivery', 22, 510);
    ctx.fillText('$5.00', 267, 510);
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText('Total', 22, 595);
    ctx.fillText('$89.00', 258, 595);
    ctx.fillStyle = '#984516';
    ctx.beginPath();
    ctx.roundRect(22, 646, 316, 58, 30);
    ctx.fill();
    ctx.fillStyle = 'white';
    ctx.fillText('Place order', 120, 682);
    return canvas.toDataURL().split(',')[1]!;
  });
  await page.routeWebSocket('**/ws/screen**', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'screenInfo',
        serial: target.serial,
        codec: 'png',
        displayWidth: 360,
        displayHeight: 760,
        rotation: 0,
        frameWidth: 360,
        frameHeight: 760,
      }),
    );
    ws.send(Buffer.concat([Buffer.from([SCREEN_BINARY_KIND.frame]), Buffer.from(png, 'base64')]));
  });
  await page.routeWebSocket('**/ws', (ws) => {
    const now = Date.now();
    const send = (message: object) => ws.send(JSON.stringify(message));
    send({
      type: 'hello',
      serverVersion: '0.14.0',
      protocolVersion: PROTOCOL_VERSION,
      bufferWindowMs: 600000,
    });
    send({ type: 'devices', devices: [{ serial: target.serial, state: 'device', model: 'Pixel 9' }] });
    send({
      type: 'androidCli',
      androidCli: {
        installed: true,
        version: '1.1',
        source: 'path',
        hints: [],
        capabilities: { systemtrace: true, systemtracePrepare: true, heapdump: true, composeTracing: true },
      },
    });
    send({
      type: 'session',
      session: session({
        startedAt: now - 300000,
        sdk: {
          connected: true,
          sdkVersion: '0.14.0',
          protocolVersion: 7,
          processName: target.packageName,
          apiLevel: 35,
          framesActive: true,
        },
      }),
    });
    send({ type: 'screen', span: span(now - 15000, null, 'CheckoutScreen') });
    for (let i = 0; i < 150; i++) {
      const ts = now - (149 - i) * 2000;
      const value = Math.round(10 * Math.sin(i / 4) + Math.cos(i * 3) * 5 + 25);
      send({ type: 'cpu', sample: cpu(ts, value, { threads: 50 + Math.floor(value / 3) }) });
      send({ type: 'memory', sample: memory(ts, { totalPssKb: 158000 + (i % 35) * 1200 + value * 135 }) });
      send({
        type: 'frames',
        sample: frame(ts, { fps: 60 - (i % 5), jankCount: i % 5, p90Ms: 8 + (i % 8) }),
      });
      if (i % 3 === 0) send({ type: 'http', exchange: exchange(i + 1, ts) });
    }
    send({
      type: 'logs',
      entries: [log(now - 1000), log(now, { tag: 'ShopRepository', message: 'Cart loaded' })],
    });
  });
  const capture = {
    ...target,
    id: 'sample',
    apiLevel: 35,
    type: 'perfetto',
    sizeBytes: 4194304,
    createdAt: Date.now(),
    summary: {
      type: 'perfetto',
      totalObjects: 12500,
      reachableObjects: 9500,
      shallowBytes: 810000,
      topClasses: [
        { name: 'android.graphics.Bitmap', objects: 36, shallowBytes: 535112 },
        { name: 'com.example.shop.CartItem', objects: 12, shallowBytes: 49632 },
      ],
    },
  };
  await page.route('**/api/heap-dumps**', (route) =>
    route.fulfill({
      json: {
        ok: true,
        capture,
        captures: [
          capture,
          { ...capture, id: 'older', sizeBytes: 3145728, createdAt: capture.createdAt - 60000 },
        ],
        readiness: { heapdump: true, apiLevel: 35 },
        usedBytes: 7340032,
        limits: { count: 5, totalBytes: 1073741824 },
      },
    }),
  );
  await page.route('**/api/system-trace', (route) =>
    route.fulfill({
      json: { ok: true, activeCaptures: [], preparedSessions: [], traceProcessor: { status: 'ready' } },
    }),
  );
  await page.route('**/api/crashes**', (route) =>
    route.fulfill({
      json: {
        ok: true,
        count: 1,
        crashes: [
          {
            ts: Date.now(),
            process: target.packageName,
            kind: 'native',
            thread: 'main',
            pid: 1234,
            tid: 1234,
            exception: 'SIGSEGV',
            message: null,
            stack: ['#00 pc example'],
            droppedLines: 0,
          },
        ],
      },
    }),
  );
}

async function contrast(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((nodes) =>
    nodes.map((node) => {
      const luminance = (rgb: string) => {
        const c = (rgb.match(/\d+/g) ?? [])
          .map((v) => Number(v) / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
      };
      const a = luminance(getComputedStyle(node).color);
      const b = luminance(getComputedStyle(node.closest('.readout') ?? node).backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }),
  );
}

test('Live Performance and Heap under production CSP', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'));
  test.setTimeout(120000);
  const server = await startCspServer([]);
  try {
    const { cspViolations, pageErrors } = await attachCspViolationTracker(page);
    await setup(page);
    await page.goto(server.baseUrl);
    await expect(page.locator('.spark')).toHaveCount(6);
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await fits();
      await expect(page.locator('.readout')).toHaveCount(6);
      expect(
        await page
          .locator('.timeline-toolbar')
          .evaluate((bar) =>
            Array.from(bar.children).every(
              (item) => item.getBoundingClientRect().bottom <= bar.getBoundingClientRect().bottom + 1,
            ),
          ),
      ).toBe(true);
      await expect(page.locator('.lane-plot').first()).toBeVisible();
      expect(
        await page
          .locator('.lane-plot')
          .evaluateAll((plots) =>
            plots.every(
              (plot) =>
                plot.getBoundingClientRect().bottom <=
                plot.closest('.lane')!.getBoundingClientRect().bottom + 1,
            ),
          ),
      ).toBe(true);
      expect(
        Math.min(...(await contrast(page, '.readout-value,.readout dt,.perf-action'))),
      ).toBeGreaterThanOrEqual(4.5);
      expect(Math.min(...(await contrast(page, '.spark')))).toBeGreaterThanOrEqual(3);
      if (width === 1440) await expect(page.locator('.device-canvas')).toHaveAttribute('width', '360');
      await page.screenshot({ path: info.outputPath('performance-' + width + '.png'), fullPage: true });
      if (width === 1440) {
        const mirror = page.locator('.device-col');
        expect(await mirror.evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThan(900);
        const settings = mirror.getByRole('button', { name: 'Mirror settings' });
        await settings.click();
        await expect(page.getByRole('radio', { name: '720p' })).toBeVisible();
        await page.getByRole('button', { name: 'Pin mirror', exact: true }).click();
        await expect(mirror.locator('.device-collapse')).toHaveCount(0);
        await page.getByRole('button', { name: 'Unpin mirror' }).click();
        await assertCleanCspState(page, cspViolations, 'Mirror settings');
        await page.keyboard.press('Escape');
        await expect(settings).toBeFocused();
        await page.locator('.device-collapse').click();
        await expect(page.locator('.device-rail')).toBeVisible();
        await page.locator('.device-rail').click();
      } else {
        await page.locator('.device-toggle').click();
        await expect(page.locator('.device-col[data-mode=overlay]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('.device-col')).toHaveCount(0);
      }
      const trace = page.getByRole('button', { name: 'Record trace' });
      await trace.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByText('Trace Jetpack Compose')).toBeVisible();
      await fits();
      await assertCleanCspState(page, cspViolations, 'trace');
      await page.keyboard.press('Escape');
      await page.locator('#side-tab-screens').focus();
      await page.keyboard.press('End');
      await expect(page.locator('#side-tab-crashes')).toBeFocused();
      await expect(page.getByText('SIGSEGV')).toBeVisible();
      await page.keyboard.press('ArrowLeft');
      const heap = page.locator('#side-tab-heap');
      await expect(heap).toBeFocused();
      expect(await heap.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
      await expect(page.getByText('android.graphics.Bitmap')).toBeVisible();
      await fits();
      await page.getByRole('button', { name: 'Dump heap' }).click();
      await page.getByLabel(/Perfetto heap graph/).check();
      await expect(page.getByText(/HPROF only/)).toBeVisible();
      await fits();
      await assertCleanCspState(page, cspViolations, 'heap');
      await page.screenshot({ path: info.outputPath('heap-' + width + '.png'), fullPage: true });
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await assertCleanCspState(page, cspViolations, 'delete');
      await page.keyboard.press('Escape');
      await heap.focus();
      await page.keyboard.press('Home');
      await expect(page.locator('.spark')).toHaveCount(6);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
