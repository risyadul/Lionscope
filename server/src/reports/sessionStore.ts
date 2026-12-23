/**
 * Atomic, cross-port persistent store for recorded profiling sessions (`RecordedSessionV1`, ADR 0006 §4 & §6).
 *
 * Layout under `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions/` (mode `0o700`):
 * - `<id>.jsonl` (mode `0o600`): append-only recorded facts written by `SessionRecorder` or imported via JSON.
 * - `<id>.meta.json` (mode `0o600`): atomic sidecar header carrying mutable `title` and `kept` state (strict 12 legacy keys).
 * - `<id>.import.json` (mode `0o600`): optional sidecar storing local `importedAt` timestamp so `.jsonl`/`.meta.json` stay downgrade-safe.
 *
 * Security & durability invariants (ported from closed PR #143 `server/src/reports/reportStore.ts`):
 * - Every id is validated against `isValidRecordedSessionId` (`RECORDED_SESSION_ID_PATTERN`) and checked for strict
 *   directory containment.
 * - Reads open files with `O_NOFOLLOW` on POSIX and verify `fstat().isFile()` to prevent symlink traversal and TOCTOU
 *   races; metadata/JSONL writes use exclusive `.tmp` files (`0o600`) + atomic `rename`.
 * - Never modifies or deletes the session currently recording (identified either by `activeSessionId()` or
 *   `status === 'recording'`); active sessions may only be read or exported.
 * - Serializes store mutations (`updateMetadata`, `delete`, `importSession`) through an in-process promise queue.
 */
import { randomBytes } from 'node:crypto';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_SESSION_BYTES,
  MAX_STORED_SESSIONS,
  MAX_STORE_BYTES,
  compactLatestDetails,
  isValidRecordedSessionId,
  parseRecordedSessionHeader,
  parseRecordedSessionJson,
  parseRecordedSessionJsonl,
  parseRecordedSessionMetaPatch,
  parseRecordedSessionObject,
  serializeRecordedSessionJsonl,
  type DetailVisitSlot,
  type RecordedDetailRecord,
  type RecordedPrivacyInfo,
  type RecordedSessionHeader,
  type RecordedSessionStatus,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import { generateRecordedSessionId } from './headerMetadata.ts';
import {
  IMPORT_MARKER_SUFFIX,
  MAX_IMPORT_MARKER_BYTES,
  cleanupOrphanImportMarkers,
  parseImportMarkerJson,
  serializeImportMarker,
} from './importMarker.ts';
import { redactRecordedSession } from './importRedaction.ts';
import { defaultReportsSessionsDir } from './recorderSettings.ts';
import { StoreMutationQueue } from './storeLock.ts';
import {
  SessionStoreError,
  assertValidSessionId,
  checkSecureSessionsDirExists,
  ensureSecureSessionsDir,
  inspectRegularSessionFile,
  isErrno,
  readSecureJsonlHeaderPeek,
  readSecureRegularFile,
  resolveContainedSessionPath,
  unlinkRegularFileIfPresent,
  writeAtomicRegularFile,
  type SessionStoreErrorCode,
} from './sessionStoreFiles.ts';

export { SessionStoreError, type SessionStoreErrorCode };

const MAX_META_BYTES = 64 * 1024;
/** Shortest id the schema accepts: an import is validated under it until the server id is known. */
const PREPARE_SESSION_ID = 'x';
/** Generated ids tried for an import before random fallbacks (as many again). */
const ID_ALLOCATION_ATTEMPTS = 8;

/** An import already parsed, validated, re-redacted and serialized, apart from its header line. */
interface PreparedImport {
  session: RecordedSessionV1;
  /** The JSONL records after the header line. */
  recordsText: string;
  recordsBytes: number;
}

export interface RecordedSessionStoreOptions {
  /** Override sessions directory (defaults to `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions`). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  /** Returns the currently recording session id, if any; never mutated/deleted except read/export. */
  activeSessionId?: () => string | null;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxSessionBytes?: number;
  storeQueue?: StoreMutationQueue;
  now?: () => number;
  /** Id generator for imports (tests); defaults to `generateRecordedSessionId`. */
  generateId?: (nowMs: number) => string;
}

export interface RecordedSessionListItem {
  id: string;
  title: string;
  status: RecordedSessionStatus;
  kept: boolean;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  sizeBytes: number;
  active: boolean;
  /** Present on imported copies so UI/API distinguish them from locally recorded sessions. */
  imported?: boolean;
  importedAt?: number | null;
  header: RecordedSessionHeader;
}

export interface RecordedSessionListResult {
  sessions: RecordedSessionListItem[];
  totalBytes: number;
  limits: {
    maxStoredSessions: number;
    maxStoreBytes: number;
    maxSessionBytes: number;
  };
}

export interface LoadedRecordedSession {
  session: RecordedSessionV1;
  sizeBytes: number;
  active: boolean;
  droppedTrailingLine: boolean;
}

export interface LoadedVisitDetail {
  sessionId: string;
  visit: RecordedVisitRecord;
  detail: RecordedDetailRecord;
  slots: DetailVisitSlot[];
  privacy: RecordedPrivacyInfo;
}

export interface ExportedRecordedSession {
  session: RecordedSessionV1;
  rawJson: string;
  sizeBytes: number;
}

export interface ImportedRecordedSession {
  item: RecordedSessionListItem;
  session: RecordedSessionV1;
  sizeBytes: number;
}

function sortSessionItems(items: readonly RecordedSessionListItem[]): RecordedSessionListItem[] {
  return [...items].sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
}

function stripImportedMarker(header: RecordedSessionHeader): RecordedSessionHeader {
  if (header.importedAt === undefined) return header;
  const { importedAt: _omitted, ...portable } = header;
  return portable;
}

function applyImportMarker(
  header: RecordedSessionHeader,
  importedAt: number | undefined,
): RecordedSessionHeader {
  if (importedAt === undefined) return header;
  return { ...header, importedAt };
}

function listItemFromHeader(
  header: RecordedSessionHeader,
  sizeBytes: number,
  active: boolean,
): RecordedSessionListItem {
  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs: header.endedAt !== null ? Math.max(0, header.endedAt - header.startedAt) : null,
    sizeBytes,
    active,
    ...(header.importedAt !== undefined ? { imported: true, importedAt: header.importedAt } : {}),
    header,
  };
}

export class RecordedSessionStore {
  readonly dir: string;
  readonly maxStoredSessions: number;
  readonly maxStoreBytes: number;
  readonly maxSessionBytes: number;
  private readonly getActiveSessionId: () => string | null;
  private readonly now: () => number;
  private readonly generateId: (nowMs: number) => string;
  /** Shared queue serializing mutating operations (`updateMetadata`, `delete`, `importSession`) with recorder eviction. */
  private readonly storeQueue: StoreMutationQueue;

  constructor(options: RecordedSessionStoreOptions = {}) {
    this.dir = path.resolve(options.dir ?? defaultReportsSessionsDir(options.env));
    this.maxStoredSessions = options.maxStoredSessions ?? MAX_STORED_SESSIONS;
    this.maxStoreBytes = options.maxStoreBytes ?? MAX_STORE_BYTES;
    this.maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES;
    this.getActiveSessionId = options.activeSessionId ?? (() => null);
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? generateRecordedSessionId;
    this.storeQueue = options.storeQueue ?? new StoreMutationQueue();
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    return this.storeQueue.run(fn);
  }

  private jsonlPath(id: string): string {
    assertValidSessionId(id);
    return resolveContainedSessionPath(this.dir, `${id}.jsonl`);
  }

  private metaPath(id: string): string {
    assertValidSessionId(id);
    return resolveContainedSessionPath(this.dir, `${id}.meta.json`);
  }

  private importMarkerPath(id: string): string {
    assertValidSessionId(id);
    return resolveContainedSessionPath(this.dir, `${id}${IMPORT_MARKER_SUFFIX}`);
  }

  private async tryLoadImportMarker(id: string): Promise<{
    importedAt: number | undefined;
    sizeBytes: number;
  }> {
    const importFile = this.importMarkerPath(id);
    try {
      const { content, sizeBytes } = await readSecureRegularFile(importFile, MAX_IMPORT_MARKER_BYTES);
      const importedAt = parseImportMarkerJson(content);
      return { importedAt: importedAt ?? undefined, sizeBytes };
    } catch (error) {
      if (error instanceof SessionStoreError && error.code === 'not_found') {
        return { importedAt: undefined, sizeBytes: 0 };
      }
      if (error instanceof SessionStoreError && error.code === 'payload_too_large') {
        const inspected = await inspectRegularSessionFile(
          importFile,
          'Non-regular file in sessions directory',
        );
        return { importedAt: undefined, sizeBytes: inspected.sizeBytes };
      }
      throw error;
    }
  }

  private async tryLoadMetaHeader(id: string): Promise<{
    header: RecordedSessionHeader | null;
    sizeBytes: number;
  }> {
    const metaFile = this.metaPath(id);
    try {
      const { content, sizeBytes } = await readSecureRegularFile(metaFile, MAX_META_BYTES);
      try {
        const parsed = parseRecordedSessionHeader(JSON.parse(content));
        if (!parsed.ok) return { header: null, sizeBytes };
        if (parsed.value.id !== id) {
          throw new SessionStoreError(
            'invalid_session',
            `Session sidecar "${id}.meta.json" has mismatched id "${parsed.value.id}"`,
          );
        }
        return { header: parsed.value, sizeBytes };
      } catch (error) {
        if (error instanceof SessionStoreError) throw error;
        return { header: null, sizeBytes };
      }
    } catch (error) {
      if (error instanceof SessionStoreError && error.code === 'not_found') {
        return { header: null, sizeBytes: 0 };
      }
      if (error instanceof SessionStoreError && error.code === 'payload_too_large') {
        const inspected = await inspectRegularSessionFile(metaFile, 'Non-regular file in sessions directory');
        return { header: null, sizeBytes: inspected.sizeBytes };
      }
      throw error;
    }
  }

  private async scanSessionItems(): Promise<RecordedSessionListItem[]> {
    if (!(await checkSecureSessionsDirExists(this.dir))) return [];

    const entries = await readdir(this.dir, { withFileTypes: true });
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || entry.name.endsWith('.tmp')) continue;
      if (entry.name.endsWith('.meta.json')) {
        const id = entry.name.slice(0, -'.meta.json'.length);
        if (isValidRecordedSessionId(id)) ids.add(id);
      } else if (entry.name.endsWith('.jsonl')) {
        const id = entry.name.slice(0, -'.jsonl'.length);
        if (isValidRecordedSessionId(id)) ids.add(id);
      }
    }

    const activeId = this.getActiveSessionId();
    const items: RecordedSessionListItem[] = [];

    for (const id of ids) {
      try {
        const jsonlFile = this.jsonlPath(id);
        const [jsonlInfo, meta, importMarker] = await Promise.all([
          inspectRegularSessionFile(jsonlFile, 'Non-regular file in sessions directory'),
          this.tryLoadMetaHeader(id),
          this.tryLoadImportMarker(id),
        ]);
        const baseHeader = meta.header ?? (await readSecureJsonlHeaderPeek(jsonlFile));
        if (!baseHeader || baseHeader.id !== id) continue;
        const effectiveHeader = applyImportMarker(baseHeader, importMarker.importedAt);
        items.push(
          listItemFromHeader(
            effectiveHeader,
            jsonlInfo.sizeBytes + meta.sizeBytes + importMarker.sizeBytes,
            id === activeId,
          ),
        );
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) {
          log.warn(`Reports: skipping session ${id}: ${errorMessage(error)}`);
        }
      }
    }

    return sortSessionItems(items);
  }

  /** Lists recorded sessions newest-first without creating the sessions directory when absent. */
  async list(): Promise<RecordedSessionListItem[]> {
    return this.scanSessionItems();
  }

  /** Lists recorded sessions with total disk bytes and configured store limits. */
  async listWithSummary(): Promise<RecordedSessionListResult> {
    const sessions = await this.scanSessionItems();
    const totalBytes = sessions.reduce((sum, item) => sum + item.sizeBytes, 0);
    return {
      sessions,
      totalBytes,
      limits: {
        maxStoredSessions: this.maxStoredSessions,
        maxStoreBytes: this.maxStoreBytes,
        maxSessionBytes: this.maxSessionBytes,
      },
    };
  }

  /** Reads and validates one recorded session by `id` (safe to call on the active recording). */
  async read(id: string): Promise<LoadedRecordedSession> {
    assertValidSessionId(id);
    if (!(await checkSecureSessionsDirExists(this.dir))) {
      throw new SessionStoreError('not_found', `Session "${id}" not found`);
    }

    const jsonlFile = this.jsonlPath(id);
    const [meta, jsonl, importMarker] = await Promise.all([
      this.tryLoadMetaHeader(id),
      readSecureRegularFile(jsonlFile, this.maxSessionBytes),
      this.tryLoadImportMarker(id),
    ]);

    const active = id === this.getActiveSessionId();
    const peekedHeader = meta.header ? null : await readSecureJsonlHeaderPeek(jsonlFile);
    const tentativeStatus = meta.header?.status ?? peekedHeader?.status;
    const allowTruncatedLastLine = active || tentativeStatus !== 'complete';

    const parsedJsonl = parseRecordedSessionJsonl(jsonl.content, { allowTruncatedLastLine });
    if (!parsedJsonl.ok) {
      throw new SessionStoreError('invalid_session', `Session "${id}" is invalid: ${parsedJsonl.error}`);
    }
    if (parsedJsonl.value.header.id !== id) {
      throw new SessionStoreError('invalid_session', `Session "${id}" has mismatched internal id`);
    }

    const effectiveHeader = applyImportMarker(
      meta.header ?? parsedJsonl.value.header,
      importMarker.importedAt,
    );
    const combined = parseRecordedSessionObject({
      ...parsedJsonl.value,
      header: effectiveHeader,
    });
    if (!combined.ok) {
      throw new SessionStoreError('invalid_session', `Session "${id}" is invalid: ${combined.error}`);
    }

    return {
      session: combined.value,
      sizeBytes: jsonl.sizeBytes + meta.sizeBytes + importMarker.sizeBytes,
      active,
      droppedTrailingLine: parsedJsonl.droppedTrailingLine === true,
    };
  }

  /** Reads the full `RecordedDetailRecord` for one visit (prefers `slowest` if both slots point to `visitId`). */
  async getVisitDetail(id: string, visitId: number): Promise<LoadedVisitDetail> {
    if (!Number.isSafeInteger(visitId) || visitId < 1) {
      throw new SessionStoreError('invalid_id', `Invalid visit id "${String(visitId)}"`);
    }
    const { session } = await this.read(id);
    const visit = session.visits.find((candidate) => candidate.visitId === visitId);
    if (!visit) {
      throw new SessionStoreError('not_found', `Visit ${visitId} not found in session "${id}"`);
    }
    const matchingDetails = session.details.filter((candidate) => candidate.visitId === visitId);
    if (matchingDetails.length === 0) {
      throw new SessionStoreError(
        'not_found',
        `No detail payload recorded for visit ${visitId} in session "${id}"`,
      );
    }
    const primary = matchingDetails.find((candidate) => candidate.slot === 'slowest') ?? matchingDetails[0]!;
    return {
      sessionId: id,
      visit,
      detail: primary,
      slots: matchingDetails.map((candidate) => candidate.slot),
      privacy: session.header.privacy,
    };
  }

  /** Updates mutable metadata (`title`, `kept`) on a non-recording session sidecar atomically. */
  async updateMetadata(id: string, patch: unknown): Promise<RecordedSessionListItem> {
    return this.enqueue(async () => {
      assertValidSessionId(id);
      const parsedPatch = parseRecordedSessionMetaPatch(patch);
      if (!parsedPatch.ok) {
        throw new SessionStoreError('invalid_session', parsedPatch.error);
      }
      if (id === this.getActiveSessionId()) {
        throw new SessionStoreError('active_recording', 'Cannot modify the session currently recording');
      }
      if (!(await checkSecureSessionsDirExists(this.dir))) {
        throw new SessionStoreError('not_found', `Session "${id}" not found`);
      }

      const jsonlFile = this.jsonlPath(id);
      const metaFile = this.metaPath(id);
      const [jsonlInfo, meta, importMarker] = await Promise.all([
        inspectRegularSessionFile(jsonlFile, 'Non-regular file in sessions directory'),
        this.tryLoadMetaHeader(id),
        this.tryLoadImportMarker(id),
      ]);
      const lineHeader = meta.header ? null : await readSecureJsonlHeaderPeek(jsonlFile);
      const current = meta.header ?? lineHeader;
      if (!current || (!jsonlInfo.exists && meta.sizeBytes === 0)) {
        throw new SessionStoreError('not_found', `Session "${id}" not found`);
      }
      if (current.id !== id) {
        throw new SessionStoreError('invalid_session', `Session "${id}" has mismatched internal id`);
      }
      if (current.status === 'recording') {
        throw new SessionStoreError('active_recording', 'Cannot modify a session with status "recording"');
      }

      const effectiveImportedAt = importMarker.importedAt ?? current.importedAt;
      const nextCandidate: RecordedSessionHeader = {
        ...stripImportedMarker(current),
        ...(parsedPatch.value.title !== undefined ? { title: parsedPatch.value.title } : {}),
        ...(parsedPatch.value.kept !== undefined ? { kept: parsedPatch.value.kept } : {}),
      };
      const revalidated = parseRecordedSessionHeader(nextCandidate);
      if (!revalidated.ok) {
        throw new SessionStoreError('invalid_session', revalidated.error);
      }

      const metaSize = await writeAtomicRegularFile(metaFile, `${JSON.stringify(revalidated.value)}\n`);
      let importSize = importMarker.sizeBytes;
      if (importMarker.importedAt === undefined && current.importedAt !== undefined) {
        importSize = await writeAtomicRegularFile(
          this.importMarkerPath(id),
          serializeImportMarker(current.importedAt),
        );
      }
      const finalHeader = applyImportMarker(revalidated.value, effectiveImportedAt);
      return listItemFromHeader(finalHeader, jsonlInfo.sizeBytes + metaSize + importSize, false);
    });
  }

  /** Deletes a non-recording session's `.jsonl`, `.meta.json`, and optional `.import.json` files safely. */
  async delete(id: string): Promise<void> {
    return this.enqueue(async () => {
      assertValidSessionId(id);
      if (id === this.getActiveSessionId()) {
        throw new SessionStoreError('active_recording', 'Cannot delete the session currently recording');
      }
      if (!(await checkSecureSessionsDirExists(this.dir))) {
        throw new SessionStoreError('not_found', `Session "${id}" not found`);
      }

      const jsonlFile = this.jsonlPath(id);
      const metaFile = this.metaPath(id);
      const importFile = this.importMarkerPath(id);
      const [jsonlInfo, metaInfo, importInfo] = await Promise.all([
        inspectRegularSessionFile(jsonlFile, 'Refusing to delete non-regular session file'),
        inspectRegularSessionFile(metaFile, 'Refusing to delete non-regular session file'),
        inspectRegularSessionFile(importFile, 'Refusing to delete non-regular session file'),
      ]);
      if (!jsonlInfo.exists && !metaInfo.exists) {
        throw new SessionStoreError('not_found', `Session "${id}" not found`);
      }

      let currentHeader: RecordedSessionHeader | null = null;
      try {
        currentHeader =
          (await this.tryLoadMetaHeader(id)).header ?? (await readSecureJsonlHeaderPeek(jsonlFile));
      } catch (error) {
        if (error instanceof SessionStoreError && error.code === 'security_violation') throw error;
      }
      if (currentHeader?.status === 'recording') {
        throw new SessionStoreError('active_recording', 'Cannot delete a session with status "recording"');
      }

      // Unlink JSONL before sidecars so a partial delete never leaves a session orphaned with kept=false.
      if (jsonlInfo.exists) await unlink(jsonlFile);
      if (metaInfo.exists) await unlink(metaFile);
      if (importInfo.exists) await unlink(importFile);
      const activeId = this.getActiveSessionId();
      await cleanupOrphanImportMarkers(this.dir, activeId ? new Set([activeId]) : undefined);
      this.storeQueue.markMutated();
    });
  }

  /**
   * Exports one validated session as a single JSON `RecordedSessionV1` string (safe for active sessions), storing each
   * detail payload once (`compactLatestDetails`) and omitting local-only `importedAt` for old-build portability.
   */
  async exportSession(id: string): Promise<ExportedRecordedSession> {
    const { session } = await this.read(id);
    const { linkedTraceIds: _links, ...portableHeader } = stripImportedMarker(session.header);
    const portableSession: RecordedSessionV1 = { ...session, header: portableHeader };
    const rawJson = JSON.stringify({
      ...portableSession,
      details: compactLatestDetails(portableSession.details, portableSession.visits),
    });
    const sizeBytes = Buffer.byteLength(rawJson, 'utf8');
    if (sizeBytes > this.maxSessionBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Exported session exceeds maximum size of ${this.maxSessionBytes} bytes`,
      );
    }
    return { session: portableSession, rawJson, sizeBytes };
  }

  private async sessionFilesExist(id: string): Promise<boolean> {
    const exists = (file: string) =>
      lstat(file).then(
        () => true,
        () => false,
      );
    const [hasJsonl, hasMeta, hasImport] = await Promise.all([
      exists(this.jsonlPath(id)),
      exists(this.metaPath(id)),
      exists(this.importMarkerPath(id)),
    ]);
    return hasJsonl || hasMeta || hasImport;
  }

  /**
   * A fresh id for an import: never the session still recording (its files may not be on disk yet) and never one
   * with files in the store. Generated ids come first, then random fallbacks.
   */
  private async allocateUniqueSessionId(): Promise<string> {
    const activeId = this.getActiveSessionId();
    for (let attempt = 0; attempt < ID_ALLOCATION_ATTEMPTS * 2; attempt += 1) {
      const candidate =
        attempt < ID_ALLOCATION_ATTEMPTS
          ? this.generateId(this.now())
          : `ses_${randomBytes(8).toString('hex')}`;
      if (!isValidRecordedSessionId(candidate) || candidate === activeId) continue;
      if (!(await this.sessionFilesExist(candidate))) return candidate;
    }
    throw new Error('Could not allocate a free session id for the import');
  }

  /**
   * Parses, validates (R1), re-redacts and serializes an imported single-JSON `RecordedSessionV1` (normalizing
   * `status: 'recording'` to `'interrupted'`) before taking the shared store queue: refusals found there (invalid
   * JSON or shape, the raw upload over the size cap, or a JSONL over it even under the shortest id) need no queue
   * turn, and the parsing work does not hold the queue that recorder drains share (it still runs on the server's one
   * thread). Queued: the store scan, a fresh server id, the exact size check under it, the store quota (evicting the
   * oldest unkept non-recording sessions only), and the atomic writes.
   */
  async importSession(rawJson: string): Promise<ImportedRecordedSession> {
    const prepared = this.prepareImport(rawJson);
    return this.enqueue(() => this.storeImport(prepared));
  }

  private prepareImport(rawJson: string): PreparedImport {
    if (rawJson.length > this.maxSessionBytes || Buffer.byteLength(rawJson, 'utf8') > this.maxSessionBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Imported session exceeds maximum size of ${this.maxSessionBytes} bytes`,
      );
    }

    const parsed = parseRecordedSessionJson(rawJson);
    if (!parsed.ok) {
      if (parsed.error === 'invalid JSON') {
        throw new SessionStoreError('invalid_json', 'Invalid JSON');
      }
      if (parsed.error.includes('exceeds maximum size')) {
        throw new SessionStoreError('payload_too_large', parsed.error);
      }
      throw new SessionStoreError('invalid_session', parsed.error);
    }

    // Validate with the shortest legal id: the file's own id may be longer than the server id it gets once queued,
    // and only the stored JSONL with that server id decides whether the session fits (serializeWithId).
    // Strip any incoming `importedAt` so line 1 of `.jsonl` stays on the 12 legacy keys for old builds.
    const { linkedTraceIds: _links, ...source } = stripImportedMarker(parsed.value.header);
    const header: RecordedSessionHeader =
      source.status === 'recording'
        ? { ...source, id: PREPARE_SESSION_ID, status: 'interrupted', endedAt: null }
        : { ...source, id: PREPARE_SESSION_ID };
    const revalidated = parseRecordedSessionObject(redactRecordedSession({ ...parsed.value, header }));
    if (!revalidated.ok) {
      throw new SessionStoreError('invalid_session', revalidated.error);
    }

    // The header line is written again with the server id once queued; the records are final now.
    const session = revalidated.value;
    const jsonlText = serializeRecordedSessionJsonl(session);
    if (Buffer.byteLength(jsonlText, 'utf8') > this.maxSessionBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Imported session exceeds maximum size of ${this.maxSessionBytes} bytes`,
      );
    }
    const roundTripJsonl = parseRecordedSessionJsonl(jsonlText);
    if (!roundTripJsonl.ok) {
      throw new SessionStoreError(
        roundTripJsonl.error.includes('exceeds maximum size') ? 'payload_too_large' : 'invalid_session',
        roundTripJsonl.error,
      );
    }
    const recordsText = jsonlText.slice(jsonlText.indexOf('\n') + 1);
    return { session, recordsText, recordsBytes: Buffer.byteLength(recordsText, 'utf8') };
  }

  private serializeWithId(
    prepared: PreparedImport,
    id: string,
  ): { header: RecordedSessionHeader; jsonlText: string; jsonlBytes: number } {
    const header: RecordedSessionHeader = { ...prepared.session.header, id };
    const headerLine = `${JSON.stringify(header)}\n`;
    const jsonlBytes = Buffer.byteLength(headerLine, 'utf8') + prepared.recordsBytes;
    if (jsonlBytes > this.maxSessionBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Imported session exceeds maximum size of ${this.maxSessionBytes} bytes`,
      );
    }
    return { header, jsonlText: headerLine + prepared.recordsText, jsonlBytes };
  }

  private async storeImport(prepared: PreparedImport): Promise<ImportedRecordedSession> {
    const existing = await this.scanSessionItems();
    const newId = await this.allocateUniqueSessionId();
    const { header, jsonlText, jsonlBytes } = this.serializeWithId(prepared, newId);
    const revalidatedHeader = parseRecordedSessionHeader(header);
    if (!revalidatedHeader.ok) {
      throw new SessionStoreError('invalid_session', revalidatedHeader.error);
    }
    const importedAt = Math.max(1, Math.floor(this.now()));
    const canonicalHeaderResult = parseRecordedSessionHeader({ ...revalidatedHeader.value, importedAt });
    if (!canonicalHeaderResult.ok) {
      throw new SessionStoreError('invalid_session', canonicalHeaderResult.error);
    }
    const canonical: RecordedSessionV1 = { ...prepared.session, header: canonicalHeaderResult.value };

    // Write strictly the 12 legacy header keys to `.meta.json` and put `importedAt` in `.import.json`
    // so an older build reading the store keeps title, `kept`, and eviction order identical.
    const metaText = `${JSON.stringify(revalidatedHeader.value)}\n`;
    const metaBytes = Buffer.byteLength(metaText, 'utf8');
    const importMarkerText = serializeImportMarker(importedAt);
    const importMarkerBytes = Buffer.byteLength(importMarkerText, 'utf8');
    const neededBytes = jsonlBytes + metaBytes + importMarkerBytes;

    let remainingCount = existing.length;
    let remainingBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);

    const evictable = existing
      .filter((item) => !item.kept && !item.active && item.status !== 'recording')
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const toEvict: RecordedSessionListItem[] = [];
    for (const candidate of evictable) {
      if (
        remainingCount + 1 <= this.maxStoredSessions &&
        remainingBytes + neededBytes <= this.maxStoreBytes
      ) {
        break;
      }
      toEvict.push(candidate);
      remainingCount -= 1;
      remainingBytes = Math.max(0, remainingBytes - candidate.sizeBytes);
    }

    if (remainingCount + 1 > this.maxStoredSessions || remainingBytes + neededBytes > this.maxStoreBytes) {
      throw new SessionStoreError(
        'quota_exceeded',
        'Reports store limit reached by kept or active sessions. Unkeep or delete a session first.',
      );
    }

    await ensureSecureSessionsDir(this.dir);

    for (const candidate of toEvict) {
      await unlinkRegularFileIfPresent(this.jsonlPath(candidate.id));
      await unlinkRegularFileIfPresent(this.metaPath(candidate.id));
      await unlinkRegularFileIfPresent(this.importMarkerPath(candidate.id));
    }
    const activeId = this.getActiveSessionId();
    const protectedIds = new Set<string>([newId]);
    if (activeId) protectedIds.add(activeId);
    await cleanupOrphanImportMarkers(this.dir, protectedIds);

    const newJsonlPath = this.jsonlPath(newId);
    const newMetaPath = this.metaPath(newId);
    const newImportPath = this.importMarkerPath(newId);
    await writeAtomicRegularFile(newJsonlPath, jsonlText);
    try {
      await writeAtomicRegularFile(newMetaPath, metaText);
      await writeAtomicRegularFile(newImportPath, importMarkerText);
    } catch (error) {
      await rm(newImportPath, { force: true }).catch(() => undefined);
      await rm(newMetaPath, { force: true }).catch(() => undefined);
      await rm(newJsonlPath, { force: true }).catch(() => undefined);
      throw error;
    }

    this.storeQueue.markMutated();
    const item = listItemFromHeader(canonical.header, neededBytes, false);
    return { item, session: canonical, sizeBytes: neededBytes };
  }
}
