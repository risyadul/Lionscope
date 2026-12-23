/**
 * Pure mapping from R12 `compareRecordedSessions` output to the Reports Compare Console view
 * (ADR 0006 §5/§7, issue #175).
 *
 * Verdicts, deltas, deadbands, comparability reasons, and drivers all come from `@lionscope/protocol/reports`.
 * This module resolves the compared pair (never auto-picking an imported copy as default `before`),
 * builds display view-models, and never invents or recomputes verdicts.
 */
import {
  COMPARISON_MIN_FRAMES_PER_SIDE,
  COMPARISON_MIN_VISITS_PER_SIDE,
  NOT_AVAILABLE_YET,
  NOT_COMPARABLE,
  NOT_ENOUGH_DATA,
  NO_REAL_CHANGE,
  TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  checkSessionHeaderComparability,
  formatMsPlain,
  formatReadyTimePlain,
  type ComparisonDriver,
  type EvidenceLevel,
  type MetricDelta,
  type MetricDirection,
  type ScreenComparisonRow,
  type ScreenComparisonSide,
  type ScreenComparisonVerdict,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import { formatDelta } from './formatDelta.ts';
import { formatSessionOptionLabel, type ReportsSessionListItem } from './api.ts';
import {
  findPreviousComparableSession,
  isSessionImported,
  reconcileCompareSession,
  routeForSelectedSession,
} from './sessionMeta.ts';
import type { ReportsRouteState } from './urlState.ts';

export { reconcileCompareSession, routeForSelectedSession };

export type ComparePairResolution =
  | { status: 'loading' }
  | { status: 'too_few'; sessionCount: number }
  | {
      status: 'missing';
      beforeId: string | null;
      afterId: string | null;
      missingBefore: string | null;
      missingAfter: string | null;
    }
  | { status: 'pick_before'; after: ReportsSessionListItem }
  | { status: 'pick_after'; before: ReportsSessionListItem }
  | { status: 'same'; beforeId: string; afterId: string; session: ReportsSessionListItem }
  | {
      status: 'ready';
      before: ReportsSessionListItem;
      after: ReportsSessionListItem;
      /** True when the pair came from defaults rather than explicit `?before=&after=`. */
      defaulted: boolean;
    };

function byId(sessions: readonly ReportsSessionListItem[], id: string | null): ReportsSessionListItem | null {
  if (id === null) return null;
  return sessions.find((item) => item.id === id) ?? null;
}

/** Whether `item` is an imported copy, reading both list-item and header markers. */
export function isImportedCopy(item: ReportsSessionListItem): boolean {
  return isSessionImported(item);
}

/**
 * The default "before" for an "after": the latest earlier complete comparable session that is NOT
 * an imported copy, or `null` when none exists (never falling back to an imported or unfair pair).
 */
export function defaultBeforeFor(
  after: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  return findPreviousComparableSession(after, sessions);
}

/**
 * The default "after" for a "before": the newest strictly newer comparable non-imported session,
 * or `null` when none exists (never falling back to an older, imported, or unfair session).
 */
export function defaultAfterFor(
  before: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  const newer = sessions
    .filter(
      (item) =>
        item.id !== before.id &&
        item.status === 'complete' &&
        !isImportedCopy(item) &&
        (item.startedAt > before.startedAt || (item.startedAt === before.startedAt && item.id > before.id)),
    )
    .sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));

  for (const candidate of newer) {
    if (checkSessionHeaderComparability(before.header, candidate.header).comparable) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves the before/after pair from `?before=&after=`, falling back to the selected session as "after"
 * and its latest earlier comparable non-imported session as "before". Deleted/unknown IDs in the link
 * are surfaced explicitly rather than silently replaced.
 */
export function resolveComparePair(
  route: Pick<ReportsRouteState, 'before' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
): ComparePairResolution {
  if (sessions === null) return { status: 'loading' };

  const explicitAfter = byId(sessions, route.after);
  const explicitBefore = byId(sessions, route.before);
  const missingBefore = route.before !== null && explicitBefore === null ? route.before : null;
  const missingAfterFromRoute = route.after !== null && explicitAfter === null ? route.after : null;
  const missingSessionAsAfter =
    route.after === null &&
    route.session !== null &&
    byId(sessions, route.session) === null &&
    sessions.length >= 2
      ? route.session
      : null;
  const missingAfter = missingAfterFromRoute ?? missingSessionAsAfter;

  if (missingAfter !== null || missingBefore !== null) {
    return {
      status: 'missing',
      beforeId: explicitBefore?.id ?? null,
      afterId: explicitAfter?.id ?? null,
      missingBefore,
      missingAfter,
    };
  }

  if (sessions.length < 2) return { status: 'too_few', sessionCount: sessions.length };

  if (explicitBefore !== null && explicitAfter === null) {
    const sessionCandidate = byId(sessions, route.session);
    if (sessionCandidate && sessionCandidate.id !== explicitBefore.id) {
      return { status: 'ready', before: explicitBefore, after: sessionCandidate, defaulted: true };
    }
    const after = defaultAfterFor(explicitBefore, sessions);
    if (!after) return { status: 'pick_after', before: explicitBefore };
    return { status: 'ready', before: explicitBefore, after, defaulted: true };
  }

  const after = explicitAfter ?? byId(sessions, route.session) ?? sessions[0]!;
  const before = explicitBefore ?? defaultBeforeFor(after, sessions);
  if (!before) return { status: 'pick_before', after };
  if (before.id === after.id) {
    return { status: 'same', beforeId: before.id, afterId: after.id, session: after };
  }
  return { status: 'ready', before, after, defaulted: explicitAfter === null || explicitBefore === null };
}

/**
 * Resolves the next `(beforeId, afterId)` pair when the user picks either side from a
 * `missing` (deleted-session) state, dropping the stale deleted ID so recovery happens immediately.
 */
export function resolveMissingPairSelection(
  side: 'before' | 'after',
  pickedId: string,
  resolution: Extract<ComparePairResolution, { status: 'missing' }>,
  sessions: readonly ReportsSessionListItem[],
): { beforeId: string | null; afterId: string | null } {
  if (side === 'after') {
    return { beforeId: resolution.beforeId, afterId: pickedId };
  }
  if (resolution.afterId !== null) {
    return { beforeId: pickedId, afterId: resolution.afterId };
  }
  const picked = byId(sessions, pickedId);
  const fallbackAfter = picked ? defaultAfterFor(picked, sessions) : null;
  return { beforeId: pickedId, afterId: fallbackAfter?.id ?? null };
}

/**
 * The session the header describes: on Compare it tracks the resolved "after" session (or the
 * picked "before" session in `pick_after`) so Export and header state always stay aligned.
 */
export function resolveHeaderSession(
  route: Pick<ReportsRouteState, 'menu' | 'before' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
  selected: ReportsSessionListItem | null,
): ReportsSessionListItem | null {
  if (route.menu !== 'compare') return selected;
  const pair = resolveComparePair(route, sessions);
  if (pair.status === 'ready' || pair.status === 'pick_before') return pair.after;
  if (pair.status === 'pick_after') return pair.before;
  if (pair.status === 'same') return pair.session;
  return selected;
}

/** Short option note in Before/After pickers flagging sessions that are not comparable to the other side. */
export function describeCompareOption(
  session: ReportsSessionListItem,
  other: ReportsSessionListItem | null,
): string {
  if (!other || session.id === other.id) return '';
  const result = checkSessionHeaderComparability(session.header, other.header);
  return result.comparable ? '' : result.statusLabel;
}

/** Builds a short session name for prose: app version when it tells the pair apart, otherwise title. */
export function sideName(session: ReportsSessionListItem, other: ReportsSessionListItem): string {
  const version = session.header.app.versionName?.trim();
  const otherVersion = other.header.app.versionName?.trim();
  if (version && version !== otherVersion) return version;
  return `“${session.title}”`;
}

/** Maps a protocol `MetricDirection` into the unified `ScreenComparisonVerdict` shape for `VerdictLabel`. */
export function metricDirectionToVerdict(direction: MetricDirection): ScreenComparisonVerdict {
  switch (direction) {
    case 'improved':
      return 'faster';
    case 'regressed':
      return 'slower';
    case 'unchanged':
      return 'no_real_change';
    case 'not_enough_data':
      return 'not_enough_data';
    case 'not_comparable':
      return 'not_comparable';
    case 'unavailable':
      return 'not_available';
  }
}

export interface CompareMetricSummary {
  delta: string | null;
  label: string;
  value: string;
  hasValue: boolean;
  verdict: ScreenComparisonVerdict;
  verdictLabel: string;
  note: string;
}

const DIRECTION_LABELS_TIME: Readonly<Record<MetricDirection, string>> = {
  improved: 'Faster',
  regressed: 'Slower',
  unchanged: NO_REAL_CHANGE,
  unavailable: NOT_AVAILABLE_YET,
  not_enough_data: NOT_ENOUGH_DATA,
  not_comparable: NOT_COMPARABLE,
};

const DIRECTION_LABELS_LATE: Readonly<Record<MetricDirection, string>> = {
  improved: 'Fewer',
  regressed: 'More',
  unchanged: NO_REAL_CHANGE,
  unavailable: NOT_AVAILABLE_YET,
  not_enough_data: NOT_ENOUGH_DATA,
  not_comparable: NOT_COMPARABLE,
};

function formatSignedPoints(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value === 0) return '0.0 pp';
  return `${value > 0 ? '+' : '\u2212'}${Math.abs(value).toFixed(1)} pp`;
}

function formatCount(value: number): string {
  return value.toLocaleString('en');
}

export function comparisonLaunchType(comparison: SessionComparisonAnalysis) {
  const afterType = comparison.after.startups.primary?.launchType;
  const beforeType = comparison.before.startups.primary?.launchType;
  return afterType === 'cold' || afterType === 'warm' || afterType === 'hot'
    ? afterType
    : beforeType === 'cold' || beforeType === 'warm' || beforeType === 'hot'
      ? beforeType
      : 'cold';
}

/** App start summary for CompareAnswer's right-hand `<dl>`, obeying 3-launch and SDK-vs-adb rules. */
export function buildAppStartSummary(comparison: SessionComparisonAnalysis): CompareMetricSummary {
  const launchType = comparisonLaunchType(comparison);
  const delta = comparison.startupDeltas[launchType];
  const beforeCount = comparison.before.startups.byType[launchType].measuredTtidCount;
  const afterCount = comparison.after.startups.byType[launchType].measuredTtidCount;
  const hasValue = delta.after !== null && Number.isFinite(delta.after);
  const value = hasValue ? formatMsPlain(delta.after) : NOT_AVAILABLE_YET;

  let note: string;
  if (delta.direction === 'not_comparable') {
    const beforePrefix = delta.before !== null ? `${formatMsPlain(delta.before)} before. ` : '';
    note = `${beforePrefix}${comparison.startupSourceReason ?? 'Measured by different sources.'}`;
  } else if (delta.direction === 'not_enough_data') {
    const counts =
      beforeCount === afterCount
        ? `${beforeCount} ${launchType} start${beforeCount === 1 ? '' : 's'} in each`
        : `${beforeCount} and ${afterCount} ${launchType} starts`;
    note = `${formatMsPlain(delta.before)} before. ${counts}, needs ${COMPARISON_MIN_VISITS_PER_SIDE}.`;
  } else if (delta.direction === 'unavailable') {
    if (delta.before === null && delta.after === null) {
      note = 'No launches with a time to initial display recorded.';
    } else if (delta.before === null) {
      note = 'No launches with a time to initial display in the before session.';
    } else {
      note = `${formatMsPlain(delta.before)} before. No launches with a time to initial display in the after session.`;
    }
  } else {
    note = `${formatMsPlain(delta.before)} before (${formatDelta(delta.delta)}). From ${beforeCount} and ${afterCount} ${launchType} starts.`;
  }

  return {
    label: 'App start',
    delta: isDecidedDirection(delta.direction) ? formatDelta(delta.delta) : null,
    value,
    hasValue,
    verdict: metricDirectionToVerdict(delta.direction),
    verdictLabel: DIRECTION_LABELS_TIME[delta.direction],
    note,
  };
}

/** Late frames summary for CompareAnswer's right-hand `<dl>`, obeying the 1,000-frame minimum. */
export function buildLateFramesSummary(comparison: SessionComparisonAnalysis): CompareMetricSummary {
  const late = comparison.lateFramePercentDelta;
  const beforeFrames = comparison.before.tiles.lateFrames.totalFrames;
  const afterFrames = comparison.after.tiles.lateFrames.totalFrames;
  const hasValue = late.after !== null && Number.isFinite(late.after);
  const value = hasValue ? `${late.after!.toFixed(1)}%` : NOT_AVAILABLE_YET;

  let note: string;
  if (late.direction === 'not_enough_data') {
    const fewest = Math.min(beforeFrames, afterFrames);
    const beforePrefix =
      late.before !== null && Number.isFinite(late.before) ? `${late.before.toFixed(1)}% before. ` : '';
    note = `${beforePrefix}Only ${formatCount(fewest)} frames on one side, needs ${formatCount(COMPARISON_MIN_FRAMES_PER_SIDE)}.`;
  } else if (late.direction === 'unavailable') {
    if (late.before === null && late.after === null) {
      note = 'No frame timings recorded in either session.';
    } else if (late.before === null) {
      note = 'No frame timings recorded in the before session.';
    } else {
      note = `${late.before.toFixed(1)}% before. No frame timings recorded in the after session.`;
    }
  } else {
    note = `${late.before!.toFixed(1)}% before (${formatSignedPoints(late.delta)}). From ${formatCount(beforeFrames)} and ${formatCount(afterFrames)} frames.`;
  }

  return {
    label: 'Late frames',
    delta: isDecidedDirection(late.direction) ? formatSignedPoints(late.delta) : null,
    value,
    hasValue,
    verdict: metricDirectionToVerdict(late.direction),
    verdictLabel: DIRECTION_LABELS_LATE[late.direction],
    note,
  };
}

/** Single-line summary of the shared recording setup for a comparable pair. */
export function buildSameSetupSummary(comparison: SessionComparisonAnalysis): string {
  const meta = comparison.after.metadata;
  const buildLabel =
    meta.buildType === 'unknown' ? 'unknown build type' : `${meta.buildTypeLabel.toLowerCase()} build`;
  return [
    `${meta.deviceModelLabel} (${meta.environmentLabel.toLowerCase()})`,
    meta.apiLevelLabel,
    meta.networkTypeLabel,
    buildLabel,
  ].join(', ');
}

export interface CompareTableRow {
  screenKey: string;
  label: string;
  isEstimated: boolean;
  beforeMs: number | null;
  afterMs: number | null;
  beforeText: string | null;
  afterText: string | null;
  beforeOpened: boolean;
  afterOpened: boolean;
  /** Change column; `null` when R12 does not allow a verdict (`not_enough_data`, `not_available`, `*_only`). */
  deltaText: string | null;
  deltaTone: 'slow' | 'faster' | 'neutral';
  verdict: ScreenComparisonVerdict;
  verdictLabel: string;
  note: string | null;
  barsAriaLabel: string;
}

function formatSideText(side: ScreenComparisonSide | null): string | null {
  if (!side || side.medianTimeToReadyMs === null) return null;
  return formatReadyTimePlain(side.medianTimeToReadyMs, side.timeToReadyEvidence === 'SUSPECTED');
}

function rowNote(
  row: ScreenComparisonRow,
  before: ReportsSessionListItem,
  after: ReportsSessionListItem,
): string | null {
  switch (row.verdict) {
    case 'not_enough_data': {
      const b = row.before?.readyVisitCount ?? 0;
      const a = row.after?.readyVisitCount ?? 0;
      return `${b} and ${a} visits, needs ${COMPARISON_MIN_VISITS_PER_SIDE} each`;
    }
    case 'no_real_change':
      return row.deadbandMs !== null ? `Under ${formatMsPlain(row.deadbandMs)} is normal here` : null;
    case 'not_available':
      return 'No time to ready recorded';
    case 'after_only':
      return `Not opened in ${sideName(before, after)}`;
    case 'before_only':
      return `Not opened in ${sideName(after, before)}`;
    case 'slower':
    case 'faster':
      return row.isEstimated ? 'Its times are estimates' : null;
    case 'not_comparable':
      return null;
  }
}

/** Per-screen comparison rows in R12 order, hiding deltas whenever no verdict is allowed. */
export function buildCompareRows(
  comparison: SessionComparisonAnalysis,
  before: ReportsSessionListItem,
  after: ReportsSessionListItem,
): CompareTableRow[] {
  return comparison.screens.map((row) => {
    const decided = row.verdict === 'faster' || row.verdict === 'slower' || row.verdict === 'no_real_change';
    const beforeText = formatSideText(row.before);
    const afterText = formatSideText(row.after);
    const beforeAria = row.before ? (beforeText ?? NOT_AVAILABLE_YET) : 'not opened';
    const afterAria = row.after ? (afterText ?? NOT_AVAILABLE_YET) : 'not opened';

    return {
      screenKey: row.screenKey,
      label: row.label,
      isEstimated: row.isEstimated,
      beforeMs: row.before?.medianTimeToReadyMs ?? null,
      afterMs: row.after?.medianTimeToReadyMs ?? null,
      beforeText,
      afterText,
      beforeOpened: row.before !== null,
      afterOpened: row.after !== null,
      deltaText: decided ? formatDelta(row.deltaMedianMs, { estimated: row.isEstimated }) : null,
      deltaTone: row.verdict === 'slower' ? 'slow' : row.verdict === 'faster' ? 'faster' : 'neutral',
      verdict: row.verdict,
      verdictLabel: row.verdictLabel,
      note: rowNote(row, before, after),
      barsAriaLabel: `${row.label}: typical before ${beforeAria}, after ${afterAria}`,
    };
  });
}

/** Shared bar scale so every row's before/after bars compare on one consistent time axis. */
export function compareBarScaleMs(rows: readonly CompareTableRow[]): number {
  const times = rows.flatMap((row) => [row.beforeMs ?? 0, row.afterMs ?? 0]);
  return Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, ...times) * 1.04;
}

export interface MissingVisitsTarget {
  screenKey: string;
  label: string;
  missingBefore: number;
  missingAfter: number;
  totalMissing: number;
}

/** Screens under the 3-visit minimum sorted by fewest additional visits needed across both sides. */
export function findNearestMissingVisits(comparison: SessionComparisonAnalysis): MissingVisitsTarget[] {
  return comparison.screens
    .filter((row) => row.verdict === 'not_enough_data')
    .map((row) => {
      const missingBefore = Math.max(0, COMPARISON_MIN_VISITS_PER_SIDE - (row.before?.readyVisitCount ?? 0));
      const missingAfter = Math.max(0, COMPARISON_MIN_VISITS_PER_SIDE - (row.after?.readyVisitCount ?? 0));
      return {
        screenKey: row.screenKey,
        label: row.label,
        missingBefore,
        missingAfter,
        totalMissing: missingBefore + missingAfter,
      };
    })
    .sort((a, b) => a.totalMissing - b.totalMissing);
}

export interface CompareCauseGroup {
  screenKey: string;
  label: string;
  verdict: 'slower' | 'faster';
  isEstimated: boolean;
  evidence: EvidenceLevel;
  deltaMedianMs: number | null;
  averageDeltaMs: number | null;
  confirmNote: string | null;
  /** Steps moving in the same direction as the screen change. */
  causes: ComparisonDriver[];
  /** Steps moving in the opposite direction that hid part of the change. */
  offsets: ComparisonDriver[];
}

/** Groups same-direction causes and opposite-direction offsets per changed screen from R12 analysis. */
export function buildCauseGroups(comparison: SessionComparisonAnalysis): CompareCauseGroup[] {
  if (!comparison.comparability.comparable) return [];
  const beforeByKey = new Map(comparison.before.screens.map((s) => [s.screenKey, s]));
  const afterByKey = new Map(comparison.after.screens.map((s) => [s.screenKey, s]));
  const groups: CompareCauseGroup[] = [];

  for (const row of comparison.screens) {
    if (row.verdict !== 'slower' && row.verdict !== 'faster') continue;
    const beforeScreen = beforeByKey.get(row.screenKey);
    const afterScreen = afterByKey.get(row.screenKey);
    const averageDeltaMs =
      beforeScreen?.meanTimeToReadyMs != null && afterScreen?.meanTimeToReadyMs != null
        ? afterScreen.meanTimeToReadyMs - beforeScreen.meanTimeToReadyMs
        : null;
    const isSuspected = row.isEstimated || row.whyChanged.some((driver) => driver.evidence === 'SUSPECTED');
    const evidence: EvidenceLevel = isSuspected ? 'SUSPECTED' : 'MEASURED';
    const confirmNote =
      evidence === 'SUSPECTED'
        ? (row.whyChanged.find((driver) => driver.confirmNote)?.confirmNote ??
          afterScreen?.timeToReadyConfirmNote ??
          beforeScreen?.timeToReadyConfirmNote ??
          TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE)
        : null;

    groups.push({
      screenKey: row.screenKey,
      label: row.label,
      verdict: row.verdict,
      isEstimated: row.isEstimated,
      evidence,
      deltaMedianMs: row.deltaMedianMs,
      averageDeltaMs,
      confirmNote,
      causes: row.whyChanged,
      offsets: row.offsettingChanges,
    });
  }
  return groups;
}

export interface TechnicalRow {
  key: string;
  metric: string;
  before: string;
  after: string;
  delta: string | null;
}

function isDecidedDirection(direction: MetricDirection): boolean {
  return direction === 'improved' || direction === 'regressed' || direction === 'unchanged';
}

function formatNullableCount(value: number | null): string {
  return value === null ? NOT_AVAILABLE_YET : formatCount(value);
}

function formatSignedCount(value: number | null): string | null {
  if (value === null) return null;
  if (value === 0) return '0';
  return `${value > 0 ? '+' : '\u2212'}${formatCount(Math.abs(value))}`;
}

function metricRow(
  key: string,
  metric: string,
  delta: MetricDelta,
  format: (value: number | null) => string,
  formatDelta: (value: number | null) => string | null,
): TechnicalRow {
  return {
    key,
    metric,
    before: format(delta.before),
    after: format(delta.after),
    delta: isDecidedDirection(delta.direction) && delta.delta !== null ? formatDelta(delta.delta) : null,
  };
}

/** Side-by-side numbers for `CompareDetails`, keeping `delta: null` whenever no verdict is allowed. */
export function buildTechnicalRows(comparison: SessionComparisonAnalysis): TechnicalRow[] {
  const rows: TechnicalRow[] = [];

  for (const row of comparison.screens) {
    const decided = row.verdict === 'faster' || row.verdict === 'slower' || row.verdict === 'no_real_change';
    const bEst = row.before?.timeToReadyEvidence === 'SUSPECTED';
    const aEst = row.after?.timeToReadyEvidence === 'SUSPECTED';

    rows.push({
      key: `${row.screenKey}:median`,
      metric: `${row.label} · typical (median)`,
      before: row.before ? formatReadyTimePlain(row.before.medianTimeToReadyMs, bEst) : 'not opened',
      after: row.after ? formatReadyTimePlain(row.after.medianTimeToReadyMs, aEst) : 'not opened',
      delta: decided ? formatDelta(row.deltaMedianMs, { estimated: row.isEstimated }) : null,
    });
    rows.push({
      key: `${row.screenKey}:p90`,
      metric: `${row.label} · slowest 10% (p90)`,
      before: row.before ? formatReadyTimePlain(row.before.p90TimeToReadyMs, bEst) : 'not opened',
      after: row.after ? formatReadyTimePlain(row.after.p90TimeToReadyMs, aEst) : 'not opened',
      delta: null,
    });
    rows.push({
      key: `${row.screenKey}:visits`,
      metric: `${row.label} · visits (timed)`,
      before: row.before ? `${row.before.visitCount} (${row.before.readyVisitCount})` : '0',
      after: row.after ? `${row.after.visitCount} (${row.after.readyVisitCount})` : '0',
      delta: null,
    });
  }

  for (const type of ['cold', 'warm', 'hot'] as const) {
    const delta = comparison.startupDeltas[type];
    if (delta.before === null && delta.after === null) continue;
    rows.push(metricRow(`startup:${type}`, `App start, ${type} (TTID)`, delta, formatMsPlain, formatDelta));
  }

  const beforeFrames = comparison.before.tiles.lateFrames;
  const afterFrames = comparison.after.tiles.lateFrames;
  const late = comparison.lateFramePercentDelta;
  rows.push({
    key: 'late-frames',
    metric: 'Late frames',
    before: `${formatCount(beforeFrames.lateFrames)} of ${formatCount(beforeFrames.totalFrames)}`,
    after: `${formatCount(afterFrames.lateFrames)} of ${formatCount(afterFrames.totalFrames)}`,
    delta: isDecidedDirection(late.direction) ? formatSignedPoints(late.delta) : null,
  });

  rows.push(
    metricRow(
      'stalls',
      'Main thread stalls',
      comparison.stallCountDelta,
      formatNullableCount,
      formatSignedCount,
    ),
  );
  rows.push(
    metricRow('crashes', 'Crashes', comparison.crashCountDelta, formatNullableCount, formatSignedCount),
  );
  rows.push(
    metricRow(
      'anrs',
      'App not responding (ANR)',
      comparison.anrCountDelta,
      formatNullableCount,
      formatSignedCount,
    ),
  );

  return rows;
}

export interface MissingRecoveryAction {
  label: string;
  beforeId: string | null;
  afterId: string | null;
}

/** Suggests a valid comparable pair when a linked before or after session has been deleted. */
export function buildMissingRecovery(
  resolution: Extract<ComparePairResolution, { status: 'missing' }>,
  sessions: readonly ReportsSessionListItem[],
): MissingRecoveryAction | null {
  if (sessions.length < 2) return null;

  if (resolution.afterId !== null && resolution.beforeId === null) {
    const after = byId(sessions, resolution.afterId);
    if (after) {
      const alt = defaultBeforeFor(after, sessions);
      if (alt) {
        return {
          label: `Compare with ${formatSessionOptionLabel(alt)}`,
          beforeId: alt.id,
          afterId: after.id,
        };
      }
    }
  }

  if (resolution.beforeId !== null && resolution.afterId === null) {
    const before = byId(sessions, resolution.beforeId);
    if (before) {
      const latestAfter = defaultAfterFor(before, sessions);
      if (latestAfter) {
        return {
          label: `Compare with ${formatSessionOptionLabel(latestAfter)}`,
          beforeId: before.id,
          afterId: latestAfter.id,
        };
      }
    }
  }

  for (const candidateAfter of sessions) {
    if (candidateAfter.status !== 'complete' || isImportedCopy(candidateAfter)) continue;
    const candidateBefore = defaultBeforeFor(candidateAfter, sessions);
    if (candidateBefore) {
      return {
        label: 'Open latest comparable pair',
        beforeId: candidateBefore.id,
        afterId: candidateAfter.id,
      };
    }
  }
  return null;
}
