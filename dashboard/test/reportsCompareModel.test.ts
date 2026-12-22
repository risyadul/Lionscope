import {
  COMPARISON_MIN_FRAMES_PER_SIDE,
  COMPARISON_MIN_VISITS_PER_SIDE,
  compareRecordedSessions,
  formatMsPlain,
  formatSignedDeltaPlain,
} from '@lionscope/protocol/reports';
import { describe, expect, it } from 'vitest';
import { formatDelta } from '../src/reports/lib/formatDelta.ts';
import {
  buildAppStartSummary,
  buildCauseGroups,
  buildCompareRows,
  buildLateFramesSummary,
  buildMissingRecovery,
  buildSameSetupSummary,
  buildTechnicalRows,
  compareBarScaleMs,
  defaultAfterFor,
  defaultBeforeFor,
  describeCompareOption,
  findNearestMissingVisits,
  isImportedCopy,
  metricDirectionToVerdict,
  reconcileCompareSession,
  resolveComparePair,
  resolveHeaderSession,
  resolveMissingPairSelection,
  routeForSelectedSession,
  sideName,
} from '../src/reports/lib/compareModel.ts';
import {
  AFTER_ID,
  BEFORE_ID,
  CUT_ID,
  EARLY_ID,
  IMPORTED_BEFORE_ID,
  PHONE_ID,
  buildAfterSession,
  buildAllSessions,
  buildBeforeSession,
  buildComparableTrio,
  buildImportedBeforeSession,
  buildNoChangePair,
  buildNotAvailablePair,
  buildNotEnoughDataPair,
  buildOffsettingCausePair,
  buildPhoneSession,
  buildSdkVsAdbStartPair,
} from './reportsCompareFixtures.ts';
import { toListItem } from './reportsSessionsHelpers.ts';

const baseRecordings = buildAllSessions();
const items = baseRecordings.map((s) => toListItem(s));
const byId = (id: string, list = items) => list.find((item) => item.id === id)!;

it('keeps the sign before estimated magnitudes without changing rounding or zero', () => {
  expect(formatDelta(-110, { estimated: true })).toBe('−~0.11 s');
  expect(formatDelta(-48, { estimated: true })).toBe('−~48 ms');
  expect(formatDelta(48, { estimated: true })).toBe('+~48 ms');
  expect(formatDelta(-48)).toBe('−48 ms');
  expect(formatDelta(0, { estimated: true })).toBe('~0 s');
});

const comparable = compareRecordedSessions(buildBeforeSession(), buildAfterSession());
const notComparable = compareRecordedSessions(buildAfterSession(), buildPhoneSession());

describe('Imported copy exclusion and before/after pair resolution', () => {
  it('detects imported copies from list-item flags or header timestamps', () => {
    expect(isImportedCopy(byId(BEFORE_ID))).toBe(false);
    expect(isImportedCopy(toListItem(buildBeforeSession(), { imported: true }))).toBe(true);
    expect(isImportedCopy(toListItem(buildBeforeSession(), { importedAt: 1_765_500_000_000 }))).toBe(true);
    expect(isImportedCopy(toListItem(buildImportedBeforeSession()))).toBe(true);
  });

  it('needs two sessions when no missing id is linked', () => {
    expect(resolveComparePair({ before: null, after: null, session: null }, null)).toEqual({
      status: 'loading',
    });
    expect(resolveComparePair({ before: null, after: null, session: null }, [byId(AFTER_ID)])).toEqual({
      status: 'too_few',
      sessionCount: 1,
    });
    expect(resolveComparePair({ before: null, after: null, session: null }, [])).toEqual({
      status: 'too_few',
      sessionCount: 0,
    });
  });

  it('defaults to the selected session as after and its latest non-imported comparable session as before', () => {
    const pair = resolveComparePair({ before: null, after: null, session: AFTER_ID }, items);
    expect(pair).toMatchObject({ status: 'ready', defaulted: true });
    if (pair.status !== 'ready') throw new Error('expected ready');
    expect([pair.before.id, pair.after.id]).toEqual([BEFORE_ID, AFTER_ID]);
  });

  it('never picks an imported copy as default before, even when newer than the real baseline', () => {
    const after = buildAfterSession();
    const before = buildBeforeSession();
    const newerImported = buildImportedBeforeSession(after.header.startedAt + 10_000, {
      startedAt: after.header.startedAt - 60_000,
    });
    const listWithImported = [after, newerImported, before].map((s) =>
      toListItem(s, s.header.importedAt ? { imported: true, importedAt: s.header.importedAt } : {}),
    );
    expect(defaultBeforeFor(listWithImported[0]!, listWithImported)?.id).toBe(BEFORE_ID);

    const onlyImportedPair = [after, newerImported].map((s) =>
      toListItem(s, s.header.importedAt ? { imported: true, importedAt: s.header.importedAt } : {}),
    );
    expect(defaultBeforeFor(onlyImportedPair[0]!, onlyImportedPair)).toBeNull();
    expect(resolveComparePair({ before: null, after: null, session: AFTER_ID }, onlyImportedPair)).toEqual({
      status: 'pick_before',
      after: onlyImportedPair[0]!,
    });

    // Explicitly picking an imported copy via ?before= still works.
    const explicitImported = resolveComparePair(
      { before: IMPORTED_BEFORE_ID, after: AFTER_ID, session: null },
      onlyImportedPair,
    );
    expect(explicitImported).toMatchObject({ status: 'ready', defaulted: false });
  });

  it('returns pick_before when no earlier comparable non-imported session exists', () => {
    expect(resolveComparePair({ before: null, after: null, session: PHONE_ID }, items)).toEqual({
      status: 'pick_before',
      after: byId(PHONE_ID),
    });
  });

  it('reports missing sessions in links, same-session picks, and recovery pairs', () => {
    const missingBefore = resolveComparePair({ before: 'ses_gone', after: AFTER_ID, session: null }, items);
    expect(missingBefore).toEqual({
      status: 'missing',
      beforeId: null,
      afterId: AFTER_ID,
      missingBefore: 'ses_gone',
      missingAfter: null,
    });
    if (missingBefore.status !== 'missing') throw new Error('expected missing');
    expect(buildMissingRecovery(missingBefore, items)).toEqual({
      label: 'Compare with Lantern route check · 2.3.0',
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });

    const missingAfter = resolveComparePair(
      { before: BEFORE_ID, after: 'ses_gone', session: 'ses_gone' },
      items,
    );
    expect(missingAfter).toEqual({
      status: 'missing',
      beforeId: BEFORE_ID,
      afterId: null,
      missingBefore: null,
      missingAfter: 'ses_gone',
    });
    if (missingAfter.status !== 'missing') throw new Error('expected missing');
    expect(buildMissingRecovery(missingAfter, items)).toEqual({
      label: 'Compare with Lantern route check again · 2.4.0',
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });

    expect(resolveComparePair({ before: null, after: null, session: 'ses_gone' }, items)).toEqual({
      status: 'missing',
      beforeId: null,
      afterId: null,
      missingBefore: null,
      missingAfter: 'ses_gone',
    });

    expect(resolveComparePair({ before: AFTER_ID, after: AFTER_ID, session: null }, items)).toMatchObject({
      status: 'same',
      beforeId: AFTER_ID,
    });
  });

  it('clears deleted ids and only picks a newest comparable non-imported After on a missing-After link', () => {
    const missingBefore = resolveComparePair(
      { before: 'ses_gone', after: AFTER_ID, session: AFTER_ID },
      items,
    );
    if (missingBefore.status !== 'missing') throw new Error('expected missing');
    expect(resolveMissingPairSelection('after', CUT_ID, missingBefore, items)).toEqual({
      beforeId: null,
      afterId: CUT_ID,
    });
    expect(resolveMissingPairSelection('before', BEFORE_ID, missingBefore, items)).toEqual({
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });

    const missingAfterWithUnfairRouteSession = resolveComparePair(
      { before: BEFORE_ID, after: 'ses_gone', session: PHONE_ID },
      items,
    );
    if (missingAfterWithUnfairRouteSession.status !== 'missing') throw new Error('expected missing');
    expect(resolveMissingPairSelection('before', CUT_ID, missingAfterWithUnfairRouteSession, items)).toEqual({
      beforeId: CUT_ID,
      afterId: AFTER_ID,
    });
    // AFTER_ID is already the newest comparable non-imported session, so picking it as Before enters pick_after.
    expect(
      resolveMissingPairSelection('before', AFTER_ID, missingAfterWithUnfairRouteSession, items),
    ).toEqual({
      beforeId: AFTER_ID,
      afterId: null,
    });
    expect(
      resolveMissingPairSelection('before', PHONE_ID, missingAfterWithUnfairRouteSession, items),
    ).toEqual({
      beforeId: PHONE_ID,
      afterId: null,
    });
    expect(resolveMissingPairSelection('after', CUT_ID, missingAfterWithUnfairRouteSession, items)).toEqual({
      beforeId: BEFORE_ID,
      afterId: CUT_ID,
    });

    const missingAfterAndSession = resolveComparePair(
      { before: BEFORE_ID, after: 'ses_gone', session: 'ses_gone' },
      items,
    );
    if (missingAfterAndSession.status !== 'missing') throw new Error('expected missing');
    expect(resolveMissingPairSelection('before', CUT_ID, missingAfterAndSession, items)).toEqual({
      beforeId: CUT_ID,
      afterId: AFTER_ID,
    });
    expect(resolveMissingPairSelection('before', AFTER_ID, missingAfterAndSession, items)).toEqual({
      beforeId: AFTER_ID,
      afterId: null,
    });

    // Imported copies are never auto-picked as fallback After either.
    const importedNewer = toListItem(
      buildImportedBeforeSession(buildAfterSession().header.startedAt + 50_000, {
        startedAt: buildAfterSession().header.startedAt + 10_000,
        endedAt: buildAfterSession().header.startedAt + 610_000,
      }),
      { imported: true, importedAt: buildAfterSession().header.startedAt + 50_000 },
    );
    expect(
      resolveMissingPairSelection('before', BEFORE_ID, missingAfterAndSession, [
        importedNewer,
        byId(BEFORE_ID),
      ]),
    ).toEqual({
      beforeId: BEFORE_ID,
      afterId: null,
    });
    expect(
      resolveMissingPairSelection('before', BEFORE_ID, missingAfterAndSession, [
        importedNewer,
        byId(AFTER_ID),
        byId(BEFORE_ID),
      ]),
    ).toEqual({
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });

    // Bare ?before=AFTER_ID&session=AFTER_ID (or session=null) resolves to pick_after rather than falling back to older/unfair.
    expect(resolveComparePair({ before: AFTER_ID, after: null, session: AFTER_ID }, items)).toEqual({
      status: 'pick_after',
      before: byId(AFTER_ID),
    });
    expect(resolveComparePair({ before: AFTER_ID, after: null, session: null }, items)).toEqual({
      status: 'pick_after',
      before: byId(AFTER_ID),
    });

    // buildMissingRecovery does not propose an older BEFORE_ID as After when the newest AFTER_ID is picked before.
    const missingNewestAfter = resolveComparePair(
      { before: AFTER_ID, after: 'ses_gone', session: 'ses_gone' },
      items,
    );
    if (missingNewestAfter.status !== 'missing') throw new Error('expected missing');
    expect(buildMissingRecovery(missingNewestAfter, items)).toEqual({
      label: 'Open latest comparable pair',
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });

    const missingBoth = resolveComparePair(
      { before: 'ses_gone_1', after: 'ses_gone_2', session: 'ses_gone_2' },
      items,
    );
    if (missingBoth.status !== 'missing') throw new Error('expected missing');
    expect(resolveMissingPairSelection('after', AFTER_ID, missingBoth, items)).toEqual({
      beforeId: null,
      afterId: AFTER_ID,
    });
    expect(resolveMissingPairSelection('before', BEFORE_ID, missingBoth, items)).toEqual({
      beforeId: BEFORE_ID,
      afterId: AFTER_ID,
    });
  });

  it('excludes recording and interrupted sessions from defaultAfterFor, missing-After recovery, and fallback pick', () => {
    const afterBase = buildAfterSession();
    const recordingNewer = toListItem({
      ...afterBase,
      header: {
        ...afterBase.header,
        id: 'ses_recording_newer',
        title: 'Still recording',
        startedAt: afterBase.header.startedAt + 20_000,
        endedAt: null,
        status: 'recording',
      },
    });
    const interruptedNewer = toListItem({
      ...afterBase,
      header: {
        ...afterBase.header,
        id: 'ses_interrupted_newer',
        title: 'Interrupted run',
        startedAt: afterBase.header.startedAt + 15_000,
        endedAt: afterBase.header.startedAt + 25_000,
        status: 'interrupted',
      },
    });

    const withIncompleteOnly = [recordingNewer, interruptedNewer, byId(BEFORE_ID), byId(CUT_ID)];
    expect(defaultAfterFor(byId(BEFORE_ID), withIncompleteOnly)).toBeNull();
    expect(resolveComparePair({ before: BEFORE_ID, after: null, session: null }, withIncompleteOnly)).toEqual(
      {
        status: 'pick_after',
        before: byId(BEFORE_ID),
      },
    );

    const withCompleteToo = [recordingNewer, interruptedNewer, ...items];
    expect(defaultAfterFor(byId(BEFORE_ID), withCompleteToo)?.id).toBe(AFTER_ID);

    const missingAfter = resolveComparePair(
      { before: BEFORE_ID, after: 'ses_gone', session: 'ses_gone' },
      withIncompleteOnly,
    );
    if (missingAfter.status !== 'missing') throw new Error('expected missing');
    expect(resolveMissingPairSelection('before', BEFORE_ID, missingAfter, withIncompleteOnly)).toEqual({
      beforeId: BEFORE_ID,
      afterId: null,
    });

    expect(
      buildMissingRecovery(missingAfter, [recordingNewer, interruptedNewer, byId(BEFORE_ID)]),
    ).toBeNull();
  });

  it('labels picker option comparability cleanly without repeating comparable', () => {
    expect(describeCompareOption(byId(PHONE_ID), byId(AFTER_ID))).toBe('Not comparable');
    expect(describeCompareOption(byId(BEFORE_ID), byId(AFTER_ID))).toBe('');
    expect(describeCompareOption(byId(AFTER_ID), byId(AFTER_ID))).toBe('');
    expect(describeCompareOption(byId(AFTER_ID), null)).toBe('');
  });

  it('formats side names using version when distinct and title when matching', () => {
    expect(sideName(byId(BEFORE_ID), byId(AFTER_ID))).toBe('2.3.0');
    expect(sideName(byId(AFTER_ID), byId(BEFORE_ID))).toBe('2.4.0');
    const trio = buildComparableTrio().map((s) => toListItem(s));
    expect(sideName(byId(BEFORE_ID, trio), byId(EARLY_ID, trio))).toBe('“Lantern route check”');
  });
});

describe('App start, late frames, rows, causes, and technical details', () => {
  it('computes app start summaries for decided, under-3-launch, and SDK vs adb cases', () => {
    expect(buildAppStartSummary(comparable)).toEqual({
      delta: '+0.50 s',
      label: 'App start',
      value: '1.90 s',
      hasValue: true,
      verdict: 'slower',
      verdictLabel: 'Slower',
      note: '1.40 s before (+0.50 s). From 3 and 3 cold starts.',
    });

    const [ncAfter, ncBefore] = buildNoChangePair();
    const oneLaunch = compareRecordedSessions(ncBefore, ncAfter);
    expect(buildAppStartSummary(oneLaunch)).toEqual({
      delta: null,
      label: 'App start',
      value: '4.76 s',
      hasValue: true,
      verdict: 'not_enough_data',
      verdictLabel: 'Not enough data',
      note: `4.78 s before. 1 cold start in each, needs ${COMPARISON_MIN_VISITS_PER_SIDE}.`,
    });

    const [adbAfter, sdkBefore] = buildSdkVsAdbStartPair();
    const mixedSources = compareRecordedSessions(sdkBefore, adbAfter);
    expect(buildAppStartSummary(mixedSources)).toEqual({
      delta: null,
      label: 'App start',
      value: '1.90 s',
      hasValue: true,
      verdict: 'not_comparable',
      verdictLabel: 'Not comparable',
      note: '1.40 s before. Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session.',
    });
  });

  it('enforces the 1,000-frame minimum and formats late frame summaries', () => {
    expect(buildLateFramesSummary(comparable)).toEqual({
      delta: '+2.0 pp',
      label: 'Late frames',
      value: '5.0%',
      hasValue: true,
      verdict: 'slower',
      verdictLabel: 'More',
      note: '3.0% before (+2.0 pp). From 1,200 and 1,200 frames.',
    });

    const [fewAfter, fewBefore] = buildNotEnoughDataPair();
    const shortFrames = compareRecordedSessions(fewBefore, fewAfter);
    expect(buildLateFramesSummary(shortFrames)).toEqual({
      delta: null,
      label: 'Late frames',
      value: '6.5%',
      hasValue: true,
      verdict: 'not_enough_data',
      verdictLabel: 'Not enough data',
      note: `3.5% before. Only 400 frames on one side, needs ${COMPARISON_MIN_FRAMES_PER_SIDE.toLocaleString('en')}.`,
    });

    const [ncAfter, ncBefore] = buildNoChangePair();
    const steady = compareRecordedSessions(ncBefore, ncAfter);
    expect(buildLateFramesSummary(steady)).toEqual({
      delta: '0.0 pp',
      label: 'Late frames',
      value: '3.5%',
      hasValue: true,
      verdict: 'no_real_change',
      verdictLabel: 'No real change',
      note: '3.5% before (0.0 pp). From 1,200 and 1,200 frames.',
    });
  });

  it('builds shared setup summary without repeating unavailable labels carelessly', () => {
    expect(buildSameSetupSummary(comparable)).toBe('Pixel 8 (emulator), API 35, Wi-Fi, debuggable build');
  });

  it('keeps R2 screen order and hides deltas whenever no verdict is allowed', () => {
    const rows = buildCompareRows(comparable, byId(BEFORE_ID), byId(AFTER_ID));
    expect(rows.map((r) => [r.label, r.verdictLabel])).toEqual(
      comparable.screens.map((s) => [s.label, s.verdictLabel]),
    );

    const search = rows.find((r) => r.label === 'Search')!;
    expect(search.beforeText).toBe('~0.91 s');
    expect(search.afterText).toBe('~1.31 s');
    expect(search.deltaText).toBe('+~0.40 s');
    expect(search.note).toBe('Its times are estimates');

    const home = rows.find((r) => r.label === 'Home')!;
    expect(home.deltaText).toBe('+40 ms');
    expect(home.note).toBe('Under 0.10 s is normal here');

    const settings = rows.find((r) => r.label === 'Settings')!;
    expect(settings.verdictLabel).toBe('Not enough data');
    expect(settings.deltaText).toBeNull();
    expect(settings.note).toBe('2 and 2 visits, needs 3 each');

    const profile = rows.find((r) => r.label === 'Profile')!;
    expect(profile.beforeOpened).toBe(false);
    expect(profile.beforeText).toBeNull();
    expect(profile.note).toBe('Not opened in 2.3.0');

    const help = rows.find((r) => r.label === 'Help')!;
    expect(help.afterOpened).toBe(false);
    expect(help.afterText).toBeNull();
    expect(help.note).toBe('Not opened in 2.4.0');

    expect(compareBarScaleMs(rows)).toBe(2_425 * 1.04);

    // No-ready-time pair never contains "slower" or "faster".
    const [nrAfter, nrBefore] = buildNotAvailablePair();
    const nrCmp = compareRecordedSessions(nrBefore, nrAfter);
    const nrRows = buildCompareRows(nrCmp, toListItem(nrBefore), toListItem(nrAfter));
    expect(nrRows[0]!.deltaText).toBeNull();
    expect(nrRows[0]!.note).toBe('No time to ready recorded');
  });

  it('returns only same-direction causes and keeps opposite-direction steps in offsets', () => {
    const groups = buildCauseGroups(comparable);
    expect(groups.map((g) => [g.label, g.evidence, g.causes.map((c) => c.label)])).toEqual([
      ['Search', 'SUSPECTED', ['Database queries']],
      ['Checkout', 'MEASURED', ['API requests']],
    ]);

    const [offAfter, offBefore] = buildOffsettingCausePair();
    const offsetCmp = compareRecordedSessions(offBefore, offAfter);
    const offsetGroups = buildCauseGroups(offsetCmp);
    expect(offsetGroups).toHaveLength(1);
    expect(offsetGroups[0]!.causes.map((c) => [c.label, c.deltaWaitingMs])).toEqual([['API requests', 550]]);
    expect(offsetGroups[0]!.offsets.map((c) => [c.label, c.deltaWaitingMs])).toEqual([
      ['Layout inflation', -150],
    ]);
    expect(offsetGroups[0]!.averageDeltaMs).toBe(400);
    expect(offsetGroups[0]!.deltaMedianMs).toBe(400);
  });

  it('finds nearest missing-visit screen and clears technical deltas when undecided', () => {
    const [fewAfter, fewBefore] = buildNotEnoughDataPair();
    const fewCmp = compareRecordedSessions(fewBefore, fewAfter);
    expect(findNearestMissingVisits(fewCmp)).toEqual([
      {
        screenKey: fewCmp.screens.find((s) => s.label === 'Home')!.screenKey,
        label: 'Home',
        missingBefore: 0,
        missingAfter: 1,
        totalMissing: 1,
      },
      {
        screenKey: fewCmp.screens.find((s) => s.label === 'Checkout')!.screenKey,
        label: 'Checkout',
        missingBefore: 0,
        missingAfter: 2,
        totalMissing: 2,
      },
    ]);

    const techFew = buildTechnicalRows(fewCmp);
    const mapFew = Object.fromEntries(techFew.map((r) => [r.metric, r]));
    expect(mapFew['Checkout · typical (median)']!.delta).toBeNull();
    expect(mapFew['App start, cold (TTID)']!.delta).toBeNull();
    expect(mapFew['Late frames']!.delta).toBeNull();

    const techComparable = buildTechnicalRows(comparable);
    const mapComp = Object.fromEntries(techComparable.map((r) => [r.metric, r]));
    expect(mapComp['Checkout · typical (median)']!.delta).toBe('−0.70 s');
    expect(mapComp['Search · typical (median)']!.before).toBe('~0.91 s');
    expect(mapComp['Search · typical (median)']!.delta).toBe('+~0.40 s');
    expect(mapComp['Late frames']).toMatchObject({
      before: '36 of 1,200',
      after: '60 of 1,200',
      delta: '+2.0 pp',
    });
    expect(mapComp['Crashes']).toMatchObject({ before: '0', after: '0', delta: '0' });

    expect(notComparable.comparability.comparable).toBe(false);
    expect(buildCauseGroups(notComparable)).toEqual([]);
  });

  it('maps metric directions cleanly to verdict shapes', () => {
    expect(metricDirectionToVerdict('improved')).toBe('faster');
    expect(metricDirectionToVerdict('regressed')).toBe('slower');
    expect(metricDirectionToVerdict('unchanged')).toBe('no_real_change');
    expect(metricDirectionToVerdict('not_enough_data')).toBe('not_enough_data');
    expect(metricDirectionToVerdict('not_comparable')).toBe('not_comparable');
    expect(metricDirectionToVerdict('unavailable')).toBe('not_available');
  });
});

describe('One effective after session drives the header and Export (DESIGN.md)', () => {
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
    expect(formatMsPlain(null)).toBe('Not available yet');
    expect(formatSignedDeltaPlain(0)).toBe('0 s');
  });
});
