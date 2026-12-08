// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_SDK_OPTIONS,
  MAX_REPORT_BYTES,
  MAX_REPORT_CPU_SAMPLES,
  MAX_REPORT_FRAME_SAMPLES,
  MAX_REPORT_HTTP_SUMMARIES,
  MAX_REPORT_INFLATES,
  MAX_REPORT_LABELS,
  MAX_REPORT_LIBRARIES,
  MAX_REPORT_MEMORY_SAMPLES,
  MAX_REPORT_PERFETTO_BYTES,
  MAX_REPORT_STALLS,
  MAX_REPORT_STRICT_MODE,
  MAX_REPORT_TOTAL_SPANS,
  MAX_REPORT_VISIT_SPANS,
  MAX_REPORT_VISITS,
  MAX_REPORTS_TOTAL_BYTES,
  MAX_SAVED_REPORTS,
  parseReportSnapshot,
  parseReportSnapshotObject,
  parseVisitFlameResponse,
  REPORT_ID_PATTERN,
  REPORT_SCHEMA_VERSION,
  reportMetadataPatchSchema,
  reportSnapshotV1Schema,
  type CompactReportSpan,
  type ReportSnapshotV1,
  type ReportVisitEntry,
  type ReportVisitPerfetto,
  type VisitFlameResponse,
} from '../src/index.ts';
import type { ScreenSummary } from '../src/insights/index.ts';
import { REPORT_LIMITS } from '../src/report.ts';

function makeScreenSummary(overrides: Partial<ScreenSummary> = {}): ScreenSummary {
  return {
    visit: {
      id: 1,
      screen: { name: 'Home', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      screenName: 'Home',
      enterTs: 1_735_000_000_000,
      exitTs: 1_735_000_002_500,
      enterMonoNs: '1000000000000',
      exitMonoNs: '1002500000000',
      durationMs: 2500,
      ongoing: false,
      legacySdk: false,
    },
    headline: 'Home: ready in 320 ms, 18 ms main-thread work',
    timeToReady: {
      confidence: 'measured',
      sources: ['sdk_fully_drawn'],
      headline: 'Ready in 320 ms',
      notes: [],
      ms: 320,
      method: 'lionscope_report_fully_drawn',
    },
    mainThreadBlocked: {
      confidence: 'measured',
      sources: ['sdk_spans', 'sdk_stalls'],
      headline: 'No stalls; 18 ms on main thread',
      notes: [],
      blockedMs: 0,
      stallCount: 0,
      worstStallMs: null,
      debuggerStallCount: 0,
      topCulprit: null,
      mainThreadSpanMs: 18,
      longestMainThreadSpan: {
        name: 'HomeActivity.onCreate',
        kind: 'lifecycle',
        lib: 'app',
        thirdParty: false,
        ms: 12,
      },
      threadState: null,
    },
    topLibraries: {
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: 'app 67%, androidx.recyclerview 33%',
      notes: [],
      available: true,
      totalMainThreadSelfMs: 18,
      libraries: [
        {
          lib: 'app',
          thirdParty: false,
          selfMs: 12,
          sharePercent: 66.7,
          inclusiveMs: 18,
          spanCount: 1,
          topSpan: { name: 'HomeActivity.onCreate', kind: 'lifecycle', selfMs: 12, inclusiveMs: 18 },
        },
      ],
    },
    asyncWork: {
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: '1 image load (45 ms wall)',
      notes: [],
      spanCount: 1,
      imageCount: 1,
      wallMs: 45,
      totalDurationMs: 45,
      maxDurationMs: 45,
      duringVisitCount: 0,
      slowestSpan: {
        name: 'coil:hero.webp',
        kind: 'image',
        lib: 'io.coil-kt:coil',
        thirdParty: true,
        ms: 45,
      },
      byLibrary: [],
    },
    network: {
      confidence: 'measured',
      sources: ['sdk_http'],
      headline: '1 request (84 ms)',
      notes: [],
      requestCount: 1,
      completedCount: 1,
      failedCount: 0,
      pendingCount: 0,
      errorStatusCount: 0,
      mockedCount: 0,
      startupCount: 0,
      carriedOverCount: 0,
      totalDurationMs: 84,
      maxDurationMs: 84,
      totalRequestBytes: 128,
      totalResponseBytes: 4096,
      thirdPartyRequestCount: 0,
      thirdPartyDurationMs: 0,
      byLibrary: [],
    },
    db: {
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: '1 query (4 ms)',
      notes: [],
      available: true,
      queryCount: 1,
      mainThreadCount: 0,
      mainThreadMs: 0,
      backgroundCount: 1,
      backgroundMs: 4,
      duringVisitBackgroundCount: 0,
      totalMs: 4,
      maxMs: 4,
      slowestQuery: {
        name: 'SELECT * FROM items',
        ms: 4,
        thread: 412,
        lib: 'androidx.room:room-runtime',
        thirdParty: true,
      },
      byLibrary: [],
    },
    inflation: {
      confidence: 'measured',
      sources: ['sdk_inflates'],
      headline: '1 layout inflated (9 ms)',
      notes: [],
      count: 1,
      totalMs: 9,
      maxMs: 9,
      slowestLayout: 'activity_home',
      byLibrary: [],
    },
    jank: {
      confidence: 'measured',
      sources: ['sdk_breakdown'],
      headline: '1.7% jank (2/120 frames)',
      notes: [],
      totalFrames: 120,
      jankFrames: 2,
      slowFrames: 3,
      jankPercent: 1.67,
      appJankFrames: null,
      surfaceFlingerJankFrames: null,
      otherJankFrames: null,
      appJankPercent: null,
      surfaceFlingerDominates: false,
      slowCpuFrames: null,
      vsyncPeriodMs: 16.67,
      dominantStage: { stage: 'draw', ms: 3.1 },
      slowFramePhases: [],
    },
    gc: {
      confidence: 'approximate',
      sources: [],
      headline: 'No Perfetto GC data',
      notes: [],
      available: false,
      count: 0,
      totalMs: 0,
      maxMs: null,
      pauseMs: null,
      freedBytes: null,
    },
    backgroundWork: {
      confidence: 'approximate',
      sources: ['sdk_spans'],
      headline: 'No unlinked background work',
      notes: [],
      spanCount: 0,
      totalSpanMs: 0,
      byLibrary: [],
    },
    carriedOverSpans: { count: 0, totalMs: 0, spans: [] },
    overhead: { calls: 4200, probeNsPerCall: 4.5, lowerBoundMs: 0.02 },
    findings: [],
    notes: [],
    ...overrides,
  };
}

function makeMinimalSnapshot(overrides: Partial<ReportSnapshotV1> = {}): ReportSnapshotV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    id: 'rpt_m5abcdef_01234567',
    title: 'Baseline run',
    notes: '',
    tags: [],
    createdAt: 1_735_000_010_000,
    updatedAt: 1_735_000_010_000,
    sessionStartedAt: 1_735_000_000_000,
    windowStartTs: 1_735_000_000_000,
    windowEndTs: 1_735_000_010_000,
    durationMs: 10_000,
    ongoingAtCapture: false,
    environment: {
      packageName: 'com.example.shop',
      appVersion: null,
      deviceSerial: 'emulator-5554',
      deviceModel: 'Pixel 9a',
      deviceProduct: 'tegu',
      apiLevel: 36,
      isEmulator: true,
      emulatorRenderer: 'host',
      cores: 4,
      vsyncPeriodMs: 16.67,
      sdkConnected: false,
      sdkVersion: null,
      deviceProtocolVersion: null,
      sdkOptions: null,
      frameSource: 'none',
      permissions: { ...DEFAULT_PERMISSIONS },
      serverVersion: '0.14.0',
    },
    privacy: {
      includesRawLogcat: false,
      includesHttpBodies: false,
      httpRedacted: true,
      storageReadAllowed: true,
      dbLabelsMasked: false,
    },
    dataQuality: {
      truncated: false,
      truncatedStreams: [],
      downsampledStreams: [],
      droppedSpans: 0,
      evictedSpans: 0,
      totalSpansSeen: 0,
      droppedFrames: 0,
      hasPerfetto: false,
      perfettoTruncated: false,
      approximateClock: false,
      notes: [],
    },
    aggregates: {
      kpis: {
        durationMs: 10_000,
        renderedFrames: 0,
        jankFrames: 0,
        slowFrames: 0,
        jankPercent: null,
        slowPercent: null,
        meanFps: null,
        p50FrameMs: null,
        p90FrameMs: null,
        p99FrameMs: null,
        maxFrameMs: null,
        frameIntervalMs: null,
        meanCpuPercent: null,
        peakCpuPercent: null,
        meanPssMb: null,
        peakPssMb: null,
        peakJavaHeapMb: null,
        peakNativeHeapMb: null,
        stallCount: 0,
        totalStallMs: 0,
        worstStallMs: null,
        strictModeCount: 0,
        inflateCount: 0,
        totalInflateMs: 0,
        maxInflateMs: null,
        httpCount: 0,
        httpErrorCount: 0,
        httpFailedCount: 0,
        httpTotalDurationMs: 0,
        httpP90DurationMs: null,
        httpTotalRequestBytes: 0,
        httpTotalResponseBytes: 0,
        visitCount: 0,
        spanCount: 0,
        mainThreadSelfMs: null,
        thirdPartyMainThreadSelfMs: null,
        thirdPartyMainThreadSharePercent: null,
        coldStartTtidMedianMs: null,
        coldStartTtfdMedianMs: null,
        crashCount: 0,
        transactionFailureCount: 0,
        maxSavedStateBytes: null,
      },
      byScreen: [],
      byLibrary: [],
      bottlenecks: [],
    },
    tables: { labels: [], libraries: [] },
    visits: [],
    streams: {
      cpu: [],
      memory: [],
      frames: [],
      breakdown: [],
      screens: [],
      events: [],
      stalls: [],
      strictMode: [],
      inflates: [],
      viewTrees: [],
      http: [],
      savedStates: [],
      transactionFailures: [],
      appStartups: [],
      crashes: [],
    },
    ...overrides,
  };
}

function makePerfettoOverlay(): ReportVisitPerfetto {
  return {
    captureId: 'cap_api36_1',
    apiLevel: 36,
    jankSource: 'frame_timeline',
    exportNotice: 'Trace includes system metadata.',
    vsyncPeriodMs: 16.67,
    approximate: false,
    truncated: false,
    truncatedSections: [],
    window: { startOffsetMs: 0, endOffsetMs: 2500 },
    frameTimeline: {
      totalFrames: 120,
      appJankFrames: 2,
      surfaceFlingerJankFrames: 0,
      otherJankFrames: 0,
      truncated: false,
      jankFrames: [
        {
          token: '42',
          monoNs: '1000500000000',
          startOffsetMs: 500,
          durationMs: 24.5,
          jankType: 'App Deadline Missed',
          presentType: 'Late Present',
          appJank: true,
          sfJank: false,
          category: 'app',
        },
      ],
    },
    cpuFrames: {
      totalFrames: 120,
      slowCpuFrames: 2,
      vsyncPeriodMs: 16.67,
      vsyncPeriodEstimated: false,
      truncated: false,
      phases: [{ phase: 'Choreographer#doFrame', count: 2, totalMs: 36.4, maxMs: 20.1 }],
      slowFrames: [
        {
          frameId: 42,
          monoNs: '1000500000000',
          startOffsetMs: 500,
          durationMs: 20.1,
          phases: [
            {
              name: 'Choreographer#doFrame',
              normalizedPhase: 'doFrame',
              thread: 'ui',
              startOffsetMs: 500,
              durationMs: 14.2,
            },
          ],
        },
      ],
    },
    threadState: {
      summary: { runningMs: 42, runnableMs: 4, sleepingMs: 2450, ioWaitMs: 4 },
      truncated: false,
      segments: [
        { startOffsetMs: 0, durationMs: 18, state: 'running', rawState: 'Running' },
        {
          startOffsetMs: 18,
          durationMs: 4,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'ext4_sync_file',
        },
      ],
    },
    gcEvents: [
      {
        monoNs: '1001000000000',
        startOffsetMs: 1000,
        durationMs: 12.5,
        pauseMs: 1.2,
        kind: 'Concurrent copying',
        freedBytes: 2_097_152,
      },
    ],
    gcEventsTruncated: false,
    gcWaits: [
      {
        monoNs: '1001000000000',
        startOffsetMs: 1000,
        durationMs: 1.2,
        name: 'WaitForGcToComplete',
      },
    ],
    gcWaitsTruncated: false,
  };
}

function makeCompactSpan(overrides: Partial<CompactReportSpan> = {}): CompactReportSpan {
  return {
    seqId: 1,
    id: 1,
    parent: null,
    kind: 'lifecycle',
    nameIdx: 0,
    libIdx: 0,
    thread: 'main',
    startNs: '1000010000000',
    durNs: '18000000',
    selfNs: '12000000',
    startOffsetMs: 10,
    ts: 1_735_000_000_010,
    durationMs: 18,
    selfMs: 12,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
    ...overrides,
  };
}

function makeFullProtocol16Snapshot(): ReportSnapshotV1 {
  const base = makeMinimalSnapshot({
    title: 'Home scroll after optimization',
    notes: 'Measured on Pixel 9a with release-like R8 rules.',
    tags: ['after', 'home'],
    environment: {
      packageName: 'com.example.shop',
      appVersion: '2.4.0 (240)',
      processName: 'com.example.shop',
      deviceSerial: 'R58M123ABC',
      deviceModel: 'Pixel 9a',
      deviceProduct: 'tegu',
      apiLevel: 36,
      isEmulator: false,
      emulatorRenderer: null,
      cores: 8,
      vsyncPeriodMs: 8.33,
      sdkConnected: true,
      sdkVersion: '0.14.0',
      deviceProtocolVersion: 16,
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      frameSource: 'sdk',
      permissions: { ...DEFAULT_PERMISSIONS },
      serverVersion: '0.14.0',
    },
    dataQuality: {
      truncated: false,
      truncatedStreams: [],
      downsampledStreams: [],
      droppedSpans: 0,
      evictedSpans: 0,
      totalSpansSeen: 4,
      droppedFrames: 0,
      hasPerfetto: true,
      perfettoTruncated: false,
      approximateClock: false,
      notes: [],
    },
    tables: {
      labels: [
        'HomeActivity.onCreate',
        'SELECT * FROM items',
        'coil:hero.webp',
        'GET /v1/feed',
        'HomeViewModel.bind',
      ],
      libraries: [
        { lib: 'app', displayName: 'app', kind: 'app', thirdParty: false, group: null, artifact: null },
        {
          lib: 'androidx.room:room-runtime',
          displayName: 'room-runtime',
          kind: 'androidx',
          thirdParty: true,
          group: 'androidx.room',
          artifact: 'room-runtime',
          version: '2.7.2',
        },
        {
          lib: 'io.coil-kt:coil',
          displayName: 'coil',
          kind: 'third_party',
          thirdParty: true,
          group: 'io.coil-kt',
          artifact: 'coil',
        },
        {
          lib: 'com.example.shop:feature-home',
          displayName: 'feature-home',
          kind: 'app',
          thirdParty: false,
          group: 'com.example.shop',
          artifact: 'feature-home',
        },
      ],
    },
    visits: [
      {
        id: 1,
        sdkVisitId: 1,
        screen: { name: 'Home', className: 'com.example.shop.HomeActivity', kind: 'activity' },
        enterTs: 1_735_000_000_000,
        exitTs: 1_735_000_002_500,
        enterMonoNs: '1000000000000',
        exitMonoNs: '1002500000000',
        durationMs: 2500,
        ongoing: false,
        approximate: false,
        legacySdk: false,
        summary: makeScreenSummary(),
        totalSpans: 4,
        spansTruncated: false,
        threads: ['main', 412],
        kinds: { lifecycle: 1, db: 1, image: 1, api: 1 },
        spans: [
          makeCompactSpan({ seqId: 1, id: 1, nameIdx: 0, libIdx: 0, sectioned: true, startup: true }),
          makeCompactSpan({
            seqId: 2,
            id: 2,
            parent: 1,
            kind: 'db',
            nameIdx: 1,
            libIdx: 1,
            thread: 412,
            startNs: '1000012000000',
            durNs: '4000000',
            selfNs: '4000000',
            startOffsetMs: 12,
            ts: 1_735_000_000_012,
            durationMs: 4,
            selfMs: 4,
            attribution: 'during_visit',
            ownWork: false,
            confidence: 'approximate',
          }),
          makeCompactSpan({
            seqId: 3,
            id: 3,
            parent: null,
            kind: 'image',
            nameIdx: 2,
            libIdx: 2,
            thread: 'main',
            startNs: '1000020000000',
            durNs: '45000000',
            selfNs: '45000000',
            startOffsetMs: 20,
            ts: 1_735_000_000_020,
            durationMs: 45,
            selfMs: 45,
            async: true,
          }),
          makeCompactSpan({
            seqId: 4,
            id: 4,
            parent: null,
            kind: 'api',
            nameIdx: 3,
            libIdx: 3,
            thread: 412,
            startNs: '1000030000000',
            durNs: '84000000',
            selfNs: '84000000',
            startOffsetMs: 30,
            ts: 1_735_000_000_030,
            durationMs: 84,
            selfMs: 84,
            refHttp: 101,
          }),
        ],
        methodStats: {
          truncated: false,
          calls: 4200,
          probeNsPerCall: 4.5,
          untracked: 0,
          rows: [
            {
              libIdx: 0,
              methodIdx: 4,
              count: 14,
              totalNs: '9200000',
              maxNs: '1500000',
              totalMs: 9.2,
              maxMs: 1.5,
            },
            {
              libIdx: 1,
              count: 5,
              totalNs: '4000000',
              maxNs: '1200000',
              totalMs: 4,
              maxMs: 1.2,
            },
          ],
        },
        perfetto: makePerfettoOverlay(),
      },
    ],
  });

  base.aggregates.kpis = {
    ...base.aggregates.kpis,
    renderedFrames: 120,
    jankFrames: 2,
    slowFrames: 3,
    jankPercent: 1.67,
    slowPercent: 2.5,
    meanFps: 58.4,
    p50FrameMs: 6.2,
    p90FrameMs: 11.8,
    p99FrameMs: 21.4,
    maxFrameMs: 24.5,
    frameIntervalMs: 8.33,
    meanCpuPercent: 18.2,
    peakCpuPercent: 42.1,
    meanPssMb: 145.6,
    peakPssMb: 162.3,
    peakJavaHeapMb: 48.2,
    peakNativeHeapMb: 64.1,
    httpCount: 1,
    httpTotalDurationMs: 84,
    httpP90DurationMs: 84,
    httpTotalRequestBytes: 128,
    httpTotalResponseBytes: 4096,
    visitCount: 1,
    spanCount: 4,
    mainThreadSelfMs: 12,
    thirdPartyMainThreadSelfMs: 0,
    thirdPartyMainThreadSharePercent: 0,
    coldStartTtidMedianMs: 480,
    coldStartTtfdMedianMs: 820,
  };
  base.aggregates.byScreen = [
    {
      key: 'activity:com.example.shop.HomeActivity:Home',
      name: 'Home',
      className: 'com.example.shop.HomeActivity',
      kind: 'activity',
      visitCount: 1,
      totalDurationMs: 2500,
      medianTimeToReadyMs: 320,
      maxTimeToReadyMs: 320,
      renderedFrames: 120,
      jankFrames: 2,
      slowFrames: 3,
      jankPercent: 1.67,
      slowPercent: 2.5,
      typicalP90Ms: 11.8,
      worstP90Ms: 14.2,
      dominantStage: { stage: 'draw', ms: 3.1 },
      stallCount: 0,
      blockedMs: 0,
      inflateCount: 1,
      inflateMs: 9,
      httpCount: 1,
      httpErrorCount: 0,
      httpFailedCount: 0,
      dbQueryCount: 1,
      dbTotalMs: 4,
      mainThreadSelfMs: 12,
      thirdPartyMainThreadSelfMs: 0,
      maxViewCount: 42,
      maxViewDepth: 7,
    },
  ];
  base.aggregates.byLibrary = [
    {
      lib: 'app',
      displayName: 'app',
      kind: 'app',
      thirdParty: false,
      mainThreadSelfMs: 12,
      sharePercent: 100,
      mainThreadInclusiveMs: 18,
      spanCount: 1,
      asyncWallMs: 0,
      httpCount: 1,
      httpErrorCount: 0,
      httpFailedCount: 0,
      httpTotalDurationMs: 84,
      httpTotalBytes: 4224,
      dbQueryCount: 0,
      dbTotalMs: 0,
      inflateCount: 1,
      inflateMs: 9,
      screens: ['activity:com.example.shop.HomeActivity:Home'],
    },
  ];
  base.aggregates.bottlenecks = [
    {
      id: 'bn_home_jank',
      severity: 'info',
      category: 'jank',
      title: 'Minor jank on Home',
      detail: '2 of 120 frames missed deadline.',
      confidence: 'measured',
      sources: ['perfetto_frame_timeline', 'sdk_breakdown'],
      screen: 'Home',
      visitId: 1,
      impactValue: 1.67,
      impactUnit: 'percent',
    },
  ];
  base.streams.cpu = [{ ts: 1_735_000_001_000, percent: 18.2, percentSingleCore: 145.6, threads: 42 }];
  base.streams.memory = [
    {
      ts: 1_735_000_001_000,
      totalPssKb: 149_000,
      javaHeapKb: 49_000,
      nativeHeapKb: 65_000,
      codeKb: 15_000,
      stackKb: 1_200,
      graphicsKb: 12_000,
      privateOtherKb: 4_800,
      systemKb: 2_000,
    },
  ];
  base.streams.frames = [
    {
      ts: 1_735_000_001_000,
      frameCount: 60,
      jankCount: 1,
      slowCount: 2,
      fps: 60,
      p50Ms: 6.2,
      p90Ms: 11.8,
      p99Ms: 21.4,
      maxMs: 24.5,
      frameIntervalMs: 8.33,
      frameIntervalSource: 'reported',
      source: 'sdk',
    },
  ];
  base.streams.http = [
    {
      id: 101,
      ts: 1_735_000_000_030,
      endTs: 1_735_000_000_114,
      method: 'GET',
      url: 'https://api.example.com/v1/feed?token=‹redacted›',
      state: 'complete',
      status: 200,
      headersMs: 42,
      durationMs: 84,
      requestSize: 128,
      responseSize: 4096,
      responseType: 'application/json',
      mockId: null,
      error: null,
      screen: 'Home',
      lib: 'com.example.shop:feature-home',
    },
  ];
  base.streams.crashes = [
    {
      ts: 1_735_000_005_000,
      pid: 1234,
      tid: 1234,
      kind: 'java',
      thread: 'main',
      process: 'com.example.shop',
      exception: 'java.lang.IllegalStateException',
      message: 'token=‹redacted›',
      stack: ['\tat com.example.shop.HomeActivity.onCreate(HomeActivity.kt:42)'],
      droppedLines: 0,
    },
  ];
  return base;
}

describe('report constants and CSP module split', () => {
  it('exports the locked retention and stream bound constants', () => {
    expect(REPORT_SCHEMA_VERSION).toBe(1);
    expect(MAX_REPORT_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_SAVED_REPORTS).toBe(50);
    expect(MAX_REPORTS_TOTAL_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_REPORT_PERFETTO_BYTES).toBe(512 * 1024);
    expect(MAX_REPORT_CPU_SAMPLES).toBe(1_200);
    expect(MAX_REPORT_MEMORY_SAMPLES).toBe(600);
    expect(MAX_REPORT_FRAME_SAMPLES).toBe(1_200);
    expect(MAX_REPORT_VISITS).toBe(500);
    expect(MAX_REPORT_TOTAL_SPANS).toBe(25_000);
    expect(MAX_REPORT_VISIT_SPANS).toBe(5_000);
    expect(MAX_REPORT_HTTP_SUMMARIES).toBe(2_000);
    expect(MAX_REPORT_STALLS).toBe(500);
    expect(MAX_REPORT_STRICT_MODE).toBe(500);
    expect(MAX_REPORT_INFLATES).toBe(2_000);
    expect(MAX_REPORT_LABELS).toBe(16_384);
    expect(MAX_REPORT_LIBRARIES).toBe(4_096);
    expect(REPORT_LIMITS.maxReportBytes).toBe(MAX_REPORT_BYTES);
    expect(REPORT_LIMITS.maxPerfettoBytes).toBe(MAX_REPORT_PERFETTO_BYTES);
    expect(REPORT_ID_PATTERN.test('rpt_m5abcdef_01234567')).toBe(true);
    expect(REPORT_ID_PATTERN.test('../rpt_m5abcdef_01234567')).toBe(false);
  });

  it('keeps protocol/src/report.ts completely free of zod imports and exported via ./report', () => {
    const reportSource = readFileSync(new URL('../src/report.ts', import.meta.url), 'utf8');
    expect(reportSource).not.toMatch(/\bfrom\s+['"]zod['"]/);
    expect(reportSource).not.toMatch(/\brequire\(\s*['"]zod['"]\s*\)/);
    expect(reportSource).not.toMatch(/\bimport\s+['"]zod['"]/);

    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports['./report']).toBe('./src/report.ts');
  });
});

describe('ReportSnapshotV1 valid fixtures', () => {
  it('accepts a minimal empty snapshot and a live snapshot id', () => {
    const minimal = makeMinimalSnapshot();
    expect(parseReportSnapshot(JSON.stringify(minimal))).toEqual({ ok: true, value: minimal });

    const live = makeMinimalSnapshot({ id: 'live', ongoingAtCapture: true });
    expect(parseReportSnapshotObject(live)).toEqual({ ok: true, value: live });
  });

  it('accepts a full Protocol 16 snapshot with spans, methodStats, and Perfetto overlay', () => {
    const full = makeFullProtocol16Snapshot();
    const result = parseReportSnapshot(JSON.stringify(full));
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
  });

  it('accepts a pre-v16 legacy SDK snapshot without spans or monotonic timestamps', () => {
    const legacy = makeMinimalSnapshot({
      environment: {
        ...makeMinimalSnapshot().environment,
        sdkConnected: true,
        sdkVersion: '0.13.0',
        deviceProtocolVersion: 14,
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
        frameSource: 'sdk',
      },
      visits: [
        {
          id: 1,
          sdkVisitId: null,
          screen: { name: 'Checkout', className: 'com.example.shop.CheckoutActivity', kind: 'activity' },
          enterTs: 1_735_000_000_000,
          exitTs: 1_735_000_004_000,
          enterMonoNs: null,
          exitMonoNs: null,
          durationMs: 4000,
          ongoing: false,
          approximate: true,
          legacySdk: true,
          summary: makeScreenSummary({
            visit: {
              id: null,
              screen: { name: 'Checkout', className: 'com.example.shop.CheckoutActivity', kind: 'activity' },
              screenName: 'Checkout',
              enterTs: 1_735_000_000_000,
              exitTs: 1_735_000_004_000,
              enterMonoNs: null,
              exitMonoNs: null,
              durationMs: 4000,
              ongoing: false,
              legacySdk: true,
            },
            overhead: null,
          }),
          totalSpans: 0,
          spansTruncated: false,
          threads: [],
          kinds: {},
          spans: [],
          methodStats: null,
        },
      ],
    });
    const result = parseReportSnapshotObject(legacy);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
  });

  it('accepts an ADB-only snapshot with gfxinfo frames, CPU/memory, and ADB startup runs', () => {
    const adbOnly = makeMinimalSnapshot({
      environment: {
        ...makeMinimalSnapshot().environment,
        sdkConnected: false,
        sdkVersion: null,
        deviceProtocolVersion: null,
        sdkOptions: null,
        frameSource: 'gfxinfo',
      },
      streams: {
        ...makeMinimalSnapshot().streams,
        cpu: [{ ts: 1_735_000_001_000, percent: 12.5, percentSingleCore: 50, threads: 18 }],
        memory: [
          {
            ts: 1_735_000_001_000,
            totalPssKb: 90_000,
            javaHeapKb: 25_000,
            nativeHeapKb: 30_000,
            codeKb: 10_000,
            stackKb: 1_000,
            graphicsKb: 15_000,
            privateOtherKb: 7_000,
            systemKb: 2_000,
          },
        ],
        frames: [
          {
            ts: 1_735_000_001_000,
            frameCount: 55,
            jankCount: 3,
            slowCount: 4,
            fps: 55,
            p50Ms: 10.1,
            p90Ms: 17.8,
            p99Ms: 28.4,
            maxMs: 32.0,
            frameIntervalMs: 16.67,
            frameIntervalSource: 'reported',
            source: 'gfxinfo',
          },
        ],
        appStartups: [
          {
            id: 1,
            ts: 1_735_000_000_100,
            displayedTs: 1_735_000_000_720,
            fullyDrawnTs: null,
            pid: 5120,
            processStartTicks: 123_456,
            type: 'cold',
            classificationSource: 'am_start',
            activity: 'com.example.shop.HomeActivity',
            ttidMs: 620,
            ttfdMs: null,
            amStart: { launchState: 'cold', thisTimeMs: 620, totalTimeMs: 620, waitTimeMs: 635 },
            displayedMs: 620,
            displayedTotalMs: null,
            fullyDrawnLogMs: null,
            source: 'adb',
            phases: [],
            milestones: [],
          },
        ],
      },
    });
    const result = parseReportSnapshotObject(adbOnly);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
  });

  it('allows the same SDK span.id in two distinct visits (e.g. across process restart) when each visit is internally unique', () => {
    const full = makeFullProtocol16Snapshot();
    const secondVisit: ReportVisitEntry = {
      ...full.visits[0]!,
      id: 2,
      sdkVisitId: 1,
      perfetto: undefined,
      spans: [makeCompactSpan({ seqId: 99, id: 1, nameIdx: 0, libIdx: 0 })],
    };
    full.visits.push(secondVisit);
    const result = parseReportSnapshotObject(full);
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
  });
});

describe('VisitFlameResponse validation', () => {
  function makeFlameResponse(overrides: Partial<VisitFlameResponse> = {}): VisitFlameResponse {
    return {
      visit: {
        id: 1,
        sdkVisitId: 1,
        screen: { name: 'Home', className: 'com.example.shop.HomeActivity', kind: 'activity' },
        enterTs: 1_735_000_000_000,
        exitTs: 1_735_000_002_500,
        enteredAt: '2024-12-23T18:13:20.000Z',
        exitedAt: '2024-12-23T18:13:22.500Z',
        enterMonoNs: '1000000000000',
        exitMonoNs: '1002500000000',
        durationMs: 2500,
        ongoing: false,
        approximate: false,
        legacySdk: false,
      },
      totalSpans: 2,
      returnedSpans: 2,
      truncated: false,
      threads: ['main'],
      kinds: { lifecycle: 2 },
      tables: {
        labels: ['HomeActivity.onCreate', 'HomeActivity.onResume'],
        libraries: [{ lib: 'app', displayName: 'app', kind: 'app', thirdParty: false }],
      },
      spans: [
        makeCompactSpan({ seqId: 1, id: 1, nameIdx: 0, libIdx: 0 }),
        makeCompactSpan({ seqId: 2, id: 2, parent: 1, nameIdx: 1, libIdx: 0 }),
      ],
      perfetto: {
        ...makePerfettoOverlay(),
        exportUrl: '/api/system-trace/cap_api36_1/export.pftrace',
      },
      dbLabelsAvailable: true,
      ...overrides,
    };
  }

  it('accepts valid live (with exportUrl) and offline (without exportUrl) VisitFlameResponse payloads', () => {
    const live = makeFlameResponse();
    expect(parseVisitFlameResponse(live).ok).toBe(true);

    const offline = makeFlameResponse({ perfetto: makePerfettoOverlay() });
    expect(parseVisitFlameResponse(offline).ok).toBe(true);
  });

  it('rejects mismatched returnedSpans, out-of-bounds indices, and duplicate span ids/seqIds', () => {
    expect(parseVisitFlameResponse(makeFlameResponse({ returnedSpans: 1 })).ok).toBe(false);

    const badNameIdx = makeFlameResponse();
    badNameIdx.spans[0]!.nameIdx = 5;
    expect(parseVisitFlameResponse(badNameIdx).ok).toBe(false);

    const badLibIdx = makeFlameResponse();
    badLibIdx.spans[0]!.libIdx = 1;
    expect(parseVisitFlameResponse(badLibIdx).ok).toBe(false);

    const dupId = makeFlameResponse();
    dupId.spans[1]!.id = dupId.spans[0]!.id;
    expect(parseVisitFlameResponse(dupId).ok).toBe(false);

    const dupSeqId = makeFlameResponse();
    dupSeqId.spans[1]!.seqId = dupSeqId.spans[0]!.seqId;
    expect(parseVisitFlameResponse(dupSeqId).ok).toBe(false);
  });
});

describe('ReportSnapshotV1 rejection and invariant enforcement', () => {
  it('rejects wrong or future schemaVersion and invalid JSON / types', () => {
    for (const badVersion of [0, 2, 99, '1', null, undefined]) {
      const candidate = { ...makeMinimalSnapshot(), schemaVersion: badVersion };
      expect(reportSnapshotV1Schema.safeParse(candidate).success).toBe(false);
    }

    expect(parseReportSnapshot('{not-json')).toEqual({ ok: false, error: 'invalid JSON' });

    const badWindow = makeMinimalSnapshot({ windowStartTs: 2000, windowEndTs: 1000 });
    expect(parseReportSnapshotObject(badWindow).ok).toBe(false);

    const badId = makeMinimalSnapshot({ id: '../escape' });
    expect(parseReportSnapshotObject(badId).ok).toBe(false);
  });

  it('rejects invalid monotonic nanosecond strings', () => {
    for (const badNs of ['-1', '01', '12.34', 'abc', '9223372036854775808', '']) {
      const full = makeFullProtocol16Snapshot();
      full.visits[0]!.spans[0]!.selfNs = badNs;
      expect(parseReportSnapshotObject(full).ok, `selfNs=${badNs}`).toBe(false);
    }
  });

  it('rejects out-of-bounds nameIdx, libIdx, and methodIdx references', () => {
    const badSpanName = makeFullProtocol16Snapshot();
    badSpanName.visits[0]!.spans[0]!.nameIdx = badSpanName.tables.labels.length;
    const res1 = parseReportSnapshotObject(badSpanName);
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error).toContain('nameIdx');

    const badSpanLib = makeFullProtocol16Snapshot();
    badSpanLib.visits[0]!.spans[0]!.libIdx = badSpanLib.tables.libraries.length;
    const res2 = parseReportSnapshotObject(badSpanLib);
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error).toContain('libIdx');

    const badMethodLib = makeFullProtocol16Snapshot();
    badMethodLib.visits[0]!.methodStats!.rows[0]!.libIdx = badMethodLib.tables.libraries.length;
    const res3 = parseReportSnapshotObject(badMethodLib);
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.error).toContain('libIdx');

    const badMethodIdx = makeFullProtocol16Snapshot();
    badMethodIdx.visits[0]!.methodStats!.rows[0]!.methodIdx = badMethodIdx.tables.labels.length;
    const res4 = parseReportSnapshotObject(badMethodIdx);
    expect(res4.ok).toBe(false);
    if (!res4.ok) expect(res4.error).toContain('methodIdx');
  });

  it('rejects duplicate visit.id across visits[] and duplicate span.id / span.seqId within a visit', () => {
    const dupVisit = makeFullProtocol16Snapshot();
    dupVisit.visits.push({
      ...dupVisit.visits[0]!,
      perfetto: undefined,
      spans: [],
    });
    const resVisit = parseReportSnapshotObject(dupVisit);
    expect(resVisit.ok).toBe(false);
    if (!resVisit.ok) expect(resVisit.error).toContain('duplicate visit id');

    const dupSpanId = makeFullProtocol16Snapshot();
    dupSpanId.visits[0]!.spans[1]!.id = dupSpanId.visits[0]!.spans[0]!.id;
    const resSpanId = parseReportSnapshotObject(dupSpanId);
    expect(resSpanId.ok).toBe(false);
    if (!resSpanId.ok) expect(resSpanId.error).toContain('duplicate span id');

    const dupSpanSeq = makeFullProtocol16Snapshot();
    dupSpanSeq.visits[0]!.spans[1]!.seqId = dupSpanSeq.visits[0]!.spans[0]!.seqId;
    const resSpanSeq = parseReportSnapshotObject(dupSpanSeq);
    expect(resSpanSeq.ok).toBe(false);
    if (!resSpanSeq.ok) expect(resSpanSeq.error).toContain('duplicate span seqId');
  });

  it('enforces privacy invariants and forbids raw logcat, HTTP bodies/headers, durationsMs, and persisted exportUrl', () => {
    const rawLogcat = {
      ...makeMinimalSnapshot(),
      privacy: { ...makeMinimalSnapshot().privacy, includesRawLogcat: true },
    };
    expect(reportSnapshotV1Schema.safeParse(rawLogcat).success).toBe(false);

    const httpBodies = {
      ...makeMinimalSnapshot(),
      privacy: { ...makeMinimalSnapshot().privacy, includesHttpBodies: true },
    };
    expect(reportSnapshotV1Schema.safeParse(httpBodies).success).toBe(false);

    const unredactedHttp = {
      ...makeMinimalSnapshot(),
      privacy: { ...makeMinimalSnapshot().privacy, httpRedacted: false },
    };
    expect(reportSnapshotV1Schema.safeParse(unredactedHttp).success).toBe(false);

    // Extra `logs` stream rejected by `.strict()`
    const withLogs = {
      ...makeMinimalSnapshot(),
      streams: { ...makeMinimalSnapshot().streams, logs: [] },
    };
    expect(reportSnapshotV1Schema.safeParse(withLogs).success).toBe(false);

    // Raw `durationsMs` on ReportFrameSample rejected by `.strict()`
    const withDurations = makeFullProtocol16Snapshot();
    (withDurations.streams.frames[0] as unknown as Record<string, unknown>).durationsMs = [16.2];
    expect(reportSnapshotV1Schema.safeParse(withDurations).success).toBe(false);

    // HTTP headers/bodies on ReportHttpSummary rejected by `.strict()`
    const withHttpBody = makeFullProtocol16Snapshot();
    (withHttpBody.streams.http[0] as unknown as Record<string, unknown>).requestHeaders = [
      ['Authorization', 'Bearer secret'],
    ];
    expect(reportSnapshotV1Schema.safeParse(withHttpBody).success).toBe(false);

    // Persisted Perfetto overlay must omit `exportUrl`
    const withExportUrl = makeFullProtocol16Snapshot();
    (withExportUrl.visits[0]!.perfetto as unknown as Record<string, unknown>).exportUrl =
      '/api/system-trace/cap_api36_1/export.pftrace';
    expect(reportSnapshotV1Schema.safeParse(withExportUrl).success).toBe(false);
  });

  it('enforces byte, stream, table, total-span, and Perfetto budget caps', () => {
    // 16 MiB raw byte cap
    const hugeRaw = ' '.repeat(MAX_REPORT_BYTES + 1);
    const hugeRes = parseReportSnapshot(hugeRaw);
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) expect(hugeRes.error).toContain(String(MAX_REPORT_BYTES));

    // CPU stream cap (1,200)
    const tooManyCpu = makeMinimalSnapshot();
    tooManyCpu.streams.cpu = Array.from({ length: MAX_REPORT_CPU_SAMPLES + 1 }, (_, i) => ({
      ts: 1_735_000_000_000 + i * 500,
      percent: 10,
      percentSingleCore: 40,
      threads: 12,
    }));
    expect(parseReportSnapshotObject(tooManyCpu).ok).toBe(false);

    // Labels table cap (16,384)
    const tooManyLabels = makeMinimalSnapshot();
    tooManyLabels.tables.labels = Array.from({ length: MAX_REPORT_LABELS + 1 }, (_, i) => `lbl_${i}`);
    expect(parseReportSnapshotObject(tooManyLabels).ok).toBe(false);

    // Per-visit spans cap (5,000)
    const tooManyVisitSpans = makeFullProtocol16Snapshot();
    tooManyVisitSpans.visits[0]!.spans = Array.from({ length: MAX_REPORT_VISIT_SPANS + 1 }, (_, i) =>
      makeCompactSpan({ seqId: i + 1, id: i + 1, nameIdx: 0, libIdx: 0 }),
    );
    expect(parseReportSnapshotObject(tooManyVisitSpans).ok).toBe(false);

    // Aggregate spans across visits cap (25,000): 6 visits x 4,500 = 27,000 > 25,000
    const tooManyTotalSpans = makeFullProtocol16Snapshot();
    const visitTemplate = tooManyTotalSpans.visits[0]!;
    tooManyTotalSpans.visits = Array.from({ length: 6 }, (_, v) => ({
      ...visitTemplate,
      id: v + 1,
      sdkVisitId: v + 1,
      perfetto: undefined,
      spans: Array.from({ length: 4_500 }, (_, i) =>
        makeCompactSpan({ seqId: v * 5_000 + i + 1, id: i + 1, nameIdx: 0, libIdx: 0 }),
      ),
    }));
    const resTotalSpans = parseReportSnapshotObject(tooManyTotalSpans);
    expect(resTotalSpans.ok).toBe(false);
    if (!resTotalSpans.ok) expect(resTotalSpans.error).toContain(String(MAX_REPORT_TOTAL_SPANS));

    // Perfetto 512 KiB budget across visits
    const bloatedPerfetto = makeFullProtocol16Snapshot();
    const bigSegments = Array.from({ length: 900 }, (_, i) => ({
      startOffsetMs: i,
      durationMs: 1,
      state: 'io_wait' as const,
      rawState: 'D',
      blockedFunction: 'x'.repeat(200),
    }));
    bloatedPerfetto.visits = Array.from({ length: 4 }, (_, v) => ({
      ...visitTemplate,
      id: v + 1,
      sdkVisitId: v + 1,
      spans: [],
      perfetto: {
        ...makePerfettoOverlay(),
        threadState: {
          summary: { runningMs: 10, runnableMs: 5, sleepingMs: 100, ioWaitMs: 900 },
          truncated: false,
          segments: bigSegments,
        },
      },
    }));
    const resPerfetto = parseReportSnapshotObject(bloatedPerfetto);
    expect(resPerfetto.ok).toBe(false);
    if (!resPerfetto.ok) expect(resPerfetto.error).toContain(String(MAX_REPORT_PERFETTO_BYTES));
  });

  it('validates reportMetadataPatchSchema cleanly', () => {
    expect(reportMetadataPatchSchema.safeParse({ title: 'After fix' }).success).toBe(true);
    expect(reportMetadataPatchSchema.safeParse({ notes: 'Notes', tags: ['v2', 'perf'] }).success).toBe(true);
    expect(reportMetadataPatchSchema.safeParse({}).success).toBe(false);
    expect(reportMetadataPatchSchema.safeParse({ title: 'bad\u0000title' }).success).toBe(false);
    expect(reportMetadataPatchSchema.safeParse({ tags: Array(17).fill('a') }).success).toBe(false);
  });
});
