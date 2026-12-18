// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  aggregateLateFramesByMinute,
  analyzeRecordedSession,
  analyzeScreens,
  analyzeStartups,
  checkSessionComparability,
  checkSessionHeaderComparability,
  classifyBreakdownEntryEvidence,
  classifyLateFramesStatus,
  classifyScreenStatus,
  classifySpanEvidence,
  classifyStartupStatus,
  classifyTimeToReadyStatus,
  COMPARABLE_LABEL,
  COMPARABILITY_REASON_CODES,
  COMPARISON_MIN_FRAMES_PER_SIDE,
  compareRecordedSessions,
  computeMedian,
  computeMetricDelta,
  computePercentile,
  computeTimingDistribution,
  detectLateFrameClusters,
  formatAxisTimePlain,
  formatMsPlain,
  formatReadyTimePlain,
  formatSignedDeltaPlain,
  formatSlowestScreenHeadline,
  sessionStartupSource,
  isWithinTimeToReadyDeadband,
  LATE_FRAMES_OK_MAX_PERCENT,
  LATE_FRAMES_SLOW_THRESHOLD_PERCENT,
  MAX_OVERVIEW_FINDINGS,
  METRIC_DEADBANDS,
  NOT_AVAILABLE_YET,
  NOT_COMPARABLE,
  NOT_ENOUGH_DATA,
  NO_REAL_CHANGE,
  parseRecordedSessionJsonl,
  RECORDED_SESSION_SCHEMA_VERSION,
  REPORT_THRESHOLDS,
  TIME_FORMAT_SECONDS_FROM_MS,
  TIME_FORMAT_WHOLE_MS_FROM_MS,
  worstReportStatus,
  type RecordedBucketRecord,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { DEFAULT_SDK_OPTIONS } from '../src/wire.ts';

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_20261213_analysis01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_620_000_000,
    endedAt: 1_765_620_120_000,
    status: 'complete',
    title: 'Baseline run',
    kept: false,
    app: {
      packageName: 'com.example.shop',
      versionName: '2.4.0',
      versionCode: 20_400,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel 9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
    },
    privacy: {
      storageRead: true,
      networkBodies: false,
    },
    ...overrides,
  };
}

function makeVisit(
  visitId: number,
  screenKey = 'activity:com.example.shop.CatalogActivity:Catalog',
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  const label = overrides.label ?? (screenKey.split(':')[2] || 'Screen');
  return {
    type: 'visit',
    visitId,
    screenKey,
    label,
    enterMs: visitId * 1_000,
    exitMs: visitId * 1_000 + 800,
    timeToReadyMs: 420,
    timeToReadyConfidence: 'measured',
    durationMs: 800,
    ongoing: false,
    frames: { total: 48, late: 1, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {},
    ...overrides,
  };
}

function makeStartup(atMs = 0, overrides: Partial<RecordedStartupRecord> = {}): RecordedStartupRecord {
  return {
    type: 'startup',
    atMs,
    launchType: 'cold',
    ttidMs: 640,
    ttfdMs: 1_180,
    source: 'sdk',
    phases: [{ kind: 'process_init', startMs: 0, durationMs: 110 }],
    ...overrides,
  };
}

function makeBucket(atMs: number, overrides: Partial<RecordedBucketRecord> = {}): RecordedBucketRecord {
  return {
    type: 'bucket',
    atMs,
    frames: { total: 600, late: 2, frozen: 0 },
    cpuPercent: { mean: 16, max: 35 },
    memoryPssKbMax: 150_000,
    stallCount: 0,
    screen: 'activity:com.example.shop.CatalogActivity:Catalog',
    ...overrides,
  };
}

function makeSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
  return {
    header: makeHeader(),
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
    ...overrides,
  };
}

function makeVisitsForMedians(
  screenKey: string,
  durationsMs: readonly (number | null)[],
  baseVisitId = 1,
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord[] {
  return durationsMs.map((ttr, index) =>
    makeVisit(baseVisitId + index, screenKey, {
      enterMs: (baseVisitId + index) * 2_000,
      exitMs: (baseVisitId + index) * 2_000 + 1_800,
      timeToReadyMs: ttr,
      ...overrides,
    }),
  );
}

describe('Reports R2 analysis constants and status thresholds', () => {
  it('exposes ADR 0006 §5 thresholds from a single constants module', () => {
    expect(REPORT_THRESHOLDS.timeToReadyOkMaxMs).toBe(1_000);
    expect(REPORT_THRESHOLDS.timeToReadySlowThresholdMs).toBe(1_500);
    expect(REPORT_THRESHOLDS.startupVitalsLimitsMs).toEqual({
      cold: 5_000,
      warm: 2_000,
      hot: 1_500,
    });
    expect(REPORT_THRESHOLDS.maxOverviewFindings).toBe(3);
    expect(REPORT_THRESHOLDS.comparisonMinVisitsPerSide).toBe(3);
    expect(REPORT_THRESHOLDS.comparisonTimeToReadyAbsDeadbandMs).toBe(100);
    expect(REPORT_THRESHOLDS.comparisonTimeToReadyRelDeadbandPercent).toBe(10);
    expect(LATE_FRAMES_OK_MAX_PERCENT).toBe(5);
    expect(LATE_FRAMES_SLOW_THRESHOLD_PERCENT).toBe(10);
    expect(REPORT_THRESHOLDS.lateFramesOkMaxPercent).toBe(5);
    expect(REPORT_THRESHOLDS.lateFramesSlowThresholdPercent).toBe(10);
  });

  it('classifies overall late-frame percentage boundaries at 0% / 4.9% / 5% / 10% / 10.1% / 50%', () => {
    expect(classifyLateFramesStatus(0)).toBe('ok');
    expect(classifyLateFramesStatus(4.9)).toBe('ok');
    expect(classifyLateFramesStatus(5)).toBe('a_bit_slow');
    expect(classifyLateFramesStatus(10)).toBe('a_bit_slow');
    expect(classifyLateFramesStatus(10.1)).toBe('slow');
    expect(classifyLateFramesStatus(50)).toBe('slow');
    expect(classifyLateFramesStatus(null)).toBe('unavailable');
    expect(classifyLateFramesStatus(-1)).toBe('unavailable');
    expect(classifyLateFramesStatus(Number.NaN)).toBe('unavailable');
  });

  it('classifies time-to-ready status boundaries at 0.99 / 1.0 / 1.5 / 1.51 s and missing values', () => {
    expect(classifyTimeToReadyStatus(0)).toBe('ok');
    expect(classifyTimeToReadyStatus(990)).toBe('ok');
    expect(classifyTimeToReadyStatus(999)).toBe('ok');
    expect(classifyTimeToReadyStatus(1_000)).toBe('a_bit_slow');
    expect(classifyTimeToReadyStatus(1_250)).toBe('a_bit_slow');
    expect(classifyTimeToReadyStatus(1_500)).toBe('a_bit_slow');
    expect(classifyTimeToReadyStatus(1_510)).toBe('slow');
    expect(classifyTimeToReadyStatus(null)).toBe('unavailable');
    expect(classifyTimeToReadyStatus(-5)).toBe('unavailable');
    expect(classifyTimeToReadyStatus(Number.NaN)).toBe('unavailable');

    const screens = analyzeScreens(
      [
        makeVisit(1, 'activity:com.example.shop.Ok:Ok', { timeToReadyMs: 990 }),
        makeVisit(2, 'activity:com.example.shop.EdgeLow:EdgeLow', { timeToReadyMs: 1_000 }),
        makeVisit(3, 'activity:com.example.shop.EdgeHigh:EdgeHigh', { timeToReadyMs: 1_500 }),
        makeVisit(4, 'activity:com.example.shop.Slow:Slow', { timeToReadyMs: 1_510 }),
        makeVisit(5, 'activity:com.example.shop.Missing:Missing', { timeToReadyMs: null }),
      ],
      [],
    );

    const byKey = new Map(screens.map((s) => [s.screenKey, s]));
    expect(byKey.get('activity:com.example.shop.Ok:Ok')?.statusLabel).toBe('OK');
    expect(byKey.get('activity:com.example.shop.EdgeLow:EdgeLow')?.statusLabel).toBe('A bit slow');
    expect(byKey.get('activity:com.example.shop.EdgeHigh:EdgeHigh')?.statusLabel).toBe('A bit slow');
    expect(byKey.get('activity:com.example.shop.Slow:Slow')?.statusLabel).toBe('Slow');
    expect(byKey.get('activity:com.example.shop.Missing:Missing')?.statusLabel).toBe(NOT_AVAILABLE_YET);
  });

  it('classifies startup launches against Android vitals limits and never guesses unknown launches', () => {
    expect(classifyStartupStatus('cold', 4_999)).toBe('ok');
    expect(classifyStartupStatus('cold', 5_000)).toBe('slow');
    expect(classifyStartupStatus('cold', 5_001)).toBe('slow');

    expect(classifyStartupStatus('warm', 1_999)).toBe('ok');
    expect(classifyStartupStatus('warm', 2_000)).toBe('slow');
    expect(classifyStartupStatus('warm', 2_001)).toBe('slow');

    expect(classifyStartupStatus('hot', 1_499)).toBe('ok');
    expect(classifyStartupStatus('hot', 1_500)).toBe('slow');
    expect(classifyStartupStatus('hot', 1_501)).toBe('slow');

    // Unknown launch type must NEVER be evaluated against cold/warm/hot limits
    expect(classifyStartupStatus('unknown', 100)).toBe('unavailable');
    expect(classifyStartupStatus('unknown', 1_500)).toBe('unavailable');
    expect(classifyStartupStatus('unknown', 5_000)).toBe('unavailable');
    expect(classifyStartupStatus('unknown', 8_000)).toBe('unavailable');

    // Missing TTID must NEVER fall back to TTFD
    expect(classifyStartupStatus('cold', null)).toBe('unavailable');

    const analysis = analyzeStartups([
      makeStartup(0, { launchType: 'unknown', ttidMs: 8_000, ttfdMs: 9_000 }),
      makeStartup(10_000, { launchType: 'cold', ttidMs: null, ttfdMs: 6_500 }),
      makeStartup(20_000, { launchType: 'warm', ttidMs: 2_000, ttfdMs: 2_400 }),
    ]);

    expect(analysis.unknownCount).toBe(1);
    expect(analysis.byType.unknown.status).toBe('unavailable');
    expect(analysis.byType.unknown.statusLabel).toBe(NOT_AVAILABLE_YET);
    expect(analysis.byType.unknown.vitalsLimitMs).toBeNull();
    expect(analysis.byType.cold.status).toBe('unavailable');
    expect(analysis.byType.cold.statusLabel).toBe(NOT_AVAILABLE_YET);
    expect(analysis.byType.warm.status).toBe('slow');
    expect(analysis.byType.warm.statusLabel).toBe('Slow');
    expect(analysis.primary?.launchType).toBe('cold');
    expect(analysis.worstStatus).toBe('slow');
  });
});

describe('Reports R2 median and p90 statistics on odd and even counts', () => {
  it('computes exact median and nearest-rank p90 without mutating inputs', () => {
    expect(computeMedian([])).toBeNull();
    expect(computePercentile([], 90)).toBeNull();
    expect(computeTimingDistribution([])).toEqual({
      count: 0,
      medianMs: null,
      p90Ms: null,
      fastestMs: null,
      slowestMs: null,
    });

    // n = 1
    expect(computeTimingDistribution([420])).toEqual({
      count: 1,
      medianMs: 420,
      p90Ms: 420,
      fastestMs: 420,
      slowestMs: 420,
    });

    // n = 2 (even)
    expect(computeTimingDistribution([500, 200])).toEqual({
      count: 2,
      medianMs: 350,
      p90Ms: 500,
      fastestMs: 200,
      slowestMs: 500,
    });

    // n = 3 (odd, unsorted) - verify immutability
    const odd3 = [900, 100, 300];
    expect(computeTimingDistribution(odd3)).toEqual({
      count: 3,
      medianMs: 300,
      p90Ms: 900,
      fastestMs: 100,
      slowestMs: 900,
    });
    expect(odd3).toEqual([900, 100, 300]);

    // n = 4 (even)
    expect(computeTimingDistribution([400, 100, 900, 200])).toEqual({
      count: 4,
      medianMs: 300,
      p90Ms: 900,
      fastestMs: 100,
      slowestMs: 900,
    });

    // n = 5 (odd)
    expect(computeTimingDistribution([100, 200, 300, 400, 1_000])).toEqual({
      count: 5,
      medianMs: 300,
      p90Ms: 1_000,
      fastestMs: 100,
      slowestMs: 1_000,
    });

    // n = 10 (even) -> ceil(0.9 * 10) = 9 -> 9th element = 900
    expect(computeTimingDistribution([100, 200, 300, 400, 500, 600, 700, 800, 900, 2_000])).toEqual({
      count: 10,
      medianMs: 550,
      p90Ms: 900,
      fastestMs: 100,
      slowestMs: 2_000,
    });

    // n = 11 (odd) -> ceil(0.9 * 11) = 10 -> 10th element = 1000
    expect(computeTimingDistribution([100, 200, 300, 400, 500, 600, 700, 800, 900, 1_000, 2_000])).toEqual({
      count: 11,
      medianMs: 600,
      p90Ms: 1_000,
      fastestMs: 100,
      slowestMs: 2_000,
    });
  });
});

describe('Reports R2 MEASURED vs SUSPECTED labelling and late-frame clustering', () => {
  it('labels MEASURED only for measured + causal spans/entries on the waiting path', () => {
    expect(classifySpanEvidence({ confidence: 'measured', attribution: 'causal' }, true)).toBe('MEASURED');
    expect(classifySpanEvidence({ confidence: 'measured', attribution: 'causal' }, false)).toBe('SUSPECTED');
    expect(classifySpanEvidence({ confidence: 'measured', attribution: 'main_thread' }, true)).toBe(
      'SUSPECTED',
    );
    expect(classifySpanEvidence({ confidence: 'approximate', attribution: 'causal' }, true)).toBe(
      'SUSPECTED',
    );
    expect(classifySpanEvidence({ confidence: 'measured', attribution: 'during_visit' }, true)).toBe(
      'SUSPECTED',
    );

    expect(classifyBreakdownEntryEvidence({ waitingMs: 300, confidence: 'measured' }, 'measured')).toBe(
      'MEASURED',
    );
    expect(classifyBreakdownEntryEvidence({ waitingMs: 300, confidence: 'measured' }, 'approximate')).toBe(
      'SUSPECTED',
    );
    expect(classifyBreakdownEntryEvidence({ waitingMs: 300, confidence: 'approximate' }, 'measured')).toBe(
      'SUSPECTED',
    );
    expect(classifyBreakdownEntryEvidence({ waitingMs: 0, confidence: 'measured' }, 'measured')).toBe(
      'SUSPECTED',
    );
  });

  it('picks biggest waiting-path cost, never promotes parallel-only work, and includes confirm notes on SUSPECTED', () => {
    const [measuredScreen] = analyzeScreens(
      [
        makeVisit(1, 'activity:com.example.shop.A:ScreenA', {
          timeToReadyMs: 1_650,
          timeToReadyConfidence: 'measured',
          breakdown: {
            api: { waitingMs: 900, parallelMs: 100, confidence: 'measured' },
            main_thread: { waitingMs: 350, parallelMs: 0, confidence: 'approximate' },
            db: { waitingMs: 0, parallelMs: 1_400, confidence: 'measured' },
          },
        }),
      ],
      [],
    );

    expect(measuredScreen?.biggestTimeCost?.category).toBe('api');
    expect(measuredScreen?.biggestTimeCost?.evidence).toBe('MEASURED');
    expect(measuredScreen?.biggestTimeCost?.confirmNote).toBeNull();

    const mtClaim = measuredScreen?.claims.find((c) => c.id === 'breakdown:main_thread');
    expect(mtClaim?.evidence).toBe('SUSPECTED');
    expect(mtClaim?.confirmNote).toBeTruthy();

    const dbParallelClaim = measuredScreen?.claims.find((c) => c.id === 'parallel:db');
    expect(dbParallelClaim?.evidence).toBe('SUSPECTED');
    expect(dbParallelClaim?.confirmNote).toBeTruthy();

    // Parallel-only screen has no waiting-path biggestTimeCost
    const [parallelOnly] = analyzeScreens(
      [
        makeVisit(2, 'activity:com.example.shop.B:ScreenB', {
          timeToReadyMs: 1_200,
          timeToReadyConfidence: 'approximate',
          breakdown: {
            image: { waitingMs: 0, parallelMs: 950, confidence: 'measured' },
          },
        }),
      ],
      [],
    );

    expect(parallelOnly?.biggestTimeCost).toBeNull();
    expect(parallelOnly?.biggestTimeCostLabel).toBe(NOT_AVAILABLE_YET);
    expect(parallelOnly?.timeToReadyEvidence).toBe('SUSPECTED');
    expect(parallelOnly?.timeToReadyConfirmNote).toBeTruthy();
    expect(parallelOnly?.claims.every((c) => c.evidence === 'SUSPECTED' && Boolean(c.confirmNote))).toBe(
      true,
    );
  });

  it('prefixes ~ on parallel claims when contributing steps are approximate or lack a measured ready time', () => {
    const [approxReady] = analyzeScreens(
      [
        makeVisit(1, 'activity:com.example.shop.Approx:Approx', {
          timeToReadyMs: 1_200,
          timeToReadyConfidence: 'approximate',
          breakdown: {
            image: { waitingMs: 0, parallelMs: 950, confidence: 'measured' },
          },
        }),
      ],
      [],
    );
    expect(approxReady?.breakdown.find((b) => b.category === 'image')?.parallelHasEstimatedReadyTime).toBe(
      true,
    );
    expect(approxReady?.claims.find((c) => c.id === 'parallel:image')?.summary).toMatch(
      /^~0\.95 s ran off the waiting path/,
    );

    const [omittedConfidence] = analyzeScreens(
      [
        makeVisit(2, 'activity:com.example.shop.Omitted:Omitted', {
          timeToReadyMs: 1_100,
          timeToReadyConfidence: undefined,
          breakdown: {
            db: { waitingMs: 0, parallelMs: 420, confidence: 'measured' },
          },
        }),
      ],
      [],
    );
    expect(omittedConfidence?.breakdown.find((b) => b.category === 'db')?.parallelHasEstimatedReadyTime).toBe(
      true,
    );
    expect(omittedConfidence?.claims.find((c) => c.id === 'parallel:db')?.summary).toMatch(
      /^~0\.42 s ran off the waiting path/,
    );

    // Orders case: measured ready times with approximate parallel db entries must carry ~
    const [ordersApproxParallel] = analyzeScreens(
      [
        makeVisit(10, 'activity:com.example.harbor.OrdersActivity:Orders', {
          enterMs: 20_000,
          timeToReadyMs: 2_180,
          timeToReadyConfidence: 'measured',
          breakdown: {
            api: { waitingMs: 1_240, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 0, parallelMs: 480, confidence: 'approximate' },
          },
        }),
        makeVisit(11, 'activity:com.example.harbor.OrdersActivity:Orders', {
          enterMs: 120_000,
          timeToReadyMs: 2_260,
          timeToReadyConfidence: 'measured',
          breakdown: {
            api: { waitingMs: 1_300, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 0, parallelMs: 480, confidence: 'approximate' },
          },
        }),
        makeVisit(12, 'activity:com.example.harbor.OrdersActivity:Orders', {
          enterMs: 240_000,
          timeToReadyMs: 2_610,
          timeToReadyConfidence: 'measured',
          breakdown: {
            api: { waitingMs: 1_520, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 0, parallelMs: 480, confidence: 'approximate' },
          },
        }),
      ],
      [],
    );
    expect(
      ordersApproxParallel?.breakdown.find((b) => b.category === 'db')?.parallelHasEstimatedReadyTime,
    ).toBe(true);
    expect(ordersApproxParallel?.claims.find((c) => c.id === 'parallel:db')?.summary).toMatch(
      /^~1\.44 s ran off the waiting path/,
    );

    const [measuredParallel] = analyzeScreens(
      [
        makeVisit(3, 'activity:com.example.shop.Measured:Measured', {
          enterMs: 1_000,
          timeToReadyMs: 1_650,
          timeToReadyConfidence: 'measured',
          breakdown: {
            db: { waitingMs: 0, parallelMs: 1_400, confidence: 'measured' },
          },
        }),
        // An estimated visit on the same screen with 0 parallelMs for `db` must not mark `db` estimated.
        makeVisit(4, 'activity:com.example.shop.Measured:Measured', {
          enterMs: 3_000,
          timeToReadyMs: 1_200,
          timeToReadyConfidence: 'approximate',
          breakdown: {},
        }),
      ],
      [],
    );
    expect(measuredParallel?.breakdown.find((b) => b.category === 'db')?.parallelHasEstimatedReadyTime).toBe(
      false,
    );
    expect(measuredParallel?.claims.find((c) => c.id === 'parallel:db')?.summary).toMatch(
      /^1\.40 s ran off the waiting path/,
    );

    const [untimedApproxParallel] = analyzeScreens(
      [
        makeVisit(5, 'activity:com.example.shop.UntimedApprox:UntimedApprox', {
          timeToReadyMs: null,
          timeToReadyConfidence: undefined,
          breakdown: {
            image: { waitingMs: 0, parallelMs: 500, confidence: 'approximate' },
          },
        }),
      ],
      [],
    );
    expect(
      untimedApproxParallel?.breakdown.find((b) => b.category === 'image')?.parallelHasEstimatedReadyTime,
    ).toBe(true);
    expect(untimedApproxParallel?.claims.find((c) => c.id === 'parallel:image')?.summary).toMatch(
      /^~0\.50 s ran off the waiting path/,
    );

    const [untimedMeasuredEntryParallel] = analyzeScreens(
      [
        makeVisit(6, 'activity:com.example.shop.UntimedMeasured:UntimedMeasured', {
          timeToReadyMs: null,
          timeToReadyConfidence: undefined,
          breakdown: {
            image: { waitingMs: 0, parallelMs: 500, confidence: 'measured' },
          },
        }),
      ],
      [],
    );
    expect(
      untimedMeasuredEntryParallel?.breakdown.find((b) => b.category === 'image')
        ?.parallelHasEstimatedReadyTime,
    ).toBe(true);
    expect(untimedMeasuredEntryParallel?.claims.find((c) => c.id === 'parallel:image')?.summary).toMatch(
      /^~0\.50 s ran off the waiting path/,
    );
  });

  it('detects late-frame clustering by minute around screen opens as SUSPECTED and ignores uniform jank', () => {
    const screenKey = 'activity:com.example.shop.Checkout:Checkout';
    const buckets: RecordedBucketRecord[] = [
      // Minute 0: Checkout opens and 18 late frames happen
      makeBucket(0, { frames: { total: 600, late: 10, frozen: 0 }, screen: screenKey }),
      makeBucket(20_000, { frames: { total: 600, late: 8, frozen: 0 }, screen: screenKey }),
      // Minute 1: no Checkout open, only 2 late frames
      makeBucket(60_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
      // Minute 2: no Checkout open, only 2 late frames
      makeBucket(120_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
    ];
    const visits = [makeVisit(1, screenKey, { enterMs: 5_000, exitMs: 12_000 })];

    const minuteBuckets = aggregateLateFramesByMinute(buckets, visits);
    expect(minuteBuckets).toHaveLength(3);
    expect(minuteBuckets[0]?.screenOpens).toEqual([{ screenKey, label: 'Checkout', openCount: 1 }]);

    const clusters = detectLateFrameClusters(minuteBuckets);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.screenKey).toBe(screenKey);
    expect(clusters[0]?.evidence).toBe('SUSPECTED');
    expect(clusters[0]?.confirmNote).toContain('confirm');
    expect(clusters[0]?.openLateFrames).toBe(18);

    // Uniform late frames across minutes should NOT false-trigger
    const uniformBuckets = aggregateLateFramesByMinute(
      [
        makeBucket(0, { frames: { total: 600, late: 12, frozen: 0 } }),
        makeBucket(60_000, { frames: { total: 600, late: 12, frozen: 0 } }),
      ],
      visits,
    );
    expect(detectLateFrameClusters(uniformBuckets)).toEqual([]);
  });

  it('uses covered duration for cluster rates, requires >= 60 s baseline, and merges co-opened screens', () => {
    const homeKey = 'activity:com.example.shop.Home:Home';
    const catalogKey = 'activity:com.example.shop.Catalog:Catalog';
    const cartKey = 'activity:com.example.shop.Cart:Cart';

    // 1. 66 s session: minute 0 (60 s, 29 late) + partial minute 1 (6 s, 3 late) -> baseline < 60 s -> NO cluster.
    const startedAt = 1_765_620_000_000;
    const partialBaselineReport = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 66_000 }),
        visits: [
          makeVisit(1, homeKey, { enterMs: 4_000, exitMs: 8_000, timeToReadyMs: 420 }),
          makeVisit(2, catalogKey, { enterMs: 12_000, exitMs: 16_000, timeToReadyMs: 380 }),
        ],
        buckets: [
          makeBucket(0, { frames: { total: 600, late: 29, frozen: 0 }, screen: homeKey }),
          makeBucket(60_000, { frames: { total: 60, late: 3, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    expect(partialBaselineReport.lateFrameClusters).toEqual([]);
    expect(partialBaselineReport.findings.some((f) => f.kind === 'late_frame_cluster')).toBe(false);

    // 2. 126 s session: minute 0 open (20 late / 60 s = 20.0/min), baseline minute 1 (60 s, 6 late) + minute 2 (6 s, 2 late) = 66 s (1.1 min -> 7.27/min).
    const coveredRateReport = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 126_000 }),
        visits: [makeVisit(1, homeKey, { enterMs: 5_000, exitMs: 10_000, timeToReadyMs: 450 })],
        buckets: [
          makeBucket(0, { frames: { total: 600, late: 20, frozen: 0 }, screen: homeKey }),
          makeBucket(60_000, { frames: { total: 600, late: 6, frozen: 0 }, screen: 'activity:Other:Other' }),
          makeBucket(120_000, { frames: { total: 60, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    expect(coveredRateReport.lateFrameClusters).toHaveLength(1);
    expect(coveredRateReport.lateFrameClusters[0]?.baselineRatePerMin).toBeCloseTo(8 / 1.1, 2);

    // 3. Three screens opening in the same minute across 180 s merge into 1 SUSPECTED cluster and finding.
    const coOpenedReport = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 180_000 }),
        visits: [
          makeVisit(1, homeKey, { enterMs: 5_000, exitMs: 10_000, timeToReadyMs: 400 }),
          makeVisit(2, catalogKey, { enterMs: 15_000, exitMs: 20_000, timeToReadyMs: 420 }),
          makeVisit(3, cartKey, { enterMs: 30_000, exitMs: 35_000, timeToReadyMs: 410 }),
        ],
        buckets: [
          makeBucket(0, { frames: { total: 600, late: 29, frozen: 0 }, screen: homeKey }),
          makeBucket(60_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
          makeBucket(120_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    expect(coOpenedReport.lateFrameClusters).toHaveLength(1);
    const mergedCluster = coOpenedReport.lateFrameClusters[0]!;
    expect(mergedCluster.evidence).toBe('SUSPECTED');
    expect(mergedCluster.label).toBe('Cart, Catalog, and Home');
    expect((mergedCluster as { screenKeys?: string[] }).screenKeys).toEqual([cartKey, catalogKey, homeKey]);

    const clusterFindings = coOpenedReport.findings.filter((f) => f.kind === 'late_frame_cluster');
    expect(clusterFindings).toHaveLength(1);
    expect(clusterFindings[0]?.evidence).toBe('SUSPECTED');
    expect(clusterFindings[0]?.title).toContain('Cart, Catalog, and Home');
    expect(clusterFindings[0]?.summary).toContain('Cart, Catalog, and Home');
    expect(clusterFindings[0]?.confirmNote).toContain('confirm');
    expect((clusterFindings[0] as { screenKeys?: string[] }).screenKeys).toEqual([
      cartKey,
      catalogKey,
      homeKey,
    ]);
    for (const key of [homeKey, catalogKey, cartKey]) {
      const scr = coOpenedReport.screens.find((s) => s.screenKey === key)!;
      expect(
        scr.claims.some((c) => c.evidence === 'SUSPECTED' && c.id.startsWith('late_frame_cluster')),
      ).toBe(true);
    }
  });

  it('requires at least 60 s of covered baseline before flagging late-frame clusters', () => {
    const homeKey = 'activity:com.example.shop.Home:Home';
    const startedAt = 1_765_620_000_000;
    const baseVisits = [makeVisit(1, homeKey, { enterMs: 4_000, exitMs: 8_000, timeToReadyMs: 420 })];
    const baseBuckets = [
      makeBucket(0, { frames: { total: 600, late: 29, frozen: 0 }, screen: homeKey }),
      makeBucket(60_000, { frames: { total: 590, late: 1, frozen: 0 }, screen: 'activity:Other:Other' }),
    ];

    // 70 s session -> 10 s baseline (1 late => 6.0/min vs 29.0/min open, ratio 4.83x >= 2):
    // rate ratio alone would fire, so only the >= 60 s baseline gate suppresses the cluster.
    const tenSecBaseline = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 70_000 }),
        visits: baseVisits,
        buckets: baseBuckets,
      }),
    );
    expect(tenSecBaseline.lateFrameClusters).toEqual([]);
    expect(tenSecBaseline.findings.some((f) => f.kind === 'late_frame_cluster')).toBe(false);

    // 119 s session -> 59 s baseline (still 1 s short of 60 s -> 1.02/min): still suppressed.
    const fiftyNineSecBaseline = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 119_000 }),
        visits: baseVisits,
        buckets: baseBuckets,
      }),
    );
    expect(fiftyNineSecBaseline.lateFrameClusters).toEqual([]);
    expect(fiftyNineSecBaseline.findings.some((f) => f.kind === 'late_frame_cluster')).toBe(false);

    // 120 s session with the exact same buckets -> 60 s baseline (1.0/min): flags 1 cluster.
    const fullMinuteBaseline = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt, endedAt: startedAt + 120_000 }),
        visits: baseVisits,
        buckets: baseBuckets,
      }),
    );
    expect(fullMinuteBaseline.lateFrameClusters).toHaveLength(1);
    expect(fullMinuteBaseline.lateFrameClusters[0]?.openLateFrames).toBe(29);
    expect(fullMinuteBaseline.lateFrameClusters[0]?.baselineRatePerMin).toBe(1);
  });
});

describe('Reports R2 findings ranking and 3-finding cap', () => {
  it('ranks findings by user-visible time lost (visits x excess) and caps at 3', () => {
    const session = makeSession({
      visits: [
        // Screen 1: 1 visit, 3000 ms -> excess 2000 ms -> lost = 2000 ms
        ...makeVisitsForMedians('activity:com.example.shop.S1:Screen1', [3_000], 1, {
          breakdown: { api: { waitingMs: 1_800, parallelMs: 0, confidence: 'measured' } },
        }),
        // Screen 2: 10 visits, 1400 ms -> excess 400 ms -> lost = 4000 ms (should beat Screen 1!)
        ...makeVisitsForMedians('activity:com.example.shop.S2:Screen2', Array(10).fill(1_400), 10, {
          breakdown: { db: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
        }),
        // Screen 3: 4 visits, 2500 ms -> excess 1500 ms -> lost = 6000 ms (#1!)
        ...makeVisitsForMedians('activity:com.example.shop.S3:Screen3', Array(4).fill(2_500), 30, {
          breakdown: { inflate: { waitingMs: 900, parallelMs: 0, confidence: 'measured' } },
        }),
        // Screen 4: 2 visits, 1800 ms -> excess 800 ms -> lost = 1600 ms
        ...makeVisitsForMedians('activity:com.example.shop.S4:Screen4', [1_800, 1_800], 40, {
          breakdown: { api: { waitingMs: 700, parallelMs: 0, confidence: 'measured' } },
        }),
        // Screen 5: 3 visits, 1100 ms -> excess 100 ms -> lost = 300 ms
        ...makeVisitsForMedians('activity:com.example.shop.S5:Screen5', [1_100, 1_100, 1_100], 50, {
          breakdown: { main_thread: { waitingMs: 300, parallelMs: 0, confidence: 'approximate' } },
        }),
      ],
      startups: [
        // Cold startup 8000 ms -> excess over 5000 ms = 3000 ms (#3, beats Screen 1 at 2000 ms!)
        makeStartup(0, { launchType: 'cold', ttidMs: 8_000 }),
      ],
    });

    const report = analyzeRecordedSession(session);
    expect(report.findings).toHaveLength(MAX_OVERVIEW_FINDINGS);
    expect(report.findings.map((f) => f.rank)).toEqual([1, 2, 3]);
    expect(report.findings.map((f) => f.id)).toEqual([
      'slow_screen:activity:com.example.shop.S3:Screen3',
      'slow_screen:activity:com.example.shop.S2:Screen2',
      'slow_startup:cold',
    ]);
    expect(report.findings.map((f) => f.timeLostMs)).toEqual([6_000, 4_000, 3_000]);
    expect(report.findings[0]?.evidence).toBe('MEASURED');
    expect(report.findings[2]?.evidence).toBe('MEASURED');
  });

  it('returns zero findings when all screens and startups are within default thresholds', () => {
    const session = makeSession({
      visits: makeVisitsForMedians('activity:com.example.shop.Home:Home', [320, 480, 750], 1, {
        breakdown: { api: { waitingMs: 200, parallelMs: 0, confidence: 'measured' } },
      }),
      startups: [makeStartup(0, { launchType: 'cold', ttidMs: 1_200 })],
    });
    const report = analyzeRecordedSession(session);
    expect(report.findings).toEqual([]);
    expect(report.overallStatus).toBe('ok');
  });
});

describe('Reports R2 session comparability rules (ported from PR #142)', () => {
  it('marks matching emulator, physical, and ADB-only sessions as Comparable', () => {
    const a = makeHeader({ id: 'ses_a' });
    const b = makeHeader({ id: 'ses_b' });
    const res = checkSessionHeaderComparability(a, b);
    expect(res.comparable).toBe(true);
    expect(res.statusLabel).toBe(COMPARABLE_LABEL);
    expect(res.reasons).toEqual([]);

    const physA = makeHeader({
      device: {
        model: 'Pixel 8',
        apiLevel: 34,
        emulator: false,
        renderer: null,
        refreshRateHz: 120,
        cores: 8,
      },
    });
    const physB = makeHeader({
      device: {
        model: 'Pixel 8',
        apiLevel: 34,
        emulator: false,
        renderer: null,
        refreshRateHz: 120,
        cores: 8,
      },
    });
    expect(checkSessionHeaderComparability(physA, physB).comparable).toBe(true);

    const adbA = makeHeader({
      app: {
        packageName: 'com.example.shop',
        versionName: '2.4.0',
        versionCode: 20_400,
        debuggable: false,
        sdkVersion: null,
        sdkOptions: null,
      },
    });
    const adbB = makeHeader({
      app: {
        packageName: 'com.example.shop',
        versionName: '2.4.0',
        versionCode: 20_400,
        debuggable: false,
        sdkVersion: null,
        sdkOptions: null,
      },
    });
    expect(checkSessionHeaderComparability(adbA, adbB).comparable).toBe(true);
  });

  it('surfaces every single Not comparable reason and collects all mismatches without short-circuiting', () => {
    const base = makeHeader();

    const cases: Array<{
      expectedCode: (typeof COMPARABILITY_REASON_CODES)[number];
      before: RecordedSessionHeader;
      after: RecordedSessionHeader;
    }> = [
      {
        expectedCode: 'different_package',
        before: base,
        after: makeHeader({ app: { ...base.app, packageName: 'com.example.other' } }),
      },
      {
        expectedCode: 'emulator_vs_physical',
        before: base,
        after: makeHeader({ device: { ...base.device, emulator: false, renderer: null } }),
      },
      {
        expectedCode: 'different_device_model',
        before: base,
        after: makeHeader({ device: { ...base.device, model: 'Pixel 8 Pro' } }),
      },
      {
        expectedCode: 'different_api_level',
        before: base,
        after: makeHeader({ device: { ...base.device, apiLevel: 34 } }),
      },
      {
        expectedCode: 'different_renderer',
        before: base,
        after: makeHeader({ device: { ...base.device, renderer: 'unknown' } }),
      },
      {
        expectedCode: 'emulator_software_renderer',
        before: makeHeader({ device: { ...base.device, renderer: 'software' } }),
        after: makeHeader({ device: { ...base.device, renderer: 'software' } }),
      },
      {
        expectedCode: 'different_sdk_version',
        before: base,
        after: makeHeader({ app: { ...base.app, sdkVersion: '0.13.0' } }),
      },
      {
        expectedCode: 'different_sdk_options',
        before: base,
        after: makeHeader({
          app: {
            ...base.app,
            sdkOptions: { ...DEFAULT_SDK_OPTIONS, stallThresholdMs: 250, strictMode: true },
          },
        }),
      },
      {
        expectedCode: 'different_build_type',
        before: base,
        after: makeHeader({ app: { ...base.app, debuggable: false } }),
      },
      {
        expectedCode: 'different_network_type',
        before: base,
        after: makeHeader({ network: { ...base.network, type: 'cellular' } }),
      },
      {
        expectedCode: 'different_network_mocks',
        before: base,
        after: makeHeader({ network: { ...base.network, mocksActive: true } }),
      },
    ];

    const seen = new Set<string>();
    for (const c of cases) {
      const res = checkSessionHeaderComparability(c.before, c.after);
      expect(res.comparable).toBe(false);
      expect(res.statusLabel).toBe(NOT_COMPARABLE);
      expect(res.reasons.map((r) => r.code)).toContain(c.expectedCode);
      seen.add(c.expectedCode);
    }
    expect([...seen].sort()).toEqual([...COMPARABILITY_REASON_CODES].sort());

    // Null/unknown metadata fields must NEVER match as comparable
    const nullNetA = makeHeader({ network: { type: null, mocksActive: false } });
    const nullNetB = makeHeader({ network: { type: null, mocksActive: false } });
    expect(checkSessionHeaderComparability(nullNetA, nullNetB).reasons.map((r) => r.code)).toContain(
      'different_network_type',
    );

    const nullBuildA = makeHeader({ app: { ...base.app, debuggable: null } });
    const nullBuildB = makeHeader({ app: { ...base.app, debuggable: null } });
    expect(checkSessionHeaderComparability(nullBuildA, nullBuildB).reasons.map((r) => r.code)).toContain(
      'different_build_type',
    );

    const nullModelA = makeHeader({ device: { ...base.device, model: null } });
    const nullModelB = makeHeader({ device: { ...base.device, model: null } });
    expect(checkSessionHeaderComparability(nullModelA, nullModelB).reasons.map((r) => r.code)).toContain(
      'different_device_model',
    );

    const nullApiA = makeHeader({ device: { ...base.device, apiLevel: null } });
    const nullApiB = makeHeader({ device: { ...base.device, apiLevel: null } });
    expect(checkSessionHeaderComparability(nullApiA, nullApiB).reasons.map((r) => r.code)).toContain(
      'different_api_level',
    );

    const adbOnly = makeHeader({
      app: { ...base.app, sdkVersion: null, sdkOptions: null },
    });
    const sdkVsAdb = checkSessionHeaderComparability(base, adbOnly).reasons.map((r) => r.code);
    expect(sdkVsAdb).toContain('different_sdk_version');
    expect(sdkVsAdb).toContain('different_sdk_options');

    // Multi-mismatch returns all failing reasons together
    const multiBefore = makeHeader();
    const multiAfter = makeHeader({
      app: {
        packageName: 'com.example.other',
        versionName: '3.0.0',
        versionCode: 30_000,
        debuggable: false,
        sdkVersion: '0.15.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS, inflateTracking: false },
      },
      device: {
        model: 'Galaxy S25',
        apiLevel: 36,
        emulator: false,
        renderer: null,
        refreshRateHz: 120,
        cores: 8,
      },
      network: {
        type: 'none',
        mocksActive: true,
      },
    });
    const multiRes = checkSessionHeaderComparability(multiBefore, multiAfter);
    expect(multiRes.comparable).toBe(false);
    expect(multiRes.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining([
        'different_package',
        'emulator_vs_physical',
        'different_device_model',
        'different_api_level',
        'different_sdk_version',
        'different_sdk_options',
        'different_build_type',
        'different_network_type',
        'different_network_mocks',
      ]),
    );
  });

  it('keeps non-blocking notices informative without failing comparability', () => {
    const before = makeSession({
      header: makeHeader({
        endedAt: 1_765_620_060_000,
        status: 'complete',
        app: { ...makeHeader().app, versionName: '2.4.0', versionCode: 20_400 },
        device: { ...makeHeader().device, refreshRateHz: 60 },
        privacy: { storageRead: true, networkBodies: false },
      }),
    });
    const after = makeSession({
      header: makeHeader({
        endedAt: 1_765_620_180_000,
        status: 'interrupted',
        app: { ...makeHeader().app, versionName: '2.5.0', versionCode: 20_500 },
        device: { ...makeHeader().device, refreshRateHz: 120 },
        privacy: { storageRead: false, networkBodies: true },
      }),
      truncations: [
        {
          type: 'truncated',
          reason: 'max_visits',
          atMs: 50_000,
          limit: 10_000,
          limitKind: 'count',
        },
      ],
    });

    const res = checkSessionComparability(before, after);
    expect(res.comparable).toBe(true);
    expect(res.statusLabel).toBe(COMPARABLE_LABEL);
    expect(res.notices.map((n) => n.code)).toEqual(
      expect.arrayContaining([
        'different_app_version',
        'different_refresh_rate',
        'duration_skew',
        'permissions_mismatch',
        'session_incomplete',
        'data_truncated',
      ]),
    );
  });

  it('counts late_spans_dropped markers as data_truncated in Compare while clean grace-attached sessions stay untagged', () => {
    const screen = 'activity:com.example.shop.CatalogActivity:Catalog';
    const cleanBefore = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 1),
      truncations: [],
    });
    const cleanAfter = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 10),
      truncations: [],
    });

    const cleanComp = checkSessionComparability(cleanBefore, cleanAfter);
    expect(cleanComp.comparable).toBe(true);
    expect(cleanComp.notices.some((n) => n.code === 'data_truncated')).toBe(false);

    const droppedBefore = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 1),
      truncations: [
        {
          type: 'truncated',
          reason: 'late_spans_dropped',
          atMs: 5_000,
          limit: 32,
          limitKind: 'count',
          dropped: 4,
        },
      ],
    });
    const droppedAfter = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 10),
      truncations: [
        {
          type: 'truncated',
          reason: 'late_spans_dropped',
          atMs: 7_000,
          limit: 32,
          limitKind: 'count',
          dropped: 2,
        },
      ],
    });

    const comparability = checkSessionComparability(droppedBefore, droppedAfter);
    expect(comparability.comparable).toBe(true);
    expect(comparability.notices.find((n) => n.code === 'data_truncated')).toMatchObject({
      code: 'data_truncated',
      beforeValue: '1 marker(s)',
      afterValue: '1 marker(s)',
    });

    const compared = compareRecordedSessions(droppedBefore, droppedAfter);
    expect(compared.comparability.notices.find((n) => n.code === 'data_truncated')).toMatchObject({
      beforeValue: '1 marker(s)',
      afterValue: '1 marker(s)',
    });

    const withCombinedTruncation = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 20),
      truncations: [
        {
          type: 'truncated',
          reason: 'late_spans_dropped',
          atMs: 5_000,
          limit: 32,
          limitKind: 'count',
          dropped: 4,
        },
        {
          type: 'truncated',
          reason: 'max_visits',
          atMs: 9_000,
          limit: 10_000,
          limitKind: 'count',
        },
      ],
    });
    const boundedNotice = checkSessionComparability(cleanBefore, withCombinedTruncation).notices.find(
      (n) => n.code === 'data_truncated',
    );
    expect(boundedNotice).toMatchObject({
      code: 'data_truncated',
      beforeValue: 'complete',
      afterValue: '2 marker(s)',
    });
  });
});

describe('Reports R2 session comparison deadbands and 3-visit rule', () => {
  it('enforces the 3-visit minimum per side and missing-data rules', () => {
    const screen = 'activity:com.example.shop.CatalogActivity:Catalog';

    // 2 ready visits + 1 null ready visit = 2 ready visits -> Not enough data
    const twoReady = makeSession({
      visits: makeVisitsForMedians(screen, [500, 500, null]),
    });
    const threeReady = makeSession({
      visits: makeVisitsForMedians(screen, [900, 900, 900]),
    });

    const cmp = compareRecordedSessions(twoReady, threeReady);
    expect(cmp.comparability.comparable).toBe(true);
    expect(cmp.screens[0]?.verdict).toBe('not_enough_data');
    expect(cmp.screens[0]?.verdictLabel).toBe(NOT_ENOUGH_DATA);
    expect(cmp.screens[0]?.deltaMedianMs).toBe(400);
    expect(cmp.verdict.outcome).toBe('not_enough_data');
    expect(cmp.verdict.label).toBe(NOT_ENOUGH_DATA);

    // 0 ready visits on one side -> Not available yet
    const zeroReady = makeSession({
      visits: makeVisitsForMedians(screen, [null, null, null]),
    });
    const cmpMissing = compareRecordedSessions(zeroReady, threeReady);
    expect(cmpMissing.screens[0]?.verdict).toBe('not_available');
    expect(cmpMissing.screens[0]?.verdictLabel).toBe(NOT_AVAILABLE_YET);
    expect(cmpMissing.screens[0]?.deltaMedianMs).toBeNull();
  });

  it('applies |delta| < max(100 ms, 10%) deadband cleanly for small, large, and zero baselines', () => {
    const screenSmall = 'activity:com.example.shop.Small:Small';
    const screenLarge = 'activity:com.example.shop.Large:Large';
    const screenZero = 'activity:com.example.shop.Zero:Zero';

    expect(isWithinTimeToReadyDeadband(500, 599)).toBe(true);
    expect(isWithinTimeToReadyDeadband(500, 401)).toBe(true);
    expect(isWithinTimeToReadyDeadband(500, 600)).toBe(false);
    expect(isWithinTimeToReadyDeadband(500, 400)).toBe(false);

    expect(isWithinTimeToReadyDeadband(2_000, 2_199)).toBe(true);
    expect(isWithinTimeToReadyDeadband(2_000, 1_801)).toBe(true);
    expect(isWithinTimeToReadyDeadband(2_000, 2_200)).toBe(false);
    expect(isWithinTimeToReadyDeadband(2_000, 1_800)).toBe(false);

    const before = makeSession({
      visits: [
        ...makeVisitsForMedians(screenSmall, [500, 500, 500], 1),
        ...makeVisitsForMedians(screenLarge, [2_000, 2_000, 2_000], 10),
        ...makeVisitsForMedians(screenZero, [0, 0, 0], 20),
      ],
    });
    const afterWithin = makeSession({
      visits: [
        ...makeVisitsForMedians(screenSmall, [599, 599, 599], 1),
        ...makeVisitsForMedians(screenLarge, [1_801, 1_801, 1_801], 10),
        ...makeVisitsForMedians(screenZero, [99, 99, 99], 20),
      ],
    });

    const unchangedCmp = compareRecordedSessions(before, afterWithin);
    for (const row of unchangedCmp.screens) {
      expect(row.verdict).toBe('no_real_change');
      expect(row.verdictLabel).toBe(NO_REAL_CHANGE);
    }
    expect(unchangedCmp.verdict.outcome).toBe('no_real_change');
    expect(unchangedCmp.verdict.label).toBe(NO_REAL_CHANGE);
    expect(unchangedCmp.screens.find((s) => s.screenKey === screenZero)?.deltaPercent).toBeNull();

    const afterOutside = makeSession({
      visits: [
        ...makeVisitsForMedians(screenSmall, [400, 400, 400], 1), // -100 ms -> faster
        ...makeVisitsForMedians(screenLarge, [2_200, 2_200, 2_200], 10), // +200 ms -> slower
        ...makeVisitsForMedians(screenZero, [100, 100, 100], 20), // +100 ms -> slower
      ],
    });

    const outsideCmp = compareRecordedSessions(before, afterOutside);
    const byKey = new Map(outsideCmp.screens.map((s) => [s.screenKey, s]));
    expect(byKey.get(screenSmall)?.verdict).toBe('faster');
    expect(byKey.get(screenSmall)?.verdictLabel).toBe('Faster');
    expect(byKey.get(screenLarge)?.verdict).toBe('slower');
    expect(byKey.get(screenLarge)?.verdictLabel).toBe('Slower');
    expect(byKey.get(screenZero)?.verdict).toBe('slower');
    expect(outsideCmp.verdict.outcome).toBe('mixed');
  });

  it('ports PR #142 metric deadbands and refuses per-screen verdicts, counts, or drivers for Not comparable sessions', () => {
    // Failure counts have no relative-% deadband: 100 -> 101 is always regressed
    const countDelta = computeMetricDelta(100, 101, 'lower_is_better', METRIC_DEADBANDS.failureCount);
    expect(countDelta.direction).toBe('regressed');

    // Latency deadband: 5 ms hard floor, 5% / 25 ms soft cap
    expect(computeMetricDelta(1_000, 1_020, 'lower_is_better', METRIC_DEADBANDS.latencyMs).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(1_000, 1_025, 'lower_is_better', METRIC_DEADBANDS.latencyMs).direction).toBe(
      'regressed',
    );

    const screen = 'activity:com.example.shop.CatalogActivity:Catalog';
    const before = makeSession({
      header: makeHeader({ network: { type: 'wifi', mocksActive: false } }),
      visits: makeVisitsForMedians(screen, [1_600, 1_600, 1_600], 1, {
        breakdown: {
          api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
          main_thread: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' },
        },
      }),
      startups: [makeStartup(0, { launchType: 'cold', ttidMs: 1_500 })],
      crashes: [],
    });
    const after = makeSession({
      header: makeHeader({ network: { type: 'cellular', mocksActive: false } }),
      visits: makeVisitsForMedians(screen, [900, 900, 900], 1, {
        breakdown: {
          api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
          main_thread: { waitingMs: 250, parallelMs: 0, confidence: 'approximate' },
        },
      }),
      startups: [makeStartup(0, { launchType: 'cold', ttidMs: 800 })],
      crashes: [{ type: 'crash', atMs: 5_000, screen }],
    });

    const cmp = compareRecordedSessions(before, after);
    expect(cmp.comparability.comparable).toBe(false);
    expect(cmp.verdict.outcome).toBe('not_comparable');
    expect(cmp.verdict.label).toBe(NOT_COMPARABLE);
    expect(cmp.screens[0]?.verdict).toBe('not_comparable');
    expect(cmp.screens[0]?.verdictLabel).toBe(NOT_COMPARABLE);
    expect(cmp.screens[0]?.deltaMedianMs).toBeNull();
    expect(cmp.screens[0]?.deltaPercent).toBeNull();
    expect(cmp.screens[0]?.deadbandMs).toBeNull();
    expect(cmp.screens[0]?.whyChanged).toEqual([]);
    expect(cmp.screens[0]?.before?.medianTimeToReadyMs).toBe(1_600);
    expect(cmp.screens[0]?.after?.medianTimeToReadyMs).toBe(900);
    expect(cmp.pairedSummary).toEqual({
      pairedCount: 1,
      beforeOnlyCount: 0,
      afterOnlyCount: 0,
      fasterCount: 0,
      slowerCount: 0,
      noRealChangeCount: 0,
      notEnoughDataCount: 0,
      notAvailableCount: 0,
      notComparableCount: 1,
    });
    expect(cmp.measuredDrivers).toEqual([]);
    expect(cmp.suspectedDrivers).toEqual([]);
    expect(cmp.startupDeltas.cold).toMatchObject({
      before: 1_500,
      after: 800,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
    });
    expect(cmp.crashCountDelta).toMatchObject({
      before: 0,
      after: 1,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
    });
  });

  it('requires both sides to have MEASURED time-to-ready and a recorded waiting breakdown for MEASURED drivers', () => {
    const screen = 'activity:com.example.shop.CatalogActivity:Catalog';

    // Side missing breakdown + approximate TTR vs measured api 400 ms -> SUSPECTED with confirm note
    const approxNoBreakdown = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 1, {
        timeToReadyConfidence: 'approximate',
        breakdown: {},
      }),
    });
    const measuredApi = makeSession({
      visits: makeVisitsForMedians(screen, [1_100, 1_100, 1_100], 1, {
        timeToReadyConfidence: 'measured',
        breakdown: {
          api: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });
    const cmpApprox = compareRecordedSessions(approxNoBreakdown, measuredApi);
    expect(cmpApprox.screens[0]?.verdict).toBe('slower');
    expect(cmpApprox.measuredDrivers).toEqual([]);
    expect(cmpApprox.suspectedDrivers).toHaveLength(1);
    expect(cmpApprox.suspectedDrivers[0]).toMatchObject({
      category: 'api',
      evidence: 'SUSPECTED',
    });
    expect(cmpApprox.suspectedDrivers[0]?.confirmNote).toBeTruthy();

    // Even with measured TTR, a side with no recorded waiting breakdown cannot make a new driver MEASURED
    const measuredNoBreakdown = makeSession({
      visits: makeVisitsForMedians(screen, [600, 600, 600], 1, {
        timeToReadyConfidence: 'measured',
        breakdown: {},
      }),
    });
    const cmpMissingSide = compareRecordedSessions(measuredNoBreakdown, measuredApi);
    expect(cmpMissingSide.measuredDrivers).toEqual([]);
    expect(cmpMissingSide.suspectedDrivers[0]?.evidence).toBe('SUSPECTED');
    expect(cmpMissingSide.suspectedDrivers[0]?.confirmNote).toBeTruthy();

    // When both sides have measured TTR and recorded measured breakdowns, removing a measured cost is MEASURED
    const beforeWithApi = makeSession({
      visits: makeVisitsForMedians(screen, [1_600, 1_600, 1_600], 1, {
        timeToReadyConfidence: 'measured',
        breakdown: {
          api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });
    const afterApiRemoved = makeSession({
      visits: makeVisitsForMedians(screen, [700, 700, 700], 1, {
        timeToReadyConfidence: 'measured',
        breakdown: {
          db: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });
    const cmpMeasured = compareRecordedSessions(beforeWithApi, afterApiRemoved);
    expect(cmpMeasured.screens[0]?.verdict).toBe('faster');
    expect(cmpMeasured.measuredDrivers).toHaveLength(1);
    expect(cmpMeasured.measuredDrivers[0]).toMatchObject({
      category: 'api',
      evidence: 'MEASURED',
      confirmNote: null,
      deltaWaitingMs: -900,
    });
  });

  it('downgrades comparison drivers to SUSPECTED when a side has mixed or omitted timeToReadyConfidence', () => {
    const screen = 'activity:com.example.shop.CatalogActivity:Catalog';

    // Mixed approximate + measured visits: db entry is MEASURED, but timeToReadyEvidence is SUSPECTED
    const mixedBefore = makeSession({
      visits: [
        makeVisit(1, screen, {
          enterMs: 2_000,
          exitMs: 3_000,
          timeToReadyMs: 600,
          timeToReadyConfidence: 'measured',
          breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        }),
        makeVisit(2, screen, {
          enterMs: 4_000,
          exitMs: 5_000,
          timeToReadyMs: 600,
          timeToReadyConfidence: 'measured',
          breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        }),
        makeVisit(3, screen, {
          enterMs: 6_000,
          exitMs: 7_000,
          timeToReadyMs: 600,
          timeToReadyConfidence: 'approximate',
          breakdown: {},
        }),
      ],
    });
    const measuredAfter = makeSession({
      visits: makeVisitsForMedians(screen, [1_100, 1_100, 1_100], 10, {
        timeToReadyConfidence: 'measured',
        breakdown: {
          db: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
          api: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });

    const cmpMixed = compareRecordedSessions(mixedBefore, measuredAfter);
    expect(cmpMixed.screens[0]?.verdict).toBe('slower');
    expect(cmpMixed.measuredDrivers).toEqual([]);
    expect(cmpMixed.suspectedDrivers).toHaveLength(1);
    expect(cmpMixed.suspectedDrivers[0]).toMatchObject({
      category: 'api',
      evidence: 'SUSPECTED',
    });
    expect(cmpMixed.suspectedDrivers[0]?.confirmNote).toBeTruthy();

    // Omitted (undefined) timeToReadyConfidence: breakdown entry is MEASURED, timeToReadyEvidence is SUSPECTED
    const omittedBefore = makeSession({
      visits: makeVisitsForMedians(screen, [1_600, 1_600, 1_600], 1, {
        timeToReadyConfidence: undefined,
        breakdown: {
          api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });
    const measuredFasterAfter = makeSession({
      visits: makeVisitsForMedians(screen, [900, 900, 900], 10, {
        timeToReadyConfidence: 'measured',
        breakdown: {
          api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
        },
      }),
    });

    const cmpOmitted = compareRecordedSessions(omittedBefore, measuredFasterAfter);
    expect(cmpOmitted.screens[0]?.verdict).toBe('faster');
    expect(cmpOmitted.measuredDrivers).toEqual([]);
    expect(cmpOmitted.suspectedDrivers).toHaveLength(1);
    expect(cmpOmitted.suspectedDrivers[0]).toMatchObject({
      category: 'api',
      evidence: 'SUSPECTED',
    });
    expect(cmpOmitted.suspectedDrivers[0]?.confirmNote).toBeTruthy();
  });

  it('promotes why-it-changed drivers only for screens with a real change (faster or slower)', () => {
    const noChangeKey = 'activity:com.example.shop.NoChange:NoChange';
    const tooFewKey = 'activity:com.example.shop.TooFew:TooFew';
    const changedKey = 'activity:com.example.shop.Changed:Changed';

    const before = makeSession({
      visits: [
        ...makeVisitsForMedians(noChangeKey, [1_000, 1_000, 1_000], 1, {
          breakdown: { api: { waitingMs: 200, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(tooFewKey, [1_600, 1_600], 10, {
          breakdown: { db: { waitingMs: 800, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(changedKey, [1_600, 1_600, 1_600], 20, {
          breakdown: {
            api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
            main_thread: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' },
          },
        }),
      ],
    });
    const after = makeSession({
      visits: [
        ...makeVisitsForMedians(noChangeKey, [1_050, 1_050, 1_050], 1, {
          breakdown: { api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(tooFewKey, [900, 900], 10, {
          breakdown: { db: { waitingMs: 200, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(changedKey, [900, 900, 900], 20, {
          breakdown: {
            api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
            main_thread: { waitingMs: 250, parallelMs: 0, confidence: 'approximate' },
          },
        }),
      ],
    });

    const cmp = compareRecordedSessions(before, after);
    const byKey = new Map(cmp.screens.map((s) => [s.screenKey, s]));
    expect(byKey.get(noChangeKey)?.verdict).toBe('no_real_change');
    expect(byKey.get(noChangeKey)?.whyChanged).toEqual([]);
    expect(byKey.get(tooFewKey)?.verdict).toBe('not_enough_data');
    expect(byKey.get(tooFewKey)?.whyChanged).toEqual([]);
    expect(byKey.get(changedKey)?.verdict).toBe('faster');
    expect(byKey.get(changedKey)?.whyChanged.map((d) => d.category)).toEqual(['api', 'main_thread']);

    expect(cmp.measuredDrivers).toHaveLength(1);
    expect(cmp.measuredDrivers[0]).toMatchObject({ screenKey: changedKey, category: 'api' });
    expect(cmp.suspectedDrivers).toHaveLength(1);
    expect(cmp.suspectedDrivers[0]).toMatchObject({ screenKey: changedKey, category: 'main_thread' });
  });
});

describe('Reports R2 golden fixture, empty/unknown sessions, and determinism', () => {
  it('analyzes protocol/fixtures/recorded-session-v1.jsonl deterministically without mutating inputs', () => {
    const raw = readFileSync(new URL('../fixtures/recorded-session-v1.jsonl', import.meta.url), 'utf8');
    const parsed = parseRecordedSessionJsonl(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const snapshotCopy = structuredClone(parsed.value);
    const first = analyzeRecordedSession(parsed.value);
    const second = analyzeRecordedSession(parsed.value);

    expect(first).toEqual(second);
    expect(parsed.value).toEqual(snapshotCopy);

    expect(first.metadata.durationMs).toBe(45_000);
    expect(first.metadata.networkTypeLabel).toBe('Wi-Fi');
    expect(first.metadata.buildTypeLabel).toBe('Debuggable');
    expect(first.screens).toHaveLength(1);

    const catalog = first.screens[0]!;
    expect(catalog.visitCount).toBe(2);
    expect(catalog.medianTimeToReadyMs).toBe(1_230); // (1620 + 840) / 2
    expect(catalog.meanTimeToReadyMs).toBe(1_230);
    expect(catalog.slowVisitCount).toBe(1);
    expect(catalog.status).toBe('sometimes_slow');
    expect(catalog.statusLabel).toBe('Sometimes slow');
    expect(catalog.userTimeLostMs).toBe(620); // max(0, 1620-1000) + max(0, 840-1000)
    expect(catalog.biggestTimeCost?.category).toBe('api');
    expect(catalog.biggestTimeCost?.evidence).toBe('MEASURED');
    expect(catalog.biggestTimeCost?.confirmNote).toBeNull();
    expect(catalog.breakdown.find((b) => b.category === 'main_thread')?.evidence).toBe('SUSPECTED');
    expect(catalog.breakdown.find((b) => b.category === 'db')?.evidence).toBe('SUSPECTED');
    expect(catalog.detailVisitIds).toEqual({ slowest: 1, median: 2 });

    expect(first.overallStatus).toBe('sometimes_slow');
    expect(first.tiles.slowestScreen.status).toBe('sometimes_slow');
    expect(first.headline).toBe('Catalog is slow on 1 of 2 visits. Recorded 1 crash and 1 ANR.');
    expect(first.startups.primary?.launchType).toBe('cold');
    expect(first.startups.primary?.medianTtidMs).toBe(640);
    expect(first.startups.primary?.status).toBe('ok');
    expect(first.crashesCount).toBe(1);
    expect(first.anrsCount).toBe(1);
    expect(first.truncations).toHaveLength(1);
    expect(first.findings).toHaveLength(1);
    expect(first.findings[0]?.status).toBe('sometimes_slow');
    expect(first.findings[0]?.timeLostMs).toBe(620);
    expect(first.findings[0]?.evidence).toBe('MEASURED');
    expect(first.findings[0]?.confirmNote).toBeNull();
  });

  it('keeps protocol/src/reports/analysis free of Date.now(), Math.random(), localeCompare, and non-deterministic I/O', () => {
    const dir = new URL('../src/reports/analysis/', import.meta.url);
    for (const file of readdirSync(dir)) {
      const rawSource = readFileSync(new URL(file, dir), 'utf8');
      const codeOnly = rawSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(codeOnly, file).not.toMatch(/\bDate\.now\s*\(/);
      expect(codeOnly, file).not.toMatch(/\bMath\.random\s*\(/);
      expect(codeOnly, file).not.toMatch(/\bperformance\.now\s*\(/);
      expect(codeOnly, file).not.toMatch(/\blocaleCompare\b/);
    }
  });

  it('surfaces Not available yet cleanly for empty or all-null session metadata and metrics', () => {
    const empty = makeSession({
      header: makeHeader({
        endedAt: null,
        status: 'recording',
        app: {
          packageName: 'com.example.shop',
          versionName: null,
          versionCode: null,
          debuggable: null,
          sdkVersion: null,
          sdkOptions: null,
        },
        device: {
          model: null,
          apiLevel: null,
          emulator: false,
          renderer: null,
          refreshRateHz: null,
          cores: null,
        },
        network: {
          type: null,
          mocksActive: false,
        },
      }),
    });

    const report = analyzeRecordedSession(empty);
    expect(report.metadata.versionLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.metadata.buildTypeLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.metadata.deviceModelLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.metadata.apiLevelLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.metadata.networkTypeLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.tiles.slowestScreen.label).toBe(NOT_AVAILABLE_YET);
    expect(report.tiles.typicalTimeToReady.valueLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.tiles.startup.valueLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.tiles.lateFrames.valueLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.tiles.lateFrames.status).toBe('unavailable');
    expect(report.tiles.lateFrames.statusLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.overallStatus).toBe('unavailable');
    expect(report.overallStatusLabel).toBe(NOT_AVAILABLE_YET);
    expect(report.findings).toEqual([]);
  });

  it('reports only measured dimensions in the session headline instead of guessing OK for missing data', () => {
    const startupOnly = makeSession({
      visits: [
        makeVisit(1, 'activity:com.example.shop.Home:Home', {
          timeToReadyMs: null,
          exitMs: null,
          ongoing: true,
        }),
      ],
      startups: [makeStartup(0, { launchType: 'cold', ttidMs: 900 })],
    });
    const startupOnlyReport = analyzeRecordedSession(startupOnly);
    expect(startupOnlyReport.headline).toContain('Screen time-to-ready data is not available yet');
    expect(startupOnlyReport.headline).not.toContain('Recorded screens and startups stayed');

    const screensOnly = makeSession({
      visits: [makeVisit(1, 'activity:com.example.shop.Home:Home', { timeToReadyMs: 500 })],
      startups: [],
    });
    const screensOnlyReport = analyzeRecordedSession(screensOnly);
    expect(screensOnlyReport.headline).toContain('Recorded screens stayed within default thresholds');
    expect(screensOnlyReport.headline).toContain('Startup timing data is not available yet');
    expect(screensOnlyReport.headline).not.toContain('Recorded screens and startups stayed');
  });

  it('pairs the startup Overview tile status with the displayed launch type rather than mixing types', () => {
    const mixedStartups = makeSession({
      visits: [makeVisit(1, 'activity:com.example.shop.Home:Home', { timeToReadyMs: 420 })],
      startups: [
        makeStartup(0, { launchType: 'cold', ttidMs: 1_000 }), // OK
        makeStartup(10_000, { launchType: 'hot', ttidMs: 2_000 }), // Slow (>= 1500)
      ],
    });
    const report = analyzeRecordedSession(mixedStartups);
    expect(report.tiles.startup).toEqual({
      launchType: 'cold',
      launchTypeLabel: 'Cold',
      ttidMs: 1_000,
      valueLabel: '1.00 s',
      status: 'ok',
      statusLabel: 'OK',
    });
    expect(report.startups.worstStatus).toBe('slow');
    expect(report.overallStatus).toBe('slow');
    expect(report.findings[0]?.id).toBe('slow_startup:hot');

    const missingPrimaryTtid = makeSession({
      startups: [
        makeStartup(0, { launchType: 'cold', ttidMs: null, ttfdMs: 6_500 }),
        makeStartup(10_000, { launchType: 'warm', ttidMs: 2_500 }),
      ],
    });
    const missingPrimaryReport = analyzeRecordedSession(missingPrimaryTtid);
    expect(missingPrimaryReport.tiles.startup).toEqual({
      launchType: 'cold',
      launchTypeLabel: 'Cold',
      ttidMs: null,
      valueLabel: NOT_AVAILABLE_YET,
      status: 'unavailable',
      statusLabel: NOT_AVAILABLE_YET,
    });
  });

  it('orders tie-breaks by UTF-16 code point rather than host ICU locale', () => {
    // Under English ICU localeCompare, 'a' sorts before 'B'; under code-point order, 'B' (66) < 'a' (97).
    const lowerA = 'activity:com.example.shop.a:a';
    const upperB = 'activity:com.example.shop.B:B';

    const before = makeSession({
      visits: [
        ...makeVisitsForMedians(lowerA, [1_200, 1_200, 1_200], 1, {
          label: 'a',
          breakdown: { api: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(upperB, [1_200, 1_200, 1_200], 10, {
          label: 'B',
          breakdown: { api: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
        }),
      ],
    });
    const after = makeSession({
      visits: [
        ...makeVisitsForMedians(lowerA, [1_600, 1_600, 1_600], 1, {
          label: 'a',
          breakdown: { api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(upperB, [1_600, 1_600, 1_600], 10, {
          label: 'B',
          breakdown: { api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' } },
        }),
      ],
    });

    const report = analyzeRecordedSession(before);
    expect(report.screens.map((s) => s.screenKey)).toEqual([upperB, lowerA]);
    expect(report.findings.map((f) => f.screenKey)).toEqual([upperB, lowerA]);

    const cmp = compareRecordedSessions(before, after);
    expect(cmp.screens.map((s) => s.screenKey)).toEqual([upperB, lowerA]);
    expect(cmp.measuredDrivers.map((d) => d.screenKey)).toEqual([upperB, lowerA]);
  });

  it('derives lateFrames tile status in R2 from overall percentage across 0%, 4.9%, 5%, 10%, 10.1%, 50% evenly spread, and clustered sessions', () => {
    const screenKey = 'activity:com.example.shop.Home:Home';
    const noFrames = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, screenKey, { timeToReadyMs: 500, frames: { total: 0, late: 0, frozen: 0 } })],
      }),
    );
    expect(noFrames.tiles.lateFrames.status).toBe('unavailable');
    expect(noFrames.tiles.lateFrames.statusLabel).toBe(NOT_AVAILABLE_YET);

    const analyzeUniformPercent = (latePerMinute: number, totalPerMinute: number) =>
      analyzeRecordedSession(
        makeSession({
          visits: [makeVisit(1, screenKey, { enterMs: 5_000, timeToReadyMs: 500 })],
          buckets: [
            makeBucket(0, {
              frames: { total: totalPerMinute, late: latePerMinute, frozen: 0 },
              screen: screenKey,
            }),
            makeBucket(60_000, {
              frames: { total: totalPerMinute, late: latePerMinute, frozen: 0 },
              screen: 'activity:Other:Other',
            }),
          ],
        }),
      );

    // 0% (0 / 2000), 4.9% (98 / 2000) -> OK
    const zeroPct = analyzeUniformPercent(0, 1_000);
    expect(zeroPct.lateFrameClusters).toEqual([]);
    expect(zeroPct.tiles.lateFrames.latePercent).toBe(0);
    expect(zeroPct.tiles.lateFrames.status).toBe('ok');
    expect(zeroPct.tiles.lateFrames.statusLabel).toBe('OK');

    const fourPointNinePct = analyzeUniformPercent(49, 1_000);
    expect(fourPointNinePct.lateFrameClusters).toEqual([]);
    expect(fourPointNinePct.tiles.lateFrames.latePercent).toBe(4.9);
    expect(fourPointNinePct.tiles.lateFrames.status).toBe('ok');
    expect(fourPointNinePct.tiles.lateFrames.statusLabel).toBe('OK');

    // 5% (100 / 2000), 10% (200 / 2000) -> A bit slow
    const fivePct = analyzeUniformPercent(50, 1_000);
    expect(fivePct.lateFrameClusters).toEqual([]);
    expect(fivePct.tiles.lateFrames.latePercent).toBe(5);
    expect(fivePct.tiles.lateFrames.status).toBe('a_bit_slow');
    expect(fivePct.tiles.lateFrames.statusLabel).toBe('A bit slow');

    const tenPct = analyzeUniformPercent(100, 1_000);
    expect(tenPct.lateFrameClusters).toEqual([]);
    expect(tenPct.tiles.lateFrames.latePercent).toBe(10);
    expect(tenPct.tiles.lateFrames.status).toBe('a_bit_slow');
    expect(tenPct.tiles.lateFrames.statusLabel).toBe('A bit slow');

    // 10.1% (202 / 2000), 50% evenly spread (1000 / 2000) -> Slow even with zero clusters
    const tenPointOnePct = analyzeUniformPercent(101, 1_000);
    expect(tenPointOnePct.lateFrameClusters).toEqual([]);
    expect(tenPointOnePct.tiles.lateFrames.latePercent).toBe(10.1);
    expect(tenPointOnePct.tiles.lateFrames.status).toBe('slow');
    expect(tenPointOnePct.tiles.lateFrames.statusLabel).toBe('Slow');

    const fiftyPctEven = analyzeUniformPercent(500, 1_000);
    expect(fiftyPctEven.lateFrameClusters).toEqual([]);
    expect(fiftyPctEven.tiles.lateFrames.latePercent).toBe(50);
    expect(fiftyPctEven.tiles.lateFrames.status).toBe('slow');
    expect(fiftyPctEven.tiles.lateFrames.statusLabel).toBe('Slow');

    // Clustered around screen opens (< 5% overall) -> SUSPECTED cluster emitted, status remains OK
    const clusteredLowPct = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, screenKey, { enterMs: 5_000, timeToReadyMs: 500 })],
        buckets: [
          makeBucket(0, { frames: { total: 300, late: 14, frozen: 0 }, screen: screenKey }),
          makeBucket(60_000, { frames: { total: 300, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    expect(clusteredLowPct.lateFrameClusters.length).toBeGreaterThan(0);
    expect(clusteredLowPct.tiles.lateFrames.latePercent).toBeCloseTo((16 * 100) / 600, 5);
    expect(clusteredLowPct.tiles.lateFrames.status).toBe('ok');
    expect(clusteredLowPct.tiles.lateFrames.statusLabel).toBe('OK');

    // Clustered around screen opens (6% overall) -> SUSPECTED cluster emitted, status is A bit slow
    const clusteredMidPct = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, screenKey, { enterMs: 5_000, timeToReadyMs: 500 })],
        buckets: [
          makeBucket(0, { frames: { total: 300, late: 34, frozen: 0 }, screen: screenKey }),
          makeBucket(60_000, { frames: { total: 300, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    expect(clusteredMidPct.lateFrameClusters.length).toBeGreaterThan(0);
    expect(clusteredMidPct.tiles.lateFrames.latePercent).toBe(6);
    expect(clusteredMidPct.tiles.lateFrames.status).toBe('a_bit_slow');
    expect(clusteredMidPct.tiles.lateFrames.statusLabel).toBe('A bit slow');
  });
});

describe('Reports startups use one source per session', () => {
  /** One device launch as development builds stored it: am start + Displayed (adb) rows plus the SDK row. */
  function rawLaunch(
    atMs: number,
    adbTtidMs: number,
    sdkTtidMs: number,
    launchType: RecordedStartupRecord['launchType'] = 'cold',
  ): RecordedStartupRecord[] {
    return [
      makeStartup(atMs, { launchType, source: 'adb', ttidMs: adbTtidMs, ttfdMs: null, phases: [] }),
      makeStartup(atMs + 8, { launchType, source: 'adb', ttidMs: adbTtidMs, ttfdMs: null, phases: [] }),
      makeStartup(atMs + 160, { launchType, source: 'sdk', ttidMs: sdkTtidMs, ttfdMs: null }),
    ];
  }
  const adbRow = (atMs: number, overrides: Partial<RecordedStartupRecord> = {}): RecordedStartupRecord =>
    makeStartup(atMs, { source: 'adb', ttfdMs: null, phases: [], ...overrides });

  it('picks the SDK when the session has any SDK startup row, otherwise adb', () => {
    expect(sessionStartupSource([])).toBeNull();
    expect(sessionStartupSource([adbRow(0)])).toBe('adb');
    expect(sessionStartupSource([adbRow(0), makeStartup(50_000)])).toBe('sdk');
    expect(analyzeStartups([adbRow(0)]).source).toBe('adb');
  });

  it('counts only SDK launches, with SDK values, in a session with am start, Displayed and SDK rows', () => {
    const analysis = analyzeStartups([
      ...rawLaunch(842, 1_310, 1_107),
      ...rawLaunch(30_000, 1_290, 1_090),
      ...rawLaunch(60_000, 1_330, 1_120),
      adbRow(90_000, { launchType: 'warm', ttidMs: 420 }),
      makeStartup(90_050, { launchType: 'warm', ttidMs: 380, ttfdMs: null }),
    ]);

    expect(analysis.source).toBe('sdk');
    expect(analysis.totalCount).toBe(4);
    expect(analysis.runs.map((run) => run.source)).toEqual(['sdk', 'sdk', 'sdk', 'sdk']);
    expect(analysis.byType.cold).toMatchObject({ count: 3, measuredTtidCount: 3, medianTtidMs: 1_107 });
    expect(analysis.byType.warm).toMatchObject({ count: 1, medianTtidMs: 380 });
  });

  it('counts one cold launch once in an SDK session, however its adb rows are timed', () => {
    const analysis = analyzeStartups([
      ...rawLaunch(842, 1_310, 1_107),
      // An am start row stamped after a slow shell reply, overlapping nothing.
      adbRow(5_000, { launchType: 'cold', ttidMs: 1_310 }),
    ]);
    expect(analysis.totalCount).toBe(1);
    expect(analysis.byType.cold.medianTtidMs).toBe(1_107);
  });

  it('keeps two separate SDK launches 40 ms apart', () => {
    const analysis = analyzeStartups([
      makeStartup(1_002, { ttidMs: 1_107, ttfdMs: null }), // 1002..2109
      makeStartup(2_149, { launchType: 'hot', ttidMs: 60, ttfdMs: null }),
    ]);
    expect(analysis.totalCount).toBe(2);
    expect(analysis.byType.cold.count).toBe(1);
    expect(analysis.byType.hot.count).toBe(1);
  });

  it('does not count a launch only adb saw in an SDK session (documented limit)', () => {
    const analysis = analyzeStartups([
      makeStartup(0, { ttidMs: 1_000, ttfdMs: null }),
      makeStartup(30_000, { ttidMs: 1_100, ttfdMs: null }),
      // A launch before the SDK started: adb saw it, the SDK did not.
      adbRow(60_000, { ttidMs: 9_000 }),
    ]);
    expect(analysis.byType.cold).toMatchObject({
      count: 2,
      metricSource: 'sdk',
      medianTtidMs: 1_050,
      slowCount: 0,
    });
  });

  it('counts the rows of an adb-only session as recorded (the recorder already merged am start into Displayed)', () => {
    const analysis = analyzeStartups([
      adbRow(842, { ttidMs: 1_310 }),
      adbRow(5_000, { launchType: 'hot', ttidMs: 120 }),
      adbRow(6_000, { launchType: 'hot', ttidMs: null }),
    ]);
    expect(analysis.source).toBe('adb');
    expect(analysis.totalCount).toBe(3);
    expect(analysis.byType.cold).toMatchObject({ count: 1, medianTtidMs: 1_310, metricSource: 'adb' });
    expect(analysis.byType.hot).toMatchObject({ count: 2, measuredTtidCount: 1, medianTtidMs: 120 });
  });

  it('applies the same rule to an imported session with mixed rows', () => {
    const imported = makeSession({
      startups: [
        ...rawLaunch(842, 1_310, 1_107),
        adbRow(1_150, { launchType: 'hot', ttidMs: 60 }),
        ...rawLaunch(30_000, 1_290, 1_090),
        adbRow(60_000, { ttidMs: 1_500 }),
      ],
    });
    const report = analyzeRecordedSession(imported);
    expect(report.startups.source).toBe('sdk');
    expect(report.startups.totalCount).toBe(2);
    expect(report.startups.byType.hot.count).toBe(0);
    expect(report.tiles.startup.ttidMs).toBe(1_098.5);
  });

  it('counts a slow launch once in Findings time lost and catches asymmetric 3-launch bounds', () => {
    const report = analyzeRecordedSession(makeSession({ startups: rawLaunch(842, 6_300, 6_000) }));
    expect(report.startups.byType.cold.count).toBe(1);
    expect(report.startups.byType.cold.timeLostMs).toBe(1_000);
    expect(report.tiles.startup.ttidMs).toBe(6_000);
    const finding = report.findings.find((f) => f.id === 'slow_startup:cold');
    expect(finding?.timeLostMs).toBe(1_000);

    const launches = (count: number, ttidMs: number): RecordedStartupRecord[] =>
      Array.from({ length: count }, (_, idx) => makeStartup(idx * 30_000, { ttidMs, ttfdMs: null }));

    const twoVsThree = compareRecordedSessions(
      makeSession({ startups: launches(2, 1_500) }),
      makeSession({ startups: launches(3, 1_200) }),
    );
    expect(twoVsThree.startupDeltas.cold).toMatchObject({ delta: null, direction: 'not_enough_data' });

    const threeVsTwo = compareRecordedSessions(
      makeSession({ startups: launches(3, 1_500) }),
      makeSession({ startups: launches(2, 1_200) }),
    );
    expect(threeVsTwo.startupDeltas.cold).toMatchObject({ delta: null, direction: 'not_enough_data' });
  });

  it('gives "No real change" instead of "Faster -150 ms" for the device E2E sessions', () => {
    // Device E2E (PR #167): session 1 cold 1310/1310/1107 ms per launch vs session 2 1160/1160/1037 ms.
    const before = makeSession({
      startups: [
        ...rawLaunch(842, 1_310, 1_107),
        ...rawLaunch(30_000, 1_310, 1_107),
        ...rawLaunch(60_000, 1_310, 1_107),
      ],
    });
    const after = makeSession({
      startups: [
        ...rawLaunch(842, 1_160, 1_037),
        ...rawLaunch(30_000, 1_160, 1_037),
        ...rawLaunch(60_000, 1_160, 1_037),
      ],
    });
    const cmp = compareRecordedSessions(before, after);
    expect(cmp.comparability.comparable).toBe(true);
    expect(cmp.startupDeltas.cold).toMatchObject({
      before: 1_107,
      after: 1_037,
      delta: -70,
      direction: 'unchanged',
    });
  });

  it('gives "Not enough data" for one launch on each side', () => {
    const before = makeSession({ startups: rawLaunch(842, 1_310, 1_107) });
    const after = makeSession({ startups: rawLaunch(842, 1_700, 1_440) });
    const cmp = compareRecordedSessions(before, after);
    expect(cmp.comparability.comparable).toBe(true);
    expect(cmp.startupDeltas.cold).toMatchObject({
      before: 1_107,
      after: 1_440,
      delta: null,
      direction: 'not_enough_data',
    });
  });

  it('judges sample size first, then calls an SDK session and an adb session not comparable', () => {
    const sdkSide = makeSession({ startups: [makeStartup(100, { ttidMs: 1_000 })] });
    const adbSide = makeSession({ startups: [adbRow(100, { ttidMs: 1_050 })] });
    expect(compareRecordedSessions(sdkSide, adbSide).startupDeltas.cold).toMatchObject({
      delta: null,
      direction: 'not_enough_data',
    });

    const launches = (source: 'sdk' | 'adb', ttidMs: number): RecordedStartupRecord[] =>
      [0, 30_000, 60_000].map((atMs) => makeStartup(atMs, { source, ttidMs, ttfdMs: null }));
    const enough = compareRecordedSessions(
      makeSession({ startups: launches('sdk', 1_000) }),
      makeSession({ startups: launches('adb', 1_400) }),
    );
    expect(enough.comparability.comparable).toBe(true);
    expect(enough.startupDeltas.cold).toMatchObject({
      before: 1_000,
      after: 1_400,
      delta: null,
      direction: 'not_comparable',
    });
    expect(enough.startupSourceReason).toBe(
      'Different measurement source: app start was measured by the Lionscope SDK in the before session and by adb in the after session.',
    );
  });

  it('still reports Faster or Slower past the deadband with 3 launches per side', () => {
    const launches = (ttidMs: number): RecordedStartupRecord[] =>
      [0, 30_000, 60_000].map((atMs) => makeStartup(atMs, { ttidMs, ttfdMs: null }));
    const cmp = compareRecordedSessions(
      makeSession({ startups: launches(1_500) }),
      makeSession({ startups: launches(1_200) }),
    );
    expect(cmp.startupDeltas.cold).toMatchObject({ delta: -300, direction: 'improved' });
    expect(cmp.startupSourceReason).toBeNull();
  });
});

describe('Reports R12 time formatting helpers', () => {
  it('exposes the 0.1 s and 10 ms time formatting borders', () => {
    expect(TIME_FORMAT_SECONDS_FROM_MS).toBe(100);
    expect(TIME_FORMAT_WHOLE_MS_FROM_MS).toBe(10);
  });

  it('handles null, non-finite, zero, sub-10 ms, 0.1 s, and 1 s borders symmetrically', () => {
    expect(formatMsPlain(null)).toBe(NOT_AVAILABLE_YET);
    expect(formatMsPlain(undefined)).toBe(NOT_AVAILABLE_YET);
    expect(formatMsPlain(Number.NaN)).toBe(NOT_AVAILABLE_YET);
    expect(formatMsPlain(Number.POSITIVE_INFINITY)).toBe(NOT_AVAILABLE_YET);
    expect(formatMsPlain(null, { estimated: true })).toBe(NOT_AVAILABLE_YET);
    expect(formatReadyTimePlain(null, true)).toBe(NOT_AVAILABLE_YET);

    expect(formatMsPlain(0)).toBe('0 s');
    expect(formatMsPlain(-0)).toBe('0 s');
    expect(formatMsPlain(0.04)).toBe('0 s');
    expect(formatMsPlain(-0.04)).toBe('0 s');

    expect(formatMsPlain(0.05)).toBe('0.1 ms');
    expect(formatMsPlain(1)).toBe('1 ms');
    expect(formatMsPlain(1.4)).toBe('1.4 ms');
    expect(formatMsPlain(9.04)).toBe('9 ms');
    expect(formatMsPlain(9.94)).toBe('9.9 ms');
    expect(formatMsPlain(9.95)).toBe('10 ms');
    expect(formatMsPlain(10)).toBe('10 ms');
    expect(formatMsPlain(10.5)).toBe('11 ms');

    // 0.1 s border
    expect(formatMsPlain(99)).toBe('99 ms');
    expect(formatMsPlain(99.4)).toBe('99 ms');
    expect(formatMsPlain(99.49)).toBe('99 ms');
    expect(formatMsPlain(99.5)).toBe('0.10 s');
    expect(formatMsPlain(99.9)).toBe('0.10 s');
    expect(formatMsPlain(100)).toBe('0.10 s');
    expect(formatMsPlain(104)).toBe('0.10 s');
    expect(formatMsPlain(105)).toBe('0.11 s');
    expect(formatMsPlain(420)).toBe('0.42 s');

    // 1 s border
    expect(formatMsPlain(994)).toBe('0.99 s');
    expect(formatMsPlain(994.9)).toBe('0.99 s');
    expect(formatMsPlain(995)).toBe('1.00 s');
    expect(formatMsPlain(999)).toBe('1.00 s');
    expect(formatMsPlain(1_000)).toBe('1.00 s');
    expect(formatMsPlain(1_004)).toBe('1.00 s');
    expect(formatMsPlain(1_005)).toBe('1.01 s');
    expect(formatMsPlain(1_620)).toBe('1.62 s');

    // Symmetric negative formatting (Unicode minus U+2212)
    expect(formatMsPlain(-10.5)).toBe('−11 ms');
    expect(formatMsPlain(-99.4)).toBe('−99 ms');
    expect(formatMsPlain(-99.5)).toBe('−0.10 s');
    expect(formatMsPlain(-995)).toBe('−1.00 s');
  });

  it('formats signed deltas symmetrically across negative values, borders, and estimates', () => {
    expect(formatSignedDeltaPlain(null)).toBe(NOT_AVAILABLE_YET);
    expect(formatSignedDeltaPlain(undefined)).toBe(NOT_AVAILABLE_YET);
    expect(formatSignedDeltaPlain(Number.NaN)).toBe(NOT_AVAILABLE_YET);
    expect(formatSignedDeltaPlain(0)).toBe('0 s');
    expect(formatSignedDeltaPlain(-0.04)).toBe('0 s');
    expect(formatSignedDeltaPlain(0, { estimated: true })).toBe('~0 s');

    expect(formatSignedDeltaPlain(-0.05)).toBe('−0.1 ms');
    expect(formatSignedDeltaPlain(-9.95)).toBe('−10 ms');
    expect(formatSignedDeltaPlain(-10.5)).toBe('−11 ms');
    expect(formatSignedDeltaPlain(-99.4)).toBe('−99 ms');
    expect(formatSignedDeltaPlain(-99.5)).toBe('−0.10 s');
    expect(formatSignedDeltaPlain(-100)).toBe('−0.10 s');
    expect(formatSignedDeltaPlain(-994)).toBe('−0.99 s');
    expect(formatSignedDeltaPlain(-995)).toBe('−1.00 s');
    expect(formatSignedDeltaPlain(-1_005)).toBe('−1.01 s');
    expect(formatSignedDeltaPlain(40)).toBe('+40 ms');
    expect(formatSignedDeltaPlain(310)).toBe('+0.31 s');

    expect(formatMsPlain(420, { estimated: true })).toBe('~0.42 s');
    expect(formatMsPlain(45, { estimated: true })).toBe('~45 ms');
    expect(formatMsPlain(0, { estimated: true })).toBe('~0 s');
    expect(formatReadyTimePlain(420, true)).toBe('~0.42 s');
    expect(formatReadyTimePlain(420, false)).toBe('0.42 s');
    expect(formatSignedDeltaPlain(-310, { estimated: true })).toBe('~−0.31 s');
    expect(formatSignedDeltaPlain(310, { estimated: true })).toBe('~+0.31 s');
  });

  it('formats chart axis tick labels with consistent decimal precision from stepMs', () => {
    expect(formatAxisTimePlain(0, 500)).toBe('0 s');
    expect(formatAxisTimePlain(1_000, 1_000)).toBe('1 s');
    expect(formatAxisTimePlain(2_000, 1_000)).toBe('2 s');
    expect(formatAxisTimePlain(500, 500)).toBe('0.5 s');
    expect(formatAxisTimePlain(1_000, 500)).toBe('1.0 s');
    expect(formatAxisTimePlain(1_500, 500)).toBe('1.5 s');
    expect(formatAxisTimePlain(250, 250)).toBe('0.25 s');
    expect(formatAxisTimePlain(500, 250)).toBe('0.50 s');
    expect(formatAxisTimePlain(100, 100)).toBe('0.1 s');
    expect(formatAxisTimePlain(50, 50)).toBe('0.05 s');
    expect(formatAxisTimePlain(-500, 500)).toBe('−0.5 s');
    expect(formatAxisTimePlain(-1_000, 1_000)).toBe('−1 s');
    expect(formatAxisTimePlain(Number.NaN, 500)).toBe(NOT_AVAILABLE_YET);
  });
});

describe('Reports R12 single-session analysis (sometimes slow, total wait, step order, headline)', () => {
  function makeDetail(
    visitId: number,
    screenKey: string,
    slot: RecordedDetailRecord['slot'],
    spans: RecordedDetailRecord['spans'],
    overrides: Partial<RecordedDetailRecord> = {},
  ): RecordedDetailRecord {
    return {
      type: 'detail',
      visitId,
      screenKey,
      slot,
      labels: ['step-0'],
      libraries: ['app', 'com.analytics.sdk'],
      spans,
      spansTruncated: false,
      methodStats: null,
      ...overrides,
    };
  }

  it('applies first-match-wins screen status order and exact threshold limits', () => {
    expect(classifyScreenStatus(null, 0)).toBe('unavailable');
    expect(classifyScreenStatus(1_501, 1)).toBe('slow');
    expect(classifyScreenStatus(1_500, 0)).toBe('a_bit_slow');
    expect(classifyScreenStatus(1_500, 1)).toBe('sometimes_slow');
    expect(classifyScreenStatus(1_000, 0)).toBe('a_bit_slow');
    expect(classifyScreenStatus(1_000, 1)).toBe('sometimes_slow');
    expect(classifyScreenStatus(999, 0)).toBe('ok');
    expect(classifyScreenStatus(999, 1)).toBe('sometimes_slow');

    expect(worstReportStatus(['unavailable', 'ok'])).toBe('ok');
    expect(worstReportStatus(['ok', 'a_bit_slow'])).toBe('a_bit_slow');
    expect(worstReportStatus(['a_bit_slow', 'sometimes_slow'])).toBe('sometimes_slow');
    expect(worstReportStatus(['sometimes_slow', 'slow'])).toBe('slow');

    const atLimitKey = 'activity:com.example.shop.AtLimit:AtLimit';
    const justOverKey = 'activity:com.example.shop.JustOver:JustOver';
    const screens = analyzeScreens(
      [
        ...makeVisitsForMedians(atLimitKey, [600, 700, 800, 900, 1_500], 1),
        ...makeVisitsForMedians(justOverKey, [600, 700, 800, 900, 1_501], 10),
      ],
      [],
    );
    const byKey = new Map(screens.map((s) => [s.screenKey, s]));
    expect(byKey.get(atLimitKey)).toMatchObject({
      slowVisitCount: 0,
      status: 'ok',
      statusLabel: 'OK',
      userTimeLostMs: 500,
    });
    expect(byKey.get(justOverKey)).toMatchObject({
      slowVisitCount: 1,
      status: 'sometimes_slow',
      statusLabel: 'Sometimes slow',
      userTimeLostMs: 501,
    });
  });

  it('flags a screen slow on one of many visits as sometimes_slow and ranks findings by every-visit extra wait', () => {
    const productKey = 'activity:com.example.shop.Product:Product detail';
    const settingsKey = 'activity:com.example.shop.Settings:Settings';

    const session = makeSession({
      visits: [
        // Product detail: 5 visits, median 800 ms (OK on typical), 1 visit 2200 ms -> total extra wait = 1200 ms
        ...makeVisitsForMedians(productKey, [600, 700, 800, 900, 2_200], 1, {
          breakdown: { api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' } },
        }),
        // Settings: 2 visits @ 1200 ms (a_bit_slow), total extra wait = 400 ms
        ...makeVisitsForMedians(settingsKey, [1_200, 1_200], 10, {
          breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        }),
      ],
    });

    const report = analyzeRecordedSession(session);
    const product = report.screens.find((s) => s.screenKey === productKey)!;
    expect(product).toMatchObject({
      medianTimeToReadyMs: 800,
      meanTimeToReadyMs: 1_040,
      slowVisitCount: 1,
      status: 'sometimes_slow',
      statusLabel: 'Sometimes slow',
      userTimeLostMs: 1_200,
    });

    expect(report.findings.map((f) => [f.screenKey, f.timeLostMs, f.status])).toEqual([
      [productKey, 1_200, 'sometimes_slow'],
      [settingsKey, 400, 'a_bit_slow'],
    ]);
    expect(report.findings[0]?.title).toBe('Product detail is slow on 1 of 5 visits');
  });

  it('handles single-visit screens across slow, a_bit_slow, and ok boundaries', () => {
    const slowReport = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, 'activity:com.example.shop.Checkout:Checkout', { timeToReadyMs: 1_800 })],
      }),
    );
    expect(slowReport.screens[0]).toMatchObject({
      visitCount: 1,
      readyVisitCount: 1,
      medianTimeToReadyMs: 1_800,
      meanTimeToReadyMs: 1_800,
      slowVisitCount: 1,
      status: 'slow',
      userTimeLostMs: 800,
    });
    expect(slowReport.headline).toBe('Checkout was slow on its one visit.');

    const midReport = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, 'activity:com.example.shop.Checkout:Checkout', { timeToReadyMs: 1_500 })],
      }),
    );
    expect(midReport.screens[0]).toMatchObject({
      slowVisitCount: 0,
      status: 'a_bit_slow',
    });
    expect(midReport.headline).toBe('Checkout is a bit slow.');

    const okReport = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, 'activity:com.example.shop.Checkout:Checkout', { timeToReadyMs: 999 })],
      }),
    );
    expect(okReport.screens[0]).toMatchObject({
      slowVisitCount: 0,
      status: 'ok',
    });
    expect(formatSlowestScreenHeadline(okReport.screens[0]!)).toBe(
      'Checkout is the slowest screen, and it is OK',
    );
  });

  it('computes average visit, unexplained waiting time, and chronological breakdownStepOrder from non-truncated details', () => {
    const screenKey = 'activity:com.example.shop.Order:Order';
    // Mean TTR = (1000 + 1100 + 1500) / 3 = 1200; waiting = api 600 + inflate 200 = 800 -> unexplained = 400
    const visits = [
      makeVisit(1, screenKey, {
        enterMs: 1_000,
        timeToReadyMs: 1_000,
        breakdown: {
          api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' },
          inflate: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 0, parallelMs: 300, confidence: 'measured' },
        },
      }),
      makeVisit(2, screenKey, {
        enterMs: 3_000,
        timeToReadyMs: 1_100,
        breakdown: {
          api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' },
          inflate: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 0, parallelMs: 300, confidence: 'measured' },
        },
      }),
      makeVisit(3, screenKey, {
        enterMs: 5_000,
        timeToReadyMs: 1_500,
        breakdown: {
          api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' },
          inflate: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
          db: { waitingMs: 0, parallelMs: 300, confidence: 'measured' },
        },
      }),
    ];

    const medianDetail = makeDetail(2, screenKey, 'median', [
      // Parallel db starts earliest at 5 ms, must NOT enter step order
      {
        id: 1,
        parent: null,
        kind: 'db',
        nameIdx: 0,
        libIdx: 0,
        thread: 11,
        startOffsetMs: 5,
        durationMs: 300,
        selfMs: 300,
        attribution: 'during_visit',
        confidence: 'measured',
      },
      // Off-path after ready cutoff (starts at 1100 ms)
      {
        id: 2,
        parent: null,
        kind: 'image',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 1_100,
        durationMs: 50,
        selfMs: 50,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 3,
        parent: null,
        kind: 'inflate',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 15,
        durationMs: 200,
        selfMs: 200,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 4,
        parent: null,
        kind: 'api',
        nameIdx: 0,
        libIdx: 0,
        thread: 12,
        startOffsetMs: 120,
        durationMs: 600,
        selfMs: 600,
        attribution: 'causal',
        confidence: 'measured',
      },
    ]);

    const [screen] = analyzeScreens(visits, [medianDetail], [], 'com.example.shop');
    expect(screen?.meanTimeToReadyMs).toBe(1_200);
    expect(screen?.unexplainedWaitingMs).toBe(400);
    expect(screen?.overlapWaitingMs).toBe(0);
    const meanSteps = screen!.breakdown.reduce((sum, item) => sum + item.meanWaitingMs, 0);
    expect(meanSteps + screen!.unexplainedWaitingMs! - screen!.overlapWaitingMs!).toBe(
      screen!.meanTimeToReadyMs,
    );
    // breakdown stays largest-first for waterfall compatibility
    expect(screen?.breakdown.map((b) => b.category)).toEqual(['api', 'inflate', 'db']);
    expect(screen?.breakdownStepOrder).toEqual(['inflate', 'api']);

    // Overlapping waiting spans clamp per-visit unexplained to 0 and expose overlapWaitingMs
    const [overlapped] = analyzeScreens(
      [
        makeVisit(10, screenKey, {
          timeToReadyMs: 500,
          breakdown: {
            api: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
          },
        }),
      ],
      [],
    );
    expect(overlapped?.unexplainedWaitingMs).toBe(0);
    expect(overlapped?.overlapWaitingMs).toBe(300);
    expect(overlapped?.breakdownStepOrder).toBeNull();

    // No breakdown recorded -> full mean is unexplained, overlap is 0
    const [noBreakdown] = analyzeScreens([makeVisit(11, screenKey, { timeToReadyMs: 1_200 })], []);
    expect(noBreakdown?.unexplainedWaitingMs).toBe(1_200);
    expect(noBreakdown?.overlapWaitingMs).toBe(0);
    expect(noBreakdown?.breakdownStepOrder).toBeNull();

    // Kept detail visit covering only 1 of 2 waiting categories must NOT claim step order (every vs some)
    const partialStepsDetail = makeDetail(1, screenKey, 'median', [
      {
        id: 1,
        parent: null,
        kind: 'api',
        nameIdx: 0,
        libIdx: 0,
        thread: 12,
        startOffsetMs: 40,
        durationMs: 600,
        selfMs: 600,
        attribution: 'causal',
        confidence: 'measured',
      },
    ]);
    const [withPartialStepsOnly] = analyzeScreens(visits, [partialStepsDetail], [], 'com.example.shop');
    expect(withPartialStepsOnly?.breakdownStepOrder).toBeNull();

    // Truncated median detail -> breakdownStepOrder null; fallback to slowest non-truncated detail works
    const truncatedMedian = makeDetail(2, screenKey, 'median', medianDetail.spans, { spansTruncated: true });
    const [withTruncatedOnly] = analyzeScreens(visits, [truncatedMedian], [], 'com.example.shop');
    expect(withTruncatedOnly?.breakdownStepOrder).toBeNull();

    const slowestDetail = makeDetail(3, screenKey, 'slowest', [
      {
        id: 10,
        parent: null,
        kind: 'api',
        nameIdx: 0,
        libIdx: 0,
        thread: 12,
        startOffsetMs: 10,
        durationMs: 600,
        selfMs: 600,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 11,
        parent: null,
        kind: 'inflate',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 50,
        durationMs: 200,
        selfMs: 200,
        attribution: 'causal',
        confidence: 'measured',
      },
    ]);
    const [fallbackSlowest] = analyzeScreens(
      visits,
      [truncatedMedian, slowestDetail],
      [],
      'com.example.shop',
    );
    expect(fallbackSlowest?.breakdownStepOrder).toEqual(['api', 'inflate']);

    // Maps third-party SDK library spans via packageName just like the recorder
    const sdkKey = 'activity:com.example.shop.Sdk:Sdk';
    const [sdkScreen] = analyzeScreens(
      [
        makeVisit(20, sdkKey, {
          timeToReadyMs: 800,
          breakdown: {
            third_party_sdk: { waitingMs: 150, parallelMs: 0, confidence: 'measured' },
            main_thread: { waitingMs: 200, parallelMs: 0, confidence: 'approximate' },
          },
        }),
      ],
      [
        makeDetail(20, sdkKey, 'median', [
          {
            id: 21,
            parent: null,
            kind: 'custom',
            nameIdx: 0,
            libIdx: 1, // com.analytics.sdk
            thread: 'main',
            startOffsetMs: 5,
            durationMs: 150,
            selfMs: 150,
            attribution: 'causal',
            confidence: 'measured',
          },
          {
            id: 22,
            parent: null,
            kind: 'method',
            nameIdx: 0,
            libIdx: 0, // app
            thread: 'main',
            startOffsetMs: 160,
            durationMs: 200,
            selfMs: 200,
            attribution: 'main_thread',
            confidence: 'approximate',
          },
        ]),
      ],
      [],
      'com.example.shop',
    );
    expect(sdkScreen?.breakdownStepOrder).toEqual(['third_party_sdk', 'main_thread']);
  });

  it('handles missing ready times and partial recordings accurately', () => {
    const missingKey = 'activity:com.example.shop.Missing:Missing';
    const partialKey = 'activity:com.example.shop.Partial:Partial';

    const report = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ status: 'recording', endedAt: null }),
        visits: [
          makeVisit(1, missingKey, { timeToReadyMs: null, exitMs: null, ongoing: true }),
          makeVisit(2, missingKey, { timeToReadyMs: null }),
          makeVisit(3, partialKey, {
            timeToReadyMs: 1_200,
            breakdown: {
              api: { waitingMs: 500, parallelMs: 0, confidence: 'measured' },
              inflate: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
            },
          }),
          makeVisit(4, partialKey, {
            timeToReadyMs: null,
            exitMs: null,
            ongoing: true,
            breakdown: {},
          }),
        ],
      }),
    );

    const missing = report.screens.find((s) => s.screenKey === missingKey)!;
    expect(missing).toMatchObject({
      visitCount: 2,
      readyVisitCount: 0,
      medianTimeToReadyMs: null,
      meanTimeToReadyMs: null,
      slowVisitCount: 0,
      unexplainedWaitingMs: null,
      overlapWaitingMs: null,
      breakdownStepOrder: null,
      status: 'unavailable',
      userTimeLostMs: 0,
    });

    const partial = report.screens.find((s) => s.screenKey === partialKey)!;
    expect(partial).toMatchObject({
      visitCount: 2,
      readyVisitCount: 1,
      medianTimeToReadyMs: 1_200,
      meanTimeToReadyMs: 1_200,
      unexplainedWaitingMs: 500,
      overlapWaitingMs: 0,
      userTimeLostMs: 200,
      status: 'a_bit_slow',
    });
    expect(partial.breakdown.find((b) => b.category === 'api')?.meanWaitingMs).toBe(500);
    expect(partial.breakdown.find((b) => b.category === 'inflate')?.meanWaitingMs).toBe(200);
  });

  it('computes per-visit unexplained waiting time and overlap so step averages reconcile with meanTimeToReadyMs', () => {
    const screenKey = 'activity:com.example.shop.Parallel:Parallel';

    // Case A (parallel requests): 900 ms ready visit with two overlapping 800 ms requests summed as 1600 ms API
    const [parallelOnly] = analyzeScreens(
      [
        makeVisit(1, screenKey, {
          timeToReadyMs: 900,
          breakdown: { api: { waitingMs: 1_600, parallelMs: 0, confidence: 'measured' } },
        }),
      ],
      [],
    );
    expect(parallelOnly?.meanTimeToReadyMs).toBe(900);
    expect(parallelOnly?.breakdown.find((b) => b.category === 'api')?.meanWaitingMs).toBe(1_600);
    expect(parallelOnly?.unexplainedWaitingMs).toBe(0);
    expect(parallelOnly?.overlapWaitingMs).toBe(700);
    expect(
      parallelOnly!.breakdown.reduce((sum, b) => sum + b.meanWaitingMs, 0) +
        parallelOnly!.unexplainedWaitingMs! -
        parallelOnly!.overlapWaitingMs!,
    ).toBe(parallelOnly?.meanTimeToReadyMs);

    // Case B (mix of overlapping visit + visit without steps): overlap in v1 must not hide unexplained time in v2
    const [mixed] = analyzeScreens(
      [
        makeVisit(2, screenKey, {
          enterMs: 1_000,
          timeToReadyMs: 900,
          breakdown: { api: { waitingMs: 1_600, parallelMs: 0, confidence: 'measured' } },
        }),
        makeVisit(3, screenKey, {
          enterMs: 3_000,
          timeToReadyMs: 2_000,
          breakdown: {},
        }),
      ],
      [],
    );
    expect(mixed?.meanTimeToReadyMs).toBe(1_450);
    expect(mixed?.breakdown.find((b) => b.category === 'api')?.meanWaitingMs).toBe(800);
    expect(mixed?.unexplainedWaitingMs).toBe(1_000);
    expect(mixed?.overlapWaitingMs).toBe(350);
    expect(
      mixed!.breakdown.reduce((sum, b) => sum + b.meanWaitingMs, 0) +
        mixed!.unexplainedWaitingMs! -
        mixed!.overlapWaitingMs!,
    ).toBe(mixed?.meanTimeToReadyMs);

    // Case C (visits without steps): unexplained matches meanTimeToReadyMs and overlap is 0
    const [noSteps] = analyzeScreens(
      [
        makeVisit(4, screenKey, { enterMs: 1_000, timeToReadyMs: 1_200, breakdown: {} }),
        makeVisit(5, screenKey, { enterMs: 3_000, timeToReadyMs: 800, breakdown: {} }),
      ],
      [],
    );
    expect(noSteps?.meanTimeToReadyMs).toBe(1_000);
    expect(noSteps?.breakdown).toEqual([]);
    expect(noSteps?.unexplainedWaitingMs).toBe(1_000);
    expect(noSteps?.overlapWaitingMs).toBe(0);

    // Case D (untimed visit carrying synthetic breakdown waitingMs alongside a timed visit): excluded from timed waiting sums
    const [withUntimed] = analyzeScreens(
      [
        makeVisit(6, screenKey, {
          enterMs: 1_000,
          timeToReadyMs: 1_000,
          breakdown: { api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' } },
        }),
        makeVisit(7, screenKey, {
          enterMs: 3_000,
          timeToReadyMs: null,
          breakdown: { api: { waitingMs: 400, parallelMs: 0, confidence: 'measured' } },
        }),
      ],
      [],
    );
    expect(withUntimed?.meanTimeToReadyMs).toBe(1_000);
    expect(withUntimed?.breakdown.find((b) => b.category === 'api')?.meanWaitingMs).toBe(600);
    expect(withUntimed?.unexplainedWaitingMs).toBe(400);
    expect(withUntimed?.overlapWaitingMs).toBe(0);
    expect(
      withUntimed!.breakdown.reduce((sum, b) => sum + b.meanWaitingMs, 0) +
        withUntimed!.unexplainedWaitingMs! -
        withUntimed!.overlapWaitingMs!,
    ).toBe(withUntimed?.meanTimeToReadyMs);
  });

  it('keeps the session headline and slowestScreen tile consistent in all edge cases', () => {
    // Case A: 1 slow visit (Checkout 3.00 s, lost 2000 ms) vs 10 a-bit-slow visits (Catalog 1.40 s, lost 4000 ms)
    const caseA = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians('activity:com.example.shop.Checkout:Checkout', [3_000], 1),
          ...makeVisitsForMedians('activity:com.example.shop.Catalog:Catalog', Array(10).fill(1_400), 10),
        ],
      }),
    );
    expect(caseA.tiles.slowestScreen.label).toBe('Checkout');
    expect(caseA.tiles.slowestScreen.status).toBe('slow');
    expect(caseA.sometimesSlowScreens).toEqual([]);
    expect(caseA.headline).toBe('Checkout was slow on its one visit.');
    expect(caseA.findings[0]?.screenKey).toBe('activity:com.example.shop.Catalog:Catalog');

    // Case B (replaced): Home (950 ms median, OK) stays slowestScreen; Product detail (800 ms median, 2.20 s slowest, sometimes_slow) is highlighted separately
    const productKey = 'activity:com.example.shop.Product:Product detail';
    const caseB = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians('activity:com.example.shop.Home:Home', [950, 950, 950, 950, 950], 1),
          ...makeVisitsForMedians(productKey, [600, 700, 800, 900, 2_200], 10),
        ],
      }),
    );
    expect(caseB.overallStatus).toBe('sometimes_slow');
    expect(caseB.tiles.slowestScreen.label).toBe('Home');
    expect(caseB.tiles.slowestScreen.timeToReadyMs).toBe(950);
    expect(caseB.tiles.slowestScreen.status).toBe('ok');
    expect(caseB.sometimesSlowScreens).toEqual([
      {
        screenKey: productKey,
        label: 'Product detail',
        medianTimeToReadyMs: 800,
        slowestTimeToReadyMs: 2_200,
        slowVisitCount: 1,
        readyVisitCount: 5,
        visitCount: 5,
        timeToReadyEvidence: 'MEASURED',
        isEstimated: false,
      },
    ]);
    expect(caseB.headline).toBe(
      'Home is the slowest screen, and it is OK. Product detail was slow on 1 of 5 visits (slowest 2.20 s).',
    );
    expect(caseB.findings[0]?.screenKey).toBe(productKey);

    // Case C: slow screen with mix of slow and non-slow visits vs all slow visits
    const partialSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(
          'activity:com.example.shop.Checkout:Checkout',
          [1_200, 1_800, 1_900, 2_000],
          1,
        ),
      }),
    );
    expect(partialSlow.headline).toBe('Checkout is slow on 3 of 4 visits.');

    const allSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians('activity:com.example.shop.Checkout:Checkout', [1_800, 2_000], 1),
      }),
    );
    expect(allSlow.headline).toBe('Checkout is slow on every visit.');

    // Case D: all screens OK + slow startup
    const slowStartupReport = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, 'activity:com.example.shop.Home:Home', { timeToReadyMs: 420 })],
        startups: [makeStartup(0, { launchType: 'hot', ttidMs: 2_000 })],
      }),
    );
    expect(slowStartupReport.headline).toBe('Hot startup reached the 1.50 s Android vitals limit.');

    // Case E (review case): Cart 1.40 s median (a_bit_slow) vs Product 0.40 s median / 1.501 s slowest (sometimes_slow)
    const cartKey = 'activity:com.example.shop.Cart:Cart';
    const simpleProductKey = 'activity:com.example.shop.Product:Product';
    const caseE = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(cartKey, [1_400, 1_400, 1_400], 1),
          ...makeVisitsForMedians(simpleProductKey, [400, 400, 400, 400, 1_501], 10),
        ],
      }),
    );
    expect(caseE.tiles.slowestScreen.label).toBe('Cart');
    expect(caseE.tiles.slowestScreen.timeToReadyMs).toBe(1_400);
    expect(caseE.tiles.slowestScreen.status).toBe('a_bit_slow');
    expect(caseE.sometimesSlowScreens).toEqual([
      {
        screenKey: simpleProductKey,
        label: 'Product',
        medianTimeToReadyMs: 400,
        slowestTimeToReadyMs: 1_501,
        slowVisitCount: 1,
        readyVisitCount: 5,
        visitCount: 5,
        timeToReadyEvidence: 'MEASURED',
        isEstimated: false,
      },
    ]);
    expect(caseE.headline).toBe('Cart is a bit slow. Product was slow on 1 of 5 visits (slowest 1.50 s).');

    // Case F: slowestScreen itself is sometimes_slow (not repeated in sometimesSlowScreens), and multiple other sometimes_slow screens
    const soleSometimesSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(simpleProductKey, [600, 700, 800, 900, 2_200], 1),
      }),
    );
    expect(soleSometimesSlow.tiles.slowestScreen.label).toBe('Product');
    expect(soleSometimesSlow.sometimesSlowScreens).toEqual([]);
    expect(soleSometimesSlow.headline).toBe('Product is slow on 1 of 5 visits.');

    const searchKey = 'activity:com.example.shop.Search:Search';
    const alphaKey = 'activity:com.example.shop.Alpha:Alpha';
    const zetaKey = 'activity:com.example.shop.Zeta:Zeta';
    const multipleSometimesSlow = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(cartKey, [1_400, 1_400, 1_400], 1),
          ...makeVisitsForMedians(searchKey, [500, 500, 500, 500, 1_800], 10),
          ...makeVisitsForMedians(simpleProductKey, [400, 400, 400, 400, 2_200], 20),
        ],
      }),
    );
    expect(multipleSometimesSlow.sometimesSlowScreens.map((s) => s.label)).toEqual(['Product', 'Search']);
    expect(multipleSometimesSlow.headline).toBe(
      'Cart is a bit slow. Product was slow on 1 of 5 visits (slowest 2.20 s), and Search was also sometimes slow.',
    );

    // Order must follow slowestTimeToReadyMs desc (even when an earlier screenKey has higher median and more slow visits)
    const orderedBySlowestVisit = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(cartKey, [1_400, 1_400, 1_400], 1),
          ...makeVisitsForMedians(alphaKey, [500, 600, 600, 1_700, 1_800], 10),
          ...makeVisitsForMedians(zetaKey, [400, 400, 400, 400, 2_400], 20),
        ],
      }),
    );
    expect(orderedBySlowestVisit.sometimesSlowScreens.map((s) => s.label)).toEqual(['Zeta', 'Alpha']);
    expect(orderedBySlowestVisit.headline).toBe(
      'Cart is a bit slow. Zeta was slow on 1 of 5 visits (slowest 2.40 s), and Alpha was also sometimes slow.',
    );

    // Tie-breaker on equal slowestTimeToReadyMs prefers higher slowVisitCount before code-point key
    const orderedBySlowCount = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(cartKey, [1_400, 1_400, 1_400], 1),
          ...makeVisitsForMedians(alphaKey, [600, 600, 600, 600, 2_200], 10),
          ...makeVisitsForMedians(zetaKey, [400, 400, 400, 1_600, 2_200], 20),
        ],
      }),
    );
    expect(orderedBySlowCount.sometimesSlowScreens.map((s) => s.label)).toEqual(['Zeta', 'Alpha']);
  });

  it('never claims all timed visits are OK or within limits when a visit is at or above 1.0 s', () => {
    const homeKey = 'activity:com.example.shop.Home:Home';
    const cartKey = 'activity:com.example.shop.Cart:Cart';
    const productKey = 'activity:com.example.shop.Product:Product';

    // Case A (review case): Home 0.90/0.95/1.40 s + 1 untimed alongside sometimes_slow Product
    const caseA = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [900, 950, 1_400, null], 1),
          ...makeVisitsForMedians(productKey, [400, 400, 2_200], 10),
        ],
      }),
    );
    expect(caseA.tiles.slowestScreen).toMatchObject({ label: 'Home', status: 'ok', timeToReadyMs: 950 });
    expect(caseA.headline).toBe(
      'Home is the slowest screen; its typical visit is OK (3 timed visits, 1 had no ready time; slowest 1.40 s). Product was slow on 1 of 3 visits (slowest 2.20 s).',
    );
    expect(caseA.headline).not.toContain('timed visits are OK');

    // Case B: all visits timed on OK slowest screen with 1.40 s visit, next to sometimes_slow
    const caseB = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [900, 950, 1_400], 1),
          ...makeVisitsForMedians(productKey, [400, 400, 2_200], 10),
        ],
      }),
    );
    expect(caseB.headline).toBe(
      'Home is the slowest screen; its typical visit is OK (slowest 1.40 s). Product was slow on 1 of 3 visits (slowest 2.20 s).',
    );
    expect(caseB.headline).not.toContain('and it is OK');

    // Case C (review case): all-OK session with 1.40 s visit + 1 untimed visit and no startups
    const caseC = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(homeKey, [500, 500, 1_400, null], 1),
      }),
    );
    expect(caseC.headline).toBe(
      'Typical screen visits stayed within default thresholds (some visits had no ready time), though Home had a slower visit (1.40 s). Startup timing data is not available yet.',
    );

    // Case D: all-OK session with 1.40 s visit, all timed, plus OK startup
    const caseD = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(homeKey, [500, 500, 1_400], 1),
        startups: [makeStartup(0, { launchType: 'cold', ttidMs: 1_000 })],
      }),
    );
    expect(caseD.headline).toBe(
      'Typical screen visits and startups stayed within default thresholds, though Home had a slower visit (1.40 s).',
    );

    // Case E: exact 1.00 s boundary visit + multiple slower visits + approximate confidence + multi-screen slower visits
    const caseE = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(homeKey, [500, 500, 500, 1_000, 1_400], 1, {
          timeToReadyConfidence: 'approximate',
        }),
      }),
    );
    expect(caseE.headline).toBe(
      'Typical screen visits stayed within default thresholds, though Home had 2 slower visits (slowest ~1.40 s). Startup timing data is not available yet.',
    );

    const caseF = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [500, 500, 1_100], 1),
          ...makeVisitsForMedians(cartKey, [400, 400, 1_400], 10),
        ],
      }),
    );
    expect(caseF.headline).toBe(
      'Typical screen visits stayed within default thresholds, though Cart and 1 other screen had slower visits (slowest 1.40 s). Startup timing data is not available yet.',
    );
  });

  it('prefixes estimated times with "~" across headlines, findings, screen claims, tiles, and comparison drivers', () => {
    const homeKey = 'activity:com.example.shop.Home:Home';
    const prodKey = 'activity:com.example.shop.Prod:Prod';
    const approxKey = 'activity:com.example.shop.Approx:Approx';
    const measuredTtrKey = 'activity:com.example.shop.MeasuredTtr:MeasuredTtr';
    const searchKey = 'activity:com.example.shop.Search:Search';
    const mixedKey = 'activity:com.example.shop.Mixed:Mixed';

    // 1. Estimated sometimes_slow highlight + headline + finding
    const sometimesApprox = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [900, 950, 1_400], 1, { timeToReadyConfidence: 'measured' }),
          ...makeVisitsForMedians(prodKey, [400, 400, 2_200], 10, {
            timeToReadyConfidence: 'approximate',
            breakdown: { db: { waitingMs: 500, parallelMs: 0, confidence: 'approximate' } },
          }),
        ],
      }),
    );
    expect(sometimesApprox.sometimesSlowScreens[0]).toMatchObject({
      label: 'Prod',
      timeToReadyEvidence: 'SUSPECTED',
      isEstimated: true,
      slowestTimeToReadyMs: 2_200,
    });
    expect(sometimesApprox.headline).toBe(
      'Home is the slowest screen; its typical visit is OK (slowest 1.40 s). Prod was slow on 1 of 3 visits (slowest ~2.20 s).',
    );
    expect(sometimesApprox.findings[0]).toMatchObject({
      summary:
        'Slow on 1 of 3 visits (median ~0.40 s, slowest ~2.20 s). Biggest waiting-path cost: Database queries (~0.50 s avg per visit).',
      extraWaitMs: 1_200,
      extraWaitLabel: '~1.20 s',
      estimatedCostMs: null,
      estimatedCostLabel: null,
      impact: {
        kind: 'extra_wait',
        ms: 1_200,
        valueLabel: '~1.20 s',
        unitLabel: 'extra wait',
        label: '~1.20 s extra wait',
      },
    });

    // 2. Estimated slow screen: tiles, finding summary, breakdown claim, time_to_ready_approximate claim, and stalls claim
    const approxSession = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(approxKey, [1_600, 1_800], 1, {
            timeToReadyConfidence: 'approximate',
            breakdown: { db: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' } },
            stalls: { count: 1, blockedMs: 160 },
          }),
        ],
      }),
    );
    expect(approxSession.tiles.slowestScreen.valueLabel).toBe('~1.70 s');
    expect(approxSession.tiles.typicalTimeToReady.valueLabel).toBe('~1.70 s');
    expect(approxSession.findings[0]?.summary).toBe(
      'Median ~1.70 s across 2 visits. Biggest waiting-path cost: Database queries (~0.40 s avg per visit).',
    );
    expect(approxSession.screens[0]?.claims.find((c) => c.id === 'breakdown:db')?.summary).toBe(
      '~0.80 s total across 2 visits (100% of waiting time, ~0.40 s avg per visit).',
    );
    expect(approxSession.screens[0]?.claims.find((c) => c.id === 'time_to_ready_approximate')?.summary).toBe(
      'Median ~1.70 s includes visits without a measured causal ready signal.',
    );
    expect(approxSession.screens[0]?.claims.find((c) => c.id === 'main_thread_stalls')?.summary).toBe(
      'Main thread blocked for ~0.32 s across visits to Approx.',
    );

    // 3. Measured TTR with suspected breakdown: TTR stays unprefixed while cause avg gets "~"
    const measuredWithSuspectedCause = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(measuredTtrKey, [1_600, 1_600], 1, {
          timeToReadyConfidence: 'measured',
          breakdown: { db: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' } },
        }),
      }),
    );
    expect(measuredWithSuspectedCause.findings[0]?.summary).toBe(
      'Median 1.60 s across 2 visits. Biggest waiting-path cost: Database queries (~0.40 s avg per visit).',
    );
    expect(measuredWithSuspectedCause.findings[0]?.extraWaitLabel).toBe('1.20 s');

    // 4. Compare driver summaries prefix estimated deltas and estimated before/after endpoints with "~"
    const cmpApprox = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(searchKey, [900, 900, 900], 1, {
            timeToReadyConfidence: 'approximate',
            breakdown: { db: { waitingMs: 300, parallelMs: 0, confidence: 'approximate' } },
          }),
          ...makeVisitsForMedians(mixedKey, [900, 900, 900], 10, {
            timeToReadyConfidence: 'measured',
            breakdown: { api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
          }),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(searchKey, [1_300, 1_300, 1_300], 1, {
            timeToReadyConfidence: 'approximate',
            breakdown: { db: { waitingMs: 700, parallelMs: 0, confidence: 'approximate' } },
          }),
          ...makeVisitsForMedians(mixedKey, [1_300, 1_300, 1_300], 10, {
            timeToReadyConfidence: 'approximate',
            breakdown: { api: { waitingMs: 700, parallelMs: 0, confidence: 'approximate' } },
          }),
        ],
      }),
    );
    expect(cmpApprox.suspectedDrivers.find((d) => d.screenKey === searchKey)?.summary).toBe(
      'Search: Database queries shifted ~+0.40 s per visit (~0.30 s → ~0.70 s).',
    );
    expect(cmpApprox.suspectedDrivers.find((d) => d.screenKey === mixedKey)?.summary).toBe(
      'Mixed: API requests shifted ~+0.40 s per visit (0.30 s → ~0.70 s).',
    );
  });

  it('distinguishes extra wait from estimated late-frame cost on findings', () => {
    const measuredKey = 'activity:com.example.shop.Measured:Measured';
    const approxKey = 'activity:com.example.shop.Approx:Approx';
    const mixedKey = 'activity:com.example.shop.MixedCause:MixedCause';

    // 1. Measured screen + measured startup carry extra_wait impact and null estimatedCost*
    const measuredReport = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(measuredKey, [1_200, 1_800], 1, {
          timeToReadyConfidence: 'measured',
          breakdown: { api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' } },
        }),
        startups: [makeStartup(0, { launchType: 'cold', ttidMs: 6_250 })],
      }),
    );
    expect(measuredReport.findings[0]).toMatchObject({
      id: 'slow_startup:cold',
      timeLostMs: 1_250,
      extraWaitMs: 1_250,
      extraWaitLabel: '1.25 s',
      estimatedCostMs: null,
      estimatedCostLabel: null,
      impact: {
        kind: 'extra_wait',
        ms: 1_250,
        valueLabel: '1.25 s',
        unitLabel: 'extra wait',
        label: '1.25 s extra wait',
      },
    });
    expect(measuredReport.findings[1]).toMatchObject({
      id: `slow_screen:${measuredKey}`,
      timeLostMs: 1_000,
      extraWaitMs: 1_000,
      extraWaitLabel: '1.00 s',
      estimatedCostMs: null,
      estimatedCostLabel: null,
      impact: {
        kind: 'extra_wait',
        ms: 1_000,
        valueLabel: '1.00 s',
        unitLabel: 'extra wait',
        label: '1.00 s extra wait',
      },
    });

    // 2. Approximate TTR screen gets "~" prefix on extra wait; measured TTR + suspected breakdown stays unprefixed
    const suspectedReport = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(approxKey, [1_200, 1_800], 1, {
            timeToReadyConfidence: 'approximate',
            breakdown: { db: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' } },
          }),
          ...makeVisitsForMedians(mixedKey, [1_100, 1_100], 10, {
            timeToReadyConfidence: 'measured',
            breakdown: { db: { waitingMs: 400, parallelMs: 0, confidence: 'approximate' } },
          }),
        ],
      }),
    );
    const approxFinding = suspectedReport.findings.find((f) => f.screenKey === approxKey)!;
    expect(approxFinding).toMatchObject({
      evidence: 'SUSPECTED',
      extraWaitMs: 1_000,
      extraWaitLabel: '~1.00 s',
      estimatedCostMs: null,
      estimatedCostLabel: null,
      impact: {
        kind: 'extra_wait',
        ms: 1_000,
        valueLabel: '~1.00 s',
        unitLabel: 'extra wait',
        label: '~1.00 s extra wait',
      },
    });
    const mixedFinding = suspectedReport.findings.find((f) => f.screenKey === mixedKey)!;
    expect(mixedFinding).toMatchObject({
      evidence: 'SUSPECTED',
      extraWaitMs: 200,
      extraWaitLabel: '0.20 s',
      estimatedCostMs: null,
      estimatedCostLabel: null,
    });

    // 3. Correlated late-frame cluster exposes estimated_late_frame_cost impact with null extraWait*
    const clusterKey = 'activity:com.example.shop.Cluster:Cluster';
    const clusterReport = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, clusterKey, { enterMs: 5_000, timeToReadyMs: 500 })],
        buckets: [
          makeBucket(0, { frames: { total: 600, late: 24, frozen: 0 }, screen: clusterKey }),
          makeBucket(60_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
          makeBucket(120_000, { frames: { total: 600, late: 2, frozen: 0 }, screen: 'activity:Other:Other' }),
        ],
      }),
    );
    const clusterFinding = clusterReport.findings.find((f) => f.kind === 'late_frame_cluster')!;
    const expectedCostLabel = formatMsPlain(clusterFinding.timeLostMs, { estimated: true });
    expect(clusterFinding).toMatchObject({
      extraWaitMs: null,
      extraWaitLabel: null,
      estimatedCostMs: clusterFinding.timeLostMs,
      estimatedCostLabel: expectedCostLabel,
      impact: {
        kind: 'estimated_late_frame_cost',
        ms: clusterFinding.timeLostMs,
        valueLabel: expectedCostLabel,
        unitLabel: 'estimated frame cost',
        label: `${expectedCostLabel} estimated frame cost`,
      },
    });
    expect(expectedCostLabel.startsWith('~')).toBe(true);
  });

  it('says "timed visits" in headline, findings, screen claims, and comparisons whenever some visits have no ready time', () => {
    const checkoutKey = 'activity:com.example.shop.Checkout:Checkout';
    const productKey = 'activity:com.example.shop.Product:Product';
    const homeKey = 'activity:com.example.shop.Home:Home';
    const settingsKey = 'activity:com.example.shop.Settings:Settings';

    // 10 visits, 2 timed, both slow -> must NOT claim "slow on every visit"
    const twoOfTenSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_800, 1_900, ...Array(8).fill(null)], 1),
      }),
    );
    expect(twoOfTenSlow.headline).toBe('Checkout is slow on both timed visits (8 had no ready time).');

    // 4 visits, 1 timed, slow -> must NOT claim "its one visit"
    const oneOfFourSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_800, null, null, null], 1),
      }),
    );
    expect(oneOfFourSlow.headline).toBe('Checkout was slow on its 1 timed visit (3 had no ready time).');

    // 6 visits, 3 timed, all 3 slow
    const threeOfSixSlow = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_700, 1_800, 1_900, null, null, null], 1),
      }),
    );
    expect(threeOfSixSlow.headline).toBe('Checkout is slow on all 3 timed visits (3 had no ready time).');

    // 7 visits, 3 timed, 1 slow -> headline, finding, and claim all say timed visits
    const oneSlowOfThreeTimed = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [700, 800, 2_200, null, null, null, null], 1, {
          breakdown: { api: { waitingMs: 600, parallelMs: 0, confidence: 'measured' } },
        }),
      }),
    );
    expect(oneSlowOfThreeTimed.headline).toBe(
      'Checkout is slow on 1 of 3 timed visits (4 had no ready time).',
    );
    expect(oneSlowOfThreeTimed.findings[0]?.title).toBe('Checkout is slow on 1 of 3 timed visits');
    expect(oneSlowOfThreeTimed.findings[0]?.summary).toBe(
      'Slow on 1 of 3 timed visits (median 0.80 s, slowest 2.20 s, 4 had no ready time). Biggest waiting-path cost: API requests (0.60 s avg per timed visit).',
    );
    expect(oneSlowOfThreeTimed.screens[0]?.claims[0]?.summary).toBe(
      '1.80 s total across 3 timed visits (100% of waiting time, 0.60 s avg per timed visit).',
    );

    // 3 visits, 2 timed, a_bit_slow
    const aBitSlowPartial = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_200, 1_200, null], 1, {
          breakdown: { api: { waitingMs: 500, parallelMs: 0, confidence: 'measured' } },
        }),
      }),
    );
    expect(aBitSlowPartial.headline).toBe(
      'Checkout is a bit slow across 2 timed visits (1 had no ready time).',
    );
    expect(aBitSlowPartial.findings[0]?.summary).toContain(
      'Median 1.20 s across 2 timed visits (1 had no ready time).',
    );
    expect(aBitSlowPartial.findings[0]?.summary).toContain('avg per timed visit');

    // OK slowest screen with untimed + sometimes_slow second screen with untimed
    const okAndSometimesWithUntimed = analyzeRecordedSession(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [950, 950, 950, null, null], 1),
          ...makeVisitsForMedians(productKey, [700, 800, 2_200, null, null, null, null], 10),
        ],
      }),
    );
    expect(okAndSometimesWithUntimed.headline).toBe(
      'Home is the slowest screen, and its typical visit is OK (3 timed visits, 2 had no ready time). Product was slow on 1 of 3 timed visits (4 had no ready time; slowest 2.20 s).',
    );

    // All screens OK with untimed visits and no startups
    const allOkWithUntimed = analyzeRecordedSession(
      makeSession({
        visits: makeVisitsForMedians(homeKey, [500, null], 1),
      }),
    );
    expect(allOkWithUntimed.headline).toBe(
      'Typical screen visits stayed within default thresholds (some visits had no ready time). Startup timing data is not available yet.',
    );

    // Comparisons with untimed visits
    const beforeWithUntimed = makeSession({
      visits: [
        ...makeVisitsForMedians(checkoutKey, [1_000, 1_000, 1_000, null, null], 1, {
          breakdown: { api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(homeKey, [600, 600, 600, null], 10),
        ...makeVisitsForMedians(settingsKey, [500, 500, null, null, null], 20),
      ],
    });
    const afterWithUntimed = makeSession({
      visits: [
        ...makeVisitsForMedians(checkoutKey, [1_400, 1_400, 1_400, null], 1, {
          breakdown: { api: { waitingMs: 700, parallelMs: 0, confidence: 'measured' } },
        }),
        ...makeVisitsForMedians(homeKey, [620, 620, 620, null], 10),
        ...makeVisitsForMedians(settingsKey, [520, 520, null, null, null], 20),
      ],
    });
    const cmpMixed = compareRecordedSessions(beforeWithUntimed, afterWithUntimed);
    expect(cmpMixed.verdict.headline).toBe('Checkout got 0.40 s slower on timed visits.');
    expect(cmpMixed.verdict.details).toContain('Home did not really change across timed visits.');
    expect(cmpMixed.verdict.details).toContain('Settings had too few timed visits to judge.');
    expect(cmpMixed.measuredDrivers[0]?.summary).toContain('per timed visit');

    // Other changed screens with untimed visits say "on timed visits" (catches compare.ts:407)
    const searchKey = 'activity:com.example.shop.Search:Search';
    const catalogKey = 'activity:com.example.shop.Catalog:Catalog';
    const otherChangedUntimed = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [1_000, 1_000, 1_000], 1),
          ...makeVisitsForMedians(searchKey, [900, 900, 900, null], 10),
          ...makeVisitsForMedians(catalogKey, [1_250, 1_250, 1_250], 20),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [1_800, 1_800, 1_800], 1),
          ...makeVisitsForMedians(searchKey, [1_200, 1_200, 1_200], 10),
          ...makeVisitsForMedians(catalogKey, [1_000, 1_000, 1_000, null, null], 20),
        ],
      }),
    );
    expect(otherChangedUntimed.verdict.headline).toBe('Checkout got 0.80 s slower.');
    expect(otherChangedUntimed.verdict.details).toEqual([
      'Search got slower too on timed visits, by 0.30 s.',
      'Catalog got faster on timed visits, by 0.25 s.',
    ]);

    // No real change headline with untimed visits says "across timed visits" (catches compare.ts:481)
    const noRealChangeOneUntimed = compareRecordedSessions(
      makeSession({ visits: makeVisitsForMedians(homeKey, [600, 600, 600, null], 1) }),
      makeSession({ visits: makeVisitsForMedians(homeKey, [620, 620, 620], 1) }),
    );
    expect(noRealChangeOneUntimed.verdict.outcome).toBe('no_real_change');
    expect(noRealChangeOneUntimed.verdict.headline).toBe(
      'No real change across timed visits on 1 comparable screen.',
    );

    const noRealChangeTwoUntimed = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [600, 600, 600], 1),
          ...makeVisitsForMedians(catalogKey, [800, 800, 800, null], 10),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(homeKey, [620, 620, 620], 1),
          ...makeVisitsForMedians(catalogKey, [820, 820, 820], 10),
        ],
      }),
    );
    expect(noRealChangeTwoUntimed.verdict.headline).toBe(
      'No real change across timed visits on 2 comparable screens.',
    );

    // Only not_enough_data with untimed visits
    const cmpTooFewOnly = compareRecordedSessions(
      makeSession({ visits: makeVisitsForMedians(settingsKey, [500, 500, null], 1) }),
      makeSession({ visits: makeVisitsForMedians(settingsKey, [900, 900, 900], 1) }),
    );
    expect(cmpTooFewOnly.verdict.headline).toBe(
      'Not enough data: comparable screens need at least 3 timed visits on each side.',
    );
  });
});

describe('Reports R12 comparison causes, frame floor, and plain verdicts', () => {
  it('offers only same-direction breakdown steps as causes and separates offsetting steps', () => {
    const slowerKey = 'activity:com.example.shop.Slower:Slower';
    const fasterKey = 'activity:com.example.shop.Faster:Faster';
    const allOppositeKey = 'activity:com.example.shop.Opposite:Opposite';
    const unchangedKey = 'activity:com.example.shop.Unchanged:Unchanged';

    const before = makeSession({
      visits: [
        // Slower screen (+400 ms): api goes +550 (same way -> cause), db goes -150 (other way -> offset)
        ...makeVisitsForMedians(slowerKey, [1_000, 1_000, 1_000], 1, {
          breakdown: {
            api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
          },
        }),
        // Faster screen (-500 ms): api goes -700 (same way -> cause), inflate goes +200 (other way -> offset)
        ...makeVisitsForMedians(fasterKey, [1_500, 1_500, 1_500], 10, {
          breakdown: {
            api: { waitingMs: 1_000, parallelMs: 0, confidence: 'measured' },
            inflate: { waitingMs: 100, parallelMs: 0, confidence: 'measured' },
          },
        }),
        // Slower screen (+300 ms) where every recorded step actually got faster
        ...makeVisitsForMedians(allOppositeKey, [1_000, 1_000, 1_000], 20, {
          breakdown: {
            api: { waitingMs: 250, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 120, parallelMs: 0, confidence: 'approximate' },
          },
        }),
        // Unchanged screen (+20 ms) with moving steps -> neither causes nor offsets
        ...makeVisitsForMedians(unchangedKey, [1_000, 1_000, 1_000], 30, {
          breakdown: {
            api: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
          },
        }),
      ],
    });

    const after = makeSession({
      visits: [
        ...makeVisitsForMedians(slowerKey, [1_400, 1_400, 1_400], 1, {
          breakdown: {
            api: { waitingMs: 850, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 250, parallelMs: 0, confidence: 'measured' },
          },
        }),
        ...makeVisitsForMedians(fasterKey, [1_000, 1_000, 1_000], 10, {
          breakdown: {
            api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
            inflate: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
          },
        }),
        ...makeVisitsForMedians(allOppositeKey, [1_300, 1_300, 1_300], 20, {
          breakdown: {
            api: { waitingMs: 200, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 100, parallelMs: 0, confidence: 'approximate' },
          },
        }),
        ...makeVisitsForMedians(unchangedKey, [1_020, 1_020, 1_020], 30, {
          breakdown: {
            api: { waitingMs: 500, parallelMs: 0, confidence: 'measured' },
          },
        }),
      ],
    });

    const cmp = compareRecordedSessions(before, after);
    const byKey = new Map(cmp.screens.map((s) => [s.screenKey, s]));

    const slowerRow = byKey.get(slowerKey)!;
    expect(slowerRow.whyChanged.map((d) => [d.category, d.deltaWaitingMs])).toEqual([['api', 550]]);
    expect(slowerRow.offsettingChanges.map((d) => [d.category, d.deltaWaitingMs])).toEqual([['db', -150]]);

    const fasterRow = byKey.get(fasterKey)!;
    expect(fasterRow.whyChanged.map((d) => [d.category, d.deltaWaitingMs])).toEqual([['api', -700]]);
    expect(fasterRow.offsettingChanges.map((d) => [d.category, d.deltaWaitingMs])).toEqual([
      ['inflate', 200],
    ]);

    const oppositeRow = byKey.get(allOppositeKey)!;
    expect(oppositeRow.whyChanged).toEqual([]);
    expect(oppositeRow.offsettingChanges.map((d) => [d.category, d.deltaWaitingMs])).toEqual([
      ['api', -50],
      ['db', -20],
    ]);

    const unchangedRow = byKey.get(unchangedKey)!;
    expect(unchangedRow.whyChanged).toEqual([]);
    expect(unchangedRow.offsettingChanges).toEqual([]);

    expect(cmp.measuredDrivers.map((d) => [d.screenKey, d.category])).toEqual([
      [fasterKey, 'api'],
      [slowerKey, 'api'],
    ]);
    expect(cmp.suspectedDrivers).toEqual([]);
    expect(cmp.offsettingDrivers.map((d) => [d.screenKey, d.category, d.deltaWaitingMs])).toEqual([
      [fasterKey, 'inflate', 200],
      [slowerKey, 'db', -150],
      [allOppositeKey, 'api', -50],
      [allOppositeKey, 'db', -20],
    ]);
  });

  it('requires at least 1,000 frames per side before judging late frames (999 vs 1,000 boundaries)', () => {
    expect(COMPARISON_MIN_FRAMES_PER_SIDE).toBe(1_000);
    expect(REPORT_THRESHOLDS.comparisonMinFramesPerSide).toBe(1_000);

    const withFrames = (total: number, late: number) =>
      makeSession({
        buckets: [makeBucket(0, { frames: { total, late, frozen: 0 } })],
      });

    // Before has 999 frames (2.0% late), after has 1,000 frames (12.0% late) -> not_enough_data
    const beforeShort = compareRecordedSessions(withFrames(999, 20), withFrames(1_000, 120));
    expect(beforeShort.lateFramePercentDelta).toMatchObject({
      delta: null,
      deltaPercent: null,
      direction: 'not_enough_data',
    });
    expect(beforeShort.lateFramePercentDelta.before).toBeCloseTo((20 * 100) / 999, 4);
    expect(beforeShort.lateFramePercentDelta.after).toBe(12);

    // After has 999 frames -> not_enough_data
    const afterShort = compareRecordedSessions(withFrames(1_000, 20), withFrames(999, 120));
    expect(afterShort.lateFramePercentDelta).toMatchObject({
      delta: null,
      deltaPercent: null,
      direction: 'not_enough_data',
    });

    // Both have 999 frames -> not_enough_data
    const bothShort = compareRecordedSessions(withFrames(999, 20), withFrames(999, 120));
    expect(bothShort.lateFramePercentDelta.direction).toBe('not_enough_data');

    // Both have exact 1,000 frames (2.0% -> 12.0%) -> judged with existing METRIC_DEADBANDS.percent -> regressed
    const exact1000Regressed = compareRecordedSessions(withFrames(1_000, 20), withFrames(1_000, 120));
    expect(exact1000Regressed.lateFramePercentDelta).toMatchObject({
      before: 2,
      after: 12,
      delta: 10,
      direction: 'regressed',
    });

    // Both have 1,000 frames with +0.3 pp delta -> unchanged via existing METRIC_DEADBANDS.percent
    const exact1000Unchanged = compareRecordedSessions(withFrames(1_000, 20), withFrames(1_000, 23));
    expect(exact1000Unchanged.lateFramePercentDelta.direction).toBe('unchanged');

    // Zero frames -> unavailable
    const zeroFrames = compareRecordedSessions(withFrames(0, 0), withFrames(1_000, 20));
    expect(zeroFrames.lateFramePercentDelta.direction).toBe('unavailable');

    // Not comparable with 999 frames -> unavailable
    const incompatible = compareRecordedSessions(
      withFrames(999, 20),
      makeSession({
        header: makeHeader({ network: { type: 'cellular', mocksActive: false } }),
        buckets: [makeBucket(0, { frames: { total: 1_000, late: 120, frozen: 0 } })],
      }),
    );
    expect(incompatible.lateFramePercentDelta.direction).toBe('unavailable');
  });

  it('produces plain Compare verdicts naming the main screen and softens estimates with "probably"', () => {
    const checkoutKey = 'activity:com.example.shop.Checkout:Checkout';
    const searchKey = 'activity:com.example.shop.Search:Search';
    const homeKey = 'activity:com.example.shop.Home:Home';
    const settingsKey = 'fragment:com.example.shop.Settings:Settings';
    const missingKey = 'activity:com.example.shop.Missing:Missing';
    const helpKey = 'activity:com.example.shop.Help:Help';
    const profileKey = 'activity:com.example.shop.Profile:Profile';

    // 1. Measured single slowdown -> "Checkout got 0.31 s slower."
    const measuredSlower = compareRecordedSessions(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_200, 1_200, 1_200], 1, {
          timeToReadyConfidence: 'measured',
        }),
      }),
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_510, 1_510, 1_510], 1, {
          timeToReadyConfidence: 'measured',
        }),
      }),
    );
    expect(measuredSlower.screens[0]).toMatchObject({
      isEstimated: false,
      verdict: 'slower',
      verdictLabel: 'Slower',
    });
    expect(measuredSlower.verdict).toEqual({
      outcome: 'slower',
      label: 'Slower',
      headline: 'Checkout got 0.31 s slower.',
      mainScreenKey: checkoutKey,
      details: [],
    });

    // 2. Measured single speedup -> "Checkout got 0.31 s faster."
    const measuredFaster = compareRecordedSessions(
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_510, 1_510, 1_510], 1, {
          timeToReadyConfidence: 'measured',
        }),
      }),
      makeSession({
        visits: makeVisitsForMedians(checkoutKey, [1_200, 1_200, 1_200], 1, {
          timeToReadyConfidence: 'measured',
        }),
      }),
    );
    expect(measuredFaster.screens[0]).toMatchObject({
      isEstimated: false,
      verdict: 'faster',
      verdictLabel: 'Faster',
    });
    expect(measuredFaster.verdict).toEqual({
      outcome: 'faster',
      label: 'Faster',
      headline: 'Checkout got 0.31 s faster.',
      mainScreenKey: checkoutKey,
      details: [],
    });

    // 3. Estimated slowdown & speedup -> "Probably slower" / "Probably faster" and "probably ... about ..."
    const estimatedSlower = compareRecordedSessions(
      makeSession({
        visits: makeVisitsForMedians(searchKey, [910, 910, 910], 1, {
          timeToReadyConfidence: 'approximate',
        }),
      }),
      makeSession({
        visits: makeVisitsForMedians(searchKey, [1_310, 1_310, 1_310], 1, {
          timeToReadyConfidence: 'approximate',
        }),
      }),
    );
    expect(estimatedSlower.screens[0]).toMatchObject({
      isEstimated: true,
      verdict: 'slower',
      verdictLabel: 'Probably slower',
    });
    expect(estimatedSlower.verdict).toEqual({
      outcome: 'slower',
      label: 'Probably slower',
      headline: 'Search probably got about 0.40 s slower.',
      mainScreenKey: searchKey,
      details: [],
    });

    const estimatedFaster = compareRecordedSessions(
      makeSession({
        visits: makeVisitsForMedians(searchKey, [1_310, 1_310, 1_310], 1, {
          timeToReadyConfidence: 'approximate',
        }),
      }),
      makeSession({
        visits: makeVisitsForMedians(searchKey, [910, 910, 910], 1, {
          timeToReadyConfidence: 'measured',
        }),
      }),
    );
    expect(estimatedFaster.screens[0]).toMatchObject({
      isEstimated: true,
      verdict: 'faster',
      verdictLabel: 'Probably faster',
    });
    expect(estimatedFaster.verdict).toEqual({
      outcome: 'faster',
      label: 'Probably faster',
      headline: 'Search probably got about 0.40 s faster.',
      mainScreenKey: searchKey,
      details: [],
    });

    // 4. Two faster screens pick the largest speedup first
    const twoFaster = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [1_000, 1_000, 1_000], 1),
          ...makeVisitsForMedians(searchKey, [1_700, 1_700, 1_700], 10),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [800, 800, 800], 1), // -200 ms
          ...makeVisitsForMedians(searchKey, [1_000, 1_000, 1_000], 10), // -700 ms (main!)
        ],
      }),
    );
    expect(twoFaster.verdict.mainScreenKey).toBe(searchKey);
    expect(twoFaster.verdict.headline).toBe('Search got 0.70 s faster.');
    expect(twoFaster.verdict.details).toEqual(['Checkout got faster too, by 0.20 s.']);

    // 5. Mixed pair with every verdict kind -> names largest slowdown first, then plain details
    const mixed = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(searchKey, [900, 900, 900], 1, { timeToReadyConfidence: 'approximate' }),
          ...makeVisitsForMedians(checkoutKey, [2_400, 2_400, 2_400], 10),
          ...makeVisitsForMedians(homeKey, [600, 600, 600], 20),
          ...makeVisitsForMedians(settingsKey, [500, 500], 30),
          ...makeVisitsForMedians(missingKey, [null, null, null], 40),
          ...makeVisitsForMedians(helpKey, [700, 700, 700], 50),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(searchKey, [1_300, 1_300, 1_300], 1, {
            timeToReadyConfidence: 'approximate',
          }),
          ...makeVisitsForMedians(checkoutKey, [1_700, 1_700, 1_700], 10),
          ...makeVisitsForMedians(homeKey, [640, 640, 640], 20),
          ...makeVisitsForMedians(settingsKey, [520, 520], 30),
          ...makeVisitsForMedians(missingKey, [700, 700, 700], 40),
          ...makeVisitsForMedians(profileKey, [470, 470, 470], 60),
        ],
      }),
    );
    expect(mixed.verdict).toEqual({
      outcome: 'mixed',
      label: 'Mixed',
      headline: 'Search probably got about 0.40 s slower.',
      mainScreenKey: searchKey,
      details: [
        'Checkout got faster, by 0.70 s.',
        'Home did not really change.',
        'Settings had too few visits to judge.',
        'Missing had no recorded time to ready.',
        'Profile only opened in the after session.',
        'Help only opened in the before session.',
      ],
    });

    // 6. Estimated second changed screens soften details with "probably got" (both same-direction and opposite-direction)
    const catalogKey = 'activity:com.example.shop.Catalog:Catalog';
    const estimatedOthers = compareRecordedSessions(
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [1_000, 1_000, 1_000], 1, {
            timeToReadyConfidence: 'measured',
          }),
          ...makeVisitsForMedians(searchKey, [900, 900, 900], 10, { timeToReadyConfidence: 'approximate' }),
          ...makeVisitsForMedians(catalogKey, [1_250, 1_250, 1_250], 20, {
            timeToReadyConfidence: 'approximate',
          }),
        ],
      }),
      makeSession({
        visits: [
          ...makeVisitsForMedians(checkoutKey, [1_800, 1_800, 1_800], 1, {
            timeToReadyConfidence: 'measured',
          }),
          ...makeVisitsForMedians(searchKey, [1_200, 1_200, 1_200], 10, {
            timeToReadyConfidence: 'approximate',
          }),
          ...makeVisitsForMedians(catalogKey, [1_000, 1_000, 1_000], 20, {
            timeToReadyConfidence: 'approximate',
          }),
        ],
      }),
    );
    expect(estimatedOthers.verdict.headline).toBe('Checkout got 0.80 s slower.');
    expect(estimatedOthers.verdict.details).toEqual([
      'Search probably got slower too, by about 0.30 s.',
      'Catalog probably got faster, by about 0.25 s.',
    ]);

    // 7. Not enough data and not comparable headlines avoid direction words
    const notEnough = compareRecordedSessions(
      makeSession({ visits: makeVisitsForMedians(homeKey, [500, 600], 1) }),
      makeSession({ visits: makeVisitsForMedians(homeKey, [900, 950], 1) }),
    );
    expect(notEnough.verdict.outcome).toBe('not_enough_data');
    expect(notEnough.verdict.headline.toLowerCase()).not.toContain('slower');
    expect(notEnough.verdict.headline.toLowerCase()).not.toContain('faster');
    expect(notEnough.verdict.mainScreenKey).toBeNull();
  });
});
