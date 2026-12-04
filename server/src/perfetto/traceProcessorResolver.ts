import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, constants, mkdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { errorMessage, log } from '../log.ts';
import { PerfettoError } from './errors.ts';
import { manifestEntryFor, TRACE_PROCESSOR_ENV, TRACE_PROCESSOR_VERSION } from './traceProcessorManifest.ts';
import type { TraceProcessorArch, TraceProcessorManifestEntry } from './traceProcessorManifest.ts';

export type TraceProcessorReady = {
  readonly status: 'ready';
  readonly source: 'env' | 'cache';
  readonly path: string;
  readonly version: string;
  readonly sha256?: string;
};

export type TraceProcessorConfirmationRequired = {
  readonly status: 'confirmation_required';
  readonly version: string;
  readonly arch: TraceProcessorArch;
  readonly sizeBytes: number;
  readonly url: string;
  readonly sha256: string;
  readonly cachePath: string;
  readonly installCommand: string;
};

export type TraceProcessorUnsupportedPlatform = {
  readonly status: 'unsupported_platform';
  readonly platform: NodeJS.Platform;
  readonly arch: string;
};

export type TraceProcessorInvalidOverride = {
  readonly status: 'invalid_override';
  readonly envVar: typeof TRACE_PROCESSOR_ENV;
  readonly error: string;
};

export type TraceProcessorResolution =
  | TraceProcessorReady
  | TraceProcessorConfirmationRequired
  | TraceProcessorUnsupportedPlatform
  | TraceProcessorInvalidOverride;

export type TraceProcessorFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface TraceProcessorResolverOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Base cache directory; defaults to `~/.cache/lionscope/trace_processor`. */
  cacheDir?: string;
  /** Injectable HTTP fetch (used by tests; production uses global `fetch`). */
  fetch?: TraceProcessorFetch;
  /** Optional manifest entry override (tests). */
  manifestEntryOverride?: TraceProcessorManifestEntry | null;
  /** Progress/inactivity timeout in ms reset on each received chunk (default 60 s). */
  downloadIdleTimeoutMs?: number;
  /** Overall hard cap on total download duration in ms (default 5 min). */
  downloadMaxTimeoutMs?: number;
  /** Optional override for SHA-256 hashing (tests verifying stat-based cache memoization). */
  hashFile?: (filePath: string) => Promise<{ sha256: string; bytes: number }>;
}

const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_MAX_TIMEOUT_MS = 5 * 60_000;

interface VerifiedCacheStamp {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export function defaultTraceProcessorCacheDir(): string {
  return path.join(homedir(), '.cache', 'lionscope', 'trace_processor');
}

export function cachePathForEntry(cacheDir: string, entry: TraceProcessorManifestEntry): string {
  return path.join(cacheDir, entry.sha256, entry.fileName);
}

async function defaultSha256File(filePath: string): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
    stream.on('error', reject);
  });
}

async function isExecutableRegularFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (platform !== 'win32') {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves `trace_processor_shell` without ever downloading silently.
 * - `LIONSCOPE_TRACE_PROCESSOR` always overrides the cache and skips downloads; an invalid path returns
 *   `{ status: 'invalid_override' }` instead of throwing so status reads and capture listings stay usable.
 * - Cached binaries under `~/.cache/lionscope/trace_processor/<sha>/` are verified by exact size and SHA-256.
 *   Status reads memoize verification by `(path, size, mtimeMs)`; `resolveForExecution()` always re-hashes
 *   before running the binary.
 * - Downloading requires an explicit call to `downloadConfirmed()` after one-time user confirmation in the
 *   CLI or settings-guarded HTTP endpoint — never triggered automatically or by an agent tool.
 */
export class TraceProcessorResolver {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly cacheDir: string;
  private readonly fetchImpl: TraceProcessorFetch;
  private readonly manifestEntryOverride: TraceProcessorManifestEntry | null | undefined;
  private readonly downloadIdleTimeoutMs: number;
  private readonly downloadMaxTimeoutMs: number;
  private readonly hashFileImpl: (filePath: string) => Promise<{ sha256: string; bytes: number }>;
  private verifiedStamp: VerifiedCacheStamp | null = null;
  private downloadInFlight: Promise<TraceProcessorReady> | null = null;

  constructor(options: TraceProcessorResolverOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.cacheDir = options.cacheDir ?? defaultTraceProcessorCacheDir();
    this.fetchImpl = options.fetch ?? fetch;
    this.manifestEntryOverride = options.manifestEntryOverride;
    this.downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;
    this.downloadMaxTimeoutMs = options.downloadMaxTimeoutMs ?? DEFAULT_DOWNLOAD_MAX_TIMEOUT_MS;
    this.hashFileImpl = options.hashFile ?? defaultSha256File;
  }

  manifestEntry(): TraceProcessorManifestEntry | null {
    if (this.manifestEntryOverride !== undefined) return this.manifestEntryOverride;
    return manifestEntryFor(this.platform, this.arch);
  }

  /**
   * Resolves an already-available binary (env override or SHA-256-verified cache) for status checks.
   * Never performs network I/O and never throws on an invalid `LIONSCOPE_TRACE_PROCESSOR` override.
   */
  resolve(): Promise<TraceProcessorResolution> {
    return this.resolveInternal({ forceHash: false });
  }

  /**
   * Resolves and strictly re-hashes the cached binary right before executing `trace_processor_shell`.
   * Never performs network I/O.
   */
  resolveForExecution(): Promise<TraceProcessorResolution> {
    return this.resolveInternal({ forceHash: true });
  }

  /**
   * Downloads and verifies `trace_processor_shell` v59.1 after explicit user confirmation.
   * Serializes concurrent download requests. Never called by `resolve()` or by any MCP/agent tool.
   */
  async downloadConfirmed(options: { signal?: AbortSignal } = {}): Promise<TraceProcessorReady> {
    const current = await this.resolve();
    if (current.status === 'ready') return current;
    if (current.status === 'invalid_override') {
      throw new PerfettoError('trace_processor_unavailable', current.error, { envVar: current.envVar });
    }
    if (current.status === 'unsupported_platform') {
      throw new PerfettoError(
        'trace_processor_unavailable',
        `No prebuilt trace_processor_shell ${TRACE_PROCESSOR_VERSION} is available for ${current.platform}/${current.arch}. Set ${TRACE_PROCESSOR_ENV} to a local trace_processor_shell binary.`,
        { platform: current.platform, arch: current.arch },
      );
    }

    if (this.downloadInFlight) return this.downloadInFlight;

    const entry = this.manifestEntry()!;
    const work = this.performDownload(entry, options.signal).finally(() => {
      this.downloadInFlight = null;
    });
    this.downloadInFlight = work;
    return work;
  }

  private async resolveInternal(options: { forceHash: boolean }): Promise<TraceProcessorResolution> {
    const override = this.env[TRACE_PROCESSOR_ENV]?.trim();
    if (override) {
      const resolvedPath = path.resolve(override);
      if (!(await isExecutableRegularFile(resolvedPath, this.platform))) {
        return {
          status: 'invalid_override',
          envVar: TRACE_PROCESSOR_ENV,
          error: `${TRACE_PROCESSOR_ENV} does not point to an executable file; fix or unset it to use the managed binary.`,
        };
      }
      return {
        status: 'ready',
        source: 'env',
        path: resolvedPath,
        version: 'custom',
      };
    }

    const entry = this.manifestEntry();
    if (!entry) {
      return {
        status: 'unsupported_platform',
        platform: this.platform,
        arch: this.arch,
      };
    }

    const cached = cachePathForEntry(this.cacheDir, entry);
    if (await this.isVerifiedCacheFile(cached, entry, options.forceHash)) {
      return {
        status: 'ready',
        source: 'cache',
        path: cached,
        version: TRACE_PROCESSOR_VERSION,
        sha256: entry.sha256,
      };
    }

    return {
      status: 'confirmation_required',
      version: TRACE_PROCESSOR_VERSION,
      arch: entry.arch,
      sizeBytes: entry.fileSize,
      url: entry.url,
      sha256: entry.sha256,
      cachePath: cached,
      installCommand: 'lionscope trace-processor install',
    };
  }

  private async isVerifiedCacheFile(
    filePath: string,
    entry: TraceProcessorManifestEntry,
    forceHash: boolean,
  ): Promise<boolean> {
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        this.verifiedStamp = null;
        return false;
      }
      if (info.size !== entry.fileSize) {
        this.verifiedStamp = null;
        log.warn(
          `Cached trace_processor size mismatch at ${filePath} (expected ${entry.fileSize}, got ${info.size}); removing`,
        );
        await rm(filePath, { force: true });
        return false;
      }
      if (
        !forceHash &&
        this.verifiedStamp !== null &&
        this.verifiedStamp.path === filePath &&
        this.verifiedStamp.size === info.size &&
        this.verifiedStamp.mtimeMs === info.mtimeMs &&
        this.verifiedStamp.sha256 === entry.sha256
      ) {
        return true;
      }
      const { sha256 } = await this.hashFileImpl(filePath);
      if (sha256 !== entry.sha256) {
        this.verifiedStamp = null;
        log.warn(`Cached trace_processor SHA-256 mismatch at ${filePath}; removing`);
        await rm(filePath, { force: true });
        return false;
      }
      if (this.platform !== 'win32' && !(await isExecutableRegularFile(filePath, this.platform))) {
        await chmod(filePath, 0o755);
      }
      const after = await stat(filePath);
      this.verifiedStamp = {
        path: filePath,
        size: after.size,
        mtimeMs: after.mtimeMs,
        sha256,
      };
      return true;
    } catch {
      this.verifiedStamp = null;
      return false;
    }
  }

  private async performDownload(
    entry: TraceProcessorManifestEntry,
    externalSignal?: AbortSignal,
  ): Promise<TraceProcessorReady> {
    const targetDir = path.join(this.cacheDir, entry.sha256);
    const targetPath = cachePathForEntry(this.cacheDir, entry);
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const tempPath = path.join(targetDir, `.download-${randomBytes(8).toString('hex')}.tmp`);

    const controller = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => controller.abort(new Error(`download stalled for ${this.downloadIdleTimeoutMs} ms`)),
        this.downloadIdleTimeoutMs,
      );
    };
    const maxTimer = setTimeout(
      () => controller.abort(new Error(`download exceeded ${this.downloadMaxTimeoutMs} ms`)),
      this.downloadMaxTimeoutMs,
    );
    resetIdleTimer();
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) onExternalAbort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(entry.url, { signal: controller.signal });
      } catch (error) {
        throw new PerfettoError(
          'trace_processor_unavailable',
          `Failed to download trace_processor_shell ${TRACE_PROCESSOR_VERSION}: ${errorMessage(error)}. For offline use, set ${TRACE_PROCESSOR_ENV} to a local binary.`,
          { url: entry.url },
        );
      }
      if (!response.ok || !response.body) {
        throw new PerfettoError(
          'trace_processor_unavailable',
          `Failed to download trace_processor_shell ${TRACE_PROCESSOR_VERSION}: HTTP ${response.status}. For offline use, set ${TRACE_PROCESSOR_ENV} to a local binary.`,
          { url: entry.url, httpStatus: response.status },
        );
      }

      const hash = createHash('sha256');
      let received = 0;
      const writer = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
      let writerError: Error | null = null;
      writer.on('error', (err) => {
        writerError = err;
      });
      const reader = response.body.getReader();

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (writerError) throw writerError;
          resetIdleTimer();
          received += value.byteLength;
          if (received > entry.fileSize) {
            throw new PerfettoError(
              'trace_processor_unavailable',
              `Downloaded trace_processor_shell exceeded expected size (${entry.fileSize} bytes).`,
              { expectedBytes: entry.fileSize },
            );
          }
          hash.update(value);
          if (!writer.write(value)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                writer.off('error', onError);
                resolve();
              };
              const onError = (err: Error) => {
                writer.off('drain', onDrain);
                reject(err);
              };
              writer.once('drain', onDrain);
              writer.once('error', onError);
            });
          }
        }
        if (writerError) throw writerError;
        await new Promise<void>((resolve, reject) => {
          const onFinish = () => {
            writer.off('error', onError);
            resolve();
          };
          const onError = (err: Error) => {
            writer.off('finish', onFinish);
            reject(err);
          };
          writer.once('finish', onFinish);
          writer.once('error', onError);
          writer.end();
        });
      } catch (error) {
        writer.destroy();
        await reader.cancel().catch(() => undefined);
        throw error;
      }

      if (received !== entry.fileSize) {
        throw new PerfettoError(
          'trace_processor_unavailable',
          `Downloaded trace_processor_shell size mismatch (expected ${entry.fileSize} bytes, got ${received}).`,
          { expectedBytes: entry.fileSize, actualBytes: received },
        );
      }

      const actualSha = hash.digest('hex');
      if (actualSha !== entry.sha256) {
        throw new PerfettoError(
          'trace_processor_unavailable',
          `Downloaded trace_processor_shell SHA-256 mismatch (expected ${entry.sha256}, got ${actualSha}).`,
          { expectedSha256: entry.sha256, actualSha256: actualSha },
        );
      }

      if (this.platform !== 'win32') {
        await chmod(tempPath, 0o755);
      }
      await rename(tempPath, targetPath);
      const finalStat = await stat(targetPath);
      this.verifiedStamp = {
        path: targetPath,
        size: finalStat.size,
        mtimeMs: finalStat.mtimeMs,
        sha256: actualSha,
      };

      return {
        status: 'ready',
        source: 'cache',
        path: targetPath,
        version: TRACE_PROCESSOR_VERSION,
        sha256: entry.sha256,
      };
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      if (error instanceof PerfettoError) throw error;
      throw new PerfettoError(
        'trace_processor_unavailable',
        `Failed to install trace_processor_shell ${TRACE_PROCESSOR_VERSION}: ${errorMessage(error)}`,
      );
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
