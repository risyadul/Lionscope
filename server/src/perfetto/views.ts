import { composeSummary, PERFETTO_COMPOSE_SLICES_LIMIT } from './queries.ts';
import { iso } from '../agent/views.ts';
import { PERFETTO_EXPORT_NOTICE } from './export.ts';
import type { ActiveCaptureInfo } from './systemTraceService.ts';
import type { StoredSystemTrace } from './systemTraceStore.ts';
import type { TraceProcessorResolution } from './traceProcessorResolver.ts';

/** Public view of trace_processor status (never exposes host cache paths to HTTP/agent callers). */
export function traceProcessorView(resolution: TraceProcessorResolution): Record<string, unknown> {
  if (resolution.status === 'ready') {
    return {
      status: 'ready',
      source: resolution.source,
      version: resolution.version,
      ...(resolution.sha256 ? { sha256: resolution.sha256 } : {}),
    };
  }
  if (resolution.status === 'confirmation_required') {
    return {
      status: 'confirmation_required',
      version: resolution.version,
      arch: resolution.arch,
      sizeBytes: resolution.sizeBytes,
      sha256: resolution.sha256,
      url: resolution.url,
      installCommand: resolution.installCommand,
    };
  }
  if (resolution.status === 'invalid_override') {
    return {
      status: 'invalid_override',
      envVar: resolution.envVar,
      error: resolution.error,
    };
  }
  return {
    status: 'unsupported_platform',
    platform: resolution.platform,
    arch: resolution.arch,
  };
}

export function activeCaptureView(active: ActiveCaptureInfo): Record<string, unknown> {
  return {
    id: active.id,
    engine: active.engine,
    state: active.state,
    serial: active.serial,
    packageName: active.packageName,
    pid: active.pid,
    apiLevel: active.apiLevel,
    apiSupport: active.apiSupport,
    startedAt: iso(active.startedAt),
    durationCapMs: active.durationCapMs,
  };
}

/** Public view of one completed capture (metadata + bounded query counts; never exposes host file paths). */
export function storedCaptureView(record: StoredSystemTrace): Record<string, unknown> {
  const parsed = record.parsed;
  return {
    id: record.id,
    engine: record.engine ?? 'adb',
    kept: record.kept ?? false,
    state: 'completed',
    serial: record.serial,
    packageName: record.packageName,
    pid: record.pid,
    apiLevel: record.apiLevel,
    apiSupport: record.apiSupport,
    startedAt: iso(record.startedAt),
    stoppedAt: iso(record.stoppedAt),
    durationMs: Math.max(0, record.stoppedAt - record.startedAt),
    durationCapMs: record.durationCapMs,
    sizeBytes: record.sizeBytes,
    deviceCleanup: record.deviceCleanup,
    parseStatus: record.parseStatus,
    exportUrl: `/api/system-trace/${encodeURIComponent(record.id)}/export.pftrace`,
    exportNotice: PERFETTO_EXPORT_NOTICE,
    ...(record.parseError
      ? {
          parseError:
            record.parseStatus === 'parse_failed'
              ? 'Trace processor failed to parse capture.'
              : record.parseError,
        }
      : {}),
    ...(parsed
      ? {
          parsed: {
            compose: composeSummary(parsed.composeSlices ?? []),
            composeSlicesTruncated: (parsed.composeSlices?.length ?? 0) >= PERFETTO_COMPOSE_SLICES_LIMIT,
            target: parsed.target,
            bounds: parsed.bounds,
            frameTimelineQueried: parsed.frameTimelineQueried,
            vsyncPeriodNs: parsed.vsyncPeriodNs,
            vsyncSampleCount: parsed.vsyncSampleCount,
            surfaceFlingerCounters: parsed.surfaceFlingerCounters,
            counts: {
              slices: parsed.slices.length,
              threadStates: parsed.threadStates.length,
              frameTimeline: parsed.frameTimeline.length,
              cpuFrames: parsed.cpuFrames.length,
              gcEvents: parsed.gcEvents.length,
              gcWaits: parsed.gcWaits.length,
            },
            estimatedBytes: parsed.estimatedBytes,
            truncated: parsed.truncated,
          },
        }
      : {}),
  };
}
