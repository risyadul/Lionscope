import { adaptLiveVisit } from '../src/ui/waterfall/liveVisit.ts';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceInfo, HttpExchange, SdkStatus, ServerMessage } from '@lionscope/protocol/wire';
import { DEVICE_PROTOCOL_V16, PROTOCOL_VERSION } from '@lionscope/protocol/wire';
import { App } from '../src/App.tsx';
import { ServicesContext, type DashboardServices } from '../src/app/services.ts';
import { VisitFindings } from '../src/components/screens/VisitFindings.tsx';
import { useScreenVisits, useVisitTimeline } from '../src/hooks/useScreenVisits.ts';
import {
  buildSummaryUrl,
  buildTimelineUrl,
  buildVisitsUrl,
  DEFAULT_TIMELINE_FILTERS,
  formatBytesCompact,
  formatMsCompact,
  httpSummaryToExchange,
  shortLibraryName,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type ScreenVisitTimelineResponse,
  type ScreenVisitsResponse,
  type TimelineFilters,
  type TimelineSpanItem,
} from '../src/lib/screenVisits.ts';
import { createSignal } from '../src/lib/signal.ts';
import { createStore, type ConnectionState } from '../src/lib/store.ts';
import { breakdown, frame, session, span } from './fixtures.ts';
import { resetPlots } from './uplotMock.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

beforeAll(() => {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  resetPlots();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const OPEN: ConnectionState = { status: 'open', attempt: 0, retryAt: null, closeReason: null };
const EMULATOR: DeviceInfo = { serial: 'emulator-5554', state: 'device', model: 'Pixel 8 API 36' };
const SDK_V16: SdkStatus = {
  connected: true,
  sdkVersion: '0.14.0',
  protocolVersion: DEVICE_PROTOCOL_V16,
  processName: 'io.github.risyadul.lionscope.sample',
  apiLevel: 36,
  framesActive: true,
  network: 'active',
};

const SAMPLE_VISITS_RES: ScreenVisitsResponse = {
  total: 2,
  returned: 2,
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
      enterTs: 1_800_000_000_000,
      exitTs: 1_800_000_001_840,
      enteredAt: '2026-12-05T07:22:08.412Z',
      exitedAt: '2026-12-05T07:22:10.252Z',
      enterMonoNs: '1000000000',
      exitMonoNs: '2840000000',
      durationMs: 1840,
      ongoing: false,
      approximate: false,
      legacySdk: false,
      headline: 'Ready 612 ms (measured) · 284 ms blocked · 2 HTTP (1 3P) · 1 DB',
      timeToReadyMs: 612,
      timeToReadyConfidence: 'measured',
      blockedMs: 284,
      jankPercent: 4.2,
      requestCount: 2,
      dbQueryCount: 1,
      spanCount: 142,
    },
    {
      id: 13,
      sdkVisitId: null,
      screen: {
        name: 'legacy_page_1',
        className: 'io.github.risyadul.lionscope.sample.LegacyPagerFragment',
        kind: 'fragment',
      },
      enterTs: 1_799_999_995_000,
      exitTs: 1_799_999_997_100,
      enteredAt: '2026-12-05T07:22:03.000Z',
      exitedAt: '2026-12-05T07:22:05.100Z',
      enterMonoNs: null,
      exitMonoNs: null,
      durationMs: 2100,
      ongoing: false,
      approximate: true,
      legacySdk: true,
      headline: 'Legacy SDK (v15) · 184 ms blocked',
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

const SAMPLE_SUMMARY_RES: ScreenVisitSummaryResponse = {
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
    exitTs: 1_800_000_001_840,
    enteredAt: '2026-12-05T07:22:08.412Z',
    exitedAt: '2026-12-05T07:22:10.252Z',
    enterMonoNs: '1000000000',
    exitMonoNs: '2840000000',
    durationMs: 1840,
    ongoing: false,
    legacySdk: false,
    approximate: false,
  },
  headline: 'Ready 612 ms (measured) · 284 ms blocked · 2 HTTP (1 3P) · 1 DB',
  timeToReady: {
    ms: 612,
    method: 'lionscope_report_fully_drawn',
    confidence: 'measured',
    sources: ['sdk_fully_drawn'],
    headline: 'Ready in 612 ms',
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
    threadState: { runningMs: 120, runnableMs: 40, sleepingMs: 90, ioWaitMs: 34 },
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
        selfMs: 142,
        sharePercent: 34.0,
        inclusiveMs: 142,
        spanCount: 19,
        topSpan: { name: 'MaterialCardView.<init>', kind: 'inflate', selfMs: 94, inclusiveMs: 94 },
      },
    ],
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline: 'Top library app',
    notes: [],
  },
  network: {
    requestCount: 2,
    completedCount: 2,
    failedCount: 0,
    pendingCount: 0,
    errorStatusCount: 0,
    mockedCount: 0,
    startupCount: 1,
    carriedOverCount: 0,
    totalDurationMs: 216,
    maxDurationMs: 148,
    totalRequestBytes: 552,
    totalResponseBytes: 20260,
    thirdPartyRequestCount: 1,
    thirdPartyDurationMs: 148,
    byLibrary: [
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
    ],
    confidence: 'measured',
    sources: ['sdk_http'],
    headline: '2 requests',
    notes: [],
  },
  db: {
    available: true,
    queryCount: 1,
    mainThreadCount: 1,
    mainThreadMs: 24,
    backgroundCount: 0,
    backgroundMs: 0,
    duringVisitBackgroundCount: 0,
    totalMs: 24,
    maxMs: 24,
    slowestQuery: {
      name: 'SELECT * FROM products WHERE featured = 1',
      ms: 24,
      thread: 'main',
      lib: 'androidx.room:room-runtime',
      thirdParty: true,
    },
    byLibrary: [],
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline: '1 query',
    notes: [],
  },
  inflation: {
    count: 2,
    totalMs: 74.5,
    maxMs: 46.2,
    slowestLayout: 'fragment_home.xml',
    byLibrary: [],
    confidence: 'measured',
    sources: ['sdk_inflates'],
    headline: '2 inflates',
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
    available: true,
    count: 3,
    totalMs: 80,
    maxMs: 40,
    pauseMs: 25,
    freedBytes: 4_000_000,
    confidence: 'measured',
    sources: ['perfetto_gc'],
    headline: '3 GC events',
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
    spanCount: 2,
    totalSpanMs: 162,
    byLibrary: [{ lib: 'io.coil-kt:coil', thirdParty: true, spanCount: 2, totalSpanMs: 162 }],
    confidence: 'approximate',
    sources: ['sdk_spans'],
    headline: '2 background spans during this visit',
    notes: [],
  },
  carriedOverSpans: { count: 1, totalMs: 120, spans: [] },
  overhead: { calls: 18420, probeNsPerCall: 206, lowerBoundMs: 3.8 },
  findings: [],
  notes: [
    { code: 'spans_dropped', message: '12 spans dropped by SDK ring buffer.' },
    { code: 'spans_carried_over', message: '1 span carried over past exit (120 ms).' },
  ],
  requestsTotal: 1,
  requestsTruncated: false,
  requests: [
    {
      id: 42,
      startedAt: '2026-12-05T07:22:08.597Z',
      method: 'GET',
      url: 'https://api.shop.example/v2/catalog/featured?limit=20',
      host: 'api.shop.example',
      path: '/v2/catalog/featured?limit=20',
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
  ],
  methodStats: {
    truncated: true,
    calls: 18420,
    probeNsPerCall: 206,
    untracked: 47,
    rows: [],
  },
  bodiesAvailable: true,
  dbLabelsAvailable: true,
};

const PAGE_1_SPANS: TimelineSpanItem[] = [
  {
    seqId: 1,
    id: 101,
    parent: null,
    kind: 'lifecycle',
    name: 'HomeFragment.onCreateView',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1052000000',
    durNs: '310000000',
    startOffsetMs: 52,
    ts: 1_800_000_000_052,
    startedAt: '2026-12-05T07:22:08.464Z',
    durationMs: 310,
    selfMs: 162,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
    startup: true,
  },
  {
    seqId: 2,
    id: 102,
    parent: 101,
    kind: 'inflate',
    name: 'fragment_home.xml',
    lib: 'app',
    thirdParty: false,
    thread: 'main',
    startNs: '1066000000',
    durNs: '148000000',
    startOffsetMs: 66,
    ts: 1_800_000_000_066,
    startedAt: '2026-12-05T07:22:08.478Z',
    durationMs: 148,
    selfMs: 148,
    attribution: 'main_thread',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
  },
  {
    seqId: 3,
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
    ts: 1_800_000_000_185,
    startedAt: '2026-12-05T07:22:08.597Z',
    durationMs: 148,
    selfMs: 148,
    attribution: 'causal',
    ownWork: true,
    confidence: 'measured',
    carriedOver: false,
    approximate: false,
    ref: { http: 42 },
    http: SAMPLE_SUMMARY_RES.requests[0],
  },
  {
    seqId: 4,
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
    ts: 1_800_000_000_560,
    startedAt: '2026-12-05T07:22:08.972Z',
    durationMs: 340,
    selfMs: 340,
    attribution: 'during_visit',
    ownWork: false,
    confidence: 'approximate',
    carriedOver: true,
    approximate: false,
  },
];

const PAGE_2_SPANS: TimelineSpanItem[] = [
  {
    seqId: 5,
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
    ts: 1_800_000_001_420,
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

function makeTimelineResponse(
  spans: TimelineSpanItem[],
  hasMore: boolean,
  nextCursor: string | null,
): ScreenVisitTimelineResponse {
  return {
    visit: {
      id: 14,
      sdkVisitId: 4,
      screen: SAMPLE_VISITS_RES.visits[0]!.screen,
      enterTs: 1_800_000_000_000,
      exitTs: 1_800_000_001_840,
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
    returnedSpans: spans.length,
    limit: 100,
    hasMore,
    nextCursor,
    threads: ['main', 4839, 4851],
    kinds: { lifecycle: 1, inflate: 1, api: 1, image: 1, method: 1 },
    spans,
    bodiesAvailable: true,
    dbLabelsAvailable: true,
  };
}

function setupApp(sdk: SdkStatus = SDK_V16, extraMessages: ServerMessage[] = []) {
  const now = Date.now();
  const store = createStore((flush) => {
    queueMicrotask(flush);
    return () => {};
  });
  const sent: unknown[] = [];
  const services: DashboardServices = {
    store,
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    probeTs: createSignal<number | null>(null),
    cursorX: createSignal<number | null>(null),
  };
  const messages: ServerMessage[] = [
    { type: 'hello', protocolVersion: PROTOCOL_VERSION, serverVersion: '0.14.0', bufferWindowMs: 600_000 },
    { type: 'devices', devices: [EMULATOR] },
    {
      type: 'permissions',
      permissions: { deviceControl: true, networkBodies: true, storageRead: true, storageWrite: true },
    },
    { type: 'session', session: session({ startedAt: now - 60_000, sdk }) },
    { type: 'screen', span: span(now - 20_000, null, 'home_tab', 'fragment') },
    { type: 'breakdown', sample: breakdown(now - 10_000, 'home_tab', { frameCount: 40, jankCount: 2 }) },
    { type: 'frames', sample: frame(now - 1000, { source: 'sdk' }) },
    ...extraMessages,
  ];
  store.dispatch({ kind: 'connection', connection: OPEN });
  for (const msg of messages) store.dispatch({ kind: 'server', msg });
  store.flush();
  render(
    <ServicesContext.Provider value={services}>
      <App />
    </ServicesContext.Provider>,
  );
  const push = (msg: ServerMessage) => {
    act(() => {
      store.dispatch({ kind: 'server', msg });
      store.flush();
    });
  };
  return { sent, push, now };
}

describe('screenVisits pure helpers', () => {
  it('builds URLs with query parameters for visits, summary, and paged filtered timeline', () => {
    expect(buildVisitsUrl({ window: '5m', limit: 50, cursor: 'abc' })).toBe(
      '/api/screens/visits?window=5m&limit=50&cursor=abc',
    );
    expect(buildSummaryUrl(14)).toBe('/api/screens/visits/14/summary?includeMethodStats=true');
    expect(
      buildTimelineUrl(
        14,
        {
          ...DEFAULT_TIMELINE_FILTERS,
          kind: 'api',
          thread: 4839,
          thirdPartyOnly: true,
          minDurationMs: 16,
          lib: 'okhttp',
          includeBackground: false,
        },
        { limit: 100, cursor: 'cur_2' },
      ),
    ).toBe(
      '/api/screens/visits/14/timeline?kind=api&thread=4839&thirdParty=true&minDurationMs=16&lib=okhttp&includeBackground=false&limit=100&cursor=cur_2',
    );
  });

  it('adapts a visit without a trace and binds HTTP actions by span id', () => {
    const data = makeTimelineResponse(PAGE_1_SPANS, true, 'more');
    const model = adaptLiveVisit(data, data.spans, SAMPLE_SUMMARY_RES);
    expect(model.perfetto).toBeUndefined();
    expect(model.httpById.get(202)?.id).toBe(42);
    expect(model.httpById.has(101)).toBe(false);
    expect(model.detail.spansTruncated).toBe(true);
    expect(model.visit.timeToReadyMs).toBe(SAMPLE_SUMMARY_RES.timeToReady.ms);
    expect(model.spans.find((s) => s.id === 102)?.parent).toBe(101);
    expect(adaptLiveVisit(data, data.spans, null).visit.timeToReadyMs).toBeNull();
  });

  it('formats libraries, durations, bytes, and HTTP exchange fallbacks', () => {
    expect(shortLibraryName('com.squareup.okhttp3:okhttp')).toBe('okhttp');
    expect(shortLibraryName('app')).toBe('app');
    expect(formatMsCompact(1840)).toBe('1.84 s');
    expect(formatMsCompact(4.25)).toBe('4.3 ms');
    expect(formatBytesCompact(18420)).toBe('18.0 KB');
    const ex = httpSummaryToExchange(SAMPLE_SUMMARY_RES.requests[0]!, 1000);
    expect(ex.id).toBe(42);
    expect(ex.status).toBe(200);
    expect(ex.state).toBe('complete');
  });
});

describe('Profiler Visits, Summary, and Visit waterfall (#88)', () => {
  it('retries a failed timeline from the visit row and opens its linked exchange in Network', async () => {
    let requests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/14/timeline')) {
        if (++requests === 1) return Response.json({ error: 'Synthetic timeline error' }, { status: 503 });
        return Response.json(makeTimelineResponse(PAGE_1_SPANS, false, null));
      }
      return Response.json(url.includes('/14/summary') ? SAMPLE_SUMMARY_RES : SAMPLE_VISITS_RES);
    });
    setupApp();
    const list = await screen.findByRole('list', { name: 'Recorded screen visits' });
    fireEvent.click(within(list).getByRole('button', { name: /home_tab/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Synthetic timeline error');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('tree');
    fireEvent.change(screen.getByRole('searchbox', { name: /Find a step/ }), {
      target: { value: 'catalog' },
    });
    fireEvent.click(screen.getByRole('treeitem', { name: /GET \/v2\/catalog\/featured/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in Network' }));
    await waitFor(() => expect(document.querySelector('.workspace[data-view="network"]')).toBeTruthy());
    expect(screen.getByText('https://api.shop.example/v2/catalog/featured?limit=20')).toBeTruthy();
  });

  it('opens Screens on Visits by default for v16 data, supports By screen toggle, Summary, Visit waterfall, paging, HTTP detail, and Escape unwind', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        return new Response(JSON.stringify(SAMPLE_SUMMARY_RES), { status: 200 });
      }
      if (url.startsWith('/api/screens/visits/14/timeline')) {
        const isPage2 = url.includes('cursor=page2');
        const payload = isPage2
          ? makeTimelineResponse(PAGE_2_SPANS, false, null)
          : makeTimelineResponse(PAGE_1_SPANS, true, 'page2');
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      if (url.startsWith('/api/screens/visits')) {
        return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    setupApp();

    // Default #1: opens on Visits when v16 data arrives; "By screen" is one click away.
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Visits \(2\)/ }).getAttribute('aria-selected')).toBe('true');
    });
    expect(screen.getByText(/Ready 612 ms \(measured\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /By screen/ }));
    expect(screen.getByRole('table')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Visits \(2\)/ }));

    // Visit -> Summary
    const visitsList = screen.getByRole('list', { name: 'Recorded screen visits' });
    fireEvent.click(within(visitsList).getByRole('button', { name: 'Summary #14' }));
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    });
    // Truncated / untracked / dropped notices render clearly.
    expect(screen.getByText(/Method stats truncated at top 200 rows · 47 methods untracked/)).toBeTruthy();
    expect(screen.getByText(/12 spans dropped/)).toBeTruthy();
    // Default #4: GC and Perfetto thread-state stay hidden until #90.
    expect(screen.queryByText(/3 GC events/i)).toBeNull();
    expect(screen.queryByText(/Running \/ Runnable/i)).toBeNull();

    // Summary -> Visit waterfall
    fireEvent.click(screen.getByRole('button', { name: 'Open visit waterfall' }));
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeTruthy();
    });
    // Paging: Load next 100 appends page 2 spans and moves focus to the first newly appended span row (finding #6).
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load next 100' }));
    });
    await waitFor(() => {
      expect(screen.getAllByText('HomeFragment.bindBadges').length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/page 2/)).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('tree'));
    });

    fireEvent.change(screen.getByRole('searchbox', { name: /Find a step/ }), {
      target: { value: 'catalog' },
    });
    fireEvent.click(screen.getByRole('treeitem', { name: /GET \/v2\/catalog\/featured/ }));
    expect(screen.getByText('Linked HTTP exchange (#42)')).toBeTruthy();
    // Primary action: Inspect HTTP detail inside Profiler (finding #7: renders detail even when series.http is empty).
    fireEvent.click(screen.getByRole('button', { name: 'Inspect HTTP detail' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '← Visit #14' })).toBeTruthy();
      expect(screen.getByRole('article', { name: 'Selected request' })).toBeTruthy();
    });
    expect(screen.getByText('https://api.shop.example/v2/catalog/featured?limit=20')).toBeTruthy();

    // Layered Escape unwind with focus restoration (finding #6):
    // HTTP detail -> Visit waterfall (focus returns to triggering span #202)
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole('tree'));
    });
    // Visit waterfall -> Visit Summary (focus returns to Timeline trigger button)
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
      expect(document.activeElement?.textContent).toBe('Open visit waterfall');
    });
    // Summary HTTP request -> HTTP detail -> Escape restores focus to triggering summary request button (#42)
    fireEvent.click(document.querySelector<HTMLButtonElement>('button[data-visit-http-id="42"]')!);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '← Visit #14' })).toBeTruthy();
    });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement?.getAttribute('data-visit-http-id')).toBe('42');
    });
    // Visit Summary -> Visits list (focus returns to triggering visit row #14)
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Recorded screen visits' })).toBeTruthy();
      expect(document.activeElement?.getAttribute('data-visit-id')).toBe('14');
    });
  });

  it('preserves older loaded visits and selected visit stepper position across live refreshes (finding #1)', async () => {
    const page1Initial: ScreenVisitsResponse = {
      total: 2,
      returned: 1,
      limit: 50,
      hasMore: true,
      nextCursor: 'cursor_p2',
      visits: [SAMPLE_VISITS_RES.visits[0]!],
    };
    const page2: ScreenVisitsResponse = {
      total: 2,
      returned: 1,
      limit: 50,
      hasMore: false,
      nextCursor: null,
      visits: [SAMPLE_VISITS_RES.visits[1]!],
    };
    const visit15 = {
      ...SAMPLE_VISITS_RES.visits[0]!,
      id: 15,
      screen: { ...SAMPLE_VISITS_RES.visits[0]!.screen, name: 'checkout_tab' },
    };
    const page1AfterRefresh: ScreenVisitsResponse = {
      total: 3,
      returned: 2,
      limit: 50,
      hasMore: true,
      nextCursor: 'cursor_p2',
      visits: [visit15, SAMPLE_VISITS_RES.visits[0]!],
    };
    let refreshed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/13/summary')) {
        return new Response(
          JSON.stringify({
            ...SAMPLE_SUMMARY_RES,
            visit: { ...SAMPLE_SUMMARY_RES.visit, id: 13, screenName: 'legacy_page_1' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('cursor=cursor_p2')) {
        return new Response(JSON.stringify(page2), { status: 200 });
      }
      if (url.startsWith('/api/screens/visits')) {
        return new Response(JSON.stringify(refreshed ? page1AfterRefresh : page1Initial), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { push, now } = setupApp();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Load older visits' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Load older visits' }));
    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="13"]')).toBeTruthy();
    });

    // Open visit #13 (from page 2) -> stepper reads 2 / 2.
    fireEvent.click(document.querySelector('button[data-visit-id="13"]')!);
    await waitFor(() => {
      expect(screen.getByText('2 / 2')).toBeTruthy();
    });

    // Trigger a live refresh with a new visit #15 on page 1 -> page 2 visit #13 stays merged, stepper reads 3 / 3.
    refreshed = true;
    push({ type: 'screen', span: span(now - 500, null, 'checkout_tab', 'fragment') });
    await waitFor(() => {
      expect(screen.getByText('3 / 3')).toBeTruthy();
    });
    const newerBtn = screen.getByRole('button', { name: 'Newer visit' }) as HTMLButtonElement;
    expect(newerBtn.disabled).toBe(false);
  });

  it('keeps live charts and Logcat drawer state mounted across opening and closing Visit waterfall (finding #2)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        return new Response(JSON.stringify(SAMPLE_SUMMARY_RES), { status: 200 });
      }
      if (url.startsWith('/api/screens/visits/14/timeline')) {
        return new Response(JSON.stringify(makeTimelineResponse(PAGE_1_SPANS, false, null)), { status: 200 });
      }
      return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    setupApp();

    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="14"]')).toBeTruthy();
    });

    // Mutate Logcat local filter state before entering Visit waterfall.
    const logFilterInput = screen.getByPlaceholderText('Tag or message') as HTMLInputElement;
    fireEvent.change(logFilterInput, { target: { value: 'checkout_error' } });
    expect(logFilterInput.value).toBe('checkout_error');

    // Open Visit Summary -> Open visit waterfall -> Escape back to live charts.
    fireEvent.click(document.querySelector('button[data-summary-id="14"]')!);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Open visit waterfall' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open visit waterfall' }));
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /Live charts/ }));
    await waitFor(() => {
      expect(screen.queryByRole('tree')).toBeNull();
    });

    // Logcat input kept its exact DOM/React state instead of resetting on unmount.
    const restoredInput = screen.getByPlaceholderText('Tag or message') as HTMLInputElement;
    expect(restoredInput.value).toBe('checkout_error');
  });

  it('clears visitFallbackHttp when contextual detail closes so no phantom row lingers in Network (finding #3)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        return new Response(JSON.stringify(SAMPLE_SUMMARY_RES), { status: 200 });
      }
      return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // No live HTTP exchanges in series.http; request #42 exists only via visitFallbackHttp.
    setupApp();

    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="14"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('button[data-summary-id="14"]')!);
    await waitFor(() => {
      expect(document.querySelector('button[data-visit-http-id="42"]')).toBeTruthy();
    });

    // Open contextual HTTP detail -> fallback exchange renders (also covers finding #7).
    fireEvent.click(document.querySelector('button[data-visit-http-id="42"]')!);
    await waitFor(() => {
      expect(screen.getByRole('article', { name: 'Selected request' })).toBeTruthy();
    });

    // Close contextual HTTP detail via back button -> switch to Network workspace -> no phantom row for #42.
    fireEvent.click(screen.getByRole('button', { name: '← Visit #14' }));
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Network' }));
    await waitFor(() => {
      expect(screen.getByText(/No requests yet/i)).toBeTruthy();
    });
    expect(screen.queryByText(/\/v2\/catalog\/featured/)).toBeNull();
  });

  it('keeps Network-lane requests on Network on Escape and labels Close details even when a visit is selected (finding #4)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        return new Response(JSON.stringify(SAMPLE_SUMMARY_RES), { status: 200 });
      }
      return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const now = Date.now();
    const laneExchange: HttpExchange = {
      id: 99,
      ts: now - 3000,
      endTs: now - 2850,
      method: 'POST',
      url: 'https://api.shop.example/v1/cart/lane-click',
      state: 'complete',
      status: 201,
      headersMs: 40,
      durationMs: 150,
      requestSize: 120,
      responseSize: 512,
      responseType: 'application/json',
      mockId: null,
      error: null,
      screen: 'home_tab',
      lib: 'com.squareup.okhttp3:okhttp',
    };
    setupApp(SDK_V16, [{ type: 'http', exchange: laneExchange }]);

    // Select Visit #14 so selectedVisitId !== null.
    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="14"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('button[data-summary-id="14"]')!);
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    });

    // Click the live Network lane bar for exchange #99.
    const laneBar = document.querySelector<HTMLElement>('.net-bar');
    expect(laneBar).toBeTruthy();
    fireEvent.click(laneBar!);
    await waitFor(() => {
      expect(screen.getByRole('article', { name: 'Selected request' })).toBeTruthy();
    });

    // Context action must say "Close details", NOT "← Visit #14".
    expect(screen.getByRole('button', { name: 'Close details' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '← Visit #14' })).toBeNull();

    // Pressing Escape closes the detail and stays on Network (does NOT jump back to Screens / Visit #14).
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('article', { name: 'Selected request' })).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'Close details' })).toBeTruthy();
    expect(document.getElementById('side-panel-network')?.hidden).toBe(false);
    expect(document.getElementById('side-panel-screens')?.hidden).toBe(true);
  });

  it('keeps last loaded Visit Summary data and shows a non-destructive error on failed refetch (finding #5)', async () => {
    let failSummary = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        if (failSummary) {
          return new Response(JSON.stringify({ error: 'Visit evicted from window' }), { status: 404 });
        }
        return new Response(JSON.stringify(SAMPLE_SUMMARY_RES), { status: 200 });
      }
      return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { push, now } = setupApp();

    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="14"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('button[data-summary-id="14"]')!);
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    });

    // Trigger a failing background refetch by pushing a new screen span.
    failSummary = true;
    push({ type: 'screen', span: span(now - 200, null, 'detail_page', 'fragment') });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Visit evicted from window');
    });
    // Last loaded summary remains visible rather than being replaced by a full error panel.
    expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    expect(screen.queryByText('Could not load visit summary')).toBeNull();
  });

  it('labels the right timeline guide as Now instead of Exit for an ongoing visit (nit #8)', async () => {
    const ongoingVisit = { ...SAMPLE_VISITS_RES.visits[0]!, ongoing: true, exitTs: null, exitedAt: null };
    const ongoingTimeline: ScreenVisitTimelineResponse = {
      ...makeTimelineResponse(PAGE_1_SPANS, false, null),
      visit: {
        ...makeTimelineResponse(PAGE_1_SPANS, false, null).visit,
        ongoing: true,
        exitTs: null,
        exitedAt: null,
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        return new Response(
          JSON.stringify({
            ...SAMPLE_SUMMARY_RES,
            visit: { ...SAMPLE_SUMMARY_RES.visit, ongoing: true, exitTs: null, exitedAt: null },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/screens/visits/14/timeline')) {
        return new Response(JSON.stringify(ongoingTimeline), { status: 200 });
      }
      return new Response(JSON.stringify({ ...SAMPLE_VISITS_RES, visits: [ongoingVisit] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    setupApp();
    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="14"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('button[data-summary-id="14"]')!);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Open visit waterfall' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open visit waterfall' }));
    await waitFor(() => {
      expect(screen.getByText(/^Now 1\.84 s$/)).toBeTruthy();
    });
    expect(screen.queryByText(/^Exit /)).toBeNull();
  });

  it('shows empty and error states with Retry when /api/screens/visits fails or has no visits', async () => {
    let failFirst = true;
    const fetchMock = vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        return new Response(JSON.stringify({ error: 'Temporary server error' }), { status: 500 });
      }
      return new Response(
        JSON.stringify({ total: 0, returned: 0, limit: 50, hasMore: false, nextCursor: null, visits: [] }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // Connect v16 SDK with zero breakdown rows so Visits tab opens directly on empty/error.
    const now = Date.now();
    const store = createStore((flush) => {
      queueMicrotask(flush);
      return () => {};
    });
    const services: DashboardServices = {
      store,
      send: () => true,
      probeTs: createSignal<number | null>(null),
      cursorX: createSignal<number | null>(null),
    };
    store.dispatch({ kind: 'connection', connection: OPEN });
    store.dispatch({
      kind: 'server',
      msg: {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: '0.14.0',
        bufferWindowMs: 600_000,
      },
    });
    store.dispatch({ kind: 'server', msg: { type: 'devices', devices: [EMULATOR] } });
    store.dispatch({
      kind: 'server',
      msg: { type: 'session', session: session({ startedAt: now - 5_000, sdk: SDK_V16 }) },
    });
    store.flush();
    render(
      <ServicesContext.Provider value={services}>
        <App />
      </ServicesContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Could not load screen visits')).toBeTruthy();
    });
    expect(screen.getByText('Temporary server error')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText('No screen visits recorded yet')).toBeTruthy();
    });
  });

  it('returns to the previous non-network tab and clears selection when clicking Close details on a lane request (nit N6)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const now = Date.now();
    const laneExchange: HttpExchange = {
      id: 99,
      ts: now - 3000,
      endTs: now - 2850,
      method: 'POST',
      url: 'https://api.shop.example/v1/cart/close-details',
      state: 'complete',
      status: 201,
      headersMs: 40,
      durationMs: 150,
      requestSize: 120,
      responseSize: 512,
      responseType: 'application/json',
      mockId: null,
      error: null,
      screen: 'home_tab',
      lib: 'com.squareup.okhttp3:okhttp',
    };
    setupApp(SDK_V16, [{ type: 'http', exchange: laneExchange }]);

    // Switch side panel to Stalls before clicking the live Network lane bar.
    fireEvent.click(screen.getByRole('tab', { name: /^Stalls/ }));
    expect(document.getElementById('side-panel-stalls')?.hidden).toBe(false);

    const laneBar = document.querySelector<HTMLElement>('.net-bar');
    expect(laneBar).toBeTruthy();
    fireEvent.click(laneBar!);
    await waitFor(() => {
      expect(screen.getByRole('article', { name: 'Selected request' })).toBeTruthy();
    });

    // Clicking "Close details" clears selection and returns to Stalls (where the user came from).
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }));
    await waitFor(() => {
      expect(document.getElementById('side-panel-stalls')?.hidden).toBe(false);
    });
    expect(screen.queryByRole('article', { name: 'Selected request' })).toBeNull();
    // Re-opening the Network workspace confirms the request selection was actually cleared.
    fireEvent.click(screen.getByRole('radio', { name: 'Network' }));
    expect(screen.queryByRole('article', { name: 'Selected request' })).toBeNull();
  });

  it('keeps an open visit summary intact without a broken 0/N stepper if a >50-visit gap resets page 1 (finding N2)', async () => {
    const visit80: ScreenVisitListItem = {
      ...SAMPLE_VISITS_RES.visits[0]!,
      id: 80,
      screen: { ...SAMPLE_VISITS_RES.visits[0]!.screen, name: 'checkout_old' },
    };
    const visit160: ScreenVisitListItem = {
      ...SAMPLE_VISITS_RES.visits[0]!,
      id: 160,
      screen: { ...SAMPLE_VISITS_RES.visits[0]!.screen, name: 'fresh_top' },
    };
    const visit111: ScreenVisitListItem = {
      ...SAMPLE_VISITS_RES.visits[0]!,
      id: 111,
      screen: { ...SAMPLE_VISITS_RES.visits[0]!.screen, name: 'fresh_bottom' },
    };
    let jumped = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/80/summary')) {
        return new Response(
          JSON.stringify({
            ...SAMPLE_SUMMARY_RES,
            visit: { ...SAMPLE_SUMMARY_RES.visit, id: 80, screenName: 'checkout_old' },
          }),
          { status: 200 },
        );
      }
      if (!jumped) {
        return new Response(
          JSON.stringify({
            total: 2,
            returned: 1,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_80',
            visits: [visit80],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          total: 160,
          returned: 2,
          limit: 50,
          hasMore: true,
          nextCursor: 'cur_111',
          visits: [visit160, visit111],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { push, now } = setupApp();
    await waitFor(() => {
      expect(document.querySelector('button[data-visit-id="80"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('button[data-summary-id="80"]')!);
    await waitFor(() => {
      expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    });

    // Refresh jumps ahead with no overlap -> Visit #80 stays open and stepper does not render "0 / 2".
    jumped = true;
    push({ type: 'screen', span: span(now - 100, null, 'fresh_top', 'fragment') });
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Screens\s*160/ })).toBeTruthy();
    });
    expect(screen.getByText('Top libraries · main-thread self time')).toBeTruthy();
    expect(screen.queryByText(/^0 \/ /)).toBeNull();
  });

  it('refreshes the selected visit summary after a single-screen screens resync even when span count stays unchanged', async () => {
    let summaryFetches = 0;
    const updatedSummary: ScreenVisitSummaryResponse = {
      ...SAMPLE_SUMMARY_RES,
      headline: 'Ready 940 ms (measured) · 284 ms blocked · 2 HTTP (1 3P) · 1 DB',
      timeToReady: { ...SAMPLE_SUMMARY_RES.timeToReady, ms: 940, headline: 'Ready in 940 ms' },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/screens/visits/14/summary')) {
        summaryFetches += 1;
        return new Response(JSON.stringify(summaryFetches === 1 ? SAMPLE_SUMMARY_RES : updatedSummary), {
          status: 200,
        });
      }
      if (url.startsWith('/api/screens/visits')) {
        return new Response(JSON.stringify(SAMPLE_VISITS_RES), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { push, now } = setupApp();

    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Recorded screen visits' })).toBeTruthy();
    });
    const visitsList = screen.getByRole('list', { name: 'Recorded screen visits' });
    fireEvent.click(within(visitsList).getByRole('button', { name: 'Summary #14' }));
    await waitFor(() => {
      expect(screen.getByText(/Ready 612 ms \(measured\)/)).toBeTruthy();
    });
    expect(summaryFetches).toBe(1);

    // Single-screen startup replay lowers start while keeping screens.length === 1.
    push({
      type: 'screens',
      screens: [span(now - 22_000, null, 'home_tab', 'fragment')],
    });

    await waitFor(() => {
      expect(summaryFetches).toBe(2);
      expect(screen.getByText(/Ready 940 ms \(measured\)/)).toBeTruthy();
    });
  });
});

function makeVisitItem(
  id: number,
  enterTs: number,
  exitTs: number | null = enterTs + 500,
): ScreenVisitListItem {
  return {
    ...SAMPLE_VISITS_RES.visits[0]!,
    id,
    enterTs,
    exitTs,
    ongoing: exitTs === null,
  };
}

describe('useScreenVisits and useVisitTimeline hook invariants (round-2 findings N1-N4, N7, nit 10)', () => {
  it('prunes visits that leave the window, honours server total, and preserves descending order (N1, N7)', async () => {
    let phase = 0;
    const baseTs = 1_800_000_000_000;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (phase === 0) {
        return new Response(
          JSON.stringify({
            total: 3,
            returned: 3,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: [
              makeVisitItem(3, baseTs + 3000),
              makeVisitItem(2, baseTs + 2000),
              makeVisitItem(1, baseTs + 1000),
            ],
          }),
          { status: 200 },
        );
      }
      if (phase === 1) {
        // Probe A: server pruned visits 2 and 1, now has [4, 3] with total 2.
        return new Response(
          JSON.stringify({
            total: 2,
            returned: 2,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: [makeVisitItem(4, baseTs + 4000), makeVisitItem(3, baseTs + 3000)],
          }),
          { status: 200 },
        );
      }
      if (phase === 2 && !url.includes('cursor=')) {
        // Multi-page setup: page 1 has [10, 9, 8], page 2 has [7], total 4.
        return new Response(
          JSON.stringify({
            total: 4,
            returned: 3,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_8',
            visits: [
              makeVisitItem(10, baseTs + 10_000, null),
              makeVisitItem(9, baseTs + 9000),
              makeVisitItem(8, baseTs + 8000),
            ],
          }),
          { status: 200 },
        );
      }
      if (phase === 2 && url.includes('cursor=cur_8')) {
        return new Response(
          JSON.stringify({
            total: 4,
            returned: 1,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: [makeVisitItem(7, baseTs + 7000)],
          }),
          { status: 200 },
        );
      }
      if (phase === 3) {
        // Phase 3 (N7): visit 9 dropped out while 10 stayed ongoing and 11 arrived -> server returns [11, 10, 8] + tail [7], total 4.
        return new Response(
          JSON.stringify({
            total: 4,
            returned: 3,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_8',
            visits: [
              makeVisitItem(11, baseTs + 11_000),
              makeVisitItem(10, baseTs + 10_000, null),
              makeVisitItem(8, baseTs + 8000),
            ],
          }),
          { status: 200 },
        );
      }
      // Phase 4 (N1 multi-page tail pruning): clock advances past 60 s so earlier visits 8 and 7 fall before the window cutoff.
      return new Response(
        JSON.stringify({
          total: 4,
          returned: 3,
          limit: 50,
          hasMore: true,
          nextCursor: 'cur_10',
          visits: [
            makeVisitItem(12, baseTs + 80_000),
            makeVisitItem(11, baseTs + 75_000),
            makeVisitItem(10, baseTs + 10_000, null),
          ],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ refreshKey, sessionKey }: { refreshKey: string; sessionKey: string }) =>
        useScreenVisits({
          enabled: true,
          windowMs: 60_000,
          sessionKey,
          refreshKey,
          isLive: false,
        }),
      { initialProps: { refreshKey: 'r0', sessionKey: 's1' } },
    );

    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([3, 2, 1]);
    });
    expect(result.current.total).toBe(3);

    // Phase 1: server drops 2 and 1 -> hook prunes them and reports exact total 2.
    phase = 1;
    rerender({ refreshKey: 'r1', sessionKey: 's1' });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([4, 3]);
    });
    expect(result.current.total).toBe(2);

    // Phase 2: new session with 2 loaded pages [10, 9, 8] + [7].
    phase = 2;
    rerender({ refreshKey: 'r2', sessionKey: 's2' });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([10, 9, 8]);
    });
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([10, 9, 8, 7]);
    });

    // Phase 3 (N7): 9 disappeared from freshPage [11, 10, 8] -> 9 is pruned (not placed out of order after 8), keeping [11, 10, 8, 7].
    phase = 3;
    rerender({ refreshKey: 'r3', sessionKey: 's2' });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([11, 10, 8, 7]);
    });
    expect(result.current.total).toBe(4);
    expect(result.current.hasMore).toBe(false);

    // Phase 4 (N1): clock advances past 60 s window so 8 and 7 are outside cutoff -> pruned cleanly.
    phase = 4;
    rerender({ refreshKey: 'r4', sessionKey: 's2' });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([12, 11, 10]);
    });
    expect(result.current.total).toBe(4);
    expect(result.current.hasMore).toBe(true);
  });

  it('resets to fresh page 1 and cursor when >50 new visits arrive so no permanent gap forms (N2)', async () => {
    const baseTs = 1_800_000_000_000;
    const makeRange = (high: number, low: number) =>
      Array.from({ length: high - low + 1 }, (_, i) => makeVisitItem(high - i, baseTs + (high - i) * 100));

    let phase = 0;
    const seenCursors: (string | null)[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1');
      const cursor = url.searchParams.get('cursor');
      seenCursors.push(cursor);
      if (phase === 0) {
        return new Response(
          JSON.stringify({
            total: 100,
            returned: 50,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_51',
            visits: makeRange(100, 51),
          }),
          { status: 200 },
        );
      }
      if (cursor === 'cur_111') {
        return new Response(
          JSON.stringify({
            total: 160,
            returned: 50,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_61',
            visits: makeRange(110, 61),
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          total: 160,
          returned: 50,
          limit: 50,
          hasMore: true,
          nextCursor: 'cur_111',
          visits: makeRange(160, 111),
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: string }) =>
        useScreenVisits({
          enabled: true,
          windowMs: 300_000,
          sessionKey: 's1',
          refreshKey,
          isLive: false,
        }),
      { initialProps: { refreshKey: 'r0' } },
    );

    await waitFor(() => {
      expect(result.current.visits[0]?.id).toBe(100);
      expect(result.current.visits.at(-1)?.id).toBe(51);
    });

    // 60 new visits arrive -> no overlap with [100..51] -> resets to [160..111] with cursor cur_111.
    phase = 1;
    rerender({ refreshKey: 'r1' });
    await waitFor(() => {
      expect(result.current.visits[0]?.id).toBe(160);
      expect(result.current.visits.at(-1)?.id).toBe(111);
    });
    expect(result.current.total).toBe(160);
    expect(result.current.hasMore).toBe(true);

    // Loading older visits uses cur_111 and loads 110..61 cleanly (no permanent 110..101 gap).
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => {
      expect(result.current.visits.some((v) => v.id === 110)).toBe(true);
      expect(result.current.visits.some((v) => v.id === 101)).toBe(true);
    });
    expect(seenCursors).toContain('cur_111');
  });

  it('recovers loadingMore in useScreenVisits when an in-flight loadMore is aborted and the same scope returns (N3)', async () => {
    let cursorCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('cursor=cur_p2')) {
        cursorCalls += 1;
        if (cursorCalls === 1) {
          // First loadMore hangs indefinitely (even ignoring signal) until aborted.
          return new Promise<Response>(() => {});
        }
        return new Response(
          JSON.stringify({
            total: 2,
            returned: 1,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: [SAMPLE_VISITS_RES.visits[1]!],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          total: 2,
          returned: 1,
          limit: 50,
          hasMore: true,
          nextCursor: 'cur_p2',
          visits: [SAMPLE_VISITS_RES.visits[0]!],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useScreenVisits({
          enabled,
          windowMs: 300_000,
          sessionKey: 's1',
          refreshKey: 'r0',
          isLive: false,
        }),
      { initialProps: { enabled: true } },
    );

    await waitFor(() => {
      expect(result.current.hasMore).toBe(true);
    });

    // Start loadMore -> loadingMore becomes true.
    act(() => {
      result.current.loadMore();
    });
    expect(result.current.loadingMore).toBe(true);

    // Disable (e.g. leave Profiler) and re-enable (return to exact same scope).
    rerender({ enabled: false });
    rerender({ enabled: true });

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
      expect(result.current.loadingMore).toBe(false);
    });

    // Calling loadMore again succeeds instead of staying permanently stuck.
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([14, 13]);
    });
    expect(cursorCalls).toBe(2);
    expect(result.current.loadingMore).toBe(false);
  });

  it('recovers loadingMore in useVisitTimeline after a filter change aborts it and filters revert (N4)', async () => {
    let page2Calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('cursor=page2')) {
        page2Calls += 1;
        if (page2Calls === 1) {
          return new Promise<Response>(() => {});
        }
        return new Response(JSON.stringify(makeTimelineResponse(PAGE_2_SPANS, false, null)), { status: 200 });
      }
      if (url.includes('kind=db')) {
        return new Response(JSON.stringify(makeTimelineResponse([], false, null)), { status: 200 });
      }
      return new Response(JSON.stringify(makeTimelineResponse(PAGE_1_SPANS, true, 'page2')), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ filters }: { filters: TimelineFilters }) =>
        useVisitTimeline({ visitId: 14, enabled: true, filters }),
      { initialProps: { filters: DEFAULT_TIMELINE_FILTERS } },
    );

    await waitFor(() => {
      expect(result.current.hasMore).toBe(true);
    });

    act(() => {
      void result.current.loadMore();
    });
    expect(result.current.loadingMore).toBe(true);

    // Filter kind: all -> db -> all (restoring identical requestKey).
    rerender({ filters: { ...DEFAULT_TIMELINE_FILTERS, kind: 'db' } });
    rerender({ filters: DEFAULT_TIMELINE_FILTERS });

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
      expect(result.current.loadingMore).toBe(false);
    });

    // Calling loadMore again works cleanly and appends page 2.
    let firstNewId: number | null = null;
    await act(async () => {
      firstNewId = await result.current.loadMore();
    });
    expect(firstNewId).toBe(501);
    expect(result.current.spans.some((s) => s.id === 501)).toBe(true);
    expect(page2Calls).toBe(2);
    expect(result.current.loadingMore).toBe(false);
  });

  it('debounces lib filter input and ignores out-of-order stale responses (nit 10)', async () => {
    vi.useFakeTimers();
    try {
      const requestedLibs: (string | null)[] = [];
      let resolveOkhttp!: (res: Response) => void;
      let resolveCoil!: (res: Response) => void;
      const okhttpSpan = PAGE_1_SPANS.find((s) => s.id === 202)!;
      const coilSpan = PAGE_1_SPANS.find((s) => s.id === 401)!;

      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://127.0.0.1');
        const lib = url.searchParams.get('lib');
        requestedLibs.push(lib);
        if (lib === 'okhttp') {
          return new Promise<Response>((resolve) => {
            resolveOkhttp = resolve;
          });
        }
        if (lib === 'coil') {
          return new Promise<Response>((resolve) => {
            resolveCoil = resolve;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify(makeTimelineResponse(PAGE_1_SPANS, false, null)), { status: 200 }),
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const { result, rerender } = renderHook(
        ({ lib }: { lib: string }) =>
          useVisitTimeline({
            visitId: 14,
            enabled: true,
            filters: { ...DEFAULT_TIMELINE_FILTERS, lib },
          }),
        { initialProps: { lib: '' } },
      );

      // Flush initial load.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.spans).toHaveLength(PAGE_1_SPANS.length);
      expect(requestedLibs).toEqual([null]);

      // Rapid keystrokes within 200 ms coalesce into a single debounced request for 'okhttp'.
      rerender({ lib: 'ok' });
      act(() => {
        vi.advanceTimersByTime(80);
      });
      rerender({ lib: 'okh' });
      act(() => {
        vi.advanceTimersByTime(80);
      });
      rerender({ lib: 'okhttp' });
      expect(requestedLibs).toEqual([null]);

      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(requestedLibs).toEqual([null, 'okhttp']);
      // Previous spans stay visible while the refetch is in-flight.
      expect(result.current.isRefetching).toBe(true);
      expect(result.current.spans).toHaveLength(PAGE_1_SPANS.length);

      // Change filter to 'coil' before 'okhttp' settles, then resolve 'coil' first and stale 'okhttp' last.
      rerender({ lib: 'coil' });
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(requestedLibs).toEqual([null, 'okhttp', 'coil']);

      await act(async () => {
        resolveCoil(
          new Response(JSON.stringify(makeTimelineResponse([coilSpan], false, null)), { status: 200 }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.spans.map((s) => s.id)).toEqual([401]);

      // Late out-of-order 'okhttp' response must be ignored and must not overwrite 'coil'.
      await act(async () => {
        resolveOkhttp(
          new Response(JSON.stringify(makeTimelineResponse([okhttpSpan], false, null)), { status: 200 }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.spans.map((s) => s.id)).toEqual([401]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a stale loadMore page fetched with an old cursor if a concurrent N2 refresh resets page 1 (R2-1)', async () => {
    const baseTs = 1_800_000_000_000;
    const makeRange = (high: number, low: number) =>
      Array.from({ length: high - low + 1 }, (_, i) => makeVisitItem(high - i, baseTs + (high - i) * 100));

    let page1Calls = 0;
    let resolveRefresh!: (res: Response) => void;
    let resolveLoadMore!: (res: Response) => void;

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1');
      const cursor = url.searchParams.get('cursor');
      if (cursor === 'cur_51') {
        return new Promise<Response>((resolve) => {
          resolveLoadMore = resolve;
        });
      }
      page1Calls += 1;
      if (page1Calls === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              total: 100,
              returned: 50,
              limit: 50,
              hasMore: true,
              nextCursor: 'cur_51',
              visits: makeRange(100, 51),
            }),
            { status: 200 },
          ),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: string }) =>
        useScreenVisits({
          enabled: true,
          windowMs: 300_000,
          sessionKey: 's1',
          refreshKey,
          isLive: false,
        }),
      { initialProps: { refreshKey: 'r0' } },
    );

    await waitFor(() => {
      expect(result.current.visits[0]?.id).toBe(100);
    });

    // Trigger a page-1 refresh first, then start loadMore with old cursor 'cur_51' while refresh is in-flight.
    rerender({ refreshKey: 'r1' });
    await waitFor(() => {
      expect(page1Calls).toBe(2);
    });
    act(() => {
      result.current.loadMore();
    });

    // Refresh lands first with an N2 gap reset (160..111, cursor cur_111).
    await act(async () => {
      resolveRefresh(
        new Response(
          JSON.stringify({
            total: 160,
            returned: 50,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_111',
            visits: makeRange(160, 111),
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.visits[0]?.id).toBe(160);
    });

    // Stale loadMore (50..1, hasMore: false) lands afterwards -> must be dropped so no 110..51 gap forms.
    await act(async () => {
      resolveLoadMore(
        new Response(
          JSON.stringify({
            total: 100,
            returned: 50,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: makeRange(50, 1),
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.loadingMore).toBe(false);
    });
    expect(result.current.visits).toHaveLength(50);
    expect(result.current.visits.at(-1)?.id).toBe(111);
    expect(result.current.hasMore).toBe(true);
    expect(result.current.total).toBe(160);
  });

  it('replays a refreshKey bump that arrived during loadMore once loadMore finishes even when not live (R2-2)', async () => {
    const baseTs = 1_800_000_000_000;
    let resolveLoadMore!: (res: Response) => void;
    let serverHasVisit101 = false;

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1');
      const cursor = url.searchParams.get('cursor');
      if (cursor === 'cur_99') {
        return new Promise<Response>((resolve) => {
          resolveLoadMore = resolve;
        });
      }
      const page1 = serverHasVisit101
        ? [
            makeVisitItem(101, baseTs + 10_100),
            makeVisitItem(100, baseTs + 10_000),
            makeVisitItem(99, baseTs + 9900),
          ]
        : [makeVisitItem(100, baseTs + 10_000), makeVisitItem(99, baseTs + 9900)];
      return Promise.resolve(
        new Response(
          JSON.stringify({
            total: serverHasVisit101 ? 4 : 3,
            returned: page1.length,
            limit: 50,
            hasMore: true,
            nextCursor: 'cur_99',
            visits: page1,
          }),
          { status: 200 },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: string }) =>
        useScreenVisits({
          enabled: true,
          windowMs: 300_000,
          sessionKey: 's1',
          refreshKey,
          isLive: false,
        }),
      { initialProps: { refreshKey: 'r0' } },
    );

    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([100, 99]);
    });

    // Start loadMore, then bump refreshKey while loadMore is in-flight (with isLive = false).
    act(() => {
      result.current.loadMore();
    });
    serverHasVisit101 = true;
    rerender({ refreshKey: 'r1' });

    // Finish loadMore -> page 2 (98) appends AND the deferred refresh replays to pick up visit 101.
    await act(async () => {
      resolveLoadMore(
        new Response(
          JSON.stringify({
            total: 3,
            returned: 1,
            limit: 50,
            hasMore: false,
            nextCursor: null,
            visits: [makeVisitItem(98, baseTs + 9800)],
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.visits.map((v) => v.id)).toEqual([101, 100, 99, 98]);
    });
    expect(result.current.total).toBe(4);
  });

  it('renders async image spans in their own VisitFindings section (#127)', () => {
    const glideSummary: ScreenVisitSummaryResponse = {
      ...SAMPLE_SUMMARY_RES,
      asyncWork: {
        spanCount: 8,
        imageCount: 8,
        wallMs: 1140,
        totalDurationMs: 8000,
        maxDurationMs: 1000,
        duringVisitCount: 0,
        slowestSpan: {
          name: 'glide:photo_0.webp (320x240, REMOTE)',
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
            topSpan: { name: 'glide:photo_0.webp (320x240, REMOTE)', kind: 'image', ms: 1000 },
          },
        ],
        confidence: 'measured',
        sources: ['sdk_spans'],
        headline: '8 async image spans during this visit (1.14 s wall, 1.00 s slowest)',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISITS_RES.visits[0]!}
        summaryState={{ status: 'ready', data: glideSummary, error: null, reload: vi.fn() }}
        onSelectHttp={vi.fn()}
      />,
    );

    const asyncSection = screen.getByRole('region', { name: 'Async work during visit' });
    expect(asyncSection.getAttribute('data-confidence')).toBe('measured');
    expect(within(asyncSection).getByText('Async · images')).toBeTruthy();
    expect(within(asyncSection).queryByText('approx')).toBeNull();
    expect(within(asyncSection).getByText(/8 spans · 1\.14 s wall/)).toBeTruthy();
    expect(within(asyncSection).getByText(/max 1\.00 s/)).toBeTruthy();
    expect(within(asyncSection).getByText(/glide 8 \(1\.14 s wall\)/)).toBeTruthy();

    cleanup();

    const approxAsyncSummary: ScreenVisitSummaryResponse = {
      ...SAMPLE_SUMMARY_RES,
      asyncWork: {
        spanCount: 3,
        imageCount: 2,
        wallMs: 420,
        totalDurationMs: 910,
        maxDurationMs: 360,
        duringVisitCount: 1,
        slowestSpan: {
          name: 'coil:thumb.webp (200x200, DISK)',
          kind: 'image',
          lib: 'io.coil-kt:coil',
          thirdParty: true,
          ms: 360,
        },
        byLibrary: [
          {
            lib: 'io.coil-kt:coil',
            thirdParty: true,
            spanCount: 2,
            imageCount: 2,
            wallMs: 380,
            totalDurationMs: 650,
            maxDurationMs: 360,
            topSpan: { name: 'coil:thumb.webp (200x200, DISK)', kind: 'image', ms: 360 },
          },
          {
            lib: 'com.example.prefetch:sdk',
            thirdParty: true,
            spanCount: 1,
            imageCount: 0,
            wallMs: 260,
            totalDurationMs: 260,
            maxDurationMs: 260,
            topSpan: { name: 'PrefetchJob', kind: 'custom', ms: 260 },
          },
        ],
        confidence: 'approximate',
        sources: ['sdk_spans'],
        headline: '3 async spans (2 image) during this visit (420 ms wall, 360 ms slowest)',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISITS_RES.visits[0]!}
        summaryState={{ status: 'ready', data: approxAsyncSummary, error: null, reload: vi.fn() }}
        onSelectHttp={vi.fn()}
      />,
    );

    const approxSection = screen.getByRole('region', { name: 'Async work during visit' });
    expect(approxSection.getAttribute('data-confidence')).toBe('approximate');
    expect(within(approxSection).getByText('Async · images & other')).toBeTruthy();
    expect(within(approxSection).getByText('approx')).toBeTruthy();
    expect(within(approxSection).getByText(/420 ms wall · max 360 ms/)).toBeTruthy();

    cleanup();

    // Non-image async work only -> heading must say "Async · other", never "images & other".
    const otherOnlySummary: ScreenVisitSummaryResponse = {
      ...SAMPLE_SUMMARY_RES,
      asyncWork: {
        spanCount: 2,
        imageCount: 0,
        wallMs: 310,
        totalDurationMs: 520,
        maxDurationMs: 280,
        duringVisitCount: 0,
        slowestSpan: {
          name: 'PrefetchJob',
          kind: 'task',
          lib: 'com.example.prefetch:sdk',
          thirdParty: true,
          ms: 280,
        },
        byLibrary: [
          {
            lib: 'com.example.prefetch:sdk',
            thirdParty: true,
            spanCount: 2,
            imageCount: 0,
            wallMs: 310,
            totalDurationMs: 520,
            maxDurationMs: 280,
            topSpan: { name: 'PrefetchJob', kind: 'task', ms: 280 },
          },
        ],
        confidence: 'measured',
        sources: ['sdk_spans'],
        headline: '2 async spans during this visit (310 ms wall, 280 ms slowest)',
        notes: [],
      },
    };

    render(
      <VisitFindings
        visit={SAMPLE_VISITS_RES.visits[0]!}
        summaryState={{ status: 'ready', data: otherOnlySummary, error: null, reload: vi.fn() }}
        onSelectHttp={vi.fn()}
      />,
    );

    const otherSection = screen.getByRole('region', { name: 'Async work during visit' });
    expect(within(otherSection).getByText('Async · other')).toBeTruthy();
    expect(within(otherSection).queryByText(/images/i)).toBeNull();
  });
});
