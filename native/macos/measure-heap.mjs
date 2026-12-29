// Run from the repository root with node --import tsx. Only use a synthetic sample dump.
// A distinct descriptor for each call permits checking that the native reader really ran.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { desktopReader, hprofSummary } from '../../server/src/heapDumps/hprofSummary.ts';

const input = process.argv[2];
if (!input) throw new Error('Pass a sample HPROF path.');
const worker = desktopReader(
  resolve('native/target/macos/Lionscope.app/Contents/Resources/lionscope/dist/lionscope.mjs'),
);
assert(worker);
const signal = new globalThis.AbortController().signal;
const samples = { typescript: [], native: [] };
const warmups = 6;
const count = 30;

async function measure(reader, warmup) {
  const start = performance.now();
  const file = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    assert(metadata.isFile() && metadata.nlink === 1 && metadata.size <= 512 * 1024 * 1024);
    const native = reader === 'native';
    const result = await hprofSummary(file, metadata.size, signal, native ? worker : undefined);
    if (!warmup) samples[reader].push(performance.now() - start);
    assert(result.complete, 'Use a smaller sample to time a complete scan.');
    // The TypeScript reader always uses positioned reads. A completed Rust pass
    // leaves the shared file offset at EOF, even when its last record is large.
    assert.equal((await file.read({ length: 1 })).bytesRead, native ? 0 : 1);
    return result;
  } finally {
    await file.close();
  }
}

for (let i = 0; i < count + warmups; i++) {
  const first = i % 2 ? 'native' : 'typescript';
  const second = first === 'typescript' ? 'native' : 'typescript';
  assert.deepEqual(await measure(first, i < warmups), await measure(second, i < warmups));
}

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { medianMs: (sorted[14] + sorted[15]) / 2, p95Ms: sorted[28], runs: values.length };
};
process.stdout.write(
  JSON.stringify({ typescript: stats(samples.typescript), native: stats(samples.native), samples }, null, 2) +
    '\n',
);
