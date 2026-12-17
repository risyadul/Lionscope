/**
 * Pure late-frame minute aggregation, correlation clustering (`SUSPECTED`), and ranked Overview
 * findings capped at 3 per ADR 0006 §5.
 *
 * Strictly dependency-free (no I/O, no `Date.now()`, no `zod`).
 */
import type { RecordedBucketRecord, RecordedVisitRecord } from '../types.ts';
import {
  LATE_FRAME_CLUSTER_CONFIRM_NOTE,
  LATE_FRAME_CLUSTER_MIN_LATE_FRAMES,
  LATE_FRAME_CLUSTER_MIN_RATE_RATIO,
  LATE_FRAME_ESTIMATED_COST_MS,
  MAX_OVERVIEW_FINDINGS,
  MINUTE_MS,
  NO_BREAKDOWN_CONFIRM_NOTE,
  type EvidenceLevel,
  type ReportStatus,
} from './constants.ts';
import type { ScreenAnalysis } from './screens.ts';
import type { StartupAnalysis } from './startups.ts';
import { compareCodePoints, formatMsPlain, normalizeZero, statusLabelOf } from './stats.ts';

export interface MinuteScreenOpen {
  screenKey: string;
  label: string;
  openCount: number;
}

export interface LateFrameMinuteBucket {
  minuteIndex: number;
  startMs: number;
  totalFrames: number;
  lateFrames: number;
  frozenFrames: number;
  stallCount: number;
  lateFramePercent: number | null;
  activeScreens: string[];
  screenOpens: MinuteScreenOpen[];
}

export interface LateFrameClusterSignal {
  screenKey: string;
  label: string;
  openMinuteCount: number;
  nonOpenMinuteCount: number;
  openLateFrames: number;
  totalLateFrames: number;
  openRatePerMin: number;
  baselineRatePerMin: number;
  rateRatio: number | null;
  estimatedTimeLostMs: number;
  evidence: 'SUSPECTED';
  confirmNote: string;
}

export type ReportFindingKind = 'slow_screen' | 'slow_startup' | 'late_frame_cluster';

export type FindingImpactKind = 'extra_wait' | 'estimated_late_frame_cost';

export interface FindingImpact {
  kind: FindingImpactKind;
  ms: number;
  valueLabel: string;
  unitLabel: string;
  label: string;
}

export interface ReportFinding {
  id: string;
  rank: 1 | 2 | 3;
  kind: ReportFindingKind;
  evidence: EvidenceLevel;
  status: ReportStatus;
  statusLabel: string;
  title: string;
  summary: string;
  confirmNote: string | null;
  timeLostMs: number;
  impact: FindingImpact;
  extraWaitMs: number | null;
  extraWaitLabel: string | null;
  estimatedCostMs: number | null;
  estimatedCostLabel: string | null;
  screenKey: string | null;
  launchType: 'cold' | 'warm' | 'hot' | null;
}

/**
 * Aggregates 10-second resource buckets into 1-minute buckets annotated with screen opens occurring
 * inside each minute.
 */
export function aggregateLateFramesByMinute(
  buckets: readonly RecordedBucketRecord[],
  visits: readonly RecordedVisitRecord[],
): LateFrameMinuteBucket[] {
  if (buckets.length === 0) return [];

  const opensByMinute = new Map<number, Map<string, MinuteScreenOpen>>();
  for (const visit of visits) {
    if (!Number.isFinite(visit.enterMs) || visit.enterMs < 0) continue;
    const minuteIndex = Math.floor(visit.enterMs / MINUTE_MS);
    let screenMap = opensByMinute.get(minuteIndex);
    if (!screenMap) {
      screenMap = new Map<string, MinuteScreenOpen>();
      opensByMinute.set(minuteIndex, screenMap);
    }
    const existing = screenMap.get(visit.screenKey);
    if (existing) {
      existing.openCount += 1;
    } else {
      screenMap.set(visit.screenKey, {
        screenKey: visit.screenKey,
        label: visit.label,
        openCount: 1,
      });
    }
  }

  const byMinute = new Map<
    number,
    {
      totalFrames: number;
      lateFrames: number;
      frozenFrames: number;
      stallCount: number;
      activeScreens: Set<string>;
    }
  >();

  for (const bucket of buckets) {
    if (!Number.isFinite(bucket.atMs) || bucket.atMs < 0) continue;
    const minuteIndex = Math.floor(bucket.atMs / MINUTE_MS);
    const acc = byMinute.get(minuteIndex) ?? {
      totalFrames: 0,
      lateFrames: 0,
      frozenFrames: 0,
      stallCount: 0,
      activeScreens: new Set<string>(),
    };
    acc.totalFrames += bucket.frames.total;
    acc.lateFrames += bucket.frames.late;
    acc.frozenFrames += bucket.frames.frozen;
    acc.stallCount += bucket.stallCount;
    if (bucket.screen !== null) acc.activeScreens.add(bucket.screen);
    byMinute.set(minuteIndex, acc);
  }

  const result: LateFrameMinuteBucket[] = [];
  for (const [minuteIndex, acc] of byMinute) {
    const opensMap = opensByMinute.get(minuteIndex);
    const screenOpens = opensMap
      ? [...opensMap.values()].sort(
          (a, b) => b.openCount - a.openCount || compareCodePoints(a.screenKey, b.screenKey),
        )
      : [];
    result.push({
      minuteIndex,
      startMs: minuteIndex * MINUTE_MS,
      totalFrames: acc.totalFrames,
      lateFrames: acc.lateFrames,
      frozenFrames: acc.frozenFrames,
      stallCount: acc.stallCount,
      lateFramePercent: acc.totalFrames > 0 ? normalizeZero((acc.lateFrames / acc.totalFrames) * 100) : null,
      activeScreens: [...acc.activeScreens].sort(compareCodePoints),
      screenOpens,
    });
  }

  result.sort((a, b) => a.minuteIndex - b.minuteIndex);
  return result;
}

/**
 * Detects time-correlated clustering of late frames in minutes when specific screens opened.
 * Because minute-bucket overlap is correlation rather than causal attribution, every signal is
 * strictly labelled `SUSPECTED` with a plain-English confirmation note.
 */
export function detectLateFrameClusters(
  minuteBuckets: readonly LateFrameMinuteBucket[],
): LateFrameClusterSignal[] {
  if (minuteBuckets.length < 2) return [];

  const screenLabels = new Map<string, string>();
  let totalLateFrames = 0;
  for (const minute of minuteBuckets) {
    totalLateFrames += minute.lateFrames;
    for (const open of minute.screenOpens) {
      screenLabels.set(open.screenKey, open.label);
    }
  }

  const signals: LateFrameClusterSignal[] = [];

  for (const [screenKey, label] of screenLabels) {
    let openMinuteCount = 0;
    let nonOpenMinuteCount = 0;
    let openLateFrames = 0;
    let nonOpenLateFrames = 0;

    for (const minute of minuteBuckets) {
      const opened = minute.screenOpens.some((o) => o.screenKey === screenKey);
      if (opened) {
        openMinuteCount += 1;
        openLateFrames += minute.lateFrames;
      } else {
        nonOpenMinuteCount += 1;
        nonOpenLateFrames += minute.lateFrames;
      }
    }

    if (openMinuteCount === 0 || nonOpenMinuteCount === 0) continue;

    const openRatePerMin = openLateFrames / openMinuteCount;
    const baselineRatePerMin = nonOpenLateFrames / nonOpenMinuteCount;

    if (
      openLateFrames < LATE_FRAME_CLUSTER_MIN_LATE_FRAMES ||
      openRatePerMin < LATE_FRAME_CLUSTER_MIN_LATE_FRAMES ||
      openRatePerMin < baselineRatePerMin * LATE_FRAME_CLUSTER_MIN_RATE_RATIO
    ) {
      continue;
    }

    const excessLateFrames = Math.max(0, openLateFrames - baselineRatePerMin * openMinuteCount);
    const estimatedTimeLostMs = Math.round(excessLateFrames * LATE_FRAME_ESTIMATED_COST_MS);
    const rateRatio = baselineRatePerMin > 0 ? normalizeZero(openRatePerMin / baselineRatePerMin) : null;

    signals.push({
      screenKey,
      label,
      openMinuteCount,
      nonOpenMinuteCount,
      openLateFrames,
      totalLateFrames,
      openRatePerMin: normalizeZero(openRatePerMin),
      baselineRatePerMin: normalizeZero(baselineRatePerMin),
      rateRatio,
      estimatedTimeLostMs,
      evidence: 'SUSPECTED',
      confirmNote: LATE_FRAME_CLUSTER_CONFIRM_NOTE,
    });
  }

  signals.sort(
    (a, b) =>
      b.estimatedTimeLostMs - a.estimatedTimeLostMs ||
      b.openLateFrames - a.openLateFrames ||
      compareCodePoints(a.screenKey, b.screenKey),
  );

  return signals;
}

type FindingCandidate = Omit<ReportFinding, 'rank'>;

const STATUS_PRIORITY: Readonly<Record<ReportStatus, number>> = {
  slow: 4,
  sometimes_slow: 3,
  a_bit_slow: 2,
  ok: 1,
  unavailable: 0,
};

/**
 * Selects and ranks at most 3 plain-English Overview findings by user-visible time lost
 * (sum of every ready visit's excess over 1 s, plus slow startup excess and correlated late-frame cost).
 */
export function buildOverviewFindings(
  screens: readonly ScreenAnalysis[],
  startups: StartupAnalysis,
  lateFrameClusters: readonly LateFrameClusterSignal[],
): ReportFinding[] {
  const candidates: FindingCandidate[] = [];

  for (const screen of screens) {
    if (
      (screen.status !== 'slow' && screen.status !== 'sometimes_slow' && screen.status !== 'a_bit_slow') ||
      screen.medianTimeToReadyMs === null
    ) {
      continue;
    }

    const biggest = screen.biggestTimeCost;
    const evidence: EvidenceLevel =
      screen.timeToReadyEvidence === 'MEASURED' && biggest !== null && biggest.evidence === 'MEASURED'
        ? 'MEASURED'
        : 'SUSPECTED';
    const confirmNote =
      evidence === 'MEASURED'
        ? null
        : (biggest?.confirmNote ?? screen.timeToReadyConfirmNote ?? NO_BREAKDOWN_CONFIRM_NOTE);

    const untimedCount = Math.max(0, screen.visitCount - screen.readyVisitCount);
    const hasUntimed = untimedCount > 0;
    const visitUnit = hasUntimed ? 'timed visit' : 'visit';
    const visitsUnit = hasUntimed ? 'timed visits' : 'visits';
    const readyCountLabel = `${screen.readyVisitCount} ${screen.readyVisitCount === 1 ? visitUnit : visitsUnit}`;

    const ttrEstimated = screen.timeToReadyEvidence !== 'MEASURED';
    const biggestEstimated = biggest !== null && biggest.evidence !== 'MEASURED';
    const causeText =
      biggest !== null
        ? `Biggest waiting-path cost: ${biggest.label} (${formatMsPlain(biggest.meanWaitingMs, { estimated: biggestEstimated })} avg per ${visitUnit}).`
        : 'No measured causal waiting-path breakdown was recorded.';

    const title =
      screen.status === 'sometimes_slow'
        ? `${screen.label} is slow on ${screen.slowVisitCount} of ${readyCountLabel}`
        : `${screen.label} is ${screen.status === 'slow' ? 'slow' : 'a bit slow'} to become ready`;
    const summary =
      screen.status === 'sometimes_slow'
        ? `Slow on ${screen.slowVisitCount} of ${readyCountLabel} (median ${formatMsPlain(screen.medianTimeToReadyMs, { estimated: ttrEstimated })}, slowest ${formatMsPlain(screen.slowestTimeToReadyMs, { estimated: ttrEstimated })}${hasUntimed ? `, ${untimedCount} had no ready time` : ''}). ${causeText}`
        : `Median ${formatMsPlain(screen.medianTimeToReadyMs, { estimated: ttrEstimated })} across ${readyCountLabel}${hasUntimed ? ` (${untimedCount} had no ready time)` : ''}. ${causeText}`;

    const extraWaitLabel = formatMsPlain(screen.userTimeLostMs, { estimated: ttrEstimated });
    candidates.push({
      id: `slow_screen:${screen.screenKey}`,
      kind: 'slow_screen',
      evidence,
      status: screen.status,
      statusLabel: screen.statusLabel,
      title,
      summary,
      confirmNote,
      timeLostMs: screen.userTimeLostMs,
      impact: {
        kind: 'extra_wait',
        ms: screen.userTimeLostMs,
        valueLabel: extraWaitLabel,
        unitLabel: 'extra wait',
        label: `${extraWaitLabel} extra wait`,
      },
      extraWaitMs: screen.userTimeLostMs,
      extraWaitLabel,
      estimatedCostMs: null,
      estimatedCostLabel: null,
      screenKey: screen.screenKey,
      launchType: null,
    });
  }

  const startupOrder: readonly ('cold' | 'warm' | 'hot')[] = ['cold', 'warm', 'hot'];
  for (const launchType of startupOrder) {
    const typeSummary = startups.byType[launchType];
    if (typeSummary.slowCount === 0 || typeSummary.vitalsLimitMs === null) continue;

    const status: ReportStatus = 'slow';
    const extraWaitLabel = formatMsPlain(typeSummary.timeLostMs);
    candidates.push({
      id: `slow_startup:${launchType}`,
      kind: 'slow_startup',
      evidence: 'MEASURED',
      status,
      statusLabel: statusLabelOf(status),
      title: `${typeSummary.label} startup reached the ${formatMsPlain(typeSummary.vitalsLimitMs)} Android vitals limit`,
      summary: `${typeSummary.slowCount} of ${typeSummary.measuredTtidCount} ${launchType} launch${typeSummary.measuredTtidCount === 1 ? '' : 'es'} took ${formatMsPlain(typeSummary.vitalsLimitMs)} or more${typeSummary.medianTtidMs !== null ? ` (median ${formatMsPlain(typeSummary.medianTtidMs)})` : ''}.`,
      confirmNote: null,
      timeLostMs: typeSummary.timeLostMs,
      impact: {
        kind: 'extra_wait',
        ms: typeSummary.timeLostMs,
        valueLabel: extraWaitLabel,
        unitLabel: 'extra wait',
        label: `${extraWaitLabel} extra wait`,
      },
      extraWaitMs: typeSummary.timeLostMs,
      extraWaitLabel,
      estimatedCostMs: null,
      estimatedCostLabel: null,
      screenKey: null,
      launchType,
    });
  }

  for (const cluster of lateFrameClusters) {
    const estimatedCostLabel = formatMsPlain(cluster.estimatedTimeLostMs, { estimated: true });
    candidates.push({
      id: `late_frame_cluster:${cluster.screenKey}`,
      kind: 'late_frame_cluster',
      evidence: 'SUSPECTED',
      status: 'a_bit_slow',
      statusLabel: statusLabelOf('a_bit_slow'),
      title: `Late frames clustered when ${cluster.label} opened`,
      summary: `${cluster.openLateFrames} late frames occurred across ${cluster.openMinuteCount} minute${cluster.openMinuteCount === 1 ? '' : 's'} with ${cluster.label} opens (${cluster.openRatePerMin.toFixed(1)}/min vs ${cluster.baselineRatePerMin.toFixed(1)}/min otherwise).`,
      confirmNote: cluster.confirmNote,
      timeLostMs: cluster.estimatedTimeLostMs,
      impact: {
        kind: 'estimated_late_frame_cost',
        ms: cluster.estimatedTimeLostMs,
        valueLabel: estimatedCostLabel,
        unitLabel: 'estimated frame cost',
        label: `${estimatedCostLabel} estimated frame cost`,
      },
      extraWaitMs: null,
      extraWaitLabel: null,
      estimatedCostMs: cluster.estimatedTimeLostMs,
      estimatedCostLabel,
      screenKey: cluster.screenKey,
      launchType: null,
    });
  }

  candidates.sort((a, b) => {
    if (b.timeLostMs !== a.timeLostMs) return b.timeLostMs - a.timeLostMs;
    const statusDiff = STATUS_PRIORITY[b.status] - STATUS_PRIORITY[a.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.evidence !== b.evidence) return a.evidence === 'MEASURED' ? -1 : 1;
    return compareCodePoints(a.id, b.id);
  });

  return candidates.slice(0, MAX_OVERVIEW_FINDINGS).map((candidate, index) => ({
    ...candidate,
    rank: (index + 1) as 1 | 2 | 3,
  }));
}
