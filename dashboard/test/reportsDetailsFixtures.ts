/**
 * Synthetic Reports Show details fixtures owned by R15 (unit tests, browser tests, and CSP spec).
 * Kept separate from `reportsScreensFixtures.ts` so R14 and R15 never contend on fixture files.
 */
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  MAX_DETAIL_SPANS_PER_VISIT,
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
export const DB_THREAD = 47;

export const MAX_SPANS_SESSION_ID = 'ses_details_1500';
export const MAX_SPANS_VISIT_ID = 101;
export const MAX_SPANS_SCREEN_KEY = `activity:${DETAILS_PKG}.CatalogActivity:Catalog`;

export const DEEP_NESTING_SESSION_ID = 'ses_details_deep40';
export const DEEP_NESTING_VISIT_ID = 201;
export const DEEP_NESTING_SCREEN_KEY = `activity:${DETAILS_PKG}.CheckoutActivity:Checkout`;

export const STOPPED_VISIT_SESSION_ID = 'ses_details_stopped';
export const STOPPED_VISIT_SCREEN_KEY = `activity:${DETAILS_PKG}.PaymentActivity:Payment`;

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

function ordersSpans(apiMs: number, readyMs: number): RecordedCompactSpan[] {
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
      selfMs: 66,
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
    // Four short sibling calls under OrdersActivity.onCreate (< 1% of readyMs) to exercise grouping and Time per function.
    {
      id: 10,
      parent: 1,
      kind: 'method',
      nameIdx: 5,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 120,
      durationMs: 6,
      selfMs: 6,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 11,
      parent: 1,
      kind: 'method',
      nameIdx: 5,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 130,
      durationMs: 5,
      selfMs: 5,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 12,
      parent: 1,
      kind: 'method',
      nameIdx: 5,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 140,
      durationMs: 7,
      selfMs: 7,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 13,
      parent: 1,
      kind: 'method',
      nameIdx: 5,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 150,
      durationMs: 6,
      selfMs: 6,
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
      thread: DB_THREAD,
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
    {
      id: 6,
      parent: null,
      kind: 'method',
      nameIdx: 6,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: readyMs + 40,
      durationMs: 85,
      selfMs: 85,
      attribution: 'causal',
      confidence: 'measured',
    },
  ];
}

function ordersDetail(
  visitId: number,
  slot: 'median' | 'slowest',
  apiMs: number,
  readyMs: number,
): RecordedDetailRecord {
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
      'ItemAdapter.bind',
      'OrdersTracker.screenReady',
      'CountryJsonAdapter.fromJson',
    ],
    libraries: ['app', 'okhttp3', 'androidx.room', 'coil'],
    spans: ordersSpans(apiMs, readyMs),
    spansTruncated: false,
    methodStats: {
      truncated: false,
      calls: 104,
      rows: [
        { libIdx: 0, methodIdx: 0, count: 1, totalMs: 180, maxMs: 180 },
        { libIdx: 0, methodIdx: 7, count: 90, totalMs: 126, maxMs: 1.6 },
        { libIdx: 0, methodIdx: 6, count: 1, totalMs: 85, maxMs: 85 },
        { libIdx: 0, methodIdx: 5, count: 12, totalMs: 42, maxMs: 7 },
      ],
    },
  };
}

/** Synthetic session with multi-visit nested/multi-thread details for Show details tests. */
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
      ordersDetail(ORDERS_MEDIAN_VISIT, 'median', 1_300, 2_260),
      ordersDetail(ORDERS_SLOWEST_VISIT, 'slowest', 1_520, 2_610),
    ],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

/**
 * Synthetic session hitting the protocol `MAX_DETAIL_SPANS_PER_VISIT` (1,500) span limit on one visit,
 * with nested branches, short sibling groups, multiple threads, and repeated adapter calls.
 */
export function buildMaxSpansDetailsSession(): RecordedSessionV1 {
  const readyMs = 2_400;
  const labels = [
    'CatalogActivity.onCreate',
    'inflate activity_catalog',
    'JsonAdapter.fromJson',
    'CollectionJsonAdapter.fromJson',
    'CountryJsonAdapter.fromJson',
    'POST /v1/catalog/search',
    'CatalogDao.load()',
    'CatalogRow.bind',
    'CatalogTracker.screenReady',
  ];
  const libraries = ['app', 'androidx.appcompat', 'okhttp3', 'androidx.room'];
  const spans: RecordedCompactSpan[] = [];

  // 1. Root lifecycle + inflate + POST API (3 spans)
  spans.push(
    {
      id: 1,
      parent: null,
      kind: 'lifecycle',
      nameIdx: 0,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 0,
      durationMs: 420,
      selfMs: 40,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 2,
      parent: 1,
      kind: 'inflate',
      nameIdx: 1,
      libIdx: 1,
      thread: 'main',
      startOffsetMs: 20,
      durationMs: 360,
      selfMs: 360,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 3,
      parent: null,
      kind: 'api',
      nameIdx: 5,
      libIdx: 2,
      thread: NETWORK_THREAD,
      startOffsetMs: 420,
      durationMs: 1_120,
      selfMs: 1_120,
      attribution: 'causal',
      confidence: 'measured',
    },
  );

  // 2. JsonAdapter -> CollectionJsonAdapter -> 90 CountryJsonAdapter calls (92 spans, ids 4..95)
  spans.push(
    {
      id: 4,
      parent: null,
      kind: 'method',
      nameIdx: 2,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 1_540,
      durationMs: 220,
      selfMs: 10,
      attribution: 'causal',
      confidence: 'measured',
    },
    {
      id: 5,
      parent: 4,
      kind: 'method',
      nameIdx: 3,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 1_545,
      durationMs: 210,
      selfMs: 30,
      attribution: 'causal',
      confidence: 'measured',
    },
  );
  for (let i = 0; i < 90; i += 1) {
    spans.push({
      id: 6 + i,
      parent: 5,
      kind: 'method',
      nameIdx: 4,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: 1_550 + i * 2,
      durationMs: 1.5,
      selfMs: 1.5,
      attribution: 'causal',
      confidence: 'measured',
    });
  }

  // 3. Background DB root (1 span, id 96)
  spans.push({
    id: 96,
    parent: null,
    kind: 'db',
    nameIdx: 6,
    libIdx: 3,
    thread: DB_THREAD,
    startOffsetMs: 200,
    durationMs: 310,
    selfMs: 310,
    attribution: 'during_visit',
    confidence: 'approximate',
  });

  // 4. Fill remaining spans up to 1,499 with nested batches of CatalogRow.bind (ids 97..1499),
  // leaving id 1500 as the final post-ready span.
  let nextId = 97;
  let batchOffset = 1_770;
  while (nextId < MAX_DETAIL_SPANS_PER_VISIT) {
    const parentId = nextId++;
    const remaining = MAX_DETAIL_SPANS_PER_VISIT - nextId;
    const childCount = Math.min(24, remaining);
    const parentDuration = Math.max(10, childCount * 1.4 + 2);
    spans.push({
      id: parentId,
      parent: null,
      kind: 'method',
      nameIdx: 7,
      libIdx: 0,
      thread: 'main',
      startOffsetMs: batchOffset,
      durationMs: parentDuration,
      selfMs: 2,
      attribution: 'causal',
      confidence: 'measured',
    });
    for (let c = 0; c < childCount; c += 1) {
      spans.push({
        id: nextId++,
        parent: parentId,
        kind: 'method',
        nameIdx: 7,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: batchOffset + 1 + c * 1.4,
        durationMs: 1.2,
        selfMs: 1.2,
        attribution: 'causal',
        confidence: 'measured',
      });
    }
    batchOffset += 10;
  }

  // 5. Final span #1500 after ready
  spans.push({
    id: MAX_DETAIL_SPANS_PER_VISIT,
    parent: null,
    kind: 'method',
    nameIdx: 8,
    libIdx: 0,
    thread: 'main',
    startOffsetMs: readyMs + 30,
    durationMs: 45,
    selfMs: 45,
    attribution: 'causal',
    confidence: 'measured',
  });

  return {
    header: makeDetailsHeader({
      id: MAX_SPANS_SESSION_ID,
      title: '1,500-step stress check',
    }),
    visits: [
      {
        type: 'visit',
        visitId: MAX_SPANS_VISIT_ID,
        screenKey: MAX_SPANS_SCREEN_KEY,
        label: 'Catalog',
        enterMs: 10_000,
        exitMs: 12_900,
        timeToReadyMs: readyMs,
        timeToReadyConfidence: 'measured',
        durationMs: 2_900,
        ongoing: false,
        frames: { total: 140, late: 18, frozen: 1 },
        stalls: { count: 2, blockedMs: 410 },
        breakdown: {
          api: { waitingMs: 1_120, parallelMs: 0, confidence: 'measured' },
          inflate: { waitingMs: 360, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 0, parallelMs: 310, confidence: 'approximate' },
        },
      },
    ],
    startups: [],
    buckets: [],
    details: [
      {
        type: 'detail',
        visitId: MAX_SPANS_VISIT_ID,
        screenKey: MAX_SPANS_SCREEN_KEY,
        slot: 'slowest',
        labels,
        libraries,
        spans,
        spansTruncated: false,
        methodStats: null,
      },
    ],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

/** Synthetic session with a 40-level nested call chain plus short sibling branches. */
export function buildDeepNestingDetailsSession(depth = 40): RecordedSessionV1 {
  const readyMs = 1_800;
  const labels = Array.from({ length: depth }, (_, i) => `DepthLayer${i + 1}.render`);
  const spans: RecordedCompactSpan[] = [];
  for (let level = 1; level <= depth; level += 1) {
    const startOffsetMs = (level - 1) * 10;
    const durationMs = Math.max(120, (depth - level + 1) * 35);
    spans.push({
      id: level,
      parent: level === 1 ? null : level - 1,
      kind: 'method',
      nameIdx: level - 1,
      libIdx: 0,
      thread: 'main',
      startOffsetMs,
      durationMs,
      selfMs: level === depth ? durationMs : 10,
      attribution: 'causal',
      confidence: 'measured',
    });
  }

  return {
    header: makeDetailsHeader({
      id: DEEP_NESTING_SESSION_ID,
      title: 'Deep nesting check',
    }),
    visits: [
      {
        type: 'visit',
        visitId: DEEP_NESTING_VISIT_ID,
        screenKey: DEEP_NESTING_SCREEN_KEY,
        label: 'Checkout',
        enterMs: 15_000,
        exitMs: 17_100,
        timeToReadyMs: readyMs,
        timeToReadyConfidence: 'measured',
        durationMs: 2_100,
        ongoing: false,
        frames: { total: 100, late: 8, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {
          main_thread: { waitingMs: 1_400, parallelMs: 0, confidence: 'approximate' },
        },
      },
    ],
    startups: [],
    buckets: [],
    details: [
      {
        type: 'detail',
        visitId: DEEP_NESTING_VISIT_ID,
        screenKey: DEEP_NESTING_SCREEN_KEY,
        slot: 'slowest',
        labels,
        libraries: ['app'],
        spans,
        spansTruncated: false,
        methodStats: null,
      },
    ],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

/** Synthetic session whose slowest visit ended when the app stopped without sending step timings. */
export function buildStoppedVisitDetailsSession(): RecordedSessionV1 {
  const base = buildDetailsSession();
  const baseDetail = base.details.find((d) => d.slot === 'slowest')!;
  return {
    header: makeDetailsHeader({
      id: STOPPED_VISIT_SESSION_ID,
      title: 'Force-stopped checkout session',
    }),
    visits: [
      visit(1, 2_000, 1_120, 460, 190, {
        screenKey: ORDERS_KEY,
        label: 'Orders',
        durationMs: 1_520,
      }),
      visit(2, 12_000, 30_000, 0, 0, {
        screenKey: ORDERS_KEY,
        label: 'Orders',
        timeToReadyConfidence: 'approximate',
        durationMs: 30_000,
        frames: { total: 420, late: 4, frozen: 0 },
        breakdown: {
          main_thread: { waitingMs: 1_200, parallelMs: 0, confidence: 'approximate' },
        },
      }),
      visit(3, 50_000, 18_400, 0, 0, {
        screenKey: STOPPED_VISIT_SCREEN_KEY,
        label: 'Payment',
        timeToReadyConfidence: 'approximate',
        durationMs: 18_400,
        frames: { total: 180, late: 2, frozen: 0 },
        breakdown: {},
      }),
    ],
    startups: [],
    buckets: [
      {
        type: 'bucket',
        atMs: 0,
        frames: { total: 600, late: 6, frozen: 0 },
        cpuPercent: { mean: 16, max: 38 },
        memoryPssKbMax: 164_000,
        stallCount: 0,
        screen: ORDERS_KEY,
      },
    ],
    details: [
      {
        ...baseDetail,
        visitId: 1,
        slot: 'median',
      },
      {
        type: 'detail',
        visitId: 2,
        screenKey: ORDERS_KEY,
        slot: 'slowest',
        labels: [],
        libraries: [],
        spans: [],
        spansTruncated: false,
        methodStats: null,
        ...({ noStepsReason: 'app_stopped' } as Partial<RecordedDetailRecord>),
      },
      {
        type: 'detail',
        visitId: 3,
        screenKey: STOPPED_VISIT_SCREEN_KEY,
        slot: 'slowest',
        labels: [],
        libraries: [],
        spans: [],
        spansTruncated: false,
        methodStats: null,
        ...({ noStepsReason: 'app_stopped' } as Partial<RecordedDetailRecord>),
      },
    ],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}
