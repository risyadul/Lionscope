/**
 * Synthetic Reports Show details fixtures owned by R15 (unit tests and CSP spec).
 * Kept separate from `reportsScreensFixtures.ts` so R14 and R15 never contend on fixture files.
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

export const DETAILS_PKG = 'com.example.details';
export const ORDERS_KEY = `activity:${DETAILS_PKG}.OrdersActivity:Orders`;
export const ORDERS_MEDIAN_VISIT = 3;
export const ORDERS_SLOWEST_VISIT = 5;
export const NETWORK_THREAD = 41;

export function makeDetailsHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_details_01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_735_000_000,
    endedAt: 1_765_735_600_000,
    status: 'complete',
    title: 'Orders trace check',
    kept: false,
    app: {
      packageName: DETAILS_PKG,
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
  enterMs: number,
  timeToReadyMs: number,
  apiMs: number,
  inflateMs: number,
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  const durationMs = timeToReadyMs + 400;
  return {
    type: 'visit',
    visitId,
    screenKey: ORDERS_KEY,
    label: 'Orders',
    enterMs,
    exitMs: enterMs + durationMs,
    timeToReadyMs,
    timeToReadyConfidence: 'measured',
    durationMs,
    ongoing: false,
    frames: { total: 80, late: 3, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {
      api: { waitingMs: apiMs, parallelMs: 0, confidence: 'measured' },
      inflate: { waitingMs: inflateMs, parallelMs: 0, confidence: 'measured' },
      db: { waitingMs: 0, parallelMs: 480, confidence: 'approximate' },
    },
    ...overrides,
  };
}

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

/** Synthetic session with multi-visit flame details and async note coverage for Show details tests. */
export function buildDetailsSession(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionV1 {
  return {
    header: makeDetailsHeader(overrides),
    visits: [
      visit(1, 20_000, 2_180, 1_240, 380),
      visit(ORDERS_MEDIAN_VISIT, 120_000, 2_260, 1_300, 400, {
        stalls: { count: 1, blockedMs: 320 },
        frames: { total: 96, late: 11, frozen: 1 },
      }),
      visit(ORDERS_SLOWEST_VISIT, 240_000, 2_610, 1_520, 420),
    ],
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
