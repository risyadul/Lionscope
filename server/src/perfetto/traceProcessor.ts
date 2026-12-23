import { spawn } from 'node:child_process';
import { mkdtemp, rm, lstat as stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcessLike } from '../adb/adb.ts';
import { evaluatePerfettoApiSupport } from './apiSupport.ts';
import { PerfettoError } from './errors.ts';
import { buildPerfettoQuerySql, MAX_PARSED_CAPTURE_BYTES, parsePerfettoQueryOutput } from './queries.ts';
import type { ParsedSystemTrace } from './queries.ts';

/** One-shot `trace_processor_shell` timeout (ADR 0005). */
export const TRACE_PROCESSOR_TIMEOUT_MS = 10_000;
/** Max trace file size accepted for parsing (ADR 0005: 128 MB). */
export const MAX_TRACE_BYTES = 128 * 1024 * 1024;
/** Max raw CSV stdout read from `trace_processor_shell` before failing safely. */
export const MAX_QUERY_STDOUT_BYTES = 32 * 1024 * 1024;

const CLEAN_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'WINDIR',
  'LANG',
  'LC_ALL',
] as const;

/** Minimal clean env that strips `AI_AGENT`, `CLAUDECODE`, etc. so `trace_processor_shell` never enters agent mode. */
export function cleanTraceProcessorEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CLEAN_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export type TraceProcessorSpawn = (
  binaryPath: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
) => ChildProcessLike;

export interface RunTraceProcessorOptions {
  binaryPath: string;
  tracePath: string;
  packageName: string;
  pid: number | null;
  apiLevel: number;
  timeoutMs?: number;
  maxTraceBytes?: number;
  maxParsedBytes?: number;
  signal?: AbortSignal;
  spawnProcess?: TraceProcessorSpawn;
}

const defaultSpawn: TraceProcessorSpawn = (binaryPath, args, options) =>
  spawn(binaryPath, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: options.env,
  });

/**
 * Runs `trace_processor_shell` one-shot (`query --no-agent --format csv --quiet --no-progress -f <sql> <trace>`)
 * in a child process with a 10 s timeout, a 128 MB trace cap, and a clean environment.
 */
export async function runTraceProcessorQueries(
  options: RunTraceProcessorOptions,
): Promise<ParsedSystemTrace> {
  const maxTraceBytes = options.maxTraceBytes ?? MAX_TRACE_BYTES;
  let info;
  try {
    info = await stat(options.tracePath);
  } catch {
    throw new PerfettoError('capture_failed', 'Trace file is missing and cannot be parsed.');
  }
  if (!info.isFile()) {
    throw new PerfettoError('capture_failed', 'Trace path is not a regular file.');
  }
  if (info.size === 0) {
    throw new PerfettoError('capture_failed', 'Trace file is empty (0 bytes).');
  }
  if (info.size > maxTraceBytes) {
    throw new PerfettoError(
      'trace_too_large',
      `Trace file is ${info.size} bytes, exceeding the ${maxTraceBytes}-byte cap.`,
      { sizeBytes: info.size, maxTraceBytes },
    );
  }

  const sql = buildPerfettoQuerySql({
    packageName: options.packageName,
    pid: options.pid,
    apiLevel: options.apiLevel,
  });
  const support = evaluatePerfettoApiSupport(options.apiLevel);

  const stdout = await runTraceSql(options, sql, MAX_QUERY_STDOUT_BYTES);
  return parsePerfettoQueryOutput(stdout, {
    frameTimelineQueried: support.frameTimeline,
    maxBytes: options.maxParsedBytes ?? MAX_PARSED_CAPTURE_BYTES,
  });
}

export async function runTraceSql(
  options: Pick<
    RunTraceProcessorOptions,
    'tracePath' | 'binaryPath' | 'signal' | 'timeoutMs' | 'spawnProcess'
  >,
  sql: string,
  maxStdoutBytes: number,
): Promise<string> {
  const sqlDir = await mkdtemp(path.join(tmpdir(), 'lionscope-tp-sql-'));
  const sqlFile = path.join(sqlDir, 'queries.sql');
  try {
    await writeFile(sqlFile, sql, { mode: 0o600 });
    const args = [
      'query',
      '--no-agent',
      '--format',
      'csv',
      '--quiet',
      '--no-progress',
      '-f',
      sqlFile,
      options.tracePath,
    ];
    return await execTraceProcessor(options.binaryPath, args, {
      timeoutMs: options.timeoutMs ?? TRACE_PROCESSOR_TIMEOUT_MS,
      maxStdoutBytes,
      ...(options.signal ? { signal: options.signal } : {}),
      spawnProcess: options.spawnProcess ?? defaultSpawn,
    });
  } finally {
    await rm(sqlDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function execTraceProcessor(
  binaryPath: string,
  args: readonly string[],
  options: {
    timeoutMs: number;
    maxStdoutBytes: number;
    signal?: AbortSignal;
    spawnProcess: TraceProcessorSpawn;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = options.spawnProcess(binaryPath, args, { env: cleanTraceProcessorEnv() });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let exitCode: number | null | undefined;
    let ended = false;
    let settled = false;

    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) {
        child.kill('SIGKILL');
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, stdoutBytes).toString('utf8'));
      }
    };

    const maybeDone = () => {
      if (!ended || exitCode === undefined) return;
      if (exitCode === 0) {
        finish(null);
      } else {
        const detail = stderr.trim() || `exit code ${exitCode}`;
        finish(new PerfettoError('capture_failed', `trace_processor_shell failed: ${detail.slice(0, 500)}`));
      }
    };

    const timer = setTimeout(
      () =>
        finish(
          new PerfettoError(
            'capture_failed',
            `trace_processor_shell timed out after ${options.timeoutMs} ms.`,
          ),
        ),
      options.timeoutMs,
    );

    const onAbort = () => finish(new PerfettoError('capture_failed', 'trace_processor_shell aborted.'));
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      stdoutBytes += buf.length;
      if (stdoutBytes > options.maxStdoutBytes) {
        finish(
          new PerfettoError(
            'capture_failed',
            `trace_processor_shell output exceeded ${options.maxStdoutBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    child.stdout?.on('end', () => {
      ended = true;
      maybeDone();
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (text: string) => {
      stderr = (stderr + text).slice(-4096);
    });
    child.on('exit', (code) => {
      exitCode = code;
      if (!child.stdout) ended = true;
      maybeDone();
    });
    child.on('error', (error) => {
      finish(
        new PerfettoError(
          'trace_processor_unavailable',
          `Failed to run trace_processor_shell: ${error.message}`,
        ),
      );
    });
  });
}
