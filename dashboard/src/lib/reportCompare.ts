/**
 * Pure presentation and aggregation helpers for Before vs After Profiling Report comparison (#140).
 *
 * Dependency-free (types + pure helpers from `@lionscope/protocol/report`) so it runs under strict
 * `default-src 'self'` CSP and unit-tests deterministically without DOM or network state.
 */
import type {
  LibraryDiffRow,
  MetricDelta,
  MetricDirection,
  ReportDiff,
  ReportDiffVerdict,
  ReportLibraryAttributionRow,
  ReportLibraryKind,
  ReportSnapshotV1,
} from '@lionscope/protocol/report';
import { EMPTY, formatBlockMs, formatFixed, formatInteger, formatMb } from './format.ts';
import { formatMsCompact } from './screenVisits.ts';

export type CompareEvidenceLevel = 'Measured' | 'Sampled' | 'Unavailable';

export type CompareDeltaUnit = 'pp' | 'ms' | 'blockMs' | 'fps' | 'mb' | 'count';

export interface CompareKpiCard {
  readonly id: 'jank' | 'p90' | 'fps' | 'startup' | 'stalls' | 'mainThread' | 'memory' | 'cpu';
  readonly label: string;
  readonly delta: MetricDelta;
  readonly primaryDeltaText: string;
  readonly percentText: string | null;
  readonly beforeAfterText: string;
  readonly subtext: string;
  readonly direction: MetricDirection;
  readonly evidence: CompareEvidenceLevel;
  readonly tooltip: string;
}

export interface CompareAttributionBucket {
  readonly id: 'third_party' | 'app' | 'androidx';
  readonly label: string;
  readonly colorVar: string;
  readonly beforeMs: number;
  readonly afterMs: number;
  readonly beforeSharePercent: number;
  readonly afterSharePercent: number;
  readonly deltaMs: number;
  readonly deltaPp: number;
}

export interface CompareAttributionSummary {
  readonly hasData: boolean;
  readonly beforeTotalMs: number;
  readonly afterTotalMs: number;
  readonly buckets: readonly CompareAttributionBucket[];
  readonly thirdPartyShareDeltaPp: MetricDelta;
  readonly topMovers: readonly LibraryDiffRow[];
}

export function formatCompareValue(value: number | null, unit: CompareDeltaUnit): string {
  if (value === null || !Number.isFinite(value)) return EMPTY;
  switch (unit) {
    case 'pp':
      return `${formatFixed(value, 1)}%`;
    case 'ms':
      return `${formatFixed(value, 1)} ms`;
    case 'blockMs':
      return formatBlockMs(value);
    case 'fps':
      return `${formatFixed(value, 1)} FPS`;
    case 'mb':
      return `${formatMb(value)} MB`;
    case 'count':
      return formatInteger(value);
  }
}

export function formatSignedCompareDelta(delta: number | null, unit: CompareDeltaUnit): string {
  if (delta === null || !Number.isFinite(delta)) return EMPTY;
  if (delta === 0) {
    switch (unit) {
      case 'pp':
        return '0.0 pp';
      case 'ms':
      case 'blockMs':
        return '0 ms';
      case 'fps':
        return '0.0 FPS';
      case 'mb':
        return '0 MB';
      case 'count':
        return '0';
    }
  }
  const sign = delta > 0 ? '+' : '-';
  const abs = Math.abs(delta);
  switch (unit) {
    case 'pp':
      return `${sign}${abs.toFixed(1)} pp`;
    case 'ms':
      return `${sign}${abs >= 100 ? Math.round(abs).toLocaleString('en-US') : abs.toFixed(1)} ms`;
    case 'blockMs':
      return `${sign}${formatBlockMs(abs)}`;
    case 'fps':
      return `${sign}${abs.toFixed(1)} FPS`;
    case 'mb':
      return `${sign}${formatMb(abs)} MB`;
    case 'count':
      return `${sign}${Math.round(abs).toLocaleString('en-US')}`;
  }
}

export function formatSignedPercent(deltaPercent: number | null): string | null {
  if (deltaPercent === null || !Number.isFinite(deltaPercent)) return null;
  if (Math.abs(deltaPercent) < 0.05) return '0%';
  const sign = deltaPercent > 0 ? '+' : '-';
  return `${sign}${Math.abs(deltaPercent).toFixed(1)}%`;
}

export function directionBadgeLabel(direction: MetricDirection): string {
  switch (direction) {
    case 'improved':
      return 'Improved';
    case 'regressed':
      return 'Regressed';
    case 'unchanged':
      return 'Unchanged';
    case 'unavailable':
      return 'Unavailable';
  }
}

export function verdictBadgeLabel(verdict: ReportDiffVerdict): string {
  switch (verdict) {
    case 'improved':
      return 'Improved';
    case 'regressed':
      return 'Regressed';
    case 'mixed':
      return 'Mixed';
    case 'unchanged':
      return 'Unchanged';
    case 'inconclusive':
      return 'Inconclusive';
  }
}

export function libraryOwnershipLabel(kind: ReportLibraryKind): string {
  if (kind === 'app') return 'App code';
  if (kind === 'androidx') return 'AndroidX';
  return '3rd-Party SDK';
}

export function formatCompactCompareRange(
  before: number | null,
  after: number | null,
  unit: CompareDeltaUnit,
): string {
  return `${formatCompareValue(before, unit)} → ${formatCompareValue(after, unit)}`;
}

function resolveStartupEvidence(
  before: ReportSnapshotV1,
  after: ReportSnapshotV1,
  delta: MetricDelta,
): CompareEvidenceLevel {
  if (delta.direction === 'unavailable') return 'Unavailable';
  const beforeHasSdk = before.aggregates.startup?.bySource.sdk != null;
  const afterHasSdk = after.aggregates.startup?.bySource.sdk != null;
  return beforeHasSdk && afterHasSdk ? 'Measured' : 'Sampled';
}

function buildDeltaHeadline(delta: MetricDelta, unit: CompareDeltaUnit): string {
  if (delta.direction === 'unavailable') return EMPTY;
  if (delta.delta === 0) return 'No change';
  return formatSignedCompareDelta(delta.delta, unit);
}

/**
 * Builds the 8 Executive Comparison KPI Delta cards directly from `diffReportSnapshots(before, after)`.
 * Honors every `MetricDelta` direction, polarity, and deadband noise floor computed by the diff engine.
 */
export function buildCompareKpiCards(
  before: ReportSnapshotV1,
  after: ReportSnapshotV1,
  diff: ReportDiff,
): CompareKpiCard[] {
  const { kpis } = diff;

  const jank = kpis.jankPercent;
  const p90 = kpis.p90FrameMs;
  const fps = kpis.meanFps;
  const ttid = kpis.coldStartTtidMedianMs;
  const stalls = kpis.totalStallMs;
  const stallCount = kpis.stallCount;
  const mainThread = kpis.mainThreadSelfMs;
  const memory = kpis.peakPssMb;
  const cpu = kpis.meanCpuPercent;

  const jankSub =
    jank.direction === 'unavailable'
      ? 'Frame jank unavailable on at least one capture'
      : jank.direction === 'unchanged' && jank.delta !== 0
        ? 'Within ±0.5 pp noise floor'
        : `Jank frames: ${formatCompactCompareRange(kpis.jankFrames.before, kpis.jankFrames.after, 'count')}`;

  const p90Sub =
    p90.direction === 'unavailable'
      ? 'Frame p90 unavailable on at least one capture'
      : p90.direction === 'unchanged' && p90.delta !== 0
        ? 'Within ±1.0 ms / 5% noise floor'
        : `p99: ${formatCompactCompareRange(kpis.p99FrameMs.before, kpis.p99FrameMs.after, 'ms')}`;

  const fpsSub =
    fps.direction === 'unavailable'
      ? 'FPS unavailable on at least one capture'
      : fps.direction === 'unchanged' && fps.delta !== 0
        ? 'Within ±1.0 FPS / 3% noise floor'
        : `Higher is better · ${formatCompactCompareRange(kpis.renderedFrames.before, kpis.renderedFrames.after, 'count')} frames`;

  const ttidSub =
    ttid.direction === 'unavailable'
      ? 'Capture a cold launch in both sessions to compare TTID'
      : ttid.direction === 'unchanged' && ttid.delta !== 0
        ? 'Within ±5.0 ms / 5% noise floor'
        : kpis.coldStartTtfdMedianMs.direction !== 'unavailable'
          ? `TTFD: ${formatCompactCompareRange(kpis.coldStartTtfdMedianMs.before, kpis.coldStartTtfdMedianMs.after, 'blockMs')}`
          : 'Cold-start median Time to Initial Display';

  const stallsHaveSdk =
    (before.environment.sdkConnected || before.environment.deviceProtocolVersion !== null) &&
    (after.environment.sdkConnected || after.environment.deviceProtocolVersion !== null);
  const stallsEvidence: CompareEvidenceLevel =
    stalls.direction === 'unavailable' || !stallsHaveSdk ? 'Unavailable' : 'Sampled';
  const stallsSub = !stallsHaveSdk
    ? 'Watchdog stalls require the debug SDK in both captures'
    : stalls.direction === 'unchanged' && stalls.delta !== 0
      ? `Within ±5 ms floor · Stalls: ${formatCompactCompareRange(stallCount.before, stallCount.after, 'count')}`
      : `Stall events: ${formatCompactCompareRange(stallCount.before, stallCount.after, 'count')} (${formatSignedCompareDelta(stallCount.delta, 'count')})`;

  const mainThreadSub =
    mainThread.direction === 'unavailable'
      ? 'Requires protocol 16 span attribution in both captures'
      : diff.libraries.thirdPartyMainThreadShareDeltaPp.direction !== 'unavailable'
        ? `3rd-Party share: ${formatSignedCompareDelta(diff.libraries.thirdPartyMainThreadShareDeltaPp.delta, 'pp')}`
        : 'Measured main-thread span self time';

  const memorySub =
    memory.direction === 'unavailable'
      ? 'Memory PSS unavailable on at least one capture'
      : memory.direction === 'unchanged' && memory.delta !== 0
        ? 'Within ±2.0 MB / 5% noise floor'
        : `Mean PSS: ${formatCompactCompareRange(kpis.meanPssMb.before, kpis.meanPssMb.after, 'mb')}`;

  const cpuSub =
    cpu.direction === 'unavailable'
      ? 'CPU samples unavailable on at least one capture'
      : cpu.direction === 'unchanged' && cpu.delta !== 0
        ? 'Within ±0.5 pp / 5% noise floor'
        : `Peak CPU: ${formatCompactCompareRange(kpis.peakCpuPercent.before, kpis.peakCpuPercent.after, 'pp')}`;

  return [
    {
      id: 'jank',
      label: 'Jank Rate',
      delta: jank,
      primaryDeltaText: buildDeltaHeadline(jank, 'pp'),
      percentText: formatSignedPercent(jank.deltaPercent),
      beforeAfterText: formatCompactCompareRange(jank.before, jank.after, 'pp'),
      subtext: jankSub,
      direction: jank.direction,
      evidence: jank.direction === 'unavailable' ? 'Unavailable' : 'Measured',
      tooltip:
        'Percentage of rendered frames missing the display deadline. Lower is better; deadband floor ±0.5 pp (soft cap 2.0 pp / 5%).',
    },
    {
      id: 'p90',
      label: 'Frame p90',
      delta: p90,
      primaryDeltaText: buildDeltaHeadline(p90, 'ms'),
      percentText: formatSignedPercent(p90.deltaPercent),
      beforeAfterText: formatCompactCompareRange(p90.before, p90.after, 'ms'),
      subtext: p90Sub,
      direction: p90.direction,
      evidence: p90.direction === 'unavailable' ? 'Unavailable' : 'Measured',
      tooltip:
        '90th-percentile frame build duration across the session. Lower is better; deadband floor ±1.0 ms (soft cap 5.0 ms / 5%).',
    },
    {
      id: 'fps',
      label: 'Mean FPS',
      delta: fps,
      primaryDeltaText: buildDeltaHeadline(fps, 'fps'),
      percentText: formatSignedPercent(fps.deltaPercent),
      beforeAfterText: formatCompactCompareRange(fps.before, fps.after, 'fps'),
      subtext: fpsSub,
      direction: fps.direction,
      evidence: fps.direction === 'unavailable' ? 'Unavailable' : 'Measured',
      tooltip:
        'Average frames rendered per second. Higher is better; deadband floor ±1.0 FPS (soft cap 3.0 FPS / 3%).',
    },
    {
      id: 'startup',
      label: 'Cold Startup TTID',
      delta: ttid,
      primaryDeltaText: buildDeltaHeadline(ttid, 'blockMs'),
      percentText: formatSignedPercent(ttid.deltaPercent),
      beforeAfterText:
        ttid.before !== null || ttid.after !== null
          ? `${ttid.before !== null ? formatMsCompact(ttid.before) : EMPTY} → ${ttid.after !== null ? formatMsCompact(ttid.after) : EMPTY}`
          : `${EMPTY} → ${EMPTY}`,
      subtext: ttidSub,
      direction: ttid.direction,
      evidence: resolveStartupEvidence(before, after, ttid),
      tooltip:
        'Median cold-start Time to Initial Display. Lower is better; deadband floor ±5.0 ms (soft cap 25.0 ms / 5%).',
    },
    {
      id: 'stalls',
      label: 'Main-Thread Stalls',
      delta: stalls,
      primaryDeltaText: stallsHaveSdk ? buildDeltaHeadline(stalls, 'blockMs') : EMPTY,
      percentText: stallsHaveSdk ? formatSignedPercent(stalls.deltaPercent) : null,
      beforeAfterText: stallsHaveSdk
        ? formatCompactCompareRange(stalls.before, stalls.after, 'blockMs')
        : `${EMPTY} → ${EMPTY}`,
      subtext: stallsSub,
      direction: stallsHaveSdk ? stalls.direction : 'unavailable',
      evidence: stallsEvidence,
      tooltip:
        'Total watchdog-sampled main-thread stall duration. Lower is better; deadband floor ±5.0 ms (stall count has zero deadband).',
    },
    {
      id: 'mainThread',
      label: 'Main-Thread Self',
      delta: mainThread,
      primaryDeltaText: buildDeltaHeadline(mainThread, 'blockMs'),
      percentText: formatSignedPercent(mainThread.deltaPercent),
      beforeAfterText: formatCompactCompareRange(mainThread.before, mainThread.after, 'blockMs'),
      subtext: mainThreadSub,
      direction: mainThread.direction,
      evidence: mainThread.direction === 'unavailable' ? 'Unavailable' : 'Measured',
      tooltip:
        'Measured main-thread self time across Protocol 16 spans. Lower is better; deadband floor ±1.0 ms (soft cap 5.0 ms / 5%).',
    },
    {
      id: 'memory',
      label: 'Peak Memory (PSS)',
      delta: memory,
      primaryDeltaText: buildDeltaHeadline(memory, 'mb'),
      percentText: formatSignedPercent(memory.deltaPercent),
      beforeAfterText: formatCompactCompareRange(memory.before, memory.after, 'mb'),
      subtext: memorySub,
      direction: memory.direction,
      evidence: memory.direction === 'unavailable' ? 'Unavailable' : 'Sampled',
      tooltip:
        'Peak proportional set size sampled via dumpsys meminfo. Lower is better; deadband floor ±2.0 MB (soft cap 16.0 MB / 5%).',
    },
    {
      id: 'cpu',
      label: 'Mean CPU',
      delta: cpu,
      primaryDeltaText: buildDeltaHeadline(cpu, 'pp'),
      percentText: formatSignedPercent(cpu.deltaPercent),
      beforeAfterText: formatCompactCompareRange(cpu.before, cpu.after, 'pp'),
      subtext: cpuSub,
      direction: cpu.direction,
      evidence: cpu.direction === 'unavailable' ? 'Unavailable' : 'Sampled',
      tooltip:
        'Mean app CPU utilization sampled from /proc/<pid>/stat. Lower is better; deadband floor ±0.5 pp (soft cap 2.0 pp / 5%).',
    },
  ];
}

function sumBucketMs(rows: readonly ReportLibraryAttributionRow[]): {
  third_party: number;
  app: number;
  androidx: number;
  total: number;
} {
  let thirdParty = 0;
  let app = 0;
  let androidx = 0;
  for (const row of rows) {
    if (row.kind === 'app') app += row.mainThreadSelfMs;
    else if (row.kind === 'androidx') androidx += row.mainThreadSelfMs;
    else thirdParty += row.mainThreadSelfMs;
  }
  return {
    third_party: thirdParty,
    app,
    androidx,
    total: thirdParty + app + androidx,
  };
}

/**
 * Computes Before vs After main-thread attribution bucket totals, share percentages, exact
 * percentage-point (`pp`) shifts, and the top library share movers.
 */
export function buildAttributionComparison(
  before: ReportSnapshotV1,
  after: ReportSnapshotV1,
  diff: ReportDiff,
): CompareAttributionSummary {
  const bSum = sumBucketMs(before.aggregates.byLibrary);
  const aSum = sumBucketMs(after.aggregates.byLibrary);
  const hasData = bSum.total > 0 || aSum.total > 0;

  const bucketDefs: readonly {
    id: 'third_party' | 'app' | 'androidx';
    label: string;
    colorVar: string;
  }[] = [
    { id: 'third_party', label: '3rd-Party SDK', colorVar: 'var(--rpt-cat-sdk)' },
    { id: 'app', label: 'App code', colorVar: 'var(--rpt-cat-app)' },
    { id: 'androidx', label: 'AndroidX', colorVar: 'var(--rpt-cat-androidx)' },
  ];

  const buckets: CompareAttributionBucket[] = bucketDefs.map((def) => {
    const beforeMs = bSum[def.id];
    const afterMs = aSum[def.id];
    const beforeSharePercent = bSum.total > 0 ? (beforeMs / bSum.total) * 100 : 0;
    const afterSharePercent = aSum.total > 0 ? (afterMs / aSum.total) * 100 : 0;
    return {
      id: def.id,
      label: def.label,
      colorVar: def.colorVar,
      beforeMs,
      afterMs,
      beforeSharePercent,
      afterSharePercent,
      deltaMs: afterMs - beforeMs,
      deltaPp: afterSharePercent - beforeSharePercent,
    };
  });

  // Top library share / main-thread movers (paired first by |pp shift|, fallback to |selfMs| for unpaired)
  const topMovers = [...diff.libraries.rows]
    .sort((a, b) => {
      const aPp =
        a.presence === 'both'
          ? Math.abs(a.metrics.sharePercent.delta ?? 0)
          : Math.abs(a.after?.sharePercent ?? a.before?.sharePercent ?? 0);
      const bPp =
        b.presence === 'both'
          ? Math.abs(b.metrics.sharePercent.delta ?? 0)
          : Math.abs(b.after?.sharePercent ?? b.before?.sharePercent ?? 0);
      if (bPp !== aPp) return bPp - aPp;
      const aMs = Math.abs(
        a.metrics.mainThreadSelfMs.delta ?? a.after?.mainThreadSelfMs ?? a.before?.mainThreadSelfMs ?? 0,
      );
      const bMs = Math.abs(
        b.metrics.mainThreadSelfMs.delta ?? b.after?.mainThreadSelfMs ?? b.before?.mainThreadSelfMs ?? 0,
      );
      if (bMs !== aMs) return bMs - aMs;
      return a.lib.localeCompare(b.lib);
    })
    .slice(0, 6);

  return {
    hasData,
    beforeTotalMs: bSum.total,
    afterTotalMs: aSum.total,
    buckets,
    thirdPartyShareDeltaPp: diff.libraries.thirdPartyMainThreadShareDeltaPp,
    topMovers,
  };
}
