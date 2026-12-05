import { describe, expect, it } from 'vitest';
import { evaluatePerfettoApiSupport } from '../src/perfetto/apiSupport.ts';
import { PerfettoError } from '../src/perfetto/errors.ts';
import {
  AUX_BUFFER_SIZE_KB,
  decodeTraceConfig,
  DEFAULT_CAPTURE_DURATION_MS,
  encodeMinimalShrinkTraceConfig,
  encodeTraceConfig,
  FLUSH_PERIOD_MS,
  FTRACE_BUFFER_SIZE_KB,
  MAX_CAPTURE_DURATION_MS,
  MIN_CAPTURE_DURATION_MS,
  PERFETTO_ATRACE_CATEGORIES,
  PERFETTO_FTRACE_EVENTS,
  SHRINK_BUFFER_SIZE_KB,
  SHRINK_TRACE_DURATION_MS,
} from '../src/perfetto/traceConfig.ts';

describe('Perfetto binary TraceConfig round trip (vendored Perfetto v59.1 protos)', () => {
  it('encodes and decodes the server-owned TraceConfig with exact buffers, data sources and package scoping', () => {
    const encoded = encodeTraceConfig({
      packageName: 'com.example.shop',
      durationMs: 25_000,
    });
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(encoded.byteLength).toBeGreaterThan(100);

    const decoded = decodeTraceConfig(encoded);
    expect(decoded.duration_ms).toBe(25_000);
    expect(decoded.flush_period_ms).toBe(FLUSH_PERIOD_MS);

    expect(decoded.buffers).toEqual([
      { size_kb: FTRACE_BUFFER_SIZE_KB, fill_policy: 'RING_BUFFER' },
      { size_kb: AUX_BUFFER_SIZE_KB, fill_policy: 'RING_BUFFER' },
    ]);

    expect(decoded.data_sources).toHaveLength(3);

    const ftrace = decoded.data_sources[0]?.config;
    expect(ftrace?.name).toBe('linux.ftrace');
    expect(ftrace?.target_buffer).toBe(0);
    expect(ftrace?.ftrace_config?.ftrace_events).toEqual([...PERFETTO_FTRACE_EVENTS]);
    expect(ftrace?.ftrace_config?.atrace_categories).toEqual([...PERFETTO_ATRACE_CATEGORIES]);
    expect(ftrace?.ftrace_config?.atrace_apps).toEqual(['com.example.shop']);
    expect(ftrace?.ftrace_config?.compact_sched).toEqual({ enabled: true });

    const procStats = decoded.data_sources[1]?.config;
    expect(procStats?.name).toBe('linux.process_stats');
    expect(procStats?.target_buffer).toBe(1);
    expect(procStats?.process_stats_config).toMatchObject({ scan_all_processes_on_start: true });

    const frameTimeline = decoded.data_sources[2]?.config;
    expect(frameTimeline?.name).toBe('android.surfaceflinger.frametimeline');
    expect(frameTimeline?.target_buffer).toBe(1);
  });

  it('defaults duration_ms to DEFAULT_CAPTURE_DURATION_MS when omitted', () => {
    const decoded = decodeTraceConfig(encodeTraceConfig({ packageName: 'com.example.shop' }));
    expect(decoded.duration_ms).toBe(DEFAULT_CAPTURE_DURATION_MS);
  });

  it('encodes and decodes the minimal ~0.1 s shrink config for API 29 trace cleanup', () => {
    const decoded = decodeTraceConfig(encodeMinimalShrinkTraceConfig());
    expect(decoded.duration_ms).toBe(SHRINK_TRACE_DURATION_MS);
    expect(decoded.buffers).toEqual([{ size_kb: SHRINK_BUFFER_SIZE_KB, fill_policy: 'RING_BUFFER' }]);
    expect(decoded.data_sources).toEqual([]);
  });

  it('rejects wildcard or invalid package names and out-of-range durations', () => {
    expect(() => encodeTraceConfig({ packageName: '*' })).toThrow(PerfettoError);
    expect(() => encodeTraceConfig({ packageName: 'com.example;rm -rf /' })).toThrow(PerfettoError);
    expect(() =>
      encodeTraceConfig({ packageName: 'com.example.shop', durationMs: MIN_CAPTURE_DURATION_MS - 1 }),
    ).toThrow(PerfettoError);
    expect(() =>
      encodeTraceConfig({ packageName: 'com.example.shop', durationMs: MAX_CAPTURE_DURATION_MS + 1 }),
    ).toThrow(PerfettoError);
    expect(() => encodeTraceConfig({ packageName: 'com.example.shop', durationMs: 10_000.5 })).toThrow(
      PerfettoError,
    );
  });
});

describe('Perfetto API gating (ADR 0005)', () => {
  it('marks API 28 and below as unsupported (SDK-only)', () => {
    for (const apiLevel of [null, 23, 27, 28]) {
      const verdict = evaluatePerfettoApiSupport(apiLevel);
      expect(verdict.supported).toBe(false);
      expect(verdict.frameTimeline).toBe(false);
      expect(verdict.jankSource).toBe('sdk_only');
      expect(verdict.appVsSystemJankAttribution).toBe(false);
    }
  });

  it('marks API 29–30 as supported without FrameTimeline or app-against-system jank attribution', () => {
    const api29 = evaluatePerfettoApiSupport(29);
    expect(api29.supported).toBe(true);
    expect(api29.frameTimeline).toBe(false);
    expect(api29.jankSource).toBe('sdk_frame_metrics');
    expect(api29.appVsSystemJankAttribution).toBe(false);
    expect(api29.canDeleteTraceFile).toBe(false);

    const api30 = evaluatePerfettoApiSupport(30);
    expect(api30.supported).toBe(true);
    expect(api30.frameTimeline).toBe(false);
    expect(api30.jankSource).toBe('sdk_frame_metrics');
    expect(api30.appVsSystemJankAttribution).toBe(false);
    expect(api30.canDeleteTraceFile).toBe(true);
  });

  it('marks API 31+ as fully supported with FrameTimeline', () => {
    for (const apiLevel of [31, 34, 36]) {
      const verdict = evaluatePerfettoApiSupport(apiLevel);
      expect(verdict.supported).toBe(true);
      expect(verdict.frameTimeline).toBe(true);
      expect(verdict.jankSource).toBe('frame_timeline');
      expect(verdict.appVsSystemJankAttribution).toBe(true);
      expect(verdict.canDeleteTraceFile).toBe(true);
    }
  });
});
