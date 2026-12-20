import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { analyzeRecordedSession, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListResponse,
  ReportsVisitDetailResponse,
} from '../src/reports/lib/api.ts';
import {
  CATALOG_KEY,
  EDGE_CART_KEY,
  EDGE_CHECKOUT_KEY,
  EDGE_INBOX_KEY,
  EDGE_SETTINGS_KEY,
  HELP_KEY,
  PROFILE_KEY,
  buildScreensEdgeCasesSession,
  buildScreensSession,
} from './reportsScreensFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

const session = buildScreensSession();
const edgeSession = buildScreensEdgeCasesSession();
const analysis = analyzeRecordedSession(session);

function toDetailResponse(recorded: RecordedSessionV1): ReportsSessionDetailResponse {
  return {
    session: {
      header: recorded.header,
      visits: recorded.visits,
      startups: recorded.startups,
      buckets: recorded.buckets,
      crashes: recorded.crashes,
      anrs: recorded.anrs,
      truncations: recorded.truncations,
    },
    detailRefs: [],
    analysis: analyzeRecordedSession(recorded),
    sizeBytes: 90_000,
    active: false,
    droppedTrailingLine: false,
  };
}

function stubApi(recorded: RecordedSessionV1 = session) {
  const header = recorded.header;
  const list: ReportsSessionListResponse = {
    sessions: [
      {
        id: header.id,
        title: header.title,
        status: header.status,
        kept: false,
        startedAt: header.startedAt,
        endedAt: header.endedAt,
        durationMs: 600_000,
        sizeBytes: 90_000,
        active: false,
        header,
      },
    ],
    totalBytes: 90_000,
    limits: { maxStoredSessions: 30, maxStoreBytes: 1, maxSessionBytes: 1 },
  };
  const fetchMock = vi.fn().mockImplementation(async (input: string | URL) => {
    const url = String(input);
    const detailMatch = /\/visits\/(\d+)\/detail$/.exec(url);
    if (detailMatch) {
      const visitId = Number(detailMatch[1]);
      const detail = recorded.details.find((d) => d.visitId === visitId);
      if (!detail) {
        return { ok: false, status: 404, json: async () => ({ error: 'No detail payload' }) };
      }
      const payload: ReportsVisitDetailResponse = {
        sessionId: header.id,
        visit: recorded.visits.find((v) => v.visitId === visitId)!,
        detail,
        slots: [detail.slot],
        privacy: header.privacy,
      };
      return { ok: true, status: 200, json: async () => payload };
    }
    if (/\/api\/reports\/sessions\/[^/]+$/.test(url)) {
      return { ok: true, status: 200, json: async () => toDetailResponse(recorded) };
    }
    return { ok: true, status: 200, json: async () => list };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function bodyRowLabels(): string[] {
  const tableRegion = screen.getByRole('region', { name: 'Screens and actions in this session' });
  return within(tableRegion)
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getByRole('rowheader').textContent ?? '');
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reports Screens redesigned view', () => {
  it('renders the Console table, estimated ~ cells, detail breakdown, Measured/Suspected Why, and lazy Show details', async () => {
    const fetchMock = stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens');
    const { container } = render(<ReportsApp />);

    const tableRegion = await screen.findByRole('region', { name: 'Screens and actions in this session' });
    expect(container.querySelector('.r-view')).toBeNull();
    expect(container.querySelector('.r-stat-tile')).toBeNull();
    expect(bodyRowLabels()).toEqual(analysis.screens.map((s) => s.label));

    // Catalog row carries ~ in Typical, Slowest, and Takes the most time
    const catalogRow = within(tableRegion).getByRole('button', { name: 'Catalog' }).closest('tr')!;
    expect(catalogRow.textContent).toContain('~1.27 s');
    expect(catalogRow.textContent).toContain('~1.33 s');
    expect(catalogRow.textContent).toContain('Database queries, ~0.57 s on average');

    // Help row uses NoValue (– with sr-only Not available yet)
    const helpRow = within(tableRegion).getByRole('button', { name: 'Help' }).closest('tr')!;
    expect(within(helpRow).getAllByText('Not available yet').length).toBeGreaterThanOrEqual(2);

    // Selected screen detail (Orders by default)
    expect(screen.getByRole('heading', { level: 2, name: 'Orders' })).toBeTruthy();
    fireEvent.click(screen.getByText('Evidence & advice'));
    const timings = screen.getByLabelText('Timings for Orders');
    expect(timings.textContent).toContain('2.26 s');
    expect(timings.textContent).toContain('2.18 s');
    expect(timings.textContent).toContain('2.61 s');
    expect(
      screen.getByRole('heading', { level: 3, name: /Where the time goes.*average of 3 visits/ }),
    ).toBeTruthy();
    expect(screen.getByText('No step recorded')).toBeTruthy();
    expect(screen.getByText('Average visit')).toBeTruthy();
    expect(screen.getByText('Ran at the same time, so it added no waiting')).toBeTruthy();
    expect(screen.getByText('~0.48 s')).toBeTruthy();
    expect(screen.getByText(/^~1\.44 s ran off the waiting path/)).toBeTruthy();

    // Why: Measured and Suspected apart
    expect(screen.getByRole('heading', { level: 3, name: 'Why' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Measured:/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Suspected:/ })).toBeTruthy();
    expect(screen.getAllByText(/To confirm:/).length).toBeGreaterThan(0);

    // What to try
    expect(screen.getByRole('heading', { level: 3, name: 'What to try' })).toBeTruthy();

    // Outer Show details disclosure has the updated subtitle and loads R15 ScreenDetails lazily on click
    const detailsTrigger = screen.getByRole('button', { name: /Show details/ });
    expect(detailsTrigger.textContent).toContain('Show details');
    expect(screen.getByText('Unattributed')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/detail'))).toBe(false);

    fireEvent.click(detailsTrigger);
    expect(await screen.findByRole('tree')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/visits/3/detail'))).toBe(true);
  });

  it('filters with Find a screen, sorts columns keeping untimed last, and supports keyboard selection into URL', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);
    await screen.findByRole('region', { name: 'Screens and actions in this session' });

    const search = screen.getByRole('searchbox', { name: 'Find a screen' });
    fireEvent.change(search, { target: { value: 'cat' } });
    expect(bodyRowLabels()).toEqual(['Catalog']);

    fireEvent.change(search, { target: { value: 'nope' } });
    expect(screen.getByText(/No screen is called “nope”\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all screens' }));
    expect(bodyRowLabels()).toEqual(['Orders', 'Catalog', 'Profile', 'Help']);

    fireEvent.click(screen.getByRole('button', { name: /^Visits/ }));
    expect(screen.getByRole('columnheader', { name: /Visits/ }).getAttribute('aria-sort')).toBe('descending');
    expect(bodyRowLabels()[0]).toBe('Orders');

    fireEvent.click(screen.getByRole('button', { name: /^Typical/ }));
    expect(bodyRowLabels()).toEqual(['Orders', 'Catalog', 'Profile', 'Help']);
    fireEvent.click(screen.getByRole('button', { name: /^Typical/ }));
    expect(bodyRowLabels()).toEqual(['Profile', 'Catalog', 'Orders', 'Help']);

    // Keyboard ArrowDown inside table moves selection to Catalog and updates ?screen=
    const profileBtn = screen.getByRole('button', { name: 'Profile' });
    profileBtn.focus();
    fireEvent.keyDown(profileBtn.closest('tbody')!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Catalog' }));
    expect(new URLSearchParams(window.location.search).get('screen')).toBe(CATALOG_KEY);
    expect(screen.getByRole('heading', { level: 2, name: 'Catalog' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Catalog' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('renders overlap reconciliation, concurrent bars from 0, timed visit counts, and estimated parallel claims', async () => {
    stubApi(edgeSession);

    // Overlap screen (Checkout)
    window.history.replaceState(
      null,
      '',
      `/reports?menu=screens&screen=${encodeURIComponent(EDGE_CHECKOUT_KEY)}`,
    );
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Checkout' });
    expect(
      screen.getByText(/Some waiting steps ran at the same time \(0\.30 s of overlap on average\)/),
    ).toBeTruthy();
    expect(screen.getByText('Ran at the same time (overlap)')).toBeTruthy();
    expect(screen.getByText('−0.30 s')).toBeTruthy();
    const overlapRows = document.querySelectorAll('[data-overlap="true"]');
    expect(overlapRows.length).toBe(2);
    for (const row of overlapRows) {
      expect(row.querySelector('rect')?.getAttribute('x')).toBe('0.00%');
    }
    cleanup();

    // Partial untimed (Inbox): "average of 2 timed visits"
    stubApi(edgeSession);
    window.history.replaceState(
      null,
      '',
      `/reports?menu=screens&screen=${encodeURIComponent(EDGE_INBOX_KEY)}`,
    );
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Inbox' });
    fireEvent.click(screen.getByText('Evidence & advice'));
    expect(
      screen.getByRole('heading', { level: 3, name: /Where the time goes.*average of 2 timed visits/ }),
    ).toBeTruthy();
    cleanup();

    // Timed with zero waiting steps (Settings)
    stubApi(edgeSession);
    window.history.replaceState(
      null,
      '',
      `/reports?menu=screens&screen=${encodeURIComponent(EDGE_SETTINGS_KEY)}`,
    );
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Settings' });
    expect(screen.getByText('No step recorded')).toBeTruthy();
    expect(screen.getByText(/No waiting-path steps were recorded/)).toBeTruthy();
    cleanup();

    // Estimated parallel claim & row (Cart) + Sometimes slow row in table (Product)
    stubApi(edgeSession);
    window.history.replaceState(
      null,
      '',
      `/reports?menu=screens&screen=${encodeURIComponent(EDGE_CART_KEY)}`,
    );
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Cart' });
    expect(screen.getByText(/^~0\.42 s ran off the waiting path/)).toBeTruthy();
    const productRow = screen.getByRole('button', { name: 'Product' }).closest('tr')!;
    expect(productRow.textContent).toContain('Sometimes slow');
  });

  it('handles missing ready time, single visit, unknown ?screen=, and empty/error session states', async () => {
    stubApi();
    window.history.replaceState(null, '', `/reports?menu=screens&screen=${encodeURIComponent(HELP_KEY)}`);
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Help' });
    expect(
      screen.getByText(
        /^Not available yet\. Help was opened 2 times, but the app never reported when it was ready\./,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    expect(await screen.findByText(/No step-by-step timings were kept for Help/)).toBeTruthy();
    cleanup();

    stubApi();
    window.history.replaceState(null, '', `/reports?menu=screens&screen=${encodeURIComponent(PROFILE_KEY)}`);
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Profile' });
    expect(
      screen.getByText('Only 1 visit was recorded, so typical, fastest and slowest are the same.'),
    ).toBeTruthy();
    cleanup();

    stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens&screen=activity%3Agone%3AGone');
    render(<ReportsApp />);
    expect(await screen.findByText(/This session has no screen/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Orders' })).toBeTruthy();
  });

  it('keeps compact SessionHeader across Overview and Screens without header time range', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);
    await screen.findByRole('combobox', { name: 'Recorded session' });
    expect(screen.queryByRole('button', { name: /Time range:/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Screens' }));
    await screen.findByRole('region', { name: 'Screens and actions in this session' });
    expect(screen.queryByRole('button', { name: /Time range:/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Recorded session' })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('menu')).toBe('screens');
  });

  it('renders empty store, detail load error with Retry, and zero-visit session states', async () => {
    // Empty session store
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [],
          totalBytes: 0,
          limits: { maxStoredSessions: 30, maxStoreBytes: 1, maxSessionBytes: 1 },
        }),
      }),
    );
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);
    expect(await screen.findByRole('heading', { level: 1, name: 'No recorded sessions yet' })).toBeTruthy();
    cleanup();

    // Detail load error followed by Retry recovery into zero-visit session
    const emptyVisitsSession: RecordedSessionV1 = { ...session, visits: [], details: [] };
    let failDetail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: string | URL) => {
        const url = String(input);
        if (/\/api\/reports\/sessions\/[^/]+$/.test(url)) {
          if (failDetail) {
            failDetail = false;
            return { ok: false, status: 500, json: async () => ({ error: 'Store read failed' }) };
          }
          return { ok: true, status: 200, json: async () => toDetailResponse(emptyVisitsSession) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              {
                id: emptyVisitsSession.header.id,
                title: emptyVisitsSession.header.title,
                status: emptyVisitsSession.header.status,
                kept: false,
                startedAt: emptyVisitsSession.header.startedAt,
                endedAt: emptyVisitsSession.header.endedAt,
                durationMs: 600_000,
                sizeBytes: 90_000,
                active: false,
                header: emptyVisitsSession.header,
              },
            ],
            totalBytes: 90_000,
            limits: { maxStoredSessions: 30, maxStoreBytes: 1, maxSessionBytes: 1 },
          }),
        };
      }),
    );
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);
    expect(await screen.findByRole('heading', { level: 2, name: 'Could not load screens' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'No screen visits recorded' })).toBeTruthy();
  });

  it('notes partial estimated visits when only some timed visits lack reportFullyDrawn()', async () => {
    const mixedSession: RecordedSessionV1 = {
      ...session,
      visits: [
        session.visits[5]!,
        {
          ...session.visits[5]!,
          visitId: 998,
          enterMs: 320_000,
          timeToReadyConfidence: 'approximate',
        },
      ],
      details: [],
    };
    stubApi(mixedSession);
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Profile' });
    expect(
      screen.getByText('~ marks an estimate. 1 of 2 timed visits did not report when Profile was ready.'),
    ).toBeTruthy();
  });
});
