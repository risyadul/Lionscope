import { APP_STARTUP_PHASE_LABELS } from '@lionscope/protocol/insights';
import {
  REPORT_STATUS_LABELS,
  formatMsPlain,
  type RecordedStartupRecord,
  type ReportFinding,
  type ReportStatus,
  type ScreenAnalysis,
  type SessionComparisonAnalysis,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { formatClock } from './timelineModel.ts';

export interface SlowestChangeLink {
  readonly text: string;
  readonly beforeId: string;
  readonly afterId: string;
}

export interface OtherScreenCount {
  readonly status: ReportStatus;
  readonly count: number;
  readonly label: string;
}

export interface StartupPhaseStep {
  readonly name: string;
  readonly durationMs: number;
}

function keepValueUnitTogether(formatted: string): string {
  return formatted.replace(/ (?=[a-zA-Z%]+$)/, '\u00a0');
}

export interface StartupStepsSelection {
  readonly steps: readonly StartupPhaseStep[];
  readonly totalMs: number | null;
  readonly launchIndex: number | null;
  readonly launchCount: number;
  readonly atMs: number | null;
  readonly caption: string | null;
}

const OTHER_STATUS_ORDER: readonly ReportStatus[] = [
  'slow',
  'sometimes_slow',
  'a_bit_slow',
  'ok',
  'unavailable',
];

/** Builds the link from the slowest-screen hero to Compare, respecting comparability and honesty rules. */
export function buildSlowestChangeLink(
  slowestScreen: ScreenAnalysis | null,
  activeSession: ReportsSessionListItem,
  previousComparable: ReportsSessionListItem | null,
  comparison: SessionComparisonAnalysis | null,
): SlowestChangeLink | null {
  if (!slowestScreen || !previousComparable || !comparison || !comparison.comparability.comparable) {
    return null;
  }

  const row = comparison.screens.find((screen) => screen.screenKey === slowestScreen.screenKey);
  if (!row) return null;

  const beforeVersion = previousComparable.header.app.versionName?.trim() || null;
  const afterVersion = activeSession.header.app.versionName?.trim() || null;
  const targetName =
    beforeVersion && beforeVersion !== afterVersion ? beforeVersion : `“${previousComparable.title}”`;

  if ((row.verdict === 'slower' || row.verdict === 'faster') && row.deltaMedianMs !== null) {
    const amount = `${row.isEstimated ? 'about ' : ''}${formatMsPlain(Math.abs(row.deltaMedianMs))}`;
    return {
      text: `${amount} ${row.verdict} than ${targetName}`,
      beforeId: previousComparable.id,
      afterId: activeSession.id,
    };
  }
  if (row.verdict === 'no_real_change') {
    return {
      text: `No real change since ${targetName}`,
      beforeId: previousComparable.id,
      afterId: activeSession.id,
    };
  }
  if (row.verdict === 'not_enough_data') {
    return {
      text: `Not enough data to compare with ${targetName}`,
      beforeId: previousComparable.id,
      afterId: activeSession.id,
    };
  }
  return null;
}

/** Counts every screen other than the hero screen, grouped in severity order using protocol labels. */
export function buildOtherScreenCounts(
  screens: readonly ScreenAnalysis[],
  slowestScreenKey: string | null,
): OtherScreenCount[] {
  const counts = new Map<ReportStatus, number>();
  for (const screen of screens) {
    if (screen.screenKey === slowestScreenKey) continue;
    counts.set(screen.status, (counts.get(screen.status) ?? 0) + 1);
  }
  const result: OtherScreenCount[] = [];
  for (const status of OTHER_STATUS_ORDER) {
    const count = counts.get(status) ?? 0;
    if (count === 0) continue;
    const statusText = status === 'ok' ? REPORT_STATUS_LABELS.ok : REPORT_STATUS_LABELS[status].toLowerCase();
    result.push({
      status,
      count,
      label: `${count}\u00a0${statusText}`,
    });
  }
  return result;
}

/**
 * Picks startup phase steps from a single launch on the session's active startup source (`sdk` or `adb`),
 * selecting the phased launch closest to the displayed median TTID so phases and total always belong to one launch.
 */
export function selectStartupSteps(
  startups: readonly RecordedStartupRecord[],
  analysis: SessionReportAnalysis,
  launchType: 'cold' | 'warm' | 'hot' | null,
): StartupStepsSelection {
  const targetType = launchType ?? analysis.startups.primary?.launchType ?? null;
  const typeSummary = targetType ? analysis.startups.byType[targetType] : analysis.startups.primary;
  const medianTtidMs = typeSummary?.medianTtidMs ?? null;

  if (!targetType || targetType === 'unknown' || !analysis.startups.source) {
    return { steps: [], totalMs: medianTtidMs, launchIndex: null, launchCount: 0, atMs: null, caption: null };
  }

  const matching = startups
    .filter((run) => run.source === analysis.startups.source && run.launchType === targetType)
    .sort((a, b) => a.atMs - b.atMs || (a.ttidMs ?? 0) - (b.ttidMs ?? 0));

  const candidates = matching
    .map((run, idx) => ({ run, launchIndex: idx + 1 }))
    .filter((entry) => entry.run.phases.length > 0);

  if (candidates.length === 0) {
    return {
      steps: [],
      totalMs: medianTtidMs,
      launchIndex: null,
      launchCount: matching.length,
      atMs: null,
      caption: null,
    };
  }

  const phaseTotalMs = (run: RecordedStartupRecord) =>
    run.phases.reduce((sum, phase) => sum + phase.durationMs, 0);

  const chosen = [...candidates].sort((a, b) => {
    if (medianTtidMs !== null) {
      const aHasTtid = a.run.ttidMs !== null ? 0 : 1;
      const bHasTtid = b.run.ttidMs !== null ? 0 : 1;
      if (aHasTtid !== bHasTtid) return aHasTtid - bHasTtid;

      const aDist = Math.abs((a.run.ttidMs ?? phaseTotalMs(a.run)) - medianTtidMs);
      const bDist = Math.abs((b.run.ttidMs ?? phaseTotalMs(b.run)) - medianTtidMs);
      if (aDist !== bDist) return aDist - bDist;
    }

    const aTtid = a.run.ttidMs ?? Number.POSITIVE_INFINITY;
    const bTtid = b.run.ttidMs ?? Number.POSITIVE_INFINITY;
    if (aTtid !== bTtid) return aTtid - bTtid;
    return a.run.atMs - b.run.atMs;
  })[0]!;

  const steps = chosen.run.phases.map((phase) => ({
    name: APP_STARTUP_PHASE_LABELS[phase.kind],
    durationMs: phase.durationMs,
  }));

  let caption: string | null = null;
  if (matching.length > 1) {
    const atLabel = formatClock(chosen.run.atMs);
    if (medianTtidMs !== null && chosen.run.ttidMs !== null) {
      caption =
        Math.abs(chosen.run.ttidMs - medianTtidMs) < 0.5
          ? `Launch #${chosen.launchIndex} of ${matching.length} (at ${atLabel}), matching the median`
          : `Launch #${chosen.launchIndex} of ${matching.length} (at ${atLabel}), closest to median ${keepValueUnitTogether(formatMsPlain(medianTtidMs))}`;
    } else {
      caption = `Launch #${chosen.launchIndex} of ${matching.length} (at ${atLabel})`;
    }
  }

  return {
    steps,
    totalMs: chosen.run.ttidMs,
    launchIndex: chosen.launchIndex,
    launchCount: matching.length,
    atMs: chosen.run.atMs,
    caption,
  };
}

/** Describes what each finding's right-hand figure measures, without conflating app-start and screen-visit limits. */
export function formatFindingsLegend(findings: readonly ReportFinding[]): string {
  const hasScreenWait = findings.some((f) => f.kind === 'slow_screen');
  const hasStartupWait = findings.some((f) => f.kind === 'slow_startup');
  const hasLateFrameCost = findings.some((f) => f.impact.kind === 'estimated_late_frame_cost');

  let waitText: string | null = null;
  if (hasScreenWait && hasStartupWait) {
    waitText = 'Extra wait: time past 1.0 s across visits, or past the app-start limit across launches';
  } else if (hasStartupWait) {
    waitText = 'Extra wait: time past the app-start limit across launches';
  } else if (hasScreenWait || !hasLateFrameCost) {
    waitText = 'Extra wait: time past the 1.0 s OK limit across visits';
  }

  if (hasLateFrameCost) {
    return waitText
      ? `${waitText}; late-frame values are estimated costs`
      : 'Late-frame values are estimated costs';
  }
  return waitText!;
}

/** Keeps `MEASURED` and `SUSPECTED` findings in separate lists while preserving R12 rank order. */
export function groupFindingsByEvidence(findings: readonly ReportFinding[]): {
  readonly measured: readonly ReportFinding[];
  readonly suspected: readonly ReportFinding[];
  readonly hasLateFrameCost: boolean;
} {
  const measured: ReportFinding[] = [];
  const suspected: ReportFinding[] = [];
  let hasLateFrameCost = false;

  for (const finding of findings) {
    if (finding.impact.kind === 'estimated_late_frame_cost') {
      hasLateFrameCost = true;
    }
    if (finding.evidence === 'MEASURED') measured.push(finding);
    else suspected.push(finding);
  }

  return { measured, suspected, hasLateFrameCost };
}

/** Uses "timed visit(s)" whenever any visit lacks a time to ready. */
export function formatVisitCountPhrase(timedCount: number, totalCount: number): string {
  const formatted = timedCount.toLocaleString('en');
  if (timedCount < totalCount) {
    return `${formatted} ${timedCount === 1 ? 'timed visit' : 'timed visits'}`;
  }
  return `${formatted} ${timedCount === 1 ? 'visit' : 'visits'}`;
}
