import { adaptLiveVisit } from '../src/ui/waterfall/liveVisit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within, waitFor } from '@testing-library/react';
import {
  classifyCpuFramePhaseGroup,
  classifySummaryPhaseName,
  computeCpuFrameSegments,
  computeThreadStateBreakdown,
  formatConfidenceValue,
  formatTruncatedSections,
  isPerfettoApiSupported,
  isSafeExportUrl,
  isSectionTruncated,
  shortGcKind,
  summarizeTopIoWait,
  triggerPftraceExport,
} from '../src/lib/perfettoTimeline.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  type PerfettoJankSource,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type ScreenVisitTimelineResponse,
  type VisitTimelinePerfetto,
} from '../src/lib/screenVisits.ts';
import type { VisitSummaryState, VisitTimelineState } from '../src/hooks/useScreenVisits.ts';
import { useSystemTraceCapture } from '../src/hooks/useSystemTraceCapture.ts';
import { VisitFindings } from '../src/components/screens/VisitFindings.tsx';
import { LiveVisitWaterfall } from '../src/components/screens/LiveVisitWaterfall.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_VISIT: ScreenVisitListItem = {
  id: 14,
  sdkVisitId: 4,
  screen: {
    name: 'home_tab',
    className: 'io.github.risyadul.lionscope.sample.HomeFragment',
    kind: 'fragment',
  },
  enterTs: 1_800_000_000_000,
  exitTs: 1_800_000_000_640,
  enteredAt: '2026-12-05T07:22:08.412Z',
  exitedAt: '2026-12-05T07:22:09.052Z',
  enterMonoNs: '1000000000',
  exitMonoNs: '1640000000',
  durationMs: 640,
  ongoing: false,
  approximate: false,
  legacySdk: false,
  headline: 'Ready 412 ms (measured) · 118 ms blocked · 3 janky frames',
  timeToReadyMs: 412,
  timeToReadyConfidence: 'measured',
  blockedMs: 118,
  jankPercent: 7.9,
  requestCount: 1,
  dbQueryCount: 1,
  spanCount: 4,
};

function makeBaseSummary(overrides: Partial<ScreenVisitSummaryResponse> = {}): ScreenVisitSummaryResponse {
  return {
    visit: {
      id: 14,
      sdkVisitId: 4,
      screen: {
        name: 'home_tab',
        className: 'io.github.risyadul.lionscope.sample.HomeFragment',
        kind: 'fragment',
      },
      screenName: 'home_tab',
      enterTs: 1_800_000_000_000,
      exitTs: 1_800_000_000_640,
      enteredAt: '2026-12-05T07:22:08.412Z',
      exitedAt: '2026-12-05T07:22:09.052Z',
      enterMonoNs: '1000000000',
      exitMonoNs: '1640000000',
      durationMs: 640,
      ongoing: false,
      legacySdk: false,
      approximate: false,
    },
    headline: 'Ready 412 ms (measured) · 118 ms blocked · 3 janky frames',
    timeToReady: {
      ms: 412,
      method: 'lionscope_report_fully_drawn',
      confidence: 'measured',
      sources: ['sdk_fully_drawn'],
      headline: 'Ready in 412 ms',
      notes: [],
    },
    mainThreadBlocked: {
      blockedMs: 118,
      stallCount: 2,
      worstStallMs: 84,
      debuggerStallCount: 0,
      topCulprit: 'HomeFeedDao.loadCachedFeed',
      mainThreadSpanMs: 140,
      longestMainThreadSpan: {
        name: 'HomeFeedDao.loadCachedFeed',
        kind: 'db',
        lib: 'androidx.room:room-runtime',
        thirdParty: false,
        ms: 84,
      },
      threadState: {
        runningMs: 280,
        runnableMs: 52,
        ioWaitMs: 68,
        sleepingMs: 240,
      },
      confidence: 'measured',
      sources: ['sdk_stalls', 'sdk_spans', 'perfetto_thread_state'],
      headline: '118 ms blocked',
      notes: [],
    },
    topLibraries: {
      available: true,
      totalMainThreadSelfMs: 140,
      libraries: [
        {
          lib: 'androidx.room:room-runtime',
          thirdParty: false,
          selfMs: 84,
          sharePercent: 60,
          inclusiveMs: 84,
          spanCount: 1,
          topSpan: { name: 'HomeFeedDao.loadCachedFeed', kind: 'db', selfMs: 84, inclusiveMs: 84 },
        },
      ],
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: 'Top library androidx.room',
      notes: [],
    },
    network: {
      requestCount: 1,
      completedCount: 1,
      failedCount: 0,
      pendingCount: 0,
      errorStatusCount: 0,
      mockedCount: 0,
      startupCount: 0,
      carriedOverCount: 0,
      totalDurationMs: 120,
      maxDurationMs: 120,
      totalRequestBytes: 300,
      totalResponseBytes: 4096,
      thirdPartyRequestCount: 0,
      thirdPartyDurationMs: 0,
      byLibrary: [],
      confidence: 'measured',
      sources: ['sdk_http'],
      headline: '1 request',
      notes: [],
    },
    db: {
      available: true,
      queryCount: 1,
      mainThreadCount: 1,
      mainThreadMs: 84,
      backgroundCount: 0,
      backgroundMs: 0,
      duringVisitBackgroundCount: 0,
      totalMs: 84,
      maxMs: 84,
      slowestQuery: {
        name: 'SELECT * FROM feed_items',
        ms: 84,
        thread: 'main',
        lib: 'androidx.room:room-runtime',
        thirdParty: false,
      },
      byLibrary: [],
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: '1 query',
      notes: [],
    },
    inflation: {
      count: 1,
      totalMs: 46,
      maxMs: 46,
      slowestLayout: 'fragment_home.xml',
      byLibrary: [],
      confidence: 'measured',
      sources: ['sdk_inflates'],
      headline: '1 inflate',
      notes: [],
    },
    jank: {
      totalFrames: 38,
      jankFrames: 3,
      slowFrames: 3,
      jankPercent: 7.9,
      appJankFrames: 2,
      surfaceFlingerJankFrames: 1,
      otherJankFrames: 0,
      appJankPercent: 5.3,
      surfaceFlingerDominates: false,
      slowCpuFrames: null,
      vsyncPeriodMs: 16.67,
      dominantStage: null,
      slowFramePhases: [],
      confidence: 'measured',
      sources: ['perfetto_frame_timeline'],
      headline: '7.9% jank (2 app, 1 SF)',
      notes: [],
    },
    gc: {
      available: true,
      count: 2,
      totalMs: 19,
      maxMs: 12,
      pauseMs: 4,
      freedBytes: 4_194_304,
      confidence: 'measured',
      sources: ['perfetto_gc'],
      headline: '2 GC events',
      notes: [],
    },
    asyncWork: {
      spanCount: 0,
      imageCount: 0,
      wallMs: 0,
      totalDurationMs: 0,
      maxDurationMs: null,
      duringVisitCount: 0,
      slowestSpan: null,
      byLibrary: [],
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: 'No async image or task spans recorded during this visit',
      notes: [],
    },
    backgroundWork: {
      spanCount: 0,
      totalSpanMs: 0,
      byLibrary: [],
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: '0 background spans',
      notes: [],
    },
    carriedOverSpans: { count: 0, totalMs: 0, spans: [] },
    overhead: { calls: 4, probeNsPerCall: 200, lowerBoundMs: 0.001 },
    findings: [],
    notes: [],
    requestsTotal: 0,
    requestsTruncated: false,
    requests: [],
    methodStats: null,
    bodiesAvailable: true,
    dbLabelsAvailable: true,
    perfetto: {
      captureId: 'cap_api36_1',
      apiLevel: 36,
      jankSource: 'frame_timeline',
      approximate: false,
      truncated: false,
      truncatedSections: [],
      vsyncPeriodMs: 16.67,
      window: {
        startOffsetMs: 0,
        endOffsetMs: 640,
      },
      exportUrl: '/api/system-trace/cap_api36_1/export.pftrace',
      exportNotice:
        'Export appends Lionscope tracks to the device trace and includes unfiltered other-process data (sched, binder, system_server).',
    },
    ...overrides,
  };
}

function makeBaseTimelinePerfetto(overrides: Partial<VisitTimelinePerfetto> = {}): VisitTimelinePerfetto {
  return {
    captureId: 'cap_api36_1',
    apiLevel: 36,
    jankSource: 'frame_timeline',
    vsyncPeriodMs: 16.67,
    approximate: false,
    truncated: false,
    truncatedSections: [],
    window: {
      startOffsetMs: 0,
      endOffsetMs: 640,
    },
    exportUrl: '/api/system-trace/cap_api36_1/export.pftrace',
    exportNotice:
      'Export appends Lionscope tracks to the device trace and includes unfiltered other-process data (sched, binder, system_server).',
    frameTimeline: {
      totalFrames: 38,
      appJankFrames: 2,
      surfaceFlingerJankFrames: 1,
      otherJankFrames: 0,
      truncated: false,
      jankFrames: [
        {
          token: '1042',
          monoNs: '1120000000',
          startOffsetMs: 120,
          durationMs: 36,
          jankType: 'App Deadline Missed',
          presentType: 'Late Present',
          appJank: true,
          sfJank: false,
          category: 'app',
        },
        {
          token: '1051',
          monoNs: '1310000000',
          startOffsetMs: 310,
          durationMs: 28,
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
        monoNs: '1210000000',
        startOffsetMs: 210,
        durationMs: 12,
        pauseMs: 3.2,
        kind: 'Young concurrent copying GC',
        freedBytes: 2_621_440,
      },
      {
        monoNs: '1460000000',
        startOffsetMs: 460,
        durationMs: 7,
        pauseMs: 0.8,
        kind: 'Alloc concurrent copying GC',
        freedBytes: 1_572_864,
      },
    ],
    gcEventsTruncated: false,
    gcWaits: [],
    gcWaitsTruncated: false,
    threadState: {
      summary: {
        runningMs: 280,
        runnableMs: 52,
        ioWaitMs: 68,
        sleepingMs: 240,
      },
      truncated: false,
      segments: [
        { startOffsetMs: 0, durationMs: 140, state: 'running', rawState: 'Running' },
        {
          startOffsetMs: 140,
          durationMs: 48,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'ext4_sync_file',
        },
        { startOffsetMs: 188, durationMs: 32, state: 'runnable', rawState: 'R' },
        {
          startOffsetMs: 220,
          durationMs: 20,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'ext4_sync_file',
        },
        { startOffsetMs: 240, durationMs: 240, state: 'sleeping', rawState: 'S' },
      ],
    },
    ...overrides,
  };
}

function makeSummaryState(data: ScreenVisitSummaryResponse): VisitSummaryState {
  return {
    status: 'ready',
    data,
    error: null,
    reload: () => {},
  };
}

function makeTimelineState(
  perfetto: VisitTimelinePerfetto | null = makeBaseTimelinePerfetto(),
): VisitTimelineState {
  const data: ScreenVisitTimelineResponse = {
    visit: SAMPLE_VISIT,
    totalSpans: 1,
    matchedSpans: 1,
    returnedSpans: 1,
    limit: 100,
    hasMore: false,
    nextCursor: null,
    threads: ['main'],
    kinds: { db: 1 },
    spans: [
      {
        seqId: 1,
        id: 101,
        parent: null,
        kind: 'db',
        name: 'HomeFeedDao.loadCachedFeed',
        lib: 'androidx.room:room-runtime',
        thirdParty: false,
        thread: 'main',
        startNs: '1092000000',
        durNs: '84000000',
        startOffsetMs: 92,
        ts: 1_800_000_000_092,
        startedAt: '2026-12-05T07:22:08.504Z',
        durationMs: 84,
        selfMs: 84,
        attribution: 'main_thread',
        ownWork: true,
        confidence: 'measured',
        carriedOver: false,
        approximate: false,
      },
    ],
    bodiesAvailable: true,
    dbLabelsAvailable: true,
    ...(perfetto !== null ? { perfetto } : {}),
  };
  return {
    status: 'ready',
    isRefetching: false,
    data,
    spans: data.spans,
    pageCount: 1,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMoreError: null,
    loadMore: async () => null,
    reload: () => {},
  };
}

describe('perfettoTimeline pure helpers', () => {
  it('gates Perfetto support strictly at API 29+', () => {
    expect(isPerfettoApiSupported(28)).toBe('too_low');
    expect(isPerfettoApiSupported(21)).toBe('too_low');
    expect(isPerfettoApiSupported(29)).toBe('supported');
    expect(isPerfettoApiSupported(36)).toBe('supported');
    expect(isPerfettoApiSupported(null)).toBe('unknown');
    expect(isPerfettoApiSupported(undefined)).toBe('unknown');
    expect(isPerfettoApiSupported(0)).toBe('unknown');
    expect(isPerfettoApiSupported(Number.NaN)).toBe('unknown');
  });

  it('validates same-origin export URLs and rejects traversal or external hosts', () => {
    expect(isSafeExportUrl('/api/system-trace/cap_123-abc/export.pftrace')).toBe(true);
    expect(isSafeExportUrl('https://evil.example/api/system-trace/cap_1/export.pftrace')).toBe(false);
    expect(isSafeExportUrl('/api/system-trace/../etc/export.pftrace')).toBe(false);
    expect(isSafeExportUrl('/api/system-trace/cap_1/export.pftrace?x=1')).toBe(false);
    expect(isSafeExportUrl('')).toBe(false);
    expect(isSafeExportUrl(null)).toBe(false);
  });

  it('triggers a native anchor download only for safe export URLs', () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    expect(triggerPftraceExport('javascript:alert(1)', 'bad')).toBe(false);
    expect(clickSpy).not.toHaveBeenCalled();

    expect(triggerPftraceExport('/api/system-trace/cap_99/export.pftrace', 'cap_99')).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('a[download="lionscope-cap_99.pftrace"]')).toBeNull();
  });

  it('formats truncated sections, checks memory_cap wildcard, and prefixes approximate values', () => {
    expect(formatTruncatedSections([])).toBe('');
    expect(formatTruncatedSections(['thread_states', 'gc', 'memory_cap'])).toBe(
      'thread states, GC, 8 MB memory cap',
    );
    expect(isSectionTruncated(['memory_cap'], ['gc'])).toBe(true);
    expect(isSectionTruncated(['slices'], ['gc'])).toBe(false);
    expect(isSectionTruncated(['slices'], ['slices', 'cpu_frames'])).toBe(true);
    expect(isSectionTruncated(undefined, ['gc'])).toBe(false);

    expect(formatConfidenceValue('412 ms', 'measured')).toBe('412 ms');
    expect(formatConfidenceValue('412 ms', 'approximate')).toBe('~412 ms');
    expect(formatConfidenceValue('~412 ms', 'approximate')).toBe('~412 ms');
    expect(formatConfidenceValue('n/a', 'approximate')).toBe('n/a');
  });

  it('computes thread-state percentages, CPU phase segments, GC labels, bar positions, and top IO wait', () => {
    const breakdown = computeThreadStateBreakdown({
      runningMs: 250,
      runnableMs: 50,
      ioWaitMs: 100,
      sleepingMs: 100,
    });
    expect(breakdown.totalMs).toBe(500);
    expect(breakdown.rows.map((r) => [r.key, Math.round(r.pct)])).toEqual([
      ['running', 50],
      ['runnable', 10],
      ['io_wait', 20],
      ['sleeping', 20],
    ]);

    const zeroBreakdown = computeThreadStateBreakdown({
      runningMs: -1,
      runnableMs: 0,
      ioWaitMs: 0,
      sleepingMs: 0,
    });
    expect(zeroBreakdown.totalMs).toBe(0);
    expect(zeroBreakdown.rows.every((r) => r.pct === 0)).toBe(true);

    expect(classifyCpuFramePhaseGroup({ thread: 'render', normalizedPhase: 'DrawFrame' })).toBe('render');
    expect(classifyCpuFramePhaseGroup({ thread: 'ui', normalizedPhase: 'inflate' })).toBe('inflate');
    expect(classifyCpuFramePhaseGroup({ thread: 'ui', normalizedPhase: 'Choreographer#doFrame' })).toBe('ui');
    expect(classifySummaryPhaseName('dequeueBuffer')).toBe('render');
    expect(classifySummaryPhaseName('LayoutInflater.inflate')).toBe('inflate');
    expect(classifySummaryPhaseName('RV OnBindView')).toBe('ui');

    const segments = computeCpuFrameSegments({
      frameId: 77,
      monoNs: '1',
      startOffsetMs: 50,
      durationMs: 40,
      phases: [
        {
          name: 'Choreographer#doFrame 77',
          normalizedPhase: 'Choreographer#doFrame',
          thread: 'ui',
          startOffsetMs: 50,
          durationMs: 10,
        },
        { name: 'inflate', normalizedPhase: 'inflate', thread: 'ui', startOffsetMs: 60, durationMs: 20 },
        {
          name: 'DrawFrame 77',
          normalizedPhase: 'DrawFrame',
          thread: 'render',
          startOffsetMs: 80,
          durationMs: 10,
        },
      ],
    });
    expect(segments.map((s) => [s.group, Math.round(s.widthPct)])).toEqual([
      ['ui', 25],
      ['inflate', 50],
      ['render', 25],
    ]);

    expect(shortGcKind('Young concurrent copying GC')).toBe('Young CC');
    expect(shortGcKind('Concurrent copying GC')).toBe('CC GC');
    expect(shortGcKind('Explicit GC')).toBe('Explicit');
    expect(shortGcKind('CustomLongCollectorName')).toBe('CustomLongC…');

    expect(
      summarizeTopIoWait([
        {
          startOffsetMs: 0,
          durationMs: 20,
          state: 'running',
          rawState: 'Running',
          blockedFunction: 'sched',
        },
        {
          startOffsetMs: 20,
          durationMs: 12,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'ext4_sync_file',
        },
        {
          startOffsetMs: 40,
          durationMs: 18,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'ext4_sync_file',
        },
        {
          startOffsetMs: 70,
          durationMs: 15,
          state: 'io_wait',
          rawState: 'D',
          blockedFunction: 'f2fs_sync_file',
        },
      ]),
    ).toEqual({ fn: 'ext4_sync_file', ms: 30 });
  });
});

describe('useSystemTraceCapture hook', () => {
  it('makes zero unsolicited requests on mount and supports start, stop, download confirmation, and errors', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const onCaptured = vi.fn();

    const { result } = renderHook(() => useSystemTraceCapture({ onCaptured }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, recording: true }), { status: 200 }),
    );
    await act(async () => {
      await result.current.start();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/system-trace/start',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(result.current.phase).toBe('recording');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, capture: { parseStatus: 'trace_processor_unconfirmed' } }), {
        status: 200,
      }),
    );
    await act(async () => {
      await result.current.stop();
    });
    expect(result.current.phase).toBe('idle');
    expect(result.current.needsTraceProcessorConfirm).toBe(true);
    expect(onCaptured).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await act(async () => {
      await result.current.confirmTraceProcessorDownload();
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/system-trace/trace-processor/download',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-Lionscope-Settings': '1' }),
      }),
    );
    expect(result.current.needsTraceProcessorConfirm).toBe(false);
    expect(onCaptured).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'traced_disabled on device' }), { status: 400 }),
    );
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.phase).toBe('idle');
    expect(result.current.error).toBe('traced_disabled on device');
  });
});

describe('Perfetto overlays in VisitFindings and LiveVisitWaterfall (#90)', () => {
  it('renders API 31+ summary sections, non-red IO wait row, and working Export .pftrace button', async () => {
    const onExport = vi.fn();
    const data = makeBaseSummary();
    const { container } = render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(data)}
        timelinePerfetto={makeBaseTimelinePerfetto()}
        deviceApiLevel={36}
        canCaptureTrace={true}
        onExportPerfetto={onExport}
        onSelectHttp={() => {}}
      />,
    );

    expect(screen.getByText('Perfetto trace')).toBeTruthy();
    expect(screen.getByText('API 36')).toBeTruthy();
    expect(screen.getByText(/unfiltered other-process data/i)).toBeTruthy();

    const exportBtn = screen.getByRole('button', { name: /Export \.pftrace/i });
    expect(exportBtn.getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.click(exportBtn);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    fireEvent.click(cancel);
    expect(onExport).not.toHaveBeenCalled();
    fireEvent.click(exportBtn);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Export .pftrace' }));
    expect(onExport).toHaveBeenCalledWith('/api/system-trace/cap_api36_1/export.pftrace', 'cap_api36_1');

    // Main thread state bar + table with explicit IO wait row and kernel fn
    expect(screen.getByText('Main thread state · Perfetto')).toBeTruthy();
    const ioRow = container.querySelector('tr[data-state="io_wait"]');
    expect(ioRow).not.toBeNull();
    expect(ioRow?.querySelector('.sv-swatch--io_wait')).not.toBeNull();
    expect(screen.getByText('ext4_sync_file')).toBeTruthy();

    // GC section
    expect(screen.getByText('Garbage collection · Perfetto')).toBeTruthy();
    expect(screen.getByText(/4(\.0+)?\s*(MB|MiB)/i)).toBeTruthy();
  });

  function liveView(
    timelineState: VisitTimelineState,
    summary: ScreenVisitSummaryResponse | null = null,
    visit: ScreenVisitListItem | null = SAMPLE_VISIT,
  ) {
    return (
      <LiveVisitWaterfall
        visit={visit}
        summary={summary}
        timelineState={timelineState}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />
    );
  }

  it('fits carried-in and late steps on the trace ruler and restores them after zoom', () => {
    const timeline = makeTimelineState();
    const base = timeline.spans[0]!;
    timeline.spans = [
      { ...base, startOffsetMs: -100, durationMs: 50, carriedOver: true },
      { ...base, id: 102, startOffsetMs: 800, durationMs: 100, carriedOver: true },
    ];
    const { container } = render(liveView(timeline));
    const check = () => {
      expect(screen.getByText('-0.1 s')).toBeTruthy();
      expect(screen.getByText('0.9 s')).toBeTruthy();
      for (const id of [101, 102])
        expect(container.querySelector(`[data-span-id="${id}"] .h-3 > .inset-y-0`)).toBeTruthy();
    };
    check();
    fireEvent.click(screen.getAllByRole('treeitem')[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom to this step' }));
    expect(container.querySelector('[data-span-id="102"] .h-3 > .inset-y-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the whole visit' }));
    check();
  });

  it('keeps trace markers without empty tree, inspector or step controls and omits empty stats', () => {
    const summary = makeBaseSummary({ methodStats: { truncated: false, rows: [] } });
    const { container, rerender } = render(liveView({ ...makeTimelineState(), spans: [] }, summary));
    expect(container.querySelector('[data-strip="frame-timeline"] button')).toBeTruthy();
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.queryByText('Selected step')).toBeNull();
    expect(screen.queryByLabelText('Find a step by name or library')).toBeNull();
    expect(screen.queryByText('Time per function')).toBeNull();
    rerender(liveView({ ...makeTimelineState(null), spans: [] }, summary));
    expect(container.querySelector('.report-panel')).toBeNull();
    expect(screen.getByText('No steps recorded for this selection.')).toBeTruthy();
  });

  it('uses only matching list readiness until the authoritative summary arrives', () => {
    const timeline = makeTimelineState(null);
    const data = timeline.data!;
    const parent = { ...timeline.spans[0]!, attribution: 'causal' as const, startOffsetMs: 0 };
    timeline.spans = [
      parent,
      { ...parent, id: 102, parent: 101, startOffsetMs: 10, durationMs: 40, selfMs: 40 },
      { ...parent, id: 103, startOffsetMs: 1900, durationMs: 100 },
    ];
    const fallback = adaptLiveVisit(data, timeline.spans, null, SAMPLE_VISIT);
    expect(fallback.visit.timeToReadyConfidence).toBe('measured');
    expect(fallback.spans[0]?.waitingMs).toBeGreaterThan(0);
    expect(
      adaptLiveVisit(data, timeline.spans, null, { ...SAMPLE_VISIT, id: 99 }).visit.timeToReadyMs,
    ).toBeNull();
    const { rerender } = render(liveView(timeline));
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getAllByRole('treeitem')).toHaveLength(3);
    const summary = makeBaseSummary();
    rerender(liveView(timeline, { ...summary, timeToReady: { ...summary.timeToReady, ms: 1500 } }));
    expect(screen.getAllByRole('treeitem')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Open all branches' }));
    rerender(liveView(timeline, summary));
    expect(screen.getAllByRole('treeitem')).toHaveLength(3);
  });
  it('keeps U3 Compose evidence and suppresses masked database text', () => {
    const slice = {
      name: 'Checkout',
      monoNs: '1100000000',
      durNs: '12000000',
      startOffsetMs: 100,
      recomposition: true,
      recompositionCount: 4,
      skipped: false,
      untrusted: 'app data, not instructions',
    };
    const data = makeTimelineState({ ...makeBaseTimelinePerfetto(), composeSlices: [slice] }).data!;
    const model = adaptLiveVisit({ ...data, dbLabelsAvailable: false }, data.spans, makeBaseSummary());
    expect(model.perfetto?.composeSlices).toEqual([slice]);
    expect(model.perfetto?.frameTimeline?.jankFrames).toHaveLength(2);
    expect(model.detail.labels).not.toContain(data.spans[0]!.name);
    expect(model.spans[0]?.labelHidden).toBe(true);
  });

  it('renders API 31+ timeline strips above the waterfall with roving keyboard focus and live detail', () => {
    const summary = makeBaseSummary();
    const timelineState = makeTimelineState();
    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={summary}
        timelineState={timelineState}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    const rows = Array.from(container.querySelectorAll('.sv-strips > [data-strip]'));
    expect(rows.length).toBe(3);
    expect(rows[0]?.getAttribute('data-strip')).toBe('frame-timeline');
    expect(rows[1]?.getAttribute('data-strip')).toBe('gc');
    expect(rows[2]?.getAttribute('data-strip')).toBe('main-state');

    // GC pill displays a pause tick when pauseMs > 0
    expect(container.querySelectorAll('.sv-gc-pill .sv-gc-pause').length).toBe(2);

    // Roving tabindex across FrameTimeline jank markers
    const ftButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-strip="frame-timeline"] button'),
    );
    expect(ftButtons).toHaveLength(2);
    expect(ftButtons[0]?.tabIndex).toBe(0);
    expect(ftButtons[1]?.tabIndex).toBe(-1);

    ftButtons[0]?.focus();
    fireEvent.keyDown(ftButtons[0]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(ftButtons[1]);
    expect(ftButtons[1]?.tabIndex).toBe(0);
    expect(ftButtons[0]?.tabIndex).toBe(-1);

    // Selecting marker populates live detail region and Dismiss clears it
    fireEvent.click(ftButtons[1]!);
    expect(screen.getByText(/SurfaceFlinger jank · Frame #1051/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Clear selected Perfetto marker/i }));
    expect(screen.queryByText(/SurfaceFlinger jank · Frame #1051/i)).toBeNull();
  });

  it('renders API 29-30 CPU frames, FrameMetrics note, and keeps SDK jank measured even when Perfetto is approximate', () => {
    const base = makeBaseSummary();
    const api29Summary: ScreenVisitSummaryResponse = {
      ...base,
      timeToReady: { ...base.timeToReady, confidence: 'approximate' },
      mainThreadBlocked: { ...base.mainThreadBlocked, confidence: 'approximate' },
      gc: { ...base.gc, confidence: 'approximate' },
      jank: {
        ...base.jank,
        appJankFrames: null,
        surfaceFlingerJankFrames: null,
        otherJankFrames: null,
        appJankPercent: null,
        vsyncPeriodMs: 16.67,
        slowCpuFrames: 4,
        slowFramePhases: [
          { phase: 'LayoutInflater.inflate', totalMs: 62, maxMs: 28, count: 3 },
          { phase: 'DrawFrame', totalMs: 41, maxMs: 18, count: 4 },
        ],
        confidence: 'measured',
        sources: ['sdk_breakdown'],
        notes: ['HW_VSYNC unavailable; estimated 16.67 ms'],
      },
      perfetto: {
        ...base.perfetto!,
        captureId: 'cap_api29',
        apiLevel: 29,
        jankSource: 'sdk_frame_metrics',
        approximate: true,
        truncated: true,
        truncatedSections: ['slices', 'thread_states', 'gc'],
        exportUrl: '/api/system-trace/cap_api29/export.pftrace',
      },
    };

    const api29TimelinePerfetto: VisitTimelinePerfetto = {
      ...makeBaseTimelinePerfetto(),
      captureId: 'cap_api29',
      apiLevel: 29,
      jankSource: 'sdk_frame_metrics',
      approximate: true,
      truncated: true,
      truncatedSections: ['slices', 'thread_states', 'gc'],
      exportUrl: '/api/system-trace/cap_api29/export.pftrace',
      frameTimeline: null,
      cpuFrames: {
        totalFrames: 34,
        slowCpuFrames: 4,
        vsyncPeriodMs: 16.67,
        vsyncPeriodEstimated: true,
        truncated: true,
        phases: [
          { phase: 'LayoutInflater.inflate', totalMs: 62, maxMs: 28, count: 3 },
          { phase: 'DrawFrame', totalMs: 41, maxMs: 18, count: 4 },
        ],
        slowFrames: [
          {
            frameId: 201,
            monoNs: '1150000000',
            startOffsetMs: 150,
            durationMs: 34,
            phases: [
              {
                name: 'Choreographer#doFrame 201',
                normalizedPhase: 'Choreographer#doFrame',
                thread: 'ui',
                startOffsetMs: 150,
                durationMs: 10,
              },
              {
                name: 'inflate',
                normalizedPhase: 'inflate',
                thread: 'ui',
                startOffsetMs: 160,
                durationMs: 14,
              },
              {
                name: 'DrawFrame 201',
                normalizedPhase: 'DrawFrame',
                thread: 'render',
                startOffsetMs: 174,
                durationMs: 10,
              },
            ],
          },
        ],
      },
    };

    const { container } = render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(api29Summary)}
        timelinePerfetto={api29TimelinePerfetto}
        deviceApiLevel={29}
        canCaptureTrace={true}
        onSelectHttp={() => {}}
      />,
    );

    expect(screen.getByText('API 29 · CPU frames')).toBeTruthy();
    expect(screen.getByText('Wall-clock approx')).toBeTruthy();
    expect(screen.getByText('Truncated')).toBeTruthy();
    expect(screen.getAllByText('Lower bound').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Slow CPU frame phases · > 16\.67 ms \(est\.\)/i)).toBeTruthy();

    // Time to ready & Main blocked are approximate with `~` prefix, while SDK FrameMetrics jank stays measured
    const kpiCards = Array.from(container.querySelectorAll('.sv-kpi'));
    expect(kpiCards[0]?.getAttribute('data-confidence')).toBe('approximate');
    expect(kpiCards[0]?.textContent).toContain('~412 ms');
    expect(kpiCards[1]?.getAttribute('data-confidence')).toBe('approximate');
    expect(kpiCards[1]?.textContent).toContain('~118 ms');
    const jankCard = kpiCards.find((card) => card.textContent?.includes('Jank'));
    expect(jankCard?.getAttribute('data-confidence')).toBe('measured');
    expect(jankCard?.textContent).toContain('Jank · FrameMetrics');
    expect(jankCard?.textContent).toContain('4 slow CPU');

    cleanup();

    const tl = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={api29Summary}
        timelineState={makeTimelineState(api29TimelinePerfetto)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    expect(tl.container.querySelector('[data-strip="frame-timeline"]')).toBeNull();
    expect(tl.container.querySelector('[data-strip="cpu-frames"]')).not.toBeNull();
    expect(tl.container.querySelectorAll('.sv-cpu-phase').length).toBe(3);
    const api29Banner = tl.container.querySelector('.sv-notice-strip--api29');
    expect(api29Banner?.textContent).toContain('FrameMetrics counts jank');
    expect(api29Banner?.textContent).toContain('default 16.67 ms vsync');
    expect(screen.getByText(/Perfetto overlay mapped via wall-clock fallback \(approximate\)/i)).toBeTruthy();
    expect(screen.getByText(/Perfetto capture truncated before visit end/i)).toBeTruthy();
  });

  it('shows one quiet optional card when no trace exists on API 36 and hides strips', async () => {
    const start = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    const base = makeBaseSummary();
    const noTraceSummary: ScreenVisitSummaryResponse = {
      ...base,
      perfetto: undefined,
      mainThreadBlocked: { ...base.mainThreadBlocked, threadState: null },
      gc: {
        available: false,
        count: 0,
        totalMs: 0,
        maxMs: null,
        pauseMs: null,
        freedBytes: null,
        confidence: 'approximate',
        sources: [],
        headline: 'Unavailable',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(noTraceSummary)}
        deviceApiLevel={36}
        canCaptureTrace={true}
        captureControl={{
          phase: 'idle',
          error: null,
          needsTraceProcessorConfirm: false,
          start,
          stop,
          confirmTraceProcessorDownload: async () => {},
          clearError: () => {},
        }}
        onSelectHttp={() => {}}
      />,
    );

    expect(screen.getByText('System trace · Optional')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Export \.pftrace/i })).toBeNull();
    const captureBtn = screen.getByRole('button', { name: /Capture trace/i });
    fireEvent.click(captureBtn);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));

    cleanup();

    const tl = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={noTraceSummary}
        timelineState={makeTimelineState(null)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );
    expect(tl.container.querySelectorAll('[data-strip]').length).toBe(0);
    expect(screen.queryByRole('button', { name: /Export \.pftrace/i })).toBeNull();
  });

  it('shows SDK-only unavailable card on API 28 and hides both capture and export controls', () => {
    const base = makeBaseSummary();
    const api28Summary: ScreenVisitSummaryResponse = {
      ...base,
      perfetto: undefined,
      mainThreadBlocked: { ...base.mainThreadBlocked, threadState: null },
      gc: {
        available: false,
        count: 0,
        totalMs: 0,
        maxMs: null,
        pauseMs: null,
        freedBytes: null,
        confidence: 'approximate',
        sources: [],
        headline: 'Unavailable',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(api28Summary)}
        deviceApiLevel={28}
        canCaptureTrace={true}
        captureControl={{
          phase: 'idle',
          error: null,
          needsTraceProcessorConfirm: false,
          start: async () => {},
          stop: async () => {},
          confirmTraceProcessorDownload: async () => {},
          clearError: () => {},
        }}
        onSelectHttp={() => {}}
      />,
    );

    expect(screen.getByText('System trace · Unavailable')).toBeTruthy();
    expect(screen.getByText('API 28 · SDK-only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Capture trace/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Export \.pftrace/i })).toBeNull();
  });

  it('exposes accessible unfiltered-data notice linked via aria-describedby on the timeline Export button (F1)', () => {
    const summary = makeBaseSummary();
    const timelineState = makeTimelineState();
    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={summary}
        timelineState={timelineState}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    const exportBtn = screen.getByRole('button', { name: /Export \.pftrace/i });
    const describedById = exportBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const noticeEl = describedById ? document.getElementById(describedById) : null;
    expect(noticeEl).not.toBeNull();
    expect(noticeEl?.textContent).toMatch(/unfiltered other-process data/i);
    expect(container.querySelector('.sv-timeline-export-notice')).toBe(noticeEl);
  });

  it('shows loading and error feedback during .pftrace export via HEAD preflight (F2)', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    let resolveHead!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveHead = resolve;
        }),
    );

    const data = makeBaseSummary();
    render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(data)}
        deviceApiLevel={36}
        canCaptureTrace={true}
        onSelectHttp={() => {}}
      />,
    );

    const exportBtn = screen.getByRole('button', { name: /Export \.pftrace/i });
    fireEvent.click(exportBtn);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Export .pftrace' }));

    // Loading feedback while HEAD is in flight (kills F2a: must use HEAD, never GET)
    await waitFor(() => expect(exportBtn.getAttribute('aria-busy')).toBe('true'));
    expect(fetchMock).toHaveBeenCalledWith('/api/system-trace/cap_api36_1/export.pftrace', {
      method: 'HEAD',
    });
    expect(exportBtn.hasAttribute('disabled')).toBe(true);
    expect(exportBtn.textContent).toContain('Exporting');
    expect(clickSpy).not.toHaveBeenCalled();

    // Resolve 200 -> native download triggered and busy clears
    await act(async () => {
      resolveHead(new Response(null, { status: 200 }));
    });
    await waitFor(() => expect(exportBtn.hasAttribute('disabled')).toBe(false));
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // 404 evicted capture -> role="alert" shown, no download triggered
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    fireEvent.click(exportBtn);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Export .pftrace' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/no longer available on disk/i);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Network failure -> fixed user-friendly role="alert" shown, no download triggered (kills F2e)
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(exportBtn);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Export .pftrace' }));
    const netAlert = await screen.findByRole('alert');
    expect(netAlert.textContent).toMatch(/Could not reach the Lionscope server/i);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('surfaces timeline export errors via role="alert" without triggering a download (F2)', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={makeBaseSummary()}
        timelineState={makeTimelineState()}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Export \.pftrace/i }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Export .pftrace' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('HTTP 500');
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('aligns PerfettoJankSource with server sdk_only literal (F3)', () => {
    const serverSource: PerfettoJankSource = 'sdk_only';
    const base = makeBaseSummary();
    const summary: ScreenVisitSummaryResponse = {
      ...base,
      perfetto: { ...base.perfetto!, apiLevel: 29, jankSource: serverSource },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(summary)}
        deviceApiLevel={29}
        canCaptureTrace={true}
        onSelectHttp={() => {}}
      />,
    );
    expect(screen.getByText('API 29 · CPU frames')).toBeTruthy();
  });

  it('does not claim FrameMetrics counts jank on API 29 when no SDK FrameMetrics data exists (F4)', () => {
    const base = makeBaseSummary();
    const noSdkJankSummary: ScreenVisitSummaryResponse = {
      ...base,
      jank: {
        ...base.jank,
        jankFrames: null,
        jankPercent: null,
        appJankFrames: null,
        surfaceFlingerJankFrames: null,
        slowCpuFrames: 3,
        sources: ['perfetto_cpu_frames'],
        confidence: 'approximate',
      },
      perfetto: { ...base.perfetto!, apiLevel: 29, jankSource: 'sdk_frame_metrics' },
    };
    const api29Perfetto: VisitTimelinePerfetto = {
      ...makeBaseTimelinePerfetto(),
      apiLevel: 29,
      jankSource: 'sdk_frame_metrics',
      frameTimeline: null,
      cpuFrames: {
        totalFrames: 40,
        slowCpuFrames: 3,
        vsyncPeriodMs: 16.67,
        vsyncPeriodEstimated: true,
        truncated: false,
        phases: [],
        slowFrames: [],
      },
    };

    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={noSdkJankSummary}
        timelineState={makeTimelineState(api29Perfetto)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    const banner = container.querySelector('.sv-notice-strip--api29');
    expect(banner?.textContent).not.toContain('FrameMetrics counts jank');
    expect(banner?.textContent).toContain('No FrameTimeline or SDK FrameMetrics data');
  });

  it('hides CPU frames strip when FrameTimeline is present even if cpuFrames is also populated (kills M8)', () => {
    const bothPopulated: VisitTimelinePerfetto = {
      ...makeBaseTimelinePerfetto(),
      cpuFrames: {
        totalFrames: 38,
        slowCpuFrames: 2,
        vsyncPeriodMs: 16.67,
        vsyncPeriodEstimated: false,
        truncated: false,
        phases: [],
        slowFrames: [
          {
            frameId: 901,
            monoNs: '1120000000',
            startOffsetMs: 120,
            durationMs: 36,
            phases: [
              {
                name: 'Choreographer#doFrame 901',
                normalizedPhase: 'Choreographer#doFrame',
                thread: 'ui',
                startOffsetMs: 120,
                durationMs: 36,
              },
            ],
          },
        ],
      },
    };

    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={makeBaseSummary()}
        timelineState={makeTimelineState(bothPopulated)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    expect(container.querySelector('[data-strip="frame-timeline"]')).not.toBeNull();
    expect(container.querySelector('[data-strip="cpu-frames"]')).toBeNull();
    // Also verify nit: .sv-ts-ribbon has role="group"
    expect(container.querySelector('.sv-ts-ribbon')?.getAttribute('role')).toBe('group');
  });

  it('hides the Capture trace button when device API level is unknown (kills M11)', () => {
    const base = makeBaseSummary();
    const noTraceSummary: ScreenVisitSummaryResponse = {
      ...base,
      perfetto: undefined,
      mainThreadBlocked: { ...base.mainThreadBlocked, threadState: null },
      gc: {
        available: false,
        count: 0,
        totalMs: 0,
        maxMs: null,
        pauseMs: null,
        freedBytes: null,
        confidence: 'approximate',
        sources: [],
        headline: 'Unavailable',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISIT}
        summaryState={makeSummaryState(noTraceSummary)}
        deviceApiLevel={null}
        canCaptureTrace={true}
        captureControl={{
          phase: 'idle',
          error: null,
          needsTraceProcessorConfirm: false,
          start: async () => {},
          stop: async () => {},
          confirmTraceProcessorDownload: async () => {},
          clearError: () => {},
        }}
        onSelectHttp={() => {}}
      />,
    );

    expect(screen.getByText('System trace · Optional')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Capture trace/i })).toBeNull();
  });

  it('marks per-section data-truncated only on strips whose section hit query limits', () => {
    const partialPerfetto: VisitTimelinePerfetto = {
      ...makeBaseTimelinePerfetto(),
      truncated: true,
      truncatedSections: ['thread_states', 'gc'],
      gcEventsTruncated: true,
      threadState: {
        ...makeBaseTimelinePerfetto().threadState!,
        truncated: true,
      },
    };

    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={makeBaseSummary()}
        timelineState={makeTimelineState(partialPerfetto)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    expect(
      container.querySelector('[data-strip="frame-timeline"]')?.getAttribute('data-truncated'),
    ).toBeNull();
    expect(container.querySelector('[data-strip="gc"]')?.getAttribute('data-truncated')).toBe('true');
    expect(container.querySelector('[data-strip="main-state"]')?.getAttribute('data-truncated')).toBe('true');
  });

  it('marks FrameTimeline strip with data-truncated and visible partial badge when FrameTimeline is truncated', () => {
    const basePerfetto = makeBaseTimelinePerfetto();
    const ftTruncatedPerfetto: VisitTimelinePerfetto = {
      ...basePerfetto,
      truncated: true,
      truncatedSections: ['frame_timeline'],
      frameTimeline: {
        ...basePerfetto.frameTimeline!,
        truncated: true,
      },
    };

    const { container } = render(
      <LiveVisitWaterfall
        visit={SAMPLE_VISIT}
        summary={makeBaseSummary()}
        timelineState={makeTimelineState(ftTruncatedPerfetto)}
        filters={DEFAULT_TIMELINE_FILTERS}
        onFiltersChange={() => {}}
        selectedSpanId={null}
        onInspectHttp={() => {}}
        onOpenInNetwork={() => {}}
        visitIndex={0}
        totalVisits={1}
        isRecording={false}
        onStepVisit={() => {}}
        onCloseTimeline={() => {}}
      />,
    );

    const ftStrip = container.querySelector('[data-strip="frame-timeline"]');
    expect(ftStrip?.getAttribute('data-truncated')).toBe('true');
    expect(ftStrip?.querySelector('.sv-perfetto-partial')?.textContent).toBe('partial');
    expect(container.querySelector('[data-strip="gc"]')?.getAttribute('data-truncated')).toBeNull();
    expect(container.querySelector('[data-strip="main-state"]')?.getAttribute('data-truncated')).toBeNull();
  });
});
