import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  isValidRecordedSessionId,
  parseRecordedSessionHeader,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';

const MAX_HEADER_PEEK_BYTES = 16 * 1024;
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

export type SessionStoreErrorCode =
  | 'invalid_id'
  | 'not_found'
  | 'active_recording'
  | 'quota_exceeded'
  | 'payload_too_large'
  | 'invalid_json'
  | 'invalid_session'
  | 'security_violation';

export class SessionStoreError extends Error {
  constructor(
    readonly code: SessionStoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SessionStoreError';
  }
}

export function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function assertValidSessionId(id: string): void {
  if (!isValidRecordedSessionId(id)) {
    throw new SessionStoreError('invalid_id', `Invalid session id "${id}"`);
  }
}

export function resolveContainedSessionPath(dir: string, filename: string): string {
  const resolved = path.resolve(dir, filename);
  const relative = path.relative(dir, resolved);
  if (relative !== filename || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SessionStoreError('security_violation', 'Path escapes sessions directory');
  }
  return resolved;
}

export async function ensureSecureSessionsDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stats = await lstat(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new SessionStoreError('security_violation', 'Sessions path must be a regular directory');
  }
  try {
    await chmod(dir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
}

export async function checkSecureSessionsDirExists(dir: string): Promise<boolean> {
  try {
    const stats = await lstat(dir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new SessionStoreError('security_violation', 'Sessions path must be a regular directory');
    }
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return false;
    throw error;
  }
}

async function openRegularReadHandle(filePath: string): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      throw new SessionStoreError('not_found', 'Recorded session not found');
    }
    if (isErrno(error, 'ELOOP') || isErrno(error, 'EMLINK')) {
      throw new SessionStoreError('security_violation', 'Symlink rejected in sessions directory', {
        cause: error,
      });
    }
    throw error;
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new SessionStoreError('security_violation', 'Session path is not a regular file');
    }
    return { handle, size: stats.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Opens a file securely with `O_NOFOLLOW`, verifies it is a regular file within `maxBytes`,
 * and returns its UTF-8 content and byte length.
 */
export async function readSecureRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; sizeBytes: number }> {
  const { handle, size } = await openRegularReadHandle(filePath);
  try {
    if (size > maxBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Session file exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    const buffer = await handle.readFile();
    if (buffer.byteLength > maxBytes) {
      throw new SessionStoreError(
        'payload_too_large',
        `Session file exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    return { content: buffer.toString('utf8'), sizeBytes: buffer.byteLength };
  } finally {
    await handle.close();
  }
}

export async function readSecureJsonlHeaderPeek(filePath: string): Promise<RecordedSessionHeader | null> {
  let opened: { handle: FileHandle; size: number };
  try {
    opened = await openRegularReadHandle(filePath);
  } catch (error) {
    if (error instanceof SessionStoreError && error.code === 'not_found') return null;
    throw error;
  }
  const { handle, size } = opened;
  try {
    if (size === 0) return null;
    const toRead = Math.min(size, MAX_HEADER_PEEK_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    const slice = buf.toString('utf8', 0, bytesRead);
    const nl = slice.indexOf('\n');
    const firstLine = (nl === -1 ? slice : slice.slice(0, nl)).replace(/\r$/, '');
    const parsed = parseRecordedSessionHeader(JSON.parse(firstLine));
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Atomically writes `content` to `filePath` (`0o600`) via an exclusive `.tmp` sibling + `rename`. */
export async function writeAtomicRegularFile(filePath: string, content: string): Promise<number> {
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SessionStoreError('security_violation', 'Refusing to overwrite non-regular session file');
    }
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }

  const bytes = Buffer.from(content, 'utf8');
  const tmpPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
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

export async function inspectRegularSessionFile(
  filePath: string,
  refusalMessage: string,
): Promise<{ exists: boolean; sizeBytes: number }> {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new SessionStoreError('security_violation', refusalMessage);
    }
    return { exists: true, sizeBytes: stats.size };
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { exists: false, sizeBytes: 0 };
    throw error;
  }
}

export async function unlinkRegularFileIfPresent(filePath: string): Promise<void> {
  const stats = await lstat(filePath).catch(() => null);
  if (stats && !stats.isSymbolicLink() && stats.isFile()) {
    await unlink(filePath).catch(() => undefined);
  }
}
