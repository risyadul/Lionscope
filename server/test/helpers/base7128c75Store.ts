/**
 * Faithful test fixture of commit `7128c75` (base build prior to R16) read, list, and quota-eviction
 * logic. Used to verify downgrade safety when opening a store written by the current build.
 */
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_SESSION_BYTES,
  MAX_STORED_SESSIONS,
  MAX_STORE_BYTES,
  isValidRecordedSessionId,
  parseRecordedSessionHeader,
  parseRecordedSessionJson,
  parseRecordedSessionJsonl,
  parseRecordedSessionObject,
  serializeRecordedSessionJsonl,
  type RecordedSessionHeader,
  type RecordedSessionStatus,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import {
  SessionStoreError,
  assertValidSessionId,
  checkSecureSessionsDirExists,
  ensureSecureSessionsDir,
  inspectRegularSessionFile,
  readSecureRegularFile,
  resolveContainedSessionPath,
  unlinkRegularFileIfPresent,
  writeAtomicRegularFile,
} from '../../src/reports/sessionStoreFiles.ts';

export const BASE_7128C75_HEADER_KEYS = new Set([
  'type',
  'id',
  'schemaVersion',
  'startedAt',
  'endedAt',
  'status',
  'title',
  'kept',
  'app',
  'device',
  'network',
  'privacy',
]);

export interface Base7128c75ListItem {
  id: string;
  title: string;
  status: RecordedSessionStatus;
  kept: boolean;
  startedAt: number;
  endedAt: number | null;
  sizeBytes: number;
  active: boolean;
  header: RecordedSessionHeader;
}

export function parseBase7128c75Header(raw: unknown): RecordedSessionHeader | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  if (!Object.keys(raw).every((key) => BASE_7128C75_HEADER_KEYS.has(key))) return null;
  const parsed = parseRecordedSessionHeader(raw);
  return parsed.ok ? parsed.value : null;
}

async function readBase7128c75JsonlHeaderPeek(jsonlPath: string): Promise<RecordedSessionHeader | null> {
  try {
    const { content } = await readSecureRegularFile(jsonlPath, MAX_SESSION_BYTES);
    const nl = content.indexOf('\n');
    const firstLine = (nl === -1 ? content : content.slice(0, nl)).replace(/\r$/, '');
    return parseBase7128c75Header(JSON.parse(firstLine));
  } catch {
    return null;
  }
}

export class Base7128c75SessionStore {
  readonly dir: string;
  readonly maxStoredSessions: number;
  readonly maxStoreBytes: number;
  readonly maxSessionBytes: number;
  private seq = 0;

  constructor(options: {
    dir: string;
    maxStoredSessions?: number;
    maxStoreBytes?: number;
    maxSessionBytes?: number;
  }) {
    this.dir = path.resolve(options.dir);
    this.maxStoredSessions = options.maxStoredSessions ?? MAX_STORED_SESSIONS;
    this.maxStoreBytes = options.maxStoreBytes ?? MAX_STORE_BYTES;
    this.maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES;
  }

  private async tryLoadMetaHeader(
    id: string,
  ): Promise<{ header: RecordedSessionHeader | null; sizeBytes: number }> {
    const metaFile = resolveContainedSessionPath(this.dir, `${id}.meta.json`);
    try {
      const { content, sizeBytes } = await readSecureRegularFile(metaFile, 64 * 1024);
      try {
        const header = parseBase7128c75Header(JSON.parse(content));
        if (!header || header.id !== id) return { header: null, sizeBytes };
        return { header, sizeBytes };
      } catch {
        return { header: null, sizeBytes };
      }
    } catch (error) {
      if (error instanceof SessionStoreError && error.code === 'not_found') {
        return { header: null, sizeBytes: 0 };
      }
      throw error;
    }
  }

  async list(): Promise<Base7128c75ListItem[]> {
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

    const items: Base7128c75ListItem[] = [];
    for (const id of ids) {
      const jsonlFile = resolveContainedSessionPath(this.dir, `${id}.jsonl`);
      const [jsonlInfo, meta] = await Promise.all([
        inspectRegularSessionFile(jsonlFile, 'Non-regular file in sessions directory'),
        this.tryLoadMetaHeader(id),
      ]);
      const header = meta.header ?? (await readBase7128c75JsonlHeaderPeek(jsonlFile));
      if (!header || header.id !== id) continue;
      items.push({
        id: header.id,
        title: header.title,
        status: header.status,
        kept: header.kept,
        startedAt: header.startedAt,
        endedAt: header.endedAt,
        sizeBytes: jsonlInfo.sizeBytes + meta.sizeBytes,
        active: false,
        header,
      });
    }

    return items.sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
  }

  async read(id: string): Promise<RecordedSessionV1> {
    assertValidSessionId(id);
    const jsonlFile = resolveContainedSessionPath(this.dir, `${id}.jsonl`);
    const [meta, jsonl] = await Promise.all([
      this.tryLoadMetaHeader(id),
      readSecureRegularFile(jsonlFile, this.maxSessionBytes),
    ]);
    const parsedJsonl = parseRecordedSessionJsonl(jsonl.content);
    if (!parsedJsonl.ok) {
      throw new SessionStoreError('invalid_session', parsedJsonl.error);
    }
    const lineHeader = parseBase7128c75Header(parsedJsonl.value.header);
    const effectiveHeader = meta.header ?? lineHeader;
    if (!effectiveHeader) {
      throw new SessionStoreError('invalid_session', `Legacy header rejected for "${id}"`);
    }
    const combined = parseRecordedSessionObject({ ...parsedJsonl.value, header: effectiveHeader });
    if (!combined.ok) {
      throw new SessionStoreError('invalid_session', combined.error);
    }
    return combined.value;
  }

  async importSession(rawJson: string): Promise<{ item: Base7128c75ListItem; evictedIds: string[] }> {
    const parsed = parseRecordedSessionJson(rawJson);
    if (!parsed.ok) {
      throw new SessionStoreError('invalid_session', parsed.error);
    }
    if (!parseBase7128c75Header(parsed.value.header)) {
      throw new SessionStoreError('invalid_session', 'Legacy validator rejects extra header keys');
    }

    const existing = await this.list();
    this.seq += 1;
    const newId = `ses_legacy_${this.seq}_${randomBytes(4).toString('hex')}`;
    const canonicalHeader: RecordedSessionHeader =
      parsed.value.header.status === 'recording'
        ? { ...parsed.value.header, id: newId, status: 'interrupted', endedAt: null }
        : { ...parsed.value.header, id: newId };
    const canonical: RecordedSessionV1 = { ...parsed.value, header: canonicalHeader };
    const jsonlText = serializeRecordedSessionJsonl(canonical);
    const metaText = `${JSON.stringify(canonicalHeader)}\n`;
    const neededBytes = Buffer.byteLength(jsonlText, 'utf8') + Buffer.byteLength(metaText, 'utf8');

    let remainingCount = existing.length;
    let remainingBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
    const evictable = existing
      .filter((item) => !item.kept && !item.active && item.status !== 'recording')
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const toEvict: Base7128c75ListItem[] = [];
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
    // Old build only knows about `.jsonl` and `.meta.json`, leaving any `.import.json` sidecar orphaned.
    for (const candidate of toEvict) {
      await unlinkRegularFileIfPresent(resolveContainedSessionPath(this.dir, `${candidate.id}.jsonl`));
      await unlinkRegularFileIfPresent(resolveContainedSessionPath(this.dir, `${candidate.id}.meta.json`));
    }

    await writeAtomicRegularFile(resolveContainedSessionPath(this.dir, `${newId}.jsonl`), jsonlText);
    await writeAtomicRegularFile(resolveContainedSessionPath(this.dir, `${newId}.meta.json`), metaText);

    return {
      item: {
        id: canonicalHeader.id,
        title: canonicalHeader.title,
        status: canonicalHeader.status,
        kept: canonicalHeader.kept,
        startedAt: canonicalHeader.startedAt,
        endedAt: canonicalHeader.endedAt,
        sizeBytes: neededBytes,
        active: false,
        header: canonicalHeader,
      },
      evictedIds: toEvict.map((entry) => entry.id),
    };
  }
}
