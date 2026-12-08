import { createElement } from 'react';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CompactReportSpan,
  ReportHttpSummary,
  ReportSnapshotV1,
  ReportTables,
  ReportVisitEntry,
  VisitFlameResponse,
} from '@lionscope/protocol/report';
import { summarizeScreenVisit } from '@lionscope/protocol/insights';
import { buildLeftHeavyFlameGraph } from '../src/lib/flameGraph.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  type TimelineFilters,
  type VisitTimelinePerfetto,
} from '../src/lib/screenVisits.ts';
import {
  buildFlameUrl,
  buildSnapshotVisitFlame,
  buildSnapshotVisitList,
  buildSnapshotVisitSummary,
  filterCompactSpans,
  formatPartialSpansLabel,
  useLiveVisitFlame,
  useSnapshotVisitFlame,
  useVisitFlame,
} from '../src/lib/visitDataAdapter.ts';
import { SpanInspectorPanel } from '../src/components/screens/SpanInspectorPanel.tsx';
import { FlameView } from '../src/components/flame/FlameView.tsx';
import type { VisitSummaryState } from '../src/hooks/useScreenVisits.ts';
import type { SystemTraceCaptureControl } from '../src/hooks/useSystemTraceCapture.ts';

const MS = 1_000_000n;

function makeTables(): ReportTables {
  return {
    labels: [
      'ProductActivity.onCreate', // 0
      'GET /api/products', // 1
      'SELECT * FROM products', // 2
      'Analytics.sync', // 3
      'Glide.loadThumb', // 4
    ],
    libraries: [
      { lib: 'app', displayName: 'app', kind: 'app', thirdParty: false }, // 0
      {
        lib: 'com.squareup.okhttp3:okhttp',
        displayName: 'okhttp',
        kind: 'third_party',
        thirdParty: true,
      }, // 1
      {
        lib: 'androidx.room:room-runtime',
        displayName: 'room-runtime',
        kind: 'androidx',
        thirdParty: true,
      }, // 2
      {
        lib: 'com.vendor.analytics:tracker',
        displayName: 'tracker',
        kind: 'third_party',
        thirdParty: true,
      }, // 3
      {
        lib: 'com.github.bumptech.glide:glide',
        displayName: 'glide',
        kind: 'third_party',
        thirdParty: true,
      }, // 4
    ],
  };
}

function makeFixtureSpans(): CompactReportSpan[] {
  return [
    {
      seqId: 101,
      id: 1,
      parent: null,
      kind: 'lifecycle',
      nameIdx: 0,
      libIdx: 0,
      thread: 'main',
      startNs: '0',
      durNs: (45n * MS).toString(),
      selfNs: (45n * MS).toString(),
      startOffsetMs: 0,
      ts: 1_700_000_000_000,
      durationMs: 45,
      selfMs: 45,
      attribution: 'causal',
      ownWork: true,
      confidence: 'measured',
      carriedOver: false,
      approximate: false,
    },
    {
      seqId: 102,
      id: 2,
      parent: null,
      kind: 'api',
      nameIdx: 1,
      libIdx: 1,
      thread: 'main',
      startNs: (10n * MS).toString(),
      durNs: (20n * MS).toString(),
      selfNs: (20n * MS).toString(),
      startOffsetMs: 10,
      ts: 1_700_000_000_010,
      durationMs: 20,
      selfMs: 20,
      attribution: 'causal',
      ownWork: true,
      confidence: 'measured',
      carriedOver: false,
      approximate: false,
      refHttp: 501,
    },
    {
      seqId: 103,
      id: 3,
      parent: null,
      kind: 'db',
      nameIdx: 2,
      libIdx: 2,
      thread: 77,
      startNs: (15n * MS).toString(),
      durNs: (8n * MS).toString(),
      selfNs: (8n * MS).toString(),
      startOffsetMs: 15,
      ts: 1_700_000_000_015,
      durationMs: 8,
      selfMs: 8,
      attribution: 'causal',
      ownWork: true,
      confidence: 'measured',
      carriedOver: false,
      approximate: false,
    },
    {
      seqId: 104,
      id: 4,
      parent: null,
      kind: 'task',
      nameIdx: 3,
      libIdx: 3,
      thread: 88,
      startNs: (25n * MS).toString(),
      durNs: (3n * MS).toString(),
      selfNs: (3n * MS).toString(),
      startOffsetMs: 25,
      ts: 1_700_000_000_025,
      durationMs: 3,
      selfMs: 3,
      attribution: 'during_visit',
      ownWork: false,
      confidence: 'approximate',
      carriedOver: false,
      approximate: true,
    },
    {
      seqId: 105,
      id: 5,
      parent: null,
      kind: 'image',
      nameIdx: 4,
      libIdx: 4,
      thread: 'main',
      startNs: (30n * MS).toString(),
      durNs: (60n * MS).toString(),
      selfNs: (60n * MS).toString(),
      startOffsetMs: 30,
      ts: 1_700_000_000_030,
      durationMs: 60,
      selfMs: 60,
      attribution: 'causal',
      ownWork: true,
      confidence: 'measured',
      carriedOver: false,
      approximate: false,
      async: true,
    },
  ];
}

function makeHttpSummary(): ReportHttpSummary {
  return {
    id: 501,
    ts: 1_700_000_000_010,
    endTs: 1_700_000_000_030,
    method: 'GET',
    url: 'https://api.example.test/products',
    state: 'complete',
    status: 200,
    headersMs: 10,
    durationMs: 20,
    requestSize: 128,
    responseSize: 4096,
    responseType: 'application/json',
    mockId: null,
    error: null,
    screen: 'Products',
    lib: 'com.squareup.okhttp3:okhttp',
  };
}

function makePerfetto(withExportUrl: boolean): VisitTimelinePerfetto {
  return {
    captureId: 'cap-1',
    apiLevel: 34,
    jankSource: 'frame_timeline',
    exportUrl: withExportUrl ? '/api/system-trace/cap-1/export.pftrace' : '',
    exportNotice: 'Includes unfiltered other-process data.',
    vsyncPeriodMs: 16.67,
    approximate: false,
    truncated: false,
    truncatedSections: [],
    window: { startOffsetMs: 0, endOffsetMs: 120 },
    frameTimeline: {
      totalFrames: 10,
      appJankFrames: 1,
      surfaceFlingerJankFrames: 0,
      otherJankFrames: 0,
      truncated: false,
      jankFrames: [],
    },
    cpuFrames: null,
    threadState: null,
    gcEvents: [],
    gcEventsTruncated: false,
    gcWaits: [],
    gcWaitsTruncated: false,
  };
}

function makeSnapshot(
  options: { truncated?: boolean; totalSpans?: number; withPerfetto?: boolean } = {},
): ReportSnapshotV1 {
  const tables = makeTables();
  const spans = makeFixtureSpans();
  const http = makeHttpSummary();
  const summary = summarizeScreenVisit({
    visit: {
      id: 12,
      screen: { name: 'Products', className: 'com.example.ProductActivity', kind: 'activity' },
      enterTs: 1_700_000_000_000,
      exitTs: 1_700_000_000_120,
      enterMonoNs: '0',
      exitMonoNs: (120n * MS).toString(),
    },
  });
  const totalSpans = options.totalSpans ?? spans.length;
  const spansTruncated = options.truncated ?? totalSpans > spans.length;

  const visit: ReportVisitEntry = {
    id: 12,
    sdkVisitId: 12,
    screen: { name: 'Products', className: 'com.example.ProductActivity', kind: 'activity' },
    enterTs: 1_700_000_000_000,
    exitTs: 1_700_000_000_120,
    enterMonoNs: '0',
    exitMonoNs: (120n * MS).toString(),
    durationMs: 120,
    ongoing: false,
    approximate: false,
    legacySdk: false,
    summary,
    totalSpans,
    spansTruncated,
    threads: ['main', 77, 88],
    kinds: { lifecycle: 1, api: 1, db: 1, task: 1, image: 1 },
    spans,
    ...(options.withPerfetto ? { perfetto: makePerfetto(true) } : {}),
  };

  return {
    schemaVersion: 1,
    id: 'rpt_test_01234567',
    title: 'Checkout baseline',
    notes: '',
    tags: ['baseline'],
    createdAt: 1_700_000_001_000,
    updatedAt: 1_700_000_001_000,
    sessionStartedAt: 1_700_000_000_000,
    windowStartTs: 1_700_000_000_000,
    windowEndTs: 1_700_000_000_120,
    durationMs: 120,
    ongoingAtCapture: false,
    environment: {
      packageName: 'com.example.shop',
      appVersion: '1.0.0',
      deviceSerial: 'emulator-5554',
      deviceModel: 'Pixel 8',
      deviceProduct: 'shiba',
      apiLevel: 34,
      isEmulator: true,
      emulatorRenderer: 'host',
      cores: 4,
      vsyncPeriodMs: 16.67,
      sdkConnected: true,
      sdkVersion: '0.14.0',
      deviceProtocolVersion: 16,
      sdkOptions: null,
      frameSource: 'sdk',
      permissions: {
        deviceControl: false,
        networkBodies: false,
        storageRead: true,
        storageWrite: false,
      },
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
      truncated: spansTruncated,
      truncatedStreams: spansTruncated ? ['spans'] : [],
      downsampledStreams: [],
      droppedSpans: 0,
      evictedSpans: 0,
      totalSpansSeen: totalSpans,
      droppedFrames: 0,
      hasPerfetto: Boolean(options.withPerfetto),
      perfettoTruncated: false,
      approximateClock: false,
      notes: [],
    },
    aggregates: {
      kpis: {
        durationMs: 120,
        renderedFrames: 7,
        jankFrames: 0,
        slowFrames: 0,
        jankPercent: 0,
        slowPercent: 0,
        meanFps: 60,
        p50FrameMs: 8,
        p90FrameMs: 12,
        p99FrameMs: 14,
        maxFrameMs: 14,
        frameIntervalMs: 16.67,
        meanCpuPercent: 20,
        peakCpuPercent: 40,
        meanPssMb: 120,
        peakPssMb: 130,
        peakJavaHeapMb: 40,
        peakNativeHeapMb: 30,
        stallCount: 0,
        totalStallMs: 0,
        worstStallMs: null,
        strictModeCount: 0,
        inflateCount: 0,
        totalInflateMs: 0,
        maxInflateMs: null,
        httpCount: 1,
        httpErrorCount: 0,
        httpFailedCount: 0,
        httpTotalDurationMs: 20,
        httpP90DurationMs: 20,
        httpTotalRequestBytes: 128,
        httpTotalResponseBytes: 4096,
        visitCount: 1,
        spanCount: totalSpans,
        mainThreadSelfMs: 65,
        thirdPartyMainThreadSelfMs: 20,
        thirdPartyMainThreadSharePercent: 30.8,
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
    tables,
    visits: [visit],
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
      http: [http],
      savedStates: [],
      transactionFailures: [],
      appStartups: [],
      crashes: [],
    },
  };
}

beforeAll(() => {
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    createPattern: vi.fn(() => null),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'middle',
    textAlign: 'left',
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('visitDataAdapter: live vs offline snapshot parity (#138)', () => {
  it('formats Partial (N of M spans) indicator accurately', () => {
    expect(formatPartialSpansLabel(5000, 12345, true)).toBe('Partial (5000 of 12345 spans)');
    expect(formatPartialSpansLabel(200, 200, false)).toBeNull();
    expect(formatPartialSpansLabel(100, 500, false)).toBe('Partial (100 of 500 spans)');
    expect(buildFlameUrl(12)).toBe('/api/screens/visits/12/flame');
  });

  it('filters snapshot spans offline across all TimelineFilters with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const snapshot = makeSnapshot({ truncated: true, totalSpans: 5200, withPerfetto: true });

    const baseFlame = buildSnapshotVisitFlame(snapshot, 12)!;
    expect(baseFlame).not.toBeNull();
    expect(baseFlame.truncated).toBe(true);
    expect(baseFlame.totalSpans).toBe(5200);
    expect(baseFlame.returnedSpans).toBe(5);
    // Offline snapshot defensively strips live exportUrl
    expect(baseFlame.perfetto?.exportUrl).toBeUndefined();
    expect(baseFlame.http).toHaveLength(1);

    const runFilter = (partial: Partial<TimelineFilters>) =>
      filterCompactSpans(baseFlame.spans, baseFlame.tables, {
        ...DEFAULT_TIMELINE_FILTERS,
        ...partial,
      }).map((s) => s.id);

    expect(runFilter({ kind: 'db' })).toEqual([3]);
    expect(runFilter({ thread: 'main' })).toEqual([1, 2, 5]);
    expect(runFilter({ thread: 'background' })).toEqual([3, 4]);
    expect(runFilter({ thread: 77 })).toEqual([3]);
    expect(runFilter({ thirdPartyOnly: true })).toEqual([2, 3, 4, 5]);
    expect(runFilter({ minDurationMs: 20 })).toEqual([1, 2, 5]);
    expect(runFilter({ lib: 'room' })).toEqual([3]);
    expect(runFilter({ lib: 'TRACKER' })).toEqual([4]);
    expect(runFilter({ includeBackground: false })).toEqual([1, 2, 3, 5]);

    const visitList = buildSnapshotVisitList(snapshot);
    expect(visitList).toHaveLength(1);
    expect(visitList[0]!.id).toBe(12);
    expect(visitList[0]!.spanCount).toBe(5200);

    const visitSummary = buildSnapshotVisitSummary(snapshot, 12);
    expect(visitSummary).not.toBeNull();
    expect(visitSummary!.bodiesAvailable).toBe(false);
    expect(visitSummary!.perfetto?.exportUrl).toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('includes unlinked wall-clock HTTP exchanges in buildSnapshotVisitSummary while excluding other-visit linked requests (WARN-002)', () => {
    const snapshot = makeSnapshot();
    const unlinkedInWindow: ReportHttpSummary = {
      ...makeHttpSummary(),
      id: 502,
      ts: 1_700_000_000_050,
      url: 'https://api.example.test/unlinked-in-visit',
    };
    const outsideWindow: ReportHttpSummary = {
      ...makeHttpSummary(),
      id: 503,
      ts: 1_700_000_000_250,
      url: 'https://api.example.test/after-visit',
    };
    const linkedToOtherVisit: ReportHttpSummary = {
      ...makeHttpSummary(),
      id: 504,
      ts: 1_700_000_000_060,
      url: 'https://api.example.test/other-visit-owned',
    };
    const otherVisit: ReportVisitEntry = {
      ...snapshot.visits[0]!,
      id: 13,
      sdkVisitId: 13,
      enterTs: 1_700_000_000_200,
      exitTs: 1_700_000_000_400,
      spans: [
        {
          ...snapshot.visits[0]!.spans[1]!,
          seqId: 202,
          id: 99,
          refHttp: 504,
        },
      ],
    };
    const enrichedSnapshot: ReportSnapshotV1 = {
      ...snapshot,
      visits: [snapshot.visits[0]!, otherVisit],
      streams: {
        ...snapshot.streams,
        http: [outsideWindow, linkedToOtherVisit, unlinkedInWindow, snapshot.streams.http[0]!],
      },
    };

    const summary = buildSnapshotVisitSummary(enrichedSnapshot, 12)!;
    // Should contain linked #501 + unlinked wall-clock #502, sorted by ts, excluding #503 (outside) & #504 (linked to visit 13)
    expect(summary.requests.map((r) => r.id)).toEqual([501, 502]);
    expect(summary.requestsTotal).toBe(2);
  });

  it('produces identical hydrated spans and Left-Heavy graphs across live and offline adapters', async () => {
    const snapshot = makeSnapshot({ truncated: true, totalSpans: 8400, withPerfetto: true });
    const offlineFlamePayload = buildSnapshotVisitFlame(snapshot, 12)!;
    const livePayload: VisitFlameResponse = {
      ...offlineFlamePayload,
      perfetto: makePerfetto(true),
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(livePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const filters: TimelineFilters = {
      ...DEFAULT_TIMELINE_FILTERS,
      thirdPartyOnly: true,
    };

    const { result: liveResult } = renderHook(() =>
      useLiveVisitFlame({ visitId: 12, enabled: true, filters, bodiesAvailable: true }),
    );
    await waitFor(() => expect(liveResult.current.status).toBe('ready'));

    const { result: snapshotResult } = renderHook(() =>
      useSnapshotVisitFlame({ snapshot, visitId: 12, filters }),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/screens/visits/12/flame',
      expect.objectContaining({ method: 'GET' }),
    );

    // Identical filtered spans, hydrated items, partial indicator, and Left-Heavy flame output
    expect(liveResult.current.partialLabel).toBe('Partial (5 of 8400 spans)');
    expect(snapshotResult.current.partialLabel).toBe('Partial (5 of 8400 spans)');
    expect(liveResult.current.spans).toEqual(snapshotResult.current.spans);

    const liveGraph = buildLeftHeavyFlameGraph(
      liveResult.current.filteredSpans,
      liveResult.current.data!.tables,
    );
    const snapGraph = buildLeftHeavyFlameGraph(
      snapshotResult.current.filteredSpans,
      snapshotResult.current.data!.tables,
    );
    expect(liveGraph.symbols).toEqual(snapGraph.symbols);
    expect(liveGraph.asyncSpans).toEqual(snapGraph.asyncSpans);

    // Capabilities differ strictly for live-only actions
    expect(liveResult.current.capabilities).toEqual({
      mode: 'live',
      isOffline: false,
      canOpenInNetwork: true,
      canCapturePerfetto: true,
      canExportPerfetto: true,
      bodiesAvailable: true,
    });
    expect(snapshotResult.current.capabilities).toEqual({
      mode: 'snapshot',
      isOffline: true,
      canOpenInNetwork: false,
      canCapturePerfetto: false,
      canExportPerfetto: false,
      bodiesAvailable: false,
    });

    // Unified useVisitFlame switches cleanly in snapshot mode with zero additional fetch calls
    const { result: unifiedSnap } = renderHook(() =>
      useVisitFlame({ mode: 'snapshot', snapshot, visitId: 12 }, filters),
    );
    expect(unifiedSnap.current.status).toBe('ready');
    expect(unifiedSnap.current.spans).toEqual(snapshotResult.current.spans);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Offline action hiding in SpanInspectorPanel and FlameView (#138)', () => {
  const noopCaptureControl: SystemTraceCaptureControl = {
    phase: 'idle',
    error: null,
    needsTraceProcessorConfirm: false,
    start: async () => {},
    stop: async () => {},
    confirmTraceProcessorDownload: async () => {},
    clearError: () => {},
  };

  it('hides Open in Network, Capture Perfetto, and Export .pftrace when viewing offline snapshots', () => {
    const snapshotWithTrace = makeSnapshot({ withPerfetto: true });
    const visitItem = buildSnapshotVisitList(snapshotWithTrace)[0]!;
    const summaryData = buildSnapshotVisitSummary(snapshotWithTrace, 12)!;
    const summaryWithLiveUrl = {
      ...summaryData,
      perfetto: makePerfetto(true),
    };
    const summaryWithoutTrace = {
      ...summaryData,
      perfetto: undefined,
    };

    const { result: snapState } = renderHook(() =>
      useSnapshotVisitFlame({ snapshot: snapshotWithTrace, visitId: 12 }),
    );
    const spans = snapState.current.allSpans;

    const liveSummaryState: VisitSummaryState = {
      status: 'ready',
      data: summaryWithLiveUrl,
      error: null,
      reload: () => {},
    };

    // 1. Live mode: Open in Network + Export .pftrace are visible
    const { rerender } = render(
      createElement(SpanInspectorPanel, {
        visit: visitItem,
        summaryState: liveSummaryState,
        spans,
        selectedSpanId: 2, // API span with linked HTTP exchange
        bodiesAvailable: true,
        deviceApiLevel: 34,
        canCaptureTrace: true,
        captureControl: noopCaptureControl,
        timelinePerfetto: makePerfetto(true),
        offline: false,
        unparentedMainApiIds: new Set([2]),
        onSelectSpan: () => {},
        onInspectHttp: () => {},
        onOpenInNetwork: () => {},
      }),
    );

    expect(screen.getByRole('button', { name: 'Open in Network' })).toBeTruthy();
    expect(screen.getByText('Unparented API')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Visit summary' }));
    expect(screen.getByRole('button', { name: /Export \.pftrace/i })).toBeTruthy();

    // 2. Offline mode with embedded trace: hides Open in Network AND Export .pftrace
    rerender(
      createElement(SpanInspectorPanel, {
        visit: visitItem,
        summaryState: liveSummaryState,
        spans,
        selectedSpanId: 2,
        bodiesAvailable: true,
        deviceApiLevel: 34,
        canCaptureTrace: true,
        captureControl: noopCaptureControl,
        timelinePerfetto: makePerfetto(true),
        offline: true,
        unparentedMainApiIds: new Set([2]),
        onSelectSpan: () => {},
        onInspectHttp: () => {},
        onOpenInNetwork: () => {},
      }),
    );

    expect(screen.queryByRole('button', { name: /Export \.pftrace/i })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Span detail' }));
    expect(screen.queryByRole('button', { name: 'Open in Network' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Inspect HTTP detail' })).toBeTruthy();
    expect(screen.getByText('Not stored in offline report snapshots')).toBeTruthy();

    // 3. Offline mode without trace: hides Capture trace button (whereas live shows it)
    const noTraceSummaryState: VisitSummaryState = {
      status: 'ready',
      data: summaryWithoutTrace,
      error: null,
      reload: () => {},
    };

    rerender(
      createElement(SpanInspectorPanel, {
        visit: visitItem,
        summaryState: noTraceSummaryState,
        spans,
        selectedSpanId: 2,
        bodiesAvailable: false,
        deviceApiLevel: 34,
        canCaptureTrace: true,
        captureControl: noopCaptureControl,
        offline: true,
        onSelectSpan: () => {},
        onInspectHttp: () => {},
        onOpenInNetwork: () => {},
      }),
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Visit summary' }));
    expect(screen.queryByRole('button', { name: /Capture trace/i })).toBeNull();

    // Contrast: live mode without trace DOES show Capture trace
    rerender(
      createElement(SpanInspectorPanel, {
        visit: visitItem,
        summaryState: noTraceSummaryState,
        spans,
        selectedSpanId: 2,
        bodiesAvailable: false,
        deviceApiLevel: 34,
        canCaptureTrace: true,
        captureControl: noopCaptureControl,
        offline: false,
        onSelectSpan: () => {},
        onInspectHttp: () => {},
        onOpenInNetwork: () => {},
      }),
    );
    expect(screen.getByRole('button', { name: /Capture trace/i })).toBeTruthy();
  });

  it('hides Export .pftrace in FlameView for offline snapshots and shows it for live sessions', () => {
    const snapshot = makeSnapshot({ withPerfetto: true });
    const { result: snapState } = renderHook(() => useSnapshotVisitFlame({ snapshot, visitId: 12 }));

    const { rerender } = render(
      createElement(FlameView, {
        flameState: snapState.current,
        filters: DEFAULT_TIMELINE_FILTERS,
        onFiltersChange: () => {},
        selectedSpanId: null,
        onSelectSpan: () => {},
      }),
    );
    expect(screen.queryByRole('button', { name: /Export \.pftrace/i })).toBeNull();

    const liveState = {
      ...snapState.current,
      mode: 'live' as const,
      data: {
        ...snapState.current.data!,
        perfetto: makePerfetto(true),
      },
      capabilities: {
        mode: 'live' as const,
        isOffline: false,
        canOpenInNetwork: true,
        canCapturePerfetto: true,
        canExportPerfetto: true,
        bodiesAvailable: true,
      },
    };
    rerender(
      createElement(FlameView, {
        flameState: liveState,
        filters: DEFAULT_TIMELINE_FILTERS,
        onFiltersChange: () => {},
        selectedSpanId: null,
        onSelectSpan: () => {},
      }),
    );
    expect(screen.getByRole('button', { name: /Export \.pftrace/i })).toBeTruthy();
  });
});
