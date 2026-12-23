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
  MAX_DETAIL_RECORD_BYTES,
  MAX_STORE_BYTES,
  type RECORDED_SESSION_SCHEMA_VERSION,
  TRUNCATION_REASON_LIMIT_KINDS,
  TRUNCATION_REASON_LIMITS,
  type TruncationLimitKind,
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
  /**
   * Transport type observed at session start (`wifi`, `cellular`, `none`), or `null` when
   * unavailable from device connectivity probes. Readers and UI MUST display `null` as
   * `"Not available yet"` — never guess or coerce it to `'none'` or `'wifi'` — and treat it as
   * unknown in session comparability checks.
   */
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
  linkedTraceIds?: string[];
  type: 'header';
  id: string;
  schemaVersion: typeof RECORDED_SESSION_SCHEMA_VERSION;
  startedAt: number;
  endedAt: number | null;
  status: RecordedSessionStatus;
  title: string;
  kept: boolean;
  /** Epoch ms when this copy was imported from an export file; omitted for locally recorded sessions. */
  importedAt?: number;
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

/**
 * Per-category timing breakdown for one screen visit.
 *
 * Attribution rule (ADR 0006 §4–§5):
 * - `waitingMs` counts the visit's own work on the waiting path: both causally attributed spans
 *   (`visitAttribution: 'causal'`) and main-thread interval-attributed spans
 *   (`visitAttribution: 'main_thread'`, per ADR 0005 / `screenSummary.ts`). Background
 *   interval-attributed (`during_visit`) and off-waiting-path spans never contribute to `waitingMs`.
 * - `parallelMs` counts off-waiting-path and background interval-attributed (`during_visit`)
 *   overlapping work in this category.
 * - `confidence` is `'measured'` ONLY when every contributing span in this entry is `'measured'`
 *   and causally attributed (`visitAttribution: 'causal'`); any `main_thread` (interval-attributed)
 *   or approximate span requires `'approximate'`.
 */
export interface VisitBreakdownEntry {
  /** Time on the waiting path from `causal` and `main_thread` spans in this category (ms). */
  waitingMs: number;
  /** Overlapping background (`during_visit`) or off-waiting-path time in this category (ms). */
  parallelMs: number;
  /** `'measured'` only when every contributing span is measured causal work; otherwise `'approximate'`. */
  confidence: BreakdownConfidence;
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

/**
 * Startup launch classification (`cold`, `warm`, `hot`, or `unknown`).
 * Readers and UI MUST treat `'unknown'` as `"Not available yet"`, never guess a launch type, and
 * never evaluate `'unknown'` launches against Android vitals cold/warm/hot thresholds.
 */
export const RECORDED_STARTUP_TYPES = ['cold', 'warm', 'hot', 'unknown'] as const;
export type RecordedStartupType = (typeof RECORDED_STARTUP_TYPES)[number] & AppStartupType;

export const RECORDED_STARTUP_SOURCES = ['adb', 'sdk'] as const;
export type RecordedStartupSource = (typeof RECORDED_STARTUP_SOURCES)[number] & AppStartupSource;

/** Recorded app startup timing (`launchType` preserves `type: 'startup'` as the JSONL discriminator). */
export interface RecordedStartupRecord {
  type: 'startup';
  /** Session-relative startup timestamp (ms; may be slightly negative for pre-session cold starts). */
  atMs: number;
  /** Launch classification; `'unknown'` must be surfaced as `"Not available yet"`, never guessed. */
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

export const DETAIL_NO_STEPS_REASONS = ['app_stopped', 'session_stopped', 'no_steps_recorded'] as const;
export type DetailNoStepsReason = (typeof DETAIL_NO_STEPS_REASONS)[number];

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
  noStepsReason?: DetailNoStepsReason;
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
  /**
   * Unit of `limit` (`'count'` or `'bytes'`). Required when `reason` is
   * `'store_full_kept_sessions'` so readers distinguish the 30-session cap from the 256 MiB cap.
   */
  limitKind?: TruncationLimitKind;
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
  /** Live per-screen `(slowest, median)` detail records resolved via `resolveLatestDetails`. */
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
 * True for a detail record that only assigns its visit to a slot. A visit's payload is written once; a second slot
 * holding the same visit gets this empty record (no labels, libraries, spans or method stats) instead of a copy.
 */
export function isDetailSlotAlias(detail: RecordedDetailRecord): boolean {
  return (
    detail.spans.length === 0 &&
    detail.labels.length === 0 &&
    detail.libraries.length === 0 &&
    detail.methodStats === null &&
    !detail.spansTruncated &&
    detail.noStepsReason === undefined
  );
}

/** Builds the slot alias record for `detail`'s visit (see `isDetailSlotAlias`). */
export function createDetailSlotAlias(
  detail: RecordedDetailRecord,
  slot: DetailVisitSlot,
): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId: detail.visitId,
    screenKey: detail.screenKey,
    slot,
    labels: [],
    libraries: [],
    spans: [],
    spansTruncated: false,
    methodStats: null,
  };
}

/** True when two detail records carry the same payload for the same visit, whatever their slots. */
export function sameDetailPayload(a: RecordedDetailRecord, b: RecordedDetailRecord): boolean {
  return JSON.stringify({ ...a, slot: b.slot }) === JSON.stringify(b);
}

function detailVisitKey(detail: RecordedDetailRecord): string {
  return `${detail.screenKey}\0${detail.visitId}`;
}

const DETAIL_SCORE_TIE_EPS_MS = 1e-9;

function visitReadyScoreMs(visit: RecordedVisitRecord): number | null {
  return visit.timeToReadyMs !== null && Number.isFinite(visit.timeToReadyMs) && visit.timeToReadyMs >= 0
    ? visit.timeToReadyMs
    : null;
}

function visitDurationScoreMs(visit: RecordedVisitRecord): number | null {
  return Number.isFinite(visit.durationMs) && visit.durationMs >= 0 ? visit.durationMs : null;
}

function collectVisitScores(
  screenVisits: readonly RecordedVisitRecord[],
  scorer: (visit: RecordedVisitRecord) => number | null,
): { scoreByVisitId: Map<number, number>; allScores: number[] } {
  const scoreByVisitId = new Map<number, number>();
  const allScores: number[] = [];
  for (const visit of screenVisits) {
    const score = scorer(visit);
    if (score !== null) {
      scoreByVisitId.set(visit.visitId, score);
      allScores.push(score);
    }
  }
  return { scoreByVisitId, allScores };
}

function medianScoreOfVisits(scores: readonly number[]): number | null {
  if (scores.length === 0) return null;
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  return n % 2 === 1 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
}

function detailHasSteps(detail: RecordedDetailRecord): boolean {
  return detail.spans.length > 0 || detail.methodStats !== null;
}

function preferSlowestCandidate(
  cand: RecordedDetailRecord,
  best: RecordedDetailRecord,
  scores: ReadonlyMap<number, number>,
  legacySlowestId: number | null,
): boolean {
  const diff = scores.get(cand.visitId)! - scores.get(best.visitId)!;
  if (diff > DETAIL_SCORE_TIE_EPS_MS) return true;
  if (Math.abs(diff) > DETAIL_SCORE_TIE_EPS_MS) return false;
  const candLegacy = cand.visitId === legacySlowestId;
  if (candLegacy !== (best.visitId === legacySlowestId)) return candLegacy;
  const candSteps = detailHasSteps(cand);
  if (candSteps !== detailHasSteps(best)) return candSteps;
  return cand.visitId < best.visitId;
}

function preferMedianCandidate(
  cand: RecordedDetailRecord,
  best: RecordedDetailRecord,
  scores: ReadonlyMap<number, number>,
  trueMedianMs: number,
  slowestVisitId: number,
  legacyMedianId: number | null,
): boolean {
  const candDist = Math.abs(scores.get(cand.visitId)! - trueMedianMs);
  const bestDist = Math.abs(scores.get(best.visitId)! - trueMedianMs);
  const diff = candDist - bestDist;
  if (diff < -DETAIL_SCORE_TIE_EPS_MS) return true;
  if (Math.abs(diff) > DETAIL_SCORE_TIE_EPS_MS) return false;
  const candDistinct = cand.visitId !== slowestVisitId;
  if (candDistinct !== (best.visitId !== slowestVisitId)) return candDistinct;
  const candLegacy = cand.visitId === legacyMedianId;
  if (candLegacy !== (best.visitId === legacyMedianId)) return candLegacy;
  const candSteps = detailHasSteps(cand);
  if (candSteps !== detailHasSteps(best)) return candSteps;
  return cand.visitId < best.visitId;
}

/**
 * Resolves append-only `detail` records so each recorded `(screenKey, slot)` resolves cleanly.
 * When `visits` is supplied, slots are re-evaluated from each visit's recorded `timeToReadyMs` (matching `Screens`,
 * ignoring longer untimed visits unless a screen has no timed visit payloads at all, in which case `durationMs`
 * is used); otherwise the last record wins per `(screenKey, slot)` pair.
 */
export function resolveLatestDetails(
  details: readonly RecordedDetailRecord[],
  visits?: readonly RecordedVisitRecord[],
): RecordedDetailRecord[] {
  const latest = new Map<string, RecordedDetailRecord>();
  const latestPayload = new Map<string, RecordedDetailRecord>();
  const screenPayloads = new Map<string, Map<number, RecordedDetailRecord>>();
  const legacySlotVisit = new Map<string, number>();

  for (const detail of details) {
    const slotKey = `${detail.screenKey}\0${detail.slot}`;
    latest.set(slotKey, detail);
    legacySlotVisit.set(slotKey, detail.visitId);
    if (!isDetailSlotAlias(detail)) {
      latestPayload.set(detailVisitKey(detail), detail);
      let perVisit = screenPayloads.get(detail.screenKey);
      if (!perVisit) {
        perVisit = new Map<number, RecordedDetailRecord>();
        screenPayloads.set(detail.screenKey, perVisit);
      }
      perVisit.set(detail.visitId, detail);
    }
  }

  const chosenByScreen = new Map<string, { slowest: RecordedDetailRecord; median: RecordedDetailRecord }>();
  if (visits && visits.length > 0) {
    const visitsByScreen = new Map<string, RecordedVisitRecord[]>();
    for (const visit of visits) {
      const list = visitsByScreen.get(visit.screenKey);
      if (list) list.push(visit);
      else visitsByScreen.set(visit.screenKey, [visit]);
    }

    for (const [screenKey, perVisit] of screenPayloads) {
      const screenVisits = visitsByScreen.get(screenKey);
      if (!screenVisits || screenVisits.length === 0) continue;

      const readyScores = collectVisitScores(screenVisits, visitReadyScoreMs);
      let { scoreByVisitId, allScores } = readyScores;
      let candidates =
        allScores.length > 0 ? [...perVisit.values()].filter((d) => scoreByVisitId.has(d.visitId)) : [];

      if (candidates.length === 0) {
        ({ scoreByVisitId, allScores } = collectVisitScores(screenVisits, visitDurationScoreMs));
        candidates = [...perVisit.values()].filter((d) => scoreByVisitId.has(d.visitId));
      }

      const trueMedianMs = medianScoreOfVisits(allScores);
      if (trueMedianMs === null || candidates.length === 0) continue;

      const legacySlowestId = legacySlotVisit.get(`${screenKey}\0slowest`) ?? null;
      const legacyMedianId = legacySlotVisit.get(`${screenKey}\0median`) ?? null;

      let bestSlowest = candidates[0]!;
      for (const cand of candidates.slice(1)) {
        if (preferSlowestCandidate(cand, bestSlowest, scoreByVisitId, legacySlowestId)) {
          bestSlowest = cand;
        }
      }

      let bestMedian = candidates[0]!;
      for (const cand of candidates.slice(1)) {
        if (
          preferMedianCandidate(
            cand,
            bestMedian,
            scoreByVisitId,
            trueMedianMs,
            bestSlowest.visitId,
            legacyMedianId,
          )
        ) {
          bestMedian = cand;
        }
      }

      chosenByScreen.set(screenKey, { slowest: bestSlowest, median: bestMedian });
    }
  }

  return [...latest.values()].map((detail) => {
    const chosen = chosenByScreen.get(detail.screenKey);
    if (chosen) {
      const target = detail.slot === 'slowest' ? chosen.slowest : chosen.median;
      return { ...target, slot: detail.slot };
    }
    if (!isDetailSlotAlias(detail)) return detail;
    const payload = latestPayload.get(detailVisitKey(detail));
    return payload ? { ...payload, slot: detail.slot } : detail;
  });
}

/**
 * `resolveLatestDetails` for writing a session out: a `median` record that repeats its visit's `slowest` payload is
 * written as a slot alias, so each payload is stored once and readers that prefer `slowest` still find it.
 */
export function compactLatestDetails(
  details: readonly RecordedDetailRecord[],
  visits?: readonly RecordedVisitRecord[],
): RecordedDetailRecord[] {
  const resolved = resolveLatestDetails(details, visits);
  const slowestByVisit = new Map<string, RecordedDetailRecord>();
  for (const detail of resolved) {
    if (detail.slot === 'slowest' && !isDetailSlotAlias(detail)) {
      slowestByVisit.set(detailVisitKey(detail), detail);
    }
  }
  return resolved.map((detail) => {
    if (detail.slot !== 'median' || isDetailSlotAlias(detail)) return detail;
    const slowest = slowestByVisit.get(detailVisitKey(detail));
    return slowest && sameDetailPayload(slowest, detail) ? createDetailSlotAlias(detail, 'median') : detail;
  });
}

const utf8 = new TextEncoder();

/** Returns the UTF-8 serialized JSON byte length of a single JSONL line/record. */
export function measureRecordedRecordBytes(record: RecordedSessionLine): number {
  return utf8.encode(JSON.stringify(record)).length;
}

/** Returns true when `detail` fits within the `MAX_DETAIL_RECORD_BYTES` (1 MiB) line budget. */
export function detailRecordFitsBudget(detail: RecordedDetailRecord): boolean {
  return measureRecordedRecordBytes(detail) <= MAX_DETAIL_RECORD_BYTES;
}

export interface CreateTruncationMarkerOptions {
  limit?: number;
  limitKind?: TruncationLimitKind;
  dropped?: number;
  screenKey?: string;
  visitId?: number;
}

/** Builds a validated `RecordedTruncationRecord` using the configured bound and unit for `reason`. */
export function createTruncationMarker(
  reason: TruncationReason,
  atMs: number,
  options: CreateTruncationMarkerOptions = {},
): RecordedTruncationRecord {
  const limitKind: TruncationLimitKind =
    options.limitKind ??
    (reason === 'store_full_kept_sessions' && options.limit === MAX_STORE_BYTES
      ? 'bytes'
      : TRUNCATION_REASON_LIMIT_KINDS[reason]);
  const limit =
    options.limit ??
    (reason === 'store_full_kept_sessions' && limitKind === 'bytes'
      ? MAX_STORE_BYTES
      : TRUNCATION_REASON_LIMITS[reason]);
  const marker: RecordedTruncationRecord = {
    type: 'truncated',
    reason,
    atMs,
    limit,
    limitKind,
  };
  if (options.dropped !== undefined) marker.dropped = options.dropped;
  if (options.screenKey !== undefined) marker.screenKey = options.screenKey;
  if (options.visitId !== undefined) marker.visitId = options.visitId;
  return marker;
}

export interface AggregatedTruncationSummary {
  reason: TruncationReason;
  limitKind: TruncationLimitKind;
  limit: number;
  count: number;
  firstAtMs: number;
  totalDropped: number;
}

/** Aggregates repeated truncation markers by `(reason, limitKind)` keeping count, earliest offset, and total dropped. */
export function aggregateTruncationMarkers(
  markers: readonly RecordedTruncationRecord[],
): AggregatedTruncationSummary[] {
  const groups = new Map<string, AggregatedTruncationSummary>();
  for (const marker of markers) {
    const limitKind: TruncationLimitKind = marker.limitKind ?? TRUNCATION_REASON_LIMIT_KINDS[marker.reason];
    const key = `${marker.reason}\0${limitKind}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        reason: marker.reason,
        limitKind,
        limit: marker.limit,
        count: 1,
        firstAtMs: marker.atMs,
        totalDropped: marker.dropped ?? 0,
      });
    } else {
      existing.count += 1;
      if (marker.atMs < existing.firstAtMs) existing.firstAtMs = marker.atMs;
      existing.totalDropped += marker.dropped ?? 0;
    }
  }
  return [...groups.values()];
}
