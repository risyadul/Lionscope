import { randomUUID } from 'node:crypto';
import { constants, chmod, lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isValidPackageName, isValidSerial } from '@lionscope/protocol';
import { z } from 'zod';
import { perfettoSchema } from './perfettoSummary.ts';

export const limits = { fileBytes: 512 * 1024 ** 2, count: 5, totalBytes: 1024 ** 3 };
export const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const serialSchema = z.string().refine(isValidSerial);
export const processSchema = z
  .string()
  .max(255)
  .refine((value) => {
    const [pkg, suffix, ...extra] = value.split(':');
    return (
      isValidPackageName(pkg ?? '') &&
      !extra.length &&
      (suffix === undefined || /^[a-zA-Z0-9_.]+$/.test(suffix))
    );
  });
export const gcNote = '--gc is only supported for hprof captures; skipped for perfetto heap dump';
const count = z.number().int().nonnegative();
const metadata = z.object({
  id: z.string().regex(idPattern),
  serial: serialSchema,
  packageName: processSchema,
  type: z.enum(['hprof', 'perfetto']),
  createdAt: count,
  sizeBytes: count.positive().max(limits.fileBytes),
  apiLevel: count,
  kept: z.boolean(),
  note: z.literal(gcNote).optional(),
  summary: z
    .union([
      perfettoSchema,
      z.object({
        type: z.literal('hprof'),
        version: z.enum(['1.0.2', '1.0.3']),
        idSize: z.union([z.literal(4), z.literal(8)]),
        timestampMs: count,
        loadClassCount: count,
        utf8Count: count,
        heapDumpBytes: count,
        complete: z.boolean(),
      }),
    ])
    .nullable(),
});
export type HeapDump = z.infer<typeof metadata>;
export class HeapError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function extension(type: HeapDump['type']) {
  return type === 'hprof' ? 'hprof' : 'pftrace';
}

export async function openRegular(file: string, maxBytes: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error('Invalid artifact');
    if (stat.size > maxBytes) throw new HeapError(413, 'heap_too_large', 'Heap dump exceeds the size limit.');
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export class HeapDumpStore {
  private readonly root: string;
  private queue = Promise.resolve();
  constructor(stateDir = process.env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope')) {
    this.root = path.resolve(stateDir, 'artifacts', 'heapdumps');
  }
  async directory(create = true) {
    const state = path.dirname(path.dirname(this.root));
    if (create) await mkdir(state, { recursive: true, mode: 0o700 });
    for (const dir of [state, path.dirname(this.root), this.root]) {
      if (create && dir !== state) await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid storage directory');
    }
    if (create) await chmod(this.root, 0o700);
    return this.root;
  }
  private file(id: string, suffix: string) {
    const file = path.resolve(this.root, id + '.' + suffix);
    if (!idPattern.test(id) || path.dirname(file) !== this.root) throw new Error('Invalid artifact id');
    return file;
  }
  async get(id: string) {
    if (!idPattern.test(id)) return null;
    await this.directory();
    try {
      const { handle } = await openRegular(this.file(id, 'meta.json'), 64 * 1024);
      try {
        const record = metadata.parse(JSON.parse(await handle.readFile('utf8')));
        if (record.id !== id) return null;
        const data = await this.download(record);
        await data.close();
        return record;
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
  async download(record: HeapDump) {
    await this.directory();
    const { handle, size } = await openRegular(
      this.file(record.id, extension(record.type)),
      limits.fileBytes,
    );
    if (size !== record.sizeBytes) {
      await handle.close();
      throw new Error('Invalid artifact size');
    }
    return handle;
  }
  async list() {
    const records: HeapDump[] = [];
    for (const name of await readdir(await this.directory())) {
      if (!name.endsWith('.meta.json')) continue;
      const record = await this.get(name.slice(0, -10));
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }
  private serialize<T>(work: () => Promise<T>) {
    const result = this.queue.then(work);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  private async remove(record: HeapDump) {
    await rm(this.file(record.id, extension(record.type)), { force: true });
    await rm(this.file(record.id, 'meta.json'), { force: true });
  }
  delete(id: string) {
    return this.serialize(async () => {
      const record = await this.get(id);
      if (!record) return false;
      await this.remove(record);
      return true;
    });
  }
  async save(
    input: Omit<HeapDump, 'id' | 'sizeBytes' | 'createdAt' | 'kept' | 'summary'>,
    stagingDir: string,
    source: string,
    signal: AbortSignal,
    summarize: (file: FileHandle, size: number, filePath: string) => Promise<unknown>,
  ) {
    await this.directory();
    const id = randomUUID(),
      data = this.file(id, extension(input.type)),
      meta = this.file(id, 'meta.json');
    // Keep partial copies with the session so startup recovery also removes interrupted writes.
    if (path.dirname(stagingDir) !== this.root || !(await lstat(stagingDir)).isDirectory())
      throw new Error('Invalid staging directory');
    const tmp = path.join(stagingDir, id + '.tmp'),
      sidecar = path.join(stagingDir, id + '.meta.tmp');
    if (
      path.dirname(source) !== path.join(stagingDir, 'output') ||
      !(await lstat(path.dirname(source))).isDirectory()
    )
      throw new Error('Invalid capture output');
    const { handle, size } = await openRegular(source, limits.fileBytes);
    try {
      await pipeline(
        handle.createReadStream({ end: size - 1 }),
        (
          await open(
            tmp,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            0o600,
          )
        ).createWriteStream(),
        { signal },
      );
      const staged = await openRegular(tmp, limits.fileBytes);
      let summary: unknown;
      try {
        if (staged.size !== size) throw new Error('Incomplete copy');
        summary = await summarize(staged.handle, size, tmp);
      } finally {
        await staged.handle.close();
      }
      return await this.serialize(async () => {
        signal.throwIfAborted();
        const records = await this.list();
        const record = metadata.parse({
          ...input,
          id,
          sizeBytes: size,
          createdAt: Date.now(),
          kept: false,
          summary,
        });
        const victims: HeapDump[] = [];
        let bytes = size + records.reduce((sum, r) => sum + r.sizeBytes, 0);
        while (records.length - victims.length >= limits.count || bytes > limits.totalBytes) {
          const victim = records.find((r) => !r.kept && !victims.includes(r));
          if (!victim) throw new HeapError(507, 'quota_exceeded', 'Delete a kept dump to free space.');
          victims.push(victim);
          bytes -= victim.sizeBytes;
        }
        const file = await open(
          sidecar,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await file.writeFile(JSON.stringify(record));
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        for (const victim of victims) await this.remove(victim);
        // Publish the raw file last. A crash between renames cannot leave an
        // unaccounted heap, and readers ignore incomplete metadata pairs.
        await rename(sidecar, meta);
        try {
          await rename(tmp, data);
        } catch (error) {
          await rm(meta, { force: true });
          throw error;
        }
        return record;
      });
    } finally {
      await handle.close();
      await Promise.all([tmp, sidecar].map((file) => rm(file, { force: true })));
    }
  }
}
