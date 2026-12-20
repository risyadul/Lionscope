import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportsApp } from '../src/reports/ReportsApp.tsx';
import { ComparePage } from '../src/reports/components/ComparePage.tsx';
import { fakeCompareApi as fakeApi, compareMutations as mutations } from './reportsCompareFakeApi.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CHECKOUT_KEY,
  CUT_ID,
  EARLY_ID,
  HELP_KEY,
  IMPORTED_BEFORE_ID,
  NO_CHANGE_AFTER_ID,
  NO_CHANGE_BEFORE_ID,
  NO_READY_AFTER_ID,
  NO_READY_BEFORE_ID,
  OFFSET_AFTER_ID,
  OFFSET_BEFORE_ID,
  PHONE_ID,
  TOO_FEW_VISITS_AFTER_ID,
  TOO_FEW_VISITS_BEFORE_ID,
  buildAfterSession,
  buildBeforeSession,
  buildComparableTrio,
  buildImportedBeforeSession,
  buildNoChangePair,
  buildNotAvailablePair,
  buildNotEnoughDataPair,
  buildOffsettingCausePair,
  buildSdkVsAdbStartPair,
} from './reportsCompareFixtures.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function readHelp(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }));
  const popup = await screen.findByRole('dialog', { name: label });
  return within(popup);
}

function expectNoDirectionWords() {
  for (const region of [screen.getByRole('main'), ...screen.queryAllByRole('dialog')]) {
    expect(region.textContent).not.toMatch(/\b(slower|faster)\b/i);
  }
}

describe('Reports Compare view', () => {
  function openCompare(search: string) {
    window.history.replaceState(null, '', `/reports?menu=compare${search}`);
    render(<ReportsApp />);
  }

  it('renders header pickers, plain answer first, screen table, causes, and details for a comparable pair', async () => {
    fakeApi();
    openCompare(`&session=${AFTER_ID}`);
    const table = await screen.findByRole('region', { name: 'Per-screen comparison' });

    const header = document.querySelector('header')!;
    expect(within(header).getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check',
    );
    expect(within(header).getByRole('combobox', { name: 'After session' }).textContent).toContain(
      'Lantern route check again',
    );
    expect(within(header).getByRole('button', { name: 'Swap before and after' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Recorded session' })).toBeNull();

    const answerSection = screen
      .getByRole('heading', { level: 1, name: 'Search probably got about 0.40 s slower.' })
      .closest('section')!;
    expect(within(answerSection).getByText('~+0.40 s')).toBeTruthy();
    await readHelp('Visit counts and versions');
    expect(screen.getByText('~0.91 s in 2.3.0, ~1.31 s in 2.4.0')).toBeTruthy();
    await readHelp('Comparison explanation');
    expect(screen.getByText(/Checkout got faster, by 0\.70 s\./)).toBeTruthy();

    expect(screen.getByText('Pixel 8 (emulator), API 35, Wi-Fi, debuggable build')).toBeTruthy();
    await readHelp('App start calculation');
    expect(screen.getByText('1.90 s')).toBeTruthy();
    expect(screen.getByText('1.40 s before (+0.50 s). From 3 and 3 cold starts.')).toBeTruthy();
    await readHelp('Late frames calculation');
    expect(screen.getByText('5.0%')).toBeTruthy();
    expect(screen.getByText('3.0% before (+2.0 pp). From 1,200 and 1,200 frames.')).toBeTruthy();

    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getByRole('rowheader').querySelector('button')?.textContent),
    ).toEqual(['Search', 'Checkout', 'Home', 'Settings', 'Profile', 'Help']);

    expect(screen.getByRole('heading', { level: 2, name: 'Changed steps' })).toBeTruthy();
    expect(screen.getByText('API requests')).toBeTruthy();
    expect(screen.getByText('Database queries')).toBeTruthy();
    await readHelp('Search evidence');
    expect(screen.getByText(/^To confirm:/)).toBeTruthy();

    expect(screen.getByRole('heading', { level: 2, name: 'Notes' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Technical comparison' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    const technical = await screen.findByRole('region', { name: 'Technical comparison' });
    expect(within(technical).getByRole('row', { name: /App start, cold \(TTID\)/ }).textContent).toContain(
      '+0.50 s',
    );
  });

  it('offers only same-direction steps as causes and separates opposite-direction steps', async () => {
    fakeApi({ recordings: buildOffsettingCausePair() });
    openCompare(`&before=${OFFSET_BEFORE_ID}&after=${OFFSET_AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'Checkout got 0.40 s slower.' });

    const causesRegion = screen.getByRole('heading', { level: 2, name: 'Changed steps' }).closest('section')!;
    const causeDl = causesRegion.querySelector('dl')!;
    expect(causeDl.textContent).toContain('API requests');
    expect(causeDl.textContent).toContain('+0.55 s');
    expect(causeDl.textContent).not.toContain('Layout inflation');
    expect(
      (await readHelp('Checkout evidence')).getByText(
        'Layout inflation went the other way (−0.15 s) and hid part of the change.',
      ),
    ).toBeTruthy();
  });

  it('renders No real change without direction words or Causes, adapting next step by app version', async () => {
    fakeApi({ recordings: buildNoChangePair({ sameVersion: true }) });
    openCompare(`&before=${NO_CHANGE_BEFORE_ID}&after=${NO_CHANGE_AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'No real change across 2 comparable screens.' });
    await readHelp('Comparison explanation');
    expect(screen.getByText(/Both sessions ran 2\.3\.0, so this is what you would expect\./)).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Changed steps' })).toBeNull();
    expect(screen.queryByText(/No screen got faster or slower/)).toBeNull();
    expectNoDirectionWords();
    expect(document.querySelector('header')!.textContent).not.toMatch(/\b(slower|faster)\b/i);

    cleanup();
    vi.unstubAllGlobals();

    fakeApi({ recordings: buildNoChangePair({ sameVersion: false }) });
    openCompare(`&before=${NO_CHANGE_BEFORE_ID}&after=${NO_CHANGE_AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'No real change across 2 comparable screens.' });
    await readHelp('Comparison explanation');
    expect(screen.getByText(/Expected a difference\?/)).toBeTruthy();

    expect(screen.getByRole('button', { name: 'open Checkout' })).toBeTruthy();
    expectNoDirectionWords();
  });

  it('renders Not enough data with 3-visit and 1,000-frame minimums and zero slower/faster text', async () => {
    fakeApi({ recordings: buildNotEnoughDataPair() });
    openCompare(`&before=${TOO_FEW_VISITS_BEFORE_ID}&after=${TOO_FEW_VISITS_AFTER_ID}`);
    await screen.findByRole('heading', {
      level: 1,
      name: 'Not enough data: comparable screens need at least 3 ready visits on each side.',
    });
    await readHelp('Comparison explanation');
    expectNoDirectionWords();
    expect(screen.getByText(/Home is closest: it needs 1 more visit\./)).toBeTruthy();
    await readHelp('App start calculation');
    expect(screen.getByText('4.76 s before. 1 cold start in each, needs 3.')).toBeTruthy();
    expectNoDirectionWords();
    await readHelp('Late frames calculation');
    expect(screen.getByText('3.5% before. Only 400 frames on one side, needs 1,000.')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Changed steps' })).toBeNull();
    expectNoDirectionWords();
    expect(document.querySelector('header')!.textContent).not.toMatch(/\b(slower|faster)\b/i);
  });

  it('renders Not available honestly when screens lack ready times without slower/faster wording', async () => {
    fakeApi({ recordings: buildNotAvailablePair() });
    openCompare(`&before=${NO_READY_BEFORE_ID}&after=${NO_READY_AFTER_ID}`);
    await screen.findByRole('heading', {
      level: 1,
      name: 'Screen time-to-ready comparison data is not available yet.',
    });
    await readHelp('Comparison explanation');
    expect(screen.getByText(/No screen has a recorded time to ready in both sessions/)).toBeTruthy();
    expectNoDirectionWords();
  });

  it('renders Not comparable with differences table, fair-pair action, and no slower/faster wording', async () => {
    fakeApi();
    openCompare(`&before=${PHONE_ID}&after=${AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'These two cannot be compared' });
    const diffTable = screen.getByRole('region', { name: 'What is different' });
    for (const reason of [
      'Emulator vs physical device',
      'Different or unknown device models',
      'Different or unknown Android API levels',
      'Different or unknown network types',
    ]) {
      expect(within(diffTable).getByText(reason)).toBeTruthy();
    }
    expect(screen.queryByRole('region', { name: 'Per-screen comparison' })).toBeNull();
    expect(screen.queryByRole('heading', { level: 2, name: 'Changed steps' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Show details/ })).toBeNull();
    expectNoDirectionWords();
    expect(document.querySelector('header')!.textContent).not.toMatch(/\b(slower|faster)\b/i);

    fireEvent.click(screen.getByRole('button', { name: 'Compare with Lantern route check · 2.3.0' }));
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(new URLSearchParams(window.location.search).get('before')).toBe(BEFORE_ID);
  });

  it('renders App start Not comparable with the plain SDK vs adb reason and no startup delta', async () => {
    fakeApi({ recordings: buildSdkVsAdbStartPair() });
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(within(screen.getByRole('main')).getByText('Not comparable')).toBeTruthy();
    await readHelp('App start calculation');
    expect(
      screen.getByText(
        /Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session\./,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    const technical = await screen.findByRole('region', { name: 'Technical comparison' });
    const row = within(technical).getByRole('row', { name: /App start, cold \(TTID\)/ });
    expect(row.textContent).toContain('–');
    expect(row.textContent).not.toContain('+0.50 s');
  });

  it('never picks an imported copy as the default before session', async () => {
    const after = buildAfterSession();
    const before = buildBeforeSession();
    const newerImported = buildImportedBeforeSession(after.header.startedAt + 10_000, {
      startedAt: after.header.startedAt - 60_000,
    });
    fakeApi({ recordings: [after, newerImported, before] });
    openCompare(`&session=${AFTER_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check · 2.3.0',
    );
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).not.toContain('(copy)');

    cleanup();
    vi.unstubAllGlobals();

    fakeApi({ recordings: [after, newerImported] });
    openCompare(`&session=${AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pick a session to compare with' });
    const beforeCombo = screen.getByRole('combobox', { name: 'Before session' });
    expect(beforeCombo.textContent).toContain('Pick a session');
    expect(
      (screen.getByRole('button', { name: 'Swap before and after' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(beforeCombo);
    const importedOption = await screen.findByRole('option', { name: /Lantern route check \(copy\)/ });
    expect(importedOption.textContent).toContain('Imported copy');
    fireEvent.pointerDown(importedOption);
    fireEvent.click(importedOption);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(new URLSearchParams(window.location.search).get('before')).toBe(IMPORTED_BEFORE_ID);
  });

  it('handles links to a deleted session, same session twice, and fewer than two sessions', async () => {
    fakeApi();
    openCompare(`&before=ses_deleted_99&after=${AFTER_ID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Session not found' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('ses_deleted_99');
    expectNoDirectionWords();

    fireEvent.click(screen.getByRole('button', { name: 'Compare with Lantern route check · 2.3.0' }));
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(new URLSearchParams(window.location.search).get('before')).toBe(BEFORE_ID);

    cleanup();
    vi.unstubAllGlobals();

    fakeApi();
    openCompare(`&before=${CUT_ID}&after=${CUT_ID}`);
    expect(await screen.findByRole('heading', { name: 'Pick two different sessions' })).toBeTruthy();

    cleanup();
    vi.unstubAllGlobals();

    fakeApi({ recordings: [buildAfterSession()] });
    openCompare('');
    expect(await screen.findByRole('heading', { name: 'Compare needs two recorded sessions' })).toBeTruthy();
    expect(screen.getByText(/There is only one recorded session/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Sessions' })).toBeTruthy();
  });

  it('leaves Session not found when picking either Before or After on a deleted-session link', async () => {
    fakeApi();
    openCompare(`&before=ses_deleted_99&after=${AFTER_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'Session not found' });

    fireEvent.click(screen.getByRole('combobox', { name: 'After session' }));
    const cutOpt = await screen.findByRole('option', { name: /Lantern stopped early/ });
    fireEvent.pointerDown(cutOpt);
    fireEvent.click(cutOpt);

    await screen.findByRole('heading', { level: 1, name: 'Pick a session to compare with' });
    expect(screen.queryByRole('heading', { level: 1, name: 'Session not found' })).toBeNull();
    const afterPickParams = new URLSearchParams(window.location.search);
    expect([
      afterPickParams.get('before'),
      afterPickParams.get('after'),
      afterPickParams.get('session'),
    ]).toEqual([null, CUT_ID, CUT_ID]);

    cleanup();
    vi.unstubAllGlobals();

    fakeApi();
    openCompare(`&before=ses_deleted_99&after=${CUT_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'Session not found' });

    fireEvent.click(screen.getByRole('combobox', { name: 'After session' }));
    const afterOpt = await screen.findByRole('option', { name: /Lantern route check again/ });
    fireEvent.pointerDown(afterOpt);
    fireEvent.click(afterOpt);

    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(screen.queryByRole('heading', { level: 1, name: 'Session not found' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check',
    );
    const healedParams = new URLSearchParams(window.location.search);
    expect([healedParams.get('before'), healedParams.get('after'), healedParams.get('session')]).toEqual([
      null,
      AFTER_ID,
      AFTER_ID,
    ]);

    cleanup();
    vi.unstubAllGlobals();

    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=ses_deleted_99&session=ses_deleted_99`);
    await screen.findByRole('heading', { level: 1, name: 'Compared session not found' });

    fireEvent.click(screen.getByRole('combobox', { name: 'Before session' }));
    const beforeCutOpt = await screen.findByRole('option', { name: /Lantern stopped early/ });
    fireEvent.pointerDown(beforeCutOpt);
    fireEvent.click(beforeCutOpt);

    await screen.findByRole('region', { name: 'Per-screen comparison' });
    expect(screen.queryByRole('heading', { level: 1, name: 'Compared session not found' })).toBeNull();
    expect(screen.queryByRole('heading', { level: 1, name: 'Session not found' })).toBeNull();
    const beforePickParams = new URLSearchParams(window.location.search);
    expect([
      beforePickParams.get('before'),
      beforePickParams.get('after'),
      beforePickParams.get('session'),
    ]).toEqual([CUT_ID, AFTER_ID, AFTER_ID]);

    cleanup();
    vi.unstubAllGlobals();

    // Picking the newest comparable session as Before on a deleted-After link enters pick_after instead of older/unfair After.
    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=ses_deleted_99&session=ses_deleted_99`);
    await screen.findByRole('heading', { level: 1, name: 'Compared session not found' });

    fireEvent.click(screen.getByRole('combobox', { name: 'Before session' }));
    const newestOpt = await screen.findByRole('option', { name: /Lantern route check again/ });
    fireEvent.pointerDown(newestOpt);
    fireEvent.click(newestOpt);

    await screen.findByRole('heading', { level: 1, name: 'Pick a session to compare with' });
    expect(screen.getByText(/No newer session was recorded the same way as this one/)).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Compared session not found' })).toBeNull();
    expect(screen.queryByRole('heading', { level: 1, name: 'Session not found' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check again',
    );
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain('Pick a session');
    expect(
      (screen.getByRole('button', { name: 'Swap before and after' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const pickAfterParams = new URLSearchParams(window.location.search);
    expect([
      pickAfterParams.get('before'),
      pickAfterParams.get('after'),
      pickAfterParams.get('session'),
    ]).toEqual([AFTER_ID, null, AFTER_ID]);

    fireEvent.click(screen.getByRole('combobox', { name: 'After session' }));
    const beforeAsAfterOpt = await screen.findByRole('option', { name: /Lantern route check · 2\.3\.0/ });
    fireEvent.pointerDown(beforeAsAfterOpt);
    fireEvent.click(beforeAsAfterOpt);
    await screen.findByRole('region', { name: 'Per-screen comparison' });

    cleanup();
    vi.unstubAllGlobals();

    // Never auto-pick an imported newer copy as fallback After either.
    const beforeOnly = buildBeforeSession();
    const newerImported = buildImportedBeforeSession(beforeOnly.header.startedAt + 120_000, {
      startedAt: beforeOnly.header.startedAt + 60_000,
      endedAt: beforeOnly.header.startedAt + 660_000,
    });
    fakeApi({ recordings: [newerImported, beforeOnly] });
    openCompare(`&before=${BEFORE_ID}&after=ses_deleted_99&session=ses_deleted_99`);
    await screen.findByRole('heading', { level: 1, name: 'Compared session not found' });

    fireEvent.click(screen.getByRole('combobox', { name: 'Before session' }));
    const pickRealBefore = await screen.findByRole('option', { name: /Lantern route check · 2\.3\.0/ });
    fireEvent.pointerDown(pickRealBefore);
    fireEvent.click(pickRealBefore);
    await screen.findByRole('heading', { level: 1, name: 'Pick a session to compare with' });
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain('Pick a session');
  });

  it('opens the target screen in Screens via ReportsShell without synthetic popstate and retains ComparePage fallback', async () => {
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
    fakeApi();
    openCompare(`&before=${BEFORE_ID}&after=${AFTER_ID}`);
    const table = await screen.findByRole('region', { name: 'Per-screen comparison' });
    dispatchSpy.mockClear();
    fireEvent.click(within(table).getByRole('button', { name: 'Help' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Screens' })).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: 'Help' })).toBeTruthy();
    expect(dispatchSpy.mock.calls.some(([ev]) => ev instanceof PopStateEvent)).toBe(false);
    expect(screen.queryByRole('region', { name: 'Per-screen comparison' })).toBeNull();
    const helpParams = new URLSearchParams(window.location.search);
    expect([helpParams.get('menu'), helpParams.get('screen'), helpParams.get('session')]).toEqual([
      'screens',
      HELP_KEY,
      BEFORE_ID,
    ]);

    window.history.back();
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    await waitFor(() => {
      const backParams = new URLSearchParams(window.location.search);
      expect([backParams.get('menu'), backParams.get('before'), backParams.get('after')]).toEqual([
        'compare',
        BEFORE_ID,
        AFTER_ID,
      ]);
    });
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern route check',
    );
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain(
      'Lantern route check again',
    );

    const openBtns = await screen.findAllByRole('button', { name: 'Open screen' });
    fireEvent.click(openBtns[1]!);
    expect(await screen.findByRole('heading', { level: 1, name: 'Screens' })).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: 'Checkout' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Per-screen comparison' })).toBeNull();
    const checkoutParams = new URLSearchParams(window.location.search);
    expect([checkoutParams.get('menu'), checkoutParams.get('screen'), checkoutParams.get('session')]).toEqual(
      ['screens', CHECKOUT_KEY, AFTER_ID],
    );

    window.history.back();
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    await waitFor(() => {
      const backParams2 = new URLSearchParams(window.location.search);
      expect([backParams2.get('menu'), backParams2.get('before'), backParams2.get('after')]).toEqual([
        'compare',
        BEFORE_ID,
        AFTER_ID,
      ]);
    });

    // Standalone ComparePage without onOpenScreen uses the history + popstate fallback.
    cleanup();
    vi.unstubAllGlobals();
    const standalone = fakeApi();
    window.history.replaceState(null, '', `/reports?menu=compare&before=${BEFORE_ID}&after=${AFTER_ID}`);
    const popSpy = vi.fn();
    window.addEventListener('popstate', popSpy);
    try {
      render(
        <ComparePage
          route={{ before: BEFORE_ID, after: AFTER_ID, session: AFTER_ID }}
          sessionsState={{
            status: 'ready',
            data: {
              sessions: [...standalone.items.values()],
              totalBytes: 512_000,
              limits: {
                maxStoredSessions: 30,
                maxStoreBytes: 268_435_456,
                maxSessionBytes: 8_388_608,
              },
            },
            error: null,
          }}
          onChangePair={vi.fn()}
          onOpenSessions={vi.fn()}
        />,
      );
      const standaloneTable = await screen.findByRole('region', { name: 'Per-screen comparison' });
      fireEvent.click(within(standaloneTable).getByRole('button', { name: 'Help' }));
      expect(popSpy).toHaveBeenCalledTimes(1);
      const fallbackParams = new URLSearchParams(window.location.search);
      expect([
        fallbackParams.get('menu'),
        fallbackParams.get('screen'),
        fallbackParams.get('session'),
      ]).toEqual(['screens', HELP_KEY, BEFORE_ID]);
    } finally {
      window.removeEventListener('popstate', popSpy);
    }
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
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout got 0.70 s slower.' }),
    ).toBeTruthy();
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

  it('compares the session picked on Sessions when Compare is opened again', async () => {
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

  it('deleting the compared after session falls back to a real pair without picking one session twice', async () => {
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

  it('keeps a newer Compare selection when a delayed DELETE finishes later', async () => {
    let release: () => void = () => undefined;
    const deleteGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fakeApi({ recordings: buildComparableTrio(), deleteGate });
    window.history.replaceState(null, '', `/reports?menu=sessions&session=${AFTER_ID}`);
    render(<ReportsApp />);

    await screen.findByRole('heading', { level: 2, name: 'Lantern route check again' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete this session…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));

    fireEvent.click(screen.getByRole('button', { name: /^Compare$/ }));
    await screen.findByRole('combobox', { name: 'After session' });
    fireEvent.click(screen.getByRole('combobox', { name: 'Before session' }));
    const earlyOpt = await screen.findByRole('option', { name: /Lantern first run/ });
    fireEvent.pointerDown(earlyOpt);
    fireEvent.click(earlyOpt);
    fireEvent.click(screen.getByRole('combobox', { name: 'After session' }));
    const beforeOpt = await screen.findByRole('option', { name: /Lantern route check ·/ });
    fireEvent.pointerDown(beforeOpt);
    fireEvent.click(beforeOpt);

    await screen.findByRole('heading', { level: 1, name: /No real change/ });
    release();

    await waitFor(() => expect(new URLSearchParams(window.location.search).get('before')).toBe(EARLY_ID));
    expect(new URLSearchParams(window.location.search).get('after')).toBe(BEFORE_ID);
    expect(new URLSearchParams(window.location.search).get('session')).toBe(BEFORE_ID);
    expect(screen.getByRole('combobox', { name: 'Before session' }).textContent).toContain(
      'Lantern first run',
    );
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain(
      'Lantern route check',
    );
  });

  it('anchors session without pairing bare ?menu=compare&before=X links with a newer imported copy', async () => {
    const after = buildAfterSession();
    const newerImported = buildImportedBeforeSession(after.header.startedAt + 60_000, {
      startedAt: after.header.startedAt + 10_000,
      endedAt: after.header.startedAt + 610_000,
    });
    fakeApi({ recordings: [newerImported, after, buildBeforeSession()] });

    openCompare(`&before=${BEFORE_ID}`);
    await screen.findByRole('region', { name: 'Per-screen comparison' });
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('session')).toBe(AFTER_ID);
    });
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).toContain(
      'Lantern route check again',
    );
    expect(screen.getByRole('combobox', { name: 'After session' }).textContent).not.toContain('(copy)');
    expect(new URLSearchParams(window.location.search).get('session')).not.toBe(IMPORTED_BEFORE_ID);

    cleanup();
    vi.unstubAllGlobals();
    fakeApi({ recordings: [newerImported, after, buildBeforeSession()] });

    openCompare(`&before=${AFTER_ID}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Pick a session to compare with' }),
    ).toBeTruthy();
    expect(screen.getByText(/No newer session was recorded the same way/)).toBeTruthy();
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('session')).toBe(AFTER_ID);
    });
  });
});
