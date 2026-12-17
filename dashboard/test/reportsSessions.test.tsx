import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { analyzeRecordedSession } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { fakeApi, mutations } from './reportsFakeApi.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
} from './reportsSessionsFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

async function openSessions(sessionId = AFTER_ID) {
  window.history.replaceState(null, '', `/reports?menu=sessions&session=${sessionId}`);
  render(<ReportsApp />);
  await screen.findByRole('region', { name: 'Recorded sessions' });
  const recorded = buildAllSessions().find((s) => s.header.id === sessionId)!;
  await screen.findByText(analyzeRecordedSession(recorded).headline);
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reports Sessions view', () => {
  it('lists sessions with store usage and writes the picked one to ?session=', async () => {
    fakeApi();
    await openSessions();
    expect(screen.getByText('4 recordings · 187.5 KiB of 256.0 MiB used · Recorder ready')).toBeTruthy();
    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(4);
    const phoneRow = rows.find((row) => row.textContent?.includes('Lantern on a field phone'))!;
    expect(phoneRow.textContent).toContain('Not comparable');
    expect(phoneRow.textContent).toContain('Emulator vs physical device');
    expect(rows.find((row) => row.textContent?.includes('Lantern stopped early'))!.textContent).toContain(
      'Interrupted',
    );

    fireEvent.click(within(table).getByRole('button', { name: /Lantern route check Dec/ }));
    await waitFor(() => expect(window.location.search).toContain(`session=${BEFORE_ID}`));
    expect(await screen.findByRole('heading', { level: 2, name: 'Lantern route check' })).toBeTruthy();
    const slowest = screen.getByRole('list', { name: /Slowest screens by median/ });
    expect(within(slowest).getAllByRole('listitem')[0]!.textContent).toContain('Checkout');
  });

  it('keeps and unkeeps with the mutation header and shows the confirmed state', async () => {
    const api = fakeApi();
    await openSessions(BEFORE_ID);
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await screen.findByText(/^Kept\. This session will not be removed automatically/);
    const [patch] = mutations(api.calls);
    expect(patch).toMatchObject({ method: 'PATCH', url: `/api/reports/sessions/${BEFORE_ID}` });
    expect(patch!.headers.get('X-Lionscope-Report')).toBe('1');
    expect(JSON.parse(patch!.body!)).toEqual({ kept: true });
    expect(await screen.findByRole('button', { name: 'Unkeep' })).toBeTruthy();
  });

  it('renames in place with validation, Escape and focus return', async () => {
    const api = fakeApi();
    await openSessions();
    const renameButton = screen.getByRole('button', { name: 'Rename' });
    fireEvent.click(renameButton);
    const input = screen.getByRole('textbox', { name: 'Session name' });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull();
    expect(document.activeElement).toBe(renameButton);

    fireEvent.click(renameButton);
    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter a name for the session.');
    expect(mutations(api.calls)).toHaveLength(0);

    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), {
      target: { value: 'Checkout after fix' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await screen.findByText('Renamed to "Checkout after fix".');
    expect(JSON.parse(mutations(api.calls)[0]!.body!)).toEqual({ title: 'Checkout after fix' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Checkout after fix' })).toBeTruthy();
  });

  it('deletes only after the in-page confirm and selects the next session', async () => {
    const api = fakeApi();
    await openSessions();
    const deleteButton = screen.getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteButton);
    const dialog = screen.getByRole('alertdialog', { name: /Delete “Lantern route check again”\?/ });
    expect(dialog.textContent).toContain('cannot be undone');
    expect(dialog.textContent).toContain('The session is kept');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);
    expect(mutations(api.calls)).toHaveLength(0);

    fireEvent.click(deleteButton);
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await waitFor(() => expect(window.location.search).toContain(`session=${BEFORE_ID}`));
    expect(mutations(api.calls)).toEqual([expect.objectContaining({ method: 'DELETE' })]);
    const notice = await screen.findByText('Deleted "Lantern route check again".');
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(api.items.has(AFTER_ID)).toBe(false);
  });

  it('refuses to delete, rename or keep the session that is still recording', async () => {
    const api = fakeApi({ activeId: AFTER_ID });
    await openSessions();
    expect(screen.getByText(/still recording\. Stop profiling before/)).toBeTruthy();
    for (const name of ['Delete', 'Rename', 'Keep']) {
      const button = screen.getByRole('button', { name: name === 'Keep' ? 'Unkeep' : name });
      expect(button.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(button);
    }
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mutations(api.calls)).toHaveLength(0);
  });

  it('exports through a blob link without opening a window', async () => {
    const api = fakeApi();
    const createUrl = vi.fn(() => 'blob:lantern');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }));
    const clicks: { download: string; href: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ download: this.download, href: this.href });
    });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    await screen.findByText('Exported as Lantern.lionscope-session.json.');
    expect(mutations(api.calls)[0]).toMatchObject({
      method: 'POST',
      url: `/api/reports/sessions/${AFTER_ID}/export`,
    });
    expect(clicks).toEqual([{ download: 'Lantern.lionscope-session.json', href: 'blob:lantern' }]);
  });

  it('explains invalid import files and selects a successfully imported session', async () => {
    const api = fakeApi();
    await openSessions();
    const input = screen.getByTestId('session-import-input');

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['not json'], 'notes.txt')] } });
    });
    expect((await screen.findByText(/is not JSON/)).getAttribute('role')).toBe('alert');
    expect(mutations(api.calls)).toHaveLength(0);

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['{"header":{"id":"x"}}'], 'broken.json')] } });
    });
    expect(
      await screen.findByText(/is not a valid Lionscope session \(header\.title: expected string\)/),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.change(input, {
        target: { files: [new File(['{"header":{"title":"Shared run"}}'], 'shared.json')] },
      });
    });
    expect(await screen.findByText('Imported "Shared run" as a new session.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toContain('session=ses_imported'));
  });

  it('deleting the last session clears ?session= and shows the empty state (review finding 2)', async () => {
    fakeApi({ recordings: [buildAfterSession()] });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(await screen.findByText(/^No recorded sessions yet\./)).toBeTruthy();
    await screen.findByText('Deleted "Lantern route check again".');
    expect(new URLSearchParams(window.location.search).get('session')).toBeNull();
    expect(screen.queryByText('Session not found')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeNull();

    cleanup();
    render(<ReportsApp />);
    expect(await screen.findByText(/^No recorded sessions yet\./)).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('session')).toBeNull();
    expect(screen.queryByText('Session not found')).toBeNull();
  });

  it('a late DELETE response keeps the session picked meanwhile (fix round 2, finding 2)', async () => {
    let release: () => void = () => undefined;
    const deleteGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = fakeApi({ deleteGate });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await screen.findByRole('button', { name: 'Deleting…' });

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: /Lantern on a field phone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await waitFor(() => expect(window.location.search).toBe(`?menu=overview&session=${PHONE_ID}`));

    await act(async () => {
      release();
      await deleteGate;
    });
    await waitFor(() => expect(api.items.has(AFTER_ID)).toBe(false));
    await waitFor(() =>
      expect(api.calls.filter((c) => c.url === '/api/reports/sessions').length).toBeGreaterThan(1),
    );
    expect(new URLSearchParams(window.location.search).get('session')).toBe(PHONE_ID);
    expect(new URLSearchParams(window.location.search).get('menu')).toBe('overview');
    expect(screen.getByRole('combobox', { name: 'Recorded session' }).textContent).toContain(
      'Lantern on a field phone',
    );
  });

  it('surfaces Recorder off in Sessions store usage summary when the recorder is disabled', async () => {
    const after = buildAfterSession();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: string | URL) => {
        const url = String(input);
        if (url === '/api/reports/sessions') {
          return new Response(
            JSON.stringify({
              sessions: [
                {
                  id: after.header.id,
                  title: after.header.title,
                  status: after.header.status,
                  kept: after.header.kept,
                  startedAt: after.header.startedAt,
                  endedAt: after.header.endedAt,
                  durationMs: 720_000,
                  sizeBytes: 400_000,
                  active: false,
                  header: after.header,
                },
              ],
              totalBytes: 400_000,
              limits: {
                maxStoredSessions: 30,
                maxStoreBytes: 256 * 1024 * 1024,
                maxSessionBytes: 8 * 1024 * 1024,
              },
              recorder: { enabled: false, recording: false, activeSessionId: null, notice: null },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            session: {
              header: after.header,
              visits: after.visits,
              startups: after.startups,
              buckets: after.buckets,
              crashes: [],
              anrs: [],
              truncations: [],
            },
            detailRefs: [],
            analysis: analyzeRecordedSession(after),
            sizeBytes: 400_000,
            active: false,
            droppedTrailingLine: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    await openSessions(AFTER_ID);
    expect(screen.getByText('1 recording · 390.6 KiB of 256.0 MiB used · Recorder off')).toBeTruthy();
  });
});
