import type {
  AppStartupRun,
  CpuSample,
  FrameBreakdownSample,
  FrameSample,
  InflateSample,
  MemorySample,
  ScreenRef,
  StallSample,
} from '@lionscope/protocol';
import { parseMonoNs } from '@lionscope/protocol/insights';
import { MAX_RECORDER_OPEN_VISIT_BUCKETS, type RecordedBucketRecord } from '@lionscope/protocol/reports';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import {
  accumulateFrameSample,
  buildBucketRecord,
  clamp,
  clampOffsetMs,
  type BucketAccumulator,
} from './recordBuilders.ts';

export const MAX_OPEN_VISIT_SPANS = 10_000;
export const MAX_UNATTRIBUTED_SPANS = 256;
export const MAX_RECENT_SAMPLES = 2048;
export const DEFAULT_LATE_SPAN_GRACE_MS = 2_000;
export const DEFAULT_MAX_OPEN_VISIT_BUCKETS = MAX_RECORDER_OPEN_VISIT_BUCKETS;
export const MAX_PENDING_WORK_SPANS = 200_000;

export interface LateSpanDropStats {
  droppedCount: number;
  firstDropTs: number | null;
}

function emptyDrops(): LateSpanDropStats {
  return { droppedCount: 0, firstDropTs: null };
}

function recordDrop(drops: LateSpanDropStats, count: number, ts: number | null): void {
  if (count <= 0) return;
  drops.droppedCount += count;
  if (ts !== null && (drops.firstDropTs === null || ts < drops.firstDropTs)) {
    drops.firstDropTs = ts;
  }
}

function mergeDrops(target: LateSpanDropStats, extra: LateSpanDropStats): void {
  if (extra.droppedCount <= 0) return;
  recordDrop(target, extra.droppedCount, extra.firstDropTs);
}

function earliestSpanTs(spans: readonly StoredSpan[]): number | null {
  if (spans.length === 0) return null;
  let earliest = spans[0]!.ts;
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.ts < earliest) earliest = spans[i]!.ts;
  }
  return earliest;
}

export interface SampleRing<T> {
  items: T[];
  head: number;
}

export interface SampleWindows {
  frames: SampleRing<FrameSample>;
  breakdowns: SampleRing<FrameBreakdownSample>;
  stalls: SampleRing<StallSample>;
  inflates: SampleRing<InflateSample>;
}

export interface VisitSpanState {
  openVisitSpans: Map<number, StoredSpan[]>;
  closedVisitGrace: Map<number, number>;
  expiredClosedWatermark: number;
  unattributedSpans: (StoredSpan | null)[];
  unattributedHead: number;
}

export type PendingVisitWorkItem = {
  kind: 'visit';
  visit: ScreenVisitRecord;
  spans: StoredSpan[];
  frames: FrameSample[];
  breakdowns: FrameBreakdownSample[];
  stalls: StallSample[];
  inflates: InflateSample[];
  startups: readonly AppStartupRun[];
  initialMethodStats: StoredMethodStats | null;
  storageReadAtEvent: boolean;
};

export type PendingWorkItem =
  | PendingVisitWorkItem
  | {
      kind: 'methodStats';
      stats: StoredMethodStats;
      storageReadAtEvent: boolean;
    }
  | {
      kind: 'bucket';
      bucket: BucketAccumulator;
      screen: ScreenRef | null;
      storageReadAtEvent: boolean;
    }
  | StartupWorkItem
  | { kind: 'crash'; ts: number; screen: ScreenRef | null; storageReadAtEvent: boolean }
  | { kind: 'anr'; ts: number; screen: ScreenRef | null; storageReadAtEvent: boolean }
  | { kind: 'finalize'; status: 'complete' | 'interrupted' };

/** A startup row waiting for the processor; revisions of the same run replace `run` until it is written. */
export interface StartupWorkItem {
  kind: 'startup';
  run: AppStartupRun;
}

export function createSampleWindows(): SampleWindows {
  return {
    frames: { items: [], head: 0 },
    breakdowns: { items: [], head: 0 },
    stalls: { items: [], head: 0 },
    inflates: { items: [], head: 0 },
  };
}

export function createVisitSpanState(): VisitSpanState {
  return {
    openVisitSpans: new Map(),
    closedVisitGrace: new Map(),
    expiredClosedWatermark: 0,
    unattributedSpans: [],
    unattributedHead: 0,
  };
}

export function createBucketAccumulator(): BucketAccumulator {
  return {
    index: 0,
    frames: { total: 0, late: 0, frozen: 0 },
    cpuSum: 0,
    cpuCount: 0,
    cpuMax: null,
    memoryPssKbMax: null,
    stallCount: 0,
    hasData: false,
  };
}

export function cloneBucketAccumulator(bucket: BucketAccumulator): BucketAccumulator {
  return {
    index: bucket.index,
    frames: { ...bucket.frames },
    cpuSum: bucket.cpuSum,
    cpuCount: bucket.cpuCount,
    cpuMax: bucket.cpuMax,
    memoryPssKbMax: bucket.memoryPssKbMax,
    stallCount: bucket.stallCount,
    hasData: bucket.hasData,
  };
}

export function resetBucketAccumulator(bucket: BucketAccumulator): void {
  bucket.frames = { total: 0, late: 0, frozen: 0 };
  bucket.cpuSum = 0;
  bucket.cpuCount = 0;
  bucket.cpuMax = null;
  bucket.memoryPssKbMax = null;
  bucket.stallCount = 0;
  bucket.hasData = false;
}

function pushRing<T>(ring: SampleRing<T>, item: T, maxItems: number): void {
  ring.items.push(item);
  if (ring.items.length - ring.head > maxItems) {
    ring.head += 1;
    if (ring.head > 256 && ring.head * 2 >= ring.items.length) {
      ring.items = ring.items.slice(ring.head);
      ring.head = 0;
    }
  }
}

function pruneRing<T extends { ts: number }>(ring: SampleRing<T>, openStart: number | undefined): void {
  if (openStart === undefined) {
    ring.items.length = 0;
    ring.head = 0;
    return;
  }
  while (ring.head < ring.items.length && ring.items[ring.head]!.ts < openStart) {
    ring.head += 1;
  }
  if (ring.head > 256 && ring.head * 2 >= ring.items.length) {
    ring.items = ring.items.slice(ring.head);
    ring.head = 0;
  }
}

export function collectSamplesInRange<T extends { ts: number }>(
  ring: SampleRing<T>,
  startMs: number,
  endMs: number,
  inclusiveEnd: boolean,
): T[] {
  const out: T[] = [];
  for (let i = ring.head; i < ring.items.length; i += 1) {
    const item = ring.items[i]!;
    if (item.ts < startMs) continue;
    if (inclusiveEnd ? item.ts > endMs : item.ts >= endMs) continue;
    out.push(item);
  }
  return out;
}

export function applyCpuSampleToBucket(bucket: BucketAccumulator, sample: CpuSample): void {
  const pct = clamp(sample.percent, 0, 100);
  bucket.cpuSum += pct;
  bucket.cpuCount += 1;
  bucket.cpuMax = bucket.cpuMax === null ? pct : Math.max(bucket.cpuMax, pct);
  bucket.hasData = true;
}

export function applyMemorySampleToBucket(bucket: BucketAccumulator, sample: MemorySample): void {
  const pss = clamp(sample.totalPssKb, 0, 1e12);
  bucket.memoryPssKbMax = bucket.memoryPssKbMax === null ? pss : Math.max(bucket.memoryPssKbMax, pss);
  bucket.hasData = true;
}

export function applyFrameSample(
  bucket: BucketAccumulator,
  windows: SampleWindows,
  sample: FrameSample,
): void {
  accumulateFrameSample(sample, bucket.frames);
  bucket.hasData = true;
  pushRing(windows.frames, sample, MAX_RECENT_SAMPLES);
}

export function applyStallSample(
  bucket: BucketAccumulator,
  windows: SampleWindows,
  sample: StallSample,
): void {
  if (!sample.debugger) {
    bucket.stallCount += 1;
    bucket.hasData = true;
  }
  pushRing(windows.stalls, sample, MAX_RECENT_SAMPLES);
}

export function applyBreakdownSample(windows: SampleWindows, sample: FrameBreakdownSample): void {
  pushRing(windows.breakdowns, sample, MAX_RECENT_SAMPLES);
}

export function applyInflateSample(windows: SampleWindows, sample: InflateSample): void {
  pushRing(windows.inflates, sample, MAX_RECENT_SAMPLES);
}

export function pruneSampleWindows(windows: SampleWindows, openStart: number | undefined): void {
  pruneRing(windows.frames, openStart);
  pruneRing(windows.breakdowns, openStart);
  pruneRing(windows.stalls, openStart);
  pruneRing(windows.inflates, openStart);
}

export function clearSampleWindows(windows: SampleWindows): void {
  pruneSampleWindows(windows, undefined);
}

function expireVisitGraceEntry(state: VisitSpanState, visitId: number, drops: LateSpanDropStats): void {
  const leftover = state.openVisitSpans.get(visitId);
  if (leftover && leftover.length > 0) {
    recordDrop(drops, leftover.length, earliestSpanTs(leftover));
  }
  state.closedVisitGrace.delete(visitId);
  state.openVisitSpans.delete(visitId);
  if (visitId > state.expiredClosedWatermark) {
    state.expiredClosedWatermark = visitId;
  }
}

export function sweepClosedVisitGrace(
  state: VisitSpanState,
  currentNowMs: number,
  maxOpenBuckets: number,
  currentOpenVisitId?: number,
): LateSpanDropStats {
  const drops = emptyDrops();
  if (state.closedVisitGrace.size > 0) {
    for (const [id, expiresAt] of state.closedVisitGrace) {
      if (currentNowMs >= expiresAt) {
        expireVisitGraceEntry(state, id, drops);
      }
    }
  }

  while (
    (state.closedVisitGrace.size > maxOpenBuckets || state.openVisitSpans.size > maxOpenBuckets) &&
    state.closedVisitGrace.size > 0
  ) {
    const oldestClosedId = state.closedVisitGrace.keys().next().value;
    if (oldestClosedId === undefined) break;
    expireVisitGraceEntry(state, oldestClosedId, drops);
  }

  while (state.openVisitSpans.size > maxOpenBuckets) {
    let evicted = false;
    for (const key of state.openVisitSpans.keys()) {
      if (key === currentOpenVisitId) continue;
      const leftover = state.openVisitSpans.get(key);
      if (leftover && leftover.length > 0) {
        recordDrop(drops, leftover.length, earliestSpanTs(leftover));
      }
      state.openVisitSpans.delete(key);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
  return drops;
}

export function ingestSpansBatch(
  state: VisitSpanState,
  spans: readonly StoredSpan[],
  currentNowMs: number,
  maxOpenBuckets: number,
  currentOpenVisitId?: number,
  settledVisitIds?: ReadonlySet<number>,
): LateSpanDropStats {
  const drops = emptyDrops();
  if (state.closedVisitGrace.size > 0 || state.openVisitSpans.size >= maxOpenBuckets) {
    mergeDrops(drops, sweepClosedVisitGrace(state, currentNowMs, maxOpenBuckets, currentOpenVisitId));
  }

  for (const span of spans) {
    if (span.visitId !== null) {
      if (settledVisitIds?.has(span.visitId)) {
        state.closedVisitGrace.delete(span.visitId);
        const stale = state.openVisitSpans.get(span.visitId);
        if (stale && stale.length > 0) {
          recordDrop(drops, stale.length, earliestSpanTs(stale));
        }
        state.openVisitSpans.delete(span.visitId);
        recordDrop(drops, 1, span.ts);
        continue;
      }
      if (span.visitId <= state.expiredClosedWatermark) {
        recordDrop(drops, 1, span.ts);
        continue;
      }
      const graceExpiresAt = state.closedVisitGrace.get(span.visitId);
      if (graceExpiresAt !== undefined && currentNowMs >= graceExpiresAt) {
        expireVisitGraceEntry(state, span.visitId, drops);
        recordDrop(drops, 1, span.ts);
        continue;
      }

      let list = state.openVisitSpans.get(span.visitId);
      if (!list) {
        if (state.openVisitSpans.size >= maxOpenBuckets) {
          mergeDrops(
            drops,
            sweepClosedVisitGrace(state, currentNowMs, Math.max(0, maxOpenBuckets - 1), currentOpenVisitId),
          );
        }
        if (maxOpenBuckets <= 0 || state.openVisitSpans.size >= maxOpenBuckets) {
          recordDrop(drops, 1, span.ts);
          continue;
        }
        list = [];
        state.openVisitSpans.set(span.visitId, list);
      }
      if (list.length < MAX_OPEN_VISIT_SPANS) {
        list.push(span);
      } else {
        recordDrop(drops, 1, span.ts);
      }
    } else {
      state.unattributedSpans.push(span);
      if (state.unattributedSpans.length - state.unattributedHead > MAX_UNATTRIBUTED_SPANS) {
        state.unattributedHead += 1;
        if (state.unattributedHead > 128 && state.unattributedHead * 2 >= state.unattributedSpans.length) {
          state.unattributedSpans = state.unattributedSpans.slice(state.unattributedHead);
          state.unattributedHead = 0;
        }
      }
    }
  }
  return drops;
}

export function detachOpenVisitSpans(
  state: VisitSpanState,
  visitId: number,
  currentNowMs: number,
  lateSpanGraceMs: number,
  maxOpenBuckets: number,
): { spans: StoredSpan[]; drops: LateSpanDropStats } {
  const tracked = state.openVisitSpans.get(visitId) ?? [];
  state.openVisitSpans.delete(visitId);
  let drops = emptyDrops();
  if (lateSpanGraceMs > 0 && maxOpenBuckets > 0) {
    state.closedVisitGrace.set(visitId, currentNowMs + lateSpanGraceMs);
    drops = sweepClosedVisitGrace(state, currentNowMs, maxOpenBuckets);
  } else if (visitId > state.expiredClosedWatermark) {
    state.expiredClosedWatermark = visitId;
  }
  return { spans: tracked, drops };
}

export function pullMatchingUnattributedSpans(state: VisitSpanState, visit: ScreenVisitRecord): StoredSpan[] {
  if (state.unattributedHead >= state.unattributedSpans.length) return [];

  const matched: StoredSpan[] = [];
  const startMono = parseMonoNs(visit.startMonoNs);
  const endMono = parseMonoNs(visit.endMonoNs);

  for (let i = state.unattributedHead; i < state.unattributedSpans.length; i += 1) {
    const span = state.unattributedSpans[i];
    if (!span) continue;

    let belongs = false;
    if (span.sdkVisitId !== undefined && visit.sdkVisitId !== null) {
      belongs =
        span.sdkVisitId === visit.sdkVisitId && (visit.linkId === null || span.linkId === visit.linkId);
    } else if (startMono !== null && (visit.linkId === null || span.linkId === visit.linkId)) {
      const spanStart = parseMonoNs(span.startNs);
      if (spanStart !== null && spanStart >= startMono) {
        if (endMono !== null) {
          belongs = spanStart < endMono;
        } else if (visit.end !== null) {
          belongs = span.ts < visit.end;
        }
      }
    }

    if (belongs) {
      matched.push(span);
      state.unattributedSpans[i] = null;
    }
  }

  while (
    state.unattributedHead < state.unattributedSpans.length &&
    state.unattributedSpans[state.unattributedHead] === null
  ) {
    state.unattributedHead += 1;
  }
  if (state.unattributedHead > 128 && state.unattributedHead * 2 >= state.unattributedSpans.length) {
    state.unattributedSpans = state.unattributedSpans
      .slice(state.unattributedHead)
      .filter((item): item is StoredSpan => item !== null);
    state.unattributedHead = 0;
  }
  return matched;
}

export function mergeSpansBySeqId(
  primary: readonly StoredSpan[],
  extra: readonly StoredSpan[],
): StoredSpan[] {
  if (extra.length === 0) return primary.length === 0 ? [] : [...primary];
  if (primary.length === 0) return [...extra];
  const bySeq = new Map<number, StoredSpan>();
  for (const s of primary) bySeq.set(s.seqId, s);
  for (const s of extra) bySeq.set(s.seqId, s);
  return [...bySeq.values()];
}

export function flushBucketToRecords(
  bucket: BucketAccumulator,
  bucketIntervalMs: number,
  bucketsWritten: number,
  maxBuckets: number,
  screen: string | null,
  emitMaxBuckets: (atMs: number) => void,
  appendBucket: (record: RecordedBucketRecord, atMs: number) => boolean,
): number {
  if (bucketsWritten >= maxBuckets) {
    emitMaxBuckets(clampOffsetMs(bucket.index * bucketIntervalMs));
    return bucketsWritten;
  }
  const { atMs, record } = buildBucketRecord(bucket, bucketIntervalMs, screen);
  if (appendBucket(record, atMs)) {
    return bucketsWritten + 1;
  }
  return bucketsWritten;
}
