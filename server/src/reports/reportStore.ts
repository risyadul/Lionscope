/**
 * Atomic, cross-port persistent store for saved Profiling Report snapshots (`ReportSnapshotV1`).
 *
 * Layout under `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/` (mode `0o700`):
 * - `<id>.json` (mode `0o600`): immutable JSON payload for one saved snapshot (`rpt_<epochMsBase36>_<8hex>`).
 * - `index.json` (mode `0o600`): derived `ReportListItem[]` index, auto-rebuilt if missing, corrupt,
 *   or out of sync with the directory's `rpt_*.json` files.
 *
 * Security & durability invariants:
 * - Every id is validated against `REPORT_ID_PATTERN` and checked for strict directory containment.
 * - Reads open files with `O_NOFOLLOW` on POSIX and verify `fstat().isFile()` to prevent symlink
 *   traversal and TOCTOU races; writes use exclusive `.tmp` files (`0o600`) + atomic `rename`.
 * - Enforces `MAX_SAVED_REPORTS` (50), `MAX_REPORTS_TOTAL_BYTES` (256 MiB), and `MAX_REPORT_BYTES`
 *   (16 MiB); returns `quota_exceeded` (HTTP 409) instead of silently evicting saved baselines.
 * - Serializes all mutations and index rebuilds through an in-process promise queue.
 */
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  MAX_REPORT_BYTES,
  MAX_REPORTS_TOTAL_BYTES,
  MAX_SAVED_REPORTS,
  parseReportSnapshot,
  parseReportSnapshotObject,
  REPORT_ID_PATTERN,
  REPORT_SCHEMA_VERSION,
  reportMetadataPatchSchema,
  type ReportListItem,
  type ReportMetadataPatch,
  type ReportSnapshotV1,
} from '@lionscope/protocol';
import { errorMessage, log } from '../log.ts';

const INDEX_FILENAME = 'index.json';
const INDEX_VERSION = 1 as const;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

export type ReportStoreErrorCode =
  | 'invalid_id'
  | 'not_found'
  | 'quota_exceeded'
  | 'payload_too_large'
  | 'invalid_report'
  | 'security_violation';

export class ReportStoreError extends Error {
  constructor(
    readonly code: ReportStoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ReportStoreError';
  }
}

export interface ReportStoreOptions {
  /** Override reports directory (defaults to `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports`). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  maxSavedReports?: number;
  maxTotalBytes?: number;
  maxReportBytes?: number;
  now?: () => number;
}

interface ReportIndexDocument {
  version: typeof INDEX_VERSION;
  reports: ReportListItem[];
}

export function defaultReportsDir(env: NodeJS.ProcessEnv = process.env): string {
  const stateDir = env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope');
  return path.join(stateDir, 'reports');
}

/** Generates a server-assigned, filename-safe report id matching `REPORT_ID_PATTERN`. */
export function generateReportId(nowMs: number = Date.now()): string {
  const epochPart = Math.max(0, Math.floor(nowMs)).toString(36);
  const randPart = randomBytes(4).toString('hex');
  return `rpt_${epochPart}_${randPart}`;
}

/** Builds a lightweight `ReportListItem` summary from a validated `ReportSnapshotV1` and its UTF-8 byte size. */
export function listItemFromSnapshot(snapshot: ReportSnapshotV1, sizeBytes: number): ReportListItem {
  return {
    id: snapshot.id,
    title: snapshot.title,
    notes: snapshot.notes,
    tags: [...snapshot.tags],
    schemaVersion: snapshot.schemaVersion,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    durationMs: snapshot.durationMs,
    ongoingAtCapture: snapshot.ongoingAtCapture,
    sizeBytes,
    packageName: snapshot.environment.packageName,
    deviceModel: snapshot.environment.deviceModel,
    deviceSerial: snapshot.environment.deviceSerial,
    apiLevel: snapshot.environment.apiLevel,
    isEmulator: snapshot.environment.isEmulator,
    deviceProtocolVersion: snapshot.environment.deviceProtocolVersion,
    frameSource: snapshot.environment.frameSource,
    kpis: {
      jankPercent: snapshot.aggregates.kpis.jankPercent,
      p90FrameMs: snapshot.aggregates.kpis.p90FrameMs,
      meanFps: snapshot.aggregates.kpis.meanFps,
      stallCount: snapshot.aggregates.kpis.stallCount,
      totalStallMs: snapshot.aggregates.kpis.totalStallMs,
      crashCount: snapshot.aggregates.kpis.crashCount,
      visitCount: snapshot.aggregates.kpis.visitCount,
      httpCount: snapshot.aggregates.kpis.httpCount,
      peakPssMb: snapshot.aggregates.kpis.peakPssMb,
    },
  };
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function sortListItems(items: readonly ReportListItem[]): ReportListItem[] {
  return [...items].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

function isValidIndexItem(value: unknown): value is ReportListItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || !REPORT_ID_PATTERN.test(item.id)) return false;
  if (item.schemaVersion !== REPORT_SCHEMA_VERSION) return false;
  if (typeof item.title !== 'string' || typeof item.notes !== 'string') return false;
  if (!Array.isArray(item.tags) || !item.tags.every((t) => typeof t === 'string')) return false;
  if (
    typeof item.createdAt !== 'number' ||
    typeof item.updatedAt !== 'number' ||
    typeof item.durationMs !== 'number' ||
    typeof item.sizeBytes !== 'number' ||
    typeof item.ongoingAtCapture !== 'boolean' ||
    typeof item.packageName !== 'string' ||
    typeof item.deviceSerial !== 'string' ||
    typeof item.isEmulator !== 'boolean' ||
    typeof item.frameSource !== 'string'
  ) {
    return false;
  }
  return typeof item.kpis === 'object' && item.kpis !== null && !Array.isArray(item.kpis);
}

export class ReportStore {
  readonly dir: string;
  readonly maxSavedReports: number;
  readonly maxTotalBytes: number;
  readonly maxReportBytes: number;
  private readonly now: () => number;
  /** Serializes mutating operations and index rebuilds. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ReportStoreOptions = {}) {
    this.dir = path.resolve(options.dir ?? defaultReportsDir(options.env));
    this.maxSavedReports = options.maxSavedReports ?? MAX_SAVED_REPORTS;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_REPORTS_TOTAL_BYTES;
    this.maxReportBytes = options.maxReportBytes ?? MAX_REPORT_BYTES;
    this.now = options.now ?? Date.now;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn, fn);
    this.queue = task.catch(() => undefined);
    return task;
  }

  private assertValidId(id: string): void {
    if (!REPORT_ID_PATTERN.test(id)) {
      throw new ReportStoreError('invalid_id', `Invalid report id "${id}"`);
    }
  }

  private resolveContainedPath(filename: string): string {
    const resolved = path.resolve(this.dir, filename);
    const relative = path.relative(this.dir, resolved);
    if (relative !== filename || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new ReportStoreError('security_violation', 'Path escapes reports directory');
    }
    return resolved;
  }

  private reportPath(id: string): string {
    this.assertValidId(id);
    return this.resolveContainedPath(`${id}.json`);
  }

  private indexPath(): string {
    return this.resolveContainedPath(INDEX_FILENAME);
  }

  /** Ensures `this.dir` exists with mode `0o700` and is a real directory (not a symlink). */
  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ReportStoreError('security_violation', 'Reports path must be a regular directory');
    }
    try {
      await chmod(this.dir, 0o700);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
  }

  /** Verifies `this.dir` if present; returns false when the directory does not exist yet. */
  private async checkDirExists(): Promise<boolean> {
    try {
      const stat = await lstat(this.dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new ReportStoreError('security_violation', 'Reports path must be a regular directory');
      }
      return true;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return false;
      throw error;
    }
  }

  /**
   * Opens a file securely with `O_NOFOLLOW`, confirms it is a regular file within `maxBytes`,
   * and returns its UTF-8 content and exact byte length.
   */
  private async readSecureFile(
    filePath: string,
    maxBytes: number,
  ): Promise<{ content: string; sizeBytes: number }> {
    let handle;
    try {
      handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        throw new ReportStoreError('not_found', 'Report not found');
      }
      if (isErrno(error, 'ELOOP') || isErrno(error, 'EMLINK')) {
        throw new ReportStoreError('security_violation', 'Symlink rejected in reports directory', {
          cause: error,
        });
      }
      throw error;
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new ReportStoreError('security_violation', 'Report path is not a regular file');
      }
      if (stat.size > maxBytes) {
        throw new ReportStoreError(
          'payload_too_large',
          `Report file exceeds maximum size of ${maxBytes} bytes`,
        );
      }
      const buffer = await handle.readFile();
      if (buffer.byteLength > maxBytes) {
        throw new ReportStoreError(
          'payload_too_large',
          `Report file exceeds maximum size of ${maxBytes} bytes`,
        );
      }
      return { content: buffer.toString('utf8'), sizeBytes: buffer.byteLength };
    } finally {
      await handle.close();
    }
  }

  /** Atomically writes `content` to `filePath` (`0o600`) via an exclusive `.tmp` sibling + `rename`. */
  private async writeAtomicFile(filePath: string, content: string): Promise<number> {
    // Reject replacing a symlink already sitting at `filePath`.
    try {
      const existing = await lstat(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new ReportStoreError('security_violation', 'Refusing to overwrite non-regular report file');
      }
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }

    const bytes = Buffer.from(content, 'utf8');
    const tmpPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(
        tmpPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      await handle.writeFile(bytes);
      await handle.close();
      handle = undefined;
      await rename(tmpPath, filePath);
      return bytes.byteLength;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  /** Scans all regular `rpt_*.json` files in `this.dir` and maps each id to its exact byte size. */
  private async scanReportFiles(): Promise<Map<string, number>> {
    const entries = await readdir(this.dir, { withFileTypes: true });
    const files = new Map<string, number>();
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith('.json') || entry.name === INDEX_FILENAME) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (!REPORT_ID_PATTERN.test(id)) continue;
      try {
        const stat = await lstat(this.resolveContainedPath(entry.name));
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        files.set(id, stat.size);
      } catch {
        // Ignore files removed concurrently.
      }
    }
    return files;
  }

  private async tryReadSyncedIndex(diskFiles: ReadonlyMap<string, number>): Promise<ReportListItem[] | null> {
    try {
      const { content } = await this.readSecureFile(this.indexPath(), MAX_INDEX_BYTES);
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const doc = parsed as Record<string, unknown>;
      if (doc.version !== INDEX_VERSION || !Array.isArray(doc.reports)) return null;
      if (doc.reports.length !== diskFiles.size) return null;
      const items: ReportListItem[] = [];
      const seen = new Set<string>();
      for (const raw of doc.reports) {
        if (!isValidIndexItem(raw)) return null;
        if (seen.has(raw.id)) return null;
        const diskSize = diskFiles.get(raw.id);
        if (diskSize === undefined || diskSize !== raw.sizeBytes) return null;
        seen.add(raw.id);
        items.push(raw);
      }
      return sortListItems(items);
    } catch {
      return null;
    }
  }

  private async writeIndex(items: readonly ReportListItem[]): Promise<void> {
    const doc: ReportIndexDocument = {
      version: INDEX_VERSION,
      reports: sortListItems(items),
    };
    await this.writeAtomicFile(this.indexPath(), JSON.stringify(doc));
  }

  /** Loads `index.json`, rebuilding it from disk if missing, corrupt, or out-of-sync. */
  private async loadOrRebuildIndex(): Promise<ReportListItem[]> {
    const exists = await this.checkDirExists();
    if (!exists) return [];

    const diskFiles = await this.scanReportFiles();
    const synced = await this.tryReadSyncedIndex(diskFiles);
    if (synced !== null) return synced;

    const rebuilt: ReportListItem[] = [];
    for (const id of diskFiles.keys()) {
      try {
        const filePath = this.reportPath(id);
        const { content, sizeBytes } = await this.readSecureFile(filePath, this.maxReportBytes);
        const parsed = parseReportSnapshot(content);
        if (!parsed.ok) {
          log.warn(`Reports: skipping invalid report file ${id}.json during index rebuild: ${parsed.error}`);
          continue;
        }
        if (parsed.value.id !== id) {
          log.warn(
            `Reports: skipping report file ${id}.json with mismatched internal id "${parsed.value.id}"`,
          );
          continue;
        }
        rebuilt.push(listItemFromSnapshot(parsed.value, sizeBytes));
      } catch (error) {
        log.warn(`Reports: skipping unreadable report file ${id}.json: ${errorMessage(error)}`);
      }
    }

    const sorted = sortListItems(rebuilt);
    try {
      await this.writeIndex(sorted);
    } catch (error) {
      log.warn(`Reports: failed to persist rebuilt index.json: ${errorMessage(error)}`);
    }
    return sorted;
  }

  /** Lists saved reports newest-first, auto-rebuilding `index.json` if missing/corrupt/out-of-sync. */
  async list(): Promise<ReportListItem[]> {
    return this.enqueue(() => this.loadOrRebuildIndex());
  }

  /** Reads and validates one saved report snapshot by server-assigned `id`. */
  async get(id: string): Promise<ReportSnapshotV1> {
    const { snapshot } = await this.getWithRaw(id);
    return snapshot;
  }

  /** Reads one saved report snapshot along with its raw UTF-8 JSON and exact byte size (for export). */
  async getWithRaw(id: string): Promise<{ snapshot: ReportSnapshotV1; rawJson: string; sizeBytes: number }> {
    const filePath = this.reportPath(id);
    const exists = await this.checkDirExists();
    if (!exists) {
      throw new ReportStoreError('not_found', `Report "${id}" not found`);
    }
    const { content, sizeBytes } = await this.readSecureFile(filePath, this.maxReportBytes);
    const parsed = parseReportSnapshot(content);
    if (!parsed.ok) {
      throw new ReportStoreError('invalid_report', `Stored report "${id}" is invalid: ${parsed.error}`);
    }
    if (parsed.value.id !== id) {
      throw new ReportStoreError('invalid_report', `Stored report "${id}" has mismatched internal id`);
    }
    return { snapshot: parsed.value, rawJson: content, sizeBytes };
  }

  /**
   * Validates and persists a new `ReportSnapshotV1` with a server-assigned id.
   * Enforces `maxReportBytes`, `maxSavedReports`, and `maxTotalBytes` (never silently evicts).
   */
  async save(
    snapshot: ReportSnapshotV1,
  ): Promise<{ item: ReportListItem; snapshot: ReportSnapshotV1; sizeBytes: number }> {
    return this.enqueue(async () => {
      this.assertValidId(snapshot.id);
      const validated = parseReportSnapshotObject(snapshot);
      if (!validated.ok) {
        throw new ReportStoreError('invalid_report', validated.error);
      }
      const canonical = validated.value;
      const json = JSON.stringify(canonical);
      const sizeBytes = Buffer.byteLength(json, 'utf8');
      if (sizeBytes > this.maxReportBytes) {
        throw new ReportStoreError(
          'payload_too_large',
          `Report size (${sizeBytes} bytes) exceeds maximum of ${this.maxReportBytes} bytes`,
        );
      }

      const existing = await this.loadOrRebuildIndex();
      if (existing.some((item) => item.id === canonical.id)) {
        throw new ReportStoreError('quota_exceeded', `Report id "${canonical.id}" already exists`);
      }
      if (existing.length >= this.maxSavedReports) {
        throw new ReportStoreError(
          'quota_exceeded',
          `Saved report limit (${this.maxSavedReports}) reached. Delete an older report before saving a new one.`,
        );
      }
      const currentTotalBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (currentTotalBytes + sizeBytes > this.maxTotalBytes) {
        const limitMiB = Math.round(this.maxTotalBytes / (1024 * 1024));
        throw new ReportStoreError(
          'quota_exceeded',
          `Saved report storage limit (${limitMiB} MiB) exceeded. Delete an older report before saving a new one.`,
        );
      }

      await this.ensureDir();
      const filePath = this.reportPath(canonical.id);
      await this.writeAtomicFile(filePath, json);

      const item = listItemFromSnapshot(canonical, sizeBytes);
      await this.writeIndex([item, ...existing]);
      return { item, snapshot: canonical, sizeBytes };
    });
  }

  /** Updates editable metadata (`title`, `notes`, `tags`) on an existing saved report. */
  async updateMetadata(
    id: string,
    patch: ReportMetadataPatch,
  ): Promise<{ item: ReportListItem; snapshot: ReportSnapshotV1 }> {
    return this.enqueue(async () => {
      this.assertValidId(id);
      const parsedPatch = reportMetadataPatchSchema.safeParse(patch);
      if (!parsedPatch.success) {
        throw new ReportStoreError(
          'invalid_report',
          parsedPatch.error.issues.map((i) => i.message).join('; '),
        );
      }
      const exists = await this.checkDirExists();
      if (!exists) {
        throw new ReportStoreError('not_found', `Report "${id}" not found`);
      }

      const filePath = this.reportPath(id);
      const { content } = await this.readSecureFile(filePath, this.maxReportBytes);
      const parsed = parseReportSnapshot(content);
      if (!parsed.ok) {
        throw new ReportStoreError('invalid_report', `Stored report "${id}" is invalid: ${parsed.error}`);
      }

      const updated: ReportSnapshotV1 = {
        ...parsed.value,
        ...(parsedPatch.data.title !== undefined ? { title: parsedPatch.data.title } : {}),
        ...(parsedPatch.data.notes !== undefined ? { notes: parsedPatch.data.notes } : {}),
        ...(parsedPatch.data.tags !== undefined ? { tags: [...parsedPatch.data.tags] } : {}),
        updatedAt: Math.max(parsed.value.createdAt, Math.trunc(this.now())),
      };

      const revalidated = parseReportSnapshotObject(updated);
      if (!revalidated.ok) {
        throw new ReportStoreError('invalid_report', revalidated.error);
      }

      const json = JSON.stringify(revalidated.value);
      const newSize = Buffer.byteLength(json, 'utf8');
      if (newSize > this.maxReportBytes) {
        throw new ReportStoreError(
          'payload_too_large',
          `Updated report exceeds maximum size of ${this.maxReportBytes} bytes`,
        );
      }

      const existing = await this.loadOrRebuildIndex();
      const otherTotalBytes = existing
        .filter((item) => item.id !== id)
        .reduce((sum, item) => sum + item.sizeBytes, 0);
      if (otherTotalBytes + newSize > this.maxTotalBytes) {
        const limitMiB = Math.round(this.maxTotalBytes / (1024 * 1024));
        throw new ReportStoreError(
          'quota_exceeded',
          `Saved report storage limit (${limitMiB} MiB) exceeded.`,
        );
      }

      await this.writeAtomicFile(filePath, json);
      const item = listItemFromSnapshot(revalidated.value, newSize);
      const nextIndex = [item, ...existing.filter((entry) => entry.id !== id)];
      await this.writeIndex(nextIndex);
      return { item, snapshot: revalidated.value };
    });
  }

  /** Deletes one saved report file and updates `index.json`. */
  async delete(id: string): Promise<void> {
    return this.enqueue(async () => {
      const filePath = this.reportPath(id);
      const exists = await this.checkDirExists();
      if (!exists) {
        throw new ReportStoreError('not_found', `Report "${id}" not found`);
      }

      let stat;
      try {
        stat = await lstat(filePath);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          throw new ReportStoreError('not_found', `Report "${id}" not found`);
        }
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new ReportStoreError('security_violation', 'Refusing to delete non-regular report file');
      }

      await unlink(filePath);
      const existing = await this.loadOrRebuildIndex();
      await this.writeIndex(existing.filter((entry) => entry.id !== id));
    });
  }
}
