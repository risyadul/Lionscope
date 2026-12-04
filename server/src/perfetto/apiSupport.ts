/** Minimum Android API level supported for Perfetto system trace capture (ADR 0005). */
export const MIN_PERFETTO_API = 29;
/** First Android API level with `android.surfaceflinger.frametimeline`. */
export const FRAMETIMELINE_API = 31;
/** First Android API level where `adb shell rm` can delete `/data/misc/perfetto-traces/lionscope.pftrace`. */
export const RM_TRACE_SUPPORTED_API = 30;

export type PerfettoJankSource = 'frame_timeline' | 'sdk_frame_metrics' | 'sdk_only';

export interface PerfettoApiSupport {
  readonly apiLevel: number | null;
  readonly supported: boolean;
  readonly frameTimeline: boolean;
  readonly jankSource: PerfettoJankSource;
  readonly canDeleteTraceFile: boolean;
  readonly appVsSystemJankAttribution: boolean;
  readonly note: string;
}

/**
 * Evaluates Perfetto capture and jank-attribution capabilities for an Android API level (ADR 0005).
 * API 31+ supports FrameTimeline; API 29–30 supports capture/thread states/GC/CPU frame breakdowns
 * while jank comes from SDK FrameMetrics without app-against-system attribution; API <= 28 is SDK-only.
 */
export function evaluatePerfettoApiSupport(apiLevel: number | null): PerfettoApiSupport {
  if (apiLevel === null || !Number.isInteger(apiLevel) || apiLevel < 1) {
    return {
      apiLevel: null,
      supported: false,
      frameTimeline: false,
      jankSource: 'sdk_only',
      canDeleteTraceFile: false,
      appVsSystemJankAttribution: false,
      note: 'Could not read ro.build.version.sdk from the device; Perfetto capture requires API 29+.',
    };
  }
  if (apiLevel < MIN_PERFETTO_API) {
    return {
      apiLevel,
      supported: false,
      frameTimeline: false,
      jankSource: 'sdk_only',
      canDeleteTraceFile: false,
      appVsSystemJankAttribution: false,
      note: `API ${apiLevel} is not supported for Perfetto capture (requires API 29+); use the SDK-only timeline.`,
    };
  }
  if (apiLevel < FRAMETIMELINE_API) {
    return {
      apiLevel,
      supported: true,
      frameTimeline: false,
      jankSource: 'sdk_frame_metrics',
      canDeleteTraceFile: apiLevel >= RM_TRACE_SUPPORTED_API,
      appVsSystemJankAttribution: false,
      note: `API ${apiLevel} has no FrameTimeline: jank comes from SDK FrameMetrics with no app-against-system attribution. Perfetto provides thread states, GC, app sections and CPU-side frame breakdowns.`,
    };
  }
  return {
    apiLevel,
    supported: true,
    frameTimeline: true,
    jankSource: 'frame_timeline',
    canDeleteTraceFile: true,
    appVsSystemJankAttribution: true,
    note: `API ${apiLevel} supports Perfetto capture with FrameTimeline app-against-system jank attribution.`,
  };
}
