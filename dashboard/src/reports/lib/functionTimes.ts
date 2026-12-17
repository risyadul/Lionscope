/**
 * Aggregates per-visit function timings from `detail.methodStats` (inclusive calls/totals),
 * joined by `(libIdx, methodIdx)` to recorded spans for marking and step own time, with an
 * honest threshold-qualified fallback to recorded spans when method stats are missing or empty.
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

export type FunctionTimesSource = 'method_stats' | 'spans';

export interface FunctionTime {
  readonly key: string;
  readonly name: string;
  readonly library: string;
  readonly spanIds: readonly number[];
  readonly calls: number;
  /** Inclusive total time across all tracked calls from `methodStats`; null in span-only fallback. */
  readonly totalMs: number | null;
  /** Own time across recorded spans only (excludes unrecorded short calls); null when no spans match. */
  readonly ownMs: number | null;
  readonly longestMs: number;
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

interface MutableSpanGroup {
  name: string;
  library: string;
  spanIds: number[];
  ownMs: number;
  longestMs: number;
}

interface MutableMethodStatGroup {
  name: string;
  library: string;
  calls: number;
  totalMs: number;
  longestMs: number;
  spanIds: readonly number[];
  ownMs: number | null;
}

function isHiddenDbSpan(span: PreparedDetailSpan): boolean {
  return span.labelHidden || span.name === DB_LABEL_HIDDEN;
}

/** Builds per-function timing rows from `detail.methodStats` when present, else falls back to spans. */
export function buildFunctionTimes(
  detail: DetailForFunctionTimes,
  spans: readonly PreparedDetailSpan[],
): FunctionTimesSummary {
  const stats = detail.methodStats;
  if (stats !== null && stats.rows.length > 0) {
    return buildFromMethodStats(detail, stats, spans);
  }
  return buildFromSpans(detail, spans);
}

function buildFromMethodStats(
  detail: DetailForFunctionTimes,
  stats: NonNullable<DetailForFunctionTimes['methodStats']>,
  spans: readonly PreparedDetailSpan[],
): FunctionTimesSummary {
  const spansByLabelKey = new Map<string, { spanIds: number[]; ownMs: number }>();
  for (const span of spans) {
    if (span.name === LABEL_OVERFLOW_PLACEHOLDER || isHiddenDbSpan(span)) continue;
    const joinKey = `${span.libIdx}:${span.nameIdx}`;
    const group = spansByLabelKey.get(joinKey);
    if (group) {
      group.spanIds.push(span.id);
      group.ownMs += span.selfMs;
    } else {
      spansByLabelKey.set(joinKey, { spanIds: [span.id], ownMs: span.selfMs });
    }
  }

  const rows: FunctionTime[] = [];
  const mergedNamed = new Map<string, MutableMethodStatGroup>();
  let hasTruncatedLabel = false;
  let hasHiddenDb = false;

  stats.rows.forEach((row, rowIndex) => {
    const library = detail.libraries[row.libIdx] ?? 'unknown';

    if (row.methodIdx === undefined) {
      rows.push({
        key: `ms-lib:${rowIndex}:${row.libIdx}`,
        name: `All functions in ${library}`,
        library,
        spanIds: [],
        calls: row.count,
        totalMs: row.totalMs,
        ownMs: null,
        longestMs: row.maxMs,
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
        name: 'Name omitted (label limit)',
        library,
        spanIds: [],
        calls: row.count,
        totalMs: row.totalMs,
        ownMs: null,
        longestMs: row.maxMs,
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
        name: 'Hidden database query',
        library,
        spanIds: [],
        calls: row.count,
        totalMs: row.totalMs,
        ownMs: null,
        longestMs: row.maxMs,
        isTruncatedLabel: false,
        isHiddenDb: true,
        isLibraryAggregate: false,
      });
      return;
    }

    const joinKey = `${row.libIdx}:${row.methodIdx}`;
    const existing = mergedNamed.get(joinKey);
    if (existing) {
      existing.calls += row.count;
      existing.totalMs += row.totalMs;
      if (row.maxMs > existing.longestMs) existing.longestMs = row.maxMs;
    } else {
      const matched = spansByLabelKey.get(joinKey);
      mergedNamed.set(joinKey, {
        name: rawName,
        library,
        calls: row.count,
        totalMs: row.totalMs,
        longestMs: row.maxMs,
        spanIds: matched ? matched.spanIds : [],
        ownMs: matched ? matched.ownMs : null,
      });
    }
  });

  for (const [key, group] of mergedNamed) {
    rows.push({
      key,
      name: group.name,
      library: group.library,
      spanIds: group.spanIds,
      calls: group.calls,
      totalMs: group.totalMs,
      ownMs: group.ownMs,
      longestMs: group.longestMs,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
  }

  rows.sort(
    (a, b) =>
      (b.totalMs ?? 0) - (a.totalMs ?? 0) ||
      b.longestMs - a.longestMs ||
      b.calls - a.calls ||
      compareCodePoints(a.name, b.name) ||
      compareCodePoints(a.library, b.library) ||
      compareCodePoints(a.key, b.key),
  );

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
  const byKey = new Map<string, MutableSpanGroup>();
  let hasTruncatedLabel = false;
  let hasHiddenDb = false;

  for (const span of spans) {
    if (span.name === LABEL_OVERFLOW_PLACEHOLDER) {
      hasTruncatedLabel = true;
      rows.push({
        key: `span-truncated:${span.id}`,
        name: 'Name omitted (label limit)',
        library: span.library,
        spanIds: [span.id],
        calls: 1,
        totalMs: null,
        ownMs: span.selfMs,
        longestMs: span.durationMs,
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
        name: 'Hidden database query',
        library: span.library,
        spanIds: [span.id],
        calls: 1,
        totalMs: null,
        ownMs: span.selfMs,
        longestMs: span.durationMs,
        isTruncatedLabel: false,
        isHiddenDb: true,
        isLibraryAggregate: false,
      });
      continue;
    }

    const key = `${span.libIdx}:${span.nameIdx}`;
    const group = byKey.get(key);
    if (group) {
      group.spanIds.push(span.id);
      group.ownMs += span.selfMs;
      if (span.durationMs > group.longestMs) group.longestMs = span.durationMs;
    } else {
      byKey.set(key, {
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
      name: group.name,
      library: group.library,
      spanIds: group.spanIds,
      calls: group.spanIds.length,
      totalMs: null,
      ownMs: group.ownMs,
      longestMs: group.longestMs,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
  }

  rows.sort(
    (a, b) =>
      (b.ownMs ?? 0) - (a.ownMs ?? 0) ||
      b.longestMs - a.longestMs ||
      b.calls - a.calls ||
      compareCodePoints(a.name, b.name) ||
      compareCodePoints(a.library, b.library) ||
      compareCodePoints(a.key, b.key),
  );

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
