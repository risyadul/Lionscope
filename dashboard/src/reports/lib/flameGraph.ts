/**
 * Flame graph layouts for Reports Show details, ported from closed PR #144 (`flameGraph.ts`) and adapted to
 * the recorded `RecordedDetailRecord` shape (millisecond offsets, interned label and library tables).
 *
 * - Time Order: chronological icicle rows, packed so each row stays sorted and non-overlapping.
 * - Left-Heavy: identical call paths merged into one bar, widest first, with a flat per-function summary.
 * - Non-blocking main-thread async spans are left out of the main-thread call tree, as in #144.
 * - Parent cycles are broken deterministically; time a parent spent in children that were not recorded is shown
 *   as a synthetic "unrecorded children" bar so parent widths stay truthful.
 *
 * Pure TypeScript with no DOM access, so it runs under the Reports CSP and in unit tests.
 */
import type { RecordedCompactSpan, RecordedDetailRecord } from '@lionscope/protocol/reports';
import type { SpanKind } from '@lionscope/protocol/wire';

export const UNRECORDED_CHILDREN_LABEL = 'Unrecorded child work' as const;
const UNRECORDED_SYMBOL_KEY = `elided\0\0${UNRECORDED_CHILDREN_LABEL}`;
/** Gaps below this many milliseconds are rounding noise, not missing children. */
const ELIDED_EPSILON_MS = 0.01;

export type FlameThread = 'main' | number;
export type FlameNodeKind = SpanKind | 'elided';
/** Visual role of a bar: the longest measured waiting-path span, other waiting-path work, or parallel work. */
export type FlameTone = 'hot' | 'main' | 'other';

export interface FlameLayoutNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
  /** Left edge in milliseconds from visit enter (Time Order) or from the root (Left-Heavy). */
  readonly x0: number;
  readonly x1: number;
  readonly kind: FlameNodeKind;
  readonly name: string;
  readonly library: string;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly pctOfRoot: number;
  readonly spanCount: number;
  readonly spanIds: readonly number[];
  readonly symbolKey: string;
  readonly synthetic: boolean;
  readonly tone: FlameTone;
  readonly startOffsetMs: number | null;
}

export interface FlameLayout {
  readonly mode: 'left-heavy' | 'time-order';
  readonly thread: FlameThread;
  readonly minX: number;
  readonly maxX: number;
  readonly totalDurationMs: number;
  /** Rows by depth; each row is sorted by `x0` and its bars never overlap. */
  readonly rows: readonly (readonly FlameLayoutNode[])[];
  readonly nodesById: ReadonlyMap<string, FlameLayoutNode>;
  readonly nodeIdBySpanId: ReadonlyMap<number, string>;
  readonly totalNodeCount: number;
}

export interface FlameSymbolRow {
  readonly key: string;
  readonly kind: SpanKind;
  readonly name: string;
  readonly library: string;
  readonly spanCount: number;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly selfPct: number;
  readonly totalPct: number;
}

export interface LeftHeavyFlameGraph {
  readonly layout: FlameLayout;
  readonly symbols: readonly FlameSymbolRow[];
  readonly rootTotalMs: number;
  readonly unrecordedMs: number;
  /** Main-thread async spans that do not block the thread and are left out of the call tree. */
  readonly asyncSpanIds: readonly number[];
}

export interface FlameBuildOptions {
  readonly thread?: FlameThread;
  /** Visual role per span; defaults to `'main'`. */
  readonly toneOfSpan?: (span: RecordedCompactSpan) => FlameTone;
  /** Visit length, so a Time Order axis covers the whole visit even when spans end early. */
  readonly visitDurationMs?: number | null;
}

export const SPAN_KIND_LABELS: Readonly<Record<SpanKind, string>> = Object.freeze({
  lifecycle: 'Lifecycle',
  inflate: 'Layout inflation',
  compose: 'Compose',
  api: 'API request',
  db: 'Database',
  image: 'Image',
  task: 'Task',
  message: 'Message',
  method: 'Method',
  custom: 'Custom',
});

/** Names a thread the way the flame graph and span table show it. */
export function formatFlameThread(thread: FlameThread): string {
  return thread === 'main' ? 'main' : `thread ${thread}`;
}

/**
 * Returns whether a span is non-blocking async work on the main thread (#127/#131 rule kept from #144):
 * main-thread `api` spans genuinely block and are never excluded.
 */
export function isNonBlockingMainAsync(
  span: Pick<RecordedCompactSpan, 'kind' | 'thread' | 'async'>,
): boolean {
  return span.thread === 'main' && span.kind !== 'api' && (span.async === true || span.kind === 'image');
}

/** Lists the threads present in a detail record with `'main'` first, then ascending thread ids. */
export function listFlameThreads(spans: readonly Pick<RecordedCompactSpan, 'thread'>[]): FlameThread[] {
  const seen = new Set<FlameThread>();
  for (const span of spans) seen.add(span.thread);
  return [...seen].sort((a, b) => {
    if (a === 'main') return -1;
    if (b === 'main') return 1;
    return a - b;
  });
}

/** Builds the symbol key used to merge identical frames (`kind`, library and name). */
export function flameSymbolKey(kind: SpanKind, library: string, name: string): string {
  return `${kind}\0${library}\0${name}`;
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

interface PreparedSpan {
  readonly raw: RecordedCompactSpan;
  readonly id: number;
  readonly name: string;
  readonly library: string;
  readonly startMs: number;
  readonly durMs: number;
  readonly selfMs: number;
  readonly tone: FlameTone;
  readonly children: PreparedSpan[];
}

function compareChrono(a: PreparedSpan, b: PreparedSpan): number {
  if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (a.durMs !== b.durMs) return b.durMs - a.durMs;
  return a.id - b.id;
}

interface ThreadForest {
  readonly roots: PreparedSpan[];
  readonly all: PreparedSpan[];
  readonly asyncSpanIds: number[];
}

function buildThreadForest(detail: RecordedDetailRecord, options: FlameBuildOptions): ThreadForest {
  const thread = options.thread ?? 'main';
  const toneOf = options.toneOfSpan ?? (() => 'main' as const);
  const byId = new Map<number, PreparedSpan>();
  const asyncSpanIds: number[] = [];

  for (const raw of detail.spans) {
    if (raw.thread !== thread) continue;
    if (thread === 'main' && isNonBlockingMainAsync(raw)) {
      asyncSpanIds.push(raw.id);
      continue;
    }
    if (byId.has(raw.id)) continue;
    const durMs = Math.max(0, finite(raw.durationMs));
    byId.set(raw.id, {
      raw,
      id: raw.id,
      name: detail.labels[raw.nameIdx] ?? '',
      library: detail.libraries[raw.libIdx] ?? 'unknown',
      startMs: finite(raw.startOffsetMs),
      durMs,
      selfMs: Math.min(durMs, Math.max(0, finite(raw.selfMs))),
      tone: toneOf(raw),
      children: [],
    });
  }

  // Resolve parents latest-first so a cycle's back-edge is dropped and the earliest span becomes a root.
  const reverse = [...byId.values()].sort((a, b) => compareChrono(b, a));
  const parentOf = new Map<number, number>();
  for (const node of reverse) {
    const pid = node.raw.parent;
    if (pid === null || pid === node.id || !byId.has(pid)) continue;
    let cursor: number | undefined = pid;
    let cycle = false;
    for (let steps = 0; cursor !== undefined && steps <= byId.size; steps += 1) {
      if (cursor === node.id) {
        cycle = true;
        break;
      }
      cursor = parentOf.get(cursor);
    }
    if (!cycle) parentOf.set(node.id, pid);
  }

  const roots: PreparedSpan[] = [];
  for (const node of byId.values()) {
    const pid = parentOf.get(node.id);
    if (pid === undefined) roots.push(node);
    else byId.get(pid)!.children.push(node);
  }
  roots.sort(compareChrono);
  for (const node of byId.values()) node.children.sort(compareChrono);

  return { roots, all: [...byId.values()], asyncSpanIds };
}

function emptyLayout(mode: FlameLayout['mode'], thread: FlameThread, maxX: number): FlameLayout {
  return {
    mode,
    thread,
    minX: 0,
    maxX,
    totalDurationMs: maxX,
    rows: [],
    nodesById: new Map(),
    nodeIdBySpanId: new Map(),
    totalNodeCount: 0,
  };
}

/** Builds the chronological Time Order layout for one thread of a recorded detail visit. */
export function buildTimeOrderFlameLayout(
  detail: RecordedDetailRecord,
  options: FlameBuildOptions = {},
): FlameLayout {
  const thread = options.thread ?? 'main';
  const forest = buildThreadForest(detail, options);
  const visitMs = Math.max(0, finite(options.visitDurationMs ?? 0));
  if (forest.all.length === 0) return emptyLayout('time-order', thread, visitMs);

  let minX = 0;
  let maxX = visitMs;
  for (const span of forest.all) {
    minX = Math.min(minX, span.startMs);
    maxX = Math.max(maxX, span.startMs + span.durMs);
  }
  const totalDurationMs = Math.max(0.001, maxX - minX);

  const entries: { span: PreparedSpan; depth: number; parentId: string | null }[] = [];
  const collect = (span: PreparedSpan, depth: number, parentId: string | null) => {
    entries.push({ span, depth, parentId });
    for (const child of span.children) collect(child, depth + 1, `to-${span.id}`);
  };
  for (const root of forest.roots) collect(root, 0, null);
  entries.sort(
    (a, b) =>
      a.span.startMs - b.span.startMs ||
      a.depth - b.depth ||
      b.span.durMs - a.span.durMs ||
      a.span.id - b.span.id,
  );

  const rowEnds: number[] = [];
  const rows: FlameLayoutNode[][] = [];
  const nodesById = new Map<string, FlameLayoutNode>();
  const nodeIdBySpanId = new Map<number, string>();

  for (const { span, depth, parentId } of entries) {
    const x0 = span.startMs;
    const x1 = span.startMs + span.durMs;
    let rowIdx = depth;
    while (rowIdx < rowEnds.length && rowEnds[rowIdx]! > x0 + 1e-6) rowIdx += 1;
    while (rowEnds.length <= rowIdx) rowEnds.push(-Infinity);
    while (rows.length <= rowIdx) rows.push([]);
    rowEnds[rowIdx] = Math.max(x0, x1);

    const node: FlameLayoutNode = {
      id: `to-${span.id}`,
      parentId,
      depth: rowIdx,
      x0,
      x1,
      kind: span.raw.kind,
      name: span.name,
      library: span.library,
      selfMs: span.selfMs,
      totalMs: span.durMs,
      pctOfRoot: Math.min(100, (span.durMs / totalDurationMs) * 100),
      spanCount: 1,
      spanIds: [span.id],
      symbolKey: flameSymbolKey(span.raw.kind, span.library, span.name),
      synthetic: false,
      tone: span.tone,
      startOffsetMs: span.startMs,
    };
    rows[rowIdx]!.push(node);
    nodesById.set(node.id, node);
    nodeIdBySpanId.set(span.id, node.id);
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
    totalNodeCount: entries.length,
  };
}

interface TrieNode {
  readonly key: string;
  readonly kind: FlameNodeKind;
  readonly name: string;
  readonly library: string;
  readonly synthetic: boolean;
  selfMs: number;
  totalMs: number;
  spanCount: number;
  readonly spanIds: number[];
  readonly tones: Set<FlameTone>;
  readonly children: Map<string, TrieNode>;
}

function newTrieNode(key: string, kind: FlameNodeKind, name: string, library: string, synthetic: boolean) {
  const node: TrieNode = {
    key,
    kind,
    name,
    library,
    synthetic,
    selfMs: 0,
    totalMs: 0,
    spanCount: 0,
    spanIds: [],
    tones: new Set(),
    children: new Map(),
  };
  return node;
}

function compareLeftHeavy(a: TrieNode, b: TrieNode): number {
  if (a.totalMs !== b.totalMs) return b.totalMs - a.totalMs;
  if (a.synthetic !== b.synthetic) return a.synthetic ? 1 : -1;
  if (a.selfMs !== b.selfMs) return b.selfMs - a.selfMs;
  if (a.spanCount !== b.spanCount) return b.spanCount - a.spanCount;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function mergedTone(tones: ReadonlySet<FlameTone>): FlameTone {
  if (tones.has('hot')) return 'hot';
  if (tones.has('main')) return 'main';
  return 'other';
}

/** Builds the Left-Heavy layout (identical call paths merged) and a flat per-function summary. */
export function buildLeftHeavyFlameGraph(
  detail: RecordedDetailRecord,
  options: FlameBuildOptions = {},
): LeftHeavyFlameGraph {
  const thread = options.thread ?? 'main';
  const forest = buildThreadForest(detail, options);
  const rootChildren = new Map<string, TrieNode>();
  let unrecordedMs = 0;

  const insert = (span: PreparedSpan, target: Map<string, TrieNode>) => {
    const key = flameSymbolKey(span.raw.kind, span.library, span.name);
    let node = target.get(key);
    if (!node) {
      node = newTrieNode(key, span.raw.kind, span.name, span.library, false);
      target.set(key, node);
    }
    node.selfMs += span.selfMs;
    node.spanCount += 1;
    node.spanIds.push(span.id);
    node.tones.add(span.tone);

    const childrenMs = span.children.reduce((sum, child) => sum + child.durMs, 0);
    const missingMs = span.durMs - span.selfMs - childrenMs;
    if (missingMs > ELIDED_EPSILON_MS) {
      unrecordedMs += missingMs;
      let elided = node.children.get(UNRECORDED_SYMBOL_KEY);
      if (!elided) {
        elided = newTrieNode(UNRECORDED_SYMBOL_KEY, 'elided', UNRECORDED_CHILDREN_LABEL, '', true);
        node.children.set(UNRECORDED_SYMBOL_KEY, elided);
      }
      elided.selfMs += missingMs;
      elided.tones.add(span.tone);
    }
    for (const child of span.children) insert(child, node.children);
  };
  for (const root of forest.roots) insert(root, rootChildren);

  const computeTotals = (node: TrieNode): number => {
    let childTotal = 0;
    for (const child of node.children.values()) childTotal += computeTotals(child);
    node.totalMs = node.selfMs + childTotal;
    return node.totalMs;
  };
  let rootTotalMs = 0;
  const roots = [...rootChildren.values()];
  for (const root of roots) rootTotalMs += computeTotals(root);
  roots.sort(compareLeftHeavy);

  const rows: FlameLayoutNode[][] = [];
  const nodesById = new Map<string, FlameLayoutNode>();
  const nodeIdBySpanId = new Map<number, string>();
  let nextId = 0;

  const place = (node: TrieNode, parentId: string | null, depth: number, cursor: number) => {
    const id = `lh-${nextId++}`;
    const layoutNode: FlameLayoutNode = {
      id,
      parentId,
      depth,
      x0: cursor,
      x1: cursor + node.totalMs,
      kind: node.kind,
      name: node.name,
      library: node.library,
      selfMs: node.selfMs,
      totalMs: node.totalMs,
      pctOfRoot: rootTotalMs > 0 ? (node.totalMs / rootTotalMs) * 100 : 0,
      spanCount: node.spanCount,
      spanIds: node.spanIds,
      symbolKey: node.key,
      synthetic: node.synthetic,
      tone: mergedTone(node.tones),
      startOffsetMs: null,
    };
    while (rows.length <= depth) rows.push([]);
    rows[depth]!.push(layoutNode);
    nodesById.set(id, layoutNode);
    for (const spanId of node.spanIds) {
      if (!nodeIdBySpanId.has(spanId)) nodeIdBySpanId.set(spanId, id);
    }
    let childCursor = cursor;
    for (const child of [...node.children.values()].sort(compareLeftHeavy)) {
      place(child, id, depth + 1, childCursor);
      childCursor += child.totalMs;
    }
  };
  let rootCursor = 0;
  for (const root of roots) {
    place(root, null, 0, rootCursor);
    rootCursor += root.totalMs;
  }

  // Flat per-function summary; a symbol already on the active call stack does not add its total twice.
  const bySymbol = new Map<
    string,
    { kind: SpanKind; name: string; library: string; spanCount: number; selfMs: number; totalMs: number }
  >();
  const active = new Set<string>();
  let totalSelfMs = 0;
  const accumulate = (node: TrieNode) => {
    if (node.synthetic || node.kind === 'elided') return;
    let acc = bySymbol.get(node.key);
    if (!acc) {
      acc = { kind: node.kind, name: node.name, library: node.library, spanCount: 0, selfMs: 0, totalMs: 0 };
      bySymbol.set(node.key, acc);
    }
    acc.selfMs += node.selfMs;
    acc.spanCount += node.spanCount;
    totalSelfMs += node.selfMs;
    const nested = active.has(node.key);
    if (!nested) {
      acc.totalMs += node.totalMs;
      active.add(node.key);
    }
    for (const child of node.children.values()) accumulate(child);
    if (!nested) active.delete(node.key);
  };
  for (const root of roots) accumulate(root);

  const symbols: FlameSymbolRow[] = [...bySymbol.entries()]
    .map(([key, acc]) => ({
      key,
      ...acc,
      selfPct: totalSelfMs > 0 ? (acc.selfMs / totalSelfMs) * 100 : 0,
      totalPct: rootTotalMs > 0 ? (acc.totalMs / rootTotalMs) * 100 : 0,
    }))
    .sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs || (a.name < b.name ? -1 : 1));

  return {
    layout:
      nextId === 0
        ? emptyLayout('left-heavy', thread, 0)
        : {
            mode: 'left-heavy',
            thread,
            minX: 0,
            maxX: rootTotalMs,
            totalDurationMs: rootTotalMs,
            rows,
            nodesById,
            nodeIdBySpanId,
            totalNodeCount: nextId,
          },
    symbols,
    rootTotalMs,
    unrecordedMs,
    asyncSpanIds: forest.asyncSpanIds,
  };
}

/**
 * Finds the bar covering `worldX` in one sorted, non-overlapping row in O(log n). `tolerance` (world units)
 * keeps sub-pixel bars reachable by the pointer.
 */
export function findFlameNodeAt(
  row: readonly FlameLayoutNode[],
  worldX: number,
  tolerance = 0,
): FlameLayoutNode | null {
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
    const leftDist = left ? worldX - left.x1 : Infinity;
    const rightDist = right ? right.x0 - worldX : Infinity;
    if (leftDist <= rightDist && leftDist <= tolerance) return left;
    if (rightDist <= tolerance) return right;
  }
  return null;
}

/** Returns the chain of bars from the root down to `nodeId`, for zoom breadcrumbs. */
export function getFlameBreadcrumbChain(layout: FlameLayout, nodeId: string | null): FlameLayoutNode[] {
  const chain: FlameLayoutNode[] = [];
  const visited = new Set<string>();
  let current = nodeId !== null ? (layout.nodesById.get(nodeId) ?? null) : null;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    chain.push(current);
    current = current.parentId !== null ? (layout.nodesById.get(current.parentId) ?? null) : null;
  }
  return chain.reverse();
}

/**
 * Returns the ids of the frames the zoomed frame sits inside (its real call-tree ancestors, excluding the
 * zoom target). Row position is not used: Time Order may put an unrelated overlapping frame on a shallower row.
 */
export function getFlameZoomAncestorIds(layout: FlameLayout, zoomId: string | null): ReadonlySet<string> {
  return new Set(
    getFlameBreadcrumbChain(layout, zoomId)
      .slice(0, -1)
      .map((node) => node.id),
  );
}
