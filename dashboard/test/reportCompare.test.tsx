import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffReportSnapshots, MAX_REPORT_BYTES, type ReportSnapshotV1 } from '@lionscope/protocol/report';
import {
  buildReportListItem,
  buildSyntheticAfterReportSnapshot,
  buildSyntheticMismatchReportSnapshot,
  buildSyntheticReportSnapshot,
} from '../browser/fixture/reportData.ts';
import { ConditionMismatchBanner } from '../src/components/report/ConditionMismatchBanner.tsx';
import { LibraryDeltaTable } from '../src/components/report/LibraryDeltaTable.tsx';
import { ReportCompareView } from '../src/components/report/ReportCompareView.tsx';
import { ReportWorkspace } from '../src/components/report/ReportWorkspace.tsx';
import { ScreenDeltaTable } from '../src/components/report/ScreenDeltaTable.tsx';
import { buildCompareKpiCards } from '../src/lib/reportCompare.ts';
import { resetPlots } from './uplotMock.ts';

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

function selectBaseUiOption(option: HTMLElement): void {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.pointerUp(option);
  fireEvent.mouseUp(option);
  fireEvent.click(option);
}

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
            totalBytes: 2048,
            limits: {
              maxSavedReports: 50,
              maxReportsTotalBytes: 268_435_456,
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

describe('ConditionMismatchBanner', () => {
  it('renders a compact Conditions matched indicator when there are no warnings', () => {
    const before = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    const after = buildSyntheticAfterReportSnapshot({ id: 'rpt_m100002_cc33dd44' });
    const diff = diffReportSnapshots(before, after);
    expect(diff.warnings).toEqual([]);

    render(<ConditionMismatchBanner warnings={diff.warnings} before={diff.before} after={diff.after} />);
    const banner = screen.getByTestId('condition-matched-banner');
    expect(banner.textContent).toContain('Conditions matched');
    expect(banner.textContent).toContain('Comparable');
    expect(banner.textContent).toContain('Pixel 8');
  });

  it('groups warnings strictly by critical -> warning -> info severity with value diffs', () => {
    const before = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    const after = buildSyntheticMismatchReportSnapshot({ id: 'rpt_m100003_ee55ff66' });
    const diff = diffReportSnapshots(before, after);

    render(<ConditionMismatchBanner warnings={diff.warnings} before={diff.before} after={diff.after} />);

    const banner = screen.getByTestId('condition-mismatch-banner');
    const groups = banner.querySelectorAll<HTMLElement>('[data-severity]');
    expect([...groups].map((el) => el.dataset.severity)).toEqual(['critical', 'warning', 'info']);

    // Verify critical mismatches (emulator vs physical, software renderer, frame source)
    const criticalGroup = groups[0]!;
    expect(criticalGroup.querySelector('[data-warning-code="emulator_vs_physical"]')).not.toBeNull();
    expect(criticalGroup.querySelector('[data-warning-code="emulator_software_renderer"]')).not.toBeNull();
    expect(criticalGroup.querySelector('[data-warning-code="different_frame_source"]')).not.toBeNull();

    // Verify warning mismatches (device model, API level, vsync, SDK protocol/options, truncated/dropped)
    const warningGroup = groups[1]!;
    expect(warningGroup.querySelector('[data-warning-code="different_device_model"]')).not.toBeNull();
    expect(warningGroup.querySelector('[data-warning-code="different_api_level"]')).not.toBeNull();
    expect(warningGroup.querySelector('[data-warning-code="different_vsync_period"]')).not.toBeNull();
    expect(warningGroup.querySelector('[data-warning-code="different_sdk_protocol"]')).not.toBeNull();
    expect(warningGroup.querySelector('[data-warning-code="different_sdk_options"]')).not.toBeNull();
    expect(warningGroup.querySelector('[data-warning-code="data_truncated_or_dropped"]')).not.toBeNull();

    // Verify info notes (duration skew, app version)
    const infoGroup = groups[2]!;
    expect(infoGroup.querySelector('[data-warning-code="duration_skew"]')).not.toBeNull();
    expect(infoGroup.querySelector('[data-warning-code="different_app_version"]')).not.toBeNull();
  });
});

describe('ReportCompareView KPI deltas, attribution shifts, and delta tables', () => {
  it('renders improved, regressed, unchanged (deadband), and unavailable KPI cards with evidence badges', () => {
    const before = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      aggregates: {
        ...buildSyntheticReportSnapshot().aggregates,
        kpis: {
          ...buildSyntheticReportSnapshot().aggregates.kpis,
          coldStartTtidMedianMs: null,
        },
      },
    });
    const after = buildSyntheticAfterReportSnapshot({
      id: 'rpt_m100002_cc33dd44',
    });

    const diff = diffReportSnapshots(before, after);
    const cards = buildCompareKpiCards(before, after, diff);
    expect(cards.find((c) => c.id === 'jank')?.direction).toBe('improved');
    expect(cards.find((c) => c.id === 'memory')?.direction).toBe('regressed');
    expect(cards.find((c) => c.id === 'cpu')?.direction).toBe('unchanged');
    expect(cards.find((c) => c.id === 'startup')?.direction).toBe('unavailable');

    render(<ReportCompareView before={before} after={after} portalContainer={null} />);

    const kpiGrid = screen.getByTestId('compare-kpi-grid');
    expect(kpiGrid.querySelector('[data-kpi-id="jank"]')?.getAttribute('data-kpi-direction')).toBe(
      'improved',
    );
    expect(kpiGrid.querySelector('[data-kpi-id="jank"]')?.textContent).toContain('Measured');

    expect(kpiGrid.querySelector('[data-kpi-id="memory"]')?.getAttribute('data-kpi-direction')).toBe(
      'regressed',
    );
    expect(kpiGrid.querySelector('[data-kpi-id="memory"]')?.textContent).toContain('Sampled');

    expect(kpiGrid.querySelector('[data-kpi-id="cpu"]')?.getAttribute('data-kpi-direction')).toBe(
      'unchanged',
    );
    expect(kpiGrid.querySelector('[data-kpi-id="cpu"]')?.textContent).toContain('noise floor');

    expect(kpiGrid.querySelector('[data-kpi-id="startup"]')?.getAttribute('data-kpi-direction')).toBe(
      'unavailable',
    );
    expect(kpiGrid.querySelector('[data-kpi-id="startup"]')?.textContent).toContain('Unavailable');

    // Attribution section renders pp shifts for 3rd-party SDK, App code, AndroidX
    const attrSection = screen.getByTestId('compare-attribution');
    expect(attrSection.textContent).toContain('3rd-Party + AndroidX share:');
    expect(attrSection.textContent).toContain('pp');
    expect(attrSection.querySelector('[data-bucket-id="third_party"]')?.textContent).toContain('pp');
    expect(attrSection.querySelector('[data-bucket-id="app"]')?.textContent).toContain('pp');
    expect(attrSection.querySelector('[data-bucket-id="androidx"]')?.textContent).toContain('pp');
  });

  it('separates before_only and after_only rows from paired rollups and supports sorting in ScreenDeltaTable and LibraryDeltaTable', () => {
    const before = buildSyntheticReportSnapshot({ id: 'rpt_m100001_aa11bb22' });
    const after = buildSyntheticAfterReportSnapshot({ id: 'rpt_m100002_cc33dd44' });
    const diff = diffReportSnapshots(before, after);

    render(
      <div>
        <ScreenDeltaTable rows={diff.screens} pairedSummary={diff.pairedScreens} />
        <LibraryDeltaTable summary={diff.libraries} />
      </div>,
    );

    // Screen paired table contains ONLY paired screens (CheckoutActivity & HomeFeedActivity)
    const pairedScreenTable = screen.getByRole('region', { name: 'Paired screen deltas' });
    expect(pairedScreenTable.textContent).toContain('CheckoutActivity');
    expect(pairedScreenTable.textContent).toContain('HomeFeedActivity');
    expect(pairedScreenTable.textContent).not.toContain('CartFragment');
    expect(pairedScreenTable.textContent).not.toContain('OrderConfirmationActivity');

    // Paired rollup explicitly notes exclusion of unpaired screens
    expect(screen.getByTestId('screen-paired-rollup').textContent).toContain(
      '2 matched · excludes 2 unpaired',
    );

    // Unpaired screens live in their own distinct section with Before only / After only badges
    const unpairedScreens = screen.getByTestId('screen-unpaired-section');
    expect(unpairedScreens.textContent).toContain('CartFragment');
    expect(unpairedScreens.textContent).toContain('Before only');
    expect(unpairedScreens.textContent).toContain('OrderConfirmationActivity');
    expect(unpairedScreens.textContent).toContain('After only');

    // Sort paired screen table by Screen name and verify aria-sort updates & row order flips
    const screenSortBtn = within(pairedScreenTable).getByRole('button', { name: 'Screen' });
    fireEvent.click(screenSortBtn);
    expect(screenSortBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    const ascRows = [...pairedScreenTable.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');
    expect(ascRows[0]).toContain('CheckoutActivity');
    expect(ascRows[1]).toContain('HomeFeedActivity');

    fireEvent.click(screenSortBtn);
    expect(screenSortBtn.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    const descRows = [...pairedScreenTable.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');
    expect(descRows[0]).toContain('HomeFeedActivity');
    expect(descRows[1]).toContain('CheckoutActivity');

    // Library paired table contains ONLY paired libraries, with before_only/after_only separated
    const pairedLibTable = screen.getByRole('region', { name: 'Paired library deltas' });
    expect(pairedLibTable.textContent).toContain('com.analytics:replay');
    expect(pairedLibTable.textContent).not.toContain('checkout-sdk');
    expect(pairedLibTable.textContent).not.toContain('coil');

    expect(screen.getByTestId('library-paired-rollup').textContent).toContain(
      '4 matched · excludes 2 unpaired',
    );

    const unpairedLibs = screen.getByTestId('library-unpaired-section');
    expect(unpairedLibs.textContent).toContain('checkout-sdk');
    expect(unpairedLibs.textContent).toContain('Before only');
    expect(unpairedLibs.textContent).toContain('coil');
    expect(unpairedLibs.textContent).toContain('After only');

    // Sort paired library table by Library / SDK
    const libSortBtn = within(pairedLibTable).getByRole('button', { name: 'Library / SDK' });
    fireEvent.click(libSortBtn);
    expect(libSortBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
  });
});

describe('ReportWorkspace Compare Mode end-to-end flows', () => {
  it('supports Saved vs Saved, Saved Baseline vs Live Session, Swap Before/After, and URL sync/cleanup', async () => {
    const baseline = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      title: 'Baseline Saved Report',
    });
    const afterSaved = buildSyntheticAfterReportSnapshot({
      id: 'rpt_m100002_cc33dd44',
      title: 'Candidate Saved Report',
    });
    const liveSnap = buildSyntheticAfterReportSnapshot({
      id: 'live',
      title: 'Live Profiling Run',
      ongoingAtCapture: true,
    });
    installFetchForReports({ [afterSaved.id]: afterSaved, [baseline.id]: baseline }, liveSnap);
    window.history.replaceState(null, '', `/?view=report&reportId=${baseline.id}`);

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={true} sessionKey="s1" />);

    await screen.findByRole('heading', { name: 'Baseline Saved Report' });

    // Switch to Compare mode
    fireEvent.click(screen.getByRole('button', { name: 'Compare (Before vs After)' }));

    // Defaults to Saved vs Saved (Baseline -> Candidate)
    await screen.findByTestId('report-compare-view');
    expect(screen.getByTestId('condition-matched-banner')).toBeTruthy();
    expect(window.location.search).toBe(
      `?view=report&compare=1&before=${baseline.id}&after=${afterSaved.id}`,
    );

    // Capture Before Jank % delta (-7.0 pp: 11.2% -> 4.2%) before swapping
    const jankCardBeforeSwap = screen.getByTestId('compare-kpi-grid').querySelector('[data-kpi-id="jank"]');
    expect(jankCardBeforeSwap?.getAttribute('data-kpi-direction')).toBe('improved');
    expect(jankCardBeforeSwap?.textContent).toContain('-7.0 pp');

    // Swap Before & After -> URL params flip and delta flips to +7.0 pp (regressed)
    fireEvent.click(screen.getByRole('button', { name: 'Swap Before and After snapshots' }));
    await waitFor(() => {
      expect(window.location.search).toBe(
        `?view=report&compare=1&before=${afterSaved.id}&after=${baseline.id}`,
      );
    });
    const jankCardAfterSwap = screen.getByTestId('compare-kpi-grid').querySelector('[data-kpi-id="jank"]');
    expect(jankCardAfterSwap?.getAttribute('data-kpi-direction')).toBe('regressed');
    expect(jankCardAfterSwap?.textContent).toContain('+7.0 pp');

    // Switch After selector to Live Session (Saved Baseline vs Live Session)
    fireEvent.click(screen.getByRole('combobox', { name: 'Select after candidate snapshot' }));
    const liveOption = await screen.findByRole('option', { name: /Live session/ });
    selectBaseUiOption(liveOption);

    await waitFor(() => {
      expect(window.location.search).toBe(`?view=report&compare=1&before=${afterSaved.id}&after=live`);
    });
    expect(screen.getByText('Live Profiling Run')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh Live' })).toBeTruthy();

    // Switch back to Single Report -> compare params cleared cleanly from URL
    fireEvent.click(screen.getByRole('button', { name: 'Single Report' }));
    await screen.findByRole('heading', { name: 'Baseline Saved Report' });
    await waitFor(() => {
      expect(window.location.search).toBe(`?view=report&reportId=${baseline.id}`);
    });
  });

  it('guards against stale out-of-order async fetches when switching compare selectors rapidly', async () => {
    const baseline = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      title: 'Baseline Report',
    });
    const slowReport = buildSyntheticMismatchReportSnapshot({
      id: 'rpt_m100002_cc33dd44',
      title: 'Slow Stale Candidate',
    });
    const fastReport = buildSyntheticAfterReportSnapshot({
      id: 'rpt_m100003_ee55ff66',
      title: 'Fast Latest Candidate',
    });

    let resolveSlowFetch: ((value: Response) => void) | null = null;
    const reportsList = [baseline, slowReport, fastReport].map(buildReportListItem);

    // Intentionally ignore AbortSignal on the slow fetch to prove monotonic sequence guard prevents overwrites.
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://127.0.0.1:8701');
        if (url.pathname === '/api/reports') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                reports: reportsList,
                totalBytes: 4096,
                limits: {
                  maxSavedReports: 50,
                  maxReportsTotalBytes: 268_435_456,
                  maxReportBytes: MAX_REPORT_BYTES,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.pathname === `/api/reports/${baseline.id}`) {
          return Promise.resolve(
            new Response(JSON.stringify(baseline), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.pathname === `/api/reports/${slowReport.id}`) {
          return new Promise<Response>((resolve) => {
            resolveSlowFetch = resolve;
          });
        }
        if (url.pathname === `/api/reports/${fastReport.id}`) {
          return Promise.resolve(
            new Response(JSON.stringify(fastReport), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }));
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/?view=report&compare=1&before=${baseline.id}&after=${slowReport.id}`,
    );

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    // Wait until slowReport fetch is in flight
    await waitFor(() => {
      expect(resolveSlowFetch).not.toBeNull();
    });
    expect(screen.getByText('Loading snapshots for comparison…')).toBeTruthy();

    // Quickly change After to fastReport while slowReport is still pending
    fireEvent.click(screen.getByRole('combobox', { name: 'Select after candidate snapshot' }));
    const fastOption = await screen.findByRole('option', { name: /Fast Latest Candidate/ });
    selectBaseUiOption(fastOption);

    await screen.findByRole('heading', { name: 'Fast Latest Candidate' });

    // Now resolve the earlier slow fetch — it MUST be ignored and NEVER overwrite Fast Latest Candidate!
    await act(async () => {
      resolveSlowFetch!(
        new Response(JSON.stringify(slowReport), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByRole('heading', { name: 'Fast Latest Candidate' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Slow Stale Candidate' })).toBeNull();
  });

  it('handles same-snapshot, empty baseline, and deleted report cleanup gracefully', async () => {
    const onlySaved = buildSyntheticReportSnapshot({
      id: 'rpt_m100001_aa11bb22',
      title: 'Solo Saved Report',
    });
    installFetchForReports({ [onlySaved.id]: onlySaved }, null);

    // Same snapshot selected on both sides disables Swap and shows clear guidance
    window.history.replaceState(
      null,
      '',
      `/?view=report&compare=1&before=${onlySaved.id}&after=${onlySaved.id}`,
    );

    render(<ReportWorkspace isVisible={true} isOnline={true} isSessionActive={false} sessionKey="s1" />);

    await screen.findByTestId('compare-same-snapshot');
    const swapBtn = screen.getByRole('button', { name: 'Swap Before and After snapshots' });
    expect(swapBtn.hasAttribute('disabled')).toBe(true);

    // Switch to Single Report and delete Solo Saved Report -> switching back to Compare shows empty baseline state
    fireEvent.click(screen.getByRole('button', { name: 'Single Report' }));
    await screen.findByRole('heading', { name: 'No profiling session captured yet' });

    // Re-select saved report to delete it
    fireEvent.click(screen.getByRole('button', { name: 'Open Latest Saved Report' }));
    await screen.findByRole('heading', { name: 'Solo Saved Report' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Report' }));
    await waitFor(() => {
      expect(window.location.search).toBe('?view=report');
    });

    // Now open Compare mode with 0 saved reports -> empty state + clean URL (no stale deleted ID!)
    fireEvent.click(screen.getByRole('button', { name: 'Compare (Before vs After)' }));
    await screen.findByTestId('compare-empty-state');
    expect(window.location.search).toBe('?view=report&compare=1&after=live');
  });
});
