import { assertDisclosureTargets } from './reportsDisclosures.ts';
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
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  analyzeRecordedSession,
  compareRecordedSessions,
  formatMsPlain,
  formatReadyTimePlain,
  formatSlowestScreenHeadline,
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
import { computeTimelineYMaxSec } from '../src/reports/pages/overview/timelineModel.ts';
import { REPORTS_PALETTE_DARK, REPORTS_PALETTE_LIGHT } from '../src/reports/styles/paletteTokens.ts';
import { attachLiveFixture, serveStatus, closeHttpServer } from './closeHttpServer.ts';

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
const CART_KEY = `activity:${PKG_MAIN}.CartActivity:Cart`;
// Opened without a time to ready, so ScreenRanking displays NoValue (– / Not available yet).
const COMPOSE_SHOP_KEY = `activity:${PKG_MAIN}.ComposeShopActivity:ComposeShopActivity`;
const SMALL_SCREEN_KEY = `activity:${PKG_SMALL}.EntryActivity:Entry`;

const SCREENSHOT_WIDTHS = [320, 390, 768, 1024, 1440] as const;

function hexToRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace('#', '');
  const n = Number.parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const LIGHT_RGB = {
  slow: hexToRgb(REPORTS_PALETTE_LIGHT.slow),
  mid: hexToRgb(REPORTS_PALETTE_LIGHT.mid),
  data1: hexToRgb(REPORTS_PALETTE_LIGHT['data-1']),
  data2: hexToRgb(REPORTS_PALETTE_LIGHT['data-2']),
  canvas: 'rgb(248, 247, 244)',
} as const;

const DARK_RGB = {
  slow: hexToRgb(REPORTS_PALETTE_DARK.slow),
  mid: hexToRgb(REPORTS_PALETTE_DARK.mid),
  data1: hexToRgb(REPORTS_PALETTE_DARK['data-1']),
  data2: hexToRgb(REPORTS_PALETTE_DARK['data-2']),
  canvas: 'rgb(11, 11, 13)',
} as const;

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

function coldLaunches(ttidMs: number, ttfdMs: number, processInitMs: number): RecordedStartupRecord[] {
  return [0, 60_000, 120_000].map((atMs) => ({
    type: 'startup',
    atMs,
    launchType: 'cold',
    ttidMs,
    ttfdMs,
    source: 'sdk',
    phases: [
      { kind: 'process_init', startMs: 0, durationMs: processInitMs },
      { kind: 'providers_and_app', startMs: processInitMs, durationMs: 1_960 },
    ],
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
      breakdown: {
        inflate: { waitingMs: 390, parallelMs: 0, confidence: 'measured' },
        api: { waitingMs: 1_260, parallelMs: 0, confidence: 'measured' },
      },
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
      breakdown: {
        inflate: { waitingMs: 410, parallelMs: 0, confidence: 'measured' },
        api: { waitingMs: 1_320, parallelMs: 0, confidence: 'measured' },
      },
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
      breakdown: {
        inflate: { waitingMs: 430, parallelMs: 0, confidence: 'measured' },
        api: { waitingMs: 1_410, parallelMs: 0, confidence: 'measured' },
      },
    }),
    makeVisit(11, SEARCH_KEY, 495_000, 620, {
      breakdown: { db: { waitingMs: 240, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(12, RECEIPT_KEY, 525_000, 1_650, {
      breakdown: { api: { waitingMs: 920, parallelMs: 0, confidence: 'measured' } },
    }),
    makeVisit(13, INVENTORY_KEY, 565_000, 1_350, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 630, parallelMs: 160, confidence: 'approximate' } },
    }),
    makeVisit(14, INVOICE_KEY, 615_000, 2_190, {
      frames: { total: 98, late: 9, frozen: 0 },
      breakdown: {
        inflate: { waitingMs: 370, parallelMs: 0, confidence: 'measured' },
        api: { waitingMs: 1_290, parallelMs: 0, confidence: 'measured' },
      },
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

  // 12 minutes of buckets: minutes 2, 4, 7, 10 (when Invoice opens) spike to 12–13 late frames; other minutes have 2.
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

  // Overlapping breakdown + late-frame cluster estimated-cost session
  const overlapHeader = makeHeader({
    id: 'ses_field_overlap',
    title: 'Overlapping wait run',
    startedAt: 1_765_708_000_000,
    endedAt: 1_765_708_240_000,
    app: {
      packageName: 'com.example.shopoverlap',
      versionName: '2.0.0',
      versionCode: 200,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
  });
  const overlapSession: RecordedSessionV1 = {
    header: overlapHeader,
    visits: [
      makeVisit(1, CART_KEY, 65_000, 1_200, {
        breakdown: {
          api: { waitingMs: 850, parallelMs: 300, confidence: 'measured' },
          inflate: { waitingMs: 650, parallelMs: 300, confidence: 'measured' },
        },
      }),
      makeVisit(2, SEARCH_KEY, 125_000, 520),
    ],
    startups: [],
    buckets: [
      {
        type: 'bucket',
        atMs: 65_000,
        frames: { total: 300, late: 28, frozen: 1 },
        cpuPercent: { mean: 22, max: 40 },
        memoryPssKbMax: 150_000,
        stallCount: 0,
        screen: CART_KEY,
      },
      {
        type: 'bucket',
        atMs: 125_000,
        frames: { total: 300, late: 2, frozen: 0 },
        cpuPercent: { mean: 12, max: 20 },
        memoryPssKbMax: 140_000,
        stallCount: 0,
        screen: SEARCH_KEY,
      },
    ],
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

  // Small comparable pair (< 3 visits) to verify honest "Not enough data" comparison link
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

  // Slowest visits of 3 s and 5 s to verify 1.0 s / 1.5 s ranking labels across 320, 390, and 1440 px,
  // plus multi-launch cold startups (median launch missing steps) to verify non-wrapping popover caption.
  const slow3Session: RecordedSessionV1 = {
    header: makeHeader({
      id: 'ses_rank_slow3',
      title: 'Slow 3 s ranking run',
      startedAt: 1_765_703_000_000,
      endedAt: 1_765_703_180_000,
      app: {
        packageName: 'com.example.rank3',
        versionName: '1.0.0',
        versionCode: 100,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    }),
    visits: [
      makeVisit(1, INVOICE_KEY, 10_000, 3_000),
      makeVisit(2, INVENTORY_KEY, 30_000, 1_200),
      makeVisit(3, SEARCH_KEY, 50_000, 600),
    ],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  const slow5Session: RecordedSessionV1 = {
    header: makeHeader({
      id: 'ses_rank_slow5',
      title: 'Slow 5 s ranking run',
      startedAt: 1_765_704_000_000,
      endedAt: 1_765_704_240_000,
      app: {
        packageName: 'com.example.rank5',
        versionName: '1.0.0',
        versionCode: 100,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    }),
    visits: [
      makeVisit(1, INVOICE_KEY, 10_000, 5_000),
      makeVisit(2, INVENTORY_KEY, 30_000, 1_200),
      makeVisit(3, SEARCH_KEY, 50_000, 600),
    ],
    startups: [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'cold',
        ttidMs: 5_200,
        ttfdMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 400 },
          { kind: 'providers_and_app', startMs: 400, durationMs: 4_800 },
        ],
      },
      {
        type: 'startup',
        atMs: 60_000,
        launchType: 'cold',
        ttidMs: 5_400,
        ttfdMs: null,
        source: 'sdk',
        phases: [],
      },
      {
        type: 'startup',
        atMs: 120_000,
        launchType: 'cold',
        ttidMs: 9_000,
        ttfdMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 700 },
          { kind: 'providers_and_app', startMs: 700, durationMs: 8_300 },
        ],
      },
    ],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  const mergedClusterHeader = makeHeader({
    id: 'ses_merged_cluster',
    title: 'Merged late-frame cluster check',
    startedAt: 1_765_706_000_000,
    endedAt: 1_765_706_180_000,
  });
  const mergedClusterSession: RecordedSessionV1 = {
    header: mergedClusterHeader,
    visits: [
      makeVisit(1, INVENTORY_KEY, 4_000, 420),
      makeVisit(2, RECEIPT_KEY, 16_000, 390),
      makeVisit(3, SEARCH_KEY, 32_000, 410),
    ],
    startups: [],
    buckets: [
      {
        type: 'bucket',
        atMs: 0,
        frames: { total: 600, late: 29, frozen: 0 },
        cpuPercent: { mean: 21, max: 42 },
        memoryPssKbMax: 162_000,
        stallCount: 0,
        screen: INVENTORY_KEY,
      },
      {
        type: 'bucket',
        atMs: 60_000,
        frames: { total: 600, late: 2, frozen: 0 },
        cpuPercent: { mean: 14, max: 25 },
        memoryPssKbMax: 158_000,
        stallCount: 0,
        screen: 'activity:Other:Other',
      },
      {
        type: 'bucket',
        atMs: 120_000,
        frames: { total: 600, late: 2, frozen: 0 },
        cpuPercent: { mean: 14, max: 25 },
        memoryPssKbMax: 158_000,
        stallCount: 0,
        screen: 'activity:Other:Other',
      },
    ],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  return {
    currSession,
    prevSession,
    overlapSession,
    liveSession,
    smallCurr,
    smallPrev,
    slow3Session,
    slow5Session,
    mergedClusterSession,
  };
}

function buildTenThousandVisitSession(): RecordedSessionV1 {
  const screens = [INVOICE_KEY, INVENTORY_KEY, RECEIPT_KEY, SEARCH_KEY] as const;
  const visits: RecordedVisitRecord[] = [];
  for (let i = 0; i < 10_000; i += 1) {
    const screenKey = screens[i % screens.length]!;
    const untimed = Math.floor(i / screens.length) % 50 === 49;
    let readyMs: number | null = null;
    if (!untimed) {
      if (screenKey === INVOICE_KEY) readyMs = 1_750 + (i % 7) * 90;
      else if (screenKey === INVENTORY_KEY) readyMs = 1_120 + (i % 5) * 65;
      else if (screenKey === RECEIPT_KEY) readyMs = i % 40 === 0 ? 1_620 : 680 + (i % 4) * 50;
      else readyMs = 460 + (i % 6) * 45;
    }
    visits.push(
      makeVisit(i + 1, screenKey, i * 120, readyMs, {
        timeToReadyConfidence: untimed ? undefined : screenKey === INVENTORY_KEY ? 'approximate' : 'measured',
      }),
    );
  }

  const buckets: RecordedBucketRecord[] = [];
  for (let m = 0; m < 20; m += 1) {
    const spike = m === 4 || m === 11;
    for (let slot = 0; slot < 6; slot += 1) {
      buckets.push({
        type: 'bucket',
        atMs: m * 60_000 + slot * 10_000,
        frames: { total: 180, late: spike ? 4 : 1, frozen: 0 },
        cpuPercent: { mean: spike ? 28 : 14, max: spike ? 52 : 24 },
        memoryPssKbMax: 162_000,
        stallCount: 0,
        screen: spike ? INVOICE_KEY : SEARCH_KEY,
      });
    }
  }

  return {
    header: makeHeader({
      id: 'ses_scale_10k',
      title: '20-minute stress benchmark',
      startedAt: 1_765_730_000_000,
      endedAt: 1_765_731_260_000,
    }),
    visits,
    startups: coldLaunches(2_400, 2_900, 310),
    buckets,
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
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
  let port = 0;
  let baseUrl = '';

  const server = createServer((req, res) => {
    applySecurityHeaders(res);
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (serveStatus(pathname, res)) return;
    if (handlesReportsPath(pathname)) {
      void handleReportsHttp(req, res, pathname, {
        port,
        allowedOrigins: () => new Set([baseUrl]),
        store,
        recorderStatus,
      });
      return;
    }
    void staticHandler(req, res, pathname);
  });

  attachLiveFixture(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  port = address.port;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    server,
    baseUrl,
    sessionsDir,
    close: async () => {
      await closeHttpServer(server);
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

async function assertRankingScaleLabelsDoNotOverlap(page: Page): Promise<string[]> {
  const { viewportWidth, labels, lines } = await page
    .locator('section[aria-labelledby="ranking-heading"]')
    .evaluate((section) => {
      const labelNodes = Array.from(section.querySelectorAll('svg[height="16"] text'));
      const lineNodes = Array.from(
        section.querySelectorAll('ul li:first-child svg[height="20"] > line[y1="-12"]'),
      );
      return {
        viewportWidth: window.innerWidth,
        labels: labelNodes.map((node) => {
          const rect = node.getBoundingClientRect();
          const style = window.getComputedStyle(node);
          return {
            text: (node.textContent ?? '').replace(/\u00a0/g, ' ').trim(),
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            anchor: node.getAttribute('text-anchor'),
            visible:
              rect.width > 0 &&
              rect.height > 0 &&
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              Number.parseFloat(style.opacity) > 0,
          };
        }),
        lines: lineNodes.map((node) => {
          const rect = node.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        }),
      };
    });
  expect(labels.length).toBeGreaterThanOrEqual(1);
  for (const label of labels) {
    expect(label.visible).toBe(true);
    expect(label.left).toBeGreaterThanOrEqual(0);
    expect(label.right).toBeLessThanOrEqual(viewportWidth);
  }
  if (labels.length === 2) {
    expect(labels[0]!.anchor).toBe('end');
    expect(labels[1]!.anchor).toBe('start');
    expect(lines).toHaveLength(2);
    expect(labels[0]!.right).toBeLessThanOrEqual(lines[0]!.left + 0.5);
    expect(labels[1]!.left).toBeGreaterThanOrEqual(lines[1]!.right - 0.5);
  }
  for (let i = 0; i < labels.length - 1; i += 1) {
    expect(labels[i + 1]!.left).toBeGreaterThanOrEqual(labels[i]!.right + 2);
  }
  return labels.map((item) => item.text);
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
      fixtures.overlapSession,
      fixtures.liveSession,
      fixtures.smallCurr,
      fixtures.smallPrev,
      fixtures.slow3Session,
      fixtures.slow5Session,
      fixtures.mergedClusterSession,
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

test('Overview renders redesigned R13 console layout with real R12 metrics, uPlot timeline, and zero overflow or CSP violations', async ({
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

  // 1. Slowest screen first with hero number, loud status, previous-build comparison link, breakdown, and compact summary
  const slowestScreen = expectedAnalysis.screens.find(
    (s) => s.screenKey === expectedAnalysis.tiles.slowestScreen.screenKey,
  )!;
  const slowestHeading = page.getByRole('heading', {
    level: 2,
    name: formatSlowestScreenHeadline(slowestScreen),
  });
  await expect(slowestHeading).toBeVisible();
  const heroBox = await bounds(slowestHeading);
  if (viewportWidth <= 430) {
    expect(heroBox.y + heroBox.height).toBeLessThan(844);
  }

  const slowestSection = page.locator('section', { has: slowestHeading });
  await expect(slowestSection.locator('.figure-hero')).toHaveText(
    expectedAnalysis.tiles.slowestScreen.valueLabel,
  );
  await expect(slowestSection).toContainText(slowestScreen.statusLabel);
  await page.getByRole('button', { name: 'Slowest screen timing' }).click();
  await expect(page.getByText(/Median on a typical visit/)).toBeVisible();

  const invoiceComp = expectedComparison.screens.find((s) => s.screenKey === INVOICE_KEY)!;
  const compareText = `${formatMsPlain(Math.abs(invoiceComp.deltaMedianMs!))} ${invoiceComp.verdict} than 3.1.0`;
  const compareLink = slowestSection.getByRole('link', { name: compareText });
  await expect(compareLink).toBeVisible();

  const whereSection = page.locator('section', {
    has: page.getByRole('heading', { name: 'Where its time goes' }),
  });
  await expect(whereSection.locator('figure[data-layout="stacked"]')).toBeVisible();
  await expect(whereSection).toContainText(/Striped: .* with no step recorded\./);
  await expect(whereSection.getByRole('link', { name: 'Open Invoice' })).toBeVisible();

  await page.keyboard.press('Escape');
  // Compact App start / Late frames / Other screens <dl>
  await expect(
    page.getByText(expectedAnalysis.tiles.startup.valueLabel, { exact: true }).first(),
  ).toBeVisible();
  await page.getByRole('button', { name: 'App start timing' }).click();
  await expect(page.getByText('Cold start, limit 5.00 s')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Frame totals' }).click();
  await expect(page.getByText(expectedAnalysis.tiles.lateFrames.valueLabel)).toBeVisible();
  await expect(
    page.getByText(
      `${expectedAnalysis.tiles.lateFrames.lateFrames.toLocaleString('en')} of ${expectedAnalysis.tiles.lateFrames.totalFrames.toLocaleString('en')} frames`,
    ),
  ).toBeVisible();

  await page.keyboard.press('Escape');
  // 2. One raised panel with timed-visit count, named time ranges, status filter toggles, Screen select, and synchronized uPlot canvases
  const timedCount = expectedAnalysis.visitTimeline.filter((v) => v.timeToReadyMs !== null).length;
  const untimedCount = expectedAnalysis.visitTimeline.length - timedCount;
  const visitsSection = page.locator('section', {
    has: page.getByRole('heading', { name: 'Visit timeline' }),
  });
  await expect(visitsSection).toContainText(
    `${timedCount} timed visits, ${untimedCount} more without a time`,
  );

  const timeRangeGroup = visitsSection.getByRole('group', { name: 'Time range' });
  await expect(timeRangeGroup.getByRole('button', { name: 'Whole session' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(timeRangeGroup.getByRole('button', { name: /First 5 min/ })).toBeVisible();
  await expect(timeRangeGroup.getByRole('button', { name: /Last 5 min/ })).toBeVisible();

  const statusGroup = visitsSection.getByRole('group', { name: 'Status' });
  const slowCount = expectedAnalysis.visitTimeline.filter((v) => v.status === 'slow').length;
  const midCount = expectedAnalysis.visitTimeline.filter((v) => v.status === 'a_bit_slow').length;
  const okCount = expectedAnalysis.visitTimeline.filter((v) => v.status === 'ok').length;
  await expect(statusGroup.getByRole('button', { name: new RegExp(`Slow\\s*${slowCount}`) })).toBeVisible();
  await expect(
    statusGroup.getByRole('button', { name: new RegExp(`A bit slow\\s*${midCount}`) }),
  ).toBeVisible();
  await expect(statusGroup.getByRole('button', { name: new RegExp(`OK\\s*${okCount}`) })).toBeVisible();

  const visitsCanvas = page.locator('[data-slot="timeline-visits-canvas"] canvas');
  const lateCanvas = page.locator('[data-slot="timeline-late-canvas"] canvas');
  await expect(visitsCanvas).toBeVisible();
  await expect(lateCanvas).toBeVisible();
  const visitsBox = await bounds(visitsCanvas);
  const lateBox = await bounds(lateCanvas);
  expect(visitsBox.width).toBeGreaterThan(150);
  expect(visitsBox.height).toBeGreaterThan(150);
  expect(visitsBox.x + visitsBox.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(lateBox.width).toBeGreaterThan(150);
  expect(lateBox.height).toBeGreaterThan(70);
  expect(lateBox.x + lateBox.width).toBeLessThanOrEqual(viewportWidth + 1);

  // 3. Screens slowest first: ~ on estimated Inventory, Sometimes slow on Receipt, NoValue on unready ComposeShopActivity
  const rankingSection = page.locator('section', {
    has: page.getByRole('heading', { name: 'Screen ranking' }),
  });
  for (const scr of expectedAnalysis.screens) {
    const rowLink = rankingSection.locator(`a[href*="screen=${encodeURIComponent(scr.screenKey)}"]`);
    await expect(rowLink).toBeVisible();
    await expect(rowLink).toContainText(scr.label);
    if (scr.medianTimeToReadyMs !== null) {
      await expect(rowLink).toContainText(
        formatReadyTimePlain(scr.medianTimeToReadyMs, scr.timeToReadyEvidence !== 'MEASURED'),
      );
    } else {
      await expect(rowLink).toContainText('Not available yet');
    }
  }
  await expect(rankingSection).toContainText('Sometimes slow');
  await expect(rankingSection).toContainText('~');

  // 4. Bottlenecks: Measured and Suspected apart, late-frame finding shows estimated frame cost, See steps Popover works
  const findingsSection = page.locator('section', {
    has: page.getByRole('heading', { name: 'Bottlenecks' }),
  });
  await assertDisclosureTargets(page);
  await findingsSection.getByRole('button', { name: 'Bottleneck methodology' }).click();
  await expect(page.getByRole('dialog', { name: 'Bottleneck methodology' })).toContainText(/Extra wait/);
  await page.keyboard.press('Escape');
  await expect(findingsSection.getByRole('heading', { name: 'Measured' })).toBeVisible();
  const suspectedGroup = findingsSection.locator('[aria-labelledby="findings-suspected-heading"]');
  await expect(suspectedGroup.getByRole('heading', { name: 'Suspected — not proven' })).toBeVisible();
  await expect(suspectedGroup).toContainText('Inventory is a bit slow to become ready');
  await expect(suspectedGroup).toContainText('~0.92 s');
  await expect(suspectedGroup).toContainText('To confirm:');

  await findingsSection.getByRole('button', { name: 'See steps' }).click();
  await expect(page.getByText('App start, step by step')).toBeVisible();
  await expect(page.getByText('Providers + Application.onCreate')).toBeVisible();
  await page.keyboard.press('Escape');

  // 5. Filter interactions (Range, Status, Screen select) + Accessible Table toggle
  await timeRangeGroup.getByRole('button', { name: /Last 5 min/ }).click();
  await expect(timeRangeGroup.getByRole('button', { name: /Last 5 min/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await timeRangeGroup.getByRole('button', { name: 'Whole session' }).click();

  const slowToggle = statusGroup.getByRole('button', { name: new RegExp(`Slow\\s*${slowCount}`) });
  await slowToggle.click();
  await expect(slowToggle).toHaveAttribute('aria-pressed', 'true');
  await slowToggle.click();
  await expect(slowToggle).toHaveAttribute('aria-pressed', 'false');

  await visitsSection.getByRole('button', { name: 'Show table' }).click();
  const visitTableRegion = page.getByRole('region', { name: 'Visits table' });
  const lateTableRegion = page.getByRole('region', { name: 'Late frames table' });
  await expect(visitTableRegion).toBeVisible();
  await expect(lateTableRegion).toBeVisible();
  await expect(visitTableRegion.locator('tbody tr')).toHaveCount(expectedAnalysis.visitTimeline.length);
  await expect(lateTableRegion.locator('tbody tr')).toHaveCount(expectedAnalysis.lateFramesByMinute.length);
  await assertNoHorizontalOverflow(page);

  await visitsSection.getByRole('button', { name: 'Show chart' }).click();
  await expect(visitsCanvas).toBeVisible();

  // 6. Verify both Light & Dark themes on canvas (dashed threshold lines) and zero overflow
  const { yMaxSec } = computeTimelineYMaxSec(expectedAnalysis.visitTimeline);
  const plotHeight = 218 - 10 - 6;
  const yOkCss = 10 + ((yMaxSec - TIME_TO_READY_OK_MAX_MS / 1_000) / yMaxSec) * plotHeight;
  const ySlowCss = 10 + ((yMaxSec - TIME_TO_READY_SLOW_THRESHOLD_MS / 1_000) / yMaxSec) * plotHeight;
  const rMargin = viewportWidth < 560 ? 10 : 88;
  const xEndCss = visitsBox.width - rMargin - 4;

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const palette = scheme === 'light' ? LIGHT_RGB : DARK_RGB;
    await expect(page.locator('body')).toHaveCSS('background-color', palette.canvas);
    await assertNoHorizontalOverflow(page);

    await expect
      .poll(async () => {
        const res = await countCanvasBandPixels(visitsCanvas, palette.mid, 28, {
          xStart: 50,
          xEnd: xEndCss,
          yStart: yOkCss - 6,
          yEnd: yOkCss + 6,
        });
        return res.matched >= 15 && res.unmatched > 0;
      })
      .toBe(true);

    await expect
      .poll(async () => {
        const res = await countCanvasBandPixels(visitsCanvas, palette.slow, 28, {
          xStart: 50,
          xEnd: xEndCss,
          yStart: ySlowCss - 6,
          yEnd: ySlowCss + 6,
        });
        return res.matched >= 15 && res.unmatched > 0;
      })
      .toBe(true);
  }

  // Optional 5-width x 2-theme review screenshot capture
  if (shotsDir && info.project.name === 'mouse-light') {
    mkdirSync(shotsDir, { recursive: true });
    for (const width of SCREENSHOT_WIDTHS) {
      await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(visitsCanvas).toBeVisible();
        await assertNoHorizontalOverflow(page);
        await expect.poll(() => assertRankingScaleLabelsDoNotOverlap(page)).toEqual(['1.0 s', '1.5 s']);
        await page.screenshot({
          path: path.join(shotsDir, `overview-${scheme}-${width}.png`),
          fullPage: true,
        });
      }
    }
    await page.setViewportSize({ width: viewportWidth, height: info.project.use.viewport!.height });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    await page.emulateMedia({ colorScheme: 'light' });
  }

  await assertRankingScaleLabelsDoNotOverlap(page);

  // 7. Touch target sizes on narrow / coarse-pointer viewports
  const isTouchOrNarrow = await page.evaluate(
    () => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches,
  );
  if (isTouchOrNarrow) {
    expect((await bounds(compareLink)).height).toBeGreaterThanOrEqual(44);
    await page.getByRole('button', { name: 'Slowest screen timing' }).click();
    await expect
      .poll(async () => (await bounds(whereSection.getByRole('link', { name: 'Open Invoice' }))).height)
      .toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');
    expect(
      (await bounds(rankingSection.locator(`a[href*="screen=${encodeURIComponent(INVOICE_KEY)}"]`))).height,
    ).toBeGreaterThanOrEqual(44);
  }

  // 8. Chart keyboard navigation (Home / ArrowRight / End / ArrowLeft / Enter) + Compare & Screens links
  const timelineGroup = visitsSection.getByRole('group', { name: /^Visits over time\./ });
  await timelineGroup.focus();
  await expect(timelineGroup).toBeFocused();
  await page.keyboard.press('Home');
  await expect(timelineGroup).toContainText('Dashboard');
  await expect(timelineGroup).toContainText('At 0:15');
  await page.keyboard.press('ArrowRight');
  await expect(timelineGroup).toContainText('Search');
  await expect(timelineGroup).toContainText('At 0:45');
  await page.keyboard.press('End');
  await expect(timelineGroup).toContainText('Receipt');
  await expect(timelineGroup).toContainText('At 11:40');
  await page.keyboard.press('ArrowLeft');
  await expect(timelineGroup).toContainText('Search');
  await expect(timelineGroup).toContainText('At 11:20');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(SEARCH_KEY)));
  await page.goBack();

  await compareLink.focus();
  await expect(compareLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=compare/);
  await expect(page).toHaveURL(/before=ses_field_prev/);
  await expect(page).toHaveURL(/after=ses_field_curr/);

  await page.goBack();
  const openInvoiceLink = findingsSection.getByRole('link', { name: 'Open screen (Invoice)' });
  await openInvoiceLink.focus();
  await expect(openInvoiceLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/menu=screens/);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(INVOICE_KEY)));

  const inlineStyleCount = await page.evaluate(() => document.querySelectorAll('style').length);
  expect(inlineStyleCount).toBe(0);
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Overview renders overlapping breakdown bars from 0 s without summing steps and labels late-frame findings as estimated frame cost', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_field_overlap`);
  await page.evaluate(() => document.fonts.ready);

  await page.getByRole('button', { name: 'Slowest screen timing' }).click();
  const overlapFigure = page.locator('figure[data-layout="overlapping"]');
  await expect(overlapFigure).toBeVisible();
  await expect(overlapFigure.locator('ol svg rect')).toHaveCount(2);
  await expect(page.getByText(/Steps overlapped by 0\.30 s on an average visit/)).toBeVisible();

  const suspectedGroup = page.locator('[aria-labelledby="findings-suspected-heading"]');
  await expect(suspectedGroup).toContainText('Late frames clustered when Cart opened');
  await expect(suspectedGroup).toContainText('estimated frame cost');
  await expect(suspectedGroup.getByText(/extra wait/)).toHaveCount(0);

  await assertNoHorizontalOverflow(page);
  expect(pageErrors).toEqual([]);
});

test('Overview shows recording-in-progress, Not available yet, honest Not enough data comparison, and empty store states', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  // Recording-in-progress + partial metrics (no prior comparable build -> no compare link)
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_field_live`);
  await expect(page.getByText(/Recording in progress\./)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'App start timing' }).click();
  await expect(page.getByText('Launch type not available yet')).toBeVisible();
  expect(await page.getByText(/Not available yet/).count()).toBeGreaterThanOrEqual(4);
  await expect(page.locator('#reports-main').getByRole('link', { name: /than|compare/i })).toHaveCount(0);
  await assertNoHorizontalOverflow(page);

  // Small comparable session -> honest "Not enough data" comparison link (never claims slower/faster)
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_small_curr`);
  const notEnoughLink = page.getByRole('link', { name: 'Not enough data to compare with 1.0.0' });
  await expect(notEnoughLink).toBeVisible();
  await expect(page.getByRole('link', { name: /slower than|faster than/i })).toHaveCount(0);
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

test('Overview uPlot canvases re-read palette tokens on OS change, toggle click, and cross-tab storage sync', async ({
  context,
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`${mainServer!.baseUrl}/reports?menu=overview`);
  await page.evaluate(() => document.fonts.ready);

  const visitsCanvas = page.locator('[data-slot="timeline-visits-canvas"] canvas');
  const lateCanvas = page.locator('[data-slot="timeline-late-canvas"] canvas');
  await expect(visitsCanvas).toBeVisible();
  await expect(lateCanvas).toBeVisible();

  const viewportWidth = info.project.use.viewport!.width;
  const rMargin = viewportWidth < 560 ? 10 : 88;
  const visitsBox = await bounds(visitsCanvas);
  const lateBox = await bounds(lateCanvas);
  const visitsPlotRegion = { xStart: 50, xEnd: visitsBox.width - rMargin - 4, yStart: 12, yEnd: 205 };
  const latePlotRegion = { xStart: 50, xEnd: lateBox.width - rMargin - 4, yStart: 8, yEnd: 70 };

  const assertCanvasPalette = async (
    targetVisits: Locator,
    targetLate: Locator,
    paletteName: 'light' | 'dark',
  ) => {
    const palette = paletteName === 'light' ? LIGHT_RGB : DARK_RGB;
    const unexpected = paletteName === 'light' ? DARK_RGB : LIGHT_RGB;

    await expect
      .poll(async () => {
        const expectedBar = await countCanvasBandPixels(targetLate, palette.data1, 6, latePlotRegion);
        const expectedBgBar = await countCanvasBandPixels(targetLate, palette.data2, 6, latePlotRegion);
        const unexpectedBar = await countCanvasBandPixels(targetLate, unexpected.data1, 4, latePlotRegion);
        return {
          barOk: expectedBar.matched >= 30 && expectedBgBar.matched >= 20,
          unexpectedMatched: unexpectedBar.matched,
        };
      })
      .toMatchObject({ barOk: true, unexpectedMatched: 0 });

    await expect
      .poll(async () => {
        const expectedSlow = await countCanvasBandPixels(targetVisits, palette.slow, 6, visitsPlotRegion);
        const unexpectedSlow = await countCanvasBandPixels(
          targetVisits,
          unexpected.slow,
          4,
          visitsPlotRegion,
        );
        return {
          slowOk: expectedSlow.matched >= 15,
          unexpectedMatched: unexpectedSlow.matched,
        };
      })
      .toMatchObject({ slowOk: true, unexpectedMatched: 0 });
  };

  // 1. Initial OS light theme draws light tokens.
  await assertCanvasPalette(visitsCanvas, lateCanvas, 'light');

  // 2. OS colorScheme change while in System mode redraws charts with dark tokens, then back to light.
  await page.emulateMedia({ colorScheme: 'dark' });
  await assertCanvasPalette(visitsCanvas, lateCanvas, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await assertCanvasPalette(visitsCanvas, lateCanvas, 'light');

  // 3. Cross-tab storage sync: Tab B stays on Overview while Tab A cycles System -> Light -> Dark -> System.
  const tabB = await context.newPage();
  try {
    await tabB.emulateMedia({ colorScheme: 'light' });
    await tabB.goto(`${mainServer!.baseUrl}/reports?menu=overview`);
    await tabB.evaluate(() => document.fonts.ready);
    const tabBVisits = tabB.locator('[data-slot="timeline-visits-canvas"] canvas');
    const tabBLate = tabB.locator('[data-slot="timeline-late-canvas"] canvas');
    await expect(tabBVisits).toBeVisible();
    await expect(tabBLate).toBeVisible();
    await assertCanvasPalette(tabBVisits, tabBLate, 'light');

    const themeBtn = page.getByRole('button', { name: /Color theme:/ });
    await themeBtn.click(); // System -> Light
    await themeBtn.click(); // Light -> Dark
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(tabB.locator('html')).toHaveAttribute('data-theme', 'dark');
    await assertCanvasPalette(tabBVisits, tabBLate, 'dark');

    await themeBtn.click(); // Dark -> System (clear key; OS is light)
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./);
    await expect(tabB.locator('html')).not.toHaveAttribute('data-theme', /./);
    await assertCanvasPalette(tabBVisits, tabBLate, 'light');
  } finally {
    await tabB.close();
  }
});

test('Overview timeline canvas stays usable with 10,000 visits across range switch, filters, pointer hover, and paged table', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light',
    'Runs 10k-visit canvas usability check once on desktop Chromium',
  );

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  const cspViolations = await attachCspTracker(page);

  const session10k = buildTenThousandVisitSession();
  const scaleServer = await startRealReportsServer(tempDistDir!, [session10k], null);

  try {
    await page.goto(`${scaleServer.baseUrl}/reports?menu=overview&session=ses_scale_10k`);
    await page.evaluate(() => document.fonts.ready);

    const visitsSection = page.locator('section', {
      has: page.getByRole('heading', { name: 'Visit timeline' }),
    });
    await expect(visitsSection).toContainText('9,800 timed visits, 200 more without a time');

    const visitsCanvas = page.locator('[data-slot="timeline-visits-canvas"] canvas');
    const lateCanvas = page.locator('[data-slot="timeline-late-canvas"] canvas');
    await expect(visitsCanvas).toBeVisible();
    await expect(lateCanvas).toBeVisible();

    const visitsBox = await bounds(visitsCanvas);
    // Confirm both canvas plots painted real pixels (not blank)
    const painted = await countCanvasBandPixels(visitsCanvas, LIGHT_RGB.slow, 28, {
      xStart: 50,
      xEnd: visitsBox.width - 90,
      yStart: 10,
      yEnd: 210,
    });
    expect(painted.matched).toBeGreaterThan(100);

    const startMs = Date.now();

    // 1. Named time range switch on 10k visits
    const last5mBtn = visitsSection.getByRole('button', { name: /Last 5 min/ });
    await last5mBtn.click();
    await expect(last5mBtn).toHaveAttribute('aria-pressed', 'true');
    await visitsSection.getByRole('button', { name: 'Whole session' }).click();

    // 2. Status filter toggle on 10k visits
    const slowBtn = visitsSection
      .getByRole('group', { name: 'Status' })
      .getByRole('button', { name: /^Slow/ });
    await slowBtn.click();
    await expect(slowBtn).toHaveAttribute('aria-pressed', 'true');
    await slowBtn.click();

    // 3. Screen filter Select on 10k visits
    await visitsSection.getByRole('combobox', { name: 'Show visits to' }).click();
    await page.getByRole('option', { name: /^Invoice,/ }).click();
    await expect(visitsSection).toContainText('2,450 timed visits, 50 more without a time');
    await visitsSection.getByRole('combobox', { name: 'Show visits to' }).click();
    await page.getByRole('option', { name: 'All screens' }).click();
    await expect(visitsSection).toContainText('9,800 timed visits, 200 more without a time');

    // 4. Pointer sweep across the 10k canvas stays interactive and picks an actual plotted visit
    await page.mouse.move(visitsBox.x + 140, visitsBox.y + 76);
    await page.mouse.move(visitsBox.x + 180, visitsBox.y + 76, { steps: 6 });
    const hoverCard = visitsSection.locator('.bg-overlay');
    await expect(hoverCard).toBeVisible();
    await expect(hoverCard).toContainText(/Invoice|Inventory|Receipt|Search/);
    await expect(hoverCard).toContainText(/\d+\.\d+\s*s/);
    await expect(hoverCard).toContainText(/Slow|A bit slow|OK/);
    await expect(hoverCard).toContainText(/At \d+:\d+/);

    // 5. Accessible table paginates at 200 DOM rows rather than rendering 10,000 rows at once
    await visitsSection.getByRole('button', { name: 'Show table' }).click();
    const visitTable = page.getByRole('region', { name: 'Visits table' });
    await expect(visitTable).toBeVisible();
    await expect(visitTable.locator('tbody tr')).toHaveCount(200);
    await expect(visitsSection.getByText('Showing 200 of 10,000 visits')).toBeVisible();
    await expect(visitsSection.getByRole('button', { name: 'Show 200 more' })).toBeVisible();
    await visitsSection.getByRole('button', { name: 'Show chart' }).click();
    await expect(visitsCanvas).toBeVisible();

    const interactionMs = Date.now() - startMs;
    expect(interactionMs).toBeLessThan(5_000);
    await assertNoHorizontalOverflow(page);

    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await scaleServer.close();
  }
});

test('Overview ranking shows both 1.0 s and 1.5 s labels for 3 s and 5 s slowest visits at 320, 390, and 1440 px and keeps caption unit together', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light',
    'Runs multi-width 3 s / 5 s ranking and caption wrapping check once across target widths',
  );

  for (const sessionId of ['ses_rank_slow3', 'ses_rank_slow5'] as const) {
    await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=${sessionId}`);
    await page.evaluate(() => document.fonts.ready);

    for (const width of [320, 390, 1440] as const) {
      await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      await assertNoHorizontalOverflow(page);
      await expect.poll(() => assertRankingScaleLabelsDoNotOverlap(page)).toEqual(['1.0 s', '1.5 s']);
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true });
        await page.locator('section[aria-labelledby="ranking-heading"]').screenshot({
          path: path.join(
            shotsDir,
            `ranking-${sessionId === 'ses_rank_slow3' ? 'slow3' : 'slow5'}-${width}.png`,
          ),
        });
      }
    }
  }

  // Verify the See steps popover caption binds "5.40" and "s" onto one line on desktop (1440 px) and 320 px.
  for (const width of [1440, 320] as const) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    await page.getByRole('button', { name: 'See steps' }).click();
    const popover = page.locator('[data-slot="popover-content"]');
    await expect(popover).toBeVisible();
    const caption = popover.getByText(/closest to median 5\.40\u00a0s/);
    await expect(caption).toBeVisible();

    const unitRects = await caption.evaluate((el) => {
      const textNode = Array.from(el.childNodes).find((node) => node.nodeType === Node.TEXT_NODE);
      if (!textNode || !textNode.textContent) throw new Error('Expected text node in popover caption');
      const str = textNode.textContent;
      const numStart = str.indexOf('5.40');
      const unitStart = str.indexOf('\u00a0s', numStart);
      if (numStart < 0 || unitStart < 0) throw new Error(`Unexpected caption text: ${str}`);

      const numRange = document.createRange();
      numRange.setStart(textNode, numStart);
      numRange.setEnd(textNode, numStart + 4);

      const unitRange = document.createRange();
      unitRange.setStart(textNode, unitStart + 1);
      unitRange.setEnd(textNode, unitStart + 2);

      return {
        numTop: numRange.getBoundingClientRect().top,
        unitTop: unitRange.getBoundingClientRect().top,
      };
    });
    expect(Math.abs(unitRects.numTop - unitRects.unitTop)).toBeLessThanOrEqual(1);
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await popover.screenshot({ path: path.join(shotsDir, `popover-slow5-${width}.png`) });
    }
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
  }
});

test('Overview merges co-opened screens in one late-frame finding without overflowing at desktop and narrow viewports', async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== 'mouse-light' && info.project.name !== 'mouse-dark',
    'Verifies light/dark contrast and responsive layout on merged late-frame cluster finding',
  );
  const cspViolations = await attachCspTracker(page);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  for (const viewport of [
    { width: 1280, height: 860 },
    { width: 390, height: 844 },
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto(`${mainServer!.baseUrl}/reports?menu=overview&session=ses_merged_cluster`);
    await page.evaluate(() => document.fonts.ready);

    const suspectedGroup = page.locator('[aria-labelledby="findings-suspected-heading"]');
    await expect(suspectedGroup).toBeVisible();
    await expect(suspectedGroup.getByRole('listitem')).toHaveCount(1);
    await expect(suspectedGroup).toContainText('Inventory, Receipt, and Search');
    await expect(suspectedGroup).toContainText('To confirm:');
    await expect(suspectedGroup.getByRole('button', { name: 'See steps' })).toHaveCount(0);
    await expect(suspectedGroup.getByRole('link', { name: 'Open Inventory' })).toBeVisible();
    await expect(suspectedGroup.getByRole('link', { name: 'Open Receipt' })).toBeVisible();
    await expect(suspectedGroup.getByRole('link', { name: 'Open Search' })).toBeVisible();

    await assertNoHorizontalOverflow(page);
  }

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
});
