import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  createTruncationMarker,
  REPORT_STATUS_LABELS,
  analyzeRecordedSession,
  formatMsPlain,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { RECORDER_OFF_HELP } from '../src/reports/console/index.ts';
import { formatSessionStartTime } from '../src/reports/lib/sessionsModel.ts';
import { fakeApi, mutations } from './reportsFakeApi.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  IMPORTED_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildImportedSession,
} from './reportsSessionsFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

async function openSessions(sessionId = AFTER_ID, recordings = buildAllSessions()) {
  window.history.replaceState(null, '', `/reports?menu=sessions&session=${sessionId}`);
  render(<ReportsApp />);
  await screen.findByRole('region', { name: 'Recorded sessions' });
  const recorded = recordings.find((s) => s.header.id === sessionId);
  if (recorded) {
    await screen.findByText(analyzeRecordedSession(recorded).headline);
  }
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reports Sessions view (R16)', () => {
  it('explains partial details only for the selected recording', async () => {
    const recordings = buildAllSessions().map((r) =>
      r.header.id === AFTER_ID
        ? { ...r, truncations: [createTruncationMarker('max_visits', 5000, { dropped: 3 })] }
        : r,
    );
    fakeApi({ recordings });
    await openSessions(AFTER_ID, recordings);
    fireEvent.click(screen.getByRole('button', { name: 'Partial details' }));
    expect(await screen.findByText(/3 dropped/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lantern route check' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Partial details' })).toBeNull());
  });
  it('keeps the initial row meter when switching sessions without fetching its detail again', async () => {
    const { calls } = fakeApi();
    await openSessions();
    const table = within(screen.getByRole('region', { name: 'Recorded sessions' }));
    const initial = table.getByRole('button', { name: 'Lantern route check again' }).closest('tr')!;
    const meter = () => within(initial).getByRole('img', { name: /slow of .* timed visits/ });
    const label = meter().getAttribute('aria-label');
    const reads = () =>
      calls.filter(({ method, url }) => method === 'GET' && url === '/api/reports/sessions/' + AFTER_ID);
    expect(reads()).toHaveLength(1);

    fireEvent.click(table.getByRole('button', { name: 'Lantern route check' }));
    expect(meter().getAttribute('aria-label')).toBe(label);
    await screen.findByRole('heading', { level: 2, name: 'Lantern route check' });
    expect(reads()).toHaveLength(1);
  });

  it('lists sessions with storage summary, next-to-remove session, top screens, and keyboard row selection', async () => {
    fakeApi();
    await openSessions();

    const header = document.querySelector('header')!;
    expect(header.textContent).toContain('4 of 30 sessions, 187.5 KiB of 256.0 MiB');
    expect(header.textContent).toContain(
      'When this is full, the oldest one you have not kept is removed first: “Lantern stopped early”.',
    );

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(4);
    const phoneRow = rows.find((row) => row.textContent?.includes('Lantern on a field phone'))!;
    expect(phoneRow.textContent).toContain('No: different phone or emulator, model, Android, network');
    expect(rows.find((row) => row.textContent?.includes('Lantern stopped early'))!.textContent).toContain(
      'Interrupted',
    );

    const afterAnalysis = analyzeRecordedSession(buildAfterSession());
    fireEvent.click(screen.getByLabelText('Session summary'));
    const slowest = screen.getByRole('list', { name: 'Slowest screens by median time to ready' });
    const items = within(slowest).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    const slow = afterAnalysis.screens.reduce((sum, s) => sum + s.slowVisitCount, 0);
    expect(
      await within(table).findAllByRole('img', { name: new RegExp('^' + slow + ' slow of ') }),
    ).not.toHaveLength(0);
    const expected = afterAnalysis.screens.filter((s) => s.medianTimeToReadyMs !== null).slice(0, 3);
    for (let i = 0; i < 3; i++) {
      expect(items[i]!.textContent).toContain(expected[i]!.label);
      expect(items[i]!.textContent).toContain(REPORT_STATUS_LABELS[expected[i]!.status]);
      expect(items[i]!.textContent).toContain(
        formatMsPlain(expected[i]!.medianTimeToReadyMs, {
          estimated: expected[i]!.timeToReadyEvidence !== 'MEASURED',
        }),
      );
    }

    // ArrowDown moves selection & focus in the table and writes ?session=.
    const afterRowBtn = within(table).getByRole('button', { name: 'Lantern route check again' });
    afterRowBtn.focus();
    fireEvent.keyDown(afterRowBtn, { key: 'ArrowDown' });
    await waitFor(() => expect(window.location.search).toContain(`session=${BEFORE_ID}`));
    expect(await screen.findByRole('heading', { level: 2, name: 'Lantern route check' })).toBeTruthy();

    // Everything recorded about it collapsible opens SessionFacts.
    fireEvent.click(screen.getByRole('button', { name: 'Everything recorded about it' }));
    expect(await screen.findByText(BEFORE_ID)).toBeTruthy();
  });

  it('opens Overview and Compare with the chosen session and notes non-comparable pairs', async () => {
    fakeApi();
    await openSessions(AFTER_ID);

    const compareButton = screen.getByRole('button', { name: /^Compare with Lantern route check/ });
    expect(compareButton.textContent).toBe('Compare');
    fireEvent.click(compareButton);
    await waitFor(() => expect(window.location.search).toContain('menu=compare'));
    expect(new URLSearchParams(window.location.search).get('before')).toBe(BEFORE_ID);
    expect(new URLSearchParams(window.location.search).get('after')).toBe(AFTER_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    await screen.findByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(screen.getByRole('combobox', { name: 'Compare with' }));
    const phoneOpt = await screen.findByRole('option', { name: /Lantern on a field phone/ });
    fireEvent.pointerDown(phoneOpt);
    fireEvent.click(phoneOpt);
    expect(
      await screen.findByText('Recorded on a different setup, so Compare will only show what differs.'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open overview' }));
    await waitFor(() => expect(window.location.search).toContain('menu=overview'));
  });

  it('toggles Keep via PATCH and shows an error without optimistic state when keep fails', async () => {
    const api = fakeApi();
    await openSessions(BEFORE_ID);
    const keepSwitch = screen.getByRole('switch', { name: 'Keep this session' });
    expect(keepSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(keepSwitch);
    await screen.findByText(/^Kept\. This session will not be removed automatically/);
    const [patch] = mutations(api.calls);
    expect(patch).toMatchObject({ method: 'PATCH', url: `/api/reports/sessions/${BEFORE_ID}` });
    expect(patch!.headers.get('X-Lionscope-Report')).toBe('1');
    expect(JSON.parse(patch!.body!)).toEqual({ kept: true });
    await waitFor(() => expect(keepSwitch.getAttribute('aria-checked')).toBe('true'));

    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ failPatch: { status: 500, message: 'Disk read-only' } });
    await openSessions(BEFORE_ID);
    const failingSwitch = screen.getByRole('switch', { name: 'Keep this session' });
    expect(failingSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(failingSwitch);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not change whether this session is kept: Disk read-only');
    expect(failingSwitch.getAttribute('aria-checked')).toBe('false');
  });

  it('renames inline with validation, Escape focus return, and failed-rename error handling', async () => {
    const api = fakeApi();
    await openSessions();
    const renameButton = screen.getByRole('button', { name: 'Rename' });
    fireEvent.click(renameButton);
    const input = screen.getByRole('textbox', { name: 'Session name' });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename' }));

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter a name for the session.');
    expect(mutations(api.calls)).toHaveLength(0);

    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), {
      target: { value: 'Checkout after fix' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await screen.findByText('Renamed to “Checkout after fix”.');
    expect(JSON.parse(mutations(api.calls)[0]!.body!)).toEqual({ title: 'Checkout after fix' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Checkout after fix' })).toBeTruthy();

    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ failPatch: { status: 500, message: 'Write error' } });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), {
      target: { value: 'Attempted title' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    const err = await screen.findByRole('alert');
    expect(err.textContent).toContain('Could not rename this session: Write error');
    expect((screen.getByRole('textbox', { name: 'Session name' }) as HTMLInputElement).value).toBe(
      'Attempted title',
    );
  });

  it('deletes only after AlertDialog confirm, restores focus on Escape, focuses Notice on delete, and surfaces failed delete', async () => {
    const api = fakeApi();
    await openSessions();
    const deleteButton = screen.getByRole('button', { name: 'Delete this session…' });
    fireEvent.click(deleteButton);
    const dialog = screen.getByRole('alertdialog', { name: /Delete “Lantern route check again”\?/ });
    expect(dialog.textContent).toContain('cannot be undone');
    expect(dialog.textContent).toContain('You marked it as kept');
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' })),
    );

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(deleteButton));
    expect(mutations(api.calls)).toHaveLength(0);

    fireEvent.click(deleteButton);
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await waitFor(() => expect(window.location.search).toContain(`session=${BEFORE_ID}`));
    expect(mutations(api.calls)).toEqual([expect.objectContaining({ method: 'DELETE' })]);
    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('Deleted “Lantern route check again”');
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(api.items.has(AFTER_ID)).toBe(false);

    // Failed delete keeps the session and announces an alert Notice.
    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ failDelete: { status: 500, message: 'Permission denied' } });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    const failNotice = await screen.findByRole('alert');
    expect(failNotice.textContent).toContain('Could not delete “Lantern route check again”');
    expect(failNotice.textContent).toContain('Permission denied');
    expect(screen.getByRole('heading', { level: 2, name: 'Lantern route check again' })).toBeTruthy();
  });

  it('disables Rename, Keep, and Delete for the session still recording', async () => {
    const api = fakeApi({ activeId: AFTER_ID });
    await openSessions();
    expect(screen.getByText(/Still recording\. Stop it in Live Profiler/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Rename' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Delete this session…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole('switch', { name: 'Keep this session' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mutations(api.calls)).toHaveLength(0);
  });

  it('exports via blob download and surfaces failed export errors cleanly', async () => {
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

    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ failExport: { status: 413, message: 'Too large' } });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Could not export this session: the file is larger than the export limit.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Export it first' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toContain(
        'Could not export this session: the file is larger than the export limit.',
      ),
    );
  });

  it('surfaces client and server import errors and marks imported sessions with Imported tag and timestamp', async () => {
    const importedTime = 1_765_630_000_000;
    const api = fakeApi({ importedAt: importedTime });
    await openSessions();
    const input = screen.getByTestId('session-import-input');

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['not json'], 'notes.txt')] } });
    });
    const invalidJsonAlert = await screen.findByRole('alert');
    expect(invalidJsonAlert.textContent).toContain('“notes.txt” was not imported');
    expect(invalidJsonAlert.textContent).toContain('is not JSON');
    expect(mutations(api.calls)).toHaveLength(0);

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['{"header":{"id":"x"}}'], 'broken.json')] } });
    });
    const invalidSessionAlert = await screen.findByRole('alert');
    expect(invalidSessionAlert.textContent).toContain('is not a valid Lionscope session');

    await act(async () => {
      fireEvent.change(input, {
        target: { files: [new File(['{"header":{"title":"Lantern route check"}}'], 'shared.json')] },
      });
    });
    const importedNotice = await screen.findByRole('status');
    expect(importedNotice.textContent).toContain('Imported “Lantern route check”');
    expect(importedNotice.textContent).toContain('marked Imported');
    await waitFor(() => expect(window.location.search).toContain('session=ses_imported'));

    const formattedImportTime = formatSessionStartTime(importedTime);
    const panel = document.getElementById('session-panel')!;
    expect(panel.textContent).toContain(
      `Imported ${formattedImportTime}. It keeps the name and start time of the original.`,
    );
    expect(within(panel).getByText('Imported')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Everything recorded about it' }));
    expect(within(panel).getByText(formattedImportTime)).toBeTruthy();

    // Switch back to AFTER_ID so the imported session appears inside Compare with options with "Imported copy".
    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Lantern route check again' }));
    await waitFor(() => expect(window.location.search).toContain(`session=${AFTER_ID}`));
    fireEvent.click(screen.getByRole('combobox', { name: 'Compare with' }));
    expect(
      await screen.findByRole('option', { name: /Lantern route check[\s\S]*Imported copy/ }),
    ).toBeTruthy();
  });

  it('wires pre-existing imported sessions from the listing into table badge, panel copy, and SessionFacts', async () => {
    const imported = buildImportedSession(1_765_635_000_000);
    const recordings = [imported, ...buildAllSessions()];
    fakeApi({ recordings });
    await openSessions(IMPORTED_ID, recordings);

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    const importedRow = within(table)
      .getAllByRole('row')
      .find((row) => row.textContent?.includes('Imported'))!;
    expect(importedRow.textContent).toContain('Imported');

    const expectedTime = formatSessionStartTime(1_765_635_000_000);
    const panel = document.getElementById('session-panel')!;
    expect(panel.textContent).toContain(`Imported ${expectedTime}.`);
    fireEvent.click(screen.getByRole('button', { name: 'Everything recorded about it' }));
    expect(within(panel).getByText(expectedTime)).toBeTruthy();
  });

  it('shows storage-full notice and protected count when all slots are held by kept sessions', async () => {
    const keptSessions = buildAllSessions().map((s) => ({
      ...s,
      header: { ...s.header, kept: true },
    }));
    fakeApi({
      recordings: keptSessions,
      limits: { maxStoredSessions: 4 },
    });
    await openSessions(AFTER_ID, keptSessions);

    const header = document.querySelector('header')!;
    expect(header.textContent).toContain('Nothing can be removed automatically: 4 sessions kept.');
    const fullAlert = await screen.findByRole('alert');
    expect(fullAlert.textContent).toContain('New sessions cannot be saved');
    expect(fullAlert.textContent).toContain('Every place is taken by a session you kept');
  });

  it('deleting the last session clears ?session= and shows the empty state across reload (review finding 2)', async () => {
    fakeApi({ recordings: [buildAfterSession()] });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(await screen.findByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    const notice = await screen.findByText('Deleted “Lantern route check again”');
    expect(notice.closest('[role="status"]')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('session')).toBeNull();
    expect(screen.queryByText('Session not found')).toBeNull();
    expect(screen.getByRole('button', { name: 'Import a session' })).toBeTruthy();

    cleanup();
    render(<ReportsApp />);
    expect(await screen.findByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('session')).toBeNull();
    expect(screen.queryByText('Session not found')).toBeNull();
  });

  it('a delayed DELETE response keeps the session picked meanwhile (fix round 2, finding 2)', async () => {
    let release: () => void = () => undefined;
    const deleteGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = fakeApi({ deleteGate });
    await openSessions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await screen.findByRole('button', { name: 'Deleting…' });

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Lantern on a field phone' }));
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

  it('places Recorder off inside the Sessions page header rather than the sidebar shell (R11 review)', async () => {
    fakeApi({
      recorder: { enabled: false, recording: false, activeSessionId: null, notice: null },
    });
    await openSessions();

    const recorderButtons = screen.getAllByRole('button', { name: 'Recorder off' });
    expect(recorderButtons).toHaveLength(1);
    const header = document.querySelector('header')!;
    const aside = document.querySelector('aside')!;
    expect(header.contains(recorderButtons[0]!)).toBe(true);
    expect(aside.contains(recorderButtons[0]!)).toBe(false);

    fireEvent.click(recorderButtons[0]!);
    expect(await screen.findByText(RECORDER_OFF_HELP)).toBeTruthy();
  });

  it('refreshes the session list and header when a slow rename finishes after switching rows', async () => {
    let release!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = fakeApi({ patchGate });
    await openSessions(CUT_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), {
      target: { value: 'Renamed while switching' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(screen.getByRole('button', { name: 'Renaming…' })).toBeTruthy();

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Lantern on a field phone' }));
    await waitFor(() => expect(window.location.search).toContain(`session=${PHONE_ID}`));
    expect(screen.getByRole('heading', { level: 2, name: 'Lantern on a field phone' })).toBeTruthy();

    await act(async () => {
      release();
      await patchGate;
    });

    await waitFor(() => expect(api.items.get(CUT_ID)?.title).toBe('Renamed while switching'));
    await waitFor(() => expect(within(table).getByText('Renamed while switching')).toBeTruthy());
    expect(document.querySelector('header')!.textContent).toContain(
      'removed first: “Renamed while switching”.',
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Lantern on a field phone' })).toBeTruthy();
    expect(screen.queryByText(/Renamed to/)).toBeNull();
  });

  it('refreshes the session list and header when a slow keep toggle finishes after switching rows', async () => {
    let release!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = fakeApi({ patchGate });
    await openSessions(CUT_ID);

    fireEvent.click(screen.getByRole('switch', { name: 'Keep this session' }));
    await waitFor(() => expect(mutations(api.calls)).toHaveLength(1));

    const table = screen.getByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Lantern on a field phone' }));
    await waitFor(() => expect(window.location.search).toContain(`session=${PHONE_ID}`));
    expect(screen.getByRole('heading', { level: 2, name: 'Lantern on a field phone' })).toBeTruthy();

    await act(async () => {
      release();
      await patchGate;
    });

    await waitFor(() => expect(api.items.get(CUT_ID)?.kept).toBe(true));
    await waitFor(() => {
      const cutRow = within(table)
        .getAllByRole('row')
        .find((row) => row.textContent?.includes('Lantern stopped early'));
      expect(cutRow?.textContent).toContain('Kept');
    });
    expect(document.querySelector('header')!.textContent).toContain('removed first: “Lantern route check”.');
    expect(screen.getByRole('heading', { level: 2, name: 'Lantern on a field phone' })).toBeTruthy();
    expect(screen.queryByText(/^Kept\. This session/)).toBeNull();
  });
});
