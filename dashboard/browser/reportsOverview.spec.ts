import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  compareRecordedSessions,
  formatMsPlain,
  formatSignedDeltaPlain,
  serializeRecordedSessionJsonl,
  type RecordedBucketRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import {
  handleReportsHttp,
  handlesReportsPath,
  type ReportsHttpOptions,
} from '../../server/src/http/reports.ts';
import { CONTENT_SECURITY_POLICY, applySecurityHeaders } from '../../server/src/http/securityHeaders.ts';
import { createStaticHandler } from '../../server/src/http/staticFiles.ts';
import { RecordedSessionStore } from '../../server/src/reports/sessionStore.ts';

const dashboardDir = fileURLToPath(new URL('..', import.meta.url));
const shotsDir = process.env.LIONSCOPE_OVERVIEW_SHOTS_DIR?.trim() || null;

const PKG_MAIN = 'com.example.fieldnotes';
const PKG_SMALL = 'com.example.fieldnotes_lite';

const INVOICE_KEY = `activity:${PKG_MAIN}.InvoiceActivity:Invoice`;
const INVENTORY_KEY = `activity:${PKG_MAIN}.InventoryActivity:Inventory`;
const RECEIPT_KEY = `activity:${PKG_MAIN}.ReceiptActivity:Receipt`;
const DASHBOARD_KEY = `activity:${PKG_MAIN}.DashboardActivity:Dashboard`;
const SEARCH_KEY = `activity:${PKG_MAIN}.SearchActivity:Search`;
const SETTINGS_KEY = `activity:${PKG_MAIN}.SettingsActivity:Settings`;
// Opened without a time to ready, so its gauge row reads "Not available yet" (device E2E on PR #167).
const COMPOSE_SHOP_KEY = `activity:${PKG_MAIN}.ComposeShopActivity:ComposeShopActivity`;
const SMALL_SCREEN_KEY = `activity:${PKG_SMALL}.EntryActivity:Entry`;

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  const { app, device, network, privacy, ...rest } = overrides;
  return {
    type: 'header',
    id: rest.id ?? 'ses_field_curr',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_720_000_000,
    endedAt: 1_765_720_720_000,
    status: 'complete',
    title: 'Field inspection run',
    kept: false,
    ...rest,
    app: {
      packageName: PKG_MAIN,
      versionName: '3.2.0',
      versionCode: 320,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      ...app,
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
      ...device,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
      ...network,
    },
    privacy: {
      storageRead: true,
      networkBodies: true,
      ...privacy,
    },
  };
}

function makeVisit(
  visitId: number,
  screenKey: string,
  enterMs: number,
  timeToReadyMs: number | null,
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  const label = overrides.label ?? (screenKey.split(':')[2] || 'Screen');
  const durationMs = overrides.durationMs ?? (timeToReadyMs ?? 600) + 180;
  return {
    type: 'visit',
    visitId,
    screenKey,
    label,
    enterMs,
    exitMs: overrides.ongoing ? null : enterMs + durationMs,
    timeToReadyMs,
    timeToReadyConfidence: timeToReadyMs === null ? undefined : 'measured',
    durationMs,
    ongoing: false,
    frames: { total: 72, late: 2, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {},
    ...overrides,
  };
}

/** Three separate cold launches: Compare needs 3 per side before it calls an app start change. */
function coldLaunches(ttidMs: number, ttfdMs: number, processInitMs: number): RecordedStartupRecord[] {
  return [0, 60_000, 120_000].map((atMs) => ({
    type: 'startup',
    atMs,
    launchType: 'cold',
    ttidMs,
    ttfdMs,
    source: 'sdk',
    phases: [{ kind: 'process_init', startMs: 0, durationMs: processInitMs }],
  }));
}

function buildFixtures() {
  const prevHeader = makeHeader({
    id: 'ses_field_prev',
    title: 'Prior build shift',
    startedAt: 1_765_710_000_000,
    endedAt: 1_765_710_720_000,
    app: {
      packageName: PKG_MAIN,
      versionName: '3.1.0',
      versionCode: 310,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
  });

  const prevSession: RecordedSessionV1 = {
    header: prevHeader,
    visits: [
      makeVisit(1, INVOICE_KEY, 40_000, 2_760),
      makeVisit(2, INVOICE_KEY, 220_000, 2_820),
      makeVisit(3, INVOICE_KEY, 420_000, 2_900),
      makeVisit(4, INVENTORY_KEY, 90_000, 1_360),
      makeVisit(5, INVENTORY_KEY, 280_000, 1_400),
      makeVisit(6, INVENTORY_KEY, 480_000, 1_380),
      makeVisit(7, RECEIPT_KEY, 130_000, 810),
      makeVisit(8, RECEIPT_KEY, 330_000, 830),
      makeVisit(9, RECEIPT_KEY, 530_000, 790),
    ],
    startups: coldLaunches(4_700, 5_100, 360),
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  const currHeader = makeHeader({
    id: 'ses_field_curr',
    title: 'Afternoon route check',
    startedAt: 1_765_720_000_000,
    endedAt: 1_765_720_720_000,
  });

  const currVisits: RecordedVisitRecord[] = [
    makeVisit(1, DASHBOARD_KEY, 15_000, 740, {
      breakdown: { inflate: { waitingMs: 280, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(2, SEARCH_KEY, 45_000, 580, {
      breakdown: { db: { waitingMs: 210, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(3, INVOICE_KEY, 135_000, 2_120, {
      frames: { total: 96, late: 9, frozen: 0 },
      breakdown: { api: { waitingMs: 1_260, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(4, INVENTORY_KEY, 195_000, 1_260, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 590, parallelMs: 140, confidence: 'approximate' } },
    }),
    makeVisit(5, RECEIPT_KEY, 225_000, 820, {
      breakdown: { api: { waitingMs: 410, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(6, INVOICE_KEY, 255_000, 2_240, {
      frames: { total: 102, late: 8, frozen: 0 },
      breakdown: { api: { waitingMs: 1_320, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(7, SETTINGS_KEY, 290_000, 440, {
      breakdown: { inflate: { waitingMs: 150, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(8, INVENTORY_KEY, 330_000, 1_310, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 610, parallelMs: 120, confidence: 'approximate' } },
    }),
    makeVisit(9, DASHBOARD_KEY, 375_000, 790, {
      breakdown: { inflate: { waitingMs: 310, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(10, INVOICE_KEY, 435_000, 2_380, {
      frames: { total: 108, late: 10, frozen: 0 },
      breakdown: { api: { waitingMs: 1_410, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(11, SEARCH_KEY, 495_000, 620, {
      breakdown: { db: { waitingMs: 240, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(12, RECEIPT_KEY, 525_000, 860, {
      breakdown: { api: { waitingMs: 440, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(13, INVENTORY_KEY, 565_000, 1_350, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 630, parallelMs: 160, confidence: 'approximate' } },
    }),
    makeVisit(14, INVOICE_KEY, 615_000, 2_190, {
      frames: { total: 98, late: 9, frozen: 0 },
      breakdown: { api: { waitingMs: 1_290, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(15, DASHBOARD_KEY, 650_000, 710, {
      breakdown: { inflate: { waitingMs: 260, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(16, SEARCH_KEY, 680_000, 560, {
      breakdown: { db: { waitingMs: 190, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(17, RECEIPT_KEY, 700_000, 780, {
      breakdown: { api: { waitingMs: 380, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(18, COMPOSE_SHOP_KEY, 705_000, null),
  ];

  // 12 minutes of buckets: minutes 2, 4, 7, 10 (when Invoice opens) spike to 12-13 late frames; other minutes have 2.
  const invoiceMinutes = new Set([2, 4, 7, 10]);
  const currBuckets: RecordedBucketRecord[] = [];
  for (let m = 0; m < 12; m++) {
    const spike = invoiceMinutes.has(m);
    currBuckets.push({
      type: 'bucket',
      atMs: m * 60_000 + 10_000,
      frames: { total: 180, late: spike ? 6 + (m % 2) : 1, frozen: 0 },
      cpuPercent: { mean: spike ? 31 : 14, max: spike ? 58 : 24 },
      memoryPssKbMax: 164_000,
      stallCount: spike ? 1 : 0,
      screen: spike ? INVOICE_KEY : DASHBOARD_KEY,
    });
    currBuckets.push({
      type: 'bucket',
      atMs: m * 60_000 + 40_000,
      frames: { total: 180, late: spike ? 6 : 1, frozen: 0 },
      cpuPercent: { mean: spike ? 29 : 13, max: spike ? 52 : 22 },
      memoryPssKbMax: 165_000,
      stallCount: 0,
      screen: spike ? INVOICE_KEY : SEARCH_KEY,
    });
  }

  const currSession: RecordedSessionV1 = {
    header: currHeader,
    visits: currVisits,
    startups: coldLaunches(5_350, 5_900, 420),
    buckets: currBuckets,
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  // Partial live recording-in-progress session (no ready timings, no buckets, unknown startup)
  const liveHeader = makeHeader({
    id: 'ses_field_live',
    title: 'Active field capture',
    status: 'recording',
    startedAt: 1_765_705_000_000,
    endedAt: null,
  });
  const liveSession: RecordedSessionV1 = {
    header: liveHeader,
    visits: [
      makeVisit(1, DASHBOARD_KEY, 4_000, null, {
        ongoing: true,
        frames: { total: 0, late: 0, frozen: 0 },
      }),
    ],
    startups: [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'unknown',
        ttidMs: 1_100,
        ttfdMs: null,
        source: 'adb',
        phases: [],
      },
    ],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  // Small comparable pair (< 3 visits) for "Not enough data" comparison strip
  const smallPrevHeader = makeHeader({
    id: 'ses_small_prev',
    title: 'Brief baseline',
    startedAt: 1_765_701_000_000,
    endedAt: 1_765_701_120_000,
    app: {
      packageName: PKG_SMALL,
      versionName: '1.0.0',
      versionCode: 100,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
  });
  const smallCurrHeader = makeHeader({
    id: 'ses_small_curr',
    title: 'Brief follow-up',
    startedAt: 1_765_702_000_000,
    endedAt: 1_765_702_120_000,
    app: {
      packageName: PKG_SMALL,
      versionName: '1.1.0',
      versionCode: 110,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
  });
  const smallPrev: RecordedSessionV1 = {
    header: smallPrevHeader,
    visits: [makeVisit(1, SMALL_SCREEN_KEY, 2_000, 920)],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
  const smallCurr: RecordedSessionV1 = {
    header: smallCurrHeader,
    visits: [makeVisit(1, SMALL_SCREEN_KEY, 3_000, 1_340)],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  return {
    currSession,
    prevSession,
    liveSession,
    smallCurr,
    smallPrev,
  };
}

function writeSessionToStore(dir: string, session: RecordedSessionV1) {
  writeFileSync(path.join(dir, `${session.header.id}.jsonl`), serializeRecordedSessionJsonl(session), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${session.header.id}.meta.json`), `${JSON.stringify(session.header)}\n`, {
    mode: 0o600,
  });
}

async function startRealReportsServer(
  servedDistDir: string,
  sessions: readonly RecordedSessionV1[],
  activeSessionId: string | null = null,
): Promise<{
  server: Server;
  baseUrl: string;
  sessionsDir: string;
  close: () => Promise<void>;
}> {
  const workDir = mkdtempSync(path.join(tmpdir(), 'lionscope-overview-store-'));
  const sessionsDir = path.join(workDir, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  for (const session of sessions) {
    writeSessionToStore(sessionsDir, session);
  }

  const store = new RecordedSessionStore({
    dir: sessionsDir,
    activeSessionId: () => activeSessionId,
  });
  const staticHandler = createStaticHandler(servedDistDir, false);
  const recorderStatus: NonNullable<ReportsHttpOptions['recorderStatus']> = () => ({
    enabled: true,
    recording: activeSessionId !== null,
    activeSessionId,
    notice: null,
  });
  let baseUrl = '';

  const server = createServer((req, res) => {
    applySecurityHeaders(res);
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (handlesReportsPath(pathname)) {
      void handleReportsHttp(req, res, pathname, {
        port: (server.address() as AddressInfo).port,
        allowedOrigins: () => new Set([baseUrl]),
        store,
        recorderStatus,
      });
      return;
    }
    void staticHandler(req, res, pathname);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    server,
    baseUrl,
    sessionsDir,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

/** Every slowest-first gauge row keeps its text inside the row (no clipped "Not available yet"). */
async function assertGaugeRowsFit(page: Page) {
  const overflowing = await page
    .locator('.r-gauge-row')
    .evaluateAll((rows) =>
      rows
        .filter((row) => row.scrollWidth > row.clientWidth + 1)
        .map((row) => `${row.textContent ?? ''}: ${row.scrollWidth} > ${row.clientWidth}`),
    );
  expect(overflowing).toEqual([]);
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Expected visible bounding box for ${locator}`);
  return box;
}

async function countCanvasBandPixels(
  locator: Locator,
  targetRgb: readonly [number, number, number],
  tolerance: number,
  cssRegion: { xStart: number; xEnd: number; yStart: number; yEnd: number },
): Promise<{ matched: number; unmatched: number }> {
  return locator.evaluate(
    (el, { rgb, tol, reg }) => {
      if (!(el instanceof HTMLCanvasElement)) {
        throw new Error('Expected HTMLCanvasElement');
      }
      const ctx = el.getContext('2d');
      if (!ctx) throw new Error('2D canvas context unavailable');
      const clientW = el.clientWidth || el.width;
      const clientH = el.clientHeight || el.height;
      const scaleX = el.width / clientW;
      const scaleY = el.height / clientH;
      const x0 = Math.max(0, Math.floor(reg.xStart * scaleX));
      const x1 = Math.min(el.width, Math.ceil(reg.xEnd * scaleX));
      const y0 = Math.max(0, Math.floor(reg.yStart * scaleY));
      const y1 = Math.min(el.height, Math.ceil(reg.yEnd * scaleY));
      const w = Math.max(1, x1 - x0);
      const h = Math.max(1, y1 - y0);
      const data = ctx.getImageData(x0, y0, w, h).data;
      let matched = 0;
      let unmatched = 0;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3]!;
        const r = data[i]!;
        const g = data[i + 1]!;
        const b = data[i + 2]!;
        if (
          a >= 200 &&
          Math.abs(r - rgb[0]) <= tol &&
          Math.abs(g - rgb[1]) <= tol &&
          Math.abs(b - rgb[2]) <= tol
        ) {
          matched += 1;
        } else {
          unmatched += 1;
        }
      }
      return { matched, unmatched };
    },
    { rgb: targetRgb, tol: tolerance, reg: cssRegion },
  );
}

async function attachCspTracker(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeBinding('__reportOverviewCspViolation', (_source, detail: string) => {
    violations.push(detail);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __reportOverviewCspViolation?: (detail: string) => void })
        .__reportOverviewCspViolation;
      if (report) {
        report(`${event.violatedDirective}: ${event.blockedURI || event.sample || 'inline'}`);
      }
    });
  });
  return violations;
}

const fixtures = buildFixtures();
const expectedAnalysis = analyzeRecordedSession(fixtures.currSession);
const expectedComparison = compareRecordedSessions(fixtures.prevSession, fixtures.currSession);

let tempDistDir: string | null = null;
let mainServer: Awaited<ReturnType<typeof startRealReportsServer>> | null = null;

test.beforeAll(async () => {
  tempDistDir = mkdtempSync(path.join(tmpdir(), 'lionscope-overview-dist-'));
  execFileSync(process.execPath, [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', tempDistDir], {
    cwd: dashboardDir,
    stdio: 'pipe',
  });
  mainServer = await startRealReportsServer(
    tempDistDir,
    [
      fixtures.currSession,
      fixtures.prevSession,
      fixtures.liveSession,
      fixtures.smallCurr,
      fixtures.smallPrev,
    ],
    fixtures.liveSession.header.id,
  );
});

test.afterAll(async () => {
  if (mainServer) await mainServer.close();
  if (tempDistDir) {
    rmSync(tempDistDir, { recursive: true, force: true });
    tempDistDir = null;
  }
});

test('Overview renders exact R2 metrics through real R4 API across themes and viewports with zero overflow or CSP violations', async ({
  page,
}, info) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  const cspViolations = await attachCspTracker(page);

  const viewportWidth = info.project.use.viewport!.width;
  const response = await page.goto(`${mainServer!.baseUrl}/reports?menu=overview`);
  expect(response).not.toBeNull();
  expect(response!.status()).toBe(200);
  expect(response!.headers()['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);

  await page.evaluate(() => document.fonts.ready);
  await expect(page).toHaveURL(/session=ses_field_curr/);

  // 1. Headline & legend
  await expect(page.getByText(expectedAnalysis.headline)).toBeVisible();
  await expect(page.getByLabel('Evidence key').getByText('MEASURED')).toBeVisible();
  await expect(page.getByLabel('Evidence key').getByText('SUSPECTED')).toBeVisible();

  // 2. Verify every number on screen matches R2 output verbatim
  const statsGrid = page.getByLabel('Key session metrics');
  await expect(statsGrid.getByText('Slowest screen · Invoice')).toBeVisible();
  const slowestText = formatMsPlain(expectedAnalysis.tiles.slowestScreen.timeToReadyMs);
  const [slowestVal, slowestUnit] = slowestText.split(' ');
  await expect(statsGrid.locator('.r-stat-tile').nth(0)).toContainText(slowestVal!);
  await expect(statsGrid.locator('.r-stat-tile').nth(0)).toContainText(slowestUnit!);

  const startupText = formatMsPlain(expectedAnalysis.tiles.startup.ttidMs);
  const [startupVal, startupUnit] = startupText.split(' ');
  await expect(statsGrid.locator('.r-stat-tile').nth(1)).toContainText(startupVal!);
  await expect(statsGrid.locator('.r-stat-tile').nth(1)).toContainText(startupUnit!);
  const coldDelta = expectedComparison.startupDeltas.cold.delta;
  await expect(statsGrid.locator('.r-stat-tile').nth(1)).toContainText(formatSignedDeltaPlain(coldDelta));

  const slowScreensCount = expectedAnalysis.screens.filter((s) => s.status === 'slow').length;
  const measuredScreensCount = expectedAnalysis.screens.filter((s) => s.status !== 'unavailable').length;
  await expect(statsGrid.locator('.r-stat-tile').nth(2)).toContainText(
    `${slowScreensCount}of ${measuredScreensCount}`,
  );

  await expect(statsGrid.locator('.r-stat-tile').nth(3)).toContainText(
    expectedAnalysis.tiles.lateFrames.valueLabel,
  );
  await expect(statsGrid.locator('.r-stat-tile').nth(3)).toContainText(
    `${expectedAnalysis.tiles.lateFrames.lateFrames} of ${expectedAnalysis.tiles.lateFrames.totalFrames} frames`,
  );

  await expect(statsGrid.locator('.r-stat-tile').nth(4)).toContainText(
    `${expectedAnalysis.tiles.typicalTimeToReady.totalVisitCount}times`,
  );

  // 3. Scatter counts & uPlot canvas presence
  const slowVisits = expectedAnalysis.visitTimeline.filter((v) => v.status === 'slow').length;
  const midVisits = expectedAnalysis.visitTimeline.filter((v) => v.status === 'a_bit_slow').length;
  const okVisits = expectedAnalysis.visitTimeline.filter((v) => v.status === 'ok').length;
  const visitLegend = page.getByLabel('Visit status counts');
  await expect(visitLegend).toContainText(`Slow (${slowVisits})`);
  await expect(visitLegend).toContainText(`A bit slow (${midVisits})`);
  await expect(visitLegend).toContainText(`OK (${okVisits})`);

  const scatterCanvas = page.locator('.r-chart-host--scatter canvas');
  const barsCanvas = page.locator('.r-chart-host--bars canvas');
  await expect(scatterCanvas).toBeVisible();
  await expect(barsCanvas).toBeVisible();
  const scatterBox = await bounds(scatterCanvas);
  const barsBox = await bounds(barsCanvas);
  expect(scatterBox.width).toBeGreaterThan(150);
  expect(scatterBox.height).toBeGreaterThan(150);
  expect(scatterBox.x + scatterBox.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(barsBox.width).toBeGreaterThan(150);
  expect(barsBox.height).toBeGreaterThan(80);
  expect(barsBox.x + barsBox.width).toBeLessThanOrEqual(viewportWidth + 1);

  // 4. Slowest-first BarGauge entries match R2 screen medians
  for (const scr of expectedAnalysis.screens) {
    const gaugeLink = page.getByRole('link', {
      name: `${scr.label} ${formatMsPlain(scr.medianTimeToReadyMs)}`,
    });
    await expect(gaugeLink).toBeVisible();
    expect(await gaugeLink.getAttribute('href')).toContain(`screen=${encodeURIComponent(scr.screenKey)}`);
  }

  // 5. Findings capped at 3 and matched to R2 findings
  const findingItems = page.locator('.r-finding-item');
  await expect(findingItems).toHaveCount(expectedAnalysis.findings.length);
  for (let i = 0; i < expectedAnalysis.findings.length; i++) {
    const f = expectedAnalysis.findings[i]!;
    await expect(findingItems.nth(i)).toContainText(f.title);
    await expect(findingItems.nth(i)).toContainText(f.evidence);
    if (f.confirmNote) {
      await expect(findingItems.nth(i)).toContainText(f.confirmNote);
    }
  }

  // 6. Late frames SUSPECTED correlation note matches R2 cluster
  const topCluster = expectedAnalysis.lateFrameClusters[0]!;
  await expect(page.locator('.r-chart-suspected')).toContainText('SUSPECTED');
  await expect(page.locator('.r-chart-suspected')).toContainText(`${topCluster.openLateFrames} late frames`);

  // 7. Comparison strip matches R2 comparison output
  const comparePanel = page.locator('.r-overview-compare');
  await expect(comparePanel).toContainText('Compared with build 3.1.0');
  const invoiceRow = expectedComparison.screens.find((s) => s.screenKey === INVOICE_KEY)!;
  await expect(comparePanel).toContainText(formatSignedDeltaPlain(invoiceRow.deltaMedianMs));
  await expect(comparePanel).toContainText(formatSignedDeltaPlain(coldDelta));

  // 8. Verify both Light and Dark themes + zero horizontal overflow + visible 1.0 s & 1.5 s threshold lines + optional review screenshots
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const expectedBg = scheme === 'light' ? 'rgb(239, 241, 244)' : 'rgb(20, 20, 20)';
    await expect(page.locator('body')).toHaveCSS('background-color', expectedBg);
    await assertNoHorizontalOverflow(page);
    await assertGaugeRowsFit(page);

    const midThresholdRgb: readonly [number, number, number] =
      scheme === 'light' ? [176, 130, 14] : [154, 119, 48];
    const slowThresholdRgb: readonly [number, number, number] =
      scheme === 'light' ? [210, 70, 62] : [189, 78, 68];
    const scatterPlotHeight = 220 - 10 - 28;
    const yOkCss = 10 + ((3.0 - 1.0) / 3.0) * scatterPlotHeight;
    const ySlowCss = 10 + ((3.0 - 1.5) / 3.0) * scatterPlotHeight;
    const xEndCss = scatterBox.width - 30;

    await expect
      .poll(async () => {
        const res = await countCanvasBandPixels(scatterCanvas, midThresholdRgb, 36, {
          xStart: 58,
          xEnd: xEndCss,
          yStart: yOkCss - 8,
          yEnd: yOkCss + 8,
        });
        return res.matched >= 20 && res.unmatched > 0;
      })
      .toBe(true);

    await expect
      .poll(async () => {
        const res = await countCanvasBandPixels(scatterCanvas, slowThresholdRgb, 36, {
          xStart: 58,
          xEnd: xEndCss,
          yStart: ySlowCss - 8,
          yEnd: ySlowCss + 8,
        });
        return res.matched >= 20 && res.unmatched > 0;
      })
      .toBe(true);

    if (shotsDir) {
      if (info.project.name === 'mouse-light' && scheme === 'light') {
        await page.screenshot({ path: path.join(shotsDir, 'overview-light-1440.png'), fullPage: true });
      } else if (info.project.name === 'mouse-dark' && scheme === 'dark') {
        await page.screenshot({ path: path.join(shotsDir, 'overview-dark-1440.png'), fullPage: true });
      } else if (info.project.name === 'phone-light') {
        const name = scheme === 'light' ? 'overview-light-430.png' : 'overview-dark-430.png';
        await page.screenshot({ path: path.join(shotsDir, name), fullPage: true });
      }
    }
  }

  // 9. Accessible chart data tables expand cleanly, match R2 rows, and fit without page overflow
  await page.getByRole('button', { name: /Show visit data table/ }).click();
  const visitTableRegion = page.getByRole('region', { name: 'Screen visits data table' });
  await expect(visitTableRegion).toBeVisible();
  // The table lists the plotted visits: those with a time to ready.
  await expect(visitTableRegion.locator('tbody tr')).toHaveCount(
    expectedAnalysis.visitTimeline.filter((visit) => visit.timeToReadyMs !== null).length,
  );
  await assertNoHorizontalOverflow(page);

  await page.getByRole('button', { name: /Show minute data table/ }).click();
  const minuteTableRegion = page.getByRole('region', { name: 'Late frames minute table' });
  await expect(minuteTableRegion).toBeVisible();
  await expect(minuteTableRegion.locator('tbody tr')).toHaveCount(expectedAnalysis.lateFramesByMinute.length);
  await assertNoHorizontalOverflow(page);

  // 10. Touch target sizes on narrow / coarse-pointer viewports
  const isTouchOrNarrow = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  if (isTouchOrNarrow) {
    const gaugeLinkBox = await bounds(
      page.getByRole('link', {
        name: `Invoice ${formatMsPlain(expectedAnalysis.screens[0]!.medianTimeToReadyMs)}`,
      }),
    );
    expect(gaugeLinkBox.height).toBeGreaterThanOrEqual(44);
    const compareBtnBox = await bounds(page.getByRole('link', { name: 'See comparison' }));
    expect(compareBtnBox.height).toBeGreaterThanOrEqual(44);
  }

  // 11. Keyboard navigation & BarGauge / Open in Screens / See comparison links
  const seeCompareLink = page.getByRole('link', { name: 'See comparison' });
  await seeCompareLink.focus();
  await expect(seeCompareLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page).toHaveURL(/before=ses_field_prev/);
  await expect(page).toHaveURL(/after=ses_field_curr/);

  await page.goBack();
  const gaugeInvoiceLink = page.getByRole('link', {
    name: `Invoice ${formatMsPlain(expectedAnalysis.screens[0]!.medianTimeToReadyMs)}`,
  });
  await gaugeInvoiceLink.focus();
  await expect(gaugeInvoiceLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(INVOICE_KEY)));

  await page.goBack();
  const invoiceLink = page.getByRole('link', { name: 'Open in Screens (Invoice)' });
  await invoiceLink.focus();
  await expect(invoiceLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(INVOICE_KEY)));

  const inlineStyleCount = await page.evaluate(() => document.querySelectorAll('style').length);
  expect(inlineStyleCount).toBe(0);
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Overview shows recording-in-progress, Not available yet, Not enough data, and empty store states honestly', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  // Recording-in-progress + partial metrics
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_field_live`);
  await expect(page.getByText(/Recording in progress\./)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
  await expect(page.getByText('Launch type not available yet')).toBeVisible();
  expect(await page.getByText(/Not available yet/).count()).toBeGreaterThanOrEqual(5);
  await expect(page.getByRole('link', { name: 'See comparison' })).toHaveCount(0);
  await assertNoHorizontalOverflow(page);

  // Small comparable session -> "Not enough data" comparison strip
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_small_curr`);
  await expect(
    page.getByText(/Not enough data: comparable screens need at least 3 ready visits/),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'See comparison' })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  // Empty store -> "No recorded sessions yet"
  const emptyServer = await startRealReportsServer(tempDistDir!, [], null);
  try {
    await page.goto(`${emptyServer.baseUrl}/reports?menu=overview`);
    await expect(page.getByRole('heading', { name: 'No recorded sessions yet' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Live Profiler' })).toBeVisible();
    await assertNoHorizontalOverflow(page);
  } finally {
    await emptyServer.close();
  }

  expect(pageErrors).toEqual([]);
});

test('Overview charts re-read theme tokens on OS change, toggle click, and cross-tab storage sync', async ({
  context,
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview`);
  await page.evaluate(() => document.fonts.ready);

  const scatterCanvas = page.locator('.r-chart-host--scatter canvas');
  const barsCanvas = page.locator('.r-chart-host--bars canvas');
  await expect(scatterCanvas).toBeVisible();
  await expect(barsCanvas).toBeVisible();

  const scatterBox = await bounds(scatterCanvas);
  const barsBox = await bounds(barsCanvas);
  const scatterPlotRegion = { xStart: 58, xEnd: scatterBox.width - 30, yStart: 12, yEnd: 185 };
  const barsPlotRegion = { xStart: 54, xEnd: barsBox.width - 28, yStart: 12, yEnd: 106 };

  const lightSeriesRgb: readonly [number, number, number] = [37, 99, 201];
  const darkSeriesRgb: readonly [number, number, number] = [110, 155, 224];
  const lightMarkerRgb: readonly [number, number, number] = [154, 100, 0];
  const darkMarkerRgb: readonly [number, number, number] = [245, 197, 90];
  const lightSlowRgb: readonly [number, number, number] = [204, 42, 34];
  const darkSlowRgb: readonly [number, number, number] = [255, 107, 91];

  const assertCanvasPalette = async (
    targetScatter: Locator,
    targetBars: Locator,
    palette: 'light' | 'dark',
  ) => {
    const expectedSeries = palette === 'light' ? lightSeriesRgb : darkSeriesRgb;
    const unexpectedSeries = palette === 'light' ? darkSeriesRgb : lightSeriesRgb;
    const expectedMarker = palette === 'light' ? lightMarkerRgb : darkMarkerRgb;
    const expectedSlow = palette === 'light' ? lightSlowRgb : darkSlowRgb;
    const unexpectedSlow = palette === 'light' ? darkSlowRgb : lightSlowRgb;

    await expect
      .poll(async () => {
        const expected = await countCanvasBandPixels(targetBars, expectedSeries, 3, barsPlotRegion);
        const unexpected = await countCanvasBandPixels(targetBars, unexpectedSeries, 3, barsPlotRegion);
        const marker = await countCanvasBandPixels(targetBars, expectedMarker, 3, barsPlotRegion);
        return {
          expectedOk: expected.matched >= 50,
          unexpectedMatched: unexpected.matched,
          markerOk: marker.matched >= 15,
          expectedMatched: expected.matched,
          markerMatched: marker.matched,
        };
      })
      .toMatchObject({ expectedOk: true, unexpectedMatched: 0, markerOk: true });

    await expect
      .poll(async () => {
        const expected = await countCanvasBandPixels(targetScatter, expectedSlow, 3, scatterPlotRegion);
        const unexpected = await countCanvasBandPixels(targetScatter, unexpectedSlow, 3, scatterPlotRegion);
        return {
          expectedOk: expected.matched >= 15,
          unexpectedMatched: unexpected.matched,
          expectedMatched: expected.matched,
        };
      })
      .toMatchObject({ expectedOk: true, unexpectedMatched: 0 });
  };

  // 1. Initial OS light theme draws light tokens.
  await assertCanvasPalette(scatterCanvas, barsCanvas, 'light');

  // 2. OS colorScheme change while in System mode redraws charts with dark tokens, then back to light.
  await page.emulateMedia({ colorScheme: 'dark' });
  await assertCanvasPalette(scatterCanvas, barsCanvas, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await assertCanvasPalette(scatterCanvas, barsCanvas, 'light');

  // 3. Cross-tab storage sync: Tab B stays on Overview while Tab A cycles System -> Light -> Dark -> System.
  const tabB = await context.newPage();
  try {
    await tabB.emulateMedia({ colorScheme: 'light' });
    await tabB.goto(`${mainServer!.baseUrl}/reports?menu=overview`);
    await tabB.evaluate(() => document.fonts.ready);
    const tabBScatter = tabB.locator('.r-chart-host--scatter canvas');
    const tabBBars = tabB.locator('.r-chart-host--bars canvas');
    await expect(tabBScatter).toBeVisible();
    await expect(tabBBars).toBeVisible();
    await assertCanvasPalette(tabBScatter, tabBBars, 'light');

    const themeBtn = page.getByRole('button', { name: /Color theme:/ });
    await themeBtn.click(); // System -> Light
    await themeBtn.click(); // Light -> Dark
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(tabB.locator('html')).toHaveAttribute('data-theme', 'dark');
    await assertCanvasPalette(tabBScatter, tabBBars, 'dark');

    await themeBtn.click(); // Dark -> System (clear key; OS is light)
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./);
    await expect(tabB.locator('html')).not.toHaveAttribute('data-theme', /./);
    await assertCanvasPalette(tabBScatter, tabBBars, 'light');
  } finally {
    await tabB.close();
  }
});
