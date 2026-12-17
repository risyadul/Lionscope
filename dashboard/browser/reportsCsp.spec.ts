import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  analyzeRecordedSession,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY, applySecurityHeaders } from '../../server/src/http/securityHeaders.ts';
import { createStaticHandler } from '../../server/src/http/staticFiles.ts';

const dashboardDir = fileURLToPath(new URL('..', import.meta.url));
const staleDistDir = fileURLToPath(new URL('../dist', import.meta.url));

interface CspSessionSummary {
  id: string;
  title: string;
  status: 'complete';
  kept: boolean;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  sizeBytes: number;
  active: boolean;
  header: RecordedSessionHeader;
}

const CSP_TEST_SESSIONS: {
  sessions: CspSessionSummary[];
  totalBytes: number;
  limits: { maxStoredSessions: number; maxStoreBytes: number; maxSessionBytes: number };
  recorder: { enabled: boolean; recording: boolean; activeSessionId: null };
} = {
  sessions: [
    {
      id: 'ses_csp_01',
      title: 'CSP baseline run',
      status: 'complete',
      kept: false,
      startedAt: 1_760_100_000_000,
      endedAt: 1_760_100_480_000,
      durationMs: 480_000,
      sizeBytes: 256_000,
      active: false,
      header: {
        type: 'header',
        id: 'ses_csp_01',
        schemaVersion: 1,
        startedAt: 1_760_100_000_000,
        endedAt: 1_760_100_480_000,
        status: 'complete',
        title: 'CSP baseline run',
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
      id: 'ses_csp_02',
      title: 'CSP secondary run',
      status: 'complete',
      kept: true,
      startedAt: 1_760_050_000_000,
      endedAt: 1_760_050_360_000,
      durationMs: 360_000,
      sizeBytes: 180_000,
      active: false,
      header: {
        type: 'header',
        id: 'ses_csp_02',
        schemaVersion: 1,
        startedAt: 1_760_050_000_000,
        endedAt: 1_760_050_360_000,
        status: 'complete',
        title: 'CSP secondary run',
        kept: true,
        app: {
          packageName: 'com.example.shop',
          versionName: '2.1.0',
          versionCode: 210,
          debuggable: false,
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
          type: 'cellular',
          mocksActive: true,
        },
        privacy: {
          storageRead: true,
          networkBodies: true,
        },
      },
    },
  ],
  totalBytes: 436_000,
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

function buildCspDetail(item: CspSessionSummary) {
  const screenKey = `activity:${item.header.app.packageName}.HomeActivity:Home`;
  const session: RecordedSessionV1 = {
    header: item.header,
    visits: [
      {
        type: 'visit',
        visitId: 1,
        screenKey,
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
      {
        type: 'visit',
        visitId: 2,
        screenKey,
        label: 'Home',
        enterMs: 90_000,
        exitMs: 91_500,
        timeToReadyMs: 1_240,
        timeToReadyConfidence: 'measured',
        durationMs: 1_500,
        ongoing: false,
        frames: { total: 80, late: 2, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: { api: { waitingMs: 740, parallelMs: 0, confidence: 'measured' } },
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
        screen: screenKey,
      },
      {
        type: 'bucket',
        atMs: 70_000,
        frames: { total: 300, late: 2, frozen: 0 },
        cpuPercent: { mean: 14, max: 26 },
        memoryPssKbMax: 148_000,
        stallCount: 0,
        screen: screenKey,
      },
    ],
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

let server: Server | null = null;
let tempDistDir: string | null = null;
let baseUrl = '';

test.beforeAll(async () => {
  tempDistDir = mkdtempSync(path.join(tmpdir(), 'lionscope-reports-csp-'));
  execFileSync(process.execPath, [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', tempDistDir], {
    cwd: dashboardDir,
    stdio: 'pipe',
  });
  const staticHandler = createStaticHandler(tempDistDir, false);
  server = createServer((req, res) => {
    applySecurityHeaders(res);
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/reports/sessions') {
      const body = JSON.stringify(CSP_TEST_SESSIONS);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', Buffer.byteLength(body));
      res.end(body);
      return;
    }
    const detailMatch = /^\/api\/reports\/sessions\/([^/]+)$/.exec(pathname);
    if (detailMatch?.[1]) {
      const id = decodeURIComponent(detailMatch[1]);
      const item = CSP_TEST_SESSIONS.sessions.find((s) => s.id === id);
      const body = JSON.stringify(item ? buildCspDetail(item) : { error: `Session "${id}" not found` });
      res.statusCode = item ? 200 : 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', Buffer.byteLength(body));
      res.end(body);
      return;
    }
    void staticHandler(req, res, pathname);
  });

  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server!.close((err) => (err ? reject(err) : resolve()));
    });
  }
  if (tempDistDir) {
    rmSync(tempDistDir, { recursive: true, force: true });
    tempDistDir = null;
  }
});

async function attachCspViolationTracker(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeBinding('__reportCspViolation', (_source, detail: string) => {
    violations.push(detail);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __reportCspViolation?: (detail: string) => void })
        .__reportCspViolation;
      if (report) {
        report(`${event.violatedDirective}: ${event.blockedURI || event.sample || 'inline'}`);
      }
    });
  });
  return violations;
}

test('loads built /reports under production CSP headers without violations across interactive controls', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  const cspViolations = await attachCspViolationTracker(page);
  const assertCleanCspState = async (phase: string) => {
    const inlineStyleElements = await page.evaluate(() => document.querySelectorAll('style').length);
    expect(cspViolations, `CSP violations during ${phase}`).toEqual([]);
    expect(inlineStyleElements, `<style> elements during ${phase}`).toBe(0);
  };

  const mainRes = await page.goto(`${baseUrl}/reports?menu=overview`);
  expect(mainRes).not.toBeNull();
  expect(mainRes!.status()).toBe(200);
  expect(mainRes!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  expect(tempDistDir).not.toBeNull();
  expect(tempDistDir).not.toBe(staleDistDir);

  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toContainText('1.4.0');
  await expect(page.locator('.r-chart-host--scatter canvas')).toBeVisible();
  await expect(page.locator('.r-chart-host--bars canvas')).toBeVisible();
  await assertCleanCspState('initial /reports load');

  // Exercise Select (session picker), Dialog (Session info + Export privacy), DropdownMenu (Export), Sessions (Delete AlertDialog, Disclosure), and Theme toggle.
  await page.getByRole('combobox', { name: 'Recorded session' }).click();
  await page.getByRole('option', { name: /CSP secondary run/ }).click();
  await page.getByRole('button', { name: 'Session info' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText('2.1.0 (release)')).toBeVisible();
  await expect(page.getByText('Cellular (mocked)')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'See what is included' }).click();
  await expect(page.getByRole('dialog', { name: 'What an export contains' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Sessions' }).click();
  await expect(page.getByRole('region', { name: 'Recorded sessions' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.getByRole('button', { name: /Show details/ }).click();
  await expect(page.getByRole('button', { name: /Hide details/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Session details' })).toBeVisible();

  await page.getByRole('button', { name: /Color theme:/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: /Color theme:/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await assertCleanCspState('interactive controls before reload');

  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('button', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page');
  await assertCleanCspState('page reload');

  // Verify trailing-slash route also serves reports.html with the exact production CSP header.
  const slashRes = await page.goto(`${baseUrl}/reports/`);
  expect(slashRes!.status()).toBe(200);
  expect(slashRes!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  await page.evaluate(() => document.fonts.ready);
  await assertCleanCspState('trailing-slash /reports/ navigation');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('records CSP violations triggered on initial load when inline style is injected', async ({ page }) => {
  const cspViolations = await attachCspViolationTracker(page);
  await page.goto(`${baseUrl}/reports?menu=overview`);
  await expect(page.getByRole('combobox', { name: 'Recorded session' })).toBeVisible();
  expect(cspViolations).toEqual([]);

  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = 'body { outline: 2px solid red; }';
    document.head.appendChild(style);
  });

  await expect.poll(() => cspViolations.length).toBeGreaterThan(0);
  expect(cspViolations[0]).toContain('style-src');
});
