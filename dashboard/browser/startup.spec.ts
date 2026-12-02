import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`No visible bounds for ${locator}`);
  return box;
}

async function noPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

test('Startup comparison cards and phase breakdown fit without overflow across densities', async ({
  page,
}, info) => {
  await page.goto('/?scenario=startup');
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByText('Cold / Warm / Hot comparison')).toBeVisible();
  await expect(page.getByText('In-app SDK timings')).toBeVisible();
  await expect(page.getByText('System ADB timings')).toBeVisible();

  // Both SDK and ADB source groups render 4 type cards each (8 cards total), never mixing sources.
  const cards = page.locator('.startup-card');
  await expect(cards).toHaveCount(8);

  const filterCold = page.getByRole('button', { name: 'Cold', exact: true });
  const touch = await page.evaluate(() => innerWidth <= 640 || matchMedia('(any-pointer: coarse)').matches);
  const filterBox = await bounds(filterCold);
  if (touch) {
    expect(filterBox.height).toBeGreaterThanOrEqual(44);
  } else {
    expect(filterBox.height).toBeGreaterThanOrEqual(28);
  }

  await filterCold.click();
  await expect(page.getByText('SDK + ADB')).toBeVisible();
  await expect(page.getByText('SDK TTID')).toBeVisible();
  await expect(page.getByText('ContentProviders / AppStartup')).toBeVisible();
  await expect(page.getByText('Application.onCreate')).toBeVisible();
  await expect(page.getByText('di_ready')).toBeVisible();
  await expect(page.locator('.startup-phase-bar')).toBeVisible();

  // Cards stay inside the viewport without horizontal overflow.
  for (let i = 0; i < 8; i++) {
    const box = await bounds(cards.nth(i));
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  }
  await screenshot(page, info, 'startup panel');
  await noPageOverflow(page);
});
