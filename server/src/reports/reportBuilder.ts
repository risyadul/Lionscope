/**
 * Profiling Report snapshot builder (`ReportSnapshotV1`), live per-visit flame builder
 * (`VisitFlameResponse`), and import re-redaction helper.
 *
 * Enforces all privacy, attribution, and schema bounds from `@lionscope/protocol/report`:
 * - Partitions `SpanStore.list()` by `linkId` before `computeSpanSelfTime`, keying exact `selfNs`
 *   by globally unique `span.seqId` so process restarts never collide on `span.id`.
 * - Redacts full HTTP URLs (`summaryUrl(redactUrl(detail.url))`) before truncation and redacts
 *   `error.message`, `StrictModeSample.message`, and crash text before summarizing or persisting.
 * - Masks `db` span labels when effective `storageRead` permission is disabled before interning
 *   and summarizing.
 * - Precomputes exact frame `p50`/`p90`/`p99`/`max` KPIs before stripping `FrameSample.durationsMs`
 *   and uses count-summing bucket merge when downsampling >1,200 frame/breakdown points.
 */
import {
  DEVICE_PROTOCOL_V16,
  FRAME_STAGES,
  MAX_HTTP_CONTENT_TYPE_CHARS,
  MAX_HTTP_ERROR_CHARS,
  MAX_HTTP_METHOD_CHARS,
  MAX_REPORT_APP_STARTUPS,
  MAX_REPORT_BOTTLENECKS,
  MAX_REPORT_BREAKDOWN_SAMPLES,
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
  MAX_REPORT_PERFETTO_SLOW_PHASES,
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
  MAX_STARTUP_DURATION_MS,
  REPORT_SCHEMA_VERSION,
  type AppStartupRun,
  type ClockAnchor,
  type CompactMethodStatsRow,
  type CompactReportSpan,
  type CpuSample,
  type DeviceInfo,
  type FrameBreakdownSample,
  type FrameSample,
  type FrameStage,
  type HttpExchange,
  type HttpExchangeDetail,
  type InflateSample,
  type MemorySample,
  type Permissions,
  type ReportAggregates,
  type ReportBottleneck,
  type ReportBottleneckCategory,
  type ReportCrashSummary,
  type ReportDataQuality,
  type ReportDownsampledStream,
  type ReportEnvironment,
  type ReportFrameSample,
  type ReportFrameSource,
  type ReportHttpSummary,
  type ReportKpis,
  type ReportLibraryAttributionRow,
  type ReportLibraryKind,
  type ReportPrivacy,
  type ReportScreenScorecardRow,
  type ReportSnapshotV1,
  type ReportStreams,
  type ReportTables,
  type ReportTruncatedStream,
  type ReportVisitEntry,
  type ReportVisitMethodStats,
  type ReportVisitPerfetto,
  type ScreenRef,
  type ScreenSpan,
  type SdkSpan,
  type SessionState,
  type Snapshot,
  type SnapshotLibraryEntry,
  type SpanKind,
  type StallSample,
  type StrictModeSample,
  type ViewTreeSample,
  type VisitFlameResponse,
} from '@lionscope/protocol';
import {
  aggregateScreens,
  APP_LIBRARY_LABEL,
  computeSpanSelfTime,
  dominantStage,
  isAsyncSpan,
  isThirdPartyLibrary,
  nsToMs,
  parseMonoNs,
  percentile,
  redactFreeText,
  redactLogText,
  redactUrl,
  slowCountOf,
  summarizeAppStartups,
  summarizeScreenVisit,
  weightedMedian,
  type FindingCategory,
  type MethodStatsInput,
  type ScreenSummary,
  type SpanAttribution,
  type StartupSourceSummary,
  type StartupTypeSummary,
  type SummaryEnvironment,
  type SummarySource,
} from '@lionscope/protocol/insights';
import {
  DB_LABEL_HIDDEN,
  DB_LABELS_HIDDEN_NOTE,
  type ScreenSummaryDeps,
} from '../agent/screenSummaryService.ts';
import type { AgentEmulators, AgentSystemTrace } from '../agent/tool.ts';
import { iso, latestTimestamp, round } from '../agent/views.ts';
import { isEmulatorSerial } from '../emulator/screenGateway.ts';
import { mergePerfettoForVisit, type MergedVisitPerfetto } from '../perfetto/merge.ts';
import type { DeviceFacts } from '../session/deviceProbe.ts';
import type { AppCrash } from '../store/crashLog.ts';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import { summaryUrl } from '../store/networkStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';

const MAX_DURATION_MS = 86_400_000;
const CONTROL_OR_FORMAT_GLOBAL = /[\p{Cc}\p{Cf}]/gu;
const OVERFLOW_LABEL = '[truncated: label table limit]';
const OVERFLOW_LIBRARY = 'other:overflow';

export interface SpanStoreStats {
  totalSeen: number;
  evicted: number;
  dropped: number;
}

export interface ReportBuilderSessions {
  getDevices: () => DeviceInfo[];
  getSessionState: () => SessionState;
  getSnapshot: () => Snapshot;
  getScreenVisits: () => ScreenVisitRecord[];
  getScreenVisit: (id: number) => ScreenVisitRecord | null;
  getSpans: () => StoredSpan[];
  getSpansForVisit: (visitId: number) => StoredSpan[];
  getSpansDropped: () => number;
  getSpanStoreStats: () => SpanStoreStats;
  getMethodStatsForVisit: (visitId: number) => StoredMethodStats | null;
  getHttpExchange: (id: number) => HttpExchangeDetail | null;
  getCrashes: () => AppCrash[];
  getSdkEverLinked: () => boolean;
  getLastSdkProtocolVersion: () => number | null;
  getDeviceFacts: () => DeviceFacts | null;
  getDroppedFrames: () => number;
  getClockAnchor?: () => ClockAnchor | null;
  getClockOffsetMs?: () => number;
}

export interface ReportBuilderDeps {
  sessions: ReportBuilderSessions;
  emulators: Pick<AgentEmulators, 'getEmulators'>;
  systemTrace?: Pick<AgentSystemTrace, 'listCaptures'>;
  permissions: () => Readonly<Permissions>;
  serverVersion: string;
  now: () => number;
}

export interface BuildReportOptions {
  /** Report id (`'live'` for GET /api/reports/live, or generated `rpt_...` for POST /api/reports). */
  id?: string;
  title?: string;
  notes?: string;
  tags?: readonly string[];
  /** Effective Storage read permission (already AND-ed with `X-Lionscope-Storage-Read: 0`). */
  storageRead: boolean;
}

/** Thrown when no profiling session data is available (or post-stop 10-minute ring data has aged out). */
export class ReportNotAvailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportNotAvailableError';
  }
}

// ---------------------------------------------------------------------------
// Text, numeric, and redaction helpers
// ---------------------------------------------------------------------------

/** Truncates `text` to at most `maxChars` UTF-16 code units without splitting surrogate pairs. */
export function safeTruncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, Math.max(0, end))}…`;
}

function sanitizeSingleLine(text: string, maxChars: number, fallback: string): string {
  const cleaned = text.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  const truncated = safeTruncate(cleaned, maxChars).trim();
  return truncated.length > 0 ? truncated : fallback;
}

function clampDuration(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, MAX_DURATION_MS);
}

function clampNullableDuration(value: number | null): number | null {
  return value === null ? null : clampDuration(value);
}

function clampOffsetMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-MAX_DURATION_MS, Math.min(MAX_DURATION_MS, value));
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, 100);
}

function clampNullablePercent(value: number | null): number | null {
  return value === null ? null : clampPercent(value);
}

function clampNonNeg(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, 1e12);
}

function clampVsync(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(value, 1_000);
}

function clampStartupMs(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return Math.min(value, MAX_STARTUP_DURATION_MS);
}

function redactAndTruncateFreeText(text: string | null, maxChars: number): string | null {
  if (text === null) return null;
  return safeTruncate(redactFreeText(text), maxChars);
}

/**
 * Produces a credential-redacted `ReportHttpSummary` (`HttpExchange`) with zero headers or bodies.
 * Always redacts the FULL `detail.url` BEFORE cutting to `MAX_HTTP_SUMMARY_URL_CHARS` so sensitive
 * query parameters past the cut boundary cannot survive partially or distort redaction.
 */
export function redactHttpExchange(
  summary: HttpExchange,
  detail: HttpExchangeDetail | null,
): ReportHttpSummary {
  const rawUrl = detail ? detail.url : summary.url;
  const redactedUrl = summaryUrl(redactUrl(rawUrl));
  const rawError = detail ? detail.error : summary.error;
  const safeError =
    rawError === null
      ? null
      : {
          kind: rawError.kind,
          message: redactAndTruncateFreeText(rawError.message, MAX_HTTP_ERROR_CHARS),
        };
  const method = safeTruncate(summary.method || 'GET', MAX_HTTP_METHOD_CHARS) || 'GET';
  return {
    id: summary.id,
    ts: Math.max(0, summary.ts),
    endTs: summary.endTs === null ? null : Math.max(0, summary.endTs),
    method,
    url: redactedUrl.length > 0 ? redactedUrl : 'about:blank',
    state: summary.state,
    status: summary.status,
    headersMs: clampNullableDuration(summary.headersMs),
    durationMs: clampNullableDuration(summary.durationMs),
    requestSize: summary.requestSize === null ? null : Math.max(0, Math.trunc(summary.requestSize)),
    responseSize: summary.responseSize === null ? null : Math.max(0, Math.trunc(summary.responseSize)),
    responseType:
      summary.responseType === null ? null : safeTruncate(summary.responseType, MAX_HTTP_CONTENT_TYPE_CHARS),
    mockId: summary.mockId === null ? null : safeTruncate(summary.mockId, 32),
    error: safeError,
    screen: summary.screen === null ? null : safeTruncate(summary.screen, 256),
    ...(summary.lib !== undefined ? { lib: safeTruncate(summary.lib, 256) } : {}),
    ...(summary.startup === true ? { startup: true as const } : {}),
  };
}

function redactStrictModeSample(sample: StrictModeSample): StrictModeSample {
  return {
    ts: Math.max(0, sample.ts),
    policy: sample.policy,
    violation: safeTruncate(sample.violation, 128) || 'violation',
    message: redactAndTruncateFreeText(sample.message, 256),
    frames: sample.frames.map((frame) => ({ ...frame })),
    count: Math.max(1, Math.trunc(sample.count)),
    screen: sample.screen === null ? null : safeTruncate(sample.screen, 256),
  };
}

function redactCrashSummary(crash: AppCrash | ReportCrashSummary): ReportCrashSummary {
  const cappedStack = crash.stack.slice(0, MAX_REPORT_CRASH_STACK_LINES);
  const extraDropped = Math.max(0, crash.stack.length - cappedStack.length);
  const processRaw = safeTruncate(redactLogText(crash.process), 256);
  return {
    ts: Math.max(0, crash.ts),
    pid: Math.max(1, Math.trunc(crash.pid)),
    tid: Math.max(0, Math.trunc(crash.tid)),
    kind: crash.kind,
    thread: crash.thread === null ? null : safeTruncate(redactLogText(crash.thread), 128),
    process: processRaw.length > 0 ? processRaw : 'unknown',
    exception: crash.exception === null ? null : safeTruncate(redactLogText(crash.exception), 256),
    message:
      crash.message === null ? null : safeTruncate(redactLogText(crash.message), MAX_REPORT_CRASH_LINE_CHARS),
    stack: cappedStack.map((line) => safeTruncate(redactLogText(line), MAX_REPORT_CRASH_LINE_CHARS)),
    droppedLines: Math.max(0, Math.trunc(crash.droppedLines)) + extraDropped,
  };
}

/**
 * Re-applies URL, free-text, and crash redaction on an imported `ReportSnapshotV1` before saving
 * to disk so untrusted imports cannot store raw credentials or exceed schema string caps.
 */
export function redactReportSnapshot(snapshot: ReportSnapshotV1): ReportSnapshotV1 {
  const http = snapshot.streams.http.map((ex) => redactHttpExchange(ex, null));
  const strictMode = snapshot.streams.strictMode.map(redactStrictModeSample);
  const crashes = snapshot.streams.crashes.map(redactCrashSummary);
  const events = snapshot.streams.events.map((event) =>
    event.detail === undefined
      ? event
      : { ...event, detail: safeTruncate(redactFreeText(event.detail), 256) },
  );

  const visits = snapshot.visits.map((visit) => ({
    ...visit,
    summary: sanitizeScreenSummary({
      ...visit.summary,
      headline: redactFreeText(visit.summary.headline),
      network: {
        ...visit.summary.network,
        headline: redactFreeText(visit.summary.network.headline),
        notes: visit.summary.network.notes.map((n) => redactFreeText(n)),
        byLibrary: visit.summary.network.byLibrary.map((entry) => ({
          ...entry,
          hosts: entry.hosts.map((host) => redactUrl(host)),
        })),
      },
      findings: visit.summary.findings.map((finding) => ({
        ...finding,
        headline: redactFreeText(finding.headline),
        notes: finding.notes.map((n) => redactFreeText(n)),
      })),
      notes: visit.summary.notes.map((note) => ({
        ...note,
        message: redactFreeText(note.message),
      })),
    }),
  }));

  const bottlenecks = snapshot.aggregates.bottlenecks.map((item) => ({
    ...item,
    title: safeTruncate(redactFreeText(item.title), 256) || 'Finding',
    detail: safeTruncate(redactFreeText(item.detail), 1024),
  }));

  return {
    ...snapshot,
    privacy: {
      ...snapshot.privacy,
      includesRawLogcat: false,
      includesHttpBodies: false,
      httpRedacted: true,
    },
    aggregates: {
      ...snapshot.aggregates,
      bottlenecks,
    },
    visits,
    streams: {
      ...snapshot.streams,
      http,
      strictMode,
      crashes,
      events,
    },
  };
}

// ---------------------------------------------------------------------------
// Interned label & library tables
// ---------------------------------------------------------------------------

function classifySnapshotLibrary(lib: string, packageName: string | null): SnapshotLibraryEntry {
  const parts = lib.split(':');
  const hasCoordinate =
    (parts.length === 2 || parts.length === 3) && (parts[0]?.length ?? 0) > 0 && (parts[1]?.length ?? 0) > 0;
  const group = hasCoordinate ? safeTruncate(parts[0]!, 200) : null;
  const artifact = hasCoordinate ? safeTruncate(parts[1]!, 200) : null;
  const version =
    hasCoordinate && parts[2] !== undefined && parts[2].length > 0 ? safeTruncate(parts[2], 128) : null;
  const displayName = safeTruncate(artifact ?? lib, 256) || APP_LIBRARY_LABEL;

  const thirdParty = isThirdPartyLibrary(lib, packageName);
  const isAndroidX =
    thirdParty &&
    (lib.startsWith('androidx.') || group === 'androidx' || (group?.startsWith('androidx.') ?? false));
  const kind: ReportLibraryKind = !thirdParty ? 'app' : isAndroidX ? 'androidx' : 'third_party';

  return {
    lib: safeTruncate(lib, 256) || APP_LIBRARY_LABEL,
    displayName,
    kind,
    thirdParty,
    group,
    artifact,
    version,
  };
}

class SnapshotTableBuilder {
  readonly labels: string[] = [];
  readonly libraries: SnapshotLibraryEntry[] = [];
  private readonly labelIndex = new Map<string, number>();
  private readonly libraryIndex = new Map<string, number>();
  private overflowLabelIdx: number | null = null;
  private overflowLibIdx: number | null = null;
  labelsTruncated = false;
  librariesTruncated = false;

  constructor(private readonly packageName: string | null) {}

  internLabel(raw: string): number {
    const value = safeTruncate(raw, MAX_REPORT_LABEL_CHARS);
    const existing = this.labelIndex.get(value);
    if (existing !== undefined) return existing;
    if (this.labels.length < MAX_REPORT_LABELS - 1) {
      const idx = this.labels.length;
      this.labels.push(value);
      this.labelIndex.set(value, idx);
      return idx;
    }
    this.labelsTruncated = true;
    if (this.overflowLabelIdx === null) {
      this.overflowLabelIdx = this.labels.length;
      this.labels.push(OVERFLOW_LABEL);
      this.labelIndex.set(OVERFLOW_LABEL, this.overflowLabelIdx);
    }
    return this.overflowLabelIdx;
  }

  internLibrary(rawLib: string | undefined): number {
    const key = rawLib !== undefined && rawLib.length > 0 ? safeTruncate(rawLib, 256) : APP_LIBRARY_LABEL;
    const existing = this.libraryIndex.get(key);
    if (existing !== undefined) return existing;
    if (this.libraries.length < MAX_REPORT_LIBRARIES - 1) {
      const idx = this.libraries.length;
      this.libraries.push(classifySnapshotLibrary(key, this.packageName));
      this.libraryIndex.set(key, idx);
      return idx;
    }
    this.librariesTruncated = true;
    if (this.overflowLibIdx === null) {
      this.overflowLibIdx = this.libraries.length;
      this.libraries.push(classifySnapshotLibrary(OVERFLOW_LIBRARY, this.packageName));
      this.libraryIndex.set(OVERFLOW_LIBRARY, this.overflowLibIdx);
    }
    return this.overflowLibIdx;
  }

  toTables(): ReportTables {
    return {
      labels: this.labels,
      libraries: this.libraries,
    };
  }
}

// ---------------------------------------------------------------------------
// Per-linkId self-time calculation & span compaction
// ---------------------------------------------------------------------------

function compareSpanKey(
  a: { startNs: string; durNs: string; seqId: number },
  b: { startNs: string; durNs: string; seqId: number },
): number {
  const startDiff = BigInt(a.startNs) - BigInt(b.startNs);
  if (startDiff !== 0n) return startDiff < 0n ? -1 : 1;
  const durDiff = BigInt(b.durNs) - BigInt(a.durNs);
  if (durDiff !== 0n) return durDiff < 0n ? -1 : 1;
  return a.seqId - b.seqId;
}

function attributionOf(span: StoredSpan): { attribution: SpanAttribution; ownWork: boolean } {
  if (span.visitAttribution === 'causal') return { attribution: 'causal', ownWork: true };
  if (span.thread === 'main') return { attribution: 'main_thread', ownWork: true };
  return { attribution: 'during_visit', ownWork: false };
}

/**
 * Partitions `allSpans` by `span.linkId` before running `computeSpanSelfTime` so SDK restarts that
 * reset `span.id` to 1 never collide across links. Returns exact `selfNs` keyed by `span.seqId`.
 */
export function computeSelfNsBySeqId(allSpans: readonly StoredSpan[]): Map<number, bigint> {
  const byLink = new Map<number, StoredSpan[]>();
  for (const span of allSpans) {
    const list = byLink.get(span.linkId);
    if (list) list.push(span);
    else byLink.set(span.linkId, [span]);
  }

  const selfNsBySeqId = new Map<number, bigint>();
  for (const linkSpans of byLink.values()) {
    const sdkSpans: SdkSpan[] = linkSpans.map((span) => ({
      id: span.id,
      ...(span.parent !== undefined ? { parent: span.parent } : {}),
      kind: span.kind,
      name: span.name,
      ...(span.lib !== undefined ? { lib: span.lib } : {}),
      thread: span.thread,
      startNs: span.startNs,
      durNs: span.durNs,
      ...(span.async ? { async: true as const } : {}),
    }));
    const linkSelfById = computeSpanSelfTime(sdkSpans);
    for (const span of linkSpans) {
      const selfNs = linkSelfById.get(span.id) ?? BigInt(span.durNs);
      selfNsBySeqId.set(span.seqId, selfNs);
    }
  }
  return selfNsBySeqId;
}

function toSdkSpanForVisit(
  span: StoredSpan,
  visit: ScreenVisitRecord,
  storageRead: boolean,
  contextOnly = false,
): SdkSpan {
  let mappedVisit: number | undefined;
  if (contextOnly) {
    mappedVisit = 0;
  } else if (span.sdkVisitId !== undefined) {
    mappedVisit = span.visitId ?? 0;
  } else if (
    visit.endMonoNs === null &&
    visit.end !== null &&
    span.visitId !== visit.id &&
    span.ts >= visit.end
  ) {
    mappedVisit = 0;
  }
  return {
    id: span.id,
    ...(span.parent !== undefined ? { parent: span.parent } : {}),
    ...(mappedVisit !== undefined ? { visit: mappedVisit } : {}),
    ...(span.sectioned ? { sectioned: true as const } : {}),
    ...(span.startup ? { startup: true as const } : {}),
    ...(span.async ? { async: true as const } : {}),
    kind: span.kind,
    name: span.kind === 'db' && !storageRead ? DB_LABEL_HIDDEN : span.name,
    ...(span.lib !== undefined ? { lib: span.lib } : {}),
    thread: span.thread,
    startNs: span.startNs,
    durNs: span.durNs,
    ...(!contextOnly && span.ref !== undefined ? { ref: span.ref } : {}),
  };
}

function toMethodStatsInput(stats: StoredMethodStats | null, visitId: number): MethodStatsInput | null {
  if (!stats) return null;
  return {
    visit: visitId,
    truncated: stats.truncated,
    rows: stats.rows.map((row) => ({
      lib: row.lib,
      ...(row.method !== undefined ? { method: row.method } : {}),
      count: row.count,
      totalNs: row.totalNs,
      maxNs: row.maxNs,
    })),
    ...(stats.calls !== undefined ? { calls: stats.calls } : {}),
    ...(stats.probeNsPerCall !== undefined ? { probeNsPerCall: stats.probeNsPerCall } : {}),
    ...(stats.untracked !== undefined ? { untracked: stats.untracked } : {}),
  };
}

function compactMethodStats(
  stats: StoredMethodStats | null,
  tables: SnapshotTableBuilder,
): ReportVisitMethodStats | null {
  if (!stats) return null;
  const slicedRows = stats.rows.slice(0, MAX_REPORT_METHOD_STATS_ROWS);
  const rows: CompactMethodStatsRow[] = slicedRows.map((row) => {
    const libIdx = tables.internLibrary(row.lib);
    const methodIdx = row.method !== undefined ? tables.internLabel(row.method) : undefined;
    const totalMs = round(nsToMs(BigInt(row.totalNs)), 2) ?? 0;
    const maxMs = round(nsToMs(BigInt(row.maxNs)), 2) ?? 0;
    return {
      libIdx,
      ...(methodIdx !== undefined ? { methodIdx } : {}),
      count: Math.max(1, Math.trunc(row.count)),
      totalNs: row.totalNs,
      maxNs: row.maxNs,
      totalMs: clampNonNeg(totalMs),
      maxMs: clampNonNeg(maxMs),
    };
  });
  return {
    truncated: stats.truncated || stats.rows.length > slicedRows.length,
    ...(stats.calls !== undefined ? { calls: Math.max(0, Math.trunc(stats.calls)) } : {}),
    ...(stats.probeNsPerCall !== undefined ? { probeNsPerCall: Math.max(0, stats.probeNsPerCall) } : {}),
    ...(stats.untracked !== undefined ? { untracked: Math.max(0, Math.trunc(stats.untracked)) } : {}),
    rows,
  };
}

function compactSpan(
  span: StoredSpan,
  visit: ScreenVisitRecord,
  enterMono: bigint | null,
  selfNsBySeqId: ReadonlyMap<number, bigint>,
  tables: SnapshotTableBuilder,
  storageRead: boolean,
): CompactReportSpan {
  const hideDbLabel = span.kind === 'db' && !storageRead;
  const nameIdx = tables.internLabel(hideDbLabel ? DB_LABEL_HIDDEN : span.name);
  const libIdx = tables.internLibrary(span.lib);
  const selfNs = selfNsBySeqId.get(span.seqId) ?? BigInt(span.durNs);
  const startMono = parseMonoNs(span.startNs);
  const rawOffsetMs =
    enterMono !== null && startMono !== null ? nsToMs(startMono - enterMono) : span.ts - visit.start;
  const { attribution, ownWork } = attributionOf(span);
  const asyncFlag = isAsyncSpan(span) && !(span.thread === 'main' && span.kind === 'api');

  return {
    seqId: span.seqId,
    id: span.id,
    parent: span.parent ?? null,
    kind: span.kind,
    nameIdx,
    ...(hideDbLabel ? { labelHidden: true as const } : {}),
    libIdx,
    thread: span.thread,
    startNs: span.startNs,
    durNs: span.durNs,
    selfNs: selfNs.toString(),
    startOffsetMs: round(clampOffsetMs(rawOffsetMs), 2),
    ts: Math.max(0, span.ts),
    durationMs: round(clampDuration(span.durationMs), 2) ?? 0,
    selfMs: round(clampDuration(nsToMs(selfNs)), 2) ?? 0,
    attribution,
    ownWork,
    confidence: span.confidence,
    carriedOver: span.carriedOver,
    approximate: span.approximate,
    ...(span.sectioned ? { sectioned: true as const } : {}),
    ...(span.startup ? { startup: true as const } : {}),
    ...(asyncFlag ? { async: true as const } : {}),
    ...(span.ref?.http !== undefined ? { refHttp: span.ref.http } : {}),
  };
}

function collectThreadsAndKinds(spans: readonly StoredSpan[]): {
  threads: ('main' | number)[];
  kinds: Partial<Record<SpanKind, number>>;
} {
  const threadSet = new Set<'main' | number>();
  const kinds: Partial<Record<SpanKind, number>> = {};
  for (const span of spans) {
    threadSet.add(span.thread);
    kinds[span.kind] = (kinds[span.kind] ?? 0) + 1;
  }
  const threads: ('main' | number)[] = [...threadSet]
    .sort((a, b) => {
      if (a === 'main') return -1;
      if (b === 'main') return 1;
      return a - b;
    })
    .slice(0, 512);
  return { threads, kinds };
}

function deduplicateVisitSpansById(sortedSpans: readonly StoredSpan[]): StoredSpan[] {
  const seenIds = new Set<number>();
  const seenSeqIds = new Set<number>();
  const unique: StoredSpan[] = [];
  for (const span of sortedSpans) {
    if (seenIds.has(span.id) || seenSeqIds.has(span.seqId)) continue;
    seenIds.add(span.id);
    seenSeqIds.add(span.seqId);
    unique.push(span);
  }
  return unique;
}

// ---------------------------------------------------------------------------
// ScreenSummary schema-bound sanitizer (PR 1 WARN-001 / WARN-002 safeguard)
// ---------------------------------------------------------------------------

function sanitizeFindingBase<T extends { headline: string; notes: string[] }>(finding: T): T {
  return {
    ...finding,
    headline: safeTruncate(finding.headline, 512),
    notes: finding.notes.slice(0, 32).map((n) => safeTruncate(n, 512)),
  };
}

function sanitizeScreenSummary(summary: ScreenSummary): ScreenSummary {
  return {
    visit: {
      ...summary.visit,
      screen: summary.visit.screen
        ? {
            name: safeTruncate(summary.visit.screen.name, 256) || 'Screen',
            className: safeTruncate(summary.visit.screen.className, 256) || 'Screen',
            kind: summary.visit.screen.kind,
          }
        : null,
      screenName: safeTruncate(summary.visit.screenName, 256),
      enterTs: Math.max(0, summary.visit.enterTs),
      exitTs: summary.visit.exitTs === null ? null : Math.max(0, summary.visit.exitTs),
      durationMs: clampDuration(summary.visit.durationMs),
    },
    headline: safeTruncate(summary.headline, 512),
    timeToReady: {
      ...sanitizeFindingBase(summary.timeToReady),
      ms: clampNullableDuration(summary.timeToReady.ms),
    },
    mainThreadBlocked: {
      ...sanitizeFindingBase(summary.mainThreadBlocked),
      blockedMs: clampNonNeg(summary.mainThreadBlocked.blockedMs),
      worstStallMs: clampNullableDuration(summary.mainThreadBlocked.worstStallMs),
      topCulprit:
        summary.mainThreadBlocked.topCulprit === null
          ? null
          : safeTruncate(summary.mainThreadBlocked.topCulprit, 512),
      mainThreadSpanMs: clampNonNeg(summary.mainThreadBlocked.mainThreadSpanMs),
      longestMainThreadSpan: summary.mainThreadBlocked.longestMainThreadSpan
        ? {
            ...summary.mainThreadBlocked.longestMainThreadSpan,
            name: safeTruncate(summary.mainThreadBlocked.longestMainThreadSpan.name, MAX_REPORT_LABEL_CHARS),
            lib: safeTruncate(summary.mainThreadBlocked.longestMainThreadSpan.lib, 256),
            ms: clampDuration(summary.mainThreadBlocked.longestMainThreadSpan.ms),
          }
        : null,
    },
    topLibraries: {
      ...sanitizeFindingBase(summary.topLibraries),
      totalMainThreadSelfMs: clampNonNeg(summary.topLibraries.totalMainThreadSelfMs),
      libraries: summary.topLibraries.libraries.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        selfMs: clampNonNeg(lib.selfMs),
        sharePercent: clampPercent(lib.sharePercent),
        inclusiveMs: clampNonNeg(lib.inclusiveMs),
        topSpan: lib.topSpan
          ? {
              ...lib.topSpan,
              name: safeTruncate(lib.topSpan.name, MAX_REPORT_LABEL_CHARS),
              selfMs: clampDuration(lib.topSpan.selfMs),
              inclusiveMs: clampDuration(lib.topSpan.inclusiveMs),
            }
          : null,
      })),
    },
    asyncWork: {
      ...sanitizeFindingBase(summary.asyncWork),
      wallMs: clampNonNeg(summary.asyncWork.wallMs),
      totalDurationMs: clampNonNeg(summary.asyncWork.totalDurationMs),
      maxDurationMs: clampNullableDuration(summary.asyncWork.maxDurationMs),
      slowestSpan: summary.asyncWork.slowestSpan
        ? {
            ...summary.asyncWork.slowestSpan,
            name: safeTruncate(summary.asyncWork.slowestSpan.name, MAX_REPORT_LABEL_CHARS),
            lib: safeTruncate(summary.asyncWork.slowestSpan.lib, 256),
            ms: clampDuration(summary.asyncWork.slowestSpan.ms),
          }
        : null,
      byLibrary: summary.asyncWork.byLibrary.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        wallMs: clampNonNeg(lib.wallMs),
        totalDurationMs: clampNonNeg(lib.totalDurationMs),
        maxDurationMs: clampDuration(lib.maxDurationMs),
        topSpan: lib.topSpan
          ? {
              ...lib.topSpan,
              name: safeTruncate(lib.topSpan.name, MAX_REPORT_LABEL_CHARS),
              ms: clampDuration(lib.topSpan.ms),
            }
          : null,
      })),
    },
    network: {
      ...sanitizeFindingBase(summary.network),
      totalDurationMs: clampNonNeg(summary.network.totalDurationMs),
      maxDurationMs: clampNullableDuration(summary.network.maxDurationMs),
      thirdPartyDurationMs: clampNonNeg(summary.network.thirdPartyDurationMs),
      byLibrary: summary.network.byLibrary.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        totalDurationMs: clampNonNeg(lib.totalDurationMs),
        maxDurationMs: clampNullableDuration(lib.maxDurationMs),
        hosts: lib.hosts.slice(0, 100).map((h) => safeTruncate(h, 256)),
      })),
    },
    db: {
      ...sanitizeFindingBase(summary.db),
      mainThreadMs: clampNonNeg(summary.db.mainThreadMs),
      backgroundMs: clampNonNeg(summary.db.backgroundMs),
      totalMs: clampNonNeg(summary.db.totalMs),
      maxMs: clampNullableDuration(summary.db.maxMs),
      slowestQuery: summary.db.slowestQuery
        ? {
            ...summary.db.slowestQuery,
            name: safeTruncate(summary.db.slowestQuery.name, MAX_REPORT_LABEL_CHARS),
            lib: safeTruncate(summary.db.slowestQuery.lib, 256),
            ms: clampDuration(summary.db.slowestQuery.ms),
          }
        : null,
      byLibrary: summary.db.byLibrary.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        totalMs: clampNonNeg(lib.totalMs),
        maxMs: clampDuration(lib.maxMs),
      })),
    },
    inflation: {
      ...sanitizeFindingBase(summary.inflation),
      totalMs: clampNonNeg(summary.inflation.totalMs),
      maxMs: clampNullableDuration(summary.inflation.maxMs),
      slowestLayout:
        summary.inflation.slowestLayout === null ? null : safeTruncate(summary.inflation.slowestLayout, 256),
      byLibrary: summary.inflation.byLibrary.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        totalMs: clampNonNeg(lib.totalMs),
      })),
    },
    jank: {
      ...sanitizeFindingBase(summary.jank),
      jankPercent: clampNullablePercent(summary.jank.jankPercent),
      appJankPercent: clampNullablePercent(summary.jank.appJankPercent),
      vsyncPeriodMs: clampVsync(summary.jank.vsyncPeriodMs),
      slowFramePhases: summary.jank.slowFramePhases
        .slice(0, MAX_REPORT_PERFETTO_SLOW_PHASES)
        .map((phase) => ({
          ...phase,
          phase: safeTruncate(phase.phase, 256) || 'phase',
          totalMs: clampNonNeg(phase.totalMs),
          maxMs: clampNonNeg(phase.maxMs),
        })),
    },
    gc: {
      ...sanitizeFindingBase(summary.gc),
      totalMs: clampNonNeg(summary.gc.totalMs),
      maxMs: clampNullableDuration(summary.gc.maxMs),
      pauseMs: summary.gc.pauseMs === null ? null : clampNonNeg(summary.gc.pauseMs),
    },
    backgroundWork: {
      ...sanitizeFindingBase(summary.backgroundWork),
      totalSpanMs: clampNonNeg(summary.backgroundWork.totalSpanMs),
      byLibrary: summary.backgroundWork.byLibrary.slice(0, 100).map((lib) => ({
        ...lib,
        lib: safeTruncate(lib.lib, 256),
        totalSpanMs: clampNonNeg(lib.totalSpanMs),
      })),
    },
    carriedOverSpans: {
      count: summary.carriedOverSpans.count,
      totalMs: clampNonNeg(summary.carriedOverSpans.totalMs),
      spans: summary.carriedOverSpans.spans.slice(0, 50).map((s) => ({
        ...s,
        name: safeTruncate(s.name, MAX_REPORT_LABEL_CHARS),
        lib: safeTruncate(s.lib, 256),
        ms: clampDuration(s.ms),
      })),
    },
    overhead: summary.overhead
      ? {
          ...summary.overhead,
          lowerBoundMs: clampNonNeg(summary.overhead.lowerBoundMs),
        }
      : null,
    findings: summary.findings.slice(0, 32).map((finding) => ({
      ...finding,
      headline: safeTruncate(finding.headline, 512),
      notes: finding.notes.slice(0, 32).map((n) => safeTruncate(n, 512)),
    })),
    notes: summary.notes.slice(0, 32).map((note) => ({
      ...note,
      message: safeTruncate(note.message, 512),
    })),
  };
}

// ---------------------------------------------------------------------------
// Pre-bucketing spans & streams for visits
// ---------------------------------------------------------------------------

interface VisitBucket {
  readonly visitSpans: StoredSpan[];
  readonly contextSpans: StoredSpan[];
  readonly stalls: StallSample[];
  readonly inflates: InflateSample[];
  readonly http: ReportHttpSummary[];
  readonly breakdown: FrameBreakdownSample[];
  readonly frames: FrameSample[];
}

function emptyBucket(): VisitBucket {
  return {
    visitSpans: [],
    contextSpans: [],
    stalls: [],
    inflates: [],
    http: [],
    breakdown: [],
    frames: [],
  };
}

function wallStartInVisit(ts: number, enterTs: number, exitTs: number | null): boolean {
  if (ts < enterTs) return false;
  if (exitTs === null) return true;
  if (exitTs === enterTs) return ts === enterTs;
  return ts < exitTs;
}

function wallSampleInVisit(ts: number, enterTs: number, exitTs: number | null, endTs: number): boolean {
  if (exitTs !== null) return wallStartInVisit(ts, enterTs, exitTs);
  return ts >= enterTs && ts <= endTs;
}

function findLastVisitStartingAtOrBefore(visits: readonly ScreenVisitRecord[], ts: number): number {
  let lo = 0;
  let hi = visits.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (visits[mid]!.start <= ts) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function buildVisitBuckets(
  targetVisits: readonly ScreenVisitRecord[],
  allSpans: readonly StoredSpan[],
  redactedHttp: readonly ReportHttpSummary[],
  snapshot: Snapshot,
  nowTs: number,
): {
  buckets: Map<number, VisitBucket>;
  linkHasSpans: Set<number>;
  anySpans: boolean;
  hasAnyHttp: boolean;
} {
  const buckets = new Map<number, VisitBucket>();
  for (const visit of targetVisits) {
    buckets.set(visit.id, emptyBucket());
  }

  const linkHasSpans = new Set<number>();
  const spanLinkedHttpByLink = new Map<number, Set<number>>();
  const anySpanLinkedHttp = new Set<number>();
  const byLinkAndId = new Map<number, Map<number, StoredSpan>>();
  const targetSpanVisitByLink = new Map<number, Map<number, number>>();
  const visitSpanIds = new Map<number, Set<number>>();
  const contextSpanIds = new Map<number, Set<number>>();

  const addContextSpan = (visitId: number, span: StoredSpan): void => {
    if (visitSpanIds.get(visitId)?.has(span.id)) return;
    let seen = contextSpanIds.get(visitId);
    if (!seen) {
      seen = new Set<number>();
      contextSpanIds.set(visitId, seen);
    }
    if (seen.has(span.id)) return;
    seen.add(span.id);
    buckets.get(visitId)!.contextSpans.push(span);
  };

  for (const span of allSpans) {
    linkHasSpans.add(span.linkId);
    let linkById = byLinkAndId.get(span.linkId);
    if (!linkById) {
      linkById = new Map<number, StoredSpan>();
      byLinkAndId.set(span.linkId, linkById);
    }
    linkById.set(span.id, span);

    if (span.ref?.http !== undefined) {
      anySpanLinkedHttp.add(span.ref.http);
      let set = spanLinkedHttpByLink.get(span.linkId);
      if (!set) {
        set = new Set<number>();
        spanLinkedHttpByLink.set(span.linkId, set);
      }
      set.add(span.ref.http);
    }

    if (span.visitId === null) continue;
    const bucket = buckets.get(span.visitId);
    if (!bucket) continue;
    bucket.visitSpans.push(span);

    let idSet = visitSpanIds.get(span.visitId);
    if (!idSet) {
      idSet = new Set<number>();
      visitSpanIds.set(span.visitId, idSet);
    }
    idSet.add(span.id);

    let targetById = targetSpanVisitByLink.get(span.linkId);
    if (!targetById) {
      targetById = new Map<number, number>();
      targetSpanVisitByLink.set(span.linkId, targetById);
    }
    targetById.set(span.id, span.visitId);
  }

  // Cross-visit direct children (same linkId) for accurate self-time subtraction.
  if (targetSpanVisitByLink.size > 0) {
    for (const span of allSpans) {
      if (span.parent === undefined || span.parent === span.id) continue;
      const parentVisitId = targetSpanVisitByLink.get(span.linkId)?.get(span.parent);
      if (parentVisitId !== undefined && parentVisitId !== span.visitId) {
        addContextSpan(parentVisitId, span);
      }
    }
  }

  // Cross-visit ancestor chains (same linkId) for nested-inflation detection.
  for (const [visitId, bucket] of buckets) {
    const idSet = visitSpanIds.get(visitId);
    const walkedAncestors = new Set<number>();
    for (const span of bucket.visitSpans) {
      const linkById = byLinkAndId.get(span.linkId);
      if (!linkById) continue;
      let ancestorId = span.parent;
      while (ancestorId !== undefined) {
        if (idSet?.has(ancestorId) || walkedAncestors.has(ancestorId)) break;
        walkedAncestors.add(ancestorId);
        const ancestor = linkById.get(ancestorId);
        if (!ancestor) break;
        addContextSpan(visitId, ancestor);
        ancestorId = ancestor.parent;
      }
    }
  }

  const hasAnyHttp = redactedHttp.length > 0;
  if (targetVisits.length === 0) {
    return { buckets, linkHasSpans, anySpans: allSpans.length > 0, hasAnyHttp };
  }

  const sortedVisits = [...targetVisits].sort((a, b) => a.start - b.start || a.id - b.id);
  const prefixMaxEnd = new Array<number>(sortedVisits.length);
  let maxEnd = -Infinity;
  for (let i = 0; i < sortedVisits.length; i += 1) {
    const end = sortedVisits[i]!.end ?? Infinity;
    if (end > maxEnd) maxEnd = end;
    prefixMaxEnd[i] = maxEnd;
  }

  const assignStartInVisit = <T extends { ts: number }>(
    items: readonly T[],
    target: (bucket: VisitBucket) => T[],
  ) => {
    for (const item of items) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, item.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= item.ts) {
        const visit = sortedVisits[idx]!;
        if (wallStartInVisit(item.ts, visit.start, visit.end)) {
          target(buckets.get(visit.id)!).push(item);
        }
        idx -= 1;
      }
    }
  };

  assignStartInVisit(snapshot.stalls ?? [], (b) => b.stalls);
  assignStartInVisit(snapshot.inflates ?? [], (b) => b.inflates);

  const assignSampleInVisit = <T extends { ts: number }>(
    items: readonly T[],
    target: (bucket: VisitBucket) => T[],
  ) => {
    for (const item of items) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, item.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= item.ts) {
        const visit = sortedVisits[idx]!;
        if (wallSampleInVisit(item.ts, visit.start, visit.end, Math.max(nowTs, visit.start))) {
          target(buckets.get(visit.id)!).push(item);
        }
        idx -= 1;
      }
    }
  };

  assignSampleInVisit(snapshot.breakdown ?? [], (b) => b.breakdown);
  assignSampleInVisit(snapshot.frames ?? [], (b) => b.frames);

  if (hasAnyHttp) {
    const httpById = new Map<number, ReportHttpSummary>();
    for (const exchange of redactedHttp) httpById.set(exchange.id, exchange);

    const addedByVisit = new Map<number, Set<number>>();
    for (const [visitId, bucket] of buckets) {
      let added: Set<number> | null = null;
      for (const span of bucket.visitSpans) {
        if (span.kind !== 'api') continue;
        const httpId = span.ref?.http;
        if (httpId === undefined) continue;
        const exchange = httpById.get(httpId);
        if (!exchange) continue;
        if (!added) {
          added = new Set<number>();
          addedByVisit.set(visitId, added);
        }
        if (!added.has(exchange.id)) {
          added.add(exchange.id);
          bucket.http.push(exchange);
        }
      }
    }

    for (const exchange of redactedHttp) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, exchange.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= exchange.ts) {
        const visit = sortedVisits[idx]!;
        if (wallStartInVisit(exchange.ts, visit.start, visit.end)) {
          const linkedForVisitLink =
            visit.linkId === null ? anySpanLinkedHttp : spanLinkedHttpByLink.get(visit.linkId);
          const ownedByAnySpan = linkedForVisitLink?.has(exchange.id) === true;
          if (!ownedByAnySpan && !addedByVisit.get(visit.id)?.has(exchange.id)) {
            buckets.get(visit.id)!.http.push(exchange);
          }
        }
        idx -= 1;
      }
    }
  }

  return { buckets, linkHasSpans, anySpans: allSpans.length > 0, hasAnyHttp };
}

// ---------------------------------------------------------------------------
// Downsampling (count-summing bucket merge for frames & breakdown)
// ---------------------------------------------------------------------------

function stripFrameDurations(sample: FrameSample): ReportFrameSample {
  const { durationsMs: _omitted, ...rest } = sample;
  return {
    ...rest,
    ts: Math.max(0, rest.ts),
    frameCount: Math.max(0, Math.trunc(rest.frameCount)),
    jankCount: Math.max(0, Math.trunc(rest.jankCount)),
    slowCount: Math.max(0, Math.trunc(slowCountOf(sample))),
    fps: Math.max(0, Math.min(1_000, rest.fps)),
    p50Ms: clampDuration(rest.p50Ms),
    p90Ms: clampDuration(rest.p90Ms),
    p99Ms: clampDuration(rest.p99Ms),
    maxMs: clampDuration(rest.maxMs),
    frameIntervalMs: clampVsync(rest.frameIntervalMs) ?? 16.67,
  };
}

function downsampleFrames(samples: readonly ReportFrameSample[], maxPoints: number): ReportFrameSample[] {
  if (samples.length <= maxPoints) return [...samples];
  const out: ReportFrameSample[] = [];
  const n = samples.length;
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor((i * n) / maxPoints);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / maxPoints));
    let frameCount = 0;
    let jankCount = 0;
    let slowCount = 0;
    let fpsSum = 0;
    let p50Weighted = 0;
    let p90Weighted = 0;
    let p99Weighted = 0;
    let p50Simple = 0;
    let p90Simple = 0;
    let p99Simple = 0;
    let maxMs = 0;
    let count = 0;
    let last = samples[start]!;
    for (let j = start; j < end && j < n; j += 1) {
      const s = samples[j]!;
      last = s;
      count += 1;
      frameCount += s.frameCount;
      jankCount += s.jankCount;
      slowCount += Math.max(s.slowCount, s.jankCount);
      fpsSum += s.fps;
      p50Weighted += s.p50Ms * s.frameCount;
      p90Weighted += s.p90Ms * s.frameCount;
      p99Weighted += s.p99Ms * s.frameCount;
      p50Simple += s.p50Ms;
      p90Simple += s.p90Ms;
      p99Simple += s.p99Ms;
      if (s.maxMs > maxMs) maxMs = s.maxMs;
    }
    const denom = frameCount > 0 ? frameCount : count;
    out.push({
      ts: last.ts,
      frameCount,
      jankCount,
      slowCount,
      fps: round(fpsSum / count, 2) ?? 0,
      p50Ms: round(clampDuration((frameCount > 0 ? p50Weighted : p50Simple) / denom), 2) ?? 0,
      p90Ms: round(clampDuration((frameCount > 0 ? p90Weighted : p90Simple) / denom), 2) ?? 0,
      p99Ms: round(clampDuration((frameCount > 0 ? p99Weighted : p99Simple) / denom), 2) ?? 0,
      maxMs: round(clampDuration(maxMs), 2) ?? 0,
      frameIntervalMs: last.frameIntervalMs,
      frameIntervalSource: last.frameIntervalSource,
      ...(last.source !== undefined ? { source: last.source } : {}),
    });
  }
  return out;
}

function downsampleBreakdown(
  samples: readonly FrameBreakdownSample[],
  maxPoints: number,
): FrameBreakdownSample[] {
  if (samples.length <= maxPoints) {
    return samples.map((s) => ({
      ...s,
      ts: Math.max(0, s.ts),
      screen: s.screen === null ? null : safeTruncate(s.screen, 256),
      frameCount: Math.max(0, Math.trunc(s.frameCount)),
      jankCount: Math.max(0, Math.trunc(s.jankCount)),
      slowCount: Math.max(0, Math.trunc(s.slowCount)),
      p90TotalMs: clampDuration(s.p90TotalMs),
      maxTotalMs: clampDuration(s.maxTotalMs),
      frameIntervalMs: clampVsync(s.frameIntervalMs) ?? 16.67,
    }));
  }
  const out: FrameBreakdownSample[] = [];
  const n = samples.length;
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor((i * n) / maxPoints);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / maxPoints));
    let frameCount = 0;
    let jankCount = 0;
    let slowCount = 0;
    let p90Weighted = 0;
    let p90Simple = 0;
    let maxTotalMs = 0;
    let count = 0;
    const stageWeighted: Record<FrameStage, number> = {
      input: 0,
      animation: 0,
      layout: 0,
      draw: 0,
      sync: 0,
      command: 0,
      swap: 0,
      delay: 0,
      gpu: 0,
    };
    const stageSimple: Record<FrameStage, number> = { ...stageWeighted };
    const screenFrames = new Map<string | null, number>();
    let last = samples[start]!;

    for (let j = start; j < end && j < n; j += 1) {
      const s = samples[j]!;
      last = s;
      count += 1;
      frameCount += s.frameCount;
      jankCount += s.jankCount;
      slowCount += Math.max(s.slowCount, s.jankCount);
      p90Weighted += s.p90TotalMs * s.frameCount;
      p90Simple += s.p90TotalMs;
      if (s.maxTotalMs > maxTotalMs) maxTotalMs = s.maxTotalMs;
      const screenKey = s.screen === null ? null : safeTruncate(s.screen, 256);
      screenFrames.set(screenKey, (screenFrames.get(screenKey) ?? 0) + Math.max(1, s.frameCount));
      for (const stage of FRAME_STAGES) {
        const val = Number.isFinite(s.meanStageMs[stage]) ? Math.max(0, s.meanStageMs[stage]) : 0;
        stageWeighted[stage] += val * s.frameCount;
        stageSimple[stage] += val;
      }
    }

    let dominantScreen: string | null = last.screen === null ? null : safeTruncate(last.screen, 256);
    let dominantWeight = -1;
    for (const [screenKey, weight] of screenFrames) {
      if (weight > dominantWeight) {
        dominantWeight = weight;
        dominantScreen = screenKey;
      }
    }

    const denom = frameCount > 0 ? frameCount : count;
    const meanStageMs = {} as Record<FrameStage, number>;
    for (const stage of FRAME_STAGES) {
      meanStageMs[stage] =
        round(clampNonNeg((frameCount > 0 ? stageWeighted[stage] : stageSimple[stage]) / denom), 2) ?? 0;
    }

    out.push({
      ts: Math.max(0, last.ts),
      screen: dominantScreen,
      frameCount,
      jankCount,
      slowCount,
      meanStageMs,
      p90TotalMs: round(clampDuration((frameCount > 0 ? p90Weighted : p90Simple) / denom), 2) ?? 0,
      maxTotalMs: round(clampDuration(maxTotalMs), 2) ?? 0,
      frameIntervalMs: clampVsync(last.frameIntervalMs) ?? 16.67,
    });
  }
  return out;
}

function downsampleCpu(samples: readonly CpuSample[], maxPoints: number): CpuSample[] {
  if (samples.length <= maxPoints) {
    return samples.map((s) => ({
      ts: Math.max(0, s.ts),
      percent: clampPercent(s.percent),
      percentSingleCore: Math.max(0, Math.min(100_000, s.percentSingleCore)),
      threads: Math.max(0, Math.trunc(s.threads)),
    }));
  }
  const out: CpuSample[] = [];
  const n = samples.length;
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor((i * n) / maxPoints);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / maxPoints));
    let pct = 0;
    let single = 0;
    let threads = 0;
    let count = 0;
    let last = samples[start]!;
    for (let j = start; j < end && j < n; j += 1) {
      const s = samples[j]!;
      last = s;
      count += 1;
      pct += s.percent;
      single += s.percentSingleCore;
      threads += s.threads;
    }
    out.push({
      ts: Math.max(0, last.ts),
      percent: round(clampPercent(pct / count), 2) ?? 0,
      percentSingleCore: round(Math.max(0, Math.min(100_000, single / count)), 2) ?? 0,
      threads: Math.max(0, Math.round(threads / count)),
    });
  }
  return out;
}

function downsampleMemory(samples: readonly MemorySample[], maxPoints: number): MemorySample[] {
  if (samples.length <= maxPoints) {
    return samples.map((s) => ({
      ts: Math.max(0, s.ts),
      totalPssKb: clampNonNeg(s.totalPssKb),
      javaHeapKb: clampNonNeg(s.javaHeapKb),
      nativeHeapKb: clampNonNeg(s.nativeHeapKb),
      codeKb: clampNonNeg(s.codeKb),
      stackKb: clampNonNeg(s.stackKb),
      graphicsKb: clampNonNeg(s.graphicsKb),
      privateOtherKb: clampNonNeg(s.privateOtherKb),
      systemKb: clampNonNeg(s.systemKb),
    }));
  }
  const out: MemorySample[] = [];
  const n = samples.length;
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor((i * n) / maxPoints);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / maxPoints));
    let totalPssKb = 0;
    let javaHeapKb = 0;
    let nativeHeapKb = 0;
    let codeKb = 0;
    let stackKb = 0;
    let graphicsKb = 0;
    let privateOtherKb = 0;
    let systemKb = 0;
    let count = 0;
    let last = samples[start]!;
    for (let j = start; j < end && j < n; j += 1) {
      const s = samples[j]!;
      last = s;
      count += 1;
      totalPssKb += s.totalPssKb;
      javaHeapKb += s.javaHeapKb;
      nativeHeapKb += s.nativeHeapKb;
      codeKb += s.codeKb;
      stackKb += s.stackKb;
      graphicsKb += s.graphicsKb;
      privateOtherKb += s.privateOtherKb;
      systemKb += s.systemKb;
    }
    out.push({
      ts: Math.max(0, last.ts),
      totalPssKb: Math.round(clampNonNeg(totalPssKb / count)),
      javaHeapKb: Math.round(clampNonNeg(javaHeapKb / count)),
      nativeHeapKb: Math.round(clampNonNeg(nativeHeapKb / count)),
      codeKb: Math.round(clampNonNeg(codeKb / count)),
      stackKb: Math.round(clampNonNeg(stackKb / count)),
      graphicsKb: Math.round(clampNonNeg(graphicsKb / count)),
      privateOtherKb: Math.round(clampNonNeg(privateOtherKb / count)),
      systemKb: Math.round(clampNonNeg(systemKb / count)),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aggregates: byLibrary, byScreen, bottlenecks, KPIs, startup
// ---------------------------------------------------------------------------

function mergeIntervalUnionNs(intervals: readonly { start: bigint; end: bigint }[]): bigint {
  if (intervals.length === 0) return 0n;
  const sorted = [...intervals].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  let total = 0n;
  let curStart = sorted[0]!.start;
  let curEnd = sorted[0]!.end;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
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

function buildLibraryAttribution(
  allSpans: readonly StoredSpan[],
  selfNsBySeqId: ReadonlyMap<number, bigint>,
  redactedHttp: readonly ReportHttpSummary[],
  visitScreenById: ReadonlyMap<number, string>,
  packageName: string | null,
): {
  rows: ReportLibraryAttributionRow[];
  mainThreadSelfMs: number | null;
  thirdPartyMainThreadSelfMs: number | null;
  thirdPartyMainThreadSharePercent: number | null;
} {
  interface LibAcc {
    meta: SnapshotLibraryEntry;
    mainThreadSelfNs: bigint;
    mainThreadInclusiveMs: number;
    spanCount: number;
    asyncIntervalsByLink: Map<number, { start: bigint; end: bigint }[]>;
    httpCount: number;
    httpErrorCount: number;
    httpFailedCount: number;
    httpTotalDurationMs: number;
    httpTotalBytes: number;
    dbQueryCount: number;
    dbTotalMs: number;
    inflateCount: number;
    inflateMs: number;
    screens: Set<string>;
  }

  const byLib = new Map<string, LibAcc>();
  const getAcc = (rawLib: string | undefined): LibAcc => {
    const key = rawLib !== undefined && rawLib.length > 0 ? safeTruncate(rawLib, 256) : APP_LIBRARY_LABEL;
    let acc = byLib.get(key);
    if (!acc) {
      acc = {
        meta: classifySnapshotLibrary(key, packageName),
        mainThreadSelfNs: 0n,
        mainThreadInclusiveMs: 0,
        spanCount: 0,
        asyncIntervalsByLink: new Map(),
        httpCount: 0,
        httpErrorCount: 0,
        httpFailedCount: 0,
        httpTotalDurationMs: 0,
        httpTotalBytes: 0,
        dbQueryCount: 0,
        dbTotalMs: 0,
        inflateCount: 0,
        inflateMs: 0,
        screens: new Set(),
      };
      byLib.set(key, acc);
    }
    return acc;
  };

  let totalMainSelfNs = 0n;
  let thirdPartyMainSelfNs = 0n;
  let hasMainSyncSpan = false;

  for (const span of allSpans) {
    const acc = getAcc(span.lib);
    acc.spanCount += 1;
    if (span.visitId !== null) {
      const screenName = visitScreenById.get(span.visitId);
      if (screenName) acc.screens.add(screenName);
    }

    const asyncSpan = isAsyncSpan(span);
    if (span.thread === 'main' && !asyncSpan) {
      hasMainSyncSpan = true;
      const selfNs = selfNsBySeqId.get(span.seqId) ?? BigInt(span.durNs);
      acc.mainThreadSelfNs += selfNs;
      acc.mainThreadInclusiveMs += span.durationMs;
      totalMainSelfNs += selfNs;
      if (acc.meta.thirdParty) thirdPartyMainSelfNs += selfNs;
    } else if (asyncSpan) {
      const start = BigInt(span.startNs);
      const dur = BigInt(span.durNs);
      if (dur > 0n) {
        let list = acc.asyncIntervalsByLink.get(span.linkId);
        if (!list) {
          list = [];
          acc.asyncIntervalsByLink.set(span.linkId, list);
        }
        list.push({ start, end: start + dur });
      }
    }

    if (span.kind === 'db') {
      acc.dbQueryCount += 1;
      acc.dbTotalMs += span.durationMs;
    } else if (span.kind === 'inflate') {
      acc.inflateCount += 1;
      acc.inflateMs += span.durationMs;
    }
  }

  for (const ex of redactedHttp) {
    const acc = getAcc(ex.lib);
    acc.httpCount += 1;
    if (ex.state === 'failed') acc.httpFailedCount += 1;
    if (ex.status !== null && ex.status >= 400) acc.httpErrorCount += 1;
    if (ex.durationMs !== null) acc.httpTotalDurationMs += ex.durationMs;
    acc.httpTotalBytes += (ex.requestSize ?? 0) + (ex.responseSize ?? 0);
    if (ex.screen) acc.screens.add(ex.screen);
  }

  const totalMainSelfMs = nsToMs(totalMainSelfNs);
  const thirdPartyMainSelfMs = nsToMs(thirdPartyMainSelfNs);

  const rows: ReportLibraryAttributionRow[] = [...byLib.values()]
    .map((acc) => {
      const selfMs = nsToMs(acc.mainThreadSelfNs);
      let asyncWallNs = 0n;
      for (const intervals of acc.asyncIntervalsByLink.values()) {
        asyncWallNs += mergeIntervalUnionNs(intervals);
      }
      const sharePercent = totalMainSelfMs > 0 ? clampPercent((selfMs / totalMainSelfMs) * 100) : 0;
      return {
        lib: acc.meta.lib,
        displayName: acc.meta.displayName,
        kind: acc.meta.kind,
        thirdParty: acc.meta.thirdParty,
        mainThreadSelfMs: round(clampNonNeg(selfMs), 2) ?? 0,
        sharePercent: round(sharePercent, 2) ?? 0,
        mainThreadInclusiveMs: round(clampNonNeg(acc.mainThreadInclusiveMs), 2) ?? 0,
        spanCount: acc.spanCount,
        asyncWallMs: round(clampNonNeg(nsToMs(asyncWallNs)), 2) ?? 0,
        httpCount: acc.httpCount,
        httpErrorCount: acc.httpErrorCount,
        httpFailedCount: acc.httpFailedCount,
        httpTotalDurationMs: round(clampNonNeg(acc.httpTotalDurationMs), 2) ?? 0,
        httpTotalBytes: Math.max(0, Math.trunc(acc.httpTotalBytes)),
        dbQueryCount: acc.dbQueryCount,
        dbTotalMs: round(clampNonNeg(acc.dbTotalMs), 2) ?? 0,
        inflateCount: acc.inflateCount,
        inflateMs: round(clampNonNeg(acc.inflateMs), 2) ?? 0,
        screens: [...acc.screens].slice(0, MAX_REPORT_SCREEN_SCORECARD_ROWS),
      };
    })
    .sort(
      (a, b) =>
        b.mainThreadSelfMs - a.mainThreadSelfMs ||
        b.httpTotalDurationMs - a.httpTotalDurationMs ||
        b.spanCount - a.spanCount ||
        a.lib.localeCompare(b.lib),
    )
    .slice(0, MAX_REPORT_LIBRARY_ATTRIBUTION_ROWS);

  return {
    rows,
    mainThreadSelfMs: hasMainSyncSpan ? round(clampNonNeg(totalMainSelfMs), 2) : null,
    thirdPartyMainThreadSelfMs: hasMainSyncSpan ? round(clampNonNeg(thirdPartyMainSelfMs), 2) : null,
    thirdPartyMainThreadSharePercent:
      hasMainSyncSpan && totalMainSelfMs > 0
        ? round(clampPercent((thirdPartyMainSelfMs / totalMainSelfMs) * 100), 2)
        : hasMainSyncSpan
          ? 0
          : null,
  };
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function buildScreenScorecard(
  visits: readonly ReportVisitEntry[],
  breakdown: readonly FrameBreakdownSample[],
  viewTrees: readonly ViewTreeSample[],
  stalls: readonly StallSample[],
  inflates: readonly InflateSample[],
): ReportScreenScorecardRow[] {
  interface ScreenAcc {
    key: string;
    name: string;
    className: string | null;
    kind: ScreenRef['kind'] | null;
    visitCount: number;
    totalDurationMs: number;
    ttrValues: number[];
    renderedFrames: number;
    jankFrames: number;
    slowFrames: number;
    p90Weighted: { value: number; weight: number }[];
    worstP90Ms: number | null;
    stageTotals: Record<FrameStage, number>;
    stageFrames: number;
    stallCount: number;
    blockedMs: number;
    inflateCount: number;
    inflateMs: number;
    httpCount: number;
    httpErrorCount: number;
    httpFailedCount: number;
    dbQueryCount: number;
    dbTotalMs: number;
    mainThreadSelfMs: number;
    hasMainSelf: boolean;
    thirdPartyMainThreadSelfMs: number;
    maxViewCount: number | null;
    maxViewDepth: number | null;
  }

  const groups = new Map<string, ScreenAcc>();
  const screenNamesCovered = new Set<string>();

  for (const visit of visits) {
    const key = safeTruncate(`${visit.screen.kind}:${visit.screen.className}:${visit.screen.name}`, 512);
    screenNamesCovered.add(visit.screen.name);
    screenNamesCovered.add(visit.screen.className);
    let acc = groups.get(key);
    if (!acc) {
      acc = {
        key,
        name: safeTruncate(visit.screen.name, 256) || 'Screen',
        className: safeTruncate(visit.screen.className, 256),
        kind: visit.screen.kind,
        visitCount: 0,
        totalDurationMs: 0,
        ttrValues: [],
        renderedFrames: 0,
        jankFrames: 0,
        slowFrames: 0,
        p90Weighted: [],
        worstP90Ms: null,
        stageTotals: {
          input: 0,
          animation: 0,
          layout: 0,
          draw: 0,
          sync: 0,
          command: 0,
          swap: 0,
          delay: 0,
          gpu: 0,
        },
        stageFrames: 0,
        stallCount: 0,
        blockedMs: 0,
        inflateCount: 0,
        inflateMs: 0,
        httpCount: 0,
        httpErrorCount: 0,
        httpFailedCount: 0,
        dbQueryCount: 0,
        dbTotalMs: 0,
        mainThreadSelfMs: 0,
        hasMainSelf: false,
        thirdPartyMainThreadSelfMs: 0,
        maxViewCount: null,
        maxViewDepth: null,
      };
      groups.set(key, acc);
    }

    const s = visit.summary;
    acc.visitCount += 1;
    acc.totalDurationMs += visit.durationMs;
    if (s.timeToReady.ms !== null) acc.ttrValues.push(s.timeToReady.ms);
    acc.renderedFrames += s.jank.totalFrames;
    acc.jankFrames += s.jank.jankFrames ?? 0;
    acc.slowFrames += s.jank.slowFrames ?? s.jank.jankFrames ?? 0;
    acc.stallCount += s.mainThreadBlocked.stallCount;
    acc.blockedMs += s.mainThreadBlocked.blockedMs;
    acc.inflateCount += s.inflation.count;
    acc.inflateMs += s.inflation.totalMs;
    acc.httpCount += s.network.requestCount;
    acc.httpErrorCount += s.network.errorStatusCount;
    acc.httpFailedCount += s.network.failedCount;
    acc.dbQueryCount += s.db.queryCount;
    acc.dbTotalMs += s.db.totalMs;
    if (s.topLibraries.available) {
      acc.hasMainSelf = true;
      acc.mainThreadSelfMs += s.topLibraries.totalMainThreadSelfMs;
      for (const lib of s.topLibraries.libraries) {
        if (lib.thirdParty) acc.thirdPartyMainThreadSelfMs += lib.selfMs;
      }
    }
  }

  // Enrich breakdown p90/stages and view-tree bounds for each visit-derived screen group.
  const screenBreakdownRows = aggregateScreens(breakdown, -Infinity, Infinity);
  const breakdownByName = new Map(
    screenBreakdownRows.filter((row) => row.name !== null).map((row) => [row.name!, row]),
  );

  for (const acc of groups.values()) {
    const bd =
      breakdownByName.get(acc.name) ?? (acc.className ? breakdownByName.get(acc.className) : undefined);
    if (bd) {
      if (bd.typicalP90Ms !== null) {
        acc.p90Weighted.push({ value: bd.typicalP90Ms, weight: bd.frames });
      }
      acc.worstP90Ms = bd.worstP90Ms > 0 ? bd.worstP90Ms : acc.worstP90Ms;
      for (const stage of FRAME_STAGES) {
        acc.stageTotals[stage] += bd.stageMs[stage] * bd.frames;
      }
      acc.stageFrames += bd.frames;
    }
    for (const vt of viewTrees) {
      if (vt.screen === acc.name || (acc.className !== null && vt.screen === acc.className)) {
        acc.maxViewCount = acc.maxViewCount === null ? vt.views : Math.max(acc.maxViewCount, vt.views);
        acc.maxViewDepth = acc.maxViewDepth === null ? vt.maxDepth : Math.max(acc.maxViewDepth, vt.maxDepth);
      }
    }
  }

  // Legacy breakdown-only rows when breakdown samples exist for screens without visit records.
  for (const bd of screenBreakdownRows) {
    if (bd.name === null || screenNamesCovered.has(bd.name)) continue;
    const key = safeTruncate(bd.name, 512) || 'Screen';
    let stallCount = 0;
    let blockedMs = 0;
    for (const stall of stalls) {
      if (!stall.debugger && stall.screen === bd.name) {
        stallCount += 1;
        blockedMs += stall.durationMs;
      }
    }
    let inflateCount = 0;
    let inflateMs = 0;
    for (const inf of inflates) {
      if (!inf.nested && inf.screen === bd.name) {
        inflateCount += inf.count;
        inflateMs += inf.totalMs;
      }
    }
    let maxViewCount: number | null = null;
    let maxViewDepth: number | null = null;
    for (const vt of viewTrees) {
      if (vt.screen === bd.name) {
        maxViewCount = maxViewCount === null ? vt.views : Math.max(maxViewCount, vt.views);
        maxViewDepth = maxViewDepth === null ? vt.maxDepth : Math.max(maxViewDepth, vt.maxDepth);
      }
    }
    groups.set(key, {
      key,
      name: safeTruncate(bd.name, 256) || 'Screen',
      className: null,
      kind: null,
      visitCount: 0,
      totalDurationMs: 0,
      ttrValues: [],
      renderedFrames: bd.frames,
      jankFrames: bd.jankFrames,
      slowFrames: bd.slowFrames,
      p90Weighted: bd.typicalP90Ms !== null ? [{ value: bd.typicalP90Ms, weight: bd.frames }] : [],
      worstP90Ms: bd.worstP90Ms > 0 ? bd.worstP90Ms : null,
      stageTotals: Object.fromEntries(
        FRAME_STAGES.map((stage) => [stage, bd.stageMs[stage] * bd.frames]),
      ) as Record<FrameStage, number>,
      stageFrames: bd.frames,
      stallCount,
      blockedMs,
      inflateCount,
      inflateMs,
      httpCount: 0,
      httpErrorCount: 0,
      httpFailedCount: 0,
      dbQueryCount: 0,
      dbTotalMs: 0,
      mainThreadSelfMs: 0,
      hasMainSelf: false,
      thirdPartyMainThreadSelfMs: 0,
      maxViewCount,
      maxViewDepth,
    });
  }

  return [...groups.values()]
    .map((acc): ReportScreenScorecardRow => {
      const stageMs = Object.fromEntries(
        FRAME_STAGES.map((stage) => [
          stage,
          acc.stageFrames > 0 ? acc.stageTotals[stage] / acc.stageFrames : 0,
        ]),
      ) as Record<FrameStage, number>;
      const dom = dominantStage(stageMs);
      const jankPct =
        acc.renderedFrames > 0 ? clampPercent((acc.jankFrames / acc.renderedFrames) * 100) : null;
      const slowPct =
        acc.renderedFrames > 0 ? clampPercent((acc.slowFrames / acc.renderedFrames) * 100) : null;
      const medTtr = medianOf(acc.ttrValues);
      const maxTtr = acc.ttrValues.length > 0 ? Math.max(...acc.ttrValues) : null;
      return {
        key: acc.key,
        name: acc.name,
        className: acc.className,
        kind: acc.kind,
        visitCount: acc.visitCount,
        totalDurationMs: round(clampNonNeg(acc.totalDurationMs), 2) ?? 0,
        medianTimeToReadyMs: medTtr === null ? null : round(clampDuration(medTtr), 2),
        maxTimeToReadyMs: maxTtr === null ? null : round(clampDuration(maxTtr), 2),
        renderedFrames: acc.renderedFrames,
        jankFrames: acc.jankFrames,
        slowFrames: acc.slowFrames,
        jankPercent: jankPct === null ? null : round(jankPct, 2),
        slowPercent: slowPct === null ? null : round(slowPct, 2),
        typicalP90Ms:
          acc.p90Weighted.length > 0
            ? round(clampNullableDuration(weightedMedian(acc.p90Weighted)), 2)
            : null,
        worstP90Ms: acc.worstP90Ms === null ? null : round(clampDuration(acc.worstP90Ms), 2),
        dominantStage: dom ? { stage: dom.stage, ms: round(clampNonNeg(dom.ms), 2) ?? 0 } : null,
        stallCount: acc.stallCount,
        blockedMs: round(clampNonNeg(acc.blockedMs), 2) ?? 0,
        inflateCount: acc.inflateCount,
        inflateMs: round(clampNonNeg(acc.inflateMs), 2) ?? 0,
        httpCount: acc.httpCount,
        httpErrorCount: acc.httpErrorCount,
        httpFailedCount: acc.httpFailedCount,
        dbQueryCount: acc.dbQueryCount,
        dbTotalMs: round(clampNonNeg(acc.dbTotalMs), 2) ?? 0,
        mainThreadSelfMs: acc.hasMainSelf ? round(clampNonNeg(acc.mainThreadSelfMs), 2) : null,
        thirdPartyMainThreadSelfMs: acc.hasMainSelf
          ? round(clampNonNeg(acc.thirdPartyMainThreadSelfMs), 2)
          : null,
        maxViewCount: acc.maxViewCount,
        maxViewDepth: acc.maxViewDepth,
      };
    })
    .sort(
      (a, b) =>
        (b.blockedMs ?? 0) - (a.blockedMs ?? 0) ||
        (b.jankPercent ?? -1) - (a.jankPercent ?? -1) ||
        b.totalDurationMs - a.totalDurationMs ||
        a.name.localeCompare(b.name),
    )
    .slice(0, MAX_REPORT_SCREEN_SCORECARD_ROWS);
}

function mapFindingCategory(category: FindingCategory): ReportBottleneckCategory | null {
  switch (category) {
    case 'jank':
      return 'jank';
    case 'main_thread_blocked':
      return 'main_thread_blocked';
    case 'time_to_ready':
      return 'time_to_ready';
    case 'inflation':
      return 'inflation';
    case 'network':
      return 'network';
    case 'db':
      return 'db';
    case 'gc':
      return 'gc';
    case 'top_libraries':
      return 'third_party_sdk';
    case 'async_work':
    case 'background_work':
      return null;
  }
}

const SEVERITY_RANK: Readonly<Record<ReportBottleneck['severity'], number>> = {
  critical: 3,
  warning: 2,
  info: 1,
};

function buildBottlenecks(
  visits: readonly ReportVisitEntry[],
  kpis: ReportKpis,
  byLibrary: readonly ReportLibraryAttributionRow[],
  crashes: readonly ReportCrashSummary[],
  snapshot: Snapshot,
): ReportBottleneck[] {
  const findings: ReportBottleneck[] = [];
  const seenIds = new Set<string>();
  const push = (item: ReportBottleneck) => {
    const id = safeTruncate(item.id, 128);
    if (seenIds.has(id)) return;
    seenIds.add(id);
    findings.push({
      ...item,
      id,
      title: safeTruncate(item.title, 256) || 'Finding',
      detail: safeTruncate(item.detail, 1024),
      ...(item.screen !== undefined
        ? { screen: item.screen === null ? null : safeTruncate(item.screen, 256) }
        : {}),
      ...(item.lib !== undefined ? { lib: item.lib === null ? null : safeTruncate(item.lib, 256) } : {}),
    });
  };

  if (crashes.length > 0) {
    const first = crashes[0]!;
    push({
      id: 'session:crashes',
      severity: 'critical',
      category: 'crash',
      title: `${crashes.length} app crash${crashes.length === 1 ? '' : 'es'} recorded`,
      detail: `${first.exception ?? first.kind}: ${first.message ?? 'see Crashes stream'}`,
      confidence: 'measured',
      sources: ['heuristic'],
      impactValue: crashes.length,
      impactUnit: 'count',
    });
  }

  const txFailures = snapshot.transactionFailures ?? [];
  if (txFailures.length > 0) {
    push({
      id: 'session:transaction-too-large',
      severity: 'critical',
      category: 'saved_state',
      title: `${txFailures.length} TransactionTooLargeException failure${txFailures.length === 1 ? '' : 's'}`,
      detail: `Largest saved-state parcel observed: ${kpis.maxSavedStateBytes ?? 0} bytes.`,
      confidence: 'measured',
      sources: ['heuristic'],
      impactValue: txFailures.length,
      impactUnit: 'count',
    });
  }

  if (kpis.coldStartTtidMedianMs !== null && kpis.coldStartTtidMedianMs >= 1000) {
    push({
      id: 'session:slow-cold-start',
      severity: kpis.coldStartTtidMedianMs >= 2500 ? 'critical' : 'warning',
      category: 'startup',
      title: `Slow cold startup (median TTID ${Math.round(kpis.coldStartTtidMedianMs)} ms)`,
      detail:
        kpis.coldStartTtfdMedianMs !== null
          ? `Median cold TTID ${Math.round(kpis.coldStartTtidMedianMs)} ms, TTFD ${Math.round(kpis.coldStartTtfdMedianMs)} ms.`
          : `Median cold TTID ${Math.round(kpis.coldStartTtidMedianMs)} ms.`,
      confidence: 'measured',
      sources: ['heuristic'],
      impactValue: round(kpis.coldStartTtidMedianMs, 1),
      impactUnit: 'ms',
    });
  }

  const topThirdParty = byLibrary.find((row) => row.thirdParty && row.mainThreadSelfMs >= 50);
  if (
    topThirdParty &&
    kpis.thirdPartyMainThreadSharePercent !== null &&
    kpis.thirdPartyMainThreadSharePercent >= 25
  ) {
    push({
      id: `lib:${topThirdParty.lib}`,
      severity: kpis.thirdPartyMainThreadSharePercent >= 50 ? 'critical' : 'warning',
      category: 'third_party_sdk',
      title: `Third-party SDK ${topThirdParty.displayName} used ${Math.round(topThirdParty.mainThreadSelfMs)} ms on main thread`,
      detail: `Third-party libraries accounted for ${kpis.thirdPartyMainThreadSharePercent}% of synchronous main-thread span self time.`,
      confidence: 'measured',
      sources: ['sdk_spans'],
      lib: topThirdParty.lib,
      impactValue: topThirdParty.mainThreadSelfMs,
      impactUnit: 'ms',
    });
  }

  for (const visit of visits) {
    for (const finding of visit.summary.findings) {
      if (finding.severity === 'info') continue;
      const mapped = mapFindingCategory(finding.category);
      if (!mapped) continue;
      const sources: SummarySource[] = finding.sources.length > 0 ? [...finding.sources] : ['heuristic'];
      let impactValue: number | null = null;
      let impactUnit: ReportBottleneck['impactUnit'] = null;
      if (mapped === 'main_thread_blocked') {
        impactValue = visit.summary.mainThreadBlocked.blockedMs;
        impactUnit = 'ms';
      } else if (mapped === 'jank') {
        impactValue = visit.summary.jank.appJankPercent ?? visit.summary.jank.jankPercent;
        impactUnit = 'percent';
      } else if (mapped === 'time_to_ready') {
        impactValue = visit.summary.timeToReady.ms;
        impactUnit = 'ms';
      } else if (mapped === 'inflation') {
        impactValue = visit.summary.inflation.totalMs;
        impactUnit = 'ms';
      } else if (mapped === 'db') {
        impactValue = visit.summary.db.totalMs;
        impactUnit = 'ms';
      } else if (mapped === 'gc') {
        impactValue = visit.summary.gc.totalMs;
        impactUnit = 'ms';
      } else if (mapped === 'network') {
        impactValue = visit.summary.network.failedCount + visit.summary.network.errorStatusCount;
        impactUnit = 'count';
      }

      push({
        id: `visit:${visit.id}:${finding.category}`,
        severity: finding.severity,
        category: mapped,
        title: `${visit.screen.name}: ${finding.headline}`,
        detail: finding.notes.length > 0 ? finding.notes.join(' ') : finding.headline,
        confidence: finding.confidence,
        sources,
        screen: visit.screen.name,
        visitId: visit.id,
        impactValue: impactValue === null ? null : round(clampNonNeg(impactValue), 2),
        impactUnit,
      });
    }
  }

  if (kpis.strictModeCount > 0) {
    push({
      id: 'session:strict-mode',
      severity: kpis.strictModeCount >= 10 ? 'warning' : 'info',
      category: 'strict_mode',
      title: `${kpis.strictModeCount} StrictMode violation${kpis.strictModeCount === 1 ? '' : 's'} detected`,
      detail: 'Inspect StrictMode samples for main-thread disk I/O or leaked closables.',
      confidence: 'measured',
      sources: ['heuristic'],
      impactValue: kpis.strictModeCount,
      impactUnit: 'count',
    });
  }

  return findings
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
        (b.impactValue ?? 0) - (a.impactValue ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, MAX_REPORT_BOTTLENECKS);
}

function sanitizeStartupTypeSummary(summary: StartupTypeSummary): StartupTypeSummary {
  return {
    type: summary.type,
    count: Math.max(0, Math.trunc(summary.count)),
    latestTtidMs: clampStartupMs(summary.latestTtidMs),
    minTtidMs: clampStartupMs(summary.minTtidMs),
    medianTtidMs: clampStartupMs(summary.medianTtidMs),
    maxTtidMs: clampStartupMs(summary.maxTtidMs),
    latestTtfdMs: clampNullableDuration(summary.latestTtfdMs),
    medianTtfdMs: clampNullableDuration(summary.medianTtfdMs),
  };
}

function sanitizeStartupSourceSummary(summary: StartupSourceSummary): StartupSourceSummary {
  return {
    cold: sanitizeStartupTypeSummary(summary.cold),
    warm: sanitizeStartupTypeSummary(summary.warm),
    hot: sanitizeStartupTypeSummary(summary.hot),
    unknown: sanitizeStartupTypeSummary(summary.unknown),
  };
}

function sanitizeAppStartupRun(run: AppStartupRun): AppStartupRun {
  return {
    ...run,
    ts: Math.max(0, run.ts),
    displayedTs: run.displayedTs === null ? null : Math.max(0, run.displayedTs),
    fullyDrawnTs: run.fullyDrawnTs === null ? null : Math.max(0, run.fullyDrawnTs),
    activity: run.activity === null ? null : safeTruncate(run.activity, 256),
    ttidMs: clampStartupMs(run.ttidMs),
    ttfdMs: clampNullableDuration(run.ttfdMs),
    amStart: run.amStart
      ? {
          launchState: run.amStart.launchState,
          thisTimeMs: clampStartupMs(run.amStart.thisTimeMs),
          totalTimeMs: clampStartupMs(run.amStart.totalTimeMs),
          waitTimeMs: clampStartupMs(run.amStart.waitTimeMs),
        }
      : null,
    ...(run.amWindow !== undefined
      ? {
          amWindow:
            run.amWindow === null
              ? null
              : { before: Math.max(0, run.amWindow.before), after: Math.max(0, run.amWindow.after) },
        }
      : {}),
    displayedMs: clampStartupMs(run.displayedMs),
    displayedTotalMs: clampStartupMs(run.displayedTotalMs),
    fullyDrawnLogMs: clampNullableDuration(run.fullyDrawnLogMs),
    phases: run.phases.map((p) => ({
      kind: p.kind,
      startMs: clampStartupMs(p.startMs) ?? 0,
      durationMs: clampStartupMs(p.durationMs) ?? 0,
    })),
    milestones: run.milestones.map((m) => ({
      name: safeTruncate(m.name, 128) || 'milestone',
      offsetMs: clampStartupMs(m.offsetMs) ?? 0,
    })),
  };
}

// ---------------------------------------------------------------------------
// Perfetto helpers
// ---------------------------------------------------------------------------

function resolvePerfettoForVisit(
  deps: {
    sessions: Pick<ReportBuilderSessions, 'getSessionState' | 'getClockAnchor' | 'getClockOffsetMs'>;
    systemTrace?: Pick<AgentSystemTrace, 'listCaptures'>;
  },
  visit: ScreenVisitRecord,
  nowTs: number,
): MergedVisitPerfetto | null {
  const captures = deps.systemTrace?.listCaptures();
  if (!captures || captures.length === 0) return null;
  const session = deps.sessions.getSessionState();
  return mergePerfettoForVisit({
    visit,
    nowTs,
    captures,
    sessionSerial: session.serial,
    sessionPackageName: session.packageName,
    sessionPid: session.pid,
    clockAnchor: deps.sessions.getClockAnchor?.() ?? null,
    clockOffsetMs: deps.sessions.getClockOffsetMs?.() ?? 0,
  });
}

function stripExportUrl(timeline: MergedVisitPerfetto['timeline']): ReportVisitPerfetto {
  const { exportUrl: _omit, ...persisted } = timeline;
  return persisted;
}

// ---------------------------------------------------------------------------
// Live per-visit flame builder (`GET /api/screens/visits/:id/flame`)
// ---------------------------------------------------------------------------

/**
 * Builds the unified `VisitFlameResponse` payload for `GET /api/screens/visits/:id/flame`
 * (up to `MAX_REPORT_VISIT_SPANS` = 5,000 compact interned spans with `storageRead` gating).
 */
export function buildVisitFlameResponse(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
): VisitFlameResponse {
  const snapshot = deps.sessions.getSnapshot();
  const session = deps.sessions.getSessionState();
  const isLive = session.status === 'running' || session.status === 'waiting_for_process';
  const latest = latestTimestamp(snapshot);
  const nowTs = Math.max(visit.start, isLive ? deps.now() : latest > 0 ? latest : deps.now());

  const allSpans = deps.sessions.getSpans();
  const selfNsBySeqId = computeSelfNsBySeqId(allSpans);
  const rawVisitSpans = allSpans.filter((span) => span.visitId === visit.id);
  const sortedUnique = deduplicateVisitSpansById([...rawVisitSpans].sort(compareSpanKey));
  const totalSpans = sortedUnique.length;
  const keptSpans = sortedUnique.slice(0, MAX_REPORT_VISIT_SPANS);

  const tables = new SnapshotTableBuilder(session.packageName);
  const enterMono = parseMonoNs(visit.startMonoNs);
  const exitMono = parseMonoNs(visit.endMonoNs);
  const endTs = visit.end ?? nowTs;
  const visitDurationMs =
    enterMono !== null && exitMono !== null && exitMono >= enterMono
      ? nsToMs(exitMono - enterMono)
      : Math.max(0, endTs - visit.start);

  const compactSpans = keptSpans.map((span) =>
    compactSpan(span, visit, enterMono, selfNsBySeqId, tables, deps.storageRead),
  );
  const { threads, kinds } = collectThreadsAndKinds(sortedUnique);
  const methodStats = compactMethodStats(deps.sessions.getMethodStatsForVisit(visit.id), tables);

  const mergedPerfetto = resolvePerfettoForVisit(deps, visit, nowTs);
  const legacySdk = visit.sdkVisitId === null && visit.startMonoNs === null && totalSpans === 0;

  // Linked HTTP summaries referenced by returned spans (redacted, never headers/bodies).
  const httpById = new Map<number, HttpExchange>();
  for (const ex of snapshot.http ?? []) httpById.set(ex.id, ex);
  const linkedHttp: ReportHttpSummary[] = [];
  const seenHttpIds = new Set<number>();
  for (const span of keptSpans) {
    const httpId = span.ref?.http;
    if (httpId === undefined || seenHttpIds.has(httpId)) continue;
    seenHttpIds.add(httpId);
    const detail = deps.sessions.getHttpExchange(httpId);
    const summary = httpById.get(httpId) ?? detail;
    if (!summary) continue;
    linkedHttp.push(redactHttpExchange(summary, detail));
    if (linkedHttp.length >= MAX_REPORT_HTTP_SUMMARIES) break;
  }

  return {
    visit: {
      id: visit.id,
      sdkVisitId: visit.sdkVisitId,
      screen: {
        name: safeTruncate(visit.screen.name, 256) || 'Screen',
        className: safeTruncate(visit.screen.className, 256) || 'Screen',
        kind: visit.screen.kind,
      },
      enterTs: Math.max(0, visit.start),
      exitTs: visit.end === null ? null : Math.max(0, visit.end),
      enteredAt: iso(visit.start),
      exitedAt: visit.end === null ? null : iso(visit.end),
      enterMonoNs: visit.startMonoNs,
      exitMonoNs: visit.endMonoNs,
      durationMs: round(clampDuration(visitDurationMs), 2) ?? 0,
      ongoing: visit.end === null,
      approximate: visit.approximate,
      legacySdk,
    },
    ...(legacySdk
      ? {
          note: 'No protocol 16 spans recorded for this visit (flame timelines require SDK device protocol 16).',
        }
      : {}),
    totalSpans,
    returnedSpans: compactSpans.length,
    truncated: compactSpans.length < totalSpans,
    threads,
    kinds,
    tables: tables.toTables(),
    spans: compactSpans,
    ...(methodStats !== null ? { methodStats } : {}),
    ...(mergedPerfetto !== null ? { perfetto: mergedPerfetto.timeline } : {}),
    ...(linkedHttp.length > 0 ? { http: linkedHttp } : {}),
    dbLabelsAvailable: deps.storageRead,
    ...(!deps.storageRead ? { dbLabelsNote: DB_LABELS_HIDDEN_NOTE } : {}),
  };
}

// ---------------------------------------------------------------------------
// Main snapshot builder (`buildReportSnapshot`)
// ---------------------------------------------------------------------------

function hasAnyRetainedData(
  snapshot: Snapshot,
  visits: readonly ScreenVisitRecord[],
  spans: readonly StoredSpan[],
  crashes: readonly AppCrash[],
): boolean {
  return (
    snapshot.cpu.length > 0 ||
    snapshot.memory.length > 0 ||
    snapshot.frames.length > 0 ||
    (snapshot.breakdown?.length ?? 0) > 0 ||
    (snapshot.screens?.length ?? 0) > 0 ||
    snapshot.events.length > 0 ||
    (snapshot.stalls?.length ?? 0) > 0 ||
    (snapshot.strictMode?.length ?? 0) > 0 ||
    (snapshot.inflates?.length ?? 0) > 0 ||
    (snapshot.viewTrees?.length ?? 0) > 0 ||
    (snapshot.http?.length ?? 0) > 0 ||
    (snapshot.savedStates?.length ?? 0) > 0 ||
    (snapshot.transactionFailures?.length ?? 0) > 0 ||
    (snapshot.appStartups?.length ?? 0) > 0 ||
    visits.length > 0 ||
    spans.length > 0 ||
    crashes.length > 0
  );
}

function computeFrameSource(frames: readonly FrameSample[]): ReportFrameSource {
  let hasSdk = false;
  let hasGfx = false;
  for (const sample of frames) {
    if (sample.source === 'sdk') hasSdk = true;
    else hasGfx = true;
  }
  if (hasSdk && hasGfx) return 'mixed';
  if (hasSdk) return 'sdk';
  if (hasGfx) return 'gfxinfo';
  return 'none';
}

function buildVisitSummaryEnvironment(
  deps: ReportBuilderDeps,
  session: SessionState,
  deviceFacts: DeviceFacts | null,
  visit: ScreenVisitRecord,
  hasLinkSpans: boolean,
  methodStats: StoredMethodStats | null,
  perfettoApiLevel: number | null,
): SummaryEnvironment {
  const serial = session.serial;
  const isEmulator = serial !== null ? isEmulatorSerial(serial) : false;
  const emulatorRenderer =
    serial !== null
      ? (deps.emulators.getEmulators().find((candidate) => candidate.serial === serial)?.renderer ?? null)
      : null;

  let protocolVersion: number | null =
    session.sdk?.protocolVersion ?? deps.sessions.getLastSdkProtocolVersion();
  if (protocolVersion === null) {
    if (visit.sdkVisitId !== null || visit.startMonoNs !== null || hasLinkSpans || methodStats !== null) {
      protocolVersion = DEVICE_PROTOCOL_V16;
    } else if (deps.sessions.getSdkEverLinked() || visit.screen !== null) {
      protocolVersion = DEVICE_PROTOCOL_V16 - 1;
    }
  }

  return {
    apiLevel: deviceFacts?.apiLevel ?? session.sdk?.apiLevel ?? perfettoApiLevel ?? null,
    isEmulator,
    emulatorRenderer,
    packageName: session.packageName,
    protocolVersion,
  };
}

function computeWindowBounds(
  snapshot: Snapshot,
  visits: readonly ScreenVisitRecord[],
  spans: readonly StoredSpan[],
  crashes: readonly AppCrash[],
  sessionStartedAt: number | null,
  ongoingAtCapture: boolean,
  capturedAt: number,
): { windowStartTs: number; windowEndTs: number; durationMs: number } {
  let minTs = Infinity;
  let maxTs = 0;

  const note = (ts: number | null | undefined) => {
    if (ts === null || ts === undefined || !Number.isFinite(ts) || ts <= 0) return;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  };

  for (const s of snapshot.cpu) note(s.ts);
  for (const s of snapshot.memory) note(s.ts);
  for (const s of snapshot.frames) note(s.ts);
  for (const s of snapshot.breakdown ?? []) note(s.ts);
  for (const s of snapshot.events) note(s.ts);
  for (const s of snapshot.stalls ?? []) {
    note(s.ts);
    note(s.ts + s.durationMs);
  }
  for (const s of snapshot.strictMode ?? []) note(s.ts);
  for (const s of snapshot.inflates ?? []) note(s.ts);
  for (const s of snapshot.viewTrees ?? []) note(s.ts);
  for (const s of snapshot.http ?? []) {
    note(s.ts);
    note(s.endTs);
  }
  for (const s of snapshot.savedStates ?? []) note(s.ts);
  for (const s of snapshot.transactionFailures ?? []) note(s.ts);
  for (const s of snapshot.appStartups ?? []) {
    note(s.ts);
    note(s.displayedTs);
    note(s.fullyDrawnTs);
  }
  for (const s of snapshot.screens ?? []) {
    note(s.start);
    note(s.end);
  }
  for (const v of visits) {
    note(v.start);
    note(v.end);
  }
  for (const s of spans) {
    note(s.ts);
    note(s.endTs);
  }
  for (const c of crashes) note(c.ts);

  const windowEndTs = ongoingAtCapture
    ? Math.max(capturedAt, maxTs)
    : maxTs > 0
      ? maxTs
      : (sessionStartedAt ?? capturedAt);
  const windowStartTs =
    minTs < Infinity
      ? Math.min(minTs, windowEndTs)
      : sessionStartedAt !== null
        ? Math.min(sessionStartedAt, windowEndTs)
        : windowEndTs;
  const durationMs = round(clampDuration(windowEndTs - windowStartTs), 2) ?? 0;
  return {
    windowStartTs: Math.max(0, windowStartTs),
    windowEndTs: Math.max(0, windowEndTs),
    durationMs,
  };
}

/**
 * Builds an immutable, privacy-filtered, schema-compliant `ReportSnapshotV1` from the current (or
 * last stopped) profiling session. Throws `ReportNotAvailableError` when no session exists or when
 * post-stop 10-minute ring data has aged out.
 */
export function buildReportSnapshot(deps: ReportBuilderDeps, options: BuildReportOptions): ReportSnapshotV1 {
  const capturedAt = Math.max(1, Math.trunc(deps.now()));
  const session = deps.sessions.getSessionState();
  if (session.serial === null || session.packageName === null) {
    throw new ReportNotAvailableError(
      'No profiling session data is available. Start a profiling session first.',
    );
  }

  const ongoingAtCapture = session.status === 'running' || session.status === 'waiting_for_process';
  const rawSnapshot = deps.sessions.getSnapshot();
  const rawVisitsFromStore = deps.sessions.getScreenVisits();
  const allSpans = deps.sessions.getSpans();
  const rawCrashes = deps.sessions.getCrashes();

  if (!ongoingAtCapture && !hasAnyRetainedData(rawSnapshot, rawVisitsFromStore, allSpans, rawCrashes)) {
    throw new ReportNotAvailableError(
      'Profiling session data is no longer available (the 10-minute ring buffer has aged out).',
    );
  }

  const serverPermissions = deps.permissions();
  const effectiveStorageRead = serverPermissions.storageRead && options.storageRead;

  // 1. Redact full HTTP details BEFORE cutting URLs, and redact StrictMode/crashes BEFORE summarizing.
  const fullRedactedHttp: ReportHttpSummary[] = (rawSnapshot.http ?? []).map((exchange) => {
    const detail = deps.sessions.getHttpExchange(exchange.id);
    return redactHttpExchange(exchange, detail);
  });
  const fullRedactedStrictMode: StrictModeSample[] = (rawSnapshot.strictMode ?? []).map(
    redactStrictModeSample,
  );
  const fullRedactedCrashes: ReportCrashSummary[] = rawCrashes.map(redactCrashSummary);
  const sanitizedStartups: AppStartupRun[] = (rawSnapshot.appStartups ?? []).map(sanitizeAppStartupRun);

  const redactedSnapshot: Snapshot = {
    ...rawSnapshot,
    http: fullRedactedHttp,
    strictMode: fullRedactedStrictMode,
    appStartups: sanitizedStartups,
  };

  // 2. Build visits list (works for pre-v16 SDKs; fallback to non-null snapshot.screens only when visits is empty).
  let allVisits: ScreenVisitRecord[] = rawVisitsFromStore;
  if (allVisits.length === 0) {
    const nonNullScreens = (rawSnapshot.screens ?? []).filter(
      (s): s is ScreenSpan & { screen: ScreenRef } => s.screen !== null,
    );
    if (nonNullScreens.length > 0) {
      let synthId = 1;
      allVisits = nonNullScreens.map((span) => ({
        id: synthId++,
        sdkVisitId: null,
        linkId: null,
        screen: span.screen,
        start: span.start,
        end: span.end,
        startMonoNs: null,
        endMonoNs: null,
        approximate: true,
      }));
    }
  }

  const truncatedStreamsSet = new Set<ReportTruncatedStream>();
  const downsampledStreamsSet = new Set<ReportDownsampledStream>();
  const qualityNotes: string[] = [];

  const keptVisits =
    allVisits.length > MAX_REPORT_VISITS ? allVisits.slice(-MAX_REPORT_VISITS) : [...allVisits];
  if (allVisits.length > MAX_REPORT_VISITS) truncatedStreamsSet.add('visits');

  // 3. Partition spans by linkId and compute exact selfNs keyed by span.seqId.
  const selfNsBySeqId = computeSelfNsBySeqId(allSpans);

  const visitScreenById = new Map<number, string>();
  for (const visit of allVisits) visitScreenById.set(visit.id, visit.screen.name);

  // 4. Pre-bucket spans and redacted streams for all kept visits in O(S + N log V).
  const { windowStartTs, windowEndTs, durationMs } = computeWindowBounds(
    rawSnapshot,
    allVisits,
    allSpans,
    rawCrashes,
    session.startedAt,
    ongoingAtCapture,
    capturedAt,
  );
  const summaryNowTs = ongoingAtCapture ? capturedAt : windowEndTs;
  const batchIndex = buildVisitBuckets(
    keptVisits,
    allSpans,
    fullRedactedHttp,
    redactedSnapshot,
    summaryNowTs,
  );

  // 5. Build interned tables and per-visit entries (enforcing per-visit 5k, total 25k spans, and 512 KiB Perfetto cap).
  const tables = new SnapshotTableBuilder(session.packageName);
  const deviceFacts = deps.sessions.getDeviceFacts();
  const spanStats = deps.sessions.getSpanStoreStats();

  // Compute per-visit span budgets (newest visits keep full priority if total spans exceed MAX_REPORT_TOTAL_SPANS).
  const sortedSpansByVisit = new Map<number, StoredSpan[]>();
  let totalCandidateSpans = 0;
  for (const visit of keptVisits) {
    const bucket = batchIndex.buckets.get(visit.id);
    const uniqueSorted = deduplicateVisitSpansById([...(bucket?.visitSpans ?? [])].sort(compareSpanKey));
    sortedSpansByVisit.set(visit.id, uniqueSorted);
    totalCandidateSpans += Math.min(uniqueSorted.length, MAX_REPORT_VISIT_SPANS);
  }

  const spanBudgetByVisit = new Map<number, number>();
  if (totalCandidateSpans <= MAX_REPORT_TOTAL_SPANS) {
    for (const visit of keptVisits) {
      spanBudgetByVisit.set(visit.id, MAX_REPORT_VISIT_SPANS);
    }
  } else {
    let remaining = MAX_REPORT_TOTAL_SPANS;
    for (let i = keptVisits.length - 1; i >= 0; i -= 1) {
      const visit = keptVisits[i]!;
      const available = Math.min(sortedSpansByVisit.get(visit.id)?.length ?? 0, MAX_REPORT_VISIT_SPANS);
      const granted = Math.min(available, remaining);
      spanBudgetByVisit.set(visit.id, granted);
      remaining -= granted;
    }
    truncatedStreamsSet.add('spans');
  }

  let hasPerfetto = false;
  let perfettoTruncated = false;
  let totalPerfettoBytes = 0;
  let anyApproximateVisitOrSpan = false;
  const builtVisits: ReportVisitEntry[] = [];

  for (const visit of keptVisits) {
    const bucket = batchIndex.buckets.get(visit.id) ?? emptyBucket();
    const methodStatsRaw = deps.sessions.getMethodStatsForVisit(visit.id);
    const hasLinkSpans =
      visit.linkId === null ? batchIndex.anySpans : batchIndex.linkHasSpans.has(visit.linkId);
    const mergedPerfetto = resolvePerfettoForVisit(deps, visit, summaryNowTs);
    if (mergedPerfetto) {
      hasPerfetto = true;
      if (mergedPerfetto.truncated) perfettoTruncated = true;
    }

    const env = buildVisitSummaryEnvironment(
      deps,
      session,
      deviceFacts,
      visit,
      hasLinkSpans,
      methodStatsRaw,
      mergedPerfetto?.apiLevel ?? null,
    );

    const sdkSpans: SdkSpan[] = [
      ...bucket.visitSpans.map((span) => toSdkSpanForVisit(span, visit, effectiveStorageRead, false)),
      ...bucket.contextSpans.map((span) => toSdkSpanForVisit(span, visit, effectiveStorageRead, true)),
    ];

    const rawSummary = summarizeScreenVisit({
      visit: {
        id: visit.id,
        screen: visit.screen,
        enterTs: visit.start,
        exitTs: visit.end,
        enterMonoNs: visit.startMonoNs,
        exitMonoNs: visit.endMonoNs,
      },
      nowTs: Math.max(summaryNowTs, visit.start),
      env,
      appStartups: sanitizedStartups,
      spans: sdkSpans,
      ...(spanStats.dropped > 0 && (env.protocolVersion ?? 0) >= DEVICE_PROTOCOL_V16
        ? { droppedSpans: spanStats.dropped }
        : {}),
      methodStats: toMethodStatsInput(methodStatsRaw, visit.id),
      stalls: bucket.stalls,
      inflates: bucket.inflates,
      http: bucket.http,
      breakdown: bucket.breakdown,
      frames: bucket.frames,
      ...(mergedPerfetto ? { perfetto: mergedPerfetto.summaryInput } : {}),
    });

    const summaryWithHttpSource: ScreenSummary =
      batchIndex.hasAnyHttp &&
      rawSummary.network.requestCount === 0 &&
      !rawSummary.network.sources.includes('sdk_http')
        ? {
            ...rawSummary,
            network: {
              ...rawSummary.network,
              sources: ['sdk_http', ...rawSummary.network.sources],
            },
          }
        : rawSummary;

    const summary = sanitizeScreenSummary(summaryWithHttpSource);

    const sortedVisitSpans = sortedSpansByVisit.get(visit.id) ?? [];
    const totalSpansForVisit = sortedVisitSpans.length;
    const budget = spanBudgetByVisit.get(visit.id) ?? MAX_REPORT_VISIT_SPANS;
    const keptVisitSpans = sortedVisitSpans.slice(0, budget);
    const spansTruncated = keptVisitSpans.length < totalSpansForVisit;
    if (spansTruncated) truncatedStreamsSet.add('spans');

    const enterMono = parseMonoNs(visit.startMonoNs);
    const compactSpans = keptVisitSpans.map((span) => {
      if (span.approximate) anyApproximateVisitOrSpan = true;
      return compactSpan(span, visit, enterMono, selfNsBySeqId, tables, effectiveStorageRead);
    });
    const { threads, kinds } = collectThreadsAndKinds(sortedVisitSpans);
    const methodStats = compactMethodStats(methodStatsRaw, tables);

    if (visit.approximate) anyApproximateVisitOrSpan = true;

    let persistedPerfetto: ReportVisitPerfetto | undefined;
    if (mergedPerfetto) {
      const candidate = stripExportUrl(mergedPerfetto.timeline);
      const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
      if (totalPerfettoBytes + bytes <= MAX_REPORT_PERFETTO_BYTES) {
        totalPerfettoBytes += bytes;
        persistedPerfetto = candidate;
      } else {
        perfettoTruncated = true;
        truncatedStreamsSet.add('perfetto');
      }
    }

    builtVisits.push({
      id: visit.id,
      sdkVisitId: visit.sdkVisitId,
      screen: {
        name: safeTruncate(visit.screen.name, 256) || 'Screen',
        className: safeTruncate(visit.screen.className, 256) || 'Screen',
        kind: visit.screen.kind,
      },
      enterTs: Math.max(0, visit.start),
      exitTs: visit.end === null ? null : Math.max(0, visit.end),
      enterMonoNs: visit.startMonoNs,
      exitMonoNs: visit.endMonoNs,
      durationMs: round(clampDuration(summary.visit.durationMs), 2) ?? 0,
      ongoing: summary.visit.ongoing,
      approximate: visit.approximate,
      legacySdk: summary.visit.legacySdk,
      summary,
      totalSpans: totalSpansForVisit,
      spansTruncated,
      threads,
      kinds,
      spans: compactSpans,
      ...(methodStats !== null ? { methodStats } : {}),
      ...(persistedPerfetto !== undefined ? { perfetto: persistedPerfetto } : {}),
    });
  }

  if (tables.labelsTruncated) truncatedStreamsSet.add('labels');
  if (tables.librariesTruncated) truncatedStreamsSet.add('libraries');

  // 6. Compute exact session KPIs BEFORE stripping `FrameSample.durationsMs` or downsampling.
  let renderedFrames = 0;
  let jankFrames = 0;
  let slowFrames = 0;
  let fpsTotal = 0;
  let maxFrameMs: number | null = null;
  const allFrameDurations: number[] = [];
  for (const sample of rawSnapshot.frames) {
    renderedFrames += sample.frameCount;
    jankFrames += sample.jankCount;
    slowFrames += Math.max(slowCountOf(sample), sample.jankCount);
    fpsTotal += sample.fps;
    if (sample.frameCount > 0) {
      maxFrameMs = maxFrameMs === null ? sample.maxMs : Math.max(maxFrameMs, sample.maxMs);
    }
    for (const d of sample.durationsMs) {
      if (Number.isFinite(d) && d >= 0) allFrameDurations.push(d);
    }
  }
  if (allFrameDurations.length > 0) {
    let maxDur = 0;
    for (const d of allFrameDurations) {
      if (d > maxDur) maxDur = d;
    }
    maxFrameMs = maxFrameMs === null ? maxDur : Math.max(maxFrameMs, maxDur);
  }
  const latestFrameSample = rawSnapshot.frames.at(-1) ?? null;

  let cpuSum = 0;
  let peakCpu: number | null = null;
  for (const sample of rawSnapshot.cpu) {
    cpuSum += sample.percent;
    peakCpu = peakCpu === null ? sample.percent : Math.max(peakCpu, sample.percent);
  }

  let pssSumKb = 0;
  let peakPssKb: number | null = null;
  let peakJavaKb: number | null = null;
  let peakNativeKb: number | null = null;
  for (const sample of rawSnapshot.memory) {
    pssSumKb += sample.totalPssKb;
    peakPssKb = peakPssKb === null ? sample.totalPssKb : Math.max(peakPssKb, sample.totalPssKb);
    peakJavaKb = peakJavaKb === null ? sample.javaHeapKb : Math.max(peakJavaKb, sample.javaHeapKb);
    peakNativeKb = peakNativeKb === null ? sample.nativeHeapKb : Math.max(peakNativeKb, sample.nativeHeapKb);
  }

  let stallCount = 0;
  let totalStallMs = 0;
  let worstStallMs: number | null = null;
  for (const stall of rawSnapshot.stalls ?? []) {
    if (stall.debugger) continue;
    stallCount += 1;
    totalStallMs += stall.durationMs;
    worstStallMs = worstStallMs === null ? stall.durationMs : Math.max(worstStallMs, stall.durationMs);
  }

  let strictModeCount = 0;
  for (const sm of fullRedactedStrictMode) strictModeCount += sm.count;

  let inflateCount = 0;
  let totalInflateMs = 0;
  let maxInflateMs: number | null = null;
  for (const inf of rawSnapshot.inflates ?? []) {
    if (inf.nested) continue;
    inflateCount += inf.count;
    totalInflateMs += inf.totalMs;
    maxInflateMs = maxInflateMs === null ? inf.maxMs : Math.max(maxInflateMs, inf.maxMs);
  }

  let httpErrorCount = 0;
  let httpFailedCount = 0;
  let httpTotalDurationMs = 0;
  let httpTotalRequestBytes = 0;
  let httpTotalResponseBytes = 0;
  const httpDurations: number[] = [];
  for (const ex of fullRedactedHttp) {
    if (ex.state === 'failed') httpFailedCount += 1;
    if (ex.status !== null && ex.status >= 400) httpErrorCount += 1;
    if (ex.durationMs !== null) {
      httpTotalDurationMs += ex.durationMs;
      httpDurations.push(ex.durationMs);
    }
    httpTotalRequestBytes += ex.requestSize ?? 0;
    httpTotalResponseBytes += ex.responseSize ?? 0;
  }

  let maxSavedStateBytes: number | null = null;
  for (const ss of rawSnapshot.savedStates ?? []) {
    maxSavedStateBytes =
      maxSavedStateBytes === null ? ss.totalBytes : Math.max(maxSavedStateBytes, ss.totalBytes);
  }

  const startupSummary =
    sanitizedStartups.length > 0
      ? summarizeAppStartups(sanitizedStartups, rawSnapshot.stalls ?? [], rawSnapshot.inflates ?? [])
      : null;
  const sanitizedStartupBySource = startupSummary
    ? {
        adb: sanitizeStartupSourceSummary(startupSummary.bySource.adb),
        sdk: sanitizeStartupSourceSummary(startupSummary.bySource.sdk),
      }
    : null;

  // 7. Compute session-wide `byLibrary` from the full per-`linkId` pass + redacted HTTP.
  const libraryAttribution = buildLibraryAttribution(
    allSpans,
    selfNsBySeqId,
    fullRedactedHttp,
    visitScreenById,
    session.packageName,
  );

  const kpis: ReportKpis = {
    durationMs,
    renderedFrames,
    jankFrames,
    slowFrames,
    jankPercent: renderedFrames > 0 ? round(clampPercent((jankFrames / renderedFrames) * 100), 2) : null,
    slowPercent: renderedFrames > 0 ? round(clampPercent((slowFrames / renderedFrames) * 100), 2) : null,
    meanFps:
      rawSnapshot.frames.length > 0 ? round(Math.min(1_000, fpsTotal / rawSnapshot.frames.length), 1) : null,
    p50FrameMs: round(clampNullableDuration(percentile(allFrameDurations, 50)), 2),
    p90FrameMs: round(clampNullableDuration(percentile(allFrameDurations, 90)), 2),
    p99FrameMs: round(clampNullableDuration(percentile(allFrameDurations, 99)), 2),
    maxFrameMs: round(clampNullableDuration(maxFrameMs), 2),
    frameIntervalMs: clampVsync(latestFrameSample?.frameIntervalMs ?? null),
    meanCpuPercent:
      rawSnapshot.cpu.length > 0 ? round(clampPercent(cpuSum / rawSnapshot.cpu.length), 1) : null,
    peakCpuPercent: peakCpu === null ? null : round(clampPercent(peakCpu), 1),
    meanPssMb:
      rawSnapshot.memory.length > 0
        ? round(clampNonNeg(pssSumKb / rawSnapshot.memory.length / 1024), 1)
        : null,
    peakPssMb: peakPssKb === null ? null : round(clampNonNeg(peakPssKb / 1024), 1),
    peakJavaHeapMb: peakJavaKb === null ? null : round(clampNonNeg(peakJavaKb / 1024), 1),
    peakNativeHeapMb: peakNativeKb === null ? null : round(clampNonNeg(peakNativeKb / 1024), 1),
    stallCount,
    totalStallMs: round(clampNonNeg(totalStallMs), 2) ?? 0,
    worstStallMs: round(clampNullableDuration(worstStallMs), 2),
    strictModeCount,
    inflateCount,
    totalInflateMs: round(clampNonNeg(totalInflateMs), 2) ?? 0,
    maxInflateMs: round(clampNullableDuration(maxInflateMs), 2),
    httpCount: fullRedactedHttp.length,
    httpErrorCount,
    httpFailedCount,
    httpTotalDurationMs: round(clampNonNeg(httpTotalDurationMs), 2) ?? 0,
    httpP90DurationMs: round(clampNullableDuration(percentile(httpDurations, 90)), 2),
    httpTotalRequestBytes: Math.max(0, Math.trunc(httpTotalRequestBytes)),
    httpTotalResponseBytes: Math.max(0, Math.trunc(httpTotalResponseBytes)),
    visitCount: allVisits.length,
    spanCount: allSpans.length,
    mainThreadSelfMs: libraryAttribution.mainThreadSelfMs,
    thirdPartyMainThreadSelfMs: libraryAttribution.thirdPartyMainThreadSelfMs,
    thirdPartyMainThreadSharePercent: libraryAttribution.thirdPartyMainThreadSharePercent,
    coldStartTtidMedianMs:
      sanitizedStartupBySource?.sdk.cold.medianTtidMs ??
      sanitizedStartupBySource?.adb.cold.medianTtidMs ??
      null,
    coldStartTtfdMedianMs:
      sanitizedStartupBySource?.sdk.cold.medianTtfdMs ??
      sanitizedStartupBySource?.adb.cold.medianTtfdMs ??
      null,
    crashCount: fullRedactedCrashes.length,
    transactionFailureCount: (rawSnapshot.transactionFailures ?? []).length,
    maxSavedStateBytes,
  };

  // 8. Build per-screen scorecard and ranked bottlenecks.
  const byScreen = buildScreenScorecard(
    builtVisits,
    rawSnapshot.breakdown ?? [],
    rawSnapshot.viewTrees ?? [],
    rawSnapshot.stalls ?? [],
    rawSnapshot.inflates ?? [],
  );
  const bottlenecks = buildBottlenecks(
    builtVisits,
    kpis,
    libraryAttribution.rows,
    fullRedactedCrashes,
    rawSnapshot,
  );

  const aggregates: ReportAggregates = {
    kpis,
    byScreen,
    byLibrary: libraryAttribution.rows,
    bottlenecks,
    startup: sanitizedStartupBySource ? { bySource: sanitizedStartupBySource } : null,
  };

  // 9. Strip FrameSample.durationsMs, downsample time-series streams, and cap discrete event streams.
  const strippedFrames = rawSnapshot.frames.map(stripFrameDurations);
  if (rawSnapshot.cpu.length > MAX_REPORT_CPU_SAMPLES) downsampledStreamsSet.add('cpu');
  if (rawSnapshot.memory.length > MAX_REPORT_MEMORY_SAMPLES) downsampledStreamsSet.add('memory');
  if (strippedFrames.length > MAX_REPORT_FRAME_SAMPLES) downsampledStreamsSet.add('frames');
  if ((rawSnapshot.breakdown?.length ?? 0) > MAX_REPORT_BREAKDOWN_SAMPLES) {
    downsampledStreamsSet.add('breakdown');
  }

  const capTail = <T>(items: readonly T[], max: number, streamName: ReportTruncatedStream): T[] => {
    if (items.length <= max) return [...items];
    truncatedStreamsSet.add(streamName);
    return items.slice(-max);
  };

  const streams: ReportStreams = {
    cpu: downsampleCpu(rawSnapshot.cpu, MAX_REPORT_CPU_SAMPLES),
    memory: downsampleMemory(rawSnapshot.memory, MAX_REPORT_MEMORY_SAMPLES),
    frames: downsampleFrames(strippedFrames, MAX_REPORT_FRAME_SAMPLES),
    breakdown: downsampleBreakdown(rawSnapshot.breakdown ?? [], MAX_REPORT_BREAKDOWN_SAMPLES),
    screens: capTail(rawSnapshot.screens ?? [], MAX_REPORT_SCREEN_SPANS, 'screens').map((s) => ({
      start: Math.max(0, s.start),
      end: s.end === null ? null : Math.max(0, s.end),
      screen: s.screen
        ? {
            name: safeTruncate(s.screen.name, 256) || 'Screen',
            className: safeTruncate(s.screen.className, 256) || 'Screen',
            kind: s.screen.kind,
          }
        : null,
    })),
    events: capTail(rawSnapshot.events, MAX_REPORT_TIMELINE_EVENTS, 'events').map((ev) => ({
      ...ev,
      ts: Math.max(0, ev.ts),
      ...(ev.detail !== undefined ? { detail: safeTruncate(redactFreeText(ev.detail), 256) } : {}),
    })),
    stalls: capTail(rawSnapshot.stalls ?? [], MAX_REPORT_STALLS, 'stalls').map((s) => ({
      ...s,
      ts: Math.max(0, s.ts),
      durationMs: clampDuration(s.durationMs),
      screen: s.screen === null ? null : safeTruncate(s.screen, 256),
      frames: s.frames.map((f) => ({ ...f })),
    })),
    strictMode: capTail(fullRedactedStrictMode, MAX_REPORT_STRICT_MODE, 'strictMode'),
    inflates: capTail(rawSnapshot.inflates ?? [], MAX_REPORT_INFLATES, 'inflates').map((inf) => ({
      ...inf,
      ts: Math.max(0, inf.ts),
      layout: inf.layout === null ? null : safeTruncate(inf.layout, 256),
      label: inf.label === null ? null : safeTruncate(inf.label, 256),
      screen: inf.screen === null ? null : safeTruncate(inf.screen, 256),
      totalMs: clampNonNeg(inf.totalMs),
      maxMs: clampDuration(inf.maxMs),
    })),
    viewTrees: capTail(rawSnapshot.viewTrees ?? [], MAX_REPORT_VIEW_TREES, 'viewTrees').map((vt) => ({
      ...vt,
      ts: Math.max(0, vt.ts),
      screen: vt.screen === null ? null : safeTruncate(vt.screen, 256),
      window: safeTruncate(vt.window, 256) || 'window',
    })),
    http: capTail(fullRedactedHttp, MAX_REPORT_HTTP_SUMMARIES, 'http'),
    savedStates: capTail(rawSnapshot.savedStates ?? [], MAX_REPORT_SAVED_STATES, 'savedStates'),
    transactionFailures: capTail(
      rawSnapshot.transactionFailures ?? [],
      MAX_REPORT_TRANSACTION_FAILURES,
      'transactionFailures',
    ),
    appStartups: capTail(sanitizedStartups, MAX_REPORT_APP_STARTUPS, 'appStartups'),
    crashes: capTail(fullRedactedCrashes, MAX_REPORT_CRASHES, 'crashes'),
  };

  // 10. Assemble environment, privacy, dataQuality, and top-level metadata.
  const deviceInfo = deps.sessions.getDevices().find((d) => d.serial === session.serial) ?? null;
  const emulatorInfo = deps.emulators.getEmulators().find((e) => e.serial === session.serial) ?? null;
  const deviceProtocolVersion = session.sdk?.protocolVersion ?? deps.sessions.getLastSdkProtocolVersion();

  const environment: ReportEnvironment = {
    packageName: session.packageName,
    appVersion: null,
    processName:
      session.sdk?.processName === undefined || session.sdk?.processName === null
        ? null
        : safeTruncate(session.sdk.processName, 256),
    deviceSerial: session.serial,
    deviceModel: deviceInfo?.model ? safeTruncate(deviceInfo.model, 128) : null,
    deviceProduct: deviceInfo?.product ? safeTruncate(deviceInfo.product, 128) : null,
    apiLevel: deviceFacts?.apiLevel ?? session.sdk?.apiLevel ?? null,
    isEmulator: isEmulatorSerial(session.serial),
    emulatorRenderer: emulatorInfo?.renderer ?? null,
    cores: deviceFacts && deviceFacts.cores >= 1 ? Math.min(1024, Math.trunc(deviceFacts.cores)) : null,
    vsyncPeriodMs: kpis.frameIntervalMs,
    sdkConnected: session.sdk?.connected ?? false,
    sdkVersion: session.sdk?.sdkVersion ? safeTruncate(session.sdk.sdkVersion, 64) : null,
    deviceProtocolVersion,
    sdkOptions: session.sdk?.options ? { ...session.sdk.options } : null,
    frameSource: computeFrameSource(rawSnapshot.frames),
    permissions: { ...serverPermissions },
    serverVersion: safeTruncate(deps.serverVersion, 64) || '0.0.0',
  };

  const privacy: ReportPrivacy = {
    includesRawLogcat: false,
    includesHttpBodies: false,
    httpRedacted: true,
    storageReadAllowed: effectiveStorageRead,
    dbLabelsMasked: !effectiveStorageRead,
  };

  if (ongoingAtCapture) {
    qualityNotes.push('Captured while the profiling session was still running.');
  }
  if (spanStats.dropped > 0) {
    qualityNotes.push(`${spanStats.dropped} SDK spans were dropped on the device.`);
  }
  if (spanStats.evicted > 0) {
    qualityNotes.push(`${spanStats.evicted} spans aged out or were evicted from the 10-minute store.`);
  }
  if (downsampledStreamsSet.size > 0) {
    qualityNotes.push(`Downsampled high-frequency streams: ${[...downsampledStreamsSet].join(', ')}.`);
  }
  if (perfettoTruncated) {
    qualityNotes.push('Perfetto timeline overlays were truncated to stay within the 512 KiB budget.');
  }
  if (!effectiveStorageRead) {
    qualityNotes.push('Database span labels were masked because Storage read permission was disabled.');
  }

  const truncatedStreams = [...truncatedStreamsSet];
  const downsampledStreams = [...downsampledStreamsSet];
  const dataQuality: ReportDataQuality = {
    truncated:
      truncatedStreams.length > 0 || spanStats.dropped > 0 || spanStats.evicted > 0 || perfettoTruncated,
    truncatedStreams,
    downsampledStreams,
    droppedSpans: spanStats.dropped,
    evictedSpans: spanStats.evicted,
    totalSpansSeen: spanStats.totalSeen,
    droppedFrames: Math.max(0, Math.trunc(deps.sessions.getDroppedFrames())),
    hasPerfetto,
    perfettoTruncated,
    approximateClock: !(deviceFacts?.clockMeasured ?? false) || anyApproximateVisitOrSpan,
    notes: qualityNotes.slice(0, MAX_REPORT_DATA_QUALITY_NOTES).map((n) => safeTruncate(n, 512)),
  };

  const defaultTitle = `${session.packageName} — ${new Date(capturedAt).toISOString().slice(0, 16).replace('T', ' ')}`;
  const title = sanitizeSingleLine(options.title ?? defaultTitle, MAX_REPORT_TITLE_CHARS, defaultTitle);
  const notes = safeTruncate(options.notes ?? '', MAX_REPORT_NOTES_CHARS);
  const tags = (options.tags ?? [])
    .map((tag) => sanitizeSingleLine(tag, MAX_REPORT_TAG_CHARS, ''))
    .filter((tag) => tag.length > 0)
    .slice(0, MAX_REPORT_TAGS);

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    id: options.id ?? 'live',
    title,
    notes,
    tags,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    sessionStartedAt: session.startedAt !== null && session.startedAt > 0 ? session.startedAt : null,
    windowStartTs,
    windowEndTs,
    durationMs,
    ongoingAtCapture,
    environment,
    privacy,
    dataQuality,
    aggregates,
    tables: tables.toTables(),
    visits: builtVisits,
    streams,
  };
}
