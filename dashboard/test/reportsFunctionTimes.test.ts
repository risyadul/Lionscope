import { describe, expect, it } from 'vitest';
import {
  DB_LABEL_HIDDEN,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_SPANS_PER_VISIT,
  parseRecordedSessionObject,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { LABEL_OVERFLOW_PLACEHOLDER, buildFunctionTimes } from '../src/reports/lib/functionTimes.ts';
import { prepareDetailSpans } from '../src/reports/lib/visitDetailModel.ts';
import {
  ORDERS_MEDIAN_VISIT,
  buildDetailsSession,
  buildMaxSpansDetailsSession,
} from './reportsDetailsFixtures.ts';

function wrapDetailForValidation(detail: RecordedDetailRecord): RecordedSessionV1 {
  const base = buildDetailsSession();
  return {
    ...base,
    visits: [base.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!],
    details: [{ ...detail, visitId: ORDERS_MEDIAN_VISIT, slot: 'median' }],
  };
}

describe('Reports Show details Time per function aggregation', () => {
  it('uses methodStats for inclusive totals and joins to recorded spans by (libIdx, methodIdx), including 90x ~1.4 ms calls with no spans', () => {
    const session = buildDetailsSession();
    const visit = session.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!;
    const detail = session.details.find((d) => d.visitId === ORDERS_MEDIAN_VISIT)!;
    const prepared = prepareDetailSpans(visit, detail);
    const summary = buildFunctionTimes(detail, prepared);

    expect(summary.source).toBe('method_stats');
    expect(summary.notes).toEqual([]);

    // 90 sub-threshold ~1.4 ms calls exist only in methodStats and still appear honestly without span own time.
    const countries = summary.rows.find((r) => r.name === 'CountryJsonAdapter.fromJson');
    expect(countries).toEqual({
      key: '0:7',
      name: 'CountryJsonAdapter.fromJson',
      library: 'app',
      spanIds: [],
      calls: 90,
      totalMs: 126,
      ownMs: null,
      longestMs: 1.6,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });

    // Works even when the visit kept 0 spans above threshold.
    const zeroSpansSummary = buildFunctionTimes(detail, []);
    expect(zeroSpansSummary.source).toBe('method_stats');
    expect(zeroSpansSummary.rows.find((r) => r.name === 'CountryJsonAdapter.fromJson')).toMatchObject({
      calls: 90,
      totalMs: 126,
      ownMs: null,
      spanIds: [],
    });

    // Mixed long and short calls: methodStats says 12 calls (42 ms inclusive); 4 recorded spans supply marking & 24 ms ownMs.
    const bind = summary.rows.find((r) => r.name === 'ItemAdapter.bind');
    expect(bind).toEqual({
      key: '0:5',
      name: 'ItemAdapter.bind',
      library: 'app',
      spanIds: [10, 11, 12, 13],
      calls: 12,
      totalMs: 42,
      ownMs: 24,
      longestMs: 7,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
  });

  it('keeps identical function names from different libraries separate and keeps library-aggregate rows unjoined', () => {
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: ORDERS_MEDIAN_VISIT,
      screenKey: 'activity:com.example.App:Main',
      slot: 'median',
      labels: ['parse'],
      libraries: ['lib.a', 'lib.b'],
      spans: [
        {
          id: 1,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 1,
          thread: 'main',
          startOffsetMs: 0,
          durationMs: 20,
          selfMs: 18,
          attribution: 'causal',
          confidence: 'measured',
        },
        {
          id: 2,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 25,
          durationMs: 20,
          selfMs: 12,
          attribution: 'causal',
          confidence: 'measured',
        },
      ],
      spansTruncated: false,
      methodStats: {
        truncated: false,
        rows: [
          { libIdx: 1, methodIdx: 0, count: 3, totalMs: 40, maxMs: 20 },
          { libIdx: 0, methodIdx: 0, count: 3, totalMs: 40, maxMs: 20 },
          { libIdx: 1, count: 50, totalMs: 95, maxMs: 12 },
        ],
      },
    };
    const visit = buildDetailsSession().visits[0]!;
    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));

    expect(summary.rows[0]).toMatchObject({
      name: 'All functions in lib.b',
      library: 'lib.b',
      calls: 50,
      totalMs: 95,
      ownMs: null,
      spanIds: [],
      isLibraryAggregate: true,
    });
    expect(summary.rows.slice(1).map((r) => [r.library, r.name, r.spanIds, r.ownMs])).toEqual([
      ['lib.a', 'parse', [2], 12],
      ['lib.b', 'parse', [1], 18],
    ]);
  });

  it('falls back to spans with honest threshold wording when methodStats is missing or empty, including 1,500-span visits', () => {
    const session = buildMaxSpansDetailsSession();
    const visit = session.visits[0]!;
    const detail = session.details[0]!;
    const prepared = prepareDetailSpans(visit, detail);
    const summary = buildFunctionTimes(detail, prepared);

    expect(summary.source).toBe('spans');
    expect(summary.notes).toEqual([
      'Method statistics were not recorded for this visit, so only recorded steps above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) are counted here. Shorter calls are not included.',
    ]);
    expect(summary.rows.reduce((sum, r) => sum + r.spanIds.length, 0)).toBe(MAX_DETAIL_SPANS_PER_VISIT);
    const countries = summary.rows.find((r) => r.name === 'CountryJsonAdapter.fromJson');
    expect(countries).toMatchObject({
      library: 'app',
      calls: 90,
      totalMs: null,
      ownMs: 135,
      longestMs: 1.5,
    });
    expect(countries!.spanIds).toHaveLength(90);

    const emptyRowsFallback = buildFunctionTimes(
      {
        ...detail,
        spansTruncated: true,
        methodStats: { truncated: false, rows: [] },
      },
      prepared,
    );
    expect(emptyRowsFallback.source).toBe('spans');
    expect(emptyRowsFallback.notes).toEqual([
      'No per-method statistics rows were kept for this visit, so only recorded steps above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) are counted here. Shorter calls are not included.',
      'Recorded steps were capped at the 1500 longest spans, so shorter steps may also be missing.',
    ]);
  });

  it('shows honest notes when methodStats is truncated or has untracked calls', () => {
    const session = buildDetailsSession();
    const visit = session.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!;
    const detail = session.details.find((d) => d.visitId === ORDERS_MEDIAN_VISIT)!;
    const prepared = prepareDetailSpans(visit, detail);

    const summary = buildFunctionTimes(
      {
        ...detail,
        methodStats: {
          ...detail.methodStats!,
          truncated: true,
          untracked: 47,
        },
      },
      prepared,
    );

    expect(summary.source).toBe('method_stats');
    expect(summary.notes).toEqual([
      'Method statistics were truncated at 200 rows; lower-time functions may be missing.',
      '47 untracked calls could not be recorded after the SDK method table filled up.',
    ]);
  });

  it('keeps >512 overflow [truncated] functions and hidden database queries separate instead of merging them', () => {
    // Fill all 512 labels: 0..510 named labels + [511] as '[truncated]'.
    const labels = Array.from({ length: MAX_DETAIL_LABELS - 1 }, (_, i) => `fn_${i}`);
    labels.push(LABEL_OVERFLOW_PLACEHOLDER);
    labels[0] = DB_LABEL_HIDDEN;
    const overflowIdx = MAX_DETAIL_LABELS - 1;

    const spans: RecordedCompactSpan[] = [
      {
        id: 1,
        parent: null,
        kind: 'method',
        nameIdx: overflowIdx,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 0,
        durationMs: 25,
        selfMs: 25,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 2,
        parent: null,
        kind: 'method',
        nameIdx: overflowIdx,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 30,
        durationMs: 18,
        selfMs: 18,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 3,
        parent: null,
        kind: 'db',
        nameIdx: 0,
        labelHidden: true,
        libIdx: 1,
        thread: 47,
        startOffsetMs: 50,
        durationMs: 40,
        selfMs: 40,
        attribution: 'during_visit',
        confidence: 'approximate',
      },
      {
        id: 4,
        parent: null,
        kind: 'db',
        nameIdx: 0,
        labelHidden: true,
        libIdx: 1,
        thread: 47,
        startOffsetMs: 95,
        durationMs: 15,
        selfMs: 15,
        attribution: 'during_visit',
        confidence: 'approximate',
      },
    ];

    const detailWithStats: RecordedDetailRecord = {
      type: 'detail',
      visitId: ORDERS_MEDIAN_VISIT,
      screenKey: buildDetailsSession().visits[1]!.screenKey,
      slot: 'median',
      labels,
      libraries: ['app', 'androidx.room'],
      spans,
      spansTruncated: false,
      methodStats: {
        truncated: false,
        rows: [
          { libIdx: 0, methodIdx: overflowIdx, count: 5, totalMs: 80, maxMs: 25 },
          { libIdx: 0, methodIdx: overflowIdx, count: 3, totalMs: 45, maxMs: 18 },
          { libIdx: 1, methodIdx: 0, count: 2, totalMs: 60, maxMs: 40 },
          { libIdx: 1, methodIdx: 0, count: 1, totalMs: 15, maxMs: 15 },
        ],
      },
    };
    expect(parseRecordedSessionObject(wrapDetailForValidation(detailWithStats)).ok).toBe(true);

    const visit = buildDetailsSession().visits[1]!;
    const prepared = prepareDetailSpans(visit, detailWithStats);
    const msSummary = buildFunctionTimes(detailWithStats, prepared);

    const truncatedRows = msSummary.rows.filter((r) => r.isTruncatedLabel);
    expect(truncatedRows).toHaveLength(2);
    expect(truncatedRows.map((r) => [r.name, r.calls, r.totalMs, r.ownMs, r.spanIds])).toEqual([
      ['Name omitted (label limit)', 5, 80, null, []],
      ['Name omitted (label limit)', 3, 45, null, []],
    ]);

    const hiddenDbRows = msSummary.rows.filter((r) => r.isHiddenDb);
    expect(hiddenDbRows).toHaveLength(2);
    expect(hiddenDbRows.map((r) => [r.name, r.calls, r.totalMs, r.ownMs, r.spanIds])).toEqual([
      ['Hidden database query', 2, 60, null, []],
      ['Hidden database query', 1, 15, null, []],
    ]);
    expect(msSummary.notes).toEqual([
      'More than 512 labels were recorded; functions beyond the limit are listed separately with their names omitted instead of merged.',
      'Hidden database queries are listed separately because Storage read was off while recording.',
    ]);

    // Span-only fallback also keeps >512 overflow spans and hidden DB spans separate.
    const spanFallbackSummary = buildFunctionTimes({ ...detailWithStats, methodStats: null }, prepared);
    const fallbackTruncated = spanFallbackSummary.rows.filter((r) => r.isTruncatedLabel);
    expect(fallbackTruncated).toHaveLength(2);
    expect(fallbackTruncated.map((r) => [r.calls, r.spanIds, r.ownMs])).toEqual([
      [1, [1], 25],
      [1, [2], 18],
    ]);
    const fallbackHiddenDb = spanFallbackSummary.rows.filter((r) => r.isHiddenDb);
    expect(fallbackHiddenDb).toHaveLength(2);
    expect(fallbackHiddenDb.map((r) => [r.name, r.calls, r.spanIds])).toEqual([
      ['Hidden database query', 1, [3]],
      ['Hidden database query', 1, [4]],
    ]);
  });
});
