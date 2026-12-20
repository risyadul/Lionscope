import { expect, type Page } from '@playwright/test';

/** Include native disclosures so a regression to an unstyled summary cannot escape this check. */
export async function assertDisclosureTargets(page: Page) {
  const targets = await page
    .locator('summary:visible, button[data-slot="popover-trigger"]:visible')
    .evaluateAll((nodes) => {
      if (window.innerWidth > 640 && !window.matchMedia('(any-pointer: coarse)').matches) return null;
      return nodes.map((node) => {
        const { width, height } = node.getBoundingClientRect();
        return { label: node.getAttribute('aria-label') ?? node.textContent, width, height };
      });
    });
  if (!targets) return;
  expect(targets.length).toBeGreaterThan(0);
  expect(targets.filter(({ width, height }) => width < 44 || height < 44)).toEqual([]);
}
