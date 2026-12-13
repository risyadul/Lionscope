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
  MAX_SESSION_ANRS,
  MAX_SESSION_BUCKETS,
  MAX_SESSION_BYTES,
  MAX_SESSION_CRASHES,
  MAX_SESSION_JSONL_LINE_BYTES,
  MAX_SESSION_SCREENS,
  MAX_SESSION_STARTUPS,
  MAX_SESSION_TRUNCATION_MARKERS,
  MAX_SESSION_VISITS,
  SESSION_BUCKET_MS,
  createTruncationMarker,
  isValidRecordedSessionId,
  type CreateTruncationMarkerOptions,
  type DetailVisitSlot,
  type RecordedAnrRecord,
  type RecordedCrashRecord,
  type RecordedSessionHeader,
  type RecordedSessionRecord,
  type TruncationReason,
} from '@lionscope/protocol/reports';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import { buildDetailRecord, selectDetailSlotsForVisit } from './detailBuilder.ts';
import {
  buildInitialHeader,
  generateRecordedSessionId,
  patchHeaderMetadata,
  type SessionRecorderMetadataInput,
  type SessionRecorderMetadataPatch,
} from './headerMetadata.ts';
import {
  MAX_SESSION_DURATION_MS,
  buildStartupRecord,
  buildVisitBreakdown,
  buildVisitRecord,
  clampOffsetMs,
  redactScreenRef,
} from './recordBuilders.ts';
import {
  MAX_OPEN_VISIT_SPANS,
  MAX_UNATTRIBUTED_SPANS,
  applyCpuSampleToBucket,
  applyFrameSample,
  applyInflateSample,
  applyMemorySampleToBucket,
  applyStallSample,
  collectVisitSpansAndClearOpen,
  flushBucketToRecords,
  pruneSampleWindows,
  resetBucketAccumulator,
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
  type ActiveRecording,
  type RecordedStreamName,
  type RecorderSessionSource,
  type RecorderStatus,
  type SessionRecorderOptions,
} from './recorderTypes.ts';
import { recoverInterruptedSessions, type RecoverInterruptedResult } from './sessionFiles.ts';
import { SessionWriter, type RecorderNotice, type RecorderNoticeCode } from './sessionWriter.ts';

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
  type RecorderNotice,
  type RecorderNoticeCode,
  type RecorderSessionSource,
  type RecorderSettingsValue,
  type RecorderStatus,
  type SessionRecorderMetadataInput,
  type SessionRecorderMetadataPatch,
  type SessionRecorderOptions,
};

const TRUNCATION_MARKER_RESERVE_BYTES = 256;
const DEFAULT_MAX_QUEUE_ENTRIES = 2048;
const DEFAULT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const DEFAULT_STARTUP_SETTLE_MS = 1500;

/**
 * Automatically records every Lionscope profiling session to append-only `RecordedSessionV1` JSONL
 * files (`<id>.jsonl`) and atomic metadata sidecars (`<id>.meta.json`) under
 * `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions/`.
 */
export class SessionRecorder {
  readonly dir: string;
  private enabled: boolean;
  private readonly permissions: () => Readonly<Permissions>;
  private readonly now: () => number;
  private readonly bucketIntervalMs: number;
  private readonly useBucketTimer: boolean;
  private readonly startupSettleMs: number;
  private readonly maxVisits: number;
  private readonly maxBuckets: number;
  private readonly maxScreens: number;
  private readonly maxSessionBytes: number;
  private readonly maxStartups: number;
  private readonly maxCrashes: number;
  private readonly maxAnrs: number;
  private readonly writer: SessionWriter;

  private active: ActiveRecording | null = null;
  private closed = false;

  constructor(options: SessionRecorderOptions = {}) {
    this.dir = options.dir ?? defaultReportsSessionsDir(options.env);
    this.enabled = options.enabled ?? true;
    this.permissions = options.permissions ?? (() => DEFAULT_PERMISSIONS);
    this.now = options.now ?? Date.now;
    this.bucketIntervalMs = options.bucketIntervalMs ?? SESSION_BUCKET_MS;
    this.useBucketTimer = options.useBucketTimer ?? true;
    this.startupSettleMs = options.startupSettleMs ?? DEFAULT_STARTUP_SETTLE_MS;
    this.maxVisits = options.maxVisits ?? MAX_SESSION_VISITS;
    this.maxBuckets = options.maxBuckets ?? MAX_SESSION_BUCKETS;
    this.maxScreens = options.maxScreens ?? MAX_SESSION_SCREENS;
    this.maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES;
    this.maxStartups = options.maxStartups ?? MAX_SESSION_STARTUPS;
    this.maxCrashes = options.maxCrashes ?? MAX_SESSION_CRASHES;
    this.maxAnrs = options.maxAnrs ?? MAX_SESSION_ANRS;
    this.writer = new SessionWriter({
      dir: this.dir,
      now: this.now,
      maxSessionBytes: this.maxSessionBytes,
      maxStoredSessions: options.maxStoredSessions,
      maxStoreBytes: options.maxStoreBytes,
      maxQueueEntries: options.maxQueueEntries ?? DEFAULT_MAX_QUEUE_ENTRIES,
      maxQueueBytes: options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES,
      onNotice: options.onNotice,
    });
  }

  status(): RecorderStatus {
    return {
      enabled: this.enabled,
      recording:
        this.active !== null && !this.active.finished && !this.active.failed && !this.active.abortedStoreFull,
      activeSessionId: this.active?.id ?? null,
      notice: this.writer.notice,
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

    const perms = this.permissions();
    const id = this.allocateSessionId(source.startedAt);
    const header = buildInitialHeader(id, source.startedAt, metadata, {
      storageRead: perms.storageRead,
      networkBodies: perms.networkBodies,
    });
    const headerLine = `${JSON.stringify(header)}\n`;
    const headerBytes = Buffer.byteLength(headerLine, 'utf8');

    const recording = createActiveRecordingState({
      id,
      dir: this.dir,
      header,
      headerBytes,
      source,
      onStopOrAbort: (target) => {
        if (this.active === target) {
          this.active = null;
        }
        this.unsubscribeSources(target);
      },
    });

    this.active = recording;
    this.subscribeSources(recording);

    if (this.useBucketTimer) {
      const timer = setInterval(() => {
        if (this.active !== recording || recording.finished) return;
        this.advanceBucketsTo(recording, this.now());
      }, this.bucketIntervalMs);
      timer.unref?.();
      recording.bucketTimer = timer;
    }

    this.writer.startDiskSession(recording, headerLine, headerBytes);
    return id;
  }

  updateMetadata(patch: SessionRecorderMetadataPatch): void {
    const recording = this.active;
    if (!recording || recording.finished || recording.failed || recording.abortedStoreFull) return;

    const updated = patchHeaderMetadata(recording.header, patch);
    recording.header = updated;
    this.writer.enqueueTask(recording, { kind: 'meta', header: updated });
  }

  async flush(): Promise<void> {
    const recording = this.active;
    if (recording) {
      this.flushPendingStartups(recording);
    }
    await this.writer.flush(recording);
  }

  stopRecording(): Promise<void> {
    const recording = this.active;
    if (!recording) {
      return this.writer.waitAllSettled();
    }
    if (recording.finished) return recording.finishPromise;

    this.active = null;
    this.finalizeRecording(recording, 'complete');
    return recording.finishPromise;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopRecording();
    await this.writer.waitAllSettled();
  }

  private allocateSessionId(startedAt: number): string {
    const candidate = generateRecordedSessionId(startedAt);
    return isValidRecordedSessionId(candidate) ? candidate : `ses_${randomBytes(6).toString('hex')}`;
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
      source.subscribeStream('memory', (items) => {
        for (const item of items) this.onMemorySample(recording, item);
      }),
      source.subscribeStream('frames', (items) => {
        for (const item of items) this.onFrameSample(recording, item);
      }),
      source.subscribeStream('stalls', (items) => {
        for (const item of items) this.onStallSample(recording, item);
      }),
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

  private relativeMs(recording: ActiveRecording, ts: number): number {
    return clampOffsetMs(ts - recording.header.startedAt);
  }

  private noteOffset(recording: ActiveRecording, offsetMs: number): void {
    if (Number.isFinite(offsetMs) && offsetMs > recording.maxOffsetMs) {
      recording.maxOffsetMs = Math.min(offsetMs, MAX_SESSION_DURATION_MS);
    }
  }

  private onSpansBatch(recording: ActiveRecording, spans: readonly StoredSpan[]): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    for (const span of spans) {
      if (span.visitId !== null) {
        let list = recording.openVisitSpans.get(span.visitId);
        if (!list) {
          list = [];
          recording.openVisitSpans.set(span.visitId, list);
        }
        if (list.length < MAX_OPEN_VISIT_SPANS) list.push(span);
      } else {
        if (recording.unattributedSpans.length >= MAX_UNATTRIBUTED_SPANS) {
          recording.unattributedSpans.shift();
        }
        recording.unattributedSpans.push(span);
      }
    }
  }

  private onCpuSample(recording: ActiveRecording, sample: CpuSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyCpuSampleToBucket(recording.bucket, sample);
  }

  private onMemorySample(recording: ActiveRecording, sample: MemorySample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyMemorySampleToBucket(recording.bucket, sample);
  }

  private onFrameSample(recording: ActiveRecording, sample: FrameSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyFrameSample(recording.bucket, recording.samples, sample);
  }

  private onStallSample(recording: ActiveRecording, sample: StallSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    applyStallSample(recording.bucket, recording.samples, sample);
  }

  private onInflateSample(recording: ActiveRecording, sample: InflateSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    applyInflateSample(recording.samples, sample);
  }

  private onVisitClosed(recording: ActiveRecording, visit: ScreenVisitRecord): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (visit.end === null || !Number.isSafeInteger(visit.id) || visit.id < 1) return;
    if (recording.recordedVisitIds.has(visit.id)) return;

    this.advanceBucketsTo(recording, visit.end);

    const storageReadAllowed = this.effectiveStorageRead(recording);
    const { screenKey, label } = redactScreenRef(visit.screen, storageReadAllowed);

    if (recording.visitsWritten >= this.maxVisits) {
      recording.openVisitSpans.delete(visit.id);
      this.emitTruncationOnce(recording, 'max_visits', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    if (!recording.distinctScreens.has(screenKey) && recording.distinctScreens.size >= this.maxScreens) {
      recording.openVisitSpans.delete(visit.id);
      this.emitTruncationOnce(recording, 'max_screens', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    const visitSpans = collectVisitSpansAndClearOpen(
      recording.openVisitSpans,
      visit.id,
      recording.source.spans.forVisit(visit.id),
    );
    const visitEnd = visit.end;
    const visitFramesList = recording.samples.frames.filter((f) => f.ts >= visit.start && f.ts <= visitEnd);
    const visitStalls = recording.samples.stalls.filter((s) => s.ts >= visit.start && s.ts < visitEnd);
    const visitInflates = recording.samples.inflates.filter((i) => i.ts >= visit.start && i.ts < visitEnd);
    const startups = recording.source.startups?.list() ?? [];

    const built = buildVisitRecord({
      visit,
      startedAt: recording.header.startedAt,
      screenKey,
      label,
      packageName: recording.header.app.packageName,
      visitSpans,
      frames: visitFramesList,
      stalls: visitStalls,
      inflates: visitInflates,
      startups,
    });

    if (!this.appendRecord(recording, built.record, built.exitMs)) return;

    recording.visitsWritten += 1;
    recording.distinctScreens.add(screenKey);
    recording.recordedVisitIds.add(visit.id);
    pruneSampleWindows(recording.samples, recording.source.visits.currentOpen()?.start);

    const methodStats = recording.source.methodStats?.getByVisitId(visit.id) ?? null;
    this.maybeWriteDetails(recording, visit, screenKey, built.readyMs, built.exitMs, visitSpans, methodStats);
  }

  private maybeWriteDetails(
    recording: ActiveRecording,
    visit: ScreenVisitRecord,
    screenKey: string,
    readyMs: number | null,
    atMs: number,
    visitSpans: readonly StoredSpan[],
    methodStats: StoredMethodStats | null,
  ): void {
    if (visitSpans.length === 0 && methodStats === null) return;

    const scoreMs = readyMs ?? Math.max(0, (visit.end ?? visit.start) - visit.start);
    let tracker = recording.detailTrackers.get(screenKey);
    if (!tracker) {
      tracker = { scores: [], slowest: null, median: null };
      recording.detailTrackers.set(screenKey, tracker);
    }

    const slotsToWrite = selectDetailSlotsForVisit(tracker, visit.id, scoreMs);
    if (slotsToWrite.length === 0) return;

    const storageReadAllowed = this.effectiveStorageRead(recording);
    let trackedEntry = recording.latestDetailByVisitId.get(visit.id);
    if (!trackedEntry) {
      trackedEntry = { screenKey, slots: new Set(), visit, readyCutoffMs: readyMs };
      recording.latestDetailByVisitId.set(visit.id, trackedEntry);
    }

    for (const slot of slotsToWrite) {
      const built = buildDetailRecord(
        visit,
        screenKey,
        slot,
        visitSpans,
        methodStats,
        storageReadAllowed,
        recording.header.app.packageName,
      );
      if (this.appendRecord(recording, built.detail, atMs)) {
        trackedEntry.slots.add(slot);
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

  private onMethodStats(recording: ActiveRecording, stats: StoredMethodStats): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (stats.visitId === null || !recording.recordedVisitIds.has(stats.visitId)) return;

    const info = recording.latestDetailByVisitId.get(stats.visitId);
    if (!info) return;

    const screenTracker = recording.detailTrackers.get(info.screenKey);
    if (!screenTracker) return;

    const activeSlots: DetailVisitSlot[] = [];
    if (screenTracker.slowest?.visitId === stats.visitId) activeSlots.push('slowest');
    if (screenTracker.median?.visitId === stats.visitId) activeSlots.push('median');
    if (activeSlots.length === 0) return;

    const storageReadAllowed = this.effectiveStorageRead(recording);
    const spans = recording.source.spans.forVisit(stats.visitId);
    const atMs = this.relativeMs(recording, stats.ts);

    for (const slot of activeSlots) {
      const built = buildDetailRecord(
        info.visit,
        info.screenKey,
        slot,
        spans,
        stats,
        storageReadAllowed,
        recording.header.app.packageName,
      );
      this.appendRecord(recording, built.detail, atMs);
    }
  }

  private onStartupRun(recording: ActiveRecording, run: AppStartupRun): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (recording.recordedStartupIds.has(run.id)) return;
    if (run.ttidMs === null && run.ttfdMs === null) return;

    const existing = recording.pendingStartups.get(run.id);
    if (existing) {
      existing.run = run;
      if (run.ttfdMs !== null && run.type !== 'unknown') {
        if (existing.timer) clearTimeout(existing.timer);
        recording.pendingStartups.delete(run.id);
        this.writeStartupRecord(recording, run);
      }
      return;
    }

    if (this.startupSettleMs <= 0 || (run.ttfdMs !== null && run.type !== 'unknown')) {
      this.writeStartupRecord(recording, run);
      return;
    }

    const timer = setTimeout(() => {
      const pending = recording.pendingStartups.get(run.id);
      if (!pending || recording.finished) return;
      recording.pendingStartups.delete(run.id);
      this.writeStartupRecord(recording, pending.run);
    }, this.startupSettleMs);
    timer.unref?.();
    recording.pendingStartups.set(run.id, { run, timer });
  }

  private flushPendingStartups(recording: ActiveRecording): void {
    for (const [id, entry] of recording.pendingStartups) {
      if (entry.timer) clearTimeout(entry.timer);
      recording.pendingStartups.delete(id);
      this.writeStartupRecord(recording, entry.run);
    }
  }

  private writeStartupRecord(recording: ActiveRecording, run: AppStartupRun): void {
    if (recording.recordedStartupIds.has(run.id)) return;

    const record = buildStartupRecord(run, recording.header.startedAt);
    if (recording.startupsWritten >= this.maxStartups) {
      recording.recordedStartupIds.add(run.id);
      this.emitTruncationOnce(recording, 'max_startups', Math.max(0, record.atMs));
      return;
    }

    if (this.appendRecord(recording, record, Math.max(0, record.atMs))) {
      recording.startupsWritten += 1;
      recording.recordedStartupIds.add(run.id);
    }
  }

  private onCrash(recording: ActiveRecording, ts: number): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.crashesWritten >= this.maxCrashes) {
      this.emitTruncationOnce(recording, 'max_crashes', atMs);
      return;
    }
    const screen = this.currentScreenKey(recording);
    const record: RecordedCrashRecord = { type: 'crash', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.crashesWritten += 1;
    }
  }

  private onAnr(recording: ActiveRecording, ts: number): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.anrsWritten >= this.maxAnrs) {
      this.emitTruncationOnce(recording, 'max_anrs', atMs);
      return;
    }
    const screen = this.currentScreenKey(recording);
    const record: RecordedAnrRecord = { type: 'anr', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.anrsWritten += 1;
    }
  }

  private currentScreenKey(recording: ActiveRecording): string | null {
    const activeScreen = recording.source.currentScreen();
    if (!activeScreen) return null;
    return redactScreenRef(activeScreen, this.effectiveStorageRead(recording)).screenKey;
  }

  private advanceBucketsTo(recording: ActiveRecording, ts: number): void {
    const offset = Math.max(0, ts - recording.header.startedAt);
    const targetIndex = Math.floor(offset / this.bucketIntervalMs);
    while (recording.bucket.index < targetIndex) {
      if (recording.bucketsWritten >= this.maxBuckets) {
        this.emitTruncationOnce(
          recording,
          'max_buckets',
          clampOffsetMs(recording.bucket.index * this.bucketIntervalMs),
        );
        recording.bucket.index = targetIndex;
        resetBucketAccumulator(recording.bucket);
        return;
      }
      this.flushCurrentBucket(recording);
      recording.bucket.index += 1;
      resetBucketAccumulator(recording.bucket);
    }
  }

  private flushCurrentBucket(recording: ActiveRecording): void {
    recording.bucketsWritten = flushBucketToRecords(
      recording.bucket,
      this.bucketIntervalMs,
      recording.bucketsWritten,
      this.maxBuckets,
      this.currentScreenKey(recording),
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

    if (bytes - 1 > MAX_SESSION_JSONL_LINE_BYTES) {
      return false;
    }

    if (recording.bytesWritten + bytes + TRUNCATION_MARKER_RESERVE_BYTES > this.maxSessionBytes) {
      recording.bytesCapped = true;
      this.emitTruncationOnce(recording, 'max_session_bytes', clampOffsetMs(offsetMs), {
        limit: this.maxSessionBytes,
        limitKind: 'bytes',
      });
      return false;
    }

    if (!this.writer.enqueueTask(recording, { kind: 'line', line, bytes })) {
      return false;
    }
    recording.bytesWritten += bytes;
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
    if (recording.bytesWritten + bytes > this.maxSessionBytes) return;

    if (this.writer.enqueueTask(recording, { kind: 'line', line, bytes })) {
      recording.bytesWritten += bytes;
      recording.truncationsWritten += 1;
      this.noteOffset(recording, safeAtMs);
    }
  }

  private finalizeRecording(recording: ActiveRecording, status: 'complete' | 'interrupted'): void {
    if (recording.finished) return;

    this.flushPendingStartups(recording);
    if (recording.bucket.hasData) {
      this.flushCurrentBucket(recording);
    }
    this.unsubscribeSources(recording);

    const endedAt =
      status === 'complete'
        ? Math.ceil(
            Math.max(
              recording.header.startedAt + Math.ceil(recording.maxOffsetMs),
              this.now(),
              recording.header.startedAt,
            ),
          )
        : null;

    const finalHeader: RecordedSessionHeader = {
      ...recording.header,
      status,
      endedAt,
    };
    this.writer.finalizeTarget(recording, finalHeader);
  }

  private unsubscribeSources(recording: ActiveRecording): void {
    if (recording.bucketTimer) {
      clearInterval(recording.bucketTimer);
      recording.bucketTimer = null;
    }
    for (const entry of recording.pendingStartups.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    recording.pendingStartups.clear();
    for (const unsub of recording.unsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
