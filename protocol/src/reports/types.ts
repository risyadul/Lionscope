/**
 * RecordedSessionV1 wire and JSONL storage types (ADR 0006 §4).
 *
 * Strictly dependency-free (zero `zod` or Node imports) so both the server and the browser
 * dashboard can share `@lionscope/protocol/reports` under a strict CSP.
 */
import type { SpanAttribution } from '../insights/screenSummary.ts';
import type {
  AppStartupPhase,
  AppStartupSource,
  AppStartupType,
  EmulatorRenderer,
  ScreenRef,
  SdkOptions,
  SpanKind,
} from '../wire.ts';
import {
  type RECORDED_SESSION_SCHEMA_VERSION,
  TRUNCATION_REASON_LIMITS,
  type TruncationReason,
} from './bounds.ts';

// ---------------------------------------------------------------------------
// Header & environment metadata blocks
// ---------------------------------------------------------------------------

export const RECORDED_SESSION_STATUSES = ['recording', 'complete', 'interrupted'] as const;
export type RecordedSessionStatus = (typeof RECORDED_SESSION_STATUSES)[number];

export const RECORDED_NETWORK_TYPES = ['wifi', 'cellular', 'none'] as const;
export type RecordedNetworkType = (typeof RECORDED_NETWORK_TYPES)[number];

/** App identity and instrumentation state recorded in the session header. */
export interface RecordedAppInfo {
  packageName: string;
  versionName: string | null;
  versionCode: number | null;
  debuggable: boolean | null;
  sdkVersion: string | null;
  sdkOptions: SdkOptions | null;
}

/** Device hardware/runtime environment recorded in the session header. */
export interface RecordedDeviceInfo {
  model: string | null;
  apiLevel: number | null;
  emulator: boolean;
  renderer: EmulatorRenderer | null;
  refreshRateHz: number | null;
  cores: number | null;
}

/** Network environment at session start recorded in the session header. */
export interface RecordedNetworkInfo {
  type: RecordedNetworkType | null;
  mocksActive: boolean;
}

/** Privacy permission snapshot active during the session so readers know what was masked. */
export interface RecordedPrivacyInfo {
  storageRead: boolean;
  networkBodies: boolean;
}

/**
 * First line of `<id>.jsonl` and body of the atomic `<id>.meta.json` sidecar.
 * All session-relative record timestamps (`atMs`, `enterMs`, `exitMs`) are offsets from `startedAt`.
 */
export interface RecordedSessionHeader {
  type: 'header';
  id: string;
  schemaVersion: typeof RECORDED_SESSION_SCHEMA_VERSION;
  startedAt: number;
  endedAt: number | null;
  status: RecordedSessionStatus;
  title: string;
  kept: boolean;
  app: RecordedAppInfo;
  device: RecordedDeviceInfo;
  network: RecordedNetworkInfo;
  privacy: RecordedPrivacyInfo;
}

/** Editable metadata fields accepted by `PATCH /api/reports/sessions/:id`. */
export interface RecordedSessionMetaPatch {
  title?: string;
  kept?: boolean;
}

// ---------------------------------------------------------------------------
// Per-record payloads
// ---------------------------------------------------------------------------

export const BREAKDOWN_CATEGORIES = [
  'api',
  'db',
  'inflate',
  'main_thread',
  'image',
  'third_party_sdk',
  'other',
] as const;
export type BreakdownCategory = (typeof BREAKDOWN_CATEGORIES)[number];

export const BREAKDOWN_CONFIDENCES = ['measured', 'approximate'] as const;
export type BreakdownConfidence = (typeof BREAKDOWN_CONFIDENCES)[number];

export const VISIT_ATTRIBUTIONS = ['causal', 'main_thread', 'during_visit'] as const;
export type VisitAttribution = (typeof VISIT_ATTRIBUTIONS)[number] & SpanAttribution;

export interface VisitBreakdownEntry {
  /** Time on the waiting path attributed to this category (ms). */
  waitingMs: number;
  /** Overlapping / parallel time in this category off the waiting path (ms). */
  parallelMs: number;
  confidence: BreakdownConfidence;
  visitAttribution: VisitAttribution;
}

export type VisitBreakdown = Partial<Record<BreakdownCategory, VisitBreakdownEntry>>;

export interface VisitFrames {
  total: number;
  late: number;
  frozen: number;
}

export interface VisitStalls {
  count: number;
  blockedMs: number;
}

/** Closed (or final snapshot of ongoing) screen visit record appended to the session log. */
export interface RecordedVisitRecord {
  type: 'visit';
  visitId: number;
  /** Canonical `${kind}:${className}:${name}` identifier (`formatScreenKey`). */
  screenKey: string;
  label: string;
  /** Session-relative enter timestamp (ms >= 0). */
  enterMs: number;
  /** Session-relative exit timestamp (ms), or null if captured while ongoing. */
  exitMs: number | null;
  timeToReadyMs: number | null;
  timeToReadyConfidence?: BreakdownConfidence;
  durationMs: number;
  ongoing: boolean;
  frames: VisitFrames;
  stalls: VisitStalls;
  breakdown: VisitBreakdown;
}

export const RECORDED_STARTUP_TYPES = ['cold', 'warm', 'hot', 'unknown'] as const;
export type RecordedStartupType = (typeof RECORDED_STARTUP_TYPES)[number] & AppStartupType;

export const RECORDED_STARTUP_SOURCES = ['adb', 'sdk'] as const;
export type RecordedStartupSource = (typeof RECORDED_STARTUP_SOURCES)[number] & AppStartupSource;

/** Recorded app startup timing (`launchType` preserves `type: 'startup'` as the JSONL discriminator). */
export interface RecordedStartupRecord {
  type: 'startup';
  /** Session-relative startup timestamp (ms; may be slightly negative for pre-session cold starts). */
  atMs: number;
  launchType: RecordedStartupType;
  ttidMs: number | null;
  ttfdMs: number | null;
  source: RecordedStartupSource;
  phases: AppStartupPhase[];
}

/** Periodic 10-second resource & jank bucket appended throughout profiling. */
export interface RecordedBucketRecord {
  type: 'bucket';
  /** Session-relative bucket timestamp (ms >= 0). */
  atMs: number;
  frames: VisitFrames;
  cpuPercent: {
    mean: number | null;
    max: number | null;
  };
  memoryPssKbMax: number | null;
  stallCount: number;
  /** Active `screenKey` at the end of the bucket, or null when in background/unknown. */
  screen: string | null;
}

export const DETAIL_VISIT_SLOTS = ['slowest', 'median'] as const;
export type DetailVisitSlot = (typeof DETAIL_VISIT_SLOTS)[number];

/** Compact, privacy-redacted span inside a `RecordedDetailRecord`. */
export interface RecordedCompactSpan {
  id: number;
  parent: number | null;
  kind: SpanKind;
  /** 0-based index into `RecordedDetailRecord.labels`. */
  nameIdx: number;
  /** True when a `db` span label was masked because `privacy.storageRead` was false. */
  labelHidden?: true;
  /** 0-based index into `RecordedDetailRecord.libraries`. */
  libIdx: number;
  thread: 'main' | number;
  /** Offset from visit enter in ms (may be negative for carried-in/startup spans). */
  startOffsetMs: number;
  durationMs: number;
  selfMs: number;
  attribution: VisitAttribution;
  confidence: BreakdownConfidence;
  carriedOver?: true;
  async?: true;
}

export interface RecordedMethodStatRow {
  /** 0-based index into `RecordedDetailRecord.libraries`. */
  libIdx: number;
  /** Optional 0-based index into `RecordedDetailRecord.labels`. */
  methodIdx?: number;
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface RecordedMethodStats {
  truncated: boolean;
  calls?: number;
  probeNsPerCall?: number;
  untracked?: number;
  rows: RecordedMethodStatRow[];
}

/**
 * Bounded per-screen detail payload (`slowest` and near-`median` visit per screen), self-contained
 * with interned `labels` and `libraries` tables for flame graphs and span tables.
 */
export interface RecordedDetailRecord {
  type: 'detail';
  visitId: number;
  screenKey: string;
  slot: DetailVisitSlot;
  labels: string[];
  libraries: string[];
  spans: RecordedCompactSpan[];
  spansTruncated: boolean;
  methodStats: RecordedMethodStats | null;
}

/** Privacy-safe crash marker: time and screen only, never stack text or log lines. */
export interface RecordedCrashRecord {
  type: 'crash';
  atMs: number;
  screen: string | null;
}

/** Privacy-safe ANR marker: time and screen only, never stack text or log lines. */
export interface RecordedAnrRecord {
  type: 'anr';
  atMs: number;
  screen: string | null;
}

/** Explicit marker emitted whenever a session or store bound truncates or stops recording. */
export interface RecordedTruncationRecord {
  type: 'truncated';
  reason: TruncationReason;
  atMs: number;
  limit: number;
  dropped?: number;
  screenKey?: string;
  visitId?: number;
}

export const RECORDED_RECORD_TYPES = [
  'visit',
  'startup',
  'bucket',
  'detail',
  'crash',
  'anr',
  'truncated',
] as const;
export type RecordedRecordType = (typeof RECORDED_RECORD_TYPES)[number];

export type RecordedSessionRecord =
  | RecordedVisitRecord
  | RecordedStartupRecord
  | RecordedBucketRecord
  | RecordedDetailRecord
  | RecordedCrashRecord
  | RecordedAnrRecord
  | RecordedTruncationRecord;

export type RecordedSessionLine = RecordedSessionHeader | RecordedSessionRecord;

/** Reconstructed in-memory representation of one `RecordedSessionV1` JSONL file. */
export interface RecordedSessionV1 {
  header: RecordedSessionHeader;
  visits: RecordedVisitRecord[];
  startups: RecordedStartupRecord[];
  buckets: RecordedBucketRecord[];
  details: RecordedDetailRecord[];
  crashes: RecordedCrashRecord[];
  anrs: RecordedAnrRecord[];
  truncations: RecordedTruncationRecord[];
}

// ---------------------------------------------------------------------------
// Pure schema helpers
// ---------------------------------------------------------------------------

/** Canonical per-screen key (`kind:className:name`) per ADR 0006 §4. */
export function formatScreenKey(screen: Pick<ScreenRef, 'kind' | 'className' | 'name'>): string {
  return `${screen.kind}:${screen.className}:${screen.name}`;
}

/**
 * Resolves append-only `detail` records so the last record wins for each `(screenKey, slot)` pair.
 * Returns at most `MAX_DETAIL_VISITS_PER_SCREEN` active detail records per screen.
 */
export function resolveLatestDetails(details: readonly RecordedDetailRecord[]): RecordedDetailRecord[] {
  const latest = new Map<string, RecordedDetailRecord>();
  for (const detail of details) {
    latest.set(`${detail.screenKey}\0${detail.slot}`, detail);
  }
  return [...latest.values()];
}

export interface CreateTruncationMarkerOptions {
  limit?: number;
  dropped?: number;
  screenKey?: string;
  visitId?: number;
}

/** Builds a validated `RecordedTruncationRecord` using the configured bound for `reason` by default. */
export function createTruncationMarker(
  reason: TruncationReason,
  atMs: number,
  options: CreateTruncationMarkerOptions = {},
): RecordedTruncationRecord {
  const marker: RecordedTruncationRecord = {
    type: 'truncated',
    reason,
    atMs,
    limit: options.limit ?? TRUNCATION_REASON_LIMITS[reason],
  };
  if (options.dropped !== undefined) marker.dropped = options.dropped;
  if (options.screenKey !== undefined) marker.screenKey = options.screenKey;
  if (options.visitId !== undefined) marker.visitId = options.visitId;
  return marker;
}
