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
  COMPARISON_MIN_FRAMES_PER_SIDE,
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
  isEstimated: boolean;
  before: ScreenComparisonSide | null;
  after: ScreenComparisonSide | null;
  deltaMedianMs: number | null;
  deltaPercent: number | null;
  deadbandMs: number | null;
  verdict: ScreenComparisonVerdict;
  verdictLabel: string;
  /** Breakdown steps that moved in the same direction as the screen change. */
  whyChanged: ComparisonDriver[];
  /** Breakdown steps that moved in the opposite direction of the screen change. */
  offsettingChanges: ComparisonDriver[];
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
  /** Screen named by `headline` when a real change occurred or on no real change; else null. */
  mainScreenKey: string | null;
  /** Plain follow-up sentences summarizing other changed, unchanged, unclear, and single-side screens. */
  details: string[];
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
  /** Steps across changed screens that moved in the opposite direction of their screen's change. */
  offsettingDrivers: ComparisonDriver[];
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

/**
 * Compares overall late-frame percentages only when both sessions have at least
 * `COMPARISON_MIN_FRAMES_PER_SIDE` frames; otherwise returns `'not_enough_data'`.
 */
function computeLateFramesDelta(
  beforeLate: SessionReportAnalysis['tiles']['lateFrames'],
  afterLate: SessionReportAnalysis['tiles']['lateFrames'],
  comparable: boolean,
): MetricDelta {
  const bPct = beforeLate.latePercent;
  const aPct = afterLate.latePercent;
  if (!comparable) return nonComparableMetricDelta(bPct, aPct, 'lower_is_better');
  if (bPct === null || aPct === null || !Number.isFinite(bPct) || !Number.isFinite(aPct)) {
    return computeMetricDelta(bPct, aPct, 'lower_is_better', METRIC_DEADBANDS.percent);
  }
  if (
    beforeLate.totalFrames < COMPARISON_MIN_FRAMES_PER_SIDE ||
    afterLate.totalFrames < COMPARISON_MIN_FRAMES_PER_SIDE
  ) {
    return {
      before: normalizeZero(bPct),
      after: normalizeZero(aPct),
      delta: null,
      deltaPercent: null,
      direction: 'not_enough_data',
      polarity: 'lower_is_better',
    };
  }
  return computeMetricDelta(bPct, aPct, 'lower_is_better', METRIC_DEADBANDS.percent);
}

function compareDrivers(a: ComparisonDriver, b: ComparisonDriver): number {
  const absDiff = Math.abs(b.deltaWaitingMs) - Math.abs(a.deltaWaitingMs);
  if (absDiff !== 0) return absDiff;
  if (a.evidence !== b.evidence) return a.evidence === 'MEASURED' ? -1 : 1;
  return compareCodePoints(a.screenKey, b.screenKey) || compareCodePoints(a.category, b.category);
}

function buildScreenStepChanges(
  beforeScreen: ScreenAnalysis,
  afterScreen: ScreenAnalysis,
  deltaMedianMs: number,
): { whyChanged: ComparisonDriver[]; offsettingChanges: ComparisonDriver[] } {
  const beforeMap = new Map(beforeScreen.breakdown.map((b) => [b.category, b]));
  const afterMap = new Map(afterScreen.breakdown.map((b) => [b.category, b]));
  const whyChanged: ComparisonDriver[] = [];
  const offsettingChanges: ComparisonDriver[] = [];
  const targetSign = Math.sign(deltaMedianMs);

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

    const visitNoun =
      beforeScreen.readyVisitCount < beforeScreen.visitCount ||
      afterScreen.readyVisitCount < afterScreen.visitCount
        ? 'timed visit'
        : 'visit';

    const driver: ComparisonDriver = {
      screenKey: afterScreen.screenKey,
      screenLabel: afterScreen.label,
      category,
      label,
      beforeWaitingMs: normalizeZero(beforeWaitingMs),
      afterWaitingMs: normalizeZero(afterWaitingMs),
      deltaWaitingMs,
      evidence,
      confirmNote,
      summary: `${afterScreen.label}: ${label} shifted ${formatSignedDeltaPlain(deltaWaitingMs, { estimated: evidence !== 'MEASURED' })} per ${visitNoun} (${formatMsPlain(beforeWaitingMs, { estimated: !beforeSideMeasured })} → ${formatMsPlain(afterWaitingMs, { estimated: !afterSideMeasured })}).`,
    };

    if (Math.sign(deltaWaitingMs) === targetSign) {
      whyChanged.push(driver);
    } else {
      offsettingChanges.push(driver);
    }
  }

  whyChanged.sort(compareDrivers);
  offsettingChanges.sort(compareDrivers);
  return { whyChanged, offsettingChanges };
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
  } else if (a.verdict === 'no_real_change' && b.verdict === 'no_real_change') {
    const diff = Math.abs(b.deltaMedianMs ?? 0) - Math.abs(a.deltaMedianMs ?? 0);
    if (diff !== 0) return diff;
  }

  return compareCodePoints(a.label, b.label) || compareCodePoints(a.screenKey, b.screenKey);
}

function joinPlainNames(names: readonly string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function formatChangeAmount(row: ScreenComparisonRow): string {
  const formatted = formatMsPlain(row.deltaMedianMs === null ? null : Math.abs(row.deltaMedianMs));
  return row.isEstimated ? `about ${formatted}` : formatted;
}

function hasUntimedVisits(row: Pick<ScreenComparisonRow, 'before' | 'after'>): boolean {
  const beforeHasUntimed = row.before !== null && row.before.readyVisitCount < row.before.visitCount;
  const afterHasUntimed = row.after !== null && row.after.readyVisitCount < row.after.visitCount;
  return beforeHasUntimed || afterHasUntimed;
}

function buildOtherScreenDetails(
  screens: readonly ScreenComparisonRow[],
  mainRow: ScreenComparisonRow | null,
  includeUnchanged: boolean,
): string[] {
  const details: string[] = [];
  for (const row of screens) {
    if (row === mainRow) continue;
    if (row.verdict === 'slower' || row.verdict === 'faster') {
      const verb = row.isEstimated ? 'probably got' : 'got';
      const too = mainRow !== null && row.verdict === mainRow.verdict ? ' too' : '';
      const timedQualifier = hasUntimedVisits(row) ? ' on timed visits' : '';
      details.push(
        `${row.label} ${verb} ${row.verdict}${too}${timedQualifier}, by ${formatChangeAmount(row)}.`,
      );
    }
  }
  const collectRows = (verdict: ScreenComparisonVerdict) =>
    screens.filter((s) => s !== mainRow && s.verdict === verdict);

  if (includeUnchanged) {
    const unchangedRows = collectRows('no_real_change');
    if (unchangedRows.length > 0) {
      const unchanged = unchangedRows.map((s) => s.label);
      const timedQualifier = unchangedRows.some(hasUntimedVisits) ? ' across timed visits' : '';
      details.push(`${joinPlainNames(unchanged)} did not really change${timedQualifier}.`);
    }
  }
  const tooFewRows = collectRows('not_enough_data');
  if (tooFewRows.length > 0) {
    const tooFew = tooFewRows.map((s) => s.label);
    const visitTerm = tooFewRows.some(hasUntimedVisits) ? 'timed visits' : 'visits';
    details.push(`${joinPlainNames(tooFew)} had too few ${visitTerm} to judge.`);
  }
  const notAvailable = collectRows('not_available').map((s) => s.label);
  if (notAvailable.length > 0) details.push(`${joinPlainNames(notAvailable)} had no recorded time to ready.`);
  const afterOnly = collectRows('after_only').map((s) => s.label);
  if (afterOnly.length > 0) details.push(`${joinPlainNames(afterOnly)} only opened in the after session.`);
  const beforeOnly = collectRows('before_only').map((s) => s.label);
  if (beforeOnly.length > 0) details.push(`${joinPlainNames(beforeOnly)} only opened in the before session.`);
  return details;
}

function buildTopVerdict(
  comparability: SessionComparability,
  summary: PairedComparisonSummary,
  screens: readonly ScreenComparisonRow[],
): SessionComparisonVerdict {
  if (!comparability.comparable) {
    const reasonText = comparability.reasons.map((r) => r.title).join('; ');
    return {
      outcome: 'not_comparable',
      label: NOT_COMPARABLE,
      headline: `${NOT_COMPARABLE}: ${reasonText}.`,
      mainScreenKey: null,
      details: [],
    };
  }

  const mainMoved = screens.find((s) => s.verdict === 'slower' || s.verdict === 'faster') ?? null;
  if (mainMoved !== null) {
    const outcome: SessionComparisonOutcome =
      summary.fasterCount > 0 && summary.slowerCount > 0
        ? 'mixed'
        : summary.slowerCount > 0
          ? 'slower'
          : 'faster';
    const dirWord = mainMoved.verdict === 'slower' ? 'slower' : 'faster';
    const verb = mainMoved.isEstimated ? 'probably got' : 'got';
    const timedQualifier = hasUntimedVisits(mainMoved) ? ' on timed visits' : '';
    return {
      outcome,
      label: outcome === 'mixed' ? 'Mixed' : mainMoved.verdictLabel,
      headline: `${mainMoved.label} ${verb} ${formatChangeAmount(mainMoved)} ${dirWord}${timedQualifier}.`,
      mainScreenKey: mainMoved.screenKey,
      details: buildOtherScreenDetails(screens, mainMoved, true),
    };
  }

  if (summary.noRealChangeCount > 0) {
    const mainUnchanged = screens.find((s) => s.verdict === 'no_real_change') ?? null;
    const noRealChangeUntimed = screens.some((s) => s.verdict === 'no_real_change' && hasUntimedVisits(s));
    return {
      outcome: 'no_real_change',
      label: NO_REAL_CHANGE,
      headline: noRealChangeUntimed
        ? `${NO_REAL_CHANGE} across timed visits on ${summary.noRealChangeCount} comparable screen${summary.noRealChangeCount === 1 ? '' : 's'}.`
        : `${NO_REAL_CHANGE} across ${summary.noRealChangeCount} comparable screen${summary.noRealChangeCount === 1 ? '' : 's'}.`,
      mainScreenKey: mainUnchanged?.screenKey ?? null,
      details: buildOtherScreenDetails(screens, null, false),
    };
  }
  if (summary.notEnoughDataCount > 0) {
    const notEnoughUntimed = screens.some((s) => s.verdict === 'not_enough_data' && hasUntimedVisits(s));
    const visitTerm = notEnoughUntimed ? 'timed visits' : 'ready visits';
    return {
      outcome: 'not_enough_data',
      label: NOT_ENOUGH_DATA,
      headline: `${NOT_ENOUGH_DATA}: comparable screens need at least ${COMPARISON_MIN_VISITS_PER_SIDE} ${visitTerm} on each side.`,
      mainScreenKey: null,
      details: buildOtherScreenDetails(screens, null, false),
    };
  }
  return {
    outcome: 'not_available',
    label: NOT_AVAILABLE_YET,
    headline: 'Screen time-to-ready comparison data is not available yet.',
    mainScreenKey: null,
    details: buildOtherScreenDetails(screens, null, false),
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
  const allOffsettingDrivers: ComparisonDriver[] = [];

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
    let offsettingChanges: ComparisonDriver[] = [];

    const isEstimated =
      bScreen?.timeToReadyEvidence === 'SUSPECTED' || aScreen?.timeToReadyEvidence === 'SUSPECTED';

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

        if ((verdict === 'faster' || verdict === 'slower') && deltaMedianMs !== null) {
          const stepChanges = buildScreenStepChanges(bScreen!, aScreen!, deltaMedianMs);
          whyChanged = stepChanges.whyChanged;
          offsettingChanges = stepChanges.offsettingChanges;
          for (const driver of whyChanged) allDrivers.push(driver);
          for (const driver of offsettingChanges) allOffsettingDrivers.push(driver);
        }
      }
    }

    const verdictLabel =
      isEstimated && (verdict === 'slower' || verdict === 'faster')
        ? verdict === 'slower'
          ? 'Probably slower'
          : 'Probably faster'
        : SCREEN_COMPARISON_VERDICT_LABELS[verdict];

    screens.push({
      screenKey,
      label: ref.label,
      presence,
      isEstimated,
      before: bScreen ? summarizeSide(bScreen) : null,
      after: aScreen ? summarizeSide(aScreen) : null,
      deltaMedianMs,
      deltaPercent,
      deadbandMs,
      verdict,
      verdictLabel,
      whyChanged,
      offsettingChanges,
    });
  }

  screens.sort(compareScreenRows);

  allDrivers.sort(compareDrivers);
  allOffsettingDrivers.sort(compareDrivers);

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

  const lateFramePercentDelta = computeLateFramesDelta(
    before.tiles.lateFrames,
    after.tiles.lateFrames,
    comparability.comparable,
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
    verdict: buildTopVerdict(comparability, pairedSummary, screens),
    screens,
    pairedSummary,
    measuredDrivers,
    suspectedDrivers,
    offsettingDrivers: allOffsettingDrivers,
    startupDeltas,
    startupSourceReason,
    lateFramePercentDelta,
    stallCountDelta,
    crashCountDelta,
    anrCountDelta,
  };
}
