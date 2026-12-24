import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  assertCleanCspState,
  attachCspViolationTracker,
  focusViaKeyboardTab,
  startCspServer,
} from './reportsCspHarness.ts';
import { sample, previous } from '../test/artifactFixture.ts';

test('APK Analyzer works without a device under production CSP', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mouse-'), 'Sweep both themes at every width');
  const server = await startCspServer([]);
  try {
    const assets = join(server.distDir, 'assets');
    const chunks = readdirSync(assets).filter((name) => /^ApkAnalyzerPage-.*\.js$/.test(name));
    expect(chunks).toHaveLength(1);
    expect(readFileSync(join(assets, chunks[0]!), 'utf8')).not.toMatch(/zod|new\s+Function|Function\s*\(/i);
    const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
    let analyze = false;
    await page.route('**/api/analyze', (route) =>
      route.fulfill({
        json: { androidCli: { capabilities: { analyze } }, analyses: analyze ? [sample, previous] : [] },
      }),
    );
    await page.route('**/api/status/android-cli/refresh', (route) => {
      analyze = true;
      return route.fulfill({
        json: { androidCli: { installed: true, version: '1.1', capabilities: { analyze }, hints: [] } },
      });
    });
    await page.goto(server.baseUrl + '/artifacts/analyze');
    const main = page.locator('.artifact-route');
    await expect(page.locator('.topbar')).toContainText('No device required');
    await expect(page.locator('.topbar')).toContainText('Offline ready');
    await expect(page.locator('.topbar :is(.record-capsule,.target-picker,.install-trigger)')).toHaveCount(0);
    await main.getByRole('button', { name: 'Set up Android CLI' }).click();
    await assertCleanCspState(page, cspViolations, 'setup');
    await page.getByRole('button', { name: 'Re-check' }).click();
    await main.getByLabel('Baseline').selectOption(previous.id);
    await expect(main.getByText('− Removed')).toBeVisible();
    await main.getByLabel('Host path').fill('/build/shop-release.apk');
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390, 430, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await main.getByLabel('Analysis mode', { exact: true }).focus();
      const help = main.getByRole('button', { name: 'About analysis modes' });
      await focusViaKeyboardTab(page, help, 3);
      expect(
        await help.evaluate(
          (el) => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none',
        ),
      ).toBe(true);
      await page.keyboard.press('Enter');
      await expect(page.getByText(/Full analysis downloads/)).toBeVisible();
      await assertCleanCspState(page, cspViolations, 'help');
      await page.keyboard.press('Escape');
      await expect(help).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(main.getByText('Drop file or browse')).toBeFocused();
      await main.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.screenshot({ path: info.outputPath('analyzer-' + width + '.png') });
      expect(
        await main.evaluate((el) =>
          Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - innerWidth),
        ),
        String(width),
      ).toBeLessThanOrEqual(0);
      if (width < 640) await expect(main.getByLabel('Host path')).toHaveCSS('font-size', '16px');
      const failures = await main.evaluate((root) => {
        function luminance(rgb: string) {
          const [r = 0, g = 0, b = 0] = (rgb.match(/[\d.]+/g) ?? [])
            .map((n) => Number(n) / 255)
            .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const failures: string[] = [];
        for (const el of root.querySelectorAll('*')) {
          if (!el.getClientRects().length || el.matches(':disabled')) continue;
          const style = getComputedStyle(el);
          let bg = el;
          while (bg.parentElement && getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)')
            bg = bg.parentElement;
          const back = luminance(getComputedStyle(bg).backgroundColor);
          function check(color: string, min: number) {
            const front = luminance(color);
            if ((Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05) < min)
              failures.push(el.tagName + ' ' + color + ' on ' + getComputedStyle(bg).backgroundColor);
          }
          if (
            [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) ||
            el.matches('input,select')
          )
            check(style.color, 4.5);
          if (el.matches('figure rect')) check(style.fill, 3);
          if (el.matches('input,select')) check(style.borderColor, 3);
        }
        return failures;
      });
      expect(failures).toEqual([]);
    }
    await main.locator('summary').click();
    await expect(main.getByText('-keep class com.example.shop.**')).toBeVisible();
    await assertCleanCspState(page, cspViolations, 'results');
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
