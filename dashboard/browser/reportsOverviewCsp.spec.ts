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
        ttidMs: 1_450,
        ttfdMs: 1_900,
        source: 'sdk',
        phases: [],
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

test('Overview charts, evidence tooltip, and chart disclosures run cleanly under production CSP', async ({
  page,
}) => {
  const { cspViolations, pageErrors, consoleErrors } = await attachCspViolationTracker(page);
  const res = await page.goto(`${cspServer!.baseUrl}/reports?menu=overview&session=ses_overview_csp`);
  expect(res!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.r-chart-host--scatter canvas')).toBeVisible();
  await expect(page.locator('.r-chart-host--bars canvas')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview charts loaded');

  const measuredBadge = page.locator('.r-evidence-badge--measured').first();
  await focusViaKeyboardTab(page, measuredBadge);
  await expect(page.locator('.r-tooltip-popup')).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview evidence Tooltip OPEN');
  await page.keyboard.press('Escape');

  const disclosureBtn = page.getByRole('button', { name: /Show visit data table/ });
  await disclosureBtn.click();
  await expect(page.getByRole('button', { name: /Hide visit data table/ })).toBeVisible();
  await assertCleanCspState(page, cspViolations, 'Overview chart Disclosure OPEN');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
