import { describe, expect, it } from 'vitest';
import { analyzeRecordedSession, formatMsPlain } from '@lionscope/protocol/reports';
import {
  buildScreenBreakdown,
  buildScreenClaimPanels,
  buildScreenParallelOnly,
  buildScreensTableRows,
  describeEstimatedTimeToReady,
  describeMissingTimeToReady,
  describeSingleVisit,
  filterScreensTableRows,
  resolveSelectedScreen,
  sampleVisitIndicesKeepingExtremes,
} from '../src/reports/lib/screensModel.ts';
import {
  CATALOG_KEY,
  EDGE_CART_KEY,
  EDGE_CHECKOUT_KEY,
  EDGE_INBOX_KEY,
  EDGE_PRODUCT_KEY,
  EDGE_SEARCH_KEY,
  EDGE_SETTINGS_KEY,
  HELP_KEY,
  ORDERS_KEY,
  PROFILE_KEY,
  buildScreensEdgeCasesSession,
  buildScreensSession,
} from './reportsScreensFixtures.ts';

const session = buildScreensSession();
const analysis = analyzeRecordedSession(session);
const screenOf = (key: string) => analysis.screens.find((screen) => screen.screenKey === key)!;

const edgeSession = buildScreensEdgeCasesSession();
const edgeAnalysis = analyzeRecordedSession(edgeSession);
const edgeScreenOf = (key: string) => edgeAnalysis.screens.find((screen) => screen.screenKey === key)!;

describe('Reports Screens table mapping and filtering', () => {
  it('keeps R2 order, formats values with ~ when estimated, and leaves untimed metrics null', () => {
    const rows = buildScreensTableRows(analysis);
    expect(rows.map((row) => row.screenKey)).toEqual(analysis.screens.map((screen) => screen.screenKey));

    const orders = rows.find((row) => row.screenKey === ORDERS_KEY)!;
    const ordersScreen = screenOf(ORDERS_KEY);
    expect(orders.isEstimated).toBe(false);
    expect(orders.medianText).toBe('2.26 s');
    expect(orders.slowestText).toBe('2.61 s');
    expect(orders.visitCount).toBe(3);
    expect(orders.status).toBe('slow');
    expect(orders.biggestCostLabel).toBe(ordersScreen.biggestTimeCost!.label);
    expect(orders.biggestCostAvgText).toBe(formatMsPlain(ordersScreen.biggestTimeCost!.meanWaitingMs));

    const catalog = rows.find((row) => row.screenKey === CATALOG_KEY)!;
    expect(catalog.isEstimated).toBe(true);
    expect(catalog.medianText).toBe('~1.27 s');
    expect(catalog.slowestText).toBe('~1.33 s');
    expect(catalog.biggestCostLabel).toBe('Database queries');
    expect(catalog.biggestCostAvgText).toBe('~0.57 s');

    const help = rows.find((row) => row.screenKey === HELP_KEY)!;
    expect(help.medianMs).toBeNull();
    expect(help.slowestMs).toBeNull();
    expect(help.medianText).toBeNull();
    expect(help.slowestText).toBeNull();
    expect(help.biggestCostLabel).toBeNull();
    expect(help.biggestCostAvgText).toBeNull();
    expect(help.visitsAriaLabel).toBe('No time to ready recorded for any of 2 visits');
    expect(help.visitsSampledNote).toBeNull();
  });

  it('keeps the 25th outlier when sampling visit strips to 12 points and stays honest for untimed visits', () => {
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
    expect(row.visits).toHaveLength(12);
    expect(row.visits.at(-1)).toMatchObject({ timeToReadyMs: 5_000, status: 'slow' });
    expect(row.visitsSampledNote).toBe('12 of 25');
    expect(row.visitsAriaLabel).toBe(
      'Visits in order (12 of 25 shown, including fastest 0.10 s and slowest 5.00 s)',
    );

    const untimedBase = session.visits.find((v) => v.screenKey === HELP_KEY)!;
    const untimedVisits = Array.from({ length: 25 }, (_, i) => ({
      ...untimedBase,
      visitId: 200 + i,
      enterMs: 10_000 + i * 1_000,
      exitMs: 10_500 + i * 1_000,
      timeToReadyMs: null,
    }));
    const missing = analyzeRecordedSession({ ...session, visits: untimedVisits, details: [] });
    const missingRow = buildScreensTableRows(missing)[0]!;
    expect(missingRow.visitsSampledNote).toBeNull();
    expect(missingRow.visitsAriaLabel).toBe('No time to ready recorded for any of 25 visits');
    expect(missingRow.visitsAriaLabel).not.toContain('fastest');
  });

  it('samples evenly while always keeping slowest and fastest indices', () => {
    const points = Array.from({ length: 50 }, (_, i) => ({ timeToReadyMs: 500 + i }));
    points[17] = { timeToReadyMs: 9_000 };
    points[33] = { timeToReadyMs: 10 };
    const picked = sampleVisitIndicesKeepingExtremes(points, 12);
    expect(picked).toHaveLength(12);
    expect(picked).toContain(17);
    expect(picked).toContain(33);
    expect([...picked].sort((a, b) => a - b)).toEqual(picked);
    expect(sampleVisitIndicesKeepingExtremes(points.slice(0, 3), 12)).toEqual([0, 1, 2]);
  });

  it('filters table rows case-insensitively across label and screenKey', () => {
    const rows = buildScreensTableRows(analysis);
    expect(filterScreensTableRows(rows, '  cat  ').map((r) => r.screenKey)).toEqual([CATALOG_KEY]);
    expect(filterScreensTableRows(rows, 'ProfileFragment').map((r) => r.screenKey)).toEqual([PROFILE_KEY]);
    expect(filterScreensTableRows(rows, '   ')).toHaveLength(rows.length);
    expect(filterScreensTableRows(rows, 'missing')).toEqual([]);
  });
});

describe('Reports Screens URL selection', () => {
  it('selects ?screen=, falls back to slowest screen, and flags unknown keys', () => {
    expect(resolveSelectedScreen(analysis, CATALOG_KEY)).toEqual({
      screen: screenOf(CATALOG_KEY),
      missingKey: null,
    });
    expect(resolveSelectedScreen(analysis, null)).toEqual({
      screen: analysis.screens[0],
      missingKey: null,
    });
    expect(resolveSelectedScreen(analysis, 'activity:gone:Gone')).toEqual({
      screen: analysis.screens[0],
      missingKey: 'activity:gone:Gone',
    });
    expect(resolveSelectedScreen({ ...analysis, screens: [] }, ORDERS_KEY)).toEqual({
      screen: null,
      missingKey: ORDERS_KEY,
    });
  });
});

describe('Reports selected-screen breakdown, overlap, unexplained time, and claims', () => {
  it('renders chronological waiting steps, unexplained time, and parallel rows for Orders', () => {
    const orders = screenOf(ORDERS_KEY);
    const model = buildScreenBreakdown(orders)!;
    expect(model.titleCountLabel).toBe('average of 3 visits');
    expect(model.hasOverlap).toBe(false);
    expect(model.overlapText).toBeNull();
    expect(model.isOrderKnown).toBe(true);
    expect(model.averageText).toBe('2.35 s');
    expect(model.subtitle).toContain('An average visit, 2.35 s.');
    expect(model.subtitle).toContain('The slowest one (2.61 s) pulls it above the typical 2.26 s.');
    expect(model.subtitle).toContain('Steps are in the order they ran.');

    expect(model.segments.map((s) => [s.id, s.durationText, s.kind])).toEqual([
      ['inflate', '0.40 s', 'step'],
      ['api', '1.35 s', 'largest'],
      ['unexplained', '0.60 s', 'unexplained'],
    ]);
    expect(model.segments[0]!.startMs).toBe(0);
    expect(model.segments[1]!.startMs).toBeCloseTo(model.segments[0]!.durationMs);
    expect(model.segments[2]!.startMs).toBeCloseTo(
      model.segments[0]!.durationMs + model.segments[1]!.durationMs,
    );
    expect(model.parallel).toEqual([
      { id: 'db', label: 'Database queries', durationMs: 480, durationText: '~0.48 s' },
    ]);
  });

  it('omits ~ on parallel rows only when contributing parallel steps and ready times are measured', () => {
    const measuredOnly = analyzeRecordedSession({
      ...session,
      visits: [
        {
          ...session.visits[0]!,
          breakdown: {
            api: { waitingMs: 1_240, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 0, parallelMs: 480, confidence: 'measured' },
          },
        },
      ],
      details: [],
    }).screens[0]!;
    expect(buildScreenBreakdown(measuredOnly)!.parallel).toEqual([
      { id: 'db', label: 'Database queries', durationMs: 480, durationText: '0.48 s' },
    ]);
    expect(buildScreenClaimPanels(measuredOnly).suspected[0]!.summary).toMatch(
      /^0\.48 s ran off the waiting path/,
    );
  });

  it('prefixes ~ on estimated breakdown values and notes unordered steps on Catalog', () => {
    const catalog = screenOf(CATALOG_KEY);
    const model = buildScreenBreakdown(catalog)!;
    expect(model.titleCountLabel).toBe('average of 2 visits');
    expect(model.isOrderKnown).toBe(false);
    expect(model.averageText).toBe('~1.27 s');
    expect(model.subtitle).toContain('Steps are ordered by size; the order they ran was not recorded.');
    expect(model.segments).toEqual([
      expect.objectContaining({
        id: 'db',
        durationText: '~0.57 s',
        kind: 'largest',
        evidence: 'SUSPECTED',
      }),
      expect.objectContaining({
        id: 'unexplained',
        label: 'No step recorded',
        durationText: '~0.71 s',
        kind: 'unexplained',
        evidence: 'SUSPECTED',
      }),
    ]);
  });

  it('starts overlapping waiting bars from 0 instead of end-to-end and surfaces overlap reconciliation', () => {
    const checkout = edgeScreenOf(EDGE_CHECKOUT_KEY);
    const model = buildScreenBreakdown(checkout)!;
    expect(model.titleCountLabel).toBe('1 visit');
    expect(model.hasOverlap).toBe(true);
    expect(model.overlapText).toBe('−0.30 s');
    expect(model.averageText).toBe('0.50 s');
    expect(model.scaleMs).toBe(500);
    expect(model.subtitle).toContain(
      'Some waiting steps ran at the same time (0.30 s of overlap on average), so bars start from the left instead of end to end.',
    );
    expect(model.segments.every((s) => s.startMs === 0)).toBe(true);
    expect(model.segments.map((s) => [s.id, s.durationText])).toEqual([
      ['api', '0.40 s'],
      ['db', '0.40 s'],
    ]);

    // Mixed session: visit 1 overlaps (700 ms) + visit 2 has no recorded steps (2,000 ms)
    const search = edgeScreenOf(EDGE_SEARCH_KEY);
    const mixed = buildScreenBreakdown(search)!;
    expect(mixed.hasOverlap).toBe(true);
    expect(mixed.overlapText).toBe('−0.35 s');
    expect(mixed.averageText).toBe('1.45 s');
    expect(mixed.segments.every((s) => s.startMs === 0)).toBe(true);
    expect(mixed.segments.map((s) => [s.id, s.durationText])).toEqual([
      ['api', '0.80 s'],
      ['unexplained', '1.00 s'],
    ]);
  });

  it('counts only timed visits in the breakdown title and handles zero-step and untimed screens', () => {
    const inbox = edgeScreenOf(EDGE_INBOX_KEY);
    const inboxModel = buildScreenBreakdown(inbox)!;
    expect(inboxModel.titleCountLabel).toBe('average of 2 timed visits');
    expect(inboxModel.subtitle).toContain('Average of 2 timed visits (1 had no ready time), 1.30 s.');

    // Single timed visit out of 2 total visits
    const oneOfTwo = analyzeRecordedSession({
      ...session,
      visits: [session.visits[5]!, { ...session.visits[5]!, visitId: 999, timeToReadyMs: null }],
      details: [],
    }).screens[0]!;
    expect(buildScreenBreakdown(oneOfTwo)!.titleCountLabel).toBe('1 timed visit');
    expect(describeSingleVisit(oneOfTwo)).toBe(
      'Only 1 of 2 visits had a ready time, so typical, fastest and slowest are the same.',
    );
    expect(describeSingleVisit(screenOf(PROFILE_KEY))).toBe(
      'Only 1 visit was recorded, so typical, fastest and slowest are the same.',
    );

    // Timed screen with zero recorded waiting steps still displays "No step recorded"
    const settings = edgeScreenOf(EDGE_SETTINGS_KEY);
    const settingsModel = buildScreenBreakdown(settings)!;
    expect(settingsModel.segments).toEqual([
      expect.objectContaining({
        id: 'unexplained',
        label: 'No step recorded',
        durationText: '0.90 s',
        startMs: 0,
        durationMs: 900,
      }),
    ]);
    expect(settingsModel.subtitle).toContain('No waiting-path steps were recorded');

    // Untimed screen has no breakdown and shows missing ready-time guidance
    const help = screenOf(HELP_KEY);
    expect(buildScreenBreakdown(help)).toBeNull();
    expect(buildScreenParallelOnly(help)).toEqual([]);
    expect(describeMissingTimeToReady(help)).toMatch(
      /^Not available yet\. Help was opened 2 times, but the app never reported when it was ready\./,
    );
  });

  it('keeps ~ consistent between estimated parallel claims and breakdown parallel rows', () => {
    const cart = edgeScreenOf(EDGE_CART_KEY);
    const model = buildScreenBreakdown(cart)!;
    expect(model.parallel).toEqual([
      { id: 'image', label: 'Image loading', durationMs: 420, durationText: '~0.42 s' },
    ]);
    const panels = buildScreenClaimPanels(cart);
    expect(panels.suspected.find((c) => c.id === 'parallel:image')?.summary).toMatch(
      /^~0\.42 s ran off the waiting path/,
    );
  });

  it('keeps MEASURED and SUSPECTED claims apart and surfaces Sometimes slow screen', () => {
    const orders = buildScreenClaimPanels(screenOf(ORDERS_KEY));
    expect(orders.measured.map((c) => c.id)).toEqual(['breakdown:api', 'breakdown:inflate']);
    expect(orders.suspected.map((c) => c.id)).toEqual(['parallel:db', 'main_thread_stalls']);
    expect(orders.advice).toEqual(screenOf(ORDERS_KEY).advice);

    const product = edgeScreenOf(EDGE_PRODUCT_KEY);
    expect(product.status).toBe('sometimes_slow');
  });

  it('explains full vs partial estimated time-to-ready notes accurately', () => {
    expect(describeEstimatedTimeToReady(analysis, screenOf(ORDERS_KEY))).toBeNull();
    expect(describeEstimatedTimeToReady(analysis, screenOf(CATALOG_KEY))).toBe(
      '~ marks an estimate. The app did not report when Catalog was ready.',
    );

    const mixedReady = analyzeRecordedSession({
      ...session,
      visits: [
        session.visits[5]!,
        { ...session.visits[5]!, visitId: 998, enterMs: 320_000, timeToReadyConfidence: 'approximate' },
      ],
      details: [],
    });
    expect(describeEstimatedTimeToReady(mixedReady, mixedReady.screens[0]!)).toBe(
      '~ marks an estimate. 1 of 2 timed visits did not report when Profile was ready.',
    );
  });
});
