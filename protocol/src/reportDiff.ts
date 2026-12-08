/**
 * Pure, dependency-free Before vs After profiling report diff engine and condition-mismatch detector.
 *
 * Intentionally has ZERO `zod` imports so the browser dashboard can import it via
 * `@lionscope/protocol/report` under a strict `default-src 'self'` CSP.
 */
import type { EmulatorRenderer, Permissions, ScreenKind, SdkOptions } from './wire.ts';
import type { StageShare } from './insights/screens.ts';
import { weightedMedian } from './insights/screens.ts';
import type {
  ReportDataQuality,
  ReportFrameSource,
  ReportKpis,
  ReportLibraryAttributionRow,
  ReportLibraryKind,
  ReportScreenScorecardRow,
  ReportSnapshotV1,
} from './report.ts';

// ---------------------------------------------------------------------------
// Core MetricDelta contract, polarities, and deadband noise floors
// ---------------------------------------------------------------------------

export const METRIC_DIRECTIONS = ['improved', 'regressed', 'unchanged', 'unavailable'] as const;
export type MetricDirection = (typeof METRIC_DIRECTIONS)[number];

export const METRIC_POLARITIES = ['lower_is_better', 'higher_is_better', 'neutral'] as const;
export type MetricPolarity = (typeof METRIC_POLARITIES)[number];

export const DIFF_PRESENCES = ['both', 'before_only', 'after_only'] as const;
export type DiffPresence = (typeof DIFF_PRESENCES)[number];

export const REPORT_DIFF_VERDICTS = ['improved', 'regressed', 'mixed', 'unchanged', 'inconclusive'] as const;
export type ReportDiffVerdict = (typeof REPORT_DIFF_VERDICTS)[number];

/**
 * Two-tier deadband noise floor for a metric unit:
 * - Changes with `|delta| < absThreshold` are always classified as `'unchanged'`.
 * - When `relPercentThreshold > 0` and `deltaPercent !== null`, changes with
 *   `|deltaPercent| < relPercentThreshold` AND `|delta| < softAbsThreshold` are also classified as
 *   `'unchanged'` (while changes with `|delta| >= softAbsThreshold` are never suppressed by
 *   percentage noise alone).
 * - Discrete failure counts set `relPercentThreshold: 0` (disabled) and `absThreshold: 0` so
 *   changes like `100 -> 101` crashes are never hidden as `'unchanged'`.
 */
export interface MetricDeadband {
  readonly absThreshold: number;
  readonly softAbsThreshold: number;
  readonly relPercentThreshold: number;
}

export interface MetricDelta {
  before: number | null;
  after: number | null;
  delta: number | null;
  deltaPercent: number | null;
  direction: MetricDirection;
  polarity: MetricPolarity;
}

export interface MetricSpec {
  readonly polarity: MetricPolarity;
  readonly deadband: MetricDeadband;
}

/** Explicit per-unit deadband noise floors shared across KPIs, screens, and libraries. */
export const METRIC_DEADBANDS = Object.freeze({
  /** Exact comparison with no deadband (used for neutral metrics and discrete failure counts). */
  exact: Object.freeze<MetricDeadband>({
    absThreshold: 0,
    softAbsThreshold: 0,
    relPercentThreshold: 0,
  }),
  /**
   * Discrete failure counts (`crashCount`, `transactionFailureCount`, `httpErrorCount`,
   * `httpFailedCount`, `strictModeCount`, `stallCount`). Relative-% deadband is disabled so
   * `100 -> 101` is never marked `'unchanged'`.
   */
  failureCount: Object.freeze<MetricDeadband>({
    absThreshold: 0,
    softAbsThreshold: 0,
    relPercentThreshold: 0,
  }),
  /** Percentage metrics (jank %, slow %, CPU %, third-party share %): 0.5 pp floor, 2.0 pp soft cap. */
  percent: Object.freeze<MetricDeadband>({
    absThreshold: 0.5,
    softAbsThreshold: 2.0,
    relPercentThreshold: 5,
  }),
  /** Frame, inflate, DB, HTTP, and main-thread self times (ms): 1.0 ms floor, 5.0 ms soft cap. */
  timeMs: Object.freeze<MetricDeadband>({
    absThreshold: 1.0,
    softAbsThreshold: 5.0,
    relPercentThreshold: 5,
  }),
  /** Larger user-facing latencies (startup TTID/TTFD, time-to-ready, stalls): 5.0 ms floor, 25.0 ms soft cap. */
  latencyMs: Object.freeze<MetricDeadband>({
    absThreshold: 5.0,
    softAbsThreshold: 25.0,
    relPercentThreshold: 5,
  }),
  /** Memory metrics (PSS, Java heap, Native heap in MB): 2.0 MB floor, 16.0 MB soft cap. */
  memoryMb: Object.freeze<MetricDeadband>({
    absThreshold: 2.0,
    softAbsThreshold: 16.0,
    relPercentThreshold: 5,
  }),
  /** Frame rate (FPS): 1.0 FPS floor, 3.0 FPS soft cap, 3% relative floor. */
  fps: Object.freeze<MetricDeadband>({
    absThreshold: 1.0,
    softAbsThreshold: 3.0,
    relPercentThreshold: 3,
  }),
  /** Raw jank/slow frame counts: 1 frame floor, 5 frames soft cap, 5% relative floor. */
  frameCount: Object.freeze<MetricDeadband>({
    absThreshold: 1,
    softAbsThreshold: 5,
    relPercentThreshold: 5,
  }),
  /** Saved-state size in bytes: 1 KiB floor, 16 KiB soft cap. */
  bytes: Object.freeze<MetricDeadband>({
    absThreshold: 1_024,
    softAbsThreshold: 16_384,
    relPercentThreshold: 5,
  }),
  /** View hierarchy node count: 5 views floor, 25 views soft cap. */
  viewCount: Object.freeze<MetricDeadband>({
    absThreshold: 5,
    softAbsThreshold: 25,
    relPercentThreshold: 5,
  }),
  /** View hierarchy depth: discrete levels (1-level floor, no relative-% suppression). */
  viewDepth: Object.freeze<MetricDeadband>({
    absThreshold: 1,
    softAbsThreshold: 1,
    relPercentThreshold: 0,
  }),
});

/** Canonical polarity and deadband specification for every `ReportKpis` field. */
export const REPORT_KPI_SPECS: Readonly<Record<keyof ReportKpis, MetricSpec>> = Object.freeze({
  durationMs: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  renderedFrames: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  jankFrames: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.frameCount },
  slowFrames: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.frameCount },
  jankPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  slowPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  meanFps: { polarity: 'higher_is_better', deadband: METRIC_DEADBANDS.fps },
  p50FrameMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  p90FrameMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  p99FrameMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  maxFrameMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  frameIntervalMs: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  meanCpuPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  peakCpuPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  meanPssMb: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.memoryMb },
  peakPssMb: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.memoryMb },
  peakJavaHeapMb: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.memoryMb },
  peakNativeHeapMb: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.memoryMb },
  stallCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  totalStallMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  worstStallMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  strictModeCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  inflateCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  totalInflateMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  maxInflateMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  httpErrorCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  httpFailedCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  httpTotalDurationMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpP90DurationMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpTotalRequestBytes: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  httpTotalResponseBytes: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  visitCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  spanCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  mainThreadSelfMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  thirdPartyMainThreadSelfMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  thirdPartyMainThreadSharePercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  coldStartTtidMedianMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  coldStartTtfdMedianMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  crashCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  transactionFailureCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  maxSavedStateBytes: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.bytes },
});

const REPORT_KPI_KEYS = Object.keys(REPORT_KPI_SPECS) as (keyof ReportKpis)[];

/**
 * Computes a deterministic `MetricDelta` between `before` and `after`.
 *
 * Edge-case invariants:
 * - Either side `null` (or non-finite) → `delta: null, deltaPercent: null, direction: 'unavailable'`.
 * - `before === after` (including `0 === 0`) → `delta: 0, deltaPercent: 0, direction: 'unchanged'`.
 * - `before === 0 && after !== 0` → `delta: after, deltaPercent: null` (never `Infinity` or `NaN`).
 * - `polarity === 'neutral'` → always `'unchanged'` when both sides are present.
 */
export function computeMetricDelta(
  before: number | null,
  after: number | null,
  polarity: MetricPolarity,
  deadband: MetricDeadband = METRIC_DEADBANDS.exact,
): MetricDelta {
  const b = before !== null && Number.isFinite(before) ? before : null;
  const a = after !== null && Number.isFinite(after) ? after : null;

  if (b === null || a === null) {
    return {
      before: b,
      after: a,
      delta: null,
      deltaPercent: null,
      direction: 'unavailable',
      polarity,
    };
  }

  if (b === a) {
    const normalized = b === 0 ? 0 : b;
    return {
      before: normalized,
      after: normalized,
      delta: 0,
      deltaPercent: 0,
      direction: 'unchanged',
      polarity,
    };
  }

  const rawDelta = a - b;
  const delta = rawDelta === 0 ? 0 : rawDelta;
  const deltaPercent = b === 0 ? null : (delta / Math.abs(b)) * 100;

  if (polarity === 'neutral') {
    return {
      before: b,
      after: a,
      delta,
      deltaPercent,
      direction: 'unchanged',
      polarity,
    };
  }

  const absDelta = Math.abs(delta);
  const withinHardFloor = absDelta < deadband.absThreshold;
  const withinSoftRelativeFloor =
    deadband.relPercentThreshold > 0 &&
    deltaPercent !== null &&
    Math.abs(deltaPercent) < deadband.relPercentThreshold &&
    absDelta < deadband.softAbsThreshold;

  if (withinHardFloor || withinSoftRelativeFloor) {
    return {
      before: b,
      after: a,
      delta,
      deltaPercent,
      direction: 'unchanged',
      polarity,
    };
  }

  const direction: MetricDirection =
    polarity === 'lower_is_better'
      ? delta < 0
        ? 'improved'
        : 'regressed'
      : delta > 0
        ? 'improved'
        : 'regressed';

  return {
    before: b,
    after: a,
    delta,
    deltaPercent,
    direction,
    polarity,
  };
}

// ---------------------------------------------------------------------------
// Condition-mismatch warnings
// ---------------------------------------------------------------------------

export const COMPARISON_WARNING_SEVERITIES = ['critical', 'warning', 'info'] as const;
export type ComparisonWarningSeverity = (typeof COMPARISON_WARNING_SEVERITIES)[number];

export const COMPARISON_WARNING_CODES = [
  'different_package',
  'emulator_vs_physical',
  'emulator_software_renderer',
  'different_frame_source',
  'different_device_model',
  'different_api_level',
  'different_vsync_period',
  'different_sdk_protocol',
  'different_sdk_options',
  'data_truncated_or_dropped',
  'different_device_serial',
  'duration_skew',
  'different_sdk_version',
  'different_app_version',
  'permissions_mismatch',
] as const;
export type ComparisonWarningCode = (typeof COMPARISON_WARNING_CODES)[number];

/** Vsync period delta (ms) strictly above which `different_vsync_period` triggers. */
export const VSYNC_MISMATCH_THRESHOLD_MS = 0.5;
/** Session duration ratio at or above which `duration_skew` triggers. */
export const DURATION_SKEW_RATIO = 2;

export interface ComparisonWarning {
  code: ComparisonWarningCode;
  severity: ComparisonWarningSeverity;
  title: string;
  message: string;
  beforeValue?: string | null;
  afterValue?: string | null;
}

const SDK_OPTION_KEYS: readonly (keyof SdkOptions)[] = [
  'stallThresholdMs',
  'strictMode',
  'inflateTracking',
  'rxTracking',
  'savedStateTracking',
];

const PERMISSION_KEYS: readonly (keyof Permissions)[] = [
  'deviceControl',
  'networkBodies',
  'storageRead',
  'storageWrite',
];

function summarizeDataLoss(dq: ReportDataQuality): string[] {
  const parts: string[] = [];
  if (dq.truncatedStreams.length > 0) {
    parts.push(`truncated streams (${dq.truncatedStreams.join(', ')})`);
  } else if (dq.truncated) {
    parts.push('truncated snapshot');
  }
  if (dq.downsampledStreams.length > 0) {
    parts.push(`downsampled (${dq.downsampledStreams.join(', ')})`);
  }
  if (dq.droppedSpans > 0) parts.push(`${dq.droppedSpans} dropped spans`);
  if (dq.evictedSpans > 0) parts.push(`${dq.evictedSpans} evicted spans`);
  if (dq.droppedFrames > 0) parts.push(`${dq.droppedFrames} dropped frames`);
  if (dq.perfettoTruncated) parts.push('truncated Perfetto trace');
  return parts;
}

function formatMs(ms: number): string {
  return `${ms.toFixed(2)} ms`;
}

function formatDuration(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} min`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

const WARNING_SEVERITY_ORDER: Readonly<Record<ComparisonWarningSeverity, number>> = {
  critical: 0,
  warning: 1,
  info: 2,
};

/** Detects environment, instrumentation, and data-quality mismatches between two snapshots. */
export function detectComparisonWarnings(
  before: ReportSnapshotV1,
  after: ReportSnapshotV1,
): ComparisonWarning[] {
  const warnings: ComparisonWarning[] = [];
  const bEnv = before.environment;
  const aEnv = after.environment;

  // --- Critical mismatches ---

  if (bEnv.packageName !== aEnv.packageName) {
    warnings.push({
      code: 'different_package',
      severity: 'critical',
      title: 'Different application packages',
      message: `Comparing different apps (${bEnv.packageName} vs ${aEnv.packageName}). Aggregate deltas are not directly comparable.`,
      beforeValue: bEnv.packageName,
      afterValue: aEnv.packageName,
    });
  }

  if (bEnv.isEmulator !== aEnv.isEmulator) {
    const beforeKind = bEnv.isEmulator ? 'emulator' : 'physical device';
    const afterKind = aEnv.isEmulator ? 'emulator' : 'physical device';
    warnings.push({
      code: 'emulator_vs_physical',
      severity: 'critical',
      title: 'Emulator vs physical device',
      message: `Before ran on a ${beforeKind} while After ran on a ${afterKind}. Frame timing, CPU, and memory profiles differ substantially.`,
      beforeValue: beforeKind,
      afterValue: afterKind,
    });
  }

  const beforeSw = bEnv.emulatorRenderer === 'software';
  const afterSw = aEnv.emulatorRenderer === 'software';
  if (beforeSw || afterSw) {
    const sides =
      beforeSw && afterSw ? 'Both snapshots used' : beforeSw ? 'Before snapshot used' : 'After snapshot used';
    warnings.push({
      code: 'emulator_software_renderer',
      severity: 'critical',
      title: 'Emulator software rendering',
      message: `${sides} an emulator software renderer (SwiftShader/lavapipe). Frame durations and jank percentages are not representative of real GPU performance.`,
      beforeValue: bEnv.emulatorRenderer,
      afterValue: aEnv.emulatorRenderer,
    });
  }

  if (bEnv.frameSource !== aEnv.frameSource) {
    warnings.push({
      code: 'different_frame_source',
      severity: 'critical',
      title: 'Different frame data sources',
      message: `Frame source changed from ${bEnv.frameSource} to ${aEnv.frameSource}. SDK FrameMetrics and adb gfxinfo measure frame deadlines differently.`,
      beforeValue: bEnv.frameSource,
      afterValue: aEnv.frameSource,
    });
  }

  // --- Warning mismatches ---

  const bModel = bEnv.deviceModel;
  const aModel = aEnv.deviceModel;
  const sameSerial = bEnv.deviceSerial === aEnv.deviceSerial;
  if (bModel !== null && aModel !== null && bModel !== aModel) {
    warnings.push({
      code: 'different_device_model',
      severity: 'warning',
      title: 'Different device models',
      message: `Captured on different device models (${bModel} vs ${aModel}). Hardware performance differences may confound deltas.`,
      beforeValue: bModel,
      afterValue: aModel,
    });
  } else if ((bModel === null) !== (aModel === null) && !sameSerial) {
    warnings.push({
      code: 'different_device_model',
      severity: 'warning',
      title: 'Different device models',
      message: `Captured on different devices (${bModel ?? bEnv.deviceSerial} vs ${aModel ?? aEnv.deviceSerial}).`,
      beforeValue: bModel ?? bEnv.deviceSerial,
      afterValue: aModel ?? aEnv.deviceSerial,
    });
  } else if (!sameSerial) {
    warnings.push({
      code: 'different_device_serial',
      severity: 'info',
      title: 'Different device units',
      message: `Same device model${bModel ? ` (${bModel})` : ''} captured across two units (${bEnv.deviceSerial} vs ${aEnv.deviceSerial}).`,
      beforeValue: bEnv.deviceSerial,
      afterValue: aEnv.deviceSerial,
    });
  }

  if (bEnv.apiLevel !== aEnv.apiLevel) {
    warnings.push({
      code: 'different_api_level',
      severity: 'warning',
      title: 'Different Android API levels',
      message: `Android API level changed (${bEnv.apiLevel ?? 'unknown'} vs ${aEnv.apiLevel ?? 'unknown'}). Framework, ART, and FrameMetrics behavior vary across API levels.`,
      beforeValue: bEnv.apiLevel !== null ? `API ${bEnv.apiLevel}` : null,
      afterValue: aEnv.apiLevel !== null ? `API ${aEnv.apiLevel}` : null,
    });
  }

  if (
    bEnv.vsyncPeriodMs !== null &&
    aEnv.vsyncPeriodMs !== null &&
    Number.isFinite(bEnv.vsyncPeriodMs) &&
    Number.isFinite(aEnv.vsyncPeriodMs) &&
    Math.abs(bEnv.vsyncPeriodMs - aEnv.vsyncPeriodMs) > VSYNC_MISMATCH_THRESHOLD_MS
  ) {
    warnings.push({
      code: 'different_vsync_period',
      severity: 'warning',
      title: 'Different display refresh rates',
      message: `Display vsync period differs by more than ${VSYNC_MISMATCH_THRESHOLD_MS} ms (${formatMs(bEnv.vsyncPeriodMs)} vs ${formatMs(aEnv.vsyncPeriodMs)}). Frame budgets and jank thresholds are not equal.`,
      beforeValue: formatMs(bEnv.vsyncPeriodMs),
      afterValue: formatMs(aEnv.vsyncPeriodMs),
    });
  }

  const beforeHasSdk = bEnv.sdkConnected || bEnv.deviceProtocolVersion !== null;
  const afterHasSdk = aEnv.sdkConnected || aEnv.deviceProtocolVersion !== null;

  const beforeProto =
    bEnv.deviceProtocolVersion !== null
      ? `v${bEnv.deviceProtocolVersion}`
      : bEnv.sdkConnected
        ? 'SDK (unknown protocol)'
        : 'ADB-only';
  const afterProto =
    aEnv.deviceProtocolVersion !== null
      ? `v${aEnv.deviceProtocolVersion}`
      : aEnv.sdkConnected
        ? 'SDK (unknown protocol)'
        : 'ADB-only';

  if (beforeProto !== afterProto) {
    warnings.push({
      code: 'different_sdk_protocol',
      severity: 'warning',
      title: 'Different SDK protocol versions',
      message: `SDK instrumentation level changed (${beforeProto} vs ${afterProto}). Available metrics and span fidelity may differ.`,
      beforeValue: beforeProto,
      afterValue: afterProto,
    });
  }

  const bOpts = bEnv.sdkOptions;
  const aOpts = aEnv.sdkOptions;
  if (bOpts !== null && aOpts !== null) {
    const differing = SDK_OPTION_KEYS.filter((key) => bOpts[key] !== aOpts[key]);
    if (differing.length > 0) {
      warnings.push({
        code: 'different_sdk_options',
        severity: 'warning',
        title: 'Different SDK options',
        message: `SDK capture options differ (${differing.map((k) => `${k}: ${String(bOpts[k])} -> ${String(aOpts[k])}`).join(', ')}).`,
        beforeValue: differing.map((k) => `${k}=${String(bOpts[k])}`).join(', '),
        afterValue: differing.map((k) => `${k}=${String(aOpts[k])}`).join(', '),
      });
    }
  } else if ((bOpts === null) !== (aOpts === null) && beforeHasSdk && afterHasSdk) {
    warnings.push({
      code: 'different_sdk_options',
      severity: 'warning',
      title: 'Different SDK options',
      message: 'SDK capture options were recorded for only one of the two SDK sessions.',
      beforeValue: bOpts ? 'configured' : null,
      afterValue: aOpts ? 'configured' : null,
    });
  }

  const beforeLoss = summarizeDataLoss(before.dataQuality);
  const afterLoss = summarizeDataLoss(after.dataQuality);
  if (beforeLoss.length > 0 || afterLoss.length > 0) {
    const fragments: string[] = [];
    if (beforeLoss.length > 0) fragments.push(`Before: ${beforeLoss.join(', ')}`);
    if (afterLoss.length > 0) fragments.push(`After: ${afterLoss.join(', ')}`);
    warnings.push({
      code: 'data_truncated_or_dropped',
      severity: 'warning',
      title: 'Truncated or dropped capture data',
      message: `Capture data is incomplete (${fragments.join('; ')}). Totals and percentiles may omit dropped events.`,
      beforeValue: beforeLoss.length > 0 ? beforeLoss.join(', ') : 'complete',
      afterValue: afterLoss.length > 0 ? afterLoss.join(', ') : 'complete',
    });
  }

  // --- Info mismatches ---

  const bDur = Math.max(0, before.durationMs);
  const aDur = Math.max(0, after.durationMs);
  const hasDurationSkew =
    (bDur === 0 && aDur > 0) ||
    (aDur === 0 && bDur > 0) ||
    (bDur > 0 && aDur > 0 && Math.max(bDur, aDur) / Math.min(bDur, aDur) >= DURATION_SKEW_RATIO);
  if (hasDurationSkew) {
    const ratioLabel =
      bDur > 0 && aDur > 0 ? `${(Math.max(bDur, aDur) / Math.min(bDur, aDur)).toFixed(1)}x` : '∞';
    warnings.push({
      code: 'duration_skew',
      severity: 'info',
      title: 'Session duration skew',
      message: `Session durations differ by ${ratioLabel} (${formatDuration(bDur)} vs ${formatDuration(aDur)}). Cumulative counts and totals are not time-normalized.`,
      beforeValue: formatDuration(bDur),
      afterValue: formatDuration(aDur),
    });
  }

  if (
    (bEnv.sdkVersion !== null && aEnv.sdkVersion !== null && bEnv.sdkVersion !== aEnv.sdkVersion) ||
    ((bEnv.sdkVersion === null) !== (aEnv.sdkVersion === null) && beforeHasSdk && afterHasSdk)
  ) {
    warnings.push({
      code: 'different_sdk_version',
      severity: 'info',
      title: 'Different Lionscope SDK versions',
      message: `Lionscope SDK version changed (${bEnv.sdkVersion ?? 'unknown'} vs ${aEnv.sdkVersion ?? 'unknown'}).`,
      beforeValue: bEnv.sdkVersion,
      afterValue: aEnv.sdkVersion,
    });
  }

  if (bEnv.appVersion !== aEnv.appVersion) {
    warnings.push({
      code: 'different_app_version',
      severity: 'info',
      title: 'Different app versions',
      message: `App version changed (${bEnv.appVersion ?? 'unknown'} vs ${aEnv.appVersion ?? 'unknown'}).`,
      beforeValue: bEnv.appVersion,
      afterValue: aEnv.appVersion,
    });
  }

  const diffPerms = PERMISSION_KEYS.filter((key) => bEnv.permissions[key] !== aEnv.permissions[key]);
  if (diffPerms.length > 0) {
    warnings.push({
      code: 'permissions_mismatch',
      severity: 'info',
      title: 'Runtime permissions differ',
      message: `Runtime permissions differed between captures (${diffPerms.map((k) => `${k}: ${String(bEnv.permissions[k])} -> ${String(aEnv.permissions[k])}`).join(', ')}).`,
      beforeValue: diffPerms.map((k) => `${k}=${String(bEnv.permissions[k])}`).join(', '),
      afterValue: diffPerms.map((k) => `${k}=${String(aEnv.permissions[k])}`).join(', '),
    });
  }

  warnings.sort((a, b) => WARNING_SEVERITY_ORDER[a.severity] - WARNING_SEVERITY_ORDER[b.severity]);
  return warnings;
}

// ---------------------------------------------------------------------------
// Session KPI diffs
// ---------------------------------------------------------------------------

export type ReportKpiDeltas = Record<keyof ReportKpis, MetricDelta>;

/** Computes `MetricDelta` for every field in `ReportKpis`. */
export function diffReportKpis(before: ReportKpis, after: ReportKpis): ReportKpiDeltas {
  const result = {} as ReportKpiDeltas;
  for (const key of REPORT_KPI_KEYS) {
    const spec = REPORT_KPI_SPECS[key];
    result[key] = computeMetricDelta(before[key], after[key], spec.polarity, spec.deadband);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Per-screen diffs & paired-only rollup
// ---------------------------------------------------------------------------

export interface ScreenDiffMetrics {
  visitCount: MetricDelta;
  totalDurationMs: MetricDelta;
  medianTimeToReadyMs: MetricDelta;
  maxTimeToReadyMs: MetricDelta;
  renderedFrames: MetricDelta;
  jankFrames: MetricDelta;
  slowFrames: MetricDelta;
  jankPercent: MetricDelta;
  slowPercent: MetricDelta;
  typicalP90Ms: MetricDelta;
  worstP90Ms: MetricDelta;
  stallCount: MetricDelta;
  blockedMs: MetricDelta;
  inflateCount: MetricDelta;
  inflateMs: MetricDelta;
  httpCount: MetricDelta;
  httpErrorCount: MetricDelta;
  httpFailedCount: MetricDelta;
  dbQueryCount: MetricDelta;
  dbTotalMs: MetricDelta;
  mainThreadSelfMs: MetricDelta;
  thirdPartyMainThreadSelfMs: MetricDelta;
  maxViewCount: MetricDelta;
  maxViewDepth: MetricDelta;
}

export interface ScreenDiffRow {
  /** Composite join key `${kind}:${className}:${name}`, or `name` for legacy breakdown-only rows. */
  key: string;
  name: string;
  className: string | null;
  kind: ScreenKind | null;
  presence: DiffPresence;
  before: ReportScreenScorecardRow | null;
  after: ReportScreenScorecardRow | null;
  status: MetricDirection;
  metrics: ScreenDiffMetrics;
  regressedMetricCount: number;
  improvedMetricCount: number;
  dominantStageBefore: StageShare | null;
  dominantStageAfter: StageShare | null;
}

export interface PairedScreenSummary {
  pairedCount: number;
  beforeOnlyCount: number;
  afterOnlyCount: number;
  regressedCount: number;
  improvedCount: number;
  unchangedCount: number;
  unavailableCount: number;
  /** Aggregate deltas computed strictly across screens present in BOTH snapshots (`presence === 'both'`). */
  totals: {
    renderedFrames: MetricDelta;
    jankFrames: MetricDelta;
    slowFrames: MetricDelta;
    jankPercent: MetricDelta;
    slowPercent: MetricDelta;
    typicalP90Ms: MetricDelta;
    medianTimeToReadyMs: MetricDelta;
    stallCount: MetricDelta;
    blockedMs: MetricDelta;
    inflateCount: MetricDelta;
    inflateMs: MetricDelta;
    httpCount: MetricDelta;
    httpErrorCount: MetricDelta;
    httpFailedCount: MetricDelta;
    dbQueryCount: MetricDelta;
    dbTotalMs: MetricDelta;
    mainThreadSelfMs: MetricDelta;
    thirdPartyMainThreadSelfMs: MetricDelta;
  };
}

/**
 * Computes the deterministic composite join key for a screen scorecard row:
 * `${kind}:${className}:${name}` when `className` is available (preventing collisions between
 * same-named screens in different packages), falling back to `name` only for legacy
 * breakdown-only rows where `className` is unavailable.
 */
export function screenDiffKey(row: Pick<ReportScreenScorecardRow, 'kind' | 'className' | 'name'>): string {
  if (row.className !== null && row.className.length > 0) {
    return `${row.kind ?? 'unknown'}:${row.className}:${row.name}`;
  }
  return row.name;
}

const SCREEN_METRIC_SPECS: Readonly<Record<keyof ScreenDiffMetrics, MetricSpec>> = Object.freeze({
  visitCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  totalDurationMs: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  medianTimeToReadyMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  maxTimeToReadyMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  renderedFrames: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  jankFrames: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.frameCount },
  slowFrames: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.frameCount },
  jankPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  slowPercent: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.percent },
  typicalP90Ms: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  worstP90Ms: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  stallCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  blockedMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.latencyMs },
  inflateCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  inflateMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  httpErrorCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  httpFailedCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  dbQueryCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  dbTotalMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  mainThreadSelfMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  thirdPartyMainThreadSelfMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  maxViewCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.viewCount },
  maxViewDepth: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.viewDepth },
});

const SCREEN_METRIC_KEYS = Object.keys(SCREEN_METRIC_SPECS) as (keyof ScreenDiffMetrics)[];

function summarizeRowDirections(
  metrics: Record<string, MetricDelta>,
  presence: DiffPresence,
): { status: MetricDirection; regressedCount: number; improvedCount: number } {
  if (presence !== 'both') {
    return { status: 'unavailable', regressedCount: 0, improvedCount: 0 };
  }
  let regressedCount = 0;
  let improvedCount = 0;
  let comparableCount = 0;
  for (const delta of Object.values(metrics)) {
    if (delta.polarity === 'neutral') continue;
    if (delta.direction === 'unavailable') continue;
    comparableCount++;
    if (delta.direction === 'regressed') regressedCount++;
    else if (delta.direction === 'improved') improvedCount++;
  }
  if (comparableCount === 0) {
    return { status: 'unavailable', regressedCount: 0, improvedCount: 0 };
  }
  if (regressedCount > 0) return { status: 'regressed', regressedCount, improvedCount };
  if (improvedCount > 0) return { status: 'improved', regressedCount, improvedCount };
  return { status: 'unchanged', regressedCount, improvedCount };
}

function presenceStatusBucket(presence: DiffPresence, status: MetricDirection): number {
  if (presence === 'both') {
    if (status === 'regressed') return 0;
    if (status === 'improved') return 1;
    if (status === 'unchanged') return 2;
    return 3;
  }
  return presence === 'after_only' ? 4 : 5;
}

function screenMagnitudeScore(row: ScreenDiffRow, target: 'regressed' | 'improved'): number {
  const m = row.metrics;
  let score = 0;
  const add = (delta: MetricDelta, weight: number) => {
    if (delta.direction === target && delta.delta !== null) {
      score += Math.abs(delta.delta) * weight;
    }
  };
  add(m.jankPercent, 10);
  add(m.typicalP90Ms, 5);
  add(m.medianTimeToReadyMs, 1);
  add(m.blockedMs, 1);
  add(m.mainThreadSelfMs, 1);
  add(m.inflateMs, 1);
  add(m.dbTotalMs, 1);
  add(m.stallCount, 50);
  add(m.httpErrorCount, 25);
  add(m.httpFailedCount, 25);
  return score;
}

function compareScreenDiffRows(a: ScreenDiffRow, b: ScreenDiffRow): number {
  const bucketDiff = presenceStatusBucket(a.presence, a.status) - presenceStatusBucket(b.presence, b.status);
  if (bucketDiff !== 0) return bucketDiff;

  if (a.presence === 'both' && a.status === 'regressed') {
    const countDiff = b.regressedMetricCount - a.regressedMetricCount;
    if (countDiff !== 0) return countDiff;
    const scoreDiff = screenMagnitudeScore(b, 'regressed') - screenMagnitudeScore(a, 'regressed');
    if (scoreDiff !== 0) return scoreDiff;
  } else if (a.presence === 'both' && a.status === 'improved') {
    const countDiff = b.improvedMetricCount - a.improvedMetricCount;
    if (countDiff !== 0) return countDiff;
    const scoreDiff = screenMagnitudeScore(b, 'improved') - screenMagnitudeScore(a, 'improved');
    if (scoreDiff !== 0) return scoreDiff;
  }

  return a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
}

function buildPairedScreenSummary(rows: readonly ScreenDiffRow[]): PairedScreenSummary {
  const paired: { before: ReportScreenScorecardRow; after: ReportScreenScorecardRow }[] = [];
  let beforeOnlyCount = 0;
  let afterOnlyCount = 0;
  let regressedCount = 0;
  let improvedCount = 0;
  let unchangedCount = 0;
  let unavailableCount = 0;

  for (const row of rows) {
    if (row.presence === 'before_only') {
      beforeOnlyCount++;
      continue;
    }
    if (row.presence === 'after_only') {
      afterOnlyCount++;
      continue;
    }
    if (row.before !== null && row.after !== null) {
      paired.push({ before: row.before, after: row.after });
    }
    if (row.status === 'regressed') regressedCount++;
    else if (row.status === 'improved') improvedCount++;
    else if (row.status === 'unchanged') unchangedCount++;
    else unavailableCount++;
  }

  if (paired.length === 0) {
    return {
      pairedCount: 0,
      beforeOnlyCount,
      afterOnlyCount,
      regressedCount: 0,
      improvedCount: 0,
      unchangedCount: 0,
      unavailableCount: 0,
      totals: {
        renderedFrames: computeMetricDelta(null, null, 'neutral'),
        jankFrames: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.frameCount),
        slowFrames: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.frameCount),
        jankPercent: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.percent),
        slowPercent: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.percent),
        typicalP90Ms: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.timeMs),
        medianTimeToReadyMs: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.latencyMs),
        stallCount: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.failureCount),
        blockedMs: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.latencyMs),
        inflateCount: computeMetricDelta(null, null, 'neutral'),
        inflateMs: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.timeMs),
        httpCount: computeMetricDelta(null, null, 'neutral'),
        httpErrorCount: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.failureCount),
        httpFailedCount: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.failureCount),
        dbQueryCount: computeMetricDelta(null, null, 'neutral'),
        dbTotalMs: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.timeMs),
        mainThreadSelfMs: computeMetricDelta(null, null, 'lower_is_better', METRIC_DEADBANDS.timeMs),
        thirdPartyMainThreadSelfMs: computeMetricDelta(
          null,
          null,
          'lower_is_better',
          METRIC_DEADBANDS.timeMs,
        ),
      },
    };
  }

  let bFrames = 0;
  let aFrames = 0;
  let bJank = 0;
  let aJank = 0;
  let bSlow = 0;
  let aSlow = 0;
  let bStallCount = 0;
  let aStallCount = 0;
  let bBlockedMs = 0;
  let aBlockedMs = 0;
  let bInflateCount = 0;
  let aInflateCount = 0;
  let bInflateMs = 0;
  let aInflateMs = 0;
  let bHttpCount = 0;
  let aHttpCount = 0;
  let bHttpError = 0;
  let aHttpError = 0;
  let bHttpFailed = 0;
  let aHttpFailed = 0;
  let bDbCount = 0;
  let aDbCount = 0;
  let bDbMs = 0;
  let aDbMs = 0;

  let bSelfMs = 0;
  let aSelfMs = 0;
  let selfPairs = 0;
  let bTpSelfMs = 0;
  let aTpSelfMs = 0;
  let tpSelfPairs = 0;

  const bP90Points: { value: number; weight: number }[] = [];
  const aP90Points: { value: number; weight: number }[] = [];
  const bTtrPoints: { value: number; weight: number }[] = [];
  const aTtrPoints: { value: number; weight: number }[] = [];

  for (const { before, after } of paired) {
    bFrames += before.renderedFrames;
    aFrames += after.renderedFrames;
    bJank += before.jankFrames;
    aJank += after.jankFrames;
    bSlow += before.slowFrames;
    aSlow += after.slowFrames;
    bStallCount += before.stallCount;
    aStallCount += after.stallCount;
    bBlockedMs += before.blockedMs;
    aBlockedMs += after.blockedMs;
    bInflateCount += before.inflateCount;
    aInflateCount += after.inflateCount;
    bInflateMs += before.inflateMs;
    aInflateMs += after.inflateMs;
    bHttpCount += before.httpCount;
    aHttpCount += after.httpCount;
    bHttpError += before.httpErrorCount;
    aHttpError += after.httpErrorCount;
    bHttpFailed += before.httpFailedCount;
    aHttpFailed += after.httpFailedCount;
    bDbCount += before.dbQueryCount;
    aDbCount += after.dbQueryCount;
    bDbMs += before.dbTotalMs;
    aDbMs += after.dbTotalMs;

    if (before.mainThreadSelfMs !== null && after.mainThreadSelfMs !== null) {
      bSelfMs += before.mainThreadSelfMs;
      aSelfMs += after.mainThreadSelfMs;
      selfPairs++;
    }
    if (before.thirdPartyMainThreadSelfMs !== null && after.thirdPartyMainThreadSelfMs !== null) {
      bTpSelfMs += before.thirdPartyMainThreadSelfMs;
      aTpSelfMs += after.thirdPartyMainThreadSelfMs;
      tpSelfPairs++;
    }
    if (before.typicalP90Ms !== null && after.typicalP90Ms !== null) {
      bP90Points.push({ value: before.typicalP90Ms, weight: Math.max(1, before.renderedFrames) });
      aP90Points.push({ value: after.typicalP90Ms, weight: Math.max(1, after.renderedFrames) });
    }
    if (before.medianTimeToReadyMs !== null && after.medianTimeToReadyMs !== null) {
      bTtrPoints.push({
        value: before.medianTimeToReadyMs,
        weight: Math.max(1, before.visitCount),
      });
      aTtrPoints.push({
        value: after.medianTimeToReadyMs,
        weight: Math.max(1, after.visitCount),
      });
    }
  }

  return {
    pairedCount: paired.length,
    beforeOnlyCount,
    afterOnlyCount,
    regressedCount,
    improvedCount,
    unchangedCount,
    unavailableCount,
    totals: {
      renderedFrames: computeMetricDelta(bFrames, aFrames, 'neutral'),
      jankFrames: computeMetricDelta(bJank, aJank, 'lower_is_better', METRIC_DEADBANDS.frameCount),
      slowFrames: computeMetricDelta(bSlow, aSlow, 'lower_is_better', METRIC_DEADBANDS.frameCount),
      jankPercent: computeMetricDelta(
        bFrames > 0 ? (bJank / bFrames) * 100 : null,
        aFrames > 0 ? (aJank / aFrames) * 100 : null,
        'lower_is_better',
        METRIC_DEADBANDS.percent,
      ),
      slowPercent: computeMetricDelta(
        bFrames > 0 ? (bSlow / bFrames) * 100 : null,
        aFrames > 0 ? (aSlow / aFrames) * 100 : null,
        'lower_is_better',
        METRIC_DEADBANDS.percent,
      ),
      typicalP90Ms: computeMetricDelta(
        weightedMedian(bP90Points),
        weightedMedian(aP90Points),
        'lower_is_better',
        METRIC_DEADBANDS.timeMs,
      ),
      medianTimeToReadyMs: computeMetricDelta(
        weightedMedian(bTtrPoints),
        weightedMedian(aTtrPoints),
        'lower_is_better',
        METRIC_DEADBANDS.latencyMs,
      ),
      stallCount: computeMetricDelta(
        bStallCount,
        aStallCount,
        'lower_is_better',
        METRIC_DEADBANDS.failureCount,
      ),
      blockedMs: computeMetricDelta(bBlockedMs, aBlockedMs, 'lower_is_better', METRIC_DEADBANDS.latencyMs),
      inflateCount: computeMetricDelta(bInflateCount, aInflateCount, 'neutral'),
      inflateMs: computeMetricDelta(bInflateMs, aInflateMs, 'lower_is_better', METRIC_DEADBANDS.timeMs),
      httpCount: computeMetricDelta(bHttpCount, aHttpCount, 'neutral'),
      httpErrorCount: computeMetricDelta(
        bHttpError,
        aHttpError,
        'lower_is_better',
        METRIC_DEADBANDS.failureCount,
      ),
      httpFailedCount: computeMetricDelta(
        bHttpFailed,
        aHttpFailed,
        'lower_is_better',
        METRIC_DEADBANDS.failureCount,
      ),
      dbQueryCount: computeMetricDelta(bDbCount, aDbCount, 'neutral'),
      dbTotalMs: computeMetricDelta(bDbMs, aDbMs, 'lower_is_better', METRIC_DEADBANDS.timeMs),
      mainThreadSelfMs: computeMetricDelta(
        selfPairs > 0 ? bSelfMs : null,
        selfPairs > 0 ? aSelfMs : null,
        'lower_is_better',
        METRIC_DEADBANDS.timeMs,
      ),
      thirdPartyMainThreadSelfMs: computeMetricDelta(
        tpSelfPairs > 0 ? bTpSelfMs : null,
        tpSelfPairs > 0 ? aTpSelfMs : null,
        'lower_is_better',
        METRIC_DEADBANDS.timeMs,
      ),
    },
  };
}

/** Diffs per-screen scorecards by composite key and builds paired-only summary rollups. */
export function diffReportScreens(
  beforeRows: readonly ReportScreenScorecardRow[],
  afterRows: readonly ReportScreenScorecardRow[],
): { rows: ScreenDiffRow[]; pairedSummary: PairedScreenSummary } {
  const beforeMap = new Map<string, ReportScreenScorecardRow>();
  for (const row of beforeRows) {
    const key = screenDiffKey(row);
    if (!beforeMap.has(key)) beforeMap.set(key, row);
  }

  const afterMap = new Map<string, ReportScreenScorecardRow>();
  for (const row of afterRows) {
    const key = screenDiffKey(row);
    if (!afterMap.has(key)) afterMap.set(key, row);
  }

  const allKeys = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const rows: ScreenDiffRow[] = [];

  for (const key of allKeys) {
    const before = beforeMap.get(key) ?? null;
    const after = afterMap.get(key) ?? null;
    const presence: DiffPresence =
      before !== null && after !== null ? 'both' : before !== null ? 'before_only' : 'after_only';
    const ref = after ?? before!;

    const metrics = {} as ScreenDiffMetrics;
    for (const metricKey of SCREEN_METRIC_KEYS) {
      const spec = SCREEN_METRIC_SPECS[metricKey];
      metrics[metricKey] = computeMetricDelta(
        before ? before[metricKey] : null,
        after ? after[metricKey] : null,
        spec.polarity,
        spec.deadband,
      );
    }

    const { status, regressedCount, improvedCount } = summarizeRowDirections(
      metrics as unknown as Record<string, MetricDelta>,
      presence,
    );

    rows.push({
      key,
      name: ref.name,
      className: ref.className,
      kind: ref.kind,
      presence,
      before,
      after,
      status,
      metrics,
      regressedMetricCount: regressedCount,
      improvedMetricCount: improvedCount,
      dominantStageBefore: before?.dominantStage ?? null,
      dominantStageAfter: after?.dominantStage ?? null,
    });
  }

  rows.sort(compareScreenDiffRows);
  return { rows, pairedSummary: buildPairedScreenSummary(rows) };
}

// ---------------------------------------------------------------------------
// Per-library diffs & third-party main-thread share shift
// ---------------------------------------------------------------------------

export interface LibraryDiffMetrics {
  mainThreadSelfMs: MetricDelta;
  /** Percentage-point shift of this library's share of total main-thread self time (`after - before` in pp). */
  sharePercent: MetricDelta;
  mainThreadInclusiveMs: MetricDelta;
  spanCount: MetricDelta;
  asyncWallMs: MetricDelta;
  httpCount: MetricDelta;
  httpErrorCount: MetricDelta;
  httpFailedCount: MetricDelta;
  httpTotalDurationMs: MetricDelta;
  httpTotalBytes: MetricDelta;
  dbQueryCount: MetricDelta;
  dbTotalMs: MetricDelta;
  inflateCount: MetricDelta;
  inflateMs: MetricDelta;
}

export interface LibraryDiffRow {
  /** Exact wire `lib` coordinate (`app`, `androidx.*`, Maven `group:artifact`). */
  lib: string;
  displayName: string;
  kind: ReportLibraryKind;
  thirdParty: boolean;
  presence: DiffPresence;
  before: ReportLibraryAttributionRow | null;
  after: ReportLibraryAttributionRow | null;
  status: MetricDirection;
  metrics: LibraryDiffMetrics;
  regressedMetricCount: number;
  improvedMetricCount: number;
}

export interface LibraryDiffSummary {
  rows: LibraryDiffRow[];
  pairedCount: number;
  beforeOnlyCount: number;
  afterOnlyCount: number;
  regressedCount: number;
  improvedCount: number;
  unchangedCount: number;
  unavailableCount: number;
  /**
   * Percentage-point delta of overall third-party main-thread share (`after - before` in pp).
   * Uses `lower_is_better` polarity with `0.5 pp` deadband noise floor.
   */
  thirdPartyMainThreadShareDeltaPp: MetricDelta;
  /** Aggregate deltas computed strictly across libraries present in BOTH snapshots (`presence === 'both'`). */
  pairedTotals: {
    mainThreadSelfMs: MetricDelta;
    thirdPartyMainThreadSelfMs: MetricDelta;
    spanCount: MetricDelta;
    httpCount: MetricDelta;
    httpErrorCount: MetricDelta;
    httpFailedCount: MetricDelta;
    httpTotalDurationMs: MetricDelta;
    dbQueryCount: MetricDelta;
    dbTotalMs: MetricDelta;
    inflateMs: MetricDelta;
  };
}

const LIBRARY_METRIC_SPECS: Readonly<Record<keyof LibraryDiffMetrics, MetricSpec>> = Object.freeze({
  mainThreadSelfMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  // Per-library share is neutral because optimizing another library shifts remaining shares.
  sharePercent: { polarity: 'neutral', deadband: METRIC_DEADBANDS.percent },
  mainThreadInclusiveMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  spanCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  asyncWallMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  httpErrorCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  httpFailedCount: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.failureCount },
  httpTotalDurationMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  httpTotalBytes: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  dbQueryCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  dbTotalMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
  inflateCount: { polarity: 'neutral', deadband: METRIC_DEADBANDS.exact },
  inflateMs: { polarity: 'lower_is_better', deadband: METRIC_DEADBANDS.timeMs },
});

const LIBRARY_METRIC_KEYS = Object.keys(LIBRARY_METRIC_SPECS) as (keyof LibraryDiffMetrics)[];

function deriveThirdPartySharePercent(
  kpiValue: number | null,
  rows: readonly ReportLibraryAttributionRow[],
): number | null {
  if (kpiValue !== null && Number.isFinite(kpiValue)) return kpiValue;
  if (rows.length === 0) return null;
  let totalSelf = 0;
  let thirdPartySelf = 0;
  for (const row of rows) {
    totalSelf += row.mainThreadSelfMs;
    if (row.thirdParty) thirdPartySelf += row.mainThreadSelfMs;
  }
  if (totalSelf <= 0) return null;
  return (thirdPartySelf / totalSelf) * 100;
}

function libraryMagnitudeScore(row: LibraryDiffRow, target: 'regressed' | 'improved'): number {
  const m = row.metrics;
  let score = 0;
  const add = (delta: MetricDelta, weight: number) => {
    if (delta.direction === target && delta.delta !== null) {
      score += Math.abs(delta.delta) * weight;
    }
  };
  add(m.mainThreadSelfMs, 4);
  add(m.dbTotalMs, 2);
  add(m.inflateMs, 2);
  add(m.httpTotalDurationMs, 1);
  add(m.httpErrorCount, 25);
  add(m.httpFailedCount, 25);
  add(m.mainThreadInclusiveMs, 1);
  add(m.asyncWallMs, 0.5);
  return score;
}

function compareLibraryDiffRows(a: LibraryDiffRow, b: LibraryDiffRow): number {
  const bucketDiff = presenceStatusBucket(a.presence, a.status) - presenceStatusBucket(b.presence, b.status);
  if (bucketDiff !== 0) return bucketDiff;

  if (a.presence === 'both' && a.status === 'regressed') {
    const countDiff = b.regressedMetricCount - a.regressedMetricCount;
    if (countDiff !== 0) return countDiff;
    const scoreDiff = libraryMagnitudeScore(b, 'regressed') - libraryMagnitudeScore(a, 'regressed');
    if (scoreDiff !== 0) return scoreDiff;
  } else if (a.presence === 'both' && a.status === 'improved') {
    const countDiff = b.improvedMetricCount - a.improvedMetricCount;
    if (countDiff !== 0) return countDiff;
    const scoreDiff = libraryMagnitudeScore(b, 'improved') - libraryMagnitudeScore(a, 'improved');
    if (scoreDiff !== 0) return scoreDiff;
  } else if (a.presence === 'after_only' && b.presence === 'after_only') {
    const msDiff = (b.after?.mainThreadSelfMs ?? 0) - (a.after?.mainThreadSelfMs ?? 0);
    if (msDiff !== 0) return msDiff;
  } else if (a.presence === 'before_only' && b.presence === 'before_only') {
    const msDiff = (b.before?.mainThreadSelfMs ?? 0) - (a.before?.mainThreadSelfMs ?? 0);
    if (msDiff !== 0) return msDiff;
  } else if (a.presence === 'both' && a.status === 'unchanged') {
    const msDiff = (b.after?.mainThreadSelfMs ?? 0) - (a.after?.mainThreadSelfMs ?? 0);
    if (msDiff !== 0) return msDiff;
  }

  return a.lib.localeCompare(b.lib);
}

/** Diffs session-wide per-library attribution rows by exact `lib` coordinate. */
export function diffReportLibraries(
  beforeRows: readonly ReportLibraryAttributionRow[],
  afterRows: readonly ReportLibraryAttributionRow[],
  beforeThirdPartySharePercent: number | null = null,
  afterThirdPartySharePercent: number | null = null,
): LibraryDiffSummary {
  const beforeMap = new Map<string, ReportLibraryAttributionRow>();
  for (const row of beforeRows) {
    if (!beforeMap.has(row.lib)) beforeMap.set(row.lib, row);
  }

  const afterMap = new Map<string, ReportLibraryAttributionRow>();
  for (const row of afterRows) {
    if (!afterMap.has(row.lib)) afterMap.set(row.lib, row);
  }

  const allLibs = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const rows: LibraryDiffRow[] = [];

  let pairedCount = 0;
  let beforeOnlyCount = 0;
  let afterOnlyCount = 0;
  let regressedCount = 0;
  let improvedCount = 0;
  let unchangedCount = 0;
  let unavailableCount = 0;

  let bSelf = 0;
  let aSelf = 0;
  let bTpSelf = 0;
  let aTpSelf = 0;
  let bSpans = 0;
  let aSpans = 0;
  let bHttp = 0;
  let aHttp = 0;
  let bHttpErr = 0;
  let aHttpErr = 0;
  let bHttpFail = 0;
  let aHttpFail = 0;
  let bHttpDur = 0;
  let aHttpDur = 0;
  let bDbCount = 0;
  let aDbCount = 0;
  let bDbMs = 0;
  let aDbMs = 0;
  let bInflateMs = 0;
  let aInflateMs = 0;

  for (const lib of allLibs) {
    const before = beforeMap.get(lib) ?? null;
    const after = afterMap.get(lib) ?? null;
    const presence: DiffPresence =
      before !== null && after !== null ? 'both' : before !== null ? 'before_only' : 'after_only';
    const ref = after ?? before!;

    const metrics = {} as LibraryDiffMetrics;
    for (const metricKey of LIBRARY_METRIC_KEYS) {
      const spec = LIBRARY_METRIC_SPECS[metricKey];
      metrics[metricKey] = computeMetricDelta(
        before ? before[metricKey] : null,
        after ? after[metricKey] : null,
        spec.polarity,
        spec.deadband,
      );
    }

    const {
      status,
      regressedCount: reg,
      improvedCount: imp,
    } = summarizeRowDirections(metrics as unknown as Record<string, MetricDelta>, presence);

    if (presence === 'before_only') {
      beforeOnlyCount++;
    } else if (presence === 'after_only') {
      afterOnlyCount++;
    } else {
      pairedCount++;
      if (status === 'regressed') regressedCount++;
      else if (status === 'improved') improvedCount++;
      else if (status === 'unchanged') unchangedCount++;
      else unavailableCount++;

      bSelf += before!.mainThreadSelfMs;
      aSelf += after!.mainThreadSelfMs;
      if (before!.thirdParty) bTpSelf += before!.mainThreadSelfMs;
      if (after!.thirdParty) aTpSelf += after!.mainThreadSelfMs;
      bSpans += before!.spanCount;
      aSpans += after!.spanCount;
      bHttp += before!.httpCount;
      aHttp += after!.httpCount;
      bHttpErr += before!.httpErrorCount;
      aHttpErr += after!.httpErrorCount;
      bHttpFail += before!.httpFailedCount;
      aHttpFail += after!.httpFailedCount;
      bHttpDur += before!.httpTotalDurationMs;
      aHttpDur += after!.httpTotalDurationMs;
      bDbCount += before!.dbQueryCount;
      aDbCount += after!.dbQueryCount;
      bDbMs += before!.dbTotalMs;
      aDbMs += after!.dbTotalMs;
      bInflateMs += before!.inflateMs;
      aInflateMs += after!.inflateMs;
    }

    rows.push({
      lib,
      displayName: ref.displayName,
      kind: ref.kind,
      thirdParty: ref.thirdParty,
      presence,
      before,
      after,
      status,
      metrics,
      regressedMetricCount: reg,
      improvedMetricCount: imp,
    });
  }

  rows.sort(compareLibraryDiffRows);

  const beforeTpShare = deriveThirdPartySharePercent(beforeThirdPartySharePercent, beforeRows);
  const afterTpShare = deriveThirdPartySharePercent(afterThirdPartySharePercent, afterRows);
  const thirdPartyMainThreadShareDeltaPp = computeMetricDelta(
    beforeTpShare,
    afterTpShare,
    'lower_is_better',
    METRIC_DEADBANDS.percent,
  );

  const hasPaired = pairedCount > 0;
  const pairedTotals: LibraryDiffSummary['pairedTotals'] = {
    mainThreadSelfMs: computeMetricDelta(
      hasPaired ? bSelf : null,
      hasPaired ? aSelf : null,
      'lower_is_better',
      METRIC_DEADBANDS.timeMs,
    ),
    thirdPartyMainThreadSelfMs: computeMetricDelta(
      hasPaired ? bTpSelf : null,
      hasPaired ? aTpSelf : null,
      'lower_is_better',
      METRIC_DEADBANDS.timeMs,
    ),
    spanCount: computeMetricDelta(hasPaired ? bSpans : null, hasPaired ? aSpans : null, 'neutral'),
    httpCount: computeMetricDelta(hasPaired ? bHttp : null, hasPaired ? aHttp : null, 'neutral'),
    httpErrorCount: computeMetricDelta(
      hasPaired ? bHttpErr : null,
      hasPaired ? aHttpErr : null,
      'lower_is_better',
      METRIC_DEADBANDS.failureCount,
    ),
    httpFailedCount: computeMetricDelta(
      hasPaired ? bHttpFail : null,
      hasPaired ? aHttpFail : null,
      'lower_is_better',
      METRIC_DEADBANDS.failureCount,
    ),
    httpTotalDurationMs: computeMetricDelta(
      hasPaired ? bHttpDur : null,
      hasPaired ? aHttpDur : null,
      'lower_is_better',
      METRIC_DEADBANDS.timeMs,
    ),
    dbQueryCount: computeMetricDelta(hasPaired ? bDbCount : null, hasPaired ? aDbCount : null, 'neutral'),
    dbTotalMs: computeMetricDelta(
      hasPaired ? bDbMs : null,
      hasPaired ? aDbMs : null,
      'lower_is_better',
      METRIC_DEADBANDS.timeMs,
    ),
    inflateMs: computeMetricDelta(
      hasPaired ? bInflateMs : null,
      hasPaired ? aInflateMs : null,
      'lower_is_better',
      METRIC_DEADBANDS.timeMs,
    ),
  };

  return {
    rows,
    pairedCount,
    beforeOnlyCount,
    afterOnlyCount,
    regressedCount,
    improvedCount,
    unchangedCount,
    unavailableCount,
    thirdPartyMainThreadShareDeltaPp,
    pairedTotals,
  };
}

// ---------------------------------------------------------------------------
// Top-level snapshot comparison
// ---------------------------------------------------------------------------

export interface ReportDiffSideSummary {
  id: string;
  title: string;
  createdAt: number;
  durationMs: number;
  ongoingAtCapture: boolean;
  packageName: string;
  appVersion: string | null;
  deviceModel: string | null;
  deviceSerial: string;
  apiLevel: number | null;
  isEmulator: boolean;
  emulatorRenderer: EmulatorRenderer | null;
  frameSource: ReportFrameSource;
  deviceProtocolVersion: number | null;
}

export interface ReportDiffVerdictSummary {
  verdict: ReportDiffVerdict;
  hasCriticalWarnings: boolean;
  regressedKpis: (keyof ReportKpis)[];
  improvedKpis: (keyof ReportKpis)[];
  unchangedKpis: (keyof ReportKpis)[];
  unavailableKpis: (keyof ReportKpis)[];
  headline: string;
}

export interface ReportDiff {
  before: ReportDiffSideSummary;
  after: ReportDiffSideSummary;
  verdict: ReportDiffVerdictSummary;
  warnings: ComparisonWarning[];
  kpis: ReportKpiDeltas;
  screens: ScreenDiffRow[];
  pairedScreens: PairedScreenSummary;
  libraries: LibraryDiffSummary;
}

function summarizeSide(snapshot: ReportSnapshotV1): ReportDiffSideSummary {
  const env = snapshot.environment;
  return {
    id: snapshot.id,
    title: snapshot.title,
    createdAt: snapshot.createdAt,
    durationMs: snapshot.durationMs,
    ongoingAtCapture: snapshot.ongoingAtCapture,
    packageName: env.packageName,
    appVersion: env.appVersion,
    deviceModel: env.deviceModel,
    deviceSerial: env.deviceSerial,
    apiLevel: env.apiLevel,
    isEmulator: env.isEmulator,
    emulatorRenderer: env.emulatorRenderer,
    frameSource: env.frameSource,
    deviceProtocolVersion: env.deviceProtocolVersion,
  };
}

function buildVerdict(
  kpis: ReportKpiDeltas,
  warnings: readonly ComparisonWarning[],
): ReportDiffVerdictSummary {
  const regressedKpis: (keyof ReportKpis)[] = [];
  const improvedKpis: (keyof ReportKpis)[] = [];
  const unchangedKpis: (keyof ReportKpis)[] = [];
  const unavailableKpis: (keyof ReportKpis)[] = [];

  for (const key of REPORT_KPI_KEYS) {
    const delta = kpis[key];
    if (delta.polarity === 'neutral') continue;
    if (delta.direction === 'regressed') regressedKpis.push(key);
    else if (delta.direction === 'improved') improvedKpis.push(key);
    else if (delta.direction === 'unchanged') unchangedKpis.push(key);
    else unavailableKpis.push(key);
  }

  const criticalCount = warnings.filter((w) => w.severity === 'critical').length;
  const hasCriticalWarnings = criticalCount > 0;

  let verdict: ReportDiffVerdict;
  let baseHeadline: string;
  if (regressedKpis.length === 0 && improvedKpis.length === 0 && unchangedKpis.length === 0) {
    verdict = 'inconclusive';
    baseHeadline = 'No comparable directional KPIs available across both snapshots.';
  } else if (regressedKpis.length > 0 && improvedKpis.length > 0) {
    verdict = 'mixed';
    baseHeadline = `Mixed results: ${improvedKpis.length} KPI(s) improved, ${regressedKpis.length} regressed.`;
  } else if (regressedKpis.length > 0) {
    verdict = 'regressed';
    baseHeadline = `Regressed: ${regressedKpis.length} KPI(s) worsened with no improvements.`;
  } else if (improvedKpis.length > 0) {
    verdict = 'improved';
    baseHeadline = `Improved: ${improvedKpis.length} KPI(s) improved with no regressions.`;
  } else {
    verdict = 'unchanged';
    baseHeadline = 'No significant KPI changes outside noise floors.';
  }

  const headline = hasCriticalWarnings
    ? `${baseHeadline} (${criticalCount} critical condition mismatch${criticalCount === 1 ? '' : 'es'})`
    : baseHeadline;

  return {
    verdict,
    hasCriticalWarnings,
    regressedKpis,
    improvedKpis,
    unchangedKpis,
    unavailableKpis,
    headline,
  };
}

/**
 * Computes a complete, deterministic Before vs After comparison between two `ReportSnapshotV1`
 * snapshots, including KPI deltas, per-screen diffs with paired-only rollups, per-library diffs
 * with third-party main-thread share shift, and condition-mismatch warnings.
 */
export function diffReportSnapshots(before: ReportSnapshotV1, after: ReportSnapshotV1): ReportDiff {
  const warnings = detectComparisonWarnings(before, after);
  const kpis = diffReportKpis(before.aggregates.kpis, after.aggregates.kpis);
  const { rows: screens, pairedSummary: pairedScreens } = diffReportScreens(
    before.aggregates.byScreen,
    after.aggregates.byScreen,
  );
  const libraries = diffReportLibraries(
    before.aggregates.byLibrary,
    after.aggregates.byLibrary,
    before.aggregates.kpis.thirdPartyMainThreadSharePercent,
    after.aggregates.kpis.thirdPartyMainThreadSharePercent,
  );
  const verdict = buildVerdict(kpis, warnings);

  return {
    before: summarizeSide(before),
    after: summarizeSide(after),
    verdict,
    warnings,
    kpis,
    screens,
    pairedScreens,
    libraries,
  };
}
