/**
 * Pure tree, grouping, filtering, and row-building model for the Show details multi-thread waterfall.
 */
import type { RecordedVisitRecord } from '@lionscope/protocol/reports';
import type { PreparedDetailSpan, SpanThread } from './visitDetailModel.ts';

export type SpanPath = 'waiting' | 'alongside' | 'after_ready' | 'unknown';
export type WaterfallOrder = 'start' | 'longest';

export interface TimeSpan {
  readonly startMs: number;
  readonly endMs: number;
}

export interface SpanNode {
  readonly span: PreparedDetailSpan;
  readonly endMs: number;
  readonly path: SpanPath;
  readonly isWaitingEvidenceMeasured: boolean;
  readonly children: readonly SpanNode[];
}

export interface WaterfallTree {
  readonly roots: readonly SpanNode[];
  readonly nodeById: ReadonlyMap<number, SpanNode>;
  readonly parentById: ReadonlyMap<number, number | null>;
  readonly readyMs: number | null;
  readonly startMs: number;
  readonly endMs: number;
  /** The step with the longest waiting time of its own. */
  readonly longestWaitId: number | null;
}

export interface WaterfallFilter {
  readonly query: string;
  readonly thread: SpanThread | 'all';
  readonly isWaitingOnly: boolean;
}

interface RowBase {
  readonly key: string;
  readonly parentKey: string | null;
  readonly level: number;
  readonly position: number;
  readonly siblingCount: number;
  readonly isExpanded: boolean;
  readonly path: SpanPath;
  readonly durationMs: number;
  readonly startMs: number;
  readonly endMs: number;
  /**
   * Full-height parts of the bar. On the waiting path that is the time no row underneath shows already.
   * Other work keeps one unbroken bar, because stripes cut into slivers would look solid.
   */
  readonly blocks: readonly TimeSpan[];
  readonly hasLongestWait: boolean;
}

export interface StepRow extends RowBase {
  readonly type: 'step';
  readonly node: SpanNode;
  readonly childCount: number;
  /** Shown only to give a matching step its place in the tree. */
  readonly isContext: boolean;
}

export interface GroupRow extends RowBase {
  readonly type: 'group';
  readonly nodes: readonly SpanNode[];
}

export type WaterfallRow = StepRow | GroupRow;

/** Steps under 1% of the time to ready are short. Three or more of them under one parent share a row. */
const SHORT_STEP_SHARE = 0.01;
const MIN_GROUP_SIZE = 3;
/** A branch starts open when something inside it took at least 5% of the time to ready. */
const SLOW_STEP_SHARE = 0.05;

function pathOf(span: PreparedDetailSpan, children: readonly SpanNode[], readyMs: number | null): SpanPath {
  if (span.waitingMs > 0 || children.some((child) => child.path === 'waiting')) {
    return 'waiting';
  }
  if (readyMs === null || !Number.isFinite(readyMs)) {
    return span.attribution === 'during_visit' ? 'alongside' : 'unknown';
  }
  if (span.startOffsetMs >= readyMs && (readyMs > 0 || span.startOffsetMs > 0)) {
    return 'after_ready';
  }
  return 'alongside';
}

function compareSpansChrono(a: PreparedDetailSpan, b: PreparedDetailSpan): number {
  return a.startOffsetMs - b.startOffsetMs || b.durationMs - a.durationMs || a.id - b.id;
}

/** Builds a cycle-safe call tree across all threads with waiting-path, timing bounds, and longest-wait info. */
export function buildWaterfallTree(
  spans: readonly PreparedDetailSpan[],
  visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence'>,
): WaterfallTree {
  const readyMs =
    visit.timeToReadyMs !== null && Number.isFinite(visit.timeToReadyMs) && visit.timeToReadyMs >= 0
      ? visit.timeToReadyMs
      : null;

  const byId = new Map<number, PreparedDetailSpan>();
  for (const span of spans) {
    if (!byId.has(span.id)) byId.set(span.id, span);
  }

  // Resolve parent pointers latest-first so any malformed cycle drops the back-edge and keeps the earlier root.
  const reverseChrono = [...byId.values()].sort((a, b) => compareSpansChrono(b, a));
  const resolvedParent = new Map<number, number | null>();
  for (const span of reverseChrono) {
    const pid = span.parent;
    if (pid === null || pid === span.id || !byId.has(pid)) {
      resolvedParent.set(span.id, null);
      continue;
    }
    let cursor: number | null | undefined = pid;
    let cycle = false;
    for (let steps = 0; cursor !== null && cursor !== undefined && steps <= byId.size; steps += 1) {
      if (cursor === span.id) {
        cycle = true;
        break;
      }
      cursor = resolvedParent.get(cursor);
    }
    resolvedParent.set(span.id, cycle ? null : pid);
  }

  const childrenByParent = new Map<number | null, PreparedDetailSpan[]>();
  for (const span of [...byId.values()].sort(compareSpansChrono)) {
    const parent = resolvedParent.get(span.id) ?? null;
    const siblings = childrenByParent.get(parent);
    if (siblings) siblings.push(span);
    else childrenByParent.set(parent, [span]);
  }

  const nodeById = new Map<number, SpanNode>();
  const parentById = new Map<number, number | null>();
  const isMeasuredReady = visit.timeToReadyConfidence !== 'approximate';

  const build = (span: PreparedDetailSpan, parent: number | null): SpanNode => {
    const children = (childrenByParent.get(span.id) ?? []).map((child) => build(child, span.id));
    const path = pathOf(span, children, readyMs);
    const node: SpanNode = {
      span,
      endMs: span.startOffsetMs + span.durationMs,
      path,
      isWaitingEvidenceMeasured:
        path === 'waiting' &&
        span.confidence === 'measured' &&
        span.attribution === 'causal' &&
        isMeasuredReady,
      children,
    };
    nodeById.set(span.id, node);
    parentById.set(span.id, parent);
    return node;
  };

  const roots = (childrenByParent.get(null) ?? []).map((span) => build(span, null));

  let startMs = 0;
  let endMs = readyMs ?? 0;
  let longestWait: PreparedDetailSpan | null = null;
  for (const span of byId.values()) {
    if (span.startOffsetMs < startMs) startMs = span.startOffsetMs;
    const spanEnd = span.startOffsetMs + span.durationMs;
    if (spanEnd > endMs) endMs = spanEnd;
    if (
      span.waitingMs > 0 &&
      (longestWait === null ||
        span.waitingMs > longestWait.waitingMs ||
        (span.waitingMs === longestWait.waitingMs && compareSpansChrono(span, longestWait) < 0))
    ) {
      longestWait = span;
    }
  }
  if (endMs <= startMs) endMs = startMs + 1;

  return {
    roots,
    nodeById,
    parentById,
    readyMs,
    startMs,
    endMs,
    longestWaitId: longestWait?.id ?? null,
  };
}

export const stepKey = (id: number): string => `step:${id}`;
const groupKey = (parentKey: string | null, path: SpanPath): string => `group:${parentKey ?? 'top'}:${path}`;

function treeReferenceDurationMs(tree: WaterfallTree): number {
  return tree.readyMs !== null && tree.readyMs > 0 ? tree.readyMs : Math.max(1, tree.endMs - tree.startMs);
}

/** Opens only the branches that lead to something slow (>= 5% of ready/visit duration). */
export function slowBranchKeys(tree: WaterfallTree): Set<string> {
  const slowMs = treeReferenceDurationMs(tree) * SLOW_STEP_SHARE;
  const keys = new Set<string>();
  for (const node of tree.nodeById.values()) {
    if (node.children.some((child) => child.span.durationMs >= slowMs)) {
      keys.add(stepKey(node.span.id));
    }
  }
  return keys;
}

export function allBranchKeys(tree: WaterfallTree): Set<string> {
  const keys = new Set<string>();
  for (const node of tree.nodeById.values()) {
    if (node.children.length > 0) keys.add(stepKey(node.span.id));
  }
  return keys;
}

/** Every branch and group that has to be open for these steps to show. */
export function keysAround(tree: WaterfallTree, ids: readonly number[]): Set<string> {
  const keys = new Set<string>();
  for (const id of ids) {
    const node = tree.nodeById.get(id);
    if (!node) continue;
    let current: number | null = id;
    let childPath: SpanPath = node.path;
    while (current !== null) {
      const parent: number | null = tree.parentById.get(current) ?? null;
      keys.add(groupKey(parent === null ? null : stepKey(parent), childPath));
      if (parent !== null) {
        keys.add(stepKey(parent));
        childPath = tree.nodeById.get(parent)!.path;
      }
      current = parent;
    }
  }
  return keys;
}

/** Ids that match the filter, or null when nothing is filtered. */
export function matchSteps(tree: WaterfallTree, filter: WaterfallFilter): Set<number> | null {
  const needle = filter.query.trim().toLowerCase();
  if (!needle && filter.thread === 'all' && !filter.isWaitingOnly) return null;
  const matches = new Set<number>();
  for (const { span, path } of tree.nodeById.values()) {
    const isMatch =
      (!needle || `${span.name}\n${span.library}`.toLowerCase().includes(needle)) &&
      (filter.thread === 'all' || span.thread === filter.thread) &&
      (!filter.isWaitingOnly || path === 'waiting');
    if (isMatch) matches.add(span.id);
  }
  return matches;
}

function withAncestors(tree: WaterfallTree, ids: ReadonlySet<number>): Set<number> {
  const result = new Set(ids);
  for (const id of ids) {
    let parent = tree.parentById.get(id) ?? null;
    while (parent !== null && !result.has(parent)) {
      result.add(parent);
      parent = tree.parentById.get(parent) ?? null;
    }
  }
  return result;
}

const spanOf = (node: SpanNode): TimeSpan => ({ startMs: node.span.startOffsetMs, endMs: node.endMs });

function mergeSpans(spans: readonly TimeSpan[]): TimeSpan[] {
  const merged: TimeSpan[] = [];
  for (const next of [...spans].sort((a, b) => a.startMs - b.startMs)) {
    const last = merged.at(-1);
    if (last && next.startMs <= last.endMs) {
      merged[merged.length - 1] = { startMs: last.startMs, endMs: Math.max(last.endMs, next.endMs) };
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/** What is left of a step once the steps shown underneath it are taken out. */
export function subtractSpans(whole: TimeSpan, covered: readonly TimeSpan[]): TimeSpan[] {
  const left: TimeSpan[] = [];
  let cursorMs = whole.startMs;
  for (const { startMs, endMs } of mergeSpans(covered)) {
    if (startMs > cursorMs) left.push({ startMs: cursorMs, endMs: Math.min(startMs, whole.endMs) });
    cursorMs = Math.max(cursorMs, endMs);
  }
  if (cursorMs < whole.endMs) left.push({ startMs: cursorMs, endMs: whole.endMs });
  return left;
}

function groupBlocks(nodes: readonly SpanNode[], path: SpanPath): TimeSpan[] {
  const spans = nodes.map(spanOf);
  if (path === 'waiting') return mergeSpans(spans);
  let minStart = spans[0]!.startMs;
  let maxEnd = spans[0]!.endMs;
  for (const s of spans) {
    if (s.startMs < minStart) minStart = s.startMs;
    if (s.endMs > maxEnd) maxEnd = s.endMs;
  }
  return [{ startMs: minStart, endMs: maxEnd }];
}

export interface RowOptions {
  readonly expandedKeys: ReadonlySet<string>;
  readonly matches: ReadonlySet<number> | null;
  readonly isSearching: boolean;
  readonly order: WaterfallOrder;
}

type Entry = { readonly node: SpanNode } | { readonly group: readonly SpanNode[]; readonly path: SpanPath };

const entryDuration = (entry: Entry): number =>
  'node' in entry ? entry.node.span.durationMs : entry.group.reduce((sum, n) => sum + n.span.durationMs, 0);
const entryStart = (entry: Entry): number =>
  ('node' in entry ? entry.node : entry.group[0]!).span.startOffsetMs;

function groupShortSteps(nodes: readonly SpanNode[], shortMs: number): Entry[] {
  const shortByPath = new Map<SpanPath, SpanNode[]>();
  for (const node of nodes) {
    if (node.span.durationMs >= shortMs) continue;
    const bucket = shortByPath.get(node.path);
    if (bucket) bucket.push(node);
    else shortByPath.set(node.path, [node]);
  }
  const groups = [...shortByPath].filter(([, members]) => members.length >= MIN_GROUP_SIZE);
  const grouped = new Set<SpanNode>();
  for (const [, members] of groups) {
    for (const member of members) grouped.add(member);
  }
  const entries: Entry[] = [];
  for (const node of nodes) {
    if (!grouped.has(node)) entries.push({ node });
  }
  for (const [path, group] of groups) {
    entries.push({ group, path });
  }
  return entries;
}

/** The visible rows, top to bottom. A search opens every branch with a match and groups nothing. */
export function buildWaterfallRows(tree: WaterfallTree, options: RowOptions): WaterfallRow[] {
  const { expandedKeys, matches, isSearching, order } = options;
  const shown = matches && withAncestors(tree, matches);
  const shortMs = treeReferenceDurationMs(tree) * SHORT_STEP_SHARE;
  const rows: WaterfallRow[] = [];
  const visible = (nodes: readonly SpanNode[]) => (shown ? nodes.filter((n) => shown.has(n.span.id)) : nodes);

  const longestWaitChain = new Set<number>();
  let cursorId = tree.longestWaitId;
  while (cursorId !== null) {
    longestWaitChain.add(cursorId);
    cursorId = tree.parentById.get(cursorId) ?? null;
  }
  const containsLongestWait = (node: SpanNode): boolean => longestWaitChain.has(node.span.id);

  const sortEntries = (entries: readonly Entry[]): Entry[] =>
    [...entries].sort((a, b) =>
      order === 'longest'
        ? entryDuration(b) - entryDuration(a) || entryStart(a) - entryStart(b)
        : entryStart(a) - entryStart(b),
    );

  const addStep = (
    node: SpanNode,
    parentKey: string | null,
    level: number,
    position: number,
    siblingCount: number,
  ): void => {
    const key = stepKey(node.span.id);
    const children = visible(node.children);
    const isExpanded = children.length > 0 && (isSearching || expandedKeys.has(key));
    const covered =
      isExpanded && node.path === 'waiting' ? children.filter((c) => c.path === 'waiting').map(spanOf) : [];
    rows.push({
      type: 'step',
      key,
      parentKey,
      level,
      position,
      siblingCount,
      isExpanded,
      path: node.path,
      durationMs: node.span.durationMs,
      startMs: node.span.startOffsetMs,
      endMs: node.endMs,
      blocks: subtractSpans(spanOf(node), covered),
      hasLongestWait: isExpanded ? node.span.id === tree.longestWaitId : containsLongestWait(node),
      node,
      childCount: children.length,
      isContext: matches !== null && !matches.has(node.span.id),
    });
    if (isExpanded) addSiblings(children, key, level + 1);
  };

  const addSiblings = (nodes: readonly SpanNode[], parentKey: string | null, level: number): void => {
    const entries = sortEntries(
      isSearching ? nodes.map((node) => ({ node })) : groupShortSteps(nodes, shortMs),
    );
    entries.forEach((entry, index) => {
      if ('node' in entry) {
        addStep(entry.node, parentKey, level, index + 1, entries.length);
        return;
      }
      const key = groupKey(parentKey, entry.path);
      const isExpanded = expandedKeys.has(key);
      let groupEnd = entry.group[0]!.endMs;
      for (const member of entry.group) {
        if (member.endMs > groupEnd) groupEnd = member.endMs;
      }
      rows.push({
        type: 'group',
        key,
        parentKey,
        level,
        position: index + 1,
        siblingCount: entries.length,
        isExpanded,
        path: entry.path,
        durationMs: entryDuration(entry),
        startMs: entryStart(entry),
        endMs: groupEnd,
        blocks: isExpanded ? [] : groupBlocks(entry.group, entry.path),
        hasLongestWait: !isExpanded && entry.group.some(containsLongestWait),
        nodes: entry.group,
      });
      if (isExpanded) {
        const members = sortEntries(entry.group.map((node) => ({ node })));
        members.forEach((member, i) => {
          if ('node' in member) addStep(member.node, key, level + 1, i + 1, members.length);
        });
      }
    });
  };

  addSiblings(visible(tree.roots), null, 1);
  return rows;
}

const threadRank = (thread: SpanThread): number => (thread === 'main' ? -1 : thread);

/** Lists all threads recorded in the visit (`main` first, then ascending thread id) with step counts. */
export function listThreads(
  spans: readonly Pick<PreparedDetailSpan, 'thread'>[],
): { thread: SpanThread; count: number }[] {
  const counts = new Map<SpanThread, number>();
  for (const { thread } of spans) counts.set(thread, (counts.get(thread) ?? 0) + 1);
  return [...counts]
    .map(([thread, count]) => ({ thread, count }))
    .sort((a, b) => threadRank(a.thread) - threadRank(b.thread));
}

export function describePath(path: SpanPath): string {
  switch (path) {
    case 'waiting':
      return 'The screen was waiting for it';
    case 'alongside':
      return 'Ran alongside, added no waiting';
    case 'after_ready':
      return 'Ran after the screen was ready';
    case 'unknown':
      return 'Unknown, no ready time to compare';
  }
}

export function describeEvidence(node: SpanNode): string {
  if (node.path !== 'waiting')
    return node.span.confidence === 'measured' ? 'Time measured' : 'Time estimated';
  return node.isWaitingEvidenceMeasured ? 'Measured' : 'Suspected, not proven';
}
