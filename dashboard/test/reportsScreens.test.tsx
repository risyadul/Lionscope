import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { analyzeRecordedSession, formatMsPlain, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListResponse,
  ReportsVisitDetailResponse,
} from '../src/reports/lib/api.ts';
import {
  CATALOG_KEY,
  HELP_KEY,
  ORDERS_KEY,
  ORDERS_MEDIAN_VISIT,
  buildScreensSession,
} from './reportsScreensFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

const session = buildScreensSession();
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

function stubApi(options: { missingDetail?: boolean } = {}) {
  // jsdom has no canvas backend; the flame graph skips drawing when no 2D context exists.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const header = session.header;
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
      const detail = session.details.find((d) => d.visitId === visitId);
      if (!detail || options.missingDetail) {
        return { ok: false, status: 404, json: async () => ({ error: 'No detail payload' }) };
      }
      const payload: ReportsVisitDetailResponse = {
        sessionId: header.id,
        visit: session.visits.find((v) => v.visitId === visitId)!,
        detail,
        slots: [detail.slot],
        privacy: header.privacy,
      };
      return { ok: true, status: 200, json: async () => payload };
    }
    if (/\/api\/reports\/sessions\/[^/]+$/.test(url)) {
      return { ok: true, status: 200, json: async () => toDetailResponse(session) };
    }
    return { ok: true, status: 200, json: async () => list };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function bodyRowLabels(): string[] {
  const table = screen.getByRole('region', { name: 'Screens and actions in this session' });
  return within(table)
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

describe('Reports Screens view', () => {
  it('renders the R2 table, selects the slowest screen by default and shows its tiles and panels', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);

    await screen.findByRole('region', { name: 'Screens and actions in this session' });
    expect(bodyRowLabels()).toEqual(analysis.screens.map((s) => s.label));
    expect(
      screen.getByText(/^4 screens and actions · 1 slow, 1 a bit slow, 1 OK · 1 without a time to ready/),
    ).toBeTruthy();

    const orders = analysis.screens.find((s) => s.screenKey === ORDERS_KEY)!;
    expect(screen.getByRole('heading', { level: 2, name: 'Orders' })).toBeTruthy();
    const tiles = screen.getByLabelText('Timings for Orders');
    expect(tiles.textContent).toContain(formatMsPlain(orders.medianTimeToReadyMs).replace(' ', ''));
    expect(screen.getByText('Where the time went · average of 3 visits')).toBeTruthy();
    expect(screen.getByText('Waiting path: 1.35 + 0.40 = 1.75 s')).toBeTruthy();
    expect(screen.getAllByText(/What would confirm it:/).length).toBeGreaterThan(0);
    expect(screen.getByText('Worth checking first')).toBeTruthy();
  });

  it('sorts by a column and writes the selected row to ?screen=', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens');
    render(<ReportsApp />);
    await screen.findByRole('region', { name: 'Screens and actions in this session' });

    fireEvent.click(screen.getByRole('button', { name: /^Visits/ }));
    expect(screen.getByRole('columnheader', { name: /Visits/ }).getAttribute('aria-sort')).toBe('descending');
    expect(bodyRowLabels()[0]).toBe('Orders');
    fireEvent.click(screen.getByRole('button', { name: /^Median/ }));
    expect(bodyRowLabels()).toEqual(['Orders', 'Catalog', 'Profile', 'Help']);
    fireEvent.click(screen.getByRole('button', { name: /^Median/ }));
    expect(bodyRowLabels()).toEqual(['Profile', 'Catalog', 'Orders', 'Help']);

    fireEvent.click(screen.getByRole('button', { name: 'Catalog' }));
    expect(new URLSearchParams(window.location.search).get('screen')).toBe(CATALOG_KEY);
    expect(screen.getByRole('heading', { level: 2, name: 'Catalog' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Catalog' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('restores ?screen= on load and explains a screen without time to ready or details', async () => {
    stubApi();
    window.history.replaceState(null, '', `/reports?menu=screens&screen=${encodeURIComponent(HELP_KEY)}`);
    render(<ReportsApp />);

    await screen.findByRole('heading', { level: 2, name: 'Help' });
    expect(
      screen.getByText(/^Not available yet: none of the 2 visits recorded a time to ready/),
    ).toBeTruthy();
    expect(screen.getByText(/No waiting-path breakdown was recorded/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    expect(await screen.findByText(/No details were captured for Help/)).toBeTruthy();
  });

  it('falls back to the slowest screen for an unknown ?screen= key', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=screens&screen=activity%3Agone%3AGone');
    render(<ReportsApp />);
    expect(await screen.findByText(/This session has no screen/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Orders' })).toBeTruthy();
  });

  it('loads the typical visit in Show details with tiles, flame tabs and a selectable span table', async () => {
    const fetchMock = stubApi();
    window.history.replaceState(null, '', `/reports?menu=screens&screen=${encodeURIComponent(ORDERS_KEY)}`);
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Orders' });

    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    const spans = await screen.findByRole('region', { name: 'Spans recorded for this visit' });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/reports/sessions/${session.header.id}/visits/${ORDERS_MEDIAN_VISIT}/detail`,
      expect.anything(),
    );
    const tiles = screen.getByLabelText('Technical metrics for this visit');
    expect(tiles.textContent).toContain('TTID');
    expect(tiles.textContent).toContain('Not available yet');
    expect(tiles.textContent).toContain('2.26s');
    expect(screen.getByRole('tab', { name: 'Time order' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Left-heavy' })).toBeTruthy();
    expect(within(spans).getAllByRole('row')).toHaveLength(6);
    expect(within(spans).getAllByText('Measured · waiting path')).toHaveLength(4);
    expect(within(spans).getAllByText('Off the waiting path')).toHaveLength(1);

    const apiRow = within(spans).getByRole('button', { name: /GET \/v1\/orders/ });
    fireEvent.click(apiRow);
    expect(apiRow.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/1 async main-thread span does not block the thread/)).toBeTruthy();
  });

  it('shows Whole session on Screens without losing the Overview time range', async () => {
    stubApi();
    window.history.replaceState(null, '', '/reports?menu=overview');
    render(<ReportsApp />);
    fireEvent.click(await screen.findByRole('button', { name: /Time range: Whole session · 10 min/ }));
    fireEvent.click(screen.getByRole('button', { name: /Last 5 min/ }));
    expect(screen.getByRole('button', { name: /Time range: Last 5 min/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Screens' }));
    await screen.findByRole('region', { name: 'Screens and actions in this session' });
    const locked = screen.getByRole('button', {
      name: /Time range: Whole session · 10 min/,
    }) as HTMLButtonElement;
    expect(locked.disabled).toBe(true);
    expect(locked.getAttribute('aria-label')).toContain('This view always covers the whole session.');
    expect(locked.title).toBe('This view always covers the whole session.');
    // The lock reason must not make the locked picker another button named like the Screens menu item.
    expect(screen.getAllByRole('button', { name: /Screens/ })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    const restored = screen.getByRole('button', { name: /Time range: Last 5 min/ }) as HTMLButtonElement;
    expect(restored.disabled).toBe(false);
  });

  it('says so when the server has no detail payload for the visit', async () => {
    stubApi({ missingDetail: true });
    window.history.replaceState(null, '', `/reports?menu=screens&screen=${encodeURIComponent(ORDERS_KEY)}`);
    render(<ReportsApp />);
    await screen.findByRole('heading', { level: 2, name: 'Orders' });
    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    await waitFor(() => expect(screen.getByText(/No details were captured for this visit/)).toBeTruthy());
  });
});
