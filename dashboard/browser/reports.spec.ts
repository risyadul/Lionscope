import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import {
  analyzeRecordedSession,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';

const SYNTHETIC_SESSIONS_RESPONSE = {
  sessions: [
    {
      id: 'ses_fixture_01',
      title: 'Checkout benchmark',
      status: 'complete',
      kept: true,
      startedAt: 1_760_000_000_000,
      endedAt: 1_760_000_720_000,
      durationMs: 720_000,
      sizeBytes: 512_000,
      active: false,
      header: {
        type: 'header',
        id: 'ses_fixture_01',
        schemaVersion: 1,
        startedAt: 1_760_000_000_000,
        endedAt: 1_760_000_720_000,
        status: 'complete',
        title: 'Checkout benchmark',
        kept: true,
        app: {
          packageName: 'com.example.notes',
          versionName: '1.4.0',
          versionCode: 140,
          debuggable: true,
          sdkVersion: '0.14.0',
          sdkOptions: null,
        },
        device: {
          model: 'Pixel 8',
          apiLevel: 35,
          emulator: true,
          renderer: null,
          refreshRateHz: 60,
          cores: 8,
        },
        network: {
          type: 'wifi',
          mocksActive: false,
        },
        privacy: {
          storageRead: true,
          networkBodies: true,
        },
      },
    },
    {
      id: 'ses_fixture_02',
      title: 'Offline smoke run',
      status: 'interrupted',
      kept: false,
      startedAt: 1_759_990_000_000,
      endedAt: 1_759_990_240_000,
      durationMs: 240_000,
      sizeBytes: 128_000,
      active: false,
      header: {
        type: 'header',
        id: 'ses_fixture_02',
        schemaVersion: 1,
        startedAt: 1_759_990_000_000,
        endedAt: 1_759_990_240_000,
        status: 'interrupted',
        title: 'Offline smoke run',
        kept: false,
        app: {
          packageName: 'com.example.reader',
          versionName: '2.0.0',
          versionCode: 200,
          debuggable: false,
          sdkVersion: '0.14.0',
          sdkOptions: null,
        },
        device: {
          model: 'Galaxy A54',
          apiLevel: 34,
          emulator: false,
          renderer: null,
          refreshRateHz: 120,
          cores: 8,
        },
        network: {
          type: null,
          mocksActive: false,
        },
        privacy: {
          storageRead: true,
          networkBodies: false,
        },
      },
    },
    {
      id: 'ses_fixture_03',
      title: 'Catalog browsing pass',
      status: 'complete',
      kept: false,
      startedAt: 1_759_980_000_000,
      endedAt: 1_759_980_300_000,
      durationMs: 300_000,
      sizeBytes: 192_000,
      active: false,
      header: {
        type: 'header',
        id: 'ses_fixture_03',
        schemaVersion: 1,
        startedAt: 1_759_980_000_000,
        endedAt: 1_759_980_300_000,
        status: 'complete',
        title: 'Catalog browsing pass',
        kept: false,
        app: {
          packageName: 'com.example.catalog',
          versionName: '1.9.2',
          versionCode: 192,
          debuggable: true,
          sdkVersion: '0.14.0',
          sdkOptions: null,
        },
        device: {
          model: 'Pixel 8',
          apiLevel: 35,
          emulator: true,
          renderer: null,
          refreshRateHz: 60,
          cores: 8,
        },
        network: {
          type: 'wifi',
          mocksActive: false,
        },
        privacy: {
          storageRead: true,
          networkBodies: true,
        },
      },
    },
  ],
  totalBytes: 832_000,
  limits: {
    maxStoredSessions: 30,
    maxStoreBytes: 268_435_456,
    maxSessionBytes: 8_388_608,
  },
  recorder: {
    enabled: true,
    recording: false,
    activeSessionId: null,
  },
};

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Expected visible bounding box for ${locator}`);
  return box;
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width - 0.5 &&
    a.x + a.width > b.x + 0.5 &&
    a.y < b.y + b.height - 0.5 &&
    a.y + a.height > b.y + 0.5
  );
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

interface MockSessionItem {
  id: string;
  title: string;
  status: string;
  kept: boolean;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  sizeBytes: number;
  active: boolean;
  header: {
    type: string;
    id: string;
    schemaVersion: number;
    startedAt: number;
    endedAt: number;
    status: string;
    title: string;
    kept: boolean;
    app: {
      packageName: string;
      versionName: string;
      versionCode: number;
      debuggable: boolean;
      sdkVersion: string;
      sdkOptions: null;
    };
    device: {
      model: string;
      apiLevel: number;
      emulator: boolean;
      renderer: null;
      refreshRateHz: number;
      cores: number;
    };
    network: {
      type: string | null;
      mocksActive: boolean;
    };
    privacy: {
      storageRead: boolean;
      networkBodies: boolean;
    };
  };
}

interface MockSessionsResponse {
  sessions: readonly MockSessionItem[];
  totalBytes: number;
  limits: {
    maxStoredSessions: number;
    maxStoreBytes: number;
    maxSessionBytes: number;
  };
  recorder: {
    enabled: boolean;
    recording: boolean;
    activeSessionId: string | null;
  };
}

function buildDetailResponse(item: MockSessionItem) {
  const session: RecordedSessionV1 = {
    header: item.header as unknown as RecordedSessionHeader,
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
  return {
    session: {
      header: session.header,
      visits: session.visits,
      startups: session.startups,
      buckets: session.buckets,
      crashes: session.crashes,
      anrs: session.anrs,
      truncations: session.truncations,
    },
    detailRefs: [],
    analysis: analyzeRecordedSession(session),
    sizeBytes: item.sizeBytes,
    active: item.active,
    droppedTrailingLine: false,
  };
}

async function mockReportsApi(page: Page, response: MockSessionsResponse = SYNTHETIC_SESSIONS_RESPONSE) {
  await page.route('**/api/reports/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/reports/sessions') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(response),
      });
      return;
    }
    const match = /^\/api\/reports\/sessions\/([^/]+)$/.exec(pathname);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      const item = response.sessions.find((s) => s.id === id);
      if (item) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(buildDetailResponse(item)),
        });
        return;
      }
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: `Session "${id}" not found` }),
      });
      return;
    }
    await route.continue();
  });
}

const pageErrors = new WeakMap<Page, string[]>();
const expectedConsoleErrors = new WeakMap<Page, RegExp[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  expectedConsoleErrors.set(page, []);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
});

test.afterEach(async ({ page }) => {
  const expected = expectedConsoleErrors.get(page) ?? [];
  const unexpected = (pageErrors.get(page) ?? []).filter(
    (msg) => !expected.some((pattern) => pattern.test(msg)),
  );
  expect(unexpected).toEqual([]);
});

test('Reports shell fits viewport in both themes, persists URL state across reloads, and respects touch sizes', async ({
  page,
}, info) => {
  await mockReportsApi(page);
  const viewportWidth = info.project.use.viewport!.width;

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?scenario=reports&menu=overview');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText('Checkout benchmark');
  await expect(page).toHaveURL(/session=ses_fixture_01/);
  await assertNoHorizontalOverflow(page);

  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 241, 244)');

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(20, 20, 20)');
  await assertNoHorizontalOverflow(page);

  for (const locator of [
    page.locator('aside'),
    page.getByRole('navigation', { name: 'Reports menu' }),
    page.getByRole('banner'),
    page.locator('#reports-main'),
  ]) {
    const box = await bounds(locator);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth + 1);
  }

  const isTouchOrNarrow = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  if (isTouchOrNarrow) {
    for (const control of [
      page.getByRole('button', { name: 'Overview', exact: true }),
      page.getByRole('button', { name: /Color theme:/ }),
      page.getByRole('button', { name: 'Session info' }),
      page.getByRole('button', { name: 'Export' }),
    ]) {
      const box = await bounds(control);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
  }

  // Manual theme toggle pins Light even while OS colorScheme is dark.
  const themeButton = page.getByRole('button', { name: /Color theme:/ });
  await themeButton.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 241, 244)');
  await themeButton.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(20, 20, 20)');
  await themeButton.click();
  expect(await page.evaluate(() => document.documentElement.hasAttribute('data-theme'))).toBe(false);

  // Switch session, verify single-line options stay aligned, SessionInfo reports null network honestly, and URL state survives reload.
  await page.getByRole('combobox', { name: 'Recorded session' }).click();
  const options = page.getByRole('option');
  await expect(options).toHaveCount(3);

  const optionLefts: number[] = [];
  for (let i = 0; i < 3; i++) {
    const option = options.nth(i);
    const optionBox = await bounds(option);
    const labelBox = await bounds(option.locator('span').nth(1));

    expect(optionBox.x).toBeGreaterThanOrEqual(0);
    expect(optionBox.x + optionBox.width).toBeLessThanOrEqual(viewportWidth + 1);
    expect(optionBox.width).toBeGreaterThanOrEqual(200);
    expect(optionBox.height).toBeLessThanOrEqual(72);
    expect(labelBox.width).toBeGreaterThanOrEqual(160);
    expect(labelBox.height).toBeLessThanOrEqual(28);
    optionLefts.push(labelBox.x);
  }
  for (const leftX of optionLefts) {
    expect(Math.abs(leftX - optionLefts[0]!)).toBeLessThanOrEqual(1);
  }

  await page.getByRole('option', { name: /Offline smoke run/ }).click();
  await page.getByRole('button', { name: 'Session info' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').getByText('Not available yet').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Screens', exact: true }).click();
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(/session=ses_fixture_02/);

  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('button', { name: 'Screens', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await page.getByRole('button', { name: 'Session info' }).click();
  await expect(page.getByRole('dialog').getByText('2.0.0 (release)')).toBeVisible();
  await page.keyboard.press('Escape');
  await assertNoHorizontalOverflow(page);
});

test('resolves unknown session ids to a not-found state with recovery', async ({ page }) => {
  await mockReportsApi(page);
  await page.goto('/?scenario=reports&menu=overview&session=ses_unknown_404');
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByRole('heading', { name: 'Session not found' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('ses_unknown_404');
  await expect(page.getByText('1.4.0 (debug)')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Session info: no session selected' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Export: no session selected' })).toBeDisabled();
  await assertNoHorizontalOverflow(page);

  await page.getByRole('button', { name: 'Open latest session' }).click();
  await expect(page.getByRole('heading', { name: 'Session not found' })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText('Checkout benchmark');
  await expect(page).toHaveURL(/session=ses_fixture_01/);
  await assertNoHorizontalOverflow(page);
});

async function tabUntilFocused(
  page: Page,
  target: Locator,
  direction: 'forward' | 'backward' = 'forward',
  maxTabs = 25,
) {
  const key = direction === 'backward' ? 'Shift+Tab' : 'Tab';
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press(key);
    if (await target.evaluate((el) => document.activeElement === el)) return;
  }
  throw new Error(`Did not reach ${target} via ${key} within ${maxTabs} presses`);
}

test('supports keyboard navigation across header controls, menus, and disclosure', async ({ page }) => {
  await mockReportsApi(page);
  await page.goto('/?scenario=reports&menu=overview');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();

  const infoButton = page.getByRole('button', { name: 'Session info' });
  await tabUntilFocused(page, infoButton);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(infoButton).toBeFocused();

  const exportButton = page.getByRole('button', { name: 'Export' });
  await tabUntilFocused(page, exportButton);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).not.toBeVisible();
  await expect(exportButton).toBeFocused();

  const themeButton = page.getByRole('button', { name: /Color theme:/ });
  await tabUntilFocused(page, themeButton, 'backward');
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  const screensNav = page.getByRole('button', { name: 'Screens', exact: true });
  await tabUntilFocused(page, screensNav, 'backward');
  await page.keyboard.press('Enter');
  await expect(screensNav).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/menu=screens/);

  const sessionsNav = page.getByRole('button', { name: 'Sessions', exact: true });
  await tabUntilFocused(page, sessionsNav);
  await page.keyboard.press('Enter');
  await expect(sessionsNav).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/menu=sessions/);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toHaveCount(0);

  const compareNav = page.getByRole('button', { name: 'Compare', exact: true });
  await tabUntilFocused(page, compareNav, 'backward');
  await page.keyboard.press('Enter');
  await expect(compareNav).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toHaveCount(0);

  const overviewNav = page.getByRole('button', { name: 'Overview', exact: true });
  await tabUntilFocused(page, overviewNav, 'backward');
  await page.keyboard.press('Enter');
  await expect(overviewNav).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/menu=overview/);
});

test('passes 320, 390, 768, 1024, and 1440 px layout across all four views, 176 px rail, visible Live Profiler, Recorder off, 16 px input, and AA contrast in light and dark', async ({
  page,
}, info) => {
  // Run the full width matrix once from the mouse-light project so every R10/R11 breakpoint is verified.
  test.skip(info.project.name !== 'mouse-light', 'Full breakpoint matrix runs once under mouse-light');

  await page.route('**/api/reports/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/reports/sessions') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...SYNTHETIC_SESSIONS_RESPONSE,
          recorder: { enabled: false, recording: false, activeSessionId: null },
        }),
      });
      return;
    }
    const match = /^\/api\/reports\/sessions\/([^/]+)$/.exec(pathname);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      const item = SYNTHETIC_SESSIONS_RESPONSE.sessions.find((s) => s.id === id);
      if (item) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(buildDetailResponse(item)),
        });
        return;
      }
    }
    await route.continue();
  });

  const measureContrast = () =>
    page.evaluate(() => {
      const parseRgb = (css: string): [number, number, number, number] => {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(css);
        if (!m) return [0, 0, 0, 0];
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      };
      const lum = (r: number, g: number, b: number) => {
        const f = (c: number) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (fg: [number, number, number], bg: [number, number, number]) => {
        const l1 = lum(fg[0], fg[1], fg[2]);
        const l2 = lum(bg[0], bg[1], bg[2]);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const bgOf = (el: Element): [number, number, number] => {
        let cur: Element | null = el;
        while (cur) {
          const [r, g, b, a] = parseRgb(getComputedStyle(cur).backgroundColor);
          if (a > 0.9) return [r, g, b];
          cur = cur.parentElement;
        }
        const [r, g, b] = parseRgb(getComputedStyle(document.body).backgroundColor);
        return [r, g, b];
      };

      const selectors = [
        'aside nav button',
        'aside nav a',
        '[data-slot="recorder-status"]',
        'header:not(.r-panel-header) [role="combobox"]',
        'header:not(.r-panel-header) button',
      ];
      const failures: string[] = [];
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const [r, g, b] = parseRgb(style.color);
          const bg = bgOf(el);
          const c = ratio([r, g, b], bg);
          if (c < 4.5) {
            failures.push(`${sel} "${(el.textContent ?? '').trim()}" contrast=${c.toFixed(2)}:1`);
          }
        }
      }
      return failures;
    });

  for (const width of [320, 390, 768, 1024, 1440] as const) {
    await page.setViewportSize({ width, height: 844 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/?scenario=reports&menu=overview');
      await page.evaluate(() => document.fonts.ready);

      // Verify <main> inherits R10 base typography & ink without needing `.r-view`.
      const mainStyles = await page.locator('#reports-main').evaluate((el) => {
        const s = getComputedStyle(el);
        return { fontSize: s.fontSize, lineHeight: s.lineHeight, color: s.color };
      });
      expect(mainStyles.fontSize).toBe('16px');
      expect(mainStyles.lineHeight).toBe('24px');
      expect(mainStyles.color).toBe(scheme === 'light' ? 'rgb(35, 44, 55)' : 'rgb(222, 222, 222)');

      if (width >= 1024) {
        const railBox = await bounds(page.locator('aside'));
        expect(Math.round(railBox.width)).toBe(176);
      }

      const assertSharedShellAtView = async (expectHeaderPicker: boolean) => {
        if (expectHeaderPicker) {
          await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();
        } else {
          await expect(page.getByRole('combobox', { name: 'Recorded session' })).toHaveCount(0);
        }
        const profiler = page
          .getByRole('navigation', { name: 'Reports menu' })
          .getByRole('link', { name: 'Live Profiler' });
        await expect(profiler).toBeVisible();
        await expect(profiler).toHaveAttribute('href', '/');
        const profilerTextBox = await bounds(profiler.locator('span'));
        expect(profilerTextBox.width).toBeGreaterThanOrEqual(50);

        const recorderBtn = page.getByRole('button', { name: 'Recorder off' });
        await expect(recorderBtn).toBeVisible();
        expect(await recorderBtn.evaluate((el) => getComputedStyle(el).color)).toBe(
          scheme === 'light' ? 'rgb(80, 92, 106)' : 'rgb(168, 168, 168)',
        );
        await assertNoHorizontalOverflow(page);
        expect(await measureContrast()).toEqual([]);
      };

      await assertSharedShellAtView(true);

      await page.getByRole('button', { name: 'Screens', exact: true }).click();
      await expect(page).toHaveURL(/menu=screens/);
      await assertSharedShellAtView(true);

      await page.getByRole('button', { name: 'Sessions', exact: true }).click();
      await expect(page).toHaveURL(/menu=sessions/);
      await assertSharedShellAtView(false);

      await page.getByRole('button', { name: 'Compare', exact: true }).click();
      await expect(page).toHaveURL(/menu=compare/);
      await assertSharedShellAtView(false);
    }
  }

  // Phone Inputs use 16 px font and 44 px height at 320 and 390 px.
  for (const width of [320, 390] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/?scenario=reports-kit');
    await page.evaluate(() => document.fonts.ready);
    const input = page.getByRole('textbox', { name: 'Filter screens (kit)' });
    await expect(input).toBeVisible();
    await expect(input).toHaveCSS('font-size', '16px');
    expect((await bounds(input)).height).toBeGreaterThanOrEqual(44);
    await assertNoHorizontalOverflow(page);
  }
});

test('overflow check detects deliberately wide content instead of masking it', async ({ page }, info) => {
  test.skip(info.project.name !== 'mouse-light', 'Overflow detector check runs once under mouse-light');
  await mockReportsApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?scenario=reports&menu=overview');
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.evaluate(() => {
    const marker = document.createElement('div');
    marker.id = 'overflow-detector-canary';
    marker.style.width = '2000px';
    marker.style.height = '10px';
    document.getElementById('reports-main')?.appendChild(marker);
  });
  const detectedOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(detectedOverflow).toBeGreaterThan(500);

  await page.evaluate(() => document.getElementById('overflow-detector-canary')?.remove());
  await assertNoHorizontalOverflow(page);
});

test('export errors, copy feedback, session switches, and tall Session info dialogs work cleanly at 320x568 and 768x1024', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light',
    'Phone/tablet feedback & dialog checks run once under mouse-light',
  );
  expectedConsoleErrors.get(page)!.push(/Failed to load resource: the server responded with a status of 500/);

  await page.route('**/api/reports/**', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname === '/api/reports/sessions') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(SYNTHETIC_SESSIONS_RESPONSE),
      });
      return;
    }
    if (route.request().method() === 'POST' && pathname === '/api/reports/sessions/ses_fixture_01/export') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'Disk full while writing the temporary archive directory inside user storage',
        }),
      });
      return;
    }
    if (route.request().method() === 'POST' && pathname.endsWith('/export')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Content-Disposition': 'attachment; filename="session.lionscope-session.json"' },
        body: JSON.stringify({ ok: true }),
      });
      return;
    }
    const match = /^\/api\/reports\/sessions\/([^/]+)$/.exec(pathname);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      const item = SYNTHETIC_SESSIONS_RESPONSE.sessions.find((s) => s.id === id);
      if (item) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(buildDetailResponse(item)),
        });
        return;
      }
    }
    await route.continue();
  });

  for (const viewport of [
    { width: 320, height: 568 },
    { width: 768, height: 1024 },
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto('/?scenario=reports&menu=overview');
    await page.evaluate(() => document.fonts.ready);

    // Failed export shows wrapped alert inside viewport without squashing the session picker.
    const beforePickerBox = await bounds(page.getByRole('combobox', { name: 'Recorded session' }));
    await page.getByRole('button', { name: 'Export' }).click();
    await page.getByRole('menuitem', { name: 'Download this session' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Disk full while writing');
    const alertBox = await bounds(alert);
    expect(alertBox.x).toBeGreaterThanOrEqual(0);
    expect(alertBox.x + alertBox.width).toBeLessThanOrEqual(viewport.width + 1);
    const pickerBox = await bounds(page.getByRole('combobox', { name: 'Recorded session' }));
    expect(pickerBox.width).toBeGreaterThanOrEqual(beforePickerBox.width - 2);
    expect(pickerBox.width).toBeGreaterThanOrEqual(120);
    await assertNoHorizontalOverflow(page);

    // Switching sessions immediately clears the prior export error.
    await page.getByRole('combobox', { name: 'Recorded session' }).click();
    await page.getByRole('option', { name: /Offline smoke run/ }).click();
    await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText('Offline smoke run');
    await expect(page.getByRole('alert')).toHaveCount(0);

    // Export success notice ("Exported") and copy-link fallback notice remain visible at all widths.
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export' }).click();
    await page.getByRole('menuitem', { name: 'Download this session' }).click();
    await downloadPromise;
    const exportedStatus = page.getByRole('status').filter({ hasText: 'Exported' });
    await expect(exportedStatus).toBeVisible();
    expect((await bounds(exportedStatus)).x + (await bounds(exportedStatus)).width).toBeLessThanOrEqual(
      viewport.width + 1,
    );

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('Clipboard denied');
          },
        },
      });
    });
    await page.getByRole('button', { name: 'Export' }).click();
    await page.getByRole('menuitem', { name: 'Copy link to this view' }).click();
    const copyFallback = page.getByRole('status').filter({ hasText: 'Copy the address bar instead' });
    await expect(copyFallback).toBeVisible();
    expect((await bounds(copyFallback)).x + (await bounds(copyFallback)).width).toBeLessThanOrEqual(
      viewport.width + 1,
    );
    await assertNoHorizontalOverflow(page);

    // Tall Session info dialog fits inside short viewport, has 44px Close button on phone, and scrolls to bottom facts.
    await page.getByRole('button', { name: 'Session info' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const dialogBox = await bounds(dialog);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(viewport.height + 1);
    const closeBtn = dialog.getByRole('button', { name: 'Close' });
    if (viewport.width <= 640) {
      await expect.poll(async () => (await bounds(closeBtn)).width).toBeGreaterThanOrEqual(44);
      await expect.poll(async () => (await bounds(closeBtn)).height).toBeGreaterThanOrEqual(44);
      expect(await dialog.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    }
    const closeBox = await bounds(closeBtn);
    expect(closeBox.y).toBeGreaterThanOrEqual(0);
    const sessionIdValue = dialog.getByText('ses_fixture_02');
    await sessionIdValue.scrollIntoViewIfNeeded();
    await expect(sessionIdValue).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});

test('Session picker list stays inside short viewports at 568x320 and 320x568 with 30 sessions', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light',
    'Short-viewport session picker bounds run once under mouse-light',
  );
  const template: MockSessionItem = SYNTHETIC_SESSIONS_RESPONSE.sessions[0]!;
  const thirtySessions: MockSessionsResponse = {
    ...SYNTHETIC_SESSIONS_RESPONSE,
    sessions: Array.from({ length: 30 }, (_, index): MockSessionItem => {
      const label = `Session ${String(index + 1).padStart(2, '0')}`;
      const id = `ses_short_${String(index + 1).padStart(2, '0')}`;
      return {
        ...template,
        id,
        title: label,
        startedAt: template.startedAt - index * 60_000,
        endedAt: template.endedAt - index * 60_000,
        header: {
          ...template.header,
          id,
          title: label,
          startedAt: template.startedAt - index * 60_000,
          endedAt: template.endedAt - index * 60_000,
        },
      };
    }),
  };
  await mockReportsApi(page, thirtySessions);

  for (const viewport of [
    { width: 568, height: 320 },
    { width: 320, height: 568 },
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto('/?scenario=reports&menu=overview');
    await page.evaluate(() => document.fonts.ready);

    await page.getByRole('combobox', { name: 'Recorded session' }).click();
    const popup = page.locator('[data-slot="select-content"]');
    await expect(popup).toBeVisible();

    await expect
      .poll(async () => {
        const box = await bounds(popup);
        return box.y >= 0 && box.y + box.height <= viewport.height + 1;
      })
      .toBe(true);

    const popupBox = await bounds(popup);
    expect(popupBox.y).toBeGreaterThanOrEqual(0);
    expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(await popup.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

    const firstOption = page.getByRole('option', { name: /Session 01/ });
    const firstBox = await bounds(firstOption);
    expect(firstBox.y).toBeGreaterThanOrEqual(0);
    expect(firstBox.y + firstBox.height).toBeLessThanOrEqual(viewport.height + 1);

    const lastOption = page.getByRole('option', { name: /Session 30/ });
    await lastOption.scrollIntoViewIfNeeded();
    await expect(lastOption).toBeVisible();
    const lastBox = await bounds(lastOption);
    expect(lastBox.y).toBeGreaterThanOrEqual(0);
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(viewport.height + 1);

    await page.keyboard.press('Escape');
    await expect(popup).not.toBeVisible();
  }
});

test('Button touch sizes, secondary hover background, AlertDialog scroll, and Tooltip CSP hold in the UI kit', async ({
  page,
}, info) => {
  await page.goto('/?scenario=reports-kit');
  await page.evaluate(() => document.fonts.ready);

  const isTouchOrNarrow = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  if (isTouchOrNarrow) {
    for (const label of ['Primary action', 'Secondary action', 'Compact action']) {
      const btn = page.getByRole('button', { name: label });
      expect((await bounds(btn)).height).toBeGreaterThanOrEqual(44);
    }
  }

  // Secondary button retains opaque --hover fill on pointer hover in both light and dark themes.
  if (info.project.name === 'mouse-light' || info.project.name === 'mouse-dark') {
    const scheme = info.project.name === 'mouse-dark' ? 'dark' : 'light';
    const secondary = page.getByRole('button', { name: 'Secondary action' });
    await secondary.hover();
    await expect(secondary).toHaveCSS(
      'background-color',
      scheme === 'light' ? 'rgb(219, 224, 231)' : 'rgb(55, 55, 55)',
    );
  }

  // Tooltip renders inside CSPProvider without injecting <style> elements while open (Tab ensures :focus-visible).
  const compactBtn = page.getByRole('button', { name: 'Compact action' });
  const evidenceTrigger = page.getByRole('button', { name: /^Measured:/ });
  await compactBtn.focus();
  await page.keyboard.press('Tab');
  await expect(evidenceTrigger).toBeFocused();
  await expect(page.locator('[data-slot="tooltip-content"]')).toBeVisible();
  await expect(
    page.getByText('Lionscope timed this directly while the screen was waiting for it.'),
  ).toBeVisible();
  expect(await page.evaluate(() => document.querySelectorAll('style:not([data-vite-dev-id])').length)).toBe(
    0,
  );
  await page.keyboard.press('Escape');

  // Tall AlertDialog fits 320x568 and scrolls to its Close button cleanly.
  if (info.project.name === 'mouse-light') {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole('button', { name: 'Open tall alert' }).click();
    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    const alertBox = await bounds(alertDialog);
    expect(alertBox.y).toBeGreaterThanOrEqual(0);
    expect(alertBox.y + alertBox.height).toBeLessThanOrEqual(569);
    expect(await alertDialog.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const doneBtn = alertDialog.getByRole('button', { name: 'Done reading' });
    await doneBtn.scrollIntoViewIfNeeded();
    await expect(doneBtn).toBeVisible();
    await doneBtn.click();
    await expect(alertDialog).toHaveCount(0);
  }
});

test('UI kit prevents horizontal page scroll and label overlap on phones in both themes', async ({
  page,
}, info) => {
  const viewportWidth = info.project.use.viewport!.width;

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/?scenario=reports-kit');
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole('heading', { name: 'Reports UI kit fixture' })).toBeVisible();

    await assertNoHorizontalOverflow(page);

    // DataTable scrolls inside its own container instead of widening the page.
    const tableRegion = page.locator('.r-table-scroll');
    const tableRegionBox = await bounds(tableRegion);
    expect(tableRegionBox.x + tableRegionBox.width).toBeLessThanOrEqual(viewportWidth + 1);
    if (viewportWidth <= 430) {
      const scrollable = await tableRegion.evaluate((el) => el.scrollWidth > el.clientWidth);
      expect(scrollable).toBe(true);
    }

    // Waterfall exposes figure/list semantics, keeps hatch patterns scale-independent, prevents label overlap, and keeps bar tracks wide.
    await expect(page.locator('.r-wf-body')).toHaveCount(1);
    const wfRole = await page.locator('.r-wf-body').getAttribute('role');
    expect(wfRole).toBeNull();
    expect(await page.locator('.r-wf-list > li').count()).toBeGreaterThanOrEqual(4);

    const tickSpans = page.locator('.r-wf-ticks span');
    expect(await tickSpans.count()).toBe(3);
    const tickBoxes = [
      await bounds(tickSpans.nth(0)),
      await bounds(tickSpans.nth(1)),
      await bounds(tickSpans.nth(2)),
    ];
    expect(tickBoxes[0]!.x + tickBoxes[0]!.width).toBeLessThan(tickBoxes[1]!.x);
    expect(tickBoxes[1]!.x + tickBoxes[1]!.width).toBeLessThan(tickBoxes[2]!.x);
    expect(tickBoxes[2]!.x + tickBoxes[2]!.width).toBeLessThanOrEqual(viewportWidth + 1);

    const wfRows = page.locator('.r-wf-row');
    const wfCount = await wfRows.count();
    for (let i = 0; i < wfCount; i++) {
      const row = wfRows.nth(i);
      const labelBox = await bounds(row.locator('.r-wf-label'));
      const durBox = await bounds(row.locator('.r-wf-dur'));
      const trackBox = await bounds(row.locator('.r-wf-track'));
      const svg = row.locator('.r-wf-svg');
      expect(await svg.getAttribute('viewBox')).toBeNull();
      expect(await svg.getAttribute('preserveAspectRatio')).toBeNull();
      const barRect = row.locator('.r-wf-svg > rect');
      const rectBox = await bounds(barRect);
      expect(rectBox.width).toBeGreaterThanOrEqual(2);
      expect(rectBox.x).toBeGreaterThanOrEqual(trackBox.x - 1);
      expect(rectBox.x + rectBox.width).toBeLessThanOrEqual(trackBox.x + trackBox.width + 1);
      expect(boxesOverlap(labelBox, durBox)).toBe(false);
      expect(trackBox.width).toBeGreaterThanOrEqual(120);
      expect(trackBox.x + trackBox.width).toBeLessThanOrEqual(viewportWidth + 1);
    }

    // BarGauge tracks stay wide enough to read even at 320 px.
    const gaugeTracks = page.locator('.r-gauge-track');
    const gaugeCount = await gaugeTracks.count();
    for (let i = 0; i < gaugeCount; i++) {
      const trackBox = await bounds(gaugeTracks.nth(i));
      expect(trackBox.width).toBeGreaterThanOrEqual(100);
      expect(trackBox.x + trackBox.width).toBeLessThanOrEqual(viewportWidth + 1);
    }
  }
});
