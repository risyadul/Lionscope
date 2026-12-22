import { describe, expect, it } from 'vitest';
import type { RecordedCompactSpan, RecordedDetailRecord } from '@lionscope/protocol/reports';
import {
  UNRECORDED_CHILDREN_LABEL,
  buildLeftHeavyFlameGraph,
  buildTimeOrderFlameLayout,
  findFlameNodeAt,
  getFlameBreadcrumbChain,
  getFlameZoomAncestorIds,
  isNonBlockingMainAsync,
  listFlameThreads,
  type FlameLayout,
} from '../src/reports/lib/flameGraph.ts';

let nextId = 1;
function span(
  overrides: Partial<RecordedCompactSpan> & Pick<RecordedCompactSpan, 'nameIdx'>,
): RecordedCompactSpan {
  const durationMs = overrides.durationMs ?? 10;
  return {
    id: nextId++,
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

function detail(spans: RecordedCompactSpan[], labels: string[]): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId: 1,
    screenKey: 'activity:example:Example',
    slot: 'median',
    labels,
    libraries: ['app', 'okhttp3'],
    spans,
    spansTruncated: false,
    methodStats: null,
  };
}

function assertRowsSorted(layout: FlameLayout) {
  for (const row of layout.rows) {
    for (let i = 1; i < row.length; i++) {
      expect(row[i]!.x0).toBeGreaterThanOrEqual(row[i - 1]!.x1 - 1e-6);
    }
  }
}

describe('Reports flame graph Time Order layout (ported from #144)', () => {
  it('places children under parents in time order with non-overlapping rows', () => {
    nextId = 1;
    const root = span({ nameIdx: 0, durationMs: 100, selfMs: 20 });
    const a = span({ nameIdx: 1, parent: root.id, startOffsetMs: 10, durationMs: 30 });
    const b = span({ nameIdx: 2, parent: root.id, startOffsetMs: 50, durationMs: 50 });
    const later = span({ nameIdx: 3, startOffsetMs: 120, durationMs: 40 });
    const layout = buildTimeOrderFlameLayout(detail([later, b, a, root], ['root', 'a', 'b', 'later']), {
      visitDurationMs: 200,
    });
    expect(layout.mode).toBe('time-order');
    expect(layout.maxX).toBe(200);
    expect(layout.rows[0]!.map((n) => n.name)).toEqual(['root', 'later']);
    expect(layout.rows[1]!.map((n) => n.name)).toEqual(['a', 'b']);
    expect(layout.nodesById.get(layout.nodeIdBySpanId.get(a.id)!)!.parentId).toBe(`to-${root.id}`);
    assertRowsSorted(layout);
  });

  it('pushes overlapping siblings to a deeper row instead of overlapping', () => {
    nextId = 1;
    const one = span({ nameIdx: 0, startOffsetMs: 0, durationMs: 50 });
    const two = span({ nameIdx: 1, startOffsetMs: 20, durationMs: 50 });
    const layout = buildTimeOrderFlameLayout(detail([one, two], ['one', 'two']));
    expect(layout.rows).toHaveLength(2);
    assertRowsSorted(layout);
  });

  it('keeps negative carried-over offsets on the axis and filters by thread', () => {
    nextId = 1;
    const carried = span({ nameIdx: 0, startOffsetMs: -30, durationMs: 60, carriedOver: true });
    const network = span({ nameIdx: 1, thread: 41, kind: 'api', libIdx: 1, durationMs: 300 });
    const record = detail([carried, network], ['carried', 'GET /v1/items']);
    const main = buildTimeOrderFlameLayout(record);
    expect(main.minX).toBe(-30);
    expect(main.totalNodeCount).toBe(1);
    const background = buildTimeOrderFlameLayout(record, { thread: 41 });
    expect(background.rows[0]![0]).toMatchObject({ name: 'GET /v1/items', library: 'okhttp3' });
    expect(listFlameThreads(record.spans)).toEqual(['main', 41]);
  });

  it('applies the tone callback and leaves non-blocking main-thread async spans out', () => {
    nextId = 1;
    const sync = span({ nameIdx: 0, durationMs: 40 });
    const image = span({ nameIdx: 1, kind: 'image', durationMs: 80 });
    const asyncTask = span({ nameIdx: 2, kind: 'task', async: true, durationMs: 80 });
    const mainApi = span({ nameIdx: 3, kind: 'api', async: true, startOffsetMs: 50, durationMs: 20 });
    expect(isNonBlockingMainAsync(image)).toBe(true);
    expect(isNonBlockingMainAsync(mainApi)).toBe(false);
    const layout = buildTimeOrderFlameLayout(
      detail([sync, image, asyncTask, mainApi], ['s', 'i', 't', 'api']),
      {
        toneOfSpan: (s) => (s.id === mainApi.id ? 'hot' : 'other'),
      },
    );
    expect([...layout.nodesById.values()].map((n) => [n.name, n.tone])).toEqual([
      ['s', 'other'],
      ['api', 'hot'],
    ]);
  });

  it('returns an empty layout spanning the visit when a thread has no spans', () => {
    const layout = buildTimeOrderFlameLayout(detail([], []), { thread: 7, visitDurationMs: 900 });
    expect(layout).toMatchObject({ rows: [], maxX: 900, totalNodeCount: 0, thread: 7 });
  });

  it('breaks parent cycles so the earliest span becomes the root', () => {
    nextId = 1;
    const first = span({ nameIdx: 0, startOffsetMs: 0, durationMs: 100, parent: 2 });
    const second = span({ nameIdx: 1, startOffsetMs: 10, durationMs: 20, parent: 1 });
    const layout = buildTimeOrderFlameLayout(detail([first, second], ['first', 'second']));
    expect(layout.rows[0]!.map((n) => n.name)).toEqual(['first']);
    expect(layout.rows[1]!.map((n) => n.name)).toEqual(['second']);
  });
});

describe('Reports flame graph Left-Heavy layout (ported from #144)', () => {
  it('merges identical call paths, orders widest first and adds unrecorded child work', () => {
    nextId = 1;
    const rootA = span({ nameIdx: 0, durationMs: 100, selfMs: 10 });
    const childA = span({ nameIdx: 1, parent: rootA.id, startOffsetMs: 10, durationMs: 60 });
    const rootB = span({ nameIdx: 0, startOffsetMs: 200, durationMs: 50, selfMs: 50 });
    const other = span({ nameIdx: 2, startOffsetMs: 300, durationMs: 20 });
    const graph = buildLeftHeavyFlameGraph(detail([rootA, childA, rootB, other], ['render', 'bind', 'tiny']));
    const [top, second] = graph.layout.rows[0]!;
    expect(top).toMatchObject({ name: 'render', spanCount: 2, x0: 0, totalMs: 150, selfMs: 60 });
    expect(second).toMatchObject({ name: 'tiny', x0: 150, totalMs: 20 });
    const childRow = graph.layout.rows[1]!;
    expect(childRow.map((n) => n.name)).toEqual(['bind', UNRECORDED_CHILDREN_LABEL]);
    expect(childRow[1]).toMatchObject({ synthetic: true, totalMs: 30 });
    expect(graph.unrecordedMs).toBe(30);
    expect(graph.rootTotalMs).toBe(170);
    assertRowsSorted(graph.layout);
  });

  it('summarises functions by own time without double-counting recursion', () => {
    nextId = 1;
    const outer = span({ nameIdx: 0, durationMs: 100, selfMs: 40 });
    const inner = span({ nameIdx: 0, parent: outer.id, startOffsetMs: 10, durationMs: 60, selfMs: 60 });
    const graph = buildLeftHeavyFlameGraph(detail([outer, inner], ['recurse']));
    expect(graph.symbols).toEqual([
      expect.objectContaining({ name: 'recurse', spanCount: 2, selfMs: 100, totalMs: 100, totalPct: 100 }),
    ]);
  });

  it('marks merged nodes hot when any merged span is hot', () => {
    nextId = 1;
    const a = span({ nameIdx: 0, durationMs: 10 });
    const b = span({ nameIdx: 0, startOffsetMs: 20, durationMs: 10 });
    const graph = buildLeftHeavyFlameGraph(detail([a, b], ['same']), {
      toneOfSpan: (s) => (s.id === b.id ? 'hot' : 'other'),
    });
    expect(graph.layout.rows[0]![0]!.tone).toBe('hot');
  });

  it('returns an empty layout for a thread without spans', () => {
    const graph = buildLeftHeavyFlameGraph(detail([], []));
    expect(graph.layout.rows).toEqual([]);
    expect(graph.symbols).toEqual([]);
  });
});

describe('Reports flame graph hit-testing and breadcrumbs', () => {
  it('finds bars by binary search with pointer tolerance and walks ancestors', () => {
    nextId = 1;
    const root = span({ nameIdx: 0, durationMs: 100, selfMs: 50 });
    const child = span({ nameIdx: 1, parent: root.id, startOffsetMs: 40, durationMs: 50 });
    const layout = buildTimeOrderFlameLayout(detail([root, child], ['root', 'child']));
    const row = layout.rows[1]!;
    expect(findFlameNodeAt(row, 60)?.name).toBe('child');
    expect(findFlameNodeAt(row, 38)).toBeNull();
    expect(findFlameNodeAt(row, 38, 3)?.name).toBe('child');
    expect(findFlameNodeAt([], 10)).toBeNull();
    const chain = getFlameBreadcrumbChain(layout, layout.nodeIdBySpanId.get(child.id)!);
    expect(chain.map((n) => n.name)).toEqual(['root', 'child']);
    expect(getFlameBreadcrumbChain(layout, null)).toEqual([]);
  });
});

describe('Reports flame graph zoom ancestors', () => {
  it('lists only real call-tree ancestors, not an overlapping root on a shallower row', () => {
    nextId = 1;
    const parent = span({ nameIdx: 0, startOffsetMs: 0, durationMs: 100, selfMs: 40 });
    const child = span({ nameIdx: 1, parent: parent.id, startOffsetMs: 10, durationMs: 60 });
    // An unrelated root that overlaps the parent lands on row 1, above the child on row 2.
    const overlapping = span({ nameIdx: 2, startOffsetMs: 5, durationMs: 200 });
    const layout = buildTimeOrderFlameLayout(
      detail([parent, child, overlapping], ['parent', 'child', 'other']),
    );
    const childNode = layout.nodesById.get(layout.nodeIdBySpanId.get(child.id)!)!;
    const otherNode = layout.nodesById.get(layout.nodeIdBySpanId.get(overlapping.id)!)!;
    expect(otherNode.depth).toBeLessThan(childNode.depth);

    const ancestors = getFlameZoomAncestorIds(layout, childNode.id);
    expect([...ancestors]).toEqual([layout.nodeIdBySpanId.get(parent.id)]);
    expect(ancestors.has(otherNode.id)).toBe(false);
    expect(ancestors.has(childNode.id)).toBe(false);
    expect(getFlameZoomAncestorIds(layout, null).size).toBe(0);
  });
});
