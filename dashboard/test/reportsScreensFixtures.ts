/**
 * Synthetic Reports Screens fixtures shared by unit tests and the Playwright real-API spec.
 * All package names, screens and spans are made up.
 */
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';

export const SCREENS_PKG = 'com.example.harbor';
export const ORDERS_KEY = `activity:${SCREENS_PKG}.OrdersActivity:Orders`;
export const CATALOG_KEY = `activity:${SCREENS_PKG}.CatalogActivity:Catalog`;
export const PROFILE_KEY = `fragment:${SCREENS_PKG}.ProfileFragment:Profile`;
export const HELP_KEY = `activity:${SCREENS_PKG}.HelpActivity:Help`;
export const ORDERS_MEDIAN_VISIT = 3;
export const ORDERS_SLOWEST_VISIT = 5;
export const NETWORK_THREAD = 41;

export function makeScreensHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_harbor_screens',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_730_000_000,
    endedAt: 1_765_730_600_000,
    status: 'complete',
    title: 'Harbor dock walk',
    kept: false,
    app: {
      packageName: SCREENS_PKG,
      versionName: '5.4.0',
      versionCode: 540,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: { type: 'wifi', mocksActive: false },
    privacy: { storageRead: true, networkBodies: true },
    ...overrides,
  };
}

function visit(
  visitId: number,
  screenKey: string,
  label: string,
  enterMs: number,
  timeToReadyMs: number | null,
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  const durationMs = (timeToReadyMs ?? 700) + 400;
  return {
    type: 'visit',
    visitId,
    screenKey,
    label,
    enterMs,
    exitMs: enterMs + durationMs,
    timeToReadyMs,
    timeToReadyConfidence: timeToReadyMs === null ? undefined : 'measured',
    durationMs,
    ongoing: false,
    frames: { total: 80, late: 3, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {},
    ...overrides,
  };
}

function ordersBreakdown(apiMs: number, inflateMs: number): RecordedVisitRecord['breakdown'] {
  return {
    api: { waitingMs: apiMs, parallelMs: 0, confidence: 'measured' },
    inflate: { waitingMs: inflateMs, parallelMs: 0, confidence: 'measured' },
    db: { waitingMs: 0, parallelMs: 480, confidence: 'approximate' },
  };
}

export function buildScreensVisits(): RecordedVisitRecord[] {
  return [
    visit(1, ORDERS_KEY, 'Orders', 20_000, 2_180, { breakdown: ordersBreakdown(1_240, 380) }),
    visit(2, CATALOG_KEY, 'Catalog', 60_000, 1_210, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 520, parallelMs: 0, confidence: 'approximate' } },
    }),
    visit(ORDERS_MEDIAN_VISIT, ORDERS_KEY, 'Orders', 120_000, 2_260, {
      stalls: { count: 1, blockedMs: 320 },
      frames: { total: 96, late: 11, frozen: 1 },
      breakdown: ordersBreakdown(1_300, 400),
    }),
    visit(4, CATALOG_KEY, 'Catalog', 180_000, 1_330, {
      timeToReadyConfidence: 'approximate',
      breakdown: { db: { waitingMs: 610, parallelMs: 0, confidence: 'approximate' } },
    }),
    visit(ORDERS_SLOWEST_VISIT, ORDERS_KEY, 'Orders', 240_000, 2_610, {
      breakdown: ordersBreakdown(1_520, 420),
    }),
    visit(6, PROFILE_KEY, 'Profile', 300_000, 640, {
      breakdown: { inflate: { waitingMs: 210, parallelMs: 0, confidence: 'measured' } },
    }),
    visit(7, HELP_KEY, 'Help', 360_000, null),
    visit(8, HELP_KEY, 'Help', 420_000, null),
  ];
}

/** Spans for one Orders visit: a main-thread lifecycle tree, a network request and parallel work. */
function ordersSpans(apiMs: number): RecordedCompactSpan[] {
  return [
    {
      id: 1,
      parent: null,
      kind: 'lifecycle',
      nameIdx: 0,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 0,
      durationMs: 180,
      selfMs: 60,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 2,
      parent: 1,
      kind: 'inflate',
      nameIdx: 1,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 20,
      durationMs: 90,
      selfMs: 90,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 3,
      parent: null,
      kind: 'api',
      nameIdx: 2,
      libIdx: 1,
      thread: NETWORK_THREAD,
      startOffsetMs: 180,
      durationMs: apiMs,
      selfMs: apiMs,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 4,
      parent: null,
      kind: 'db',
      nameIdx: 3,
      libIdx: 2,
      thread: 'main',
      startOffsetMs: 400,
      durationMs: 480,
      selfMs: 480,
      attribution: 'during_visit',
      confidence: 'approximate',
    },
    {
      id: 5,
      parent: null,
      kind: 'image',
      nameIdx: 4,
      libIdx: 3,
      thread: 'main',
      startOffsetMs: 900,
      durationMs: 200,
      selfMs: 200,
      attribution: 'causal',
      confidence: 'measured',
      async: true,
    },
  ];
}

function ordersDetail(visitId: number, slot: 'median' | 'slowest', apiMs: number): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId,
    screenKey: ORDERS_KEY,
    slot,
    labels: [
      'OrdersActivity.onCreate',
      'inflate activity_orders',
      'GET /v1/orders',
      'OrderDao.recent()',
      'load avatar',
    ],
    libraries: ['app', 'okhttp3', 'androidx.room', 'coil'],
    spans: ordersSpans(apiMs),
    spansTruncated: false,
    methodStats: null,
  };
}

/** Full Screens fixture session: four screens, details for Orders only, a screen without ready times. */
export function buildScreensSession(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionV1 {
  return {
    header: makeScreensHeader(overrides),
    visits: buildScreensVisits(),
    startups: [],
    buckets: [],
    details: [
      ordersDetail(ORDERS_MEDIAN_VISIT, 'median', 1_300),
      ordersDetail(ORDERS_SLOWEST_VISIT, 'slowest', 1_520),
    ],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}
