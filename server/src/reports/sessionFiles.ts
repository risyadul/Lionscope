import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  isValidRecordedSessionId,
  parseRecordedSessionHeader,
  parseRecordedSessionLine,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import { IMPORT_MARKER_SUFFIX, cleanupOrphanImportMarkers } from './importMarker.ts';

const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const MAX_SMALL_META_BYTES = 64 * 1024;
const MAX_HEADER_LINE_BYTES = 16 * 1024;

export interface RecoverInterruptedResult {
  recoveredIds: string[];
  removedTempFiles: number;
  removedOrphanImportMarkers: number;
}

export interface StoredSessionEntry {
  id: string;
  kept: boolean;
  startedAt: number;
  sizeBytes: number;
}

export function isMissingError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export async function readSmallRegularFile(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return await handle.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readFirstJsonlHeader(jsonlPath: string): Promise<RecordedSessionHeader | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(jsonlPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size === 0) return null;
    const toRead = Math.min(stats.size, MAX_HEADER_LINE_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    const slice = buf.toString('utf8', 0, bytesRead);
    const nl = slice.indexOf('\n');
    const firstLine = (nl === -1 ? slice : slice.slice(0, nl)).replace(/\r$/, '');
    const parsed = parseRecordedSessionLine(firstLine, 1);
    return parsed.ok && parsed.value.type === 'header' ? parsed.value : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function writeAtomicJsonFile(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload)}\n`;
  try {
    await writeFile(tempPath, text, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Replaces whole record lines of a finished session's JSONL (each `from` once, first match after the header) and swaps the file in
 * atomically, so a crash keeps either the old or the new file. Skips the rewrite when nothing matches or the
 * result would pass `maxBytes`. Returns the new size in bytes, or null when nothing was written.
 */
export async function replaceJsonlLines(
  jsonlPath: string,
  replacements: readonly { from: string; to: string }[],
  maxBytes: number,
): Promise<number | null> {
  const text = await readSmallRegularFile(jsonlPath, maxBytes);
  if (text === null) return null;
  let next = text;
  let changed = false;
  for (const { from, to } of replacements) {
    // Line 1 is the header, so every record line follows a newline.
    const at = next.indexOf(`\n${from}`);
    if (at === -1) continue;
    next = next.slice(0, at + 1) + to + next.slice(at + 1 + from.length);
    changed = true;
  }
  const bytes = Buffer.byteLength(next, 'utf8');
  if (!changed || bytes > maxBytes) return null;
  const tempPath = `${jsonlPath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, next, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, jsonlPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
  return bytes;
}

export async function loadSessionHeader(
  dir: string,
  id: string,
): Promise<{ header: RecordedSessionHeader | null; sizeBytes: number }> {
  const metaPath = path.join(dir, `${id}.meta.json`);
  const jsonlPath = path.join(dir, `${id}.jsonl`);
  const importPath = path.join(dir, `${id}${IMPORT_MARKER_SUFFIX}`);

  const [metaStat, jsonlStat, importStat] = await Promise.all([
    stat(metaPath).catch(() => null),
    stat(jsonlPath).catch(() => null),
    lstat(importPath).catch(() => null),
  ]);
  const sizeBytes =
    (metaStat?.isFile() ? metaStat.size : 0) +
    (jsonlStat?.isFile() ? jsonlStat.size : 0) +
    (importStat && !importStat.isSymbolicLink() && importStat.isFile() ? importStat.size : 0);

  const metaRaw = await readSmallRegularFile(metaPath, MAX_SMALL_META_BYTES);
  if (metaRaw !== null) {
    try {
      const parsed = parseRecordedSessionHeader(JSON.parse(metaRaw));
      if (parsed.ok) return { header: parsed.value, sizeBytes };
    } catch {
      // Fall back to line 1 of the JSONL file if the sidecar was corrupted.
    }
  }

  return { header: await readFirstJsonlHeader(jsonlPath), sizeBytes };
}

/**
 * Scans `dir` for leftover temp files and unfinished (`status: 'recording'`) sessions, rewriting
 * their `.meta.json` sidecars atomically to `status: 'interrupted'` so readers distinguish crashed
 * recordings from normal completions.
 */
export async function recoverInterruptedSessions(dir: string): Promise<RecoverInterruptedResult> {
  const recoveredIds: string[] = [];
  let removedTempFiles = 0;

  let dirStat;
  try {
    dirStat = await lstat(dir);
  } catch (error) {
    if (isMissingError(error)) {
      return { recoveredIds, removedTempFiles, removedOrphanImportMarkers: 0 };
    }
    throw error;
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Reports sessions path ${dir} is not a real directory`);
  }

  const entries = await readdir(dir, { withFileTypes: true });
  const sessionIds = new Set<string>();

  for (const entry of entries) {
    if (entry.name.endsWith('.tmp') && entry.isFile()) {
      await unlink(path.join(dir, entry.name)).catch(() => undefined);
      removedTempFiles += 1;
      continue;
    }
    if (entry.name.endsWith('.meta.json')) {
      const id = entry.name.slice(0, -'.meta.json'.length);
      if (isValidRecordedSessionId(id)) sessionIds.add(id);
    } else if (entry.name.endsWith('.jsonl')) {
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (isValidRecordedSessionId(id)) sessionIds.add(id);
    }
  }

  const removedOrphanImportMarkers = await cleanupOrphanImportMarkers(dir, sessionIds, entries);

  for (const id of [...sessionIds].sort()) {
    try {
      const { header } = await loadSessionHeader(dir, id);
      if (!header || header.status !== 'recording') continue;
      const { importedAt: _omitted, ...legacyHeader } = header;
      const interrupted: RecordedSessionHeader = {
        ...legacyHeader,
        status: 'interrupted',
        endedAt: null,
      };
      const metaPath = path.join(dir, `${id}.meta.json`);
      await writeAtomicJsonFile(metaPath, interrupted);
      recoveredIds.push(id);
    } catch (error) {
      log.warn(`Failed to recover interrupted session ${id}: ${errorMessage(error)}`);
    }
  }

  return { recoveredIds, removedTempFiles, removedOrphanImportMarkers };
}

export async function scanStoredSessions(
  dir: string,
  excludeId?: string,
): Promise<{
  sessions: StoredSessionEntry[];
  totalCount: number;
  totalBytes: number;
}> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return { sessions: [], totalCount: 0, totalBytes: 0 };
    throw error;
  }

  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.name.endsWith('.meta.json')) {
      const id = entry.name.slice(0, -'.meta.json'.length);
      if (isValidRecordedSessionId(id) && id !== excludeId) ids.add(id);
    } else if (entry.name.endsWith('.jsonl')) {
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (isValidRecordedSessionId(id) && id !== excludeId) ids.add(id);
    }
  }

  const sessions: StoredSessionEntry[] = [];
  let totalBytes = 0;

  for (const id of ids) {
    const { header, sizeBytes } = await loadSessionHeader(dir, id);
    totalBytes += sizeBytes;
    sessions.push({
      id,
      kept: header?.kept ?? false,
      startedAt: header?.startedAt ?? 0,
      sizeBytes,
    });
  }

  sessions.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { sessions, totalCount: sessions.length, totalBytes };
}

export async function openExclusiveJsonlFile(filePath: string): Promise<FileHandle> {
  return open(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
    0o600,
  );
}
