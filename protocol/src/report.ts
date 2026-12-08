/**
 * Lionscope Profiling Report snapshot contract (`ReportSnapshotV1`), size/retention bounds,
 * promoted Perfetto timeline overlays, and shared `VisitFlameResponse` wire contract.
 *
 * Dependency-free on purpose (ZERO `zod` imports) so the browser dashboard can import
 * `@lionscope/protocol/report` under a strict `default-src 'self'` CSP without triggering
 * `new Function` probes. Server-side runtime validation lives in `./reportSchema.ts`
 * (re-exported from `@lionscope/protocol`).
 */
import type {
  AppStartupRun,
  AppStartupSource,
  CpuSample,
  EmulatorRenderer,
  FrameBreakdownSample,
  FrameSample,
  HttpExchange,
  InflateSample,
  MemorySample,
  Permissions,
  SavedStateSample,
  ScreenKind,
  ScreenRef,
  ScreenSpan,
  SdkOptions,
  SpanKind,
  StallSample,
  StrictModeSample,
  TimelineEvent,
  TransactionFailure,
  ViewTreeSample,
} from './wire.ts';
import type {
  FindingConfidence,
  FindingSeverity,
  PerfettoSlowFramePhase,
  PerfettoThreadState,
  ScreenSummary,
  SpanAttribution,
  SummarySource,
} from './insights/screenSummary.ts';
import type { StageShare } from './insights/screens.ts';
import type { StartupSourceSummary } from './insights/startup.ts';

// ---------------------------------------------------------------------------
// Schema version, identifiers, and size / retention bounds
// ---------------------------------------------------------------------------

/** Current Profiling Report snapshot wire/file schema version. */
export const REPORT_SCHEMA_VERSION = 1 as const;

/**
 * Server-assigned persisted report id: `rpt_<epochMsBase36>_<8 lowercase hex>`.
 * Strictly bounded and filename-safe (never contains path separators or dots).
 */
export const REPORT_ID_PATTERN = /^rpt_[0-9a-z]{1,16}_[0-9a-f]{8}$/;

/** Accepted `ReportSnapshotV1.id` values: a persisted `REPORT_ID_PATTERN` id or `'live'` for unsaved live snapshots. */
export const REPORT_SNAPSHOT_ID_PATTERN = /^(?:live|rpt_[0-9a-z]{1,16}_[0-9a-f]{8})$/;

/** Maximum serialized UTF-8 size of one saved or imported report JSON file (16 MiB). */
export const MAX_REPORT_BYTES = 16 * 1024 * 1024;
/** Maximum saved report snapshots retained on disk across server restarts. */
export const MAX_SAVED_REPORTS = 50;
/** Maximum aggregate disk footprint of all saved reports combined (256 MiB). */
export const MAX_REPORTS_TOTAL_BYTES = 256 * 1024 * 1024;
/** Maximum aggregate UTF-8 JSON bytes of embedded Perfetto timeline overlays across one snapshot (512 KiB). */
export const MAX_REPORT_PERFETTO_BYTES = 512 * 1024;

// Metadata string/tag limits
export const MAX_REPORT_TITLE_CHARS = 120;
export const MAX_REPORT_NOTES_CHARS = 2_000;
export const MAX_REPORT_TAGS = 16;
export const MAX_REPORT_TAG_CHARS = 32;

// Per-stream and collection caps
export const MAX_REPORT_CPU_SAMPLES = 1_200;
export const MAX_REPORT_MEMORY_SAMPLES = 600;
export const MAX_REPORT_FRAME_SAMPLES = 1_200;
export const MAX_REPORT_BREAKDOWN_SAMPLES = 1_200;
export const MAX_REPORT_SCREEN_SPANS = 1_000;
export const MAX_REPORT_TIMELINE_EVENTS = 1_000;
export const MAX_REPORT_VISITS = 500;
export const MAX_REPORT_TOTAL_SPANS = 25_000;
export const MAX_REPORT_VISIT_SPANS = 5_000;
export const MAX_REPORT_HTTP_SUMMARIES = 2_000;
export const MAX_REPORT_STALLS = 500;
export const MAX_REPORT_STRICT_MODE = 500;
export const MAX_REPORT_INFLATES = 2_000;
export const MAX_REPORT_VIEW_TREES = 500;
export const MAX_REPORT_SAVED_STATES = 500;
export const MAX_REPORT_TRANSACTION_FAILURES = 200;
export const MAX_REPORT_APP_STARTUPS = 50;
export const MAX_REPORT_CRASHES = 100;
export const MAX_REPORT_CRASH_STACK_LINES = 400;
export const MAX_REPORT_CRASH_LINE_CHARS = 600;
export const MAX_REPORT_LABELS = 16_384;
export const MAX_REPORT_LABEL_CHARS = 512;
export const MAX_REPORT_LIBRARIES = 4_096;
export const MAX_REPORT_METHOD_STATS_ROWS = 200;
export const MAX_REPORT_BOTTLENECKS = 50;
export const MAX_REPORT_SCREEN_SCORECARD_ROWS = 500;
export const MAX_REPORT_LIBRARY_ATTRIBUTION_ROWS = 500;
export const MAX_REPORT_DATA_QUALITY_NOTES = 64;

// Embedded Perfetto timeline slice caps (aligned with `server/src/perfetto/merge.ts`)
export const MAX_REPORT_PERFETTO_JANK_FRAMES = 500;
export const MAX_REPORT_PERFETTO_CPU_FRAMES = 200;
export const MAX_REPORT_PERFETTO_THREAD_SEGMENTS = 1_000;
export const MAX_REPORT_PERFETTO_GC_EVENTS = 200;
export const MAX_REPORT_PERFETTO_GC_WAITS = 200;
export const MAX_REPORT_PERFETTO_SLOW_PHASES = 32;
export const MAX_REPORT_PERFETTO_FRAME_PHASES = 16;
export const MAX_REPORT_PERFETTO_TRUNCATED_SECTIONS = 16;

/** Consolidated readonly view of report retention and per-stream bounds. */
export const REPORT_LIMITS = Object.freeze({
  maxReportBytes: MAX_REPORT_BYTES,
  maxSavedReports: MAX_SAVED_REPORTS,
  maxReportsTotalBytes: MAX_REPORTS_TOTAL_BYTES,
  maxPerfettoBytes: MAX_REPORT_PERFETTO_BYTES,
  cpu: MAX_REPORT_CPU_SAMPLES,
  memory: MAX_REPORT_MEMORY_SAMPLES,
  frames: MAX_REPORT_FRAME_SAMPLES,
  breakdown: MAX_REPORT_BREAKDOWN_SAMPLES,
  screens: MAX_REPORT_SCREEN_SPANS,
  events: MAX_REPORT_TIMELINE_EVENTS,
  visits: MAX_REPORT_VISITS,
  totalSpans: MAX_REPORT_TOTAL_SPANS,
  visitSpans: MAX_REPORT_VISIT_SPANS,
  http: MAX_REPORT_HTTP_SUMMARIES,
  stalls: MAX_REPORT_STALLS,
  strictMode: MAX_REPORT_STRICT_MODE,
  inflates: MAX_REPORT_INFLATES,
  viewTrees: MAX_REPORT_VIEW_TREES,
  savedStates: MAX_REPORT_SAVED_STATES,
  transactionFailures: MAX_REPORT_TRANSACTION_FAILURES,
  appStartups: MAX_REPORT_APP_STARTUPS,
  crashes: MAX_REPORT_CRASHES,
  labels: MAX_REPORT_LABELS,
  libraries: MAX_REPORT_LIBRARIES,
  methodStatsRows: MAX_REPORT_METHOD_STATS_ROWS,
});

// ---------------------------------------------------------------------------
// Promoted Perfetto timeline overlay types (shared by live API & offline snapshots)
// ---------------------------------------------------------------------------

export const PERFETTO_JANK_SOURCES = ['frame_timeline', 'sdk_frame_metrics', 'sdk_only'] as const;
export type PerfettoJankSource = (typeof PERFETTO_JANK_SOURCES)[number];

export const NORMALIZED_THREAD_STATES = ['running', 'runnable', 'sleeping', 'io_wait'] as const;
export type NormalizedThreadState = (typeof NORMALIZED_THREAD_STATES)[number];

export const TIMELINE_JANK_CATEGORIES = ['app', 'surfaceflinger', 'other'] as const;
export type TimelineJankCategory = (typeof TIMELINE_JANK_CATEGORIES)[number];

export interface VisitSummaryPerfettoMeta {
  captureId: string;
  apiLevel: number;
  jankSource: PerfettoJankSource;
  exportUrl: string;
  exportNotice: string;
  vsyncPeriodMs: number | null;
  approximate: boolean;
  truncated: boolean;
  truncatedSections: readonly string[];
  window: {
    startOffsetMs: number;
    endOffsetMs: number;
  };
}

export interface TimelineJankFrame {
  token: string;
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  jankType: string;
  presentType: string;
  appJank: boolean;
  sfJank: boolean;
  category: TimelineJankCategory;
}

export interface TimelineCpuFramePhase {
  name: string;
  normalizedPhase: string;
  thread: 'ui' | 'render';
  startOffsetMs: number;
  durationMs: number;
}

export interface TimelineSlowCpuFrame {
  frameId: number;
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  phases: readonly TimelineCpuFramePhase[];
}

export interface TimelineThreadStateSegment {
  startOffsetMs: number;
  durationMs: number;
  state: NormalizedThreadState;
  rawState: string;
  blockedFunction?: string;
}

export interface TimelineGcEvent {
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  pauseMs: number | null;
  kind: string;
  freedBytes: number | null;
}

export interface TimelineGcWait {
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  name: string;
}

/**
 * Perfetto system-trace overlay embedded in a `ReportVisitEntry` or `VisitFlameResponse`.
 * Persisted snapshots omit `exportUrl` so offline reports never render dead `.pftrace` links.
 */
export interface ReportVisitPerfetto {
  captureId: string;
  apiLevel: number;
  jankSource: PerfettoJankSource;
  /** Present on live responses; omitted on persisted snapshots. */
  exportUrl?: string;
  exportNotice?: string;
  vsyncPeriodMs: number | null;
  approximate: boolean;
  truncated: boolean;
  truncatedSections: readonly string[];
  window: {
    startOffsetMs: number;
    endOffsetMs: number;
  };
  frameTimeline: {
    totalFrames: number;
    appJankFrames: number;
    surfaceFlingerJankFrames: number;
    otherJankFrames: number;
    truncated: boolean;
    jankFrames: readonly TimelineJankFrame[];
  } | null;
  cpuFrames: {
    totalFrames: number;
    slowCpuFrames: number;
    vsyncPeriodMs: number;
    vsyncPeriodEstimated: boolean;
    truncated: boolean;
    phases: readonly PerfettoSlowFramePhase[];
    slowFrames: readonly TimelineSlowCpuFrame[];
  } | null;
  threadState: {
    summary: PerfettoThreadState;
    truncated: boolean;
    segments: readonly TimelineThreadStateSegment[];
  } | null;
  gcEvents: readonly TimelineGcEvent[];
  gcEventsTruncated: boolean;
  gcWaits: readonly TimelineGcWait[];
  gcWaitsTruncated: boolean;
}

/** Live Perfetto timeline overlay returned by `/api/screens/visits/:id/timeline` and `/flame`. */
export interface VisitTimelinePerfetto extends ReportVisitPerfetto {
  exportUrl: string;
  exportNotice: string;
}

// ---------------------------------------------------------------------------
// Core snapshot types
// ---------------------------------------------------------------------------

/**
 * Frame sample stored in a report snapshot: omits raw per-frame `durationsMs[]` arrays
 * to stay compact; exact session `p50`/`p90`/`p99`/`max` KPIs are precomputed in `aggregates.kpis`.
 */
export type ReportFrameSample = Omit<FrameSample, 'durationsMs'>;

/**
 * Persisted HTTP exchange summary: never carries request/response headers or bodies;
 * `url` (redacted before truncation) and `error.message` are always redacted.
 */
export type ReportHttpSummary = HttpExchange;

/** Redacted crash summary extracted from the session crash log (never carries raw logcat lines). */
export interface ReportCrashSummary {
  ts: number;
  pid: number;
  tid: number;
  kind: 'java' | 'native';
  thread: string | null;
  process: string;
  exception: string | null;
  message: string | null;
  stack: string[];
  droppedLines: number;
}

export const REPORT_FRAME_SOURCES = ['sdk', 'gfxinfo', 'mixed', 'none'] as const;
export type ReportFrameSource = (typeof REPORT_FRAME_SOURCES)[number];

export const REPORT_LIBRARY_KINDS = ['app', 'androidx', 'third_party'] as const;
export type ReportLibraryKind = (typeof REPORT_LIBRARY_KINDS)[number];

/**
 * Interned library metadata entry referenced by `libIdx`.
 * `thirdParty` matches Lionscope's ownership rules: `androidx` is `true`, while `app` and
 * `${packageName}:*` are `false`.
 */
export interface SnapshotLibraryEntry {
  /** Exact wire `lib` coordinate (e.g. `app`, `androidx.room:room-runtime`, `com.squareup.okhttp3:okhttp`). */
  lib: string;
  /** Short display name (artifact name for Maven coordinates, else `lib`). */
  displayName: string;
  kind: ReportLibraryKind;
  /** Explicit third-party flag consistent with `isThirdPartyLibrary` / `classifyLibrary`. */
  thirdParty: boolean;
  group?: string | null;
  artifact?: string | null;
  version?: string | null;
}

/** Interned string and library tables shared across a snapshot's visits or one `VisitFlameResponse`. */
export interface ReportTables {
  /** 0-indexed table of span and method names (referenced by `nameIdx` and `methodIdx`). */
  labels: string[];
  /** 0-indexed table of library entries (referenced by `libIdx`). */
  libraries: SnapshotLibraryEntry[];
}

/** Compact, interned span record used by both `ReportSnapshotV1` and live `VisitFlameResponse`. */
export interface CompactReportSpan {
  /** Server-assigned globally unique sequence id across SDK reconnects. */
  seqId: number;
  /** SDK-assigned span id (unique within a visit's `spans[]`). */
  id: number;
  /** Parent span `id`, or null for root spans. */
  parent: number | null;
  kind: SpanKind;
  /** 0-based index into `tables.labels`. */
  nameIdx: number;
  /** True when a `db` span label was masked because `Storage read` permission was disabled. */
  labelHidden?: true;
  /** 0-based index into `tables.libraries`. */
  libIdx: number;
  /** `'main'` for the UI thread, or positive Linux TID. */
  thread: 'main' | number;
  /** Monotonic start timestamp in nanoseconds (decimal string, `MONO_NS_PATTERN`). */
  startNs: string;
  /** Inclusive duration in nanoseconds (decimal string, `MONO_NS_PATTERN`). */
  durNs: string;
  /** Exact derived self time in nanoseconds (decimal string, `MONO_NS_PATTERN`). */
  selfNs: string;
  /** Offset from visit enter in ms (may be negative for carried-in/startup spans), or null when unknown. */
  startOffsetMs: number | null;
  /** Laptop epoch ms when the span started. */
  ts: number;
  /** Inclusive duration in ms. */
  durationMs: number;
  /** Derived self time in ms (`nsToMs(BigInt(selfNs))`). */
  selfMs: number;
  attribution: SpanAttribution;
  ownWork: boolean;
  confidence: FindingConfidence;
  carriedOver: boolean;
  approximate: boolean;
  sectioned?: true;
  startup?: true;
  async?: true;
  /** Linked HTTP exchange id (`SdkSpanRef.http`), when present. */
  refHttp?: number;
}

/** Compact, interned inclusive method aggregate row inside a visit's `methodStats`. */
export interface CompactMethodStatsRow {
  /** 0-based index into `tables.libraries`. */
  libIdx: number;
  /** Optional 0-based index into `tables.labels` for the method label. */
  methodIdx?: number;
  count: number;
  /** Inclusive total duration in nanoseconds (decimal string, `MONO_NS_PATTERN`). */
  totalNs: string;
  /** Maximum single-call duration in nanoseconds (decimal string, `MONO_NS_PATTERN`). */
  maxNs: string;
  /** Inclusive total duration in ms. */
  totalMs: number;
  /** Maximum single-call duration in ms. */
  maxMs: number;
}

export interface ReportVisitMethodStats {
  truncated: boolean;
  calls?: number;
  probeNsPerCall?: number;
  untracked?: number;
  rows: CompactMethodStatsRow[];
}

/** One captured screen visit inside a `ReportSnapshotV1`. */
export interface ReportVisitEntry {
  /** Unique visit id across `visits[]` (positive integer). */
  id: number;
  sdkVisitId: number | null;
  screen: ScreenRef;
  enterTs: number;
  exitTs: number | null;
  enterMonoNs: string | null;
  exitMonoNs: string | null;
  durationMs: number;
  ongoing: boolean;
  approximate: boolean;
  legacySdk: boolean;
  /** Precomputed ADR 0005 per-screen summary (including Perfetto enrichment when captured). */
  summary: ScreenSummary;
  /** Total spans attributed to this visit before snapshot span caps. */
  totalSpans: number;
  /** True when `spans.length < totalSpans`. */
  spansTruncated: boolean;
  threads: ('main' | number)[];
  kinds: Partial<Record<SpanKind, number>>;
  spans: CompactReportSpan[];
  methodStats?: ReportVisitMethodStats | null;
  /** Embedded Perfetto timeline overlay (never carries `exportUrl`). */
  perfetto?: ReportVisitPerfetto;
}

// ---------------------------------------------------------------------------
// Shared VisitFlameResponse wire contract (live `/api/screens/visits/:id/flame` & offline adapter)
// ---------------------------------------------------------------------------

export interface VisitFlameMeta {
  id: number;
  sdkVisitId: number | null;
  screen: ScreenRef;
  enterTs: number;
  exitTs: number | null;
  enteredAt: string;
  exitedAt: string | null;
  enterMonoNs: string | null;
  exitMonoNs: string | null;
  durationMs: number;
  ongoing: boolean;
  approximate: boolean;
  legacySdk: boolean;
}

/**
 * Unified per-visit flame payload returned by `GET /api/screens/visits/:id/flame` and synthesized
 * offline by the snapshot `VisitDataAdapter`.
 */
export interface VisitFlameResponse {
  visit: VisitFlameMeta;
  /** Optional informational note (e.g. legacy pre-v16 SDK without span timelines). */
  note?: string;
  /** Total spans attributed to this visit before the per-visit cap (`MAX_REPORT_VISIT_SPANS`). */
  totalSpans: number;
  /** Count of spans returned in `spans[]`. */
  returnedSpans: number;
  /** True when `returnedSpans < totalSpans` (UI displays `"Partial (N of M spans)"`). */
  truncated: boolean;
  threads: ('main' | number)[];
  kinds: Partial<Record<SpanKind, number>>;
  tables: ReportTables;
  spans: CompactReportSpan[];
  methodStats?: ReportVisitMethodStats | null;
  /** Live responses include `exportUrl`; offline snapshot adapters omit `exportUrl`. */
  perfetto?: ReportVisitPerfetto;
  /** Optional linked HTTP exchange summaries referenced by `span.refHttp`. */
  http?: ReportHttpSummary[];
  dbLabelsAvailable: boolean;
  dbLabelsNote?: string;
}

// ---------------------------------------------------------------------------
// Aggregates, environment, privacy, data quality, and top-level snapshot
// ---------------------------------------------------------------------------

export interface ReportEnvironment {
  packageName: string;
  appVersion: string | null;
  processName?: string | null;
  deviceSerial: string;
  deviceModel: string | null;
  deviceProduct: string | null;
  apiLevel: number | null;
  isEmulator: boolean;
  emulatorRenderer: EmulatorRenderer | null;
  cores: number | null;
  vsyncPeriodMs: number | null;
  sdkConnected: boolean;
  sdkVersion: string | null;
  /** Negotiated device protocol version (retained across stop()), null for ADB-only sessions. */
  deviceProtocolVersion: number | null;
  sdkOptions: SdkOptions | null;
  frameSource: ReportFrameSource;
  permissions: Permissions;
  serverVersion: string;
}

/** Privacy invariants enforced on every `ReportSnapshotV1` (validated strictly by `reportSchema.ts`). */
export interface ReportPrivacy {
  includesRawLogcat: false;
  includesHttpBodies: false;
  httpRedacted: true;
  storageReadAllowed: boolean;
  dbLabelsMasked: boolean;
}

export const REPORT_TRUNCATED_STREAMS = [
  'cpu',
  'memory',
  'frames',
  'breakdown',
  'screens',
  'events',
  'visits',
  'spans',
  'http',
  'stalls',
  'strictMode',
  'inflates',
  'viewTrees',
  'savedStates',
  'transactionFailures',
  'appStartups',
  'crashes',
  'labels',
  'libraries',
  'perfetto',
] as const;
export type ReportTruncatedStream = (typeof REPORT_TRUNCATED_STREAMS)[number];

export const REPORT_DOWNSAMPLED_STREAMS = ['cpu', 'memory', 'frames', 'breakdown'] as const;
export type ReportDownsampledStream = (typeof REPORT_DOWNSAMPLED_STREAMS)[number];

export interface ReportDataQuality {
  truncated: boolean;
  truncatedStreams: ReportTruncatedStream[];
  downsampledStreams: ReportDownsampledStream[];
  droppedSpans: number;
  evictedSpans: number;
  totalSpansSeen: number;
  droppedFrames: number;
  hasPerfetto: boolean;
  perfettoTruncated: boolean;
  approximateClock: boolean;
  notes: string[];
}

/** Precomputed session-wide KPIs (exact frame percentiles computed before stripping `durationsMs[]`). */
export interface ReportKpis {
  durationMs: number;
  renderedFrames: number;
  jankFrames: number;
  slowFrames: number;
  jankPercent: number | null;
  slowPercent: number | null;
  meanFps: number | null;
  p50FrameMs: number | null;
  p90FrameMs: number | null;
  p99FrameMs: number | null;
  maxFrameMs: number | null;
  frameIntervalMs: number | null;
  meanCpuPercent: number | null;
  peakCpuPercent: number | null;
  meanPssMb: number | null;
  peakPssMb: number | null;
  peakJavaHeapMb: number | null;
  peakNativeHeapMb: number | null;
  stallCount: number;
  totalStallMs: number;
  worstStallMs: number | null;
  strictModeCount: number;
  inflateCount: number;
  totalInflateMs: number;
  maxInflateMs: number | null;
  httpCount: number;
  httpErrorCount: number;
  httpFailedCount: number;
  httpTotalDurationMs: number;
  httpP90DurationMs: number | null;
  httpTotalRequestBytes: number;
  httpTotalResponseBytes: number;
  visitCount: number;
  spanCount: number;
  mainThreadSelfMs: number | null;
  thirdPartyMainThreadSelfMs: number | null;
  thirdPartyMainThreadSharePercent: number | null;
  coldStartTtidMedianMs: number | null;
  coldStartTtfdMedianMs: number | null;
  crashCount: number;
  transactionFailureCount: number;
  maxSavedStateBytes: number | null;
}

/** Aggregated per-screen scorecard row used by Single-Session reports and Before vs After diffs. */
export interface ReportScreenScorecardRow {
  /** Stable join key: `${kind}:${className}:${name}` when metadata is known, else `name`. */
  key: string;
  name: string;
  className: string | null;
  kind: ScreenKind | null;
  visitCount: number;
  totalDurationMs: number;
  medianTimeToReadyMs: number | null;
  maxTimeToReadyMs: number | null;
  renderedFrames: number;
  jankFrames: number;
  slowFrames: number;
  jankPercent: number | null;
  slowPercent: number | null;
  typicalP90Ms: number | null;
  worstP90Ms: number | null;
  dominantStage: StageShare | null;
  stallCount: number;
  blockedMs: number;
  inflateCount: number;
  inflateMs: number;
  httpCount: number;
  httpErrorCount: number;
  httpFailedCount: number;
  dbQueryCount: number;
  dbTotalMs: number;
  mainThreadSelfMs: number | null;
  thirdPartyMainThreadSelfMs: number | null;
  maxViewCount: number | null;
  maxViewDepth: number | null;
}

/** Session-wide per-library attribution row joined by exact `lib` coordinate. */
export interface ReportLibraryAttributionRow {
  lib: string;
  displayName: string;
  kind: ReportLibraryKind;
  thirdParty: boolean;
  mainThreadSelfMs: number;
  sharePercent: number;
  mainThreadInclusiveMs: number;
  spanCount: number;
  asyncWallMs: number;
  httpCount: number;
  httpErrorCount: number;
  httpFailedCount: number;
  httpTotalDurationMs: number;
  httpTotalBytes: number;
  dbQueryCount: number;
  dbTotalMs: number;
  inflateCount: number;
  inflateMs: number;
  screens: string[];
}

export const REPORT_BOTTLENECK_CATEGORIES = [
  'jank',
  'main_thread_blocked',
  'time_to_ready',
  'startup',
  'inflation',
  'network',
  'db',
  'gc',
  'memory',
  'crash',
  'saved_state',
  'strict_mode',
  'third_party_sdk',
] as const;
export type ReportBottleneckCategory = (typeof REPORT_BOTTLENECK_CATEGORIES)[number];

export const REPORT_IMPACT_UNITS = ['ms', 'percent', 'bytes', 'count'] as const;
export type ReportImpactUnit = (typeof REPORT_IMPACT_UNITS)[number];

export interface ReportBottleneck {
  id: string;
  severity: FindingSeverity;
  category: ReportBottleneckCategory;
  title: string;
  detail: string;
  confidence: FindingConfidence;
  sources: SummarySource[];
  screen?: string | null;
  visitId?: number | null;
  lib?: string | null;
  impactValue?: number | null;
  impactUnit?: ReportImpactUnit | null;
}

export interface ReportAggregates {
  kpis: ReportKpis;
  byScreen: ReportScreenScorecardRow[];
  byLibrary: ReportLibraryAttributionRow[];
  bottlenecks: ReportBottleneck[];
  startup?: {
    bySource: Record<AppStartupSource, StartupSourceSummary>;
  } | null;
}

/** Bounded, privacy-filtered session streams persisted inside `ReportSnapshotV1`. Never contains raw logcat. */
export interface ReportStreams {
  cpu: CpuSample[];
  memory: MemorySample[];
  frames: ReportFrameSample[];
  breakdown: FrameBreakdownSample[];
  screens: ScreenSpan[];
  events: TimelineEvent[];
  stalls: StallSample[];
  strictMode: StrictModeSample[];
  inflates: InflateSample[];
  viewTrees: ViewTreeSample[];
  http: ReportHttpSummary[];
  savedStates: SavedStateSample[];
  transactionFailures: TransactionFailure[];
  appStartups: AppStartupRun[];
  crashes: ReportCrashSummary[];
}

/** Versioned, self-contained Profiling Report snapshot persisted to `~/.lionscope/reports/`. */
export interface ReportSnapshotV1 {
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  id: string;
  title: string;
  notes: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  sessionStartedAt: number | null;
  windowStartTs: number;
  windowEndTs: number;
  durationMs: number;
  ongoingAtCapture: boolean;
  environment: ReportEnvironment;
  privacy: ReportPrivacy;
  dataQuality: ReportDataQuality;
  aggregates: ReportAggregates;
  tables: ReportTables;
  visits: ReportVisitEntry[];
  streams: ReportStreams;
}

/** Lightweight index entry returned by `GET /api/reports` and persisted in `index.json`. */
export interface ReportListItem {
  id: string;
  title: string;
  notes: string;
  tags: string[];
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  createdAt: number;
  updatedAt: number;
  durationMs: number;
  ongoingAtCapture: boolean;
  sizeBytes: number;
  packageName: string;
  deviceModel: string | null;
  deviceSerial: string;
  apiLevel: number | null;
  isEmulator: boolean;
  deviceProtocolVersion: number | null;
  frameSource: ReportFrameSource;
  kpis: Pick<
    ReportKpis,
    | 'jankPercent'
    | 'p90FrameMs'
    | 'meanFps'
    | 'stallCount'
    | 'totalStallMs'
    | 'crashCount'
    | 'visitCount'
    | 'httpCount'
    | 'peakPssMb'
  >;
}

/** Editable report metadata fields accepted by `PATCH /api/reports/:id`. */
export interface ReportMetadataPatch {
  title?: string;
  notes?: string;
  tags?: string[];
}

export * from './reportDiff.ts';
