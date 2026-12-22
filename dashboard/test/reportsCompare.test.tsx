import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { fakeCompareApi as fakeApi, compareMutations as mutations } from './reportsCompareFakeApi.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  PHONE_ID,
  buildAfterSession,
  buildComparableTrio,
} from './reportsCompareFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reports Compare view', () => {
  function openCompare(search: string) {
    window.history.replaceState(null, '', `/reports?menu=compare${search}`);
    render(<ReportsApp />);
  }

  it('defaults to the selected session and its previous comparable one and renders R2 results', async () => {
    fakeApi();
    openCompare(`&session=${AFTER_ID}`);
    const table = await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(screen.getByRole('heading', { level: 1, name: 'Compare build 2.3.0 → 2.4.0' })).toBeTruthy();
    expect(screen.getByText('Same recording conditions')).toBeTruthy();
    expect(screen.getByText('Search probably got about 0.40 s slower.')).toBeTruthy();
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getByRole('rowheader').textContent),
    ).toEqual(['Search', 'Checkout', 'Home', 'Settings', 'Profile', 'Help']);
    expect(screen.getByText(/Checkout got faster:/)).toBeTruthy();
    expect(screen.getByText(/Search probably got slower:/)).toBeTruthy();
    expect(screen.getByText(/Not offered as a fair before/).closest('p')!.textContent).toContain(
      'Lantern on a field phone',
    );
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check',
    );
  });

  it('shows every reason and no per-screen verdicts for a not-comparable pair', async () => {
    fakeApi();
    openCompare(`&before=${AFTER_ID}&after=${PHONE_ID}`);
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('Not comparable');
    for (const reason of [
      'Emulator vs physical device',
      'Different or unknown device models',
      'Different or unknown Android API levels',
      'Different or unknown network types',
    ]) {
      expect(within(banner).getByText(`${reason}.`)).toBeTruthy();
    }
    expect(screen.queryByRole('region', { name: 'Per-screen comparison' })).toBeNull();
    expect(within(screen.getByRole('main')).queryByText('Faster')).toBeNull();
    expect(screen.queryByText(/Why it changed/)).toBeNull();
  });

  it('explains picking the same session twice and having fewer than two sessions', async () => {
    fakeApi();
    openCompare(`&before=${CUT_ID}&after=${CUT_ID}`);
    expect(await screen.findByRole('heading', { name: 'Pick two different sessions' })).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ recordings: [buildAfterSession()] });
    openCompare('');
    expect(await screen.findByRole('heading', { name: 'Compare needs two recorded sessions' })).toBeTruthy();
    expect(screen.getByText(/There is only one recorded session/)).toBeTruthy();
  });

  it('swaps before and after in the URL', async () => {
    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    fireEvent.click(screen.getByRole('button', { name: 'Swap before and after' }));
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect([params.get('before'), params.get('after'), params.get('session')]).toEqual([
        AFTER_ID,
        BEFORE_ID,
        BEFORE_ID,
      ]);
    });
    expect(await screen.findByText('Checkout got 0.70 s slower.')).toBeTruthy();
  });

  it('labels the tiles as highlights in R2 order, not as the biggest changes (review finding 3)', async () => {
    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    const group = await screen.findByRole('group', { name: 'Comparison highlights' });
    expect(
      within(group).getAllByText(/^(Search|Checkout|Home|App start \(cold\)|Late frames)$/),
    ).toHaveLength(5);
    expect(screen.queryByLabelText('Biggest changes')).toBeNull();
  });

  it('normalizes a conflicting link to the shown after session so Overview header and Export follow it', async () => {
    const api = fakeApi();
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}&session=${PHONE_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('session')).toBe(AFTER_ID));
    // Compare omits the single-session SessionHeader (pickers and Export live on Overview/Screens/Sessions).
    expect(screen.queryByRole('combobox', { name: 'Recorded session' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    expect((await screen.findByRole('combobox', { name: 'Recorded session' })).textContent).toContain(
      'Lantern route check again',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download this session' }));
    await waitFor(() => expect(mutations(api.calls)).toHaveLength(1));
    expect(mutations(api.calls)[0]!.url).toBe(`/api/reports/sessions/${AFTER_ID}/export`);
  });

  it('compares the session picked on Sessions when Compare is opened again (review finding 1)', async () => {
    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    const table = await screen.findByRole('region', { name: 'Recorded sessions' });
    fireEvent.click(within(table).getByRole('button', { name: /Lantern stopped early/ }));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('session')).toBe(CUT_ID));
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain(
        'Lantern stopped early',
      ),
    );
    expect(new URLSearchParams(window.location.search).get('session')).toBe(CUT_ID);
  });

  it('deleting the compared after session never leaves one session on both sides (fix round 2, finding 1)', async () => {
    fakeApi({ recordings: buildComparableTrio() });
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    await screen.findByRole('heading', { level: 2, name: 'Lantern route check again' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('session')).toBe(BEFORE_ID));
    const params = new URLSearchParams(window.location.search);
    expect([params.get('before'), params.get('after')]).toEqual([null, null]);

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(screen.queryByRole('heading', { name: 'Pick two different sessions' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain(
      'Lantern route check',
    );
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern first run',
    );
    expect(new URLSearchParams(window.location.search).get('before')).not.toBe(BEFORE_ID);
  });

  it('renders the plain reason when app start was measured by the SDK in one session and adb in the other', async () => {
    const [after, before] = buildComparableTrio();
    fakeApi({
      recordings: [
        { ...after!, startups: after!.startups.map((s) => ({ ...s, source: 'adb' as const })) },
        before!,
      ],
    });
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    const tiles = await screen.findByRole('group', { name: 'Comparison highlights' });
    const startupTile = within(tiles).getByText('App start (cold)').closest('.r-stat-tile')!;
    expect(startupTile.textContent).toContain('Not comparable');
    expect(startupTile.textContent).toContain(
      'Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session.',
    );
  });
});
