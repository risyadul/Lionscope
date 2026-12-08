// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, DEFAULT_SDK_OPTIONS } from '../src/wire.ts';
import {
  computeMetricDelta,
  detectComparisonWarnings,
  diffReportKpis,
  diffReportLibraries,
  diffReportScreens,
  diffReportSnapshots,
  DURATION_SKEW_RATIO,
  METRIC_DEADBANDS,
  REPORT_KPI_SPECS,
  REPORT_SCHEMA_VERSION,
  screenDiffKey,
  VSYNC_MISMATCH_THRESHOLD_MS,
  type ReportKpis,
  type ReportLibraryAttributionRow,
  type ReportScreenScorecardRow,
  type ReportSnapshotV1,
} from '../src/report.ts';

function makeKpis(overrides: Partial<ReportKpis> = {}): ReportKpis {
  return {
    durationMs: 10_000,
    renderedFrames: 600,
    jankFrames: 12,
    slowFrames: 18,
    jankPercent: 2.0,
    slowPercent: 3.0,
    meanFps: 59.0,
    p50FrameMs: 8.0,
    p90FrameMs: 14.0,
    p99FrameMs: 22.0,
    maxFrameMs: 32.0,
    frameIntervalMs: 16.67,
    meanCpuPercent: 18.0,
    peakCpuPercent: 45.0,
    meanPssMb: 120.0,
    peakPssMb: 150.0,
    peakJavaHeapMb: 42.0,
    peakNativeHeapMb: 36.0,
    stallCount: 0,
    totalStallMs: 0,
    worstStallMs: null,
    strictModeCount: 0,
    inflateCount: 10,
    totalInflateMs: 40.0,
    maxInflateMs: 12.0,
    httpCount: 10,
    httpErrorCount: 0,
    httpFailedCount: 0,
    httpTotalDurationMs: 420.0,
    httpP90DurationMs: 85.0,
    httpTotalRequestBytes: 4_096,
    httpTotalResponseBytes: 65_536,
    visitCount: 4,
    spanCount: 120,
    mainThreadSelfMs: 200.0,
    thirdPartyMainThreadSelfMs: 60.0,
    thirdPartyMainThreadSharePercent: 30.0,
    coldStartTtidMedianMs: 420.0,
    coldStartTtfdMedianMs: 780.0,
    crashCount: 0,
    transactionFailureCount: 0,
    maxSavedStateBytes: 8_192,
    ...overrides,
  };
}

function makeScreenRow(overrides: Partial<ReportScreenScorecardRow> = {}): ReportScreenScorecardRow {
  const name = overrides.name ?? 'Home';
  const className = overrides.className !== undefined ? overrides.className : 'com.example.shop.HomeActivity';
  const kind = overrides.kind !== undefined ? overrides.kind : 'activity';
  return {
    key: overrides.key ?? (className ? `${kind ?? 'unknown'}:${className}:${name}` : name),
    name,
    className,
    kind,
    visitCount: 2,
    totalDurationMs: 5_000,
    medianTimeToReadyMs: 300,
    maxTimeToReadyMs: 360,
    renderedFrames: 200,
    jankFrames: 4,
    slowFrames: 6,
    jankPercent: 2.0,
    slowPercent: 3.0,
    typicalP90Ms: 14.0,
    worstP90Ms: 18.0,
    dominantStage: { stage: 'draw', ms: 3.2 },
    stallCount: 0,
    blockedMs: 0,
    inflateCount: 3,
    inflateMs: 15.0,
    httpCount: 4,
    httpErrorCount: 0,
    httpFailedCount: 0,
    dbQueryCount: 2,
    dbTotalMs: 8.0,
    mainThreadSelfMs: 60.0,
    thirdPartyMainThreadSelfMs: 20.0,
    maxViewCount: 80,
    maxViewDepth: 8,
    ...overrides,
  };
}

function makeLibraryRow(overrides: Partial<ReportLibraryAttributionRow> = {}): ReportLibraryAttributionRow {
  return {
    lib: 'app',
    displayName: 'app',
    kind: 'app',
    thirdParty: false,
    mainThreadSelfMs: 140.0,
    sharePercent: 70.0,
    mainThreadInclusiveMs: 200.0,
    spanCount: 80,
    asyncWallMs: 30.0,
    httpCount: 6,
    httpErrorCount: 0,
    httpFailedCount: 0,
    httpTotalDurationMs: 240.0,
    httpTotalBytes: 32_768,
    dbQueryCount: 2,
    dbTotalMs: 6.0,
    inflateCount: 4,
    inflateMs: 18.0,
    screens: ['Home'],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<ReportSnapshotV1> = {}): ReportSnapshotV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    id: 'rpt_m5abcdef_01234567',
    title: 'Baseline',
    notes: '',
    tags: [],
    createdAt: 1_735_000_010_000,
    updatedAt: 1_735_000_010_000,
    sessionStartedAt: 1_735_000_000_000,
    windowStartTs: 1_735_000_000_000,
    windowEndTs: 1_735_000_010_000,
    durationMs: 10_000,
    ongoingAtCapture: false,
    environment: {
      packageName: 'com.example.shop',
      appVersion: '1.2.0',
      processName: 'com.example.shop',
      deviceSerial: 'R58M123456A',
      deviceModel: 'Pixel 9a',
      deviceProduct: 'tegu',
      apiLevel: 36,
      isEmulator: false,
      emulatorRenderer: null,
      cores: 8,
      vsyncPeriodMs: 16.67,
      sdkConnected: true,
      sdkVersion: '0.14.0',
      deviceProtocolVersion: 16,
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      frameSource: 'sdk',
      permissions: { ...DEFAULT_PERMISSIONS },
      serverVersion: '0.14.0',
    },
    privacy: {
      includesRawLogcat: false,
      includesHttpBodies: false,
      httpRedacted: true,
      storageReadAllowed: true,
      dbLabelsMasked: false,
    },
    dataQuality: {
      truncated: false,
      truncatedStreams: [],
      downsampledStreams: [],
      droppedSpans: 0,
      evictedSpans: 0,
      totalSpansSeen: 120,
      droppedFrames: 0,
      hasPerfetto: false,
      perfettoTruncated: false,
      approximateClock: false,
      notes: [],
    },
    aggregates: {
      kpis: makeKpis(),
      byScreen: [makeScreenRow()],
      byLibrary: [
        makeLibraryRow(),
        makeLibraryRow({
          lib: 'androidx.room:room-runtime',
          displayName: 'room-runtime',
          kind: 'androidx',
          thirdParty: true,
          mainThreadSelfMs: 60.0,
          sharePercent: 30.0,
          mainThreadInclusiveMs: 60.0,
          spanCount: 40,
          httpCount: 0,
          httpTotalDurationMs: 0,
          httpTotalBytes: 0,
          dbQueryCount: 8,
          dbTotalMs: 24.0,
          inflateCount: 0,
          inflateMs: 0,
        }),
      ],
      bottlenecks: [],
    },
    tables: { labels: [], libraries: [] },
    visits: [],
    streams: {
      cpu: [],
      memory: [],
      frames: [],
      breakdown: [],
      screens: [],
      events: [],
      stalls: [],
      strictMode: [],
      inflates: [],
      viewTrees: [],
      http: [],
      savedStates: [],
      transactionFailures: [],
      appStartups: [],
      crashes: [],
    },
    ...overrides,
  };
}

describe('reportDiff module browser safety and exports', () => {
  it('keeps protocol/src/reportDiff.ts free of zod imports and re-exported via ./report', () => {
    const diffSource = readFileSync(new URL('../src/reportDiff.ts', import.meta.url), 'utf8');
    expect(diffSource).not.toMatch(/\bfrom\s+['"]zod['"]/);
    expect(diffSource).not.toMatch(/\brequire\(\s*['"]zod['"]\s*\)/);
    expect(diffSource).not.toMatch(/\bimport\s+['"]zod['"]/);
    expect(diffSource).not.toMatch(/\breportSchema\b/);

    const reportSource = readFileSync(new URL('../src/report.ts', import.meta.url), 'utf8');
    expect(reportSource).toContain("export * from './reportDiff.ts';");

    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports['./report']).toBe('./src/report.ts');
  });
});

describe('computeMetricDelta', () => {
  it('returns unavailable when either side is null or non-finite', () => {
    expect(computeMetricDelta(null, 10, 'lower_is_better')).toEqual({
      before: null,
      after: 10,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
      polarity: 'lower_is_better',
    });
    expect(computeMetricDelta(10, null, 'higher_is_better')).toEqual({
      before: 10,
      after: null,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
      polarity: 'higher_is_better',
    });
    expect(computeMetricDelta(null, null, 'neutral')).toEqual({
      before: null,
      after: null,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
      polarity: 'neutral',
    });
    expect(computeMetricDelta(Number.NaN, 5, 'lower_is_better').direction).toBe('unavailable');
    expect(computeMetricDelta(5, Number.POSITIVE_INFINITY, 'lower_is_better').direction).toBe('unavailable');
  });

  it('handles exact zero-change (before === after including 0 -> 0 and 3 -> 3)', () => {
    expect(computeMetricDelta(0, 0, 'lower_is_better', METRIC_DEADBANDS.failureCount)).toEqual({
      before: 0,
      after: 0,
      delta: 0,
      deltaPercent: 0,
      direction: 'unchanged',
      polarity: 'lower_is_better',
    });
    expect(computeMetricDelta(3, 3, 'lower_is_better', METRIC_DEADBANDS.timeMs)).toEqual({
      before: 3,
      after: 3,
      delta: 0,
      deltaPercent: 0,
      direction: 'unchanged',
      polarity: 'lower_is_better',
    });
    expect(computeMetricDelta(-0, 0, 'higher_is_better', METRIC_DEADBANDS.fps)).toEqual({
      before: 0,
      after: 0,
      delta: 0,
      deltaPercent: 0,
      direction: 'unchanged',
      polarity: 'higher_is_better',
    });
  });

  it('protects zero-baselines (0 -> X) without Infinity or NaN', () => {
    const regressed = computeMetricDelta(0, 5, 'lower_is_better', METRIC_DEADBANDS.failureCount);
    expect(regressed).toEqual({
      before: 0,
      after: 5,
      delta: 5,
      deltaPercent: null,
      direction: 'regressed',
      polarity: 'lower_is_better',
    });
    expect(Number.isNaN(regressed.deltaPercent)).toBe(false);

    const improvedFps = computeMetricDelta(0, 60, 'higher_is_better', METRIC_DEADBANDS.fps);
    expect(improvedFps).toEqual({
      before: 0,
      after: 60,
      delta: 60,
      deltaPercent: null,
      direction: 'improved',
      polarity: 'higher_is_better',
    });

    // Zero-baseline still respects absolute noise floor when configured
    const noisyJank = computeMetricDelta(0, 0.3, 'lower_is_better', METRIC_DEADBANDS.percent);
    expect(noisyJank.delta).toBeCloseTo(0.3);
    expect(noisyJank.deltaPercent).toBeNull();
    expect(noisyJank.direction).toBe('unchanged');

    const realJank = computeMetricDelta(0, 0.8, 'lower_is_better', METRIC_DEADBANDS.percent);
    expect(realJank.delta).toBeCloseTo(0.8);
    expect(realJank.deltaPercent).toBeNull();
    expect(realJank.direction).toBe('regressed');
  });

  it('disables relative-% deadband completely for discrete failure counts (100 -> 101 regressed)', () => {
    const failureKeys = [
      'crashCount',
      'transactionFailureCount',
      'httpErrorCount',
      'httpFailedCount',
    ] as const;

    for (const key of failureKeys) {
      expect(REPORT_KPI_SPECS[key].deadband.relPercentThreshold).toBe(0);
      expect(REPORT_KPI_SPECS[key].deadband.absThreshold).toBe(0);

      const d = computeMetricDelta(100, 101, REPORT_KPI_SPECS[key].polarity, REPORT_KPI_SPECS[key].deadband);
      expect(d.delta).toBe(1);
      expect(d.deltaPercent).toBe(1);
      expect(d.direction).toBe('regressed');

      const improved = computeMetricDelta(
        100,
        99,
        REPORT_KPI_SPECS[key].polarity,
        REPORT_KPI_SPECS[key].deadband,
      );
      expect(improved.direction).toBe('improved');
    }

    // End-to-end through diffReportKpis as well
    const kpis = diffReportKpis(
      makeKpis({
        crashCount: 100,
        transactionFailureCount: 100,
        httpErrorCount: 100,
        httpFailedCount: 100,
      }),
      makeKpis({
        crashCount: 101,
        transactionFailureCount: 101,
        httpErrorCount: 101,
        httpFailedCount: 101,
      }),
    );
    expect(kpis.crashCount.direction).toBe('regressed');
    expect(kpis.transactionFailureCount.direction).toBe('regressed');
    expect(kpis.httpErrorCount.direction).toBe('regressed');
    expect(kpis.httpFailedCount.direction).toBe('regressed');
  });

  it('applies explicit absThreshold and softAbsThreshold deadbands per metric unit', () => {
    // Percent (0.5 pp hard floor, 2.0 pp soft cap, 5% rel)
    expect(computeMetricDelta(1.0, 1.4, 'lower_is_better', METRIC_DEADBANDS.percent).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(1.0, 1.6, 'lower_is_better', METRIC_DEADBANDS.percent).direction).toBe(
      'regressed',
    );
    expect(computeMetricDelta(50.0, 51.0, 'lower_is_better', METRIC_DEADBANDS.percent).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(80.0, 82.5, 'lower_is_better', METRIC_DEADBANDS.percent).direction).toBe(
      'regressed',
    );

    // Time ms (1.0 ms hard floor, 5.0 ms soft cap, 5% rel)
    expect(computeMetricDelta(16.0, 16.9, 'lower_is_better', METRIC_DEADBANDS.timeMs).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(16.0, 17.5, 'lower_is_better', METRIC_DEADBANDS.timeMs).direction).toBe(
      'regressed',
    );
    expect(computeMetricDelta(100.0, 102.0, 'lower_is_better', METRIC_DEADBANDS.timeMs).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(200.0, 206.0, 'lower_is_better', METRIC_DEADBANDS.timeMs).direction).toBe(
      'regressed',
    );

    // Memory MB (2.0 MB hard floor, 16.0 MB soft cap, 5% rel)
    expect(computeMetricDelta(100.0, 101.5, 'lower_is_better', METRIC_DEADBANDS.memoryMb).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(100.0, 103.0, 'lower_is_better', METRIC_DEADBANDS.memoryMb).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(100.0, 106.0, 'lower_is_better', METRIC_DEADBANDS.memoryMb).direction).toBe(
      'regressed',
    );
    expect(computeMetricDelta(500.0, 520.0, 'lower_is_better', METRIC_DEADBANDS.memoryMb).direction).toBe(
      'regressed',
    );

    // FPS (higher_is_better, 1.0 FPS hard floor, 3.0 FPS soft cap, 3% rel)
    expect(computeMetricDelta(60.0, 59.4, 'higher_is_better', METRIC_DEADBANDS.fps).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(60.0, 58.5, 'higher_is_better', METRIC_DEADBANDS.fps).direction).toBe(
      'unchanged',
    );
    expect(computeMetricDelta(60.0, 56.5, 'higher_is_better', METRIC_DEADBANDS.fps).direction).toBe(
      'regressed',
    );
    expect(computeMetricDelta(30.0, 32.0, 'higher_is_better', METRIC_DEADBANDS.fps).direction).toBe(
      'improved',
    );
  });

  it('maps polarities correctly across lower_is_better, higher_is_better, and neutral KPIs', () => {
    expect(REPORT_KPI_SPECS.meanFps.polarity).toBe('higher_is_better');
    expect(REPORT_KPI_SPECS.durationMs.polarity).toBe('neutral');
    expect(REPORT_KPI_SPECS.renderedFrames.polarity).toBe('neutral');
    expect(REPORT_KPI_SPECS.httpCount.polarity).toBe('neutral');
    expect(REPORT_KPI_SPECS.visitCount.polarity).toBe('neutral');

    const kpis = diffReportKpis(
      makeKpis({
        durationMs: 10_000,
        renderedFrames: 500,
        httpCount: 10,
        visitCount: 2,
        meanFps: 45,
        p90FrameMs: 24,
      }),
      makeKpis({
        durationMs: 25_000,
        renderedFrames: 1_200,
        httpCount: 30,
        visitCount: 8,
        meanFps: 58,
        p90FrameMs: 14,
      }),
    );

    expect(kpis.durationMs.delta).toBe(15_000);
    expect(kpis.durationMs.direction).toBe('unchanged');
    expect(kpis.renderedFrames.delta).toBe(700);
    expect(kpis.renderedFrames.direction).toBe('unchanged');
    expect(kpis.httpCount.delta).toBe(20);
    expect(kpis.httpCount.direction).toBe('unchanged');
    expect(kpis.visitCount.delta).toBe(6);
    expect(kpis.visitCount.direction).toBe('unchanged');
    expect(kpis.meanFps.direction).toBe('improved');
    expect(kpis.p90FrameMs.direction).toBe('improved');
  });
});

describe('diffReportScreens', () => {
  it('joins by composite ${kind}:${className}:${name} to prevent same-name collisions across packages', () => {
    const shopDetailBefore = makeScreenRow({
      name: 'Detail',
      className: 'com.example.shop.DetailActivity',
      kind: 'activity',
      jankPercent: 2.0,
      jankFrames: 4,
      renderedFrames: 200,
    });
    const cartDetailBefore = makeScreenRow({
      name: 'Detail',
      className: 'com.example.cart.DetailActivity',
      kind: 'activity',
      jankPercent: 10.0,
      jankFrames: 20,
      renderedFrames: 200,
    });
    const shopDetailAfter = makeScreenRow({
      name: 'Detail',
      className: 'com.example.shop.DetailActivity',
      kind: 'activity',
      jankPercent: 8.0,
      jankFrames: 16,
      renderedFrames: 200,
    });
    const cartDetailAfter = makeScreenRow({
      name: 'Detail',
      className: 'com.example.cart.DetailActivity',
      kind: 'activity',
      jankPercent: 2.0,
      jankFrames: 4,
      renderedFrames: 200,
    });

    const { rows, pairedSummary } = diffReportScreens(
      [shopDetailBefore, cartDetailBefore],
      [shopDetailAfter, cartDetailAfter],
    );

    expect(rows).toHaveLength(2);
    expect(pairedSummary.pairedCount).toBe(2);

    const shopRow = rows.find((r) => r.key === 'activity:com.example.shop.DetailActivity:Detail');
    const cartRow = rows.find((r) => r.key === 'activity:com.example.cart.DetailActivity:Detail');
    expect(shopRow).toBeDefined();
    expect(cartRow).toBeDefined();
    expect(shopRow!.status).toBe('regressed');
    expect(shopRow!.metrics.jankPercent.delta).toBeCloseTo(6.0);
    expect(cartRow!.status).toBe('improved');
    expect(cartRow!.metrics.jankPercent.delta).toBeCloseTo(-8.0);
  });

  it('falls back to screen name only for breakdown-only legacy rows without className', () => {
    expect(screenDiffKey({ kind: null, className: null, name: 'LegacyHome' })).toBe('LegacyHome');
    expect(
      screenDiffKey({
        kind: 'fragment',
        className: 'com.example.HomeFragment',
        name: 'Home',
      }),
    ).toBe('fragment:com.example.HomeFragment:Home');

    const { rows } = diffReportScreens(
      [
        makeScreenRow({
          key: 'LegacyHome',
          name: 'LegacyHome',
          className: null,
          kind: null,
          jankPercent: 5.0,
        }),
      ],
      [
        makeScreenRow({
          key: 'LegacyHome',
          name: 'LegacyHome',
          className: null,
          kind: null,
          jankPercent: 1.0,
        }),
      ],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe('LegacyHome');
    expect(rows[0]!.presence).toBe('both');
    expect(rows[0]!.metrics.jankPercent.direction).toBe('improved');
  });

  it('tracks presence and excludes unpaired screens from paired summary rollups', () => {
    const homeBefore = makeScreenRow({
      name: 'Home',
      className: 'com.example.HomeActivity',
      kind: 'activity',
      renderedFrames: 100,
      jankFrames: 2,
      slowFrames: 3,
      jankPercent: 2.0,
      slowPercent: 3.0,
      typicalP90Ms: 14.0,
      medianTimeToReadyMs: 300,
      stallCount: 0,
      blockedMs: 0,
      mainThreadSelfMs: 50,
      thirdPartyMainThreadSelfMs: 10,
    });
    const checkoutBeforeOnly = makeScreenRow({
      name: 'Checkout',
      className: 'com.example.CheckoutActivity',
      kind: 'activity',
      renderedFrames: 100,
      jankFrames: 80,
      slowFrames: 90,
      jankPercent: 80.0,
      slowPercent: 90.0,
      typicalP90Ms: 65.0,
      medianTimeToReadyMs: 2_000,
      stallCount: 5,
      blockedMs: 1_500,
      mainThreadSelfMs: 900,
      thirdPartyMainThreadSelfMs: 400,
    });
    const homeAfter = makeScreenRow({
      name: 'Home',
      className: 'com.example.HomeActivity',
      kind: 'activity',
      renderedFrames: 100,
      jankFrames: 2,
      slowFrames: 3,
      jankPercent: 2.0,
      slowPercent: 3.0,
      typicalP90Ms: 14.0,
      medianTimeToReadyMs: 300,
      stallCount: 0,
      blockedMs: 0,
      mainThreadSelfMs: 50,
      thirdPartyMainThreadSelfMs: 10,
    });
    const settingsAfterOnly = makeScreenRow({
      name: 'Settings',
      className: 'com.example.SettingsActivity',
      kind: 'activity',
      renderedFrames: 100,
      jankFrames: 0,
      slowFrames: 0,
      jankPercent: 0,
      slowPercent: 0,
      typicalP90Ms: 6.0,
      medianTimeToReadyMs: 80,
      stallCount: 0,
      blockedMs: 0,
      mainThreadSelfMs: 10,
      thirdPartyMainThreadSelfMs: 0,
    });

    const { rows, pairedSummary } = diffReportScreens(
      [homeBefore, checkoutBeforeOnly],
      [homeAfter, settingsAfterOnly],
    );

    expect(pairedSummary.pairedCount).toBe(1);
    expect(pairedSummary.beforeOnlyCount).toBe(1);
    expect(pairedSummary.afterOnlyCount).toBe(1);
    expect(pairedSummary.unchangedCount).toBe(1);
    expect(pairedSummary.regressedCount).toBe(0);
    expect(pairedSummary.improvedCount).toBe(0);

    // Paired rollup reflects Home ONLY — Checkout's 80% jank and Settings' 0% jank are excluded
    expect(pairedSummary.totals.renderedFrames.before).toBe(100);
    expect(pairedSummary.totals.renderedFrames.after).toBe(100);
    expect(pairedSummary.totals.jankPercent.before).toBeCloseTo(2.0);
    expect(pairedSummary.totals.jankPercent.after).toBeCloseTo(2.0);
    expect(pairedSummary.totals.jankPercent.direction).toBe('unchanged');
    expect(pairedSummary.totals.stallCount.before).toBe(0);
    expect(pairedSummary.totals.stallCount.after).toBe(0);
    expect(pairedSummary.totals.blockedMs.before).toBe(0);
    expect(pairedSummary.totals.mainThreadSelfMs.before).toBe(50);
    expect(pairedSummary.totals.mainThreadSelfMs.after).toBe(50);

    const checkoutRow = rows.find((r) => r.name === 'Checkout');
    const settingsRow = rows.find((r) => r.name === 'Settings');
    expect(checkoutRow!.presence).toBe('before_only');
    expect(checkoutRow!.status).toBe('unavailable');
    expect(checkoutRow!.metrics.jankPercent.direction).toBe('unavailable');
    expect(settingsRow!.presence).toBe('after_only');
    expect(settingsRow!.status).toBe('unavailable');
  });

  it('returns unavailable paired rollup totals when zero screens overlap', () => {
    const { pairedSummary } = diffReportScreens(
      [makeScreenRow({ name: 'OnlyBefore', className: 'com.example.OnlyBefore' })],
      [makeScreenRow({ name: 'OnlyAfter', className: 'com.example.OnlyAfter' })],
    );
    expect(pairedSummary.pairedCount).toBe(0);
    expect(pairedSummary.beforeOnlyCount).toBe(1);
    expect(pairedSummary.afterOnlyCount).toBe(1);
    expect(pairedSummary.totals.jankPercent.direction).toBe('unavailable');
    expect(pairedSummary.totals.renderedFrames.direction).toBe('unavailable');
    expect(pairedSummary.totals.stallCount.direction).toBe('unavailable');
  });

  it('sorts regressions first with deterministic localeCompare tie-breaks', () => {
    const regZ = makeScreenRow({
      name: 'Zeta',
      className: 'com.example.ZetaActivity',
      jankPercent: 2.0,
    });
    const regA = makeScreenRow({
      name: 'Alpha',
      className: 'com.example.AlphaActivity',
      jankPercent: 2.0,
    });
    const imp = makeScreenRow({
      name: 'Beta',
      className: 'com.example.BetaActivity',
      jankPercent: 12.0,
    });
    const unch = makeScreenRow({
      name: 'Gamma',
      className: 'com.example.GammaActivity',
      jankPercent: 2.0,
    });
    const onlyBefore = makeScreenRow({
      name: 'Delta',
      className: 'com.example.DeltaActivity',
    });
    const onlyAfter = makeScreenRow({
      name: 'Epsilon',
      className: 'com.example.EpsilonActivity',
    });

    const { rows } = diffReportScreens(
      [onlyBefore, unch, imp, regZ, regA],
      [
        onlyAfter,
        unch,
        { ...imp, jankPercent: 1.0 },
        { ...regZ, jankPercent: 10.0 },
        { ...regA, jankPercent: 10.0 },
      ],
    );

    expect(rows.map((r) => `${r.name}:${r.presence}:${r.status}`)).toEqual([
      'Alpha:both:regressed',
      'Zeta:both:regressed',
      'Beta:both:improved',
      'Gamma:both:unchanged',
      'Epsilon:after_only:unavailable',
      'Delta:before_only:unavailable',
    ]);
  });
});

describe('diffReportLibraries', () => {
  it('joins by exact lib coordinate, tracks additions/removals, and computes thirdPartyMainThreadShareDeltaPp', () => {
    const beforeLibs: ReportLibraryAttributionRow[] = [
      makeLibraryRow({
        lib: 'app',
        displayName: 'app',
        kind: 'app',
        thirdParty: false,
        mainThreadSelfMs: 100,
        sharePercent: 50,
        spanCount: 40,
      }),
      makeLibraryRow({
        lib: 'androidx.room:room-runtime',
        displayName: 'room-runtime',
        kind: 'androidx',
        thirdParty: true,
        mainThreadSelfMs: 60,
        sharePercent: 30,
        spanCount: 20,
        dbQueryCount: 5,
        dbTotalMs: 20,
      }),
      makeLibraryRow({
        lib: 'com.legacy.ads:sdk',
        displayName: 'sdk',
        kind: 'third_party',
        thirdParty: true,
        mainThreadSelfMs: 40,
        sharePercent: 20,
        spanCount: 15,
        httpCount: 3,
        httpTotalDurationMs: 180,
      }),
    ];

    const afterLibs: ReportLibraryAttributionRow[] = [
      makeLibraryRow({
        lib: 'app',
        displayName: 'app',
        kind: 'app',
        thirdParty: false,
        mainThreadSelfMs: 100,
        sharePercent: 62.5,
        spanCount: 42,
      }),
      makeLibraryRow({
        lib: 'androidx.room:room-runtime',
        displayName: 'room-runtime',
        kind: 'androidx',
        thirdParty: true,
        mainThreadSelfMs: 40,
        sharePercent: 25.0,
        spanCount: 18,
        dbQueryCount: 4,
        dbTotalMs: 10,
      }),
      makeLibraryRow({
        lib: 'com.squareup.okhttp3:okhttp',
        displayName: 'okhttp',
        kind: 'third_party',
        thirdParty: true,
        mainThreadSelfMs: 20,
        sharePercent: 12.5,
        spanCount: 10,
        httpCount: 5,
        httpErrorCount: 1,
        httpTotalDurationMs: 90,
      }),
    ];

    const summary = diffReportLibraries(beforeLibs, afterLibs, 50.0, 37.5);

    expect(summary.pairedCount).toBe(2);
    expect(summary.beforeOnlyCount).toBe(1);
    expect(summary.afterOnlyCount).toBe(1);

    // Overall third-party share dropped from 50.0% to 37.5% (-12.5 pp -> improved)
    expect(summary.thirdPartyMainThreadShareDeltaPp.before).toBe(50.0);
    expect(summary.thirdPartyMainThreadShareDeltaPp.after).toBe(37.5);
    expect(summary.thirdPartyMainThreadShareDeltaPp.delta).toBeCloseTo(-12.5);
    expect(summary.thirdPartyMainThreadShareDeltaPp.direction).toBe('improved');

    // app stayed at 100 ms; its sharePercent shifted +12.5 pp neutrally (not a false regression!)
    const appRow = summary.rows.find((r) => r.lib === 'app')!;
    expect(appRow.presence).toBe('both');
    expect(appRow.metrics.mainThreadSelfMs.direction).toBe('unchanged');
    expect(appRow.metrics.sharePercent.delta).toBeCloseTo(12.5);
    expect(appRow.metrics.sharePercent.polarity).toBe('neutral');
    expect(appRow.metrics.sharePercent.direction).toBe('unchanged');
    expect(appRow.status).toBe('unchanged');

    // room-runtime improved on mainThreadSelfMs and dbTotalMs
    const roomRow = summary.rows.find((r) => r.lib === 'androidx.room:room-runtime')!;
    expect(roomRow.presence).toBe('both');
    expect(roomRow.metrics.mainThreadSelfMs.delta).toBe(-20);
    expect(roomRow.metrics.mainThreadSelfMs.direction).toBe('improved');
    expect(roomRow.metrics.dbTotalMs.delta).toBe(-10);
    expect(roomRow.metrics.dbTotalMs.direction).toBe('improved');
    expect(roomRow.status).toBe('improved');

    // Removed & added libraries tracked cleanly and excluded from pairedTotals
    const removedRow = summary.rows.find((r) => r.lib === 'com.legacy.ads:sdk')!;
    expect(removedRow.presence).toBe('before_only');
    expect(removedRow.status).toBe('unavailable');
    expect(removedRow.metrics.mainThreadSelfMs.before).toBe(40);
    expect(removedRow.metrics.mainThreadSelfMs.after).toBeNull();

    const addedRow = summary.rows.find((r) => r.lib === 'com.squareup.okhttp3:okhttp')!;
    expect(addedRow.presence).toBe('after_only');
    expect(addedRow.status).toBe('unavailable');
    expect(addedRow.metrics.mainThreadSelfMs.before).toBeNull();
    expect(addedRow.metrics.mainThreadSelfMs.after).toBe(20);

    // pairedTotals sums only app + room-runtime (160 -> 140), excluding ads:sdk & okhttp
    expect(summary.pairedTotals.mainThreadSelfMs.before).toBe(160);
    expect(summary.pairedTotals.mainThreadSelfMs.after).toBe(140);
    expect(summary.pairedTotals.mainThreadSelfMs.direction).toBe('improved');

    // Ordering: improved paired -> unchanged paired -> after_only -> before_only
    expect(summary.rows.map((r) => r.lib)).toEqual([
      'androidx.room:room-runtime',
      'app',
      'com.squareup.okhttp3:okhttp',
      'com.legacy.ads:sdk',
    ]);
  });

  it('derives thirdPartyMainThreadShareDeltaPp from byLibrary when KPI values are omitted', () => {
    const beforeLibs = [
      makeLibraryRow({ lib: 'app', thirdParty: false, mainThreadSelfMs: 80, sharePercent: 100 }),
    ];
    const afterLibs = [
      makeLibraryRow({ lib: 'app', thirdParty: false, mainThreadSelfMs: 80, sharePercent: 80 }),
      makeLibraryRow({
        lib: 'com.tracker:sdk',
        displayName: 'sdk',
        kind: 'third_party',
        thirdParty: true,
        mainThreadSelfMs: 20,
        sharePercent: 20,
      }),
    ];

    const summary = diffReportLibraries(beforeLibs, afterLibs);
    expect(summary.thirdPartyMainThreadShareDeltaPp.before).toBe(0);
    expect(summary.thirdPartyMainThreadShareDeltaPp.after).toBeCloseTo(20);
    expect(summary.thirdPartyMainThreadShareDeltaPp.delta).toBeCloseTo(20);
    expect(summary.thirdPartyMainThreadShareDeltaPp.deltaPercent).toBeNull();
    expect(summary.thirdPartyMainThreadShareDeltaPp.direction).toBe('regressed');
  });
});

describe('detectComparisonWarnings', () => {
  it('returns no warnings for matching environments and complete data', () => {
    const before = makeSnapshot();
    const after = makeSnapshot({ id: 'rpt_m5abcdef_89abcdef', title: 'After' });
    expect(detectComparisonWarnings(before, after)).toEqual([]);
  });

  it('triggers all critical condition-mismatch warnings', () => {
    // different_package
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, packageName: 'com.example.other' },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_package', severity: 'critical' }),
      );
    }

    // emulator_vs_physical
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          isEmulator: true,
          emulatorRenderer: 'host',
        },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'emulator_vs_physical', severity: 'critical' }),
      );
    }

    // emulator_software_renderer (single-side and both-side)
    {
      const before = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          isEmulator: true,
          emulatorRenderer: 'host',
        },
      });
      const after = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          isEmulator: true,
          emulatorRenderer: 'software',
        },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'emulator_software_renderer', severity: 'critical' }),
      );
    }

    // different_frame_source (sdk vs gfxinfo, sdk vs mixed, gfxinfo vs mixed)
    for (const [bSrc, aSrc] of [
      ['sdk', 'gfxinfo'],
      ['sdk', 'mixed'],
      ['gfxinfo', 'mixed'],
      ['sdk', 'none'],
    ] as const) {
      const before = makeSnapshot({
        environment: { ...makeSnapshot().environment, frameSource: bSrc },
      });
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, frameSource: aSrc },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_frame_source', severity: 'critical' }),
      );
    }
  });

  it('triggers all warning-level condition-mismatch warnings with exact thresholds', () => {
    // different_device_model
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, deviceModel: 'Pixel 8 Pro' },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_device_model', severity: 'warning' }),
      );
      expect(warnings.some((w) => w.code === 'different_device_serial')).toBe(false);
    }

    // different_api_level
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, apiLevel: 34 },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_api_level', severity: 'warning' }),
      );
    }

    // different_vsync_period (> 0.5 ms strictly)
    {
      const before = makeSnapshot({
        environment: { ...makeSnapshot().environment, vsyncPeriodMs: 16.67 },
      });
      const withinThreshold = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          vsyncPeriodMs: 16.67 - VSYNC_MISMATCH_THRESHOLD_MS,
        },
      });
      expect(detectComparisonWarnings(before, withinThreshold)).toEqual([]);

      const aboveThreshold = makeSnapshot({
        environment: { ...makeSnapshot().environment, vsyncPeriodMs: 11.11 },
      });
      const warnings = detectComparisonWarnings(before, aboveThreshold);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_vsync_period', severity: 'warning' }),
      );
    }

    // different_sdk_protocol (v16 vs v15 and v16 vs ADB-only)
    {
      const before = makeSnapshot();
      const older = makeSnapshot({
        environment: { ...makeSnapshot().environment, deviceProtocolVersion: 15 },
      });
      expect(detectComparisonWarnings(before, older)).toContainEqual(
        expect.objectContaining({ code: 'different_sdk_protocol', severity: 'warning' }),
      );

      const adbOnly = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          sdkConnected: false,
          sdkVersion: null,
          deviceProtocolVersion: null,
          sdkOptions: null,
        },
      });
      expect(detectComparisonWarnings(before, adbOnly)).toContainEqual(
        expect.objectContaining({ code: 'different_sdk_protocol', severity: 'warning' }),
      );
    }

    // different_sdk_options
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          sdkOptions: { ...DEFAULT_SDK_OPTIONS, stallThresholdMs: 250, strictMode: true },
        },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'different_sdk_options', severity: 'warning' }),
      );
      expect(warnings[0]!.message).toContain('stallThresholdMs');
      expect(warnings[0]!.message).toContain('strictMode');
    }

    // data_truncated_or_dropped across all loss indicators
    const lossVariants: Partial<ReportSnapshotV1['dataQuality']>[] = [
      { truncated: true },
      { truncatedStreams: ['spans'] },
      { downsampledStreams: ['cpu'] },
      { droppedSpans: 12 },
      { evictedSpans: 5 },
      { droppedFrames: 3 },
      { perfettoTruncated: true },
    ];
    for (const dqPatch of lossVariants) {
      const before = makeSnapshot();
      const after = makeSnapshot({
        dataQuality: { ...makeSnapshot().dataQuality, ...dqPatch },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toContainEqual(
        expect.objectContaining({ code: 'data_truncated_or_dropped', severity: 'warning' }),
      );
    }
  });

  it('does not emit a false different_sdk_protocol warning for stopped vs live snapshots on the same protocol', () => {
    const stoppedBaseline = makeSnapshot({
      environment: {
        ...makeSnapshot().environment,
        sdkConnected: false,
        deviceProtocolVersion: 16,
      },
    });
    const liveAfter = makeSnapshot({
      id: 'live',
      environment: {
        ...makeSnapshot().environment,
        sdkConnected: true,
        deviceProtocolVersion: 16,
      },
    });
    expect(detectComparisonWarnings(stoppedBaseline, liveAfter)).toEqual([]);

    // Genuine protocol mismatch between a stopped v15 snapshot and live v16 still warns.
    const stoppedOlder = makeSnapshot({
      environment: {
        ...makeSnapshot().environment,
        sdkConnected: false,
        deviceProtocolVersion: 15,
      },
    });
    expect(detectComparisonWarnings(stoppedOlder, liveAfter)).toContainEqual(
      expect.objectContaining({
        code: 'different_sdk_protocol',
        severity: 'warning',
        beforeValue: 'v15',
        afterValue: 'v16',
      }),
    );

    // One-sided sdkOptions/sdkVersion differences still trigger when both sides used an SDK.
    const stoppedMissingMeta = makeSnapshot({
      environment: {
        ...makeSnapshot().environment,
        sdkConnected: false,
        deviceProtocolVersion: 16,
        sdkOptions: null,
        sdkVersion: null,
      },
    });
    const missingMetaWarnings = detectComparisonWarnings(stoppedMissingMeta, liveAfter);
    expect(missingMetaWarnings.some((w) => w.code === 'different_sdk_protocol')).toBe(false);
    expect(missingMetaWarnings).toContainEqual(
      expect.objectContaining({ code: 'different_sdk_options', severity: 'warning' }),
    );
    expect(missingMetaWarnings).toContainEqual(
      expect.objectContaining({ code: 'different_sdk_version', severity: 'info' }),
    );
  });

  it('triggers all info-level condition-mismatch warnings and sorts by severity', () => {
    // different_device_serial (same model across two units)
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, deviceSerial: 'R58M999999Z' },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toEqual([
        expect.objectContaining({ code: 'different_device_serial', severity: 'info' }),
      ]);
    }

    // duration_skew (>= 2x strictly)
    {
      const before = makeSnapshot({ durationMs: 10_000 });
      const belowSkew = makeSnapshot({ durationMs: 19_999 });
      expect(detectComparisonWarnings(before, belowSkew)).toEqual([]);

      const exactSkew = makeSnapshot({ durationMs: 10_000 * DURATION_SKEW_RATIO });
      expect(detectComparisonWarnings(before, exactSkew)).toEqual([
        expect.objectContaining({ code: 'duration_skew', severity: 'info' }),
      ]);

      const zeroBefore = makeSnapshot({ durationMs: 0 });
      expect(detectComparisonWarnings(zeroBefore, before)).toEqual([
        expect.objectContaining({ code: 'duration_skew', severity: 'info' }),
      ]);
    }

    // different_sdk_version
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, sdkVersion: '0.15.0' },
      });
      expect(detectComparisonWarnings(before, after)).toEqual([
        expect.objectContaining({ code: 'different_sdk_version', severity: 'info' }),
      ]);
    }

    // different_app_version
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: { ...makeSnapshot().environment, appVersion: '1.3.0' },
      });
      expect(detectComparisonWarnings(before, after)).toEqual([
        expect.objectContaining({ code: 'different_app_version', severity: 'info' }),
      ]);
    }

    // permissions_mismatch
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        environment: {
          ...makeSnapshot().environment,
          permissions: { ...DEFAULT_PERMISSIONS, storageRead: false, storageWrite: false },
        },
      });
      const warnings = detectComparisonWarnings(before, after);
      expect(warnings).toEqual([expect.objectContaining({ code: 'permissions_mismatch', severity: 'info' })]);
      expect(warnings[0]!.message).toContain('storageRead');
    }

    // Severity ordering: critical -> warning -> info
    {
      const before = makeSnapshot();
      const after = makeSnapshot({
        durationMs: 30_000,
        environment: {
          ...makeSnapshot().environment,
          packageName: 'com.example.other',
          apiLevel: 33,
          appVersion: '2.0.0',
        },
      });
      const warnings = detectComparisonWarnings(before, after);
      const severities = warnings.map((w) => w.severity);
      expect(severities[0]).toBe('critical');
      expect(severities.indexOf('warning')).toBeGreaterThan(severities.lastIndexOf('critical'));
      expect(severities.indexOf('info')).toBeGreaterThan(severities.lastIndexOf('warning'));
    }
  });
});

describe('diffReportSnapshots', () => {
  it('computes complete Before vs After diff, verdicts, and stays pure/deterministic', () => {
    const before = makeSnapshot({
      id: 'rpt_m5abcdef_11111111',
      title: 'Before fix',
      aggregates: {
        ...makeSnapshot().aggregates,
        kpis: makeKpis({ jankPercent: 8.0, p90FrameMs: 24.0, meanFps: 50.0 }),
      },
    });
    const after = makeSnapshot({
      id: 'rpt_m5abcdef_22222222',
      title: 'After fix',
      aggregates: {
        ...makeSnapshot().aggregates,
        kpis: makeKpis({ jankPercent: 1.5, p90FrameMs: 13.0, meanFps: 59.0 }),
      },
    });

    const diff1 = diffReportSnapshots(before, after);
    const diff2 = diffReportSnapshots(before, after);
    expect(diff1).toEqual(diff2);

    expect(diff1.before.id).toBe('rpt_m5abcdef_11111111');
    expect(diff1.after.id).toBe('rpt_m5abcdef_22222222');
    expect(diff1.warnings).toEqual([]);
    expect(diff1.verdict.verdict).toBe('improved');
    expect(diff1.verdict.hasCriticalWarnings).toBe(false);
    expect(diff1.verdict.improvedKpis).toContain('jankPercent');
    expect(diff1.verdict.improvedKpis).toContain('p90FrameMs');
    expect(diff1.verdict.improvedKpis).toContain('meanFps');
    expect(diff1.verdict.regressedKpis).toEqual([]);

    // Mixed verdict + critical warning note
    const mixedAfter = makeSnapshot({
      id: 'rpt_m5abcdef_33333333',
      environment: { ...makeSnapshot().environment, frameSource: 'gfxinfo' },
      aggregates: {
        ...makeSnapshot().aggregates,
        kpis: makeKpis({ jankPercent: 1.5, crashCount: 1 }),
      },
    });
    const mixedDiff = diffReportSnapshots(before, mixedAfter);
    expect(mixedDiff.verdict.verdict).toBe('mixed');
    expect(mixedDiff.verdict.hasCriticalWarnings).toBe(true);
    expect(mixedDiff.verdict.headline).toContain('critical condition mismatch');
    expect(mixedDiff.verdict.regressedKpis).toContain('crashCount');
    expect(mixedDiff.verdict.improvedKpis).toContain('jankPercent');

    // Identical snapshots -> unchanged verdict
    const identicalDiff = diffReportSnapshots(before, before);
    expect(identicalDiff.verdict.verdict).toBe('unchanged');
  });
});
