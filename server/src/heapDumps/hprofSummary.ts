import type { FileHandle } from 'node:fs/promises';

// Only inspect the header and 9-byte record prefixes. Skip payloads by offset,
// including UTF8 strings and heap segments that may be hundreds of MiB long.
export async function hprofSummary(file: FileHandle, size: number, signal: AbortSignal) {
  const deadline = performance.now() + 3000;
  const buffer = Buffer.alloc(64 * 1024);
  let start = 0;
  let end = 0;
  async function fill(offset: number, length: number) {
    start = offset;
    end = offset;
    while (end < offset + length) {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw new Error('Summary timed out');
      const { bytesRead } = await file.read(buffer, end - start, buffer.length - (end - start), end);
      if (!bytesRead) throw new Error('Truncated HPROF');
      end += bytesRead;
    }
  }
  await fill(0, 31);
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
    if (offset + 9 > end) await fill(offset, 9);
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
