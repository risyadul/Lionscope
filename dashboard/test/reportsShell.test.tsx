import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { REPORTS_THEME_STORAGE_KEY } from '../src/reports/lib/theme.ts';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../src/reports/lib/api.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

function makeSessionItem(overrides: Partial<ReportsSessionListItem> = {}): ReportsSessionListItem {
  const id = overrides.id ?? 'ses_alpha_01';
  const title = overrides.title ?? 'Session Alpha';
  const startedAt = overrides.startedAt ?? 1_760_000_000_000;
  const endedAt = overrides.endedAt === undefined ? startedAt + 600_000 : overrides.endedAt;
  return {
    id,
    title,
    status: 'complete',
    kept: false,
    startedAt,
    endedAt,
    durationMs: endedAt !== null ? endedAt - startedAt : null,
    sizeBytes: 245_760,
    active: false,
    ...overrides,
    header: {
      type: 'header',
      id,
      schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
      startedAt,
      endedAt,
      status: overrides.status ?? 'complete',
      title,
      kept: overrides.kept ?? false,
      app: {
        packageName: 'com.example.shop',
        versionName: '2.1.0',
        versionCode: 210,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: null,
        ...overrides.header?.app,
      },
      device: {
        model: 'Pixel 8',
        apiLevel: 35,
        emulator: true,
        renderer: null,
        refreshRateHz: 60,
        cores: 8,
        ...overrides.header?.device,
      },
      network: {
        type: 'wifi',
        mocksActive: false,
        ...overrides.header?.network,
      },
      privacy: {
        storageRead: true,
        networkBodies: true,
        ...overrides.header?.privacy,
      },
    },
  };
}

function makeDetailResponse(item: ReportsSessionListItem): ReportsSessionDetailResponse {
  const session: RecordedSessionV1 = {
    header: item.header,
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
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
    sizeBytes: item.sizeBytes,
    active: item.active,
    droppedTrailingLine: false,
  };
}

function mockFetchRoutes(payload: ReportsSessionListResponse) {
  const byId = new Map(payload.sessions.map((item) => [item.id, makeDetailResponse(item)]));
  return vi.fn().mockImplementation(async (input: string | URL) => {
    const url = String(input);
    const match = /^\/api\/reports\/sessions\/([^/?#]+)$/.exec(url);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      const detail = byId.get(id);
      if (detail) {
        return {
          ok: true,
          status: 200,
          json: async () => detail,
        };
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: 'Session not found' }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  });
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  window.localStorage.removeItem(REPORTS_THEME_STORAGE_KEY);
  document.documentElement.removeAttribute('data-theme');
  vi.restoreAllMocks();
});

describe('ReportsApp shell and R4 session loader', () => {
  it('populates variable bar from R4 session list, updates URL state on navigation, and respects null network type', async () => {
    const first = makeSessionItem({ id: 'ses_alpha_01', title: 'Morning baseline' });
    const second = makeSessionItem({
      id: 'ses_beta_02',
      title: 'Afternoon run',
      header: {
        ...makeSessionItem().header,
        id: 'ses_beta_02',
        title: 'Afternoon run',
        app: {
          packageName: 'com.example.notes',
          versionName: '3.0.1',
          versionCode: 301,
          debuggable: false,
          sdkVersion: '0.14.0',
          sdkOptions: null,
        },
        device: {
          model: 'Galaxy S24',
          apiLevel: 34,
          emulator: false,
          renderer: null,
          refreshRateHz: 120,
          cores: 8,
        },
        network: {
          type: null,
          mocksActive: false,
        },
      },
    });

    vi.stubGlobal(
      'fetch',
      mockFetchRoutes({
        sessions: [first, second],
        totalBytes: 400_000,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
        recorder: { enabled: false, recording: false, activeSessionId: null },
      }),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByText(/com\.example\.shop · Pixel 8 · emulator · API 35/)).toBeTruthy();
    });
    expect(window.location.search).toBe('?menu=overview&session=ses_alpha_01');
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/reports?menu=overview&session=ses_alpha_01');
    expect(screen.getByRole('button', { name: 'Recorder off' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Session info' }));
    expect(await screen.findByText('2.1.0 (debug)')).toBeTruthy();
    expect(screen.getAllByText('Wi-Fi').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('combobox', { name: 'Recorded session' }));
    const secondOpt = await screen.findByRole('option', { name: /Afternoon run/ });
    fireEvent.pointerDown(secondOpt);
    fireEvent.click(secondOpt);

    expect(window.location.search).toBe('?menu=overview&session=ses_beta_02');
    expect(screen.getByText(/com\.example\.notes · Galaxy S24 · physical · API 34/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Session info' }));
    expect(await screen.findByText('3.0.1 (release)')).toBeTruthy();
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const nav = screen.getByRole('navigation', { name: 'Reports menu' });
    const profilerLink = nav.querySelector('a[href="/"]');
    expect(profilerLink?.textContent).toContain('Live Profiler');

    fireEvent.click(screen.getByRole('button', { name: 'Screens' }));
    expect(window.location.search).toBe('?menu=screens&session=ses_beta_02');
    expect(screen.getByRole('button', { name: 'Screens' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Recorder off' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    expect(window.location.search).toBe('?menu=sessions&session=ses_beta_02');
    expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('combobox', { name: 'Recorded session' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Recorder off' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(window.location.search).toBe('?menu=compare&session=ses_beta_02');
    expect(screen.getByRole('button', { name: 'Compare' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('combobox', { name: 'Recorded session' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Recorder off' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Recorder off' }));
    expect(await screen.findByText(/--allow-session-recording/)).toBeTruthy();
    expect(screen.getByText(/LIONSCOPE_RECORD_SESSIONS=1/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Color theme:/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: /Color theme:/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    const exportButton = screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(false);
  });

  it('shows honest empty placeholder when there are no recorded sessions', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchRoutes({
        sessions: [],
        totalBytes: 0,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
      }),
    );

    render(<ReportsApp />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    });
    expect((screen.getByRole('combobox', { name: 'Recorded session' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Session info: no session selected' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Export: no session selected' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('shows an error alert and retries loading when /api/reports/sessions fails', async () => {
    const item = makeSessionItem();
    const detail = makeDetailResponse(item);
    let sessionListCalls = 0;
    const fetchMock = vi.fn().mockImplementation(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/reports/sessions') {
        sessionListCalls += 1;
        if (sessionListCalls === 1) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: 'Store temporarily busy' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [item],
            totalBytes: 245_760,
            limits: {
              maxStoredSessions: 30,
              maxStoreBytes: 256 * 1024 * 1024,
              maxSessionBytes: 8 * 1024 * 1024,
            },
          }),
        };
      }
      if (url === `/api/reports/sessions/${item.id}`) {
        return { ok: true, status: 200, json: async () => detail };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<ReportsApp />);
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Store temporarily busy');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText(/com\.example\.shop · Pixel 8/)).toBeTruthy();
    });
    expect(sessionListCalls).toBe(2);
  });

  it('shows Session not found for an unknown session id without leaking another session and lets user recover', async () => {
    const first = makeSessionItem({ id: 'ses_alpha_01', title: 'Morning baseline' });
    const second = makeSessionItem({ id: 'ses_beta_02', title: 'Afternoon run' });

    vi.stubGlobal(
      'fetch',
      mockFetchRoutes({
        sessions: [first, second],
        totalBytes: 491_520,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
      }),
    );

    window.history.replaceState(null, '', '/reports?menu=overview&session=ses_missing_99');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Session not found' })).toBeTruthy();
    });
    expect(screen.getByRole('status').textContent).toContain('ses_missing_99');
    expect(screen.queryByText(/Pixel 8/)).toBeNull();
    expect(window.location.search).toBe('?menu=overview&session=ses_missing_99');
    expect((screen.getByRole('combobox', { name: 'Recorded session' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(
      (screen.getByRole('button', { name: 'Export: no session selected' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Open latest session' }));
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Session not found' })).toBeNull();
    });
    expect(screen.getByText(/com\.example\.shop · Pixel 8/)).toBeTruthy();
    expect(window.location.search).toBe('?menu=overview&session=ses_alpha_01');
  });

  it('lets the user clear an unknown session id when the store is empty', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchRoutes({
        sessions: [],
        totalBytes: 0,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
      }),
    );

    window.history.replaceState(null, '', '/reports?menu=overview&session=ses_gone_00');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Session not found' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    });
    expect(window.location.search).toBe('?menu=overview');
  });

  it('tailors Session not found recovery text when opened on Sessions or Compare', async () => {
    const first = makeSessionItem({ id: 'ses_alpha_01', title: 'Morning baseline' });
    vi.stubGlobal(
      'fetch',
      mockFetchRoutes({
        sessions: [first],
        totalBytes: 245_760,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
      }),
    );

    window.history.replaceState(null, '', '/reports?menu=sessions&session=ses_missing_sessions');
    render(<ReportsApp />);
    const sessionsNotice = await screen.findByText(/from the sessions list below/);
    expect(sessionsNotice.getAttribute('role')).toBe('status');
    expect(screen.queryByText(/Session selector above/)).toBeNull();
    cleanup();

    window.history.replaceState(null, '', '/reports?menu=compare&session=ses_missing_compare');
    render(<ReportsApp />);
    const compareNotice = await screen.findByText(/in Before or After below/);
    expect(compareNotice.getAttribute('role')).toBe('status');
    expect(screen.queryByText(/Session selector above/)).toBeNull();
  });
});
