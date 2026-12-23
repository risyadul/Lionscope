import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { summarySchema, type ArtifactAnalysisSummary } from './parser.ts';

const limit = 1024 * 1024;
const noFollow = constants.O_NOFOLLOW ?? 0;

export function analysisId(sha256: string, mode: string, version: string | null) {
  return createHash('sha256').update(`${sha256}:${mode}:${version}`).digest('hex');
}

async function privateDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.platform !== 'win32' && info.mode & 0o077))
    throw new Error('Unsafe cache directory');
}

/** Private, optional persistence. A broken or read-only state directory leaves the memory cache usable. */
export class AnalysisCache {
  private readonly entries = new Map<string, ArtifactAnalysisSummary>();
  private readonly dir: string;
  private pending?: Promise<void>;

  constructor(root = process.env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope')) {
    this.dir = path.join(root, 'artifacts', 'analyses');
  }

  private async files() {
    await privateDirectory(path.dirname(path.dirname(this.dir)));
    await privateDirectory(path.dirname(this.dir));
    await privateDirectory(this.dir);
    const files = [];
    for (const name of await readdir(this.dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(this.dir, name);
      const info = await lstat(file);
      if (info.isFile()) files.push({ file, time: info.mtimeMs });
    }
    files.sort((a, b) => b.time - a.time);
    for (const { file } of files.splice(10)) await unlink(file);
    return files;
  }

  private async load() {
    for (const { file } of (await this.files()).reverse()) {
      try {
        const fd = await open(file, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
        try {
          const info = await fd.stat();
          if (
            !info.isFile() ||
            info.size > limit ||
            info.nlink !== 1 ||
            (process.platform !== 'win32' && info.mode & 0o077)
          )
            continue;
          const data = Buffer.alloc(info.size);
          const { bytesRead } = await fd.read(data);
          if (bytesRead !== info.size) continue;
          const entry = summarySchema.parse(JSON.parse(data.toString('utf8')));
          if (
            entry.id === analysisId(entry.sha256, entry.analysisMode, entry.cliVersion) &&
            path.basename(file) === entry.id + '.json'
          )
            this.entries.set(entry.id, entry);
        } finally {
          await fd.close();
        }
      } catch {
        /* Ignore stale or invalid entries. */
      }
    }
  }

  async recent() {
    await (this.pending ??= this.load().catch(() => {}));
    return [...this.entries.values()].reverse();
  }

  async save(entry: ArtifactAnalysisSummary) {
    await this.recent();
    this.entries.delete(entry.id);
    this.entries.set(entry.id, entry);
    if (this.entries.size > 10) this.entries.delete(this.entries.keys().next().value!);
    this.pending = this.pending!.then(async () => {
      const json = JSON.stringify(entry);
      if (Buffer.byteLength(json) > limit) return;
      await this.files();
      const tmp = path.join(this.dir, randomUUID() + '.tmp');
      const fd = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
      try {
        try {
          await fd.writeFile(json);
        } finally {
          await fd.close();
        }
        await rename(tmp, path.join(this.dir, entry.id + '.json'));
      } finally {
        await unlink(tmp).catch(() => {});
      }
      await this.files();
    }).catch(() => {});
    await this.pending;
  }
}
