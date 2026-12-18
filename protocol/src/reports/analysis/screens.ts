/**
 * Per-screen timing aggregation, waiting-path breakdown, biggest time cost, and MEASURED vs
 * SUSPECTED claim generation (ADR 0006 §5).
 *
 * Strictly dependency-free (no I/O, no `Date.now()`, no `zod`).
 */
import { isThirdPartyLibrary } from '../../insights/screenSummary.ts';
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
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  type EvidenceLevel,
  type ReportStatus,
} from './constants.ts';
import type { LateFrameClusterSignal } from './findings.ts';
import {
  classifyScreenStatus,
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
  /** True when any visit contributing to `totalParallelMs` had a non-measured step confidence or a missing/estimated time to ready. */
  parallelHasEstimatedReadyTime?: boolean;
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
  meanTimeToReadyMs: number | null;
  p90TimeToReadyMs: number | null;
  fastestTimeToReadyMs: number | null;
  slowestTimeToReadyMs: number | null;
  slowVisitCount: number;
  status: ReportStatus;
  statusLabel: string;
  timeToReadyEvidence: EvidenceLevel | null;
  timeToReadyConfirmNote: string | null;
  excessOverOkMs: number | null;
  userTimeLostMs: number;
  unexplainedWaitingMs: number | null;
  overlapWaitingMs: number | null;
  sparklineMs: (number | null)[];
  breakdown: ScreenBreakdownCategoryAnalysis[];
  breakdownStepOrder: BreakdownCategory[] | null;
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
 * Maps a compact recorded span to its breakdown category using the exact same rules as
 * `server/src/reports/recordBuilders.ts`.
 */
export function mapCompactSpanToBreakdownCategory(
  span: Pick<RecordedCompactSpan, 'kind' | 'libIdx' | 'attribution'>,
  libraries: readonly string[],
  packageName?: string | null,
): BreakdownCategory {
  switch (span.kind) {
    case 'api':
      return 'api';
    case 'db':
      return 'db';
    case 'inflate':
      return 'inflate';
    case 'image':
      return 'image';
    default:
      if (isThirdPartyLibrary(libraries[span.libIdx], packageName)) return 'third_party_sdk';
      if (span.attribution === 'main_thread') {
        return 'main_thread';
      }
      return 'other';
  }
}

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

function buildScreenBreakdown(
  visits: readonly RecordedVisitRecord[],
  readyVisits: readonly RecordedVisitRecord[],
): ScreenBreakdownCategoryAnalysis[] {
  const visitCount = visits.length;
  if (visitCount === 0) return [];
  const waitingDivisor = readyVisits.length > 0 ? readyVisits.length : visitCount;
  const readySet = readyVisits.length > 0 ? new Set(readyVisits) : null;

  const totals = new Map<
    BreakdownCategory,
    {
      totalWaitingMs: number;
      totalParallelMs: number;
      visitsWithWaiting: number;
      measuredWaitingMs: number;
      approximateWaitingMs: number;
      parallelHasEstimatedReadyTime: boolean;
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
      parallelHasEstimatedReadyTime: false,
      waitingSamples: [],
      parallelSamples: [],
    });
  }

  for (const visit of visits) {
    const includeWaitingSample = readySet === null || readySet.has(visit);
    const hasMeasuredReadyTime =
      visit.timeToReadyMs !== null &&
      Number.isFinite(visit.timeToReadyMs) &&
      visit.timeToReadyMs >= 0 &&
      visit.timeToReadyConfidence === 'measured';
    for (const category of BREAKDOWN_CATEGORIES) {
      const acc = totals.get(category)!;
      const entry = visit.breakdown[category];
      const waitingMs =
        includeWaitingSample && entry !== undefined && Number.isFinite(entry.waitingMs) && entry.waitingMs > 0
          ? entry.waitingMs
          : 0;
      const parallelMs =
        entry !== undefined && Number.isFinite(entry.parallelMs) && entry.parallelMs > 0
          ? entry.parallelMs
          : 0;

      if (includeWaitingSample) {
        acc.waitingSamples.push(waitingMs);
        acc.totalWaitingMs += waitingMs;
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
      acc.parallelSamples.push(parallelMs);
      acc.totalParallelMs += parallelMs;
      if (parallelMs > 0 && (entry?.confidence !== 'measured' || !hasMeasuredReadyTime)) {
        acc.parallelHasEstimatedReadyTime = true;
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
      meanWaitingMs: normalizeZero(acc.totalWaitingMs / waitingDivisor),
      medianWaitingMs: computeMedian(acc.waitingSamples) ?? 0,
      totalParallelMs: normalizeZero(acc.totalParallelMs),
      meanParallelMs: normalizeZero(acc.totalParallelMs / visitCount),
      medianParallelMs: computeMedian(acc.parallelSamples) ?? 0,
      waitingSharePercent,
      visitsWithWaiting: acc.visitsWithWaiting,
      measuredWaitingMs: normalizeZero(acc.measuredWaitingMs),
      approximateWaitingMs: normalizeZero(acc.approximateWaitingMs),
      parallelHasEstimatedReadyTime: acc.parallelHasEstimatedReadyTime,
      evidence,
      confirmNote,
    });
  }

  rows.sort(compareBreakdownEntries);
  return rows;
}

interface ScreenDetailRecords {
  median: RecordedDetailRecord | null;
  slowest: RecordedDetailRecord | null;
}

function deriveBreakdownStepOrder(
  sortedVisits: readonly RecordedVisitRecord[],
  detailRecords: ScreenDetailRecords | undefined,
  waitingCategories: readonly BreakdownCategory[],
  packageName?: string | null,
): BreakdownCategory[] | null {
  if (waitingCategories.length === 0 || !detailRecords) return null;
  const visitById = new Map(sortedVisits.map((v) => [v.visitId, v]));

  for (const candidate of [detailRecords.median, detailRecords.slowest]) {
    if (!candidate || candidate.spansTruncated) continue;
    const visit = visitById.get(candidate.visitId);
    if (
      !visit ||
      visit.timeToReadyMs === null ||
      !Number.isFinite(visit.timeToReadyMs) ||
      visit.timeToReadyMs < 0
    ) {
      continue;
    }

    const earliestStart = new Map<BreakdownCategory, number>();
    for (const span of candidate.spans) {
      const split = splitSpanSelfTimeByReadiness(span, span.selfMs, visit.timeToReadyMs);
      if (split.waitingMs <= 0) continue;
      const category = mapCompactSpanToBreakdownCategory(span, candidate.libraries, packageName);
      const prev = earliestStart.get(category);
      if (prev === undefined || span.startOffsetMs < prev) {
        earliestStart.set(category, span.startOffsetMs);
      }
    }

    if (waitingCategories.every((cat) => earliestStart.has(cat))) {
      return [...waitingCategories].sort(
        (a, b) =>
          earliestStart.get(a)! - earliestStart.get(b)! ||
          (CATEGORY_ORDER.get(a) ?? 0) - (CATEGORY_ORDER.get(b) ?? 0),
      );
    }
  }

  return null;
}

function computePerVisitWaitingReconciliation(readyVisits: readonly RecordedVisitRecord[]): {
  unexplainedWaitingMs: number | null;
  overlapWaitingMs: number | null;
} {
  if (readyVisits.length === 0) {
    return { unexplainedWaitingMs: null, overlapWaitingMs: null };
  }
  let totalUnexplainedMs = 0;
  let totalOverlapMs = 0;
  for (const visit of readyVisits) {
    const readyMs = visit.timeToReadyMs as number;
    let visitWaitingMs = 0;
    for (const category of BREAKDOWN_CATEGORIES) {
      const entry = visit.breakdown[category];
      if (entry !== undefined && Number.isFinite(entry.waitingMs) && entry.waitingMs > 0) {
        visitWaitingMs += entry.waitingMs;
      }
    }
    totalUnexplainedMs += Math.max(0, readyMs - visitWaitingMs);
    totalOverlapMs += Math.max(0, visitWaitingMs - readyMs);
  }
  return {
    unexplainedWaitingMs: normalizeZero(totalUnexplainedMs / readyVisits.length),
    overlapWaitingMs: normalizeZero(totalOverlapMs / readyVisits.length),
  };
}

function buildScreenClaims(
  label: string,
  visitCount: number,
  readyVisitCount: number,
  medianTimeToReadyMs: number | null,
  timeToReadyEvidence: EvidenceLevel | null,
  timeToReadyConfirmNote: string | null,
  breakdown: readonly ScreenBreakdownCategoryAnalysis[],
  stalls: ScreenStallsSummary,
  clusters: readonly LateFrameClusterSignal[],
): ScreenClaim[] {
  const claims: ScreenClaim[] = [];
  const hasUntimed = readyVisitCount < visitCount;
  const visitNoun = hasUntimed ? 'timed visit' : 'visit';
  const visitsNoun = hasUntimed ? 'timed visits' : 'visits';

  for (const item of breakdown) {
    if (item.totalWaitingMs <= 0) continue;
    const estimated = item.evidence !== 'MEASURED';
    claims.push({
      id: `breakdown:${item.category}`,
      evidence: item.evidence,
      title: `${item.label} on the waiting path`,
      summary: `${formatMsPlain(item.totalWaitingMs, { estimated })} total across ${item.visitsWithWaiting} ${item.visitsWithWaiting === 1 ? visitNoun : visitsNoun} (${Math.round(item.waitingSharePercent)}% of waiting time, ${formatMsPlain(item.meanWaitingMs, { estimated })} avg per ${visitNoun}).`,
      confirmNote: item.confirmNote,
      category: item.category,
    });
  }

  if (timeToReadyEvidence === 'SUSPECTED' && medianTimeToReadyMs !== null) {
    claims.push({
      id: 'time_to_ready_approximate',
      evidence: 'SUSPECTED',
      title: 'Estimated time-to-ready',
      summary: `Median ${formatMsPlain(medianTimeToReadyMs, { estimated: true })} includes visits without a measured causal ready signal.`,
      confirmNote: timeToReadyConfirmNote ?? TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE,
      category: null,
    });
  }

  for (const item of breakdown) {
    if (item.totalWaitingMs > 0 || item.totalParallelMs <= 0) continue;
    const parallelEstimated = item.parallelHasEstimatedReadyTime === true;
    claims.push({
      id: `parallel:${item.category}`,
      evidence: 'SUSPECTED',
      title: `${item.label} ran in parallel`,
      summary: `${formatMsPlain(item.totalParallelMs, { estimated: parallelEstimated })} ran off the waiting path or overlapped in the background rather than blocking readiness directly.`,
      confirmNote: item.confirmNote ?? PARALLEL_WORK_CONFIRM_NOTE,
      category: item.category,
    });
  }

  if (stalls.count > 0) {
    claims.push({
      id: 'main_thread_stalls',
      evidence: 'SUSPECTED',
      title: `${stalls.count} main-thread stall${stalls.count === 1 ? '' : 's'}`,
      summary: `Main thread blocked for ${formatMsPlain(stalls.blockedMs, { estimated: true })} across visits to ${label}.`,
      confirmNote: STALLS_CONFIRM_NOTE,
      category: 'main_thread',
    });
  }

  for (const cluster of clusters) {
    const isMerged = cluster.screenKeys.length > 1;
    const minuteWord = cluster.openMinuteCount === 1 ? 'minute' : 'minutes';
    claims.push({
      id: isMerged
        ? `late_frame_cluster:${cluster.screenKeys.join(',')}`
        : `late_frame_cluster:${cluster.screenKey}`,
      evidence: 'SUSPECTED',
      title: 'Late frames clustered around screen opens',
      summary: isMerged
        ? `${cluster.openLateFrames} late frames occurred across ${cluster.openMinuteCount} ${minuteWord} when ${cluster.label} opened (${cluster.openRatePerMin.toFixed(1)}/min vs ${cluster.baselineRatePerMin.toFixed(1)}/min otherwise).`
        : `${cluster.openLateFrames} late frames occurred across ${cluster.openMinuteCount} ${minuteWord} when ${label} opened (${cluster.openRatePerMin.toFixed(1)}/min vs ${cluster.baselineRatePerMin.toFixed(1)}/min otherwise).`,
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
  packageName = '',
): ScreenAnalysis[] {
  const visitsByScreen = new Map<string, RecordedVisitRecord[]>();
  for (const visit of visits) {
    const bucket = visitsByScreen.get(visit.screenKey);
    if (bucket) bucket.push(visit);
    else visitsByScreen.set(visit.screenKey, [visit]);
  }

  const latestDetails = resolveLatestDetails(details, visits);
  const detailsByScreen = new Map<string, ScreenDetailVisitRefs>();
  const detailRecordsByScreen = new Map<string, ScreenDetailRecords>();
  for (const detail of latestDetails) {
    const refs = detailsByScreen.get(detail.screenKey) ?? { slowest: null, median: null };
    const records = detailRecordsByScreen.get(detail.screenKey) ?? { slowest: null, median: null };
    if (detail.slot === 'slowest') {
      refs.slowest = detail.visitId;
      records.slowest = detail;
    } else {
      refs.median = detail.visitId;
      records.median = detail;
    }
    detailsByScreen.set(detail.screenKey, refs);
    detailRecordsByScreen.set(detail.screenKey, records);
  }

  const clustersByScreen = new Map<string, LateFrameClusterSignal[]>();
  for (const cluster of lateFrameClusters) {
    for (const key of cluster.screenKeys) {
      const list = clustersByScreen.get(key);
      if (list) list.push(cluster);
      else clustersByScreen.set(key, [cluster]);
    }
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
    const meanTimeToReadyMs =
      readyValues.length > 0
        ? normalizeZero(readyValues.reduce((sum, value) => sum + value, 0) / readyValues.length)
        : null;
    const slowVisitCount = readyValues.filter((value) => value > TIME_TO_READY_SLOW_THRESHOLD_MS).length;

    const status = classifyScreenStatus(dist.medianMs, slowVisitCount);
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
    const userTimeLostMs = normalizeZero(
      readyValues.reduce((sum, ms) => sum + Math.max(0, ms - TIME_TO_READY_OK_MAX_MS), 0),
    );

    const sparklineMs = sortedVisits.map((v) =>
      v.timeToReadyMs !== null && Number.isFinite(v.timeToReadyMs) && v.timeToReadyMs >= 0
        ? normalizeZero(v.timeToReadyMs)
        : null,
    );

    const breakdown = buildScreenBreakdown(sortedVisits, readyVisits);
    const { unexplainedWaitingMs, overlapWaitingMs } = computePerVisitWaitingReconciliation(readyVisits);
    const waitingCategories = breakdown
      .filter((item) => item.totalWaitingMs > 0)
      .map((item) => item.category);
    const breakdownStepOrder = deriveBreakdownStepOrder(
      sortedVisits,
      detailRecordsByScreen.get(screenKey),
      waitingCategories,
      packageName,
    );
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
      sortedVisits.length,
      dist.count,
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
      meanTimeToReadyMs,
      p90TimeToReadyMs: dist.p90Ms,
      fastestTimeToReadyMs: dist.fastestMs,
      slowestTimeToReadyMs: dist.slowestMs,
      slowVisitCount,
      status,
      statusLabel,
      timeToReadyEvidence,
      timeToReadyConfirmNote,
      excessOverOkMs,
      userTimeLostMs,
      unexplainedWaitingMs,
      overlapWaitingMs,
      sparklineMs,
      breakdown,
      breakdownStepOrder,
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
