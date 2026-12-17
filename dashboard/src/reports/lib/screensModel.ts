/**
 * Pure mapping from R2 `SessionReportAnalysis` to the Reports Screens view (ADR 0006 §7, #155).
 *
 * Every number and verdict comes from R2 output: medians, statuses, biggest time cost, breakdown averages,
 * MEASURED/SUSPECTED claims and advice. This module only selects, orders and formats them.
 */
import {
  NOT_AVAILABLE_YET,
  formatMsPlain,
  type ReportStatus,
  type ScreenAnalysis,
  type ScreenClaim,
  type SessionReportAnalysis,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import {
  formatWaterfallSecondsValue,
  roundWaterfallMs,
  type SparklineBar,
  type SparklineTone,
  type StatTileTone,
  type WaterfallSegment,
} from '../ui/index.ts';
import { splitFormattedMetric } from './overviewModel.ts';

const MAX_TABLE_SPARKLINE_BARS = 24;

/** Sort rank for the status column: slowest verdicts first when sorted descending. */
export const STATUS_SORT_RANK: Readonly<Record<ReportStatus, number>> = Object.freeze({
  slow: 4,
  sometimes_slow: 3,
  a_bit_slow: 2,
  ok: 1,
  unavailable: 0,
});

export interface ScreensTableRow {
  screenKey: string;
  label: string;
  medianMs: number | undefined;
  slowestMs: number | undefined;
  visitCount: number;
  status: ReportStatus;
  statusLabel: string;
  statusRank: number;
  medianText: string;
  slowestText: string;
  sparkline: SparklineBar[];
  sparklineAriaLabel: string;
  /** Visible note when not every visit fits, e.g. `24 of 25 visits · slowest and fastest kept`. */
  sparklineNote: string | null;
  biggestText: string;
  biggestMs: number | undefined;
}

function statusToSparkTone(status: ReportStatus): SparklineTone {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'a_bit_slow':
      return 'a_bit_slow';
    case 'sometimes_slow':
    case 'slow':
      return 'slow';
    default:
      return 'series';
  }
}

export function statusToTileTone(status: ReportStatus): StatTileTone {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'a_bit_slow':
      return 'a_bit_slow';
    case 'sometimes_slow':
    case 'slow':
      return 'slow';
    default:
      return 'default';
  }
}

function visitWord(count: number): string {
  return count === 1 ? 'visit' : 'visits';
}

/** Returns the R2 visit timeline points of one screen in visit order. */
export function screenVisitPoints(analysis: SessionReportAnalysis, screenKey: string): VisitTimelinePoint[] {
  return analysis.visitTimeline.filter((point) => point.screenKey === screenKey);
}

function buildVisitSparkline(points: readonly VisitTimelinePoint[]): SparklineBar[] {
  return points.map((point, index) => ({
    value: point.timeToReadyMs ?? 0,
    tone: statusToSparkTone(point.status),
    label: `Visit ${index + 1}: ${formatMsPlain(point.timeToReadyMs)} (${point.statusLabel})`,
  }));
}

/**
 * Picks at most `max` visit indices in visit order: evenly spaced, but always including the slowest and
 * fastest visit with a time to ready so an outlier never disappears from the sparkline.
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

function formatBiggestCost(screen: ScreenAnalysis): string {
  const cost = screen.biggestTimeCost;
  if (!cost) return screen.biggestTimeCostLabel;
  return `${cost.label}, ${formatMsPlain(cost.meanWaitingMs)} per visit`;
}

/** Builds one table row per R2 screen, keeping R2's slowest-first order. */
export function buildScreensTableRows(analysis: SessionReportAnalysis): ScreensTableRow[] {
  return analysis.screens.map((screen) => {
    const points = screenVisitPoints(analysis, screen.screenKey);
    const allBars = buildVisitSparkline(points);
    const shown = sampleVisitIndicesKeepingExtremes(points, MAX_TABLE_SPARKLINE_BARS);
    const sampled = shown.length < points.length;
    const readyValues = points.map((point) => formatMsPlain(point.timeToReadyMs));
    const noReadyTimes = screen.readyVisitCount === 0;
    const sparklineAriaLabel = noReadyTimes
      ? `No time to ready recorded for any of ${points.length} ${visitWord(points.length)}`
      : sampled
        ? `Time to ready for ${points.length} visits; ${shown.length} shown, including the slowest ${formatMsPlain(screen.slowestTimeToReadyMs)} and the fastest ${formatMsPlain(screen.fastestTimeToReadyMs)}`
        : `Time to ready for each of ${points.length} ${visitWord(points.length)}: ${readyValues.join(', ')}`;
    // Extremes are only promised when some visit has a time to ready; otherwise say the times are missing.
    const sparklineNote = noReadyTimes
      ? sampled
        ? `${shown.length} of ${points.length} visits · no time to ready`
        : 'No time to ready'
      : sampled
        ? `${shown.length} of ${points.length} visits · slowest and fastest kept`
        : null;
    return {
      screenKey: screen.screenKey,
      label: screen.label,
      medianMs: screen.medianTimeToReadyMs ?? undefined,
      slowestMs: screen.slowestTimeToReadyMs ?? undefined,
      visitCount: screen.visitCount,
      status: screen.status,
      statusLabel: screen.statusLabel,
      statusRank: STATUS_SORT_RANK[screen.status],
      medianText: formatMsPlain(screen.medianTimeToReadyMs),
      slowestText: formatMsPlain(screen.slowestTimeToReadyMs),
      sparkline: shown.map((index) => allBars[index]!),
      sparklineAriaLabel,
      sparklineNote,
      biggestText: formatBiggestCost(screen),
      biggestMs: screen.biggestTimeCost?.meanWaitingMs ?? undefined,
    };
  });
}

/**
 * Summary line next to the Screens heading. Verdict counts cover only screens with a ready time; screens
 * without one are counted separately, and no verdict is given when none qualify.
 */
export function buildScreensSummary(analysis: SessionReportAnalysis): string {
  const total = analysis.screens.length;
  const count = (status: ReportStatus) =>
    analysis.screens.filter((screen) => screen.status === status).length;
  const unavailable = count('unavailable');
  const rated = total - unavailable;
  const head = `${total} ${total === 1 ? 'screen or action' : 'screens and actions'}`;
  if (rated === 0) {
    return `${head} · no time to ready recorded yet, so no status`;
  }
  const verdict = [
    [count('slow'), 'slow'],
    [count('sometimes_slow'), 'sometimes slow'],
    [count('a_bit_slow'), 'a bit slow'],
    [count('ok'), 'OK'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, label]) => `${n} ${label}`)
    .join(', ');
  const missing = unavailable > 0 ? ` · ${unavailable} without a time to ready` : '';
  return `${head} · ${verdict}${missing} · median of visits with a time to ready`;
}

export interface SelectedScreenResolution {
  screen: ScreenAnalysis | null;
  /** The `?screen=` key when it names no screen in this session. */
  missingKey: string | null;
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

export interface ScreenTileModel {
  id: 'median' | 'slowest' | 'fastest' | 'biggest';
  title: string;
  value: string | null;
  unit?: string;
  tone: StatTileTone;
  subtitle: string;
}

function tileValue(ms: number | null): { value: string | null; unit?: string } {
  const parts = splitFormattedMetric(formatMsPlain(ms));
  return parts ? { value: parts.value, unit: parts.unit } : { value: null };
}

/** Builds the four selected-screen tiles: median, slowest, fastest, biggest step. */
export function buildSelectedScreenTiles(screen: ScreenAnalysis): ScreenTileModel[] {
  const readyCount = screen.readyVisitCount;
  const medianSubtitle =
    readyCount === screen.visitCount
      ? `of ${readyCount} ${visitWord(readyCount)}`
      : `of ${readyCount} ${visitWord(readyCount)} with a ready time (${screen.visitCount} total)`;
  const cost = screen.biggestTimeCost;
  return [
    {
      id: 'median',
      title: 'Median',
      ...tileValue(screen.medianTimeToReadyMs),
      tone: statusToTileTone(screen.status),
      subtitle: medianSubtitle,
    },
    {
      id: 'slowest',
      title: 'Slowest',
      ...tileValue(screen.slowestTimeToReadyMs),
      tone: 'default',
      subtitle: 'slowest visit',
    },
    {
      id: 'fastest',
      title: 'Fastest',
      ...tileValue(screen.fastestTimeToReadyMs),
      tone: 'default',
      subtitle: 'fastest visit',
    },
    {
      id: 'biggest',
      title: 'Biggest step',
      ...tileValue(cost ? cost.meanWaitingMs : null),
      tone: 'default',
      subtitle: cost ? `${cost.label} · average per visit` : 'No waiting-path breakdown recorded',
    },
  ];
}

export interface ScreenWaterfallModel {
  title: string;
  segments: WaterfallSegment[];
  totalMs: number;
  summary: string;
  summaryNote: string | undefined;
  ariaLabel: string;
}

/**
 * Lays out R2's average-per-visit breakdown as a waterfall: waiting-path categories back to back in R2 order
 * (largest first), parallel work hatched from 0. The path sum adds the values as shown.
 */
export function buildScreenWaterfall(screen: ScreenAnalysis): ScreenWaterfallModel | null {
  const waiting = screen.breakdown.filter((item) => item.meanWaitingMs > 0);
  const parallel = screen.breakdown.filter((item) => item.meanParallelMs > 0);
  if (waiting.length === 0 && parallel.length === 0) return null;

  const hotCategory = screen.biggestTimeCost?.category ?? null;
  const segments: WaterfallSegment[] = [];
  let cursor = 0;
  for (const item of waiting) {
    segments.push({
      id: `wait:${item.category}`,
      label: item.label,
      note: item.evidence === 'SUSPECTED' ? 'estimated, not proven' : undefined,
      startMs: cursor,
      durationMs: item.meanWaitingMs,
      hot: item.category === hotCategory,
    });
    cursor += item.meanWaitingMs;
  }
  let parallelMax = 0;
  for (const item of parallel) {
    segments.push({
      id: `parallel:${item.category}`,
      label: item.label,
      note: 'off the waiting path',
      startMs: 0,
      durationMs: item.meanParallelMs,
      parallel: true,
    });
    parallelMax = Math.max(parallelMax, item.meanParallelMs);
  }

  const shownWaiting = waiting.map((item) => roundWaterfallMs(item.meanWaitingMs));
  const shownSum = shownWaiting.reduce((sum, ms) => sum + ms, 0);
  const shownParallel = parallel.reduce((sum, item) => sum + roundWaterfallMs(item.meanParallelMs), 0);
  const summary =
    waiting.length === 0
      ? 'Waiting path: nothing recorded'
      : waiting.length === 1
        ? `Waiting path: ${formatWaterfallSecondsValue(shownSum)} s`
        : `Waiting path: ${shownWaiting.map(formatWaterfallSecondsValue).join(' + ')} = ${formatWaterfallSecondsValue(shownSum)} s`;
  const summaryNote =
    parallel.length > 0
      ? `· ${formatWaterfallSecondsValue(shownParallel)} s off the waiting path, not added`
      : undefined;

  const visits = screen.visitCount;
  return {
    title: `Where the time went · average of ${visits} ${visitWord(visits)}`,
    segments,
    totalMs: Math.max(cursor, parallelMax),
    summary,
    summaryNote,
    ariaLabel: `Average time per visit to ${screen.label}, by kind of work. ${summary}${summaryNote ? ` ${summaryNote}` : ''}`,
  };
}

export interface ScreenClaimPanels {
  measured: ScreenClaim[];
  suspected: ScreenClaim[];
  advice: string[];
}

/** Splits R2 claims into the MEASURED and SUSPECTED panels and passes R2 advice through. */
export function buildScreenClaimPanels(screen: ScreenAnalysis): ScreenClaimPanels {
  return {
    measured: screen.claims.filter((claim) => claim.evidence === 'MEASURED'),
    suspected: screen.claims.filter((claim) => claim.evidence === 'SUSPECTED'),
    advice: screen.advice,
  };
}

export interface DetailVisitOption {
  slot: 'median' | 'slowest';
  visitId: number;
  label: string;
}

/** Lists the visits R4 kept details for (typical first), labelled with their R2 time to ready. */
export function buildDetailVisitOptions(
  analysis: SessionReportAnalysis,
  screen: ScreenAnalysis,
): DetailVisitOption[] {
  const points = screenVisitPoints(analysis, screen.screenKey);
  const readyText = (visitId: number) => {
    const index = points.findIndex((point) => point.visitId === visitId);
    if (index < 0) return `visit ${visitId}`;
    return `visit ${index + 1} of ${points.length}, ${formatMsPlain(points[index]!.timeToReadyMs)}`;
  };
  const options: DetailVisitOption[] = [];
  const { median, slowest } = screen.detailVisitIds;
  if (median !== null) {
    options.push({ slot: 'median', visitId: median, label: `Typical visit (${readyText(median)})` });
  }
  if (slowest !== null && slowest !== median) {
    options.push({ slot: 'slowest', visitId: slowest, label: `Slowest visit (${readyText(slowest)})` });
  }
  return options;
}

/** Plain-language note for a screen whose visits never recorded a time to ready. */
export function describeMissingTimeToReady(screen: ScreenAnalysis): string | null {
  if (screen.medianTimeToReadyMs !== null) return null;
  return `${NOT_AVAILABLE_YET}: none of the ${screen.visitCount} ${visitWord(screen.visitCount)} recorded a time to ready, so there is no median or status. Call Activity.reportFullyDrawn() or Lionscope.reportFullyDrawn() when the screen is usable to record it.`;
}

/** Note shown when only one visit was recorded, so the three timing tiles describe the same visit. */
export function describeSingleVisit(screen: ScreenAnalysis): string | null {
  if (screen.readyVisitCount !== 1) return null;
  return 'Only one visit has a time to ready, so median, slowest and fastest are the same visit.';
}
