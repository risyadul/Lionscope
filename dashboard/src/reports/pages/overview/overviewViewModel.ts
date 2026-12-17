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

/** Picks startup phase steps from the session's active startup source (`sdk` or `adb`, never mixed). */
export function selectStartupSteps(
  startups: readonly RecordedStartupRecord[],
  analysis: SessionReportAnalysis,
  launchType: 'cold' | 'warm' | 'hot' | null,
): StartupPhaseStep[] {
  const targetType = launchType ?? analysis.startups.primary?.launchType ?? null;
  if (!targetType || targetType === 'unknown' || !analysis.startups.source) return [];

  const matching = startups.filter(
    (run) =>
      run.source === analysis.startups.source && run.launchType === targetType && run.phases.length > 0,
  );
  if (matching.length === 0) return [];

  const chosen = [...matching].sort((a, b) => (b.ttidMs ?? -1) - (a.ttidMs ?? -1) || b.atMs - a.atMs)[0]!;

  return chosen.phases.map((phase) => ({
    name: APP_STARTUP_PHASE_LABELS[phase.kind],
    durationMs: phase.durationMs,
  }));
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
