import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desktopReader, hprofSummary } from '../src/heapDumps/hprofSummary.ts';

it('only locates a fixed helper in the desktop resource layout', () => {
  const app = path.resolve('Lionscope.app', 'Contents');
  expect(desktopReader('/src/dist/lionscope.mjs')).toBeUndefined();
  expect(desktopReader('Lionscope.app/Contents/Resources/lionscope/dist/lionscope.mjs')).toBeUndefined();
  if (process.platform !== 'win32') {
    expect(desktopReader(path.join(app, 'Resources/lionscope/dist/lionscope.mjs'))).toBe(
      path.join(app, 'MacOS/lionscope-native'),
    );
  }
});

describe.skipIf(process.platform === 'win32')('private HPROF reader', () => {
  let dir: string;
  let file: FileHandle;
  let helper: string;
  const header = Buffer.alloc(31);
  header.write('JAVA PROFILE 1.0.3\0');
  header.writeUInt32BE(8, 19);
  header.writeBigUInt64BE(123456n, 23);
  const expected = {
    type: 'hprof',
    version: '1.0.3',
    idSize: 8,
    timestampMs: 123456,
    utf8Count: 0,
    loadClassCount: 0,
    heapDumpBytes: 0,
    complete: true,
  };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'lionscope-native-'));
    const input = path.join(dir, 'private.hprof');
    await writeFile(input, header);
    file = await open(input, 'r');
    await rename(input, path.join(dir, 'moved'));
    helper = path.join(dir, 'reader with spaces');
  });
  afterEach(async () => {
    await file.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function script(body: string) {
    await writeFile(helper, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  }

  it('passes the validated open descriptor, not a file name, and strips unrelated output fields', async () => {
    await script(`[ "$#" = 1 ] && [ "$1" = hprof-stdin ] && [ "$(wc -c | tr -d ' ')" = 31 ] || exit 1
printf '%s' '${JSON.stringify({ ...expected, complete: false, secret: 'ignored' })}'`);
    const result = await hprofSummary(file, header.length, new AbortController().signal, helper);
    expect(result).toEqual({ ...expected, complete: false });
  });
  it.each(['missing', 'malformed', 'too-large', 'invalid-size', 'invalid-input'])(
    'uses positional reads on %s helper failure',
    async (mode) => {
      const commands: Record<string, string> = {
        malformed: 'cat >/dev/null; printf bad',
        'too-large': 'head -c 4096 /dev/zero',
        'invalid-size': `printf '%s' '${JSON.stringify({ ...expected, complete: false, heapDumpBytes: 807 })}'`,
        'invalid-input': 'exit 1',
      };
      if (commands[mode]) await script(commands[mode]);
      expect(await hprofSummary(file, header.length, new AbortController().signal, helper)).toEqual(expected);
    },
  );

  it('keeps valid heap data when the helper exhausts its time budget', async () => {
    await script('exec /bin/sleep 20');
    await expect(hprofSummary(file, header.length, new AbortController().signal, helper)).resolves.toEqual(
      expected,
    );
  }, 7000);
  it('aborts the child without rescanning the file', async () => {
    await script('exec /bin/sleep 30');
    const controller = new AbortController();
    const reading = hprofSummary(file, header.length, controller.signal, helper);
    const reason = new Error('stop capture');
    setTimeout(() => controller.abort(reason), 80);
    await expect(reading).rejects.toBe(reason);
  });
});
