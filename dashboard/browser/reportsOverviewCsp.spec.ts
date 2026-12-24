import { expect, test } from '@playwright/test';
import { RECORDED_SESSION_SCHEMA_VERSION, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import {
  CONTENT_SECURITY_POLICY,
  assertCleanCspState,
  attachCspViolationTracker,
  focusViaKeyboardTab,
  startCspServer,
  type CspServerHandle,
} from './reportsCspHarness.ts';

const SCREEN_KEY = 'activity:com.example.notes.HomeActivity:Home';

function buildOverviewCspSession(): RecordedSessionV1 {
  return {
    header: {
      type: 'header',
      id: 'ses_overview_csp',
      schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
      startedAt: 1_760_100_000_000,
      endedAt: 1_760_100_480_000,
      status: 'complete',
      title: 'Overview CSP run',
      kept: false,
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
      network: { type: 'wifi', mocksActive: false },
      privacy: { storageRead: true, networkBodies: true },
    },
    visits: [
      {
        type: 'visit',
        visitId: 1,
        screenKey: SCREEN_KEY,
        label: 'Home',
        enterMs: 12_000,
        exitMs: 13_800,
        timeToReadyMs: 1_620,
        timeToReadyConfidence: 'measured',
        durationMs: 1_800,
        ongoing: false,
        frames: { total: 90, late: 6, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: { api: { waitingMs: 1_050, parallelMs: 0, confidence: 'measured' } },
      },
    ],
    startups: [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'cold',
        ttidMs: 5_350,
        ttfdMs: 5_900,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 420 },
          { kind: 'providers_and_app', startMs: 420, durationMs: 1_960 },
        ],
      },
    ],
    buckets: [
      {
        type: 'bucket',
        atMs: 10_000,
        frames: { total: 300, late: 6, frozen: 0 },
        cpuPercent: { mean: 18, max: 32 },
        memoryPssKbMax: 150_000,
        stallCount: 0,
        screen: SCREEN_KEY,
      },
    ],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

let cspServer: CspServerHandle | null = null;

test.beforeAll(async () => {
  cspServer = await startCspServer([buildOverviewCspSession()]);
});

test.afterAll(async () => {
  if (cspServer) await cspServer.close();
});

test('Overview charts, screen filter, evidence tooltip, steps popover, and table run cleanly under production CSP', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=overview&session=ses_overview_csp`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('[data-slot="timeline-visits-canvas"] canvas')).toBeVisible();
  await expect(page.locator('[data-slot="timeline-late-canvas"] canvas')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview charts loaded');

  const screenSelect = page.getByRole('combobox', { name: 'Show visits to' });
  await screenSelect.click();
  await expect(page.locator('[data-slot="select-content"]')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview screen Select OPEN');
  await page.keyboard.press('Escape');

  const measuredBadge = page.locator('#reports-main [data-slot="tooltip-trigger"]').first();
  await focusViaKeyboardTab(page, measuredBadge, 80);
  await expect(page.locator('[data-slot="tooltip-content"]')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview evidence Tooltip OPEN');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'See steps' }).click();
  await expect(page.locator('[data-slot="popover-content"]')).toBeVisible();
  await expect(page.getByText('App start, step by step')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview See steps Popover OPEN');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Show table' }).click();
  await expect(page.getByRole('region', { name: 'Visits table' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show chart' })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview table view OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
