/**
 * Pure mapping from R2/R12 `SessionReportAnalysis` to the redesigned Reports Screens view
 * (ADR 0006 §7, #172).
 *
 * Every number and verdict comes from protocol analysis output: medians, means, overlap,
 * unexplained time, step order, statuses, biggest time cost, MEASURED/SUSPECTED claims and advice.
 * This module only selects, orders and formats them using the shared `@lionscope/protocol/reports`
 * formatter.
 */
import {
  NOT_AVAILABLE_YET,
  formatMsPlain,
  formatReadyTimePlain,
  type EvidenceLevel,
  type ReportStatus,
  type ScreenAnalysis,
  type ScreenClaim,
  type SessionReportAnalysis,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import { formatDelta } from './formatDelta.ts';
import type { HatchSegmentKind } from '../console/index.ts';

const MAX_VISIT_STRIP_POINTS = 12;

export interface VisitStripPoint {
  readonly visitId: number;
  readonly timeToReadyMs: number | null;
  readonly status: ReportStatus;
  readonly statusLabel: string;
  readonly isEstimated: boolean;
}

export interface ScreensTableRow {
  readonly screenKey: string;
  readonly label: string;
  readonly medianMs: number | null;
  readonly fastestMs: number | null;
  readonly fastestText: string | null;
  readonly slowestMs: number | null;
  readonly visitCount: number;
  readonly readyVisitCount: number;
  readonly status: ReportStatus;
  readonly statusLabel: string;
  readonly isEstimated: boolean;
  readonly medianText: string | null;
  readonly slowestText: string | null;
  readonly visits: readonly VisitStripPoint[];
  readonly visitsAriaLabel: string;
  readonly visitsSampledNote: string | null;
  readonly biggestCostLabel: string | null;
  readonly biggestCostAvgText: string | null;
  readonly biggestMs: number | null;
}

function visitWord(count: number): string {
  return count === 1 ? 'visit' : 'visits';
}

/** Returns the R2 visit timeline points of one screen in visit order. */
export function screenVisitPoints(analysis: SessionReportAnalysis, screenKey: string): VisitTimelinePoint[] {
  return analysis.visitTimeline.filter((point) => point.screenKey === screenKey);
}

/**
 * Picks at most `max` visit indices in visit order: evenly spaced, but always including the slowest and
 * fastest visit with a time to ready so an outlier never disappears from the strip.
 */
export function sampleVisitIndicesKeepingExtremes(
  points: readonly Pick<VisitTimelinePoint, 'timeToReadyMs'>[],
  max: number,
): number[] {
  const n = points.length;
  if (n <= max) return points.map((_, index) => index);
  let slowest = -1;
  let fastest = -1;
  points.forEach((point, index) => {
    const ms = point.timeToReadyMs;
    if (ms === null) return;
    if (slowest < 0 || ms > points[slowest]!.timeToReadyMs!) slowest = index;
    if (fastest < 0 || ms < points[fastest]!.timeToReadyMs!) fastest = index;
  });
  const picked = Array.from({ length: max }, (_, i) => Math.floor((i * n) / max));
  const extremes = [...new Set([slowest, fastest].filter((index) => index >= 0))];
  for (const extreme of extremes) {
    if (picked.includes(extreme)) continue;
    let replaceAt = -1;
    picked.forEach((index, at) => {
      if (extremes.includes(index)) return;
      if (replaceAt < 0 || Math.abs(index - extreme) < Math.abs(picked[replaceAt]! - extreme)) replaceAt = at;
    });
    if (replaceAt >= 0) picked[replaceAt] = extreme;
  }
  return [...new Set(picked)].sort((a, b) => a - b);
}

/** Builds one table row per R2 screen, keeping R2's slowest-first order and `~` on estimated durations. */
export function buildScreensTableRows(analysis: SessionReportAnalysis): ScreensTableRow[] {
  return analysis.screens.map((screen) => {
    const points = screenVisitPoints(analysis, screen.screenKey);
    const shown = sampleVisitIndicesKeepingExtremes(points, MAX_VISIT_STRIP_POINTS);
    const sampled = shown.length < points.length;
    const isEstimated = screen.timeToReadyEvidence === 'SUSPECTED';
    const noReadyTimes = screen.readyVisitCount === 0;
    const visits: VisitStripPoint[] = shown.map((index) => {
      const p = points[index]!;
      return {
        visitId: p.visitId,
        timeToReadyMs: p.timeToReadyMs,
        status: p.status,
        statusLabel: p.statusLabel,
        isEstimated: p.evidence !== null && p.evidence !== 'MEASURED',
      };
    });
    const visitsAriaLabel = noReadyTimes
      ? `No time to ready recorded for any of ${points.length} ${visitWord(points.length)}`
      : sampled
        ? `Visits in order (${shown.length} of ${points.length} shown, including fastest ${formatReadyTimePlain(screen.fastestTimeToReadyMs, isEstimated)} and slowest ${formatReadyTimePlain(screen.slowestTimeToReadyMs, isEstimated)})`
        : `Visits in order: ${points.map((p) => formatReadyTimePlain(p.timeToReadyMs, p.evidence !== null && p.evidence !== 'MEASURED')).join(', ')}`;
    const visitsSampledNote = sampled && !noReadyTimes ? `${shown.length} of ${points.length}` : null;
    const cost = screen.biggestTimeCost;

    return {
      screenKey: screen.screenKey,
      label: screen.label,
      medianMs: screen.medianTimeToReadyMs,
      fastestMs: screen.fastestTimeToReadyMs,
      fastestText:
        screen.fastestTimeToReadyMs === null
          ? null
          : formatReadyTimePlain(screen.fastestTimeToReadyMs, isEstimated),
      slowestMs: screen.slowestTimeToReadyMs,
      visitCount: screen.visitCount,
      readyVisitCount: screen.readyVisitCount,
      status: screen.status,
      statusLabel: screen.statusLabel,
      isEstimated,
      medianText:
        screen.medianTimeToReadyMs === null
          ? null
          : formatReadyTimePlain(screen.medianTimeToReadyMs, isEstimated),
      slowestText:
        screen.slowestTimeToReadyMs === null
          ? null
          : formatReadyTimePlain(screen.slowestTimeToReadyMs, isEstimated),
      visits,
      visitsAriaLabel,
      visitsSampledNote,
      biggestCostLabel: cost?.label ?? null,
      biggestCostAvgText: cost
        ? formatMsPlain(cost.meanWaitingMs, { estimated: cost.evidence !== 'MEASURED' })
        : null,
      biggestMs: cost?.meanWaitingMs ?? null,
    };
  });
}

/** Case-insensitive filter across screen label and full screenKey. */
export function filterScreensTableRows(rows: readonly ScreensTableRow[], query: string): ScreensTableRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter(
    (row) => row.label.toLowerCase().includes(needle) || row.screenKey.toLowerCase().includes(needle),
  );
}

export interface SelectedScreenResolution {
  readonly screen: ScreenAnalysis | null;
  /** The `?screen=` key when it names no screen in this session. */
  readonly missingKey: string | null;
}

/** Picks the `?screen=` row, falling back to R2's slowest screen when the key is absent or unknown. */
export function resolveSelectedScreen(
  analysis: SessionReportAnalysis,
  screenKey: string | null,
): SelectedScreenResolution {
  const fallback = analysis.screens[0] ?? null;
  if (screenKey === null) return { screen: fallback, missingKey: null };
  const match = analysis.screens.find((screen) => screen.screenKey === screenKey) ?? null;
  return match ? { screen: match, missingKey: null } : { screen: fallback, missingKey: screenKey };
}

export interface ScreenBreakdownSegment {
  readonly id: string;
  readonly label: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly durationText: string;
  readonly kind: HatchSegmentKind;
  readonly evidence: EvidenceLevel;
}

export interface ScreenParallelSegment {
  readonly id: string;
  readonly label: string;
  readonly durationMs: number;
  readonly durationText: string;
}

export interface ScreenBreakdownModel {
  readonly titleCountLabel: string;
  readonly subtitle: string;
  readonly averageMs: number;
  readonly averageText: string;
  readonly scaleMs: number;
  readonly parallelScaleMs: number;
  readonly hasOverlap: boolean;
  readonly overlapText: string | null;
  readonly isOrderKnown: boolean;
  readonly segments: readonly ScreenBreakdownSegment[];
  readonly parallel: readonly ScreenParallelSegment[];
}

/** Builds off-path parallel rows using R12's estimated ready-time tracking so `~` matches the claim. */
export function buildScreenParallelOnly(screen: ScreenAnalysis): ScreenParallelSegment[] {
  const fallbackEstimated = screen.timeToReadyEvidence !== 'MEASURED';
  return screen.breakdown
    .filter((item) => item.meanParallelMs > 0)
    .map((item) => ({
      id: item.category,
      label: item.label,
      durationMs: item.meanParallelMs,
      durationText: formatMsPlain(item.meanParallelMs, {
        estimated: item.parallelHasEstimatedReadyTime ?? fallbackEstimated,
      }),
    }));
}

/**
 * Builds the "Where the time goes" breakdown from R12 fields (`meanTimeToReadyMs`,
 * `unexplainedWaitingMs`, `overlapWaitingMs`, and `breakdownStepOrder`).
 *
 * When `overlapWaitingMs > 0`, waiting steps overlapped on average, so bars start from `0`
 * instead of being drawn end-to-end and an explicit negative overlap reconciliation line is shown.
 */
export function buildScreenBreakdown(screen: ScreenAnalysis): ScreenBreakdownModel | null {
  if (screen.readyVisitCount === 0 || screen.meanTimeToReadyMs === null) return null;

  const isEstimated = screen.timeToReadyEvidence === 'SUSPECTED';
  const waitingRaw = screen.breakdown.filter((item) => item.meanWaitingMs > 0);
  const byCategory = new Map(waitingRaw.map((item) => [item.category, item]));
  const hasCompleteStepOrder =
    screen.breakdownStepOrder !== null &&
    screen.breakdownStepOrder.length === waitingRaw.length &&
    screen.breakdownStepOrder.every((cat) => byCategory.has(cat));
  const orderedWaiting = hasCompleteStepOrder
    ? screen.breakdownStepOrder!.map((cat) => byCategory.get(cat)!)
    : waitingRaw;

  const unexplainedMs =
    screen.unexplainedWaitingMs !== null && Number.isFinite(screen.unexplainedWaitingMs)
      ? Math.max(0, screen.unexplainedWaitingMs)
      : 0;
  const overlapMs =
    screen.overlapWaitingMs !== null && Number.isFinite(screen.overlapWaitingMs)
      ? Math.max(0, screen.overlapWaitingMs)
      : 0;
  const hasOverlap = overlapMs > 0 && formatMsPlain(overlapMs) !== '0 s';
  const showUnexplained = unexplainedMs > 0 && formatMsPlain(unexplainedMs) !== '0 s';
  const derivedIsEstimated = isEstimated || orderedWaiting.some((item) => item.evidence !== 'MEASURED');

  const hotCategory = screen.biggestTimeCost?.category ?? null;
  const segments: ScreenBreakdownSegment[] = [];
  let cursorMs = 0;

  for (const item of orderedWaiting) {
    segments.push({
      id: item.category,
      label: item.label,
      startMs: hasOverlap ? 0 : cursorMs,
      durationMs: item.meanWaitingMs,
      durationText: formatMsPlain(item.meanWaitingMs, { estimated: item.evidence !== 'MEASURED' }),
      kind: item.category === hotCategory ? 'largest' : 'step',
      evidence: item.evidence,
    });
    if (!hasOverlap) cursorMs += item.meanWaitingMs;
  }

  if (showUnexplained) {
    segments.push({
      id: 'unexplained',
      label: 'No step recorded',
      startMs: hasOverlap ? 0 : cursorMs,
      durationMs: unexplainedMs,
      durationText: formatMsPlain(unexplainedMs, { estimated: derivedIsEstimated }),
      kind: 'unexplained',
      evidence: derivedIsEstimated ? 'SUSPECTED' : 'MEASURED',
    });
    if (!hasOverlap) cursorMs += unexplainedMs;
  }

  const maxSegmentEnd = hasOverlap ? Math.max(0, ...segments.map((s) => s.durationMs)) : cursorMs;
  const scaleMs = Math.max(screen.meanTimeToReadyMs, maxSegmentEnd, 1);
  const parallel = buildScreenParallelOnly(screen);
  const parallelScaleMs = Math.max(scaleMs, ...parallel.map((p) => p.durationMs));

  const readyCount = screen.readyVisitCount;
  const untimedCount = Math.max(0, screen.visitCount - readyCount);
  const hasUntimed = untimedCount > 0;
  const titleCountLabel =
    readyCount === 1
      ? hasUntimed
        ? '1 timed visit'
        : '1 visit'
      : hasUntimed
        ? `average of ${readyCount} timed visits`
        : `average of ${readyCount} visits`;

  const averageText = formatReadyTimePlain(screen.meanTimeToReadyMs, isEstimated);
  const typicalText = formatReadyTimePlain(screen.medianTimeToReadyMs, isEstimated);
  let leadSentence: string;
  if (readyCount === 1) {
    leadSentence = hasUntimed
      ? `The 1 timed visit (${untimedCount} had no ready time), ${averageText}.`
      : `The 1 recorded visit, ${averageText}.`;
  } else {
    const base = hasUntimed
      ? `Average of ${readyCount} timed visits (${untimedCount} had no ready time), ${averageText}.`
      : `An average visit, ${averageText}.`;
    if (screen.medianTimeToReadyMs !== null && averageText !== typicalText) {
      leadSentence =
        screen.meanTimeToReadyMs > screen.medianTimeToReadyMs
          ? `${base} The slowest one (${formatReadyTimePlain(screen.slowestTimeToReadyMs, isEstimated)}) pulls it above the typical ${typicalText}.`
          : `${base} The fastest one (${formatReadyTimePlain(screen.fastestTimeToReadyMs, isEstimated)}) pulls it below the typical ${typicalText}.`;
    } else {
      leadSentence = base;
    }
  }

  let orderSentence: string;
  if (orderedWaiting.length === 0) {
    orderSentence = 'No waiting-path steps were recorded; open Show details to check any kept spans.';
  } else if (hasOverlap) {
    const orderClause = hasCompleteStepOrder
      ? 'Steps are ordered by when they started.'
      : 'Steps are ordered by size; the order they ran was not recorded.';
    orderSentence = `Some waiting steps ran at the same time (${formatMsPlain(overlapMs, { estimated: derivedIsEstimated })} of overlap on average), so bars start from the left instead of end to end. ${orderClause}`;
  } else {
    orderSentence = hasCompleteStepOrder
      ? 'Steps are in the order they ran.'
      : 'Steps are ordered by size; the order they ran was not recorded.';
  }

  return {
    titleCountLabel,
    subtitle: `${leadSentence} ${orderSentence}`,
    averageMs: screen.meanTimeToReadyMs,
    averageText,
    scaleMs,
    parallelScaleMs,
    hasOverlap,
    overlapText: hasOverlap ? formatDelta(-overlapMs, { estimated: derivedIsEstimated }) : null,
    isOrderKnown: hasCompleteStepOrder,
    segments,
    parallel,
  };
}

export interface ScreenClaimPanels {
  readonly measured: readonly ScreenClaim[];
  readonly suspected: readonly ScreenClaim[];
  readonly advice: readonly string[];
}

/** Splits R2 claims into the MEASURED and SUSPECTED sections and passes R2 advice through. */
export function buildScreenClaimPanels(screen: ScreenAnalysis): ScreenClaimPanels {
  return {
    measured: screen.claims.filter((claim) => claim.evidence === 'MEASURED'),
    suspected: screen.claims.filter((claim) => claim.evidence === 'SUSPECTED'),
    advice: screen.advice,
  };
}

/** Plain-language note for a screen whose visits never recorded a time to ready. */
export function describeMissingTimeToReady(screen: ScreenAnalysis): string | null {
  if (screen.readyVisitCount > 0) return null;
  const timesWord = screen.visitCount === 1 ? 'time' : 'times';
  return `${NOT_AVAILABLE_YET}. ${screen.label} was opened ${screen.visitCount} ${timesWord}, but the app never reported when it was ready. Call Activity.reportFullyDrawn() or Lionscope.reportFullyDrawn() when the screen is usable to record it.`;
}

/** Note shown when only one visit had a ready time, so typical, fastest and slowest describe that visit. */
export function describeSingleVisit(screen: ScreenAnalysis): string | null {
  if (screen.readyVisitCount !== 1) return null;
  if (screen.visitCount === 1) {
    return 'Only 1 visit was recorded, so typical, fastest and slowest are the same.';
  }
  return `Only 1 of ${screen.visitCount} visits had a ready time, so typical, fastest and slowest are the same.`;
}

/** Explains `~` when all or only some timed visits for `screen` used estimated ready times. */
export function describeEstimatedTimeToReady(
  analysis: SessionReportAnalysis,
  screen: ScreenAnalysis,
): string | null {
  if (screen.timeToReadyEvidence !== 'SUSPECTED') return null;
  const timed = screenVisitPoints(analysis, screen.screenKey).filter((point) => point.timeToReadyMs !== null);
  const estimatedCount = timed.filter((point) => point.evidence !== 'MEASURED').length;
  if (timed.length === 0 || estimatedCount === 0 || estimatedCount >= timed.length) {
    return `~ marks an estimate. The app did not report when ${screen.label} was ready.`;
  }
  return `~ marks an estimate. ${estimatedCount} of ${timed.length} timed visits did not report when ${screen.label} was ready.`;
}
