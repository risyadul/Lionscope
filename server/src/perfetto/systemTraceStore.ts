import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { isValidPackageName, isValidSerial } from '@lionscope/protocol';
import { evaluatePerfettoApiSupport } from './apiSupport.ts';
import { MAX_TRACE_BYTES } from './traceProcessor.ts';
import { PerfettoError } from './errors.ts';
import type { PerfettoApiSupport } from './apiSupport.ts';
import type { ParsedSystemTrace } from './queries.ts';

export const MAX_SYSTEM_TRACES = 10;
export const MAX_SYSTEM_TRACES_DISK_BYTES = 512 * 1024 * 1024;
export const TRACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const metadata = z
  .object({
    id: z.string().regex(TRACE_ID),
    serial: z.string().refine(isValidSerial),
    packageName: z.string().refine(isValidPackageName),
    pid: z.number().int().positive().nullable(),
    apiLevel: z.number().int().min(29),
    startedAt: z.number().int().nonnegative().max(8640000000000000),
    stoppedAt: z.number().int().nonnegative().max(8640000000000000),
    durationCapMs: z.number().int().positive(),
    sizeBytes: z.number().int().positive().max(MAX_TRACE_BYTES),
    kept: z.boolean().default(false),
    engine: z.enum(['adb', 'android-cli']).default('adb'),
    deviceCleanup: z.enum(['deleted', 'shrunk', 'failed', 'android-cli']),
  })
  .refine((m) => m.stoppedAt >= m.startedAt);

export type TraceParseStatus =
  'parsed' | 'trace_processor_unconfirmed' | 'trace_processor_unavailable' | 'parse_failed';

export type DeviceCleanupStatus = 'deleted' | 'shrunk' | 'failed' | 'android-cli';

export interface StoredSystemTrace {
  readonly id: string;
  kept?: boolean;
  engine?: 'adb' | 'android-cli';
  readonly serial: string;
  readonly packageName: string;
  readonly pid: number | null;
  readonly apiLevel: number;
  readonly apiSupport: PerfettoApiSupport;
  readonly startedAt: number;
  readonly stoppedAt: number;
  readonly durationCapMs: number;
  readonly sizeBytes: number;
  /** Local `.pftrace` path in the private trace directory (retained for P2 export and deferred parsing). */
  readonly filePath: string;
  readonly deviceCleanup: DeviceCleanupStatus;
  parseStatus: TraceParseStatus;
  parseError?: string;
  parsed: ParsedSystemTrace | null;
}

export interface SystemTraceStoreOptions {
  maxTraces?: number;
  maxDiskBytes?: number;
  /** State directory override (tests). */
  baseTmpDir?: string;
}

function privateFile<T>(file: string, read: (fd: number, size: number) => T): T {
  const before = lstatSync(file);
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) throw new Error('Unsafe trace file');
  const repair = process.platform !== 'win32' && (before.mode & 0o777) !== 0o600;
  const fd = openSync(
    file,
    (repair ? constants.O_RDWR : constants.O_RDONLY) |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || before.dev !== info.dev || before.ino !== info.ino)
      throw new Error('Unsafe trace file');
    if (repair) fchmodSync(fd, 0o600);
    return read(fd, info.size);
  } finally {
    closeSync(fd);
  }
}

/** Only small sidecars and filesystem metadata are read synchronously. Raw trace bytes stay on disk. */
export class SystemTraceStore {
  private readonly dir: string;
  private captures: StoredSystemTrace[] = [];
  private closed = false;
  constructor(private readonly options: SystemTraceStoreOptions = {}) {
    const root = path.resolve(
      options.baseTmpDir || process.env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope'),
    );
    this.dir = path.join(root, 'artifacts', 'traces');
    if (!lstatSync(this.dir, { throwIfNoEntry: false })) return;
    this.checkDirectory();
    const names = new Set(readdirSync(this.dir));
    for (const name of names) {
      // Other ports share this directory. Allow in-flight writers time to publish both files.
      const match =
        /^([a-z0-9][a-z0-9_-]{0,63})(\.tmp\.pftrace|\.meta\.json\.tmp|\.pftrace|\.meta\.json)$/.exec(name);
      if (!match) continue;
      const [, key, suffix] = match;
      if (suffix?.includes('.tmp') || !names.has(key + (suffix === '.pftrace' ? '.meta.json' : '.pftrace'))) {
        try {
          const file = path.join(this.dir, name);
          const info = lstatSync(file);
          if (info.isFile() && info.nlink === 1 && Date.now() - info.mtimeMs > 3600000) rmSync(file);
        } catch {
          /* Best effort recovery of abandoned files. */
        }
        continue;
      }
      if (!name.endsWith('.meta.json')) continue;
      const id = name.slice(0, -10);
      if (!TRACE_ID.test(id)) continue;
      try {
        const meta = privateFile(this.file(id, '.meta.json'), (fd, size) => {
          if (size > 4096) throw new Error('Oversized trace metadata');
          return metadata.parse(JSON.parse(readFileSync(fd, 'utf8')));
        });
        const filePath = this.file(id, '.pftrace');
        if (meta.id !== id || privateFile(filePath, (_, size) => size) !== meta.sizeBytes) continue;
        this.captures.push({
          ...meta,
          filePath,
          apiSupport: evaluatePerfettoApiSupport(meta.apiLevel),
          parseStatus: 'trace_processor_unconfirmed',
          parsed: null,
        });
      } catch {
        /* Skip incomplete, malformed or unsafe file pairs. */
      }
    }
    this.captures.sort((a, b) => a.stoppedAt - b.stoppedAt);
    this.makeRoom(0, 0);
  }
  private checkDirectory() {
    for (const dir of [path.dirname(path.dirname(this.dir)), path.dirname(this.dir), this.dir]) {
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new PerfettoError('capture_failed', 'Unsafe trace directory.');
      if (dir === this.dir && process.platform !== 'win32') chmodSync(dir, 0o700);
    }
  }
  private file(id: string, suffix: string) {
    const file = path.resolve(this.dir, id + suffix);
    if (!TRACE_ID.test(id) || path.dirname(file) !== this.dir)
      throw new PerfettoError('capture_failed', 'Invalid trace ID.');
    return file;
  }
  async traceFilePath(id: string) {
    const file = this.file(id, '.tmp.pftrace');
    if (this.closed || this.get(id)) throw new PerfettoError('capture_failed', 'Trace unavailable.');
    this.checkDirectory();
    closeSync(
      openSync(
        file,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
        0o600,
      ),
    );
    return file;
  }
  private save(record: StoredSystemTrace) {
    const meta = metadata.parse(record);
    const tmp = this.file(record.id, '.meta.json.tmp');
    const fd = openSync(
      tmp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      try {
        writeFileSync(fd, JSON.stringify(meta));
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file(record.id, '.meta.json'));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  async add(record: StoredSystemTrace): Promise<StoredSystemTrace> {
    this.checkDirectory();
    if (this.closed || this.get(record.id) || record.filePath !== this.file(record.id, '.tmp.pftrace'))
      throw new PerfettoError('capture_failed', 'Invalid trace staging file.');
    const filePath = this.file(record.id, '.pftrace');
    try {
      const sizeBytes = privateFile(record.filePath, (_, size) => size);
      if (!sizeBytes || sizeBytes > MAX_TRACE_BYTES)
        throw new PerfettoError(sizeBytes ? 'trace_too_large' : 'capture_failed', 'Invalid trace size.');
      const stored = { ...record, kept: record.kept ?? false, filePath, sizeBytes };
      metadata.parse(stored);
      if (lstatSync(filePath, { throwIfNoEntry: false }))
        throw new PerfettoError('capture_failed', 'Trace ID already exists.');
      this.makeRoom(sizeBytes, 1);
      renameSync(record.filePath, filePath);
      try {
        this.save(stored);
      } catch (error) {
        rmSync(filePath, { force: true });
        throw error;
      }
      this.captures.push(stored);
      return stored;
    } finally {
      rmSync(record.filePath, { force: true });
    }
  }
  setKept(id: string, kept: boolean) {
    this.checkDirectory();
    const record = this.get(id);
    if (!record || this.closed) throw new PerfettoError('capture_not_found', 'Trace not found.');
    this.save({ ...record, kept });
    record.kept = kept;
  }
  list() {
    return [...this.captures];
  }
  get(id: string) {
    return this.captures.find((c) => c.id === id) ?? null;
  }
  get totalDiskBytes() {
    return this.captures.reduce((sum, c) => sum + c.sizeBytes, 0);
  }
  async close() {
    this.closed = true;
  }
  private makeRoom(bytes: number, count: number) {
    const remove: StoredSystemTrace[] = [];
    let total = this.totalDiskBytes + bytes;
    for (const c of this.captures) {
      if (
        total <= (this.options.maxDiskBytes ?? MAX_SYSTEM_TRACES_DISK_BYTES) &&
        this.captures.length + count - remove.length <= (this.options.maxTraces ?? MAX_SYSTEM_TRACES)
      )
        break;
      if (!c.kept) {
        remove.push(c);
        total -= c.sizeBytes;
      }
    }
    if (
      count &&
      (total > (this.options.maxDiskBytes ?? MAX_SYSTEM_TRACES_DISK_BYTES) ||
        this.captures.length + count - remove.length > (this.options.maxTraces ?? MAX_SYSTEM_TRACES))
    )
      throw new PerfettoError('capture_failed', 'Trace quota full. Unpin a kept trace first.');
    for (const c of remove) {
      rmSync(c.filePath, { force: true });
      rmSync(this.file(c.id, '.meta.json'), { force: true });
      this.captures.splice(this.captures.indexOf(c), 1);
    }
  }
}
