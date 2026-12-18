import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  DB_THREAD,
  DEEP_NESTING_SCREEN_KEY,
  DEEP_NESTING_SESSION_ID,
  MAX_SPANS_SCREEN_KEY,
  MAX_SPANS_SESSION_ID,
  ORDERS_KEY,
  STOPPED_VISIT_SESSION_ID,
  buildDeepNestingDetailsSession,
  buildDetailsSession,
  buildMaxSpansDetailsSession,
  buildStoppedVisitDetailsSession,
} from '../test/reportsDetailsFixtures.ts';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

const shotsDir = process.env.LIONSCOPE_DETAILS_SHOTS_DIR?.trim() || null;
const SWEEP_VIEWPORTS = [
  { width: 320, height: 740 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 900 },
  { width: 1440, height: 900 },
] as const;

let server: CspServerHandle | null = null;

test.beforeAll(async () => {
  server = await startCspServer([
    buildDetailsSession(),
    buildMaxSpansDetailsSession(),
    buildDeepNestingDetailsSession(40),
    buildStoppedVisitDetailsSession(),
  ]);
});

test.afterAll(async () => {
  if (server) await server.close();
});

function detailsUrl(sessionId: string, screenKey: string): string {
  return `${server!.baseUrl}/reports?menu=screens&session=${encodeURIComponent(sessionId)}&screen=${encodeURIComponent(screenKey)}`;
}

async function assertNoHorizontalOverflow(page: Page, rootSelector = '.r-details-root') {
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(pageOverflow).toBeLessThanOrEqual(1);

  const clipped = await page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (!root) return ['missing root'];
    const bad: string[] = [];
    for (const el of root.querySelectorAll('*')) {
      if (el.closest('.sr-only')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right > window.innerWidth + 1) {
        bad.push(`${el.tagName}.${el.className}: right=${Math.round(rect.right)} > ${window.innerWidth}`);
        if (bad.length >= 5) break;
      }
    }
    return bad;
  }, rootSelector);
  expect(clipped).toEqual([]);
}

async function assertDetailsContrast(page: Page, phase: string) {
  const failures = await page.evaluate(() => {
    const root = document.querySelector('.r-details-root');
    if (!root) return ['missing .r-details-root'];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return ['no 2d context'];

    const parseColor = (color: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { rgb: [r!, g!, b!] as [number, number, number], a: a! / 255 };
    };
    const blend = (top: { rgb: [number, number, number]; a: number }, under: [number, number, number]) =>
      [
        top.rgb[0] * top.a + under[0] * (1 - top.a),
        top.rgb[1] * top.a + under[1] * (1 - top.a),
        top.rgb[2] * top.a + under[2] * (1 - top.a),
      ] as [number, number, number];
    const luminance = (rgb: [number, number, number]) => {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const backgroundOf = (el: Element) => {
      const layers: { rgb: [number, number, number]; a: number }[] = [];
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        layers.unshift(parseColor(getComputedStyle(cur).backgroundColor));
      }
      return layers.reduce<[number, number, number]>((under, layer) => blend(layer, under), [255, 255, 255]);
    };

    const bad: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let checked = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.trim() ?? '';
      const el = walker.currentNode.parentElement;
      if (!text || !el || el.closest('.sr-only, script, title')) continue;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.visibility === 'hidden' || rect.width < 1 || rect.height < 1) continue;
      const bg = backgroundOf(el);
      const fg = blend(parseColor(style.color), bg);
      const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (hi! + 0.05) / (lo! + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const isLarge = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      const needed = isLarge ? 3.0 : 4.5;
      checked += 1;
      if (ratio < needed) {
        bad.push(`"${text.slice(0, 32)}" ratio=${ratio.toFixed(2)} < ${needed} (${style.color} on bg)`);
      }
    }
    if (checked < 10) bad.push(`expected >= 10 text nodes checked, saw ${checked}`);
    return bad;
  });
  expect(failures, `AA contrast failures during ${phase}`).toEqual([]);
}

async function saveShot(target: Locator, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await target.scrollIntoViewIfNeeded();
  await target.screenshot({ path: path.join(shotsDir, name) });
}

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error(`Expected visible box for ${String(locator)}`);
  return b;
}

async function assertActiveRowNotObscured(page: Page, phase: string) {
  const status = await page.evaluate(() => {
    const treeEl = document.querySelector('[role="tree"]');
    if (!treeEl) return { ok: false, reason: 'missing [role="tree"]' };
    const activeId = treeEl.getAttribute('aria-activedescendant');
    const item = activeId ? document.getElementById(activeId) : null;
    if (!item) return { ok: false, reason: `missing active treeitem (${activeId})` };
    const scroller = treeEl.closest('.overflow-y-auto');
    if (!scroller || !scroller.firstElementChild) return { ok: false, reason: 'missing waterfall scroller' };
    const headerBox = scroller.firstElementChild.getBoundingClientRect();
    const frameBox = scroller.getBoundingClientRect();
    const itemBox = item.getBoundingClientRect();
    const centerX = itemBox.left + Math.min(itemBox.width / 2, 120);
    const centerY = itemBox.top + itemBox.height / 2;
    const hit = document.elementFromPoint(centerX, centerY);
    return {
      ok:
        document.activeElement === treeEl &&
        itemBox.top >= headerBox.bottom - 1 &&
        itemBox.bottom <= frameBox.bottom + 1 &&
        hit !== null &&
        item.contains(hit),
      hasFocus: document.activeElement === treeEl,
      scrollTop: scroller.scrollTop,
      itemTop: Math.round(itemBox.top),
      headerBottom: Math.round(headerBox.bottom),
      itemBottom: Math.round(itemBox.bottom),
      frameBottom: Math.round(frameBox.bottom),
      hitTag: hit ? `${hit.tagName}.${hit.className}` : 'null',
      coveredByItem: hit !== null && item.contains(hit),
    };
  });
  expect(status.ok, `${phase}: ${JSON.stringify(status)}`).toBe(true);
}

test('Show details renders cleanly at 320, 390, 768, 1024, and 1440 px in light and dark with AA contrast', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'Full viewport/theme sweep runs once on mouse-light');
  test.setTimeout(90_000);

  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const viewport of SWEEP_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const res = await page.goto(detailsUrl('ses_details_01', ORDERS_KEY));
      expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
      await page.evaluate(() => document.fonts.ready);

      await page.getByRole('button', { name: /Show details/ }).click();
      await expect(page.getByRole('tree')).toBeVisible();
      await page.waitForTimeout(80);
      await saveShot(page.locator('.r-screen-details'), `details-${scheme}-${viewport.width}.png`);

      // Open StepFacts and Time per function + marked function before auditing layout & contrast.
      await page.getByRole('treeitem', { name: /^OrdersActivity\.onCreate/ }).click();
      await expect(page.getByRole('region', { name: 'Facts about OrdersActivity.onCreate' })).toBeVisible();
      await page.getByRole('button', { name: /^Time per function/ }).click();
      await page.getByRole('button', { name: 'ItemAdapter.bind' }).click();
      await expect(page.getByRole('treeitem', { name: /, marked$/ })).toHaveCount(4);
      await page.waitForTimeout(80);

      if (viewport.width === 1440) {
        await saveShot(
          page.locator('.r-screen-details'),
          `details-functions-${scheme}-${viewport.width}.png`,
        );
      }

      await assertNoHorizontalOverflow(page);
      await assertDetailsContrast(page, `${scheme}-${viewport.width}`);
      await assertCleanCspState(page, cspViolations, `${scheme}-${viewport.width}`);

      if (viewport.width < 640) {
        const search = page.getByRole('searchbox', { name: 'Find a step by name or library' });
        expect((await box(search)).height).toBeGreaterThanOrEqual(44);
        const searchFontPx = await search.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
        expect(searchFontPx).toBeGreaterThanOrEqual(16);

        for (const label of ['Visit shown in details', 'Thread', 'Order']) {
          expect((await box(page.getByRole('combobox', { name: label }))).height).toBeGreaterThanOrEqual(44);
        }
        expect((await box(page.getByText('Waiting path only'))).height).toBeGreaterThanOrEqual(44);
        expect(
          (await box(page.getByRole('button', { name: /^Time per function/ }))).height,
        ).toBeGreaterThanOrEqual(44);
      }
    }
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Show details supports ARIA tree keyboard walk, filters, zoom, visit switch, and Time per function', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  await page.goto(detailsUrl('ses_details_01', ORDERS_KEY));
  await page.evaluate(() => document.fonts.ready);

  await page.getByRole('button', { name: /Show details/ }).click();
  const tree = page.getByRole('tree');
  await expect(tree).toHaveAttribute('aria-label', 'Steps of this visit, by start time');
  await expect(tree).toBeVisible();

  // Tab from Open all branches onto the tree so Chromium applies :focus-visible outline.
  await page.getByRole('button', { name: 'Open all branches' }).focus();
  await page.keyboard.press('Tab');

  const readTreeState = () =>
    page.evaluate(() => {
      const treeEl = document.querySelector('[role="tree"]')!;
      const activeId = treeEl.getAttribute('aria-activedescendant');
      const item = activeId ? document.getElementById(activeId) : null;
      const scroller = treeEl.closest('.overflow-y-auto')!;
      const headerBox = scroller.firstElementChild!.getBoundingClientRect();
      const itemBox = item?.getBoundingClientRect();
      const frameBox = scroller.getBoundingClientRect();
      const outline = item ? getComputedStyle(item) : null;
      return {
        hasFocus: document.activeElement === treeEl,
        onlyTreeItems: [...treeEl.children].every((el) => el.getAttribute('role') === 'treeitem'),
        label: item?.getAttribute('aria-label') ?? null,
        level: Number(item?.getAttribute('aria-level')),
        pos: Number(item?.getAttribute('aria-posinset')),
        setSize: Number(item?.getAttribute('aria-setsize')),
        expanded: item?.getAttribute('aria-expanded') ?? null,
        detailsId: item?.getAttribute('aria-details') ?? null,
        isRingVisible:
          outline !== null && outline.outlineStyle !== 'none' && Number.parseFloat(outline.outlineWidth) >= 2,
        inView:
          itemBox !== undefined &&
          itemBox.top >= headerBox.bottom - 1 &&
          itemBox.bottom <= frameBox.bottom + 1,
      };
    });

  let state = await readTreeState();
  expect(state.hasFocus).toBe(true);
  expect(state.onlyTreeItems).toBe(true);
  expect(state.isRingVisible).toBe(true);
  expect([state.level, state.pos, state.setSize, state.expanded]).toEqual([1, 1, 5, 'false']);

  await page.keyboard.press('ArrowRight'); // expands OrdersActivity.onCreate
  state = await readTreeState();
  expect(state.expanded).toBe('true');

  await page.keyboard.press('ArrowRight'); // moves into inflate activity_orders
  state = await readTreeState();
  expect(state.label).toMatch(/^inflate activity_orders/);
  expect(state.level).toBe(2);

  await page.keyboard.press('ArrowDown'); // moves onto "4 short steps"
  state = await readTreeState();
  expect(state.label).toMatch(/^4 short steps/);
  expect(state.expanded).toBe('false');

  await page.keyboard.press('Enter'); // expands 4 short steps
  state = await readTreeState();
  expect(state.expanded).toBe('true');

  await page.keyboard.press('ArrowDown'); // moves onto first ItemAdapter.bind
  await page.keyboard.press('Enter'); // opens StepFacts
  state = await readTreeState();
  expect(state.detailsId).not.toBeNull();
  const facts = page.locator(`[id="${state.detailsId}"]`);
  await expect(facts).toBeVisible();
  await expect(facts).toContainText('InsideOrdersActivity.onCreate');
  await expect(facts).toContainText('EvidenceMeasured');

  // Escape closes StepFacts while focus is in the tree or inside StepFacts.
  await page.keyboard.press('Escape');
  await expect(facts).toHaveCount(0);

  // Re-open with Enter, zoom into step, then reset zoom via "Show the whole visit".
  await page.keyboard.press('Enter');
  const reopenedFacts = page.getByRole('region', { name: 'Facts about ItemAdapter.bind' });
  await expect(reopenedFacts).toBeVisible();
  await reopenedFacts.getByRole('button', { name: 'Zoom to this step' }).click();
  await expect(page.getByRole('button', { name: 'Show the whole visit' })).toBeVisible();
  await page.getByRole('button', { name: 'Show the whole visit' }).click();
  await expect(page.getByRole('button', { name: 'Show the whole visit' })).toHaveCount(0);
  await reopenedFacts.getByRole('button', { name: 'Close' }).click();
  await expect(reopenedFacts).toHaveCount(0);

  // Filters and sort order
  const search = page.getByRole('searchbox', { name: 'Find a step by name or library' });
  await search.fill('ItemAdapter');
  await expect(page.getByText(/4 steps of 10, 24 ms of their own time/)).toBeVisible();
  await search.fill('no-such-step');
  await expect(page.getByText(/No step matches\./)).toBeVisible();
  await page.getByRole('button', { name: 'Show all steps' }).click();

  await page.getByText('Waiting path only').click();
  await expect(page.getByRole('treeitem', { name: /ran alongside|ran after/i })).toHaveCount(0);
  await page.getByText('Waiting path only').click();

  await page.getByRole('combobox', { name: 'Order' }).click();
  await page.getByRole('option', { name: 'Longest first' }).click();
  await expect(tree).toHaveAttribute('aria-label', 'Steps of this visit, longest first');
  await expect(tree.getByRole('treeitem').first()).toHaveAttribute(
    'aria-label',
    /^GET \/v1\/orders, 1\.30 s/,
  );

  await page.getByRole('combobox', { name: 'Thread' }).click();
  await page.getByRole('option', { name: new RegExp(`^thread ${DB_THREAD}`) }).click();
  await expect(tree.getByRole('treeitem')).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Thread' }).click();
  await page.getByRole('option', { name: 'All threads' }).click();

  // Switch kept visit
  await page.getByRole('combobox', { name: 'Visit shown in details' }).click();
  await page.getByRole('option', { name: /^Slowest visit/ }).click();
  await expect(tree.getByRole('treeitem', { name: /^GET \/v1\/orders, 1\.52 s/ })).toBeVisible();

  // Open Time per function, verify semantic steps + methodStats rows, mark ItemAdapter.bind, then Clear.
  const functionsToggle = page.getByRole('button', { name: /^Time per function/ });
  await expect(functionsToggle).toHaveAttribute('aria-expanded', 'false');
  await functionsToggle.click();
  await expect(page.getByRole('button', { name: 'GET /v1/orders' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'OrderDao.recent()' })).toBeVisible();
  await expect(page.getByText('CountryJsonAdapter.fromJson')).toBeVisible();
  await expect(page.getByText('0 of 90 calls recorded as steps')).toBeVisible();
  await expect(page.getByText('4 of 12 calls recorded as steps')).toBeVisible();
  await page.getByRole('button', { name: 'ItemAdapter.bind' }).click();
  await expect(page.getByText(/4 of 12 calls recorded as steps, 42 ms total \(inclusive\)/)).toBeVisible();
  const marked = page.getByRole('treeitem', { name: /, marked$/ });
  await expect(marked).toHaveCount(4);
  const firstMarkedInView = await marked.first().evaluate((el) => {
    const scroller = el.closest('.overflow-y-auto')!;
    const frame = scroller.getBoundingClientRect();
    const header = scroller.firstElementChild!.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return b.top >= header.bottom - 1 && b.bottom <= frame.bottom + 1;
  });
  expect(firstMarkedInView).toBe(true);
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(marked).toHaveCount(0);

  await assertNoHorizontalOverflow(page);
  await assertCleanCspState(page, cspViolations, 'Interactive details complete');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Show details virtualises the 1,500-step limit cleanly and keeps Time per function responsive', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  await page.goto(detailsUrl(MAX_SPANS_SESSION_ID, MAX_SPANS_SCREEN_KEY));
  await page.evaluate(() => document.fonts.ready);

  await page.getByRole('button', { name: /Show details/ }).click();
  const tree = page.getByRole('tree');
  await expect(tree).toBeVisible();
  await expect(page.getByText('1500 steps')).toBeVisible();

  await page.evaluate(() => {
    const w = window as unknown as { __r15LongTasks?: number[] };
    w.__r15LongTasks = [];
    if (typeof PerformanceObserver !== 'undefined') {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) w.__r15LongTasks!.push(entry.duration);
      });
      obs.observe({ type: 'longtask', buffered: false });
    }
  });

  await page.getByRole('button', { name: 'Open all branches' }).click();

  const initialDomRows = await tree.locator('> [role="treeitem"]').count();
  expect(initialDomRows).toBeGreaterThan(0);
  expect(initialDomRows).toBeLessThan(60);

  // Filter to CatalogRow so grouping turns off and > 1,400 live rows enter the tree, proving virtualisation holds.
  const search = page.getByRole('searchbox', { name: 'Find a step by name or library' });
  await search.fill('CatalogRow');
  await expect(page.getByText(/1403 steps of 1500/)).toBeVisible();
  expect(await tree.locator('> [role="treeitem"]').count()).toBeLessThan(60);

  await tree.focus();
  await page.keyboard.press('End');
  await expect(tree.locator('> [role="treeitem"]')).not.toHaveCount(0);
  expect(await tree.locator('> [role="treeitem"]').count()).toBeLessThan(60);
  await page.keyboard.press('Home');
  await search.fill('');

  // Time per function on 1,500 steps with missing methodStats falls back honestly to spans and marks steps.
  await page.getByRole('button', { name: /^Time per function/ }).click();
  await expect(page.getByText(/Method statistics were not recorded for this visit/)).toBeVisible();
  await page.getByRole('button', { name: 'CountryJsonAdapter.fromJson' }).click();
  await expect(page.getByText(/90 recorded steps, 0\.14 s of their own time/)).toBeVisible();
  const marked = tree.getByRole('treeitem', { name: /, marked$/ });
  expect(await marked.count()).toBeGreaterThan(5);
  expect(await tree.locator('> [role="treeitem"]').count()).toBeLessThan(60);

  const inView = await marked.first().evaluate((el) => {
    const scroller = el.closest('.overflow-y-auto')!;
    const frame = scroller.getBoundingClientRect();
    const header = scroller.firstElementChild!.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return b.top >= header.bottom - 1 && b.bottom <= frame.bottom + 1;
  });
  expect(inView).toBe(true);
  await page.getByRole('button', { name: 'Clear' }).click();

  const longTasks = await page.evaluate(
    () => (window as unknown as { __r15LongTasks?: number[] }).__r15LongTasks ?? [],
  );
  expect(longTasks.filter((ms) => ms >= 500)).toEqual([]);

  await assertNoHorizontalOverflow(page);
  await assertCleanCspState(page, cspViolations, '1,500-step limit');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Show details navigates 40-level deep nesting by keyboard without horizontal overflow', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  await page.goto(detailsUrl(DEEP_NESTING_SESSION_ID, DEEP_NESTING_SCREEN_KEY));
  await page.evaluate(() => document.fonts.ready);

  await page.getByRole('button', { name: /Show details/ }).click();
  const tree = page.getByRole('tree');
  await expect(tree).toBeVisible();
  await page.getByRole('button', { name: 'Open all branches' }).click();

  await tree.focus();
  await page.keyboard.press('End');

  const leafId = await tree.getAttribute('aria-activedescendant');
  expect(leafId).not.toBeNull();
  const leaf = page.locator(`[id="${leafId}"]`);
  await expect(leaf).toHaveAttribute('aria-level', '40');
  await expect(leaf).toHaveAttribute('aria-label', /^DepthLayer40\.render/);

  await page.keyboard.press('Enter');
  const facts = page.getByRole('region', { name: 'Facts about DepthLayer40.render' });
  await expect(facts).toBeVisible();
  await expect(facts).toContainText('InsideDepthLayer39.render');

  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowLeft');
  const parentId = await tree.getAttribute('aria-activedescendant');
  await expect(page.locator(`[id="${parentId}"]`)).toHaveAttribute('aria-level', '39');

  const scrollerOverflow = await tree.evaluate((el) => {
    const scroller = el.closest('.overflow-y-auto')!;
    return scroller.scrollWidth - scroller.clientWidth;
  });
  expect(scrollerOverflow).toBeLessThanOrEqual(1);
  await assertNoHorizontalOverflow(page);
  await assertCleanCspState(page, cspViolations, '40-level nesting');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Show details keeps the focused tree row clear of the sticky axis on Tab-in and Close at 1440 and 390 px', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mouse-light', 'Tests explicit 1440 and 390 px viewports once');

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto(detailsUrl(MAX_SPANS_SESSION_ID, MAX_SPANS_SCREEN_KEY));
    await page.evaluate(() => document.fonts.ready);

    await page.getByRole('button', { name: /Show details/ }).click();
    const tree = page.getByRole('tree');
    await expect(tree).toBeVisible();

    // 1. Slow branches open (overflowing list): Tab into tree, open facts, click Close.
    await page.getByRole('button', { name: 'Open all branches' }).focus();
    await page.keyboard.press('Tab');
    await assertActiveRowNotObscured(page, `${viewport.width}px slow-branches Tab-in`);

    await page.keyboard.press('Enter');
    const closeSlow = page.getByRole('button', { name: 'Close' });
    await expect(closeSlow).toBeVisible();
    await closeSlow.click();
    await assertActiveRowNotObscured(page, `${viewport.width}px slow-branches Close`);

    // 2. All branches open: Tab into tree, open facts, click Close.
    await page.getByRole('button', { name: 'Open all branches' }).click();
    await page.getByRole('button', { name: 'Open slow branches only' }).focus();
    await page.keyboard.press('Tab');
    await assertActiveRowNotObscured(page, `${viewport.width}px all-open Tab-in`);

    await page.keyboard.press('Enter');
    const closeAll = page.getByRole('button', { name: 'Close' });
    await expect(closeAll).toBeVisible();
    await closeAll.click();
    await assertActiveRowNotObscured(page, `${viewport.width}px all-open Close`);

    // 3. Pointer scroll + click on a scrolled-into row keeps the clicked row (not row 0) focused/opened.
    const scroller = page.locator('.r-details-root .overflow-y-auto');
    await scroller.evaluate((el) => {
      el.scrollTop = 400;
    });
    await page.waitForTimeout(50);
    const midRow = await page.evaluate(() => {
      const scrollerEl = document.querySelector('.r-details-root .overflow-y-auto')!;
      const headerBottom = scrollerEl.firstElementChild!.getBoundingClientRect().bottom;
      const candidate = [...scrollerEl.querySelectorAll('[role="treeitem"]')].find(
        (el) => el.id.includes('-step:') && el.getBoundingClientRect().top > headerBottom + 40,
      );
      return candidate?.id ?? null;
    });
    expect(midRow).not.toBeNull();
    await page.locator(`[id="${midRow}"]`).click();
    await expect(page.getByRole('button', { name: 'Close' })).toBeVisible();
    const scrollAfterClick = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollAfterClick).toBeGreaterThan(200);
  }
});

test('Show details explains a force-stopped slowest visit without steps in light and dark', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light' && info.project.name !== 'mouse-dark',
    'Covers mouse light and dark contrast for stopped visit empty state',
  );
  const cspViolations = attachCspViolationTracker(page);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(detailsUrl(STOPPED_VISIT_SESSION_ID, ORDERS_KEY));
  await page.evaluate(() => document.fonts.ready);

  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('tree')).toBeVisible();

  await page.getByRole('combobox', { name: 'Visit shown in details' }).click();
  await page.getByRole('option', { name: /^Slowest visit/ }).click();

  await expect(page.getByText(/The app stopped before detailed step timings were sent/)).toBeVisible();
  await expect(page.getByRole('tree')).toBeHidden();

  await assertDetailsContrast(page, `${info.project.name} stopped slowest visit`);
  await assertNoHorizontalOverflow(page);
  await assertCleanCspState(page, cspViolations, 'stopped slowest visit');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
