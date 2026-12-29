import { spawn } from 'node:child_process';
import type { FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { IS_BUNDLE } from '../config.ts';

const count = z.number().int().nonnegative();
export const hprofSchema = z.object({
  type: z.literal('hprof'),
  version: z.enum(['1.0.2', '1.0.3']),
  idSize: z.union([z.literal(4), z.literal(8)]),
  timestampMs: count,
  loadClassCount: count,
  utf8Count: count,
  heapDumpBytes: count,
  complete: z.boolean(),
});
type HeapSummary = z.infer<typeof hprofSchema>;

// Only a server in the desktop bundle may use its sibling executable. No PATH
// lookup or device-controlled arguments. Normal npm and source builds keep scan().
export function desktopReader(modulePath: string): string | undefined {
  const suffix = '.app/Contents/Resources/lionscope/dist/lionscope.mjs';
  if (!path.isAbsolute(modulePath) || !modulePath.endsWith(suffix)) return undefined;
  return path.resolve(path.dirname(modulePath), '../../../MacOS/lionscope-native');
}
const reader =
  IS_BUNDLE && process.platform === 'darwin' ? desktopReader(fileURLToPath(import.meta.url)) : undefined;
const MAX_REPLY = 1024;

function nativeSummary(
  binary: string,
  file: FileHandle,
  size: number,
  signal: AbortSignal,
): Promise<HeapSummary | undefined> {
  return new Promise((resolve) => {
    const child = spawn(binary, ['hprof-stdin'], {
      stdio: [file.fd, 'pipe', 'ignore'],
      env: {},
      signal,
      // The child checks its own 2 s budget. Reserve time for process startup
      // and a positional fallback scan within the overall 3 s deadline.
      timeout: 2500,
      killSignal: 'SIGKILL',
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    child.on('error', () => {
      failed = true;
    });
    child.stdout?.on('error', () => {
      failed = true;
      child.kill('SIGKILL');
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_REPLY) {
        failed = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.once('close', (code) => {
      if (code === 0 && !failed && !signal.aborted) {
        try {
          const data = hprofSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          const minimum = 31 + (data.utf8Count + data.loadClassCount) * 9 + data.heapDumpBytes;
          if (minimum <= size) {
            resolve(data);
            return;
          }
        } catch {
          // Only bounded, validated structural data can enter the metadata sidecar.
        }
      }
      resolve(undefined);
    });
  });
}

export async function hprofSummary(file: FileHandle, size: number, signal: AbortSignal, binary = reader) {
  signal.throwIfAborted();
  const deadline = performance.now() + 3000;
  if (binary) {
    const summary = await nativeSummary(binary, file, size, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (summary) return summary;
  }
  // Explicit positions are independent of any file offset advanced by the child.
  return scan(file, size, signal, deadline);
}

// Only inspect the header and 9-byte record prefixes. Skip payloads by offset,
// including UTF8 strings and heap segments that may be hundreds of MiB long.
async function scan(file: FileHandle, size: number, signal: AbortSignal, deadline: number) {
  const buffer = Buffer.alloc(64 * 1024);
  let start = 0;
  let end = 0;
  async function fill(offset: number, length: number) {
    start = offset;
    end = offset;
    while (end < offset + length) {
      signal.throwIfAborted();
      // If process teardown ran late, still verify the fixed header and preserve
      // a valid dump with partial counts rather than deleting the capture.
      if (offset > 0 && performance.now() >= deadline) return false;
      const { bytesRead } = await file.read(buffer, end - start, buffer.length - (end - start), end);
      if (!bytesRead) throw new Error('Truncated HPROF');
      end += bytesRead;
    }
    return true;
  }
  await fill(0, 31);
  signal.throwIfAborted();
  const magic = buffer.toString('latin1', 0, 19);
  const idSize = buffer.readUInt32BE(19);
  const timestampMs = Number(buffer.readBigUInt64BE(23));
  if (
    !/^JAVA PROFILE 1\.0\.[23]\0$/.test(magic) ||
    (idSize !== 4 && idSize !== 8) ||
    !Number.isSafeInteger(timestampMs)
  )
    throw new Error('Invalid HPROF header');
  const summary = {
    type: 'hprof' as const,
    version: magic.slice(13, 18),
    idSize,
    timestampMs,
    loadClassCount: 0,
    utf8Count: 0,
    heapDumpBytes: 0,
    complete: true,
  };
  let offset = 31;
  while (offset < size) {
    if (performance.now() >= deadline) {
      summary.complete = false;
      break;
    }
    if (offset + 9 > end && !(await fill(offset, 9))) {
      summary.complete = false;
      break;
    }
    const tag = buffer[offset - start];
    const length = buffer.readUInt32BE(offset - start + 5);
    offset += 9 + length;
    if (offset > size) throw new Error('Truncated HPROF record');
    if (tag === 1) summary.utf8Count++;
    if (tag === 2) summary.loadClassCount++;
    if (tag === 12 || tag === 28) summary.heapDumpBytes += length;
  }
  return summary;
}
