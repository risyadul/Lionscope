import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PERMISSIONS,
  type AppStartupRun,
  type CpuSample,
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
import { isRecordableStartup, selectAdbStartupsToWrite } from './startupSelection.ts';
import {
  DEFAULT_LATE_SPAN_GRACE_MS,
  DEFAULT_MAX_OPEN_VISIT_BUCKETS,
  MAX_PENDING_WORK_SPANS,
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
/** Bound on ADB startup rows held until stop; past it they are resolved and written early. */
const MAX_PROVISIONAL_ADB_STARTUPS = 4 * MAX_SESSION_STARTUPS;
/** Bound on SDK runs remembered for matching provisional ADB rows. */
const MAX_TRACKED_SDK_STARTUPS = 4 * MAX_SESSION_STARTUPS;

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

  private releaseDelayedVisit(recording: ActiveRecording, visitId: number): void {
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
    this.processor.enqueueWork(recording, entry.item);
  }

  private releaseExpiredDelayedVisits(
    recording: ActiveRecording,
    nowMs: number,
    maxRemaining = this.maxOpenVisitBuckets,
  ): void {
    if (recording.delayedVisits.size === 0) return;
    const expiredIds: number[] = [];
    for (const [visitId, entry] of recording.delayedVisits) {
      if (nowMs >= entry.releaseAtMs) {
        expiredIds.push(visitId);
      }
    }
    for (const visitId of expiredIds) {
      this.releaseDelayedVisit(recording, visitId);
    }
    while (recording.delayedVisits.size > maxRemaining) {
      const oldestId = recording.delayedVisits.keys().next().value;
      if (oldestId === undefined) break;
      this.releaseDelayedVisit(recording, oldestId);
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

    this.advanceBucketsTo(recording, visit.end);

    const nowMs = this.now();
    const useGraceDelay = this.lateSpanGraceMs > 0 && this.maxOpenVisitBuckets > 0;
    if (useGraceDelay) {
      this.releaseExpiredDelayedVisits(recording, nowMs, Math.max(0, this.maxOpenVisitBuckets - 1));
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
    const frames = collectSamplesInRange(recording.samples.frames, visit.start, visitEnd, true);
    const stalls = collectSamplesInRange(recording.samples.stalls, visit.start, visitEnd, false);
    const inflates = collectSamplesInRange(recording.samples.inflates, visit.start, visitEnd, false);
    pruneSampleWindows(recording.samples, recording.source.visits.currentOpen()?.start);

    const visitItem: PendingVisitWorkItem = {
      kind: 'visit',
      visit,
      spans,
      frames,
      stalls,
      inflates,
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
        this.writer.noteQueueOverflow(recording, clampOffsetMs(visitEnd - recording.header.startedAt));
        return;
      }
      recording.delayedVisits.set(visit.id, {
        item: visitItem,
        releaseAtMs: nowMs + this.lateSpanGraceMs,
        initialSpanCount: spans.length,
      });
      recording.delayedVisitSpans += spans.length;
      this.scheduleDelayedVisitTimer(recording);
      return;
    }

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
    if (recording.recordedStartupIds.has(run.id) || recording.suppressedStartupIds.has(run.id)) return;
    const queued = recording.queuedStartups.get(run.id);
    if (queued) {
      // A revision of a row the processor has not written yet (e.g. TTFD after TTID): write the newest.
      queued.run = run;
      if (run.source === 'sdk') {
        recording.sdkStartupRuns.set(run.id, run);
        this.scheduleStartupEvidence(recording, false);
      }
      return;
    }
    if (!isRecordableStartup(run)) return;

    if (run.source === 'adb') {
      // Provisional until the session stops, so the SDK's report of the same launch (which can arrive much
      // later, e.g. replayed once its link is up) replaces it. See `selectAdbStartupsToWrite`.
      // While held, they are kept in the startup evidence sidecar so a crash does not lose them.
      recording.provisionalAdbStartups.set(run.id, run);
      if (recording.provisionalAdbStartups.size > MAX_PROVISIONAL_ADB_STARTUPS) {
        this.writeProvisionalAdbStartups(recording, false);
      } else {
        this.scheduleStartupEvidence(recording, false);
      }
      return;
    }

    // An SDK row is a launch of its own: write it once settled (or at once when complete).
    const complete = run.ttfdMs !== null && run.type !== 'unknown';
    const existing = recording.pendingStartups.get(run.id);
    if (existing) {
      existing.run = run;
      if (complete) {
        if (existing.timer) clearTimeout(existing.timer);
        recording.pendingStartups.delete(run.id);
        this.queueSdkStartup(recording, run, false);
      }
      return;
    }

    if (this.startupSettleMs <= 0 || complete) {
      this.queueSdkStartup(recording, run, false);
      return;
    }

    const timer = setTimeout(() => {
      const pending = recording.pendingStartups.get(run.id);
      if (!pending || recording.stopping || recording.finished) return;
      recording.pendingStartups.delete(run.id);
      this.queueSdkStartup(recording, pending.run, false);
    }, this.startupSettleMs);
    timer.unref?.();
    recording.pendingStartups.set(run.id, { run, timer });
    this.scheduleStartupEvidence(recording, false);
  }

  /** Releases settling SDK rows, then resolves every provisional ADB row against all SDK launches seen. */
  private enqueuePendingStartups(recording: ActiveRecording): void {
    for (const [id, entry] of recording.pendingStartups) {
      if (entry.timer) clearTimeout(entry.timer);
      recording.pendingStartups.delete(id);
      this.queueSdkStartup(recording, entry.run, true);
    }
    this.writeProvisionalAdbStartups(recording, true);
  }

  private queueSdkStartup(recording: ActiveRecording, run: AppStartupRun, direct: boolean): void {
    recording.sdkStartupRuns.set(run.id, run);
    while (recording.sdkStartupRuns.size > MAX_TRACKED_SDK_STARTUPS) {
      const oldest = recording.sdkStartupRuns.keys().next().value;
      if (oldest === undefined) break;
      recording.sdkStartupRuns.delete(oldest);
    }
    this.queueStartup(recording, run, direct);
    this.scheduleStartupEvidence(recording, direct);
  }

  /** Writes one ADB row per launch no SDK run reported, and drops the rest of the provisional ADB rows. */
  private writeProvisionalAdbStartups(recording: ActiveRecording, direct: boolean): void {
    if (recording.provisionalAdbStartups.size === 0) return;
    const adbRuns = [...recording.provisionalAdbStartups.values()];
    recording.provisionalAdbStartups.clear();
    const { toWrite, suppressedIds } = selectAdbStartupsToWrite(adbRuns, [
      ...recording.sdkStartupRuns.values(),
      ...[...recording.pendingStartups.values()].map((entry) => entry.run),
    ]);
    for (const id of suppressedIds) recording.suppressedStartupIds.add(id);
    for (const run of toWrite) this.queueStartup(recording, run, direct);
    // Queued after those rows, so the sidecar is only removed once they are on their way to the JSONL.
    this.scheduleStartupEvidence(recording, direct, true);
  }

  /** Queues one startup row for the processor (`direct` pushes without scheduling, while stopping). */
  private queueStartup(recording: ActiveRecording, run: AppStartupRun, direct: boolean): void {
    const item: StartupWorkItem = { kind: 'startup', run };
    if (direct) recording.pendingWork.push(item);
    else if (!this.processor.enqueueWork(recording, item)) return;
    recording.queuedStartups.set(run.id, item);
  }

  /**
   * Queues a rewrite of the startup evidence sidecar while ADB rows are held (`force` also queues a fresh one
   * after rows just released, so their removal from the sidecar follows them in the writer queue).
   */
  private scheduleStartupEvidence(recording: ActiveRecording, direct: boolean, force = false): void {
    if (!force && (recording.startupEvidenceQueued || recording.provisionalAdbStartups.size === 0)) return;
    recording.startupEvidenceQueued = true;
    if (direct) recording.pendingWork.push({ kind: 'startupEvidence' });
    else this.processor.enqueueWork(recording, { kind: 'startupEvidence' });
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

  private advanceBucketsTo(recording: ActiveRecording, ts: number): void {
    const offset = Math.max(0, ts - recording.header.startedAt);
    const targetIndex = Math.floor(offset / this.bucketIntervalMs);
    if (recording.bucket.index >= targetIndex) return;

    const nowMs = this.now();
    this.releaseExpiredDelayedVisits(recording, nowMs);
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
