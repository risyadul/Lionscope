/**
 * Single constants module for Lionscope Reports analysis thresholds, deadbands, and UI copy
 * (ADR 0006 §5).
 *
 * Strictly dependency-free so `@lionscope/protocol/reports` stays safe for the browser dashboard
 * under a strict `default-src 'self'` CSP.
 *
 * Metric deadband definitions are ported from closed PR #142
 * (`origin/feat/report-diff-engine`, `protocol/src/reportDiff.ts`).
 */
import type { BreakdownCategory } from '../types.ts';

// ---------------------------------------------------------------------------
// Status & evidence vocabularies
// ---------------------------------------------------------------------------

export const REPORT_STATUSES = ['ok', 'a_bit_slow', 'sometimes_slow', 'slow', 'unavailable'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const NOT_AVAILABLE_YET = 'Not available yet' as const;
export const NOT_ENOUGH_DATA = 'Not enough data' as const;
export const NO_REAL_CHANGE = 'No real change' as const;
export const NOT_COMPARABLE = 'Not comparable' as const;
export const COMPARABLE_LABEL = 'Comparable' as const;

export const REPORT_STATUS_LABELS: Readonly<Record<ReportStatus, string>> = Object.freeze({
  ok: 'OK',
  a_bit_slow: 'A bit slow',
  sometimes_slow: 'Sometimes slow',
  slow: 'Slow',
  unavailable: NOT_AVAILABLE_YET,
});

export const EVIDENCE_LEVELS = ['MEASURED', 'SUSPECTED'] as const;
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

// ---------------------------------------------------------------------------
// Default thresholds & limits (ADR 0006 §5)
// ---------------------------------------------------------------------------

/** Screen time-to-ready strictly below this (ms) is classified as OK (`< 1.0 s`). */
export const TIME_TO_READY_OK_MAX_MS = 1_000;

/**
 * Screen time-to-ready up to and including this (ms) is `A bit slow` (`1.0–1.5 s`);
 * strictly above this is `Slow` (`> 1.5 s`).
 */
export const TIME_TO_READY_SLOW_THRESHOLD_MS = 1_500;

/** Android vitals startup TTID limits (ms): at or above the limit is `Slow`. */
export const STARTUP_VITALS_LIMITS_MS: Readonly<Record<'cold' | 'warm' | 'hot', number>> = Object.freeze({
  cold: 5_000,
  warm: 2_000,
  hot: 1_500,
});

/** Overall session late-frame percentage strictly below this (`< 5%`) is classified as `OK`. */
export const LATE_FRAMES_OK_MAX_PERCENT = 5;

/**
 * Overall session late-frame percentage from `LATE_FRAMES_OK_MAX_PERCENT` up to and including this
 * (`5%–10%`) is classified as `A bit slow`; strictly above this (`> 10%`) is `Slow`.
 * Clustering around screen opens drives only the `SUSPECTED` correlation note, never this status.
 */
export const LATE_FRAMES_SLOW_THRESHOLD_PERCENT = 10;

/** Maximum number of findings surfaced on the Reports Overview page. */
export const MAX_OVERVIEW_FINDINGS = 3;

/** Minimum ready visits required on both before and after sides for per-screen comparison. */
export const COMPARISON_MIN_VISITS_PER_SIDE = 3;

/** Minimum total recorded frames required on both before and after sides before judging late frames. */
export const COMPARISON_MIN_FRAMES_PER_SIDE = 1_000;

/** Minimum absolute Δmedian time-to-ready (ms) required before calling a real change. */
export const COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS = 100;

/** Minimum relative Δmedian time-to-ready (%) required before calling a real change. */
export const COMPARISON_TIME_TO_READY_REL_DEADBAND_PERCENT = 10;

/** Duration of one minute bucket (ms) for late-frame clustering around screen opens. */
export const MINUTE_MS = 60_000;

/** Minimum duration (ms) formatted as seconds with 2 decimals (`0.10 s`); smaller reads as ms. */
export const TIME_FORMAT_SECONDS_FROM_MS = 100;

/** Minimum duration (ms) rounded to whole milliseconds; smaller keeps 1 decimal (dropping `.0`). */
export const TIME_FORMAT_WHOLE_MS_FROM_MS = 10;

/** Minimum late frames in screen-open minutes required to flag a late-frame cluster. */
export const LATE_FRAME_CLUSTER_MIN_LATE_FRAMES = 10;

/** Minimum non-open baseline duration (ms) required before flagging a late-frame cluster (one full minute). */
export const LATE_FRAME_CLUSTER_MIN_BASELINE_MS = MINUTE_MS;

/** Minimum open-minute vs non-open-minute late-frame rate ratio to flag clustering. */
export const LATE_FRAME_CLUSTER_MIN_RATE_RATIO = 2;

/** Approximate frame budget duration (ms) used to rank late-frame cluster impact against time lost. */
export const LATE_FRAME_ESTIMATED_COST_MS = 16.67;

/** Session duration ratio at or above which comparability emits a non-blocking `duration_skew` notice (from PR #142). */
export const DURATION_SKEW_RATIO = 2;

/** Display refresh-rate tolerance (Hz) above which comparability emits a `different_refresh_rate` notice. */
export const REFRESH_RATE_MISMATCH_TOLERANCE_HZ = 1;

/** Consolidated readonly view of all default Reports analysis thresholds. */
export const REPORT_THRESHOLDS = Object.freeze({
  timeToReadyOkMaxMs: TIME_TO_READY_OK_MAX_MS,
  timeToReadySlowThresholdMs: TIME_TO_READY_SLOW_THRESHOLD_MS,
  startupVitalsLimitsMs: STARTUP_VITALS_LIMITS_MS,
  lateFramesOkMaxPercent: LATE_FRAMES_OK_MAX_PERCENT,
  lateFramesSlowThresholdPercent: LATE_FRAMES_SLOW_THRESHOLD_PERCENT,
  maxOverviewFindings: MAX_OVERVIEW_FINDINGS,
  comparisonMinVisitsPerSide: COMPARISON_MIN_VISITS_PER_SIDE,
  comparisonMinFramesPerSide: COMPARISON_MIN_FRAMES_PER_SIDE,
  comparisonTimeToReadyAbsDeadbandMs: COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS,
  comparisonTimeToReadyRelDeadbandPercent: COMPARISON_TIME_TO_READY_REL_DEADBAND_PERCENT,
  minuteMs: MINUTE_MS,
  lateFrameClusterMinLateFrames: LATE_FRAME_CLUSTER_MIN_LATE_FRAMES,
  lateFrameClusterMinBaselineMs: LATE_FRAME_CLUSTER_MIN_BASELINE_MS,
  lateFrameClusterMinRateRatio: LATE_FRAME_CLUSTER_MIN_RATE_RATIO,
  lateFrameEstimatedCostMs: LATE_FRAME_ESTIMATED_COST_MS,
  durationSkewRatio: DURATION_SKEW_RATIO,
  refreshRateMismatchToleranceHz: REFRESH_RATE_MISMATCH_TOLERANCE_HZ,
});

// ---------------------------------------------------------------------------
// Ported PR #142 metric delta & deadband contracts
// ---------------------------------------------------------------------------

/**
 * `not_enough_data` is used by app start deltas (< 3 launches with a TTID on a side) and late-frame
 * deltas (< 1,000 frames on a side). `not_comparable` is used when app start sources differ (SDK vs adb).
 */
export const METRIC_DIRECTIONS = [
  'improved',
  'regressed',
  'unchanged',
  'unavailable',
  'not_enough_data',
  'not_comparable',
] as const;
export type MetricDirection = (typeof METRIC_DIRECTIONS)[number];

export const METRIC_POLARITIES = ['lower_is_better', 'higher_is_better', 'neutral'] as const;
export type MetricPolarity = (typeof METRIC_POLARITIES)[number];

/**
 * Two-tier deadband noise floor ported from closed PR #142 (`protocol/src/reportDiff.ts`):
 * - Changes with `|delta| < absThreshold` are always classified as `'unchanged'`.
 * - When `relPercentThreshold > 0` and `deltaPercent !== null`, changes with
 *   `|deltaPercent| < relPercentThreshold` AND `|delta| < softAbsThreshold` are also classified as
 *   `'unchanged'` (while changes with `|delta| >= softAbsThreshold` are never suppressed by
 *   percentage noise alone).
 * - Discrete failure counts set `relPercentThreshold: 0` and `absThreshold: 0` so regressions like
 *   `100 -> 101` are never hidden as `'unchanged'`.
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

/** Explicit per-unit deadband noise floors ported from closed PR #142 (`protocol/src/reportDiff.ts`). */
export const METRIC_DEADBANDS = Object.freeze({
  /** Exact comparison with no deadband (used for neutral metrics and discrete counts). */
  exact: Object.freeze<MetricDeadband>({
    absThreshold: 0,
    softAbsThreshold: 0,
    relPercentThreshold: 0,
  }),
  /** Discrete failure counts (stalls, crashes, ANRs). Relative-% deadband is disabled. */
  failureCount: Object.freeze<MetricDeadband>({
    absThreshold: 0,
    softAbsThreshold: 0,
    relPercentThreshold: 0,
  }),
  /** Percentage metrics (late frame %, jank %): 0.5 pp floor, 2.0 pp soft cap. */
  percent: Object.freeze<MetricDeadband>({
    absThreshold: 0.5,
    softAbsThreshold: 2.0,
    relPercentThreshold: 5,
  }),
  /** Fine-grained durations (ms): 1.0 ms floor, 5.0 ms soft cap. */
  timeMs: Object.freeze<MetricDeadband>({
    absThreshold: 1.0,
    softAbsThreshold: 5.0,
    relPercentThreshold: 5,
  }),
  /**
   * User-facing latencies, ported from #142: 5.0 ms floor, 25.0 ms soft cap. Not used by Compare today: app start
   * TTID is judged like a screen's time to ready instead (`COMPARISON_MIN_VISITS_PER_SIDE` measured launches per
   * side, "No real change" within `max(100 ms, 10 %)`), see `computeStartupDelta` in compare.ts and ADR 0006.
   */
  latencyMs: Object.freeze<MetricDeadband>({
    absThreshold: 5.0,
    softAbsThreshold: 25.0,
    relPercentThreshold: 5,
  }),
  /** Memory metrics (PSS in MB): 2.0 MB floor, 16.0 MB soft cap. */
  memoryMb: Object.freeze<MetricDeadband>({
    absThreshold: 2.0,
    softAbsThreshold: 16.0,
    relPercentThreshold: 5,
  }),
  /** Raw frame counts: 1 frame floor, 5 frames soft cap, 5% relative floor. */
  frameCount: Object.freeze<MetricDeadband>({
    absThreshold: 1,
    softAbsThreshold: 5,
    relPercentThreshold: 5,
  }),
});

// ---------------------------------------------------------------------------
// Plain-English breakdown labels, confirmation notes, and advice
// ---------------------------------------------------------------------------

export const BREAKDOWN_CATEGORY_LABELS: Readonly<Record<BreakdownCategory, string>> = Object.freeze({
  api: 'API requests',
  db: 'Database queries',
  inflate: 'Layout inflation',
  main_thread: 'Main thread work',
  image: 'Image loading',
  third_party_sdk: 'Third-party SDKs',
  other: 'Other waiting work',
});

export const BREAKDOWN_CATEGORY_SHORT_LABELS: Readonly<Record<BreakdownCategory, string>> = Object.freeze({
  api: 'API',
  db: 'DB',
  inflate: 'Inflate',
  main_thread: 'Main thread',
  image: 'Images',
  third_party_sdk: 'Third-party SDK',
  other: 'Other',
});

/** Plain-English "what would confirm it" notes when a waiting-path category is SUSPECTED. */
export const BREAKDOWN_SUSPECTED_CONFIRM_NOTES: Readonly<Record<BreakdownCategory, string>> = Object.freeze({
  api: 'Open Show details to inspect causal request spans and verify that these network calls sat directly on the waiting path.',
  db: 'Open Show details to inspect causal Room or SQLite spans and confirm these database queries blocked readiness.',
  inflate:
    'Open Show details to inspect layout inflation spans and verify they executed directly on the waiting path.',
  main_thread:
    'Main-thread interval spans are not causally linked; inspect Show details method stats or record a Perfetto trace to confirm what blocked readiness.',
  image:
    'Open Show details to verify whether image decoding or fetches sat directly on the waiting path rather than running in parallel.',
  third_party_sdk:
    'Open Show details or record a Perfetto trace to confirm whether third-party SDK work delayed readiness.',
  other:
    'Open Show details to inspect the underlying spans and confirm whether this work directly delayed readiness.',
});

export const TIME_TO_READY_APPROXIMATE_CONFIRM_NOTE =
  'Time-to-ready was estimated from visit activity rather than a causal fully-drawn signal; call Lionscope.reportFullyDrawn() or Activity.reportFullyDrawn() to confirm exact readiness.';

export const PARALLEL_WORK_CONFIRM_NOTE =
  'This work ran off the waiting path or overlapped in the background; open Show details or record a Perfetto trace to confirm whether it contended with readiness.';

export const NO_BREAKDOWN_CONFIRM_NOTE =
  'No measured causal waiting-path breakdown was recorded; inspect Show details or record a Perfetto trace to confirm what caused the delay.';

export const STALLS_CONFIRM_NOTE =
  'Main-thread watchdog stalls are sampled over intervals; inspect Show details or record a Perfetto trace to confirm the exact blocking call.';

export const LATE_FRAME_CLUSTER_CONFIRM_NOTE =
  'Late frames clustered in the same minutes this screen opened, which is a time correlation; inspect Show details or record a Perfetto trace to confirm whether this screen caused the jank.';

export const LATE_FRAME_CLUSTER_MULTI_CONFIRM_NOTE =
  'Late frames clustered in the same minutes these screens opened, which is a time correlation; inspect Show details on each screen or record a Perfetto trace to confirm which work caused the jank.';

export const COMPARISON_APPROXIMATE_DRIVER_CONFIRM_NOTE =
  'Based on approximate or interval-attributed breakdown timings; open Show details on both sessions to confirm the change causally.';

export const BREAKDOWN_ADVICE: Readonly<Record<BreakdownCategory, string>> = Object.freeze({
  api: 'Prefetch critical API calls earlier, trim payload sizes, or render cached state before waiting on the network.',
  db: 'Move blocking database reads off the main thread, add missing indexes, or narrow initial queries.',
  inflate:
    'Simplify deep view hierarchies, flatten nested containers, or defer off-screen views with ViewStub.',
  main_thread:
    'Break up heavy synchronous work on entry or move parsing, sorting, and formatting to a background dispatcher.',
  image:
    'Downsample images to target view bounds, preload key thumbnails, and avoid synchronous decoding on entry.',
  third_party_sdk: 'Defer non-essential third-party SDK initialization until after the screen is ready.',
  other: 'Inspect the slowest spans in Show details to pinpoint which operation blocked screen readiness.',
});
