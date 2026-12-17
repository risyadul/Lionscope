/**
 * Pure statistical helpers, status classification, deadband evaluation, and plain-English formatting
 * for Lionscope Reports analysis (ADR 0006 §5).
 *
 * Strictly dependency-free (no I/O, no `Date.now()`, no `zod`).
 */
import type { RecordedStartupType } from '../types.ts';
import {
  COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS,
  COMPARISON_TIME_TO_READY_REL_DEADBAND_PERCENT,
  LATE_FRAMES_OK_MAX_PERCENT,
  LATE_FRAMES_SLOW_THRESHOLD_PERCENT,
  METRIC_DEADBANDS,
  NOT_AVAILABLE_YET,
  REPORT_STATUS_LABELS,
  STARTUP_VITALS_LIMITS_MS,
  TIME_FORMAT_SECONDS_FROM_MS,
  TIME_FORMAT_WHOLE_MS_FROM_MS,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  type MetricDeadband,
  type MetricDelta,
  type MetricDirection,
  type MetricPolarity,
  type ReportStatus,
} from './constants.ts';

/** Normalizes IEEE-754 `-0` to `0`. */
export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Deterministic, locale-independent UTF-16 code-unit comparison (`-1`, `0`, or `1`). */
export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Exact deterministic median over finite numbers (`null` for empty input).
 * Never mutates the input array.
 */
export function computeMedian(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return normalizeZero(sorted[mid]!);
  }
  return normalizeZero((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * Nearest-rank percentile (`p` clamped to `0..100`), matching `protocol/src/insights/frames.ts`
 * and `server/src/metrics/frames.ts`. Returns `null` for empty input; never mutates `values`.
 */
export function computePercentile(values: readonly number[], p: number): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const clampedP = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0;
  // Multiply before dividing so binary floats like (14 / 100) * 100 do not round rank up by 1.
  const rank = Math.ceil((clampedP * sorted.length) / 100);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return normalizeZero(sorted[index]!);
}

export interface TimingDistribution {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
  fastestMs: number | null;
  slowestMs: number | null;
}

/** Computes count, median, p90, fastest, and slowest over non-negative finite durations (ms). */
export function computeTimingDistribution(values: readonly number[]): TimingDistribution {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (valid.length === 0) {
    return {
      count: 0,
      medianMs: null,
      p90Ms: null,
      fastestMs: null,
      slowestMs: null,
    };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  return {
    count: sorted.length,
    medianMs: computeMedian(sorted),
    p90Ms: computePercentile(sorted, 90),
    fastestMs: normalizeZero(sorted[0]!),
    slowestMs: normalizeZero(sorted[sorted.length - 1]!),
  };
}

/**
 * Classifies screen time-to-ready (ms) against ADR 0006 §5 thresholds:
 * - `OK`: `< 1000 ms`
 * - `A bit slow`: `1000..1500 ms` (inclusive)
 * - `Slow`: `> 1500 ms`
 * - `Not available yet`: `null` or invalid
 */
export function classifyTimeToReadyStatus(timeToReadyMs: number | null): ReportStatus {
  if (timeToReadyMs === null || !Number.isFinite(timeToReadyMs) || timeToReadyMs < 0) {
    return 'unavailable';
  }
  if (timeToReadyMs < TIME_TO_READY_OK_MAX_MS) return 'ok';
  if (timeToReadyMs <= TIME_TO_READY_SLOW_THRESHOLD_MS) return 'a_bit_slow';
  return 'slow';
}

/**
 * Classifies a screen against ADR 0006 §5 + R12 thresholds (first match wins):
 * - `'unavailable'` when median time-to-ready is missing/invalid
 * - `'slow'` when typical (median) visit is `> 1500 ms`
 * - `'sometimes_slow'` when typical visit is not slow but `slowVisitCount > 0`
 * - `'a_bit_slow'` when median is `1000..1500 ms`
 * - `'ok'` otherwise (`< 1000 ms`)
 */
export function classifyScreenStatus(
  medianTimeToReadyMs: number | null,
  slowVisitCount: number,
): ReportStatus {
  if (medianTimeToReadyMs === null || !Number.isFinite(medianTimeToReadyMs) || medianTimeToReadyMs < 0) {
    return 'unavailable';
  }
  if (medianTimeToReadyMs > TIME_TO_READY_SLOW_THRESHOLD_MS) return 'slow';
  if (Number.isFinite(slowVisitCount) && slowVisitCount > 0) return 'sometimes_slow';
  if (medianTimeToReadyMs >= TIME_TO_READY_OK_MAX_MS) return 'a_bit_slow';
  return 'ok';
}

/**
 * Classifies startup TTID (ms) against Android vitals limits:
 * - `cold >= 5000 ms`, `warm >= 2000 ms`, `hot >= 1500 ms` → `'slow'`, else `'ok'`.
 * - `'unknown'` launch type or `ttidMs === null` → `'unavailable'` (`"Not available yet"`), never guessed.
 */
export function classifyStartupStatus(launchType: RecordedStartupType, ttidMs: number | null): ReportStatus {
  if (launchType === 'unknown' || ttidMs === null || !Number.isFinite(ttidMs) || ttidMs < 0) {
    return 'unavailable';
  }
  return ttidMs >= STARTUP_VITALS_LIMITS_MS[launchType] ? 'slow' : 'ok';
}

/**
 * Classifies overall session late-frame percentage against ADR 0006 §5 thresholds:
 * - `OK`: `< 5%`
 * - `A bit slow`: `5%–10%` (inclusive)
 * - `Slow`: `> 10%`
 * - `Not available yet`: `null` or invalid
 *
 * Clustering around screen opens drives only the `SUSPECTED` correlation note, never this status.
 */
export function classifyLateFramesStatus(latePercent: number | null): ReportStatus {
  if (latePercent === null || !Number.isFinite(latePercent) || latePercent < 0) {
    return 'unavailable';
  }
  if (latePercent < LATE_FRAMES_OK_MAX_PERCENT) return 'ok';
  if (latePercent <= LATE_FRAMES_SLOW_THRESHOLD_PERCENT) return 'a_bit_slow';
  return 'slow';
}

/** Maps a `ReportStatus` to its plain-English display label. */
export function statusLabelOf(status: ReportStatus): string {
  return REPORT_STATUS_LABELS[status];
}

const STATUS_SEVERITY_RANK: Readonly<Record<ReportStatus, number>> = {
  unavailable: 0,
  ok: 1,
  a_bit_slow: 2,
  sometimes_slow: 3,
  slow: 4,
};

/** Returns the worst status among `statuses` (`slow > sometimes_slow > a_bit_slow > ok > unavailable`). */
export function worstReportStatus(statuses: readonly ReportStatus[]): ReportStatus {
  let worst: ReportStatus = 'unavailable';
  for (const status of statuses) {
    if (STATUS_SEVERITY_RANK[status] > STATUS_SEVERITY_RANK[worst]) {
      worst = status;
    }
  }
  return worst;
}

/**
 * Returns the noise-floor deadband (ms) for comparing `beforeMs` against another session's median:
 * `max(100 ms, 10% of |beforeMs|)`.
 */
export function computeTimeToReadyDeadbandMs(beforeMs: number): number {
  if (!Number.isFinite(beforeMs)) return COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS;
  return Math.max(
    COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS,
    (Math.abs(beforeMs) * COMPARISON_TIME_TO_READY_REL_DEADBAND_PERCENT) / 100,
  );
}

/**
 * Returns true when `|afterMs - beforeMs| < max(100 ms, 10% of |beforeMs|)` (`"No real change"`).
 */
export function isWithinTimeToReadyDeadband(beforeMs: number, afterMs: number): boolean {
  if (!Number.isFinite(beforeMs) || !Number.isFinite(afterMs)) return false;
  const absDelta = Math.abs(afterMs - beforeMs);
  if (absDelta < COMPARISON_TIME_TO_READY_ABS_DEADBAND_MS) return true;
  return absDelta * 100 < Math.abs(beforeMs) * COMPARISON_TIME_TO_READY_REL_DEADBAND_PERCENT;
}

/**
 * Computes a deterministic `MetricDelta` between `before` and `after` using the two-tier deadband
 * ported from closed PR #142 (`origin/feat/report-diff-engine`, `protocol/src/reportDiff.ts`).
 */
export function computeMetricDelta(
  before: number | null,
  after: number | null,
  polarity: MetricPolarity,
  deadband: MetricDeadband = METRIC_DEADBANDS.exact,
): MetricDelta {
  const b = before !== null && Number.isFinite(before) ? normalizeZero(before) : null;
  const a = after !== null && Number.isFinite(after) ? normalizeZero(after) : null;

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
    return {
      before: b,
      after: a,
      delta: 0,
      deltaPercent: 0,
      direction: 'unchanged',
      polarity,
    };
  }

  const delta = normalizeZero(a - b);
  const deltaPercent = b === 0 ? null : normalizeZero((delta / Math.abs(b)) * 100);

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

export interface FormatTimeOptions {
  /** Prepends `~` when the value or delta includes an estimated duration. */
  estimated?: boolean;
}

const MINUS_SIGN = '\u2212';

function formatTimeMagnitude(size: number): string {
  if (size === 0) return '0 s';
  if (Math.round(size) >= TIME_FORMAT_SECONDS_FROM_MS) {
    return `${(Math.round(size / 10) / 100).toFixed(2)} s`;
  }
  if (size >= TIME_FORMAT_WHOLE_MS_FROM_MS) {
    return `${Math.round(size)} ms`;
  }
  const rounded = Math.round(size * 10) / 10;
  if (rounded === 0) return '0 s';
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ms`;
}

/**
 * Formats a duration (ms) in plain English: seconds with two decimals from `0.1 s` (100 ms) up,
 * milliseconds below that (`45 ms`, `1.4 ms`, `0 s`), using U+2212 `−` for negative values and
 * optionally prefixed with `~` when estimated.
 */
export function formatMsPlain(ms: number | null | undefined, options?: FormatTimeOptions): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return NOT_AVAILABLE_YET;
  const normalized = normalizeZero(ms);
  const body = formatTimeMagnitude(Math.abs(normalized));
  const negative = normalized < 0 && body !== '0 s';
  return `${options?.estimated ? '~' : ''}${negative ? MINUS_SIGN : ''}${body}`;
}

/** Formats time-to-ready in plain English, prefixing `~` when `estimated` is true. */
export function formatReadyTimePlain(ms: number | null | undefined, estimated = false): string {
  return formatMsPlain(ms, estimated ? { estimated: true } : undefined);
}

/**
 * Formats a signed duration delta (ms) in plain English (`+0.31 s`, `−0.70 s`, `+40 ms`, `0 s`),
 * using U+2212 `−` for negative deltas and an optional `~` prefix for estimated changes.
 */
export function formatSignedDeltaPlain(
  deltaMs: number | null | undefined,
  options?: FormatTimeOptions,
): string {
  if (deltaMs === null || deltaMs === undefined || !Number.isFinite(deltaMs)) return NOT_AVAILABLE_YET;
  const normalized = normalizeZero(deltaMs);
  const body = formatTimeMagnitude(Math.abs(normalized));
  if (body === '0 s') return options?.estimated ? '~0 s' : '0 s';
  const sign = normalized > 0 ? '+' : MINUS_SIGN;
  return `${options?.estimated ? '~' : ''}${sign}${body}`;
}

/** Formats chart axis ticks consistently in seconds, using only as many decimals as `stepMs` needs. */
export function formatAxisTimePlain(ms: number, stepMs: number): string {
  if (!Number.isFinite(ms)) return NOT_AVAILABLE_YET;
  const normalized = normalizeZero(ms);
  if (normalized === 0) return '0 s';
  let decimals = 2;
  if (Number.isFinite(stepMs) && stepMs > 0) {
    const stepSec = Math.abs(stepMs) / 1_000;
    decimals = 3;
    for (let d = 0; d <= 3; d += 1) {
      const scaled = stepSec * 10 ** d;
      if (Math.abs(scaled - Math.round(scaled)) < 1e-6) {
        decimals = d;
        break;
      }
    }
  }
  const rounded = normalizeZero(Number((normalized / 1_000).toFixed(decimals)));
  if (rounded === 0) return '0 s';
  return `${rounded < 0 ? MINUS_SIGN : ''}${Math.abs(rounded).toFixed(decimals)} s`;
}
