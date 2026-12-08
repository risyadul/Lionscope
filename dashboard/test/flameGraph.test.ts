import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CompactReportSpan, ReportTables, VisitFlameResponse } from '@lionscope/protocol/report';
import { summarizeScreenVisit, nsToMs } from '@lionscope/protocol/insights';
import type { SdkSpan } from '@lionscope/protocol/wire';
import {
  buildLeftHeavyFlameGraph,
  buildTimeOrderFlameLayout,
  ELIDED_CHILDREN_LABEL,
  findFlameNodeAt,
  flameSymbolKey,
  getFlameBreadcrumbChain,
  isNonBlockingMainAsync,
  isUnresolvedMethodLabel,
  selectFlameThreads,
} from '../src/lib/flameGraph.ts';
import { DEFAULT_TIMELINE_FILTERS } from '../src/lib/screenVisits.ts';
import {
  resolveCompactSpan,
  resolveVisitCapabilities,
  type VisitFlameState,
} from '../src/lib/visitDataAdapter.ts';
import { FlameView } from '../src/components/flame/FlameView.tsx';

const MS = 1_000_000n;

function makeTables(): ReportTables {
  return {
    labels: [
      'HomeActivity.onCreate', // 0
      'LayoutInflater.inflate', // 1
      'UserRepo.loadUser', // 2
      'JsonParser.parse', // 3
      'GET /api/feed', // 4
      'Glide.loadHero', // 5
      'Analytics.flushAsync', // 6
      'fib', // 7
      'mutualA', // 8
      'mutualB', // 9
      'helper', // 10
      '#42', // 11
      '#43', // 12
      'WorkerJob.run', // 13
      'WorkerJob.step', // 14
    ],
    libraries: [
      { lib: 'app', displayName: 'app', kind: 'app', thirdParty: false }, // 0
      {
        lib: 'androidx.appcompat:appcompat',
        displayName: 'appcompat',
        kind: 'androidx',
        thirdParty: true,
      }, // 1
      {
        lib: 'com.squareup.okhttp3:okhttp',
        displayName: 'okhttp',
        kind: 'third_party',
        thirdParty: true,
      }, // 2
      {
        lib: 'com.github.bumptech.glide:glide',
        displayName: 'glide',
        kind: 'third_party',
        thirdParty: true,
      }, // 3
      {
        lib: 'com.vendor.analytics:sdk',
        displayName: 'sdk',
        kind: 'third_party',
        thirdParty: true,
      }, // 4
    ],
  };
}

function makeSpan(
  overrides: Partial<CompactReportSpan> & {
    id: number;
    nameIdx: number;
    libIdx: number;
    startMs: number;
    durMs: number;
    selfMs?: number;
  },
): CompactReportSpan {
  const { startMs, durMs, selfMs = durMs, ...rest } = overrides;
  const startNs = BigInt(Math.round(startMs * 1_000_000));
  const durNs = BigInt(Math.round(durMs * 1_000_000));
  const selfNs = BigInt(Math.round(selfMs * 1_000_000));
  return {
    seqId: rest.seqId ?? rest.id,
    id: rest.id,
    parent: rest.parent ?? null,
    kind: rest.kind ?? 'method',
    nameIdx: rest.nameIdx,
    libIdx: rest.libIdx,
    thread: rest.thread ?? 'main',
    startNs: startNs.toString(),
    durNs: durNs.toString(),
    selfNs: selfNs.toString(),
    startOffsetMs: rest.startOffsetMs ?? startMs,
    ts: rest.ts ?? 1_700_000_000_000 + startMs,
    durationMs: durMs,
    selfMs,
    attribution: rest.attribution ?? 'causal',
    ownWork: rest.ownWork ?? true,
    confidence: rest.confidence ?? 'measured',
    carriedOver: rest.carriedOver ?? false,
    approximate: rest.approximate ?? false,
    ...(rest.async ? { async: true as const } : {}),
    ...(rest.startup ? { startup: true as const } : {}),
    ...(rest.refHttp !== undefined ? { refHttp: rest.refHttp } : {}),
  };
}

beforeAll(() => {
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);

  const fakeCtx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    createPattern: vi.fn(() => null),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'middle',
    textAlign: 'left',
    globalAlpha: 1,
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
});

describe('buildLeftHeavyFlameGraph (#138)', () => {
  it('computes exact bottom-up selfNs/totalNs with 1:1 parity against evaluateTopLibraries', () => {
    const tables = makeTables();
    // Root onCreate (100ms total, 20ms self) -> inflate (50ms, 50ms self) + loadUser (30ms, 10ms self) -> parseJson (20ms, 20ms self)
    const compactSpans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 100,
        selfMs: 20,
      }),
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 1,
        startMs: 5,
        durMs: 50,
        selfMs: 50,
      }),
      makeSpan({
        id: 3,
        parent: 1,
        kind: 'method',
        nameIdx: 2,
        libIdx: 0,
        startMs: 60,
        durMs: 30,
        selfMs: 10,
      }),
      makeSpan({
        id: 4,
        parent: 3,
        kind: 'method',
        nameIdx: 3,
        libIdx: 2,
        startMs: 65,
        durMs: 20,
        selfMs: 20,
      }),
    ];

    const flame = buildLeftHeavyFlameGraph(compactSpans, tables, { thread: 'main' });

    expect(flame.totalSelfNs).toBe(100n * MS);
    expect(flame.rootTotalNs).toBe(100n * MS);
    expect(flame.elidedTotalNs).toBe(0n);

    // Depth 0: onCreate
    expect(flame.layout.rows[0]).toHaveLength(1);
    expect(flame.layout.rows[0]![0]!.name).toBe('HomeActivity.onCreate');
    expect(flame.layout.rows[0]![0]!.selfNs).toBe(20n * MS);
    expect(flame.layout.rows[0]![0]!.totalNs).toBe(100n * MS);

    // Depth 1: Left-Heavy sorts widest first -> inflate (50ms) before loadUser (30ms)
    expect(flame.layout.rows[1]!.map((n) => n.name)).toEqual(['LayoutInflater.inflate', 'UserRepo.loadUser']);
    expect(flame.layout.rows[1]![0]!.totalNs).toBe(50n * MS);
    expect(flame.layout.rows[1]![1]!.totalNs).toBe(30n * MS);

    // Verify 1:1 parity with protocol's evaluateTopLibraries
    const sdkSpans: SdkSpan[] = compactSpans.map((s) => ({
      t: 'span',
      id: s.id,
      ...(s.parent !== null ? { parent: s.parent } : {}),
      visit: 1,
      kind: s.kind,
      name: tables.labels[s.nameIdx]!,
      lib: tables.libraries[s.libIdx]!.lib,
      thread: s.thread,
      startNs: s.startNs,
      durNs: s.durNs,
      ts: s.ts,
    }));
    const summary = summarizeScreenVisit({
      visit: {
        id: 1,
        screen: { name: 'Home', className: 'com.example.HomeActivity', kind: 'activity' },
        enterTs: 1_700_000_000_000,
        exitTs: 1_700_000_000_200,
        enterMonoNs: '0',
        exitMonoNs: (200n * MS).toString(),
      },
      spans: sdkSpans,
    });

    expect(flame.totalSelfMs).toBeCloseTo(summary.topLibraries.totalMainThreadSelfMs, 6);

    const flameSelfByLib = new Map<string, number>();
    for (const sym of flame.symbols) {
      flameSelfByLib.set(sym.lib, (flameSelfByLib.get(sym.lib) ?? 0) + nsToMs(sym.selfNs));
    }
    for (const libEntry of summary.topLibraries.libraries) {
      expect(flameSelfByLib.get(libEntry.lib)).toBeCloseTo(libEntry.selfMs, 6);
    }
  });

  it('prevents recursion double-counting in flat per-symbol totals (direct and mutual)', () => {
    const tables = makeTables();
    // Direct recursion: fib(100ms, self 20) -> fib(80ms, self 30) -> fib(50ms, self 50)
    const directSpans: CompactReportSpan[] = [
      makeSpan({ id: 1, parent: null, nameIdx: 7, libIdx: 0, startMs: 0, durMs: 100, selfMs: 20 }),
      makeSpan({ id: 2, parent: 1, nameIdx: 7, libIdx: 0, startMs: 10, durMs: 80, selfMs: 30 }),
      makeSpan({ id: 3, parent: 2, nameIdx: 7, libIdx: 0, startMs: 20, durMs: 50, selfMs: 50 }),
    ];

    const direct = buildLeftHeavyFlameGraph(directSpans, tables);
    expect(direct.symbols).toHaveLength(1);
    const fib = direct.symbols[0]!;
    expect(fib.spanCount).toBe(3);
    expect(fib.selfNs).toBe(100n * MS);
    expect(fib.totalNs).toBe(100n * MS);
    expect(fib.totalPct).toBeCloseTo(100, 6);

    // Mutual recursion: A(100, self 20) -> B(80, self 30) -> A(50, self 20) -> B(30, self 30)
    const mutualSpans: CompactReportSpan[] = [
      makeSpan({ id: 1, parent: null, nameIdx: 8, libIdx: 0, startMs: 0, durMs: 100, selfMs: 20 }),
      makeSpan({ id: 2, parent: 1, nameIdx: 9, libIdx: 0, startMs: 5, durMs: 80, selfMs: 30 }),
      makeSpan({ id: 3, parent: 2, nameIdx: 8, libIdx: 0, startMs: 10, durMs: 50, selfMs: 20 }),
      makeSpan({ id: 4, parent: 3, nameIdx: 9, libIdx: 0, startMs: 15, durMs: 30, selfMs: 30 }),
    ];
    const mutual = buildLeftHeavyFlameGraph(mutualSpans, tables);
    const symA = mutual.symbols.find((s) => s.name === 'mutualA')!;
    const symB = mutual.symbols.find((s) => s.name === 'mutualB')!;
    expect(symA.selfNs).toBe(40n * MS);
    expect(symA.totalNs).toBe(100n * MS);
    expect(symA.totalPct).toBeCloseTo(100, 6);
    expect(symB.selfNs).toBe(60n * MS);
    expect(symB.totalNs).toBe(80n * MS);
    expect(symB.totalPct).toBeCloseTo(80, 6);

    // Disjoint sibling calls to `helper` must still sum cleanly (30 + 40 = 70ms)
    const disjointSpans: CompactReportSpan[] = [
      makeSpan({ id: 1, parent: null, nameIdx: 0, libIdx: 0, startMs: 0, durMs: 50, selfMs: 20 }),
      makeSpan({ id: 2, parent: 1, nameIdx: 10, libIdx: 0, startMs: 5, durMs: 30, selfMs: 30 }),
      makeSpan({ id: 3, parent: null, nameIdx: 2, libIdx: 0, startMs: 60, durMs: 50, selfMs: 10 }),
      makeSpan({ id: 4, parent: 3, nameIdx: 10, libIdx: 0, startMs: 65, durMs: 40, selfMs: 40 }),
    ];
    const disjoint = buildLeftHeavyFlameGraph(disjointSpans, tables);
    const helperSym = disjoint.symbols.find((s) => s.name === 'helper')!;
    expect(helperSym.totalNs).toBe(70n * MS);
    expect(helperSym.selfNs).toBe(70n * MS);
  });

  it('attaches synthetic elided child node when durNs > selfNs + sum(presentDirectChildren.durNs)', () => {
    const tables = makeTables();
    // Parent dur=100, self=20; present child dur=50 -> 30ms missing (cross-visit/filtered/capped)
    const spans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 100,
        selfMs: 20,
      }),
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 1,
        startMs: 10,
        durMs: 50,
        selfMs: 50,
      }),
    ];

    const flame = buildLeftHeavyFlameGraph(spans, tables);
    expect(flame.elidedTotalNs).toBe(30n * MS);
    expect(flame.totalSelfNs).toBe(70n * MS); // Only real spans count in totalSelfNs
    expect(flame.rootTotalNs).toBe(100n * MS); // Parent bar width remains truthful

    const depth1 = flame.layout.rows[1]!;
    expect(depth1).toHaveLength(2);
    const elidedNode = depth1.find((n) => n.synthetic)!;
    expect(elidedNode.name).toBe(ELIDED_CHILDREN_LABEL);
    expect(elidedNode.kind).toBe('elided');
    expect(elidedNode.totalNs).toBe(30n * MS);
    expect(elidedNode.selfNs).toBe(30n * MS);
    expect(elidedNode.primarySpanId).toBeNull();

    // Parent keeps exact uninflated selfNs (20ms) and truthful totalNs (100ms)
    expect(flame.layout.rows[0]![0]!.selfNs).toBe(20n * MS);
    expect(flame.layout.rows[0]![0]!.totalNs).toBe(100n * MS);

    // Synthetic elided node is NOT included in real symbol totals
    expect(flame.symbols.some((s) => s.name === ELIDED_CHILDREN_LABEL)).toBe(false);
  });

  it('excludes non-blocking main-thread async spans (#127/#131) while keeping main-thread api spans', () => {
    const tables = makeTables();
    const spans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 40,
        selfMs: 40,
      }),
      // Image span on main -> excluded (even without async: true)
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'image',
        nameIdx: 5,
        libIdx: 3,
        startMs: 10,
        durMs: 120,
        selfMs: 120,
      }),
      // Async task on main -> excluded, overlaps image load [10..130] with [50..180] => union = 170ms
      makeSpan({
        id: 3,
        parent: null,
        kind: 'task',
        nameIdx: 6,
        libIdx: 4,
        startMs: 50,
        durMs: 130,
        selfMs: 130,
        async: true,
      }),
      // Main-thread API span (even if async flag set) -> NEVER excluded because main-thread API blocks main
      makeSpan({
        id: 4,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 200,
        durMs: 30,
        selfMs: 30,
        async: true,
      }),
      // Worker thread spans -> preserved when worker thread is selected
      makeSpan({
        id: 5,
        parent: null,
        kind: 'task',
        nameIdx: 13,
        libIdx: 0,
        thread: 42,
        startMs: 0,
        durMs: 60,
        selfMs: 20,
        async: true,
      }),
      makeSpan({
        id: 6,
        parent: 5,
        kind: 'method',
        nameIdx: 14,
        libIdx: 0,
        thread: 42,
        startMs: 10,
        durMs: 40,
        selfMs: 40,
      }),
    ];

    expect(isNonBlockingMainAsync(spans[1]!)).toBe(true);
    expect(isNonBlockingMainAsync(spans[2]!)).toBe(true);
    expect(isNonBlockingMainAsync(spans[3]!)).toBe(false);
    expect(isNonBlockingMainAsync(spans[4]!)).toBe(false);

    const mainFlame = buildLeftHeavyFlameGraph(spans, tables, { thread: 'main' });
    expect(mainFlame.syncSpanCount).toBe(2); // onCreate + main-thread API
    expect(mainFlame.symbols.map((s) => s.name).sort()).toEqual(['GET /api/feed', 'HomeActivity.onCreate']);
    expect(mainFlame.asyncSpans.map((a) => a.name)).toEqual(['Glide.loadHero', 'Analytics.flushAsync']);
    expect(mainFlame.asyncWallMs).toBeCloseTo(170, 6);
    expect(mainFlame.asyncTotalMs).toBeCloseTo(250, 6);

    const workerFlame = buildLeftHeavyFlameGraph(spans, tables, { thread: 42 });
    expect(workerFlame.syncSpanCount).toBe(2);
    expect(workerFlame.asyncSpans).toHaveLength(0);
    expect(workerFlame.layout.rows).toHaveLength(2);
    expect(selectFlameThreads(spans)).toEqual(['main', 42]);
  });

  it('flags unparented main-thread api spans inside enclosing sync spans (#130)', () => {
    const tables = makeTables();
    const spans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 100,
        selfMs: 100,
      }),
      // Unparented main-thread API inside [0..100] -> flagged (#130)
      makeSpan({
        id: 2,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 20,
        durMs: 30,
        selfMs: 30,
      }),
      // Properly parented main-thread API inside [0..100] -> NOT flagged
      makeSpan({ id: 3, parent: 1, kind: 'api', nameIdx: 4, libIdx: 2, startMs: 60, durMs: 10, selfMs: 10 }),
      // Unparented main-thread API outside [0..100] -> NOT flagged
      makeSpan({
        id: 4,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 120,
        durMs: 15,
        selfMs: 15,
      }),
    ];

    const flame = buildLeftHeavyFlameGraph(spans, tables, { thread: 'main' });
    expect(flame.unparentedMainApi.size).toBe(1);
    expect(flame.unparentedMainApi.has(2)).toBe(true);
    expect(flame.unparentedMainApi.get(2)?.enclosingSpanName).toBe('HomeActivity.onCreate');
    expect(flame.unparentedMainApi.has(3)).toBe(false);
    expect(flame.unparentedMainApi.has(4)).toBe(false);

    const apiNode = flame.layout.nodesById.get(flame.layout.nodeIdBySpanId.get(2)!)!;
    expect(apiNode.unparentedMainApi).toBe(true);
    expect(apiNode.unparentedMainApiNote).toContain('HomeActivity.onCreate');

    // WARN-001: overlapping unparented main-thread api spans must NOT flag each other as enclosing sync spans
    const apiOnlySpans: CompactReportSpan[] = [
      makeSpan({
        id: 10,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 0,
        durMs: 90,
        selfMs: 90,
      }),
      makeSpan({
        id: 11,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 5,
        durMs: 80,
        selfMs: 80,
      }),
    ];
    const apiOnlyFlame = buildLeftHeavyFlameGraph(apiOnlySpans, tables, { thread: 'main' });
    expect(apiOnlyFlame.unparentedMainApi.size).toBe(0);

    // WARN-001: an outer long api span must not displace an actual enclosing lifecycle span
    const nestedWithOuterApi: CompactReportSpan[] = [
      makeSpan({
        id: 20,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 0,
        durMs: 120,
        selfMs: 120,
      }),
      makeSpan({
        id: 21,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 10,
        durMs: 90,
        selfMs: 90,
      }),
      makeSpan({
        id: 22,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 20,
        durMs: 20,
        selfMs: 20,
      }),
    ];
    const nestedFlame = buildLeftHeavyFlameGraph(nestedWithOuterApi, tables, { thread: 'main' });
    expect(nestedFlame.unparentedMainApi.has(20)).toBe(false);
    expect(nestedFlame.unparentedMainApi.get(22)?.enclosingSpanName).toBe('HomeActivity.onCreate');
  });

  it('preserves distinct #<id> keys for unresolved method labels (#132) and breaks parent cycles', () => {
    const tables = makeTables();
    const spans: CompactReportSpan[] = [
      // Unresolved #42 and #43 with a corrupted cycle between them (1 <-> 2)
      makeSpan({
        id: 1,
        parent: 2,
        kind: 'method',
        nameIdx: 11,
        libIdx: 0,
        startMs: 0,
        durMs: 40,
        selfMs: 25,
      }),
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'method',
        nameIdx: 12,
        libIdx: 0,
        startMs: 10,
        durMs: 15,
        selfMs: 15,
      }),
    ];

    expect(isUnresolvedMethodLabel('#42')).toBe(true);
    expect(isUnresolvedMethodLabel('#-1')).toBe(true);
    expect(isUnresolvedMethodLabel('HomeActivity.onCreate')).toBe(false);
    expect(flameSymbolKey('method', 'app', '#42')).not.toBe(flameSymbolKey('method', 'app', '#43'));

    const flame = buildLeftHeavyFlameGraph(spans, tables, { thread: 'main' });
    expect(flame.syncSpanCount).toBe(2);
    expect(flame.unresolvedSymbolCount).toBe(2);
    expect(flame.symbols.map((s) => s.name).sort()).toEqual(['#42', '#43']);
    expect(flame.symbols.every((s) => s.unresolvedLabel)).toBe(true);
    expect(flame.layout.rows).toHaveLength(2);
  });

  it('supports Time Order layout, breadcrumbs, and O(log N) binary-search hit-testing up to 25,000 spans', () => {
    const tables = makeTables();
    const spans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 80,
        selfMs: 30,
      }),
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 1,
        startMs: 10,
        durMs: 50,
        selfMs: 50,
      }),
      // Overlapping unparented span at startMs 20 -> packed safely into non-overlapping row
      makeSpan({
        id: 3,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 20,
        durMs: 25,
        selfMs: 25,
      }),
    ];

    const timeLayout = buildTimeOrderFlameLayout(spans, tables, {
      thread: 'main',
      visitDurationMs: 100,
    });
    for (const row of timeLayout.rows) {
      for (let i = 1; i < row.length; i++) {
        expect(row[i]!.x0).toBeGreaterThanOrEqual(row[i - 1]!.x1 - 1e-6);
      }
    }

    const hitRoot = findFlameNodeAt(timeLayout.rows[0]!, 15);
    expect(hitRoot?.name).toBe('HomeActivity.onCreate');
    expect(findFlameNodeAt(timeLayout.rows[0]!, 95)).toBeNull();

    const childNodeId = timeLayout.nodeIdBySpanId.get(2)!;
    const chain = getFlameBreadcrumbChain(timeLayout, childNodeId);
    expect(chain.map((n) => n.name)).toEqual(['HomeActivity.onCreate', 'LayoutInflater.inflate']);

    // Stress check: 25,000 non-overlapping spans on a row hit-test accurately via binary search
    const largeSpans: CompactReportSpan[] = [];
    for (let i = 0; i < 25_000; i++) {
      largeSpans.push(
        makeSpan({
          id: i + 1,
          parent: null,
          kind: 'method',
          nameIdx: 10,
          libIdx: 0,
          startMs: i * 0.02,
          durMs: 0.015,
          selfMs: 0.015,
        }),
      );
    }
    const largeLayout = buildTimeOrderFlameLayout(largeSpans, tables, {
      thread: 'main',
      visitDurationMs: 600,
    });
    expect(largeLayout.totalNodeCount).toBe(25_000);
    const target = findFlameNodeAt(largeLayout.rows[0]!, 12_345 * 0.02 + 0.005);
    expect(target?.primarySpanId).toBe(12_346);
  });

  it('does not let wide bars swallow adjacent narrow/sub-1.5px siblings when hit-testing with tolerance (BLOCK-002)', () => {
    const tables = makeTables();
    // Contiguous Left-Heavy siblings: wide = [0, 99.8], narrow = [99.8, 100.0] (width 0.2ms < tolerance 0.234ms)
    const spans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 99.8,
        selfMs: 99.8,
      }),
      makeSpan({
        id: 2,
        parent: null,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 1,
        startMs: 100,
        durMs: 0.2,
        selfMs: 0.2,
      }),
    ];
    const flame = buildLeftHeavyFlameGraph(spans, tables, { thread: 'main' });
    const row = flame.layout.rows[0]!;
    expect(row).toHaveLength(2);
    const [wide, narrow] = row;
    expect(wide!.x1).toBeCloseTo(99.8, 4);
    expect(narrow!.x0).toBeCloseTo(99.8, 4);
    expect(narrow!.x1).toBeCloseTo(100.0, 4);

    const tolerance = (1.5 / 640) * 100; // 0.234375 ms > narrow bar width (0.2 ms)
    expect(findFlameNodeAt(row, 99.92, tolerance)?.id).toBe(narrow!.id);
    expect(findFlameNodeAt(row, 99.8, tolerance)?.id).toBe(narrow!.id);
    expect(findFlameNodeAt(row, 99.79, tolerance)?.id).toBe(wide!.id);
    expect(findFlameNodeAt(row, 50, tolerance)?.id).toBe(wide!.id);

    // Gap tolerance still snaps to the closer neighbor when pointer is in empty whitespace
    const gappedLayout = buildTimeOrderFlameLayout(
      [
        makeSpan({
          id: 10,
          parent: null,
          kind: 'method',
          nameIdx: 2,
          libIdx: 0,
          startMs: 0,
          durMs: 10,
          selfMs: 10,
        }),
        makeSpan({
          id: 11,
          parent: null,
          kind: 'method',
          nameIdx: 3,
          libIdx: 0,
          startMs: 12,
          durMs: 8,
          selfMs: 8,
        }),
      ],
      tables,
      { thread: 'main', visitDurationMs: 25 },
    );
    const gappedRow = gappedLayout.rows[0]!;
    expect(findFlameNodeAt(gappedRow, 10.3, 0.5)?.primarySpanId).toBe(10);
    expect(findFlameNodeAt(gappedRow, 11.7, 0.5)?.primarySpanId).toBe(11);
    expect(findFlameNodeAt(gappedRow, 11.0, 0.5)).toBeNull();
  });
});

describe('FlameView UI integration (#138)', () => {
  it('switches Time Order / Left-Heavy / Side-by-Side, renders async strip, methodStats truncation, and keyboard zoom', () => {
    const tables = makeTables();
    const compactSpans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        startMs: 0,
        durMs: 100,
        selfMs: 40,
      }),
      makeSpan({
        id: 2,
        parent: 1,
        kind: 'inflate',
        nameIdx: 1,
        libIdx: 1,
        startMs: 10,
        durMs: 60,
        selfMs: 60,
      }),
      makeSpan({
        id: 3,
        parent: null,
        kind: 'image',
        nameIdx: 5,
        libIdx: 3,
        startMs: 15,
        durMs: 90,
        selfMs: 90,
      }),
      makeSpan({
        id: 4,
        parent: null,
        kind: 'api',
        nameIdx: 4,
        libIdx: 2,
        startMs: 25,
        durMs: 20,
        selfMs: 20,
      }),
    ];

    const response: VisitFlameResponse = {
      visit: {
        id: 7,
        sdkVisitId: 7,
        screen: { name: 'Home', className: 'com.example.HomeActivity', kind: 'activity' },
        enterTs: 1_700_000_000_000,
        exitTs: 1_700_000_000_200,
        enteredAt: '2026-01-01T00:00:00.000Z',
        exitedAt: '2026-01-01T00:00:00.200Z',
        enterMonoNs: '0',
        exitMonoNs: (200n * MS).toString(),
        durationMs: 200,
        ongoing: false,
        approximate: false,
        legacySdk: false,
      },
      totalSpans: 9000,
      returnedSpans: compactSpans.length,
      truncated: true,
      threads: ['main'],
      kinds: { lifecycle: 1, inflate: 1, image: 1, api: 1 },
      tables,
      spans: compactSpans,
      methodStats: {
        truncated: true,
        calls: 4200,
        probeNsPerCall: 35,
        untracked: 17,
        rows: [
          {
            libIdx: 0,
            methodIdx: 11,
            count: 500,
            totalNs: (12n * MS).toString(),
            maxNs: (1n * MS).toString(),
            totalMs: 12,
            maxMs: 1,
          },
        ],
      },
      dbLabelsAvailable: true,
    };

    const hydrated = compactSpans.map((s) => resolveCompactSpan(s, tables));
    const flameState: VisitFlameState = {
      mode: 'snapshot',
      status: 'ready',
      data: response,
      filteredSpans: compactSpans,
      spans: hydrated,
      allSpans: hydrated,
      totalSpans: 9000,
      loadedSpans: 4,
      truncated: true,
      partialLabel: 'Partial (4 of 9000 spans)',
      capabilities: resolveVisitCapabilities('snapshot'),
      error: null,
      reload: () => {},
    };

    const onSelectSpan = vi.fn();
    render(
      createElement(FlameView, {
        flameState,
        filters: DEFAULT_TIMELINE_FILTERS,
        onFiltersChange: () => {},
        selectedSpanId: 1,
        onSelectSpan,
      }),
    );

    // Partial indicator + Offline badge + #130 info callout + Async strip
    expect(screen.getAllByText('Partial (4 of 9000 spans)').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Offline snapshot')).toBeTruthy();
    expect(screen.getByText(/unparented main-thread/i)).toBeTruthy();
    expect(screen.getByText('Async work during visit')).toBeTruthy();
    expect(screen.getByText('Glide.loadHero')).toBeTruthy();

    // Switch to Side-by-Side: both Time Order and Left-Heavy canvas panes render
    fireEvent.click(screen.getByRole('radio', { name: 'Side-by-Side' }));
    expect(screen.getByRole('application', { name: /Time Order/i })).toBeTruthy();
    expect(screen.getByRole('application', { name: /Left-Heavy/i })).toBeTruthy();

    // Keyboard navigation + Enter zoom + breadcrumbs + Escape reset on Left-Heavy canvas
    const lhApp = screen.getByRole('application', { name: /Left-Heavy/i });
    fireEvent.keyDown(lhApp, { key: 'Enter' });
    expect(screen.getByRole('navigation', { name: /Left-Heavy zoom breadcrumbs/i })).toBeTruthy();
    fireEvent.keyDown(lhApp, { key: 'Escape' });
    expect(screen.queryByRole('navigation', { name: /Left-Heavy zoom breadcrumbs/i })).toBeNull();

    // Companion sub-threshold method stats tab honors truncated & untracked flags + #132 unresolved badge
    fireEvent.click(screen.getByRole('tab', { name: /Method stats/i }));
    expect(screen.getByText(/Truncated at top 1 rows/i)).toBeTruthy();
    expect(screen.getByText(/17 methods untracked/i)).toBeTruthy();
    expect(screen.getByText('#42')).toBeTruthy();

    // WARN-003: selected rows in FlameSymbolTable and FlameSpanTable carry data-selected="true"
    fireEvent.click(screen.getByRole('tab', { name: /Symbols/i }));
    const selectedSymbolRow = screen.getByRole('button', { name: /HomeActivity\.onCreate/i }).closest('tr');
    expect(selectedSymbolRow?.getAttribute('data-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /Spans/i }));
    const selectedSpanRow = screen.getByRole('button', { name: /HomeActivity\.onCreate/i }).closest('tr');
    expect(selectedSpanRow?.getAttribute('data-selected')).toBe('true');
  });

  it('selects background worker thread when filters.thread is background and resets thread on Clear (WARN-004)', () => {
    const tables = makeTables();
    const compactSpans: CompactReportSpan[] = [
      makeSpan({
        id: 1,
        parent: null,
        kind: 'lifecycle',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startMs: 0,
        durMs: 50,
        selfMs: 50,
      }),
      makeSpan({
        id: 2,
        parent: null,
        kind: 'task',
        nameIdx: 13,
        libIdx: 0,
        thread: 77,
        startMs: 5,
        durMs: 30,
        selfMs: 30,
      }),
    ];
    const response: VisitFlameResponse = {
      visit: {
        id: 8,
        sdkVisitId: 8,
        screen: { name: 'Home', className: 'com.example.HomeActivity', kind: 'activity' },
        enterTs: 1_700_000_000_000,
        exitTs: 1_700_000_000_100,
        enteredAt: '2026-01-01T00:00:00.000Z',
        exitedAt: '2026-01-01T00:00:00.100Z',
        enterMonoNs: '0',
        exitMonoNs: (100n * MS).toString(),
        durationMs: 100,
        ongoing: false,
        approximate: false,
        legacySdk: false,
      },
      totalSpans: 2,
      returnedSpans: 2,
      truncated: false,
      threads: ['main', 77],
      kinds: { lifecycle: 1, task: 1 },
      tables,
      spans: compactSpans,
      dbLabelsAvailable: true,
    };

    const bgOnlySpans = compactSpans.filter((s) => s.thread !== 'main');
    const bgState: VisitFlameState = {
      mode: 'snapshot',
      status: 'ready',
      data: response,
      filteredSpans: bgOnlySpans,
      spans: bgOnlySpans.map((s) => resolveCompactSpan(s, tables)),
      allSpans: compactSpans.map((s) => resolveCompactSpan(s, tables)),
      totalSpans: 2,
      loadedSpans: 2,
      truncated: false,
      partialLabel: null,
      capabilities: resolveVisitCapabilities('snapshot'),
      error: null,
      reload: () => {},
    };

    const onFiltersChange = vi.fn();
    const { rerender } = render(
      createElement(FlameView, {
        flameState: bgState,
        filters: { ...DEFAULT_TIMELINE_FILTERS, thread: 'background' },
        onFiltersChange,
        selectedSpanId: null,
        onSelectSpan: () => {},
      }),
    );

    // Must resolve to tid 77 rather than main when filters.thread === 'background'
    const threadSelect = screen.getByLabelText('Flame thread') as HTMLSelectElement;
    expect(threadSelect.value).toBe('77');
    expect(screen.getByText('WorkerJob.run')).toBeTruthy();

    // Switching to tid 77 with an active filter and clicking Clear resets both filters and requestedThread to main
    const fullState: VisitFlameState = {
      ...bgState,
      filteredSpans: compactSpans,
      spans: compactSpans.map((s) => resolveCompactSpan(s, tables)),
    };
    rerender(
      createElement(FlameView, {
        flameState: fullState,
        filters: { ...DEFAULT_TIMELINE_FILTERS, minDurationMs: 1 },
        onFiltersChange,
        selectedSpanId: null,
        onSelectSpan: () => {},
      }),
    );
    fireEvent.change(threadSelect, { target: { value: '77' } });
    expect(threadSelect.value).toBe('77');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onFiltersChange).toHaveBeenCalledWith(DEFAULT_TIMELINE_FILTERS);
    expect(threadSelect.value).toBe('main');
  });
});
