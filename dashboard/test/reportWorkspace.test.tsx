import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_REPORT_BYTES, type ReportSnapshotV1 } from '@lionscope/protocol/report';
import { buildReportListItem, buildSyntheticReportSnapshot } from '../browser/fixture/reportData.ts';
import { ReportWorkspace } from '../src/components/report/ReportWorkspace.tsx';
import {
  buildReportChartOptions,
  formatMsAxis,
  readReportPlotTheme,
  REPORT_CHART_SYNC_KEY,
  SessionOverviewCharts,
} from '../src/components/report/SessionOverviewCharts.tsx';
import { plots, resetPlots } from './uplotMock.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

function installFlameCanvasStub(): void {
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    globalAlpha: 1,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    createPattern: vi.fn(() => null),
    measureText: vi.fn(() => ({ width: 8 })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ctx as unknown as CanvasRenderingContext2D,
  );
}

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  resetPlots();
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  installFlameCanvasStub();
  window.history.replaceState(null, '', '/?view=report');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function installFetchForReports(reports: Record<string, ReportSnapshotV1>, live: ReportSnapshotV1 | null) {
  const store = new Map<string, ReportSnapshotV1>(Object.entries(reports));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://127.0.0.1:8701');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/reports/live' && method === 'GET') {
        if (!live) {
          return new Response(JSON.stringify({ error: 'No session' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(live), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/reports' && method === 'GET') {
        const list = [...store.values()].map(buildReportListItem);
        return new Response(
          JSON.stringify({
            reports: list,
            totalBytes: 1024,
            limits: {
              maxSavedReports: 50,
              maxReportsTotalBytes: 268435456,
              maxReportBytes: MAX_REPORT_BYTES,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const match = /^\/api\/reports\/([^/]+)$/.exec(url.pathname);
      if (match?.[1]) {
        const id = decodeURIComponent(match[1]);
        const item = store.get(id);
        if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        if (method === 'GET') {
          return new Response(JSON.stringify(item), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'DELETE') {
          store.delete(id);
          return new Response(JSON.stringify({ ok: true, id }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }),
  );
}

describe('ReportWorkspace regression contracts', () => {
  it('wires Inspect HTTP detail to Slow HTTP & DB evidence table and highlights the matching row (BLOCK-002)', async () => {
    const snap = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    installFetchForReports({ [snap.id]: snap }, null);
    window.history.replaceState(null, '', `/?view=report&reportId=${snap.id}`);

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    await screen.findByRole('heading', { name: /ShopApp v4\.18\.0-debug/ });

    // Select the linked API span via the FlameView async chip (id: 7 -> POST /v1/risk/score -> http id 1)
    const apiChip = screen.getByRole('button', { name: /POST \/v1\/risk\/score/ });
    fireEvent.click(apiChip);

    const inspectBtn = screen.getByRole('button', { name: 'Inspect HTTP detail' });
    fireEvent.click(inspectBtn);

    const networkTab = screen.getByRole('tab', { name: /Slow HTTP & DB/ });
    expect(networkTab.getAttribute('aria-selected')).toBe('true');

    const networkTable = screen.getByRole('region', { name: 'Slow HTTP and DB table' });
    const highlighted = networkTable.querySelector('tr[data-evidence-row-id="http-1"]');
    expect(highlighted?.getAttribute('data-selected')).toBe('true');
  });

  it('resets selectedSpanId on parent screen switch and resets FlameView state across report switches (BLOCK-002)', async () => {
    const reportA = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      title: 'Report Alpha',
    });
    const reportB = buildSyntheticReportSnapshot({
      id: 'rpt_m200002_bb22cc33',
      title: 'Report Beta',
    });
    installFetchForReports({ [reportA.id]: reportA, [reportB.id]: reportB }, null);
    window.history.replaceState(null, '', `/?view=report&reportId=${reportA.id}`);

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    await screen.findByRole('heading', { name: 'Report Alpha' });

    // Select span #2 (LayoutInflater.inflate) on Visit #1 CheckoutActivity
    const spansTab = screen.getByRole('tab', { name: /Spans/ });
    fireEvent.click(spansTab);
    const spanRowBtn = document.querySelector<HTMLButtonElement>('button[data-span-row-id="2"]');
    expect(spanRowBtn).not.toBeNull();
    fireEvent.click(spanRowBtn!);
    const inspector = screen.getByRole('complementary', { name: 'Span inspector' });
    expect(within(inspector).getByText('LayoutInflater.inflate(activity_checkout)')).toBeTruthy();

    // Switch FlameView mode to Side-by-Side
    const sideBySideRadio = within(
      screen.getByRole('radiogroup', { name: 'Flame visualization mode' }),
    ).getByRole('radio', { name: 'Side-by-Side' });
    fireEvent.click(sideBySideRadio);
    expect(sideBySideRadio.getAttribute('aria-checked')).toBe('true');

    // Switch screen via parent Screen filter to HomeFeedActivity (Visit #2, which ALSO has span #2!)
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Screen filter' })).getByRole('button', {
        name: 'HomeFeedActivity',
      }),
    );
    // Span selection MUST clear instead of leaking span #2 onto HomeFeedActivity!
    expect(screen.getByText('Select a span')).toBeTruthy();

    // Switch to Report Beta (whose active visit also has id === 1) via Base UI Select
    fireEvent.click(screen.getByRole('combobox', { name: 'Select report source' }));
    const reportBetaOption = await screen.findByRole('option', { name: /Report Beta/ });
    fireEvent.pointerDown(reportBetaOption);
    fireEvent.mouseDown(reportBetaOption);
    fireEvent.pointerUp(reportBetaOption);
    fireEvent.mouseUp(reportBetaOption);
    fireEvent.click(reportBetaOption);
    await screen.findByRole('heading', { name: 'Report Beta' });

    // URL `?reportId=` updates to Report Beta (WARN-002)
    expect(window.location.search).toBe(`?view=report&reportId=${reportB.id}`);

    // FlameView remounted cleanly for Report Beta (back to default Left-Heavy)
    const leftHeavyRadio = within(
      screen.getByRole('radiogroup', { name: 'Flame visualization mode' }),
    ).getByRole('radio', { name: 'Left-Heavy' });
    expect(leftHeavyRadio.getAttribute('aria-checked')).toBe('true');
  });

  it('syncs and clears ?reportId= on delete and rejects oversized import files before reading file.text() (WARN-002, INFO-001)', async () => {
    const snap = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      title: 'Report To Delete',
    });
    installFetchForReports({ [snap.id]: snap }, null);
    window.history.replaceState(null, '', `/?view=report&reportId=${snap.id}`);

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    await screen.findByRole('heading', { name: 'Report To Delete' });

    // INFO-001: oversized file must fail before calling file.text()
    const oversizedTextSpy = vi.fn(async () => '{}');
    const oversizedFile = {
      name: 'huge.pftrace',
      size: MAX_REPORT_BYTES + 1024,
      text: oversizedTextSpy,
    } as unknown as File;
    const fileInput = screen.getByLabelText('Import report JSON file');
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [oversizedFile] } });
    });
    expect(oversizedTextSpy).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('16 MiB limit'),
    );

    // WARN-002: deleting the only saved report clears `?reportId=` from URL
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Report' }));
    await waitFor(() => {
      expect(window.location.search).toBe('?view=report');
    });
  });

  it('keeps active screen pill #12 visible and omits trailing footer separator when httpRedacted is false (INFO-002)', async () => {
    const base = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    const manyScreens = Array.from({ length: 12 }, (_, idx) => ({
      ...base.aggregates.byScreen[0]!,
      key: `activity:com.example.shop.Screen${idx + 1}:Screen${idx + 1}`,
      name: `Screen${idx + 1}`,
      className: `com.example.shop.Screen${idx + 1}`,
      jankPercent: 20 - idx,
    }));
    const snap = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      privacy: {
        ...base.privacy,
        httpRedacted: false as unknown as true,
      },
      aggregates: {
        ...base.aggregates,
        byScreen: manyScreens,
      },
    });
    installFetchForReports({ [snap.id]: snap }, null);
    window.history.replaceState(null, '', `/?view=report&reportId=${snap.id}`);

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    await screen.findByRole('heading', { name: /ShopApp v4\.18\.0-debug/ });

    // Select Screen12 from Screen Pain Scorecard (outside initial 10-pill slice)
    const scorecard = screen.getByRole('region', { name: 'Screen pain scorecard' });
    fireEvent.click(within(scorecard).getByRole('button', { name: 'Screen12' }));

    const screenFilter = screen.getByRole('group', { name: 'Screen filter' });
    const screen12Pill = within(screenFilter).getByRole('button', { name: 'Screen12' });
    expect(screen12Pill.getAttribute('aria-pressed')).toBe('true');

    // Footer must render "Schema v1" cleanly with no trailing " · "
    const footer = document.querySelector('footer');
    expect(footer?.textContent).toContain('Schema v1');
    expect(footer?.textContent?.trim().endsWith('·')).toBe(false);
  });
});

describe('SessionOverviewCharts uPlot sync, dual scales, and stability (WARN-001)', () => {
  it('configures uPlot cursor sync and dedicated pct scale/right-axis without conflating ms and %', () => {
    const theme = readReportPlotTheme('light');
    const opts = buildReportChartOptions({
      width: 800,
      height: 156,
      xMin: 0,
      xMax: 60,
      startSec: 0,
      theme,
      series: [
        { label: 'p90 Frame ms', scale: 'y', stroke: theme.frameLine, width: 2 },
        { label: 'Jank %', scale: 'pct', stroke: theme.jankLine, width: 1.5 },
      ],
      yFormat: formatMsAxis,
      pctAxis: true,
      budgetMs: 16.67,
      screenBands: [],
      stallMarks: [],
    });

    expect(opts.cursor?.sync).toEqual({
      key: REPORT_CHART_SYNC_KEY,
      setSeries: false,
      scales: ['x', null],
    });
    expect(opts.scales?.pct).toEqual({ auto: false, range: [0, 100] });
    expect(opts.axes).toHaveLength(3);
    expect(opts.axes?.[1]?.scale).toBe('y');
    expect(opts.axes?.[2]?.scale).toBe('pct');
    expect(opts.axes?.[2]?.side).toBe(1);
    expect(opts.axes?.[2]?.grid).toEqual({ show: false });
  });

  it('does not destroy or recreate uPlot instances on unrelated parent re-renders', () => {
    const snap = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    const { rerender } = render(<SessionOverviewCharts snapshot={snap} effectiveTheme="light" />);
    expect(plots).toHaveLength(2);
    expect(plots[0]?.destroyed).toBe(false);
    expect(plots[1]?.destroyed).toBe(false);

    // Re-rendering with the same snapshot and theme keeps existing uPlot instances alive.
    rerender(<SessionOverviewCharts snapshot={snap} effectiveTheme="light" />);
    expect(plots).toHaveLength(2);
    expect(plots[0]?.destroyed).toBe(false);
    expect(plots[1]?.destroyed).toBe(false);
  });
});
