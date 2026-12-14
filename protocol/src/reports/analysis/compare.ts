/**
 * Before vs After session comparison analysis for Lionscope Reports (ADR 0006 §5).
 *
 * Ports comparison deadbands and paired-screen rollups from closed PR #142
 * (`origin/feat/report-diff-engine`, `protocol/src/reportDiff.ts`) adapted to
 * `RecordedSessionV1` (per-screen Δmedian time-to-ready, `max(100 ms, 10%)` deadband,
 * 3-visit minimum per side, and MEASURED/SUSPECTED why-it-changed breakdown drivers).
 */
import {
  BREAKDOWN_CATEGORIES,
  type BreakdownCategory,
  type RecordedSessionV1,
  type RecordedStartupSource,
} from '../types.ts';
import {
  BREAKDOWN_CATEGORY_LABELS,
  COMPARISON_APPROXIMATE_DRIVER_CONFIRM_NOTE,
  COMPARISON_MIN_VISITS_PER_SIDE,
  METRIC_DEADBANDS,
  NOT_AVAILABLE_YET,
  NOT_COMPARABLE,
  NOT_ENOUGH_DATA,
  NO_REAL_CHANGE,
  type EvidenceLevel,
  type MetricDelta,
  type MetricPolarity,
  type ReportStatus,
} from './constants.ts';
import { checkSessionComparability, type SessionComparability } from './comparability.ts';
import type { ScreenAnalysis, ScreenBreakdownCategoryAnalysis } from './screens.ts';
import { analyzeRecordedSession, type SessionReportAnalysis } from './session.ts';
import type { StartupTypeAnalysis } from './startups.ts';
import {
  compareCodePoints,
  computeMetricDelta,
  computeTimeToReadyDeadbandMs,
  formatMsPlain,
  formatSignedDeltaPlain,
  isWithinTimeToReadyDeadband,
  normalizeZero,
} from './stats.ts';

export const SCREEN_COMPARISON_VERDICTS = [
  'faster',
  'slower',
  'no_real_change',
  'not_enough_data',
  'not_available',
  'not_comparable',
  'before_only',
  'after_only',
] as const;
export type ScreenComparisonVerdict = (typeof SCREEN_COMPARISON_VERDICTS)[number];

export const SCREEN_COMPARISON_VERDICT_LABELS: Readonly<Record<ScreenComparisonVerdict, string>> =
  Object.freeze({
    faster: 'Faster',
    slower: 'Slower',
    no_real_change: NO_REAL_CHANGE,
    not_enough_data: NOT_ENOUGH_DATA,
    not_available: NOT_AVAILABLE_YET,
    not_comparable: NOT_COMPARABLE,
    before_only: 'Only in before',
    after_only: 'Only in after',
  });

export type ComparisonPresence = 'both' | 'before_only' | 'after_only';

export interface ScreenComparisonSide {
  visitCount: number;
  readyVisitCount: number;
  medianTimeToReadyMs: number | null;
  p90TimeToReadyMs: number | null;
  status: ReportStatus;
  statusLabel: string;
  timeToReadyEvidence: EvidenceLevel | null;
  biggestTimeCostLabel: string;
}

export interface ComparisonDriver {
  screenKey: string;
  screenLabel: string;
  category: BreakdownCategory;
  label: string;
  beforeWaitingMs: number;
  afterWaitingMs: number;
  deltaWaitingMs: number;
  evidence: EvidenceLevel;
  confirmNote: string | null;
  summary: string;
}

export interface ScreenComparisonRow {
  screenKey: string;
  label: string;
  presence: ComparisonPresence;
  before: ScreenComparisonSide | null;
  after: ScreenComparisonSide | null;
  deltaMedianMs: number | null;
  deltaPercent: number | null;
  deadbandMs: number | null;
  verdict: ScreenComparisonVerdict;
  verdictLabel: string;
  whyChanged: ComparisonDriver[];
}

export interface PairedComparisonSummary {
  pairedCount: number;
  beforeOnlyCount: number;
  afterOnlyCount: number;
  fasterCount: number;
  slowerCount: number;
  noRealChangeCount: number;
  notEnoughDataCount: number;
  notAvailableCount: number;
  notComparableCount: number;
}

export type SessionComparisonOutcome =
  'not_comparable' | 'faster' | 'slower' | 'mixed' | 'no_real_change' | 'not_enough_data' | 'not_available';

export interface SessionComparisonVerdict {
  outcome: SessionComparisonOutcome;
  label: string;
  headline: string;
}

export interface SessionComparisonAnalysis {
  comparability: SessionComparability;
  before: SessionReportAnalysis;
  after: SessionReportAnalysis;
  verdict: SessionComparisonVerdict;
  screens: ScreenComparisonRow[];
  pairedSummary: PairedComparisonSummary;
  measuredDrivers: ComparisonDriver[];
  suspectedDrivers: ComparisonDriver[];
  startupDeltas: {
    cold: MetricDelta;
    warm: MetricDelta;
    hot: MetricDelta;
  };
  /** Set when the sessions measured app start with different sources; app start deltas are then Not comparable. */
  startupSourceReason: string | null;
  lateFramePercentDelta: MetricDelta;
  stallCountDelta: MetricDelta;
  crashCountDelta: MetricDelta;
  anrCountDelta: MetricDelta;
}

function summarizeSide(screen: ScreenAnalysis): ScreenComparisonSide {
  return {
    visitCount: screen.visitCount,
    readyVisitCount: screen.readyVisitCount,
    medianTimeToReadyMs: screen.medianTimeToReadyMs,
    p90TimeToReadyMs: screen.p90TimeToReadyMs,
    status: screen.status,
    statusLabel: screen.statusLabel,
    timeToReadyEvidence: screen.timeToReadyEvidence,
    biggestTimeCostLabel: screen.biggestTimeCostLabel,
  };
}

function isSideMeasuredForDriver(
  screen: ScreenAnalysis,
  entry: ScreenBreakdownCategoryAnalysis | undefined,
  waitingMs: number,
): boolean {
  if (screen.timeToReadyEvidence !== 'MEASURED') return false;
  const hasMeasuredWaitingBreakdown = screen.breakdown.some(
    (b) => b.totalWaitingMs > 0 && b.evidence === 'MEASURED',
  );
  if (!hasMeasuredWaitingBreakdown) return false;
  if (waitingMs > 0) {
    return entry?.evidence === 'MEASURED';
  }
  return true;
}

function nonComparableMetricDelta(
  before: number | null,
  after: number | null,
  polarity: MetricPolarity,
): MetricDelta {
  return {
    before: before !== null && Number.isFinite(before) ? normalizeZero(before) : null,
    after: after !== null && Number.isFinite(after) ? normalizeZero(after) : null,
    delta: null,
    deltaPercent: null,
    direction: 'unavailable',
    polarity,
  };
}

const STARTUP_SOURCE_NAMES: Readonly<Record<RecordedStartupSource, string>> = Object.freeze({
  sdk: 'the Lionscope SDK',
  adb: 'adb',
});

/** Why app start cannot be compared when the sessions measured it with different sources, else null. */
function startupSourceMismatchReason(
  before: RecordedStartupSource | null,
  after: RecordedStartupSource | null,
): string | null {
  if (before === null || after === null || before === after) return null;
  return `Different measurement source: app start was measured by ${STARTUP_SOURCE_NAMES[before]} in the before session and by ${STARTUP_SOURCE_NAMES[after]} in the after session.`;
}

/**
 * App start change for one launch type, judged like a screen's time to ready: "Not enough data" with fewer than
 * `COMPARISON_MIN_VISITS_PER_SIDE` launches with a TTID on a side, then "Not comparable" when the sessions measured
 * app start with different sources (SDK vs adb, see `sessionStartupSource`), then "No real change" within
 * `max(100 ms, 10 %)` of the before median, else Faster or Slower.
 */
function computeStartupDelta(
  before: StartupTypeAnalysis,
  after: StartupTypeAnalysis,
  comparable: boolean,
  sourcesDiffer: boolean,
): MetricDelta {
  const bMedian = before.medianTtidMs;
  const aMedian = after.medianTtidMs;
  if (!comparable) return nonComparableMetricDelta(bMedian, aMedian, 'lower_is_better');
  const delta = computeMetricDelta(bMedian, aMedian, 'lower_is_better');
  if (delta.direction === 'unavailable' || bMedian === null || aMedian === null) return delta;
  if (
    before.measuredTtidCount < COMPARISON_MIN_VISITS_PER_SIDE ||
    after.measuredTtidCount < COMPARISON_MIN_VISITS_PER_SIDE
  ) {
    return { ...delta, delta: null, deltaPercent: null, direction: 'not_enough_data' };
  }
  if (sourcesDiffer) return { ...delta, delta: null, deltaPercent: null, direction: 'not_comparable' };
  if (isWithinTimeToReadyDeadband(bMedian, aMedian)) return { ...delta, direction: 'unchanged' };
  return delta;
}

function buildScreenWhyChanged(
  beforeScreen: ScreenAnalysis,
  afterScreen: ScreenAnalysis,
): ComparisonDriver[] {
  const beforeMap = new Map(beforeScreen.breakdown.map((b) => [b.category, b]));
  const afterMap = new Map(afterScreen.breakdown.map((b) => [b.category, b]));
  const drivers: ComparisonDriver[] = [];

  for (const category of BREAKDOWN_CATEGORIES) {
    const bEntry = beforeMap.get(category);
    const aEntry = afterMap.get(category);
    const beforeWaitingMs = bEntry?.meanWaitingMs ?? 0;
    const afterWaitingMs = aEntry?.meanWaitingMs ?? 0;

    if (beforeWaitingMs <= 0 && afterWaitingMs <= 0) continue;
    const deltaWaitingMs = normalizeZero(afterWaitingMs - beforeWaitingMs);
    if (Math.abs(deltaWaitingMs) < METRIC_DEADBANDS.timeMs.absThreshold) continue;

    const beforeSideMeasured = isSideMeasuredForDriver(beforeScreen, bEntry, beforeWaitingMs);
    const afterSideMeasured = isSideMeasuredForDriver(afterScreen, aEntry, afterWaitingMs);
    const evidence: EvidenceLevel = beforeSideMeasured && afterSideMeasured ? 'MEASURED' : 'SUSPECTED';
    const confirmNote =
      evidence === 'MEASURED'
        ? null
        : (aEntry?.confirmNote ??
          bEntry?.confirmNote ??
          beforeScreen.timeToReadyConfirmNote ??
          afterScreen.timeToReadyConfirmNote ??
          COMPARISON_APPROXIMATE_DRIVER_CONFIRM_NOTE);
    const label = BREAKDOWN_CATEGORY_LABELS[category];

    drivers.push({
      screenKey: afterScreen.screenKey,
      screenLabel: afterScreen.label,
      category,
      label,
      beforeWaitingMs: normalizeZero(beforeWaitingMs),
      afterWaitingMs: normalizeZero(afterWaitingMs),
      deltaWaitingMs,
      evidence,
      confirmNote,
      summary: `${afterScreen.label}: ${label} shifted ${formatSignedDeltaPlain(deltaWaitingMs)} per visit (${formatMsPlain(beforeWaitingMs)} → ${formatMsPlain(afterWaitingMs)}).`,
    });
  }

  drivers.sort((a, b) => {
    const absDiff = Math.abs(b.deltaWaitingMs) - Math.abs(a.deltaWaitingMs);
    if (absDiff !== 0) return absDiff;
    if (a.evidence !== b.evidence) return a.evidence === 'MEASURED' ? -1 : 1;
    return compareCodePoints(a.category, b.category);
  });

  return drivers;
}

const VERDICT_SORT_ORDER: Readonly<Record<ScreenComparisonVerdict, number>> = {
  slower: 0,
  faster: 1,
  no_real_change: 2,
  not_enough_data: 3,
  not_available: 4,
  not_comparable: 5,
  after_only: 6,
  before_only: 7,
};

function compareScreenRows(a: ScreenComparisonRow, b: ScreenComparisonRow): number {
  const orderDiff = VERDICT_SORT_ORDER[a.verdict] - VERDICT_SORT_ORDER[b.verdict];
  if (orderDiff !== 0) return orderDiff;

  if (a.verdict === 'slower' && b.verdict === 'slower') {
    const diff = (b.deltaMedianMs ?? 0) - (a.deltaMedianMs ?? 0);
    if (diff !== 0) return diff;
  } else if (a.verdict === 'faster' && b.verdict === 'faster') {
    const diff = (a.deltaMedianMs ?? 0) - (b.deltaMedianMs ?? 0);
    if (diff !== 0) return diff;
  }

  return compareCodePoints(a.label, b.label) || compareCodePoints(a.screenKey, b.screenKey);
}

function buildTopVerdict(
  comparability: SessionComparability,
  summary: PairedComparisonSummary,
): SessionComparisonVerdict {
  if (!comparability.comparable) {
    const reasonText = comparability.reasons.map((r) => r.title).join('; ');
    return {
      outcome: 'not_comparable',
      label: NOT_COMPARABLE,
      headline: `${NOT_COMPARABLE}: ${reasonText}.`,
    };
  }

  if (summary.fasterCount > 0 && summary.slowerCount > 0) {
    return {
      outcome: 'mixed',
      label: 'Mixed',
      headline: `Mixed: ${summary.fasterCount} screen${summary.fasterCount === 1 ? '' : 's'} got faster and ${summary.slowerCount} got slower.`,
    };
  }
  if (summary.slowerCount > 0) {
    return {
      outcome: 'slower',
      label: 'Slower',
      headline: `${summary.slowerCount} screen${summary.slowerCount === 1 ? '' : 's'} got slower.`,
    };
  }
  if (summary.fasterCount > 0) {
    return {
      outcome: 'faster',
      label: 'Faster',
      headline: `${summary.fasterCount} screen${summary.fasterCount === 1 ? '' : 's'} got faster.`,
    };
  }
  if (summary.noRealChangeCount > 0) {
    return {
      outcome: 'no_real_change',
      label: NO_REAL_CHANGE,
      headline: `${NO_REAL_CHANGE} across ${summary.noRealChangeCount} comparable screen${summary.noRealChangeCount === 1 ? '' : 's'}.`,
    };
  }
  if (summary.notEnoughDataCount > 0) {
    return {
      outcome: 'not_enough_data',
      label: NOT_ENOUGH_DATA,
      headline: `${NOT_ENOUGH_DATA}: comparable screens need at least ${COMPARISON_MIN_VISITS_PER_SIDE} ready visits on each side.`,
    };
  }
  return {
    outcome: 'not_available',
    label: NOT_AVAILABLE_YET,
    headline: 'Screen time-to-ready comparison data is not available yet.',
  };
}

/**
 * Compares two `RecordedSessionV1` recordings end-to-end: comparability check, per-screen Δmedian
 * time-to-ready with deadbands and the 3-visit minimum rule, why-it-changed drivers, and session deltas.
 */
export function compareRecordedSessions(
  beforeSession: RecordedSessionV1,
  afterSession: RecordedSessionV1,
): SessionComparisonAnalysis {
  const comparability = checkSessionComparability(beforeSession, afterSession);
  const before = analyzeRecordedSession(beforeSession);
  const after = analyzeRecordedSession(afterSession);

  const beforeMap = new Map(before.screens.map((s) => [s.screenKey, s]));
  const afterMap = new Map(after.screens.map((s) => [s.screenKey, s]));
  const allKeys = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);

  const screens: ScreenComparisonRow[] = [];
  const allDrivers: ComparisonDriver[] = [];

  const pairedSummary: PairedComparisonSummary = {
    pairedCount: 0,
    beforeOnlyCount: 0,
    afterOnlyCount: 0,
    fasterCount: 0,
    slowerCount: 0,
    noRealChangeCount: 0,
    notEnoughDataCount: 0,
    notAvailableCount: 0,
    notComparableCount: 0,
  };

  for (const screenKey of allKeys) {
    const bScreen = beforeMap.get(screenKey) ?? null;
    const aScreen = afterMap.get(screenKey) ?? null;
    const presence: ComparisonPresence =
      bScreen !== null && aScreen !== null ? 'both' : bScreen !== null ? 'before_only' : 'after_only';
    const ref = aScreen ?? bScreen!;

    let deltaMedianMs: number | null = null;
    let deltaPercent: number | null = null;
    let deadbandMs: number | null = null;
    let verdict: ScreenComparisonVerdict;
    let whyChanged: ComparisonDriver[] = [];

    if (presence === 'before_only') {
      pairedSummary.beforeOnlyCount += 1;
      verdict = 'before_only';
    } else if (presence === 'after_only') {
      pairedSummary.afterOnlyCount += 1;
      verdict = 'after_only';
    } else if (!comparability.comparable) {
      pairedSummary.pairedCount += 1;
      pairedSummary.notComparableCount += 1;
      verdict = 'not_comparable';
    } else {
      pairedSummary.pairedCount += 1;
      const bMedian = bScreen!.medianTimeToReadyMs;
      const aMedian = aScreen!.medianTimeToReadyMs;

      if (
        bMedian === null ||
        aMedian === null ||
        bScreen!.readyVisitCount === 0 ||
        aScreen!.readyVisitCount === 0
      ) {
        verdict = 'not_available';
        pairedSummary.notAvailableCount += 1;
      } else {
        deltaMedianMs = normalizeZero(aMedian - bMedian);
        deltaPercent =
          deltaMedianMs === 0
            ? 0
            : bMedian === 0
              ? null
              : normalizeZero((deltaMedianMs / Math.abs(bMedian)) * 100);
        deadbandMs = computeTimeToReadyDeadbandMs(bMedian);

        if (
          bScreen!.readyVisitCount < COMPARISON_MIN_VISITS_PER_SIDE ||
          aScreen!.readyVisitCount < COMPARISON_MIN_VISITS_PER_SIDE
        ) {
          verdict = 'not_enough_data';
          pairedSummary.notEnoughDataCount += 1;
        } else if (isWithinTimeToReadyDeadband(bMedian, aMedian)) {
          verdict = 'no_real_change';
          pairedSummary.noRealChangeCount += 1;
        } else if (deltaMedianMs < 0) {
          verdict = 'faster';
          pairedSummary.fasterCount += 1;
        } else {
          verdict = 'slower';
          pairedSummary.slowerCount += 1;
        }

        if (verdict === 'faster' || verdict === 'slower') {
          whyChanged = buildScreenWhyChanged(bScreen!, aScreen!);
          for (const driver of whyChanged) allDrivers.push(driver);
        }
      }
    }

    screens.push({
      screenKey,
      label: ref.label,
      presence,
      before: bScreen ? summarizeSide(bScreen) : null,
      after: aScreen ? summarizeSide(aScreen) : null,
      deltaMedianMs,
      deltaPercent,
      deadbandMs,
      verdict,
      verdictLabel: SCREEN_COMPARISON_VERDICT_LABELS[verdict],
      whyChanged,
    });
  }

  screens.sort(compareScreenRows);

  allDrivers.sort((a, b) => {
    const absDiff = Math.abs(b.deltaWaitingMs) - Math.abs(a.deltaWaitingMs);
    if (absDiff !== 0) return absDiff;
    return compareCodePoints(a.screenKey, b.screenKey) || compareCodePoints(a.category, b.category);
  });

  const measuredDrivers = allDrivers.filter((d) => d.evidence === 'MEASURED');
  const suspectedDrivers = allDrivers.filter((d) => d.evidence === 'SUSPECTED');

  const deltaFor = (
    bVal: number | null,
    aVal: number | null,
    deadband: (typeof METRIC_DEADBANDS)[keyof typeof METRIC_DEADBANDS],
  ): MetricDelta =>
    comparability.comparable
      ? computeMetricDelta(bVal, aVal, 'lower_is_better', deadband)
      : nonComparableMetricDelta(bVal, aVal, 'lower_is_better');

  const startupSourceReason = startupSourceMismatchReason(before.startups.source, after.startups.source);
  const startupDeltaFor = (type: 'cold' | 'warm' | 'hot'): MetricDelta =>
    computeStartupDelta(
      before.startups.byType[type],
      after.startups.byType[type],
      comparability.comparable,
      startupSourceReason !== null,
    );
  const startupDeltas = {
    cold: startupDeltaFor('cold'),
    warm: startupDeltaFor('warm'),
    hot: startupDeltaFor('hot'),
  };

  const lateFramePercentDelta = deltaFor(
    before.tiles.lateFrames.latePercent,
    after.tiles.lateFrames.latePercent,
    METRIC_DEADBANDS.percent,
  );
  const stallCountDelta = deltaFor(
    before.tiles.stability.totalStalls,
    after.tiles.stability.totalStalls,
    METRIC_DEADBANDS.failureCount,
  );
  const crashCountDelta = deltaFor(before.crashesCount, after.crashesCount, METRIC_DEADBANDS.failureCount);
  const anrCountDelta = deltaFor(before.anrsCount, after.anrsCount, METRIC_DEADBANDS.failureCount);

  return {
    comparability,
    before,
    after,
    verdict: buildTopVerdict(comparability, pairedSummary),
    screens,
    pairedSummary,
    measuredDrivers,
    suspectedDrivers,
    startupDeltas,
    startupSourceReason,
    lateFramePercentDelta,
    stallCountDelta,
    crashCountDelta,
    anrCountDelta,
  };
}
