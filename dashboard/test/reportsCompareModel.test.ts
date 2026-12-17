import { compareRecordedSessions, formatMsPlain, formatSignedDeltaPlain } from '@lionscope/protocol/reports';
import { describe, expect, it } from 'vitest';
import {
  buildComparabilityBanner,
  buildCompareOptions,
  buildCompareRows,
  buildDeltaTiles,
  buildDriverPanels,
  buildExcludedSessions,
  buildTechnicalRows,
  compareBarScaleMs,
  reconcileCompareSession,
  resolveComparePair,
  resolveHeaderSession,
  routeForSelectedSession,
} from '../src/reports/lib/compareModel.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildPhoneSession,
} from './reportsSessionsFixtures.ts';
import { toListItem } from './reportsSessionsHelpers.ts';

const items = buildAllSessions().map((s) => toListItem(s));
const byId = (id: string) => items.find((item) => item.id === id)!;
const comparable = compareRecordedSessions(buildBeforeSession(), buildAfterSession());
const notComparable = compareRecordedSessions(buildAfterSession(), buildPhoneSession());

describe('Before/after pair from the URL', () => {
  it('needs two sessions', () => {
    expect(resolveComparePair({ before: null, after: null, session: null }, null)).toEqual({
      status: 'loading',
    });
    expect(resolveComparePair({ before: null, after: null, session: null }, [byId(AFTER_ID)])).toEqual({
      status: 'too_few',
      sessionCount: 1,
    });
  });

  it('defaults to the selected session as after and its previous comparable session as before', () => {
    const pair = resolveComparePair({ before: null, after: null, session: AFTER_ID }, items);
    expect(pair).toMatchObject({ status: 'ready', defaulted: true });
    if (pair.status !== 'ready') throw new Error('expected ready');
    expect([pair.before.id, pair.after.id]).toEqual([BEFORE_ID, AFTER_ID]);
  });

  it('uses explicit ids, reports unknown ones and the same session twice', () => {
    const explicit = resolveComparePair({ before: PHONE_ID, after: AFTER_ID, session: null }, items);
    expect(explicit).toMatchObject({ status: 'ready', defaulted: false });
    expect(resolveComparePair({ before: 'ses_gone', after: AFTER_ID, session: null }, items)).toEqual({
      status: 'missing',
      beforeId: null,
      afterId: AFTER_ID,
      missingBefore: 'ses_gone',
      missingAfter: null,
    });
    expect(resolveComparePair({ before: AFTER_ID, after: AFTER_ID, session: null }, items)).toMatchObject({
      status: 'same',
      beforeId: AFTER_ID,
    });
  });

  it('labels picker options with their R2 relation to the other side', () => {
    const options = buildCompareOptions(items, byId(AFTER_ID));
    expect(options.find((o) => o.value === PHONE_ID)!.description).toMatch(/Not comparable$/);
    expect(options.find((o) => o.value === BEFORE_ID)!.description).toMatch(/Complete · Comparable$/);
    expect(options.find((o) => o.value === AFTER_ID)!.description).not.toMatch(/omparable/);
  });
});

describe('Comparability banner', () => {
  it('lists every R2 reason when not comparable', () => {
    const banner = buildComparabilityBanner(notComparable);
    expect(banner.comparable).toBe(false);
    expect(banner.statusLabel).toBe('Not comparable');
    expect(banner.reasons.map((r) => r.title)).toEqual(
      notComparable.comparability.reasons.map((r) => r.title),
    );
    expect(banner.reasons.length).toBe(4);
    expect(banner.reasons[0]!.values).toMatch(/^Before: .* · After: /);
    expect(banner.conditions).toBeNull();
  });

  it('describes the shared conditions and notices when comparable', () => {
    const banner = buildComparabilityBanner(comparable);
    expect(banner.comparable).toBe(true);
    expect(banner.conditions).toBe('Pixel 8 (emulator) · API 35 · Wi-Fi network · debuggable build');
    expect(banner.notices.map((n) => n.title)).toEqual(['Different app versions']);
  });
});

describe('Comparable details', () => {
  it('shows no tiles, rows verdicts or drivers for a not-comparable pair', () => {
    expect(buildDeltaTiles(notComparable)).toEqual([]);
    expect(buildDriverPanels(notComparable)).toEqual({ measured: [], suspected: [] });
  });

  it('builds delta tiles from R2 screen rows, app start and late frames', () => {
    const tiles = buildDeltaTiles(comparable);
    expect(tiles.map((t) => [t.title, t.deltaText, t.verdictLabel])).toEqual([
      ['Search', '+0.40 s', 'Probably slower'],
      ['Checkout', '−0.70 s', 'Faster'],
      ['Home', '+40 ms', 'No real change'],
      ['App start (cold)', '+0.50 s', 'Slower'],
      ['Late frames', '+2.0 pp', 'More late frames'],
    ]);
    expect(tiles[0]!.fromToText).toBe('0.91 s → 1.31 s');
    expect(tiles.map((t) => t.chipTone)).toEqual(['slow', 'good', 'ok', 'slow', 'slow']);
  });

  it('shows Not enough data, with no change value, for one app launch on each side', () => {
    const before = buildBeforeSession();
    const after = buildAfterSession();
    const oneLaunch = compareRecordedSessions(
      { ...before, startups: before.startups.slice(0, 1) },
      { ...after, startups: after.startups.slice(0, 1) },
    );
    const tile = buildDeltaTiles(oneLaunch).find((t) => t.key === 'startup')!;
    expect(tile).toMatchObject({
      deltaText: null,
      fromToText: '1.40 s → 1.90 s',
      verdictLabel: 'Not enough data',
      chipTone: 'unavailable',
    });
    const row = buildTechnicalRows(oneLaunch).find((r) => r.key === 'startup:cold')!;
    expect(row.delta).toBe('—');
  });

  it('shows Not comparable, with the reason, when one session measured app start by the SDK and the other by adb', () => {
    const before = buildBeforeSession();
    const after = buildAfterSession();
    const mixed = compareRecordedSessions(before, {
      ...after,
      startups: after.startups.map((startup) => ({ ...startup, source: 'adb' as const })),
    });
    const tile = buildDeltaTiles(mixed).find((t) => t.key === 'startup')!;
    expect(tile).toMatchObject({
      deltaText: null,
      verdictLabel: 'Not comparable',
      note: 'Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session.',
    });
    expect(buildTechnicalRows(mixed).find((r) => r.key === 'startup:cold')!.delta).toBe('—');
  });

  it('keeps R2 order and labels in the per-screen table, with no change shown without a verdict', () => {
    const rows = buildCompareRows(comparable);
    expect(rows.map((r) => [r.label, r.verdictLabel])).toEqual(
      comparable.screens.map((s) => [s.label, s.verdictLabel]),
    );
    const search = rows.find((r) => r.label === 'Search')!;
    const r2 = comparable.screens.find((s) => s.label === 'Search')!;
    expect(search.deltaText).toBe(formatSignedDeltaPlain(r2.deltaMedianMs));
    expect(search.afterText).toBe(formatMsPlain(r2.after!.medianTimeToReadyMs));
    const settings = rows.find((r) => r.label === 'Settings')!;
    expect(settings.verdictLabel).toBe('Not enough data');
    expect(settings.deltaText).toBeNull();
    expect(settings.note).toBe('2 and 2 visits with a time to ready; needs 3 on each side');
    expect(rows.find((r) => r.label === 'Help')!.afterText).toBe('not opened');
    expect(compareBarScaleMs(rows)).toBe(2_425);
  });

  it('splits drivers exactly as R2 labels them', () => {
    const drivers = buildDriverPanels(comparable);
    expect(drivers.measured).toEqual([
      {
        key: expect.stringContaining('Checkout'),
        heading: 'Checkout got faster',
        summary: comparable.measuredDrivers[0]!.summary.replace(/^Checkout: /, ''),
        confirmNote: null,
      },
    ]);
    expect(drivers.suspected.map((d) => [d.heading, d.confirmNote])).toEqual([
      ['Search probably got slower', comparable.suspectedDrivers[0]!.confirmNote],
    ]);

    const swapped = compareRecordedSessions(buildAfterSession(), buildBeforeSession());
    const swappedTiles = buildDeltaTiles(swapped);
    expect(swappedTiles.find((t) => t.key === 'late-frames')?.deltaText).toBe('−2.0 pp');
    expect(buildTechnicalRows(swapped).find((r) => r.key === 'late-frames')?.delta).toBe('−2.0 pp');
    expect(buildDriverPanels(swapped).suspected.map((d) => d.heading)).toEqual([
      'Search probably got faster',
    ]);
  });

  it('notes sessions not offered as a fair before', () => {
    const excluded = buildExcludedSessions(items, byId(BEFORE_ID), byId(AFTER_ID));
    expect(excluded.map((e) => e.id)).toEqual([PHONE_ID, CUT_ID]);
    expect(excluded[0]!.reason).toMatch(
      /^not comparable: Emulator vs physical device; Different or unknown device models/,
    );
    expect(excluded[1]!.reason).toBe('interrupted, so its data is incomplete');
  });

  it('lists technical values with R2 deltas only where R2 computed one', () => {
    const rows = buildTechnicalRows(comparable);
    const checkoutR2 = comparable.screens.find((s) => s.label === 'Checkout')!;
    const map = Object.fromEntries(rows.map((r) => [r.metric, r]));
    expect(map['Checkout · median time to ready']).toMatchObject({
      before: formatMsPlain(checkoutR2.before!.medianTimeToReadyMs),
      after: formatMsPlain(checkoutR2.after!.medianTimeToReadyMs),
      delta: '−0.70 s',
    });
    expect(map['Checkout · p90 time to ready']!.delta).toBe('—');
    expect(map['App start (cold) · median TTID']).toMatchObject({
      before: '1.40 s',
      after: '1.90 s',
      delta: '+0.50 s',
    });
    expect(map['Late frames']).toMatchObject({ before: '3.0%', after: '5.0%', delta: '+2.0 pp' });
    expect(map['Crashes']).toMatchObject({ before: '0', after: '0', delta: '0' });
  });
});

describe('One effective after session drives the header and Export (review finding 1)', () => {
  const route = (
    overrides: Partial<{
      menu: 'compare' | 'sessions';
      before: string | null;
      after: string | null;
      session: string | null;
    }>,
  ) => ({
    menu: 'compare' as 'compare' | 'sessions',
    before: BEFORE_ID as string | null,
    after: AFTER_ID as string | null,
    session: PHONE_ID as string | null,
    ...overrides,
  });

  it('describes the resolved after session on Compare even when the link selects another one', () => {
    expect(resolveHeaderSession(route({}), items, byId(PHONE_ID))?.id).toBe(AFTER_ID);
    expect(resolveHeaderSession(route({ after: null, session: CUT_ID }), items, byId(CUT_ID))?.id).toBe(
      CUT_ID,
    );
    expect(resolveHeaderSession(route({ menu: 'sessions' }), items, byId(PHONE_ID))?.id).toBe(PHONE_ID);
    expect(resolveHeaderSession(route({}), null, null)).toBeNull();
  });

  it('normalizes a conflicting compare link to its known after session', () => {
    expect(reconcileCompareSession(route({}), items)).toBe(AFTER_ID);
    expect(reconcileCompareSession(route({ session: AFTER_ID }), items)).toBeNull();
    expect(reconcileCompareSession(route({ after: 'ses_gone' }), items)).toBeNull();
    expect(reconcileCompareSession(route({ menu: 'sessions' }), items)).toBeNull();
    expect(reconcileCompareSession(route({}), null)).toBeNull();
  });

  it('turns a header pick on Compare into the after session and drops a stale after elsewhere', () => {
    expect(routeForSelectedSession(route({}), PHONE_ID)).toMatchObject({
      session: PHONE_ID,
      after: PHONE_ID,
      before: BEFORE_ID,
    });
    expect(routeForSelectedSession(route({}), BEFORE_ID)).toMatchObject({
      session: BEFORE_ID,
      after: BEFORE_ID,
      before: null,
    });
    expect(routeForSelectedSession(route({ menu: 'sessions' }), CUT_ID)).toMatchObject({
      session: CUT_ID,
      after: null,
      before: BEFORE_ID,
    });
  });
});
