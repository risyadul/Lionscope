import type { CpuSample, FrameSample, InflateSample, MemorySample, StallSample } from '@lionscope/protocol';
import type { RecordedBucketRecord } from '@lionscope/protocol/reports';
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

export interface SampleWindows {
  frames: FrameSample[];
  stalls: StallSample[];
  inflates: InflateSample[];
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

export function resetBucketAccumulator(bucket: BucketAccumulator): void {
  bucket.frames = { total: 0, late: 0, frozen: 0 };
  bucket.cpuSum = 0;
  bucket.cpuCount = 0;
  bucket.cpuMax = null;
  bucket.memoryPssKbMax = null;
  bucket.stallCount = 0;
  bucket.hasData = false;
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
  windows.frames.push(sample);
  if (windows.frames.length > MAX_RECENT_SAMPLES) {
    windows.frames.shift();
  }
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
  windows.stalls.push(sample);
  if (windows.stalls.length > MAX_RECENT_SAMPLES) {
    windows.stalls.shift();
  }
}

export function applyInflateSample(windows: SampleWindows, sample: InflateSample): void {
  windows.inflates.push(sample);
  if (windows.inflates.length > MAX_RECENT_SAMPLES) {
    windows.inflates.shift();
  }
}

export function pruneSampleWindows(windows: SampleWindows, openStart: number | undefined): void {
  if (openStart === undefined) {
    windows.frames.length = 0;
    windows.stalls.length = 0;
    windows.inflates.length = 0;
    return;
  }
  while (windows.frames.length > 0 && windows.frames[0]!.ts < openStart) {
    windows.frames.shift();
  }
  while (windows.stalls.length > 0 && windows.stalls[0]!.ts < openStart) {
    windows.stalls.shift();
  }
  while (windows.inflates.length > 0 && windows.inflates[0]!.ts < openStart) {
    windows.inflates.shift();
  }
}

export function collectVisitSpansAndClearOpen(
  openVisitSpans: Map<number, StoredSpan[]>,
  visitId: number,
  forVisitFallback: readonly StoredSpan[],
): StoredSpan[] {
  const tracked = openVisitSpans.get(visitId);
  openVisitSpans.delete(visitId);
  const spanBySeq = new Map<number, StoredSpan>();
  if (tracked) {
    for (const s of tracked) spanBySeq.set(s.seqId, s);
  }
  for (const s of forVisitFallback) spanBySeq.set(s.seqId, s);
  return [...spanBySeq.values()];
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
