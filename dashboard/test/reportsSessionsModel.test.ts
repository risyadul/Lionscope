import { analyzeRecordedSession, checkSessionHeaderComparability } from '@lionscope/protocol/reports';
import { describe, expect, it } from 'vitest';
import {
  buildComparableSummary,
  buildSessionsTableRows,
  buildStoreUsage,
  defaultCompareTarget,
  formatSessionDuration,
  getSessionImportedAt,
  hasImportedMarker,
  listingWithoutSession,
  neighbourAfterDelete,
  routeAfterDelete,
  validateSessionTitle,
} from '../src/reports/lib/sessionsModel.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  IMPORTED_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildImportedSession,
  buildPhoneSession,
} from './reportsSessionsFixtures.ts';
import { toListItem, toListing } from './reportsSessionsHelpers.ts';

const items = buildAllSessions().map((s) =>
  toListItem(s, s.header.importedAt !== undefined ? { imported: true, importedAt: s.header.importedAt } : {}),
);
const after = items.find((item) => item.id === AFTER_ID)!;

describe('Sessions table rows and comparability summary', () => {
  it('lists every session with build/device summary, kept/imported flags, and short comparability text', () => {
    const importedRecorded = buildImportedSession(1_765_630_000_000);
    const importedItem = toListItem(importedRecorded, {
      imported: true,
      importedAt: importedRecorded.header.importedAt,
    });
    const rows = buildSessionsTableRows([importedItem, ...items], after);
    expect(rows.map((row) => row.id)).toEqual([IMPORTED_ID, PHONE_ID, AFTER_ID, BEFORE_ID, CUT_ID]);

    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId[AFTER_ID]!.comparable.kind).toBe('selected');
    expect(byId[AFTER_ID]!.comparable.text).toBe('Selected');
    expect(byId[AFTER_ID]!.kept).toBe(true);
    expect(byId[AFTER_ID]!.imported).toBe(false);
    expect(byId[AFTER_ID]!.appBuildText).toBe('2.4.0 debug');
    expect(byId[AFTER_ID]!.deviceShortText).toBe('Pixel 8 emulator');
    expect(byId[AFTER_ID]!.durationText).toBe('12.0 min');

    expect(byId[BEFORE_ID]!.comparable).toMatchObject({ kind: 'comparable', text: 'Yes' });
    expect(byId[CUT_ID]!.statusLabel).toBe('Interrupted');

    expect(byId[IMPORTED_ID]!.imported).toBe(true);
    expect(byId[IMPORTED_ID]!.importedAt).toBe(1_765_630_000_000);
    expect(byId[IMPORTED_ID]!.comparable).toMatchObject({ kind: 'comparable', text: 'Yes' });

    const phone = byId[PHONE_ID]!;
    const expected = checkSessionHeaderComparability(buildPhoneSession().header, after.header);
    expect(phone.comparable.kind).toBe('not_comparable');
    expect(phone.comparable.reasons).toEqual(expected.reasons.map((r) => r.title));
    expect(phone.comparable.text).toBe('No: different phone or emulator, model, Android, network');
    expect(phone.comparable.description).toContain('Not comparable with Lantern route check again');
    expect(phone.deviceShortText).toBe('Field Phone 5 phone');
  });

  it('marks the recording session and shows a dash without a selection', () => {
    const recording = toListItem(buildAfterSession(), {
      active: true,
      status: 'recording',
      durationMs: null,
    });
    const [row] = buildSessionsTableRows([recording], null);
    expect(row!.recording).toBe(true);
    expect(row!.statusLabel).toBe('Recording');
    expect(row!.durationText).toBe('Not available yet');
    expect(buildComparableSummary(recording, null)).toMatchObject({ kind: 'none', text: '—' });
  });

  it('reads imported metadata from either list-item or header fields', () => {
    const headerOnly = toListItem(buildImportedSession(1_765_640_000_000));
    expect(hasImportedMarker(headerOnly)).toBe(true);
    expect(getSessionImportedAt(headerOnly)).toBe(1_765_640_000_000);

    const boolOnly = toListItem(buildAfterSession(), { imported: true });
    expect(hasImportedMarker(boolOnly)).toBe(true);
    expect(getSessionImportedAt(boolOnly)).toBeNull();
  });
});

describe('Store usage and default Compare target', () => {
  it('reports count, size, and the oldest unkept non-recording session removed next', () => {
    const usage = buildStoreUsage(toListing(items));
    expect(usage.countText).toBe('4 of 30 sessions');
    expect(usage.sizeText).toBe('187.5 KiB of 256.0 MiB');
    expect(usage.isFull).toBe(false);
    expect(usage.nextToRemove?.id).toBe(CUT_ID);
    expect(usage.protectedSummary).toBeNull();
    expect(usage.storeFullNotice).toBeNull();

    // If the oldest unkept session becomes active recording, the next oldest unkept session moves up.
    const withRecordingCut = items.map((item) =>
      item.id === CUT_ID ? { ...item, active: true, status: 'recording' as const } : item,
    );
    expect(buildStoreUsage(toListing(withRecordingCut)).nextToRemove?.id).toBe(BEFORE_ID);
  });

  it('reports a full-store alert when kept or recording sessions occupy every slot or hit the byte limit', () => {
    const kept = items.map((item) => ({ ...item, kept: true }));
    const fullCount = {
      ...toListing(kept),
      limits: { maxStoredSessions: 4, maxStoreBytes: 1e9, maxSessionBytes: 1e6 },
    };
    const countUsage = buildStoreUsage(fullCount);
    expect(countUsage.isFull).toBe(true);
    expect(countUsage.nextToRemove).toBeNull();
    expect(countUsage.protectedSummary).toBe('4 sessions kept');
    expect(countUsage.storeFullNotice).toMatchObject({
      isProblem: true,
      title: 'New sessions cannot be saved',
    });

    const fullBytes = {
      ...toListing(kept),
      totalBytes: 1024,
      limits: { maxStoredSessions: 30, maxStoreBytes: 1024, maxSessionBytes: 512 },
    };
    expect(buildStoreUsage(fullBytes).storeFullNotice?.isProblem).toBe(true);

    const recorderNotice = {
      ...toListing(items),
      recorder: {
        enabled: true,
        recording: false,
        activeSessionId: null,
        notice: { code: 'store_full', message: 'Recording stopped: the store is full.', at: 1 },
      },
    };
    expect(buildStoreUsage(recorderNotice).storeFullNotice?.text).toBe(
      'Recording stopped: the store is full.',
    );
  });

  it('never picks an imported copy as the default Compare target when a real comparable session exists', () => {
    const importedClone = toListItem(
      {
        ...buildBeforeSession(),
        header: {
          ...buildBeforeSession().header,
          id: IMPORTED_ID,
          startedAt: after.startedAt - 60_000,
          endedAt: after.startedAt - 30_000,
          importedAt: after.startedAt + 1_000,
        },
      },
      { imported: true, importedAt: after.startedAt + 1_000 },
    );
    const picked = defaultCompareTarget(after, [
      after,
      importedClone,
      ...items.filter((i) => i.id !== AFTER_ID),
    ]);
    expect(picked?.id).toBe(BEFORE_ID);
    expect(analyzeRecordedSession(buildAfterSession()).sessionId).toBe(AFTER_ID);
  });
});

describe('Formatting and validation', () => {
  it('formats durations cleanly and mirrors the server title rule', () => {
    expect(formatSessionDuration(720_000)).toBe('12.0 min');
    expect(formatSessionDuration(48_000)).toBe('48.0 s');
    expect(formatSessionDuration(null)).toBe('Not available yet');
    expect(validateSessionTitle('  Checkout run  ')).toEqual({ ok: true, title: 'Checkout run' });
    expect(validateSessionTitle('   ')).toEqual({ ok: false, error: 'Enter a name for the session.' });
    expect(validateSessionTitle('a\nb')).toEqual({ ok: false, error: 'Use a single line for the name.' });
    expect(validateSessionTitle('x'.repeat(121))).toEqual({
      ok: false,
      error: 'Use at most 120 characters.',
    });
    expect(validateSessionTitle('x'.repeat(120)).ok).toBe(true);
  });
});

describe('Deleting a session (review finding 2)', () => {
  it('removes it from the listing at once and picks its neighbour, or nothing for the last one', () => {
    const listing = toListing(items);
    const without = listingWithoutSession(listing, AFTER_ID);
    expect(without.sessions.map((item) => item.id)).toEqual([PHONE_ID, BEFORE_ID, CUT_ID]);
    expect(without.totalBytes).toBe(listing.totalBytes - after.sizeBytes);
    expect(listingWithoutSession(listing, 'ses_gone')).toBe(listing);
    expect(neighbourAfterDelete(items, AFTER_ID)).toBe(BEFORE_ID);
    expect(neighbourAfterDelete(items, CUT_ID)).toBe(BEFORE_ID);
    expect(neighbourAfterDelete([after], AFTER_ID)).toBeNull();
  });

  it('forgets the deleted id in session, before and after', () => {
    const route = { menu: 'compare', session: AFTER_ID, before: BEFORE_ID, after: AFTER_ID };
    expect(routeAfterDelete(route, AFTER_ID, null)).toEqual({
      menu: 'compare',
      session: null,
      before: BEFORE_ID,
      after: null,
    });
    expect(routeAfterDelete(route, BEFORE_ID, PHONE_ID)).toMatchObject({ session: AFTER_ID, before: null });
  });
});

describe('Deleting the compared after session (fix round 2, finding 1)', () => {
  it('drops a before that would equal the fallback after, so one session never sits on both sides', () => {
    const route = { menu: 'sessions', session: AFTER_ID, before: BEFORE_ID, after: AFTER_ID };
    expect(routeAfterDelete(route, AFTER_ID, BEFORE_ID)).toEqual({
      menu: 'sessions',
      session: BEFORE_ID,
      before: null,
      after: null,
    });
    const implicit = { menu: 'compare', session: AFTER_ID, before: BEFORE_ID, after: null };
    expect(routeAfterDelete(implicit, AFTER_ID, BEFORE_ID)).toMatchObject({
      session: BEFORE_ID,
      before: null,
    });
  });

  it('keeps a before that differs from the fallback and an explicit same pair the user chose', () => {
    const route = { menu: 'compare', session: AFTER_ID, before: CUT_ID, after: AFTER_ID };
    expect(routeAfterDelete(route, AFTER_ID, BEFORE_ID)).toMatchObject({
      session: BEFORE_ID,
      before: CUT_ID,
    });
    const same = { menu: 'compare', session: CUT_ID, before: CUT_ID, after: CUT_ID };
    expect(routeAfterDelete(same, PHONE_ID, PHONE_ID)).toMatchObject({ before: CUT_ID, after: CUT_ID });
  });
});

describe('A delete that completes after a newer selection (fix round 2, finding 2)', () => {
  it('keeps the newer selection and only forgets the deleted id', () => {
    const moved = { menu: 'overview', session: PHONE_ID, before: AFTER_ID, after: null };
    expect(routeAfterDelete(moved, AFTER_ID, BEFORE_ID)).toEqual({
      menu: 'overview',
      session: PHONE_ID,
      before: null,
      after: null,
    });
  });

  it('still moves to the neighbour while the deleted session is selected', () => {
    const route = { menu: 'sessions', session: AFTER_ID, before: null, after: null };
    expect(routeAfterDelete(route, AFTER_ID, BEFORE_ID)).toMatchObject({ session: BEFORE_ID });
  });
});
