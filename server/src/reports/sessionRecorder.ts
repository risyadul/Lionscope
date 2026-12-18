import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PERMISSIONS,
  type AppStartupRun,
  type CpuSample,
  type FrameBreakdownSample,
  type FrameSample,
  type InflateSample,
  type MemorySample,
  type Permissions,
  type StallSample,
} from '@lionscope/protocol';
import {
  MAX_RECORDER_QUEUE_ENTRIES,
  MAX_SESSION_ANRS,
  MAX_SESSION_BUCKETS,
  MAX_SESSION_BYTES,
  MAX_SESSION_CRASHES,
  MAX_SESSION_DETAIL_BYTES,
  MAX_SESSION_JSONL_LINE_BYTES,
  MAX_SESSION_SCREENS,
  MAX_SESSION_STARTUPS,
  MAX_SESSION_VISITS,
  SESSION_BUCKET_MS,
  isValidRecordedSessionId,
} from '@lionscope/protocol/reports';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import { errorMessage } from '../log.ts';
import {
  buildInitialHeader,
  generateRecordedSessionId,
  patchHeaderMetadata,
  type SessionRecorderMetadataInput,
  type SessionRecorderMetadataPatch,
} from './headerMetadata.ts';
import { buildVisitBreakdown, clampOffsetMs } from './recordBuilders.ts';
import { currentStartupLines, isRecordableStartup, resolveAdbStartupRow } from './startupSelection.ts';
import {
  DEFAULT_LATE_SPAN_GRACE_MS,
  DEFAULT_MAX_OPEN_VISIT_BUCKETS,
  MAX_PENDING_WORK_SPANS,
  applyBreakdownSample,
  applyCpuSampleToBucket,
  applyFrameSample,
  applyInflateSample,
  applyMemorySampleToBucket,
  applyStallSample,
  cloneBucketAccumulator,
  collectSamplesInRange,
  detachOpenVisitSpans,
  ingestSpansBatch,
  mergeSpansBySeqId,
  pruneSampleWindows,
  resetBucketAccumulator,
  sweepClosedVisitGrace,
  type LateSpanDropStats,
  type PendingVisitWorkItem,
  type StartupWorkItem,
} from './recorderBuffers.ts';
import {
  DEFAULT_RECORDER_SETTINGS,
  RecorderSettings,
  defaultReportsSessionsDir,
  recorderSettings,
  type RecorderSettingsValue,
} from './recorderSettings.ts';
import {
  createActiveRecordingState,
  markVisitSettled,
  type ActiveRecording,
  type RecordedStreamName,
  type RecorderDiagnostics,
  type RecorderSessionSource,
  type RecorderStatus,
  type SessionRecorderOptions,
} from './recorderTypes.ts';
import { recoverInterruptedSessions, type RecoverInterruptedResult } from './sessionFiles.ts';
import { SessionProcessor } from './sessionProcessor.ts';
import {
  SessionWriter,
  formatRecorderErrorNotice,
  type RecorderNotice,
  type RecorderNoticeCode,
} from './sessionWriter.ts';

export {
  DEFAULT_RECORDER_SETTINGS,
  RecorderSettings,
  buildVisitBreakdown,
  defaultReportsSessionsDir,
  generateRecordedSessionId,
  recorderSettings,
  recoverInterruptedSessions,
  type RecoverInterruptedResult,
  type RecordedStreamName,
  type RecorderDiagnostics,
  type RecorderNotice,
  type RecorderNoticeCode,
  type RecorderSessionSource,
  type RecorderSettingsValue,
  type RecorderStatus,
  type SessionRecorderMetadataInput,
  type SessionRecorderMetadataPatch,
  type SessionRecorderOptions,
};

const DEFAULT_MAX_QUEUE_BYTES = MAX_SESSION_BYTES;
const DEFAULT_STARTUP_SETTLE_MS = 1500;
/** Bound on observed startup runs kept for partner decisions and late updates (written rows are always kept). */
const MAX_OBSERVED_STARTUP_RUNS = 4 * MAX_SESSION_STARTUPS;

/**
 * Automatically records every Lionscope profiling session to append-only `RecordedSessionV1` JSONL
 * files (`<id>.jsonl`) and atomic metadata sidecars (`<id>.meta.json`) under
 * `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions/`.
 *
 * Uses bounded in-memory queues (`MAX_RECORDER_QUEUE_ENTRIES` = 4,096 items, `MAX_PENDING_WORK_SPANS` =
 * 200,000 pending span references, and an `8 MiB` serialized writer byte cap equal to one session file)
 * processed asynchronously in short `setImmediate` slices so store hooks do not block profiling.
 *
 * Visit record building is delayed for `lateSpanGraceMs` (flushed immediately on `flush()` or session
 * stop) so trailing causal spans from the SDK's next flush attach before the record is serialized and
 * written. Spans arriving after grace expiry, after open-bucket eviction (`maxOpenVisitBuckets`), or
 * after an immediate flush are discarded and tallied in an aggregated `late_spans_dropped` marker.
 */
export class SessionRecorder {
  readonly dir: string;
  private enabled: boolean;
  private readonly permissions: () => Readonly<Permissions>;
  private readonly now: () => number;
  private readonly bucketIntervalMs: number;
  private readonly useBucketTimer: boolean;
  private readonly startupSettleMs: number;
  private readonly lateSpanGraceMs: number;
  private readonly maxOpenVisitBuckets: number;
  private readonly maxVisits: number;
  private readonly writer: SessionWriter;
  private readonly processor: SessionProcessor;

  private active: ActiveRecording | null = null;
  private readonly pendingWorkFinishes = new Set<Promise<void>>();
  private readonly trackedWorkFinishes = new WeakSet<Promise<void>>();
  private closed = false;

  constructor(options: SessionRecorderOptions = {}) {
    this.dir = options.dir ?? defaultReportsSessionsDir(options.env);
    this.enabled = options.enabled ?? true;
    this.permissions = options.permissions ?? (() => DEFAULT_PERMISSIONS);
    this.now = options.now ?? Date.now;
    this.bucketIntervalMs = options.bucketIntervalMs ?? SESSION_BUCKET_MS;
    this.useBucketTimer = options.useBucketTimer ?? true;
    this.startupSettleMs = options.startupSettleMs ?? DEFAULT_STARTUP_SETTLE_MS;
    this.lateSpanGraceMs = options.lateSpanGraceMs ?? DEFAULT_LATE_SPAN_GRACE_MS;
    this.maxOpenVisitBuckets = options.maxOpenVisitBuckets ?? DEFAULT_MAX_OPEN_VISIT_BUCKETS;
    this.maxVisits = options.maxVisits ?? MAX_SESSION_VISITS;

    const maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES;
    const maxDetailBytes =
      options.maxDetailBytes ?? Math.min(MAX_SESSION_DETAIL_BYTES, Math.floor(maxSessionBytes * 0.5));
    const maxLineBytes = options.maxLineBytes ?? MAX_SESSION_JSONL_LINE_BYTES;
    const maxQueueEntries = options.maxQueueEntries ?? MAX_RECORDER_QUEUE_ENTRIES;
    this.writer = new SessionWriter({
      dir: this.dir,
      now: this.now,
      maxSessionBytes,
      maxLineBytes,
      maxOpenVisitBuckets: this.maxOpenVisitBuckets,
      maxStoredSessions: options.maxStoredSessions,
      maxStoreBytes: options.maxStoreBytes,
      maxQueueEntries,
      maxQueueBytes: options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES,
      storeQueue: options.storeQueue,
      onNotice: options.onNotice,
    });
    this.processor = new SessionProcessor(
      {
        bucketIntervalMs: this.bucketIntervalMs,
        maxVisits: this.maxVisits,
        maxBuckets: options.maxBuckets ?? MAX_SESSION_BUCKETS,
        maxScreens: options.maxScreens ?? MAX_SESSION_SCREENS,
        maxSessionBytes,
        maxDetailBytes,
        maxLineBytes,
        maxStartups: options.maxStartups ?? MAX_SESSION_STARTUPS,
        maxCrashes: options.maxCrashes ?? MAX_SESSION_CRASHES,
        maxAnrs: options.maxAnrs ?? MAX_SESSION_ANRS,
        maxQueueEntries,
        now: this.now,
        isStorageReadAllowed: () => this.permissions().storageRead,
      },
      this.writer,
    );
  }

  status(): RecorderStatus {
    return {
      enabled: this.enabled,
      recording:
        this.active !== null &&
        !this.active.stopping &&
        !this.active.finished &&
        !this.active.failed &&
        !this.active.abortedStoreFull,
      activeSessionId: this.active?.id ?? null,
      notice: this.writer.notice,
    };
  }

  diagnostics(): RecorderDiagnostics {
    const rec = this.active;
    if (!rec) {
      return { openVisitSpanBuckets: 0, closedGraceEntries: 0, pendingWorkCount: 0 };
    }
    return {
      openVisitSpanBuckets: rec.spanState.openVisitSpans.size,
      closedGraceEntries: rec.spanState.closedVisitGrace.size,
      pendingWorkCount: rec.pendingWork.length - rec.pendingWorkHead,
    };
  }

  recoverInterrupted(): Promise<RecoverInterruptedResult> {
    return this.writer.recoverInterrupted();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled && this.active) {
      void this.stopRecording();
    }
  }

  startRecording(source: RecorderSessionSource, metadata: SessionRecorderMetadataInput): string | null {
    if (this.closed || !this.enabled) return null;
    if (this.active) {
      void this.stopRecording();
    }

    let recording: ActiveRecording | null = null;
    try {
      const perms = this.permissions();
      const id = this.allocateSessionId(source.startedAt);
      const header = buildInitialHeader(id, source.startedAt, metadata, {
        storageRead: perms.storageRead,
        networkBodies: perms.networkBodies,
      });
      const headerLine = `${JSON.stringify(header)}\n`;
      const headerBytes = Buffer.byteLength(headerLine, 'utf8');

      const nextRecording = createActiveRecordingState({
        id,
        dir: this.dir,
        header,
        headerBytes,
        source,
        onStopOrAbort: (target) => {
          if (this.active === target) {
            this.active = null;
          }
          target.stopping = true;
          this.processor.clearPendingWork(target);
          this.unsubscribeSources(target);
        },
      });
      recording = nextRecording;

      this.active = nextRecording;
      this.subscribeSources(nextRecording);

      if (this.useBucketTimer) {
        const timer = setInterval(() => {
          if (this.active !== nextRecording || nextRecording.stopping || nextRecording.finished) return;
          this.advanceBucketsTo(nextRecording, this.now());
        }, this.bucketIntervalMs);
        timer.unref?.();
        nextRecording.bucketTimer = timer;
      }

      this.writer.startDiskSession(nextRecording, headerLine, headerBytes);
      return id;
    } catch (error: unknown) {
      if (recording) {
        this.writer.failTarget(recording, error);
      } else {
        this.writer.surfaceNotice(
          'reports_write_error',
          formatRecorderErrorNotice('Session recording failed to start', error),
          `Session recording failed to start: ${errorMessage(error)}`,
        );
      }
      return null;
    }
  }

  updateMetadata(patch: SessionRecorderMetadataPatch): void {
    const recording = this.active;
    if (
      !recording ||
      recording.stopping ||
      recording.finished ||
      recording.failed ||
      recording.abortedStoreFull
    ) {
      return;
    }

    const updated = patchHeaderMetadata(recording.header, patch);
    recording.header = updated;
    this.writer.enqueueTask(recording, { kind: 'meta', header: updated });
  }

  async flush(): Promise<void> {
    const recording = this.active;
    if (recording) {
      this.releaseAllDelayedVisits(recording);
      const sweepDrops = sweepClosedVisitGrace(
        recording.spanState,
        this.now(),
        this.maxOpenVisitBuckets,
        recording.source.visits.currentOpen()?.id,
      );
      this.reportLateSpanDrops(recording, sweepDrops);
      this.enqueuePendingStartups(recording);
      await this.processor.awaitPendingWorkDrain(recording);
    }
    if (this.pendingWorkFinishes.size > 0) {
      await Promise.all([...this.pendingWorkFinishes]);
    }
    await this.writer.flush(recording);
  }

  stopRecording(): Promise<void> {
    const recording = this.active;
    if (!recording) {
      return Promise.all([this.writer.waitAllSettled(), ...this.pendingWorkFinishes]).then(() => undefined);
    }
    if (recording.finished) return recording.finishPromise;

    this.active = null;
    if (!recording.stopping) {
      recording.stopping = true;
      this.unsubscribeSources(recording);
      this.trackPendingWorkFinish(recording);
      this.releaseAllDelayedVisits(recording);
      this.enqueuePendingStartups(recording);
      recording.pendingWork.push({ kind: 'finalize', status: 'complete' });
      this.processor.schedulePendingWork(recording);
    }
    return recording.finishPromise;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopRecording();
    await Promise.all([this.writer.waitAllSettled(), ...this.pendingWorkFinishes]);
  }

  private allocateSessionId(startedAt: number): string {
    const candidate = generateRecordedSessionId(startedAt);
    return isValidRecordedSessionId(candidate) ? candidate : `ses_${randomBytes(6).toString('hex')}`;
  }

  private trackPendingWorkFinish(recording: ActiveRecording): void {
    if (this.trackedWorkFinishes.has(recording.finishPromise)) return;
    this.trackedWorkFinishes.add(recording.finishPromise);
    const tracked = recording.finishPromise.finally(() => {
      this.pendingWorkFinishes.delete(tracked);
    });
    this.pendingWorkFinishes.add(tracked);
  }

  private subscribeSources(recording: ActiveRecording): void {
    const { source } = recording;

    recording.unsubscribers.push(
      source.visits.subscribeClosed((visit) => this.onVisitClosed(recording, visit)),
    );

    if (source.spans.subscribeBatch) {
      recording.unsubscribers.push(
        source.spans.subscribeBatch((spans) => this.onSpansBatch(recording, spans)),
      );
    }

    if (source.methodStats?.subscribe) {
      recording.unsubscribers.push(
        source.methodStats.subscribe((stats) => this.onMethodStats(recording, stats)),
      );
    }

    if (source.startups) {
      for (const existing of source.startups.list()) {
        this.onStartupRun(recording, existing);
      }
      recording.unsubscribers.push(source.startups.subscribe((run) => this.onStartupRun(recording, run)));
    }

    recording.unsubscribers.push(
      source.subscribeStream('cpu', (items) => {
        for (const item of items) this.onCpuSample(recording, item);
      }),
    );
    recording.unsubscribers.push(
      source.subscribeStream('memory', (items) => {
        for (const item of items) this.onMemorySample(recording, item);
      }),
    );
    recording.unsubscribers.push(
      source.subscribeStream('frames', (items) => {
        for (const item of items) this.onFrameSample(recording, item);
      }),
    );
    recording.unsubscribers.push(
      source.subscribeStream('breakdown', (items) => {
        for (const item of items) this.onBreakdownSample(recording, item);
      }),
    );
    recording.unsubscribers.push(
      source.subscribeStream('stalls', (items) => {
        for (const item of items) this.onStallSample(recording, item);
      }),
    );
    recording.unsubscribers.push(
      source.subscribeStream('inflates', (items) => {
        for (const item of items) this.onInflateSample(recording, item);
      }),
    );

    if (source.subscribeCrash) {
      recording.unsubscribers.push(source.subscribeCrash((crash) => this.onCrash(recording, crash.ts)));
    }

    if (source.subscribeAnr) {
      recording.unsubscribers.push(source.subscribeAnr((anr) => this.onAnr(recording, anr.ts)));
    }
  }

  private effectiveStorageRead(recording: ActiveRecording): boolean {
    return recording.header.privacy.storageRead && this.permissions().storageRead;
  }

  private isEventDroppedState(recording: ActiveRecording): boolean {
    return recording.stopping || recording.finished || recording.failed || recording.abortedStoreFull;
  }

  private reportLateSpanDrops(recording: ActiveRecording, drops: LateSpanDropStats): void {
    if (drops.droppedCount <= 0) return;
    const ts = drops.firstDropTs ?? this.now();
    this.writer.noteLateSpansDropped(
      recording,
      drops.droppedCount,
      clampOffsetMs(ts - recording.header.startedAt),
    );
  }

  private clearDelayedVisitTimer(recording: ActiveRecording): void {
    if (recording.delayedVisitTimer !== null) {
      clearTimeout(recording.delayedVisitTimer);
      recording.delayedVisitTimer = null;
    }
  }

  private scheduleDelayedVisitTimer(recording: ActiveRecording): void {
    this.clearDelayedVisitTimer(recording);
    if (this.isEventDroppedState(recording) || recording.delayedVisits.size === 0) return;

    let minReleaseAt = Infinity;
    for (const entry of recording.delayedVisits.values()) {
      if (entry.releaseAtMs < minReleaseAt) minReleaseAt = entry.releaseAtMs;
    }
    if (!Number.isFinite(minReleaseAt)) return;

    const delayMs = Math.max(1, minReleaseAt - this.now());
    const timer = setTimeout(() => {
      recording.delayedVisitTimer = null;
      if (this.isEventDroppedState(recording)) return;
      this.releaseExpiredDelayedVisits(recording, this.now());
      this.scheduleDelayedVisitTimer(recording);
    }, delayMs);
    timer.unref?.();
    recording.delayedVisitTimer = timer;
  }

  private earliestSampleWatermark(recording: ActiveRecording, protectedStartMs?: number): number | undefined {
    let minStart = recording.source.visits.currentOpen()?.start;
    if (protectedStartMs !== undefined && (minStart === undefined || protectedStartMs < minStart)) {
      minStart = protectedStartMs;
    }
    for (const entry of recording.delayedVisits.values()) {
      const start = entry.item.visit.start;
      if (minStart === undefined || start < minStart) {
        minStart = start;
      }
    }
    return minStart;
  }

  private collectVisitSamples(recording: ActiveRecording, item: PendingVisitWorkItem): void {
    const startMs = item.visit.start;
    const endMs = item.visit.end ?? item.visit.start;
    item.frames = collectSamplesInRange(recording.samples.frames, startMs, endMs, true);
    item.breakdowns = collectSamplesInRange(recording.samples.breakdowns, startMs, endMs, true);
    item.stalls = collectSamplesInRange(recording.samples.stalls, startMs, endMs, false);
    item.inflates = collectSamplesInRange(recording.samples.inflates, startMs, endMs, false);
  }

  private releaseDelayedVisit(recording: ActiveRecording, visitId: number, protectedStartMs?: number): void {
    const entry = recording.delayedVisits.get(visitId);
    if (!entry) return;
    recording.delayedVisits.delete(visitId);
    recording.delayedVisitSpans = Math.max(0, recording.delayedVisitSpans - entry.initialSpanCount);

    const lateGraceSpans = recording.spanState.openVisitSpans.get(visitId) ?? [];
    recording.spanState.openVisitSpans.delete(visitId);
    recording.spanState.closedVisitGrace.delete(visitId);
    markVisitSettled(recording, visitId, this.maxVisits);
    if (lateGraceSpans.length > 0) {
      entry.item.spans = mergeSpansBySeqId(entry.item.spans, lateGraceSpans);
    }
    this.collectVisitSamples(recording, entry.item);
    pruneSampleWindows(recording.samples, this.earliestSampleWatermark(recording, protectedStartMs));
    this.processor.enqueueWork(recording, entry.item);
  }

  private releaseExpiredDelayedVisits(
    recording: ActiveRecording,
    nowMs: number,
    maxRemaining = this.maxOpenVisitBuckets,
    protectedStartMs?: number,
  ): void {
    if (recording.delayedVisits.size === 0) return;
    const expiredIds: number[] = [];
    for (const [visitId, entry] of recording.delayedVisits) {
      if (nowMs >= entry.releaseAtMs) {
        expiredIds.push(visitId);
      }
    }
    for (const visitId of expiredIds) {
      this.releaseDelayedVisit(recording, visitId, protectedStartMs);
    }
    while (recording.delayedVisits.size > maxRemaining) {
      const oldestId = recording.delayedVisits.keys().next().value;
      if (oldestId === undefined) break;
      this.releaseDelayedVisit(recording, oldestId, protectedStartMs);
    }
  }

  private releaseAllDelayedVisits(recording: ActiveRecording): void {
    this.clearDelayedVisitTimer(recording);
    if (recording.delayedVisits.size === 0) return;
    for (const visitId of [...recording.delayedVisits.keys()]) {
      this.releaseDelayedVisit(recording, visitId);
    }
  }

  private onSpansBatch(recording: ActiveRecording, spans: readonly StoredSpan[]): void {
    if (this.isEventDroppedState(recording)) return;
    const nowMs = this.now();
    this.releaseExpiredDelayedVisits(recording, nowMs);
    while (
      recording.spanState.openVisitSpans.size >= this.maxOpenVisitBuckets &&
      recording.delayedVisits.size > 0
    ) {
      const oldestId = recording.delayedVisits.keys().next().value;
      if (oldestId === undefined) break;
      this.releaseDelayedVisit(recording, oldestId);
    }
    const drops = ingestSpansBatch(
      recording.spanState,
      spans,
      nowMs,
      this.maxOpenVisitBuckets,
      recording.source.visits.currentOpen()?.id,
      recording.settledVisitIds,
    );
    this.reportLateSpanDrops(recording, drops);
    if (recording.delayedVisits.size > 0 && recording.delayedVisitTimer === null) {
      this.scheduleDelayedVisitTimer(recording);
    }
  }

  private onCpuSample(recording: ActiveRecording, sample: CpuSample): void {
    if (this.isEventDroppedState(recording)) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyCpuSampleToBucket(recording.bucket, sample);
  }

  private onMemorySample(recording: ActiveRecording, sample: MemorySample): void {
    if (this.isEventDroppedState(recording)) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyMemorySampleToBucket(recording.bucket, sample);
  }

  private onFrameSample(recording: ActiveRecording, sample: FrameSample): void {
    if (this.isEventDroppedState(recording)) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyFrameSample(recording.bucket, recording.samples, sample);
  }

  private onBreakdownSample(recording: ActiveRecording, sample: FrameBreakdownSample): void {
    if (this.isEventDroppedState(recording)) return;
    applyBreakdownSample(recording.samples, sample);
  }

  private onStallSample(recording: ActiveRecording, sample: StallSample): void {
    if (this.isEventDroppedState(recording)) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyStallSample(recording.bucket, recording.samples, sample);
  }

  private onInflateSample(recording: ActiveRecording, sample: InflateSample): void {
    if (this.isEventDroppedState(recording)) return;
    applyInflateSample(recording.samples, sample);
  }

  private onVisitClosed(recording: ActiveRecording, visit: ScreenVisitRecord): void {
    if (this.isEventDroppedState(recording)) return;
    if (visit.end === null || !Number.isSafeInteger(visit.id) || visit.id < 1) return;
    if (recording.seenSyncVisitIds.has(visit.id)) return;
    if (recording.seenSyncVisitIds.size < this.maxVisits * 2) {
      recording.seenSyncVisitIds.add(visit.id);
    }

    this.advanceBucketsTo(recording, visit.end, visit.start);

    const nowMs = this.now();
    const useGraceDelay = this.lateSpanGraceMs > 0 && this.maxOpenVisitBuckets > 0;
    if (useGraceDelay) {
      this.releaseExpiredDelayedVisits(
        recording,
        nowMs,
        Math.max(0, this.maxOpenVisitBuckets - 1),
        visit.start,
      );
    }

    const { spans, drops } = detachOpenVisitSpans(
      recording.spanState,
      visit.id,
      nowMs,
      this.lateSpanGraceMs,
      this.maxOpenVisitBuckets,
    );
    this.reportLateSpanDrops(recording, drops);
    const visitEnd = visit.end;

    const visitItem: PendingVisitWorkItem = {
      kind: 'visit',
      visit,
      spans,
      frames: [],
      breakdowns: [],
      stalls: [],
      inflates: [],
      startups: recording.source.startups?.list() ?? [],
      initialMethodStats: recording.source.methodStats?.getByVisitId(visit.id) ?? null,
      storageReadAtEvent: this.effectiveStorageRead(recording),
    };

    if (useGraceDelay) {
      const totalPendingSpans = recording.pendingWorkSpans + recording.delayedVisitSpans;
      if (totalPendingSpans > 0 && totalPendingSpans + spans.length > MAX_PENDING_WORK_SPANS) {
        recording.spanState.openVisitSpans.delete(visit.id);
        recording.spanState.closedVisitGrace.delete(visit.id);
        markVisitSettled(recording, visit.id, this.maxVisits);
        pruneSampleWindows(recording.samples, this.earliestSampleWatermark(recording));
        this.writer.noteQueueOverflow(recording, clampOffsetMs(visitEnd - recording.header.startedAt));
        return;
      }
      recording.delayedVisits.set(visit.id, {
        item: visitItem,
        releaseAtMs: nowMs + this.lateSpanGraceMs,
        initialSpanCount: spans.length,
      });
      recording.delayedVisitSpans += spans.length;
      pruneSampleWindows(recording.samples, this.earliestSampleWatermark(recording));
      this.scheduleDelayedVisitTimer(recording);
      return;
    }

    this.collectVisitSamples(recording, visitItem);
    pruneSampleWindows(recording.samples, this.earliestSampleWatermark(recording));
    this.processor.enqueueWork(recording, visitItem);
  }

  private onMethodStats(recording: ActiveRecording, stats: StoredMethodStats): void {
    if (this.isEventDroppedState(recording)) return;
    if (stats.visitId === null) return;
    const storageReadAtEvent = this.effectiveStorageRead(recording);
    const pendingVisit =
      recording.delayedVisits.get(stats.visitId)?.item ?? recording.pendingVisitById.get(stats.visitId);
    if (pendingVisit) {
      pendingVisit.initialMethodStats = stats;
      pendingVisit.storageReadAtEvent = pendingVisit.storageReadAtEvent && storageReadAtEvent;
      return;
    }
    if (
      recording.recordedVisitIds.has(stats.visitId) &&
      !recording.latestDetailByVisitId.has(stats.visitId)
    ) {
      return;
    }
    this.processor.enqueueWork(recording, {
      kind: 'methodStats',
      stats,
      storageReadAtEvent,
    });
  }

  private onStartupRun(recording: ActiveRecording, run: AppStartupRun): void {
    if (this.isEventDroppedState(recording)) return;
    this.observeStartupRun(recording, run);
    if (recording.recordedStartupIds.has(run.id) || recording.suppressedStartupIds.has(run.id)) return;
    const queued = recording.queuedStartups.get(run.id);
    if (queued) {
      // A revision of an SDK row the processor has not written yet (e.g. TTFD after TTID): write the newest.
      if (run.source === 'sdk') queued.run = run;
      return;
    }
    // Nothing more is written for these, so no per-run bookkeeping is kept: the session is measured by the SDK
    // (adb rows would be ignored), or it already holds as many startup rows as it may.
    if ((run.source === 'adb' && recording.sdkStartupSeen) || recording.startupBudgetFull) return;
    if (!isRecordableStartup(run)) return;
    if (run.source === 'sdk') recording.sdkStartupSeen = true;

    // Adb rows always settle, so the `am start` and `Displayed` rows of one launch can be associated first.
    const complete = run.source === 'sdk' && run.ttfdMs !== null && run.type !== 'unknown';
    const existing = recording.pendingStartups.get(run.id);
    if (existing) {
      existing.run = run;
      if (complete) {
        if (existing.timer) clearTimeout(existing.timer);
        recording.pendingStartups.delete(run.id);
        this.releaseStartup(recording, run, false);
      }
      return;
    }

    if (this.startupSettleMs <= 0 || complete) {
      this.releaseStartup(recording, run, false);
      return;
    }

    const timer = setTimeout(() => {
      const pending = recording.pendingStartups.get(run.id);
      if (!pending || recording.stopping || recording.finished) return;
      recording.pendingStartups.delete(run.id);
      this.releaseStartup(recording, pending.run, false);
    }, this.startupSettleMs);
    timer.unref?.();
    recording.pendingStartups.set(run.id, { run, timer });
  }

  private enqueuePendingStartups(recording: ActiveRecording): void {
    for (const [id, entry] of recording.pendingStartups) {
      if (entry.timer) clearTimeout(entry.timer);
      recording.pendingStartups.delete(id);
      this.releaseStartup(recording, entry.run, true);
    }
  }

  /**
   * Keeps the latest revision of every observed startup run (bounded, never dropping a written row), and refreshes
   * the latest line of each written row, so a late same-source update is kept even after the live store evicts
   * the runs involved.
   */
  private observeStartupRun(recording: ActiveRecording, run: AppStartupRun): void {
    const observed = recording.observedStartupRuns;
    observed.delete(run.id);
    observed.set(run.id, run);
    for (const id of observed.keys()) {
      if (observed.size <= MAX_OBSERVED_STARTUP_RUNS) break;
      if (!recording.writtenStartupLines.has(id) && !recording.writtenLaunchRunIds.has(id)) {
        observed.delete(id);
        recording.suppressedStartupIds.delete(id);
      }
    }
    this.refreshLatestStartupLines(recording);
  }

  private refreshLatestStartupLines(recording: ActiveRecording): void {
    if (recording.writtenStartupLines.size === 0) return;
    const { lines, relatedIds } = currentStartupLines(
      recording.writtenStartupLines.keys(),
      [...recording.observedStartupRuns.values()],
      recording.header.startedAt,
    );
    for (const [id, line] of lines) recording.latestStartupLines.set(id, line);
    for (const id of relatedIds) recording.writtenLaunchRunIds.add(id);
  }

  /**
   * Writes a settled startup row. Every SDK row is written; an adb row is written once per launch with the live
   * Profiler's `am start` ↔ `Displayed` association (`resolveAdbStartupRow`). Which source a session is measured
   * by is decided in analysis (`sessionStartupSource`), so nothing waits for a later SDK row.
   */
  private releaseStartup(recording: ActiveRecording, run: AppStartupRun, direct: boolean): void {
    let row: AppStartupRun | null = run;
    if (run.source === 'adb' && recording.sdkStartupSeen) {
      // The session is measured by the SDK: adb rows would be ignored, so they do not use the startup budget.
      return;
    }
    if (run.source === 'adb') {
      // Decided against every observed run, so each settle timer sees the same partners, evicted or not.
      row = resolveAdbStartupRow(
        run,
        [...recording.observedStartupRuns.values()],
        (id) => recording.recordedStartupIds.has(id) || recording.queuedStartups.has(id),
      );
    }
    if (row === null) {
      recording.suppressedStartupIds.add(run.id);
      return;
    }
    this.queueStartup(recording, row, direct);
  }

  /** Queues one startup row for the processor (`direct` pushes without scheduling, while stopping). */
  private queueStartup(recording: ActiveRecording, run: AppStartupRun, direct: boolean): void {
    const item: StartupWorkItem = { kind: 'startup', run };
    if (direct) recording.pendingWork.push(item);
    else if (!this.processor.enqueueWork(recording, item)) return;
    recording.queuedStartups.set(run.id, item);
  }

  private onCrash(recording: ActiveRecording, ts: number): void {
    if (this.isEventDroppedState(recording)) return;
    this.processor.enqueueWork(recording, {
      kind: 'crash',
      ts,
      screen: recording.source.currentScreen(),
      storageReadAtEvent: this.effectiveStorageRead(recording),
    });
  }

  private onAnr(recording: ActiveRecording, ts: number): void {
    if (this.isEventDroppedState(recording)) return;
    this.processor.enqueueWork(recording, {
      kind: 'anr',
      ts,
      screen: recording.source.currentScreen(),
      storageReadAtEvent: this.effectiveStorageRead(recording),
    });
  }

  private advanceBucketsTo(recording: ActiveRecording, ts: number, protectedStartMs?: number): void {
    const offset = Math.max(0, ts - recording.header.startedAt);
    const targetIndex = Math.floor(offset / this.bucketIntervalMs);
    if (recording.bucket.index >= targetIndex) return;

    const nowMs = this.now();
    this.releaseExpiredDelayedVisits(recording, nowMs, this.maxOpenVisitBuckets, protectedStartMs);
    const sweepDrops = sweepClosedVisitGrace(
      recording.spanState,
      nowMs,
      this.maxOpenVisitBuckets,
      recording.source.visits.currentOpen()?.id,
    );
    this.reportLateSpanDrops(recording, sweepDrops);
    const screen = recording.source.currentScreen();
    const storageReadAtEvent = this.effectiveStorageRead(recording);
    while (recording.bucket.index < targetIndex) {
      this.processor.enqueueWork(recording, {
        kind: 'bucket',
        bucket: cloneBucketAccumulator(recording.bucket),
        screen,
        storageReadAtEvent,
      });
      recording.bucket.index += 1;
      resetBucketAccumulator(recording.bucket);
    }
  }

  private unsubscribeSources(recording: ActiveRecording): void {
    this.clearDelayedVisitTimer(recording);
    if (recording.bucketTimer) {
      clearInterval(recording.bucketTimer);
      recording.bucketTimer = null;
    }
    for (const entry of recording.pendingStartups.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    for (const unsub of recording.unsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
