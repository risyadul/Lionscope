import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  compareRecordedSessions,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { OverviewPage } from '../src/reports/components/OverviewPage.tsx';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../src/reports/lib/api.ts';
import { REPORTS_THEME_STORAGE_KEY } from '../src/reports/lib/theme.ts';
import { BreakdownBar } from '../src/reports/pages/overview/BreakdownBar.tsx';
import { buildBreakdown } from '../src/reports/pages/overview/breakdownModel.ts';
import { readTimelinePaletteTokens } from '../src/reports/pages/overview/timelineModel.ts';
import { REPORTS_PALETTE_DARK, REPORTS_PALETTE_LIGHT } from '../src/reports/styles/paletteTokens.ts';
import { Findings } from '../src/reports/pages/overview/Findings.tsx';
import { ScreenRanking } from '../src/reports/pages/overview/ScreenRanking.tsx';
import { buildAfterSession } from './reportsCompareFixtures.ts';
import { resetPlots } from './uplotMock.ts';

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

describe('Redesigned Reports Overview view', () => {
  it.each([['cold'], ['warm'], ['cold', 'warm']] as const)(
    'labels startup findings by launch type starting with %s',
    (...types) => {
      const session = buildAfterSession();
      const startups = types.map((launchType, index) => ({
        ...session.startups[index]!,
        launchType,
        ttidMs: 8000,
        ttfdMs: 8500,
      }));
      const analysis = analyzeRecordedSession({ ...session, startups, visits: [], buckets: [] });
      render(
        <Findings analysis={analysis} startups={startups} buildScreenHref={String} onOpenScreen={vi.fn()} />,
      );
      for (const type of types) expect(screen.getByText('App start (' + type + ')')).toBeTruthy();
      expect(screen.getAllByRole('button', { name: 'See steps' })).toHaveLength(types.length);
    },
  );

  it('scales the coloured stacks by the labelled medians even when a single outlier reverses the means', () => {
    const session = buildAfterSession();
    const visits = session.visits.slice(0, 8).map((visit, i) => ({
      ...visit,
      timeToReadyMs: i < 4 ? 1440 : i === 7 ? 9000 : 760,
    }));
    const { screens } = analyzeRecordedSession({ ...session, visits });
    render(<ScreenRanking screens={screens} buildScreenHref={String} onOpenScreen={vi.fn()} />);
    const links = screen.getAllByRole('link');
    expect(links[0]!.textContent).toContain('1.44 s');
    expect(links[1]!.textContent).toContain('~0.76 s');
    const widths = links.map((link) =>
      Array.from(link.querySelectorAll('svg.bg-track > rect')).reduce(
        (sum, rect) => sum + parseFloat(rect.getAttribute('width')!),
        0,
      ),
    );
    expect(widths[0]).toBeGreaterThan(90);
    expect(widths[1]! / widths[0]!).toBeCloseTo(760 / 1440);
  });

  it('renders slowest-first hero, breakdown, comparable link, compact summary, timeline filters/table, ranking, and separated Measured/Suspected findings', async () => {
    const invoiceKey = 'activity:com.example.fieldnotes.InvoiceActivity:Invoice';
    const inventoryKey = 'activity:com.example.fieldnotes.InventoryActivity:Inventory';
    const searchKey = 'activity:com.example.fieldnotes.SearchActivity:Search';
    const unreadyKey = 'activity:com.example.fieldnotes.HelpActivity:Help';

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
      startups: [],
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
          enterMs: id * 15_000,
          exitMs: id * 15_000 + 2_100,
          timeToReadyMs: 1_950,
          timeToReadyConfidence: 'measured' as const,
          durationMs: 2_100,
          ongoing: false,
          frames: { total: 80, late: 4, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {
            inflate: { waitingMs: 420, parallelMs: 0, confidence: 'measured' as const },
            api: { waitingMs: 1_180, parallelMs: 0, confidence: 'measured' as const },
          },
        })),
        {
          type: 'visit',
          visitId: 4,
          screenKey: inventoryKey,
          label: 'Inventory',
          enterMs: 70_000,
          exitMs: 71_300,
          timeToReadyMs: 1_210,
          timeToReadyConfidence: 'approximate',
          durationMs: 1_300,
          ongoing: false,
          frames: { total: 45, late: 1, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: { db: { waitingMs: 520, parallelMs: 0, confidence: 'approximate' } },
        },
        {
          type: 'visit',
          visitId: 5,
          screenKey: searchKey,
          label: 'Search',
          enterMs: 125_000,
          exitMs: 125_720,
          timeToReadyMs: 650,
          timeToReadyConfidence: 'measured',
          durationMs: 720,
          ongoing: false,
          frames: { total: 40, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        },
        {
          type: 'visit',
          visitId: 6,
          screenKey: unreadyKey,
          label: 'Help',
          enterMs: 130_000,
          exitMs: 130_600,
          timeToReadyMs: null,
          durationMs: 600,
          ongoing: false,
          frames: { total: 20, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
      ],
      startups: [
        {
          type: 'startup',
          atMs: 0,
          launchType: 'cold',
          ttidMs: 5_350,
          ttfdMs: 5_800,
          source: 'sdk',
          phases: [
            { kind: 'process_init', startMs: 0, durationMs: 420 },
            { kind: 'providers_and_app', startMs: 420, durationMs: 1_960 },
          ],
        },
      ],
      buckets: [
        {
          type: 'bucket',
          atMs: 65_000,
          frames: { total: 300, late: 28, frozen: 1 },
          cpuPercent: { mean: 24, max: 42 },
          memoryPssKbMax: 155_000,
          stallCount: 0,
          screen: inventoryKey,
        },
        {
          type: 'bucket',
          atMs: 125_000,
          frames: { total: 300, late: 2, frozen: 0 },
          cpuPercent: { mean: 12, max: 20 },
          memoryPssKbMax: 140_000,
          stallCount: 0,
          screen: searchKey,
        },
      ],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    const expected = analyzeRecordedSession(currSession);
    expect(expected.findings.some((f) => f.kind === 'late_frame_cluster')).toBe(true);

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

    // 1. Slowest screen hero + breakdown + previous build link
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Invoice is slow on every visit' }),
    ).toBeTruthy();
    expect(screen.getAllByText('1.95 s').length).toBeGreaterThanOrEqual(2);
    expect(document.querySelectorAll('.metrics > section')).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Slowest screen timing' }));
    expect(await screen.findByRole('heading', { name: 'Where its time goes' })).toBeTruthy();
    expect(screen.getByText(/Striped: 0\.35 s with no step recorded\./)).toBeTruthy();

    const compareLink = await screen.findByRole('link', { name: '0.90 s faster than 3.1.0' });
    expect(compareLink.getAttribute('href')).toContain('menu=compare');

    // 2. Compact App start / Late frames / Other screens summary
    expect(screen.getByText('5.35 s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'App start timing' }));
    expect(await screen.findByText('Cold start, limit 5.00 s')).toBeTruthy();
    expect(screen.getByText('5.0%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Frame totals' }));
    expect(await screen.findByText(/30 of 600 frames, 1 frozen/)).toBeTruthy();

    // 3. VisitsPanel timed-visits wording, legend filters, and accessible table
    expect(screen.getByText(/5 timed visits, 1 more without a time/)).toBeTruthy();
    const statusGroup = screen.getByRole('group', { name: 'Status' });
    expect(within(statusGroup).getByRole('button', { name: /Slow\s*3/ })).toBeTruthy();
    expect(within(statusGroup).getByRole('button', { name: /A bit slow\s*1/ })).toBeTruthy();
    expect(within(statusGroup).getByRole('button', { name: /OK\s*1/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Show table' }));
    expect(screen.getByRole('region', { name: 'Visits table' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Late frames table' })).toBeTruthy();
    // Estimate in table carries ~
    expect(within(screen.getByRole('region', { name: 'Visits table' })).getByText('~1.21 s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show chart' }));

    // 4. Slowest-first screen ranking carries ~ on estimated Inventory and links to Screens
    const rankingHeading = screen.getByRole('heading', { name: 'Screen ranking' });
    const rankingSection = rankingHeading.closest('section')!;
    expect(within(rankingSection).getByText('~1.21 s')).toBeTruthy();
    const invoiceRankLink = within(rankingSection).getByRole('link', { name: /Invoice/ });
    expect(invoiceRankLink.getAttribute('href')).toContain(`screen=${encodeURIComponent(invoiceKey)}`);

    // 5. Bottlenecks keeps Measured and Suspected apart, uses estimated frame cost (not extra wait), and exposes See steps
    const findingsSection = screen.getByRole('heading', { name: 'Bottlenecks' }).closest('section')!;
    fireEvent.click(within(findingsSection).getByRole('button', { name: 'Bottleneck methodology' }));
    const legend = await screen.findByRole('dialog', { name: 'Bottleneck methodology' });
    expect(
      within(legend).getByText(
        'Extra wait: time past 1.0 s across visits, or past the app-start limit across launches; late-frame values are estimated costs',
      ),
    ).toBeTruthy();
    const measuredHeading = within(findingsSection).getByRole('heading', { name: 'Measured' });
    const suspectedHeading = within(findingsSection).getByRole('heading', { name: 'Suspected — not proven' });
    const measuredList = measuredHeading.closest('div')!;
    const suspectedList = suspectedHeading.closest('div')!;
    expect(within(measuredList).getByText(/Invoice is slow to become ready/)).toBeTruthy();
    expect(
      within(measuredList).getByText(/Cold startup reached the 5\.00 s Android vitals limit/),
    ).toBeTruthy();
    expect(within(suspectedList).getByText(/Late frames clustered when Inventory opened/)).toBeTruthy();
    expect(within(suspectedList).getByText(/estimated frame cost/)).toBeTruthy();
    expect(within(suspectedList).queryByText(/extra wait/)).toBeNull();
    expect(within(suspectedList).getByText(/To confirm:/)).toBeTruthy();

    // See steps popover shows recorded startup phases
    fireEvent.click(within(measuredList).getByRole('button', { name: 'See steps' }));
    expect(await screen.findByText('App start, step by step')).toBeTruthy();
    expect(screen.getByText('Providers + Application.onCreate')).toBeTruthy();
    expect(screen.getByText('1.96 s')).toBeTruthy();

    // 6. Navigate via hero compare link
    fireEvent.click(compareLink);
    expect(window.location.search).toContain('menu=compare');
    expect(window.location.search).toContain('before=ses_prev_run');
    expect(window.location.search).toContain('after=ses_curr_run');

    // Navigate back to Overview and click Open screen
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    const openScreenLink = await screen.findByRole('link', { name: 'Open screen (Invoice)' });
    fireEvent.click(openScreenLink);
    expect(window.location.search).toContain('menu=screens');
    expect(window.location.search).toContain(`screen=${encodeURIComponent(invoiceKey)}`);
  });

  it('renders overlapping breakdown bars from 0 s instead of end-to-end when overlapWaitingMs > 0', () => {
    const screenKey = 'activity:com.example.fieldnotes.CartActivity:Cart';
    const session: RecordedSessionV1 = {
      header: makeHeader({ id: 'ses_overlap' }),
      visits: [
        {
          type: 'visit',
          visitId: 1,
          screenKey,
          label: 'Cart',
          enterMs: 10_000,
          exitMs: 11_400,
          timeToReadyMs: 1_200,
          timeToReadyConfidence: 'measured',
          durationMs: 1_400,
          ongoing: false,
          frames: { total: 60, late: 0, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {
            api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 600, parallelMs: 0, confidence: 'measured' },
          },
        },
      ],
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };
    const analyzedScreen = analyzeRecordedSession(session).screens[0]!;
    const model = buildBreakdown(analyzedScreen)!;
    const { container } = render(<BreakdownBar model={model} screenLabel="Cart" />);

    const fig = container.querySelector('[data-layout="overlapping"]');
    expect(fig).not.toBeNull();
    expect(fig!.getAttribute('aria-label')).toContain('0.30 s step overlap');
    const rects = Array.from(fig!.querySelectorAll('ol svg rect'));
    expect(rects).toHaveLength(2);
    expect(rects.every((rect) => rect.getAttribute('x') === '0')).toBe(true);

    const estSession: RecordedSessionV1 = {
      ...session,
      visits: [
        {
          ...session.visits[0]!,
          timeToReadyConfidence: 'approximate',
        },
      ],
    };
    const estScreen = analyzeRecordedSession(estSession).screens[0]!;
    const estModel = buildBreakdown(estScreen)!;
    const estRender = render(<BreakdownBar model={estModel} screenLabel="Cart" />);
    const estFig = estRender.container.querySelector('[data-layout="overlapping"]')!;
    expect(estFig.getAttribute('aria-label')).toContain('Average Cart visit, ~1.20 s; ~0.30 s step overlap');
  });

  it('shows median-launch steps in See steps and uses startup-specific legend for app-start-only findings', async () => {
    const header = makeHeader({ id: 'ses_multi_startup' });
    const session: RecordedSessionV1 = {
      header,
      visits: [],
      startups: [
        {
          type: 'startup',
          atMs: 0,
          launchType: 'cold',
          ttidMs: 5_200,
          ttfdMs: null,
          source: 'sdk',
          phases: [
            { kind: 'process_init', startMs: 0, durationMs: 400 },
            { kind: 'providers_and_app', startMs: 400, durationMs: 1_200 },
          ],
        },
        {
          type: 'startup',
          atMs: 60_000,
          launchType: 'cold',
          ttidMs: 5_400,
          ttfdMs: null,
          source: 'sdk',
          phases: [
            { kind: 'process_init', startMs: 0, durationMs: 500 },
            { kind: 'providers_and_app', startMs: 500, durationMs: 1_440 },
          ],
        },
        {
          type: 'startup',
          atMs: 120_000,
          launchType: 'cold',
          ttidMs: 9_000,
          ttfdMs: null,
          source: 'sdk',
          phases: [
            { kind: 'process_init', startMs: 0, durationMs: 700 },
            { kind: 'providers_and_app', startMs: 700, durationMs: 6_100 },
          ],
        },
      ],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    vi.stubGlobal(
      'fetch',
      stubReportsApi([makeListItem(header)], new Map([[header.id, toDetailResponse(session)]])),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    const findingsSection = (await screen.findByRole('heading', { name: 'Bottlenecks' })).closest('section')!;
    fireEvent.click(within(findingsSection).getByRole('button', { name: 'Bottleneck methodology' }));
    const legend = await screen.findByRole('dialog', { name: 'Bottleneck methodology' });
    expect(
      within(legend).getByText('Extra wait: time past the app-start limit across launches'),
    ).toBeTruthy();
    expect(within(legend).queryByText(/1\.0 s/)).toBeNull();

    fireEvent.click(within(findingsSection).getByRole('button', { name: 'See steps' }));
    const popover = (await screen.findByText('App start, step by step')).closest(
      '[data-slot="popover-content"]',
    )!;
    expect(
      within(popover as HTMLElement).getByText('Launch #2 of 3 (at 1:00), matching the median'),
    ).toBeTruthy();
    expect(within(popover as HTMLElement).getByText('1.44 s')).toBeTruthy();
    expect(within(popover as HTMLElement).getByText('5.40 s')).toBeTruthy();
    expect(within(popover as HTMLElement).queryByText('6.10 s')).toBeNull();
    expect(within(popover as HTMLElement).queryByText('9.00 s')).toBeNull();
  });

  it('omits comparison link when the previous session is not comparable', async () => {
    const screenKey = 'activity:com.example.fieldnotes.CheckoutActivity:Checkout';
    const prevHeader = makeHeader({
      id: 'ses_incomp_prev',
      title: 'API 34 run',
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
      device: {
        model: 'Pixel 8',
        apiLevel: 34,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
    });
    const currHeader = makeHeader({
      id: 'ses_incomp_curr',
      title: 'API 35 run',
      startedAt: 1_765_700_000_000,
      endedAt: 1_765_700_420_000,
      device: {
        model: 'Pixel 8',
        apiLevel: 35,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
    });
    const makeRun = (header: RecordedSessionHeader, readyMs: number): RecordedSessionV1 => ({
      header,
      visits: [1, 2, 3].map((i) => ({
        type: 'visit',
        visitId: i,
        screenKey,
        label: 'Checkout',
        enterMs: i * 15_000,
        exitMs: i * 15_000 + readyMs,
        timeToReadyMs: readyMs,
        timeToReadyConfidence: 'measured',
        durationMs: readyMs,
        ongoing: false,
        frames: { total: 60, late: 1, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {},
      })),
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    });

    const prevSession = makeRun(prevHeader, 1_100);
    const currSession = makeRun(currHeader, 1_900);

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

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Checkout is slow on every visit' }),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: /than|since|compare/i })).toBeNull();

    cleanup();

    // Also pin direct OverviewPage behaviour when findPreviousComparable returned a session whose detailed comparison is incomparable.
    const comparison = compareRecordedSessions(prevSession, currSession);
    expect(comparison.comparability.comparable).toBe(false);
    render(
      <OverviewPage
        route={{ menu: 'overview', session: currHeader.id, screen: null, before: null, after: null }}
        resolvedTheme="light"
        sessionsState={{
          status: 'ready',
          data: {
            sessions: [makeListItem(currHeader), makeListItem(prevHeader)],
            totalBytes: 440_000,
            limits: { maxStoredSessions: 30, maxStoreBytes: 268_435_456, maxSessionBytes: 8_388_608 },
          },
          error: null,
        }}
        activeSession={makeListItem(currHeader)}
        detailState={{
          status: 'ready',
          sessionId: currHeader.id,
          data: toDetailResponse(currSession),
          error: null,
        }}
        previousComparable={makeListItem(prevHeader)}
        comparison={comparison}
        onRetryDetail={() => {}}
        onRefresh={() => {}}
        onOpenScreen={() => {}}
        onOpenCompare={() => {}}
      />,
    );
    expect(screen.queryByRole('link', { name: /than|since|compare/i })).toBeNull();
  });

  it('never auto-picks an imported copy as the Overview Compared with baseline', async () => {
    const screenKey = 'activity:com.example.fieldnotes.CheckoutActivity:Checkout';
    const realPrevHeader = makeHeader({
      id: 'ses_real_prev',
      title: 'Real previous run',
      startedAt: 1_765_690_000_000,
      endedAt: 1_765_690_420_000,
      app: {
        packageName: 'com.example.fieldnotes',
        versionName: '3.0.0',
        versionCode: 300,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    });
    const importedHeader = makeHeader({
      id: 'ses_imported_between',
      title: 'Imported copy',
      startedAt: 1_765_695_000_000,
      endedAt: 1_765_695_420_000,
      importedAt: 1_765_700_500_000,
      app: {
        packageName: 'com.example.fieldnotes',
        versionName: '3.1.0',
        versionCode: 310,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    });
    const currHeader = makeHeader({
      id: 'ses_curr_overview_imp',
      startedAt: 1_765_700_000_000,
      endedAt: 1_765_700_420_000,
    });
    const makeRun = (header: RecordedSessionHeader, readyMs: number): RecordedSessionV1 => ({
      header,
      visits: [1, 2, 3].map((i) => ({
        type: 'visit',
        visitId: i,
        screenKey,
        label: 'Checkout',
        enterMs: i * 15_000,
        exitMs: i * 15_000 + readyMs,
        timeToReadyMs: readyMs,
        timeToReadyConfidence: 'measured',
        durationMs: readyMs,
        ongoing: false,
        frames: { total: 60, late: 1, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {},
      })),
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    });

    const realPrev = makeRun(realPrevHeader, 2_700);
    const importedSession = makeRun(importedHeader, 2_500);
    const currSession = makeRun(currHeader, 1_900);
    const importedItem: ReportsSessionListItem = {
      ...makeListItem(importedHeader),
      imported: true,
      importedAt: importedHeader.importedAt ?? null,
    };

    vi.stubGlobal(
      'fetch',
      stubReportsApi(
        [makeListItem(currHeader), importedItem, makeListItem(realPrevHeader)],
        new Map([
          [currHeader.id, toDetailResponse(currSession)],
          [importedHeader.id, toDetailResponse(importedSession)],
          [realPrevHeader.id, toDetailResponse(realPrev)],
        ]),
      ),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    const compareLink = await screen.findByRole('link', { name: '0.80 s faster than 3.0.0' });
    expect(compareLink.getAttribute('href')).toContain('before=ses_real_prev');
    expect(compareLink.getAttribute('href')).not.toContain('ses_imported_between');

    cleanup();
    vi.restoreAllMocks();

    vi.stubGlobal(
      'fetch',
      stubReportsApi(
        [makeListItem(currHeader), importedItem],
        new Map([
          [currHeader.id, toDetailResponse(currSession)],
          [importedHeader.id, toDetailResponse(importedSession)],
        ]),
      ),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Checkout is slow on every visit' }),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: /than|since|compare/i })).toBeNull();
  });

  it('pages Visits table in batches of 200 for a 10,000-visit session and expands on demand', async () => {
    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const header = makeHeader({
      id: 'ses_10k',
      endedAt: 1_765_701_800_000,
    });
    const session: RecordedSessionV1 = {
      header,
      visits: Array.from({ length: 10_000 }, (_, i) => ({
        type: 'visit',
        visitId: i + 1,
        screenKey: homeKey,
        label: 'Home',
        enterMs: i * 180,
        exitMs: i * 180 + 500,
        timeToReadyMs: i % 100 === 0 ? 1_700 : 450,
        timeToReadyConfidence: 'measured',
        durationMs: 500,
        ongoing: false,
        frames: { total: 30, late: 0, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {},
      })),
      startups: [],
      buckets: [],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    vi.stubGlobal(
      'fetch',
      stubReportsApi([makeListItem(header)], new Map([[header.id, toDetailResponse(session)]])),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);

    await screen.findByText(/10,000 visits/);
    fireEvent.click(screen.getByRole('button', { name: 'Show table' }));

    const tableRegion = screen.getByRole('region', { name: 'Visits table' });
    expect(within(tableRegion).getAllByRole('row')).toHaveLength(201); // 1 header + 200 data rows
    expect(screen.getByText('Showing 200 of 10,000 visits')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Show 200 more' }));
    expect(within(tableRegion).getAllByRole('row')).toHaveLength(401);
    expect(screen.getByText('Showing 400 of 10,000 visits')).toBeTruthy();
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
    expect(screen.queryByRole('link', { name: /than|since/ })).toBeNull();
  });

  it('readTimelinePaletteTokens reads live CSS custom properties and falls back to R10/R11 light and dark tokens', () => {
    const host = document.createElement('div');
    host.style.setProperty('--slow', '#aa1122');
    host.style.setProperty('--mid', '#775500');
    host.style.setProperty('--data-1', '#112233');
    host.style.setProperty('--data-2', '#445566');
    document.body.appendChild(host);

    try {
      const fromCss = readTimelinePaletteTokens(host, 'light');
      expect(fromCss.slow).toBe('#aa1122');
      expect(fromCss.mid).toBe('#775500');
      expect(fromCss.data1).toBe('#112233');
      expect(fromCss.data2).toBe('#445566');

      const darkFallback = readTimelinePaletteTokens(null, 'dark');
      expect(darkFallback.slow).toBe(REPORTS_PALETTE_DARK.slow);
      expect(darkFallback.mid).toBe(REPORTS_PALETTE_DARK.mid);
      expect(darkFallback.data1).toBe(REPORTS_PALETTE_DARK['data-1']);
      expect(darkFallback.slowZone).toBe(REPORTS_PALETTE_DARK['slow-zone']);

      const lightFallback = readTimelinePaletteTokens(null, 'light');
      expect(lightFallback.slow).toBe(REPORTS_PALETTE_LIGHT.slow);
      expect(lightFallback.mid).toBe(REPORTS_PALETTE_LIGHT.mid);
      expect(lightFallback.data1).toBe(REPORTS_PALETTE_LIGHT['data-1']);
      expect(lightFallback.slowZone).toBe(REPORTS_PALETTE_LIGHT['slow-zone']);
    } finally {
      host.remove();
    }
  });

  it('renders a merged multi-screen late-frame cluster as Suspected without rendering StartupStepsPopover', async () => {
    const startedAt = 1_765_700_000_000;
    const header = makeHeader({
      id: 'ses_merged_cluster',
      startedAt,
      endedAt: startedAt + 180_000,
    });
    const cartKey = 'activity:com.example.fieldnotes.CartActivity:Cart';
    const catalogKey = 'activity:com.example.fieldnotes.CatalogActivity:Catalog';
    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const mergedSession: RecordedSessionV1 = {
      header,
      visits: [
        {
          type: 'visit',
          visitId: 1,
          screenKey: homeKey,
          label: 'Home',
          enterMs: 5_000,
          exitMs: 9_000,
          timeToReadyMs: 420,
          timeToReadyConfidence: 'measured',
          durationMs: 4_000,
          ongoing: false,
          frames: { total: 120, late: 8, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
        {
          type: 'visit',
          visitId: 2,
          screenKey: catalogKey,
          label: 'Catalog',
          enterMs: 18_000,
          exitMs: 22_000,
          timeToReadyMs: 390,
          timeToReadyConfidence: 'measured',
          durationMs: 4_000,
          ongoing: false,
          frames: { total: 120, late: 10, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
        {
          type: 'visit',
          visitId: 3,
          screenKey: cartKey,
          label: 'Cart',
          enterMs: 35_000,
          exitMs: 39_000,
          timeToReadyMs: 410,
          timeToReadyConfidence: 'measured',
          durationMs: 4_000,
          ongoing: false,
          frames: { total: 120, late: 11, frozen: 0 },
          stalls: { count: 0, blockedMs: 0 },
          breakdown: {},
        },
      ],
      startups: [],
      buckets: [
        {
          type: 'bucket',
          atMs: 0,
          frames: { total: 600, late: 29, frozen: 0 },
          cpuPercent: { mean: 20, max: 40 },
          memoryPssKbMax: 160_000,
          stallCount: 0,
          screen: homeKey,
        },
        {
          type: 'bucket',
          atMs: 60_000,
          frames: { total: 600, late: 2, frozen: 0 },
          cpuPercent: { mean: 14, max: 25 },
          memoryPssKbMax: 158_000,
          stallCount: 0,
          screen: 'activity:Other:Other',
        },
        {
          type: 'bucket',
          atMs: 120_000,
          frames: { total: 600, late: 2, frozen: 0 },
          cpuPercent: { mean: 14, max: 25 },
          memoryPssKbMax: 158_000,
          stallCount: 0,
          screen: 'activity:Other:Other',
        },
      ],
      details: [],
      crashes: [],
      anrs: [],
      truncations: [],
    };

    const detailsMap = new Map([[header.id, toDetailResponse(mergedSession)]]);
    vi.stubGlobal('fetch', stubReportsApi([makeListItem(header)], detailsMap));

    window.history.replaceState(null, '', `/reports?menu=overview&session=${header.id}`);
    render(<ReportsApp />);

    const heading = await screen.findByRole('heading', { name: 'Suspected — not proven' });
    const suspectedGroup = heading.closest('div')!;
    expect(within(suspectedGroup).getAllByRole('listitem')).toHaveLength(1);
    expect(
      within(suspectedGroup).getByRole('heading', {
        name: 'Late frames clustered when Cart, Catalog, and Home opened',
      }),
    ).toBeTruthy();
    expect(
      within(suspectedGroup).getByText(
        /29 late frames occurred across 1 minute when Cart, Catalog, and Home opened/,
      ),
    ).toBeTruthy();
    expect(within(suspectedGroup).queryByRole('button', { name: 'See steps' })).toBeNull();
    expect(within(suspectedGroup).getByRole('link', { name: 'Open Catalog' })).toBeTruthy();
    expect(within(suspectedGroup).getByRole('link', { name: 'Open Cart' })).toBeTruthy();
    expect(within(suspectedGroup).getByRole('link', { name: 'Open Home' })).toBeTruthy();
  });
});
