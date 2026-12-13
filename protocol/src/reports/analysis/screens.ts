/**
 * Per-screen timing aggregation, waiting-path breakdown, biggest time cost, and MEASURED vs
 * SUSPECTED claim generation (ADR 0006 §5).
 *
 * Strictly dependency-free (no I/O, no `Date.now()`, no `zod`).
 */
import {
  BREAKDOWN_CATEGORIES,
  resolveLatestDetails,
  type BreakdownCategory,
  type BreakdownConfidence,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
  type VisitBreakdownEntry,
} from '../types.ts';
import {
  BREAKDOWN_ADVICE,
  BREAKDOWN_CATEGORY_LABELS,
  BREAKDOWN_CATEGORY_SHORT_LABELS,
  BREAKDOWN_SUSPECTED_CONFIRM_NOTES,
  NOT_AVAILABLE_YET,
  PARALLEL_WORK_CONFIRM_NOTE,
  STALLS_CONFIRM_NOTE,
  TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE,
  TIME_TO_READY_OK_MAX_MS,
  type EvidenceLevel,
  type ReportStatus,
} from './constants.ts';
import type { LateFrameClusterSignal } from './findings.ts';
import {
  classifyTimeToReadyStatus,
  compareCodePoints,
  computeMedian,
  computeTimingDistribution,
  formatMsPlain,
  normalizeZero,
  statusLabelOf,
} from './stats.ts';

export interface ScreenBreakdownCategoryAnalysis {
  category: BreakdownCategory;
  label: string;
  shortLabel: string;
  totalWaitingMs: number;
  meanWaitingMs: number;
  medianWaitingMs: number;
  totalParallelMs: number;
  meanParallelMs: number;
  medianParallelMs: number;
  waitingSharePercent: number;
  visitsWithWaiting: number;
  measuredWaitingMs: number;
  approximateWaitingMs: number;
  evidence: EvidenceLevel;
  confirmNote: string | null;
}

export interface BiggestTimeCost {
  category: BreakdownCategory;
  label: string;
  shortLabel: string;
  totalWaitingMs: number;
  meanWaitingMs: number;
  medianWaitingMs: number;
  waitingSharePercent: number;
  evidence: EvidenceLevel;
  confirmNote: string | null;
}

export interface ScreenClaim {
  id: string;
  evidence: EvidenceLevel;
  title: string;
  summary: string;
  confirmNote: string | null;
  category: BreakdownCategory | null;
}

export interface ScreenFramesSummary {
  total: number;
  late: number;
  frozen: number;
  latePercent: number | null;
}

export interface ScreenStallsSummary {
  count: number;
  blockedMs: number;
}

export interface ScreenDetailVisitRefs {
  slowest: number | null;
  median: number | null;
}

export interface ScreenAnalysis {
  screenKey: string;
  label: string;
  visitCount: number;
  readyVisitCount: number;
  medianTimeToReadyMs: number | null;
  p90TimeToReadyMs: number | null;
  fastestTimeToReadyMs: number | null;
  slowestTimeToReadyMs: number | null;
  status: ReportStatus;
  statusLabel: string;
  timeToReadyEvidence: EvidenceLevel | null;
  timeToReadyConfirmNote: string | null;
  excessOverOkMs: number | null;
  userTimeLostMs: number;
  sparklineMs: (number | null)[];
  breakdown: ScreenBreakdownCategoryAnalysis[];
  biggestTimeCost: BiggestTimeCost | null;
  biggestTimeCostLabel: string;
  claims: ScreenClaim[];
  advice: string[];
  frames: ScreenFramesSummary;
  stalls: ScreenStallsSummary;
  detailVisitIds: ScreenDetailVisitRefs;
}

const CATEGORY_ORDER: ReadonlyMap<BreakdownCategory, number> = new Map(
  BREAKDOWN_CATEGORIES.map((category, index) => [category, index]),
);

/**
 * Labels a single span `MEASURED` only when it is measured, causal, and on the waiting path;
 * everything else is `SUSPECTED` (ADR 0006 §5).
 */
export function classifySpanEvidence(
  span: Pick<RecordedCompactSpan, 'confidence' | 'attribution'>,
  onWaitingPath: boolean,
): EvidenceLevel {
  if (onWaitingPath && span.confidence === 'measured' && span.attribution === 'causal') {
    return 'MEASURED';
  }
  return 'SUSPECTED';
}

/** One span's own time split around its visit's ready moment. */
export interface SpanReadinessSplit {
  /** Own time on the waiting path (before ready), in ms. */
  waitingMs: number;
  /** Own time off the waiting path: background work, after ready, or no ready time to compare. */
  parallelMs: number;
}

/**
 * Splits a span's own time around the visit's ready cutoff. This is the single rule behind both the
 * recorder's `VisitBreakdown` (`server/src/reports/recordBuilders.ts`) and Show details span evidence:
 * `during_visit` spans and visits without a cutoff count as parallel; spans starting at or after the
 * cutoff are parallel (except a span starting exactly at a 0 ms cutoff, which is split); spans ending by
 * the cutoff are waiting; a span crossing the cutoff only counts the part before it, capped by its own time.
 */
export function splitSpanSelfTimeByReadiness(
  span: Pick<RecordedCompactSpan, 'attribution' | 'startOffsetMs' | 'durationMs'>,
  selfMs: number,
  readyCutoffMs: number | null,
): SpanReadinessSplit {
  if (!Number.isFinite(selfMs) || selfMs <= 0) return { waitingMs: 0, parallelMs: 0 };
  if (
    span.attribution === 'during_visit' ||
    readyCutoffMs === null ||
    !Number.isFinite(readyCutoffMs) ||
    !Number.isFinite(span.startOffsetMs)
  ) {
    return { waitingMs: 0, parallelMs: selfMs };
  }
  const startOffset = span.startOffsetMs;
  const endOffset = startOffset + (Number.isFinite(span.durationMs) ? Math.max(0, span.durationMs) : 0);
  if (startOffset >= readyCutoffMs && !(readyCutoffMs === 0 && startOffset === 0)) {
    return { waitingMs: 0, parallelMs: selfMs };
  }
  if (endOffset <= readyCutoffMs) return { waitingMs: selfMs, parallelMs: 0 };
  const waitingMs = Math.min(selfMs, Math.max(0, readyCutoffMs - Math.max(0, startOffset)));
  return { waitingMs, parallelMs: Math.max(0, selfMs - waitingMs) };
}

/** Where a Show details span sits relative to the visit's waiting path. */
export type DetailSpanPath = 'waiting' | 'off_path' | 'unknown';

export interface DetailSpanEvidence {
  evidence: EvidenceLevel;
  path: DetailSpanPath;
  /** Own time that counted towards the waiting path (ms); 0 when off the path or unknown. */
  waitingMs: number;
}

/**
 * Classifies one Show details span with the recorder's waiting-path split. `MEASURED` needs a positive
 * waiting contribution from a measured causal span in a visit whose time-to-ready is not approximate;
 * everything else is `SUSPECTED`. Without a ready time the path is `unknown`.
 */
export function classifyDetailSpan(
  span: Pick<RecordedCompactSpan, 'attribution' | 'confidence' | 'startOffsetMs' | 'durationMs' | 'selfMs'>,
  visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence'>,
): DetailSpanEvidence {
  const split = splitSpanSelfTimeByReadiness(span, span.selfMs, visit.timeToReadyMs);
  const path: DetailSpanPath =
    split.waitingMs > 0
      ? 'waiting'
      : span.attribution !== 'during_visit' && visit.timeToReadyMs === null
        ? 'unknown'
        : 'off_path';
  const evidence: EvidenceLevel =
    path === 'waiting' &&
    span.confidence === 'measured' &&
    span.attribution === 'causal' &&
    visit.timeToReadyConfidence !== 'approximate'
      ? 'MEASURED'
      : 'SUSPECTED';
  return { evidence, path, waitingMs: split.waitingMs };
}

/**
 * Labels a visit's waiting-path breakdown entry `MEASURED` only when it carries positive waiting-path
 * time with `confidence: 'measured'` and the visit's time-to-ready itself is not `'approximate'`.
 */
export function classifyBreakdownEntryEvidence(
  entry: Pick<VisitBreakdownEntry, 'waitingMs' | 'confidence'>,
  timeToReadyConfidence?: BreakdownConfidence,
): EvidenceLevel {
  if (
    Number.isFinite(entry.waitingMs) &&
    entry.waitingMs > 0 &&
    entry.confidence === 'measured' &&
    timeToReadyConfidence !== 'approximate'
  ) {
    return 'MEASURED';
  }
  return 'SUSPECTED';
}

function compareBreakdownEntries(
  a: ScreenBreakdownCategoryAnalysis,
  b: ScreenBreakdownCategoryAnalysis,
): number {
  if (b.totalWaitingMs !== a.totalWaitingMs) return b.totalWaitingMs - a.totalWaitingMs;
  if (a.totalWaitingMs > 0 && a.evidence !== b.evidence) {
    return a.evidence === 'MEASURED' ? -1 : 1;
  }
  if (b.totalParallelMs !== a.totalParallelMs) return b.totalParallelMs - a.totalParallelMs;
  return (CATEGORY_ORDER.get(a.category) ?? 0) - (CATEGORY_ORDER.get(b.category) ?? 0);
}

function buildScreenBreakdown(visits: readonly RecordedVisitRecord[]): ScreenBreakdownCategoryAnalysis[] {
  const visitCount = visits.length;
  if (visitCount === 0) return [];

  const totals = new Map<
    BreakdownCategory,
    {
      totalWaitingMs: number;
      totalParallelMs: number;
      visitsWithWaiting: number;
      measuredWaitingMs: number;
      approximateWaitingMs: number;
      waitingSamples: number[];
      parallelSamples: number[];
    }
  >();

  let totalScreenWaitingMs = 0;

  for (const category of BREAKDOWN_CATEGORIES) {
    totals.set(category, {
      totalWaitingMs: 0,
      totalParallelMs: 0,
      visitsWithWaiting: 0,
      measuredWaitingMs: 0,
      approximateWaitingMs: 0,
      waitingSamples: [],
      parallelSamples: [],
    });
  }

  for (const visit of visits) {
    for (const category of BREAKDOWN_CATEGORIES) {
      const acc = totals.get(category)!;
      const entry = visit.breakdown[category];
      const waitingMs =
        entry !== undefined && Number.isFinite(entry.waitingMs) && entry.waitingMs > 0 ? entry.waitingMs : 0;
      const parallelMs =
        entry !== undefined && Number.isFinite(entry.parallelMs) && entry.parallelMs > 0
          ? entry.parallelMs
          : 0;

      acc.waitingSamples.push(waitingMs);
      acc.parallelSamples.push(parallelMs);
      acc.totalWaitingMs += waitingMs;
      acc.totalParallelMs += parallelMs;
      totalScreenWaitingMs += waitingMs;

      if (waitingMs > 0 && entry !== undefined) {
        acc.visitsWithWaiting += 1;
        if (classifyBreakdownEntryEvidence(entry, visit.timeToReadyConfidence) === 'MEASURED') {
          acc.measuredWaitingMs += waitingMs;
        } else {
          acc.approximateWaitingMs += waitingMs;
        }
      }
    }
  }

  const rows: ScreenBreakdownCategoryAnalysis[] = [];
  for (const category of BREAKDOWN_CATEGORIES) {
    const acc = totals.get(category)!;
    if (acc.totalWaitingMs <= 0 && acc.totalParallelMs <= 0) continue;

    const evidence: EvidenceLevel =
      acc.totalWaitingMs > 0 && acc.approximateWaitingMs === 0 && acc.measuredWaitingMs > 0
        ? 'MEASURED'
        : 'SUSPECTED';
    const confirmNote =
      evidence === 'MEASURED'
        ? null
        : acc.totalWaitingMs > 0
          ? BREAKDOWN_SUSPECTED_CONFIRM_NOTES[category]
          : PARALLEL_WORK_CONFIRM_NOTE;

    const waitingSharePercent =
      totalScreenWaitingMs > 0 ? normalizeZero((acc.totalWaitingMs / totalScreenWaitingMs) * 100) : 0;

    rows.push({
      category,
      label: BREAKDOWN_CATEGORY_LABELS[category],
      shortLabel: BREAKDOWN_CATEGORY_SHORT_LABELS[category],
      totalWaitingMs: normalizeZero(acc.totalWaitingMs),
      meanWaitingMs: normalizeZero(acc.totalWaitingMs / visitCount),
      medianWaitingMs: computeMedian(acc.waitingSamples) ?? 0,
      totalParallelMs: normalizeZero(acc.totalParallelMs),
      meanParallelMs: normalizeZero(acc.totalParallelMs / visitCount),
      medianParallelMs: computeMedian(acc.parallelSamples) ?? 0,
      waitingSharePercent,
      visitsWithWaiting: acc.visitsWithWaiting,
      measuredWaitingMs: normalizeZero(acc.measuredWaitingMs),
      approximateWaitingMs: normalizeZero(acc.approximateWaitingMs),
      evidence,
      confirmNote,
    });
  }

  rows.sort(compareBreakdownEntries);
  return rows;
}

function buildScreenClaims(
  label: string,
  medianTimeToReadyMs: number | null,
  timeToReadyEvidence: EvidenceLevel | null,
  timeToReadyConfirmNote: string | null,
  breakdown: readonly ScreenBreakdownCategoryAnalysis[],
  stalls: ScreenStallsSummary,
  clusters: readonly LateFrameClusterSignal[],
): ScreenClaim[] {
  const claims: ScreenClaim[] = [];

  for (const item of breakdown) {
    if (item.totalWaitingMs <= 0) continue;
    claims.push({
      id: `breakdown:${item.category}`,
      evidence: item.evidence,
      title: `${item.label} on the waiting path`,
      summary: `${formatMsPlain(item.totalWaitingMs)} total across ${item.visitsWithWaiting} visit${item.visitsWithWaiting === 1 ? '' : 's'} (${Math.round(item.waitingSharePercent)}% of waiting time, ${formatMsPlain(item.meanWaitingMs)} avg per visit).`,
      confirmNote: item.confirmNote,
      category: item.category,
    });
  }

  if (timeToReadyEvidence === 'SUSPECTED' && medianTimeToReadyMs !== null) {
    claims.push({
      id: 'time_to_ready_approximate',
      evidence: 'SUSPECTED',
      title: 'Estimated time-to-ready',
      summary: `Median ${formatMsPlain(medianTimeToReadyMs)} includes visits without a measured causal ready signal.`,
      confirmNote: timeToReadyConfirmNote ?? TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE,
      category: null,
    });
  }

  for (const item of breakdown) {
    if (item.totalWaitingMs > 0 || item.totalParallelMs <= 0) continue;
    claims.push({
      id: `parallel:${item.category}`,
      evidence: 'SUSPECTED',
      title: `${item.label} ran in parallel`,
      summary: `${formatMsPlain(item.totalParallelMs)} ran off the waiting path or overlapped in the background rather than blocking readiness directly.`,
      confirmNote: item.confirmNote ?? PARALLEL_WORK_CONFIRM_NOTE,
      category: item.category,
    });
  }

  if (stalls.count > 0) {
    claims.push({
      id: 'main_thread_stalls',
      evidence: 'SUSPECTED',
      title: `${stalls.count} main-thread stall${stalls.count === 1 ? '' : 's'}`,
      summary: `Main thread blocked for ${formatMsPlain(stalls.blockedMs)} across visits to ${label}.`,
      confirmNote: STALLS_CONFIRM_NOTE,
      category: 'main_thread',
    });
  }

  for (const cluster of clusters) {
    claims.push({
      id: `late_frame_cluster:${cluster.screenKey}`,
      evidence: 'SUSPECTED',
      title: 'Late frames clustered around screen opens',
      summary: `${cluster.openLateFrames} late frames occurred across ${cluster.openMinuteCount} minute${cluster.openMinuteCount === 1 ? '' : 's'} when ${label} opened (${cluster.openRatePerMin.toFixed(1)}/min vs ${cluster.baselineRatePerMin.toFixed(1)}/min otherwise).`,
      confirmNote: cluster.confirmNote,
      category: null,
    });
  }

  return claims;
}

/**
 * Aggregates visits and latest detail pointers per screen, computing timing statistics, status,
 * waiting-path biggest time cost, and MEASURED/SUSPECTED claims.
 */
export function analyzeScreens(
  visits: readonly RecordedVisitRecord[],
  details: readonly RecordedDetailRecord[],
  lateFrameClusters: readonly LateFrameClusterSignal[] = [],
): ScreenAnalysis[] {
  const visitsByScreen = new Map<string, RecordedVisitRecord[]>();
  for (const visit of visits) {
    const bucket = visitsByScreen.get(visit.screenKey);
    if (bucket) bucket.push(visit);
    else visitsByScreen.set(visit.screenKey, [visit]);
  }

  const latestDetails = resolveLatestDetails(details);
  const detailsByScreen = new Map<string, ScreenDetailVisitRefs>();
  for (const detail of latestDetails) {
    const refs = detailsByScreen.get(detail.screenKey) ?? { slowest: null, median: null };
    if (detail.slot === 'slowest') refs.slowest = detail.visitId;
    else refs.median = detail.visitId;
    detailsByScreen.set(detail.screenKey, refs);
  }

  const clustersByScreen = new Map<string, LateFrameClusterSignal[]>();
  for (const cluster of lateFrameClusters) {
    const list = clustersByScreen.get(cluster.screenKey);
    if (list) list.push(cluster);
    else clustersByScreen.set(cluster.screenKey, [cluster]);
  }

  const results: ScreenAnalysis[] = [];

  for (const [screenKey, rawVisits] of visitsByScreen) {
    const sortedVisits = [...rawVisits].sort((a, b) => a.enterMs - b.enterMs || a.visitId - b.visitId);
    const label = sortedVisits[sortedVisits.length - 1]!.label;

    const readyVisits = sortedVisits.filter(
      (v) => v.timeToReadyMs !== null && Number.isFinite(v.timeToReadyMs) && v.timeToReadyMs >= 0,
    );
    const readyValues = readyVisits.map((v) => v.timeToReadyMs as number);
    const dist = computeTimingDistribution(readyValues);

    const status = classifyTimeToReadyStatus(dist.medianMs);
    const statusLabel = statusLabelOf(status);

    let timeToReadyEvidence: EvidenceLevel | null = null;
    let timeToReadyConfirmNote: string | null = null;
    if (readyVisits.length > 0) {
      const allMeasured = readyVisits.every((v) => v.timeToReadyConfidence === 'measured');
      timeToReadyEvidence = allMeasured ? 'MEASURED' : 'SUSPECTED';
      timeToReadyConfirmNote = allMeasured ? null : TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE;
    }

    const excessOverOkMs =
      dist.medianMs === null
        ? null
        : dist.medianMs >= TIME_TO_READY_OK_MAX_MS
          ? normalizeZero(dist.medianMs - TIME_TO_READY_OK_MAX_MS)
          : 0;
    const userTimeLostMs =
      dist.medianMs !== null && dist.medianMs > TIME_TO_READY_OK_MAX_MS
        ? normalizeZero(dist.count * (dist.medianMs - TIME_TO_READY_OK_MAX_MS))
        : 0;

    const sparklineMs = sortedVisits.map((v) =>
      v.timeToReadyMs !== null && Number.isFinite(v.timeToReadyMs) && v.timeToReadyMs >= 0
        ? normalizeZero(v.timeToReadyMs)
        : null,
    );

    const breakdown = buildScreenBreakdown(sortedVisits);
    const topWaiting = breakdown.find((item) => item.totalWaitingMs > 0) ?? null;
    const biggestTimeCost: BiggestTimeCost | null =
      topWaiting === null
        ? null
        : {
            category: topWaiting.category,
            label: topWaiting.label,
            shortLabel: topWaiting.shortLabel,
            totalWaitingMs: topWaiting.totalWaitingMs,
            meanWaitingMs: topWaiting.meanWaitingMs,
            medianWaitingMs: topWaiting.medianWaitingMs,
            waitingSharePercent: topWaiting.waitingSharePercent,
            evidence: topWaiting.evidence,
            confirmNote: topWaiting.confirmNote,
          };

    let totalFrames = 0;
    let lateFrames = 0;
    let frozenFrames = 0;
    let stallCount = 0;
    let stallBlockedMs = 0;
    for (const visit of sortedVisits) {
      totalFrames += visit.frames.total;
      lateFrames += visit.frames.late;
      frozenFrames += visit.frames.frozen;
      stallCount += visit.stalls.count;
      stallBlockedMs += visit.stalls.blockedMs;
    }

    const frames: ScreenFramesSummary = {
      total: totalFrames,
      late: lateFrames,
      frozen: frozenFrames,
      latePercent: totalFrames > 0 ? normalizeZero((lateFrames / totalFrames) * 100) : null,
    };
    const stalls: ScreenStallsSummary = {
      count: stallCount,
      blockedMs: normalizeZero(stallBlockedMs),
    };

    const screenClusters = clustersByScreen.get(screenKey) ?? [];
    const claims = buildScreenClaims(
      label,
      dist.medianMs,
      timeToReadyEvidence,
      timeToReadyConfirmNote,
      breakdown,
      stalls,
      screenClusters,
    );

    const advice = breakdown
      .filter((item) => item.totalWaitingMs > 0)
      .slice(0, 3)
      .map((item) => BREAKDOWN_ADVICE[item.category]);

    results.push({
      screenKey,
      label,
      visitCount: sortedVisits.length,
      readyVisitCount: dist.count,
      medianTimeToReadyMs: dist.medianMs,
      p90TimeToReadyMs: dist.p90Ms,
      fastestTimeToReadyMs: dist.fastestMs,
      slowestTimeToReadyMs: dist.slowestMs,
      status,
      statusLabel,
      timeToReadyEvidence,
      timeToReadyConfirmNote,
      excessOverOkMs,
      userTimeLostMs,
      sparklineMs,
      breakdown,
      biggestTimeCost,
      biggestTimeCostLabel: biggestTimeCost?.label ?? NOT_AVAILABLE_YET,
      claims,
      advice,
      frames,
      stalls,
      detailVisitIds: detailsByScreen.get(screenKey) ?? { slowest: null, median: null },
    });
  }

  results.sort((a, b) => {
    if (a.medianTimeToReadyMs === null && b.medianTimeToReadyMs !== null) return 1;
    if (a.medianTimeToReadyMs !== null && b.medianTimeToReadyMs === null) return -1;
    if (a.medianTimeToReadyMs !== null && b.medianTimeToReadyMs !== null) {
      if (b.medianTimeToReadyMs !== a.medianTimeToReadyMs) {
        return b.medianTimeToReadyMs - a.medianTimeToReadyMs;
      }
    }
    if (b.visitCount !== a.visitCount) return b.visitCount - a.visitCount;
    return compareCodePoints(a.screenKey, b.screenKey);
  });

  return results;
}
