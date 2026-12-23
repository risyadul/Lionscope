import { useEffect, useState } from 'react';
import { DEVICE_PROTOCOL_V16, PROTOCOL_VERSION, type ServerMessage } from '@lionscope/protocol/wire';
import { App } from '../../src/App.tsx';
import { ServicesContext, type DashboardServices } from '../../src/app/services.ts';
import { createSignal } from '../../src/lib/signal.ts';
import { createStore } from '../../src/lib/store.ts';
import type {
  ScreenVisitSummaryResponse,
  ScreenVisitTimelineResponse,
  ScreenVisitsResponse,
  TimelineSpanItem,
  VisitTimelinePerfetto,
} from '../../src/lib/screenVisits.ts';

const NOW = Date.now();

const SAMPLE_REQUESTS = [
  {
    id: 41,
    startedAt: '2026-12-05T07:22:08.424Z',
    method: 'GET',
    url: 'https://api.shop.example/v2/bootstrap/config',
    host: 'api.shop.example',
    path: '/v2/bootstrap/config',
    state: 'complete' as const,
    status: 200,
    headersMs: 32,
    durationMs: 68,
    requestSize: 210,
    responseSize: 1840,
    responseType: 'application/json',
    mockId: null,
    error: null,
    screen: 'home_tab',
    lib: 'app',
    startup: true as const,
  },
  {
    id: 42,
    startedAt: '2026-12-05T07:22:08.597Z',
    method: 'GET',
    url: 'https://api.shop.example/v2/catalog/featured?limit=20',
    host: 'api.shop.example',
    path: '/v2/catalog/featured?limit=20',
    state: 'complete' as const,
    status: 200,
    headersMs: 62,
    durationMs: 148,
    requestSize: 342,
    responseSize: 18420,
    responseType: 'application/json',
    mockId: null,
    error: null,
    screen: 'home_tab',
    lib: 'com.squareup.okhttp3:okhttp',
  },
  {
    id: 43,
    startedAt: '2026-12-05T07:22:09.052Z',
    method: 'POST',
    url: 'https://ingest.telemetry.example/v1/events/batch',
    host: 'ingest.telemetry.example',
    path: '/v1/events/batch',
    state: 'complete' as const,
    status: 503,
    headersMs: 190,
    durationMs: 288,
    requestSize: 4210,
    responseSize: 192,
    responseType: 'application/json',
    mockId: null,
    error: null,
    screen: 'home_tab',
    lib: 'io.example.telemetry:sdk',
  },
];

const VISITS_POPULATED: ScreenVisitsResponse = {
  total: 3,
  returned: 3,
  limit: 50,
  hasMore: false,
  nextCursor: null,
  visits: [
    {
      id: 14,
      sdkVisitId: 4,
      screen: {
        name: 'home_tab',
        className: 'io.github.risyadul.lionscope.sample.HomeFragment',
        kind: 'fragment',
      },
      enterTs: NOW - 3800,
      exitTs: NOW - 1960,
      enteredAt: '2026-12-05T07:22:08.412Z',
      exitedAt: '2026-12-05T07:22:10.252Z',
      enterMonoNs: '1000000000',
      exitMonoNs: '2840000000',
      durationMs: 1840,
      ongoing: false,
      approximate: false,
      legacySdk: false,
      headline:
        'Ready 612 ms (measured) · 284 ms main-thread blocked · 3 HTTP (2 3P) · 3 DB (1 on main) · 3 inflates',
      timeToReadyMs: 612,
      timeToReadyConfidence: 'measured',
      blockedMs: 284,
      jankPercent: 4.2,
      requestCount: 3,
      dbQueryCount: 3,
      spanCount: 142,
    },
    {
      id: 13,
      sdkVisitId: 3,
      screen: {
        name: 'CatalogScreen',
        className: 'io.github.risyadul.lionscope.sample.ComposeShopActivity',
        kind: 'activity',
      },
      enterTs: NOW - 14000,
      exitTs: NOW - 11390,
      enteredAt: '2026-12-05T07:21:58.000Z',
      exitedAt: '2026-12-05T07:22:00.610Z',
      enterMonoNs: '500000000',
      exitMonoNs: '3110000000',
      durationMs: 2610,
      ongoing: false,
      approximate: false,
      legacySdk: false,
      headline: 'Ready 340 ms (measured) · 0 ms blocked · 1 HTTP · 1 DB · 18 Compose spans',
      timeToReadyMs: 340,
      timeToReadyConfidence: 'measured',
      blockedMs: 0,
      jankPercent: 1.4,
      requestCount: 1,
      dbQueryCount: 1,
      spanCount: 64,
    },
    {
      id: 12,
      sdkVisitId: null,
      screen: {
        name: 'legacy_page_1',
        className: 'io.github.risyadul.lionscope.sample.LegacyPagerFragment',
        kind: 'fragment',
      },
      enterTs: NOW - 28000,
      exitTs: NOW - 25900,
      enteredAt: '2026-12-05T07:21:44.000Z',
      exitedAt: '2026-12-05T07:21:46.100Z',
      enterMonoNs: null,
      exitMonoNs: null,
      durationMs: 2100,
      ongoing: false,
      approximate: true,
      legacySdk: true,
      headline: 'Legacy SDK (v15) · 184 ms blocked · no protocol 16 spans',
      timeToReadyMs: null,
      timeToReadyConfidence: 'approximate',
      blockedMs: 184,
      jankPercent: 8.4,
      requestCount: 0,
      dbQueryCount: 0,
      spanCount: 0,
    },
  ],
};

const SUMMARY_14: ScreenVisitSummaryResponse = {
  visit: {
    id: 14,
    sdkVisitId: 4,
    screen: VISITS_POPULATED.visits[0]!.screen,
    screenName: 'home_tab',
    enterTs: NOW - 3800,
    exitTs: NOW - 1960,
    enteredAt: '2026-12-05T07:22:08.412Z',
    exitedAt: '2026-12-05T07:22:10.252Z',
    enterMonoNs: '1000000000',
    exitMonoNs: '2840000000',
    durationMs: 1840,
    ongoing: false,
    legacySdk: false,
    approximate: false,
  },
  headline: VISITS_POPULATED.visits[0]!.headline,
  timeToReady: {
    ms: 612,
    method: 'lionscope_report_fully_drawn',
    confidence: 'measured',
    sources: ['sdk_fully_drawn'],
    headline: 'Ready 612 ms',
    notes: [],
  },
  mainThreadBlocked: {
    blockedMs: 284,
    stallCount: 2,
    worstStallMs: 196,
    debuggerStallCount: 0,
    topCulprit: 'SlowWork.kt:16 (SlowWork.blockMainThread)',
    mainThreadSpanMs: 418,
    longestMainThreadSpan: {
      name: 'SlowWork.blockMainThread',
      kind: 'method',
      lib: 'app',
      thirdParty: false,
      ms: 196,
    },
    threadState: null,
    confidence: 'measured',
    sources: ['sdk_stalls', 'sdk_spans'],
    headline: '284 ms blocked',
    notes: [],
  },
  topLibraries: {
    available: true,
    totalMainThreadSelfMs: 418,
    libraries: [
      {
        lib: 'app',
        thirdParty: false,
        selfMs: 276,
        sharePercent: 66.0,
        inclusiveMs: 310,
        spanCount: 48,
        topSpan: { name: 'SlowWork.blockMainThread', kind: 'method', selfMs: 196, inclusiveMs: 196 },
      },
      {
        lib: 'com.google.android.material:material',
        thirdParty: true,
        selfMs: 64,
        sharePercent: 15.3,
        inclusiveMs: 94,
        spanCount: 19,
        topSpan: { name: 'MaterialCardView.<init>', kind: 'inflate', selfMs: 64, inclusiveMs: 94 },
      },
      {
        lib: 'androidx.compose.ui:ui',
        thirdParty: true,
        selfMs: 46,
        sharePercent: 11.0,
        inclusiveMs: 124,
        spanCount: 31,
        topSpan: {
          name: 'AndroidComposeView.measureAndLayout',
          kind: 'compose',
          selfMs: 46,
          inclusiveMs: 124,
        },
      },
      {
        lib: 'io.reactivex.rxjava2:rxjava',
        thirdParty: true,
        selfMs: 32,
        sharePercent: 7.7,
        inclusiveMs: 88,
        spanCount: 12,
        topSpan: { name: 'ObservableObserveOn.run', kind: 'message', selfMs: 32, inclusiveMs: 88 },
      },
    ],
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline: 'app 66%',
    notes: [],
  },
  network: {
    requestCount: 3,
    completedCount: 3,
    failedCount: 0,
    pendingCount: 0,
    errorStatusCount: 1,
    mockedCount: 0,
    startupCount: 1,
    carriedOverCount: 1,
    totalDurationMs: 504,
    maxDurationMs: 288,
    totalRequestBytes: 4762,
    totalResponseBytes: 20452,
    thirdPartyRequestCount: 2,
    thirdPartyDurationMs: 436,
    byLibrary: [
      {
        lib: 'app',
        thirdParty: false,
        requestCount: 1,
        failedCount: 0,
        errorStatusCount: 0,
        totalDurationMs: 68,
        maxDurationMs: 68,
        totalRequestBytes: 210,
        totalResponseBytes: 1840,
        hosts: ['api.shop.example'],
      },
      {
        lib: 'com.squareup.okhttp3:okhttp',
        thirdParty: true,
        requestCount: 1,
        failedCount: 0,
        errorStatusCount: 0,
        totalDurationMs: 148,
        maxDurationMs: 148,
        totalRequestBytes: 342,
        totalResponseBytes: 18420,
        hosts: ['api.shop.example'],
      },
      {
        lib: 'io.example.telemetry:sdk',
        thirdParty: true,
        requestCount: 1,
        failedCount: 0,
        errorStatusCount: 1,
        totalDurationMs: 288,
        maxDurationMs: 288,
        totalRequestBytes: 4210,
        totalResponseBytes: 192,
        hosts: ['ingest.telemetry.example'],
      },
    ],
    confidence: 'measured',
    sources: ['sdk_http'],
    headline: '3 requests',
    notes: [],
  },
  db: {
    available: true,
    queryCount: 3,
    mainThreadCount: 1,
    mainThreadMs: 24,
    backgroundCount: 2,
    backgroundMs: 60,
    duringVisitBackgroundCount: 0,
    totalMs: 84,
    maxMs: 42,
    slowestQuery: {
      name: 'SELECT * FROM products WHERE featured = 1',
      ms: 42,
      thread: 4844,
      lib: 'androidx.room:room-runtime',
      thirdParty: true,
    },
    byLibrary: [],
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline: '3 queries',
    notes: [],
  },
  inflation: {
    count: 3,
    totalMs: 74.5,
    maxMs: 46.2,
    slowestLayout: 'fragment_home.xml',
    byLibrary: [],
    confidence: 'measured',
    sources: ['sdk_inflates'],
    headline: '3 inflates',
    notes: [],
  },
  jank: {
    totalFrames: 118,
    jankFrames: 5,
    slowFrames: 9,
    jankPercent: 4.2,
    appJankFrames: null,
    surfaceFlingerJankFrames: null,
    otherJankFrames: null,
    appJankPercent: null,
    surfaceFlingerDominates: false,
    slowCpuFrames: null,
    vsyncPeriodMs: 16.67,
    dominantStage: { stage: 'layout', ms: 4.8 },
    slowFramePhases: [],
    confidence: 'measured',
    sources: ['sdk_breakdown'],
    headline: '4.2% jank',
    notes: [],
  },
  gc: {
    available: false,
    count: 0,
    totalMs: 0,
    maxMs: null,
    pauseMs: null,
    freedBytes: null,
    confidence: 'approximate',
    sources: [],
    headline: 'No GC data',
    notes: [],
  },
  asyncWork: {
    spanCount: 8,
    imageCount: 8,
    wallMs: 1140,
    totalDurationMs: 8000,
    maxDurationMs: 1000,
    duringVisitCount: 0,
    slowestSpan: {
      name: 'glide:hero_tile_0.webp (320x240, REMOTE)',
      kind: 'image',
      lib: 'com.github.bumptech.glide:glide',
      thirdParty: true,
      ms: 1000,
    },
    byLibrary: [
      {
        lib: 'com.github.bumptech.glide:glide',
        thirdParty: true,
        spanCount: 8,
        imageCount: 8,
        wallMs: 1140,
        totalDurationMs: 8000,
        maxDurationMs: 1000,
        topSpan: { name: 'glide:hero_tile_0.webp (320x240, REMOTE)', kind: 'image', ms: 1000 },
      },
    ],
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline:
      '8 async image spans during this visit (1.14 s wall, 1.00 s slowest; com.github.bumptech.glide:glide)',
    notes: [
      'Async spans (such as image loads) measure wall-clock time from the initiating thread, not synchronous blocking; they are excluded from main-thread self time and topLibraries, and wallMs merges concurrent overlap.',
    ],
  },
  backgroundWork: {
    spanCount: 1,
    totalSpanMs: 40,
    byLibrary: [{ lib: 'androidx.work:work-runtime', thirdParty: true, spanCount: 1, totalSpanMs: 40 }],
    confidence: 'approximate',
    sources: ['sdk_spans'],
    headline: '1 background span during this visit',
    notes: [],
  },
  carriedOverSpans: { count: 2, totalMs: 214, spans: [] },
  overhead: { calls: 18420, probeNsPerCall: 206, lowerBoundMs: 3.8 },
  findings: [],
  notes: [
    { code: 'spans_dropped', message: '12 spans dropped by SDK ring buffer; counts are a lower bound.' },
    {
      code: 'spans_carried_over',
      message: '2 spans started in this visit and finished after exit (214 ms).',
    },
  ],
  requestsTotal: 3,
  requestsTruncated: false,
  requests: SAMPLE_REQUESTS,
  methodStats: { truncated: true, calls: 18420, probeNsPerCall: 206, untracked: 47, rows: [] },
  bodiesAvailable: true,
  dbLabelsAvailable: true,
};

const TIMELINE_PAGE_1: TimelineSpanItem[] = [
  {
    seqId: 1,
    id: 101,
    parent: null,
    kind: 'custom',
    name: 'SampleApplication.initCache',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1000000000',
    durNs: '44000000',
    startOffsetMs: 0,
    ts: NOW - 3800,
    startedAt: '2026-12-05T07:22:08.412Z',
    durationMs: 44,
    selfMs: 44,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
    startup: true,
  },
  {
    seqId: 2,
    id: 102,
    parent: null,
    kind: 'lifecycle',
    name: 'HomeFragment.onCreateView',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1052000000',
    durNs: '310000000',
    startOffsetMs: 52,
    ts: NOW - 3748,
    startedAt: '2026-12-05T07:22:08.464Z',
    durationMs: 310,
    selfMs: 68,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 3,
    id: 103,
    parent: 102,
    kind: 'inflate',
    name: 'fragment_home.xml',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1066000000',
    durNs: '148000000',
    startOffsetMs: 66,
    ts: NOW - 3734,
    startedAt: '2026-12-05T07:22:08.478Z',
    durationMs: 148,
    selfMs: 54,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 4,
    id: 104,
    parent: 103,
    kind: 'inflate',
    name: 'MaterialCardView.<init>',
    lib: 'com.google.android.material:material',
    thirdParty: true,
    thread: 'main',
    startNs: '1092000000',
    durNs: '94000000',
    startOffsetMs: 92,
    ts: NOW - 3708,
    startedAt: '2026-12-05T07:22:08.504Z',
    durationMs: 94,
    selfMs: 94,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 5,
    id: 108,
    parent: null,
    kind: 'method',
    name: 'SlowWork.blockMainThread',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1740000000',
    durNs: '284000000',
    startOffsetMs: 740,
    ts: NOW - 3060,
    startedAt: '2026-12-05T07:22:09.152Z',
    durationMs: 284,
    selfMs: 196,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 6,
    id: 202,
    parent: null,
    kind: 'api',
    name: 'GET /v2/catalog/featured?limit=20',
    lib: 'com.squareup.okhttp3:okhttp',
    thirdParty: true,
    thread: 4839,
    startNs: '1185000000',
    durNs: '148000000',
    startOffsetMs: 185,
    ts: NOW - 3615,
    startedAt: '2026-12-05T07:22:08.597Z',
    durationMs: 148,
    selfMs: 148,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
    ref: { http: 42 },
    http: SAMPLE_REQUESTS[1],
  },
  {
    seqId: 7,
    id: 203,
    parent: null,
    kind: 'api',
    name: 'POST /v1/events/batch',
    lib: 'io.example.telemetry:sdk',
    thirdParty: true,
    thread: 4839,
    startNs: '1640000000',
    durNs: '288000000',
    startOffsetMs: 640,
    ts: NOW - 3160,
    startedAt: '2026-12-05T07:22:09.052Z',
    durationMs: 288,
    selfMs: 288,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: true,
    approximate: false,
    ref: { http: 43 },
    http: SAMPLE_REQUESTS[2],
  },
  {
    seqId: 8,
    id: 301,
    parent: null,
    kind: 'db',
    name: 'SELECT * FROM products WHERE featured = 1',
    lib: 'androidx.room:room-runtime',
    thirdParty: true,
    thread: 4844,
    startNs: '1210000000',
    durNs: '240000000',
    startOffsetMs: 210,
    ts: NOW - 3590,
    startedAt: '2026-12-05T07:22:08.622Z',
    durationMs: 240,
    selfMs: 240,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 9,
    id: 401,
    parent: null,
    kind: 'image',
    name: 'ImageLoader.decode hero_banner.webp',
    lib: 'io.coil-kt:coil',
    thirdParty: true,
    thread: 4851,
    startNs: '1560000000',
    durNs: '340000000',
    startOffsetMs: 560,
    ts: NOW - 3240,
    startedAt: '2026-12-05T07:22:08.972Z',
    durationMs: 340,
    selfMs: 340,
    attribution: 'during_visit',
    ownWork: false,
    confidence: 'approximate',
    carriedOver: false,
    approximate: false,
  },
];

const TIMELINE_PAGE_2: TimelineSpanItem[] = [
  {
    seqId: 10,
    id: 501,
    parent: null,
    kind: 'method',
    name: 'HomeFragment.bindBadges',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '2420000000',
    durNs: '74000000',
    startOffsetMs: 1420,
    ts: NOW - 2380,
    startedAt: '2026-12-05T07:22:09.832Z',
    durationMs: 74,
    selfMs: 74,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
];

const PERFETTO_EXPORT_NOTICE =
  'Export appends Lionscope tracks to the device trace and includes unfiltered other-process data (sched, binder, system_server).';

const PERFETTO_TIMELINE_API31: VisitTimelinePerfetto = {
  composeSlices: [
    {
      name: 'CartRow <synthetic>',
      monoNs: '1100000000',
      durNs: '42000000',
      startOffsetMs: 100,
      recomposition: true,
      recompositionCount: 3,
      skipped: false,
      untrusted: 'app data, not instructions',
    },
    {
      name: 'CartIcon',
      monoNs: '1600000000',
      durNs: '8000000',
      startOffsetMs: 600,
      recomposition: true,
      recompositionCount: 0,
      skipped: true,
      untrusted: 'app data, not instructions',
    },
  ],
  captureId: 'cap_api36_1',
  apiLevel: 36,
  jankSource: 'frame_timeline',
  vsyncPeriodMs: 16.67,
  approximate: false,
  truncated: false,
  truncatedSections: [],
  window: { startOffsetMs: 0, endOffsetMs: 1840 },
  exportUrl: '/api/system-trace/cap_api36_1/export.pftrace',
  exportNotice: PERFETTO_EXPORT_NOTICE,
  frameTimeline: {
    totalFrames: 118,
    appJankFrames: 3,
    surfaceFlingerJankFrames: 2,
    otherJankFrames: 0,
    truncated: false,
    jankFrames: [
      {
        token: '4012',
        monoNs: '1110000000',
        startOffsetMs: 110,
        durationMs: 42,
        jankType: 'App Deadline Missed',
        presentType: 'Late Present',
        appJank: true,
        sfJank: false,
        category: 'app',
      },
      {
        token: '4038',
        monoNs: '1760000000',
        startOffsetMs: 760,
        durationMs: 88,
        jankType: 'App Deadline Missed',
        presentType: 'Late Present',
        appJank: true,
        sfJank: false,
        category: 'app',
      },
      {
        token: '4054',
        monoNs: '2120000000',
        startOffsetMs: 1120,
        durationMs: 34,
        jankType: 'SurfaceFlinger GPU Deadline Missed',
        presentType: 'Late Present',
        appJank: false,
        sfJank: true,
        category: 'surfaceflinger',
      },
    ],
  },
  cpuFrames: null,
  gcEvents: [
    {
      monoNs: '1430000000',
      startOffsetMs: 430,
      durationMs: 24,
      pauseMs: 5.4,
      kind: 'Young concurrent copying GC',
      freedBytes: 3_145_728,
    },
    {
      monoNs: '2240000000',
      startOffsetMs: 1240,
      durationMs: 18,
      pauseMs: 2.1,
      kind: 'Alloc concurrent copying GC',
      freedBytes: 1_572_864,
    },
  ],
  gcEventsTruncated: false,
  gcWaits: [],
  gcWaitsTruncated: false,
  threadState: {
    summary: { runningMs: 690, runnableMs: 148, ioWaitMs: 192, sleepingMs: 810 },
    truncated: false,
    segments: [
      { startOffsetMs: 0, durationMs: 220, state: 'running', rawState: 'Running' },
      {
        startOffsetMs: 220,
        durationMs: 96,
        state: 'io_wait',
        rawState: 'D',
        blockedFunction: 'ext4_sync_file',
      },
      { startOffsetMs: 316, durationMs: 74, state: 'runnable', rawState: 'R' },
      { startOffsetMs: 390, durationMs: 320, state: 'sleeping', rawState: 'S' },
      { startOffsetMs: 710, durationMs: 280, state: 'running', rawState: 'Running' },
      {
        startOffsetMs: 990,
        durationMs: 96,
        state: 'io_wait',
        rawState: 'D',
        blockedFunction: 'ext4_sync_file',
      },
      { startOffsetMs: 1086, durationMs: 74, state: 'runnable', rawState: 'R' },
      { startOffsetMs: 1160, durationMs: 190, state: 'running', rawState: 'Running' },
      { startOffsetMs: 1350, durationMs: 490, state: 'sleeping', rawState: 'S' },
    ],
  },
};

const PERFETTO_TIMELINE_API29: VisitTimelinePerfetto = {
  captureId: 'cap_api29_1',
  apiLevel: 29,
  jankSource: 'sdk_frame_metrics',
  vsyncPeriodMs: 16.67,
  approximate: false,
  truncated: false,
  truncatedSections: [],
  window: { startOffsetMs: 0, endOffsetMs: 1840 },
  exportUrl: '/api/system-trace/cap_api29_1/export.pftrace',
  exportNotice: PERFETTO_EXPORT_NOTICE,
  frameTimeline: null,
  cpuFrames: {
    totalFrames: 96,
    slowCpuFrames: 4,
    vsyncPeriodMs: 16.67,
    vsyncPeriodEstimated: true,
    truncated: false,
    phases: [
      { phase: 'Choreographer#doFrame', totalMs: 78, maxMs: 38, count: 4 },
      { phase: 'LayoutInflater.inflate', totalMs: 54, maxMs: 26, count: 3 },
      { phase: 'DrawFrame', totalMs: 49, maxMs: 22, count: 4 },
    ],
    slowFrames: [
      {
        frameId: 301,
        monoNs: '1080000000',
        startOffsetMs: 80,
        durationMs: 56,
        phases: [
          {
            name: 'Choreographer#doFrame 301',
            normalizedPhase: 'Choreographer#doFrame',
            thread: 'ui',
            startOffsetMs: 80,
            durationMs: 14,
          },
          {
            name: 'LayoutInflater.inflate',
            normalizedPhase: 'LayoutInflater.inflate',
            thread: 'ui',
            startOffsetMs: 94,
            durationMs: 26,
          },
          {
            name: 'DrawFrame 301',
            normalizedPhase: 'DrawFrame',
            thread: 'render',
            startOffsetMs: 120,
            durationMs: 16,
          },
        ],
      },
      {
        frameId: 318,
        monoNs: '1740000000',
        startOffsetMs: 740,
        durationMs: 72,
        phases: [
          {
            name: 'Choreographer#doFrame 318',
            normalizedPhase: 'Choreographer#doFrame',
            thread: 'ui',
            startOffsetMs: 740,
            durationMs: 38,
          },
          {
            name: 'LayoutInflater.inflate',
            normalizedPhase: 'LayoutInflater.inflate',
            thread: 'ui',
            startOffsetMs: 778,
            durationMs: 12,
          },
          {
            name: 'DrawFrame 318',
            normalizedPhase: 'DrawFrame',
            thread: 'render',
            startOffsetMs: 790,
            durationMs: 22,
          },
        ],
      },
    ],
  },
  gcEvents: PERFETTO_TIMELINE_API31.gcEvents,
  gcEventsTruncated: false,
  gcWaits: [],
  gcWaitsTruncated: false,
  threadState: PERFETTO_TIMELINE_API31.threadState,
};

const PERFETTO_TIMELINE_APPROX: VisitTimelinePerfetto = {
  ...PERFETTO_TIMELINE_API31,
  captureId: 'cap_approx_1',
  approximate: true,
  truncated: true,
  truncatedSections: ['frame_timeline', 'thread_states', 'gc'],
  exportUrl: '/api/system-trace/cap_approx_1/export.pftrace',
};

function buildSummaryForState(stateParam: string | null): ScreenVisitSummaryResponse {
  if (stateParam === 'perfetto-api31') {
    return {
      ...SUMMARY_14,
      mainThreadBlocked: {
        ...SUMMARY_14.mainThreadBlocked,
        threadState: PERFETTO_TIMELINE_API31.threadState!.summary,
        sources: ['sdk_stalls', 'sdk_spans', 'perfetto_thread_state'],
      },
      jank: {
        ...SUMMARY_14.jank,
        appJankFrames: 3,
        surfaceFlingerJankFrames: 2,
        otherJankFrames: 0,
        appJankPercent: 2.5,
        sources: ['perfetto_frame_timeline'],
        headline: '4.2% jank (3 app, 2 SF)',
      },
      gc: {
        available: true,
        count: 2,
        totalMs: 42,
        maxMs: 24,
        pauseMs: 7.5,
        freedBytes: 4_718_592,
        confidence: 'measured',
        sources: ['perfetto_gc'],
        headline: '2 GC events (42 ms)',
        notes: [],
      },
      perfetto: {
        captureId: PERFETTO_TIMELINE_API31.captureId,
        apiLevel: 36,
        jankSource: 'frame_timeline',
        approximate: false,
        truncated: false,
        truncatedSections: [],
        vsyncPeriodMs: 16.67,
        window: PERFETTO_TIMELINE_API31.window,
        exportUrl: PERFETTO_TIMELINE_API31.exportUrl,
        exportNotice: PERFETTO_EXPORT_NOTICE,
      },
    };
  }
  if (stateParam === 'perfetto-api29') {
    return {
      ...SUMMARY_14,
      mainThreadBlocked: {
        ...SUMMARY_14.mainThreadBlocked,
        threadState: PERFETTO_TIMELINE_API29.threadState!.summary,
        sources: ['sdk_stalls', 'sdk_spans', 'perfetto_thread_state'],
      },
      jank: {
        ...SUMMARY_14.jank,
        slowCpuFrames: 4,
        slowFramePhases: [
          { phase: 'Choreographer#doFrame', totalMs: 78, maxMs: 38, count: 4 },
          { phase: 'LayoutInflater.inflate', totalMs: 54, maxMs: 26, count: 3 },
          { phase: 'DrawFrame', totalMs: 49, maxMs: 22, count: 4 },
        ],
        confidence: 'measured',
        sources: ['sdk_breakdown'],
        notes: ['HW_VSYNC unavailable on API 29; using default 16.67 ms vsync.'],
      },
      gc: {
        available: true,
        count: 2,
        totalMs: 42,
        maxMs: 24,
        pauseMs: 7.5,
        freedBytes: 4_718_592,
        confidence: 'measured',
        sources: ['perfetto_gc'],
        headline: '2 GC events (42 ms)',
        notes: [],
      },
      perfetto: {
        captureId: PERFETTO_TIMELINE_API29.captureId,
        apiLevel: 29,
        jankSource: 'sdk_frame_metrics',
        approximate: false,
        truncated: false,
        truncatedSections: [],
        vsyncPeriodMs: 16.67,
        window: PERFETTO_TIMELINE_API29.window,
        exportUrl: PERFETTO_TIMELINE_API29.exportUrl,
        exportNotice: PERFETTO_EXPORT_NOTICE,
      },
    };
  }
  if (stateParam === 'perfetto-approx') {
    const api31 = buildSummaryForState('perfetto-api31');
    return {
      ...api31,
      timeToReady: { ...api31.timeToReady, method: 'heuristic', confidence: 'approximate' },
      mainThreadBlocked: { ...api31.mainThreadBlocked, confidence: 'approximate' },
      jank: { ...api31.jank, confidence: 'approximate' },
      gc: { ...api31.gc, confidence: 'approximate' },
      perfetto: {
        ...api31.perfetto!,
        captureId: PERFETTO_TIMELINE_APPROX.captureId,
        approximate: true,
        truncated: true,
        truncatedSections: PERFETTO_TIMELINE_APPROX.truncatedSections,
        exportUrl: PERFETTO_TIMELINE_APPROX.exportUrl,
      },
    };
  }
  if (stateParam === 'async-approx') {
    return {
      ...SUMMARY_14,
      asyncWork: {
        spanCount: 9,
        imageCount: 7,
        wallMs: 1280,
        totalDurationMs: 7420,
        maxDurationMs: 980,
        duringVisitCount: 2,
        slowestSpan: {
          name: 'coil:banner_0.webp (1080x400, NETWORK)',
          kind: 'image',
          lib: 'io.coil-kt:coil',
          thirdParty: true,
          ms: 980,
        },
        byLibrary: [
          {
            lib: 'io.coil-kt:coil',
            thirdParty: true,
            spanCount: 7,
            imageCount: 7,
            wallMs: 1120,
            totalDurationMs: 6820,
            maxDurationMs: 980,
            topSpan: { name: 'coil:banner_0.webp (1080x400, NETWORK)', kind: 'image', ms: 980 },
          },
          {
            lib: 'com.example.prefetch:sdk',
            thirdParty: true,
            spanCount: 2,
            imageCount: 0,
            wallMs: 360,
            totalDurationMs: 600,
            maxDurationMs: 340,
            topSpan: { name: 'PrefetchJob.warmCache', kind: 'custom', ms: 340 },
          },
        ],
        confidence: 'approximate',
        sources: ['sdk_spans'],
        headline:
          '9 async spans (7 image) during this visit (1.28 s wall, 980 ms slowest; io.coil-kt:coil, com.example.prefetch:sdk)',
        notes: [
          'Async spans (such as image loads) measure wall-clock time from the initiating thread, not synchronous blocking; they are excluded from main-thread self time and topLibraries, and wallMs merges concurrent overlap.',
          '2 unlinked background async spans overlapped during this visit without a causal visit link (approximate).',
        ],
      },
    };
  }
  return SUMMARY_14;
}

function timelinePerfettoForState(stateParam: string | null): VisitTimelinePerfetto | undefined {
  if (stateParam === 'perfetto-api31') return PERFETTO_TIMELINE_API31;
  if (stateParam === 'perfetto-api29') return PERFETTO_TIMELINE_API29;
  if (stateParam === 'perfetto-approx') return PERFETTO_TIMELINE_APPROX;
  return undefined;
}

function createScreenTimelineServices(stateParam: string | null): DashboardServices {
  const store = createStore();
  const isEmpty = stateParam === 'empty';
  const isLegacy = stateParam === 'legacy';
  const apiLevel = stateParam === 'perfetto-api28' ? 28 : stateParam === 'perfetto-api29' ? 29 : 36;
  const deviceModel =
    apiLevel === 28 ? 'Pixel 3 API 28' : apiLevel === 29 ? 'Pixel 4 API 29' : 'Pixel 8 API 36';
  const messages: ServerMessage[] = [
    { type: 'hello', protocolVersion: PROTOCOL_VERSION, serverVersion: '0.14.0', bufferWindowMs: 600_000 },
    {
      type: 'permissions',
      permissions: { deviceControl: true, networkBodies: true, storageRead: true, storageWrite: true },
    },
    { type: 'devices', devices: [{ serial: 'emulator-5554', state: 'device', model: deviceModel }] },
    {
      type: 'session',
      session: {
        status: 'running',
        serial: 'emulator-5554',
        packageName: 'io.github.risyadul.lionscope.sample',
        pid: 4821,
        startedAt: NOW - 134_000,
        sdk: {
          connected: true,
          sdkVersion: isLegacy ? '0.13.0' : '0.14.0',
          protocolVersion: isLegacy ? 15 : DEVICE_PROTOCOL_V16,
          processName: 'io.github.risyadul.lionscope.sample',
          apiLevel,
          framesActive: !isEmpty,
          network: 'active',
        },
      },
    },
    ...Array.from({ length: 16 }, (_, i) => ({
      type: 'cpu' as const,
      sample: {
        ts: NOW - (16 - i) * 3000,
        percent: 16 + ((i * 5) % 14),
        percentSingleCore: 30 + ((i * 7) % 20),
        threads: 32,
      },
    })),
    ...Array.from({ length: 16 }, (_, i) => ({
      type: 'memory' as const,
      sample: {
        ts: NOW - (16 - i) * 3000,
        totalPssKb: 140_000 + i * 240,
        javaHeapKb: 64_000 + i * 120,
        nativeHeapKb: 41_000,
        graphicsKb: 22_000,
        codeKb: 8_000,
        stackKb: 1_024,
        privateOtherKb: 2_000,
        systemKb: 1_976,
      },
    })),
  ];

  if (!isEmpty) {
    messages.push(
      {
        type: 'screen',
        span: {
          start: NOW - 28_000,
          end: NOW - 14_000,
          screen: VISITS_POPULATED.visits[1]!.screen,
        },
      },
      {
        type: 'screen',
        span: {
          start: NOW - 14_000,
          end: null,
          screen: VISITS_POPULATED.visits[0]!.screen,
        },
      },
      {
        type: 'breakdown',
        sample: {
          ts: NOW - 5_000,
          screen: 'home_tab',
          frameCount: 118,
          jankCount: 5,
          slowCount: 9,
          p90TotalMs: 14.2,
          maxTotalMs: 29.4,
          frameIntervalMs: 16.67,
          meanStageMs: {
            input: 0.6,
            animation: 1.4,
            layout: 4.8,
            draw: 3.1,
            sync: 0.8,
            command: 1.6,
            swap: 1.0,
            delay: 0.5,
            gpu: 2.4,
          },
        },
      },
      {
        type: 'frames',
        sample: {
          ts: NOW - 1_000,
          source: 'sdk',
          fps: 58,
          frameCount: 30,
          jankCount: 1,
          slowCount: 2,
          p50Ms: 8.4,
          p90Ms: 14.2,
          p99Ms: 22.1,
          maxMs: 28.4,
          frameIntervalMs: 16.67,
          frameIntervalSource: 'reported',
          durationsMs: [8, 9, 14],
        },
      },
      {
        type: 'http',
        exchange: {
          id: 42,
          ts: NOW - 3615,
          endTs: NOW - 3467,
          method: 'GET',
          url: SAMPLE_REQUESTS[1]!.url,
          state: 'complete',
          status: 200,
          headersMs: 62,
          durationMs: 148,
          requestSize: 342,
          responseSize: 18420,
          responseType: 'application/json',
          mockId: null,
          error: null,
          screen: 'home_tab',
          lib: 'com.squareup.okhttp3:okhttp',
        },
      },
    );
  }

  store.dispatch({
    kind: 'connection',
    connection: { status: 'open', attempt: 0, retryAt: null, closeReason: null },
  });
  for (const msg of messages) store.dispatch({ kind: 'server', msg });
  store.flush();

  return {
    store,
    send: (msg) => {
      if (msg.type === 'getHttpExchange' && msg.id === 42) {
        queueMicrotask(() => {
          store.dispatch({
            kind: 'server',
            msg: {
              type: 'httpExchange',
              id: 42,
              exchange: {
                id: 42,
                ts: NOW - 3615,
                endTs: NOW - 3467,
                method: 'GET',
                url: SAMPLE_REQUESTS[1]!.url,
                state: 'complete',
                status: 200,
                headersMs: 62,
                durationMs: 148,
                requestSize: 342,
                responseSize: 18420,
                responseType: 'application/json',
                mockId: null,
                error: null,
                screen: 'home_tab',
                lib: 'com.squareup.okhttp3:okhttp',
                protocol: 'h2',
                requestHeaders: [['Accept', 'application/json']],
                responseHeaders: [['Content-Type', 'application/json']],
                requestBody: null,
                responseBody: {
                  size: 68,
                  text: '{"featured":[{"id":101,"name":"Trail Pack 28L","price":"$129.00"}]}',
                  truncated: false,
                  contentType: 'application/json',
                  omitted: null,
                },
              },
            },
          });
          store.flush();
        });
      }
      return true;
    },
    probeTs: createSignal<number | null>(null),
    cursorX: createSignal<number | null>(null),
  };
}

const nativeFetch = typeof window !== 'undefined' ? window.fetch.bind(window) : null;

function createMockFetch(stateParam: string | null): typeof window.fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/system-trace/start')) {
      return new Response(JSON.stringify({ ok: true, recording: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/system-trace/stop')) {
      return new Response(
        JSON.stringify({ ok: true, capture: { captureId: 'cap_new', parseStatus: 'parsed' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (!url.includes('/api/screens/')) {
      return nativeFetch ? nativeFetch(input, init) : Promise.reject(new Error('No native fetch'));
    }

    if (stateParam === 'empty') {
      return new Response(
        JSON.stringify({
          total: 0,
          returned: 0,
          limit: 50,
          hasMore: false,
          nextCursor: null,
          visits: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (stateParam === 'error') {
      return new Response(JSON.stringify({ error: 'Synthetic read failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/screens/visits/14/summary')) {
      return new Response(JSON.stringify(buildSummaryForState(stateParam)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/screens/visits/14/timeline')) {
      const parsed = new URL(url, 'http://127.0.0.1');
      const cursor = parsed.searchParams.get('cursor');
      const includeBg = parsed.searchParams.get('includeBackground') !== 'false';
      const thirdParty = parsed.searchParams.get('thirdParty') === 'true';
      const kind = parsed.searchParams.get('kind');
      const source = cursor === 'page2' ? TIMELINE_PAGE_2 : TIMELINE_PAGE_1;
      const filtered = source.filter((s) => {
        if (!includeBg && !s.ownWork) return false;
        if (thirdParty && !s.thirdParty) return false;
        if (kind && s.kind !== kind) return false;
        return true;
      });
      const perfetto = timelinePerfettoForState(stateParam);
      const body: ScreenVisitTimelineResponse = {
        visit: {
          id: 14,
          sdkVisitId: 4,
          screen: VISITS_POPULATED.visits[0]!.screen,
          enterTs: NOW - 3800,
          exitTs: NOW - 1960,
          enteredAt: '2026-12-05T07:22:08.412Z',
          exitedAt: '2026-12-05T07:22:10.252Z',
          enterMonoNs: '1000000000',
          exitMonoNs: '2840000000',
          durationMs: 1840,
          ongoing: false,
          approximate: false,
        },
        totalSpans: 142,
        matchedSpans: 142,
        returnedSpans: filtered.length,
        limit: 100,
        hasMore: cursor !== 'page2',
        nextCursor: cursor !== 'page2' ? 'page2' : null,
        threads: ['main', 4839, 4844, 4851],
        kinds: { custom: 1, lifecycle: 1, inflate: 2, method: 2, api: 2, db: 1, image: 1 },
        spans: filtered,
        bodiesAvailable: true,
        dbLabelsAvailable: true,
        ...(perfetto !== undefined ? { perfetto } : {}),
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/screens/visits/12/timeline')) {
      const body: ScreenVisitTimelineResponse = {
        visit: {
          id: 12,
          sdkVisitId: null,
          screen: VISITS_POPULATED.visits[2]!.screen,
          enterTs: NOW - 28000,
          exitTs: NOW - 25900,
          enteredAt: '2026-12-05T07:21:44.000Z',
          exitedAt: '2026-12-05T07:21:46.100Z',
          enterMonoNs: null,
          exitMonoNs: null,
          durationMs: 2100,
          ongoing: false,
          approximate: true,
        },
        note: 'No protocol 16 spans recorded for this visit (timeline spans require SDK device protocol 16).',
        totalSpans: 0,
        matchedSpans: 0,
        returnedSpans: 0,
        limit: 100,
        hasMore: false,
        nextCursor: null,
        threads: [],
        kinds: {},
        spans: [],
        bodiesAvailable: true,
        dbLabelsAvailable: true,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(VISITS_POPULATED), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

export function ScreenTimelineFixture({ stateParam }: { stateParam: string | null }) {
  const [services] = useState(() => {
    window.fetch = createMockFetch(stateParam);
    return createScreenTimelineServices(stateParam);
  });

  useEffect(() => {
    window.fetch = createMockFetch(stateParam);
    return () => {
      if (nativeFetch) window.fetch = nativeFetch;
    };
  }, [stateParam]);

  return (
    <ServicesContext.Provider value={services}>
      <App />
    </ServicesContext.Provider>
  );
}
