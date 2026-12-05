import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PerfettoApiSupport } from './apiSupport.ts';
import type { ParsedSystemTrace } from './queries.ts';

/** ADR 0005: SystemTraceStore keeps up to 3 captures and 256 MB on disk in a temp dir. */
export const MAX_SYSTEM_TRACES = 3;
export const MAX_SYSTEM_TRACES_DISK_BYTES = 256 * 1024 * 1024;

export type TraceParseStatus =
  'parsed' | 'trace_processor_unconfirmed' | 'trace_processor_unavailable' | 'parse_failed';

export type DeviceCleanupStatus = 'deleted' | 'shrunk' | 'failed';

export interface StoredSystemTrace {
  readonly id: string;
  readonly serial: string;
  readonly packageName: string;
  readonly pid: number | null;
  readonly apiLevel: number;
  readonly apiSupport: PerfettoApiSupport;
  readonly startedAt: number;
  readonly stoppedAt: number;
  readonly durationCapMs: number;
  readonly sizeBytes: number;
  /** Local `.pftrace` path in the private temp dir (retained for P2 export and deferred parsing). */
  readonly filePath: string;
  readonly deviceCleanup: DeviceCleanupStatus;
  parseStatus: TraceParseStatus;
  parseError?: string;
  parsed: ParsedSystemTrace | null;
}

export interface SystemTraceStoreOptions {
  maxTraces?: number;
  maxDiskBytes?: number;
  /** Optional base directory for temp trace storage (tests). */
  baseTmpDir?: string;
}

/**
 * Keeps up to 3 Perfetto system traces (≤ 256 MB total on disk) in a private mode-0700 temp directory,
 * evicting oldest captures and removing their files when limits are exceeded, on session reset, or close.
 */
export class SystemTraceStore {
  private readonly maxTraces: number;
  private readonly maxDiskBytes: number;
  private readonly baseTmpDir: string;
  private tempDir: string | null = null;
  private tempDirPromise: Promise<string> | null = null;
  private captures: StoredSystemTrace[] = [];
  private closed = false;

  constructor(options: SystemTraceStoreOptions = {}) {
    this.maxTraces = options.maxTraces ?? MAX_SYSTEM_TRACES;
    this.maxDiskBytes = options.maxDiskBytes ?? MAX_SYSTEM_TRACES_DISK_BYTES;
    this.baseTmpDir = options.baseTmpDir ?? tmpdir();
  }

  /** Lazily creates the private mode-0700 temp directory for `.pftrace` files. */
  async ensureTempDir(): Promise<string> {
    if (this.closed) throw new Error('SystemTraceStore is closed');
    if (this.tempDir) return this.tempDir;
    this.tempDirPromise ??= mkdtemp(path.join(this.baseTmpDir, 'lionscope-traces-')).then((dir) => {
      this.tempDir = dir;
      return dir;
    });
    return this.tempDirPromise;
  }

  /** Allocates a safe local file path for a capture id inside the private temp dir. */
  async traceFilePath(id: string): Promise<string> {
    const dir = await this.ensureTempDir();
    const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
    return path.join(dir, `${safeId}.pftrace`);
  }

  async add(record: StoredSystemTrace): Promise<void> {
    if (this.closed) {
      await rm(record.filePath, { force: true }).catch(() => undefined);
      return;
    }
    this.captures.push(record);
    await this.evictIfNeeded();
  }

  list(): StoredSystemTrace[] {
    return [...this.captures];
  }

  get(id: string): StoredSystemTrace | null {
    return this.captures.find((entry) => entry.id === id) ?? null;
  }

  get totalDiskBytes(): number {
    return this.captures.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  }

  async clear(): Promise<void> {
    const old = this.captures;
    this.captures = [];
    await Promise.all(old.map((entry) => rm(entry.filePath, { force: true }).catch(() => undefined)));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.clear();
    const dir = this.tempDir ?? (await this.tempDirPromise?.catch(() => null)) ?? null;
    this.tempDir = null;
    this.tempDirPromise = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async evictIfNeeded(): Promise<void> {
    const evicted: StoredSystemTrace[] = [];
    while (
      this.captures.length > this.maxTraces ||
      (this.captures.length > 1 && this.totalDiskBytes > this.maxDiskBytes)
    ) {
      const oldest = this.captures.shift();
      if (oldest) evicted.push(oldest);
    }
    if (evicted.length > 0) {
      await Promise.all(evicted.map((entry) => rm(entry.filePath, { force: true }).catch(() => undefined)));
    }
  }
}
