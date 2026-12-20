import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  analyzeRecordedSession,
  type RecordedDetailRecord,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenDetails } from '../src/reports/components/ScreenDetails.tsx';
import type { ReportsVisitDetailResponse } from '../src/reports/lib/api.ts';
import { ReportsCspProvider } from '../src/reports/primitives/index.ts';
import {
  DB_THREAD,
  ORDERS_KEY,
  ORDERS_MEDIAN_VISIT,
  ORDERS_SLOWEST_VISIT,
  STOPPED_VISIT_SCREEN_KEY,
  buildDetailsSession,
  buildStoppedVisitDetailsSession,
} from './reportsDetailsFixtures.ts';

function renderScreenDetails(
  recorded: RecordedSessionV1,
  screenKey = ORDERS_KEY,
  options: {
    missingDetail?: boolean;
    errorDetail?: string;
    detailOverride?: (detail: RecordedDetailRecord) => RecordedDetailRecord;
  } = {},
) {
  const analysis = analyzeRecordedSession(recorded);
  const screenItem = analysis.screens.find((s) => s.screenKey === screenKey)!;

  const fetchMock = vi.fn().mockImplementation(async (input: string | URL) => {
    const url = String(input);
    const match = /\/visits\/(\d+)\/detail$/.exec(url);
    if (!match) {
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    }
    if (options.errorDetail) {
      return { ok: false, status: 500, json: async () => ({ error: options.errorDetail }) };
    }
    const visitId = Number(match[1]);
    const detail = recorded.details.find((d) => d.visitId === visitId);
    if (!detail || options.missingDetail) {
      return { ok: false, status: 404, json: async () => ({ error: 'No detail payload' }) };
    }
    const payload: ReportsVisitDetailResponse = {
      sessionId: recorded.header.id,
      visit: recorded.visits.find((v) => v.visitId === visitId)!,
      detail: options.detailOverride ? options.detailOverride(detail) : detail,
      slots: [detail.slot],
      privacy: recorded.header.privacy,
    };
    return { ok: true, status: 200, json: async () => payload };
  });
  vi.stubGlobal('fetch', fetchMock);

  render(
    <ReportsCspProvider>
      <ScreenDetails
        sessionId={recorded.header.id}
        analysis={analysis}
        screen={screenItem}
        resolvedTheme="light"
      />
    </ReportsCspProvider>,
  );

  return { fetchMock, analysis, screenItem };
}

async function pickSelectOption(comboboxName: string, optionName: RegExp | string) {
  fireEvent.click(screen.getByRole('combobox', { name: comboboxName }));
  const option = await screen.findByRole('option', { name: optionName });
  fireEvent.pointerDown(option);
  fireEvent.click(option);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reports Show details (ScreenDetails, VisitWaterfall, StepFacts, FunctionTimesTable)', () => {
  it('loads the typical visit with technical metrics, waterfall tree, and collapsed Time per function', async () => {
    const session = buildDetailsSession();
    const { fetchMock } = renderScreenDetails(session);

    const tree = await screen.findByRole('tree', { name: 'Steps of this visit, by start time' });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/reports/sessions/${session.header.id}/visits/${ORDERS_MEDIAN_VISIT}/detail`,
      expect.anything(),
    );

    const metrics = screen.getByLabelText('Technical metrics for this visit');
    expect(metrics.textContent).toContain('TTID');
    expect(metrics.textContent).toContain('Not available yet');
    expect(metrics.textContent).toContain('2.26 s');
    expect(metrics.textContent).toContain('0.32 s');
    expect(metrics.textContent).toContain('11');

    // Slow branches open first: OrdersActivity children stay collapsed initially.
    const items = within(tree).getAllByRole('treeitem');
    expect(items.map((el) => el.getAttribute('aria-label'))).toEqual([
      expect.stringMatching(
        /^OrdersActivity\.onCreate, 0\.18 s, starts at 0 s, main, the screen was waiting for it$/,
      ),
      expect.stringMatching(
        /^GET \/v1\/orders, 1\.30 s, starts at 0\.18 s, thread 41, the screen was waiting for it$/,
      ),
      expect.stringMatching(/^OrderDao\.recent\(\), 0\.48 s, starts at 0\.40 s, thread 47, ran alongside/),
      expect.stringMatching(/^load avatar, 0\.20 s, starts at 0\.90 s, main, the screen was waiting for it$/),
      expect.stringMatching(/^OrdersTracker\.screenReady, 85 ms, starts at 2\.30 s, main, ran after/),
    ]);

    const functionsToggle = screen.getByRole('button', { name: /^Time per function/ });
    expect(functionsToggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('supports ARIA tree keyboard navigation, short-sibling groups, StepFacts, and zoom', async () => {
    renderScreenDetails(buildDetailsSession());
    const tree = await screen.findByRole('tree');

    expect(screen.getByText('Select a step')).toBeTruthy();
    tree.focus();
    expect(await screen.findByRole('button', { name: 'Inspect step' })).toBeTruthy();
    expect(screen.queryByText('Select a step')).toBeNull();
    fireEvent.keyDown(tree, { key: 'ArrowRight' }); // expands OrdersActivity.onCreate
    expect(
      within(tree)
        .getAllByRole('treeitem')
        .some((el) => /4 short steps/.test(el.getAttribute('aria-label') ?? '')),
    ).toBe(true);

    fireEvent.keyDown(tree, { key: 'ArrowRight' }); // moves into inflate activity_orders
    expect(tree.getAttribute('aria-activedescendant')).toContain('step:2');

    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // moves onto "4 short steps"
    fireEvent.keyDown(tree, { key: 'Enter' }); // expands short-step group
    expect(
      within(tree)
        .getAllByRole('treeitem')
        .filter((el) => /ItemAdapter\.bind/.test(el.getAttribute('aria-label') ?? '')),
    ).toHaveLength(4);

    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // moves onto first ItemAdapter.bind
    fireEvent.keyDown(tree, { key: 'Enter' }); // opens StepFacts
    const facts = await screen.findByRole('region', { name: 'Facts about ItemAdapter.bind' });
    expect(facts.textContent).toContain('Starts at0.12 s');
    expect(facts.textContent).toContain('InsideOrdersActivity.onCreate');
    expect(facts.textContent).toContain('EvidenceMeasured');

    fireEvent.click(within(facts).getByRole('button', { name: 'Zoom to this step' }));
    const resetZoom = screen.getByRole('button', { name: 'Show the whole visit' });
    fireEvent.click(resetZoom);
    expect(screen.queryByRole('button', { name: 'Show the whole visit' })).toBeNull();

    fireEvent.keyDown(facts, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Facts about ItemAdapter.bind' })).toBeNull();
    expect(document.activeElement).toBe(tree);
  });

  it('filters by query, thread, waiting path only, and sorts longest first with empty-state reset', async () => {
    renderScreenDetails(buildDetailsSession());
    const tree = await screen.findByRole('tree');

    const search = screen.getByRole('searchbox', { name: 'Find a step by name or library' });
    fireEvent.change(search, { target: { value: 'ItemAdapter' } });
    expect(screen.getByText(/4 steps of 10, 24 ms of their own time/)).toBeTruthy();
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(5); // context parent + 4 matches

    fireEvent.change(search, { target: { value: 'okhttp3' } });
    expect(screen.getByText(/1 step of 10/)).toBeTruthy();
    expect(within(screen.getByRole('tree')).getAllByRole('treeitem')).toHaveLength(1);

    fireEvent.change(search, { target: { value: 'missing-step-xyz' } });
    expect(screen.getByText(/No step matches\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all steps' }));
    expect(await screen.findByRole('tree')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Critical path'));
    expect(
      within(screen.getByRole('tree'))
        .getAllByRole('treeitem')
        .every((el) => !/ran alongside|ran after/i.test(el.getAttribute('aria-label') ?? '')),
    ).toBe(true);
    fireEvent.click(screen.getByLabelText('Critical path'));

    // Switch Thread filter via Base UI Select
    await pickSelectOption('Thread', new RegExp(`^thread ${DB_THREAD}`));
    expect(within(screen.getByRole('tree')).getAllByRole('treeitem')).toHaveLength(1);

    await pickSelectOption('Thread', 'All threads');

    await pickSelectOption('Order', 'Longest first');
    const sortedItems = within(screen.getByRole('tree')).getAllByRole('treeitem');
    expect(sortedItems[0]!.getAttribute('aria-label')).toMatch(/^GET \/v1\/orders, 1\.30 s/);
  });

  it('opens Time per function backed by methodStats, marks joined steps, and clears marking', async () => {
    renderScreenDetails(buildDetailsSession());
    await screen.findByRole('tree');

    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));
    expect(screen.getByText('Total (inclusive)')).toBeTruthy();
    expect(screen.getByText('Own (steps)')).toBeTruthy();
    expect(screen.getByText('CountryJsonAdapter.fromJson')).toBeTruthy();
    expect(screen.getByText('0 of 90 calls recorded as steps')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'CountryJsonAdapter.fromJson' })).toBeNull();

    // Semantic recorded steps (API, DB, image, inflate) stay visible and markable alongside methodStats rows.
    const apiFnButton = await screen.findByRole('button', { name: 'GET /v1/orders' });
    expect(screen.getByRole('button', { name: 'OrderDao.recent()' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'load avatar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'inflate activity_orders' })).toBeTruthy();
    fireEvent.click(apiFnButton);
    expect(screen.getByText(/1 recorded step, 1\.30 s of their own time/)).toBeTruthy();
    expect(within(screen.getByRole('tree')).getAllByRole('treeitem', { name: /, marked$/ })).toHaveLength(1);

    const fnButton = await screen.findByRole('button', { name: 'ItemAdapter.bind' });
    expect(screen.getByText('4 of 12 calls recorded as steps')).toBeTruthy();
    fireEvent.click(fnButton);

    expect(fnButton.getAttribute('aria-pressed')).toBe('true');
    expect(
      screen.getByText(
        /4 of 12 calls recorded as steps, 42 ms total \(inclusive\), 24 ms own time in recorded steps/,
      ),
    ).toBeTruthy();
    const marked = within(screen.getByRole('tree')).getAllByRole('treeitem', { name: /, marked$/ });
    expect(marked).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(within(screen.getByRole('tree')).queryAllByRole('treeitem', { name: /, marked$/ })).toEqual([]);
  });

  it('reconciles visit-boundary disagreements honestly in the table and Marked banner without claiming 4 of 2', async () => {
    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        spans: detail.spans.map((s) =>
          s.id === 10
            ? { ...s, startOffsetMs: -40, durationMs: 70, selfMs: 70, carriedOver: true as const }
            : s,
        ),
        methodStats: {
          truncated: false,
          rows: [{ libIdx: 0, methodIdx: 5, count: 2, totalMs: 12, maxMs: 7 }],
        },
      }),
    });
    await screen.findByRole('tree');
    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));

    expect(screen.getByText(/Includes steps across visit boundary/)).toBeTruthy();
    expect(screen.getByText(/Some steps started before or ended after this visit/)).toBeTruthy();
    expect(screen.queryByText(/4 of 2/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'ItemAdapter.bind' }));
    expect(
      screen.getByText(
        /4 calls \(includes steps across visit boundary\), 88 ms total \(inclusive\), 88 ms own time in recorded steps/,
      ),
    ).toBeTruthy();
    cleanup();

    // Mixed case: recorded steps < methodStats calls AND a carried-in step bumped longest/total at the boundary.
    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        spans: detail.spans.map((s) =>
          s.id === 10
            ? { ...s, startOffsetMs: -40, durationMs: 70, selfMs: 70, carriedOver: true as const }
            : s,
        ),
        methodStats: {
          truncated: false,
          rows: [{ libIdx: 0, methodIdx: 5, count: 10, totalMs: 25, maxMs: 7 }],
        },
      }),
    });
    await screen.findByRole('tree');
    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));

    expect(
      screen.getByText('4 of 10 calls recorded as steps · includes steps across visit boundary'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'ItemAdapter.bind' }));
    expect(
      screen.getByText(
        /4 of 10 calls recorded as steps \(includes steps across visit boundary\), 88 ms total \(inclusive\), 88 ms own time in recorded steps/,
      ),
    ).toBeTruthy();
  });

  it('shows honest notes for missing/truncated methodStats and exposes methodStats when zero spans exist', async () => {
    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({ ...detail, methodStats: null }),
    });
    await screen.findByRole('tree');
    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));
    expect(
      screen.getByText(/Method statistics were not recorded for this visit, so only recorded steps/),
    ).toBeTruthy();
    expect(screen.getByText('Own time (steps)')).toBeTruthy();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        methodStats: { ...detail.methodStats!, truncated: true, untracked: 15 },
      }),
    });
    await screen.findByRole('tree');
    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));
    expect(screen.getByText(/Method statistics were truncated at 200 rows/)).toBeTruthy();
    expect(screen.getByText(/15 untracked calls could not be recorded/)).toBeTruthy();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({ ...detail, spans: [] }),
    });
    expect(
      await screen.findByText(/Not available yet\. No steps were recorded for this visit\./),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Time per function/ }));
    expect(screen.getByText('CountryJsonAdapter.fromJson')).toBeTruthy();
    expect(screen.getByText('0 of 90 calls recorded as steps')).toBeTruthy();
  });

  it('switches between kept visits and renders capture notes', async () => {
    const session = buildDetailsSession();
    const { fetchMock } = renderScreenDetails(session, ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        spansTruncated: true,
        spans: detail.spans.map((s, idx) => ({
          ...s,
          ...(s.kind === 'db' ? { labelHidden: true as const } : {}),
          ...(idx === 0 ? { carriedOver: true as const } : {}),
        })),
      }),
    });
    await screen.findByRole('tree');

    expect(screen.getByText(/10 steps kept\. Earlier or shorter steps were dropped/)).toBeTruthy();
    expect(screen.getByText(/Database query names are hidden/)).toBeTruthy();
    expect(screen.getByText(/Steps marked as carried over/)).toBeTruthy();

    await pickSelectOption('Visit shown in details', /^Slowest visit/);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/reports/sessions/${session.header.id}/visits/${ORDERS_SLOWEST_VISIT}/detail`,
        expect.anything(),
      ),
    );
    expect(await screen.findByLabelText(/GET \/v1\/orders, 1\.52 s/)).toBeTruthy();
  });

  it('handles 404, server errors, screens with no kept details, and visits with zero recorded spans', async () => {
    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, { missingDetail: true });
    expect(
      await screen.findByText(/Not available yet\. No step-by-step timings were kept for this visit\./),
    ).toBeTruthy();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, { errorDetail: 'Database offline' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Database offline');
    cleanup();

    const noDetailsSession = { ...buildDetailsSession(), details: [] };
    renderScreenDetails(noDetailsSession, ORDERS_KEY);
    expect(screen.getByText(/Not available yet\. No step-by-step timings were kept for Orders/)).toBeTruthy();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({ ...detail, spans: [] }),
    });
    expect(
      await screen.findByText(/Not available yet\. No steps were recorded for this visit\./),
    ).toBeTruthy();
  });

  it('shows plain-language reasons when visits close without steps', async () => {
    const stoppedSession = buildStoppedVisitDetailsSession();
    renderScreenDetails(stoppedSession, STOPPED_VISIT_SCREEN_KEY);
    expect(await screen.findByText(/The app stopped before detailed step timings were sent/)).toBeTruthy();
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.queryByText(/Only this visit has step-by-step timings\./)).toBeNull();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        labels: [],
        libraries: [],
        spans: [],
        methodStats: null,
        ...({ noStepsReason: 'session_stopped' } as Partial<RecordedDetailRecord>),
      }),
    });
    expect(
      await screen.findByText(/Recording stopped before detailed step timings finished sending/),
    ).toBeTruthy();
    cleanup();

    renderScreenDetails(buildDetailsSession(), ORDERS_KEY, {
      detailOverride: (detail) => ({
        ...detail,
        labels: [],
        libraries: [],
        spans: [],
        methodStats: null,
        ...({ noStepsReason: 'no_steps_recorded' } as Partial<RecordedDetailRecord>),
      }),
    });
    expect(
      await screen.findByText(/Not available yet\. No steps were recorded for this visit\./),
    ).toBeTruthy();
  });
});
