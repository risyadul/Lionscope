import { SCREEN_BINARY_KIND } from '@lionscope/protocol/wire';
import type { Page } from '@playwright/test';

export async function mockDeviceRoutes(page: Page, target: { serial: string; packageName: string }) {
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
}
