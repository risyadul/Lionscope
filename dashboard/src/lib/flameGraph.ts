/**
 * Left-Heavy flame aggregation, Time Order layout, and O(log N) hit-testing engine (#138).
 *
 * Pure, dependency-free TypeScript (safe under strict CSP) preserving 1:1 parity with
 * `@lionscope/protocol/insights` (`evaluateTopLibraries`, `isNonBlockingMainAsync`):
 * - Excludes non-blocking main-thread async spans (`kind !== 'api' && (async || kind === 'image')`)
 *   from the main-thread synchronous flame tree and exposes them in `asyncSpans` (#127/#131).
 * - Reconstructs same-thread call forests with deterministic cycle protection.
 * - Collapses frames into a Left-Heavy trie keyed by `${kind}\0${lib}\0${name}`, keeping
 *   distinct unresolved `#<id>` method labels separate (#132).
 * - Computes bottom-up `trieNode.totalNs = trieNode.selfNs + sum(child.totalNs)` directly from
 *   exact `selfNs` without sibling-trimming mutation.
 * - Attaches synthetic `"[unshown / cross-visit / filtered children]"` nodes whenever
 *   `u.durNs > u.selfNs + sum(presentDirectChildren.durNs)` so parent bar widths remain truthful.
 * - Protects flat per-symbol inclusive totals from recursion double-counting via an active
 *   call-stack `Set<string>`, ensuring recursive symbols never exceed 100% of root time.
 * - Flags unparented main-thread `api` spans falling inside an enclosing sync main-thread span (#130).
 */
import type { CompactReportSpan, ReportHttpSummary, ReportTables } from '@lionscope/protocol/report';
import type { SpanKind } from '@lionscope/protocol/wire';
import { nsToMs, parseMonoNs } from '@lionscope/protocol/insights';
import { shortLibraryName } from './screenVisits.ts';

export const ELIDED_CHILDREN_LABEL = '[unshown / cross-visit / filtered children]' as const;
export const ELIDED_SYMBOL_KEY = `elided\0\0${ELIDED_CHILDREN_LABEL}` as const;

const UNRESOLVED_METHOD_PATTERN = /^#-?\d+$/;

export type FlameNodeKind = SpanKind | 'elided';

/** Returns whether a span name is an unresolved `#<id>` method label emitted by the SDK (#132). */
export function isUnresolvedMethodLabel(name: string): boolean {
  return UNRESOLVED_METHOD_PATTERN.test(name);
}

/**
 * Returns whether a span represents non-blocking async work on the main thread (#127/#131).
 * Mirrors `protocol/src/insights/screenSummary.ts` (`isNonBlockingMainAsync`):
 * main-thread `api` spans genuinely block the main thread and are never excluded.
 */
export function isNonBlockingMainAsync(span: Pick<CompactReportSpan, 'kind' | 'thread' | 'async'>): boolean {
  return span.thread === 'main' && span.kind !== 'api' && (span.async === true || span.kind === 'image');
}

/** Builds the canonical Left-Heavy trie / symbol collapse key (`${kind}\0${lib}\0${name}`). */
export function flameSymbolKey(kind: SpanKind, lib: string, name: string): string {
  return `${kind}\0${lib}\0${name}`;
}

/** Returns sorted unique threads with `'main'` pinned first, followed by ascending numeric TIDs. */
export function selectFlameThreads(
  spans: readonly Pick<CompactReportSpan, 'thread'>[],
  extraThreads: readonly ('main' | number)[] = [],
): ('main' | number)[] {
  const seen = new Set<'main' | number>();
  for (const t of extraThreads) seen.add(t);
  for (const s of spans) seen.add(s.thread);
  return [...seen].sort((a, b) => {
    if (a === 'main') return -1;
    if (b === 'main') return 1;
    return a - b;
  });
}

export interface AsyncVisitSpan {
  readonly seqId: number;
  readonly id: number;
  readonly kind: SpanKind;
  readonly name: string;
  readonly lib: string;
  readonly displayLib: string;
  readonly thirdParty: boolean;
  readonly startNs: bigint;
  readonly durNs: bigint;
  readonly startOffsetMs: number | null;
  readonly durationMs: number;
  readonly unresolvedLabel: boolean;
  readonly carriedOver: boolean;
}

export interface UnparentedMainApiInfo {
  readonly spanId: number;
  readonly enclosingSpanId: number;
  readonly enclosingSpanName: string;
}

export interface FlameLayoutNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
  /** Left coordinate in layout world units (milliseconds). */
  readonly x0: number;
  /** Right coordinate in layout world units (milliseconds). */
  readonly x1: number;
  readonly kind: FlameNodeKind;
  readonly name: string;
  readonly lib: string;
  readonly displayLib: string;
  readonly thirdParty: boolean;
  readonly selfNs: bigint;
  readonly totalNs: bigint;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly pctOfRoot: number;
  readonly spanCount: number;
  readonly spanIds: readonly number[];
  readonly primarySpanId: number | null;
  readonly symbolKey: string;
  readonly synthetic: boolean;
  readonly unresolvedLabel: boolean;
  readonly unparentedMainApi: boolean;
  readonly unparentedMainApiNote: string | null;
  readonly hasHttpError: boolean;
  readonly carriedOver: boolean;
  readonly approximate: boolean;
  readonly startOffsetMs: number | null;
}

export interface FlameLayout {
  readonly mode: 'left-heavy' | 'time-order';
  readonly thread: 'main' | number;
  readonly minX: number;
  readonly maxX: number;
  readonly totalDurationMs: number;
  /** Rows indexed by 0-based depth; each row is strictly sorted by `x0` ascending and non-overlapping. */
  readonly rows: readonly (readonly FlameLayoutNode[])[];
  readonly nodesById: ReadonlyMap<string, FlameLayoutNode>;
  readonly nodeIdBySpanId: ReadonlyMap<number, string>;
  readonly nodeIdsBySymbolKey: ReadonlyMap<string, readonly string[]>;
  readonly totalNodeCount: number;
}

export interface FlameSymbolRow {
  readonly key: string;
  readonly kind: SpanKind;
  readonly name: string;
  readonly lib: string;
  readonly displayLib: string;
  readonly thirdParty: boolean;
  readonly spanCount: number;
  readonly selfNs: bigint;
  readonly totalNs: bigint;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly selfPct: number;
  readonly totalPct: number;
  readonly primarySpanId: number;
  readonly spanIds: readonly number[];
  readonly nodeIds: readonly string[];
  readonly unresolvedLabel: boolean;
  readonly unparentedMainApi: boolean;
  readonly hasHttpError: boolean;
}

export interface LeftHeavyFlameGraph {
  readonly thread: 'main' | number;
  readonly layout: FlameLayout;
  readonly symbols: readonly FlameSymbolRow[];
  /** Sum of exact `selfNs` across all non-synthetic spans in the flame tree (1:1 with `evaluateTopLibraries`). */
  readonly totalSelfNs: bigint;
  readonly totalSelfMs: number;
  /** Total root width (`totalSelfNs + elidedTotalNs`). */
  readonly rootTotalNs: bigint;
  readonly rootTotalMs: number;
  /** Sum of synthetic elided-child durations across the tree. */
  readonly elidedTotalNs: bigint;
  readonly elidedTotalMs: number;
  /** Non-blocking main-thread async spans excluded from the sync flame tree (#127/#131). */
  readonly asyncSpans: readonly AsyncVisitSpan[];
  /** Union wall-clock duration covered by `asyncSpans` (ms). */
  readonly asyncWallMs: number;
  /** Sum of individual `asyncSpans` durations (ms). */
  readonly asyncTotalMs: number;
  /** Unparented main-thread `api` spans falling inside an enclosing sync main-thread span (#130). */
  readonly unparentedMainApi: ReadonlyMap<number, UnparentedMainApiInfo>;
  readonly unresolvedSymbolCount: number;
  readonly syncSpanCount: number;
}

// ---------------------------------------------------------------------------
// Internal forest preparation
// ---------------------------------------------------------------------------

interface PreparedSpan {
  readonly raw: CompactReportSpan;
  readonly id: number;
  readonly parent: number | null;
  readonly kind: SpanKind;
  readonly name: string;
  readonly lib: string;
  readonly displayLib: string;
  readonly thirdParty: boolean;
  readonly startNs: bigint;
  readonly durNs: bigint;
  readonly endNs: bigint;
  readonly selfNs: bigint;
  readonly unresolvedLabel: boolean;
  readonly hasHttpError: boolean;
  readonly children: PreparedSpan[];
  unparentedMainApi: boolean;
  unparentedMainApiNote: string | null;
}

function isHttpSummaryError(http: ReportHttpSummary | undefined): boolean {
  if (!http) return false;
  return Boolean(http.error) || (http.status !== null && http.status >= 400);
}

function intervalUnionNs(intervals: readonly { start: bigint; end: bigint }[]): bigint {
  const valid = intervals.filter((iv) => iv.end > iv.start);
  if (valid.length === 0) return 0n;
  valid.sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0,
  );
  let total = 0n;
  let curStart = valid[0]!.start;
  let curEnd = valid[0]!.end;
  for (let i = 1; i < valid.length; i++) {
    const next = valid[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

function comparePreparedChrono(a: PreparedSpan, b: PreparedSpan): number {
  if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
  if (a.durNs !== b.durNs) return a.durNs > b.durNs ? -1 : 1;
  return a.id - b.id;
}

interface ForestResult {
  readonly roots: PreparedSpan[];
  readonly allSync: PreparedSpan[];
  readonly asyncSpans: AsyncVisitSpan[];
  readonly asyncWallMs: number;
  readonly asyncTotalMs: number;
  readonly unparentedMainApi: Map<number, UnparentedMainApiInfo>;
}

/**
 * Splits a thread's spans into synchronous call forest + excluded main-thread async spans,
 * breaks any parent cycles deterministically, and detects `#130` unparented main-thread API spans.
 */
function buildThreadForest(
  spans: readonly CompactReportSpan[],
  tables: ReportTables,
  thread: 'main' | number,
  httpById?: ReadonlyMap<number, ReportHttpSummary>,
): ForestResult {
  const syncPrepared: PreparedSpan[] = [];
  const asyncSpans: AsyncVisitSpan[] = [];
  const asyncIntervals: { start: bigint; end: bigint }[] = [];
  let asyncTotalNs = 0n;

  for (const raw of spans) {
    if (raw.thread !== thread) continue;

    const startNs = parseMonoNs(raw.startNs) ?? 0n;
    const durNs = parseMonoNs(raw.durNs) ?? 0n;
    const rawSelfNs = parseMonoNs(raw.selfNs);
    const selfNs = rawSelfNs !== null ? rawSelfNs : durNs;
    const name = tables.labels[raw.nameIdx] ?? '';
    const libEntry = tables.libraries[raw.libIdx];
    const lib = libEntry?.lib ?? 'unknown';
    const displayLib = libEntry?.displayName ?? shortLibraryName(lib);
    const thirdParty = libEntry?.thirdParty ?? false;
    const unresolvedLabel = isUnresolvedMethodLabel(name);

    if (thread === 'main' && isNonBlockingMainAsync(raw)) {
      asyncSpans.push({
        seqId: raw.seqId,
        id: raw.id,
        kind: raw.kind,
        name,
        lib,
        displayLib,
        thirdParty,
        startNs,
        durNs,
        startOffsetMs: raw.startOffsetMs,
        durationMs: raw.durationMs,
        unresolvedLabel,
        carriedOver: raw.carriedOver,
      });
      asyncTotalNs += durNs;
      asyncIntervals.push({ start: startNs, end: startNs + durNs });
      continue;
    }

    const linkedHttp = raw.refHttp !== undefined ? httpById?.get(raw.refHttp) : undefined;
    syncPrepared.push({
      raw,
      id: raw.id,
      parent: raw.parent,
      kind: raw.kind,
      name,
      lib,
      displayLib,
      thirdParty,
      startNs,
      durNs,
      endNs: startNs + durNs,
      selfNs,
      unresolvedLabel,
      hasHttpError: raw.kind === 'api' && isHttpSummaryError(linkedHttp),
      children: [],
      unparentedMainApi: false,
      unparentedMainApiNote: null,
    });
  }

  asyncSpans.sort((a, b) => {
    if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
    return a.id - b.id;
  });

  const byId = new Map<number, PreparedSpan>();
  for (const node of syncPrepared) {
    // Preserve first occurrence if a malformed payload ever duplicates an id.
    if (!byId.has(node.id)) byId.set(node.id, node);
  }

  // Deterministic cycle-safe parent resolution:
  // Process in reverse chronological order (latest startNs first) so if a cycle exists,
  // the earliest span's back-edge is rejected and it cleanly becomes the forest root.
  const reverseOrder = [...byId.values()].sort((a, b) => comparePreparedChrono(b, a));
  const parentMap = new Map<number, number>();
  const maxNodes = byId.size;

  for (const node of reverseOrder) {
    const pid = node.parent;
    if (pid === null || pid === node.id || !byId.has(pid)) continue;
    let cur: number | undefined = pid;
    let createsCycle = false;
    let steps = 0;
    while (cur !== undefined && steps <= maxNodes) {
      if (cur === node.id) {
        createsCycle = true;
        break;
      }
      cur = parentMap.get(cur);
      steps += 1;
    }
    if (!createsCycle) {
      parentMap.set(node.id, pid);
    }
  }

  const roots: PreparedSpan[] = [];
  for (const node of byId.values()) {
    const pid = parentMap.get(node.id);
    if (pid === undefined) {
      roots.push(node);
    } else {
      byId.get(pid)!.children.push(node);
    }
  }

  roots.sort(comparePreparedChrono);
  for (const node of byId.values()) {
    if (node.children.length > 1) {
      node.children.sort(comparePreparedChrono);
    }
  }

  // #130 detection: flag unparented main-thread `api` spans falling inside an enclosing sync main-thread span.
  const unparentedMainApi = new Map<number, UnparentedMainApiInfo>();
  if (thread === 'main' && byId.size > 1) {
    const sorted = [...byId.values()].sort((a, b) => {
      if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
      if (a.endNs !== b.endNs) return a.endNs > b.endNs ? -1 : 1;
      // Place non-api spans before api spans on identical bounds so an enclosing sync span is seen first.
      const aApi = a.kind === 'api' ? 1 : 0;
      const bApi = b.kind === 'api' ? 1 : 0;
      if (aApi !== bApi) return aApi - bApi;
      return a.id - b.id;
    });

    let maxSyncEncloser: PreparedSpan | null = null;

    for (let i = 0; i < sorted.length; i++) {
      const span = sorted[i]!;
      if (span.kind === 'api') {
        if (!parentMap.has(span.id) && maxSyncEncloser !== null && maxSyncEncloser.endNs >= span.endNs) {
          const note = `Unparented main-thread API span inside ${maxSyncEncloser.name} (#130); duration overlaps enclosing sync span.`;
          span.unparentedMainApi = true;
          span.unparentedMainApiNote = note;
          unparentedMainApi.set(span.id, {
            spanId: span.id,
            enclosingSpanId: maxSyncEncloser.id,
            enclosingSpanName: maxSyncEncloser.name,
          });
        }
        continue;
      }
      if (span.durNs > 0n && (maxSyncEncloser === null || span.endNs > maxSyncEncloser.endNs)) {
        maxSyncEncloser = span;
      }
    }
  }

  return {
    roots,
    allSync: [...byId.values()],
    asyncSpans,
    asyncWallMs: nsToMs(intervalUnionNs(asyncIntervals)),
    asyncTotalMs: nsToMs(asyncTotalNs),
    unparentedMainApi,
  };
}

// ---------------------------------------------------------------------------
// Left-Heavy aggregation
// ---------------------------------------------------------------------------

interface MutableTrieNode {
  readonly key: string;
  readonly kind: FlameNodeKind;
  readonly name: string;
  readonly lib: string;
  readonly displayLib: string;
  readonly thirdParty: boolean;
  readonly synthetic: boolean;
  readonly unresolvedLabel: boolean;
  selfNs: bigint;
  totalNs: bigint;
  spanCount: number;
  readonly spanIds: number[];
  unparentedMainApi: boolean;
  unparentedMainApiNote: string | null;
  hasHttpError: boolean;
  carriedOver: boolean;
  approximate: boolean;
  readonly children: Map<string, MutableTrieNode>;
  layoutId: string;
}

function compareTrieNodesLeftHeavy(a: MutableTrieNode, b: MutableTrieNode): number {
  if (a.totalNs !== b.totalNs) return b.totalNs > a.totalNs ? 1 : -1;
  if (a.synthetic !== b.synthetic) return a.synthetic ? 1 : -1;
  if (a.selfNs !== b.selfNs) return b.selfNs > a.selfNs ? 1 : -1;
  if (a.spanCount !== b.spanCount) return b.spanCount - a.spanCount;
  return a.key.localeCompare(b.key);
}

/**
 * Builds the Left-Heavy flame graph, synced flat symbol summary (recursion-safe),
 * excluded main-thread async strip, and `#130` / `#132` diagnostics.
 */
export function buildLeftHeavyFlameGraph(
  spans: readonly CompactReportSpan[],
  tables: ReportTables,
  options: {
    thread?: 'main' | number;
    httpById?: ReadonlyMap<number, ReportHttpSummary>;
  } = {},
): LeftHeavyFlameGraph {
  const thread = options.thread ?? 'main';
  const forest = buildThreadForest(spans, tables, thread, options.httpById);
  const rootChildren = new Map<string, MutableTrieNode>();

  let totalSelfNs = 0n;
  let elidedTotalNs = 0n;

  const insertForestNode = (u: PreparedSpan, targetMap: Map<string, MutableTrieNode>): void => {
    const key = flameSymbolKey(u.kind, u.lib, u.name);
    let trieNode = targetMap.get(key);
    if (!trieNode) {
      trieNode = {
        key,
        kind: u.kind,
        name: u.name,
        lib: u.lib,
        displayLib: u.displayLib,
        thirdParty: u.thirdParty,
        synthetic: false,
        unresolvedLabel: u.unresolvedLabel,
        selfNs: 0n,
        totalNs: 0n,
        spanCount: 0,
        spanIds: [],
        unparentedMainApi: false,
        unparentedMainApiNote: null,
        hasHttpError: false,
        carriedOver: false,
        approximate: false,
        children: new Map(),
        layoutId: '',
      };
      targetMap.set(key, trieNode);
    }

    trieNode.selfNs += u.selfNs;
    totalSelfNs += u.selfNs;
    trieNode.spanCount += 1;
    trieNode.spanIds.push(u.id);
    if (u.unparentedMainApi) {
      trieNode.unparentedMainApi = true;
      if (trieNode.unparentedMainApiNote === null) {
        trieNode.unparentedMainApiNote = u.unparentedMainApiNote;
      }
    }
    if (u.hasHttpError) trieNode.hasHttpError = true;
    if (u.raw.carriedOver) trieNode.carriedOver = true;
    if (u.raw.attribution === 'during_visit') trieNode.approximate = true;

    let presentChildrenDurNs = 0n;
    for (const child of u.children) {
      presentChildrenDurNs += child.durNs;
    }

    const accountedNs = u.selfNs + presentChildrenDurNs;
    if (u.durNs > accountedNs) {
      const elidedNs = u.durNs - accountedNs;
      elidedTotalNs += elidedNs;
      let elidedNode = trieNode.children.get(ELIDED_SYMBOL_KEY);
      if (!elidedNode) {
        elidedNode = {
          key: ELIDED_SYMBOL_KEY,
          kind: 'elided',
          name: ELIDED_CHILDREN_LABEL,
          lib: '',
          displayLib: '',
          thirdParty: false,
          synthetic: true,
          unresolvedLabel: false,
          selfNs: 0n,
          totalNs: 0n,
          spanCount: 0,
          spanIds: [],
          unparentedMainApi: false,
          unparentedMainApiNote: null,
          hasHttpError: false,
          carriedOver: false,
          approximate: false,
          children: new Map(),
          layoutId: '',
        };
        trieNode.children.set(ELIDED_SYMBOL_KEY, elidedNode);
      }
      elidedNode.selfNs += elidedNs;
    }

    for (const child of u.children) {
      insertForestNode(child, trieNode.children);
    }
  };

  for (const root of forest.roots) {
    insertForestNode(root, rootChildren);
  }

  // Bottom-up exact totalNs = selfNs + sum(child.totalNs) (no sibling-trimming mutation).
  const computeTotals = (node: MutableTrieNode): bigint => {
    let childrenTotal = 0n;
    for (const child of node.children.values()) {
      childrenTotal += computeTotals(child);
    }
    node.totalNs = node.selfNs + childrenTotal;
    return node.totalNs;
  };

  const sortedRoots = [...rootChildren.values()];
  let rootTotalNs = 0n;
  for (const root of sortedRoots) {
    rootTotalNs += computeTotals(root);
  }
  sortedRoots.sort(compareTrieNodesLeftHeavy);

  const rootTotalMs = nsToMs(rootTotalNs);
  const rows: FlameLayoutNode[][] = [];
  const nodesById = new Map<string, FlameLayoutNode>();
  const nodeIdBySpanId = new Map<number, string>();
  const nodeIdsBySymbolKey = new Map<string, string[]>();
  let nextLayoutIdx = 0;

  const placeNode = (
    node: MutableTrieNode,
    parentId: string | null,
    depth: number,
    cursorNs: bigint,
  ): void => {
    const id = `lh-${nextLayoutIdx++}`;
    node.layoutId = id;
    const x0 = nsToMs(cursorNs);
    const x1 = nsToMs(cursorNs + node.totalNs);
    const selfMs = nsToMs(node.selfNs);
    const totalMs = nsToMs(node.totalNs);
    const pctOfRoot = rootTotalNs > 0n ? (Number(node.totalNs) / Number(rootTotalNs)) * 100 : 0;

    const layoutNode: FlameLayoutNode = {
      id,
      parentId,
      depth,
      x0,
      x1,
      kind: node.kind,
      name: node.name,
      lib: node.lib,
      displayLib: node.displayLib,
      thirdParty: node.thirdParty,
      selfNs: node.selfNs,
      totalNs: node.totalNs,
      selfMs,
      totalMs,
      pctOfRoot,
      spanCount: node.spanCount,
      spanIds: node.spanIds,
      primarySpanId: node.spanIds[0] ?? null,
      symbolKey: node.key,
      synthetic: node.synthetic,
      unresolvedLabel: node.unresolvedLabel,
      unparentedMainApi: node.unparentedMainApi,
      unparentedMainApiNote: node.unparentedMainApiNote,
      hasHttpError: node.hasHttpError,
      carriedOver: node.carriedOver,
      approximate: node.approximate,
      startOffsetMs: null,
    };

    while (rows.length <= depth) rows.push([]);
    rows[depth]!.push(layoutNode);
    nodesById.set(id, layoutNode);
    for (const spanId of node.spanIds) {
      if (!nodeIdBySpanId.has(spanId)) nodeIdBySpanId.set(spanId, id);
    }
    const symList = nodeIdsBySymbolKey.get(node.key);
    if (symList) symList.push(id);
    else nodeIdsBySymbolKey.set(node.key, [id]);

    const sortedChildren = [...node.children.values()].sort(compareTrieNodesLeftHeavy);
    let childCursorNs = cursorNs;
    for (const child of sortedChildren) {
      placeNode(child, id, depth + 1, childCursorNs);
      childCursorNs += child.totalNs;
    }
  };

  let rootCursorNs = 0n;
  for (const root of sortedRoots) {
    placeNode(root, null, 0, rootCursorNs);
    rootCursorNs += root.totalNs;
  }

  // Flat per-symbol summary with recursion protection via active call-stack Set<string>.
  interface SymbolAcc {
    readonly key: string;
    readonly kind: SpanKind;
    readonly name: string;
    readonly lib: string;
    readonly displayLib: string;
    readonly thirdParty: boolean;
    spanCount: number;
    selfNs: bigint;
    totalNs: bigint;
    readonly spanIds: number[];
    readonly nodeIds: string[];
    unresolvedLabel: boolean;
    unparentedMainApi: boolean;
    hasHttpError: boolean;
  }

  const bySymbol = new Map<string, SymbolAcc>();
  const activeStack = new Set<string>();

  const accumulateSymbols = (node: MutableTrieNode): void => {
    if (node.synthetic || node.kind === 'elided') return;

    let acc = bySymbol.get(node.key);
    if (!acc) {
      acc = {
        key: node.key,
        kind: node.kind,
        name: node.name,
        lib: node.lib,
        displayLib: node.displayLib,
        thirdParty: node.thirdParty,
        spanCount: 0,
        selfNs: 0n,
        totalNs: 0n,
        spanIds: [],
        nodeIds: [],
        unresolvedLabel: node.unresolvedLabel,
        unparentedMainApi: false,
        hasHttpError: false,
      };
      bySymbol.set(node.key, acc);
    }

    acc.selfNs += node.selfNs;
    acc.spanCount += node.spanCount;
    for (const id of node.spanIds) acc.spanIds.push(id);
    acc.nodeIds.push(node.layoutId);
    if (node.unparentedMainApi) acc.unparentedMainApi = true;
    if (node.hasHttpError) acc.hasHttpError = true;

    const alreadyActive = activeStack.has(node.key);
    if (!alreadyActive) {
      acc.totalNs += node.totalNs;
      activeStack.add(node.key);
    }

    for (const child of node.children.values()) {
      accumulateSymbols(child);
    }

    if (!alreadyActive) {
      activeStack.delete(node.key);
    }
  };

  for (const root of sortedRoots) {
    accumulateSymbols(root);
  }

  let unresolvedSymbolCount = 0;
  const symbols: FlameSymbolRow[] = [...bySymbol.values()]
    .map((acc) => {
      if (acc.unresolvedLabel) unresolvedSymbolCount += 1;
      const selfMs = nsToMs(acc.selfNs);
      const totalMs = nsToMs(acc.totalNs);
      const selfPct = totalSelfNs > 0n ? (Number(acc.selfNs) / Number(totalSelfNs)) * 100 : 0;
      const totalPct = rootTotalNs > 0n ? (Number(acc.totalNs) / Number(rootTotalNs)) * 100 : 0;
      return {
        key: acc.key,
        kind: acc.kind,
        name: acc.name,
        lib: acc.lib,
        displayLib: acc.displayLib,
        thirdParty: acc.thirdParty,
        spanCount: acc.spanCount,
        selfNs: acc.selfNs,
        totalNs: acc.totalNs,
        selfMs,
        totalMs,
        selfPct,
        totalPct,
        primarySpanId: acc.spanIds[0] ?? 0,
        spanIds: acc.spanIds,
        nodeIds: acc.nodeIds,
        unresolvedLabel: acc.unresolvedLabel,
        unparentedMainApi: acc.unparentedMainApi,
        hasHttpError: acc.hasHttpError,
      };
    })
    .sort((a, b) => {
      if (a.selfNs !== b.selfNs) return b.selfNs > a.selfNs ? 1 : -1;
      if (a.totalNs !== b.totalNs) return b.totalNs > a.totalNs ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  return {
    thread,
    layout: {
      mode: 'left-heavy',
      thread,
      minX: 0,
      maxX: rootTotalMs,
      totalDurationMs: rootTotalMs,
      rows,
      nodesById,
      nodeIdBySpanId,
      nodeIdsBySymbolKey,
      totalNodeCount: nextLayoutIdx,
    },
    symbols,
    totalSelfNs,
    totalSelfMs: nsToMs(totalSelfNs),
    rootTotalNs,
    rootTotalMs,
    elidedTotalNs,
    elidedTotalMs: nsToMs(elidedTotalNs),
    asyncSpans: forest.asyncSpans,
    asyncWallMs: forest.asyncWallMs,
    asyncTotalMs: forest.asyncTotalMs,
    unparentedMainApi: forest.unparentedMainApi,
    unresolvedSymbolCount,
    syncSpanCount: forest.allSync.length,
  };
}

// ---------------------------------------------------------------------------
// Time Order layout (chronological icicle chart for FlameCanvas)
// ---------------------------------------------------------------------------

/**
 * Builds a chronological Time Order flame layout for one thread, guaranteeing strictly sorted,
 * non-overlapping rows so O(log N) binary-search hit-testing works identically to Left-Heavy.
 */
export function buildTimeOrderFlameLayout(
  spans: readonly CompactReportSpan[],
  tables: ReportTables,
  options: {
    thread?: 'main' | number;
    visitDurationMs?: number | null;
    enterMonoNs?: string | null;
    httpById?: ReadonlyMap<number, ReportHttpSummary>;
  } = {},
): FlameLayout {
  const thread = options.thread ?? 'main';
  const forest = buildThreadForest(spans, tables, thread, options.httpById);
  const enterMono = parseMonoNs(options.enterMonoNs);

  if (forest.allSync.length === 0) {
    const maxX = Math.max(0, options.visitDurationMs ?? 0);
    return {
      mode: 'time-order',
      thread,
      minX: 0,
      maxX,
      totalDurationMs: maxX,
      rows: [],
      nodesById: new Map(),
      nodeIdBySpanId: new Map(),
      nodeIdsBySymbolKey: new Map(),
      totalNodeCount: 0,
    };
  }

  let fallbackOriginNs: bigint | null = enterMono;
  if (fallbackOriginNs === null) {
    let minNs: bigint | null = null;
    for (const s of forest.allSync) {
      if (minNs === null || s.startNs < minNs) minNs = s.startNs;
    }
    fallbackOriginNs = minNs ?? 0n;
  }

  const startMsOf = (s: PreparedSpan): number => {
    if (s.raw.startOffsetMs !== null && Number.isFinite(s.raw.startOffsetMs)) {
      return s.raw.startOffsetMs;
    }
    return nsToMs(s.startNs - fallbackOriginNs!);
  };

  let minX = 0;
  let maxX = Math.max(0, options.visitDurationMs ?? 0);
  for (const s of forest.allSync) {
    const startMs = startMsOf(s);
    const endMs = startMs + Math.max(0, s.raw.durationMs);
    if (startMs < minX) minX = startMs;
    if (endMs > maxX) maxX = endMs;
  }
  const totalDurationMs = Math.max(0.001, maxX - minX);

  // Assign tree depth + collect all nodes in chronological order for collision-free row packing.
  const entries: {
    span: PreparedSpan;
    depth: number;
    parentLayoutId: string | null;
    x0: number;
    x1: number;
  }[] = [];
  const layoutIdFor = (spanId: number) => `to-${spanId}`;

  const collect = (node: PreparedSpan, depth: number, parentLayoutId: string | null): void => {
    const x0 = startMsOf(node);
    const durMs = Math.max(0, node.raw.durationMs);
    const x1 = x0 + durMs;
    const myId = layoutIdFor(node.id);
    entries.push({ span: node, depth, parentLayoutId, x0, x1 });
    for (const child of node.children) {
      collect(child, depth + 1, myId);
    }
  };
  for (const root of forest.roots) {
    collect(root, 0, null);
  }

  entries.sort((a, b) => a.x0 - b.x0 || a.depth - b.depth || b.x1 - a.x1 || a.span.id - b.span.id);

  const rowEnds: number[] = [];
  const rows: FlameLayoutNode[][] = [];
  const nodesById = new Map<string, FlameLayoutNode>();
  const nodeIdBySpanId = new Map<number, string>();
  const nodeIdsBySymbolKey = new Map<string, string[]>();

  for (const entry of entries) {
    let rowIdx = entry.depth;
    while (rowIdx < rowEnds.length && rowEnds[rowIdx]! > entry.x0 + 1e-6) {
      rowIdx += 1;
    }
    while (rowEnds.length <= rowIdx) rowEnds.push(-Infinity);
    while (rows.length <= rowIdx) rows.push([]);
    rowEnds[rowIdx] = Math.max(entry.x1, entry.x0);

    const s = entry.span;
    const id = layoutIdFor(s.id);
    const symbolKey = flameSymbolKey(s.kind, s.lib, s.name);
    const selfMs = nsToMs(s.selfNs);
    const totalMs = nsToMs(s.durNs);
    const pctOfRoot = totalDurationMs > 0 ? Math.min(100, (totalMs / totalDurationMs) * 100) : 0;

    const layoutNode: FlameLayoutNode = {
      id,
      parentId: entry.parentLayoutId,
      depth: rowIdx,
      x0: entry.x0,
      x1: entry.x1,
      kind: s.kind,
      name: s.name,
      lib: s.lib,
      displayLib: s.displayLib,
      thirdParty: s.thirdParty,
      selfNs: s.selfNs,
      totalNs: s.durNs,
      selfMs,
      totalMs,
      pctOfRoot,
      spanCount: 1,
      spanIds: [s.id],
      primarySpanId: s.id,
      symbolKey,
      synthetic: false,
      unresolvedLabel: s.unresolvedLabel,
      unparentedMainApi: s.unparentedMainApi,
      unparentedMainApiNote: s.unparentedMainApiNote,
      hasHttpError: s.hasHttpError,
      carriedOver: s.raw.carriedOver,
      approximate: s.raw.attribution === 'during_visit',
      startOffsetMs: s.raw.startOffsetMs,
    };

    rows[rowIdx]!.push(layoutNode);
    nodesById.set(id, layoutNode);
    nodeIdBySpanId.set(s.id, id);
    const symList = nodeIdsBySymbolKey.get(symbolKey);
    if (symList) symList.push(id);
    else nodeIdsBySymbolKey.set(symbolKey, [id]);
  }

  return {
    mode: 'time-order',
    thread,
    minX,
    maxX,
    totalDurationMs,
    rows,
    nodesById,
    nodeIdBySpanId,
    nodeIdsBySymbolKey,
    totalNodeCount: entries.length,
  };
}

// ---------------------------------------------------------------------------
// O(log N) binary-search hit-testing & breadcrumb navigation
// ---------------------------------------------------------------------------

/**
 * Finds the bar covering `worldX` inside a single sorted, non-overlapping flame row in O(log K).
 * Accepts an optional `tolerance` (world units) so sub-pixel bars remain clickable at the pointer.
 */
export function findFlameNodeAt(
  row: readonly FlameLayoutNode[],
  worldX: number,
  tolerance = 0,
): FlameLayoutNode | null {
  if (row.length === 0) return null;
  let lo = 0;
  let hi = row.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const node = row[mid]!;
    if (worldX < node.x0) {
      hi = mid - 1;
    } else if (
      worldX > node.x1 ||
      (worldX === node.x1 && mid + 1 < row.length && row[mid + 1]!.x0 === worldX)
    ) {
      lo = mid + 1;
    } else {
      return node;
    }
  }
  if (tolerance > 0) {
    const left = hi >= 0 ? row[hi]! : null;
    const right = lo < row.length ? row[lo]! : null;
    const leftDist = left !== null ? worldX - left.x1 : Infinity;
    const rightDist = right !== null ? right.x0 - worldX : Infinity;
    if (leftDist <= rightDist && leftDist <= tolerance) return left;
    if (rightDist <= tolerance) return right;
  }
  return null;
}

/** Returns the ancestor chain from root down to `nodeId` for zoom breadcrumbs. */
export function getFlameBreadcrumbChain(layout: FlameLayout, nodeId: string | null): FlameLayoutNode[] {
  if (nodeId === null) return [];
  const chain: FlameLayoutNode[] = [];
  const visited = new Set<string>();
  let cur = layout.nodesById.get(nodeId) ?? null;
  while (cur !== null && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.push(cur);
    cur = cur.parentId !== null ? (layout.nodesById.get(cur.parentId) ?? null) : null;
  }
  chain.reverse();
  return chain;
}
