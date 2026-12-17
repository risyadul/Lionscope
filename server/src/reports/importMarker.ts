import type { Dirent } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isValidRecordedSessionId } from '@lionscope/protocol/reports';

export const IMPORT_MARKER_SUFFIX = '.import.json';
export const MAX_IMPORT_MARKER_BYTES = 1024;
const MAX_IMPORT_EPOCH_MS = 8.64e15;

export function serializeImportMarker(importedAt: number): string {
  const normalized = Math.max(1, Math.floor(importedAt));
  if (!Number.isSafeInteger(normalized) || normalized < 1 || normalized > MAX_IMPORT_EPOCH_MS) {
    throw new RangeError('Invalid importedAt timestamp');
  }
  return `${JSON.stringify({ importedAt: normalized })}\n`;
}

export function parseImportMarkerJson(raw: string): number | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || keys[0] !== 'importedAt') {
      return null;
    }
    const value = (parsed as { importedAt: unknown }).importedAt;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > MAX_IMPORT_EPOCH_MS) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

function isMissingDirError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/**
 * Unlinks regular non-symlink `<id>.import.json` sidecars whose session has neither `.jsonl` nor
 * `.meta.json` in `dir` and is not in `excludeIds` (for example after an older build evicted it).
 */
export async function cleanupOrphanImportMarkers(
  dir: string,
  excludeIds?: ReadonlySet<string>,
  existingEntries?: readonly Dirent[],
): Promise<number> {
  let entries = existingEntries;
  if (!entries) {
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissingDirError(error)) return 0;
      throw error;
    }
  }

  const liveIds = new Set<string>(excludeIds);
  const candidateMarkers: { id: string; filePath: string }[] = [];

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || entry.name.endsWith('.tmp')) continue;
    if (entry.name.endsWith('.meta.json')) {
      const id = entry.name.slice(0, -'.meta.json'.length);
      if (isValidRecordedSessionId(id)) liveIds.add(id);
    } else if (entry.name.endsWith('.jsonl')) {
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (isValidRecordedSessionId(id)) liveIds.add(id);
    } else if (entry.name.endsWith(IMPORT_MARKER_SUFFIX)) {
      const id = entry.name.slice(0, -IMPORT_MARKER_SUFFIX.length);
      if (isValidRecordedSessionId(id)) {
        candidateMarkers.push({ id, filePath: path.join(dir, entry.name) });
      }
    }
  }

  let removed = 0;
  for (const marker of candidateMarkers) {
    if (liveIds.has(marker.id)) continue;
    const stats = await lstat(marker.filePath).catch(() => null);
    if (!stats || stats.isSymbolicLink() || !stats.isFile()) continue;
    const unlinked = await unlink(marker.filePath).then(
      () => true,
      () => false,
    );
    if (unlinked) removed += 1;
  }

  return removed;
}
