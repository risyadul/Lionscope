import { analyzeRecordedSession, checkSessionHeaderComparability } from '@lionscope/protocol/reports';
import { describe, expect, it } from 'vitest';
import {
  buildComparableBadge,
  buildSessionMetadataRows,
  buildSessionTiles,
  buildSessionsTableRows,
  buildStoreUsage,
  buildTopSlowest,
  formatSessionDuration,
  listingWithoutSession,
  neighbourAfterDelete,
  routeAfterDelete,
  validateSessionTitle,
} from '../src/reports/lib/sessionsModel.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildPhoneSession,
} from './reportsSessionsFixtures.ts';
import { toDetailResponse, toListItem, toListing } from './reportsSessionsHelpers.ts';

const items = buildAllSessions().map((s) => toListItem(s));
const after = items.find((item) => item.id === AFTER_ID)!;

describe('Sessions table rows', () => {
  it('lists every session with status, kept flag, build facts and R2 comparability against the selected one', () => {
    const rows = buildSessionsTableRows(items, after);
    expect(rows.map((row) => row.id)).toEqual([PHONE_ID, AFTER_ID, BEFORE_ID, CUT_ID]);

    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId[AFTER_ID]!.comparable.kind).toBe('selected');
    expect(byId[AFTER_ID]!.kept).toBe(true);
    expect(byId[AFTER_ID]!.versionText).toBe('2.4.0 (240)');
    expect(byId[AFTER_ID]!.buildTypeText).toBe('Debug');
    expect(byId[AFTER_ID]!.durationText).toBe('12.0 min');
    expect(byId[BEFORE_ID]!.comparable).toMatchObject({ kind: 'comparable', label: 'Comparable' });
    expect(byId[CUT_ID]!.statusLabel).toBe('Interrupted');
    expect(byId[CUT_ID]!.statusTone).toBe('a_bit_slow');

    const phone = byId[PHONE_ID]!;
    const expected = checkSessionHeaderComparability(buildPhoneSession().header, after.header);
    expect(phone.comparable.kind).toBe('not_comparable');
    expect(phone.comparable.reasons).toEqual(expected.reasons.map((r) => r.title));
    expect(phone.comparable.description).toContain('Not comparable with Lantern route check again');
    expect(phone.deviceText).toBe('Field Phone 5 · physical · API 34');
  });

  it('marks the recording session and shows no badge without a selection', () => {
    const recording = toListItem(buildAfterSession(), {
      active: true,
      status: 'recording',
      durationMs: null,
    });
    const [row] = buildSessionsTableRows([recording], null);
    expect(row!.recording).toBe(true);
    expect(row!.statusLabel).toBe('Recording');
    expect(row!.durationText).toBe('Not available yet');
    expect(buildComparableBadge(recording, null).kind).toBe('none');
  });
});

describe('Store usage', () => {
  it('reports total size and limits from the listing', () => {
    const usage = buildStoreUsage(toListing(items));
    expect(usage.summary).toBe('4 recordings · 187.5 KiB of 256.0 MiB used');
    expect(usage.countText).toBe('4 of 30 sessions');
    expect(usage.warning).toBeNull();
  });

  it('warns when kept sessions fill the store or the recorder reports a notice', () => {
    const kept = items.map((item) => ({ ...item, kept: true }));
    const full = {
      ...toListing(kept),
      limits: { maxStoredSessions: 4, maxStoreBytes: 1e9, maxSessionBytes: 1e6 },
    };
    expect(buildStoreUsage(full).warning).toMatch(/Every slot holds a kept session/);
    const notice = {
      ...toListing(items),
      recorder: {
        enabled: true,
        recording: false,
        activeSessionId: null,
        notice: { code: 'store_full', message: 'Recording stopped: the store is full.', at: 1 },
      },
    };
    expect(buildStoreUsage(notice).warning).toBe('Recording stopped: the store is full.');
  });
});

describe('Selected session panel models', () => {
  const analysis = analyzeRecordedSession(buildAfterSession());

  it('builds tiles from the header and R2 metadata without inventing values', () => {
    const tiles = buildSessionTiles(after, analysis);
    expect(tiles.map((t) => [t.title, t.value])).toEqual([
      ['App build', '2.4.0 (debug)'],
      ['Device', 'Pixel 8'],
      ['Network', 'Wi-Fi'],
      ['Recorded', analysis.metadata.durationLabel],
    ]);
    expect(tiles[3]!.subtitle).toBe(`${analysis.tiles.typicalTimeToReady.totalVisitCount} visits recorded`);
    expect(buildSessionTiles(after, null)[2]!.value).toBeNull();
  });

  it('keeps the three slowest screens in R2 order with R2 statuses', () => {
    const top = buildTopSlowest(analysis);
    const expected = analysis.screens.filter((s) => s.medianTimeToReadyMs !== null).slice(0, 3);
    expect(top.items.map((i) => i.label)).toEqual(expected.map((s) => s.label));
    expect(top.items.map((i) => i.status)).toEqual(expected.map((s) => s.status));
  });

  it('lists header and file facts for Show details', () => {
    const rows = buildSessionMetadataRows(after, toDetailResponse(buildAfterSession()));
    const map = Object.fromEntries(rows.map((r) => [r.label, r.value]));
    expect(map['Session ID']).toBe(AFTER_ID);
    expect(map['Kept']).toBe('Yes');
    expect(map['Device model']).toBe('Pixel 8');
    expect(map['Emulator or physical']).toBe('Emulator');
    expect(map['Recorded with']).toBe('Storage read on · Network bodies on');
    expect(map['Truncated data']).toBe('None');
    expect(buildSessionMetadataRows(after, null).find((r) => r.key === 'truncated')!.value).toBe(
      'Not available yet',
    );
  });
});

describe('Formatting and validation', () => {
  it('formats durations like R2 metadata', () => {
    expect(formatSessionDuration(720_000)).toBe('12.0 min');
    expect(formatSessionDuration(48_000)).toBe('48.0 s');
    expect(formatSessionDuration(null)).toBe('Not available yet');
  });

  it('mirrors the server title rule', () => {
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
    // Without a stored after, Compare falls back to the selected session the same way.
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
