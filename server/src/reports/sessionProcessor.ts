import { performance } from 'node:perf_hooks';
import type { AppStartupRun, ScreenRef } from '@lionscope/protocol';
import {
  MAX_SESSION_TRUNCATION_MARKERS,
  createDetailSlotAlias,
  createTruncationMarker,
  sameDetailPayload,
  type CreateTruncationMarkerOptions,
  type DetailVisitSlot,
  type RecordedAnrRecord,
  type RecordedCrashRecord,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionRecord,
  type TruncationReason,
} from '@lionscope/protocol/reports';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import {
  buildDetailRecord,
  selectDetailSlotsForRecordedVisit,
  updateDetailWithMethodStats,
} from './detailBuilder.ts';
import {
  MAX_SESSION_DURATION_MS,
  buildStartupRecord,
  buildVisitRecord,
  clampOffsetMs,
  redactScreenRef,
} from './recordBuilders.ts';
import {
  MAX_PENDING_WORK_SPANS,
  clearSampleWindows,
  cloneBucketAccumulator,
  flushBucketToRecords,
  mergeSpansBySeqId,
  pullMatchingUnattributedSpans,
  resetBucketAccumulator,
  type PendingWorkItem,
} from './recorderBuffers.ts';
import { markVisitSettled, type ActiveRecording } from './recorderTypes.ts';
import { currentStartupLines, startupLineReplacements } from './startupSelection.ts';
import type { SessionWriter } from './sessionWriter.ts';

const TRUNCATION_MARKER_RESERVE_BYTES = 512;
const PROCESS_SLICE_BUDGET_MS = 4;

export interface ProcessorLimits {
  readonly bucketIntervalMs: number;
  readonly maxVisits: number;
  readonly maxBuckets: number;
  readonly maxScreens: number;
  readonly maxSessionBytes: number;
  readonly maxDetailBytes: number;
  readonly maxLineBytes: number;
  readonly maxStartups: number;
  readonly maxCrashes: number;
  readonly maxAnrs: number;
  readonly maxQueueEntries: number;
  readonly now: () => number;
  readonly isStorageReadAllowed: () => boolean;
}

/**
 * Processes deferred recorder work off the store hot path in bounded `setImmediate` slices,
 * building breakdown/detail payloads and handing serialized JSONL lines to `SessionWriter`.
 */
export class SessionProcessor {
  constructor(
    private readonly limits: ProcessorLimits,
    private readonly writer: SessionWriter,
  ) {}

  /** Queues work for the next processing slice; false when the queue is full and the item was dropped. */
  enqueueWork(recording: ActiveRecording, item: PendingWorkItem): boolean {
    const totalPendingSpans = recording.pendingWorkSpans + recording.delayedVisitSpans;
    if (
      item.kind !== 'finalize' &&
      (recording.pendingWork.length - recording.pendingWorkHead >= this.limits.maxQueueEntries ||
        (item.kind === 'visit' &&
          totalPendingSpans > 0 &&
          totalPendingSpans + item.spans.length > MAX_PENDING_WORK_SPANS))
    ) {
      if (item.kind === 'visit') {
        markVisitSettled(recording, item.visit.id, this.limits.maxVisits);
      }
      this.writer.noteQueueOverflow(recording, this.offsetForWorkItem(recording, item));
      return false;
    }
    if (item.kind === 'visit') {
      recording.pendingVisitById.set(item.visit.id, item);
      recording.pendingWorkSpans += item.spans.length;
    }
    recording.pendingWork.push(item);
    this.schedulePendingWork(recording);
    return true;
  }

  private offsetForWorkItem(recording: ActiveRecording, item: PendingWorkItem): number {
    switch (item.kind) {
      case 'visit':
        return this.relativeMs(recording, item.visit.end ?? item.visit.start);
      case 'methodStats':
        return this.relativeMs(recording, item.stats.ts);
      case 'bucket':
        return clampOffsetMs(item.bucket.index * this.limits.bucketIntervalMs);
      case 'startup':
        return Math.max(0, clampOffsetMs(item.run.ts - recording.header.startedAt));
      case 'crash':
      case 'anr':
        return this.relativeMs(recording, item.ts);
      case 'finalize':
        return recording.maxOffsetMs;
    }
  }

  schedulePendingWork(recording: ActiveRecording): void {
    if (
      recording.pendingWorkTimer !== null ||
      recording.pendingWorkDraining ||
      recording.pendingWorkHead >= recording.pendingWork.length ||
      recording.failed ||
      recording.abortedStoreFull
    ) {
      return;
    }
    const timer = setImmediate(() => {
      recording.pendingWorkTimer = null;
      this.drainPendingWorkSlice(recording);
    });
    timer.unref?.();
    recording.pendingWorkTimer = timer;
  }

  awaitPendingWorkDrain(recording: ActiveRecording): Promise<void> {
    if (
      recording.pendingWorkHead >= recording.pendingWork.length ||
      recording.failed ||
      recording.abortedStoreFull
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      recording.pendingWorkWaiters.push(resolve);
      this.schedulePendingWork(recording);
    });
  }

  clearPendingWork(recording: ActiveRecording): void {
    if (recording.delayedVisitTimer !== null) {
      clearTimeout(recording.delayedVisitTimer);
      recording.delayedVisitTimer = null;
    }
    recording.delayedVisits.clear();
    recording.delayedVisitSpans = 0;
    if (recording.pendingWorkTimer !== null) {
      clearImmediate(recording.pendingWorkTimer);
      recording.pendingWorkTimer = null;
    }
    for (const entry of recording.pendingStartups.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    recording.pendingStartups.clear();
    recording.queuedStartups.clear();
    recording.pendingWork.length = 0;
    recording.pendingWorkHead = 0;
    recording.pendingVisitById.clear();
    recording.pendingWorkSpans = 0;
    clearSampleWindows(recording.samples);
    this.resolveWaiters(recording);
  }

  private resolveWaiters(recording: ActiveRecording): void {
    for (const resolve of recording.pendingWorkWaiters.splice(0)) {
      resolve();
    }
  }

  private drainPendingWorkSlice(recording: ActiveRecording): void {
    if (recording.pendingWorkDraining) return;
    recording.pendingWorkDraining = true;
    let shouldScheduleMore = false;
    try {
      const start = performance.now();
      while (recording.pendingWorkHead < recording.pendingWork.length) {
        if (recording.failed || recording.abortedStoreFull) {
          this.clearPendingWork(recording);
          return;
        }
        const item = recording.pendingWork[recording.pendingWorkHead]!;
        recording.pendingWorkHead += 1;
        if (item.kind === 'visit') {
          if (recording.pendingVisitById.get(item.visit.id) === item) {
            recording.pendingVisitById.delete(item.visit.id);
          }
          recording.pendingWorkSpans = Math.max(0, recording.pendingWorkSpans - item.spans.length);
        }
        this.processItem(recording, item);
        if (
          recording.pendingWorkHead < recording.pendingWork.length &&
          item.kind !== 'finalize' &&
          performance.now() - start >= PROCESS_SLICE_BUDGET_MS
        ) {
          shouldScheduleMore = true;
          break;
        }
      }

      if (recording.pendingWorkHead >= recording.pendingWork.length) {
        recording.pendingWork.length = 0;
        recording.pendingWorkHead = 0;
        this.resolveWaiters(recording);
      } else {
        if (
          recording.pendingWorkHead > 256 &&
          recording.pendingWorkHead * 2 >= recording.pendingWork.length
        ) {
          recording.pendingWork = recording.pendingWork.slice(recording.pendingWorkHead);
          recording.pendingWorkHead = 0;
        }
        shouldScheduleMore = true;
      }
    } finally {
      recording.pendingWorkDraining = false;
      if (shouldScheduleMore && !recording.failed && !recording.abortedStoreFull) {
        this.schedulePendingWork(recording);
      }
    }
  }

  private processItem(recording: ActiveRecording, item: PendingWorkItem): void {
    switch (item.kind) {
      case 'visit':
        this.processVisitClosed(recording, item);
        return;
      case 'methodStats':
        this.processMethodStats(recording, item.stats, item.storageReadAtEvent);
        return;
      case 'bucket':
        this.processBucketFlush(recording, item.bucket, item.screen, item.storageReadAtEvent);
        return;
      case 'startup':
        recording.queuedStartups.delete(item.run.id);
        this.processStartupRecord(recording, item.run);
        return;
      case 'crash':
        this.processCrashRecord(recording, item.ts, item.screen, item.storageReadAtEvent);
        return;
      case 'anr':
        this.processAnrRecord(recording, item.ts, item.screen, item.storageReadAtEvent);
        return;
      case 'finalize':
        this.finalizeRecording(recording, item.status);
    }
  }

  private effectiveStorageRead(recording: ActiveRecording): boolean {
    return recording.header.privacy.storageRead && this.limits.isStorageReadAllowed();
  }

  private relativeMs(recording: ActiveRecording, ts: number): number {
    return clampOffsetMs(ts - recording.header.startedAt);
  }

  private noteOffset(recording: ActiveRecording, offsetMs: number): void {
    if (Number.isFinite(offsetMs) && offsetMs > recording.maxOffsetMs) {
      recording.maxOffsetMs = Math.min(offsetMs, MAX_SESSION_DURATION_MS);
    }
  }

  private processVisitClosed(
    recording: ActiveRecording,
    item: Extract<PendingWorkItem, { kind: 'visit' }>,
  ): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const { visit } = item;
    if (visit.end === null || recording.recordedVisitIds.has(visit.id)) return;

    const storageReadAllowed = item.storageReadAtEvent && this.effectiveStorageRead(recording);
    const { screenKey, label } = redactScreenRef(visit.screen, storageReadAllowed);

    if (recording.visitsWritten >= this.limits.maxVisits) {
      recording.spanState.openVisitSpans.delete(visit.id);
      recording.spanState.closedVisitGrace.delete(visit.id);
      markVisitSettled(recording, visit.id, this.limits.maxVisits);
      this.emitTruncationOnce(recording, 'max_visits', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    if (
      !recording.distinctScreens.has(screenKey) &&
      recording.distinctScreens.size >= this.limits.maxScreens
    ) {
      recording.spanState.openVisitSpans.delete(visit.id);
      recording.spanState.closedVisitGrace.delete(visit.id);
      markVisitSettled(recording, visit.id, this.limits.maxVisits);
      this.emitTruncationOnce(recording, 'max_screens', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    const lateGraceSpans = recording.spanState.openVisitSpans.get(visit.id) ?? [];
    recording.spanState.openVisitSpans.delete(visit.id);
    recording.spanState.closedVisitGrace.delete(visit.id);
    const unattributed = pullMatchingUnattributedSpans(recording.spanState, visit);
    let visitSpans = mergeSpansBySeqId(item.spans, lateGraceSpans);
    if (unattributed.length > 0) {
      visitSpans = mergeSpansBySeqId(visitSpans, unattributed);
    }
    if (!recording.source.spans.subscribeBatch) {
      visitSpans = mergeSpansBySeqId(visitSpans, recording.source.spans.forVisit(visit.id));
    }

    const built = buildVisitRecord({
      visit,
      startedAt: recording.header.startedAt,
      screenKey,
      label,
      packageName: recording.header.app.packageName,
      visitSpans,
      frames: item.frames,
      breakdowns: item.breakdowns,
      stalls: item.stalls,
      inflates: item.inflates,
      startups: item.startups,
    });

    markVisitSettled(recording, visit.id, this.limits.maxVisits);
    if (!this.appendRecord(recording, built.record, built.exitMs)) return;

    recording.visitsWritten += 1;
    recording.distinctScreens.add(screenKey);
    recording.recordedVisitIds.add(visit.id);

    const methodStats =
      item.initialMethodStats ?? recording.source.methodStats?.getByVisitId(visit.id) ?? null;

    this.maybeWriteDetails(
      recording,
      visit,
      screenKey,
      built.readyMs,
      built.exitMs,
      visitSpans,
      methodStats,
      storageReadAllowed,
    );
  }

  private maybeWriteDetails(
    recording: ActiveRecording,
    visit: ScreenVisitRecord,
    screenKey: string,
    readyMs: number | null,
    atMs: number,
    visitSpans: readonly StoredSpan[],
    methodStats: StoredMethodStats | null,
    storageReadAllowed: boolean,
  ): void {
    const durationMs = Math.max(0, (visit.end ?? visit.start) - visit.start);
    let tracker = recording.detailTrackers.get(screenKey);
    if (!tracker) {
      tracker = { hasTimedVisit: false, scores: [], slowest: null, median: null };
      recording.detailTrackers.set(screenKey, tracker);
    }

    const slotsToWrite = selectDetailSlotsForRecordedVisit(tracker, visit.id, readyMs, durationMs);
    if (slotsToWrite.length === 0) return;

    // The payload is written once; another slot this visit fills gets a small alias that readers resolve to it.
    const built = buildDetailRecord(
      visit,
      screenKey,
      slotsToWrite[0]!,
      visitSpans,
      methodStats,
      storageReadAllowed,
      recording.header.app.packageName,
    );
    if (this.appendRecord(recording, built.detail, atMs)) {
      recording.latestDetailByVisitId.set(visit.id, {
        screenKey,
        visit,
        readyCutoffMs: readyMs,
        builtWithStorageRead: storageReadAllowed,
        detail: built.detail,
      });
      if (built.spansDropped > 0) {
        this.emitTruncationOnce(recording, 'max_detail_spans', atMs, {
          dropped: built.spansDropped,
          screenKey,
          visitId: visit.id,
        });
      }
      if (built.methodStatsDropped > 0) {
        this.emitTruncationOnce(recording, 'max_detail_method_stats', atMs, {
          dropped: built.methodStatsDropped,
          screenKey,
          visitId: visit.id,
        });
      }
      for (const slot of slotsToWrite.slice(1)) {
        this.appendRecord(recording, createDetailSlotAlias(built.detail, slot), atMs);
      }
    }

    const activeSlowest = tracker.slowest?.visitId;
    const activeMedian = tracker.median?.visitId;
    for (const [keptVisitId, info] of recording.latestDetailByVisitId) {
      if (info.screenKey !== screenKey) continue;
      if (keptVisitId !== activeSlowest && keptVisitId !== activeMedian) {
        recording.latestDetailByVisitId.delete(keptVisitId);
      }
    }
  }

  private processMethodStats(
    recording: ActiveRecording,
    stats: StoredMethodStats,
    storageReadAtEvent: boolean,
  ): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (stats.visitId === null || !recording.recordedVisitIds.has(stats.visitId)) return;

    const info = recording.latestDetailByVisitId.get(stats.visitId);
    if (!info) return;

    const screenTracker = recording.detailTrackers.get(info.screenKey);
    if (!screenTracker) return;

    // One payload line per change: an alias in the visit's other slot resolves to the latest payload.
    let slot: DetailVisitSlot;
    if (screenTracker.slowest?.visitId === stats.visitId) slot = 'slowest';
    else if (screenTracker.median?.visitId === stats.visitId) slot = 'median';
    else return;

    const storageReadAllowed = storageReadAtEvent && this.effectiveStorageRead(recording);
    const atMs = this.relativeMs(recording, stats.ts);
    const updated = updateDetailWithMethodStats(
      info.detail,
      stats,
      storageReadAllowed,
      recording.header.app.packageName,
      info.builtWithStorageRead,
    );
    const record: RecordedDetailRecord = { ...updated.detail, slot };
    if (sameDetailPayload(info.detail, record)) {
      info.builtWithStorageRead = info.builtWithStorageRead && storageReadAllowed;
      return;
    }
    if (this.appendRecord(recording, record, atMs)) {
      info.detail = record;
      info.builtWithStorageRead = info.builtWithStorageRead && storageReadAllowed;
      if (updated.methodStatsDropped > 0) {
        this.emitTruncationOnce(recording, 'max_detail_method_stats', atMs, {
          dropped: updated.methodStatsDropped,
          screenKey: info.screenKey,
          visitId: stats.visitId,
        });
      }
    }
  }

  private processStartupRecord(recording: ActiveRecording, run: AppStartupRun): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (recording.recordedStartupIds.has(run.id)) return;

    const record = buildStartupRecord(run, recording.header.startedAt);
    if (recording.startupsWritten >= this.limits.maxStartups) {
      // No more startup rows fit: say so once, and let the recorder ignore new runs instead of keeping their ids.
      recording.startupBudgetFull = true;
      this.emitTruncationOnce(recording, 'max_startups', Math.max(0, record.atMs));
      return;
    }

    if (this.appendRecord(recording, record, Math.max(0, record.atMs))) {
      recording.startupsWritten += 1;
      recording.recordedStartupIds.add(run.id);
      recording.writtenStartupLines.set(run.id, `${JSON.stringify(record)}\n`);
    }
  }

  private processCrashRecord(
    recording: ActiveRecording,
    ts: number,
    screenRef: ScreenRef | null,
    storageReadAtEvent: boolean,
  ): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.crashesWritten >= this.limits.maxCrashes) {
      this.emitTruncationOnce(recording, 'max_crashes', atMs);
      return;
    }
    const screen = screenRef
      ? redactScreenRef(screenRef, storageReadAtEvent && this.effectiveStorageRead(recording)).screenKey
      : null;
    const record: RecordedCrashRecord = { type: 'crash', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.crashesWritten += 1;
    }
  }

  private processAnrRecord(
    recording: ActiveRecording,
    ts: number,
    screenRef: ScreenRef | null,
    storageReadAtEvent: boolean,
  ): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.anrsWritten >= this.limits.maxAnrs) {
      this.emitTruncationOnce(recording, 'max_anrs', atMs);
      return;
    }
    const screen = screenRef
      ? redactScreenRef(screenRef, storageReadAtEvent && this.effectiveStorageRead(recording)).screenKey
      : null;
    const record: RecordedAnrRecord = { type: 'anr', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.anrsWritten += 1;
    }
  }

  private processBucketFlush(
    recording: ActiveRecording,
    bucket: ReturnType<typeof cloneBucketAccumulator>,
    screenRef: ScreenRef | null,
    storageReadAtEvent: boolean,
  ): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const screen = screenRef
      ? redactScreenRef(screenRef, storageReadAtEvent && this.effectiveStorageRead(recording)).screenKey
      : null;
    recording.bucketsWritten = flushBucketToRecords(
      bucket,
      this.limits.bucketIntervalMs,
      recording.bucketsWritten,
      this.limits.maxBuckets,
      screen,
      (atMs) => this.emitTruncationOnce(recording, 'max_buckets', atMs),
      (record, atMs) => this.appendRecord(recording, record, atMs),
    );
  }

  private appendRecord(recording: ActiveRecording, record: RecordedSessionRecord, offsetMs: number): boolean {
    if (recording.finished || recording.failed || recording.abortedStoreFull || recording.bytesCapped) {
      return false;
    }

    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');

    if (bytes - 1 > this.limits.maxLineBytes) {
      this.writer.noteOversizeLine(recording, offsetMs);
      return false;
    }

    if (record.type === 'detail') {
      if (recording.detailBudgetCapped || recording.detailBytesWritten + bytes > this.limits.maxDetailBytes) {
        recording.detailBudgetCapped = true;
        this.emitTruncationOnce(recording, 'max_detail_bytes', clampOffsetMs(offsetMs), {
          limit: this.limits.maxDetailBytes,
          limitKind: 'bytes',
          screenKey: record.screenKey,
          visitId: record.visitId,
        });
        return false;
      }
    }

    if (recording.bytesWritten + bytes + TRUNCATION_MARKER_RESERVE_BYTES > this.limits.maxSessionBytes) {
      recording.bytesCapped = true;
      this.emitTruncationOnce(recording, 'max_session_bytes', clampOffsetMs(offsetMs), {
        limit: this.limits.maxSessionBytes,
        limitKind: 'bytes',
      });
      return false;
    }

    const clampedOffset = clampOffsetMs(offsetMs);
    if (!this.writer.enqueueTask(recording, { kind: 'line', line, bytes, offsetMs: clampedOffset })) {
      return false;
    }
    recording.bytesWritten += bytes;
    if (record.type === 'detail') recording.detailBytesWritten += bytes;
    this.noteOffset(recording, offsetMs);
    return true;
  }

  private emitTruncationOnce(
    recording: ActiveRecording,
    reason: TruncationReason,
    atMs: number,
    options: CreateTruncationMarkerOptions = {},
  ): void {
    if (recording.emittedTruncationReasons.has(reason)) return;
    if (recording.truncationsWritten >= MAX_SESSION_TRUNCATION_MARKERS) return;
    recording.emittedTruncationReasons.add(reason);

    const safeAtMs = clampOffsetMs(atMs);
    const marker = createTruncationMarker(reason, safeAtMs, options);
    const line = `${JSON.stringify(marker)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (recording.bytesWritten + bytes > this.limits.maxSessionBytes) return;

    if (this.writer.enqueueTask(recording, { kind: 'line', line, bytes, offsetMs: safeAtMs })) {
      recording.bytesWritten += bytes;
      recording.truncationsWritten += 1;
      this.noteOffset(recording, safeAtMs);
    }
  }

  private finalizeRecording(recording: ActiveRecording, status: 'complete' | 'interrupted'): void {
    if (recording.finished) return;

    if (recording.bucket.hasData) {
      this.processBucketFlush(
        recording,
        cloneBucketAccumulator(recording.bucket),
        recording.source.currentScreen(),
        this.effectiveStorageRead(recording),
      );
      resetBucketAccumulator(recording.bucket);
    }

    const endedAt =
      status === 'complete'
        ? Math.ceil(
            Math.max(
              recording.header.startedAt + Math.ceil(recording.maxOffsetMs),
              this.limits.now(),
              recording.header.startedAt,
            ),
          )
        : null;

    const finalHeader: RecordedSessionHeader = {
      ...recording.header,
      status,
      endedAt,
    };
    // Rows written after the last observation (queued before it) are refreshed once more from the observed runs.
    const { lines } = currentStartupLines(
      recording.writtenStartupLines.keys(),
      [...recording.observedStartupRuns.values()],
      recording.header.startedAt,
    );
    for (const [id, line] of lines) recording.latestStartupLines.set(id, line);
    recording.lineReplacements = startupLineReplacements(
      recording.writtenStartupLines,
      recording.latestStartupLines,
    );
    this.writer.finalizeTarget(recording, finalHeader);
  }
}
