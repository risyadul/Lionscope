import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type * as FsPromises from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecordedSessionStore } from '../src/reports/sessionStore.ts';
import { makeHeader, makeSession, writeSession } from './helpers/reportsHttpHarness.ts';

/** `unlink` fails for the second file a delete removes, as when the disk errors half way through. */
const unlinkFault = vi.hoisted(() => ({ failAfter: Number.POSITIVE_INFINITY, calls: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    unlink: async (file: Parameters<typeof actual.unlink>[0]) => {
      unlinkFault.calls.push(path.basename(String(file)));
      if (unlinkFault.calls.length > unlinkFault.failAfter) {
        throw Object.assign(new Error('EIO: simulated disk error'), { code: 'EIO' });
      }
      return actual.unlink(file);
    },
  };
});

const dirs: string[] = [];

afterEach(() => {
  unlinkFault.failAfter = Number.POSITIVE_INFINITY;
  unlinkFault.calls = [];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('RecordedSessionStore delete', () => {
  it('removes the JSONL before the sidecar, so a half-finished delete never turns a kept session unkept', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-store-delete-'));
    dirs.push(dir);
    const id = 'ses_kept_delete';
    // The JSONL header still says kept: false (as recorded); only the sidecar carries the user's keep.
    const session = makeSession({ header: makeHeader({ id, kept: false }) });
    writeSession(dir, session);
    const store = new RecordedSessionStore({ dir });
    await store.updateMetadata(id, { kept: true });

    unlinkFault.failAfter = 1;
    await expect(store.delete(id)).rejects.toThrow(/simulated disk error/);
    expect(unlinkFault.calls).toEqual([`${id}.jsonl`, `${id}.meta.json`]);

    // What is left is the kept sidecar: nothing that recorder eviction would remove as unkept.
    expect(existsSync(path.join(dir, `${id}.jsonl`))).toBe(false);
    const left = await store.list();
    expect(left.map((item) => ({ id: item.id, kept: item.kept }))).toEqual([{ id, kept: true }]);

    // Retrying the delete finishes it.
    unlinkFault.failAfter = Number.POSITIVE_INFINITY;
    await store.delete(id);
    expect(await store.list()).toEqual([]);
  });
});
