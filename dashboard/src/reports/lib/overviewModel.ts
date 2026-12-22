import {
  MINUTE_MS,
  NOT_AVAILABLE_YET,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  checkSessionHeaderComparability,
  formatMsPlain,
  formatSignedDeltaPlain,
  type EvidenceLevel,
  type LateFrameMinuteBucket,
  type ReportStatus,
  type SessionComparisonAnalysis,
  type SessionReportAnalysis,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import type { BarGaugeItem } from '../ui/BarGauge.tsx';
import type { SparklineBar, SparklineTone } from '../ui/Sparkline.tsx';
import type { StatTileTone } from '../ui/StatTile.tsx';
import type { TimeRangePreset } from '../ui/TimeRangePicker.tsx';
import type { ReportsSessionListItem } from './api.ts';

const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const MAX_SPARKLINE_BARS = 16;

export interface OverviewStatTileModel {
  id: 'slowestScreen' | 'appStart' | 'slowScreens' | 'lateFrames' | 'screensOpened';
  title: string;
  value: string | null;
  unit?: string;
  tone: StatTileTone;
  subtitle?: string;
  subtitleTone?: 'muted' | 'good' | 'bad';
  sparkline: SparklineBar[];
  sparklineMax?: number;
  sparklineAriaLabel?: string;
}

export interface TimeWindow {
  startMs: number;
  endMs: number;
  isSubset: boolean;
  label: string | null;
}

export interface OverviewScatterModel {
  points: VisitTimelinePoint[];
  slowCount: number;
  aBitSlowCount: number;
  okCount: number;
  xStartMin: number;
  xEndMin: number;
  yMaxSec: number;
  useSecondsAxis: boolean;
  windowLabel: string | null;
  emptyReason: string | null;
  srSummary: string;
}

export interface OverviewBarGaugeModel {
  items: Omit<BarGaugeItem, 'onSelect' | 'href'>[];
  maxMs: number;
  emptyMessage: string;
}

export interface OverviewFindingModel {
  id: string;
  rank: 1 | 2 | 3;
  kind: 'slow_screen' | 'slow_startup' | 'late_frame_cluster';
  status: ReportStatus;
  statusLabel: string;
  title: string;
  summary: string;
  evidence: EvidenceLevel;
  confirmNote: string | null;
  metricLabel: string;
  screenKey: string | null;
  screenLabel: string | null;
  secondarySuspectedNote: string | null;
}

export interface LateFrameScreenMarker {
  visitId: number;
  screenKey: string;
  label: string;
  enterMs: number;
  atMin: number;
}

export interface OverviewLateFramesModel {
  buckets: LateFrameMinuteBucket[];
  markers: LateFrameScreenMarker[];
  annotatedLabel: string | null;
  xStartMin: number;
  xEndMin: number;
  yMax: number;
  totalLateInWindow: number;
  totalFramesInWindow: number;
  suspectedText: string;
  windowLabel: string | null;
  emptyReason: string | null;
  srSummary: string;
}

export interface ComparisonDeltaHighlight {
  label: string;
  deltaText: string;
  tone: 'good' | 'bad';
}

export interface OverviewComparisonStripModel {
  kind: 'changes' | 'no_real_change' | 'not_enough_data' | 'not_available';
  beforeId: string;
  afterId: string;
  beforeLabel: string;
  highlights: ComparisonDeltaHighlight[];
  fallbackText: string | null;
}

/** Splits an R2 formatted value (`"1.62 s"`, `"~1.29 s"`, `"540 ms"`, `"8.3%"`) into numeric value and unit without rounding. */
export function splitFormattedMetric(label: string): { value: string; unit?: string } | null {
  const trimmed = label.trim();
  if (!trimmed || trimmed === NOT_AVAILABLE_YET) return null;
  const match = /^(~?[-\u2212]?\d+(?:\.\d+)?)\s*(ms|s|%)?$/.exec(trimmed);
  if (!match?.[1]) return { value: trimmed };
  return match[2] ? { value: match[1], unit: match[2] } : { value: match[1] };
}

function statusToTileTone(status: ReportStatus): StatTileTone {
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

/** Caps a sparkline array to `maxBars` entries while preserving shape and newest points. */
export function capSparklineBars(
  bars: readonly SparklineBar[],
  maxBars = MAX_SPARKLINE_BARS,
): SparklineBar[] {
  if (bars.length <= maxBars) return [...bars];
  const step = bars.length / maxBars;
  const sampled: SparklineBar[] = [];
  for (let i = 0; i < maxBars; i++) {
    const index = Math.min(bars.length - 1, Math.floor(i * step));
    sampled.push(bars[index]!);
  }
  return sampled;
}

/** Finds the most recent completed session strictly earlier than `active` that passes R2 comparability. */
export function findPreviousComparableSession(
  active: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  const earlier = sessions
    .filter(
      (item) =>
        item.id !== active.id &&
        item.status === 'complete' &&
        (item.startedAt < active.startedAt || (item.startedAt === active.startedAt && item.id < active.id)),
    )
    .sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));

  for (const candidate of earlier) {
    if (checkSessionHeaderComparability(candidate.header, active.header).comparable) {
      return candidate;
    }
  }
  return null;
}

/** Resolves the session-relative time window (`ms`) for `TimeRangePicker` presets. */
export function computeTimeWindowMs(durationMs: number, preset: TimeRangePreset): TimeWindow {
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (preset === 'whole' || safeDuration <= FIVE_MINUTES_MS) {
    return { startMs: 0, endMs: safeDuration, isSubset: false, label: null };
  }
  if (preset === 'first_5m') {
    return { startMs: 0, endMs: FIVE_MINUTES_MS, isSubset: true, label: 'First 5 min' };
  }
  return {
    startMs: Math.max(0, safeDuration - FIVE_MINUTES_MS),
    endMs: safeDuration,
    isSubset: true,
    label: 'Last 5 min',
  };
}

function formatPreviousSessionLabel(session: ReportsSessionListItem | null): string {
  if (!session) return 'previous session';
  const version = session.header.app.versionName?.trim();
  if (version) return `build ${version} (${session.title})`;
  return session.title;
}

function formatShortPreviousTarget(session: ReportsSessionListItem | null): string {
  if (!session) return 'previous session';
  const version = session.header.app.versionName?.trim();
  return version ? `build ${version}` : session.title;
}

/** Formats session-relative offset cleanly (`12.4 s` below 1 min, otherwise `3.5 min`). */
export function formatSessionOffsetLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return NOT_AVAILABLE_YET;
  if (ms < MINUTE_MS) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / MINUTE_MS).toFixed(1)} min`;
}

/** Builds the 5 Overview stat tiles strictly from R2 `SessionReportAnalysis` and optional comparison output. */
export function buildOverviewStatTiles(
  analysis: SessionReportAnalysis,
  comparison: SessionComparisonAnalysis | null,
  previousSession: ReportsSessionListItem | null,
): OverviewStatTileModel[] {
  const { slowestScreen, startup, lateFrames, typicalTimeToReady, stability } = analysis.tiles;

  // 1. Slowest screen
  const slowestScreenAnalysis =
    slowestScreen.screenKey !== null
      ? (analysis.screens.find((s) => s.screenKey === slowestScreen.screenKey) ?? null)
      : null;
  const slowestSplit = splitFormattedMetric(slowestScreen.valueLabel);
  const slowestVisitPoints =
    slowestScreen.screenKey !== null
      ? analysis.visitTimeline.filter(
          (v) => v.screenKey === slowestScreen.screenKey && v.timeToReadyMs !== null,
        )
      : [];
  const slowestSpark = capSparklineBars(
    slowestVisitPoints.map((v) => ({
      value: v.timeToReadyMs!,
      tone: statusToSparkTone(v.status),
      label: `${v.label}: ${formatMsPlain(v.timeToReadyMs)} at ${formatSessionOffsetLabel(v.enterMs)}`,
    })),
  );
  const slowestSparkMax = Math.max(
    TIME_TO_READY_SLOW_THRESHOLD_MS,
    slowestScreenAnalysis?.slowestTimeToReadyMs ?? 0,
  );
  let slowestSubtitle = 'No measured screen visits yet';
  if (slowestScreenAnalysis && slowestScreenAnalysis.readyVisitCount > 0) {
    const countWord = slowestScreenAnalysis.readyVisitCount === 1 ? 'visit' : 'visits';
    slowestSubtitle = `median of ${slowestScreenAnalysis.readyVisitCount} ${countWord}`;
    if (slowestScreenAnalysis.readyVisitCount > 1 && slowestScreenAnalysis.slowestTimeToReadyMs !== null) {
      slowestSubtitle += ` · slowest ${formatMsPlain(slowestScreenAnalysis.slowestTimeToReadyMs)}`;
    }
  }

  const slowestTile: OverviewStatTileModel = {
    id: 'slowestScreen',
    title: slowestScreen.screenKey !== null ? `Slowest screen · ${slowestScreen.label}` : 'Slowest screen',
    value: slowestSplit?.value ?? null,
    ...(slowestSplit?.unit ? { unit: slowestSplit.unit } : {}),
    tone: statusToTileTone(slowestScreen.status),
    subtitle: slowestSubtitle,
    sparkline: slowestSpark,
    sparklineMax: slowestSparkMax,
    sparklineAriaLabel:
      slowestSpark.length > 0 ? `Time to ready across visits to ${slowestScreen.label}` : undefined,
  };

  // 2. App start
  const startupSplit = splitFormattedMetric(startup.valueLabel);
  const primaryStartup = analysis.startups.primary;
  let startupSpark: SparklineBar[] = [];
  let startupSubtitle = 'No app startup recorded';
  let startupSubtitleTone: 'muted' | 'good' | 'bad' = 'muted';

  const comparableStartupDelta =
    comparison?.comparability.comparable && startup.launchType !== null
      ? comparison.startupDeltas[startup.launchType]
      : null;
  // Before/after bars only when both medians come from the same source (never ADB next to SDK timings).
  const sameStartupSource =
    comparison !== null &&
    startup.launchType !== null &&
    comparison.before.startups.byType[startup.launchType].metricSource ===
      comparison.after.startups.byType[startup.launchType].metricSource;

  if (
    comparableStartupDelta &&
    comparableStartupDelta.before !== null &&
    comparableStartupDelta.after !== null &&
    sameStartupSource &&
    startup.launchType !== null &&
    comparison
  ) {
    const beforeType = comparison.before.startups.byType[startup.launchType];
    const afterType = comparison.after.startups.byType[startup.launchType];
    startupSpark = [
      {
        value: comparableStartupDelta.before,
        tone: statusToSparkTone(beforeType.status),
        label: `Before: ${formatMsPlain(comparableStartupDelta.before)}`,
      },
      {
        value: comparableStartupDelta.after,
        tone: statusToSparkTone(afterType.status),
        label: `After: ${formatMsPlain(comparableStartupDelta.after)}`,
      },
    ];
  } else if (startup.launchType !== null) {
    startupSpark = capSparklineBars(
      analysis.startups.runs
        .filter(
          (run) =>
            run.launchType === startup.launchType &&
            run.source === primaryStartup?.metricSource &&
            run.ttidMs !== null,
        )
        .map((run) => ({
          value: run.ttidMs!,
          tone: statusToSparkTone(run.status),
          label: `${run.launchTypeLabel} start: ${formatMsPlain(run.ttidMs)}`,
        })),
    );
  }

  if (
    comparableStartupDelta &&
    comparableStartupDelta.delta !== null &&
    comparableStartupDelta.direction !== 'unavailable'
  ) {
    const target = formatShortPreviousTarget(previousSession);
    if (comparableStartupDelta.direction === 'improved') {
      startupSubtitle = `${formatSignedDeltaPlain(comparableStartupDelta.delta)} vs ${target}`;
      startupSubtitleTone = 'good';
    } else if (comparableStartupDelta.direction === 'regressed') {
      startupSubtitle = `${formatSignedDeltaPlain(comparableStartupDelta.delta)} vs ${target}`;
      startupSubtitleTone = 'bad';
    } else {
      startupSubtitle = `No real change vs ${target}`;
    }
  } else if (primaryStartup && primaryStartup.measuredTtidCount > 0) {
    const launchWord = primaryStartup.measuredTtidCount === 1 ? 'launch' : 'launches';
    startupSubtitle = `${primaryStartup.measuredTtidCount} ${primaryStartup.launchType} ${launchWord}`;
    if (primaryStartup.vitalsLimitMs !== null) {
      startupSubtitle += ` · limit ${formatMsPlain(primaryStartup.vitalsLimitMs)}`;
    }
  } else if (analysis.startups.unknownCount > 0) {
    startupSubtitle = 'Launch type not available yet';
  }

  const startupTile: OverviewStatTileModel = {
    id: 'appStart',
    title: startup.launchType !== null ? `App start (${startup.launchType} start)` : 'App start',
    value: startupSplit?.value ?? null,
    ...(startupSplit?.unit ? { unit: startupSplit.unit } : {}),
    tone: statusToTileTone(startup.status),
    subtitle: startupSubtitle,
    subtitleTone: startupSubtitleTone,
    sparkline: startupSpark,
    sparklineMax:
      primaryStartup?.vitalsLimitMs !== null && primaryStartup?.vitalsLimitMs !== undefined
        ? Math.max(primaryStartup.vitalsLimitMs, startup.ttidMs ?? 0)
        : undefined,
    sparklineAriaLabel: startupSpark.length > 0 ? 'Startup time to initial display history' : undefined,
  };

  // 3. Slow screens count
  const measuredScreens = analysis.screens.filter((s) => s.status !== 'unavailable');
  const slowCount = analysis.screens.filter((s) => s.status === 'slow').length;
  const sometimesSlowCount = analysis.screens.filter((s) => s.status === 'sometimes_slow').length;
  const aBitSlowCount = analysis.screens.filter((s) => s.status === 'a_bit_slow').length;
  const unmeasuredCount = analysis.screens.length - measuredScreens.length;

  let slowScreensValue: string | null = null;
  let slowScreensUnit: string | undefined;
  let slowScreensTone: StatTileTone = 'default';
  let slowScreensSubtitle = 'No screens recorded yet';
  let slowScreensSpark: SparklineBar[] = [];

  if (measuredScreens.length > 0) {
    slowScreensValue = String(slowCount);
    slowScreensUnit = `of ${measuredScreens.length}`;
    slowScreensTone = statusToTileTone(sometimesSlowCount > 0 ? 'sometimes_slow' : slowestScreen.status);
    slowScreensSpark = capSparklineBars(
      measuredScreens.map((screen) => ({
        value: screen.medianTimeToReadyMs!,
        tone: statusToSparkTone(screen.status),
        label: `${screen.label}: ${formatMsPlain(screen.medianTimeToReadyMs)}`,
      })),
    );
    if (sometimesSlowCount > 0) {
      slowScreensSubtitle = `${sometimesSlowCount} sometimes slow`;
      if (aBitSlowCount > 0) {
        slowScreensSubtitle += ` · ${aBitSlowCount} more a bit slow`;
      }
    } else if (aBitSlowCount > 0) {
      slowScreensSubtitle =
        slowCount > 0 ? `${aBitSlowCount} more a bit slow` : `${aBitSlowCount} a bit slow`;
    } else if (slowCount === 0) {
      slowScreensSubtitle = 'All measured screens OK';
    } else {
      slowScreensSubtitle = `${measuredScreens.length - slowCount} within OK threshold`;
    }
    if (unmeasuredCount > 0) {
      slowScreensSubtitle += ` · ${unmeasuredCount} unmeasured`;
    }
  } else if (analysis.screens.length > 0) {
    slowScreensSubtitle = `${analysis.screens.length} ${analysis.screens.length === 1 ? 'screen' : 'screens'} without ready timing`;
  }

  const slowScreensTile: OverviewStatTileModel = {
    id: 'slowScreens',
    title: 'Slow screens',
    value: slowScreensValue,
    ...(slowScreensUnit ? { unit: slowScreensUnit } : {}),
    tone: slowScreensTone,
    subtitle: slowScreensSubtitle,
    sparkline: slowScreensSpark,
    sparklineMax: Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, slowestScreenAnalysis?.medianTimeToReadyMs ?? 0),
    sparklineAriaLabel:
      slowScreensSpark.length > 0 ? 'Median time to ready across measured screens' : undefined,
  };

  // 4. Late frames %
  const lateSplit = splitFormattedMetric(lateFrames.valueLabel);
  const lateSpark = capSparklineBars(
    analysis.lateFramesByMinute.map((bucket) => ({
      value: bucket.lateFrames,
      tone: 'series' as const,
      label: `Minute ${bucket.minuteIndex}–${bucket.minuteIndex + 1}: ${bucket.lateFrames} ${bucket.lateFrames === 1 ? 'late frame' : 'late frames'}`,
    })),
  );
  let lateSubtitle = 'No frame metrics recorded';
  if (lateFrames.totalFrames > 0) {
    lateSubtitle = `${lateFrames.lateFrames} of ${lateFrames.totalFrames} frames`;
    if (lateFrames.frozenFrames > 0) {
      lateSubtitle += ` · ${lateFrames.frozenFrames} frozen`;
    }
  }
  const lateFramesTile: OverviewStatTileModel = {
    id: 'lateFrames',
    title: 'Late frames',
    value: lateSplit?.value ?? null,
    ...(lateSplit?.unit ? { unit: lateSplit.unit } : {}),
    tone: statusToTileTone(lateFrames.status),
    subtitle: lateSubtitle,
    sparkline: lateSpark,
    sparklineAriaLabel: lateSpark.length > 0 ? 'Late frames per minute' : undefined,
  };

  // 5. Screens opened
  const totalOpens = typicalTimeToReady.totalVisitCount;
  const hasOpens = totalOpens > 0 || analysis.screens.length > 0;
  let opensSpark: SparklineBar[] = [];
  if (analysis.lateFramesByMinute.some((m) => m.screenOpens.length > 0)) {
    opensSpark = capSparklineBars(
      analysis.lateFramesByMinute.map((m) => {
        const count = m.screenOpens.reduce((sum, item) => sum + item.openCount, 0);
        return {
          value: count,
          tone: 'series' as const,
          label: `Minute ${m.minuteIndex}–${m.minuteIndex + 1}: ${count} ${count === 1 ? 'open' : 'opens'}`,
        };
      }),
    );
  } else if (analysis.screens.length > 0) {
    opensSpark = capSparklineBars(
      analysis.screens.map((s) => ({
        value: s.visitCount,
        tone: 'series' as const,
        label: `${s.label}: ${s.visitCount} ${s.visitCount === 1 ? 'visit' : 'visits'}`,
      })),
    );
  }

  let opensSubtitle = 'No screen visits recorded yet';
  if (hasOpens) {
    const screenWord = analysis.screens.length === 1 ? 'screen' : 'screens';
    opensSubtitle = `${analysis.screens.length} ${screenWord} · ${analysis.metadata.durationLabel}`;
    if (stability.crashesCount > 0 || stability.anrsCount > 0) {
      opensSubtitle += ` · ${stability.valueLabel}`;
    }
  }

  const screensOpenedTile: OverviewStatTileModel = {
    id: 'screensOpened',
    title: 'Screens opened',
    value: hasOpens ? String(totalOpens) : null,
    ...(hasOpens ? { unit: totalOpens === 1 ? 'time' : 'times' } : {}),
    tone: 'default',
    subtitle: opensSubtitle,
    sparkline: opensSpark,
    sparklineAriaLabel: opensSpark.length > 0 ? 'Screen open counts' : undefined,
  };

  return [slowestTile, startupTile, slowScreensTile, lateFramesTile, screensOpenedTile];
}

/** Builds the visits-over-time scatter chart model from R2 `visitTimeline` points. */
export function buildScatterModel(
  analysis: SessionReportAnalysis,
  preset: TimeRangePreset,
): OverviewScatterModel {
  const window = computeTimeWindowMs(analysis.metadata.durationMs, preset);
  const allReadyPoints = analysis.visitTimeline.filter((v) => v.timeToReadyMs !== null);
  const windowedPoints = allReadyPoints
    .filter((v) => !window.isSubset || (v.enterMs >= window.startMs && v.enterMs <= window.endMs))
    .sort((a, b) => a.enterMs - b.enterMs || a.visitId - b.visitId);

  let slowCount = 0;
  let aBitSlowCount = 0;
  let okCount = 0;
  let maxEnterMs = window.endMs;
  let maxReadyMs = 0;

  for (const point of windowedPoints) {
    if (point.status === 'slow') slowCount += 1;
    else if (point.status === 'a_bit_slow') aBitSlowCount += 1;
    else if (point.status === 'ok') okCount += 1;
    if (point.enterMs > maxEnterMs) maxEnterMs = point.enterMs;
    if (point.timeToReadyMs !== null && point.timeToReadyMs > maxReadyMs) maxReadyMs = point.timeToReadyMs;
  }

  const xStartMin = window.isSubset ? window.startMs / MINUTE_MS : 0;
  const rawEndMin = window.isSubset
    ? Math.max(window.endMs / MINUTE_MS, maxEnterMs / MINUTE_MS, xStartMin + 1)
    : Math.max(analysis.metadata.durationMs / MINUTE_MS, maxEnterMs / MINUTE_MS);
  const useSecondsAxis = !window.isSubset && rawEndMin > 0 && rawEndMin < 1;
  const xEndMin = window.isSubset ? rawEndMin : rawEndMin >= 1 ? rawEndMin : Math.max(rawEndMin, 1 / 60);

  const maxSec = maxReadyMs / 1_000;
  const yMaxSec = Math.max(2.0, Math.ceil(Math.max(maxSec * 1.15, 2.0) * 2) / 2);

  let emptyReason: string | null = null;
  if (analysis.visitTimeline.length === 0) {
    emptyReason = `${NOT_AVAILABLE_YET} — no screen visits were recorded in this session.`;
  } else if (allReadyPoints.length === 0) {
    emptyReason = `${NOT_AVAILABLE_YET} — screen visits were recorded without time-to-ready measurements.`;
  } else if (windowedPoints.length === 0) {
    emptyReason = 'Not enough data in this time range.';
  }

  const visitWord = windowedPoints.length === 1 ? 'visit' : 'visits';
  const srSummary =
    windowedPoints.length === 0
      ? (emptyReason ?? NOT_AVAILABLE_YET)
      : `${windowedPoints.length} screen ${visitWord}${window.label ? ` (${window.label})` : ''}: ${slowCount} Slow, ${aBitSlowCount} A bit slow, ${okCount} OK.`;

  return {
    points: windowedPoints,
    slowCount,
    aBitSlowCount,
    okCount,
    xStartMin,
    xEndMin,
    yMaxSec,
    useSecondsAxis,
    windowLabel: window.label,
    emptyReason,
    srSummary,
  };
}

/** Builds the slowest-first bar gauge model from R2 `screens` analysis. */
export function buildBarGaugeModel(analysis: SessionReportAnalysis): OverviewBarGaugeModel {
  const measured = analysis.screens.filter((s) => s.medianTimeToReadyMs !== null);
  if (measured.length === 0) {
    return {
      items: [],
      maxMs: TIME_TO_READY_SLOW_THRESHOLD_MS,
      emptyMessage:
        analysis.screens.length === 0
          ? `${NOT_AVAILABLE_YET} — no screen visits were recorded.`
          : `${NOT_AVAILABLE_YET} — screens were opened without time-to-ready measurements.`,
    };
  }

  const items: Omit<BarGaugeItem, 'onSelect' | 'href'>[] = analysis.screens.map((screen) => ({
    id: screen.screenKey,
    label: screen.label,
    value: screen.medianTimeToReadyMs ?? 0,
    valueText: formatMsPlain(screen.medianTimeToReadyMs),
    status: screen.status,
  }));

  const maxMs = Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, ...measured.map((s) => s.medianTimeToReadyMs ?? 0));

  return {
    items,
    maxMs,
    emptyMessage: NOT_AVAILABLE_YET,
  };
}

/** Builds up to 3 Overview findings from R2 `findings`, preserving exact R2 evidence and metric figures. */
export function buildFindingsModel(analysis: SessionReportAnalysis): OverviewFindingModel[] {
  const screenByKey = new Map(analysis.screens.map((s) => [s.screenKey, s]));
  const clusterByKey = new Map(analysis.lateFrameClusters.map((c) => [c.screenKey, c]));

  return analysis.findings.map((finding) => {
    const matchedScreen = finding.screenKey ? (screenByKey.get(finding.screenKey) ?? null) : null;
    let metricLabel: string = NOT_AVAILABLE_YET;
    if (finding.kind === 'slow_screen' && matchedScreen) {
      metricLabel = formatMsPlain(matchedScreen.medianTimeToReadyMs);
    } else if (finding.kind === 'slow_startup' && finding.launchType) {
      metricLabel = formatMsPlain(analysis.startups.byType[finding.launchType].medianTtidMs);
    } else if (finding.kind === 'late_frame_cluster' && finding.screenKey) {
      const cluster = clusterByKey.get(finding.screenKey);
      if (cluster) {
        metricLabel = `${cluster.openLateFrames} late frames`;
      }
    }

    let secondarySuspectedNote: string | null = null;
    if (finding.kind === 'slow_screen' && finding.evidence === 'MEASURED' && matchedScreen) {
      const suspectedClaim = matchedScreen.claims.find(
        (c) =>
          c.evidence === 'SUSPECTED' &&
          (c.id.startsWith('late_frame_cluster:') || c.id === 'main_thread_stalls'),
      );
      if (suspectedClaim) {
        secondarySuspectedNote = suspectedClaim.summary;
      }
    }

    const screenLabel =
      matchedScreen?.label ??
      (finding.screenKey ? (clusterByKey.get(finding.screenKey)?.label ?? null) : null);

    return {
      id: finding.id,
      rank: finding.rank,
      kind: finding.kind,
      status: finding.status,
      statusLabel: finding.statusLabel,
      title: finding.title,
      summary: finding.summary,
      evidence: finding.evidence,
      confirmNote: finding.confirmNote,
      metricLabel,
      screenKey: finding.screenKey,
      screenLabel,
      secondarySuspectedNote,
    };
  });
}

/** Builds the `SUSPECTED` late-frames-per-minute chart model with screen-open markers from R2 analysis. */
export function buildLateFramesModel(
  analysis: SessionReportAnalysis,
  preset: TimeRangePreset,
): OverviewLateFramesModel {
  const window = computeTimeWindowMs(analysis.metadata.durationMs, preset);
  const windowedBuckets = analysis.lateFramesByMinute.filter((bucket) =>
    window.isSubset ? bucket.startMs + MINUTE_MS > window.startMs && bucket.startMs < window.endMs : true,
  );

  const topCluster = analysis.lateFrameClusters[0] ?? null;
  const annotatedScreenKey = topCluster?.screenKey ?? analysis.tiles.slowestScreen.screenKey ?? null;
  const annotatedScreenLabel =
    topCluster?.label ?? (annotatedScreenKey ? analysis.tiles.slowestScreen.label : null);

  const matchingVisits = analysis.visitTimeline.filter((visit) => {
    if (window.isSubset && (visit.enterMs < window.startMs || visit.enterMs > window.endMs)) {
      return false;
    }
    return annotatedScreenKey === null || visit.screenKey === annotatedScreenKey;
  });

  const markers: LateFrameScreenMarker[] = matchingVisits.map((visit) => ({
    visitId: visit.visitId,
    screenKey: visit.screenKey,
    label: visit.label,
    enterMs: visit.enterMs,
    atMin: visit.enterMs / MINUTE_MS,
  }));

  const annotatedLabel =
    markers.length > 0
      ? annotatedScreenLabel !== null
        ? `${annotatedScreenLabel} opened`
        : 'Screen opened'
      : null;

  let totalLateInWindow = 0;
  let totalFramesInWindow = 0;
  let maxLate = 0;
  for (const bucket of windowedBuckets) {
    totalLateInWindow += bucket.lateFrames;
    totalFramesInWindow += bucket.totalFrames;
    if (bucket.lateFrames > maxLate) maxLate = bucket.lateFrames;
  }

  const maxBucketEnd =
    windowedBuckets.length > 0 ? Math.max(...windowedBuckets.map((b) => b.minuteIndex + 1)) : 1;
  const xStartMin = window.isSubset ? Math.floor(window.startMs / MINUTE_MS) : 0;
  const xEndMin = window.isSubset
    ? Math.max(Math.ceil(window.endMs / MINUTE_MS), xStartMin + 1)
    : Math.max(Math.ceil(analysis.metadata.durationMs / MINUTE_MS), maxBucketEnd, 1);
  const yMax = Math.max(5, Math.ceil(maxLate * 1.2));

  let emptyReason: string | null = null;
  if (analysis.lateFramesByMinute.length === 0) {
    emptyReason = `${NOT_AVAILABLE_YET} — no 10-second frame buckets were recorded in this session.`;
  } else if (windowedBuckets.length === 0) {
    emptyReason = 'Not enough data in this time range.';
  }

  const suspectedText = topCluster
    ? `${topCluster.openLateFrames} late frames occurred across ${topCluster.openMinuteCount} ${topCluster.openMinuteCount === 1 ? 'minute' : 'minutes'} when ${topCluster.label} opened (${topCluster.openRatePerMin.toFixed(1)}/min vs ${topCluster.baselineRatePerMin.toFixed(1)}/min otherwise). ${topCluster.confirmNote}`
    : 'Minute-level frame counts alongside screen opens show time correlation only, not causal proof; open Show details in Screens or record a Perfetto trace to confirm.';

  const srSummary =
    windowedBuckets.length === 0
      ? (emptyReason ?? NOT_AVAILABLE_YET)
      : `Late frames per minute${window.label ? ` (${window.label})` : ''}: ${totalLateInWindow} late out of ${totalFramesInWindow} frames across ${windowedBuckets.length} minute${windowedBuckets.length === 1 ? '' : 's'}.`;

  return {
    buckets: windowedBuckets,
    markers,
    annotatedLabel,
    xStartMin,
    xEndMin,
    yMax,
    totalLateInWindow,
    totalFramesInWindow,
    suspectedText,
    windowLabel: window.label,
    emptyReason,
    srSummary,
  };
}

/** Builds the bottom comparison strip strictly from R2 `compareRecordedSessions` output. */
export function buildComparisonStripModel(
  beforeSession: ReportsSessionListItem | null,
  afterSessionId: string,
  comparison: SessionComparisonAnalysis | null,
): OverviewComparisonStripModel | null {
  if (!beforeSession || !comparison || !comparison.comparability.comparable) {
    return null;
  }

  const beforeLabel = formatPreviousSessionLabel(beforeSession);
  const { outcome, headline } = comparison.verdict;

  if (outcome === 'not_enough_data') {
    return {
      kind: 'not_enough_data',
      beforeId: beforeSession.id,
      afterId: afterSessionId,
      beforeLabel,
      highlights: [],
      fallbackText: headline,
    };
  }

  if (outcome === 'not_available') {
    return {
      kind: 'not_available',
      beforeId: beforeSession.id,
      afterId: afterSessionId,
      beforeLabel,
      highlights: [],
      fallbackText: headline,
    };
  }

  const highlights: ComparisonDeltaHighlight[] = [];
  const screenChanges = comparison.screens
    .filter((row) => (row.verdict === 'faster' || row.verdict === 'slower') && row.deltaMedianMs !== null)
    .sort((a, b) => Math.abs(b.deltaMedianMs!) - Math.abs(a.deltaMedianMs!));

  for (const row of screenChanges.slice(0, 2)) {
    highlights.push({
      label: row.label,
      deltaText: formatSignedDeltaPlain(row.deltaMedianMs),
      tone: row.verdict === 'faster' ? 'good' : 'bad',
    });
  }

  const primaryType = comparison.after.startups.primary?.launchType;
  const primaryStartupType = primaryType && primaryType !== 'unknown' ? primaryType : null;
  if (primaryStartupType) {
    const startupDelta = comparison.startupDeltas[primaryStartupType];
    if (
      startupDelta.delta !== null &&
      (startupDelta.direction === 'improved' || startupDelta.direction === 'regressed')
    ) {
      const startupHighlight: ComparisonDeltaHighlight = {
        label: `App start (${primaryStartupType})`,
        deltaText: formatSignedDeltaPlain(startupDelta.delta),
        tone: startupDelta.direction === 'improved' ? 'good' : 'bad',
      };
      if (highlights.length < 2) {
        highlights.push(startupHighlight);
      } else {
        highlights[1] = startupHighlight;
      }
    }
  }

  if (highlights.length === 0) {
    return {
      kind: 'no_real_change',
      beforeId: beforeSession.id,
      afterId: afterSessionId,
      beforeLabel,
      highlights: [],
      fallbackText: headline,
    };
  }

  return {
    kind: 'changes',
    beforeId: beforeSession.id,
    afterId: afterSessionId,
    beforeLabel,
    highlights,
    fallbackText: null,
  };
}
