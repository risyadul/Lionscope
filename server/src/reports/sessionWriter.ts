import { stat, rm, mkdir, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_RECORDER_OPEN_VISIT_BUCKETS,
  MAX_SESSION_TRUNCATION_MARKERS,
  MAX_STORED_SESSIONS,
  MAX_STORE_BYTES,
  createTruncationMarker,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import { IMPORT_MARKER_SUFFIX, cleanupOrphanImportMarkers } from './importMarker.ts';
import { MAX_SESSION_DURATION_MS, clampOffsetMs } from './recordBuilders.ts';
import {
  openExclusiveJsonlFile,
  replaceJsonlLines,
  recoverInterruptedSessions,
  scanStoredSessions,
  writeAtomicJsonFile,
  type RecoverInterruptedResult,
} from './sessionFiles.ts';
import { unlinkRegularFileIfPresent } from './sessionStoreFiles.ts';
import { StoreMutationQueue } from './storeLock.ts';

export type RecorderNoticeCode = 'reports_store_full' | 'reports_write_error';

export interface RecorderNotice {
  code: RecorderNoticeCode;
  message: string;
  at: number;
}

export type WriteTask =
  | { kind: 'line'; line: string; bytes: number; offsetMs: number }
  | { kind: 'meta'; header: RecordedSessionHeader }
  | { kind: 'finish'; header: RecordedSessionHeader };

export interface DiskSessionTarget {
  readonly id: string;
  readonly jsonlPath: string;
  readonly metaPath: string;
  header: RecordedSessionHeader;
  /** Startup lines to correct when the session finishes (see `startupLineReplacements`). */
  lineReplacements: { from: string; to: string }[];
  bytesWritten: number;
  maxOffsetMs: number;
  truncationsWritten: number;
  queueDroppedCount: number;
  queueFirstDropAtMs: number | null;
  queueOverflowNoticeSent: boolean;
  overflowAwaitingHealthyDrain: boolean;
  lineOversizeDroppedCount: number;
  lineOversizeFirstDropAtMs: number | null;
  lateSpansDroppedCount: number;
  lateSpansFirstDropAtMs: number | null;
  bytesCapped: boolean;
  initialized: boolean;
  failed: boolean;
  abortedStoreFull: boolean;
  finished: boolean;
  handle: FileHandle | null;
  queue: WriteTask[];
  queueHead: number;
  queueBytes: number;
  draining: boolean;
  drainPromise: Promise<void> | null;
  resolveFinish: (() => void) | null;
  finishPromise: Promise<void>;
  onStopOrAbort: () => void;
}

const STORE_FULL_NOTICE_MESSAGE =
  'Automatic session recording stopped: kept sessions fill the Reports store (30 sessions / 256 MiB limit). Unkeep or delete old sessions to resume recording.';
const QUEUE_OVERFLOW_NOTICE_MESSAGE =
  'Session recorder write queue full; dropping records to avoid blocking profiling.';
const SAFE_ERRNO_CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

function extractSafeErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && SAFE_ERRNO_CODE.test(code) ? code : null;
}

/** Formats a user-facing recorder error notice with only a safe error code, never filesystem paths. */
export function formatRecorderErrorNotice(prefix: string, error: unknown): string {
  const code = extractSafeErrorCode(error);
  return code ? `${prefix} (${code}).` : `${prefix}.`;
}

const WRITE_BATCH_TARGET_BYTES = 256 * 1024;

export interface SessionWriterOptions {
  dir: string;
  now: () => number;
  maxSessionBytes: number;
  maxLineBytes: number;
  maxOpenVisitBuckets?: number;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxQueueEntries: number;
  maxQueueBytes: number;
  storeQueue?: StoreMutationQueue;
  onNotice?: (notice: RecorderNotice) => void;
}

/**
 * Owns serialized store quota checks, oldest-unkept session eviction, atomic `.meta.json` writes,
 * bounded async JSONL line batching, aggregated drop markers, and surfaced notices.
 */
export class SessionWriter {
  readonly dir: string;
  readonly maxStoredSessions: number;
  readonly maxStoreBytes: number;
  private readonly now: () => number;
  private readonly maxSessionBytes: number;
  private readonly maxLineBytes: number;
  private readonly maxOpenVisitBuckets: number;
  private readonly maxQueueEntries: number;
  private readonly maxQueueBytes: number;
  private readonly onNoticeCallback: ((notice: RecorderNotice) => void) | undefined;

  private currentNotice: RecorderNotice | null = null;
  private estimatedStoreBytes = 0;
  private lastQuotaEpoch = -1;
  private readonly storeQueue: StoreMutationQueue;
  private lastWriterOp: Promise<void> = Promise.resolve();
  private readonly pendingFinishes = new Set<Promise<void>>();
  private readonly trackedFinishes = new WeakSet<Promise<void>>();

  constructor(options: SessionWriterOptions) {
    this.dir = options.dir;
    this.now = options.now;
    this.maxSessionBytes = options.maxSessionBytes;
    this.maxLineBytes = options.maxLineBytes;
    this.maxOpenVisitBuckets = Math.max(1, options.maxOpenVisitBuckets ?? MAX_RECORDER_OPEN_VISIT_BUCKETS);
    this.maxStoredSessions = options.maxStoredSessions ?? MAX_STORED_SESSIONS;
    this.maxStoreBytes = options.maxStoreBytes ?? MAX_STORE_BYTES;
    this.maxQueueEntries = options.maxQueueEntries;
    this.maxQueueBytes = options.maxQueueBytes;
    this.storeQueue = options.storeQueue ?? new StoreMutationQueue();
    this.onNoticeCallback = options.onNotice;
  }

  private enqueueStoreOp<T>(fn: () => Promise<T>): Promise<T> {
    const op = this.storeQueue.run(fn);
    this.lastWriterOp = op.then(
      () => undefined,
      () => undefined,
    );
    return op;
  }

  get notice(): RecorderNotice | null {
    return this.currentNotice;
  }

  recoverInterrupted(): Promise<RecoverInterruptedResult> {
    return this.enqueueStoreOp(() => recoverInterruptedSessions(this.dir)).catch((error: unknown) => {
      log.warn(`Reports recovery failed: ${errorMessage(error)}`);
      return { recoveredIds: [], removedTempFiles: 0, removedOrphanImportMarkers: 0 };
    });
  }

  startDiskSession(target: DiskSessionTarget, headerLine: string, headerBytes: number): void {
    const priorNotice = this.currentNotice;
    void this.enqueueStoreOp(() =>
      this.initializeRecording(target, headerLine, headerBytes, priorNotice),
    ).catch((error: unknown) => {
      this.failTarget(target, error);
    });
  }

  async flush(activeTarget: DiskSessionTarget | null): Promise<void> {
    await this.lastWriterOp;
    if (activeTarget) {
      await this.drainQueue(activeTarget);
      if (
        activeTarget.initialized &&
        !activeTarget.finished &&
        !activeTarget.failed &&
        !activeTarget.abortedStoreFull &&
        (activeTarget.lateSpansDroppedCount > 0 ||
          activeTarget.queueDroppedCount > 0 ||
          activeTarget.lineOversizeDroppedCount > 0)
      ) {
        try {
          await this.writePendingAggregatedMarkers(activeTarget);
        } catch (error: unknown) {
          this.failTarget(activeTarget, error);
        }
      }
    }
    if (this.pendingFinishes.size > 0) {
      await Promise.all([...this.pendingFinishes]);
    }
  }

  waitAllSettled(): Promise<void> {
    return Promise.all([this.lastWriterOp, ...this.pendingFinishes]).then(() => undefined);
  }

  finalizeTarget(target: DiskSessionTarget, finalHeader: RecordedSessionHeader): void {
    this.trackPendingFinish(target);
    target.header = finalHeader;
    target.finished = true;

    if (target.abortedStoreFull || target.failed) {
      target.resolveFinish?.();
      return;
    }

    target.queue.push({ kind: 'finish', header: finalHeader });
    if (target.initialized) {
      this.scheduleDrain(target);
    } else {
      // Wait for startDiskSession's storeQueue op without holding storeQueue during drainQueue (avoids re-entrancy deadlock).
      this.lastWriterOp = this.lastWriterOp
        .then(() => this.drainQueue(target))
        .catch((error: unknown) => this.failTarget(target, error))
        .finally(() => target.resolveFinish?.());
    }
  }

  noteQueueOverflow(target: DiskSessionTarget, offsetMs: number): void {
    if (target.failed || target.abortedStoreFull) return;
    target.queueDroppedCount += 1;
    const clamped = clampOffsetMs(offsetMs);
    if (target.queueFirstDropAtMs === null || clamped < target.queueFirstDropAtMs) {
      target.queueFirstDropAtMs = clamped;
    }
    target.overflowAwaitingHealthyDrain = true;
    if (!target.queueOverflowNoticeSent) {
      target.queueOverflowNoticeSent = true;
      this.surfaceNotice('reports_write_error', QUEUE_OVERFLOW_NOTICE_MESSAGE);
    }
  }

  noteOversizeLine(target: DiskSessionTarget, offsetMs: number): void {
    if (target.failed || target.abortedStoreFull) return;
    target.lineOversizeDroppedCount += 1;
    const clamped = clampOffsetMs(offsetMs);
    if (target.lineOversizeFirstDropAtMs === null || clamped < target.lineOversizeFirstDropAtMs) {
      target.lineOversizeFirstDropAtMs = clamped;
    }
  }

  noteLateSpansDropped(target: DiskSessionTarget, count: number, offsetMs: number): void {
    if (target.failed || target.abortedStoreFull || count <= 0) return;
    target.lateSpansDroppedCount += count;
    const clamped = clampOffsetMs(offsetMs);
    if (target.lateSpansFirstDropAtMs === null || clamped < target.lateSpansFirstDropAtMs) {
      target.lateSpansFirstDropAtMs = clamped;
    }
  }

  private pendingQueueLength(target: DiskSessionTarget): number {
    return target.queue.length - target.queueHead;
  }

  private clearQueue(target: DiskSessionTarget): void {
    target.queue.length = 0;
    target.queueHead = 0;
    target.queueBytes = 0;
  }

  private compactQueueIfNeeded(target: DiskSessionTarget): void {
    if (target.queueHead >= target.queue.length) {
      target.queue.length = 0;
      target.queueHead = 0;
      return;
    }
    if (target.queueHead > 256 && target.queueHead * 2 >= target.queue.length) {
      target.queue = target.queue.slice(target.queueHead);
      target.queueHead = 0;
    }
  }

  enqueueTask(target: DiskSessionTarget, task: WriteTask): boolean {
    if (target.failed || target.abortedStoreFull) return false;

    if (task.kind === 'line') {
      if (
        this.pendingQueueLength(target) >= this.maxQueueEntries ||
        target.queueBytes + task.bytes > this.maxQueueBytes
      ) {
        this.noteQueueOverflow(target, task.offsetMs);
        return false;
      }
      target.queue.push(task);
      target.queueBytes += task.bytes;
    } else {
      target.queue.push(task);
    }

    this.scheduleDrain(target);
    return true;
  }

  surfaceNotice(code: RecorderNoticeCode, message: string, logDetail?: string): void {
    log.warn(logDetail ?? message);
    const notice: RecorderNotice = { code, message, at: this.now() };
    this.currentNotice = notice;
    try {
      this.onNoticeCallback?.(notice);
    } catch {
      // Notice callbacks must never throw into profiling.
    }
  }

  private trackPendingFinish(target: DiskSessionTarget): void {
    if (this.trackedFinishes.has(target.finishPromise)) return;
    this.trackedFinishes.add(target.finishPromise);
    const trackedFinish = target.finishPromise.finally(() => {
      this.pendingFinishes.delete(trackedFinish);
    });
    this.pendingFinishes.add(trackedFinish);
  }

  private scheduleDrain(target: DiskSessionTarget): void {
    if (!target.initialized || target.draining || this.pendingQueueLength(target) === 0) return;
    void this.drainQueue(target);
  }

  private async writePendingAggregatedMarkers(target: DiskSessionTarget): Promise<void> {
    if (target.abortedStoreFull || target.failed || !target.handle) return;

    const pending: {
      kind: 'queue' | 'line' | 'late_spans';
      marker: ReturnType<typeof createTruncationMarker>;
    }[] = [];
    if (target.queueDroppedCount > 0) {
      pending.push({
        kind: 'queue',
        marker: createTruncationMarker('write_queue_overflow', target.queueFirstDropAtMs ?? 0, {
          limit: this.maxQueueEntries,
          limitKind: 'count',
          dropped: target.queueDroppedCount,
        }),
      });
    }
    if (target.lineOversizeDroppedCount > 0) {
      pending.push({
        kind: 'line',
        marker: createTruncationMarker('max_line_bytes', target.lineOversizeFirstDropAtMs ?? 0, {
          limit: this.maxLineBytes,
          limitKind: 'bytes',
          dropped: target.lineOversizeDroppedCount,
        }),
      });
    }
    if (target.lateSpansDroppedCount > 0) {
      pending.push({
        kind: 'late_spans',
        marker: createTruncationMarker('late_spans_dropped', target.lateSpansFirstDropAtMs ?? 0, {
          limit: this.maxOpenVisitBuckets,
          limitKind: 'count',
          dropped: target.lateSpansDroppedCount,
        }),
      });
    }

    for (const { kind, marker } of pending) {
      if (target.truncationsWritten >= MAX_SESSION_TRUNCATION_MARKERS) break;
      const line = `${JSON.stringify(marker)}\n`;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (target.bytesWritten + bytes > this.maxSessionBytes) break;

      if (
        this.lastQuotaEpoch !== this.storeQueue.epoch ||
        this.estimatedStoreBytes + bytes > this.maxStoreBytes
      ) {
        const room = await this.ensureMidSessionStoreQuota(target, bytes);
        if (!room) return;
      }

      await target.handle.write(line, null, 'utf8');
      target.bytesWritten += bytes;
      target.truncationsWritten += 1;
      this.estimatedStoreBytes += bytes;
      if (marker.atMs > target.maxOffsetMs) {
        target.maxOffsetMs = Math.min(marker.atMs, MAX_SESSION_DURATION_MS);
      }

      if (kind === 'queue') {
        target.queueDroppedCount = 0;
        target.queueFirstDropAtMs = null;
      } else if (kind === 'line') {
        target.lineOversizeDroppedCount = 0;
        target.lineOversizeFirstDropAtMs = null;
      } else {
        target.lateSpansDroppedCount = 0;
        target.lateSpansFirstDropAtMs = null;
      }
    }
  }

  private drainQueue(target: DiskSessionTarget): Promise<void> {
    if (target.drainPromise) return target.drainPromise;
    if (!target.initialized || this.pendingQueueLength(target) === 0) return Promise.resolve();

    target.draining = true;
    const promise = (async () => {
      let wroteCleanBatch = false;
      while (target.queueHead < target.queue.length) {
        const head = target.queue[target.queueHead]!;
        if (head.kind === 'line') {
          let batch = '';
          let batchBytes = 0;
          while (target.queueHead < target.queue.length && target.queue[target.queueHead]!.kind === 'line') {
            const next = target.queue[target.queueHead]! as Extract<WriteTask, { kind: 'line' }>;
            target.queueHead += 1;
            target.queueBytes = Math.max(0, target.queueBytes - next.bytes);
            batch += next.line;
            batchBytes += next.bytes;
            if (batchBytes >= WRITE_BATCH_TARGET_BYTES) break;
          }
          this.compactQueueIfNeeded(target);
          if (target.abortedStoreFull || target.failed || !target.handle) continue;

          if (
            this.lastQuotaEpoch !== this.storeQueue.epoch ||
            this.estimatedStoreBytes + batchBytes > this.maxStoreBytes
          ) {
            const room = await this.ensureMidSessionStoreQuota(target, batchBytes);
            if (!room) return;
          }

          await target.handle.write(batch, null, 'utf8');
          this.estimatedStoreBytes += batchBytes;
          wroteCleanBatch = true;
          if (this.pendingQueueLength(target) < this.maxQueueEntries) {
            await this.writePendingAggregatedMarkers(target);
          }
          continue;
        }

        target.queueHead += 1;
        this.compactQueueIfNeeded(target);
        if (head.kind === 'meta') {
          if (target.abortedStoreFull || target.failed) continue;
          await writeAtomicJsonFile(target.metaPath, head.header);
          continue;
        }

        if (head.kind === 'finish') {
          await this.writePendingAggregatedMarkers(target);
          await target.handle?.close().catch(() => undefined);
          target.handle = null;
          if (!target.abortedStoreFull && !target.failed && target.lineReplacements.length > 0) {
            const bytes = await replaceJsonlLines(
              target.jsonlPath,
              target.lineReplacements,
              this.maxSessionBytes,
            );
            if (bytes !== null) target.bytesWritten = bytes;
          }
          if (!target.abortedStoreFull && !target.failed) {
            const finalized: RecordedSessionHeader = {
              ...head.header,
              ...(head.header.status === 'complete'
                ? {
                    endedAt: Math.ceil(
                      Math.max(
                        head.header.startedAt + Math.ceil(target.maxOffsetMs),
                        head.header.endedAt ?? head.header.startedAt,
                      ),
                    ),
                  }
                : {}),
            };
            target.header = finalized;
            await writeAtomicJsonFile(target.metaPath, finalized);
          }
          target.resolveFinish?.();
        }
      }
      this.compactQueueIfNeeded(target);

      // Clear rate-limited queue-overflow notice once the session stays alive and writes cleanly after recovery.
      if (
        wroteCleanBatch &&
        !target.finished &&
        !target.failed &&
        target.queueDroppedCount === 0 &&
        target.overflowAwaitingHealthyDrain &&
        this.currentNotice?.code === 'reports_write_error'
      ) {
        target.overflowAwaitingHealthyDrain = false;
        target.queueOverflowNoticeSent = false;
        this.currentNotice = null;
      }
    })()
      .catch((error: unknown) => {
        this.failTarget(target, error);
      })
      .finally(() => {
        target.draining = false;
        target.drainPromise = null;
        if (this.pendingQueueLength(target) > 0 && !target.failed) {
          this.scheduleDrain(target);
        }
      });

    target.drainPromise = promise;
    return promise;
  }

  private async ensureStoreQuota(
    neededCount: number,
    neededBytes: number,
    excludeId?: string,
  ): Promise<boolean> {
    const scan = await scanStoredSessions(this.dir, excludeId);
    let remainingCount = scan.totalCount;
    let remainingBytes = scan.totalBytes;

    for (const entry of scan.sessions) {
      const countOk = remainingCount + neededCount <= this.maxStoredSessions;
      const bytesOk = remainingBytes + neededBytes <= this.maxStoreBytes;
      if (countOk && bytesOk) break;
      if (entry.kept) continue;

      await rm(path.join(this.dir, `${entry.id}.jsonl`), { force: true });
      await rm(path.join(this.dir, `${entry.id}.meta.json`), { force: true });
      await unlinkRegularFileIfPresent(path.join(this.dir, `${entry.id}${IMPORT_MARKER_SUFFIX}`));
      remainingCount -= 1;
      remainingBytes = Math.max(0, remainingBytes - entry.sizeBytes);
    }
    await cleanupOrphanImportMarkers(this.dir, excludeId ? new Set([excludeId]) : undefined);

    this.estimatedStoreBytes = remainingBytes + (excludeId ? neededBytes : 0);
    this.lastQuotaEpoch = this.storeQueue.epoch;
    return (
      remainingCount + neededCount <= this.maxStoredSessions &&
      remainingBytes + neededBytes <= this.maxStoreBytes
    );
  }

  private async initializeRecording(
    target: DiskSessionTarget,
    headerLine: string,
    headerBytes: number,
    priorNotice: RecorderNotice | null,
  ): Promise<void> {
    if (target.failed || target.abortedStoreFull) return;

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(this.dir);
    if (!dirInfo.isDirectory()) {
      throw new Error(`Reports sessions path ${this.dir} is not a real directory`);
    }

    const estimatedInitialBytes = headerBytes + 512;
    const hasQuota = await this.ensureStoreQuota(1, estimatedInitialBytes);
    if (!hasQuota) {
      await this.abortStoreFull(target, false);
      return;
    }

    const handle = await openExclusiveJsonlFile(target.jsonlPath);
    if (target.failed || target.abortedStoreFull) {
      await handle.close().catch(() => undefined);
      return;
    }
    target.handle = handle;
    await handle.write(headerLine, null, 'utf8');
    await writeAtomicJsonFile(target.metaPath, target.header);
    const metaBytes = Buffer.byteLength(JSON.stringify(target.header), 'utf8') + 1;
    this.estimatedStoreBytes += headerBytes + metaBytes;
    if (
      priorNotice !== null &&
      this.currentNotice === priorNotice &&
      (priorNotice.code === 'reports_store_full' || priorNotice.code === 'reports_write_error')
    ) {
      this.currentNotice = null;
    }

    target.initialized = true;
    this.scheduleDrain(target);
  }

  private async ensureMidSessionStoreQuota(
    target: DiskSessionTarget,
    incomingBytes: number,
  ): Promise<boolean> {
    const resolved = await this.enqueueStoreOp(async () => {
      const scan = await scanStoredSessions(this.dir, target.id);
      const activeStat = await stat(target.jsonlPath).catch(() => null);
      const activeMetaStat = await stat(target.metaPath).catch(() => null);
      const activeBytes = (activeStat?.size ?? 0) + (activeMetaStat?.size ?? 0);
      let otherBytes = scan.totalBytes;

      for (const entry of scan.sessions) {
        if (otherBytes + activeBytes + incomingBytes <= this.maxStoreBytes) break;
        if (entry.kept) continue;
        await rm(path.join(this.dir, `${entry.id}.jsonl`), { force: true });
        await rm(path.join(this.dir, `${entry.id}.meta.json`), { force: true });
        await unlinkRegularFileIfPresent(path.join(this.dir, `${entry.id}${IMPORT_MARKER_SUFFIX}`));
        otherBytes = Math.max(0, otherBytes - entry.sizeBytes);
      }
      await cleanupOrphanImportMarkers(this.dir, new Set([target.id]));

      this.estimatedStoreBytes = otherBytes + activeBytes;
      this.lastQuotaEpoch = this.storeQueue.epoch;
      return otherBytes + activeBytes + incomingBytes <= this.maxStoreBytes;
    });

    if (!resolved) {
      if (target.handle && !target.bytesCapped) {
        const atMs = clampOffsetMs(target.maxOffsetMs);
        const marker = createTruncationMarker('store_full_kept_sessions', atMs, {
          limit: this.maxStoreBytes,
          limitKind: 'bytes',
        });
        const markerLine = `${JSON.stringify(marker)}\n`;
        const markerBytes = Buffer.byteLength(markerLine, 'utf8');
        if (target.bytesWritten + markerBytes <= this.maxSessionBytes) {
          await target.handle.write(markerLine, null, 'utf8').catch(() => undefined);
          target.bytesWritten += markerBytes;
          if (atMs > target.maxOffsetMs) target.maxOffsetMs = atMs;
        }
      }
      await this.abortStoreFull(target, true);
    }
    return resolved;
  }

  private async abortStoreFull(target: DiskSessionTarget, finalizeExistingFile: boolean): Promise<void> {
    if (target.abortedStoreFull) return;
    target.abortedStoreFull = true;
    this.trackPendingFinish(target);
    target.onStopOrAbort();
    this.clearQueue(target);

    if (finalizeExistingFile) {
      const endedAt = Math.ceil(
        Math.max(
          target.header.startedAt + Math.ceil(target.maxOffsetMs),
          this.now(),
          target.header.startedAt,
        ),
      );
      const completed: RecordedSessionHeader = {
        ...target.header,
        status: 'complete',
        endedAt,
      };
      target.header = completed;
      await target.handle?.close().catch(() => undefined);
      target.handle = null;
      await writeAtomicJsonFile(target.metaPath, completed).catch(() => undefined);
    }
    target.finished = true;
    target.resolveFinish?.();

    this.surfaceNotice('reports_store_full', STORE_FULL_NOTICE_MESSAGE);
  }

  failTarget(target: DiskSessionTarget, error: unknown): void {
    if (target.failed) return;
    target.failed = true;
    this.trackPendingFinish(target);
    target.onStopOrAbort();
    this.clearQueue(target);
    const handle = target.handle;
    target.handle = null;
    target.finished = true;
    const finish = () => target.resolveFinish?.();
    if (handle) {
      void handle
        .close()
        .catch(() => undefined)
        .finally(finish);
    } else {
      finish();
    }

    const detail = errorMessage(error);
    this.surfaceNotice(
      'reports_write_error',
      formatRecorderErrorNotice('Session recording stopped due to a write error', error),
      `Session recording stopped due to a write error: ${detail}`,
    );
  }
}
