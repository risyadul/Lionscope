import { describe, expect, it } from 'vitest';
import { analyzeRecordedSession, formatMsPlain } from '@lionscope/protocol/reports';
import {
  STATUS_SORT_RANK,
  buildDetailVisitOptions,
  buildScreenClaimPanels,
  buildScreenWaterfall,
  buildScreensSummary,
  buildScreensTableRows,
  buildSelectedScreenTiles,
  describeMissingTimeToReady,
  describeSingleVisit,
  resolveSelectedScreen,
  sampleVisitIndicesKeepingExtremes,
} from '../src/reports/lib/screensModel.ts';
import { buildDetailTiles, buildVisitDetailModel } from '../src/reports/lib/visitDetailModel.ts';
import {
  CATALOG_KEY,
  HELP_KEY,
  NETWORK_THREAD,
  ORDERS_KEY,
  ORDERS_MEDIAN_VISIT,
  ORDERS_SLOWEST_VISIT,
  PROFILE_KEY,
  buildScreensSession,
} from './reportsScreensFixtures.ts';

const session = buildScreensSession();
const analysis = analyzeRecordedSession(session);
const screenOf = (key: string) => analysis.screens.find((screen) => screen.screenKey === key)!;

describe('Reports Screens table mapping', () => {
  it('keeps R2 order and copies R2 numbers, statuses and biggest time cost verbatim', () => {
    const rows = buildScreensTableRows(analysis);
    expect(rows.map((row) => row.screenKey)).toEqual(analysis.screens.map((screen) => screen.screenKey));
    for (const row of rows) {
      const screen = screenOf(row.screenKey);
      expect(row.medianText).toBe(formatMsPlain(screen.medianTimeToReadyMs));
      expect(row.slowestText).toBe(formatMsPlain(screen.slowestTimeToReadyMs));
      expect(row.visitCount).toBe(screen.visitCount);
      expect(row.status).toBe(screen.status);
      expect(row.statusLabel).toBe(screen.statusLabel);
      expect(row.statusRank).toBe(STATUS_SORT_RANK[screen.status]);
    }
    const orders = rows.find((row) => row.screenKey === ORDERS_KEY)!;
    const cost = screenOf(ORDERS_KEY).biggestTimeCost!;
    expect(orders.biggestText).toBe(`${cost.label}, ${formatMsPlain(cost.meanWaitingMs)} per visit`);
    expect(orders.biggestMs).toBe(cost.meanWaitingMs);
  });

  it('builds one sparkline bar per visit coloured by the R2 visit status', () => {
    const orders = buildScreensTableRows(analysis).find((row) => row.screenKey === ORDERS_KEY)!;
    const points = analysis.visitTimeline.filter((point) => point.screenKey === ORDERS_KEY);
    expect(orders.sparkline).toHaveLength(points.length);
    expect(orders.sparkline.map((bar) => bar.value)).toEqual(points.map((point) => point.timeToReadyMs));
    expect(orders.sparkline.every((bar) => bar.tone === 'slow')).toBe(true);
    expect(orders.sparklineAriaLabel).toBe(
      `Time to ready for each of 3 visits: ${points.map((p) => formatMsPlain(p.timeToReadyMs)).join(', ')}`,
    );
  });

  it('keeps the 25th visit outlier in a sampled sparkline and discloses the sampling', () => {
    const base = session.visits.find((v) => v.screenKey === PROFILE_KEY)!;
    const visits = Array.from({ length: 25 }, (_, i) => ({
      ...base,
      visitId: 100 + i,
      enterMs: 10_000 + i * 1_000,
      exitMs: 10_500 + i * 1_000,
      timeToReadyMs: i === 24 ? 5_000 : 100,
    }));
    const many = analyzeRecordedSession({ ...session, visits, details: [] });
    const row = buildScreensTableRows(many)[0]!;
    expect(row.status).toBe('sometimes_slow');
    expect(row.statusLabel).toBe('Sometimes slow');
    expect(row.slowestText).toBe('5.00 s');
    expect(row.sparkline).toHaveLength(24);
    expect(row.sparkline.at(-1)).toMatchObject({ value: 5_000, tone: 'slow' });
    expect(row.sparkline.at(-1)!.label).toBe('Visit 25: 5.00 s (Slow)');
    expect(row.sparklineNote).toBe('24 of 25 visits · slowest and fastest kept');
    expect(row.sparklineAriaLabel).toBe(
      'Time to ready for 25 visits; 24 shown, including the slowest 5.00 s and the fastest 0.10 s',
    );
    expect(buildScreensSummary(many)).toContain('1 sometimes slow');
  });

  it('does not claim kept extremes when none of 25 sampled visits has a time to ready', () => {
    const base = session.visits.find((v) => v.screenKey === HELP_KEY)!;
    const visits = Array.from({ length: 25 }, (_, i) => ({
      ...base,
      visitId: 200 + i,
      enterMs: 10_000 + i * 1_000,
      exitMs: 10_500 + i * 1_000,
      timeToReadyMs: null,
    }));
    const missing = analyzeRecordedSession({ ...session, visits, details: [] });
    const row = buildScreensTableRows(missing)[0]!;
    expect(row.sparkline).toHaveLength(24);
    expect(row.sparkline.every((bar) => bar.value === 0)).toBe(true);
    expect(row.sparklineNote).toBe('24 of 25 visits · no time to ready');
    expect(row.sparklineNote).not.toContain('slowest');
    expect(row.sparklineAriaLabel).toBe('No time to ready recorded for any of 25 visits');
    expect(row.sparklineAriaLabel).not.toContain('Not available yet');
  });

  it('labels an unsampled screen without ready times as missing them', () => {
    const help = buildScreensTableRows(analysis).find((row) => row.screenKey === HELP_KEY)!;
    expect(help.sparklineNote).toBe('No time to ready');
    expect(help.sparklineAriaLabel).toBe('No time to ready recorded for any of 2 visits');
  });

  it('samples evenly while always keeping the slowest and fastest visit', () => {
    const points = Array.from({ length: 50 }, (_, i) => ({ timeToReadyMs: 500 + i }));
    points[17] = { timeToReadyMs: 9_000 };
    points[33] = { timeToReadyMs: 10 };
    const picked = sampleVisitIndicesKeepingExtremes(points, 24);
    expect(picked).toHaveLength(24);
    expect(picked).toContain(17);
    expect(picked).toContain(33);
    expect([...picked].sort((a, b) => a - b)).toEqual(picked);
    expect(sampleVisitIndicesKeepingExtremes(points.slice(0, 3), 24)).toEqual([0, 1, 2]);
  });

  it('leaves medians undefined for screens without a time to ready so sorting puts them last', () => {
    const help = buildScreensTableRows(analysis).find((row) => row.screenKey === HELP_KEY)!;
    expect(help.medianMs).toBeUndefined();
    expect(help.medianText).toBe('Not available yet');
    expect(help.biggestText).toBe('Not available yet');
    expect(help.statusRank).toBe(0);
    expect(help.sparkline.every((bar) => bar.value === 0)).toBe(true);
  });

  it('summarises verdicts for screens with a ready time and counts the rest separately', () => {
    expect(buildScreensSummary(analysis)).toBe(
      '4 screens and actions · 1 slow, 1 a bit slow, 1 OK · 1 without a time to ready · median of visits with a time to ready',
    );
  });

  it('gives no reassuring verdict when no screen has a time to ready', () => {
    const helpOnly = analyzeRecordedSession({
      ...session,
      visits: session.visits.filter((v) => v.screenKey === HELP_KEY),
      details: [],
    });
    expect(buildScreensSummary(helpOnly)).toBe(
      '1 screen or action · no time to ready recorded yet, so no status',
    );
  });
});

describe('Reports Screens URL selection', () => {
  it('selects the ?screen= row, falls back to the slowest screen, and flags unknown keys', () => {
    expect(resolveSelectedScreen(analysis, CATALOG_KEY)).toEqual({
      screen: screenOf(CATALOG_KEY),
      missingKey: null,
    });
    expect(resolveSelectedScreen(analysis, null)).toEqual({ screen: analysis.screens[0], missingKey: null });
    expect(resolveSelectedScreen(analysis, 'activity:gone:Gone')).toEqual({
      screen: analysis.screens[0],
      missingKey: 'activity:gone:Gone',
    });
  });

  it('returns no screen for an analysis without screens', () => {
    expect(resolveSelectedScreen({ ...analysis, screens: [] }, ORDERS_KEY)).toEqual({
      screen: null,
      missingKey: ORDERS_KEY,
    });
  });
});

describe('Reports selected-screen tiles, waterfall and panels', () => {
  it('builds median, slowest, fastest and biggest step tiles from R2', () => {
    const orders = screenOf(ORDERS_KEY);
    const tiles = buildSelectedScreenTiles(orders);
    expect(tiles.map((tile) => [tile.id, tile.value, tile.unit])).toEqual([
      ['median', (orders.medianTimeToReadyMs! / 1000).toFixed(2), 's'],
      ['slowest', (orders.slowestTimeToReadyMs! / 1000).toFixed(2), 's'],
      ['fastest', (orders.fastestTimeToReadyMs! / 1000).toFixed(2), 's'],
      ['biggest', (orders.biggestTimeCost!.meanWaitingMs / 1000).toFixed(2), 's'],
    ]);
    expect(tiles[0]!.tone).toBe('slow');
    expect(tiles[0]!.subtitle).toBe('of 3 visits');
    expect(tiles[3]!.subtitle).toBe(`${orders.biggestTimeCost!.label} · average per visit`);
  });

  it('shows Not available yet tiles and an explanation for a screen without time to ready', () => {
    const help = screenOf(HELP_KEY);
    const tiles = buildSelectedScreenTiles(help);
    expect(tiles.every((tile) => tile.value === null)).toBe(true);
    expect(tiles[0]!.subtitle).toBe('of 0 visits with a ready time (2 total)');
    expect(describeMissingTimeToReady(help)).toMatch(/^Not available yet: none of the 2 visits recorded/);
    expect(buildScreenWaterfall(help)).toBeNull();
    expect(buildDetailVisitOptions(analysis, help)).toEqual([]);
  });

  it('explains a single-visit screen', () => {
    expect(describeSingleVisit(screenOf(PROFILE_KEY))).toMatch(/Only one visit/);
    expect(describeSingleVisit(screenOf(ORDERS_KEY))).toBeNull();
    expect(buildSelectedScreenTiles(screenOf(PROFILE_KEY))[0]!.subtitle).toBe('of 1 visit');
  });

  it('lays waiting categories back to back, hatches parallel work and sums the shown values', () => {
    const orders = screenOf(ORDERS_KEY);
    const model = buildScreenWaterfall(orders)!;
    const waiting = model.segments.filter((segment) => !segment.parallel);
    const parallel = model.segments.filter((segment) => segment.parallel);
    expect(waiting.map((segment) => segment.id)).toEqual(['wait:api', 'wait:inflate']);
    expect(waiting[0]).toMatchObject({ startMs: 0, hot: true });
    expect(waiting[1]!.startMs).toBeCloseTo(waiting[0]!.durationMs);
    expect(parallel).toEqual([
      expect.objectContaining({ id: 'parallel:db', startMs: 0, durationMs: 480, parallel: true }),
    ]);
    const api = orders.breakdown.find((item) => item.category === 'api')!;
    const inflate = orders.breakdown.find((item) => item.category === 'inflate')!;
    expect(api.meanWaitingMs).toBeCloseTo(1_353.33, 1);
    expect(model.summary).toBe(`Waiting path: 1.35 + 0.40 = 1.75 s`);
    expect(inflate.meanWaitingMs).toBeCloseTo(400);
    expect(model.summaryNote).toBe('· 0.48 s off the waiting path, not added');
    expect(model.title).toBe('Where the time went · average of 3 visits');
    expect(model.totalMs).toBeCloseTo(api.meanWaitingMs + inflate.meanWaitingMs);
  });

  it('uses one rounding rule for the Catalog row and its path sum', () => {
    const catalog = screenOf(CATALOG_KEY);
    const model = buildScreenWaterfall(catalog)!;
    expect(catalog.breakdown[0]!.meanWaitingMs).toBe(565);
    expect(model.segments).toHaveLength(1);
    expect(model.summary).toBe('Waiting path: 0.57 s');
    expect(model.totalMs).toBe(565);
    expect(buildScreensTableRows(analysis).find((row) => row.screenKey === CATALOG_KEY)!.biggestText).toBe(
      'Database queries, 0.57 s per visit',
    );
  });

  it('marks estimated waiting steps and splits R2 claims into MEASURED and SUSPECTED panels', () => {
    const catalog = screenOf(CATALOG_KEY);
    expect(buildScreenWaterfall(catalog)!.segments[0]).toMatchObject({ note: 'estimated, not proven' });
    const panels = buildScreenClaimPanels(catalog);
    expect(panels.measured).toEqual([]);
    expect(panels.suspected.map((claim) => claim.id)).toEqual(
      catalog.claims.filter((claim) => claim.evidence === 'SUSPECTED').map((claim) => claim.id),
    );
    expect(panels.suspected.every((claim) => claim.confirmNote !== null)).toBe(true);
    expect(panels.advice).toEqual(catalog.advice);

    const orders = buildScreenClaimPanels(screenOf(ORDERS_KEY));
    expect(orders.measured.map((claim) => claim.id)).toEqual(['breakdown:api', 'breakdown:inflate']);
  });

  it('lists the typical visit before the slowest one with R2 time to ready', () => {
    expect(buildDetailVisitOptions(analysis, screenOf(ORDERS_KEY))).toEqual([
      { slot: 'median', visitId: ORDERS_MEDIAN_VISIT, label: 'Typical visit (visit 2 of 3, 2.26 s)' },
      { slot: 'slowest', visitId: ORDERS_SLOWEST_VISIT, label: 'Slowest visit (visit 3 of 3, 2.61 s)' },
    ]);
  });
});

describe('Reports Show details visit model', () => {
  const detail = session.details[0]!;
  const ordersVisit = session.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!;

  it('builds TTID, TTFD, blocked and late frame tiles from the visit record', () => {
    expect(buildDetailTiles(ordersVisit)).toEqual([
      expect.objectContaining({ id: 'ttid', value: null }),
      expect.objectContaining({
        id: 'ttfd',
        value: '2.26',
        unit: 's',
        subtitle: 'full content shown · reported fully drawn',
      }),
      expect.objectContaining({
        id: 'blocked',
        value: '0.32',
        unit: 's',
        subtitle: '1 stall · screen not responding',
      }),
      expect.objectContaining({ id: 'frames', value: '11', subtitle: 'of 96 frames · 1 frozen' }),
    ]);
  });

  it('does not call a visit without stalls unresponsive', () => {
    const calm = buildDetailTiles({ ...ordersVisit, stalls: { count: 0, blockedMs: 0 } });
    expect(calm.find((tile) => tile.id === 'blocked')?.subtitle).toBe('0 stalls');
  });

  it('never calls an estimated time to ready TTFD and shows the estimate separately', () => {
    const estimated = buildDetailTiles({ ...ordersVisit, timeToReadyConfidence: 'approximate' });
    expect(estimated.map((tile) => tile.id)).toEqual(['ttid', 'ttfd', 'estimate', 'blocked', 'frames']);
    expect(estimated[1]).toMatchObject({
      title: 'TTFD',
      value: null,
      subtitle: 'no fully drawn signal was reported for this visit',
    });
    expect(estimated[2]).toMatchObject({
      title: 'Estimated time to ready',
      value: '2.26',
      unit: 's',
      subtitle: 'from visit activity, not a fully drawn signal',
    });

    const missing = buildDetailTiles({
      ...ordersVisit,
      timeToReadyMs: null,
      timeToReadyConfidence: undefined,
    });
    expect(missing.map((tile) => tile.id)).toEqual(['ttid', 'ttfd', 'blocked', 'frames']);
    expect(missing[1]!.value).toBeNull();
    expect(missing[0]).toMatchObject({
      value: null,
      subtitle: 'first frame shown · recorded for app start only',
    });
  });

  it('labels spans with R2 evidence, orders them by start and picks the hot span by waiting time', () => {
    const model = buildVisitDetailModel(ordersVisit, detail);
    expect(model.rows.map((row) => row.spanId)).toEqual([1, 2, 3, 4, 5]);
    const byId = new Map(model.rows.map((row) => [row.spanId, row]));
    expect(byId.get(3)).toMatchObject({
      evidence: 'MEASURED',
      evidenceText: 'Measured · waiting path',
      threadLabel: `thread ${NETWORK_THREAD}`,
      library: 'okhttp3',
      waitingMs: 1_300,
      durationMs: 1_300,
      hot: true,
    });
    expect(byId.get(4)).toMatchObject({
      evidence: 'SUSPECTED',
      path: 'off_path',
      waitingMs: 0,
      evidenceText: 'Off the waiting path',
    });
    expect(model.hotSpanId).toBe(3);
    expect(model.threads).toEqual(['main', NETWORK_THREAD]);
    expect(model.spanCountByThread.get('main')).toBe(4);
    expect(model.toneOfSpan(detail.spans[2]!)).toBe('hot');
    expect(model.toneOfSpan(detail.spans[0]!)).toBe('main');
    expect(model.toneOfSpan(detail.spans[3]!)).toBe('other');
    expect(model.notes).toEqual([
      '1 async main-thread span does not block the thread, so the main-thread graph leaves it out. The span table still lists it.',
    ]);
  });

  it('ranks the hot span by its waiting portion, not its whole own time', () => {
    const straddling = {
      ...detail,
      spans: [
        { ...detail.spans[0]!, id: 1, startOffsetMs: 0, durationMs: 4_000, selfMs: 4_000 },
        { ...detail.spans[0]!, id: 2, startOffsetMs: 100, durationMs: 900, selfMs: 900 },
      ],
    };
    const model = buildVisitDetailModel({ ...ordersVisit, timeToReadyMs: 1_000 }, straddling);
    const byId = new Map(model.rows.map((row) => [row.spanId, row]));
    expect(byId.get(1)).toMatchObject({ evidence: 'MEASURED', waitingMs: 1_000, durationMs: 4_000 });
    expect(byId.get(2)).toMatchObject({ evidence: 'MEASURED', waitingMs: 900 });
    expect(model.hotSpanId).toBe(1);

    const withLateWork = {
      ...straddling,
      spans: [
        { ...straddling.spans[0]!, startOffsetMs: 600, durationMs: 4_000, selfMs: 4_000 },
        straddling.spans[1]!,
      ],
    };
    expect(buildVisitDetailModel({ ...ordersVisit, timeToReadyMs: 1_000 }, withLateWork).hotSpanId).toBe(2);
  });

  it('claims nothing MEASURED for a 0 ms cutoff, an approximate visit or a visit without a ready time', () => {
    const zero = buildVisitDetailModel({ ...ordersVisit, timeToReadyMs: 0 }, detail);
    expect(zero.rows.find((row) => row.spanId === 1)).toMatchObject({
      evidence: 'SUSPECTED',
      waitingMs: 0,
      evidenceText: 'Off the waiting path',
    });
    expect(zero.hotSpanId).toBeNull();

    const approximate = buildVisitDetailModel(
      { ...ordersVisit, timeToReadyConfidence: 'approximate' },
      detail,
    );
    expect(approximate.rows.every((row) => row.evidence === 'SUSPECTED')).toBe(true);
    expect(approximate.rows.find((row) => row.spanId === 3)!.evidenceText).toBe(
      'Suspected · waiting path, not proven',
    );
    expect(approximate.hotSpanId).toBeNull();

    const noReady = buildVisitDetailModel(
      { ...ordersVisit, timeToReadyMs: null, timeToReadyConfidence: undefined },
      detail,
    );
    expect(noReady.rows.find((row) => row.spanId === 1)!.evidenceText).toBe(
      'Unknown · no ready time to compare',
    );
  });

  it('notes truncated spans and hidden database labels', () => {
    const model = buildVisitDetailModel(ordersVisit, {
      ...detail,
      spansTruncated: true,
      spans: detail.spans.map((span) => (span.kind === 'db' ? { ...span, labelHidden: true } : span)),
    });
    expect(model.notes[0]).toBe('5 spans retained. This graph is partial.');
    expect(model.notes[1]).toMatch(/Database query names are hidden/);
  });
});
