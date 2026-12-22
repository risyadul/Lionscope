import {
  formatMsPlain,
  type EvidenceLevel,
  type ScreenAnalysis,
  type ScreenBreakdownCategoryAnalysis,
} from '@lionscope/protocol/reports';

const STEP_THRESHOLD_MS = 0.5;

export interface BreakdownSegment {
  readonly id: string;
  readonly label: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly kind: 'largest' | 'step' | 'unexplained';
  readonly evidence: EvidenceLevel;
  readonly isEstimated: boolean;
}

export interface BreakdownModel {
  readonly averageMs: number;
  readonly isAverageEstimated: boolean;
  readonly scaleMs: number;
  readonly overlapMs: number;
  readonly layout: 'stacked' | 'overlapping';
  readonly segments: readonly BreakdownSegment[];
  readonly isOrderKnown: boolean;
}

function orderWaitingSteps(
  waiting: readonly ScreenBreakdownCategoryAnalysis[],
  stepOrder: ScreenAnalysis['breakdownStepOrder'],
): { ordered: ScreenBreakdownCategoryAnalysis[]; isOrderKnown: boolean } {
  if (!stepOrder || stepOrder.length === 0) {
    return { ordered: [...waiting], isOrderKnown: false };
  }
  const orderIndex = new Map(stepOrder.map((category, index) => [category, index]));
  const originalIndex = new Map(waiting.map((step, index) => [step.category, index]));
  const ordered = [...waiting].sort((a, b) => {
    const aPos = orderIndex.get(a.category);
    const bPos = orderIndex.get(b.category);
    if (aPos !== undefined && bPos !== undefined) return aPos - bPos;
    if (aPos !== undefined) return -1;
    if (bPos !== undefined) return 1;
    return (originalIndex.get(a.category) ?? 0) - (originalIndex.get(b.category) ?? 0);
  });
  return { ordered, isOrderKnown: true };
}

/**
 * Splits a screen's average visit into waiting-path steps and unexplained time.
 * When `overlapWaitingMs > 0`, steps are NOT laid end-to-end (`startMs: 0` on every segment)
 * so concurrent steps never appear to sum past the visit duration.
 */
export function buildBreakdown(screen: ScreenAnalysis): BreakdownModel | null {
  const waiting = screen.breakdown.filter((step) => step.meanWaitingMs > STEP_THRESHOLD_MS);
  if (screen.meanTimeToReadyMs === null || screen.meanTimeToReadyMs <= 0) {
    return null;
  }

  const { ordered, isOrderKnown } = orderWaitingSteps(waiting, screen.breakdownStepOrder);
  const biggestCategory = screen.biggestTimeCost?.category ?? null;
  const overlapMs =
    screen.overlapWaitingMs !== null && screen.overlapWaitingMs > STEP_THRESHOLD_MS
      ? screen.overlapWaitingMs
      : 0;
  const unexplainedMs =
    screen.unexplainedWaitingMs !== null && screen.unexplainedWaitingMs > STEP_THRESHOLD_MS
      ? screen.unexplainedWaitingMs
      : 0;

  if (waiting.length === 0 && unexplainedMs === 0) return null;
  const segments: BreakdownSegment[] = [];
  const isAverageEstimated = screen.timeToReadyEvidence !== 'MEASURED';
  const overlapping = overlapMs > 0;
  let cursorMs = 0;
  function append(segment: Omit<BreakdownSegment, 'startMs' | 'isEstimated'>) {
    segments.push({
      ...segment,
      startMs: overlapping ? 0 : cursorMs,
      isEstimated: segment.evidence !== 'MEASURED',
    });
    cursorMs += segment.durationMs;
  }
  for (const step of ordered) {
    append({
      id: step.category,
      label: step.label,
      durationMs: step.meanWaitingMs,
      kind: step.category === biggestCategory ? 'largest' : 'step',
      evidence: step.evidence,
    });
  }
  if (unexplainedMs > 0) {
    // This is a residual. An estimate in either input also makes the residual an estimate.
    const estimated = isAverageEstimated || segments.some((segment) => segment.isEstimated);
    append({
      id: 'unexplained',
      label: 'No step recorded',
      durationMs: unexplainedMs,
      kind: 'unexplained',
      evidence: estimated ? 'SUSPECTED' : 'MEASURED',
    });
  }
  return {
    averageMs: screen.meanTimeToReadyMs,
    isAverageEstimated,
    scaleMs: Math.max(
      screen.meanTimeToReadyMs,
      ...segments.map((segment) => segment.startMs + segment.durationMs),
    ),
    overlapMs,
    layout: overlapping ? 'overlapping' : 'stacked',
    segments,
    isOrderKnown,
  };
}

/** Explains how the average visit compares to the typical (median) visit, preserving `~` and timed-visit wording. */
export function explainAverage(screen: ScreenAnalysis, model: BreakdownModel): string {
  const visitWord = screen.readyVisitCount < screen.visitCount ? 'timed visit' : 'visit';
  const estimated = screen.timeToReadyEvidence !== 'MEASURED';
  const averageText = formatMsPlain(model.averageMs, { estimated });

  if (screen.readyVisitCount === 1) {
    return `The one recorded ${visitWord}, ${averageText}.`;
  }
  if (screen.medianTimeToReadyMs === null) {
    return `An average ${visitWord}, ${averageText}.`;
  }
  const typicalText = formatMsPlain(screen.medianTimeToReadyMs, { estimated });
  if (averageText === typicalText) {
    return `An average ${visitWord}, ${averageText}.`;
  }
  if (model.averageMs > screen.medianTimeToReadyMs && screen.slowestTimeToReadyMs !== null) {
    const slowestText = formatMsPlain(screen.slowestTimeToReadyMs, { estimated });
    return `An average ${visitWord}, ${averageText}. The slowest one (${slowestText}) pulls it above the typical ${typicalText}.`;
  }
  if (model.averageMs < screen.medianTimeToReadyMs && screen.fastestTimeToReadyMs !== null) {
    const fastestText = formatMsPlain(screen.fastestTimeToReadyMs, { estimated });
    return `An average ${visitWord}, ${averageText}. The fastest one (${fastestText}) pulls it below the typical ${typicalText}.`;
  }
  return `An average ${visitWord}, ${averageText}.`;
}

/** Describes step overlap when waiting steps ran concurrently on an average visit. */
export function formatOverlapCaption(screen: ScreenAnalysis, model: BreakdownModel): string | null {
  if (model.overlapMs <= 0) return null;
  const visitWord = screen.readyVisitCount < screen.visitCount ? 'timed visit' : 'visit';
  const overlapEstimated =
    model.isAverageEstimated ||
    model.segments.some((segment) => segment.kind !== 'unexplained' && segment.isEstimated);
  return `Steps overlapped by ${formatMsPlain(model.overlapMs, { estimated: overlapEstimated })} on an average ${visitWord}, so each step is shown from 0 s rather than end to end.`;
}
