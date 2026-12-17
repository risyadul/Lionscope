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
import { buildWaterfallTree } from '../src/reports/lib/waterfallModel.ts';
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
    expect(summary.notes).toEqual([
      'Rows marked as recorded steps only (such as API, database, layout, or image work) count spans above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) because method statistics cover probed methods only.',
    ]);

    // Recorded semantic spans (API, DB, image, inflate) are kept alongside methodStats rows so nothing vanishes.
    expect(summary.rows.slice(0, 4).map((r) => [r.name, r.rowSource, r.calls, r.totalMs, r.ownMs])).toEqual([
      ['GET /v1/orders', 'spans', 1, null, 1_300],
      ['OrderDao.recent()', 'spans', 1, null, 480],
      ['load avatar', 'spans', 1, null, 200],
      ['OrdersActivity.onCreate', 'method_stats', 1, 180, 66],
    ]);
    expect(summary.rows.find((r) => r.name === 'inflate activity_orders')).toMatchObject({
      rowSource: 'spans',
      calls: 1,
      totalMs: null,
      ownMs: 90,
      longestMs: 90,
      spanIds: [2],
      boundaryAdjusted: false,
    });
    expect(summary.rows.flatMap((r) => r.spanIds).sort((a, b) => a - b)).toEqual(
      prepared.map((s) => s.id).sort((a, b) => a - b),
    );

    // 90 sub-threshold ~1.4 ms calls exist only in methodStats and still appear honestly without span own time.
    const countries = summary.rows.find((r) => r.name === 'CountryJsonAdapter.fromJson');
    expect(countries).toEqual({
      key: '0:7',
      rowSource: 'method_stats',
      name: 'CountryJsonAdapter.fromJson',
      library: 'app',
      spanIds: [],
      calls: 90,
      totalMs: 126,
      ownMs: null,
      longestMs: 1.6,
      boundaryAdjusted: false,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });

    // Works even when the visit kept 0 spans above threshold.
    const zeroSpansSummary = buildFunctionTimes(detail, []);
    expect(zeroSpansSummary.source).toBe('method_stats');
    expect(zeroSpansSummary.notes).toEqual([]);
    expect(zeroSpansSummary.rows.find((r) => r.name === 'CountryJsonAdapter.fromJson')).toMatchObject({
      rowSource: 'method_stats',
      calls: 90,
      totalMs: 126,
      ownMs: null,
      spanIds: [],
    });

    // Mixed long and short calls: methodStats says 12 calls (42 ms inclusive); 4 recorded spans supply marking & 24 ms ownMs.
    const bind = summary.rows.find((r) => r.name === 'ItemAdapter.bind');
    expect(bind).toEqual({
      key: '0:5',
      rowSource: 'method_stats',
      name: 'ItemAdapter.bind',
      library: 'app',
      spanIds: [10, 11, 12, 13],
      calls: 12,
      totalMs: 42,
      ownMs: 24,
      longestMs: 7,
      boundaryAdjusted: false,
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
      'Rows marked as recorded steps only (such as API, database, layout, or image work) count spans above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) because method statistics cover probed methods only.',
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
    expect(truncatedRows).toHaveLength(4);
    expect(truncatedRows.map((r) => [r.rowSource, r.name, r.calls, r.totalMs, r.ownMs, r.spanIds])).toEqual([
      ['method_stats', 'Name omitted (label limit)', 5, 80, null, []],
      ['method_stats', 'Name omitted (label limit)', 3, 45, null, []],
      ['spans', 'Name omitted (label limit)', 1, null, 25, [1]],
      ['spans', 'Name omitted (label limit)', 1, null, 18, [2]],
    ]);

    const hiddenDbRows = msSummary.rows.filter((r) => r.isHiddenDb);
    expect(hiddenDbRows).toHaveLength(4);
    expect(hiddenDbRows.map((r) => [r.rowSource, r.name, r.calls, r.totalMs, r.ownMs, r.spanIds])).toEqual([
      ['method_stats', 'Hidden database query', 2, 60, null, []],
      ['spans', 'Hidden database query', 1, null, 40, [3]],
      ['method_stats', 'Hidden database query', 1, 15, null, []],
      ['spans', 'Hidden database query', 1, null, 15, [4]],
    ]);
    expect(msSummary.notes).toEqual([
      'Rows marked as recorded steps only (such as API, database, layout, or image work) count spans above the SDK thresholds (default 2 ms for app methods, 1 ms for semantic steps) because method statistics cover probed methods only.',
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

  it('keeps identical function names from different libraries separate in span-only fallback mode', () => {
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: ORDERS_MEDIAN_VISIT,
      screenKey: buildDetailsSession().visits[0]!.screenKey,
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
      methodStats: null,
    };
    const visit = buildDetailsSession().visits[0]!;
    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));

    expect(summary.source).toBe('spans');
    expect(summary.rows.map((r) => [r.library, r.name, r.spanIds, r.ownMs])).toEqual([
      ['lib.b', 'parse', [1], 18],
      ['lib.a', 'parse', [2], 12],
    ]);
  });

  it('reconciles visit-boundary disagreements using larger counts/durations and emits an honest note', () => {
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: ORDERS_MEDIAN_VISIT,
      screenKey: buildDetailsSession().visits[1]!.screenKey,
      slot: 'median',
      labels: ['BoundaryAdapter.render'],
      libraries: ['app'],
      spans: [
        {
          id: 1,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: -50,
          durationMs: 70,
          selfMs: 70,
          attribution: 'causal',
          confidence: 'measured',
          carriedOver: true,
        },
        {
          id: 2,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 100,
          durationMs: 5,
          selfMs: 5,
          attribution: 'causal',
          confidence: 'measured',
        },
        {
          id: 3,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 110,
          durationMs: 5,
          selfMs: 5,
          attribution: 'causal',
          confidence: 'measured',
        },
      ],
      spansTruncated: false,
      methodStats: {
        truncated: false,
        rows: [{ libIdx: 0, methodIdx: 0, count: 2, totalMs: 10, maxMs: 5 }],
      },
    };

    const visit = buildDetailsSession().visits[1]!;
    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));

    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]).toEqual({
      key: '0:0',
      rowSource: 'method_stats',
      name: 'BoundaryAdapter.render',
      library: 'app',
      spanIds: [1, 2, 3],
      calls: 3,
      totalMs: 80,
      ownMs: 80,
      longestMs: 70,
      boundaryAdjusted: true,
      isTruncatedLabel: false,
      isHiddenDb: false,
      isLibraryAggregate: false,
    });
    expect(summary.notes).toContain(
      'Some steps started before or ended after this visit, so recorded steps and method statistics disagreed at the visit boundary; the larger count or duration is shown.',
    );
  });

  it('keeps uncovered same-name spans from another library separate when methodStats is present', () => {
    const visit = buildDetailsSession().visits[1]!;
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: visit.visitId,
      screenKey: visit.screenKey,
      slot: 'median',
      labels: ['parse'],
      libraries: ['lib.a', 'lib.b'],
      spans: [
        {
          id: 1,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 0,
          durationMs: 25,
          selfMs: 18,
          attribution: 'causal',
          confidence: 'measured',
        },
        {
          id: 2,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 1,
          thread: 'main',
          startOffsetMs: 30,
          durationMs: 20,
          selfMs: 12,
          attribution: 'causal',
          confidence: 'measured',
        },
      ],
      spansTruncated: false,
      methodStats: {
        truncated: false,
        rows: [{ libIdx: 0, methodIdx: 0, count: 2, totalMs: 40, maxMs: 25 }],
      },
    };
    expect(parseRecordedSessionObject(wrapDetailForValidation(detail)).ok).toBe(true);

    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));
    expect(
      summary.rows.map((r) => [r.rowSource, r.library, r.name, r.spanIds, r.calls, r.totalMs, r.ownMs]),
    ).toEqual([
      ['method_stats', 'lib.a', 'parse', [1], 2, 40, 18],
      ['spans', 'lib.b', 'parse', [2], 1, null, 12],
    ]);
  });

  it('avoids false boundary adjustments on IEEE-754 float sums while keeping ownMs <= totalMs', () => {
    const visit = buildDetailsSession().visits[1]!;
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: visit.visitId,
      screenKey: visit.screenKey,
      slot: 'median',
      labels: ['FloatSum.work'],
      libraries: ['app'],
      spans: [
        {
          id: 1,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 0,
          durationMs: 2.1,
          selfMs: 2.1,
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
          startOffsetMs: 5,
          durationMs: 2.2,
          selfMs: 2.2,
          attribution: 'causal',
          confidence: 'measured',
        },
      ],
      spansTruncated: false,
      methodStats: {
        truncated: false,
        rows: [{ libIdx: 0, methodIdx: 0, count: 2, totalMs: 4.3, maxMs: 2.2 }],
      },
    };

    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]!.boundaryAdjusted).toBe(false);
    expect(summary.rows[0]!.ownMs).toBeLessThanOrEqual(summary.rows[0]!.totalMs!);
    expect(summary.rows[0]!.longestMs).toBeLessThanOrEqual(summary.rows[0]!.totalMs!);
    expect(summary.notes).toEqual([]);
  });

  it('emits the spansTruncated note in methodStats mode even when every kept span joins a methodStats row', () => {
    const visit = buildDetailsSession().visits[1]!;
    const detail: RecordedDetailRecord = {
      type: 'detail',
      visitId: visit.visitId,
      screenKey: visit.screenKey,
      slot: 'median',
      labels: ['JoinedWork.run'],
      libraries: ['app'],
      spans: [
        {
          id: 1,
          parent: null,
          kind: 'method',
          nameIdx: 0,
          libIdx: 0,
          thread: 'main',
          startOffsetMs: 0,
          durationMs: 12,
          selfMs: 12,
          attribution: 'causal',
          confidence: 'measured',
        },
      ],
      spansTruncated: true,
      methodStats: {
        truncated: false,
        rows: [{ libIdx: 0, methodIdx: 0, count: 1, totalMs: 12, maxMs: 12 }],
      },
    };

    const summary = buildFunctionTimes(detail, prepareDetailSpans(visit, detail));
    expect(summary.notes).toEqual([
      `Recorded steps were capped at the ${MAX_DETAIL_SPANS_PER_VISIT} longest spans, so shorter steps may also be missing.`,
    ]);
  });

  it('holds accounting, call-count, own<=total, and longest>=step invariants over 200 seeded random visits', () => {
    let seed = 0x5f3759df;
    const nextInt = (maxExclusive: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 0x1_0000_0000) * maxExclusive);
    };
    const nextBool = (probPercent = 50) => nextInt(100) < probPercent;

    const visit = buildDetailsSession().visits[1]!;
    const kinds: RecordedCompactSpan['kind'][] = [
      'api',
      'db',
      'inflate',
      'image',
      'lifecycle',
      'method',
      'task',
      'custom',
    ];
    const libraries = ['app', 'okhttp3', 'androidx.room', 'coil'];
    const labels = [
      'Activity.onCreate',
      'GET /v1/feed',
      'FeedDao.items()',
      'inflate feed',
      'load cover',
      'FeedAdapter.bind',
      DB_LABEL_HIDDEN,
      LABEL_OVERFLOW_PLACEHOLDER,
    ];
    const boundaryNote =
      'Some steps started before or ended after this visit, so recorded steps and method statistics disagreed at the visit boundary; the larger count or duration is shown.';

    let sawSpanOnlyInStats = 0;
    let sawBoundaryCount = 0;
    let sawBoundaryOwn = 0;
    let sawBoundaryLongest = 0;
    let sawLongestExceedsTotal = 0;
    let sawMixedSubCountAndBoundary = 0;
    let sawCarriedIn = 0;
    let sawCarriedOut = 0;
    let sawAsync = 0;
    let sawNestedParent = 0;
    let sawNullStats = 0;
    let sawEmptyStatsRows = 0;
    let sawTruncatedStats = 0;

    for (let trial = 0; trial < 200; trial += 1) {
      const spanCount = nextInt(24);
      const spans: RecordedCompactSpan[] = [];
      for (let i = 0; i < spanCount; i += 1) {
        const kind = kinds[nextInt(kinds.length)]!;
        const isHidden = kind === 'db' && nextBool(25);
        const isTrunc = !isHidden && nextBool(12);
        const nameIdx = isHidden ? 6 : isTrunc ? 7 : nextInt(6);
        const libIdx =
          kind === 'api' ? 1 : kind === 'db' ? 2 : kind === 'image' ? 3 : nextInt(libraries.length);
        const parent = i > 0 && nextBool(35) ? 1 + nextInt(i) : null;
        if (parent !== null) sawNestedParent += 1;

        const durationMs = Math.round((nextInt(500) + 1) * 10) / 10;
        const selfMs = Math.min(durationMs, Math.round(durationMs * (0.1 + nextInt(91) / 100) * 10) / 10);

        const boundaryMode = nextInt(4);
        let startOffsetMs: number;
        let carriedOver = false;
        if (boundaryMode === 0) {
          startOffsetMs = -(nextInt(80) + 1);
          carriedOver = true;
          sawCarriedIn += 1;
        } else if (boundaryMode === 1) {
          startOffsetMs = Math.max(0, Math.round((visit.durationMs - durationMs / 2) * 10) / 10);
          carriedOver = true;
          sawCarriedOut += 1;
        } else {
          startOffsetMs = nextInt(Math.max(1, visit.durationMs - 10));
        }

        const isAsync = nextBool(25);
        if (isAsync) sawAsync += 1;

        spans.push({
          id: i + 1,
          parent,
          kind,
          nameIdx,
          ...(isHidden ? { labelHidden: true as const } : {}),
          libIdx,
          thread: kind === 'api' ? 41 : kind === 'db' ? 47 : 'main',
          startOffsetMs,
          durationMs,
          selfMs,
          attribution: kind === 'db' && nextBool(60) ? 'during_visit' : 'causal',
          confidence: nextBool(80) ? 'measured' : 'approximate',
          ...(carriedOver ? { carriedOver: true as const } : {}),
          ...(isAsync ? { async: true as const } : {}),
        });
      }

      const mode = nextInt(5);
      if (mode === 0) sawNullStats += 1;
      if (mode === 1) sawEmptyStatsRows += 1;

      const methodStats: RecordedDetailRecord['methodStats'] =
        mode === 0
          ? null
          : mode === 1
            ? { truncated: nextBool(30), ...(nextBool(30) ? { untracked: nextInt(10) } : {}), rows: [] }
            : (() => {
                const truncated = nextBool(30);
                if (truncated) sawTruncatedStats += 1;
                const rowCount = 1 + nextInt(8);
                return {
                  truncated,
                  ...(nextBool(30) ? { untracked: nextInt(25) } : {}),
                  rows: Array.from({ length: rowCount }, () => {
                    const omitMethod = nextBool(15);
                    const refSpan =
                      !omitMethod && spans.length > 0 && nextBool(60) ? spans[nextInt(spans.length)]! : null;
                    const libIdx = refSpan ? refSpan.libIdx : nextInt(libraries.length);
                    const methodIdx = omitMethod
                      ? undefined
                      : refSpan
                        ? refSpan.nameIdx
                        : nextInt(labels.length);
                    const smallStats = nextBool(45);
                    const maxMs = Math.round((nextInt(smallStats ? 15 : 80) + 1) * 10) / 10;
                    const count = 1 + nextInt(smallStats ? 3 : 12);
                    const totalMs = Math.round((maxMs + nextInt(smallStats ? 10 : 120)) * 10) / 10;
                    return {
                      libIdx,
                      ...(methodIdx !== undefined ? { methodIdx } : {}),
                      count,
                      totalMs,
                      maxMs,
                    };
                  }),
                };
              })();

      const detail: RecordedDetailRecord = {
        type: 'detail',
        visitId: ORDERS_MEDIAN_VISIT,
        screenKey: visit.screenKey,
        slot: 'median',
        labels,
        libraries,
        spans,
        spansTruncated: nextBool(20),
        methodStats,
      };
      expect(parseRecordedSessionObject(wrapDetailForValidation(detail)).ok, `trial ${trial}`).toBe(true);

      const prepared = prepareDetailSpans(visit, detail);
      const tree = buildWaterfallTree(prepared, visit);
      const summary = buildFunctionTimes(detail, prepared);

      // 1. Every waterfall node appears in exactly one row of the table.
      const flatSpanIds = summary.rows.flatMap((row) => row.spanIds);
      expect(flatSpanIds, `trial ${trial}: duplicate or missing spanIds`).toHaveLength(tree.nodeById.size);
      expect(new Set(flatSpanIds)).toEqual(new Set(tree.nodeById.keys()));

      // Track pre-adjustment methodStats totals per joinKey so we verify every boundary failure mode is hit.
      const rawStatsByKey = new Map<string, { count: number; totalMs: number; maxMs: number }>();
      if (methodStats && methodStats.rows.length > 0) {
        for (const r of methodStats.rows) {
          if (r.methodIdx === undefined) continue;
          const label = labels[r.methodIdx] ?? '';
          if (label === LABEL_OVERFLOW_PLACEHOLDER || label === DB_LABEL_HIDDEN) continue;
          const k = `${r.libIdx}:${r.methodIdx}`;
          const prev = rawStatsByKey.get(k);
          if (prev) {
            prev.count += r.count;
            prev.totalMs += r.totalMs;
            prev.maxMs = Math.max(prev.maxMs, r.maxMs);
          } else {
            rawStatsByKey.set(k, { count: r.count, totalMs: r.totalMs, maxMs: r.maxMs });
          }
        }
      }

      for (const row of summary.rows) {
        if (summary.source === 'method_stats' && row.rowSource === 'spans') {
          sawSpanOnlyInStats += 1;
        }

        // 2. Recorded steps never exceed displayed calls.
        expect(row.spanIds.length, `trial ${trial} row ${row.key}`).toBeLessThanOrEqual(row.calls);

        // 3. Own time from recorded steps never exceeds inclusive total, nor does longest call.
        if (row.totalMs !== null) {
          if (row.ownMs !== null) {
            expect(row.ownMs, `trial ${trial} row ${row.key}`).toBeLessThanOrEqual(row.totalMs);
          }
          expect(row.longestMs, `trial ${trial} row ${row.key}`).toBeLessThanOrEqual(row.totalMs);
        }

        // 4. Longest call is >= every recorded step of that row in the waterfall.
        for (const id of row.spanIds) {
          expect(row.longestMs, `trial ${trial} row ${row.key} span ${id}`).toBeGreaterThanOrEqual(
            tree.nodeById.get(id)!.span.durationMs,
          );
        }

        if (row.rowSource === 'method_stats' && row.spanIds.length > 0) {
          const raw = rawStatsByKey.get(row.key);
          if (raw) {
            if (row.spanIds.length > raw.count) sawBoundaryCount += 1;
            if ((row.ownMs ?? 0) > raw.totalMs + 1e-6) sawBoundaryOwn += 1;
            const maxSpanDur = Math.max(...row.spanIds.map((id) => tree.nodeById.get(id)!.span.durationMs));
            if (maxSpanDur > raw.maxMs + 1e-6) sawBoundaryLongest += 1;
            if (maxSpanDur > raw.totalMs + 1e-6) sawLongestExceedsTotal += 1;
            if (row.spanIds.length < row.calls && row.boundaryAdjusted) sawMixedSubCountAndBoundary += 1;
          }
        }
      }

      expect(summary.notes.includes(boundaryNote)).toBe(summary.rows.some((r) => r.boundaryAdjusted));
    }

    expect(sawSpanOnlyInStats).toBeGreaterThan(0);
    expect(sawBoundaryCount).toBeGreaterThan(0);
    expect(sawBoundaryOwn).toBeGreaterThan(0);
    expect(sawBoundaryLongest).toBeGreaterThan(0);
    expect(sawLongestExceedsTotal).toBeGreaterThan(0);
    expect(sawMixedSubCountAndBoundary).toBeGreaterThan(0);
    expect(sawCarriedIn).toBeGreaterThan(0);
    expect(sawCarriedOut).toBeGreaterThan(0);
    expect(sawAsync).toBeGreaterThan(0);
    expect(sawNestedParent).toBeGreaterThan(0);
    expect(sawNullStats).toBeGreaterThan(0);
    expect(sawEmptyStatsRows).toBeGreaterThan(0);
    expect(sawTruncatedStats).toBeGreaterThan(0);
  });
});
