import { describe, expect, it } from 'vitest';
import {
  MAX_DETAIL_SPANS_PER_VISIT,
  NOT_AVAILABLE_YET,
  analyzeRecordedSession,
  parseRecordedSessionJsonl,
  parseRecordedSessionObject,
  serializeRecordedSessionJsonl,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import {
  buildDetailNotes,
  buildDetailTechTiles,
  buildDetailVisitOptions,
  formatThread,
  hasFullyDrawnMeasurement,
  prepareDetailSpans,
} from '../src/reports/lib/visitDetailModel.ts';
import {
  allBranchKeys,
  buildWaterfallRows,
  buildWaterfallTree,
  describeEvidence,
  describePath,
  keysAround,
  listThreads,
  matchSteps,
  slowBranchKeys,
  stepKey,
  subtractSpans,
  type SpanNode,
  type WaterfallRow,
} from '../src/reports/lib/waterfallModel.ts';
import {
  DB_THREAD,
  NETWORK_THREAD,
  ORDERS_KEY,
  ORDERS_MEDIAN_VISIT,
  ORDERS_SLOWEST_VISIT,
  buildDeepNestingDetailsSession,
  buildDetailsSession,
  buildMaxSpansDetailsSession,
} from './reportsDetailsFixtures.ts';

function makeVisit(overrides: Partial<RecordedVisitRecord> = {}): RecordedVisitRecord {
  return {
    type: 'visit',
    visitId: 1,
    screenKey: ORDERS_KEY,
    label: 'Orders',
    enterMs: 1_000,
    exitMs: 3_000,
    timeToReadyMs: 1_500,
    timeToReadyConfidence: 'measured',
    durationMs: 2_000,
    ongoing: false,
    frames: { total: 80, late: 3, frozen: 1 },
    stalls: { count: 1, blockedMs: 320 },
    breakdown: {},
    ...overrides,
  };
}

let nextSpanId = 1;
function makeSpan(
  overrides: Partial<RecordedCompactSpan> & Pick<RecordedCompactSpan, 'nameIdx'>,
): RecordedCompactSpan {
  const durationMs = overrides.durationMs ?? 10;
  return {
    id: nextSpanId++,
    parent: null,
    kind: 'method',
    libIdx: 0,
    thread: 'main',
    startOffsetMs: 0,
    durationMs,
    selfMs: durationMs,
    attribution: 'causal',
    confidence: 'measured',
    ...overrides,
  };
}

function makeDetail(
  spans: RecordedCompactSpan[],
  labels: string[],
  libraries = ['app'],
): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId: 1,
    screenKey: ORDERS_KEY,
    slot: 'median',
    labels,
    libraries,
    spans,
    spansTruncated: false,
    methodStats: null,
  };
}

function buildModel(
  spans: RecordedCompactSpan[],
  labels: string[],
  visitOverrides: Partial<RecordedVisitRecord> = {},
  libraries = ['app'],
) {
  const visit = makeVisit(visitOverrides);
  const prepared = prepareDetailSpans(visit, makeDetail(spans, labels, libraries));
  const tree = buildWaterfallTree(prepared, visit);
  return { visit, prepared, tree };
}

describe('Reports Show details visit options, tech tiles, and notes', () => {
  const session = buildDetailsSession();
  const analysis = analyzeRecordedSession(session);
  const orders = analysis.screens.find((s) => s.screenKey === ORDERS_KEY)!;
  const medianVisit = session.visits.find((v) => v.visitId === ORDERS_MEDIAN_VISIT)!;

  it('lists typical visit before slowest visit with protocol-formatted times', () => {
    expect(buildDetailVisitOptions(analysis, orders)).toEqual([
      { slot: 'median', visitId: ORDERS_MEDIAN_VISIT, label: 'Typical visit (visit 2 of 3, 2.26 s)' },
      { slot: 'slowest', visitId: ORDERS_SLOWEST_VISIT, label: 'Slowest visit (visit 3 of 3, 2.61 s)' },
    ]);
  });

  it('prefixes estimated times with ~ in visit picker options', () => {
    const approxSession = {
      ...session,
      visits: session.visits.map((v) => ({ ...v, timeToReadyConfidence: 'approximate' as const })),
    };
    const approxAnalysis = analyzeRecordedSession(approxSession);
    const approxOrders = approxAnalysis.screens.find((s) => s.screenKey === ORDERS_KEY)!;
    expect(buildDetailVisitOptions(approxAnalysis, approxOrders)[0]!.label).toBe(
      'Typical visit (visit 2 of 3, ~2.26 s)',
    );
  });

  it('builds TTID, TTFD, blocked, and late-frame tiles using the protocol time format', () => {
    expect(hasFullyDrawnMeasurement(medianVisit)).toBe(true);
    expect(buildDetailTechTiles(medianVisit)).toEqual([
      {
        id: 'ttid',
        label: 'TTID',
        value: NOT_AVAILABLE_YET,
        subtitle: 'only recorded for app start',
        isMissing: true,
      },
      { id: 'ttfd', label: 'TTFD', value: '2.26 s', subtitle: 'reported fully drawn' },
      { id: 'blocked', label: 'Main thread blocked', value: '0.32 s', subtitle: '1 stall' },
      { id: 'frames', label: 'Late frames', value: '11', subtitle: 'of 96 frames, 1 frozen' },
    ]);

    const calm = { ...medianVisit, stalls: { count: 0, blockedMs: 0 } };
    expect(buildDetailTechTiles(calm).find((t) => t.id === 'blocked')).toEqual({
      id: 'blocked',
      label: 'Main thread blocked',
      value: '0 s',
      subtitle: '0 stalls',
    });
  });

  it('never calls an estimated time to ready TTFD and shows Estimated time to ready with ~', () => {
    const approx = { ...medianVisit, timeToReadyConfidence: 'approximate' as const };
    expect(hasFullyDrawnMeasurement(approx)).toBe(false);
    expect(buildDetailTechTiles(approx)).toEqual([
      {
        id: 'ttid',
        label: 'TTID',
        value: NOT_AVAILABLE_YET,
        subtitle: 'only recorded for app start',
        isMissing: true,
      },
      {
        id: 'ttfd',
        label: 'TTFD',
        value: NOT_AVAILABLE_YET,
        subtitle: 'reportFullyDrawn() was not called',
        isMissing: true,
      },
      {
        id: 'estimate',
        label: 'Estimated time to ready',
        value: '~2.26 s',
        subtitle: 'when activity settled, not TTFD',
      },
      { id: 'blocked', label: 'Main thread blocked', value: '0.32 s', subtitle: '1 stall' },
      { id: 'frames', label: 'Late frames', value: '11', subtitle: 'of 96 frames, 1 frozen' },
    ]);

    const missing = { ...medianVisit, timeToReadyMs: null, timeToReadyConfidence: undefined };
    expect(buildDetailTechTiles(missing).map((t) => t.id)).toEqual(['ttid', 'ttfd', 'blocked', 'frames']);
  });

  it('emits notes for truncated spans, hidden db names, and carried-over steps', () => {
    const detail = session.details[0]!;
    expect(buildDetailNotes(detail)).toEqual([]);
    const flagged = {
      ...detail,
      spansTruncated: true,
      spans: detail.spans.map((s, idx) => ({
        ...s,
        ...(s.kind === 'db' ? { labelHidden: true as const } : {}),
        ...(idx === 0 ? { carriedOver: true as const } : {}),
      })),
    };
    expect(buildDetailNotes(flagged)).toEqual([
      `${detail.spans.length} steps kept. Earlier or shorter steps were dropped to fit the recording limit.`,
      'Database query names are hidden because Storage read was off while recording.',
      'Steps marked as carried over started before this screen opened or ended after it closed.',
    ]);
  });
});

function buildRichSample() {
  const visit = makeVisit({ timeToReadyMs: 2_260, timeToReadyConfidence: 'measured' });
  const detail = makeDetail(
    [
      {
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 0,
        durationMs: 180,
        selfMs: 66,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 2,
        parent: 1,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 20,
        durationMs: 90,
        selfMs: 90,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 10,
        parent: 1,
        kind: 'method',
        nameIdx: 5,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 120,
        durationMs: 6,
        selfMs: 6,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 11,
        parent: 1,
        kind: 'method',
        nameIdx: 5,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 130,
        durationMs: 5,
        selfMs: 5,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 12,
        parent: 1,
        kind: 'method',
        nameIdx: 5,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 140,
        durationMs: 7,
        selfMs: 7,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 13,
        parent: 1,
        kind: 'method',
        nameIdx: 5,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 150,
        durationMs: 6,
        selfMs: 6,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 3,
        parent: null,
        kind: 'api',
        nameIdx: 2,
        libIdx: 1,
        thread: NETWORK_THREAD,
        startOffsetMs: 180,
        durationMs: 1_300,
        selfMs: 1_300,
        attribution: 'causal',
        confidence: 'measured',
      },
      {
        id: 4,
        parent: null,
        kind: 'db',
        nameIdx: 3,
        libIdx: 2,
        thread: DB_THREAD,
        startOffsetMs: 400,
        durationMs: 480,
        selfMs: 480,
        attribution: 'during_visit',
        confidence: 'approximate',
      },
      {
        id: 5,
        parent: null,
        kind: 'image',
        nameIdx: 4,
        libIdx: 3,
        thread: 'main',
        startOffsetMs: 900,
        durationMs: 200,
        selfMs: 200,
        attribution: 'causal',
        confidence: 'measured',
        async: true,
      },
      {
        id: 6,
        parent: null,
        kind: 'method',
        nameIdx: 6,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 2_300,
        durationMs: 85,
        selfMs: 85,
        attribution: 'causal',
        confidence: 'measured',
      },
    ],
    [
      'OrdersActivity.onCreate',
      'inflate activity_orders',
      'GET /v1/orders',
      'OrderDao.recent()',
      'load avatar',
      'ItemAdapter.bind',
      'OrdersTracker.screenReady',
    ],
    ['app', 'okhttp3', 'androidx.room', 'coil'],
  );
  const prepared = prepareDetailSpans(visit, detail);
  const tree = buildWaterfallTree(prepared, visit);
  return { prepared, tree };
}

describe('Reports VisitWaterfall tree, grouping, filtering, and blocks', () => {
  it('builds a multi-thread tree, opens slow branches first, groups short siblings, and finds longest wait', () => {
    const { prepared, tree } = buildRichSample();

    expect(tree.longestWaitId).toBe(3);
    expect(listThreads(prepared)).toEqual([
      { thread: 'main', count: 8 },
      { thread: NETWORK_THREAD, count: 1 },
      { thread: DB_THREAD, count: 1 },
    ]);
    expect(formatThread('main')).toBe('main');
    expect(formatThread(NETWORK_THREAD)).toBe(`thread ${NETWORK_THREAD}`);

    const slow = slowBranchKeys(tree);
    expect(slow.has(stepKey(1))).toBe(false); // 90 ms < 5% of 2,260 ms (113 ms)

    const collapsedRows = buildWaterfallRows(tree, {
      expandedKeys: slow,
      matches: null,
      isSearching: false,
      order: 'start',
    });
    expect(
      collapsedRows.map((r) => (r.type === 'step' ? r.node.span.name : `group:${r.nodes.length}`)),
    ).toEqual([
      'OrdersActivity.onCreate',
      'GET /v1/orders',
      'OrderDao.recent()',
      'load avatar',
      'OrdersTracker.screenReady',
    ]);
    const ordersActivityCollapsed = collapsedRows[0]!;
    expect(ordersActivityCollapsed).toMatchObject({
      type: 'step',
      isExpanded: false,
      startMs: 0,
      endMs: 180,
      durationMs: 180,
    });

    const expandedRows = buildWaterfallRows(tree, {
      expandedKeys: allBranchKeys(tree),
      matches: null,
      isSearching: false,
      order: 'start',
    });
    expect(
      expandedRows.map((r) => (r.type === 'step' ? r.node.span.name : `group:${r.nodes.length}`)),
    ).toEqual([
      'OrdersActivity.onCreate',
      'inflate activity_orders',
      'group:4',
      'GET /v1/orders',
      'OrderDao.recent()',
      'load avatar',
      'OrdersTracker.screenReady',
    ]);
    // Expanded parent waiting bar subtracts waiting children (inflate 20..110, short group members 120..156).
    const onCreateExpanded = expandedRows[0]!;
    expect(ordersActivityCollapsed.blocks).toEqual(onCreateExpanded.blocks);
    expect(onCreateExpanded.blocks).toEqual([
      { startMs: 0, endMs: 20 },
      { startMs: 110, endMs: 120 },
      { startMs: 126, endMs: 130 },
      { startMs: 135, endMs: 140 },
      { startMs: 147, endMs: 150 },
      { startMs: 156, endMs: 180 },
    ]);
    expect(expandedRows[2]).toMatchObject({
      type: 'group',
      level: 2,
      path: 'waiting',
      durationMs: 24,
      isExpanded: false,
    });
    expect(expandedRows[3]).toMatchObject({ hasLongestWait: true, path: 'waiting' });
    expect(expandedRows[4]).toMatchObject({ path: 'alongside' });
    expect(expandedRows[5]).toMatchObject({ path: 'waiting' });
    expect(expandedRows[6]).toMatchObject({ path: 'after_ready' });
  });

  it('reveals steps inside collapsed short groups via keysAround and expands all matches while searching', () => {
    const { tree } = buildRichSample();

    const expanded = keysAround(tree, [12]);
    const rows = buildWaterfallRows(tree, {
      expandedKeys: expanded,
      matches: null,
      isSearching: false,
      order: 'start',
    });
    const labels = rows.map((r) => (r.type === 'step' ? r.node.span.name : `group:${r.nodes.length}`));
    expect(labels).toContain('ItemAdapter.bind');
    expect(rows.filter((r) => r.type === 'step' && r.node.span.name === 'ItemAdapter.bind')).toHaveLength(4);

    const searchMatches = matchSteps(tree, { query: 'itemadapter', thread: 'all', isWaitingOnly: false });
    expect(searchMatches).toEqual(new Set([10, 11, 12, 13]));
    const searchRows = buildWaterfallRows(tree, {
      expandedKeys: new Set(),
      matches: searchMatches,
      isSearching: true,
      order: 'start',
    });
    expect(searchRows.every((r) => r.type === 'step')).toBe(true);
    expect(searchRows.map((r) => (r.type === 'step' ? `${r.node.span.name}:${r.isContext}` : ''))).toEqual([
      'OrdersActivity.onCreate:true',
      'ItemAdapter.bind:false',
      'ItemAdapter.bind:false',
      'ItemAdapter.bind:false',
      'ItemAdapter.bind:false',
    ]);
  });

  it('supports thread filter, waiting-path filter, and longest-first sort order', () => {
    const { tree } = buildRichSample();

    const waitingOnly = matchSteps(tree, { query: '', thread: 'all', isWaitingOnly: true });
    const waitingRows = buildWaterfallRows(tree, {
      expandedKeys: allBranchKeys(tree),
      matches: waitingOnly,
      isSearching: false,
      order: 'longest',
    });
    expect(waitingRows.every((r) => r.path === 'waiting')).toBe(true);
    expect((waitingRows[0] as { node: SpanNode }).node.span.name).toBe('GET /v1/orders');

    const dbOnly = matchSteps(tree, { query: '', thread: DB_THREAD, isWaitingOnly: false });
    const dbRows = buildWaterfallRows(tree, {
      expandedKeys: new Set(),
      matches: dbOnly,
      isSearching: false,
      order: 'start',
    });
    expect(dbRows).toHaveLength(1);
    expect((dbRows[0] as { node: SpanNode }).node.span.name).toBe('OrderDao.recent()');
  });

  it('ranks longest wait by waiting portion, handles approximate/null/0ms ready times, cycles, and carried-over offsets', () => {
    nextSpanId = 1;
    const straddling = makeSpan({ nameIdx: 0, startOffsetMs: 0, durationMs: 4_000, selfMs: 4_000 });
    const insideReady = makeSpan({ nameIdx: 1, startOffsetMs: 100, durationMs: 900, selfMs: 900 });
    const lateStart = makeSpan({ nameIdx: 2, startOffsetMs: 600, durationMs: 4_000, selfMs: 4_000 });
    expect(
      buildModel([lateStart, insideReady], ['late', 'inside', 'late2'], { timeToReadyMs: 1_000 }).tree
        .longestWaitId,
    ).toBe(insideReady.id);
    expect(
      buildModel([straddling, insideReady], ['straddle', 'inside'], { timeToReadyMs: 1_000 }).tree
        .longestWaitId,
    ).toBe(straddling.id);

    nextSpanId = 1;
    const carried = makeSpan({
      nameIdx: 0,
      startOffsetMs: -30,
      durationMs: 60,
      selfMs: 60,
      carriedOver: true,
    });
    const afterCycleA = makeSpan({ nameIdx: 1, startOffsetMs: 0, durationMs: 100, selfMs: 40, parent: 3 });
    const afterCycleB = makeSpan({ nameIdx: 2, startOffsetMs: 10, durationMs: 20, selfMs: 20, parent: 2 });
    const cycleModel = buildModel([carried, afterCycleA, afterCycleB], ['carried', 'a', 'b'], {
      timeToReadyMs: 500,
    });
    expect(cycleModel.tree.startMs).toBe(-30);
    expect(cycleModel.tree.roots.map((r) => r.span.name)).toEqual(['carried', 'a']);
    expect(cycleModel.tree.roots[1]!.children.map((c) => c.span.name)).toEqual(['b']);

    const approx = buildModel([makeSpan({ nameIdx: 0, durationMs: 200 })], ['x'], {
      timeToReadyMs: 500,
      timeToReadyConfidence: 'approximate',
    });
    expect(describeEvidence(approx.tree.roots[0]!)).toBe('Suspected, not proven');

    const noReady = buildModel(
      [
        makeSpan({ nameIdx: 0, durationMs: 200, attribution: 'causal', confidence: 'measured' }),
        makeSpan({ nameIdx: 1, durationMs: 150, attribution: 'during_visit', confidence: 'approximate' }),
      ],
      ['causal', 'bg'],
      { timeToReadyMs: null, timeToReadyConfidence: undefined },
    );
    expect(noReady.tree.roots[0]!.path).toBe('unknown');
    expect(describePath('unknown')).toBe('Unknown, no ready time to compare');
    expect(describeEvidence(noReady.tree.roots[0]!)).toBe('Time measured');
    expect(noReady.tree.roots[1]!.path).toBe('alongside');
    expect(describeEvidence(noReady.tree.roots[1]!)).toBe('Time estimated');

    const zeroReady = buildModel([makeSpan({ nameIdx: 0, startOffsetMs: 0, durationMs: 100 })], ['atZero'], {
      timeToReadyMs: 0,
    });
    expect(zeroReady.tree.roots[0]!.path).toBe('alongside');
    expect(zeroReady.tree.longestWaitId).toBeNull();
  });

  it('groups short siblings only when at least 3 share a parent and path (keeps 2 separate)', () => {
    // readyMs = 2,000 ms => short threshold = 20 ms (1%).
    const makePair = (countShort: number) => {
      nextSpanId = 1;
      const root = makeSpan({ nameIdx: 0, durationMs: 200, selfMs: 100 });
      const children = Array.from({ length: countShort }, (_, i) =>
        makeSpan({ nameIdx: i + 1, parent: root.id, startOffsetMs: 10 + i * 10, durationMs: 5 + i }),
      );
      return buildModel([root, ...children], ['root', 'short1', 'short2', 'short3'], {
        timeToReadyMs: 2_000,
      }).tree;
    };

    const twoTree = makePair(2);
    const twoRows = buildWaterfallRows(twoTree, {
      expandedKeys: allBranchKeys(twoTree),
      matches: null,
      isSearching: false,
      order: 'start',
    });
    expect(twoRows.some((r) => r.type === 'group')).toBe(false);
    expect(twoRows.map((r) => (r.type === 'step' ? r.node.span.name : 'group'))).toEqual([
      'root',
      'short1',
      'short2',
    ]);

    const threeTree = makePair(3);
    const threeRows = buildWaterfallRows(threeTree, {
      expandedKeys: allBranchKeys(threeTree),
      matches: null,
      isSearching: false,
      order: 'start',
    });
    expect(threeRows.filter((r) => r.type === 'group')).toHaveLength(1);
    const groupRow = threeRows.find((r) => r.type === 'group');
    expect(groupRow?.type === 'group' ? groupRow.nodes : []).toHaveLength(3);
  });

  it('matches steps by library name even when the step name does not contain the query', () => {
    const { tree } = buildRichSample();
    expect(matchSteps(tree, { query: 'okhttp3', thread: 'all', isWaitingOnly: false })).toEqual(new Set([3]));
    expect(matchSteps(tree, { query: 'ROOM', thread: 'all', isWaitingOnly: false })).toEqual(new Set([4]));
  });

  it('subtracts covered intervals cleanly without producing negative fragments', () => {
    expect(
      subtractSpans({ startMs: 0, endMs: 100 }, [
        { startMs: 10, endMs: 40 },
        { startMs: 30, endMs: 60 },
        { startMs: 80, endMs: 120 },
      ]),
    ).toEqual([
      { startMs: 0, endMs: 10 },
      { startMs: 60, endMs: 80 },
    ]);
  });
});

describe('Reports Show details protocol-valid 1,500-step and 40-level deep fixtures', () => {
  it('validates 1,500-step and 40-level deep fixtures and builds waterfall rows within budget', () => {
    const maxSession = buildMaxSpansDetailsSession();
    const deepSession = buildDeepNestingDetailsSession(40);

    expect(maxSession.details[0]!.spans).toHaveLength(MAX_DETAIL_SPANS_PER_VISIT);
    expect(parseRecordedSessionObject(maxSession).ok).toBe(true);
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(maxSession)).ok).toBe(true);
    expect(parseRecordedSessionObject(deepSession).ok).toBe(true);
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(deepSession)).ok).toBe(true);

    const maxVisit = maxSession.visits[0]!;
    const maxDetail = maxSession.details[0]!;
    const t0 = performance.now();
    const preparedMax = prepareDetailSpans(maxVisit, maxDetail);
    const maxTree = buildWaterfallTree(preparedMax, maxVisit);
    const maxRowsAllOpen = buildWaterfallRows(maxTree, {
      expandedKeys: allBranchKeys(maxTree),
      matches: null,
      isSearching: false,
      order: 'start',
    });
    const elapsedMs = performance.now() - t0;

    // 1,500 steps: 90 CountryJsonAdapter (< 1% readyMs) + 56 * 24 CatalogRow.bind (< 1% readyMs) group unless opened,
    // while expanded steps without groups total: let's verify all non-grouped + grouped rows account for all 1,500 steps.
    const totalRepresented = maxRowsAllOpen.reduce<number>(
      (sum, row: WaterfallRow) => sum + (row.type === 'step' ? 1 : row.nodes.length),
      0,
    );
    expect(totalRepresented).toBe(MAX_DETAIL_SPANS_PER_VISIT);
    expect(elapsedMs).toBeLessThan(200);

    const deepVisit = deepSession.visits[0]!;
    const deepDetail = deepSession.details[0]!;
    const deepTree = buildWaterfallTree(prepareDetailSpans(deepVisit, deepDetail), deepVisit);
    const deepRows = buildWaterfallRows(deepTree, {
      expandedKeys: allBranchKeys(deepTree),
      matches: null,
      isSearching: false,
      order: 'start',
    });
    expect(deepRows).toHaveLength(40);
    expect(deepRows[0]!.level).toBe(1);
    expect(deepRows[39]!.level).toBe(40);
    expect(deepRows[39]!.parentKey).toBe(stepKey(39));
  });
});
