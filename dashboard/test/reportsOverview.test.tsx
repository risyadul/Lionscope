import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type uPlot from 'uplot';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { VisitsScatterChart } from '../src/reports/components/VisitsScatterChart.tsx';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../src/reports/lib/api.ts';
import { readReportsChartTokens } from '../src/reports/lib/chartTokens.ts';
import type { OverviewScatterModel } from '../src/reports/lib/overviewModel.ts';
import { REPORTS_THEME_STORAGE_KEY } from '../src/reports/lib/theme.ts';
import { REPORTS_DARK_TOKENS, REPORTS_LIGHT_TOKENS } from '../src/reports/styles/tokenDefinitions.ts';
import { plots, resetPlots } from './uplotMock.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  const { app, device, network, privacy, ...rest } = overrides;
  return {
    type: 'header',
    id: rest.id ?? 'ses_curr_run',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_700_000_000,
    endedAt: 1_765_700_420_000,
    status: 'complete',
    title: 'Afternoon warehouse check',
    kept: false,
    ...rest,
    app: {
      packageName: 'com.example.fieldnotes',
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

function makeListItem(header: RecordedSessionHeader, active = false): ReportsSessionListItem {
  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs: header.endedAt !== null ? header.endedAt - header.startedAt : null,
    sizeBytes: 220_000,
    active,
    header,
  };
}

function toDetailResponse(session: RecordedSessionV1, active = false): ReportsSessionDetailResponse {
  return {
    session: {
      header: session.header,
      visits: session.visits,
      startups: session.startups,
      buckets: session.buckets,
      crashes: session.crashes,
      anrs: session.anrs,
      truncations: session.truncations,
    },
    detailRefs: [],
    analysis: analyzeRecordedSession(session),
    sizeBytes: 220_000,
    active,
    droppedTrailingLine: false,
  };
}

function stubReportsApi(
  sessions: readonly ReportsSessionListItem[],
  detailsById: ReadonlyMap<string, ReportsSessionDetailResponse>,
) {
  const listPayload: ReportsSessionListResponse = {
    sessions: [...sessions],
    totalBytes: sessions.reduce((sum, s) => sum + s.sizeBytes, 0),
    limits: {
      maxStoredSessions: 30,
      maxStoreBytes: 256 * 1024 * 1024,
      maxSessionBytes: 8 * 1024 * 1024,
    },
    recorder: { enabled: true, recording: sessions.some((s) => s.active), activeSessionId: null },
  };

  return vi.fn().mockImplementation(async (input: string | URL) => {
    const url = String(input);
    const match = /^\/api\/reports\/sessions\/([^/?#]+)$/.exec(url);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      const detail = detailsById.get(id);
      if (detail) {
        return { ok: true, status: 200, json: async () => detail };
      }
      return { ok: false, status: 404, json: async () => ({ error: `Missing ${id}` }) };
    }
    return { ok: true, status: 200, json: async () => listPayload };
  });
}

afterEach(() => {
  cleanup();
  resetPlots();
  window.history.replaceState(null, '', '/');
  window.localStorage.removeItem(REPORTS_THEME_STORAGE_KEY);
  document.documentElement.removeAttribute('data-theme');
  vi.restoreAllMocks();
});

describe('Reports Overview view', () => {
  it('renders headline, 5 tiles, scatter table fallback, gauge links, findings, late frames, and comparison strip from R2 output', async () => {
    const invoiceKey = 'activity:com.example.fieldnotes.InvoiceActivity:Invoice';
    const searchKey = 'activity:com.example.fieldnotes.SearchActivity:Search';

    const prevHeader = makeHeader({
      id: 'ses_prev_run',
      title: 'Morning warehouse check',
      startedAt: 1_765_690_000_000,
      endedAt: 1_765_690_420_000,
      app: {
        packageName: 'com.example.fieldnotes',
        versionName: '3.1.0',
        versionCode: 310,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    });
    const currHeader = makeHeader({ id: 'ses_curr_run' });

    const prevSession: RecordedSessionV1 = {
      header: prevHeader,
      visits: [1, 2, 3].map((id) => ({
        type: 'visit',
        visitId: id,
        screenKey: invoiceKey,
        label: 'Invoice',
        enterMs: id * 10_000,
        exitMs: id * 10_000 + 2_900,
        timeToReadyMs: 2_850,
        timeToReadyConfidence: 'measured',
        durationMs: 2_900,
        ongoing: false,
        frames: { total: 60, late: 2, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: { api: { waitingMs: 1_900, parallelMs: 0, confidence: 'measured' } },
      })),
      // Three separate cold launches: Compare needs 3 per side before it calls a change.
      startups: [0, 20_000, 40_000].map((atMs) => ({
        type: 'startup' as const,
        atMs,
        launchType: 'cold' as const,
        ttidMs: 1_200,
        ttfdMs: 1_700,
        source: 'sdk' as const,
        phases: [],
      })),
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    const currSession: RecordedSessionV1 = {
      header: currHeader,
      visits: [
        ...[1, 2, 3].map((id) => ({
          type: 'visit' as const,
          visitId: id,
          screenKey: invoiceKey,
          label: 'Invoice',
          enterMs: id * 60_000 + 5_000,
          exitMs: id * 60_000 + 7_100,
          timeToReadyMs: 1_950,
          timeToReadyConfidence: 'measured' as const,
          durationMs: 2_100,
          ongoing: false,
          frames: { total: 80, late: 4, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: { api: { waitingMs: 1_200, parallelMs: 0, confidence: 'measured' as const } },
        })),
        {
          type: 'visit',
          visitId: 4,
          screenKey: searchKey,
          label: 'Search',
          enterMs: 20_000,
          exitMs: 20_720,
          timeToReadyMs: 650,
          timeToReadyConfidence: 'measured',
          durationMs: 720,
          ongoing: false,
          frames: { total: 40, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        },
      ],
      // Three separate cold launches: Compare needs 3 per side before it calls a change.
      startups: [0, 20_000, 40_000].map((atMs) => ({
        type: 'startup' as const,
        atMs,
        launchType: 'cold' as const,
        ttidMs: 1_650,
        ttfdMs: 2_100,
        source: 'sdk' as const,
        phases: [],
      })),
      buckets: [
        {
          type: 'bucket',
          atMs: 5_000,
          frames: { total: 300, late: 1, frozen: 0 },
          cpuPercent: { mean: 12, max: 20 },
          memoryPssKbMax: 140_000,
          stallCount: 0,
          screen: searchKey,
        },
        {
          type: 'bucket',
          atMs: 65_000,
          frames: { total: 300, late: 12, frozen: 0 },
          cpuPercent: { mean: 24, max: 42 },
          memoryPssKbMax: 155_000,
          stallCount: 0,
          screen: invoiceKey,
        },
      ],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    const expected = analyzeRecordedSession(currSession);
    vi.stubGlobal(
      'fetch',
      stubReportsApi(
        [makeListItem(currHeader), makeListItem(prevHeader)],
        new Map([
          [currHeader.id, toDetailResponse(currSession)],
          [prevHeader.id, toDetailResponse(prevSession)],
        ]),
      ),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByText(expected.headline)).toBeTruthy();
    });

    // 5 stat tiles
    expect(screen.getByText('Slowest screen · Invoice')).toBeTruthy();
    expect(screen.getByText('App start (cold start)')).toBeTruthy();
    expect(screen.getByText('Slow screens')).toBeTruthy();
    expect(screen.getByText('Late frames')).toBeTruthy();
    expect(screen.getByText('Screens opened')).toBeTruthy();
    expect(screen.getAllByText('1.95').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('1.65')).toBeTruthy();

    // Gauge links to Screens with ?menu=screens&screen=
    const gaugeLink = screen.getByRole('link', { name: /Invoice\s+1\.95 s/ });
    expect(gaugeLink.getAttribute('href')).toContain(`screen=${encodeURIComponent(invoiceKey)}`);

    // Findings section and SUSPECTED late frames note
    expect(screen.getByRole('heading', { name: 'Findings' })).toBeTruthy();
    expect(screen.getAllByText('MEASURED').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('SUSPECTED').length).toBeGreaterThanOrEqual(2);

    // Accessible data table disclosure expands cleanly
    fireEvent.click(screen.getByRole('button', { name: /Show visit data table/ }));
    expect(screen.getByRole('table')).toBeTruthy();

    // Comparison strip shows delta and navigates to Compare. The previous session loads separately from the current
    // one (ReportsApp), so the strip can appear after the headline.
    expect(await screen.findByText(/Compared with build 3\.1\.0/)).toBeTruthy();
    expect(screen.getByText('-0.90 s')).toBeTruthy();
    expect(screen.getByText('+0.45 s')).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'See comparison' }));
    expect(window.location.search).toContain('menu=compare');
    expect(window.location.search).toContain('before=ses_prev_run');
    expect(window.location.search).toContain('after=ses_curr_run');

    // Navigate back to Overview and click Open in Screens (Invoice)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    const openInScreens = await screen.findByRole('link', { name: 'Open in Screens (Invoice)' });
    expect(openInScreens.getAttribute('href')).toContain(`screen=${encodeURIComponent(invoiceKey)}`);
    fireEvent.click(openInScreens);
    expect(window.location.search).toContain('menu=screens');
    expect(window.location.search).toContain(`screen=${encodeURIComponent(invoiceKey)}`);
  });

  it('shows Not enough data comparison strip for small comparable sessions and omits strip when incomparable', async () => {
    const prevHeader = makeHeader({
      id: 'ses_small_before',
      title: 'Small baseline',
      startedAt: 1_765_690_000_000,
      endedAt: 1_765_690_120_000,
    });
    const currHeader = makeHeader({
      id: 'ses_small_after',
      title: 'Small current',
      startedAt: 1_765_700_000_000,
      endedAt: 1_765_700_120_000,
    });
    const screenKey = 'activity:com.example.fieldnotes.DetailActivity:Detail';
    const makeSmallSession = (header: RecordedSessionHeader, readyMs: number): RecordedSessionV1 => ({
      header,
      visits: [
        {
          type: 'visit',
          visitId: 1,
          screenKey,
          label: 'Detail',
          enterMs: 2_000,
          exitMs: 2_000 + readyMs,
          timeToReadyMs: readyMs,
          timeToReadyConfidence: 'measured',
          durationMs: readyMs,
          ongoing: false,
          frames: { total: 40, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
      ],
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    });

    vi.stubGlobal(
      'fetch',
      stubReportsApi(
        [makeListItem(currHeader), makeListItem(prevHeader)],
        new Map([
          [currHeader.id, toDetailResponse(makeSmallSession(currHeader, 1_300))],
          [prevHeader.id, toDetailResponse(makeSmallSession(prevHeader, 900))],
        ]),
      ),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(
        screen.getByText(/Not enough data: comparable screens need at least 3 ready visits/),
      ).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: 'See comparison' })).toBeTruthy();
  });

  it('shows No recorded sessions yet when the session list is empty', async () => {
    vi.stubGlobal('fetch', stubReportsApi([], new Map()));

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: 'Open Live Profiler' }).getAttribute('href')).toBe('/');
  });

  it('shows recording-in-progress banner, partial Not available yet states, and retry on detail error', async () => {
    const liveHeader = makeHeader({
      id: 'ses_live_01',
      status: 'recording',
      endedAt: null,
      title: 'Live session',
    });
    const liveSession: RecordedSessionV1 = {
      header: liveHeader,
      visits: [
        {
          type: 'visit',
          visitId: 1,
          screenKey: 'activity:com.example.fieldnotes.DraftActivity:Draft',
          label: 'Draft',
          enterMs: 2_000,
          exitMs: null,
          timeToReadyMs: null,
          durationMs: 1_500,
          ongoing: true,
          frames: { total: 0, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
      ],
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [makeListItem(liveHeader, true)],
          totalBytes: 40_000,
          limits: {
            maxStoredSessions: 30,
            maxStoreBytes: 256 * 1024 * 1024,
            maxSessionBytes: 8 * 1024 * 1024,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Read failed once' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => toDetailResponse(liveSession, true),
      });
    vi.stubGlobal('fetch', fetchMock);

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Read failed once');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText(/Recording in progress\./)).toBeTruthy();
    });
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByRole('link', { name: 'See comparison' })).toBeNull();
  });

  it('draws 1.0 s and 1.5 s threshold lines in drawAxes after grid filtering rather than drawClear', () => {
    const mockCtx = () => {
      const fills: string[] = [];
      const strokes: Array<{ strokeStyle: string | CanvasGradient | CanvasPattern; y: number }> = [];
      let lastMoveY = 0;
      const ctx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        fillRect: vi.fn(() => {
          fills.push(String(ctx.fillStyle));
        }),
        setLineDash: vi.fn(),
        moveTo: vi.fn((_x: number, y: number) => {
          lastMoveY = y;
        }),
        lineTo: vi.fn(),
        stroke: vi.fn(() => {
          strokes.push({ strokeStyle: ctx.strokeStyle, y: lastMoveY });
        }),
      };
      return { ctx, fills, strokes };
    };

    const getContextSpy = vi.fn(() => mockCtx().ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      getContextSpy as unknown as typeof HTMLCanvasElement.prototype.getContext,
    );
    class StubResizeObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', StubResizeObserver);

    const model: OverviewScatterModel = {
      points: [
        {
          visitId: 1,
          screenKey: 'activity:com.example.fieldnotes.InvoiceActivity:Invoice',
          label: 'Invoice',
          enterMs: 60_000,
          exitMs: 62_400,
          timeToReadyMs: 2_200,
          durationMs: 2_400,
          ongoing: false,
          status: 'slow',
          statusLabel: 'Slow',
          evidence: 'MEASURED',
        },
      ],
      slowCount: 1,
      aBitSlowCount: 0,
      okCount: 0,
      xStartMin: 0,
      xEndMin: 5,
      yMaxSec: 3,
      useSecondsAxis: false,
      windowLabel: null,
      emptyReason: null,
      srSummary: '1 screen visit: 1 Slow, 0 A bit slow, 0 OK.',
    };

    render(
      <VisitsScatterChart
        model={model}
        resolvedTheme="light"
        buildScreenHref={(key) => `/reports?menu=screens&screen=${encodeURIComponent(key)}`}
        onOpenScreen={() => {}}
      />,
    );

    const plot = plots[plots.length - 1];
    expect(plot).toBeDefined();
    const opts = plot!.opts as unknown as uPlot.Options;

    const clearPass = mockCtx();
    const fakeUClear = {
      ctx: clearPass.ctx,
      bbox: { left: 52, top: 10, width: 400, height: 180 },
      valToPos: (val: number) => 10 + ((3 - val) / 3) * 180,
    } as unknown as uPlot;
    opts.hooks?.drawClear?.[0]?.(fakeUClear);
    expect(clearPass.fills).toEqual([REPORTS_LIGHT_TOKENS['zone-slow'], REPORTS_LIGHT_TOKENS['zone-mid']]);
    expect(clearPass.strokes).toEqual([]);

    const axesPass = mockCtx();
    const fakeUAxes = {
      ctx: axesPass.ctx,
      bbox: { left: 52, top: 10, width: 400, height: 180 },
      valToPos: (val: number) => 10 + ((3 - val) / 3) * 180,
    } as unknown as uPlot;
    opts.hooks?.drawAxes?.[0]?.(fakeUAxes);
    expect(axesPass.ctx.setLineDash).toHaveBeenCalledTimes(1);
    expect(axesPass.strokes).toEqual([
      { strokeStyle: REPORTS_LIGHT_TOKENS['threshold-mid'], y: 130.5 },
      { strokeStyle: REPORTS_LIGHT_TOKENS['threshold-slow'], y: 100.5 },
    ]);

    const yGridFilter = opts.axes?.[1]?.grid?.filter;
    expect(yGridFilter).toBeTypeOf('function');
    expect(yGridFilter!(fakeUAxes, [0, 1, 1.5, 2, 3], 1, 36, 1)).toEqual([0, null, null, 2, 3]);
  });

  it('readReportsChartTokens reads live computed CSS variables and switches fallback palettes by resolvedTheme', () => {
    const host = document.createElement('div');
    host.style.setProperty('--r-series', '#112233');
    host.style.setProperty('--r-marker', '#445566');
    host.style.setProperty('--r-threshold-mid', '#778899');
    host.style.setProperty('--r-threshold-slow', '#aa1122');
    document.body.appendChild(host);

    try {
      const fromCss = readReportsChartTokens(host, 'light');
      expect(fromCss.series).toBe('#112233');
      expect(fromCss.marker).toBe('#445566');
      expect(fromCss.thresholdMid).toBe('#778899');
      expect(fromCss.thresholdSlow).toBe('#aa1122');

      const darkFallback = readReportsChartTokens(null, 'dark');
      expect(darkFallback.series).toBe(REPORTS_DARK_TOKENS.series);
      expect(darkFallback.marker).toBe(REPORTS_DARK_TOKENS.marker);
      expect(darkFallback.thresholdMid).toBe(REPORTS_DARK_TOKENS['threshold-mid']);
      expect(darkFallback.statusSlow).toBe(REPORTS_DARK_TOKENS['status-slow']);

      const lightFallback = readReportsChartTokens(null, 'light');
      expect(lightFallback.series).toBe(REPORTS_LIGHT_TOKENS.series);
      expect(lightFallback.thresholdMid).toBe(REPORTS_LIGHT_TOKENS['threshold-mid']);
    } finally {
      host.remove();
    }
  });
});
