/**
 * Pure app startup analysis against Android vitals thresholds (ADR 0006 §5).
 *
 * Strictly treats `'unknown'` launch types and missing `ttidMs` as `"Not available yet"`,
 * never guessing a launch classification or falling back to `ttfdMs`. Counts each app launch once
 * (`resolveStartupLaunches`), so sessions recorded with an ADB and an SDK row per launch analyze the same as
 * sessions recorded with one, and takes each launch type's timings from a single source (never mixing the
 * ADB and SDK clocks in one median).
 */
import { APP_STARTUP_PHASE_LABELS } from '../../insights/startup.ts';
import type { AppStartupPhaseKind } from '../../wire.ts';
import {
  RECORDED_STARTUP_TYPES,
  type RecordedStartupRecord,
  type RecordedStartupSource,
  type RecordedStartupType,
} from '../types.ts';
import { NOT_AVAILABLE_YET, STARTUP_VITALS_LIMITS_MS, type ReportStatus } from './constants.ts';
import { resolveStartupLaunches } from './startupLaunches.ts';
import {
  classifyStartupStatus,
  computeMedian,
  computeTimingDistribution,
  statusLabelOf,
  worstReportStatus,
} from './stats.ts';

export const STARTUP_TYPE_LABELS: Readonly<Record<RecordedStartupType, string>> = Object.freeze({
  cold: 'Cold',
  warm: 'Warm',
  hot: 'Hot',
  unknown: NOT_AVAILABLE_YET,
});

export interface StartupPhaseHighlight {
  kind: AppStartupPhaseKind;
  label: string;
  durationMs: number;
}

export interface AnalyzedStartupRun {
  atMs: number;
  launchType: RecordedStartupType;
  launchTypeLabel: string;
  source: RecordedStartupSource;
  ttidMs: number | null;
  ttfdMs: number | null;
  vitalsLimitMs: number | null;
  excessMs: number | null;
  status: ReportStatus;
  statusLabel: string;
  biggestPhase: StartupPhaseHighlight | null;
}

export interface StartupTypeAnalysis {
  launchType: RecordedStartupType;
  label: string;
  /** App launches of this type (each counted once, whichever source measured it). */
  count: number;
  /**
   * Source the timings below come from: the SDK when any launch of this type has an SDK TTID, else ADB.
   * Launches measured only by the other source count in `count` but stay out of the timings.
   */
  metricSource: RecordedStartupSource | null;
  /** Launches of `metricSource` with a TTID (the sample size of the median and p90). */
  measuredTtidCount: number;
  slowCount: number;
  medianTtidMs: number | null;
  p90TtidMs: number | null;
  fastestTtidMs: number | null;
  slowestTtidMs: number | null;
  medianTtfdMs: number | null;
  vitalsLimitMs: number | null;
  status: ReportStatus;
  statusLabel: string;
  timeLostMs: number;
}

export interface StartupAnalysis {
  runs: AnalyzedStartupRun[];
  byType: Record<RecordedStartupType, StartupTypeAnalysis>;
  primary: StartupTypeAnalysis | null;
  worstStatus: ReportStatus;
  worstStatusLabel: string;
  totalCount: number;
  unknownCount: number;
}

function findBiggestPhase(run: RecordedStartupRecord): StartupPhaseHighlight | null {
  let best: StartupPhaseHighlight | null = null;
  for (const phase of run.phases) {
    if (!Number.isFinite(phase.durationMs)) continue;
    if (best === null || phase.durationMs > best.durationMs) {
      best = {
        kind: phase.kind,
        label: APP_STARTUP_PHASE_LABELS[phase.kind],
        durationMs: phase.durationMs,
      };
    }
  }
  return best;
}

function pickMetricSource(runs: readonly AnalyzedStartupRun[]): RecordedStartupSource | null {
  if (runs.some((run) => run.source === 'sdk' && run.ttidMs !== null)) return 'sdk';
  if (runs.some((run) => run.source === 'adb' && run.ttidMs !== null)) return 'adb';
  if (runs.some((run) => run.source === 'sdk')) return 'sdk';
  return runs[0]?.source ?? null;
}

function summarizeStartupType(
  launchType: RecordedStartupType,
  runs: readonly AnalyzedStartupRun[],
): StartupTypeAnalysis {
  const matching = runs.filter((run) => run.launchType === launchType);
  const metricSource = pickMetricSource(matching);
  const measured = matching.filter((run) => run.source === metricSource);
  const ttids = measured.map((run) => run.ttidMs).filter((v): v is number => v !== null);
  const ttfds = measured.map((run) => run.ttfdMs).filter((v): v is number => v !== null);
  const dist = computeTimingDistribution(ttids);
  const vitalsLimitMs = launchType === 'unknown' ? null : STARTUP_VITALS_LIMITS_MS[launchType];

  let slowCount = 0;
  let timeLostMs = 0;
  for (const run of measured) {
    if (run.status === 'slow') {
      slowCount += 1;
      if (run.excessMs !== null) timeLostMs += run.excessMs;
    }
  }

  const status = classifyStartupStatus(launchType, dist.medianMs);
  return {
    launchType,
    label: STARTUP_TYPE_LABELS[launchType],
    count: matching.length,
    metricSource,
    measuredTtidCount: dist.count,
    slowCount,
    medianTtidMs: dist.medianMs,
    p90TtidMs: dist.p90Ms,
    fastestTtidMs: dist.fastestMs,
    slowestTtidMs: dist.slowestMs,
    medianTtfdMs: computeMedian(ttfds),
    vitalsLimitMs,
    status,
    statusLabel: statusLabelOf(status),
    timeLostMs,
  };
}

/** Analyzes recorded startup launches against Android vitals thresholds without guessing unknown types. */
export function analyzeStartups(startups: readonly RecordedStartupRecord[]): StartupAnalysis {
  const launches = resolveStartupLaunches(startups);
  const runs: AnalyzedStartupRun[] = launches.map((run) => {
    const vitalsLimitMs = run.launchType === 'unknown' ? null : STARTUP_VITALS_LIMITS_MS[run.launchType];
    const status = classifyStartupStatus(run.launchType, run.ttidMs);
    const excessMs =
      vitalsLimitMs !== null && run.ttidMs !== null && Number.isFinite(run.ttidMs)
        ? Math.max(0, run.ttidMs - vitalsLimitMs)
        : null;
    return {
      atMs: run.atMs,
      launchType: run.launchType,
      launchTypeLabel: STARTUP_TYPE_LABELS[run.launchType],
      source: run.source,
      ttidMs: run.ttidMs,
      ttfdMs: run.ttfdMs,
      vitalsLimitMs,
      excessMs,
      status,
      statusLabel: statusLabelOf(status),
      biggestPhase: findBiggestPhase(run),
    };
  });

  const byType = {
    cold: summarizeStartupType('cold', runs),
    warm: summarizeStartupType('warm', runs),
    hot: summarizeStartupType('hot', runs),
    unknown: summarizeStartupType('unknown', runs),
  } satisfies Record<RecordedStartupType, StartupTypeAnalysis>;

  const primaryOrder: readonly ('cold' | 'warm' | 'hot')[] = ['cold', 'warm', 'hot'];
  let primary: StartupTypeAnalysis | null = null;
  for (const kind of primaryOrder) {
    if (byType[kind].count > 0) {
      primary = byType[kind];
      break;
    }
  }

  const knownStatuses = RECORDED_STARTUP_TYPES.filter((t) => t !== 'unknown').flatMap((t) =>
    runs.filter((r) => r.launchType === t && r.source === byType[t].metricSource).map((r) => r.status),
  );
  const worstStatus = worstReportStatus(knownStatuses);

  return {
    runs,
    byType,
    primary,
    worstStatus,
    worstStatusLabel: statusLabelOf(worstStatus),
    totalCount: runs.length,
    unknownCount: byType.unknown.count,
  };
}
