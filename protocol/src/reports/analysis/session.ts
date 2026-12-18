/**
 * Top-level single-session report analysis (`analyzeRecordedSession`, ADR 0006 §5).
 *
 * Pure and deterministic (zero I/O, zero `Date.now()`). Produces UI-ready overview tiles,
 * headlines, screen rows, startup summaries, late-frame minute buckets, and findings.
 */
import { SESSION_BUCKET_MS } from '../bounds.ts';
import {
  aggregateTruncationMarkers,
  type AggregatedTruncationSummary,
  type RecordedNetworkType,
  type RecordedPrivacyInfo,
  type RecordedSessionStatus,
  type RecordedSessionV1,
} from '../types.ts';
import type { EmulatorRenderer } from '../../wire.ts';
import {
  NOT_AVAILABLE_YET,
  TIME_TO_READY_OK_MAX_MS,
  type EvidenceLevel,
  type ReportStatus,
} from './constants.ts';
import {
  aggregateLateFramesByMinute,
  buildOverviewFindings,
  detectLateFrameClusters,
  type LateFrameClusterSignal,
  type LateFrameMinuteBucket,
  type ReportFinding,
} from './findings.ts';
import { analyzeScreens, type ScreenAnalysis } from './screens.ts';
import { analyzeStartups, type StartupAnalysis } from './startups.ts';
import {
  classifyLateFramesStatus,
  classifyTimeToReadyStatus,
  compareCodePoints,
  computeMedian,
  formatMsPlain,
  normalizeZero,
  statusLabelOf,
  worstReportStatus,
} from './stats.ts';

export type SessionBuildType = 'debuggable' | 'release' | 'unknown';

export interface SessionMetadataView {
  id: string;
  title: string;
  status: RecordedSessionStatus;
  kept: boolean;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  durationLabel: string;
  packageName: string;
  versionName: string | null;
  versionCode: number | null;
  versionLabel: string;
  buildType: SessionBuildType;
  buildTypeLabel: string;
  sdkVersion: string | null;
  sdkVersionLabel: string;
  deviceModel: string | null;
  deviceModelLabel: string;
  apiLevel: number | null;
  apiLevelLabel: string;
  emulator: boolean;
  environmentLabel: string;
  renderer: EmulatorRenderer | null;
  rendererLabel: string;
  refreshRateHz: number | null;
  cores: number | null;
  networkType: RecordedNetworkType | null;
  networkTypeLabel: string;
  networkMocksActive: boolean;
  privacy: RecordedPrivacyInfo;
}

export interface VisitTimelinePoint {
  visitId: number;
  screenKey: string;
  label: string;
  enterMs: number;
  exitMs: number | null;
  timeToReadyMs: number | null;
  durationMs: number;
  ongoing: boolean;
  status: ReportStatus;
  statusLabel: string;
  evidence: EvidenceLevel | null;
}

export interface SessionOverviewTiles {
  slowestScreen: {
    screenKey: string | null;
    label: string;
    timeToReadyMs: number | null;
    valueLabel: string;
    status: ReportStatus;
    statusLabel: string;
  };
  typicalTimeToReady: {
    medianMs: number | null;
    valueLabel: string;
    readyVisitCount: number;
    totalVisitCount: number;
    status: ReportStatus;
    statusLabel: string;
  };
  startup: {
    launchType: 'cold' | 'warm' | 'hot' | null;
    launchTypeLabel: string;
    ttidMs: number | null;
    valueLabel: string;
    status: ReportStatus;
    statusLabel: string;
  };
  lateFrames: {
    totalFrames: number;
    lateFrames: number;
    frozenFrames: number;
    latePercent: number | null;
    valueLabel: string;
    status: ReportStatus;
    statusLabel: string;
  };
  stability: {
    crashesCount: number;
    anrsCount: number;
    totalStalls: number;
    totalStallBlockedMs: number;
    status: ReportStatus;
    statusLabel: string;
    valueLabel: string;
  };
}

export interface SometimesSlowScreenHighlight {
  screenKey: string;
  label: string;
  medianTimeToReadyMs: number;
  slowestTimeToReadyMs: number;
  slowVisitCount: number;
  readyVisitCount: number;
  visitCount: number;
  timeToReadyEvidence: EvidenceLevel;
  isEstimated: boolean;
}

export interface SessionReportAnalysis {
  sessionId: string;
  metadata: SessionMetadataView;
  overallStatus: ReportStatus;
  overallStatusLabel: string;
  headline: string;
  tiles: SessionOverviewTiles;
  sometimesSlowScreens: SometimesSlowScreenHighlight[];
  screens: ScreenAnalysis[];
  startups: StartupAnalysis;
  findings: ReportFinding[];
  visitTimeline: VisitTimelinePoint[];
  lateFramesByMinute: LateFrameMinuteBucket[];
  lateFrameClusters: LateFrameClusterSignal[];
  crashesCount: number;
  anrsCount: number;
  truncations: AggregatedTruncationSummary[];
}

/**
 * Deterministically derives session duration (ms) from recorded offsets without calling `Date.now()`.
 */
export function deriveSessionDurationMs(session: RecordedSessionV1): number {
  const { header } = session;
  if (header.endedAt !== null && Number.isFinite(header.endedAt) && Number.isFinite(header.startedAt)) {
    return Math.max(0, normalizeZero(header.endedAt - header.startedAt));
  }

  let maxOffsetMs = 0;
  for (const visit of session.visits) {
    const end = visit.exitMs ?? visit.enterMs + visit.durationMs;
    if (Number.isFinite(end) && end > maxOffsetMs) maxOffsetMs = end;
    if (Number.isFinite(visit.enterMs) && visit.enterMs > maxOffsetMs) maxOffsetMs = visit.enterMs;
  }
  for (const bucket of session.buckets) {
    const end = bucket.atMs + SESSION_BUCKET_MS;
    if (Number.isFinite(end) && end > maxOffsetMs) maxOffsetMs = end;
  }
  for (const startup of session.startups) {
    if (Number.isFinite(startup.atMs) && startup.atMs > maxOffsetMs) maxOffsetMs = startup.atMs;
  }
  for (const crash of session.crashes) {
    if (Number.isFinite(crash.atMs) && crash.atMs > maxOffsetMs) maxOffsetMs = crash.atMs;
  }
  for (const anr of session.anrs) {
    if (Number.isFinite(anr.atMs) && anr.atMs > maxOffsetMs) maxOffsetMs = anr.atMs;
  }
  for (const truncation of session.truncations) {
    if (Number.isFinite(truncation.atMs) && truncation.atMs > maxOffsetMs) maxOffsetMs = truncation.atMs;
  }
  return Math.max(0, normalizeZero(maxOffsetMs));
}

function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms)) return NOT_AVAILABLE_YET;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} min`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

function formatNetworkLabel(type: RecordedNetworkType | null): string {
  if (type === 'wifi') return 'Wi-Fi';
  if (type === 'cellular') return 'Cellular';
  if (type === 'none') return 'Offline';
  return NOT_AVAILABLE_YET;
}

function formatRendererLabel(renderer: EmulatorRenderer | null): string {
  if (renderer === 'host') return 'Host GPU';
  if (renderer === 'software') return 'Software (SwiftShader/lavapipe)';
  return NOT_AVAILABLE_YET;
}

function buildMetadataView(session: RecordedSessionV1, durationMs: number): SessionMetadataView {
  const { header } = session;
  const { app, device, network, privacy } = header;

  const versionLabel =
    app.versionName !== null
      ? app.versionCode !== null
        ? `${app.versionName} (${app.versionCode})`
        : app.versionName
      : app.versionCode !== null
        ? `Build ${app.versionCode}`
        : NOT_AVAILABLE_YET;

  const buildType: SessionBuildType =
    app.debuggable === true ? 'debuggable' : app.debuggable === false ? 'release' : 'unknown';
  const buildTypeLabel =
    buildType === 'debuggable' ? 'Debuggable' : buildType === 'release' ? 'Release' : NOT_AVAILABLE_YET;

  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs,
    durationLabel: formatDurationShort(durationMs),
    packageName: app.packageName,
    versionName: app.versionName,
    versionCode: app.versionCode,
    versionLabel,
    buildType,
    buildTypeLabel,
    sdkVersion: app.sdkVersion,
    sdkVersionLabel: app.sdkVersion ?? NOT_AVAILABLE_YET,
    deviceModel: device.model,
    deviceModelLabel: device.model ?? NOT_AVAILABLE_YET,
    apiLevel: device.apiLevel,
    apiLevelLabel: device.apiLevel !== null ? `API ${device.apiLevel}` : NOT_AVAILABLE_YET,
    emulator: device.emulator,
    environmentLabel: device.emulator ? 'Emulator' : 'Physical device',
    renderer: device.renderer,
    rendererLabel: formatRendererLabel(device.renderer),
    refreshRateHz: device.refreshRateHz,
    cores: device.cores,
    networkType: network.type,
    networkTypeLabel: formatNetworkLabel(network.type),
    networkMocksActive: network.mocksActive,
    privacy,
  };
}

function pickSlowestScreen(screens: readonly ScreenAnalysis[]): ScreenAnalysis | null {
  return screens.find((s) => s.medianTimeToReadyMs !== null) ?? null;
}

function pickSometimesSlowScreens(
  screens: readonly ScreenAnalysis[],
  slowestScreen: ScreenAnalysis | null,
): SometimesSlowScreenHighlight[] {
  return screens
    .filter(
      (s): s is ScreenAnalysis & { medianTimeToReadyMs: number; slowestTimeToReadyMs: number } =>
        s.status === 'sometimes_slow' &&
        s.screenKey !== slowestScreen?.screenKey &&
        s.medianTimeToReadyMs !== null &&
        s.slowestTimeToReadyMs !== null,
    )
    .map((s) => ({
      screenKey: s.screenKey,
      label: s.label,
      medianTimeToReadyMs: s.medianTimeToReadyMs,
      slowestTimeToReadyMs: s.slowestTimeToReadyMs,
      slowVisitCount: s.slowVisitCount,
      readyVisitCount: s.readyVisitCount,
      visitCount: s.visitCount,
      timeToReadyEvidence: s.timeToReadyEvidence ?? 'SUSPECTED',
      isEstimated: s.timeToReadyEvidence !== 'MEASURED',
    }))
    .sort(
      (a, b) =>
        b.slowestTimeToReadyMs - a.slowestTimeToReadyMs ||
        b.slowVisitCount - a.slowVisitCount ||
        compareCodePoints(a.screenKey, b.screenKey),
    );
}

function countSlowerVisits(screen: ScreenAnalysis): number {
  return screen.sparklineMs.filter((ms) => ms !== null && ms >= TIME_TO_READY_OK_MAX_MS).length;
}

/** Formats the plain-English summary sentence for a session's slowest screen. */
export function formatSlowestScreenHeadline(screen: ScreenAnalysis): string {
  if (screen.status === 'unavailable') return `${screen.label} has no recorded time to ready yet`;
  const untimedCount = Math.max(0, screen.visitCount - screen.readyVisitCount);
  if (screen.status === 'ok') {
    const slowerVisits = countSlowerVisits(screen);
    const slowestText = formatMsPlain(screen.slowestTimeToReadyMs, {
      estimated: screen.timeToReadyEvidence !== 'MEASURED',
    });
    if (untimedCount > 0) {
      const timedPart = `${screen.readyVisitCount} timed ${screen.readyVisitCount === 1 ? 'visit' : 'visits'}, ${untimedCount} had no ready time`;
      return slowerVisits > 0
        ? `${screen.label} is the slowest screen; its typical visit is OK (${timedPart}; slowest ${slowestText})`
        : `${screen.label} is the slowest screen, and its typical visit is OK (${timedPart})`;
    }
    return slowerVisits > 0
      ? `${screen.label} is the slowest screen; its typical visit is OK (slowest ${slowestText})`
      : `${screen.label} is the slowest screen, and it is OK`;
  }
  if (screen.slowVisitCount > 0 && screen.slowVisitCount === screen.readyVisitCount) {
    if (untimedCount > 0) {
      if (screen.readyVisitCount === 1) {
        return `${screen.label} was slow on its 1 timed visit (${untimedCount} had no ready time)`;
      }
      if (screen.readyVisitCount === 2) {
        return `${screen.label} is slow on both timed visits (${untimedCount} had no ready time)`;
      }
      return `${screen.label} is slow on all ${screen.readyVisitCount} timed visits (${untimedCount} had no ready time)`;
    }
    return screen.readyVisitCount === 1
      ? `${screen.label} was slow on its one visit`
      : `${screen.label} is slow on every visit`;
  }
  if (screen.slowVisitCount > 0) {
    if (untimedCount > 0) {
      return `${screen.label} is slow on ${screen.slowVisitCount} of ${screen.readyVisitCount} timed visits (${untimedCount} had no ready time)`;
    }
    return `${screen.label} is slow on ${screen.slowVisitCount} of ${screen.readyVisitCount} visits`;
  }
  if (untimedCount > 0) {
    return `${screen.label} is a bit slow across ${screen.readyVisitCount} timed ${screen.readyVisitCount === 1 ? 'visit' : 'visits'} (${untimedCount} had no ready time)`;
  }
  return `${screen.label} is a bit slow`;
}

function formatSometimesSlowHeadline(screens: readonly SometimesSlowScreenHighlight[]): string {
  const first = screens[0]!;
  const untimed = Math.max(0, first.visitCount - first.readyVisitCount);
  const slowestText = formatMsPlain(first.slowestTimeToReadyMs, { estimated: first.isEstimated });
  const countPart =
    untimed > 0
      ? `${first.slowVisitCount} of ${first.readyVisitCount} timed visits (${untimed} had no ready time; slowest ${slowestText})`
      : `${first.slowVisitCount} of ${first.readyVisitCount} visits (slowest ${slowestText})`;
  if (screens.length === 1) {
    return `${first.label} was slow on ${countPart}.`;
  }
  if (screens.length === 2) {
    return `${first.label} was slow on ${countPart}, and ${screens[1]!.label} was also sometimes slow.`;
  }
  return `${first.label} was slow on ${countPart}, and ${screens.length - 1} other screens were also sometimes slow.`;
}

function buildSessionHeadline(
  slowestScreen: ScreenAnalysis | null,
  sometimesSlowScreens: readonly SometimesSlowScreenHighlight[],
  screens: readonly ScreenAnalysis[],
  startups: StartupAnalysis,
  findings: readonly ReportFinding[],
  crashesCount: number,
  anrsCount: number,
): string {
  const stabilitySuffix =
    crashesCount > 0 || anrsCount > 0
      ? ` Recorded ${crashesCount} crash${crashesCount === 1 ? '' : 'es'} and ${anrsCount} ANR${anrsCount === 1 ? '' : 's'}.`
      : '';
  const sometimesSlowSuffix =
    sometimesSlowScreens.length > 0 ? ` ${formatSometimesSlowHeadline(sometimesSlowScreens)}` : '';

  if (
    slowestScreen !== null &&
    slowestScreen.status !== 'unavailable' &&
    (slowestScreen.status !== 'ok' || sometimesSlowScreens.length > 0)
  ) {
    return `${formatSlowestScreenHeadline(slowestScreen)}.${sometimesSlowSuffix}${stabilitySuffix}`;
  }

  if (findings.length > 0) {
    const top = findings[0]!;
    return `${top.title}.${stabilitySuffix}`;
  }

  const hasReadyScreens = screens.some((s) => s.readyVisitCount > 0);
  const hasMeasuredStartups = startups.worstStatus !== 'unavailable';
  const hasUntimedVisits = screens.some((s) => s.readyVisitCount < s.visitCount);
  const slowerVisitScreens = screens
    .filter((s) => s.slowestTimeToReadyMs !== null && s.slowestTimeToReadyMs >= TIME_TO_READY_OK_MAX_MS)
    .sort(
      (a, b) =>
        b.slowestTimeToReadyMs! - a.slowestTimeToReadyMs! || compareCodePoints(a.screenKey, b.screenKey),
    );

  if (hasReadyScreens && slowerVisitScreens.length === 0 && !hasUntimedVisits) {
    return hasMeasuredStartups
      ? `Recorded screens and startups stayed within default thresholds.${stabilitySuffix}`
      : `Recorded screens stayed within default thresholds. Startup timing data is not available yet.${stabilitySuffix}`;
  }
  if (hasReadyScreens) {
    const subject = hasMeasuredStartups ? 'Typical screen visits and startups' : 'Typical screen visits';
    const untimedNote = hasUntimedVisits ? ' (some visits had no ready time)' : '';
    let slowerClause = '';
    if (slowerVisitScreens.length > 0) {
      const topSlower = slowerVisitScreens[0]!;
      const topSlowestText = formatMsPlain(topSlower.slowestTimeToReadyMs, {
        estimated: topSlower.timeToReadyEvidence !== 'MEASURED',
      });
      if (slowerVisitScreens.length === 1) {
        const slowerCount = countSlowerVisits(topSlower);
        slowerClause =
          slowerCount === 1
            ? `, though ${topSlower.label} had a slower visit (${topSlowestText})`
            : `, though ${topSlower.label} had ${slowerCount} slower visits (slowest ${topSlowestText})`;
      } else {
        const others = slowerVisitScreens.length - 1;
        slowerClause = `, though ${topSlower.label} and ${others} other ${others === 1 ? 'screen' : 'screens'} had slower visits (slowest ${topSlowestText})`;
      }
    }
    return hasMeasuredStartups
      ? `${subject} stayed within default thresholds${untimedNote}${slowerClause}.${stabilitySuffix}`
      : `${subject} stayed within default thresholds${untimedNote}${slowerClause}. Startup timing data is not available yet.${stabilitySuffix}`;
  }
  if (hasMeasuredStartups) {
    return `Recorded startups stayed within Android vitals limits. Screen time-to-ready data is not available yet.${stabilitySuffix}`;
  }

  return `Screen and startup timing data are not available yet.${stabilitySuffix}`;
}

/**
 * Performs complete, deterministic single-session report analysis for Overview and Screens pages.
 */
export function analyzeRecordedSession(session: RecordedSessionV1): SessionReportAnalysis {
  const durationMs = deriveSessionDurationMs(session);
  const metadata = buildMetadataView(session, durationMs);
  const startups = analyzeStartups(session.startups);
  const lateFramesByMinute = aggregateLateFramesByMinute(session.buckets, session.visits, durationMs);
  const lateFrameClusters = detectLateFrameClusters(lateFramesByMinute);
  const screens = analyzeScreens(
    session.visits,
    session.details,
    lateFrameClusters,
    session.header.app.packageName,
  );
  const findings = buildOverviewFindings(screens, startups, lateFrameClusters);

  const visitTimeline: VisitTimelinePoint[] = [...session.visits]
    .sort((a, b) => a.enterMs - b.enterMs || a.visitId - b.visitId)
    .map((visit) => {
      const hasReady =
        visit.timeToReadyMs !== null && Number.isFinite(visit.timeToReadyMs) && visit.timeToReadyMs >= 0;
      const status = classifyTimeToReadyStatus(hasReady ? visit.timeToReadyMs : null);
      const evidence: EvidenceLevel | null = hasReady
        ? visit.timeToReadyConfidence === 'measured'
          ? 'MEASURED'
          : 'SUSPECTED'
        : null;
      return {
        visitId: visit.visitId,
        screenKey: visit.screenKey,
        label: visit.label,
        enterMs: visit.enterMs,
        exitMs: visit.exitMs,
        timeToReadyMs: hasReady ? normalizeZero(visit.timeToReadyMs!) : null,
        durationMs: visit.durationMs,
        ongoing: visit.ongoing,
        status,
        statusLabel: statusLabelOf(status),
        evidence,
      };
    });

  const readyVisitDurations = visitTimeline
    .map((v) => v.timeToReadyMs)
    .filter((v): v is number => v !== null);
  const typicalMedianMs = computeMedian(readyVisitDurations);
  const typicalStatus = classifyTimeToReadyStatus(typicalMedianMs);

  const slowestScreen = pickSlowestScreen(screens);
  const sometimesSlowScreens = pickSometimesSlowScreens(screens, slowestScreen);

  let totalFrames = 0;
  let lateFrames = 0;
  let frozenFrames = 0;
  if (session.buckets.length > 0) {
    for (const bucket of session.buckets) {
      totalFrames += bucket.frames.total;
      lateFrames += bucket.frames.late;
      frozenFrames += bucket.frames.frozen;
    }
  } else {
    for (const screen of screens) {
      totalFrames += screen.frames.total;
      lateFrames += screen.frames.late;
      frozenFrames += screen.frames.frozen;
    }
  }
  const latePercent = totalFrames > 0 ? normalizeZero((lateFrames * 100) / totalFrames) : null;
  const lateFramesStatus = classifyLateFramesStatus(latePercent);

  let totalStalls = 0;
  let totalStallBlockedMs = 0;
  for (const screen of screens) {
    totalStalls += screen.stalls.count;
    totalStallBlockedMs += screen.stalls.blockedMs;
  }

  const crashesCount = session.crashes.length;
  const anrsCount = session.anrs.length;
  const stabilityStatus: ReportStatus = crashesCount > 0 || anrsCount > 0 ? 'slow' : 'ok';

  const primaryStartup = startups.primary;
  const primaryStartupStatus: ReportStatus = primaryStartup?.status ?? 'unavailable';
  const slowestIsEstimated = slowestScreen !== null && slowestScreen.timeToReadyEvidence !== 'MEASURED';
  const typicalIsEstimated =
    typicalMedianMs !== null &&
    visitTimeline.some((v) => v.timeToReadyMs !== null && v.evidence !== 'MEASURED');
  const tiles: SessionOverviewTiles = {
    slowestScreen: {
      screenKey: slowestScreen?.screenKey ?? null,
      label: slowestScreen?.label ?? NOT_AVAILABLE_YET,
      timeToReadyMs: slowestScreen?.medianTimeToReadyMs ?? null,
      valueLabel: formatMsPlain(slowestScreen?.medianTimeToReadyMs ?? null, {
        estimated: slowestIsEstimated,
      }),
      status: slowestScreen?.status ?? 'unavailable',
      statusLabel: slowestScreen?.statusLabel ?? NOT_AVAILABLE_YET,
    },
    typicalTimeToReady: {
      medianMs: typicalMedianMs,
      valueLabel: formatMsPlain(typicalMedianMs, { estimated: typicalIsEstimated }),
      readyVisitCount: readyVisitDurations.length,
      totalVisitCount: visitTimeline.length,
      status: typicalStatus,
      statusLabel: statusLabelOf(typicalStatus),
    },
    startup: {
      launchType:
        primaryStartup !== null && primaryStartup.launchType !== 'unknown' ? primaryStartup.launchType : null,
      launchTypeLabel: primaryStartup?.label ?? NOT_AVAILABLE_YET,
      ttidMs: primaryStartup?.medianTtidMs ?? null,
      valueLabel: formatMsPlain(primaryStartup?.medianTtidMs ?? null),
      status: primaryStartupStatus,
      statusLabel: statusLabelOf(primaryStartupStatus),
    },
    lateFrames: {
      totalFrames,
      lateFrames,
      frozenFrames,
      latePercent,
      valueLabel: latePercent !== null ? `${latePercent.toFixed(1)}%` : NOT_AVAILABLE_YET,
      status: lateFramesStatus,
      statusLabel: statusLabelOf(lateFramesStatus),
    },
    stability: {
      crashesCount,
      anrsCount,
      totalStalls,
      totalStallBlockedMs: normalizeZero(totalStallBlockedMs),
      status: stabilityStatus,
      statusLabel: statusLabelOf(stabilityStatus),
      valueLabel: `${crashesCount} ${crashesCount === 1 ? 'crash' : 'crashes'} · ${anrsCount} ${anrsCount === 1 ? 'ANR' : 'ANRs'}`,
    },
  };

  const overallStatus = worstReportStatus([...screens.map((s) => s.status), startups.worstStatus]);

  return {
    sessionId: session.header.id,
    metadata,
    overallStatus,
    overallStatusLabel: statusLabelOf(overallStatus),
    headline: buildSessionHeadline(
      slowestScreen,
      sometimesSlowScreens,
      screens,
      startups,
      findings,
      crashesCount,
      anrsCount,
    ),
    tiles,
    sometimesSlowScreens,
    screens,
    startups,
    findings,
    visitTimeline,
    lateFramesByMinute,
    lateFrameClusters,
    crashesCount,
    anrsCount,
    truncations: aggregateTruncationMarkers(session.truncations),
  };
}
