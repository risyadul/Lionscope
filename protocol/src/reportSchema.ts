/**
 * Server-only Zod v4 runtime validators for Profiling Reports (`ReportSnapshotV1`) and the shared
 * `VisitFlameResponse` wire contract.
 *
 * Re-exported from `@lionscope/protocol` (`./index.ts`) for server and CLI use. Never imported by
 * `./report.ts` or the browser dashboard so `zod` stays out of the browser bundle.
 */
import { z } from 'zod';
import {
  APP_STARTUP_PHASE_KINDS,
  FRAME_STAGES,
  isValidPackageName,
  isValidSerial,
  MAX_HTTP_CONTENT_TYPE_CHARS,
  MAX_HTTP_ERROR_CHARS,
  MAX_HTTP_METHOD_CHARS,
  MAX_HTTP_SUMMARY_URL_CHARS,
  MAX_ORIGIN_TEXT_LENGTH,
  MAX_OUTER_FRAMES,
  MAX_PROBE_NS_PER_CALL,
  MAX_RX_SITE_FRAMES,
  MAX_SAVED_STATE_DEPTH,
  MAX_SAVED_STATE_ENTRIES,
  MAX_STACK_FRAMES,
  MAX_STARTUP_DURATION_MS,
  MAX_STARTUP_MILESTONES,
  MAX_STARTUP_NAME_CHARS,
  MAX_STARTUP_PHASES,
  MAX_VIEW_PATH_NODES,
  MAX_VIEW_TREE_CLASSES,
  SPAN_KINDS,
  STALL_THRESHOLDS_MS,
  type AppStartupMilestone,
  type AppStartupPhase,
  type AppStartupRun,
  type CpuSample,
  type FrameBreakdownSample,
  type FrameStage,
  type HttpFailure,
  type InflateSample,
  type MemorySample,
  type SavedStateEntry,
  type SavedStateSample,
  type ScreenRef,
  type ScreenSpan,
  type SdkOptions,
  type SpanKind,
  type StackFrame,
  type StallRx,
  type StallSample,
  type StrictModeSample,
  type TimelineEvent,
  type TransactionFailure,
  type ViewPathNode,
  type ViewTreeSample,
} from './wire.ts';
import {
  FINDING_CONFIDENCES,
  parseMonoNs,
  SUMMARY_SOURCES,
  type FindingBase,
  type PerfettoSlowFramePhase,
  type PerfettoThreadState,
  type ScreenSummary,
  type ScreenSummaryFinding,
  type SummaryNote,
} from './insights/screenSummary.ts';
import type { StageShare } from './insights/screens.ts';
import type { StartupSourceSummary, StartupTypeSummary } from './insights/startup.ts';
import { permissionsSchema } from './permissions.ts';
import {
  MAX_REPORT_APP_STARTUPS,
  MAX_REPORT_BOTTLENECKS,
  MAX_REPORT_BREAKDOWN_SAMPLES,
  MAX_REPORT_BYTES,
  MAX_REPORT_CPU_SAMPLES,
  MAX_REPORT_CRASH_LINE_CHARS,
  MAX_REPORT_CRASH_STACK_LINES,
  MAX_REPORT_CRASHES,
  MAX_REPORT_DATA_QUALITY_NOTES,
  MAX_REPORT_FRAME_SAMPLES,
  MAX_REPORT_HTTP_SUMMARIES,
  MAX_REPORT_INFLATES,
  MAX_REPORT_LABEL_CHARS,
  MAX_REPORT_LABELS,
  MAX_REPORT_LIBRARIES,
  MAX_REPORT_LIBRARY_ATTRIBUTION_ROWS,
  MAX_REPORT_MEMORY_SAMPLES,
  MAX_REPORT_METHOD_STATS_ROWS,
  MAX_REPORT_NOTES_CHARS,
  MAX_REPORT_PERFETTO_BYTES,
  MAX_REPORT_PERFETTO_CPU_FRAMES,
  MAX_REPORT_PERFETTO_FRAME_PHASES,
  MAX_REPORT_PERFETTO_GC_EVENTS,
  MAX_REPORT_PERFETTO_GC_WAITS,
  MAX_REPORT_PERFETTO_JANK_FRAMES,
  MAX_REPORT_PERFETTO_SLOW_PHASES,
  MAX_REPORT_PERFETTO_THREAD_SEGMENTS,
  MAX_REPORT_PERFETTO_TRUNCATED_SECTIONS,
  MAX_REPORT_SAVED_STATES,
  MAX_REPORT_SCREEN_SCORECARD_ROWS,
  MAX_REPORT_SCREEN_SPANS,
  MAX_REPORT_STALLS,
  MAX_REPORT_STRICT_MODE,
  MAX_REPORT_TAG_CHARS,
  MAX_REPORT_TAGS,
  MAX_REPORT_TIMELINE_EVENTS,
  MAX_REPORT_TITLE_CHARS,
  MAX_REPORT_TOTAL_SPANS,
  MAX_REPORT_TRANSACTION_FAILURES,
  MAX_REPORT_VIEW_TREES,
  MAX_REPORT_VISIT_SPANS,
  MAX_REPORT_VISITS,
  NORMALIZED_THREAD_STATES,
  PERFETTO_JANK_SOURCES,
  REPORT_BOTTLENECK_CATEGORIES,
  REPORT_DOWNSAMPLED_STREAMS,
  REPORT_FRAME_SOURCES,
  REPORT_ID_PATTERN,
  REPORT_IMPACT_UNITS,
  REPORT_LIBRARY_KINDS,
  REPORT_SCHEMA_VERSION,
  REPORT_SNAPSHOT_ID_PATTERN,
  REPORT_TRUNCATED_STREAMS,
  TIMELINE_JANK_CATEGORIES,
  type CompactMethodStatsRow,
  type CompactReportSpan,
  type ReportAggregates,
  type ReportBottleneck,
  type ReportCrashSummary,
  type ReportDataQuality,
  type ReportEnvironment,
  type ReportFrameSample,
  type ReportHttpSummary,
  type ReportKpis,
  type ReportLibraryAttributionRow,
  type ReportMetadataPatch,
  type ReportPrivacy,
  type ReportScreenScorecardRow,
  type ReportSnapshotV1,
  type ReportStreams,
  type ReportTables,
  type ReportVisitEntry,
  type ReportVisitMethodStats,
  type ReportVisitPerfetto,
  type SnapshotLibraryEntry,
  type TimelineCpuFramePhase,
  type TimelineGcEvent,
  type TimelineGcWait,
  type TimelineJankFrame,
  type TimelineSlowCpuFrame,
  type TimelineThreadStateSegment,
  type VisitFlameMeta,
  type VisitFlameResponse,
  type VisitTimelinePerfetto,
} from './report.ts';

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

const MAX_JAVA_INT = 2_147_483_647;
const MAX_EPOCH_MS = 8.64e15;
const MAX_DURATION_MS = 86_400_000; // 24 h single-span / session window bound
const MAX_AGGREGATE_MS = 1e12; // aggregate duration sums across many concurrent items
const MAX_BYTES_COUNT = 1e15;
const MAX_KB_COUNT = 1e12;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

const utf8 = new TextEncoder();

export type ReportParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const epochMs = z.number().nonnegative().max(MAX_EPOCH_MS);
const positiveEpochMs = z.number().positive().max(MAX_EPOCH_MS);
const nonNegNumber = z.number().nonnegative().max(MAX_AGGREGATE_MS);
const durationMs = z.number().nonnegative().max(MAX_DURATION_MS);
const offsetMs = z.number().min(-MAX_DURATION_MS).max(MAX_DURATION_MS);
const percent = z.number().min(0).max(100);
const nonNegInt = z.number().int().min(0).max(MAX_COUNT);
const positiveInt = z.number().int().min(1).max(MAX_COUNT);
const positiveJavaInt = z.number().int().min(1).max(MAX_JAVA_INT);
const byteCount = z.number().nonnegative().max(MAX_BYTES_COUNT);
const intByteCount = z.number().int().min(0).max(MAX_BYTES_COUNT);
const kbCount = z.number().nonnegative().max(MAX_KB_COUNT);

const monoNsSchema = z
  .string()
  .max(19)
  .refine((value) => parseMonoNs(value) !== null, 'invalid nanosecond value');

const threadSchema = z.union([z.literal('main'), positiveJavaInt]);
const spanKindSchema = z.enum(SPAN_KINDS);
const screenKindSchema = z.enum(['activity', 'fragment', 'dialog', 'destination']);
const confidenceSchema = z.enum(FINDING_CONFIDENCES);
const summarySourceSchema = z.enum(SUMMARY_SOURCES);
const severitySchema = z.enum(['info', 'warning', 'critical']);
const spanAttributionSchema = z.enum(['causal', 'main_thread', 'during_visit']);

const safeSingleLineText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !CONTROL_OR_FORMAT.test(value), 'control or format character');

const boundedText = (max: number) => z.string().max(max);

export const reportIdSchema = z.string().regex(REPORT_ID_PATTERN, 'invalid report id');
export const reportSnapshotIdSchema = z.string().regex(REPORT_SNAPSHOT_ID_PATTERN, 'invalid report id');

const reportTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_REPORT_TAG_CHARS)
  .refine((value) => !CONTROL_OR_FORMAT.test(value), 'control or format character');

export const reportMetadataPatchSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_REPORT_TITLE_CHARS)
      .refine((value) => !CONTROL_OR_FORMAT.test(value), 'control or format character')
      .optional(),
    notes: z.string().max(MAX_REPORT_NOTES_CHARS).optional(),
    tags: z.array(reportTagSchema).max(MAX_REPORT_TAGS).optional(),
  })
  .strict()
  .refine(
    (patch) => patch.title !== undefined || patch.notes !== undefined || patch.tags !== undefined,
    'Provide at least one field to update',
  ) satisfies z.ZodType<ReportMetadataPatch>;

// ---------------------------------------------------------------------------
// Shared stream / wire sub-schemas
// ---------------------------------------------------------------------------

const screenRefSchema = z
  .object({
    name: boundedText(256).min(1),
    className: boundedText(256).min(1),
    kind: screenKindSchema,
  })
  .strict() satisfies z.ZodType<ScreenRef>;

const stageShareSchema = z
  .object({
    stage: z.enum(FRAME_STAGES),
    ms: nonNegNumber,
  })
  .strict() satisfies z.ZodType<StageShare>;

const meanStageMsSchema = z
  .object({
    input: nonNegNumber,
    animation: nonNegNumber,
    layout: nonNegNumber,
    draw: nonNegNumber,
    sync: nonNegNumber,
    command: nonNegNumber,
    swap: nonNegNumber,
    delay: nonNegNumber,
    gpu: nonNegNumber,
  })
  .strict() satisfies z.ZodType<Record<FrameStage, number>>;

const spanKindCountsSchema = z
  .object({
    api: nonNegInt.optional(),
    db: nonNegInt.optional(),
    inflate: nonNegInt.optional(),
    lifecycle: nonNegInt.optional(),
    message: nonNegInt.optional(),
    task: nonNegInt.optional(),
    image: nonNegInt.optional(),
    compose: nonNegInt.optional(),
    method: nonNegInt.optional(),
    custom: nonNegInt.optional(),
  })
  .strict() satisfies z.ZodType<Partial<Record<SpanKind, number>>>;

const stackFrameSchema = z
  .object({
    className: boundedText(256).min(1),
    method: boundedText(256).min(1),
    file: boundedText(128).nullable(),
    line: z.number().int().min(-2).max(MAX_JAVA_INT).nullable(),
    inApp: z.boolean(),
  })
  .strict() satisfies z.ZodType<StackFrame>;

const stallRxSchema = z
  .object({
    task: boundedText(MAX_ORIGIN_TEXT_LENGTH).min(1),
    consumer: boundedText(MAX_ORIGIN_TEXT_LENGTH).nullable(),
    subscribedAt: z.array(stackFrameSchema).max(MAX_RX_SITE_FRAMES),
  })
  .strict() satisfies z.ZodType<StallRx>;

const viewPathNodeSchema = z
  .object({
    className: boundedText(256).min(1),
    id: boundedText(256).nullable(),
  })
  .strict() satisfies z.ZodType<ViewPathNode>;

const savedStateEntrySchema = z
  .object({
    path: z.array(boundedText(256).min(1)).min(1).max(MAX_SAVED_STATE_DEPTH),
    bytes: z.number().int().min(0).max(MAX_JAVA_INT),
    kind: z.enum(['bundle', 'fragment', 'value']),
    fragment: boundedText(256).nullable(),
    valueClass: boundedText(256).nullable(),
  })
  .strict() satisfies z.ZodType<SavedStateEntry>;

const httpFailureSchema = z
  .object({
    kind: z.enum(['timeout', 'connection', 'canceled', 'io', 'lost']),
    message: boundedText(MAX_HTTP_ERROR_CHARS).nullable(),
  })
  .strict() satisfies z.ZodType<HttpFailure>;

const appStartupPhaseSchema = z
  .object({
    kind: z.enum(APP_STARTUP_PHASE_KINDS),
    startMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS),
    durationMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS),
  })
  .strict() satisfies z.ZodType<AppStartupPhase>;

const appStartupMilestoneSchema = z
  .object({
    name: boundedText(MAX_STARTUP_NAME_CHARS).min(1),
    offsetMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS),
  })
  .strict() satisfies z.ZodType<AppStartupMilestone>;

const sdkOptionsSchema = z
  .object({
    stallThresholdMs: z.literal(STALL_THRESHOLDS_MS),
    strictMode: z.boolean(),
    inflateTracking: z.boolean(),
    rxTracking: z.boolean(),
    savedStateTracking: z.boolean(),
  })
  .strict() satisfies z.ZodType<SdkOptions>;

// ---------------------------------------------------------------------------
// Perfetto timeline overlay schemas
// ---------------------------------------------------------------------------

const perfettoThreadStateSchema = z
  .object({
    runningMs: nonNegNumber,
    runnableMs: nonNegNumber,
    sleepingMs: nonNegNumber,
    ioWaitMs: nonNegNumber,
  })
  .strict() satisfies z.ZodType<PerfettoThreadState>;

const perfettoSlowFramePhaseSchema = z
  .object({
    phase: boundedText(256).min(1),
    count: nonNegInt,
    totalMs: nonNegNumber,
    maxMs: nonNegNumber,
  })
  .strict() satisfies z.ZodType<PerfettoSlowFramePhase>;

const timelineJankFrameSchema = z
  .object({
    token: boundedText(64).min(1),
    monoNs: monoNsSchema,
    startOffsetMs: offsetMs,
    durationMs,
    jankType: boundedText(256),
    presentType: boundedText(128),
    appJank: z.boolean(),
    sfJank: z.boolean(),
    category: z.enum(TIMELINE_JANK_CATEGORIES),
  })
  .strict() satisfies z.ZodType<TimelineJankFrame>;

const timelineCpuFramePhaseSchema = z
  .object({
    name: boundedText(256).min(1),
    normalizedPhase: boundedText(128).min(1),
    thread: z.enum(['ui', 'render']),
    startOffsetMs: offsetMs,
    durationMs,
  })
  .strict() satisfies z.ZodType<TimelineCpuFramePhase>;

const timelineSlowCpuFrameSchema = z
  .object({
    frameId: nonNegInt,
    monoNs: monoNsSchema,
    startOffsetMs: offsetMs,
    durationMs,
    phases: z.array(timelineCpuFramePhaseSchema).max(MAX_REPORT_PERFETTO_FRAME_PHASES),
  })
  .strict() satisfies z.ZodType<TimelineSlowCpuFrame>;

const timelineThreadStateSegmentSchema = z
  .object({
    startOffsetMs: offsetMs,
    durationMs,
    state: z.enum(NORMALIZED_THREAD_STATES),
    rawState: boundedText(64),
    blockedFunction: boundedText(256).optional(),
  })
  .strict() satisfies z.ZodType<TimelineThreadStateSegment>;

const timelineGcEventSchema = z
  .object({
    monoNs: monoNsSchema,
    startOffsetMs: offsetMs,
    durationMs,
    pauseMs: durationMs.nullable(),
    kind: boundedText(128),
    freedBytes: intByteCount.nullable(),
  })
  .strict() satisfies z.ZodType<TimelineGcEvent>;

const timelineGcWaitSchema = z
  .object({
    monoNs: monoNsSchema,
    startOffsetMs: offsetMs,
    durationMs,
    name: boundedText(256),
  })
  .strict() satisfies z.ZodType<TimelineGcWait>;

const perfettoCoreFields = {
  captureId: boundedText(128).min(1),
  apiLevel: z.number().int().min(1).max(1000),
  jankSource: z.enum(PERFETTO_JANK_SOURCES),
  vsyncPeriodMs: z.number().positive().max(1000).nullable(),
  approximate: z.boolean(),
  truncated: z.boolean(),
  truncatedSections: z.array(boundedText(64)).max(MAX_REPORT_PERFETTO_TRUNCATED_SECTIONS),
  window: z
    .object({
      startOffsetMs: offsetMs,
      endOffsetMs: offsetMs,
    })
    .strict(),
  frameTimeline: z
    .object({
      totalFrames: nonNegInt,
      appJankFrames: nonNegInt,
      surfaceFlingerJankFrames: nonNegInt,
      otherJankFrames: nonNegInt,
      truncated: z.boolean(),
      jankFrames: z.array(timelineJankFrameSchema).max(MAX_REPORT_PERFETTO_JANK_FRAMES),
    })
    .strict()
    .nullable(),
  cpuFrames: z
    .object({
      totalFrames: nonNegInt,
      slowCpuFrames: nonNegInt,
      vsyncPeriodMs: z.number().positive().max(1000),
      vsyncPeriodEstimated: z.boolean(),
      truncated: z.boolean(),
      phases: z.array(perfettoSlowFramePhaseSchema).max(MAX_REPORT_PERFETTO_SLOW_PHASES),
      slowFrames: z.array(timelineSlowCpuFrameSchema).max(MAX_REPORT_PERFETTO_CPU_FRAMES),
    })
    .strict()
    .nullable(),
  threadState: z
    .object({
      summary: perfettoThreadStateSchema,
      truncated: z.boolean(),
      segments: z.array(timelineThreadStateSegmentSchema).max(MAX_REPORT_PERFETTO_THREAD_SEGMENTS),
    })
    .strict()
    .nullable(),
  gcEvents: z.array(timelineGcEventSchema).max(MAX_REPORT_PERFETTO_GC_EVENTS),
  gcEventsTruncated: z.boolean(),
  gcWaits: z.array(timelineGcWaitSchema).max(MAX_REPORT_PERFETTO_GC_WAITS),
  gcWaitsTruncated: z.boolean(),
};

/**
 * Perfetto timeline overlay schema for persisted snapshots (`ReportSnapshotV1`).
 * Strictly omits `exportUrl` so offline reports never store dead live-server download URLs.
 */
export const reportVisitPerfettoSchema = z
  .object({
    ...perfettoCoreFields,
    exportNotice: boundedText(1024).optional(),
  })
  .strict() satisfies z.ZodType<ReportVisitPerfetto>;

/** Live Perfetto timeline overlay schema (requires `exportUrl` and `exportNotice`). */
export const visitTimelinePerfettoSchema = z
  .object({
    ...perfettoCoreFields,
    exportUrl: safeSingleLineText(256),
    exportNotice: boundedText(1024),
  })
  .strict() satisfies z.ZodType<VisitTimelinePerfetto>;

/** Shared Perfetto overlay schema for `VisitFlameResponse` (optional `exportUrl` for live vs offline). */
const visitFlamePerfettoSchema = z
  .object({
    ...perfettoCoreFields,
    exportUrl: safeSingleLineText(256).optional(),
    exportNotice: boundedText(1024).optional(),
  })
  .strict() satisfies z.ZodType<ReportVisitPerfetto>;

// ---------------------------------------------------------------------------
// Interned tables, compact spans, method stats, and ScreenSummary
// ---------------------------------------------------------------------------

export const snapshotLibraryEntrySchema = z
  .object({
    lib: boundedText(256).min(1),
    displayName: boundedText(256).min(1),
    kind: z.enum(REPORT_LIBRARY_KINDS),
    thirdParty: z.boolean(),
    group: boundedText(200).nullable().optional(),
    artifact: boundedText(200).nullable().optional(),
    version: boundedText(128).nullable().optional(),
  })
  .strict() satisfies z.ZodType<SnapshotLibraryEntry>;

export const reportTablesSchema = z
  .object({
    labels: z.array(boundedText(MAX_REPORT_LABEL_CHARS)).max(MAX_REPORT_LABELS),
    libraries: z.array(snapshotLibraryEntrySchema).max(MAX_REPORT_LIBRARIES),
  })
  .strict() satisfies z.ZodType<ReportTables>;

export const compactReportSpanSchema = z
  .object({
    seqId: positiveInt,
    id: positiveJavaInt,
    parent: positiveJavaInt.nullable(),
    kind: spanKindSchema,
    nameIdx: z
      .number()
      .int()
      .min(0)
      .max(MAX_REPORT_LABELS - 1),
    labelHidden: z.literal(true).optional(),
    libIdx: z
      .number()
      .int()
      .min(0)
      .max(MAX_REPORT_LIBRARIES - 1),
    thread: threadSchema,
    startNs: monoNsSchema,
    durNs: monoNsSchema,
    selfNs: monoNsSchema,
    startOffsetMs: offsetMs.nullable(),
    ts: epochMs,
    durationMs,
    selfMs: durationMs,
    attribution: spanAttributionSchema,
    ownWork: z.boolean(),
    confidence: confidenceSchema,
    carriedOver: z.boolean(),
    approximate: z.boolean(),
    sectioned: z.literal(true).optional(),
    startup: z.literal(true).optional(),
    async: z.literal(true).optional(),
    refHttp: positiveInt.optional(),
  })
  .strict() satisfies z.ZodType<CompactReportSpan>;

export const compactMethodStatsRowSchema = z
  .object({
    libIdx: z
      .number()
      .int()
      .min(0)
      .max(MAX_REPORT_LIBRARIES - 1),
    methodIdx: z
      .number()
      .int()
      .min(0)
      .max(MAX_REPORT_LABELS - 1)
      .optional(),
    count: positiveInt,
    totalNs: monoNsSchema,
    maxNs: monoNsSchema,
    totalMs: nonNegNumber,
    maxMs: nonNegNumber,
  })
  .strict() satisfies z.ZodType<CompactMethodStatsRow>;

export const reportVisitMethodStatsSchema = z
  .object({
    truncated: z.boolean(),
    calls: nonNegInt.optional(),
    probeNsPerCall: z.number().nonnegative().max(MAX_PROBE_NS_PER_CALL).optional(),
    untracked: nonNegInt.optional(),
    rows: z.array(compactMethodStatsRowSchema).max(MAX_REPORT_METHOD_STATS_ROWS),
  })
  .strict() satisfies z.ZodType<ReportVisitMethodStats>;

const findingBaseShape = {
  confidence: confidenceSchema,
  sources: z.array(summarySourceSchema).max(SUMMARY_SOURCES.length),
  headline: boundedText(512),
  notes: z.array(boundedText(512)).max(32),
};

const _findingBaseCheck: z.ZodType<FindingBase> = z.object(findingBaseShape).strict();
void _findingBaseCheck;

const summaryNoteCodeSchema = z.enum([
  'emulator_surfaceflinger_jank',
  'emulator_jank_caveat',
  'emulator_software_renderer',
  'instrumentation_overhead',
  'method_stats_truncated',
  'method_labels_unresolved',
  'spans_dropped',
  'spans_carried_over',
  'legacy_sdk',
  'api_29_30_perfetto_jank',
  'no_sdk_cpu_frames',
  'perfetto_trace_truncated',
]);

const summaryNoteSchema = z
  .object({
    code: summaryNoteCodeSchema,
    message: boundedText(512),
  })
  .strict() satisfies z.ZodType<SummaryNote>;

const findingCategorySchema = z.enum([
  'time_to_ready',
  'main_thread_blocked',
  'top_libraries',
  'async_work',
  'network',
  'db',
  'inflation',
  'jank',
  'gc',
  'background_work',
]);

const screenSummaryFindingSchema = z
  .object({
    category: findingCategorySchema,
    severity: severitySchema,
    headline: boundedText(512),
    confidence: confidenceSchema,
    sources: z.array(summarySourceSchema).max(SUMMARY_SOURCES.length),
    notes: z.array(boundedText(512)).max(32),
  })
  .strict() satisfies z.ZodType<ScreenSummaryFinding>;

export const screenSummarySchema = z
  .object({
    visit: z
      .object({
        id: nonNegInt.nullable(),
        screen: screenRefSchema.nullable(),
        screenName: boundedText(256),
        enterTs: epochMs,
        exitTs: epochMs.nullable(),
        enterMonoNs: monoNsSchema.nullable(),
        exitMonoNs: monoNsSchema.nullable(),
        durationMs,
        ongoing: z.boolean(),
        legacySdk: z.boolean(),
      })
      .strict(),
    headline: boundedText(512),
    timeToReady: z
      .object({
        ...findingBaseShape,
        ms: durationMs.nullable(),
        method: z.enum([
          'lionscope_report_fully_drawn',
          'activity_report_fully_drawn',
          'heuristic',
          'unavailable',
        ]),
      })
      .strict(),
    mainThreadBlocked: z
      .object({
        ...findingBaseShape,
        blockedMs: nonNegNumber,
        stallCount: nonNegInt,
        worstStallMs: durationMs.nullable(),
        debuggerStallCount: nonNegInt,
        topCulprit: boundedText(512).nullable(),
        mainThreadSpanMs: nonNegNumber,
        longestMainThreadSpan: z
          .object({
            name: boundedText(MAX_REPORT_LABEL_CHARS),
            kind: spanKindSchema,
            lib: boundedText(256),
            thirdParty: z.boolean(),
            ms: durationMs,
          })
          .strict()
          .nullable(),
        threadState: perfettoThreadStateSchema.nullable(),
      })
      .strict(),
    topLibraries: z
      .object({
        ...findingBaseShape,
        available: z.boolean(),
        totalMainThreadSelfMs: nonNegNumber,
        libraries: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                selfMs: nonNegNumber,
                sharePercent: percent,
                inclusiveMs: nonNegNumber,
                spanCount: nonNegInt,
                topSpan: z
                  .object({
                    name: boundedText(MAX_REPORT_LABEL_CHARS),
                    kind: spanKindSchema,
                    selfMs: durationMs,
                    inclusiveMs: durationMs,
                  })
                  .strict()
                  .nullable(),
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    asyncWork: z
      .object({
        ...findingBaseShape,
        spanCount: nonNegInt,
        imageCount: nonNegInt,
        wallMs: nonNegNumber,
        totalDurationMs: nonNegNumber,
        maxDurationMs: durationMs.nullable(),
        duringVisitCount: nonNegInt,
        slowestSpan: z
          .object({
            name: boundedText(MAX_REPORT_LABEL_CHARS),
            kind: spanKindSchema,
            lib: boundedText(256),
            thirdParty: z.boolean(),
            ms: durationMs,
          })
          .strict()
          .nullable(),
        byLibrary: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                spanCount: nonNegInt,
                imageCount: nonNegInt,
                wallMs: nonNegNumber,
                totalDurationMs: nonNegNumber,
                maxDurationMs: durationMs,
                topSpan: z
                  .object({
                    name: boundedText(MAX_REPORT_LABEL_CHARS),
                    kind: spanKindSchema,
                    ms: durationMs,
                  })
                  .strict()
                  .nullable(),
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    network: z
      .object({
        ...findingBaseShape,
        requestCount: nonNegInt,
        completedCount: nonNegInt,
        failedCount: nonNegInt,
        pendingCount: nonNegInt,
        errorStatusCount: nonNegInt,
        mockedCount: nonNegInt,
        startupCount: nonNegInt,
        carriedOverCount: nonNegInt,
        totalDurationMs: nonNegNumber,
        maxDurationMs: durationMs.nullable(),
        totalRequestBytes: byteCount,
        totalResponseBytes: byteCount,
        thirdPartyRequestCount: nonNegInt,
        thirdPartyDurationMs: nonNegNumber,
        byLibrary: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                requestCount: nonNegInt,
                failedCount: nonNegInt,
                errorStatusCount: nonNegInt,
                totalDurationMs: nonNegNumber,
                maxDurationMs: durationMs.nullable(),
                totalRequestBytes: byteCount,
                totalResponseBytes: byteCount,
                hosts: z.array(boundedText(256)).max(100),
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    db: z
      .object({
        ...findingBaseShape,
        available: z.boolean(),
        queryCount: nonNegInt,
        mainThreadCount: nonNegInt,
        mainThreadMs: nonNegNumber,
        backgroundCount: nonNegInt,
        backgroundMs: nonNegNumber,
        duringVisitBackgroundCount: nonNegInt,
        totalMs: nonNegNumber,
        maxMs: durationMs.nullable(),
        slowestQuery: z
          .object({
            name: boundedText(MAX_REPORT_LABEL_CHARS),
            ms: durationMs,
            thread: threadSchema,
            lib: boundedText(256),
            thirdParty: z.boolean(),
          })
          .strict()
          .nullable(),
        byLibrary: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                queryCount: nonNegInt,
                mainThreadCount: nonNegInt,
                totalMs: nonNegNumber,
                maxMs: durationMs,
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    inflation: z
      .object({
        ...findingBaseShape,
        count: nonNegInt,
        totalMs: nonNegNumber,
        maxMs: durationMs.nullable(),
        slowestLayout: boundedText(256).nullable(),
        byLibrary: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                count: nonNegInt,
                totalMs: nonNegNumber,
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    jank: z
      .object({
        ...findingBaseShape,
        totalFrames: nonNegInt,
        jankFrames: nonNegInt.nullable(),
        slowFrames: nonNegInt.nullable(),
        jankPercent: percent.nullable(),
        appJankFrames: nonNegInt.nullable(),
        surfaceFlingerJankFrames: nonNegInt.nullable(),
        otherJankFrames: nonNegInt.nullable(),
        appJankPercent: percent.nullable(),
        surfaceFlingerDominates: z.boolean(),
        slowCpuFrames: nonNegInt.nullable(),
        vsyncPeriodMs: z.number().positive().max(1000).nullable(),
        dominantStage: stageShareSchema.nullable(),
        slowFramePhases: z.array(perfettoSlowFramePhaseSchema).max(MAX_REPORT_PERFETTO_SLOW_PHASES),
      })
      .strict(),
    gc: z
      .object({
        ...findingBaseShape,
        available: z.boolean(),
        count: nonNegInt,
        totalMs: nonNegNumber,
        maxMs: durationMs.nullable(),
        pauseMs: nonNegNumber.nullable(),
        freedBytes: byteCount.nullable(),
      })
      .strict(),
    backgroundWork: z
      .object({
        ...findingBaseShape,
        spanCount: nonNegInt,
        totalSpanMs: nonNegNumber,
        byLibrary: z
          .array(
            z
              .object({
                lib: boundedText(256),
                thirdParty: z.boolean(),
                spanCount: nonNegInt,
                totalSpanMs: nonNegNumber,
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    carriedOverSpans: z
      .object({
        count: nonNegInt,
        totalMs: nonNegNumber,
        spans: z
          .array(
            z
              .object({
                id: positiveJavaInt,
                kind: spanKindSchema,
                name: boundedText(MAX_REPORT_LABEL_CHARS),
                lib: boundedText(256),
                thirdParty: z.boolean(),
                thread: threadSchema,
                ms: durationMs,
              })
              .strict(),
          )
          .max(50),
      })
      .strict(),
    overhead: z
      .object({
        calls: nonNegInt,
        probeNsPerCall: z.number().nonnegative().max(MAX_PROBE_NS_PER_CALL),
        lowerBoundMs: nonNegNumber,
      })
      .strict()
      .nullable(),
    findings: z.array(screenSummaryFindingSchema).max(32),
    notes: z.array(summaryNoteSchema).max(32),
  })
  .strict() satisfies z.ZodType<ScreenSummary>;

export const reportVisitEntrySchema = z
  .object({
    id: positiveInt,
    sdkVisitId: positiveInt.nullable(),
    screen: screenRefSchema,
    enterTs: epochMs,
    exitTs: epochMs.nullable(),
    enterMonoNs: monoNsSchema.nullable(),
    exitMonoNs: monoNsSchema.nullable(),
    durationMs,
    ongoing: z.boolean(),
    approximate: z.boolean(),
    legacySdk: z.boolean(),
    summary: screenSummarySchema,
    totalSpans: nonNegInt,
    spansTruncated: z.boolean(),
    threads: z.array(threadSchema).max(512),
    kinds: spanKindCountsSchema,
    spans: z.array(compactReportSpanSchema).max(MAX_REPORT_VISIT_SPANS),
    methodStats: reportVisitMethodStatsSchema.nullable().optional(),
    perfetto: reportVisitPerfettoSchema.optional(),
  })
  .strict() satisfies z.ZodType<ReportVisitEntry>;

// ---------------------------------------------------------------------------
// Stream item schemas (privacy-filtered: no raw logs, no FrameSample.durationsMs, no HTTP headers/bodies)
// ---------------------------------------------------------------------------

const cpuSampleSchema = z
  .object({
    ts: epochMs,
    percent: z.number().min(0).max(100),
    percentSingleCore: z.number().min(0).max(100_000),
    threads: nonNegInt,
  })
  .strict() satisfies z.ZodType<CpuSample>;

const memorySampleSchema = z
  .object({
    ts: epochMs,
    totalPssKb: kbCount,
    javaHeapKb: kbCount,
    nativeHeapKb: kbCount,
    codeKb: kbCount,
    stackKb: kbCount,
    graphicsKb: kbCount,
    privateOtherKb: kbCount,
    systemKb: kbCount,
  })
  .strict() satisfies z.ZodType<MemorySample>;

export const reportFrameSampleSchema = z
  .object({
    ts: epochMs,
    frameCount: nonNegInt,
    jankCount: nonNegInt,
    slowCount: nonNegInt,
    fps: z.number().nonnegative().max(1_000),
    p50Ms: durationMs,
    p90Ms: durationMs,
    p99Ms: durationMs,
    maxMs: durationMs,
    frameIntervalMs: z.number().positive().max(1_000),
    frameIntervalSource: z.enum(['reported', 'inferred', 'default']),
    source: z.enum(['gfxinfo', 'sdk']).optional(),
  })
  .strict() satisfies z.ZodType<ReportFrameSample>;

const frameBreakdownSampleSchema = z
  .object({
    ts: epochMs,
    screen: boundedText(256).nullable(),
    frameCount: nonNegInt,
    jankCount: nonNegInt,
    slowCount: nonNegInt,
    meanStageMs: meanStageMsSchema,
    p90TotalMs: durationMs,
    maxTotalMs: durationMs,
    frameIntervalMs: z.number().positive().max(1_000),
  })
  .strict() satisfies z.ZodType<FrameBreakdownSample>;

const screenSpanSchema = z
  .object({
    start: epochMs,
    end: epochMs.nullable(),
    screen: screenRefSchema.nullable(),
  })
  .strict() satisfies z.ZodType<ScreenSpan>;

const timelineEventSchema = z
  .object({
    ts: epochMs,
    kind: z.enum([
      'process_start',
      'process_restart',
      'process_died',
      'transaction_too_large',
      'saved_state',
      'startup_ttid',
      'startup_ttfd',
    ]),
    pid: positiveInt.nullable(),
    source: z.enum(['adb', 'sdk']).optional(),
    detail: boundedText(256).optional(),
    startupRunId: positiveInt.optional(),
  })
  .strict() satisfies z.ZodType<TimelineEvent>;

const stallSampleSchema = z
  .object({
    ts: epochMs,
    durationMs,
    frames: z.array(stackFrameSchema).max(MAX_STACK_FRAMES),
    samples: positiveInt,
    truncated: z.boolean(),
    screen: boundedText(256).nullable(),
    debugger: z.boolean(),
    outerFrames: z.array(stackFrameSchema).max(MAX_OUTER_FRAMES).optional(),
    rx: stallRxSchema.optional(),
    coroutine: boundedText(MAX_ORIGIN_TEXT_LENGTH).optional(),
  })
  .strict() satisfies z.ZodType<StallSample>;

const strictModeSampleSchema = z
  .object({
    ts: epochMs,
    policy: z.enum(['thread', 'vm']),
    violation: boundedText(128).min(1),
    message: boundedText(256).nullable(),
    frames: z.array(stackFrameSchema).max(MAX_STACK_FRAMES),
    count: positiveInt,
    screen: boundedText(256).nullable(),
  })
  .strict() satisfies z.ZodType<StrictModeSample>;

const inflateSampleSchema = z
  .object({
    ts: epochMs,
    layout: boundedText(256).nullable(),
    label: boundedText(256).nullable(),
    library: z.boolean(),
    nested: z.boolean(),
    screen: boundedText(256).nullable(),
    count: positiveInt,
    totalMs: nonNegNumber,
    maxMs: durationMs,
    views: nonNegInt,
  })
  .strict() satisfies z.ZodType<InflateSample>;

const viewTreeSampleSchema = z
  .object({
    ts: epochMs,
    screen: boundedText(256).nullable(),
    window: boundedText(256).min(1),
    views: nonNegInt,
    viewGroups: nonNegInt,
    maxDepth: nonNegInt,
    deepestPath: z.array(viewPathNodeSchema).max(MAX_VIEW_PATH_NODES),
    topClasses: z
      .array(z.object({ className: boundedText(256).min(1), count: positiveInt }).strict())
      .max(MAX_VIEW_TREE_CLASSES),
  })
  .strict() satisfies z.ZodType<ViewTreeSample>;

export const reportHttpSummarySchema = z
  .object({
    id: positiveInt,
    ts: epochMs,
    endTs: epochMs.nullable(),
    method: boundedText(MAX_HTTP_METHOD_CHARS).min(1),
    url: boundedText(MAX_HTTP_SUMMARY_URL_CHARS).min(1),
    state: z.enum(['pending', 'complete', 'failed']),
    status: z.number().int().min(100).max(999).nullable(),
    headersMs: durationMs.nullable(),
    durationMs: durationMs.nullable(),
    requestSize: intByteCount.nullable(),
    responseSize: intByteCount.nullable(),
    responseType: boundedText(MAX_HTTP_CONTENT_TYPE_CHARS).nullable(),
    mockId: boundedText(32).nullable(),
    error: httpFailureSchema.nullable(),
    screen: boundedText(256).nullable(),
    lib: boundedText(256).optional(),
    startup: z.literal(true).optional(),
  })
  .strict() satisfies z.ZodType<ReportHttpSummary>;

const savedStateSampleSchema = z
  .object({
    ts: epochMs,
    activity: boundedText(256).min(1),
    pid: positiveInt,
    instanceId: positiveJavaInt.nullable(),
    screen: boundedText(256).nullable(),
    hook: z.enum(['post_save', 'posted']),
    totalBytes: z.number().int().min(0).max(MAX_JAVA_INT),
    measureMs: durationMs,
    breakdownMs: durationMs.nullable(),
    entries: z.array(savedStateEntrySchema).max(MAX_SAVED_STATE_ENTRIES),
    truncated: z.boolean(),
  })
  .strict() satisfies z.ZodType<SavedStateSample>;

const transactionFailureSchema = z
  .object({
    id: positiveInt,
    ts: epochMs,
    pid: positiveInt,
    parcelBytes: intByteCount.nullable(),
    binderLine: z.boolean(),
    crashed: z.boolean(),
    transaction: boundedText(256).nullable(),
    screen: boundedText(256).nullable(),
    savedState: z
      .object({
        ts: epochMs,
        activity: boundedText(256).min(1),
        totalBytes: z.number().int().min(0).max(MAX_JAVA_INT),
        instanceId: positiveJavaInt.nullable(),
      })
      .strict()
      .nullable(),
    report: savedStateSampleSchema.nullable(),
  })
  .strict() satisfies z.ZodType<TransactionFailure>;

const appStartupRunSchema = z
  .object({
    id: positiveInt,
    ts: epochMs,
    displayedTs: epochMs.nullable(),
    fullyDrawnTs: epochMs.nullable(),
    pid: positiveInt.nullable(),
    processStartTicks: nonNegInt.nullable().optional(),
    type: z.enum(['cold', 'warm', 'hot', 'unknown']),
    classificationSource: z.enum([
      'am_start',
      'application_start_info',
      'process_start',
      'sdk_lifecycle',
      'unknown',
    ]),
    activity: boundedText(256).nullable(),
    ttidMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    ttfdMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    amStart: z
      .object({
        launchState: z.enum(['cold', 'warm', 'hot', 'unknown']).nullable(),
        thisTimeMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
        totalTimeMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
        waitTimeMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
      })
      .strict()
      .nullable(),
    amWindow: z
      .object({
        before: epochMs,
        after: epochMs,
      })
      .strict()
      .nullable()
      .optional(),
    displayedMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    displayedTotalMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    fullyDrawnLogMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    source: z.enum(['adb', 'sdk']),
    phases: z.array(appStartupPhaseSchema).max(MAX_STARTUP_PHASES),
    milestones: z.array(appStartupMilestoneSchema).max(MAX_STARTUP_MILESTONES),
  })
  .strict() satisfies z.ZodType<AppStartupRun>;

export const reportCrashSummarySchema = z
  .object({
    ts: epochMs,
    pid: positiveInt,
    tid: nonNegInt,
    kind: z.enum(['java', 'native']),
    thread: boundedText(128).nullable(),
    process: boundedText(256).min(1),
    exception: boundedText(256).nullable(),
    message: boundedText(MAX_REPORT_CRASH_LINE_CHARS).nullable(),
    stack: z.array(boundedText(MAX_REPORT_CRASH_LINE_CHARS)).max(MAX_REPORT_CRASH_STACK_LINES),
    droppedLines: nonNegInt,
  })
  .strict() satisfies z.ZodType<ReportCrashSummary>;

export const reportStreamsSchema = z
  .object({
    cpu: z.array(cpuSampleSchema).max(MAX_REPORT_CPU_SAMPLES),
    memory: z.array(memorySampleSchema).max(MAX_REPORT_MEMORY_SAMPLES),
    frames: z.array(reportFrameSampleSchema).max(MAX_REPORT_FRAME_SAMPLES),
    breakdown: z.array(frameBreakdownSampleSchema).max(MAX_REPORT_BREAKDOWN_SAMPLES),
    screens: z.array(screenSpanSchema).max(MAX_REPORT_SCREEN_SPANS),
    events: z.array(timelineEventSchema).max(MAX_REPORT_TIMELINE_EVENTS),
    stalls: z.array(stallSampleSchema).max(MAX_REPORT_STALLS),
    strictMode: z.array(strictModeSampleSchema).max(MAX_REPORT_STRICT_MODE),
    inflates: z.array(inflateSampleSchema).max(MAX_REPORT_INFLATES),
    viewTrees: z.array(viewTreeSampleSchema).max(MAX_REPORT_VIEW_TREES),
    http: z.array(reportHttpSummarySchema).max(MAX_REPORT_HTTP_SUMMARIES),
    savedStates: z.array(savedStateSampleSchema).max(MAX_REPORT_SAVED_STATES),
    transactionFailures: z.array(transactionFailureSchema).max(MAX_REPORT_TRANSACTION_FAILURES),
    appStartups: z.array(appStartupRunSchema).max(MAX_REPORT_APP_STARTUPS),
    crashes: z.array(reportCrashSummarySchema).max(MAX_REPORT_CRASHES),
  })
  .strict() satisfies z.ZodType<ReportStreams>;

// ---------------------------------------------------------------------------
// VisitFlameResponse schema (shared by live `/flame` and offline snapshot adapters)
// ---------------------------------------------------------------------------

const visitFlameMetaSchema = z
  .object({
    id: positiveInt,
    sdkVisitId: positiveInt.nullable(),
    screen: screenRefSchema,
    enterTs: epochMs,
    exitTs: epochMs.nullable(),
    enteredAt: safeSingleLineText(64),
    exitedAt: safeSingleLineText(64).nullable(),
    enterMonoNs: monoNsSchema.nullable(),
    exitMonoNs: monoNsSchema.nullable(),
    durationMs,
    ongoing: z.boolean(),
    approximate: z.boolean(),
    legacySdk: z.boolean(),
  })
  .strict() satisfies z.ZodType<VisitFlameMeta>;

/** Validates interned indices and unique `id` / `seqId` in a single O(S) pass. */
function checkSpansAndMethodStats(
  spans: readonly CompactReportSpan[],
  methodStats: ReportVisitMethodStats | null | undefined,
  labelsLen: number,
  libsLen: number,
  ctx: z.RefinementCtx,
  spansBasePath: (string | number)[],
  methodStatsBasePath: (string | number)[],
): void {
  const seenSpanIds = new Set<number>();
  const seenSeqIds = new Set<number>();

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    if (span.nameIdx >= labelsLen) {
      ctx.addIssue({
        code: 'custom',
        path: [...spansBasePath, i, 'nameIdx'],
        message: `nameIdx ${span.nameIdx} out of bounds for tables.labels (length ${labelsLen})`,
      });
    }
    if (span.libIdx >= libsLen) {
      ctx.addIssue({
        code: 'custom',
        path: [...spansBasePath, i, 'libIdx'],
        message: `libIdx ${span.libIdx} out of bounds for tables.libraries (length ${libsLen})`,
      });
    }
    if (seenSpanIds.has(span.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [...spansBasePath, i, 'id'],
        message: `duplicate span id ${span.id}`,
      });
    } else {
      seenSpanIds.add(span.id);
    }
    if (seenSeqIds.has(span.seqId)) {
      ctx.addIssue({
        code: 'custom',
        path: [...spansBasePath, i, 'seqId'],
        message: `duplicate span seqId ${span.seqId}`,
      });
    } else {
      seenSeqIds.add(span.seqId);
    }
  }

  if (methodStats) {
    for (let i = 0; i < methodStats.rows.length; i++) {
      const row = methodStats.rows[i]!;
      if (row.libIdx >= libsLen) {
        ctx.addIssue({
          code: 'custom',
          path: [...methodStatsBasePath, 'rows', i, 'libIdx'],
          message: `libIdx ${row.libIdx} out of bounds for tables.libraries (length ${libsLen})`,
        });
      }
      if (row.methodIdx !== undefined && row.methodIdx >= labelsLen) {
        ctx.addIssue({
          code: 'custom',
          path: [...methodStatsBasePath, 'rows', i, 'methodIdx'],
          message: `methodIdx ${row.methodIdx} out of bounds for tables.labels (length ${labelsLen})`,
        });
      }
    }
  }
}

export const visitFlameResponseSchema = z
  .object({
    visit: visitFlameMetaSchema,
    note: boundedText(512).optional(),
    totalSpans: nonNegInt,
    returnedSpans: nonNegInt,
    truncated: z.boolean(),
    threads: z.array(threadSchema).max(512),
    kinds: spanKindCountsSchema,
    tables: reportTablesSchema,
    spans: z.array(compactReportSpanSchema).max(MAX_REPORT_VISIT_SPANS),
    methodStats: reportVisitMethodStatsSchema.nullable().optional(),
    perfetto: visitFlamePerfettoSchema.optional(),
    http: z.array(reportHttpSummarySchema).max(MAX_REPORT_HTTP_SUMMARIES).optional(),
    dbLabelsAvailable: z.boolean(),
    dbLabelsNote: boundedText(512).optional(),
  })
  .strict()
  .superRefine((response, ctx) => {
    if (response.returnedSpans !== response.spans.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['returnedSpans'],
        message: `returnedSpans (${response.returnedSpans}) must match spans.length (${response.spans.length})`,
      });
    }
    checkSpansAndMethodStats(
      response.spans,
      response.methodStats,
      response.tables.labels.length,
      response.tables.libraries.length,
      ctx,
      ['spans'],
      ['methodStats'],
    );
  }) satisfies z.ZodType<VisitFlameResponse>;

// ---------------------------------------------------------------------------
// Environment, privacy, data quality, aggregates, and ReportSnapshotV1
// ---------------------------------------------------------------------------

export const reportEnvironmentSchema = z
  .object({
    packageName: z.string().max(255).refine(isValidPackageName, 'invalid package name'),
    appVersion: boundedText(128).nullable(),
    processName: boundedText(256).nullable().optional(),
    deviceSerial: z.string().refine(isValidSerial, 'invalid adb serial'),
    deviceModel: boundedText(128).nullable(),
    deviceProduct: boundedText(128).nullable(),
    apiLevel: z.number().int().min(1).max(1000).nullable(),
    isEmulator: z.boolean(),
    emulatorRenderer: z.enum(['host', 'software', 'unknown']).nullable(),
    cores: z.number().int().min(1).max(1024).nullable(),
    vsyncPeriodMs: z.number().positive().max(1_000).nullable(),
    sdkConnected: z.boolean(),
    sdkVersion: boundedText(64).nullable(),
    deviceProtocolVersion: z.number().int().min(1).max(1_000).nullable(),
    sdkOptions: sdkOptionsSchema.nullable(),
    frameSource: z.enum(REPORT_FRAME_SOURCES),
    permissions: permissionsSchema,
    serverVersion: boundedText(64).min(1),
  })
  .strict() satisfies z.ZodType<ReportEnvironment>;

export const reportPrivacySchema = z
  .object({
    includesRawLogcat: z.literal(false),
    includesHttpBodies: z.literal(false),
    httpRedacted: z.literal(true),
    storageReadAllowed: z.boolean(),
    dbLabelsMasked: z.boolean(),
  })
  .strict() satisfies z.ZodType<ReportPrivacy>;

export const reportDataQualitySchema = z
  .object({
    truncated: z.boolean(),
    truncatedStreams: z.array(z.enum(REPORT_TRUNCATED_STREAMS)).max(REPORT_TRUNCATED_STREAMS.length),
    downsampledStreams: z.array(z.enum(REPORT_DOWNSAMPLED_STREAMS)).max(REPORT_DOWNSAMPLED_STREAMS.length),
    droppedSpans: nonNegInt,
    evictedSpans: nonNegInt,
    totalSpansSeen: nonNegInt,
    droppedFrames: nonNegInt,
    hasPerfetto: z.boolean(),
    perfettoTruncated: z.boolean(),
    approximateClock: z.boolean(),
    notes: z.array(boundedText(512)).max(MAX_REPORT_DATA_QUALITY_NOTES),
  })
  .strict() satisfies z.ZodType<ReportDataQuality>;

export const reportKpisSchema = z
  .object({
    durationMs,
    renderedFrames: nonNegInt,
    jankFrames: nonNegInt,
    slowFrames: nonNegInt,
    jankPercent: percent.nullable(),
    slowPercent: percent.nullable(),
    meanFps: z.number().nonnegative().max(1_000).nullable(),
    p50FrameMs: durationMs.nullable(),
    p90FrameMs: durationMs.nullable(),
    p99FrameMs: durationMs.nullable(),
    maxFrameMs: durationMs.nullable(),
    frameIntervalMs: z.number().positive().max(1_000).nullable(),
    meanCpuPercent: percent.nullable(),
    peakCpuPercent: percent.nullable(),
    meanPssMb: kbCount.nullable(),
    peakPssMb: kbCount.nullable(),
    peakJavaHeapMb: kbCount.nullable(),
    peakNativeHeapMb: kbCount.nullable(),
    stallCount: nonNegInt,
    totalStallMs: nonNegNumber,
    worstStallMs: durationMs.nullable(),
    strictModeCount: nonNegInt,
    inflateCount: nonNegInt,
    totalInflateMs: nonNegNumber,
    maxInflateMs: durationMs.nullable(),
    httpCount: nonNegInt,
    httpErrorCount: nonNegInt,
    httpFailedCount: nonNegInt,
    httpTotalDurationMs: nonNegNumber,
    httpP90DurationMs: durationMs.nullable(),
    httpTotalRequestBytes: byteCount,
    httpTotalResponseBytes: byteCount,
    visitCount: nonNegInt,
    spanCount: nonNegInt,
    mainThreadSelfMs: nonNegNumber.nullable(),
    thirdPartyMainThreadSelfMs: nonNegNumber.nullable(),
    thirdPartyMainThreadSharePercent: percent.nullable(),
    coldStartTtidMedianMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    coldStartTtfdMedianMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    crashCount: nonNegInt,
    transactionFailureCount: nonNegInt,
    maxSavedStateBytes: intByteCount.nullable(),
  })
  .strict() satisfies z.ZodType<ReportKpis>;

export const reportScreenScorecardRowSchema = z
  .object({
    key: boundedText(512).min(1),
    name: boundedText(256).min(1),
    className: boundedText(256).nullable(),
    kind: screenKindSchema.nullable(),
    visitCount: nonNegInt,
    totalDurationMs: nonNegNumber,
    medianTimeToReadyMs: durationMs.nullable(),
    maxTimeToReadyMs: durationMs.nullable(),
    renderedFrames: nonNegInt,
    jankFrames: nonNegInt,
    slowFrames: nonNegInt,
    jankPercent: percent.nullable(),
    slowPercent: percent.nullable(),
    typicalP90Ms: durationMs.nullable(),
    worstP90Ms: durationMs.nullable(),
    dominantStage: stageShareSchema.nullable(),
    stallCount: nonNegInt,
    blockedMs: nonNegNumber,
    inflateCount: nonNegInt,
    inflateMs: nonNegNumber,
    httpCount: nonNegInt,
    httpErrorCount: nonNegInt,
    httpFailedCount: nonNegInt,
    dbQueryCount: nonNegInt,
    dbTotalMs: nonNegNumber,
    mainThreadSelfMs: nonNegNumber.nullable(),
    thirdPartyMainThreadSelfMs: nonNegNumber.nullable(),
    maxViewCount: nonNegInt.nullable(),
    maxViewDepth: nonNegInt.nullable(),
  })
  .strict() satisfies z.ZodType<ReportScreenScorecardRow>;

export const reportLibraryAttributionRowSchema = z
  .object({
    lib: boundedText(256).min(1),
    displayName: boundedText(256).min(1),
    kind: z.enum(REPORT_LIBRARY_KINDS),
    thirdParty: z.boolean(),
    mainThreadSelfMs: nonNegNumber,
    sharePercent: percent,
    mainThreadInclusiveMs: nonNegNumber,
    spanCount: nonNegInt,
    asyncWallMs: nonNegNumber,
    httpCount: nonNegInt,
    httpErrorCount: nonNegInt,
    httpFailedCount: nonNegInt,
    httpTotalDurationMs: nonNegNumber,
    httpTotalBytes: byteCount,
    dbQueryCount: nonNegInt,
    dbTotalMs: nonNegNumber,
    inflateCount: nonNegInt,
    inflateMs: nonNegNumber,
    screens: z.array(boundedText(512)).max(MAX_REPORT_SCREEN_SCORECARD_ROWS),
  })
  .strict() satisfies z.ZodType<ReportLibraryAttributionRow>;

export const reportBottleneckSchema = z
  .object({
    id: boundedText(128).min(1),
    severity: severitySchema,
    category: z.enum(REPORT_BOTTLENECK_CATEGORIES),
    title: boundedText(256).min(1),
    detail: boundedText(1024),
    confidence: confidenceSchema,
    sources: z.array(summarySourceSchema).max(SUMMARY_SOURCES.length),
    screen: boundedText(256).nullable().optional(),
    visitId: positiveInt.nullable().optional(),
    lib: boundedText(256).nullable().optional(),
    impactValue: nonNegNumber.nullable().optional(),
    impactUnit: z.enum(REPORT_IMPACT_UNITS).nullable().optional(),
  })
  .strict() satisfies z.ZodType<ReportBottleneck>;

const startupTypeSummarySchema = z
  .object({
    type: z.enum(['cold', 'warm', 'hot', 'unknown']),
    count: nonNegInt,
    latestTtidMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    minTtidMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    medianTtidMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    maxTtidMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    latestTtfdMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
    medianTtfdMs: z.number().nonnegative().max(MAX_STARTUP_DURATION_MS).nullable(),
  })
  .strict() satisfies z.ZodType<StartupTypeSummary>;

const startupSourceSummarySchema = z
  .object({
    cold: startupTypeSummarySchema,
    warm: startupTypeSummarySchema,
    hot: startupTypeSummarySchema,
    unknown: startupTypeSummarySchema,
  })
  .strict() satisfies z.ZodType<StartupSourceSummary>;

export const reportAggregatesSchema = z
  .object({
    kpis: reportKpisSchema,
    byScreen: z.array(reportScreenScorecardRowSchema).max(MAX_REPORT_SCREEN_SCORECARD_ROWS),
    byLibrary: z.array(reportLibraryAttributionRowSchema).max(MAX_REPORT_LIBRARY_ATTRIBUTION_ROWS),
    bottlenecks: z.array(reportBottleneckSchema).max(MAX_REPORT_BOTTLENECKS),
    startup: z
      .object({
        bySource: z
          .object({
            adb: startupSourceSummarySchema,
            sdk: startupSourceSummarySchema,
          })
          .strict(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict() satisfies z.ZodType<ReportAggregates>;

/**
 * Complete `ReportSnapshotV1` validator with a single O(S) `.superRefine()` pass checking:
 * - all interned table indices (`nameIdx`, `libIdx`, `methodIdx`) within bounds of `tables.labels` / `tables.libraries`
 * - unique `visit.id` across `visits[]`
 * - unique `span.id` and `span.seqId` within each `visit.spans[]`
 * - aggregate span count `<= MAX_REPORT_TOTAL_SPANS`
 * - aggregate embedded Perfetto timeline budget `<= MAX_REPORT_PERFETTO_BYTES`
 * - `windowEndTs >= windowStartTs`
 */
export const reportSnapshotV1Schema = z
  .object({
    schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
    id: reportSnapshotIdSchema,
    title: safeSingleLineText(MAX_REPORT_TITLE_CHARS),
    notes: z.string().max(MAX_REPORT_NOTES_CHARS),
    tags: z.array(reportTagSchema).max(MAX_REPORT_TAGS),
    createdAt: positiveEpochMs,
    updatedAt: positiveEpochMs,
    sessionStartedAt: positiveEpochMs.nullable(),
    windowStartTs: epochMs,
    windowEndTs: epochMs,
    durationMs,
    ongoingAtCapture: z.boolean(),
    environment: reportEnvironmentSchema,
    privacy: reportPrivacySchema,
    dataQuality: reportDataQualitySchema,
    aggregates: reportAggregatesSchema,
    tables: reportTablesSchema,
    visits: z.array(reportVisitEntrySchema).max(MAX_REPORT_VISITS),
    streams: reportStreamsSchema,
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    if (snapshot.windowEndTs < snapshot.windowStartTs) {
      ctx.addIssue({
        code: 'custom',
        path: ['windowEndTs'],
        message: 'windowEndTs must be greater than or equal to windowStartTs',
      });
    }

    const labelsLen = snapshot.tables.labels.length;
    const libsLen = snapshot.tables.libraries.length;
    const seenVisitIds = new Set<number>();
    let totalSpans = 0;
    let spanCapReported = false;
    let totalPerfettoBytes = 0;
    let perfettoCapReported = false;

    for (let visitIdx = 0; visitIdx < snapshot.visits.length; visitIdx++) {
      const visit = snapshot.visits[visitIdx]!;

      if (seenVisitIds.has(visit.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['visits', visitIdx, 'id'],
          message: `duplicate visit id ${visit.id}`,
        });
      } else {
        seenVisitIds.add(visit.id);
      }

      totalSpans += visit.spans.length;
      if (!spanCapReported && totalSpans > MAX_REPORT_TOTAL_SPANS) {
        spanCapReported = true;
        ctx.addIssue({
          code: 'custom',
          path: ['visits'],
          message: `total spans (${totalSpans}) exceed cap of ${MAX_REPORT_TOTAL_SPANS}`,
        });
      }

      checkSpansAndMethodStats(
        visit.spans,
        visit.methodStats,
        labelsLen,
        libsLen,
        ctx,
        ['visits', visitIdx, 'spans'],
        ['visits', visitIdx, 'methodStats'],
      );

      if (visit.perfetto !== undefined && !perfettoCapReported) {
        totalPerfettoBytes += utf8.encode(JSON.stringify(visit.perfetto)).length;
        if (totalPerfettoBytes > MAX_REPORT_PERFETTO_BYTES) {
          perfettoCapReported = true;
          ctx.addIssue({
            code: 'custom',
            path: ['visits', visitIdx, 'perfetto'],
            message: `embedded Perfetto timeline data exceeds ${MAX_REPORT_PERFETTO_BYTES} byte budget`,
          });
        }
      }
    }
  }) satisfies z.ZodType<ReportSnapshotV1>;

// ---------------------------------------------------------------------------
// Entrypoint parse helpers
// ---------------------------------------------------------------------------

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

/** Validates an already-parsed object as a `ReportSnapshotV1`. */
export function parseReportSnapshotObject(value: unknown): ReportParseResult<ReportSnapshotV1> {
  const result = reportSnapshotV1Schema.safeParse(value);
  if (!result.success) {
    return { ok: false, error: formatZodIssues(result.error) };
  }
  return { ok: true, value: result.data };
}

/** Enforces the 16 MiB `MAX_REPORT_BYTES` UTF-8 cap, parses JSON, and validates `ReportSnapshotV1`. */
export function parseReportSnapshot(raw: string): ReportParseResult<ReportSnapshotV1> {
  if (raw.length > MAX_REPORT_BYTES || utf8.encode(raw).length > MAX_REPORT_BYTES) {
    return { ok: false, error: `report exceeds maximum size of ${MAX_REPORT_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  return parseReportSnapshotObject(parsed);
}

/** Validates a `VisitFlameResponse` payload. */
export function parseVisitFlameResponse(value: unknown): ReportParseResult<VisitFlameResponse> {
  const result = visitFlameResponseSchema.safeParse(value);
  if (!result.success) {
    return { ok: false, error: formatZodIssues(result.error) };
  }
  return { ok: true, value: result.data };
}
