import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RECORDED_SESSION_SCHEMA_VERSION } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { REPORTS_THEME_STORAGE_KEY } from '../src/reports/lib/theme.ts';
import type { ReportsSessionListItem, ReportsSessionListResponse } from '../src/reports/lib/api.ts';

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

function mockFetchOnce(payload: ReportsSessionListResponse) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => payload,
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
      mockFetchOnce({
        sessions: [first, second],
        totalBytes: 400_000,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
        recorder: { enabled: true, recording: false, activeSessionId: null },
      }),
    );

    window.history.replaceState(null, '', '/reports?menu=overview');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    render(<ReportsApp />);

    await waitFor(() => {
      expect(screen.getByText('2.1.0 (debug)')).toBeTruthy();
    });
    expect(window.location.search).toBe('?menu=overview&session=ses_alpha_01');
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/reports?menu=overview&session=ses_alpha_01');
    expect(screen.getByText('Pixel 8 · emulator · API 35')).toBeTruthy();
    expect(screen.getByText('Wi-Fi')).toBeTruthy();

    fireEvent.click(screen.getByRole('combobox', { name: 'Recorded session' }));
    const secondOpt = screen.getByRole('option', { name: /Afternoon run/ });
    fireEvent.pointerDown(secondOpt);
    fireEvent.click(secondOpt);

    expect(window.location.search).toBe('?menu=overview&session=ses_beta_02');
    expect(screen.getByText('3.0.1 (release)')).toBeTruthy();
    expect(screen.getByText('Galaxy S24 · physical · API 34')).toBeTruthy();
    expect(screen.getByText('Not available yet')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Screens' }));
    expect(window.location.search).toBe('?menu=screens&session=ses_beta_02');
    expect(screen.getByRole('button', { name: 'Screens' }).getAttribute('aria-current')).toBe('page');

    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    expect(screen.getByText('2 recordings · 390.6 KiB')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    expect(screen.getByRole('button', { name: /Hide details/ })).toBeTruthy();
    expect(screen.getByText('Ready (idle)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Color theme:/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: /Color theme:/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    const exportButton = screen.getByRole('button', { name: 'Export' });
    expect(exportButton.getAttribute('aria-disabled')).toBe('true');
  });

  it('shows honest empty placeholder when there are no recorded sessions', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchOnce({
        sessions: [],
        totalBytes: 0,
        limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
      }),
    );

    render(<ReportsApp />);
    await waitFor(() => {
      expect(screen.getByText(/No recorded sessions yet\./)).toBeTruthy();
    });
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(4);
    expect((screen.getByRole('button', { name: /Time range/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows an error alert and retries loading when /api/reports/sessions fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'Store temporarily busy' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [makeSessionItem()],
          totalBytes: 245_760,
          limits: {
            maxStoredSessions: 30,
            maxStoreBytes: 256 * 1024 * 1024,
            maxSessionBytes: 8 * 1024 * 1024,
          },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(<ReportsApp />);
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Store temporarily busy');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText('2.1.0 (debug)')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows Session not found for an unknown session id without leaking another session and lets user recover', async () => {
    const first = makeSessionItem({ id: 'ses_alpha_01', title: 'Morning baseline' });
    const second = makeSessionItem({ id: 'ses_beta_02', title: 'Afternoon run' });

    vi.stubGlobal(
      'fetch',
      mockFetchOnce({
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
    expect(screen.queryByText('2.1.0 (debug)')).toBeNull();
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(4);
    expect(window.location.search).toBe('?menu=overview&session=ses_missing_99');
    expect((screen.getByRole('combobox', { name: 'Recorded session' }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open latest session' }));
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Session not found' })).toBeNull();
    });
    expect(screen.getByText('2.1.0 (debug)')).toBeTruthy();
    expect(window.location.search).toBe('?menu=overview&session=ses_alpha_01');
  });

  it('lets the user clear an unknown session id when the store is empty', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchOnce({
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
      expect(screen.getByText(/No recorded sessions yet\./)).toBeTruthy();
    });
    expect(window.location.search).toBe('?menu=overview');
  });
});
