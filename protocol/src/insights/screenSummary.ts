/**
 * Pure per-screen-visit summary engine (ADR 0005), shared by the dashboard and MCP tools.
 *
 * Produces structured findings (time to ready, main-thread blocking, top libraries by synchronous
 * main-thread span self time, async work such as image loads, network by library with third-party
 * marking, database, layout inflation, jank, GC, and unlinked background work) where every finding
 * carries a `confidence` (`measured`, `sampled`, or `approximate`) and its `sources`. Overlaps are
 * always worded "during", never "caused by".
 *
 * Works on old-SDK input (device protocol < 16) from screens, stalls, inflation, HTTP, and frames
 * alone, and never depends on Perfetto (Perfetto fields are optional inputs enriched later).
 *
 * Like the rest of `protocol/src/insights/`, this module is dependency-free (safe for the browser
 * dashboard under a strict CSP).
 */
import {
  DEVICE_PROTOCOL_V16,
  FRAME_STAGES,
  MONO_NS_PATTERN,
  type AppStartupRun,
  type EmulatorRenderer,
  type FrameBreakdownSample,
  type FrameSample,
  type FrameStage,
  type HttpExchange,
  type InflateSample,
  type MethodStatsRow,
  type ScreenRef,
  type ScreenSpan,
  type SdkSpan,
  type SpanKind,
  type StallSample,
} from '../wire.ts';
import { summarizeFrames } from './frames.ts';
import { isNested, layoutName } from './layouts.ts';
import { statusClassOf, urlParts } from './network.ts';
import { dominantStage, type StageShare } from './screens.ts';
import { culpritFrame, culpritLabel } from './stalls.ts';

// ---------------------------------------------------------------------------
// Constants & shared types
// ---------------------------------------------------------------------------

export const FINDING_CONFIDENCES = ['measured', 'sampled', 'approximate'] as const;
export type FindingConfidence = (typeof FINDING_CONFIDENCES)[number];

export const SUMMARY_SOURCES = [
  'sdk_spans',
  'sdk_method_stats',
  'sdk_fully_drawn',
  'activity_fully_drawn',
  'sdk_stalls',
  'sdk_inflates',
  'sdk_http',
  'sdk_frames',
  'sdk_breakdown',
  'gfxinfo',
  'perfetto_thread_state',
  'perfetto_frame_timeline',
  'perfetto_cpu_frames',
  'perfetto_gc',
  'heuristic',
] as const;
export type SummarySource = (typeof SUMMARY_SOURCES)[number];

export type FindingSeverity = 'info' | 'warning' | 'critical';

export type FindingCategory =
  | 'time_to_ready'
  | 'main_thread_blocked'
  | 'top_libraries'
  | 'async_work'
  | 'network'
  | 'db'
  | 'inflation'
  | 'jank'
  | 'gc'
  | 'background_work';

export const APP_LIBRARY_LABEL = 'app';
export const UNKNOWN_LIBRARY_LABEL = 'unknown';

export const DEFAULT_TOP_LIBRARIES_LIMIT = 10;
/** Max quiet gap (ms) after the initial entry burst before the ready heuristic stops extending. */
export const READY_HEURISTIC_QUIET_GAP_MS = 500;
/** Upper bound (ms) for the approximate time-to-ready heuristic. */
export const READY_HEURISTIC_MAX_MS = 10_000;

export const MAIN_THREAD_BLOCKED_WARNING_MS = 100;
export const MAIN_THREAD_BLOCKED_CRITICAL_MS = 500;
export const INFLATION_WARNING_MS = 32;
export const INFLATION_CRITICAL_MS = 100;
export const JANK_WARNING_PERCENT = 5;
export const JANK_CRITICAL_PERCENT = 15;
export const GC_WARNING_MS = 50;
export const GC_CRITICAL_MS = 200;

/** Signed 64-bit integer max (`Long.MAX_VALUE`), matching wire validation for monotonic ns. */
const MAX_SIGNED_INT64 = 9_223_372_036_854_775_807n;

/** Fallback name emitted by the SDK recorder (`MethodLabelResolver.unresolvedMethodName`) for unresolved method ids. */
const UNRESOLVED_METHOD_NAME = /^#-?\d+$/;

// ---------------------------------------------------------------------------
// Input contracts
// ---------------------------------------------------------------------------

export interface ScreenVisitInput {
  /** Protocol 16 screen visit id; null on pre-v16 SDKs or synthetic visits. */
  id: number | null;
  /** Screen shown during this visit (null when in background / unknown). */
  screen: ScreenRef | null;
  /** Visit enter timestamp on the laptop wall clock (ms). */
  enterTs: number;
  /** Visit exit timestamp on the laptop wall clock (ms), or null while still active. */
  exitTs: number | null;
  /** Protocol 16 monotonic enter timestamp (decimal ns string), when available. */
  enterMonoNs?: string | null;
  /** Protocol 16 monotonic exit timestamp (decimal ns string), when available. */
  exitMonoNs?: string | null;
}

export type ReadyMarkSource = 'lionscope_report_fully_drawn' | 'activity_report_fully_drawn';

export interface ScreenReadyMark {
  source: ReadyMarkSource;
  /** Visit id that this mark belongs to, when known. */
  visit?: number;
  /** Screen name or className, when known. */
  screen?: string | null;
  /** Wall-clock timestamp (laptop ms) when the mark fired. */
  ts?: number;
  /** Monotonic timestamp (decimal ns string) when the mark fired (v16). */
  monoNs?: string;
  /** Direct duration from visit enter (ms), when already computed. */
  durationMs?: number;
}

export interface MethodStatsInput {
  visit: number;
  truncated: boolean;
  rows: readonly MethodStatsRow[];
  calls?: number;
  probeNsPerCall?: number;
  untracked?: number;
}

export interface PerfettoThreadState {
  runningMs: number;
  runnableMs: number;
  sleepingMs: number;
  ioWaitMs: number;
}

export interface PerfettoFrameTimelineSummary {
  totalFrames: number;
  /** Frames attributed to the app (`android_is_app_jank_type`). */
  appJankFrames: number;
  /** Frames attributed to SurfaceFlinger / system composer. */
  surfaceFlingerJankFrames: number;
  /** Other / unclassified janky frames. */
  otherJankFrames?: number;
  /** Measured vsync period (ms), when available. */
  vsyncPeriodMs?: number | null;
}

export interface PerfettoSlowFramePhase {
  /** Choreographer or RenderThread phase (e.g. `Choreographer#doFrame`, `RV OnBindView`, `dequeueBuffer`). */
  phase: string;
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface PerfettoCpuFramesSummary {
  totalFrames: number;
  /** Frames whose CPU time (`Choreographer#doFrame`..`DrawFrame`) exceeded `vsyncPeriodMs`. */
  slowCpuFrames: number;
  /** Measured device vsync period (ms), or 16.67 ms default when `vsyncPeriodEstimated` is true. */
  vsyncPeriodMs: number;
  /** True when HW_VSYNC was not captured and `vsyncPeriodMs` defaulted to 16.67 ms (60 Hz). */
  vsyncPeriodEstimated?: boolean;
  /** Slow-frame phase explanations from Perfetto. */
  phases?: readonly PerfettoSlowFramePhase[];
}

export interface PerfettoGcEvent {
  /** Monotonic start timestamp (decimal ns string), when available. */
  startNs?: string;
  /** Wall-clock start timestamp (laptop ms), when available. */
  ts?: number;
  /** Total GC event duration (ms). */
  durationMs: number;
  /** Main-thread stop-the-world pause duration (ms), when available. */
  pauseMs?: number;
  /** ART GC kind / reason. */
  kind?: string;
  /** Bytes freed by this GC, when available. */
  freedBytes?: number;
}

/** Per-section Perfetto truncation flags scoped to one visit's `[start, end)` window. */
export interface PerfettoTruncationFlags {
  /** Capture hit the 8 MB in-memory cap (`memory_cap`), affecting all sections. */
  memoryCap?: boolean;
  /** Main-thread `thread_state` rows hit SQL LIMIT before this visit ended. */
  threadState?: boolean;
  /** `actual_frame_timeline_slice` rows hit SQL LIMIT before this visit ended. */
  frameTimeline?: boolean;
  /** `android_frames` rows hit SQL LIMIT before this visit ended. */
  cpuFrames?: boolean;
  /** `thread_slice` rows hit SQL LIMIT before this visit ended (slow-frame phase explanations). */
  slices?: boolean;
  /** ART GC or GC-wait rows hit SQL LIMIT before this visit ended. */
  gc?: boolean;
}

/** Optional Perfetto system-trace inputs overlapping this visit (populated by #90). */
export interface PerfettoVisitInput {
  threadState?: PerfettoThreadState;
  /** API 31+ FrameTimeline jank attribution. */
  frameTimeline?: PerfettoFrameTimelineSummary;
  /** API 29–30 (or general) CPU frame durations and slow-frame phase explanations. */
  cpuFrames?: PerfettoCpuFramesSummary;
  /** ART GC events from `android_garbage_collection_events`. */
  gcEvents?: readonly PerfettoGcEvent[];
  /** True when visit bounds were mapped onto Perfetto via wall-clock fallback rather than both monotonic bounds. */
  approximate?: boolean;
  /**
   * True when the capture hit its 8 MB memory cap (affecting all sections), or shorthand when
   * per-section `truncatedSections` is not provided.
   */
  truncated?: boolean;
  /** Per-section truncation flags scoped to this visit's `[start, end)` window. */
  truncatedSections?: PerfettoTruncationFlags;
}

export interface SummaryEnvironment {
  /** Android API level of the target device (e.g. 28, 29, 30, 31, 36). */
  apiLevel?: number | null;
  /** True when running on an Android emulator. */
  isEmulator?: boolean;
  /** Emulator renderer mode when known (`host`, `software`, `unknown`). */
  emulatorRenderer?: EmulatorRenderer | null;
  /** App package name (`com.example.shop`) used to distinguish app code from third-party libraries. */
  packageName?: string | null;
  /** Negotiated SDK device protocol version (< 16 for legacy SDK; null when no SDK is linked). */
  protocolVersion?: number | null;
}

export interface ScreenSummaryInput {
  visit: ScreenVisitInput;
  /** Wall-clock reference time (ms) used to bound an ongoing visit (`exitTs === null`). */
  nowTs?: number;
  env?: SummaryEnvironment;
  readyMarks?: readonly ScreenReadyMark[];
  appStartups?: readonly AppStartupRun[];
  /**
   * Every protocol 16 span in the window (not pre-filtered to a single visit). Passing the full
   * window lets the engine deduplicate HTTP exchanges referenced by neighbouring visits' `api`
   * spans and resolve parent-child relationships (self time, nested inflations) across visit
   * boundaries.
   */
  spans?: readonly SdkSpan[];
  /** Spans dropped by the SDK ring buffer or server shedding. */
  droppedSpans?: number;
  methodStats?: MethodStatsInput | null;
  stalls?: readonly StallSample[];
  inflates?: readonly InflateSample[];
  http?: readonly HttpExchange[];
  breakdown?: readonly FrameBreakdownSample[];
  frames?: readonly FrameSample[];
  perfetto?: PerfettoVisitInput | null;
  topLibrariesLimit?: number;
}

// ---------------------------------------------------------------------------
// Output contracts
// ---------------------------------------------------------------------------

export interface FindingBase {
  confidence: FindingConfidence;
  sources: SummarySource[];
  headline: string;
  notes: string[];
}

export type TimeToReadyMethod =
  'lionscope_report_fully_drawn' | 'activity_report_fully_drawn' | 'heuristic' | 'unavailable';

export interface TimeToReadyFinding extends FindingBase {
  ms: number | null;
  method: TimeToReadyMethod;
}

export interface MainThreadBlockedFinding extends FindingBase {
  /** Total non-debugger main-thread stall duration during this visit (ms). */
  blockedMs: number;
  stallCount: number;
  worstStallMs: number | null;
  debuggerStallCount: number;
  topCulprit: string | null;
  /** Sum of derived self times across main-thread spans attributed to this visit (ms). */
  mainThreadSpanMs: number;
  longestMainThreadSpan: {
    name: string;
    kind: SpanKind;
    lib: string;
    thirdParty: boolean;
    ms: number;
  } | null;
  /** Running / Runnable / Sleeping / IO breakdown from Perfetto when present. */
  threadState: PerfettoThreadState | null;
}

export interface TopLibraryEntry {
  lib: string;
  thirdParty: boolean;
  /** Sum of derived main-thread self time for spans in this library (ms). */
  selfMs: number;
  /** Share of `totalMainThreadSelfMs` (0–100). */
  sharePercent: number;
  /** Sum of inclusive durations for main-thread spans in this library (ms). */
  inclusiveMs: number;
  spanCount: number;
  topSpan: { name: string; kind: SpanKind; selfMs: number; inclusiveMs: number } | null;
}

export interface TopLibrariesFinding extends FindingBase {
  available: boolean;
  totalMainThreadSelfMs: number;
  libraries: TopLibraryEntry[];
}

export interface NetworkLibrarySummary {
  lib: string;
  thirdParty: boolean;
  requestCount: number;
  failedCount: number;
  errorStatusCount: number;
  totalDurationMs: number;
  maxDurationMs: number | null;
  totalRequestBytes: number;
  totalResponseBytes: number;
  hosts: string[];
}

export interface NetworkFinding extends FindingBase {
  requestCount: number;
  completedCount: number;
  failedCount: number;
  pendingCount: number;
  errorStatusCount: number;
  mockedCount: number;
  startupCount: number;
  carriedOverCount: number;
  totalDurationMs: number;
  maxDurationMs: number | null;
  totalRequestBytes: number;
  totalResponseBytes: number;
  thirdPartyRequestCount: number;
  thirdPartyDurationMs: number;
  byLibrary: NetworkLibrarySummary[];
}

export interface DbLibrarySummary {
  lib: string;
  thirdParty: boolean;
  queryCount: number;
  mainThreadCount: number;
  totalMs: number;
  maxMs: number;
}

export interface DbFinding extends FindingBase {
  available: boolean;
  queryCount: number;
  mainThreadCount: number;
  mainThreadMs: number;
  backgroundCount: number;
  backgroundMs: number;
  /** Unlinked background DB spans matched only by monotonic time window (approximate). */
  duringVisitBackgroundCount: number;
  totalMs: number;
  maxMs: number | null;
  slowestQuery: {
    name: string;
    ms: number;
    thread: 'main' | number;
    lib: string;
    thirdParty: boolean;
  } | null;
  byLibrary: DbLibrarySummary[];
}

export interface InflationLibrarySummary {
  lib: string;
  thirdParty: boolean;
  count: number;
  totalMs: number;
}

export interface InflationFinding extends FindingBase {
  count: number;
  totalMs: number;
  maxMs: number | null;
  slowestLayout: string | null;
  byLibrary: InflationLibrarySummary[];
}

export interface JankFinding extends FindingBase {
  totalFrames: number;
  /** Janky frames (null on API 29–30 Perfetto-only without SDK FrameMetrics). */
  jankFrames: number | null;
  slowFrames: number | null;
  jankPercent: number | null;
  /** App-attributed jank frames from Perfetto FrameTimeline (API 31+ only). */
  appJankFrames: number | null;
  /** SurfaceFlinger / system jank frames from Perfetto FrameTimeline (API 31+ only). */
  surfaceFlingerJankFrames: number | null;
  otherJankFrames: number | null;
  appJankPercent: number | null;
  surfaceFlingerDominates: boolean;
  /** CPU frames exceeding `vsyncPeriodMs` from Perfetto `android_frames` (API 29–30). */
  slowCpuFrames: number | null;
  vsyncPeriodMs: number | null;
  dominantStage: StageShare | null;
  slowFramePhases: PerfettoSlowFramePhase[];
}

export interface GcFinding extends FindingBase {
  available: boolean;
  count: number;
  totalMs: number;
  maxMs: number | null;
  pauseMs: number | null;
  freedBytes: number | null;
}

export interface AsyncLibrarySummary {
  lib: string;
  thirdParty: boolean;
  spanCount: number;
  /** Number of `kind === 'image'` spans in this library. */
  imageCount: number;
  /** Union wall-clock time covered by spans in this library (ms); merges concurrent overlap. */
  wallMs: number;
  /** Sum of individual async span durations across concurrent requests (ms). */
  totalDurationMs: number;
  /** Longest single async span in this library (ms). */
  maxDurationMs: number;
  topSpan: { name: string; kind: SpanKind; ms: number } | null;
}

export interface AsyncWorkFinding extends FindingBase {
  spanCount: number;
  /** Number of `kind === 'image'` async spans during this visit. */
  imageCount: number;
  /** Union wall-clock time during which at least one async span was in flight (ms). */
  wallMs: number;
  /** Sum of individual async span durations across concurrent requests (ms). */
  totalDurationMs: number;
  /** Longest single async span (ms), or null when `spanCount === 0`. */
  maxDurationMs: number | null;
  /** Unlinked background async spans matched only by monotonic time window (approximate). */
  duringVisitCount: number;
  slowestSpan: {
    name: string;
    kind: SpanKind;
    lib: string;
    thirdParty: boolean;
    ms: number;
  } | null;
  byLibrary: AsyncLibrarySummary[];
}

export interface BackgroundLibrarySummary {
  lib: string;
  thirdParty: boolean;
  spanCount: number;
  totalSpanMs: number;
}

export interface BackgroundWorkFinding extends FindingBase {
  spanCount: number;
  totalSpanMs: number;
  byLibrary: BackgroundLibrarySummary[];
}

export interface CarriedOverSpanRef {
  id: number;
  kind: SpanKind;
  name: string;
  lib: string;
  thirdParty: boolean;
  thread: 'main' | number;
  ms: number;
}

export interface CarriedOverSummary {
  count: number;
  totalMs: number;
  spans: CarriedOverSpanRef[];
}

export interface OverheadEstimate {
  calls: number;
  probeNsPerCall: number;
  /** Warm-JIT lower bound in ms (`calls * probeNsPerCall / 1_000_000`). */
  lowerBoundMs: number;
}

export type SummaryNoteCode =
  | 'emulator_surfaceflinger_jank'
  | 'emulator_jank_caveat'
  | 'emulator_software_renderer'
  | 'instrumentation_overhead'
  | 'method_stats_truncated'
  | 'method_labels_unresolved'
  | 'spans_dropped'
  | 'spans_carried_over'
  | 'legacy_sdk'
  | 'api_29_30_perfetto_jank'
  | 'no_sdk_cpu_frames'
  | 'perfetto_trace_truncated';

export interface SummaryNote {
  code: SummaryNoteCode;
  message: string;
}

export interface ScreenSummaryFinding {
  category: FindingCategory;
  severity: FindingSeverity;
  headline: string;
  confidence: FindingConfidence;
  sources: SummarySource[];
  notes: string[];
}

export interface ScreenSummary {
  visit: {
    id: number | null;
    screen: ScreenRef | null;
    screenName: string;
    enterTs: number;
    exitTs: number | null;
    enterMonoNs: string | null;
    exitMonoNs: string | null;
    durationMs: number;
    ongoing: boolean;
    legacySdk: boolean;
  };
  /** Concise one-line headline suitable for `get_summary` and recent-visit lists. */
  headline: string;
  timeToReady: TimeToReadyFinding;
  mainThreadBlocked: MainThreadBlockedFinding;
  topLibraries: TopLibrariesFinding;
  asyncWork: AsyncWorkFinding;
  network: NetworkFinding;
  db: DbFinding;
  inflation: InflationFinding;
  jank: JankFinding;
  gc: GcFinding;
  backgroundWork: BackgroundWorkFinding;
  carriedOverSpans: CarriedOverSummary;
  overhead: OverheadEstimate | null;
  findings: ScreenSummaryFinding[];
  notes: SummaryNote[];
}

// ---------------------------------------------------------------------------
// Span attribution & self-time helpers (exported for reuse by timeline views)
// ---------------------------------------------------------------------------

/** How a span was attributed to a visit. */
export type SpanAttribution = 'causal' | 'main_thread' | 'during_visit';

export interface AttributedSpan {
  span: SdkSpan;
  startNs: bigint;
  durNs: bigint;
  endNs: bigint;
  /** `causal` (`span.visit === visit.id`) and `main_thread` are own work; `during_visit` is approximate background work. */
  attribution: SpanAttribution;
  /** True when the span counts as the visit's own work (main thread or causally linked). */
  ownWork: boolean;
  /** True when the span started in this visit and ended after `visit.exitMonoNs`. */
  carriedOver: boolean;
}

/**
 * Returns whether a span represents asynchronous or cross-thread work whose duration is wall-clock
 * time rather than synchronous execution blocking `span.thread`.
 *
 * Checks the Protocol 16 `async: true` flag and falls back to `kind === 'image'` so legacy v16 SDKs
 * without `async` remain compatible.
 */
export function isAsyncSpan(span: Pick<SdkSpan, 'kind' | 'async'>): boolean {
  return span.async === true || span.kind === 'image';
}

/**
 * Returns whether a main-thread span measures non-blocking async wall time (such as Glide/Coil
 * image loads or async tasks) rather than synchronous main-thread blocking.
 *
 * Blocking main-thread HTTP (`kind === 'api'` on `thread === 'main'`, e.g. OkHttp `execute()` or
 * `HttpURLConnection` on main) genuinely blocks the main thread and is never excluded, regardless
 * of whether an SDK set `async: true`.
 */
function isNonBlockingMainAsync(span: Pick<SdkSpan, 'kind' | 'thread' | 'async'>): boolean {
  return span.thread === 'main' && span.kind !== 'api' && isAsyncSpan(span);
}

/** Parses a non-negative 64-bit decimal nanosecond string without precision loss; returns null if invalid. */
export function parseMonoNs(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined || !MONO_NS_PATTERN.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= MAX_SIGNED_INT64 ? parsed : null;
}

/** Converts a relative nanosecond duration (`bigint`) to milliseconds (`number`). */
export function nsToMs(ns: bigint): number {
  return Number(ns) / 1_000_000;
}

/** Converts a legacy `ScreenSpan` (`{ start, end, screen }`) into a `ScreenVisitInput`. */
export function screenVisitFromSpan(span: ScreenSpan, id: number | null = null): ScreenVisitInput {
  return {
    id,
    screen: span.screen,
    enterTs: span.start,
    exitTs: span.end,
  };
}

/**
 * Classifies whether a library coordinate/label belongs to a third-party library rather than the
 * host app. Empty/`app`/`unknown` labels and labels matching `appPackageName` return `false`.
 */
export function isThirdPartyLibrary(lib: string | undefined, appPackageName?: string | null): boolean {
  if (lib === undefined || lib === '' || lib === APP_LIBRARY_LABEL || lib === UNKNOWN_LIBRARY_LABEL) {
    return false;
  }
  if (appPackageName) {
    if (
      lib === appPackageName ||
      lib.startsWith(`${appPackageName}.`) ||
      lib.startsWith(`${appPackageName}:`)
    ) {
      return false;
    }
  }
  return true;
}

function resolveLibraryLabel(
  lib: string | undefined,
  appPackageName: string | null | undefined,
  fallbackLabel: string,
): { lib: string; thirdParty: boolean } {
  if (lib === undefined || lib === '') {
    return { lib: fallbackLabel, thirdParty: false };
  }
  if (!isThirdPartyLibrary(lib, appPackageName)) {
    return { lib: APP_LIBRARY_LABEL, thirdParty: false };
  }
  return { lib, thirdParty: true };
}

/**
 * Attributes protocol 16 spans to `visit` following ADR 0005:
 * - A span with `visit` belongs exclusively to that visit (`causal`, own work).
 * - Otherwise it belongs to the visit whose half-open monotonic interval `[enterMonoNs, exitMonoNs)`
 *   contains its `startNs`: main-thread spans are own work (`main_thread`), while background spans
 *   are marked `during_visit` (`ownWork: false`, approximate confidence).
 * - Any attributed span whose `endNs > exitMonoNs` stays with this visit and is flagged `carriedOver`.
 */
export function attributeSpansToVisit(visit: ScreenVisitInput, spans: readonly SdkSpan[]): AttributedSpan[] {
  const enterMono = parseMonoNs(visit.enterMonoNs);
  const exitMono = parseMonoNs(visit.exitMonoNs);
  const out: AttributedSpan[] = [];

  for (const span of spans) {
    const startNs = parseMonoNs(span.startNs);
    const durNs = parseMonoNs(span.durNs);
    if (startNs === null || durNs === null) continue;
    const endNs = startNs + durNs;

    if (span.visit !== undefined) {
      if (visit.id === null || span.visit !== visit.id) continue;
      const carriedOver = exitMono !== null && endNs > exitMono;
      out.push({
        span,
        startNs,
        durNs,
        endNs,
        attribution: 'causal',
        ownWork: true,
        carriedOver,
      });
      continue;
    }

    if (enterMono === null) continue;
    if (startNs < enterMono) continue;
    if (exitMono !== null && startNs >= exitMono) continue;

    const isMain = span.thread === 'main';
    const carriedOver = exitMono !== null && endNs > exitMono;
    out.push({
      span,
      startNs,
      durNs,
      endNs,
      attribution: isMain ? 'main_thread' : 'during_visit',
      ownWork: isMain,
      carriedOver,
    });
  }

  return out;
}

/** Union length of half-open `[start, end)` intervals. */
function intervalUnionNs(intervals: readonly { start: bigint; end: bigint }[]): bigint {
  const valid = intervals.filter((interval) => interval.end > interval.start);
  if (valid.length === 0) return 0n;
  valid.sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0,
  );

  let total = 0n;
  let curStart = valid[0]!.start;
  let curEnd = valid[0]!.end;
  for (let i = 1; i < valid.length; i++) {
    const next = valid[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

/** Union length of half-open `[start, end)` intervals clipped to `[clipStart, clipEnd]`. */
function clippedIntervalUnionNs(
  intervals: readonly { start: bigint; end: bigint }[],
  clipStart: bigint,
  clipEnd: bigint,
): bigint {
  if (intervals.length === 0 || clipEnd <= clipStart) return 0n;
  const clipped: { start: bigint; end: bigint }[] = [];
  for (const interval of intervals) {
    const s = interval.start < clipStart ? clipStart : interval.start;
    const e = interval.end > clipEnd ? clipEnd : interval.end;
    if (e > s) clipped.push({ start: s, end: e });
  }
  return intervalUnionNs(clipped);
}

/**
 * Derives per-span self time (nanoseconds) from nested ancestor chains (`span.parent`).
 *
 * Only direct children running on the same thread subtract from their parent's duration. Child
 * intervals are clipped to the parent's bounds and merged via interval union so overlapping
 * children (e.g. coarse-clock jitter or nested hooks) never produce negative self time or
 * double-subtract. Calls below the span threshold stay folded into their parent's self time.
 */
export function computeSpanSelfTime(spans: readonly SdkSpan[]): Map<number, bigint> {
  const parsed = new Map<number, { span: SdkSpan; start: bigint; dur: bigint; end: bigint }>();
  for (const span of spans) {
    const start = parseMonoNs(span.startNs);
    const dur = parseMonoNs(span.durNs);
    if (start === null || dur === null) continue;
    parsed.set(span.id, { span, start, dur, end: start + dur });
  }

  const childrenByParent = new Map<number, { start: bigint; end: bigint }[]>();
  for (const entry of parsed.values()) {
    // Mirror the SDK's `SpanRing.linkSameThreadParents` rule: ignore non-blocking async links on
    // the main thread, while keeping worker-thread nesting (e.g. nested OkHttp calls and probes).
    if (isNonBlockingMainAsync(entry.span)) continue;
    const parentId = entry.span.parent;
    if (parentId === undefined || parentId === entry.span.id) continue;
    const parent = parsed.get(parentId);
    if (
      parent === undefined ||
      parent.span.thread !== entry.span.thread ||
      isNonBlockingMainAsync(parent.span)
    ) {
      continue;
    }
    const list = childrenByParent.get(parentId);
    const interval = { start: entry.start, end: entry.end };
    if (list) list.push(interval);
    else childrenByParent.set(parentId, [interval]);
  }

  const selfNsById = new Map<number, bigint>();
  for (const [id, entry] of parsed) {
    const children = childrenByParent.get(id);
    if (!children || children.length === 0) {
      selfNsById.set(id, entry.dur);
      continue;
    }
    const covered = clippedIntervalUnionNs(children, entry.start, entry.end);
    const selfNs = entry.dur > covered ? entry.dur - covered : 0n;
    selfNsById.set(id, selfNs);
  }
  return selfNsById;
}

// ---------------------------------------------------------------------------
// Formatting & window utilities
// ---------------------------------------------------------------------------

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '0 ms';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  if (ms >= 1) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function formatPercent(pct: number): string {
  return `${(Math.round(pct * 10) / 10).toFixed(1)}%`;
}

function dedupeSources(sources: readonly SummarySource[]): SummarySource[] {
  const seen = new Set<SummarySource>();
  const out: SummarySource[] = [];
  for (const source of sources) {
    if (!seen.has(source)) {
      seen.add(source);
      out.push(source);
    }
  }
  return out;
}

/** Half-open `[enterTs, exitTs)` check, allowing exact equality on zero-duration visits. */
function wallStartInVisit(ts: number, enterTs: number, exitTs: number | null): boolean {
  if (ts < enterTs) return false;
  if (exitTs === null) return true;
  if (exitTs === enterTs) return ts === enterTs;
  return ts < exitTs;
}

/** Half-open `[enterTs, exitTs)` check for completed visits, or `[enterTs, endTs]` while ongoing. */
function wallSampleInVisit(ts: number, enterTs: number, exitTs: number | null, endTs: number): boolean {
  if (exitTs !== null) return wallStartInVisit(ts, enterTs, exitTs);
  return ts >= enterTs && ts <= endTs;
}

function matchesScreenName(screen: ScreenRef | null, candidate: string | null | undefined): boolean {
  if (screen === null || candidate === null || candidate === undefined) return true;
  return candidate === screen.name || candidate === screen.className;
}

function simpleActivityName(activity: string): string {
  const slash = activity.lastIndexOf('/');
  const clean = slash >= 0 ? activity.slice(slash + 1) : activity;
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : clean;
}

function matchesStartupScreen(screen: ScreenRef | null, activity: string | null): boolean {
  if (screen === null || activity === null) return true;
  return (
    activity === screen.className ||
    activity === screen.name ||
    simpleActivityName(activity) === screen.name ||
    simpleActivityName(activity) === simpleActivityName(screen.className)
  );
}

// ---------------------------------------------------------------------------
// Per-rule evaluators
// ---------------------------------------------------------------------------

function resolveReadyMarkDurationMs(
  mark: ScreenReadyMark,
  visit: ScreenVisitInput,
  enterMono: bigint | null,
  exitMono: bigint | null,
): { ms: number; exactMono: boolean } | null {
  const markMono = parseMonoNs(mark.monoNs);
  const validDurationMs =
    mark.durationMs !== undefined && Number.isFinite(mark.durationMs) && mark.durationMs >= 0
      ? mark.durationMs
      : null;
  const validTs = mark.ts !== undefined && Number.isFinite(mark.ts) ? mark.ts : null;

  // Case 1: Explicitly bound to a visit id.
  if (mark.visit !== undefined) {
    if (visit.id === null || mark.visit !== visit.id) return null;
    if (markMono !== null && enterMono !== null) {
      const diffNs = markMono >= enterMono ? markMono - enterMono : 0n;
      return { ms: nsToMs(diffNs), exactMono: true };
    }
    if (validDurationMs !== null) {
      return { ms: validDurationMs, exactMono: false };
    }
    if (validTs !== null) {
      return { ms: Math.max(0, validTs - visit.enterTs), exactMono: false };
    }
    return null;
  }

  // Case 2: Unlinked mark must match screen name AND anchor to this visit via `monoNs` or `ts`.
  if (!matchesScreenName(visit.screen, mark.screen)) return null;

  if (markMono !== null && enterMono !== null) {
    if (markMono < enterMono) return null;
    if (exitMono !== null) {
      if (exitMono === enterMono ? markMono !== enterMono : markMono >= exitMono) return null;
    }
    return { ms: nsToMs(markMono - enterMono), exactMono: true };
  }

  if (validTs !== null) {
    if (!wallStartInVisit(validTs, visit.enterTs, visit.exitTs)) return null;
    return { ms: validDurationMs ?? Math.max(0, validTs - visit.enterTs), exactMono: false };
  }

  // A mark carrying only `durationMs` without `visit`, usable `monoNs`, or `ts` cannot be bound to a visit.
  return null;
}

interface HeuristicInterval {
  startMs: number;
  endMs: number;
  source: SummarySource;
}

function evaluateTimeToReady(
  visit: ScreenVisitInput,
  endTs: number,
  enterMono: bigint | null,
  exitMono: bigint | null,
  readyMarks: readonly ScreenReadyMark[],
  appStartups: readonly AppStartupRun[],
  attributedSpans: readonly AttributedSpan[],
  visitStalls: readonly StallSample[],
  visitInflates: readonly InflateSample[],
  visitHttp: readonly { startOffsetMs: number; endOffsetMs: number; source: SummarySource }[],
  visitBreakdown: readonly FrameBreakdownSample[],
  visitFrames: readonly FrameSample[],
): TimeToReadyFinding {
  // Priority 1: Lionscope.reportFullyDrawn()
  let bestLionscope: { ms: number; exactMono: boolean } | null = null;
  for (const mark of readyMarks) {
    if (mark.source !== 'lionscope_report_fully_drawn') continue;
    const resolved = resolveReadyMarkDurationMs(mark, visit, enterMono, exitMono);
    if (resolved !== null && (bestLionscope === null || resolved.ms < bestLionscope.ms)) {
      bestLionscope = resolved;
    }
  }
  if (bestLionscope !== null) {
    return {
      ms: bestLionscope.ms,
      method: 'lionscope_report_fully_drawn',
      confidence: 'measured',
      sources: ['sdk_fully_drawn'],
      headline: `Time to ready: ${formatMs(bestLionscope.ms)} (Lionscope.reportFullyDrawn)`,
      notes: [],
    };
  }

  // Priority 2: Activity.reportFullyDrawn (explicit marks, then matching AppStartupRun TTFD)
  let bestActivity: { ms: number; exactMono: boolean } | null = null;
  for (const mark of readyMarks) {
    if (mark.source !== 'activity_report_fully_drawn') continue;
    const resolved = resolveReadyMarkDurationMs(mark, visit, enterMono, exitMono);
    if (resolved !== null && (bestActivity === null || resolved.ms < bestActivity.ms)) {
      bestActivity = resolved;
    }
  }
  if (bestActivity === null) {
    for (const run of appStartups) {
      if (run.fullyDrawnTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
      if (run.fullyDrawnTs < visit.enterTs) continue;
      if (visit.exitTs !== null && run.fullyDrawnTs > visit.exitTs) continue;
      const ms = Math.max(0, run.fullyDrawnTs - visit.enterTs);
      if (bestActivity === null || ms < bestActivity.ms) {
        bestActivity = { ms, exactMono: false };
      }
    }
  }
  if (bestActivity !== null) {
    return {
      ms: bestActivity.ms,
      method: 'activity_report_fully_drawn',
      confidence: 'measured',
      sources: ['activity_fully_drawn'],
      headline: `Time to ready: ${formatMs(bestActivity.ms)} (Activity.reportFullyDrawn)`,
      notes: [],
    };
  }

  // Priority 3: Settle heuristic (always flagged `approximate`)
  const visitDurationMs = Math.max(0, endTs - visit.enterTs);
  const intervals: HeuristicInterval[] = [];

  if (enterMono !== null) {
    for (const item of attributedSpans) {
      if (!item.ownWork) continue;
      const startMs = item.startNs >= enterMono ? nsToMs(item.startNs - enterMono) : 0;
      const endMs = item.endNs >= enterMono ? nsToMs(item.endNs - enterMono) : startMs;
      intervals.push({ startMs, endMs: Math.max(startMs, endMs), source: 'sdk_spans' });
    }
  }

  for (const item of visitHttp) {
    intervals.push({
      startMs: Math.max(0, item.startOffsetMs),
      endMs: Math.max(0, item.endOffsetMs),
      source: item.source,
    });
  }

  for (const inflate of visitInflates) {
    const startMs = Math.max(0, inflate.ts - visit.enterTs);
    const endMs = startMs + Math.max(0, inflate.maxMs);
    intervals.push({ startMs, endMs, source: 'sdk_inflates' });
  }

  for (const stall of visitStalls) {
    const startMs = Math.max(0, stall.ts - visit.enterTs);
    const endMs = startMs + Math.max(0, stall.durationMs);
    intervals.push({ startMs, endMs, source: 'sdk_stalls' });
  }

  intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  let readyCursorMs: number | null = null;
  const usedSources: SummarySource[] = ['heuristic'];
  for (const interval of intervals) {
    const gate = (readyCursorMs ?? 0) + READY_HEURISTIC_QUIET_GAP_MS;
    if (interval.startMs > gate) break;
    const boundedEnd = Math.min(interval.endMs, READY_HEURISTIC_MAX_MS);
    if (readyCursorMs === null || boundedEnd > readyCursorMs) {
      readyCursorMs = boundedEnd;
    }
    usedSources.push(interval.source);
  }

  // Fallback to matching startup TTID or first frame when no initial activity burst was observed.
  if (readyCursorMs === null) {
    let bestTtid: number | null = null;
    for (const run of appStartups) {
      if (run.displayedTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
      if (run.displayedTs < visit.enterTs) continue;
      if (visit.exitTs !== null && run.displayedTs > visit.exitTs) continue;
      const ms = Math.max(0, run.displayedTs - visit.enterTs);
      if (bestTtid === null || ms < bestTtid) bestTtid = ms;
    }
    if (bestTtid !== null) {
      readyCursorMs = Math.min(bestTtid, READY_HEURISTIC_MAX_MS);
    }
  }

  if (readyCursorMs === null && visitBreakdown.length > 0) {
    const first = visitBreakdown.reduce((a, b) => (a.ts <= b.ts ? a : b));
    readyCursorMs = Math.min(Math.max(first.ts - visit.enterTs, first.p90TotalMs), READY_HEURISTIC_MAX_MS);
    usedSources.push('sdk_breakdown');
  } else if (readyCursorMs === null && visitFrames.length > 0) {
    const rendered = visitFrames.filter((f) => f.frameCount > 0);
    if (rendered.length > 0) {
      const first = rendered.reduce((a, b) => (a.ts <= b.ts ? a : b));
      readyCursorMs = Math.min(Math.max(first.ts - visit.enterTs, first.p90Ms), READY_HEURISTIC_MAX_MS);
      usedSources.push(first.source === 'sdk' ? 'sdk_frames' : 'gfxinfo');
    }
  }

  if (readyCursorMs === null) {
    return {
      ms: null,
      method: 'unavailable',
      confidence: 'approximate',
      sources: ['heuristic'],
      headline: 'Time to ready unavailable (no reportFullyDrawn or initial activity observed)',
      notes: [
        'Call Lionscope.reportFullyDrawn() or Activity.reportFullyDrawn() for an exact time-to-ready measurement.',
      ],
    };
  }

  const finalMs = visitDurationMs > 0 ? Math.min(readyCursorMs, visitDurationMs) : readyCursorMs;
  return {
    ms: finalMs,
    method: 'heuristic',
    confidence: 'approximate',
    sources: dedupeSources(usedSources),
    headline: `Approximate time to ready: ${formatMs(finalMs)} (settle heuristic)`,
    notes: [
      'Estimated from initial activity during this visit; heuristics include network and image-loading variance. Call Lionscope.reportFullyDrawn() or Activity.reportFullyDrawn() for an exact measurement.',
    ],
  };
}

function evaluateMainThreadBlocked(
  visitStalls: readonly StallSample[],
  debuggerStallCount: number,
  mainThreadSpans: readonly AttributedSpan[],
  selfNsById: ReadonlyMap<number, bigint>,
  appPackageName: string | null | undefined,
  threadState: PerfettoThreadState | undefined,
  noSdkLinked: boolean,
  perfettoApproximate = false,
  perfettoTruncated = false,
): MainThreadBlockedFinding {
  let blockedMs = 0;
  let worstStall: StallSample | null = null;
  for (const stall of visitStalls) {
    blockedMs += stall.durationMs;
    if (worstStall === null || stall.durationMs > worstStall.durationMs) {
      worstStall = stall;
    }
  }
  const topCulpritFrame = worstStall ? culpritFrame(worstStall.frames) : null;
  const topCulprit = worstStall ? culpritLabel(topCulpritFrame) : null;

  let totalSelfNs = 0n;
  let longestSpan: MainThreadBlockedFinding['longestMainThreadSpan'] = null;
  for (const item of mainThreadSpans) {
    const selfNs = selfNsById.get(item.span.id) ?? item.durNs;
    totalSelfNs += selfNs;
    const ms = nsToMs(item.durNs);
    if (longestSpan === null || ms > longestSpan.ms) {
      const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
      longestSpan = {
        name: item.span.name,
        kind: item.span.kind,
        lib,
        thirdParty,
        ms,
      };
    }
  }
  const mainThreadSpanMs = nsToMs(totalSelfNs);

  const sources: SummarySource[] = [];
  if (threadState !== undefined) sources.push('perfetto_thread_state');
  if (visitStalls.length > 0 || debuggerStallCount > 0) sources.push('sdk_stalls');
  if (mainThreadSpans.length > 0) sources.push('sdk_spans');

  let confidence: FindingConfidence;
  if (threadState !== undefined) {
    confidence = perfettoApproximate || perfettoTruncated ? 'approximate' : 'measured';
  } else if (visitStalls.length > 0) {
    confidence = 'sampled';
  } else if (mainThreadSpans.length > 0) {
    confidence = 'measured';
  } else if (noSdkLinked) {
    confidence = 'approximate';
  } else {
    confidence = 'sampled';
    sources.push('sdk_stalls');
  }

  const notes: string[] = [];
  if (debuggerStallCount > 0) {
    notes.push(
      `Excluded ${debuggerStallCount} debugger-attached ${debuggerStallCount === 1 ? 'stall' : 'stalls'} during this visit.`,
    );
  }
  if (threadState !== undefined) {
    notes.push(
      `Main thread states during this visit: Running ${formatMs(threadState.runningMs)}, Runnable ${formatMs(threadState.runnableMs)}, Sleeping ${formatMs(threadState.sleepingMs)}, IO ${formatMs(threadState.ioWaitMs)}.`,
    );
    if (perfettoApproximate) {
      notes.push('Perfetto thread states were mapped using wall-clock visit bounds (approximate).');
    }
    if (perfettoTruncated) {
      notes.push('Perfetto trace hit row or memory limits; thread-state totals are lower bounds.');
    }
  }

  let headline: string;
  if (visitStalls.length > 0) {
    const culpritSuffix = topCulprit ? ` (worst ${formatMs(worstStall!.durationMs)} at ${topCulprit})` : '';
    const stateSuffix =
      threadState !== undefined
        ? `; Running ${formatMs(threadState.runningMs)}, Runnable ${formatMs(threadState.runnableMs)}, Sleeping ${formatMs(threadState.sleepingMs)}, IO ${formatMs(threadState.ioWaitMs)}`
        : '';
    headline = `Main thread blocked for ${formatMs(blockedMs)} across ${visitStalls.length} ${visitStalls.length === 1 ? 'stall' : 'stalls'} during this visit${culpritSuffix}${stateSuffix}`;
  } else if (threadState !== undefined) {
    headline = `No main-thread stalls during this visit (Running ${formatMs(threadState.runningMs)}, Runnable ${formatMs(threadState.runnableMs)}, Sleeping ${formatMs(threadState.sleepingMs)}, IO ${formatMs(threadState.ioWaitMs)})`;
  } else if (mainThreadSpans.length > 0) {
    headline = `No main-thread stalls during this visit (${formatMs(mainThreadSpanMs)} in main-thread spans)`;
  } else {
    headline = 'No main-thread stalls observed during this visit';
  }

  return {
    blockedMs,
    stallCount: visitStalls.length,
    worstStallMs: worstStall?.durationMs ?? null,
    debuggerStallCount,
    topCulprit,
    mainThreadSpanMs,
    longestMainThreadSpan: longestSpan,
    threadState: threadState ?? null,
    confidence,
    sources: dedupeSources(sources),
    headline,
    notes,
  };
}

function evaluateTopLibraries(
  mainThreadSpans: readonly AttributedSpan[],
  selfNsById: ReadonlyMap<number, bigint>,
  appPackageName: string | null | undefined,
  limit: number,
  legacySdk: boolean,
): TopLibrariesFinding {
  if (mainThreadSpans.length === 0) {
    return {
      available: false,
      totalMainThreadSelfMs: 0,
      libraries: [],
      confidence: legacySdk ? 'approximate' : 'measured',
      sources: legacySdk ? [] : ['sdk_spans'],
      headline: legacySdk
        ? 'Top libraries unavailable on protocol < 16 (no spans)'
        : 'No main-thread spans recorded during this visit',
      notes: legacySdk ? ['Per-library main-thread self time requires protocol 16 spans.'] : [],
    };
  }

  interface LibAcc {
    lib: string;
    thirdParty: boolean;
    selfNs: bigint;
    intervals: { start: bigint; end: bigint }[];
    spanCount: number;
    topSpan: { name: string; kind: SpanKind; selfNs: bigint; inclusiveNs: bigint } | null;
  }

  const byLib = new Map<string, LibAcc>();
  let totalSelfNs = 0n;

  for (const item of mainThreadSpans) {
    const selfNs = selfNsById.get(item.span.id) ?? item.durNs;
    totalSelfNs += selfNs;
    const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
    let acc = byLib.get(lib);
    if (!acc) {
      acc = { lib, thirdParty, selfNs: 0n, intervals: [], spanCount: 0, topSpan: null };
      byLib.set(lib, acc);
    }
    acc.selfNs += selfNs;
    acc.intervals.push({ start: item.startNs, end: item.endNs });
    acc.spanCount += 1;
    if (
      acc.topSpan === null ||
      selfNs > acc.topSpan.selfNs ||
      (selfNs === acc.topSpan.selfNs && item.durNs > acc.topSpan.inclusiveNs)
    ) {
      acc.topSpan = { name: item.span.name, kind: item.span.kind, selfNs, inclusiveNs: item.durNs };
    }
  }

  const totalMainThreadSelfMs = nsToMs(totalSelfNs);
  const sorted = [...byLib.values()].sort((a, b) => {
    if (a.selfNs !== b.selfNs) return b.selfNs > a.selfNs ? 1 : -1;
    if (a.spanCount !== b.spanCount) return b.spanCount - a.spanCount;
    return a.lib.localeCompare(b.lib);
  });

  const libraries: TopLibraryEntry[] = sorted.slice(0, Math.max(1, limit)).map((acc) => {
    const selfMs = nsToMs(acc.selfNs);
    const sharePercent = totalMainThreadSelfMs > 0 ? (selfMs / totalMainThreadSelfMs) * 100 : 0;
    return {
      lib: acc.lib,
      thirdParty: acc.thirdParty,
      selfMs,
      sharePercent,
      inclusiveMs: nsToMs(intervalUnionNs(acc.intervals)),
      spanCount: acc.spanCount,
      topSpan:
        acc.topSpan === null
          ? null
          : {
              name: acc.topSpan.name,
              kind: acc.topSpan.kind,
              selfMs: nsToMs(acc.topSpan.selfNs),
              inclusiveMs: nsToMs(acc.topSpan.inclusiveNs),
            },
    };
  });

  const topPreview = libraries
    .slice(0, 3)
    .map((entry) => `${entry.lib}${entry.thirdParty ? ' [3p]' : ''} ${formatMs(entry.selfMs)}`)
    .join(', ');

  return {
    available: true,
    totalMainThreadSelfMs,
    libraries,
    confidence: 'measured',
    sources: ['sdk_spans'],
    headline: `Top main-thread self time during this visit (${formatMs(totalMainThreadSelfMs)} total): ${topPreview}`,
    notes: [
      'Ranked by synchronous main-thread span self time; async spans (such as image loads) are excluded and work below the span threshold counts toward its parent span.',
    ],
  };
}

interface ResolvedNetworkRecord {
  lib: string;
  thirdParty: boolean;
  durationMs: number | null;
  state: 'complete' | 'failed' | 'pending';
  errorStatus: boolean;
  mocked: boolean;
  startup: boolean;
  carriedOver: boolean;
  requestBytes: number;
  responseBytes: number;
  host: string | null;
  startOffsetMs: number;
  /** Completion offset from visit enter (ms), or null while pending. */
  endOffsetMs: number | null;
  fromSpan: boolean;
  fromHttp: boolean;
  /** True when matched by wall clock or as an unlinked background span (approximate). */
  approximateAttribution: boolean;
  wallMatched: boolean;
}

function evaluateNetwork(
  visit: ScreenVisitInput,
  enterMono: bigint | null,
  allSpans: readonly SdkSpan[],
  attributedSpans: readonly AttributedSpan[],
  http: readonly HttpExchange[],
  appPackageName: string | null | undefined,
  legacySdk: boolean,
): {
  finding: NetworkFinding;
  heuristicIntervals: { startOffsetMs: number; endOffsetMs: number; source: SummarySource }[];
} {
  const httpById = new Map<number, HttpExchange>();
  for (const exchange of http) httpById.set(exchange.id, exchange);

  // Skip wall-clock matching for any exchange already owned by a span (on this or another visit).
  const spanLinkedHttpIds = new Set<number>();
  for (const span of allSpans) {
    if (span.ref?.http !== undefined) spanLinkedHttpIds.add(span.ref.http);
  }

  const fallbackLib = legacySdk ? UNKNOWN_LIBRARY_LABEL : APP_LIBRARY_LABEL;
  const records: ResolvedNetworkRecord[] = [];

  // 1. Protocol 16 `api` spans attributed to this visit (deduped against `http` by `ref.http`).
  for (const item of attributedSpans) {
    if (item.span.kind !== 'api') continue;
    const refHttpId = item.span.ref?.http;
    const exchange = refHttpId !== undefined ? httpById.get(refHttpId) : undefined;

    const rawLib = exchange?.lib ?? item.span.lib;
    const { lib, thirdParty } = resolveLibraryLabel(rawLib, appPackageName, fallbackLib);
    const spanMs = nsToMs(item.durNs);
    const durationMs = exchange?.durationMs ?? spanMs;
    const statusClass = exchange ? statusClassOf(exchange) : '2xx';
    const startOffsetMs =
      enterMono !== null && item.startNs >= enterMono ? nsToMs(item.startNs - enterMono) : 0;
    const endOffsetMs =
      enterMono !== null
        ? item.endNs >= enterMono
          ? nsToMs(item.endNs - enterMono)
          : 0
        : startOffsetMs + durationMs;

    records.push({
      lib,
      thirdParty,
      durationMs,
      state: exchange?.state ?? 'complete',
      errorStatus: statusClass === '4xx' || statusClass === '5xx',
      mocked: exchange !== undefined && exchange.mockId !== null,
      startup: exchange?.startup === true || item.span.startup === true,
      carriedOver: item.carriedOver,
      requestBytes: exchange?.requestSize ?? 0,
      responseBytes: exchange?.responseSize ?? 0,
      host: exchange ? urlParts(exchange.url).host || null : null,
      startOffsetMs,
      endOffsetMs: Math.max(startOffsetMs, endOffsetMs),
      fromSpan: true,
      fromHttp: exchange !== undefined,
      approximateAttribution: !item.ownWork,
      wallMatched: false,
    });
  }

  // 2. HTTP exchanges not linked via any input span (old-SDK input or unlinked exchanges).
  for (const exchange of http) {
    if (spanLinkedHttpIds.has(exchange.id)) continue;
    if (!wallStartInVisit(exchange.ts, visit.enterTs, visit.exitTs)) continue;

    const { lib, thirdParty } = resolveLibraryLabel(exchange.lib, appPackageName, fallbackLib);
    const statusClass = statusClassOf(exchange);
    const startOffsetMs = Math.max(0, exchange.ts - visit.enterTs);
    const completedEndTs =
      exchange.state === 'pending'
        ? null
        : (exchange.endTs ?? (exchange.durationMs !== null ? exchange.ts + exchange.durationMs : null));
    const carriedOver = visit.exitTs !== null && exchange.endTs !== null && exchange.endTs > visit.exitTs;

    records.push({
      lib,
      thirdParty,
      durationMs: exchange.durationMs,
      state: exchange.state,
      errorStatus: statusClass === '4xx' || statusClass === '5xx',
      mocked: exchange.mockId !== null,
      startup: exchange.startup === true,
      carriedOver,
      requestBytes: exchange.requestSize ?? 0,
      responseBytes: exchange.responseSize ?? 0,
      host: urlParts(exchange.url).host || null,
      startOffsetMs,
      endOffsetMs: completedEndTs !== null ? Math.max(startOffsetMs, completedEndTs - visit.enterTs) : null,
      fromSpan: false,
      fromHttp: true,
      approximateAttribution: true,
      wallMatched: true,
    });
  }

  let completedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let errorStatusCount = 0;
  let mockedCount = 0;
  let startupCount = 0;
  let carriedOverCount = 0;
  let totalDurationMs = 0;
  let maxDurationMs: number | null = null;
  let totalRequestBytes = 0;
  let totalResponseBytes = 0;
  let thirdPartyRequestCount = 0;
  let thirdPartyDurationMs = 0;

  interface NetLibAcc {
    lib: string;
    thirdParty: boolean;
    requestCount: number;
    failedCount: number;
    errorStatusCount: number;
    totalDurationMs: number;
    maxDurationMs: number | null;
    totalRequestBytes: number;
    totalResponseBytes: number;
    hosts: Set<string>;
  }

  const byLibMap = new Map<string, NetLibAcc>();
  let anySpanSource = false;
  let anyHttpSource = false;
  let anyApproximate = false;
  let anyWallMatched = false;

  for (const rec of records) {
    if (rec.state === 'complete') completedCount += 1;
    else if (rec.state === 'failed') failedCount += 1;
    else pendingCount += 1;

    if (rec.errorStatus) errorStatusCount += 1;
    if (rec.mocked) mockedCount += 1;
    if (rec.startup) startupCount += 1;
    if (rec.carriedOver) carriedOverCount += 1;
    if (rec.durationMs !== null) {
      totalDurationMs += rec.durationMs;
      maxDurationMs = maxDurationMs === null ? rec.durationMs : Math.max(maxDurationMs, rec.durationMs);
    }
    totalRequestBytes += rec.requestBytes;
    totalResponseBytes += rec.responseBytes;
    if (rec.thirdParty) {
      thirdPartyRequestCount += 1;
      if (rec.durationMs !== null) thirdPartyDurationMs += rec.durationMs;
    }

    if (rec.fromSpan) anySpanSource = true;
    if (rec.fromHttp) anyHttpSource = true;
    if (rec.approximateAttribution) anyApproximate = true;
    if (rec.wallMatched) anyWallMatched = true;

    let acc = byLibMap.get(rec.lib);
    if (!acc) {
      acc = {
        lib: rec.lib,
        thirdParty: rec.thirdParty,
        requestCount: 0,
        failedCount: 0,
        errorStatusCount: 0,
        totalDurationMs: 0,
        maxDurationMs: null,
        totalRequestBytes: 0,
        totalResponseBytes: 0,
        hosts: new Set<string>(),
      };
      byLibMap.set(rec.lib, acc);
    }
    acc.requestCount += 1;
    if (rec.state === 'failed') acc.failedCount += 1;
    if (rec.errorStatus) acc.errorStatusCount += 1;
    if (rec.durationMs !== null) {
      acc.totalDurationMs += rec.durationMs;
      acc.maxDurationMs =
        acc.maxDurationMs === null ? rec.durationMs : Math.max(acc.maxDurationMs, rec.durationMs);
    }
    acc.totalRequestBytes += rec.requestBytes;
    acc.totalResponseBytes += rec.responseBytes;
    if (rec.host !== null) acc.hosts.add(rec.host);
  }

  const byLibrary: NetworkLibrarySummary[] = [...byLibMap.values()]
    .map((acc) => ({
      lib: acc.lib,
      thirdParty: acc.thirdParty,
      requestCount: acc.requestCount,
      failedCount: acc.failedCount,
      errorStatusCount: acc.errorStatusCount,
      totalDurationMs: acc.totalDurationMs,
      maxDurationMs: acc.maxDurationMs,
      totalRequestBytes: acc.totalRequestBytes,
      totalResponseBytes: acc.totalResponseBytes,
      hosts: [...acc.hosts].sort(),
    }))
    .sort(
      (a, b) =>
        b.requestCount - a.requestCount ||
        b.totalDurationMs - a.totalDurationMs ||
        a.lib.localeCompare(b.lib),
    );

  const sources: SummarySource[] = [];
  if (anyHttpSource || (records.length === 0 && (http.length > 0 || legacySdk))) sources.push('sdk_http');
  if (anySpanSource || (records.length === 0 && !legacySdk)) sources.push('sdk_spans');

  const confidence: FindingConfidence =
    records.length === 0
      ? legacySdk
        ? 'approximate'
        : 'measured'
      : anyApproximate
        ? 'approximate'
        : 'measured';

  const notes: string[] = [];
  if (legacySdk && records.length > 0) {
    notes.push('Per-library network attribution requires protocol 16; requests were matched by wall clock.');
  } else if (anyWallMatched && records.length > 0) {
    notes.push('Requests without monotonic span links were matched by wall clock during this visit.');
  } else if (anyApproximate && records.length > 0) {
    notes.push('Unlinked background requests overlapped during this visit without a causal visit link.');
  }
  if (thirdPartyRequestCount > 0) {
    const thirdPartyLibs = byLibrary
      .filter((entry) => entry.thirdParty)
      .map((entry) => entry.lib)
      .slice(0, 3)
      .join(', ');
    notes.push(
      `Third-party traffic during this visit: ${thirdPartyRequestCount} of ${records.length} ${records.length === 1 ? 'request' : 'requests'} (${thirdPartyLibs}).`,
    );
  }
  if (carriedOverCount > 0) {
    notes.push(
      `${carriedOverCount} ${carriedOverCount === 1 ? 'request' : 'requests'} started during this visit and carried over past screen exit.`,
    );
  }

  let headline: string;
  if (records.length === 0) {
    headline = 'No HTTP requests recorded during this visit';
  } else {
    const parts = [
      `${records.length} HTTP ${records.length === 1 ? 'request' : 'requests'} during this visit`,
    ];
    if (thirdPartyRequestCount > 0) parts.push(`${thirdPartyRequestCount} third-party`);
    if (failedCount > 0) parts.push(`${failedCount} failed`);
    if (errorStatusCount > 0) parts.push(`${errorStatusCount} 4xx/5xx`);
    if (maxDurationMs !== null) parts.push(`slowest ${formatMs(maxDurationMs)}`);
    headline = `${parts[0]}${parts.length > 1 ? ` (${parts.slice(1).join(', ')})` : ''}`;
  }

  const heuristicIntervals = records
    .filter((rec) => rec.endOffsetMs !== null && (!rec.fromSpan || !rec.approximateAttribution))
    .map((rec) => ({
      startOffsetMs: rec.startOffsetMs,
      endOffsetMs: rec.endOffsetMs!,
      source: (rec.fromSpan ? 'sdk_spans' : 'sdk_http') as SummarySource,
    }));

  return {
    finding: {
      requestCount: records.length,
      completedCount,
      failedCount,
      pendingCount,
      errorStatusCount,
      mockedCount,
      startupCount,
      carriedOverCount,
      totalDurationMs,
      maxDurationMs,
      totalRequestBytes,
      totalResponseBytes,
      thirdPartyRequestCount,
      thirdPartyDurationMs,
      byLibrary,
      confidence,
      sources: dedupeSources(sources),
      headline,
      notes,
    },
    heuristicIntervals,
  };
}

function evaluateDb(
  attributedSpans: readonly AttributedSpan[],
  appPackageName: string | null | undefined,
  legacySdk: boolean,
  hasAnySpanStream: boolean,
): DbFinding {
  const dbSpans = attributedSpans.filter((item) => item.span.kind === 'db');

  if (dbSpans.length === 0) {
    const available = !legacySdk && hasAnySpanStream;
    return {
      available,
      queryCount: 0,
      mainThreadCount: 0,
      mainThreadMs: 0,
      backgroundCount: 0,
      backgroundMs: 0,
      duringVisitBackgroundCount: 0,
      totalMs: 0,
      maxMs: null,
      slowestQuery: null,
      byLibrary: [],
      confidence: available ? 'measured' : 'approximate',
      sources: available ? ['sdk_spans'] : [],
      headline: available
        ? 'No database queries recorded during this visit'
        : 'Database spans unavailable (requires protocol 16)',
      notes: available ? [] : ['Database query spans require protocol 16 instrumentation.'],
    };
  }

  let mainThreadCount = 0;
  let mainThreadMs = 0;
  let backgroundCount = 0;
  let backgroundMs = 0;
  let duringVisitBackgroundCount = 0;
  let totalMs = 0;
  let maxMs: number | null = null;
  let slowestQuery: DbFinding['slowestQuery'] = null;

  const byLibMap = new Map<string, DbLibrarySummary>();

  for (const item of dbSpans) {
    const ms = nsToMs(item.durNs);
    const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
    const isMain = item.span.thread === 'main' && !isAsyncSpan(item.span);

    totalMs += ms;
    if (isMain) {
      mainThreadCount += 1;
      mainThreadMs += ms;
    } else {
      backgroundCount += 1;
      backgroundMs += ms;
      if (!item.ownWork) duringVisitBackgroundCount += 1;
    }

    if (maxMs === null || ms > maxMs) {
      maxMs = ms;
      slowestQuery = {
        name: item.span.name,
        ms,
        thread: item.span.thread,
        lib,
        thirdParty,
      };
    }

    let acc = byLibMap.get(lib);
    if (!acc) {
      acc = { lib, thirdParty, queryCount: 0, mainThreadCount: 0, totalMs: 0, maxMs: 0 };
      byLibMap.set(lib, acc);
    }
    acc.queryCount += 1;
    if (isMain) acc.mainThreadCount += 1;
    acc.totalMs += ms;
    acc.maxMs = Math.max(acc.maxMs, ms);
  }

  const byLibrary = [...byLibMap.values()].sort(
    (a, b) => b.totalMs - a.totalMs || b.queryCount - a.queryCount || a.lib.localeCompare(b.lib),
  );

  // If unlinked background DB spans are included, overall attribution is approximate.
  const confidence: FindingConfidence = duringVisitBackgroundCount > 0 ? 'approximate' : 'measured';
  const notes: string[] = [];
  if (mainThreadCount > 0) {
    notes.push(
      `${mainThreadCount} database ${mainThreadCount === 1 ? 'query' : 'queries'} (${formatMs(mainThreadMs)}) ran on the main thread during this visit.`,
    );
  }
  if (duringVisitBackgroundCount > 0) {
    notes.push(
      `${duringVisitBackgroundCount} background database ${duringVisitBackgroundCount === 1 ? 'query' : 'queries'} overlapped during this visit without a causal visit link (approximate).`,
    );
  }

  const mainSuffix =
    mainThreadCount > 0 ? `, ${mainThreadCount} on main thread (${formatMs(mainThreadMs)})` : '';
  const headline = `${dbSpans.length} database ${dbSpans.length === 1 ? 'query' : 'queries'} during this visit (${formatMs(totalMs)} total${mainSuffix})`;

  return {
    available: true,
    queryCount: dbSpans.length,
    mainThreadCount,
    mainThreadMs,
    backgroundCount,
    backgroundMs,
    duringVisitBackgroundCount,
    totalMs,
    maxMs,
    slowestQuery,
    byLibrary,
    confidence,
    sources: ['sdk_spans'],
    headline,
    notes,
  };
}

function hasInflateAncestor(span: SdkSpan, allById: ReadonlyMap<number, SdkSpan>): boolean {
  let parentId = span.parent;
  const visited = new Set<number>([span.id]);
  while (parentId !== undefined && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = allById.get(parentId);
    if (parent === undefined) return false;
    if (parent.kind === 'inflate') return true;
    parentId = parent.parent;
  }
  return false;
}

function evaluateInflation(
  allSpans: readonly SdkSpan[],
  attributedSpans: readonly AttributedSpan[],
  visitInflates: readonly InflateSample[],
  appPackageName: string | null | undefined,
  legacySdk: boolean,
): InflationFinding {
  const inflateSpans = attributedSpans.filter((item) => item.span.kind === 'inflate');

  // Prefer protocol 16 `inflate` spans when present (exact monotonic timing).
  if (inflateSpans.length > 0) {
    const allById = new Map(allSpans.map((span) => [span.id, span]));
    // Exclude nested inflate spans (including across visit boundaries) to match `InflateSample.nested` semantics.
    const topLevel = inflateSpans.filter((item) => !hasInflateAncestor(item.span, allById));

    if (topLevel.length === 0) {
      return {
        count: 0,
        totalMs: 0,
        maxMs: null,
        slowestLayout: null,
        byLibrary: [],
        confidence: 'measured',
        sources: ['sdk_spans'],
        headline: 'No layout inflation recorded during this visit',
        notes: [],
      };
    }

    let totalMs = 0;
    let maxMs: number | null = null;
    let slowestLayout: string | null = null;
    const byLibMap = new Map<string, InflationLibrarySummary>();

    for (const item of topLevel) {
      const ms = nsToMs(item.durNs);
      totalMs += ms;
      if (maxMs === null || ms > maxMs) {
        maxMs = ms;
        slowestLayout = item.span.name;
      }
      const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
      const acc = byLibMap.get(lib) ?? { lib, thirdParty, count: 0, totalMs: 0 };
      acc.count += 1;
      acc.totalMs += ms;
      byLibMap.set(lib, acc);
    }

    const byLibrary = [...byLibMap.values()].sort(
      (a, b) => b.totalMs - a.totalMs || b.count - a.count || a.lib.localeCompare(b.lib),
    );
    const slowestSuffix =
      slowestLayout !== null && maxMs !== null ? ` (slowest ${slowestLayout}: ${formatMs(maxMs)})` : '';

    return {
      count: topLevel.length,
      totalMs,
      maxMs,
      slowestLayout,
      byLibrary,
      confidence: 'measured',
      sources: ['sdk_spans'],
      headline: `Layout inflation: ${formatMs(totalMs)} across ${topLevel.length} ${topLevel.length === 1 ? 'inflation' : 'inflations'} during this visit${slowestSuffix}`,
      notes: [],
    };
  }

  // Fallback to legacy SDK `InflateSample` (wall-clock coalesced flush windows).
  if (visitInflates.length > 0) {
    let count = 0;
    let totalMs = 0;
    let maxMs: number | null = null;
    let slowestLayout: string | null = null;

    for (const sample of visitInflates) {
      count += sample.count;
      totalMs += sample.totalMs;
      if (maxMs === null || sample.maxMs > maxMs) {
        maxMs = sample.maxMs;
        slowestLayout = layoutName(sample);
      }
    }

    const slowestSuffix =
      slowestLayout !== null && maxMs !== null ? ` (slowest ${slowestLayout}: ${formatMs(maxMs)})` : '';

    return {
      count,
      totalMs,
      maxMs,
      slowestLayout,
      byLibrary: [],
      confidence: 'approximate',
      sources: ['sdk_inflates'],
      headline: `Layout inflation: ${formatMs(totalMs)} across ${count} ${count === 1 ? 'inflation' : 'inflations'} during this visit${slowestSuffix}`,
      notes: ['Coalesced from SDK wall-clock flush windows (without monotonic spans).'],
    };
  }

  return {
    count: 0,
    totalMs: 0,
    maxMs: null,
    slowestLayout: null,
    byLibrary: [],
    confidence: legacySdk ? 'approximate' : 'measured',
    sources: legacySdk ? ['sdk_inflates'] : ['sdk_spans'],
    headline: 'No layout inflation recorded during this visit',
    notes: [],
  };
}

function aggregateVisitBreakdown(samples: readonly FrameBreakdownSample[]): {
  totalFrames: number;
  jankFrames: number;
  slowFrames: number;
  vsyncPeriodMs: number | null;
  dominant: StageShare | null;
} {
  let totalFrames = 0;
  let jankFrames = 0;
  let slowFrames = 0;
  let vsyncPeriodMs: number | null = null;
  const stageTotals = Object.fromEntries(FRAME_STAGES.map((stage) => [stage, 0])) as Record<
    FrameStage,
    number
  >;

  for (const sample of samples) {
    if (sample.frameCount <= 0) continue;
    totalFrames += sample.frameCount;
    jankFrames += sample.jankCount;
    slowFrames += Math.max(sample.slowCount, sample.jankCount);
    vsyncPeriodMs = sample.frameIntervalMs;
    for (const stage of FRAME_STAGES) {
      const mean = sample.meanStageMs[stage];
      if (Number.isFinite(mean)) stageTotals[stage] += mean * sample.frameCount;
    }
  }

  const meanStages = Object.fromEntries(
    FRAME_STAGES.map((stage) => [stage, totalFrames > 0 ? stageTotals[stage] / totalFrames : 0]),
  ) as Record<FrameStage, number>;

  return {
    totalFrames,
    jankFrames,
    slowFrames,
    vsyncPeriodMs,
    dominant: dominantStage(meanStages),
  };
}

interface ResolvedPerfettoTruncation {
  readonly any: boolean;
  readonly memoryCap: boolean;
  readonly threadState: boolean;
  readonly frameTimeline: boolean;
  readonly cpuFrames: boolean;
  readonly slices: boolean;
  readonly gc: boolean;
}

function resolvePerfettoTruncation(
  perfetto: PerfettoVisitInput | null | undefined,
): ResolvedPerfettoTruncation {
  const sections = perfetto?.truncatedSections;
  const legacyAll = perfetto?.truncated === true && sections === undefined;
  const memoryCap = sections?.memoryCap === true || legacyAll;
  const threadState = memoryCap || sections?.threadState === true;
  const frameTimeline = memoryCap || sections?.frameTimeline === true;
  const cpuFrames = memoryCap || sections?.cpuFrames === true;
  const slices = memoryCap || sections?.slices === true;
  const gc = memoryCap || sections?.gc === true;
  return {
    any: memoryCap || threadState || frameTimeline || cpuFrames || slices || gc,
    memoryCap,
    threadState,
    frameTimeline,
    cpuFrames,
    slices,
    gc,
  };
}

function evaluateJank(
  visitBreakdown: readonly FrameBreakdownSample[],
  visitFrames: readonly FrameSample[],
  enterTs: number,
  endTs: number,
  perfetto: PerfettoVisitInput | null | undefined,
  env: SummaryEnvironment | undefined,
): { finding: JankFinding; notes: SummaryNote[] } {
  const apiLevel = env?.apiLevel ?? null;
  const isEmulator = env?.isEmulator === true;
  const isApi29Or30 = apiLevel === 29 || apiLevel === 30;
  const perfettoApproximate = perfetto?.approximate === true;
  const trunc = resolvePerfettoTruncation(perfetto);

  const appendCpuPhaseNotes = (
    target: string[],
    cpu: PerfettoCpuFramesSummary | undefined,
    countsFromSdk: boolean,
  ): void => {
    if (perfettoApproximate) {
      target.push(
        countsFromSdk
          ? 'Perfetto slow-frame phases were mapped using wall-clock visit bounds (approximate).'
          : 'Perfetto frame data was mapped using wall-clock visit bounds (approximate).',
      );
    }
    if (trunc.cpuFrames || trunc.slices) {
      target.push(
        countsFromSdk
          ? 'Perfetto CPU frame or slice query hit row or memory limits before this visit ended; slow-frame phase explanations may be incomplete.'
          : 'Perfetto CPU frame or slice query hit row or memory limits before this visit ended; slow-frame counts or phase explanations may be incomplete.',
      );
    }
    if (cpu?.vsyncPeriodEstimated) {
      target.push('Device vsync period was not captured (no HW_VSYNC counter); defaulted to 16.67 ms.');
    }
  };

  const breakdownAgg = aggregateVisitBreakdown(visitBreakdown);
  const frameAgg = summarizeFrames(visitFrames, enterTs, endTs);
  const hasSdkBreakdown = breakdownAgg.totalFrames > 0;
  const hasFrameSamples = frameAgg.renderedFrames > 0;
  const hasSdkFrames = hasSdkBreakdown || (hasFrameSamples && frameAgg.source === 'sdk');
  const topNotes: SummaryNote[] = [];

  if (isEmulator && env?.emulatorRenderer === 'software') {
    topNotes.push({
      code: 'emulator_software_renderer',
      message: 'emulator: software renderer (SwiftShader/lavapipe) makes frame times meaningless',
    });
  }

  // Case 1: API 31+ (or unknown API) with Perfetto FrameTimeline
  const ft = perfetto?.frameTimeline;
  if (ft !== undefined && !isApi29Or30) {
    const otherJank = ft.otherJankFrames ?? 0;
    const totalJank = ft.appJankFrames + ft.surfaceFlingerJankFrames + otherJank;
    const jankPercent = ft.totalFrames > 0 ? (totalJank / ft.totalFrames) * 100 : null;
    const appJankPercent = ft.totalFrames > 0 ? (ft.appJankFrames / ft.totalFrames) * 100 : null;
    const surfaceFlingerDominates =
      ft.surfaceFlingerJankFrames > 0 && ft.surfaceFlingerJankFrames > ft.appJankFrames;

    const sources: SummarySource[] = ['perfetto_frame_timeline'];
    if (hasSdkBreakdown) sources.push('sdk_breakdown');
    else if (hasFrameSamples) sources.push(frameAgg.source === 'sdk' ? 'sdk_frames' : 'gfxinfo');

    const findingNotes: string[] = [];
    if (isEmulator && surfaceFlingerDominates) {
      const msg = 'emulator: SurfaceFlinger jank dominates';
      findingNotes.push(msg);
      topNotes.push({ code: 'emulator_surfaceflinger_jank', message: msg });
    } else if (isEmulator && ft.totalFrames > 0) {
      const msg = 'emulator: jank figures are not meaningful on emulators';
      findingNotes.push(msg);
      topNotes.push({ code: 'emulator_jank_caveat', message: msg });
    } else if (surfaceFlingerDominates) {
      findingNotes.push(
        `SurfaceFlinger jank (${ft.surfaceFlingerJankFrames}) exceeds app-attributed jank (${ft.appJankFrames}) during this visit.`,
      );
    }

    if (perfettoApproximate) {
      findingNotes.push('Perfetto frame data was mapped using wall-clock visit bounds (approximate).');
    }
    if (trunc.frameTimeline) {
      findingNotes.push(
        'Perfetto FrameTimeline query hit row or memory limits before this visit ended; frame counts are lower bounds.',
      );
    } else if ((trunc.cpuFrames || trunc.slices) && perfetto?.cpuFrames !== undefined) {
      findingNotes.push(
        'Perfetto CPU frame or slice query hit row or memory limits before this visit ended; slow-frame phase explanations may be incomplete.',
      );
    }
    if (perfetto?.cpuFrames?.vsyncPeriodEstimated) {
      findingNotes.push('Device vsync period was not captured (no HW_VSYNC counter); defaulted to 16.67 ms.');
    }

    const headline =
      ft.totalFrames === 0
        ? 'No frames rendered during this visit'
        : `Jank during this visit: ${ft.appJankFrames} app-attributed, ${ft.surfaceFlingerJankFrames} SurfaceFlinger of ${ft.totalFrames} frames (${formatPercent(appJankPercent ?? 0)} app jank)`;

    return {
      finding: {
        totalFrames: ft.totalFrames,
        jankFrames: totalJank,
        slowFrames: hasSdkBreakdown ? breakdownAgg.slowFrames : hasFrameSamples ? frameAgg.slowFrames : null,
        jankPercent,
        appJankFrames: ft.appJankFrames,
        surfaceFlingerJankFrames: ft.surfaceFlingerJankFrames,
        otherJankFrames: otherJank,
        appJankPercent,
        surfaceFlingerDominates,
        slowCpuFrames: perfetto?.cpuFrames?.slowCpuFrames ?? null,
        vsyncPeriodMs: ft.vsyncPeriodMs ?? breakdownAgg.vsyncPeriodMs ?? frameAgg.frameIntervalMs,
        dominantStage: breakdownAgg.dominant,
        slowFramePhases: [...(perfetto?.cpuFrames?.phases ?? [])],
        confidence: perfettoApproximate || trunc.frameTimeline ? 'approximate' : 'measured',
        sources: dedupeSources(sources),
        headline,
        notes: findingNotes,
      },
      notes: topNotes,
    };
  }

  // Case 2: API 29–30 with Perfetto CPU frames and NO SDK FrameMetrics linked
  const cpuFrames = perfetto?.cpuFrames;
  if (isApi29Or30 && cpuFrames !== undefined && !hasSdkFrames) {
    const vsyncMs = cpuFrames.vsyncPeriodMs;
    const vsyncLabel = Number.isInteger(vsyncMs) ? String(vsyncMs) : vsyncMs.toFixed(2);
    const label = `CPU frame time over ${vsyncLabel} ms (presentation unknown before Android 12)`;
    const findingNotes: string[] = [label];
    topNotes.push({ code: 'no_sdk_cpu_frames', message: label });
    if (isEmulator) {
      const msg = 'emulator: jank figures are not meaningful on emulators';
      findingNotes.push(msg);
      topNotes.push({ code: 'emulator_jank_caveat', message: msg });
    }
    appendCpuPhaseNotes(findingNotes, cpuFrames, false);

    const headline = `${cpuFrames.slowCpuFrames} of ${cpuFrames.totalFrames} frames with ${label} during this visit`;
    return {
      finding: {
        totalFrames: cpuFrames.totalFrames,
        jankFrames: null,
        slowFrames: cpuFrames.slowCpuFrames,
        jankPercent: null,
        appJankFrames: null,
        surfaceFlingerJankFrames: null,
        otherJankFrames: null,
        appJankPercent: null,
        surfaceFlingerDominates: false,
        slowCpuFrames: cpuFrames.slowCpuFrames,
        vsyncPeriodMs: vsyncMs,
        dominantStage: null,
        slowFramePhases: [...(cpuFrames.phases ?? [])],
        confidence: 'approximate',
        sources: ['perfetto_cpu_frames'],
        headline,
        notes: findingNotes,
      },
      notes: topNotes,
    };
  }

  // Case 3: SDK FrameMetrics breakdown (API 24+, including API 29–30 with optional Perfetto slow-frame explanations)
  if (hasSdkBreakdown) {
    const jankPercent = (breakdownAgg.jankFrames / breakdownAgg.totalFrames) * 100;
    const sources: SummarySource[] = ['sdk_breakdown'];
    const findingNotes: string[] = [];

    if (cpuFrames !== undefined) {
      sources.push('perfetto_cpu_frames');
      if (isApi29Or30) {
        const msg =
          'API 29–30: FrameMetrics counts jank; Perfetto explains slow frames without app-vs-system jank attribution.';
        findingNotes.push(msg);
        topNotes.push({ code: 'api_29_30_perfetto_jank', message: msg });
      }
      appendCpuPhaseNotes(findingNotes, cpuFrames, true);
    }
    if (isEmulator) {
      const msg = 'emulator: jank figures are not meaningful on emulators';
      findingNotes.push(msg);
      topNotes.push({ code: 'emulator_jank_caveat', message: msg });
    }

    const stageSuffix =
      breakdownAgg.dominant !== null
        ? `; dominant stage ${breakdownAgg.dominant.stage} (${formatMs(breakdownAgg.dominant.ms)} mean)`
        : '';
    const headline = `Jank during this visit: ${breakdownAgg.jankFrames} of ${breakdownAgg.totalFrames} frames (${formatPercent(jankPercent)})${stageSuffix}`;

    return {
      finding: {
        totalFrames: breakdownAgg.totalFrames,
        jankFrames: breakdownAgg.jankFrames,
        slowFrames: breakdownAgg.slowFrames,
        jankPercent,
        appJankFrames: null,
        surfaceFlingerJankFrames: null,
        otherJankFrames: null,
        appJankPercent: null,
        surfaceFlingerDominates: false,
        slowCpuFrames: cpuFrames?.slowCpuFrames ?? null,
        vsyncPeriodMs: breakdownAgg.vsyncPeriodMs ?? cpuFrames?.vsyncPeriodMs ?? null,
        dominantStage: breakdownAgg.dominant,
        slowFramePhases: [...(cpuFrames?.phases ?? [])],
        // Jank counts come from SDK FrameMetrics; Perfetto only explains slow frames, so counts stay measured.
        confidence: 'measured',
        sources: dedupeSources(sources),
        headline,
        notes: findingNotes,
      },
      notes: topNotes,
    };
  }

  // Case 4: Session-level FrameSample fallback (SDK or gfxinfo; not screen-tagged -> approximate)
  if (hasFrameSamples) {
    const frameSource: SummarySource = frameAgg.source === 'sdk' ? 'sdk_frames' : 'gfxinfo';
    const sources: SummarySource[] = [frameSource];
    const findingNotes: string[] = [
      'Derived from session-level frame samples overlapping this visit window.',
    ];
    if (cpuFrames !== undefined) {
      sources.push('perfetto_cpu_frames');
      if (isApi29Or30) {
        const msg =
          'API 29–30: FrameMetrics counts jank; Perfetto explains slow frames without app-vs-system jank attribution.';
        findingNotes.push(msg);
        topNotes.push({ code: 'api_29_30_perfetto_jank', message: msg });
      }
      appendCpuPhaseNotes(findingNotes, cpuFrames, true);
    }
    if (isEmulator) {
      const msg = 'emulator: jank figures are not meaningful on emulators';
      findingNotes.push(msg);
      topNotes.push({ code: 'emulator_jank_caveat', message: msg });
    }

    const jankPct = frameAgg.jankPercent ?? 0;
    const headline = `Jank during this visit: ${frameAgg.jankFrames} of ${frameAgg.renderedFrames} frames (${formatPercent(jankPct)})`;

    return {
      finding: {
        totalFrames: frameAgg.renderedFrames,
        jankFrames: frameAgg.jankFrames,
        slowFrames: frameAgg.slowFrames,
        jankPercent: frameAgg.jankPercent,
        appJankFrames: null,
        surfaceFlingerJankFrames: null,
        otherJankFrames: null,
        appJankPercent: null,
        surfaceFlingerDominates: false,
        slowCpuFrames: cpuFrames?.slowCpuFrames ?? null,
        vsyncPeriodMs: frameAgg.frameIntervalMs ?? cpuFrames?.vsyncPeriodMs ?? null,
        dominantStage: null,
        slowFramePhases: [...(cpuFrames?.phases ?? [])],
        confidence: 'approximate',
        sources: dedupeSources(sources),
        headline,
        notes: findingNotes,
      },
      notes: topNotes,
    };
  }

  // Case 5: No frame data observed
  return {
    finding: {
      totalFrames: 0,
      jankFrames: 0,
      slowFrames: 0,
      jankPercent: null,
      appJankFrames: null,
      surfaceFlingerJankFrames: null,
      otherJankFrames: null,
      appJankPercent: null,
      surfaceFlingerDominates: false,
      slowCpuFrames: null,
      vsyncPeriodMs: null,
      dominantStage: null,
      slowFramePhases: [],
      confidence: 'approximate',
      sources: [],
      headline: 'No frame samples recorded during this visit',
      notes: [],
    },
    notes: topNotes,
  };
}

function evaluateGc(
  visit: ScreenVisitInput,
  enterMono: bigint | null,
  exitMono: bigint | null,
  gcEvents: readonly PerfettoGcEvent[] | undefined,
  perfettoApproximate = false,
  perfettoTruncated = false,
): GcFinding {
  if (gcEvents === undefined) {
    return {
      available: false,
      count: 0,
      totalMs: 0,
      maxMs: null,
      pauseMs: null,
      freedBytes: null,
      confidence: 'approximate',
      sources: [],
      headline: 'GC telemetry unavailable (requires Perfetto capture)',
      notes: [],
    };
  }

  let matchedWallOnly = false;
  let skippedUnmatchable = 0;
  const inVisit: PerfettoGcEvent[] = [];
  for (const event of gcEvents) {
    const hasStartNs = event.startNs !== undefined;
    const parsedStartNs = parseMonoNs(event.startNs);
    const hasWallTs = event.ts !== undefined;
    if (parsedStartNs !== null && enterMono !== null) {
      if (parsedStartNs < enterMono) continue;
      if (exitMono !== null && parsedStartNs >= exitMono) continue;
      inVisit.push(event);
    } else if (hasWallTs) {
      if (!wallStartInVisit(event.ts!, visit.enterTs, visit.exitTs)) continue;
      matchedWallOnly = true;
      inVisit.push(event);
    } else if (!hasStartNs) {
      // Only events with neither `startNs` nor `ts` are treated as pre-scoped to this visit.
      inVisit.push(event);
    } else {
      // Event carries only monotonic `startNs` (missing bounds on visit or malformed `startNs`).
      skippedUnmatchable += 1;
    }
  }

  if (inVisit.length === 0) {
    if (skippedUnmatchable > 0) {
      return {
        available: false,
        count: 0,
        totalMs: 0,
        maxMs: null,
        pauseMs: null,
        freedBytes: null,
        confidence: 'approximate',
        sources: [],
        headline: 'GC telemetry unavailable for visit without monotonic bounds',
        notes: [
          'Perfetto GC events carry monotonic timestamps and could not be matched to a visit without monotonic bounds.',
        ],
      };
    }
    const zeroNotes: string[] = [];
    if (perfettoApproximate) {
      zeroNotes.push('Perfetto GC events were mapped using wall-clock visit bounds (approximate).');
    }
    if (perfettoTruncated) {
      zeroNotes.push('Perfetto trace hit row or memory limits; GC counts and totals are lower bounds.');
    }
    return {
      available: true,
      count: 0,
      totalMs: 0,
      maxMs: null,
      pauseMs: null,
      freedBytes: null,
      confidence: perfettoApproximate || perfettoTruncated ? 'approximate' : 'measured',
      sources: ['perfetto_gc'],
      headline: 'No GC events observed during this visit',
      notes: zeroNotes,
    };
  }

  let totalMs = 0;
  let maxMs = 0;
  let pauseMsTotal = 0;
  let hasPause = false;
  let freedBytesTotal = 0;
  let hasFreed = false;

  for (const event of inVisit) {
    totalMs += event.durationMs;
    maxMs = Math.max(maxMs, event.durationMs);
    if (event.pauseMs !== undefined) {
      hasPause = true;
      pauseMsTotal += event.pauseMs;
    }
    if (event.freedBytes !== undefined) {
      hasFreed = true;
      freedBytesTotal += event.freedBytes;
    }
  }

  const gcNotes: string[] = [];
  if (matchedWallOnly || perfettoApproximate) {
    gcNotes.push('Perfetto GC events were mapped using wall-clock visit bounds (approximate).');
  }
  if (perfettoTruncated) {
    gcNotes.push('Perfetto trace hit row or memory limits; GC counts and totals are lower bounds.');
  }

  const pauseSuffix = hasPause ? `, ${formatMs(pauseMsTotal)} pause` : '';
  return {
    available: true,
    count: inVisit.length,
    totalMs,
    maxMs,
    pauseMs: hasPause ? pauseMsTotal : null,
    freedBytes: hasFreed ? freedBytesTotal : null,
    confidence: matchedWallOnly || perfettoApproximate || perfettoTruncated ? 'approximate' : 'measured',
    sources: ['perfetto_gc'],
    headline: `${inVisit.length} GC ${inVisit.length === 1 ? 'event' : 'events'} during this visit (${formatMs(totalMs)} total, ${formatMs(maxMs)} max${pauseSuffix})`,
    notes: gcNotes,
  };
}

function evaluateAsyncWork(
  attributedSpans: readonly AttributedSpan[],
  appPackageName: string | null | undefined,
  legacySdk: boolean,
): AsyncWorkFinding {
  // HTTP `api` spans already have their own dedicated `network` section.
  const asyncSpans = attributedSpans.filter((item) => isAsyncSpan(item.span) && item.span.kind !== 'api');

  if (asyncSpans.length === 0) {
    return {
      spanCount: 0,
      imageCount: 0,
      wallMs: 0,
      totalDurationMs: 0,
      maxDurationMs: null,
      duringVisitCount: 0,
      slowestSpan: null,
      byLibrary: [],
      confidence: legacySdk ? 'approximate' : 'measured',
      sources: legacySdk ? [] : ['sdk_spans'],
      headline: 'No async image or task spans recorded during this visit',
      notes: [],
    };
  }

  interface AsyncLibAcc {
    lib: string;
    thirdParty: boolean;
    spanCount: number;
    imageCount: number;
    intervals: { start: bigint; end: bigint }[];
    totalNs: bigint;
    maxNs: bigint;
    topSpan: { name: string; kind: SpanKind; durNs: bigint } | null;
  }

  const allIntervals: { start: bigint; end: bigint }[] = [];
  const byLibMap = new Map<string, AsyncLibAcc>();
  let imageCount = 0;
  let duringVisitCount = 0;
  let totalNs = 0n;
  let maxNs = -1n;
  let slowestSpan: AsyncWorkFinding['slowestSpan'] = null;

  for (const item of asyncSpans) {
    const isImage = item.span.kind === 'image';
    if (isImage) imageCount += 1;
    if (!item.ownWork) duringVisitCount += 1;

    allIntervals.push({ start: item.startNs, end: item.endNs });
    totalNs += item.durNs;

    const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
    const ms = nsToMs(item.durNs);
    if (item.durNs > maxNs) {
      maxNs = item.durNs;
      slowestSpan = {
        name: item.span.name,
        kind: item.span.kind,
        lib,
        thirdParty,
        ms,
      };
    }

    let acc = byLibMap.get(lib);
    if (!acc) {
      acc = {
        lib,
        thirdParty,
        spanCount: 0,
        imageCount: 0,
        intervals: [],
        totalNs: 0n,
        maxNs: 0n,
        topSpan: null,
      };
      byLibMap.set(lib, acc);
    }
    acc.spanCount += 1;
    if (isImage) acc.imageCount += 1;
    acc.intervals.push({ start: item.startNs, end: item.endNs });
    acc.totalNs += item.durNs;
    if (item.durNs > acc.maxNs) acc.maxNs = item.durNs;
    if (acc.topSpan === null || item.durNs > acc.topSpan.durNs) {
      acc.topSpan = { name: item.span.name, kind: item.span.kind, durNs: item.durNs };
    }
  }

  const wallMs = nsToMs(intervalUnionNs(allIntervals));
  const totalDurationMs = nsToMs(totalNs);
  const maxDurationMs = maxNs >= 0n ? nsToMs(maxNs) : null;

  const byLibrary: AsyncLibrarySummary[] = [...byLibMap.values()]
    .map((acc) => ({
      lib: acc.lib,
      thirdParty: acc.thirdParty,
      spanCount: acc.spanCount,
      imageCount: acc.imageCount,
      wallMs: nsToMs(intervalUnionNs(acc.intervals)),
      totalDurationMs: nsToMs(acc.totalNs),
      maxDurationMs: nsToMs(acc.maxNs),
      topSpan:
        acc.topSpan === null
          ? null
          : { name: acc.topSpan.name, kind: acc.topSpan.kind, ms: nsToMs(acc.topSpan.durNs) },
    }))
    .sort(
      (a, b) =>
        b.wallMs - a.wallMs ||
        b.totalDurationMs - a.totalDurationMs ||
        b.spanCount - a.spanCount ||
        a.lib.localeCompare(b.lib),
    );

  const topLibs = byLibrary
    .slice(0, 3)
    .map((entry) => entry.lib)
    .join(', ');

  const kindLabel =
    imageCount === asyncSpans.length
      ? `${asyncSpans.length} async image ${asyncSpans.length === 1 ? 'span' : 'spans'}`
      : imageCount > 0
        ? `${asyncSpans.length} async ${asyncSpans.length === 1 ? 'span' : 'spans'} (${imageCount} image)`
        : `${asyncSpans.length} async ${asyncSpans.length === 1 ? 'span' : 'spans'}`;
  const timingSummary =
    maxDurationMs !== null
      ? `${formatMs(wallMs)} wall, ${formatMs(maxDurationMs)} slowest`
      : `${formatMs(wallMs)} wall`;

  const notes = [
    'Async spans (such as image loads) measure wall-clock time from the initiating thread, not synchronous blocking; they are excluded from main-thread self time and topLibraries, and wallMs merges concurrent overlap.',
  ];
  if (duringVisitCount > 0) {
    notes.push(
      `${duringVisitCount} unlinked background async ${duringVisitCount === 1 ? 'span' : 'spans'} overlapped during this visit without a causal visit link (approximate).`,
    );
  }

  return {
    spanCount: asyncSpans.length,
    imageCount,
    wallMs,
    totalDurationMs,
    maxDurationMs,
    duringVisitCount,
    slowestSpan,
    byLibrary,
    confidence: duringVisitCount > 0 ? 'approximate' : 'measured',
    sources: ['sdk_spans'],
    headline: `${kindLabel} during this visit (${timingSummary}; ${topLibs})`,
    notes,
  };
}

function evaluateBackgroundWork(
  attributedSpans: readonly AttributedSpan[],
  selfNsById: ReadonlyMap<number, bigint>,
  appPackageName: string | null | undefined,
): BackgroundWorkFinding {
  // Exclude spans already accounted for in `asyncWork` to avoid double counting unlinked worker-thread
  // image/async spans, while keeping unlinked worker-thread `api` and synchronous spans here.
  const unlinkedBg = attributedSpans.filter(
    (item) => item.attribution === 'during_visit' && !(isAsyncSpan(item.span) && item.span.kind !== 'api'),
  );
  if (unlinkedBg.length === 0) {
    return {
      spanCount: 0,
      totalSpanMs: 0,
      byLibrary: [],
      confidence: 'approximate',
      sources: [],
      headline: 'No unlinked background spans recorded during this visit',
      notes: [],
    };
  }

  let totalNs = 0n;
  const byLibMap = new Map<string, { lib: string; thirdParty: boolean; spanCount: number; ns: bigint }>();

  for (const item of unlinkedBg) {
    const selfNs = selfNsById.get(item.span.id) ?? item.durNs;
    totalNs += selfNs;
    const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
    const acc = byLibMap.get(lib) ?? { lib, thirdParty, spanCount: 0, ns: 0n };
    acc.spanCount += 1;
    acc.ns += selfNs;
    byLibMap.set(lib, acc);
  }

  const byLibrary: BackgroundLibrarySummary[] = [...byLibMap.values()]
    .map((acc) => ({
      lib: acc.lib,
      thirdParty: acc.thirdParty,
      spanCount: acc.spanCount,
      totalSpanMs: nsToMs(acc.ns),
    }))
    .sort((a, b) => b.totalSpanMs - a.totalSpanMs || b.spanCount - a.spanCount || a.lib.localeCompare(b.lib));

  const totalSpanMs = nsToMs(totalNs);
  const topLibs = byLibrary
    .slice(0, 3)
    .map((entry) => entry.lib)
    .join(', ');

  return {
    spanCount: unlinkedBg.length,
    totalSpanMs,
    byLibrary,
    confidence: 'approximate',
    sources: ['sdk_spans'],
    headline: `${unlinkedBg.length} background ${unlinkedBg.length === 1 ? 'span' : 'spans'} (${formatMs(totalSpanMs)} across threads) ran during this visit (${topLibs})`,
    notes: [
      'Unlinked background spans are matched by monotonic time window during this visit and are not causally attributed to this screen.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Computes the complete per-screen-visit summary from protocol 16 spans/aggregates, optional
 * Perfetto trace data, or legacy pre-v16 SDK streams (screens, stalls, inflation, HTTP, frames).
 */
export function summarizeScreenVisit(input: ScreenSummaryInput): ScreenSummary {
  const { visit, env } = input;
  const appPackageName = env?.packageName;
  const enterMono = parseMonoNs(visit.enterMonoNs);
  const exitMono = parseMonoNs(visit.exitMonoNs);

  const spansInput = input.spans ?? [];
  const stallsInput = input.stalls ?? [];
  const inflatesInput = input.inflates ?? [];
  const httpInput = input.http ?? [];
  const breakdownInput = input.breakdown ?? [];
  const framesInput = input.frames ?? [];
  const readyMarksInput = input.readyMarks ?? [];
  const appStartupsInput = input.appStartups ?? [];

  const noSdkLinked = env?.protocolVersion === null;
  const legacySdk =
    (env?.protocolVersion !== undefined &&
      env.protocolVersion !== null &&
      env.protocolVersion < DEVICE_PROTOCOL_V16) ||
    (visit.id === null && enterMono === null && spansInput.length === 0 && input.methodStats == null);

  // Determine wall-clock end bound for ongoing visits.
  let endTs = visit.exitTs ?? input.nowTs ?? visit.enterTs;
  if (visit.exitTs === null && input.nowTs === undefined) {
    for (const m of readyMarksInput) if (m.ts !== undefined) endTs = Math.max(endTs, m.ts);
    for (const r of appStartupsInput) {
      if (r.fullyDrawnTs !== null) endTs = Math.max(endTs, r.fullyDrawnTs);
      if (r.displayedTs !== null) endTs = Math.max(endTs, r.displayedTs);
    }
    for (const s of stallsInput) endTs = Math.max(endTs, s.ts + s.durationMs);
    for (const inf of inflatesInput) endTs = Math.max(endTs, inf.ts + inf.maxMs);
    for (const h of httpInput) endTs = Math.max(endTs, h.endTs ?? h.ts);
    for (const b of breakdownInput) endTs = Math.max(endTs, b.ts);
    for (const f of framesInput) endTs = Math.max(endTs, f.ts);
  }
  const durationMs =
    enterMono !== null && exitMono !== null && exitMono >= enterMono
      ? nsToMs(exitMono - enterMono)
      : Math.max(0, endTs - visit.enterTs);

  // Scope spans to this visit and derive self times across the full span graph (including cross-visit parents).
  const attributedSpans = attributeSpansToVisit(visit, spansInput);
  const selfNsById = computeSpanSelfTime(spansInput);
  const mainThreadSpans = attributedSpans.filter(
    (item) => item.span.thread === 'main' && item.ownWork && !isNonBlockingMainAsync(item.span),
  );

  // Scope legacy / wall-clock streams to this visit.
  const visitStalls: StallSample[] = [];
  let debuggerStallCount = 0;
  for (const stall of stallsInput) {
    if (!wallStartInVisit(stall.ts, visit.enterTs, visit.exitTs)) continue;
    if (!matchesScreenName(visit.screen, stall.screen)) continue;
    if (stall.debugger) debuggerStallCount += 1;
    else visitStalls.push(stall);
  }

  const visitInflates = inflatesInput.filter(
    (sample) =>
      !isNested(sample) &&
      wallStartInVisit(sample.ts, visit.enterTs, visit.exitTs) &&
      matchesScreenName(visit.screen, sample.screen),
  );

  const visitBreakdown = breakdownInput.filter(
    (sample) =>
      wallSampleInVisit(sample.ts, visit.enterTs, visit.exitTs, endTs) &&
      matchesScreenName(visit.screen, sample.screen),
  );

  const visitFrames = framesInput.filter((sample) =>
    wallSampleInVisit(sample.ts, visit.enterTs, visit.exitTs, endTs),
  );

  // Evaluate each finding category.
  const { finding: network, heuristicIntervals: networkIntervals } = evaluateNetwork(
    visit,
    enterMono,
    spansInput,
    attributedSpans,
    httpInput,
    appPackageName,
    legacySdk,
  );

  const timeToReady = evaluateTimeToReady(
    visit,
    endTs,
    enterMono,
    exitMono,
    readyMarksInput,
    appStartupsInput,
    attributedSpans,
    visitStalls,
    visitInflates,
    networkIntervals,
    visitBreakdown,
    visitFrames,
  );

  const perfettoApproximate = input.perfetto?.approximate === true;
  const perfettoTrunc = resolvePerfettoTruncation(input.perfetto);

  const mainThreadBlocked = evaluateMainThreadBlocked(
    visitStalls,
    debuggerStallCount,
    mainThreadSpans,
    selfNsById,
    appPackageName,
    input.perfetto?.threadState,
    noSdkLinked,
    perfettoApproximate,
    perfettoTrunc.threadState,
  );

  const topLibraries = evaluateTopLibraries(
    mainThreadSpans,
    selfNsById,
    appPackageName,
    input.topLibrariesLimit ?? DEFAULT_TOP_LIBRARIES_LIMIT,
    legacySdk,
  );

  const asyncWork = evaluateAsyncWork(attributedSpans, appPackageName, legacySdk);

  const db = evaluateDb(attributedSpans, appPackageName, legacySdk, spansInput.length > 0 || !legacySdk);
  const inflation = evaluateInflation(spansInput, attributedSpans, visitInflates, appPackageName, legacySdk);
  const { finding: jank, notes: jankNotes } = evaluateJank(
    visitBreakdown,
    visitFrames,
    visit.enterTs,
    endTs,
    input.perfetto,
    env,
  );
  const gc = evaluateGc(
    visit,
    enterMono,
    exitMono,
    input.perfetto?.gcEvents,
    perfettoApproximate,
    perfettoTrunc.gc,
  );
  const backgroundWork = evaluateBackgroundWork(attributedSpans, selfNsById, appPackageName);

  // Carried-over spans (started in this visit, finished after exitMonoNs).
  const carriedSpans = attributedSpans.filter((item) => item.carriedOver);
  const carriedSelfNs = computeSpanSelfTime(carriedSpans.map((item) => item.span));
  let carriedNs = 0n;
  const carriedRefs: CarriedOverSpanRef[] = carriedSpans.map((item) => {
    carriedNs += carriedSelfNs.get(item.span.id) ?? item.durNs;
    const { lib, thirdParty } = resolveLibraryLabel(item.span.lib, appPackageName, APP_LIBRARY_LABEL);
    return {
      id: item.span.id,
      kind: item.span.kind,
      name: item.span.name,
      lib,
      thirdParty,
      thread: item.span.thread,
      ms: nsToMs(item.durNs),
    };
  });
  const carriedOverSpans: CarriedOverSummary = {
    count: carriedRefs.length,
    totalMs: nsToMs(carriedNs),
    spans: carriedRefs,
  };

  // Instrumentation overhead lower bound (from `methodStats` calibration).
  const methodStats =
    input.methodStats && visit.id !== null && input.methodStats.visit === visit.id ? input.methodStats : null;
  let overhead: OverheadEstimate | null = null;
  if (
    methodStats !== null &&
    methodStats.calls !== undefined &&
    methodStats.calls > 0 &&
    methodStats.probeNsPerCall !== undefined &&
    methodStats.probeNsPerCall > 0
  ) {
    overhead = {
      calls: methodStats.calls,
      probeNsPerCall: methodStats.probeNsPerCall,
      lowerBoundMs: (methodStats.calls * methodStats.probeNsPerCall) / 1_000_000,
    };
  }

  // Collect contextual summary notes.
  const notes: SummaryNote[] = [...jankNotes];
  if (overhead !== null) {
    notes.push({
      code: 'instrumentation_overhead',
      message: `Instrumentation overhead during this visit: at least ${formatMs(overhead.lowerBoundMs)} (${overhead.calls.toLocaleString('en-US')} calls at ${overhead.probeNsPerCall} ns/call warm-JIT lower bound).`,
    });
  }
  if (methodStats !== null && (methodStats.truncated || (methodStats.untracked ?? 0) > 0)) {
    const untrackedPart =
      methodStats.untracked !== undefined && methodStats.untracked > 0
        ? ` (${methodStats.untracked} untracked calls)`
        : '';
    notes.push({
      code: 'method_stats_truncated',
      message: `Method table reached capacity during this visit${untrackedPart}; aggregate counts are lower bounds.`,
    });
  }
  const unresolvedSpanCount = attributedSpans.reduce(
    (acc, item) =>
      item.span.kind === 'method' && UNRESOLVED_METHOD_NAME.test(item.span.name) ? acc + 1 : acc,
    0,
  );
  const unresolvedMethodStatsRows =
    methodStats === null
      ? 0
      : methodStats.rows.reduce(
          (acc, row) => (row.method !== undefined && UNRESOLVED_METHOD_NAME.test(row.method) ? acc + 1 : acc),
          0,
        );
  if (unresolvedSpanCount > 0 || unresolvedMethodStatsRows > 0) {
    const parts: string[] = [];
    if (unresolvedSpanCount > 0) {
      parts.push(`${unresolvedSpanCount} method ${unresolvedSpanCount === 1 ? 'span' : 'spans'}`);
    }
    if (unresolvedMethodStatsRows > 0) {
      parts.push(
        `${unresolvedMethodStatsRows} methodStats ${unresolvedMethodStatsRows === 1 ? 'row' : 'rows'}`,
      );
    }
    notes.push({
      code: 'method_labels_unresolved',
      message: `${parts.join(' and ')} could not be resolved to method names (shown as #<id>); the packaged method-labels asset may be missing, corrupt, or truncated (check logcat tag Lionscope).`,
    });
  }
  if ((input.droppedSpans ?? 0) > 0) {
    const dropped = input.droppedSpans!;
    notes.push({
      code: 'spans_dropped',
      message: `${dropped} ${dropped === 1 ? 'span was' : 'spans were'} dropped during this visit; span totals are lower bounds.`,
    });
  }
  if (carriedOverSpans.count > 0) {
    notes.push({
      code: 'spans_carried_over',
      message: `${carriedOverSpans.count} ${carriedOverSpans.count === 1 ? 'span' : 'spans'} carried over past screen exit (${formatMs(carriedOverSpans.totalMs)} total).`,
    });
  }
  if (perfettoTrunc.any) {
    notes.push({
      code: 'perfetto_trace_truncated',
      message:
        'Perfetto capture reached query row or memory limits during this visit; affected Perfetto totals are lower bounds.',
    });
  }
  if (legacySdk) {
    notes.push({
      code: 'legacy_sdk',
      message:
        'Summary built from pre-protocol-16 streams (screens, stalls, inflation, HTTP, frames); spans, per-library CPU self time, and DB queries require protocol 16.',
    });
  }

  // Assemble unified findings list (every finding has confidence & sources).
  const findings: ScreenSummaryFinding[] = [];

  if (timeToReady.ms !== null) {
    findings.push({
      category: 'time_to_ready',
      severity: 'info',
      headline: timeToReady.headline,
      confidence: timeToReady.confidence,
      sources: timeToReady.sources,
      notes: timeToReady.notes,
    });
  }

  if (
    mainThreadBlocked.stallCount > 0 ||
    mainThreadBlocked.threadState !== null ||
    mainThreadBlocked.mainThreadSpanMs > 0
  ) {
    const severity: FindingSeverity =
      mainThreadBlocked.blockedMs >= MAIN_THREAD_BLOCKED_CRITICAL_MS
        ? 'critical'
        : mainThreadBlocked.blockedMs >= MAIN_THREAD_BLOCKED_WARNING_MS
          ? 'warning'
          : 'info';
    findings.push({
      category: 'main_thread_blocked',
      severity,
      headline: mainThreadBlocked.headline,
      confidence: mainThreadBlocked.confidence,
      sources: mainThreadBlocked.sources,
      notes: mainThreadBlocked.notes,
    });
  }

  if (topLibraries.available && topLibraries.libraries.length > 0) {
    findings.push({
      category: 'top_libraries',
      severity: 'info',
      headline: topLibraries.headline,
      confidence: topLibraries.confidence,
      sources: topLibraries.sources,
      notes: topLibraries.notes,
    });
  }

  if (asyncWork.spanCount > 0) {
    findings.push({
      category: 'async_work',
      severity: 'info',
      headline: asyncWork.headline,
      confidence: asyncWork.confidence,
      sources: asyncWork.sources,
      notes: asyncWork.notes,
    });
  }

  if (network.requestCount > 0) {
    const severity: FindingSeverity =
      network.failedCount > 0 || network.errorStatusCount > 0 ? 'warning' : 'info';
    findings.push({
      category: 'network',
      severity,
      headline: network.headline,
      confidence: network.confidence,
      sources: network.sources,
      notes: network.notes,
    });
  }

  if (db.available && db.queryCount > 0) {
    const severity: FindingSeverity =
      db.mainThreadMs >= MAIN_THREAD_BLOCKED_CRITICAL_MS
        ? 'critical'
        : db.mainThreadCount > 0
          ? 'warning'
          : 'info';
    findings.push({
      category: 'db',
      severity,
      headline: db.headline,
      confidence: db.confidence,
      sources: db.sources,
      notes: db.notes,
    });
  }

  if (inflation.count > 0) {
    const severity: FindingSeverity =
      inflation.totalMs >= INFLATION_CRITICAL_MS
        ? 'critical'
        : inflation.totalMs >= INFLATION_WARNING_MS
          ? 'warning'
          : 'info';
    findings.push({
      category: 'inflation',
      severity,
      headline: inflation.headline,
      confidence: inflation.confidence,
      sources: inflation.sources,
      notes: inflation.notes,
    });
  }

  if (jank.totalFrames > 0) {
    const effectiveJankPct = jank.appJankPercent ?? jank.jankPercent;
    const isEmulatorCaveated = env?.isEmulator === true;
    let severity: FindingSeverity = 'info';
    if (!isEmulatorCaveated && effectiveJankPct !== null) {
      if (effectiveJankPct >= JANK_CRITICAL_PERCENT) severity = 'critical';
      else if (effectiveJankPct >= JANK_WARNING_PERCENT) severity = 'warning';
    }
    findings.push({
      category: 'jank',
      severity,
      headline: jank.headline,
      confidence: jank.confidence,
      sources: jank.sources,
      notes: jank.notes,
    });
  }

  if (gc.available && gc.count > 0) {
    const severity: FindingSeverity =
      gc.totalMs >= GC_CRITICAL_MS ? 'critical' : gc.totalMs >= GC_WARNING_MS ? 'warning' : 'info';
    findings.push({
      category: 'gc',
      severity,
      headline: gc.headline,
      confidence: gc.confidence,
      sources: gc.sources,
      notes: gc.notes,
    });
  }

  if (backgroundWork.spanCount > 0) {
    findings.push({
      category: 'background_work',
      severity: 'info',
      headline: backgroundWork.headline,
      confidence: backgroundWork.confidence,
      sources: backgroundWork.sources,
      notes: backgroundWork.notes,
    });
  }

  // Build concise single-line visit headline for `get_summary`.
  const screenName = visit.screen?.name ?? '(background)';
  const headlineParts: string[] = [];
  if (timeToReady.ms !== null) {
    const approx = timeToReady.confidence === 'approximate' ? '~' : '';
    headlineParts.push(`ready ${approx}${formatMs(timeToReady.ms)}`);
  }
  if (mainThreadBlocked.stallCount > 0) {
    headlineParts.push(`blocked ${formatMs(mainThreadBlocked.blockedMs)}`);
  }
  if (jank.appJankFrames !== null) {
    if (jank.appJankFrames > 0 && jank.totalFrames > 0) {
      headlineParts.push(`${jank.appJankFrames}/${jank.totalFrames} app jank`);
    }
  } else if (jank.jankFrames !== null && jank.jankFrames > 0 && jank.totalFrames > 0) {
    headlineParts.push(`${jank.jankFrames}/${jank.totalFrames} jank`);
  }
  if (network.requestCount > 0) {
    const thirdPartyPart =
      network.thirdPartyRequestCount > 0 ? ` (${network.thirdPartyRequestCount} 3p)` : '';
    headlineParts.push(`${network.requestCount} HTTP${thirdPartyPart}`);
  }
  if (db.queryCount > 0) {
    headlineParts.push(`${db.queryCount} DB`);
  }
  if (inflation.count > 0) {
    headlineParts.push(`inflate ${formatMs(inflation.totalMs)}`);
  }
  if (gc.count > 0) {
    headlineParts.push(`${gc.count} GC (${formatMs(gc.totalMs)})`);
  }
  const headline =
    headlineParts.length > 0
      ? `${screenName}: ${headlineParts.join(' · ')}`
      : `${screenName}: ${formatMs(durationMs)} visit`;

  return {
    visit: {
      id: visit.id,
      screen: visit.screen,
      screenName,
      enterTs: visit.enterTs,
      exitTs: visit.exitTs,
      enterMonoNs: visit.enterMonoNs ?? null,
      exitMonoNs: visit.exitMonoNs ?? null,
      durationMs,
      ongoing: visit.exitTs === null,
      legacySdk,
    },
    headline,
    timeToReady,
    mainThreadBlocked,
    topLibraries,
    asyncWork,
    network,
    db,
    inflation,
    jank,
    gc,
    backgroundWork,
    carriedOverSpans,
    overhead,
    findings,
    notes,
  };
}
