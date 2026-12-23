import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { log } from '../log.ts';
import { ToolError } from './tool.ts';

export const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
interface StageOptions {
  maxBytes?: number;
  signal?: AbortSignal | undefined;
  computeSha256?: boolean;
}

export class ArtifactTooLarge extends ToolError {
  constructor(max: number) {
    super(`File exceeds the ${max}-byte staging limit`);
  }
}

function extensionOf(value: string) {
  const ext = value.toLowerCase().replace(/^\./, '');
  if (!/^[a-z0-9]{1,16}$/.test(ext)) throw new ToolError('Invalid artifact extension');
  return ext;
}

/** On success the caller owns cleanup, including when the downstream command fails. */
export async function stageArtifactStream(stream: Readable, options: StageOptions & { extension: string }) {
  const { signal, maxBytes = MAX_ARTIFACT_BYTES } = options;
  const extension = extensionOf(options.extension);
  signal?.throwIfAborted();
  const snapshotDir = await mkdtemp(path.join(tmpdir(), 'lionscope-artifact-'));
  const snapshotPath = path.join(snapshotDir, 'artifact.' + extension);
  let staged = false;
  const cleanup = async () => {
    try {
      await rm(snapshotDir, { recursive: true, force: true });
    } catch {
      const warning = `Temporary ${extension.toUpperCase()} snapshot could not be removed`;
      log.warn(warning);
      return warning;
    }
  };
  try {
    const digest = options.computeSha256 ? createHash('sha256') : undefined;
    const dest = await open(snapshotPath, 'wx', 0o600);
    let sizeBytes = 0;
    try {
      // Leave incoming HTTP requests open on overflow so the server can send 413.
      const abort = () => stream.destroy(new ToolError('Artifact staging cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
      try {
        signal?.throwIfAborted();
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
          signal?.throwIfAborted();
          if (!Buffer.isBuffer(chunk)) throw new ToolError('Expected binary artifact data');
          sizeBytes += chunk.length;
          if (sizeBytes > maxBytes) throw new ArtifactTooLarge(maxBytes);
          digest?.update(chunk);
          await dest.writeFile(chunk);
        }
        signal?.throwIfAborted();
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    } finally {
      await dest.close();
    }
    staged = true;
    return { snapshotPath, snapshotDir, sizeBytes, sha256: digest?.digest('hex'), cleanup };
  } finally {
    if (!staged) await cleanup();
  }
}
export type StagedArtifact = Awaited<ReturnType<typeof stageArtifactStream>>;

export async function stageArtifactSnapshot(
  filePath: string,
  options: StageOptions & { allowedExtensions: readonly string[] },
) {
  const extension = extensionOf(path.extname(filePath));
  if (
    !path.isAbsolute(filePath) ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(filePath) ||
    !options.allowedExtensions.map(extensionOf).includes(extension)
  )
    throw new ToolError('Invalid artifact path or extension');
  options.signal?.throwIfAborted();
  const missing = () => new ToolError('Artifact does not exist or cannot be read');
  const info = await lstat(filePath).catch(() => {
    throw missing();
  });
  if (info.isSymbolicLink()) throw new ToolError('Artifact must not be a symbolic link');
  if (!info.isFile()) throw new ToolError('Artifact must be a regular file');
  const file = await open(
    filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => {
    throw missing();
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino)
      throw new ToolError('Artifact must be the same regular file');
    const max = options.maxBytes ?? MAX_ARTIFACT_BYTES;
    if (stat.size > max) throw new ArtifactTooLarge(max);
    const stream = file.createReadStream({ autoClose: false });
    try {
      return await stageArtifactStream(stream, { ...options, extension });
    } finally {
      stream.destroy();
    }
  } finally {
    await file.close().catch(() => log.warn('Closing artifact descriptor failed'));
  }
}
