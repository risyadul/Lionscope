/**
 * Aggregates per-visit function timings from `detail.methodStats` (inclusive calls/totals)
 * joined by `(libIdx, methodIdx)` to recorded spans, while keeping recorded semantic/uncovered
 * steps (API, DB, layout, image, lifecycle, etc.) in their own span-derived rows and reconciling
 * visit-boundary disagreements cleanly.
 */
import {
  DB_LABEL_HIDDEN,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_METHOD_STATS_ROWS,
  MAX_DETAIL_SPANS_PER_VISIT,
  compareCodePoints,
  type RecordedDetailRecord,
} from '@lionscope/protocol/reports';
import { pluralize, type PreparedDetailSpan } from './visitDetailModel.ts';

export const LABEL_OVERFLOW_PLACEHOLDER = '[truncated]' as const;
const FLOAT_EPSILON_MS = 1e-6;

export type FunctionTimesSource = 'method_stats' | 'spans';

export interface FunctionTime {
  readonly key: string;
  readonly rowSource: FunctionTimesSource;
  readonly name: string;
  readonly library: string;
  readonly spanIds: readonly number[];
  readonly calls: number;
  /** Inclusive total time across all tracked calls from `methodStats`; null on span-only rows. */
  readonly totalMs: number | null;
  /** Own time across recorded spans only (excludes unrecorded short calls); null when no spans match. */
  readonly ownMs: number | null;
  readonly longestMs: number;
  readonly boundaryAdjusted: boolean;
  readonly isTruncatedLabel: boolean;
  readonly isHiddenDb: boolean;
  readonly isLibraryAggregate: boolean;
}

export interface FunctionTimesSummary {
  readonly source: FunctionTimesSource;
  readonly rows: readonly FunctionTime[];
  readonly notes: readonly string[];
}

type DetailForFunctionTimes = Pick<
  RecordedDetailRecord,
  'labels' | 'libraries' | 'spansTruncated' | 'methodStats'
>;

interface SpanGroupStats {
  spanIds: number[];
  ownMs: number;
  longestMs: number;
}

interface MutableSpanGroup extends SpanGroupStats {
  name: string;
  library: string;
}

interface MutableMethodStatGroup {
  name: string;
  library: string;
  calls: number;
  totalMs: number;
  longestMs: number;
  matched: SpanGroupStats | undefined;
}

function isHiddenDbSpan(span: PreparedDetailSpan): boolean {
  return span.labelHidden || span.name === DB_LABEL_HIDDEN;
}

function compareFunctionRows(a: FunctionTime, b: FunctionTime): number {
  const primaryMs = (row: FunctionTime) => row.totalMs ?? row.ownMs ?? 0;
  return (
    primaryMs(b) - primaryMs(a) ||
    b.longestMs - a.longestMs ||
    b.calls - a.calls ||
    compareCodePoints(a.name, b.name) ||
    compareCodePoints(a.library, b.library) ||
    compareCodePoints(a.key, b.key)
  );
}

function appendSpanRows(
  spans: readonly PreparedDetailSpan[],
  rows: FunctionTime[],
): { hasTruncatedLabel: boolean; hasHiddenDb: boolean } {
  const byKey = new Map<string, MutableSpanGroup>();
  let hasTruncatedLabel = false;
  let hasHiddenDb = false;

  for (const span of spans) {
    if (span.name === LABEL_OVERFLOW_PLACEHOLDER) {
      hasTruncatedLabel = true;
      rows.push({
        key: `span-truncated:${span.id}`,
        rowSource: 'spans',
        name: 'Name omitted (label limit)',
        library: span.library,
        spanIds: [span.id],
        calls: 1,
        totalMs: null,
        ownMs: span.selfMs,
        longestMs: span.durationMs,
        boundaryAdjusted: false,
        isTruncatedLabel: true,
        isHiddenDb: false,
        isLibraryAggregate: false,
      });
      continue;
    }

    if (isHiddenDbSpan(span)) {
      hasHiddenDb = true;
      rows.push({
        key: `span-hidden-db:${span.id}`,
        rowSource: 'spans',
        name: 'Hidden database query',
        library: span.library,
        spanIds: [span.id],
        calls: 1,
        totalMs: null,
        ownMs: span.selfMs,
        longestMs: span.durationMs,
        boundaryAdjusted: false,
        isTruncatedLabel: false,
        isHiddenDb: true,
        isLibraryAggregate: false,
      });
      continue;
    }

    const groupKey = `span:${span.libIdx}:${span.nameIdx}`;
    const group = byKey.get(groupKey);
    if (group) {
      group.spanIds.push(span.id);
      group.ownMs += span.selfMs;
      if (span.durationMs > group.longestMs) group.longestMs = span.durationMs;
    } else {
      byKey.set(groupKey, {
        name: span.name,
        library: span.library,
        spanIds: [span.id],
        ownMs: span.selfMs,
        longestMs: span.durationMs,
      });
    }
  }

  for (const [key, group] of byKey) {
    rows.push({
      key,
      rowSource: 'spans',
      name: group.name,
      library: group.library,
      spanIds: group.spanIds,
      calls: group.spanIds.length,
      totalMs: null,
      ownMs: group.ownMs,
      longestMs: group.longestMs,
      boundaryAdjusted: false,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
  }

  return { hasTruncatedLabel, hasHiddenDb };
}

/** Builds per-function timing rows from `detail.methodStats` + uncovered spans, or falls back to spans. */
export function buildFunctionTimes(
  detail: DetailForFunctionTimes,
  spans: readonly PreparedDetailSpan[],
  source: 'live' | 'recording' = 'recording',
): FunctionTimesSummary {
  const partialLive = source === 'live' && detail.spansTruncated;
  const input = partialLive ? { ...detail, spansTruncated: false } : detail;
  const stats = input.methodStats;
  const result =
    stats && stats.rows.length > 0 ? buildFromMethodStats(input, stats, spans) : buildFromSpans(input, spans);
  if (!partialLive) return result;
  return {
    ...result,
    notes: [
      ...result.notes,
      'Only loaded steps are shown. More steps may be available or may have been dropped by the SDK.',
    ],
  };
}

function buildFromMethodStats(
  detail: DetailForFunctionTimes,
  stats: NonNullable<DetailForFunctionTimes['methodStats']>,
  spans: readonly PreparedDetailSpan[],
): FunctionTimesSummary {
  const spansByLabelKey = new Map<string, SpanGroupStats>();
  for (const span of spans) {
    if (span.name === LABEL_OVERFLOW_PLACEHOLDER || isHiddenDbSpan(span)) continue;
    const joinKey = `${span.libIdx}:${span.nameIdx}`;
    const group = spansByLabelKey.get(joinKey);
    if (group) {
      group.spanIds.push(span.id);
      group.ownMs += span.selfMs;
      if (span.durationMs > group.longestMs) group.longestMs = span.durationMs;
    } else {
      spansByLabelKey.set(joinKey, {
        spanIds: [span.id],
        ownMs: span.selfMs,
        longestMs: span.durationMs,
      });
    }
  }

  const rows: FunctionTime[] = [];
  const mergedNamed = new Map<string, MutableMethodStatGroup>();
  const joinedKeys = new Set<string>();
  let hasTruncatedLabel = false;
  let hasHiddenDb = false;
  let hasBoundaryAdjustment = false;

  stats.rows.forEach((row, rowIndex) => {
    const library = detail.libraries[row.libIdx] ?? 'unknown';

    if (row.methodIdx === undefined) {
      rows.push({
        key: `ms-lib:${rowIndex}:${row.libIdx}`,
        rowSource: 'method_stats',
        name: `All functions in ${library}`,
        library,
        spanIds: [],
        calls: row.count,
        totalMs: Math.max(row.totalMs, row.maxMs),
        ownMs: null,
        longestMs: row.maxMs,
        boundaryAdjusted: false,
        isTruncatedLabel: false,
        isHiddenDb: false,
        isLibraryAggregate: true,
      });
      return;
    }

    const rawName = detail.labels[row.methodIdx] ?? '';
    if (rawName === LABEL_OVERFLOW_PLACEHOLDER) {
      hasTruncatedLabel = true;
      rows.push({
        key: `ms-truncated:${rowIndex}`,
        rowSource: 'method_stats',
        name: 'Name omitted (label limit)',
        library,
        spanIds: [],
        calls: row.count,
        totalMs: Math.max(row.totalMs, row.maxMs),
        ownMs: null,
        longestMs: row.maxMs,
        boundaryAdjusted: false,
        isTruncatedLabel: true,
        isHiddenDb: false,
        isLibraryAggregate: false,
      });
      return;
    }

    if (rawName === DB_LABEL_HIDDEN) {
      hasHiddenDb = true;
      rows.push({
        key: `ms-hidden-db:${rowIndex}`,
        rowSource: 'method_stats',
        name: 'Hidden database query',
        library,
        spanIds: [],
        calls: row.count,
        totalMs: Math.max(row.totalMs, row.maxMs),
        ownMs: null,
        longestMs: row.maxMs,
        boundaryAdjusted: false,
        isTruncatedLabel: false,
        isHiddenDb: true,
        isLibraryAggregate: false,
      });
      return;
    }

    const joinKey = `${row.libIdx}:${row.methodIdx}`;
    joinedKeys.add(joinKey);
    const existing = mergedNamed.get(joinKey);
    if (existing) {
      existing.calls += row.count;
      existing.totalMs += row.totalMs;
      if (row.maxMs > existing.longestMs) existing.longestMs = row.maxMs;
    } else {
      mergedNamed.set(joinKey, {
        name: rawName,
        library,
        calls: row.count,
        totalMs: row.totalMs,
        longestMs: row.maxMs,
        matched: spansByLabelKey.get(joinKey),
      });
    }
  });

  for (const [key, group] of mergedNamed) {
    const { matched } = group;
    const stepCount = matched ? matched.spanIds.length : 0;
    const stepOwnMs = matched ? matched.ownMs : null;
    const stepLongestMs = matched ? matched.longestMs : 0;
    const boundaryAdjusted =
      matched !== undefined &&
      (stepCount > group.calls ||
        matched.ownMs > group.totalMs + FLOAT_EPSILON_MS ||
        stepLongestMs > group.longestMs + FLOAT_EPSILON_MS);
    if (boundaryAdjusted) hasBoundaryAdjustment = true;

    const longestMs = Math.max(group.longestMs, stepLongestMs);
    const totalMs = Math.max(group.totalMs, stepOwnMs ?? 0, longestMs);

    rows.push({
      key,
      rowSource: 'method_stats',
      name: group.name,
      library: group.library,
      spanIds: matched ? matched.spanIds : [],
      calls: Math.max(group.calls, stepCount),
      totalMs,
      ownMs: stepOwnMs,
      longestMs,
      boundaryAdjusted,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
  }

  // Retain all recorded spans not covered by a methodStats row (API, DB, inflate, image, etc.).
  const unjoinedSpans = spans.filter(
    (span) =>
      span.name === LABEL_OVERFLOW_PLACEHOLDER ||
      isHiddenDbSpan(span) ||
      !joinedKeys.has(`${span.libIdx}:${span.nameIdx}`),
  );
  const hasSpanOnlyRows = unjoinedSpans.length > 0;
  if (hasSpanOnlyRows) {
    const spanFlags = appendSpanRows(unjoinedSpans, rows);
    if (spanFlags.hasTruncatedLabel) hasTruncatedLabel = true;
    if (spanFlags.hasHiddenDb) hasHiddenDb = true;
  }

  rows.sort(compareFunctionRows);

  const notes: string[] = [];
  if (stats.truncated) {
    notes.push(
      `Method statistics were truncated at ${MAX_DETAIL_METHOD_STATS_ROWS} rows; lower-time functions may be missing.`,
    );
  }
  if ((stats.untracked ?? 0) > 0) {
    notes.push(
      `${pluralize(stats.untracked!, 'untracked call')} could not be recorded after the SDK method table filled up.`,
    );
  }
  if (hasBoundaryAdjustment) {
    notes.push(
      'Some steps started before or ended after this visit, so recorded steps and method statistics disagreed at the visit boundary; the larger count or duration is shown.',
    );
  }
  if (hasSpanOnlyRows) {
    notes.push(
      'Rows marked as recorded steps only (such as API, database, layout, or image work) count spans above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) because method statistics cover probed methods only.',
    );
  }
  if (detail.spansTruncated) {
    notes.push(
      `Recorded steps were capped at the ${MAX_DETAIL_SPANS_PER_VISIT} longest spans, so shorter steps may also be missing.`,
    );
  }
  if (hasTruncatedLabel) {
    notes.push(
      `More than ${MAX_DETAIL_LABELS} labels were recorded; functions beyond the limit are listed separately with their names omitted instead of merged.`,
    );
  }
  if (hasHiddenDb) {
    notes.push('Hidden database queries are listed separately because Storage read was off while recording.');
  }

  return { source: 'method_stats', rows, notes };
}

function buildFromSpans(
  detail: DetailForFunctionTimes,
  spans: readonly PreparedDetailSpan[],
): FunctionTimesSummary {
  const rows: FunctionTime[] = [];
  const { hasTruncatedLabel, hasHiddenDb } = appendSpanRows(spans, rows);
  rows.sort(compareFunctionRows);

  const notes: string[] = [
    detail.methodStats === null
      ? 'Method statistics were not recorded for this visit, so only recorded steps above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) are counted here. Shorter calls are not included.'
      : 'No per-method statistics rows were kept for this visit, so only recorded steps above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) are counted here. Shorter calls are not included.',
  ];
  if (detail.methodStats?.truncated) {
    notes.push(
      `Method statistics were truncated at ${MAX_DETAIL_METHOD_STATS_ROWS} rows; lower-time functions may be missing.`,
    );
  }
  if ((detail.methodStats?.untracked ?? 0) > 0) {
    notes.push(
      `${pluralize(detail.methodStats!.untracked!, 'untracked call')} could not be recorded after the SDK method table filled up.`,
    );
  }
  if (detail.spansTruncated) {
    notes.push(
      `Recorded steps were capped at the ${MAX_DETAIL_SPANS_PER_VISIT} longest spans, so shorter steps may also be missing.`,
    );
  }
  if (hasTruncatedLabel) {
    notes.push(
      `More than ${MAX_DETAIL_LABELS} labels were recorded; functions beyond the limit are listed separately with their names omitted instead of merged.`,
    );
  }
  if (hasHiddenDb) {
    notes.push('Hidden database queries are listed separately because Storage read was off while recording.');
  }

  return { source: 'spans', rows, notes };
}
