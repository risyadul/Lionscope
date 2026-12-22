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

export const EDGE_SESSION_ID = 'ses_harbor_edge_cases';
export const EDGE_PRODUCT_KEY = `activity:${SCREENS_PKG}.ProductActivity:Product`;
export const EDGE_CHECKOUT_KEY = `activity:${SCREENS_PKG}.CheckoutActivity:Checkout`;
export const EDGE_SEARCH_KEY = `activity:${SCREENS_PKG}.SearchActivity:Search`;
export const EDGE_INBOX_KEY = `activity:${SCREENS_PKG}.InboxActivity:Inbox`;
export const EDGE_SETTINGS_KEY = `activity:${SCREENS_PKG}.SettingsActivity:Settings`;
export const EDGE_CART_KEY = `activity:${SCREENS_PKG}.CartActivity:Cart`;

/**
 * Edge-case Screens fixture session covering R12/R14 states:
 * Sometimes slow, concurrent waiting overlap, mixed overlap + unexplained,
 * partial untimed visits, timed visits with no waiting steps, and estimated parallel work.
 */
export function buildScreensEdgeCasesSession(): RecordedSessionV1 {
  return {
    header: makeScreensHeader({
      id: EDGE_SESSION_ID,
      title: 'Harbor edge cases',
    }),
    visits: [
      // Search: mixed overlap (350 ms) + unexplained (1,000 ms) + mean 1,450 ms
      visit(101, EDGE_SEARCH_KEY, 'Search', 10_000, 900, {
        breakdown: { api: { waitingMs: 1_600, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(102, EDGE_SEARCH_KEY, 'Search', 20_000, 2_000, { breakdown: {} }),

      // Inbox: 2 timed visits + 1 untimed visit -> "average of 2 timed visits"
      visit(103, EDGE_INBOX_KEY, 'Inbox', 30_000, 1_200, {
        breakdown: { inflate: { waitingMs: 400, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(104, EDGE_INBOX_KEY, 'Inbox', 40_000, 1_400, {
        breakdown: { inflate: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(105, EDGE_INBOX_KEY, 'Inbox', 50_000, null),

      // Cart: estimated time to ready + parallel-only image work -> ~ on parallel claim and row
      visit(106, EDGE_CART_KEY, 'Cart', 60_000, 1_100, {
        timeToReadyConfidence: 'approximate',
        breakdown: { image: { waitingMs: 0, parallelMs: 420, confidence: 'measured' } },
      }),

      // Settings: timed visits with zero waiting-path steps -> 100% No step recorded
      visit(107, EDGE_SETTINGS_KEY, 'Settings', 70_000, 800, { breakdown: {} }),
      visit(108, EDGE_SETTINGS_KEY, 'Settings', 80_000, 1_000, { breakdown: {} }),

      // Product: median < 1.0 s with one visit > 1.5 s -> Sometimes slow
      visit(109, EDGE_PRODUCT_KEY, 'Product', 90_000, 620, {
        breakdown: { inflate: { waitingMs: 220, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(110, EDGE_PRODUCT_KEY, 'Product', 100_000, 740, {
        breakdown: { inflate: { waitingMs: 240, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(111, EDGE_PRODUCT_KEY, 'Product', 110_000, 810, {
        breakdown: { inflate: { waitingMs: 260, parallelMs: 0, confidence: 'measured' } },
      }),
      visit(112, EDGE_PRODUCT_KEY, 'Product', 120_000, 1_920, {
        breakdown: { api: { waitingMs: 1_200, parallelMs: 0, confidence: 'measured' } },
      }),

      // Checkout: overlapping waiting steps (400 + 400 = 800 ms across 500 ms ready -> 300 ms overlap)
      visit(113, EDGE_CHECKOUT_KEY, 'Checkout', 130_000, 500, {
        breakdown: {
          api: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
        },
      }),
    ],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

export const STRESS_SESSION_ID = 'ses_harbor_stress_60';
export const STRESS_LONG_LABEL = 'ShipmentTrackingDetailBottomSheet';
export const STRESS_LONG_LABEL_KEY = `activity:${SCREENS_PKG}.${STRESS_LONG_LABEL}Activity:${STRESS_LONG_LABEL}`;
export const STRESS_ULTRA_LONG_LABEL = `EnterpriseFulfillment${'Segment'.repeat(29)}X`;
export const STRESS_ULTRA_LONG_KEY = `activity:${SCREENS_PKG}.UltraLongLabelActivity:UltraLongLabel`;
export const STRESS_MEDIUM_LABEL = 'PaymentMethodSelection';
export const STRESS_MEDIUM_LABEL_KEY = `activity:${SCREENS_PKG}.${STRESS_MEDIUM_LABEL}Activity:${STRESS_MEDIUM_LABEL}`;
export const STRESS_UNTIMED_KEY = `activity:${SCREENS_PKG}.UnreportedHelpCenterActivity:UnreportedHelpCenter`;
export const STRESS_FORTY_VISITS_KEY = `activity:${SCREENS_PKG}.HighTrafficFeedActivity:HighTrafficFeed`;

/**
 * 60-screen stress session with a 33-character unbroken slowest screen label, a 225-character unbroken
 * label, a 22-character label, an untimed NoValue screen, and a 40-visit screen capped to 12 strip glyphs.
 */
export function buildScreensStressSession(): RecordedSessionV1 {
  const visits: RecordedVisitRecord[] = [];
  let nextId = 1_000;
  let enterMs = 5_000;

  // 1. 33-char unbroken slowest screen (selected by default)
  visits.push(
    visit(nextId++, STRESS_LONG_LABEL_KEY, STRESS_LONG_LABEL, enterMs, 2_400, {
      breakdown: { api: { waitingMs: 1_500, parallelMs: 0, confidence: 'measured' } },
    }),
  );
  enterMs += 5_000;

  // 2. 22-char unbroken label
  visits.push(
    visit(nextId++, STRESS_MEDIUM_LABEL_KEY, STRESS_MEDIUM_LABEL, enterMs, 1_200, {
      breakdown: { db: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
    }),
  );
  enterMs += 5_000;

  // 3. Untimed screen producing NoValue `.sr-only` spans
  visits.push(visit(nextId++, STRESS_UNTIMED_KEY, 'UnreportedHelpCenter', enterMs, null));
  enterMs += 5_000;

  // 4. 40-visit screen (39 OK + 1 slow outlier -> Sometimes slow, capped at 12 strip points)
  for (let i = 0; i < 40; i++) {
    visits.push(
      visit(nextId++, STRESS_FORTY_VISITS_KEY, 'HighTrafficFeed', enterMs, i === 39 ? 1_900 : 600, {
        breakdown: { inflate: { waitingMs: 180, parallelMs: 0, confidence: 'measured' } },
      }),
    );
    enterMs += 2_000;
  }

  // 5. 225-char unbroken label (verifies heading and table containment even at 1440 px)
  visits.push(
    visit(nextId++, STRESS_ULTRA_LONG_KEY, STRESS_ULTRA_LONG_LABEL, enterMs, 1_100, {
      breakdown: { db: { waitingMs: 400, parallelMs: 0, confidence: 'measured' } },
    }),
  );
  enterMs += 5_000;

  // 55 more screens -> 60 screens total
  for (let i = 6; i <= 60; i++) {
    const num = String(i).padStart(2, '0');
    const name = `Screen${num}`;
    const readyMs = 300 + (i % 10) * 70;
    visits.push(
      visit(nextId++, `activity:${SCREENS_PKG}.${name}Activity:${name}`, name, enterMs, readyMs, {
        breakdown: { inflate: { waitingMs: 120, parallelMs: 0, confidence: 'measured' } },
      }),
    );
    enterMs += 2_000;
  }

  return {
    header: makeScreensHeader({
      id: STRESS_SESSION_ID,
      title: '60-screen stress run',
    }),
    visits,
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}
