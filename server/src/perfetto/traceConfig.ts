import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import { isValidPackageName } from '@lionscope/protocol';
import { IS_BUNDLE } from '../config.ts';
import { PerfettoError } from './errors.ts';

/** Allowed capture duration window (ms): always bounded with a hard cap. */
export const MIN_CAPTURE_DURATION_MS = 5_000;
export const MAX_CAPTURE_DURATION_MS = 120_000;
export const DEFAULT_CAPTURE_DURATION_MS = 60_000;

/** 64 MB ring buffer for ftrace (buffer 0) and 4 MB ring buffer for process_stats + frametimeline (buffer 1). */
export const FTRACE_BUFFER_SIZE_KB = 65_536;
export const AUX_BUFFER_SIZE_KB = 4_096;
export const FLUSH_PERIOD_MS = 5_000;

/** Minimal ~0.1 s trace used on API 29 after pulling to shrink the fixed trace file when `rm` is denied. */
export const SHRINK_TRACE_DURATION_MS = 100;
export const SHRINK_BUFFER_SIZE_KB = 64;

export const PERFETTO_FTRACE_EVENTS: readonly string[] = [
  'sched/sched_switch',
  'sched/sched_waking',
  'sched/sched_wakeup',
  'sched/sched_wakeup_new',
  'sched/sched_blocked_reason',
  'task/task_newtask',
  'task/task_rename',
  'sched/sched_process_exit',
  'sched/sched_process_free',
];

export const PERFETTO_ATRACE_CATEGORIES: readonly string[] = [
  'am',
  'wm',
  'view',
  'gfx',
  'input',
  'dalvik',
  'res',
  'binder_driver',
  'aidl',
  'database',
  'network',
];

export interface TraceConfigOptions {
  packageName: string;
  durationMs?: number;
}

export interface DecodedBufferConfig {
  size_kb?: number;
  fill_policy?: string;
}

export interface DecodedFtraceConfig {
  ftrace_events?: string[];
  atrace_categories?: string[];
  atrace_apps?: string[];
  compact_sched?: { enabled?: boolean };
}

export interface DecodedProcessStatsConfig {
  scan_all_processes_on_start?: boolean;
}

export interface DecodedDataSourceConfig {
  name?: string;
  target_buffer?: number;
  ftrace_config?: DecodedFtraceConfig;
  process_stats_config?: DecodedProcessStatsConfig;
}

export interface DecodedTraceConfig {
  buffers: DecodedBufferConfig[];
  data_sources: Array<{ config?: DecodedDataSourceConfig }>;
  duration_ms?: number;
  flush_period_ms?: number;
}

export function resolvePerfettoProtosDir(
  moduleUrl: string = import.meta.url,
  bundled: boolean = IS_BUNDLE,
): string {
  return fileURLToPath(new URL(bundled ? './perfetto-protos' : './protos', moduleUrl));
}

let cachedTraceConfigType: protobuf.Type | null = null;
let cachedProtosDir: string | null = null;

function loadTraceConfigType(protosDir: string = resolvePerfettoProtosDir()): protobuf.Type {
  if (cachedTraceConfigType && cachedProtosDir === protosDir) return cachedTraceConfigType;
  const root = new protobuf.Root();
  root.resolvePath = (_origin: string, target: string) =>
    path.isAbsolute(target) ? target : path.join(protosDir, target);
  root.loadSync('trace_config.proto', { keepCase: true });
  root.resolveAll();
  const type = root.lookupType('perfetto.protos.TraceConfig');
  cachedTraceConfigType = type;
  cachedProtosDir = protosDir;
  return type;
}

export function validateCaptureDurationMs(durationMs: number | undefined): number {
  const value = durationMs ?? DEFAULT_CAPTURE_DURATION_MS;
  if (!Number.isInteger(value) || value < MIN_CAPTURE_DURATION_MS || value > MAX_CAPTURE_DURATION_MS) {
    throw new PerfettoError(
      'capture_failed',
      `durationMs must be an integer between ${MIN_CAPTURE_DURATION_MS} and ${MAX_CAPTURE_DURATION_MS} (got ${String(value)})`,
    );
  }
  return value;
}

/**
 * Builds the server-owned TraceConfig object (ADR 0005). Only `packageName` and `durationMs` vary;
 * `atrace_apps` is always scoped to the single target package (never `"*"`).
 */
export function buildTraceConfigObject(options: TraceConfigOptions): Record<string, unknown> {
  if (!isValidPackageName(options.packageName)) {
    throw new PerfettoError('capture_failed', `Invalid Android package name: ${options.packageName}`);
  }
  const durationMs = validateCaptureDurationMs(options.durationMs);
  return {
    buffers: [
      { size_kb: FTRACE_BUFFER_SIZE_KB, fill_policy: 1 }, // RING_BUFFER
      { size_kb: AUX_BUFFER_SIZE_KB, fill_policy: 1 }, // RING_BUFFER
    ],
    data_sources: [
      {
        config: {
          name: 'linux.ftrace',
          target_buffer: 0,
          ftrace_config: {
            ftrace_events: [...PERFETTO_FTRACE_EVENTS],
            atrace_categories: [...PERFETTO_ATRACE_CATEGORIES],
            atrace_apps: [options.packageName],
            compact_sched: { enabled: true },
          },
        },
      },
      {
        config: {
          name: 'linux.process_stats',
          target_buffer: 1,
          process_stats_config: {
            scan_all_processes_on_start: true,
          },
        },
      },
      {
        config: {
          name: 'android.surfaceflinger.frametimeline',
          target_buffer: 1,
        },
      },
    ],
    duration_ms: durationMs,
    flush_period_ms: FLUSH_PERIOD_MS,
  };
}

/**
 * Encodes Lionscope's single cross-API binary TraceConfig protobuf using the vendored Perfetto v59.1
 * protos. Unknown fields (`compact_sched`) and data sources (`android.surfaceflinger.frametimeline`) are
 * skipped by Android 10/11's binary parser, so one config serves API 29–36.
 */
export function encodeTraceConfig(
  options: TraceConfigOptions,
  protosDir: string = resolvePerfettoProtosDir(),
): Uint8Array {
  const TraceConfig = loadTraceConfigType(protosDir);
  const payload = buildTraceConfigObject(options);
  const verificationError = TraceConfig.verify(payload);
  if (verificationError) {
    throw new PerfettoError('capture_failed', `Invalid TraceConfig payload: ${verificationError}`);
  }
  return TraceConfig.encode(TraceConfig.create(payload)).finish();
}

/**
 * Encodes a minimal ~0.1 s empty TraceConfig used on API 29 to overwrite and shrink
 * `/data/misc/perfetto-traces/lionscope.pftrace` when SELinux denies `rm`.
 */
export function encodeMinimalShrinkTraceConfig(protosDir: string = resolvePerfettoProtosDir()): Uint8Array {
  const TraceConfig = loadTraceConfigType(protosDir);
  const payload = {
    buffers: [{ size_kb: SHRINK_BUFFER_SIZE_KB, fill_policy: 1 }],
    data_sources: [],
    duration_ms: SHRINK_TRACE_DURATION_MS,
  };
  const verificationError = TraceConfig.verify(payload);
  if (verificationError) {
    throw new PerfettoError('capture_failed', `Invalid shrink TraceConfig payload: ${verificationError}`);
  }
  return TraceConfig.encode(TraceConfig.create(payload)).finish();
}

/** Decodes a binary TraceConfig protobuf using the same vendored Perfetto v59.1 protos. */
export function decodeTraceConfig(
  bytes: Uint8Array,
  protosDir: string = resolvePerfettoProtosDir(),
): DecodedTraceConfig {
  const TraceConfig = loadTraceConfigType(protosDir);
  const decoded = TraceConfig.decode(bytes);
  return TraceConfig.toObject(decoded, {
    enums: String,
    arrays: true,
    defaults: false,
  }) as DecodedTraceConfig;
}
