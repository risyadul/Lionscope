import { APP_LIBRARY_LABEL, isThirdPartyLibrary, nsToMs, parseMonoNs } from '@lionscope/protocol/insights';
import {
  DB_LABEL_HIDDEN,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_LIBRARIES,
  MAX_DETAIL_METHOD_STATS_ROWS,
  MAX_DETAIL_SPANS_PER_VISIT,
  MAX_SESSION_LABEL_CHARS,
  detailRecordFitsBudget,
  redactSpanName,
  sanitizeSingleLine,
  type DetailVisitSlot,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedMethodStatRow,
  type RecordedMethodStats,
} from '@lionscope/protocol/reports';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import type { ScreenDetailTracker } from './recorderTypes.ts';
import {
  MAX_SESSION_DURATION_MS,
  clamp,
  computePerLinkSelfNs,
  redactLibraryLabel,
  resolveSpanAttribution,
  resolveSpanConfidence,
  round2,
  spanStartOffsetMs,
} from './recordBuilders.ts';

const MAX_JAVA_INT = 2_147_483_647;
const LABEL_OVERFLOW_PLACEHOLDER = '[truncated]';
const LIBRARY_OVERFLOW_PLACEHOLDER = 'other';

export function selectDetailSlotsForVisit(
  tracker: ScreenDetailTracker,
  visitId: number,
  scoreMs: number,
): DetailVisitSlot[] {
  let lo = 0;
  let hi = tracker.scores.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tracker.scores[mid]! < scoreMs) lo = mid + 1;
    else hi = mid;
  }
  tracker.scores.splice(lo, 0, scoreMs);

  const n = tracker.scores.length;
  const runningMedian =
    n % 2 === 1 ? tracker.scores[(n - 1) / 2]! : (tracker.scores[n / 2 - 1]! + tracker.scores[n / 2]!) / 2;

  const slotsToWrite: DetailVisitSlot[] = [];
  if (tracker.slowest === null || scoreMs > tracker.slowest.scoreMs) {
    tracker.slowest = { visitId, scoreMs };
    slotsToWrite.push('slowest');
  }

  const prevMedian = tracker.median;
  const dist = Math.abs(scoreMs - runningMedian);
  const prevDist = prevMedian ? Math.abs(prevMedian.scoreMs - runningMedian) : Infinity;
  const replaceInitialAlias =
    prevMedian !== null &&
    prevMedian.visitId === tracker.slowest?.visitId &&
    visitId !== tracker.slowest.visitId;
  const meaningfulImprovement = dist < prevDist && prevDist - dist >= Math.max(5, runningMedian * 0.02);

  if (prevMedian === null || replaceInitialAlias || meaningfulImprovement) {
    tracker.median = { visitId, scoreMs };
    slotsToWrite.push('median');
  }
  return slotsToWrite;
}

function buildMethodStatsPayload(
  methodStats: StoredMethodStats | null,
  storageReadAllowed: boolean,
  packageName: string,
  internLabel: (raw: string) => number,
  internLibrary: (raw: string) => number,
): { methodStats: RecordedMethodStats | null; methodStatsDropped: number } {
  if (methodStats === null) {
    return { methodStats: null, methodStatsDropped: 0 };
  }

  let methodStatsDropped = 0;
  const sortedRows = [...methodStats.rows].sort((a, b) => {
    const diff = BigInt(b.totalNs) - BigInt(a.totalNs);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
  if (sortedRows.length > MAX_DETAIL_METHOD_STATS_ROWS) {
    methodStatsDropped = sortedRows.length - MAX_DETAIL_METHOD_STATS_ROWS;
  }

  const keptRows = sortedRows.slice(0, MAX_DETAIL_METHOD_STATS_ROWS);
  const outRows: RecordedMethodStatRow[] = [];
  for (const row of keptRows) {
    if (!Number.isSafeInteger(row.count) || row.count < 1) continue;
    const rawLib = isThirdPartyLibrary(row.lib, packageName) ? row.lib : APP_LIBRARY_LABEL;
    const libIdx = internLibrary(redactLibraryLabel(rawLib, storageReadAllowed));
    let methodIdx: number | undefined;
    if (row.method !== undefined) {
      const redactedMethod = redactSpanName('method', row.method, {
        storageReadAllowed,
        maxChars: MAX_SESSION_LABEL_CHARS,
      }).name;
      methodIdx = internLabel(sanitizeSingleLine(redactedMethod, MAX_SESSION_LABEL_CHARS, ''));
    }
    const totalMs = round2(clamp(Number(row.totalNs) / 1_000_000, 0, 1e12));
    const maxMs = Math.min(totalMs, round2(clamp(Number(row.maxNs) / 1_000_000, 0, MAX_SESSION_DURATION_MS)));
    outRows.push({
      libIdx,
      ...(methodIdx !== undefined ? { methodIdx } : {}),
      count: row.count,
      totalMs,
      maxMs,
    });
  }

  return {
    methodStatsDropped,
    methodStats: {
      truncated: methodStats.truncated || methodStatsDropped > 0,
      ...(methodStats.calls !== undefined && Number.isSafeInteger(methodStats.calls) && methodStats.calls >= 0
        ? { calls: methodStats.calls }
        : {}),
      ...(methodStats.probeNsPerCall !== undefined &&
      Number.isFinite(methodStats.probeNsPerCall) &&
      methodStats.probeNsPerCall >= 0
        ? { probeNsPerCall: round2(clamp(methodStats.probeNsPerCall, 0, 1_000_000)) }
        : {}),
      ...(methodStats.untracked !== undefined &&
      Number.isSafeInteger(methodStats.untracked) &&
      methodStats.untracked >= 0
        ? { untracked: methodStats.untracked }
        : {}),
      rows: outRows,
    },
  };
}

function fitDetailToBudget(
  detail: RecordedDetailRecord,
  initialSpansDropped: number,
  initialMethodStatsDropped: number,
): { detail: RecordedDetailRecord; spansDropped: number; methodStatsDropped: number } {
  let spansDropped = initialSpansDropped;
  let methodStatsDropped = initialMethodStatsDropped;
  while (!detailRecordFitsBudget(detail)) {
    if (detail.spans.length > 0) {
      detail.spans.pop();
      detail.spansTruncated = true;
      spansDropped += 1;
    } else if (detail.methodStats && detail.methodStats.rows.length > 0) {
      detail.methodStats.rows.pop();
      detail.methodStats.truncated = true;
      methodStatsDropped += 1;
    } else {
      break;
    }
  }
  return { detail, spansDropped, methodStatsDropped };
}

export function buildDetailRecord(
  visit: ScreenVisitRecord,
  screenKey: string,
  slot: DetailVisitSlot,
  spans: readonly StoredSpan[],
  methodStats: StoredMethodStats | null,
  storageReadAllowed: boolean,
  packageName: string,
): { detail: RecordedDetailRecord; spansDropped: number; methodStatsDropped: number } {
  const enterMono = parseMonoNs(visit.startMonoNs);
  const selfNsBySpan = computePerLinkSelfNs(spans);

  let selectedSpans = [...spans];
  let spansDropped = 0;
  let spansTruncated = false;
  if (selectedSpans.length > MAX_DETAIL_SPANS_PER_VISIT) {
    spansDropped = selectedSpans.length - MAX_DETAIL_SPANS_PER_VISIT;
    spansTruncated = true;
    selectedSpans.sort((a, b) => b.durationMs - a.durationMs || a.seqId - b.seqId);
    selectedSpans = selectedSpans.slice(0, MAX_DETAIL_SPANS_PER_VISIT);
  }
  selectedSpans.sort(
    (a, b) =>
      spanStartOffsetMs(a, visit, enterMono) - spanStartOffsetMs(b, visit, enterMono) || a.seqId - b.seqId,
  );

  const idMap = new Map<string, number>();
  for (let i = 0; i < selectedSpans.length; i += 1) {
    const s = selectedSpans[i]!;
    idMap.set(`${s.linkId}:${s.id}`, i + 1);
  }

  const labels: string[] = [];
  const labelIndex = new Map<string, number>();
  const libraries: string[] = [];
  const libraryIndex = new Map<string, number>();

  const internTable = (table: string[], index: Map<string, number>, cap: number, placeholder: string) => {
    return (raw: string): number => {
      const existing = index.get(raw);
      if (existing !== undefined) return existing;
      if (table.length < cap - 1) {
        const idx = table.length;
        table.push(raw);
        index.set(raw, idx);
        return idx;
      }
      const overflow = index.get(placeholder);
      if (overflow !== undefined) return overflow;
      const idx = table.length;
      table.push(placeholder);
      index.set(placeholder, idx);
      return idx;
    };
  };

  const internLabel = internTable(labels, labelIndex, MAX_DETAIL_LABELS, LABEL_OVERFLOW_PLACEHOLDER);
  const internLibrary = internTable(
    libraries,
    libraryIndex,
    MAX_DETAIL_LIBRARIES,
    LIBRARY_OVERFLOW_PLACEHOLDER,
  );

  if (!storageReadAllowed && selectedSpans.some((s) => s.kind === 'db')) {
    internLabel(DB_LABEL_HIDDEN);
  }

  const compactSpans: RecordedCompactSpan[] = [];
  const parentOf = new Map<number, number | null>();

  for (let i = 0; i < selectedSpans.length; i += 1) {
    const span = selectedSpans[i]!;
    const mappedId = i + 1;
    let mappedParent: number | null =
      span.parent !== undefined ? (idMap.get(`${span.linkId}:${span.parent}`) ?? null) : null;
    if (mappedParent === mappedId) mappedParent = null;

    const redacted = redactSpanName(span.kind, span.name, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    });
    const safeLabel =
      span.kind === 'db' && !storageReadAllowed
        ? DB_LABEL_HIDDEN
        : sanitizeSingleLine(redacted.name, MAX_SESSION_LABEL_CHARS, '');
    const nameIdx = internLabel(safeLabel);

    const rawLib = isThirdPartyLibrary(span.lib, packageName) ? span.lib : APP_LIBRARY_LABEL;
    const libIdx = internLibrary(redactLibraryLabel(rawLib, storageReadAllowed));

    const durationMs = round2(clamp(span.durationMs, 0, MAX_SESSION_DURATION_MS));
    const rawSelfMs = round2(clamp(nsToMs(selfNsBySpan.get(span) ?? 0n), 0, MAX_SESSION_DURATION_MS));
    const selfMs = Math.min(rawSelfMs, durationMs);
    const startOffsetMs = round2(
      clamp(spanStartOffsetMs(span, visit, enterMono), -MAX_SESSION_DURATION_MS, MAX_SESSION_DURATION_MS),
    );
    const thread: 'main' | number =
      span.thread === 'main'
        ? 'main'
        : Number.isSafeInteger(span.thread) && span.thread >= 1 && span.thread <= MAX_JAVA_INT
          ? span.thread
          : 1;

    parentOf.set(mappedId, mappedParent);
    compactSpans.push({
      id: mappedId,
      parent: mappedParent,
      kind: span.kind,
      nameIdx,
      ...(span.kind === 'db' && redacted.labelHidden === true ? { labelHidden: true as const } : {}),
      libIdx,
      thread,
      startOffsetMs,
      durationMs,
      selfMs,
      attribution: resolveSpanAttribution(span),
      confidence: resolveSpanConfidence(span),
      ...(span.carriedOver ? { carriedOver: true as const } : {}),
      ...(span.async ? { async: true as const } : {}),
    });
  }

  // Break any parent cycles before emitting so `parseDetailRecord` always passes.
  const visitedState = new Map<number, 1 | 2>();
  for (const span of compactSpans) {
    let cursor: number | null = span.id;
    const trail: number[] = [];
    while (cursor !== null) {
      const state = visitedState.get(cursor);
      if (state === 2) break;
      if (state === 1) {
        const lastInCycle = compactSpans[trail[trail.length - 1]! - 1];
        if (lastInCycle) lastInCycle.parent = null;
        break;
      }
      visitedState.set(cursor, 1);
      trail.push(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    for (const id of trail) visitedState.set(id, 2);
  }

  const statsResult = buildMethodStatsPayload(
    methodStats,
    storageReadAllowed,
    packageName,
    internLabel,
    internLibrary,
  );

  const detail: RecordedDetailRecord = {
    type: 'detail',
    visitId: visit.id,
    screenKey,
    slot,
    labels,
    libraries,
    spans: compactSpans,
    spansTruncated,
    methodStats: statsResult.methodStats,
  };

  return fitDetailToBudget(detail, spansDropped, statsResult.methodStatsDropped);
}
