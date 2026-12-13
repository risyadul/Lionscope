import { stat, rm, mkdir, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_STORED_SESSIONS,
  MAX_STORE_BYTES,
  createTruncationMarker,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import { clampOffsetMs } from './recordBuilders.ts';
import {
  openExclusiveJsonlFile,
  recoverInterruptedSessions,
  scanStoredSessions,
  writeAtomicJsonFile,
  type RecoverInterruptedResult,
} from './sessionFiles.ts';

export type RecorderNoticeCode = 'reports_store_full' | 'reports_write_error';

export interface RecorderNotice {
  code: RecorderNoticeCode;
  message: string;
  at: number;
}

export type WriteTask =
  | { kind: 'line'; line: string; bytes: number }
  | { kind: 'meta'; header: RecordedSessionHeader }
  | { kind: 'finish'; header: RecordedSessionHeader };

export interface DiskSessionTarget {
  readonly id: string;
  readonly jsonlPath: string;
  readonly metaPath: string;
  header: RecordedSessionHeader;
  bytesWritten: number;
  maxOffsetMs: number;
  bytesCapped: boolean;
  initialized: boolean;
  failed: boolean;
  abortedStoreFull: boolean;
  finished: boolean;
  handle: FileHandle | null;
  readonly queue: WriteTask[];
  queueBytes: number;
  draining: boolean;
  drainPromise: Promise<void> | null;
  resolveFinish: (() => void) | null;
  finishPromise: Promise<void>;
  onStopOrAbort: () => void;
}

const STORE_FULL_NOTICE_MESSAGE =
  'Automatic session recording stopped: kept sessions fill the Reports store (30 sessions / 256 MiB limit). Unkeep or delete old sessions to resume recording.';

export interface SessionWriterOptions {
  dir: string;
  now: () => number;
  maxSessionBytes: number;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxQueueEntries: number;
  maxQueueBytes: number;
  onNotice?: (notice: RecorderNotice) => void;
}

/**
 * Owns serialized store quota checks, oldest-unkept session eviction, atomic `.meta.json` writes,
 * bounded async JSONL line batching, and surfaced write/store-full notices.
 */
export class SessionWriter {
  readonly dir: string;
  readonly maxStoredSessions: number;
  readonly maxStoreBytes: number;
  private readonly now: () => number;
  private readonly maxSessionBytes: number;
  private readonly maxQueueEntries: number;
  private readonly maxQueueBytes: number;
  private readonly onNoticeCallback: ((notice: RecorderNotice) => void) | undefined;

  private currentNotice: RecorderNotice | null = null;
  private estimatedStoreBytes = 0;
  private storeOps: Promise<void> = Promise.resolve();
  private readonly pendingFinishes = new Set<Promise<void>>();
  private readonly trackedFinishes = new WeakSet<Promise<void>>();

  constructor(options: SessionWriterOptions) {
    this.dir = options.dir;
    this.now = options.now;
    this.maxSessionBytes = options.maxSessionBytes;
    this.maxStoredSessions = options.maxStoredSessions ?? MAX_STORED_SESSIONS;
    this.maxStoreBytes = options.maxStoreBytes ?? MAX_STORE_BYTES;
    this.maxQueueEntries = options.maxQueueEntries;
    this.maxQueueBytes = options.maxQueueBytes;
    this.onNoticeCallback = options.onNotice;
  }

  get notice(): RecorderNotice | null {
    return this.currentNotice;
  }

  recoverInterrupted(): Promise<RecoverInterruptedResult> {
    let result: RecoverInterruptedResult = { recoveredIds: [], removedTempFiles: 0 };
    const op = this.storeOps.then(async () => {
      result = await recoverInterruptedSessions(this.dir);
    });
    this.storeOps = op.catch((error: unknown) => {
      log.warn(`Reports recovery failed: ${errorMessage(error)}`);
    });
    return op.then(() => result);
  }

  startDiskSession(target: DiskSessionTarget, headerLine: string, headerBytes: number): void {
    this.storeOps = this.storeOps
      .then(() => this.initializeRecording(target, headerLine, headerBytes))
      .catch((error: unknown) => {
        this.failTarget(target, error);
      });
  }

  async flush(activeTarget: DiskSessionTarget | null): Promise<void> {
    await this.storeOps.catch(() => undefined);
    if (activeTarget) {
      await this.drainQueue(activeTarget);
    }
    if (this.pendingFinishes.size > 0) {
      await Promise.all([...this.pendingFinishes]);
    }
  }

  waitAllSettled(): Promise<void> {
    return Promise.all([this.storeOps.catch(() => undefined), ...this.pendingFinishes]).then(() => undefined);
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
      this.storeOps = this.storeOps
        .then(() => this.drainQueue(target))
        .catch((error: unknown) => this.failTarget(target, error))
        .finally(() => target.resolveFinish?.());
    }
  }

  enqueueTask(target: DiskSessionTarget, task: WriteTask): boolean {
    if (target.failed || target.abortedStoreFull) return false;

    if (task.kind === 'line') {
      if (
        target.queue.length >= this.maxQueueEntries ||
        target.queueBytes + task.bytes > this.maxQueueBytes
      ) {
        this.surfaceNotice(
          'reports_write_error',
          'Session recorder write queue full; dropping a record to avoid blocking profiling.',
        );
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

  surfaceNotice(code: RecorderNoticeCode, message: string): void {
    log.warn(message);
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
    if (!target.initialized || target.draining || target.queue.length === 0) return;
    void this.drainQueue(target);
  }

  private drainQueue(target: DiskSessionTarget): Promise<void> {
    if (target.drainPromise) return target.drainPromise;
    if (!target.initialized || target.queue.length === 0) return Promise.resolve();

    target.draining = true;
    const promise = (async () => {
      while (target.queue.length > 0) {
        const head = target.queue[0]!;
        if (head.kind === 'line') {
          let batch = '';
          let batchBytes = 0;
          while (target.queue.length > 0 && target.queue[0]!.kind === 'line') {
            const next = target.queue.shift() as Extract<WriteTask, { kind: 'line' }>;
            target.queueBytes = Math.max(0, target.queueBytes - next.bytes);
            batch += next.line;
            batchBytes += next.bytes;
            if (batchBytes >= 64 * 1024) break;
          }
          if (target.abortedStoreFull || target.failed || !target.handle) continue;

          if (this.estimatedStoreBytes + batchBytes > this.maxStoreBytes) {
            const room = await this.ensureMidSessionStoreQuota(target, batchBytes);
            if (!room) return;
          }

          await target.handle.write(batch, null, 'utf8');
          this.estimatedStoreBytes += batchBytes;
          continue;
        }

        target.queue.shift();
        if (head.kind === 'meta') {
          if (target.abortedStoreFull || target.failed) continue;
          await writeAtomicJsonFile(target.metaPath, head.header);
          continue;
        }

        if (head.kind === 'finish') {
          await target.handle?.close().catch(() => undefined);
          target.handle = null;
          if (!target.abortedStoreFull && !target.failed) {
            await writeAtomicJsonFile(target.metaPath, head.header);
          }
          target.resolveFinish?.();
        }
      }
    })()
      .catch((error: unknown) => {
        this.failTarget(target, error);
      })
      .finally(() => {
        target.draining = false;
        target.drainPromise = null;
        if (target.queue.length > 0 && !target.failed) {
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
      remainingCount -= 1;
      remainingBytes = Math.max(0, remainingBytes - entry.sizeBytes);
    }

    this.estimatedStoreBytes = remainingBytes + (excludeId ? neededBytes : 0);
    return (
      remainingCount + neededCount <= this.maxStoredSessions &&
      remainingBytes + neededBytes <= this.maxStoreBytes
    );
  }

  private async initializeRecording(
    target: DiskSessionTarget,
    headerLine: string,
    headerBytes: number,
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
    target.handle = handle;
    await handle.write(headerLine, null, 'utf8');
    await writeAtomicJsonFile(target.metaPath, target.header);
    const metaBytes = Buffer.byteLength(JSON.stringify(target.header), 'utf8') + 1;
    this.estimatedStoreBytes += headerBytes + metaBytes;
    if (this.currentNotice?.code === 'reports_store_full') {
      this.currentNotice = null;
    }

    target.initialized = true;
    this.scheduleDrain(target);
  }

  private async ensureMidSessionStoreQuota(
    target: DiskSessionTarget,
    incomingBytes: number,
  ): Promise<boolean> {
    let resolved = false;
    const op = this.storeOps.then(async () => {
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
        otherBytes = Math.max(0, otherBytes - entry.sizeBytes);
      }

      this.estimatedStoreBytes = otherBytes + activeBytes;
      resolved = otherBytes + activeBytes + incomingBytes <= this.maxStoreBytes;
    });
    this.storeOps = op.catch(() => undefined);
    await op;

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
    target.queue.length = 0;
    target.queueBytes = 0;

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
    target.queue.length = 0;
    target.queueBytes = 0;
    void target.handle?.close().catch(() => undefined);
    target.handle = null;
    target.finished = true;
    target.resolveFinish?.();

    const detail = errorMessage(error);
    this.surfaceNotice('reports_write_error', `Session recording stopped due to a write error: ${detail}`);
  }
}
