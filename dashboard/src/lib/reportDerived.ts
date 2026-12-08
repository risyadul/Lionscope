/**
 * Pure derivation, filtering, and presentation helpers for the Profiling Report workspace (#139).
 *
 * Dependency-free (only types from `@lionscope/protocol/*`) so it runs under strict CSP and
 * unit-tests deterministically without DOM or network state.
 */
import type { FindingConfidence, FindingSeverity } from '@lionscope/protocol/insights';
import type {
  ReportBottleneck,
  ReportLibraryAttributionRow,
  ReportLibraryKind,
  ReportScreenScorecardRow,
  ReportSnapshotV1,
  ReportVisitEntry,
} from '@lionscope/protocol/report';
import type { AppStartupPhaseKind, FrameStage } from '@lionscope/protocol/wire';
import { EMPTY, formatBlockMs, formatFixed, formatMb, kbToMb } from './format.ts';
import { formatMsCompact, shortLibraryName } from './screenVisits.ts';
import { stallOrigin } from './stalls.ts';

export type AttributionFilter = 'all' | 'third_party' | 'app' | 'androidx';

export type ReportSeverity = 'critical' | 'warning' | 'good' | 'neutral';

export interface ExecutiveVerdict {
  readonly severity: ReportSeverity;
  readonly headline: string;
  readonly description: string;
  readonly confidence: FindingConfidence;
  readonly badgeLabel: string;
}

export interface ReportKpiCard {
  readonly id: 'startup' | 'rendering' | 'blocked' | 'memory' | 'network';
  readonly label: string;
  readonly value: string;
  readonly subtext: string;
  readonly severity: ReportSeverity;
  readonly confidence: FindingConfidence;
  readonly confidenceLabel: string;
  readonly tooltip: string;
}

export interface AttributionSegment {
  readonly id: 'third_party' | 'app' | 'androidx';
  readonly label: string;
  readonly ms: number;
  readonly sharePercent: number;
  readonly colorVar: string;
}

export interface AttributionSummary {
  readonly totalMs: number;
  readonly segments: readonly AttributionSegment[];
  readonly libraries: readonly ReportLibraryAttributionRow[];
  readonly fallbackToStalls: boolean;
}

export interface StallEvidenceRow {
  readonly id: string;
  readonly kind: 'stall' | 'strict_mode';
  readonly origin: string;
  readonly detail: string;
  readonly screen: string;
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
  readonly debuggerAttached: boolean;
}

export interface NetworkDbEvidenceRow {
  readonly id: string;
  readonly kind: 'http' | 'db';
  readonly target: string;
  readonly lib: string;
  readonly libKind: ReportLibraryKind;
  readonly screen: string;
  readonly statusLabel: string;
  readonly isError: boolean;
  readonly durationMs: number;
  readonly mainThreadNote: string;
  readonly mainThreadMs: number;
}

export interface LayoutEvidenceRow {
  readonly id: string;
  readonly layout: string;
  readonly screen: string;
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
  readonly views: number;
  readonly isLibrary: boolean;
}

export interface StartupEvidenceRow {
  readonly id: string;
  readonly phase: string;
  readonly launchType: string;
  readonly source: 'adb' | 'sdk';
  readonly durationMs: number;
  readonly shareLabel: string;
  readonly notes: string;
}

export interface ReportEvidenceSets {
  readonly stalls: readonly StallEvidenceRow[];
  readonly network: readonly NetworkDbEvidenceRow[];
  readonly layouts: readonly LayoutEvidenceRow[];
  readonly startup: readonly StartupEvidenceRow[];
}

export interface SessionChartSeries {
  readonly startTs: number;
  readonly endTs: number;
  readonly timestampsSec: readonly number[];
  readonly p90FrameMs: readonly (number | null)[];
  readonly jankPct: readonly (number | null)[];
  readonly cpuPct: readonly (number | null)[];
  readonly pssMb: readonly (number | null)[];
  readonly frameIntervalMs: number;
  readonly screenBands: readonly {
    readonly startSec: number;
    readonly endSec: number;
    readonly name: string;
  }[];
  readonly stallMarks: readonly {
    readonly tsSec: number;
    readonly durationMs: number;
    readonly screen: string | null;
  }[];
}

export function mapFindingSeverity(severity: FindingSeverity): ReportSeverity {
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  return 'neutral';
}

export function confidenceBadgeLabel(confidence: FindingConfidence): string {
  if (confidence === 'measured') return 'Measured';
  if (confidence === 'sampled') return 'Sampled';
  return 'Approximate';
}

export function formatStageLabel(stage: FrameStage | null | undefined): string {
  if (!stage) return EMPTY;
  switch (stage) {
    case 'input':
      return 'Input';
    case 'animation':
      return 'Animation';
    case 'layout':
      return 'Measure / Layout';
    case 'draw':
      return 'Draw';
    case 'sync':
      return 'Sync';
    case 'command':
      return 'Command issue';
    case 'swap':
      return 'Swap buffers';
    case 'delay':
      return 'Queue / VSync delay';
    case 'gpu':
      return 'GPU';
  }
}

export function screenKeyForVisit(visit: ReportVisitEntry): string {
  return `${visit.screen.kind}:${visit.screen.className}:${visit.screen.name}`;
}

export function matchesScreenFilter(
  selectedScreenKey: string | null,
  candidateKey: string | null | undefined,
  candidateName: string | null | undefined,
  scorecardRows: readonly ReportScreenScorecardRow[],
): boolean {
  if (selectedScreenKey === null) return true;
  if (candidateKey === selectedScreenKey) return true;
  const selectedRow = scorecardRows.find((r) => r.key === selectedScreenKey);
  if (!selectedRow) return candidateName === selectedScreenKey;
  return candidateName === selectedRow.name || candidateName === selectedRow.key;
}

export function matchesAttributionKind(
  filter: AttributionFilter,
  kind: ReportLibraryKind | null | undefined,
): boolean {
  if (filter === 'all') return true;
  if (!kind) return false;
  return kind === filter;
}

/**
 * Returns up to `limit` items while guaranteeing that an active item beyond `limit`
 * stays visible (replacing the trailing slot so total pills remain bounded).
 */
export function sliceWithActiveItem<T>(
  items: readonly T[],
  limit: number,
  isActive: (item: T) => boolean,
): readonly T[] {
  if (limit <= 0 || items.length <= limit) return items;
  const head = items.slice(0, limit);
  if (head.some(isActive)) return head;
  const active = items.find(isActive);
  if (active === undefined) return head;
  return limit === 1 ? [active] : [...items.slice(0, limit - 1), active];
}

export function classifyLibString(
  lib: string | null | undefined,
  snapshot: ReportSnapshotV1,
): ReportLibraryKind {
  if (!lib) return 'app';
  const entry = snapshot.tables.libraries.find((item) => item.lib === lib || item.displayName === lib);
  if (entry) return entry.kind;
  const byLibRow = snapshot.aggregates.byLibrary.find((item) => item.lib === lib || item.displayName === lib);
  if (byLibRow) return byLibRow.kind;
  if (lib === 'app' || lib.startsWith(`${snapshot.environment.packageName}:`)) return 'app';
  if (lib.startsWith('androidx.') || lib.startsWith('androidx:')) return 'androidx';
  return 'third_party';
}

/** Selects the scorecard row matching `selectedScreenKey`, or null when viewing All Screens. */
export function findSelectedScreenRow(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
): ReportScreenScorecardRow | null {
  if (selectedScreenKey === null) return null;
  return snapshot.aggregates.byScreen.find((row) => row.key === selectedScreenKey) ?? null;
}

/** Computes the Executive Verdict banner for either the full session or a selected screen. */
export function computeExecutiveVerdict(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
): ExecutiveVerdict {
  const kpis = snapshot.aggregates.kpis;
  const selectedScreen = findSelectedScreenRow(snapshot, selectedScreenKey);
  const matchingBottlenecks = filterBottlenecks(snapshot, selectedScreenKey, 'all');
  const topFinding = matchingBottlenecks[0] ?? null;
  const hasCritical = matchingBottlenecks.some((b) => b.severity === 'critical');
  const hasWarning = matchingBottlenecks.some((b) => b.severity === 'warning');

  const jankPct = selectedScreen ? selectedScreen.jankPercent : kpis.jankPercent;
  const blockedMs = selectedScreen ? selectedScreen.blockedMs : kpis.totalStallMs;
  const p90Ms = selectedScreen ? selectedScreen.typicalP90Ms : kpis.p90FrameMs;
  const scopeLabel = selectedScreen ? selectedScreen.name : 'this session';

  let severity: ReportSeverity = 'good';
  if (
    hasCritical ||
    (selectedScreen === null && kpis.crashCount > 0) ||
    (jankPct !== null && jankPct >= 10) ||
    blockedMs >= 500 ||
    (p90Ms !== null && p90Ms >= 32)
  ) {
    severity = 'critical';
  } else if (
    hasWarning ||
    (jankPct !== null && jankPct >= 4) ||
    blockedMs >= 150 ||
    (p90Ms !== null && p90Ms > (kpis.frameIntervalMs ?? 16.67))
  ) {
    severity = 'warning';
  } else if (
    selectedScreen === null &&
    kpis.renderedFrames === 0 &&
    kpis.visitCount === 0 &&
    kpis.stallCount === 0 &&
    kpis.httpCount === 0 &&
    kpis.peakPssMb === null
  ) {
    severity = 'neutral';
  }

  const confidence: FindingConfidence =
    topFinding?.confidence ??
    (snapshot.dataQuality.approximateClock
      ? 'approximate'
      : snapshot.environment.sdkConnected || snapshot.visits.length > 0
        ? 'measured'
        : 'sampled');

  if (severity === 'neutral') {
    return {
      severity: 'neutral',
      headline: `Limited telemetry captured for ${scopeLabel}`,
      description:
        snapshot.environment.deviceProtocolVersion === null
          ? 'ADB-only session without SDK instrumentation. Connect the debug SDK to collect per-screen visits, spans, stalls, and HTTP attribution.'
          : 'No performance anomalies or frame samples were recorded yet in this capture window.',
      confidence,
      badgeLabel: `Quiet · ${confidenceBadgeLabel(confidence)}`,
    };
  }

  if (topFinding) {
    const labelPrefix =
      severity === 'critical' ? 'Action Required' : severity === 'warning' ? 'Watch' : 'Healthy';
    return {
      severity,
      headline: topFinding.title,
      description: topFinding.detail,
      confidence: topFinding.confidence,
      badgeLabel: `${labelPrefix} · ${confidenceBadgeLabel(topFinding.confidence)}`,
    };
  }

  if (severity === 'good') {
    const jankText = jankPct !== null ? `${formatFixed(jankPct, 1)}% jank` : 'no jank spikes';
    const p90Text = p90Ms !== null ? `p90 ${formatFixed(p90Ms, 1)} ms` : 'smooth frame cadence';
    const tail =
      selectedScreen === null ? ` and ${kpis.crashCount} crash${kpis.crashCount === 1 ? '' : 'es'}` : '';
    return {
      severity: 'good',
      headline: `${selectedScreen ? selectedScreen.name : 'Session'} stayed within performance budgets`,
      description: `Recorded ${jankText} (${p90Text}) with ${formatBlockMs(blockedMs)} main-thread stall time${tail}.`,
      confidence,
      badgeLabel: `Healthy · ${confidenceBadgeLabel(confidence)}`,
    };
  }

  const labelPrefix = severity === 'critical' ? 'Action Required' : 'Needs Attention';
  const parts: string[] = [];
  if (jankPct !== null) parts.push(`${formatFixed(jankPct, 1)}% jank`);
  if (p90Ms !== null) parts.push(`p90 ${formatFixed(p90Ms, 1)} ms`);
  if (blockedMs > 0) parts.push(`${formatBlockMs(blockedMs)} blocked on main thread`);
  if (selectedScreen === null && kpis.crashCount > 0) {
    parts.push(`${kpis.crashCount} crash${kpis.crashCount === 1 ? '' : 'es'}`);
  }

  return {
    severity,
    headline:
      severity === 'critical'
        ? `Significant responsiveness pressure observed in ${scopeLabel}`
        : `Moderate frame or main-thread overhead observed in ${scopeLabel}`,
    description:
      parts.length > 0
        ? `Key drivers: ${parts.join(' · ')}.`
        : 'Inspect the screen scorecard and flame view below for exact span attribution.',
    confidence,
    badgeLabel: `${labelPrefix} · ${confidenceBadgeLabel(confidence)}`,
  };
}

/** Computes the 5 top-level KPI cards (Startup, Rendering, Main-Thread Blocked, Memory PSS, Network & Crashes). */
export function computeKpiReadouts(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
): readonly ReportKpiCard[] {
  const { kpis } = snapshot.aggregates;
  const screen = findSelectedScreenRow(snapshot, selectedScreenKey);
  const env = snapshot.environment;

  // 1. Startup TTID / TTFD
  const ttid = kpis.coldStartTtidMedianMs;
  const ttfd = kpis.coldStartTtfdMedianMs;
  const anyStartupRun = snapshot.streams.appStartups[0] ?? null;
  const startupPrimaryMs = ttid ?? anyStartupRun?.ttidMs ?? null;
  const startupSecondaryMs = ttfd ?? anyStartupRun?.ttfdMs ?? null;
  const startupConfidence: FindingConfidence = snapshot.streams.appStartups.some((r) => r.source === 'sdk')
    ? 'measured'
    : snapshot.streams.appStartups.length > 0
      ? 'sampled'
      : 'approximate';
  const startupSeverity: ReportSeverity =
    startupPrimaryMs === null
      ? 'neutral'
      : startupPrimaryMs >= 1_500
        ? 'critical'
        : startupPrimaryMs >= 800
          ? 'warning'
          : 'good';
  const startupSub =
    startupPrimaryMs === null
      ? 'No app launch recorded in session'
      : startupSecondaryMs !== null
        ? `TTFD ${formatMsCompact(startupSecondaryMs)} · ${snapshot.streams.appStartups.length} launch${snapshot.streams.appStartups.length === 1 ? '' : 'es'}`
        : `${anyStartupRun?.type ?? 'cold'} launch · ${snapshot.streams.appStartups.length} run${snapshot.streams.appStartups.length === 1 ? '' : 's'}`;

  // 2. Rendering Jank % + p90
  const jankPct = screen ? screen.jankPercent : kpis.jankPercent;
  const p90Ms = screen ? screen.typicalP90Ms : kpis.p90FrameMs;
  const renderedFrames = screen ? screen.renderedFrames : kpis.renderedFrames;
  const frameInterval = kpis.frameIntervalMs ?? 16.67;
  const renderingSeverity: ReportSeverity =
    jankPct === null
      ? 'neutral'
      : jankPct >= 10 || (p90Ms !== null && p90Ms >= frameInterval * 2)
        ? 'critical'
        : jankPct >= 4 || (p90Ms !== null && p90Ms > frameInterval)
          ? 'warning'
          : 'good';
  const renderingConfidence: FindingConfidence =
    env.frameSource === 'sdk'
      ? 'measured'
      : env.frameSource === 'gfxinfo' || env.frameSource === 'mixed'
        ? 'sampled'
        : 'approximate';
  const renderingSub =
    jankPct === null
      ? `Frame source: ${env.frameSource}`
      : `p90 ${p90Ms !== null ? `${formatFixed(p90Ms, 1)} ms` : EMPTY} · ${renderedFrames.toLocaleString('en-US')} frames (${env.frameSource.toUpperCase()})`;

  // 3. Main-Thread Blocked
  const mainThreadSelfMs = screen ? screen.mainThreadSelfMs : kpis.mainThreadSelfMs;
  const blockedMs = screen ? screen.blockedMs : kpis.totalStallMs;
  const stallCount = screen ? screen.stallCount : kpis.stallCount;
  const primaryBlockedMs = mainThreadSelfMs !== null && mainThreadSelfMs > 0 ? mainThreadSelfMs : blockedMs;
  const blockedSeverity: ReportSeverity =
    primaryBlockedMs === 0 && stallCount === 0
      ? env.deviceProtocolVersion === null
        ? 'neutral'
        : 'good'
      : blockedMs >= 500 || primaryBlockedMs >= 800
        ? 'critical'
        : blockedMs >= 150 || primaryBlockedMs >= 250
          ? 'warning'
          : 'good';
  const blockedConfidence: FindingConfidence =
    mainThreadSelfMs !== null ? 'measured' : stallCount > 0 || env.sdkConnected ? 'sampled' : 'approximate';
  const blockedSub =
    stallCount > 0
      ? `${stallCount} stall${stallCount === 1 ? '' : 's'} (${formatBlockMs(blockedMs)}${!screen && kpis.worstStallMs !== null ? `, max ${formatBlockMs(kpis.worstStallMs)}` : ''})`
      : mainThreadSelfMs !== null
        ? `Main-thread span self time · 0 watchdog stalls`
        : env.deviceProtocolVersion === null
          ? 'Requires SDK watchdog or protocol 16 spans'
          : '0 watchdog stalls recorded';

  // 4. Peak Memory PSS
  const peakPss = kpis.peakPssMb;
  const memSeverity: ReportSeverity =
    peakPss === null ? 'neutral' : peakPss >= 512 ? 'critical' : peakPss >= 256 ? 'warning' : 'good';
  const memParts: string[] = [];
  if (kpis.peakJavaHeapMb !== null) memParts.push(`Java ${formatMb(kpis.peakJavaHeapMb)}`);
  if (kpis.peakNativeHeapMb !== null) memParts.push(`Native ${formatMb(kpis.peakNativeHeapMb)}`);
  const memSub =
    peakPss === null
      ? 'No meminfo samples captured'
      : memParts.length > 0
        ? `Peak ${memParts.join(' · ')} MB${kpis.meanPssMb !== null ? ` (avg ${formatMb(kpis.meanPssMb)})` : ''}`
        : `Mean PSS ${formatMb(kpis.meanPssMb)} MB`;

  // 5. Slow Network & Crashes
  const httpCount = screen ? screen.httpCount : kpis.httpCount;
  const httpErrors = screen
    ? screen.httpErrorCount + screen.httpFailedCount
    : kpis.httpErrorCount + kpis.httpFailedCount;
  const slowHttpCount = snapshot.streams.http.filter((item) => {
    if (screen && item.screen !== screen.name) return false;
    return item.durationMs !== null && item.durationMs >= 500;
  }).length;
  const crashes = kpis.crashCount;
  const netSeverity: ReportSeverity =
    crashes > 0 || httpErrors > 0
      ? 'critical'
      : slowHttpCount > 0 || (kpis.httpP90DurationMs !== null && kpis.httpP90DurationMs >= 500)
        ? 'warning'
        : httpCount === 0 && crashes === 0
          ? 'neutral'
          : 'good';
  const netValue =
    crashes > 0
      ? `${crashes} crash${crashes === 1 ? '' : 'es'}`
      : httpErrors > 0
        ? `${httpErrors} error${httpErrors === 1 ? '' : 's'}`
        : slowHttpCount > 0
          ? `${slowHttpCount} slow`
          : `${httpCount} req`;
  const netSubParts: string[] = [];
  if (httpCount > 0) {
    netSubParts.push(`${httpCount} HTTP`);
    if (httpErrors > 0) netSubParts.push(`${httpErrors} err`);
    if (!screen && kpis.httpP90DurationMs !== null) {
      netSubParts.push(`p90 ${formatMsCompact(kpis.httpP90DurationMs)}`);
    }
  } else {
    netSubParts.push('0 HTTP requests');
  }
  netSubParts.push(`${crashes} crash${crashes === 1 ? '' : 'es'}`);

  return [
    {
      id: 'startup',
      label: 'Startup TTID',
      value: startupPrimaryMs !== null ? formatMsCompact(startupPrimaryMs) : EMPTY,
      subtext: startupSub,
      severity: startupSeverity,
      confidence: startupConfidence,
      confidenceLabel: confidenceBadgeLabel(startupConfidence),
      tooltip:
        'Median cold-start Time to Initial Display (TTID) and Time to Full Display (TTFD) from ADB/SDK.',
    },
    {
      id: 'rendering',
      label: 'Rendering Jank',
      value: jankPct !== null ? `${formatFixed(jankPct, 1)}%` : EMPTY,
      subtext: renderingSub,
      severity: renderingSeverity,
      confidence: renderingConfidence,
      confidenceLabel: confidenceBadgeLabel(renderingConfidence),
      tooltip: 'Percentage of rendered frames that missed deadline / exceeded the vsync frame interval.',
    },
    {
      id: 'blocked',
      label: 'Main-Thread Work',
      value: primaryBlockedMs > 0 || stallCount > 0 ? formatBlockMs(primaryBlockedMs) : '0 ms',
      subtext: blockedSub,
      severity: blockedSeverity,
      confidence: blockedConfidence,
      confidenceLabel: confidenceBadgeLabel(blockedConfidence),
      tooltip: 'Main-thread span self time (Protocol 16) or cumulative watchdog stall duration.',
    },
    {
      id: 'memory',
      label: 'Peak Memory PSS',
      value: peakPss !== null ? `${formatMb(peakPss)} MB` : EMPTY,
      subtext: memSub,
      severity: memSeverity,
      confidence: peakPss !== null ? 'sampled' : 'approximate',
      confidenceLabel: peakPss !== null ? 'Sampled' : 'Unavailable',
      tooltip: 'Peak Proportional Set Size (PSS) sampled from dumpsys meminfo --local.',
    },
    {
      id: 'network',
      label: 'Network & Crashes',
      value: netValue,
      subtext: netSubParts.join(' · '),
      severity: netSeverity,
      confidence: httpCount > 0 || crashes > 0 ? 'measured' : 'approximate',
      confidenceLabel: httpCount > 0 || crashes > 0 ? 'Measured' : 'Quiet',
      tooltip: 'Slow (>= 500 ms) or failing HTTP exchanges and fatal Java/native crash count.',
    },
  ];
}

function isTsInVisit(ts: number, visit: ReportVisitEntry): boolean {
  if (ts < visit.enterTs) return false;
  if (visit.exitTs === null) return true;
  return ts <= visit.exitTs;
}

function bottleneckMatchesScreen(
  item: ReportBottleneck,
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
): boolean {
  if (selectedScreenKey === null) return true;
  const scorecard = snapshot.aggregates.byScreen;
  const selectedRow = findSelectedScreenRow(snapshot, selectedScreenKey);

  if (item.screen != null && item.screen.length > 0) {
    return matchesScreenFilter(selectedScreenKey, null, item.screen, scorecard);
  }

  if (item.visitId != null) {
    const visit = snapshot.visits.find((v) => v.id === item.visitId);
    if (!visit) return false;
    return matchesScreenFilter(selectedScreenKey, screenKeyForVisit(visit), visit.screen.name, scorecard);
  }

  if (item.lib != null && item.lib.length > 0) {
    const libRow = snapshot.aggregates.byLibrary.find((l) => l.lib === item.lib);
    if (
      libRow &&
      selectedRow &&
      (libRow.screens.includes(selectedRow.name) || libRow.screens.includes(selectedRow.key))
    ) {
      return true;
    }
    return snapshot.visits.some((visit) => {
      if (!matchesScreenFilter(selectedScreenKey, screenKeyForVisit(visit), visit.screen.name, scorecard)) {
        return false;
      }
      return visit.spans.some((span) => snapshot.tables.libraries[span.libIdx]?.lib === item.lib);
    });
  }

  if (item.category === 'startup') {
    if (!selectedRow) return false;
    return snapshot.streams.appStartups.some((run) => {
      if (!run.activity) return false;
      const simpleName = run.activity.split('.').pop() ?? run.activity;
      return (
        run.activity === selectedRow.className ||
        run.activity === selectedRow.name ||
        simpleName === selectedRow.name
      );
    });
  }

  if (item.category === 'strict_mode') {
    return snapshot.streams.strictMode.some((sm) =>
      matchesScreenFilter(selectedScreenKey, null, sm.screen, scorecard),
    );
  }

  // Session-wide unscoped findings (e.g. session:crashes, session:transaction-too-large) do not
  // belong to a single screen filter.
  return false;
}

function inferVisitBottleneckKinds(
  item: ReportBottleneck,
  visit: ReportVisitEntry,
  snapshot: ReportSnapshotV1,
): ReadonlySet<ReportLibraryKind> {
  const kinds = new Set<ReportLibraryKind>();

  if (item.category === 'inflation') {
    const screenInflates = snapshot.streams.inflates.filter(
      (inf) => !inf.nested && inf.screen === visit.screen.name,
    );
    const visitInflates = screenInflates.filter((inf) => isTsInVisit(inf.ts, visit));
    const source = visitInflates.length > 0 ? visitInflates : screenInflates;
    for (const inf of source) {
      kinds.add(inf.library ? 'androidx' : 'app');
    }
    for (const span of visit.spans) {
      if (span.kind !== 'inflate') continue;
      const entry = snapshot.tables.libraries[span.libIdx];
      if (entry) kinds.add(entry.kind);
    }
    if (kinds.size === 0) kinds.add('app');
    return kinds;
  }

  if (item.category === 'db') {
    for (const span of visit.spans) {
      if (span.kind !== 'db') continue;
      const entry = snapshot.tables.libraries[span.libIdx];
      if (entry) kinds.add(entry.kind);
    }
    if (kinds.size === 0) kinds.add('androidx');
    return kinds;
  }

  if (item.category === 'network') {
    const linkedIds = new Set<number>();
    for (const span of visit.spans) {
      if (span.refHttp !== undefined) linkedIds.add(span.refHttp);
      if (span.kind === 'api') {
        const entry = snapshot.tables.libraries[span.libIdx];
        if (entry) kinds.add(entry.kind);
      }
    }
    for (const http of snapshot.streams.http) {
      if (linkedIds.has(http.id) || (http.screen === visit.screen.name && isTsInVisit(http.ts, visit))) {
        kinds.add(classifyLibString(http.lib ?? 'okhttp3', snapshot));
      }
    }
    if (kinds.size === 0) kinds.add('third_party');
    return kinds;
  }

  if (
    item.category === 'main_thread_blocked' ||
    item.category === 'jank' ||
    item.category === 'time_to_ready'
  ) {
    for (const span of visit.spans) {
      if (span.thread !== 'main') continue;
      if (span.kind !== 'api' && (span.async === true || span.kind === 'image')) continue;
      const entry = snapshot.tables.libraries[span.libIdx];
      if (entry) kinds.add(entry.kind);
    }
    for (const topLib of visit.summary.topLibraries.libraries) {
      kinds.add(classifyLibString(topLib.lib, snapshot));
    }
    if (kinds.size === 0) kinds.add('app');
    return kinds;
  }

  kinds.add('app');
  return kinds;
}

function bottleneckMatchesAttribution(
  item: ReportBottleneck,
  snapshot: ReportSnapshotV1,
  attrFilter: AttributionFilter,
): boolean {
  if (attrFilter === 'all') return true;
  if (item.lib != null && item.lib.length > 0) {
    return matchesAttributionKind(attrFilter, classifyLibString(item.lib, snapshot));
  }
  if (item.category === 'third_party_sdk') {
    return attrFilter === 'third_party';
  }
  if (item.visitId != null) {
    const visit = snapshot.visits.find((v) => v.id === item.visitId);
    if (visit) {
      return inferVisitBottleneckKinds(item, visit, snapshot).has(attrFilter);
    }
  }
  // Session-only app findings (crash, saved_state, startup, strict_mode, gc, memory) belong to 'app'.
  return attrFilter === 'app';
}

/** Filters ranked Top Impact Bottlenecks by screen and attribution filter. */
export function filterBottlenecks(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
  attrFilter: AttributionFilter,
): readonly ReportBottleneck[] {
  return snapshot.aggregates.bottlenecks.filter(
    (item) =>
      bottleneckMatchesScreen(item, snapshot, selectedScreenKey) &&
      bottleneckMatchesAttribution(item, snapshot, attrFilter),
  );
}

/**
 * Computes proportional main-thread time attribution segments and filtered Top Expensive Libraries.
 * When a specific screen is selected, derives per-screen library self-time directly from matching
 * visits' compact spans (falling back to session-wide `aggregates.byLibrary` if visits have no spans).
 */
export function computeAttributionBreakdown(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
  attrFilter: AttributionFilter,
): AttributionSummary {
  const scorecard = snapshot.aggregates.byScreen;
  let sourceLibraries: ReportLibraryAttributionRow[] = snapshot.aggregates.byLibrary;

  if (selectedScreenKey !== null) {
    const matchingVisits = snapshot.visits.filter((visit) =>
      matchesScreenFilter(selectedScreenKey, screenKeyForVisit(visit), visit.screen.name, scorecard),
    );
    const byLib = new Map<string, ReportLibraryAttributionRow>();
    let totalSelf = 0;

    for (const visit of matchingVisits) {
      for (const span of visit.spans) {
        if (span.thread !== 'main') continue;
        if (span.kind !== 'api' && (span.async === true || span.kind === 'image')) continue;
        const entry = snapshot.tables.libraries[span.libIdx];
        const lib = entry?.lib ?? 'unknown';
        let row = byLib.get(lib);
        if (!row) {
          row = {
            lib,
            displayName: entry?.displayName ?? shortLibraryName(lib),
            kind: entry?.kind ?? 'third_party',
            thirdParty: entry?.thirdParty ?? true,
            mainThreadSelfMs: 0,
            sharePercent: 0,
            mainThreadInclusiveMs: 0,
            spanCount: 0,
            asyncWallMs: 0,
            httpCount: 0,
            httpErrorCount: 0,
            httpFailedCount: 0,
            httpTotalDurationMs: 0,
            httpTotalBytes: 0,
            dbQueryCount: 0,
            dbTotalMs: 0,
            inflateCount: 0,
            inflateMs: 0,
            screens: [visit.screen.name],
          };
          byLib.set(lib, row);
        }
        row.mainThreadSelfMs += span.selfMs;
        row.mainThreadInclusiveMs += span.durationMs;
        row.spanCount += 1;
        if (span.kind === 'db') {
          row.dbQueryCount += 1;
          row.dbTotalMs += span.durationMs;
        }
        if (span.kind === 'inflate') {
          row.inflateCount += 1;
          row.inflateMs += span.durationMs;
        }
        totalSelf += span.selfMs;
      }
    }

    if (byLib.size > 0) {
      sourceLibraries = [...byLib.values()]
        .map((row) => ({
          ...row,
          sharePercent: totalSelf > 0 ? (row.mainThreadSelfMs / totalSelf) * 100 : 0,
        }))
        .sort((a, b) => b.mainThreadSelfMs - a.mainThreadSelfMs || b.spanCount - a.spanCount);
    } else {
      const selectedRow = findSelectedScreenRow(snapshot, selectedScreenKey);
      if (selectedRow) {
        sourceLibraries = snapshot.aggregates.byLibrary.filter((row) =>
          row.screens.includes(selectedRow.name),
        );
      }
    }
  }

  let thirdPartyMs = 0;
  let appMs = 0;
  let androidxMs = 0;

  for (const row of sourceLibraries) {
    if (row.kind === 'app') appMs += row.mainThreadSelfMs;
    else if (row.kind === 'androidx') androidxMs += row.mainThreadSelfMs;
    else thirdPartyMs += row.mainThreadSelfMs;
  }

  const totalMs = thirdPartyMs + appMs + androidxMs;
  const segments: AttributionSegment[] = [
    {
      id: 'third_party',
      label: '3rd-Party SDK',
      ms: thirdPartyMs,
      sharePercent: totalMs > 0 ? (thirdPartyMs / totalMs) * 100 : 0,
      colorVar: 'var(--rpt-cat-sdk)',
    },
    {
      id: 'app',
      label: 'App code',
      ms: appMs,
      sharePercent: totalMs > 0 ? (appMs / totalMs) * 100 : 0,
      colorVar: 'var(--rpt-cat-app)',
    },
    {
      id: 'androidx',
      label: 'AndroidX',
      ms: androidxMs,
      sharePercent: totalMs > 0 ? (androidxMs / totalMs) * 100 : 0,
      colorVar: 'var(--rpt-cat-androidx)',
    },
  ];

  const libraries = sourceLibraries
    .filter((row) => matchesAttributionKind(attrFilter, row.kind))
    .slice(0, 12);

  return {
    totalMs,
    segments,
    libraries,
    fallbackToStalls: totalMs === 0 && snapshot.aggregates.kpis.totalStallMs > 0,
  };
}

/** Selects the best matching visit for the Flame View given screen filter and preferred visit ID. */
export function selectVisitForFlame(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
  preferredVisitId: number | null,
): {
  readonly activeVisit: ReportVisitEntry | null;
  readonly matchingVisits: readonly ReportVisitEntry[];
} {
  const scorecard = snapshot.aggregates.byScreen;
  const matchingVisits =
    selectedScreenKey === null
      ? snapshot.visits
      : snapshot.visits.filter((v) =>
          matchesScreenFilter(selectedScreenKey, screenKeyForVisit(v), v.screen.name, scorecard),
        );

  if (matchingVisits.length === 0) {
    return { activeVisit: null, matchingVisits: [] };
  }

  if (preferredVisitId !== null) {
    const exact = matchingVisits.find((v) => v.id === preferredVisitId);
    if (exact) return { activeVisit: exact, matchingVisits };
  }

  // Pick the most impactful visit (preferring visits with spans, highest blockedMs, then jank, then duration).
  let best = matchingVisits[0]!;
  let bestScore = -1;
  for (const visit of matchingVisits) {
    const hasSpansBoost = visit.spans.length > 0 ? 1_000_000 : 0;
    const score =
      hasSpansBoost +
      visit.summary.mainThreadBlocked.blockedMs * 10 +
      (visit.summary.jank.jankPercent ?? 0) * 100 +
      visit.durationMs * 0.01;
    if (score > bestScore) {
      bestScore = score;
      best = visit;
    }
  }
  return { activeVisit: best, matchingVisits };
}

const STARTUP_PHASE_LABELS: Readonly<Record<AppStartupPhaseKind, string>> = {
  process_init: 'Process fork & init',
  content_providers: 'ContentProviders',
  application_on_create: 'Application.onCreate',
  providers_and_app: 'Providers & Application',
  activity_launch: 'Activity launch',
  activity_on_create: 'First Activity.onCreate',
  first_frame: 'First Frame Draw',
  to_fully_drawn: 'Post-TTID to Fully Drawn',
};

/** Builds the 4 Supporting Evidence tables filtered by screen and attribution. */
export function buildEvidenceSets(
  snapshot: ReportSnapshotV1,
  selectedScreenKey: string | null,
  attrFilter: AttributionFilter,
): ReportEvidenceSets {
  const scorecard = snapshot.aggregates.byScreen;

  // 1. Stall Offenders (stalls grouped by origin + StrictMode violations)
  const stallMap = new Map<string, StallEvidenceRow>();
  for (const stall of snapshot.streams.stalls) {
    if (!matchesScreenFilter(selectedScreenKey, null, stall.screen, scorecard)) continue;
    const originInfo = stallOrigin(stall);
    const screenName = stall.screen ?? 'Background / unknown';
    const firstFrame = stall.frames[0];
    const lineInfo = firstFrame
      ? `${firstFrame.file ?? firstFrame.className.split('.').pop() ?? firstFrame.className}${firstFrame.line !== null && firstFrame.line > 0 ? `:${firstFrame.line}` : ''}`
      : originInfo.label;
    const key = `stall|${originInfo.label}|${lineInfo}|${screenName}`;
    const existing = stallMap.get(key);
    if (existing) {
      stallMap.set(key, {
        ...existing,
        count: existing.count + 1,
        totalMs: existing.totalMs + stall.durationMs,
        maxMs: Math.max(existing.maxMs, stall.durationMs),
        debuggerAttached: existing.debuggerAttached || stall.debugger,
      });
    } else {
      stallMap.set(key, {
        id: key,
        kind: 'stall',
        origin: originInfo.label,
        detail: lineInfo,
        screen: screenName,
        count: 1,
        totalMs: stall.durationMs,
        maxMs: stall.durationMs,
        debuggerAttached: stall.debugger,
      });
    }
  }
  for (const sm of snapshot.streams.strictMode) {
    if (!matchesScreenFilter(selectedScreenKey, null, sm.screen, scorecard)) continue;
    const screenName = sm.screen ?? 'Background / unknown';
    const key = `strict|${sm.violation}|${screenName}|${sm.ts}`;
    stallMap.set(key, {
      id: key,
      kind: 'strict_mode',
      origin: `StrictMode (${sm.policy})`,
      detail: `${sm.violation}${sm.message ? ` — ${sm.message}` : ''}`,
      screen: screenName,
      count: sm.count,
      totalMs: 0,
      maxMs: 0,
      debuggerAttached: false,
    });
  }
  const stalls = [...stallMap.values()].sort(
    (a, b) => b.totalMs - a.totalMs || b.count - a.count || a.origin.localeCompare(b.origin),
  );

  // 2. Slow HTTP & DB
  const network: NetworkDbEvidenceRow[] = [];
  for (const http of snapshot.streams.http) {
    if (!matchesScreenFilter(selectedScreenKey, null, http.screen, scorecard)) continue;
    const lib = http.lib ?? 'okhttp3';
    const libKind = classifyLibString(lib, snapshot);
    if (!matchesAttributionKind(attrFilter, libKind)) continue;
    const isError = Boolean(http.error) || (http.status !== null && http.status >= 400);
    const statusLabel = http.error
      ? `ERR · ${http.error.kind}`
      : http.status !== null
        ? `${http.status}`
        : http.state;
    let displayTarget = `${http.method} ${http.url}`;
    try {
      const parsed = new URL(http.url);
      displayTarget = `${http.method} ${parsed.pathname}${parsed.search}`;
    } catch {
      // Keep redacted URL as-is.
    }
    network.push({
      id: `http-${http.id}`,
      kind: 'http',
      target: displayTarget,
      lib: shortLibraryName(lib),
      libKind,
      screen: http.screen ?? 'Background',
      statusLabel,
      isError,
      durationMs: http.durationMs ?? 0,
      mainThreadNote: 'Async HTTP',
      mainThreadMs: 0,
    });
  }

  for (const visit of snapshot.visits) {
    if (!matchesScreenFilter(selectedScreenKey, screenKeyForVisit(visit), visit.screen.name, scorecard)) {
      continue;
    }
    for (const span of visit.spans) {
      if (span.kind !== 'db') continue;
      const libEntry = snapshot.tables.libraries[span.libIdx];
      const libKind = libEntry?.kind ?? 'androidx';
      if (!matchesAttributionKind(attrFilter, libKind)) continue;
      const label = snapshot.tables.labels[span.nameIdx] ?? 'SQLite query';
      const isMain = span.thread === 'main';
      network.push({
        id: `db-${visit.id}-${span.seqId}`,
        kind: 'db',
        target: label,
        lib: libEntry?.displayName ?? 'SQLite / Room',
        libKind,
        screen: visit.screen.name,
        statusLabel: isMain ? 'Main-thread DB' : `Background DB (tid ${span.thread})`,
        isError: isMain && span.durationMs >= 16,
        durationMs: span.durationMs,
        mainThreadNote: isMain ? `Sync (${formatMsCompact(span.durationMs)})` : 'Background',
        mainThreadMs: isMain ? span.durationMs : 0,
      });
    }
  }
  network.sort(
    (a, b) =>
      Number(b.isError) - Number(a.isError) || b.mainThreadMs - a.mainThreadMs || b.durationMs - a.durationMs,
  );

  // 3. Layout Inflations (exclude nested to avoid double-counting)
  const layoutMap = new Map<string, LayoutEvidenceRow>();
  for (const inf of snapshot.streams.inflates) {
    if (inf.nested) continue;
    if (!matchesScreenFilter(selectedScreenKey, null, inf.screen, scorecard)) continue;
    const layoutKind: ReportLibraryKind = inf.library ? 'androidx' : 'app';
    if (attrFilter !== 'all' && !matchesAttributionKind(attrFilter, layoutKind)) continue;
    const layoutName = inf.layout ? `${inf.layout}.xml` : (inf.label ?? 'Unknown layout');
    const screenName = inf.screen ?? 'Unknown screen';
    const key = `${layoutName}|${screenName}`;
    const existing = layoutMap.get(key);
    if (existing) {
      layoutMap.set(key, {
        ...existing,
        count: existing.count + inf.count,
        totalMs: existing.totalMs + inf.totalMs,
        maxMs: Math.max(existing.maxMs, inf.maxMs),
        views: Math.max(existing.views, inf.views),
      });
    } else {
      layoutMap.set(key, {
        id: key,
        layout: layoutName,
        screen: screenName,
        count: inf.count,
        totalMs: inf.totalMs,
        maxMs: inf.maxMs,
        views: inf.views,
        isLibrary: inf.library,
      });
    }
  }
  const layouts = [...layoutMap.values()].sort((a, b) => b.totalMs - a.totalMs || b.maxMs - a.maxMs);

  // 4. Startup Phases
  const startup: StartupEvidenceRow[] = [];
  for (const run of snapshot.streams.appStartups) {
    const baseTtid = run.ttidMs ?? 0;
    if (run.phases.length > 0) {
      for (let i = 0; i < run.phases.length; i++) {
        const phase = run.phases[i]!;
        const share =
          baseTtid > 0 && phase.kind !== 'to_fully_drawn'
            ? `${((phase.durationMs / baseTtid) * 100).toFixed(1)}%`
            : phase.kind === 'to_fully_drawn'
              ? '+TTFD'
              : EMPTY;
        startup.push({
          id: `startup-${run.id}-phase-${i}`,
          phase: STARTUP_PHASE_LABELS[phase.kind] ?? phase.kind,
          launchType: run.type,
          source: run.source,
          durationMs: phase.durationMs,
          shareLabel: share,
          notes: `${run.activity ? run.activity.split('.').pop() : 'App launch'} · offset +${formatMsCompact(phase.startMs)}`,
        });
      }
    }
    if (run.ttidMs !== null) {
      startup.push({
        id: `startup-${run.id}-ttid`,
        phase: 'First Frame Rendered (TTID)',
        launchType: run.type,
        source: run.source,
        durationMs: run.ttidMs,
        shareLabel: '100% TTID',
        notes: `${run.type.toUpperCase()} launch · ${run.activity ? run.activity.split('.').pop() : 'Main activity'}`,
      });
    }
    if (run.ttfdMs !== null) {
      const delta = run.ttidMs !== null ? run.ttfdMs - run.ttidMs : null;
      startup.push({
        id: `startup-${run.id}-ttfd`,
        phase: 'reportFullyDrawn() (TTFD)',
        launchType: run.type,
        source: run.source,
        durationMs: run.ttfdMs,
        shareLabel: delta !== null && delta >= 0 ? `+${formatMsCompact(delta)}` : 'TTFD',
        notes: `${run.source.toUpperCase()} startup · ${run.classificationSource}`,
      });
    }
  }

  return {
    stalls,
    network: network.slice(0, 200),
    layouts,
    startup,
  };
}

/** Builds aligned uPlot time-series arrays (in epoch seconds) for the Session Overview charts. */
export function buildSessionChartSeries(snapshot: ReportSnapshotV1): SessionChartSeries {
  const { frames, cpu, memory, screens, stalls } = snapshot.streams;
  const allTs = new Set<number>();
  for (const f of frames) allTs.add(f.ts);
  for (const c of cpu) allTs.add(c.ts);
  for (const m of memory) allTs.add(m.ts);

  const sortedTs = [...allTs].sort((a, b) => a - b);
  const frameByTs = new Map(frames.map((f) => [f.ts, f]));
  const cpuByTs = new Map(cpu.map((c) => [c.ts, c]));
  const memByTs = new Map(memory.map((m) => [m.ts, m]));

  const timestampsSec: number[] = [];
  const p90FrameMs: (number | null)[] = [];
  const jankPct: (number | null)[] = [];
  const cpuPct: (number | null)[] = [];
  const pssMb: (number | null)[] = [];

  for (const ts of sortedTs) {
    timestampsSec.push(ts / 1000);
    const f = frameByTs.get(ts);
    p90FrameMs.push(f ? f.p90Ms : null);
    jankPct.push(f && f.frameCount > 0 ? (f.jankCount / f.frameCount) * 100 : null);
    const c = cpuByTs.get(ts);
    cpuPct.push(c ? c.percent : null);
    const m = memByTs.get(ts);
    pssMb.push(m ? kbToMb(m.totalPssKb) : null);
  }

  const startTs = sortedTs[0] ?? snapshot.windowStartTs;
  const endTs = sortedTs[sortedTs.length - 1] ?? snapshot.windowEndTs;

  const screenBands = screens
    .filter((s) => s.screen !== null)
    .map((s) => ({
      startSec: s.start / 1000,
      endSec: (s.end ?? endTs) / 1000,
      name: s.screen!.name,
    }));

  const stallMarks = stalls.map((s) => ({
    tsSec: s.ts / 1000,
    durationMs: s.durationMs,
    screen: s.screen,
  }));

  return {
    startTs,
    endTs,
    timestampsSec,
    p90FrameMs,
    jankPct,
    cpuPct,
    pssMb,
    frameIntervalMs: snapshot.aggregates.kpis.frameIntervalMs ?? 16.67,
    screenBands,
    stallMarks,
  };
}
