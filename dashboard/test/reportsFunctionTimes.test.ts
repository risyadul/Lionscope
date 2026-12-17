import { describe, expect, it } from 'vitest';
import { MAX_DETAIL_SPANS_PER_VISIT } from '@lionscope/protocol/reports';
import { functionTimes } from '../src/reports/lib/functionTimes.ts';
import { prepareDetailSpans } from '../src/reports/lib/visitDetailModel.ts';
import {
  ORDERS_MEDIAN_VISIT,
  buildDetailsSession,
  buildMaxSpansDetailsSession,
} from './reportsDetailsFixtures.ts';

describe('Reports Show details Time per function aggregation', () => {
  it('sums own time and longest call per (library, name) without losing calls across branches', () => {
    const session = buildDetailsSession();
    const visit = session.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!;
    const detail = session.details.find((d) => d.visitId === ORDERS_MEDIAN_VISIT)!;
    const prepared = prepareDetailSpans(visit, detail);
    const rows = functionTimes(prepared);

    const totalOwn = rows.reduce((sum, r) => sum + r.ownMs, 0);
    const expectedOwn = prepared.reduce((sum, s) => sum + s.selfMs, 0);
    expect(totalOwn).toBeCloseTo(expectedOwn, 6);
    expect(rows.reduce((sum, r) => sum + r.spanIds.length, 0)).toBe(prepared.length);

    expect(rows[0]).toMatchObject({
      name: 'GET /v1/orders',
      library: 'okhttp3',
      spanIds: [3],
      ownMs: 1_300,
      longestMs: 1_300,
    });
    expect(rows.find((r) => r.name === 'OrderDao.recent()')).toEqual({
      key: 'androidx.room\0OrderDao.recent()',
      name: 'OrderDao.recent()',
      library: 'androidx.room',
      spanIds: [4],
      ownMs: 480,
      longestMs: 480,
    });
  });

  it('keeps identical function names from different libraries separate and breaks ties deterministically', () => {
    const rows = functionTimes([
      {
        id: 1,
        parent: null,
        kind: 'method',
        name: 'parse',
        library: 'lib.b',
        thread: 'main',
        startOffsetMs: 0,
        durationMs: 20,
        selfMs: 20,
        waitingMs: 20,
        attribution: 'causal',
        confidence: 'measured',
        detailEvidence: 'MEASURED',
        detailPath: 'waiting',
        carriedOver: false,
        async: false,
        labelHidden: false,
      },
      {
        id: 2,
        parent: null,
        kind: 'method',
        name: 'parse',
        library: 'lib.a',
        thread: 'main',
        startOffsetMs: 20,
        durationMs: 20,
        selfMs: 20,
        waitingMs: 20,
        attribution: 'causal',
        confidence: 'measured',
        detailEvidence: 'MEASURED',
        detailPath: 'waiting',
        carriedOver: false,
        async: false,
        labelHidden: false,
      },
    ]);
    expect(rows.map((r) => [r.library, r.name])).toEqual([
      ['lib.a', 'parse'],
      ['lib.b', 'parse'],
    ]);
  });

  it('aggregates all 1,500 spans in the max-spans fixture and surfaces repeated short calls', () => {
    const session = buildMaxSpansDetailsSession();
    const visit = session.visits[0]!;
    const detail = session.details[0]!;
    const prepared = prepareDetailSpans(visit, detail);
    const rows = functionTimes(prepared);

    expect(rows.reduce((sum, r) => sum + r.spanIds.length, 0)).toBe(MAX_DETAIL_SPANS_PER_VISIT);
    const countries = rows.find((r) => r.name === 'CountryJsonAdapter.fromJson');
    expect(countries).toMatchObject({
      library: 'app',
      ownMs: 135,
      longestMs: 1.5,
    });
    expect(countries!.spanIds).toHaveLength(90);
  });
});
