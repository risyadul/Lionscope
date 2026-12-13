import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_PERMISSIONS,
  MAX_STARTUP_DURATION_MS,
  MAX_STARTUP_PHASES,
  STALL_THRESHOLDS_MS,
  isValidPackageName,
  type AppStartupPhase,
  type AppStartupRun,
  type CpuSample,
  type EmulatorRenderer,
  type FrameSample,
  type InflateSample,
  type MemorySample,
  type Permissions,
  type ScreenRef,
  type SdkOptions,
  type StallSample,
} from '@lionscope/protocol';
import {
  APP_LIBRARY_LABEL,
  READY_HEURISTIC_MAX_MS,
  READY_HEURISTIC_QUIET_GAP_MS,
  computeSpanSelfTime,
  isAsyncSpan,
  isThirdPartyLibrary,
  nsToMs,
  parseMonoNs,
  redactFreeText,
} from '@lionscope/protocol/insights';
import {
  DB_LABEL_HIDDEN,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_LIBRARIES,
  MAX_DETAIL_METHOD_STATS_ROWS,
  MAX_DETAIL_SPANS_PER_VISIT,
  MAX_SESSION_ANRS,
  MAX_SESSION_BUCKETS,
  MAX_SESSION_BYTES,
  MAX_SESSION_CRASHES,
  MAX_SESSION_JSONL_LINE_BYTES,
  MAX_SESSION_LABEL_CHARS,
  MAX_SESSION_SCREENS,
  MAX_SESSION_SCREEN_KEY_CHARS,
  MAX_SESSION_STARTUPS,
  MAX_SESSION_TITLE_CHARS,
  MAX_SESSION_TRUNCATION_MARKERS,
  MAX_SESSION_VISITS,
  MAX_STORED_SESSIONS,
  MAX_STORE_BYTES,
  RECORDED_SESSION_SCHEMA_VERSION,
  SESSION_BUCKET_MS,
  createTruncationMarker,
  detailRecordFitsBudget,
  formatScreenKey,
  isValidRecordedSessionId,
  looksLikeRawSql,
  parseRecordedSessionHeader,
  parseRecordedSessionLine,
  redactSpanName,
  sanitizeSingleLine,
  type BreakdownCategory,
  type BreakdownConfidence,
  type CreateTruncationMarkerOptions,
  type DetailVisitSlot,
  type RecordedAnrRecord,
  type RecordedAppInfo,
  type RecordedBucketRecord,
  type RecordedCompactSpan,
  type RecordedCrashRecord,
  type RecordedDetailRecord,
  type RecordedDeviceInfo,
  type RecordedMethodStatRow,
  type RecordedMethodStats,
  type RecordedNetworkInfo,
  type RecordedNetworkType,
  type RecordedPrivacyInfo,
  type RecordedSessionHeader,
  type RecordedSessionRecord,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
  type TruncationReason,
  type VisitAttribution,
  type VisitBreakdown,
  type VisitFrames,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import type { AppCrash } from '../store/crashLog.ts';
import type { AppStartups } from '../store/appStartups.ts';
import type { MethodStatsStore, StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord, ScreenVisitStore } from '../store/screenVisits.ts';
import type { SampleStream, StreamItems } from '../store/sessionStore.ts';
import type { SpanStore, StoredSpan } from '../store/spanStore.ts';

// ---------------------------------------------------------------------------
// Constants & settings
// ---------------------------------------------------------------------------

const MAX_SESSION_DURATION_MS = 86_400_000;
const MAX_JAVA_INT = 2_147_483_647;
const FROZEN_FRAME_MS = 700;
const TRUNCATION_MARKER_RESERVE_BYTES = 256;
const MAX_SMALL_META_BYTES = 64 * 1024;
const MAX_HEADER_LINE_BYTES = 16 * 1024;
const MAX_OPEN_VISIT_SPANS = 10_000;
const MAX_UNATTRIBUTED_SPANS = 256;
const MAX_RECENT_SAMPLES = 2048;
const DEFAULT_MAX_QUEUE_ENTRIES = 2048;
const DEFAULT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const DEFAULT_STARTUP_SETTLE_MS = 1500;
const LABEL_OVERFLOW_PLACEHOLDER = '[truncated]';
const LIBRARY_OVERFLOW_PLACEHOLDER = 'other';

const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const STALL_THRESHOLD_SET = new Set<number>(STALL_THRESHOLDS_MS);

const recorderSettingsSchema = z.object({ enabled: z.boolean() }).strict();

export interface RecorderSettingsValue {
  enabled: boolean;
}

export const DEFAULT_RECORDER_SETTINGS: Readonly<RecorderSettingsValue> = Object.freeze({
  enabled: true,
});

/** Default directory storing recorded JSONL sessions (`${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions`). */
export function defaultReportsSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope');
  return path.join(dir, 'reports', 'sessions');
}

/** Per-port persistent setting controlling automatic session recording (defaults to `{ enabled: true }`). */
export function recorderSettings(port: number, env: NodeJS.ProcessEnv = process.env) {
  const dir = env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope');
  const file = path.join(dir, `${port}.recorder.json`);
  return {
    async load(): Promise<RecorderSettingsValue> {
      try {
        return recorderSettingsSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          return { ...DEFAULT_RECORDER_SETTINGS };
        }
        throw new Error(`Cannot read recorder settings at ${file}; fix or remove that file.`, {
          cause: error,
        });
      }
    },
    async save(value: Readonly<RecorderSettingsValue>): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(recorderSettingsSchema.parse(value)), {
          flag: 'wx',
          mode: 0o600,
        });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}

/** Live controller for automatic session recording setting, matching `PermissionSettings`. */
export class RecorderSettings {
  private current: Readonly<RecorderSettingsValue>;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    initial: RecorderSettingsValue,
    private readonly options: {
      save?: (value: Readonly<RecorderSettingsValue>) => Promise<void>;
      changed: (value: Readonly<RecorderSettingsValue>) => void;
    },
  ) {
    this.current = Object.freeze(recorderSettingsSchema.parse(initial));
  }

  get value(): Readonly<RecorderSettingsValue> {
    return this.current;
  }

  setEnabled(enabled: boolean): Promise<Readonly<RecorderSettingsValue>> {
    const parsed = recorderSettingsSchema.parse({ enabled });
    const update = this.pending.then(async () => {
      await this.options.save?.(parsed);
      this.current = Object.freeze(parsed);
      this.options.changed(this.current);
      return this.current;
    });
    this.pending = update.catch(() => undefined);
    return update;
  }
}

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

export type RecorderNoticeCode = 'reports_store_full' | 'reports_write_error';

export interface RecorderNotice {
  code: RecorderNoticeCode;
  message: string;
  at: number;
}

export interface RecorderStatus {
  enabled: boolean;
  recording: boolean;
  activeSessionId: string | null;
  notice: RecorderNotice | null;
}

export interface SessionRecorderMetadataInput {
  title?: string;
  app: {
    packageName: string;
    versionName?: string | null;
    versionCode?: number | null;
    debuggable?: boolean | null;
    sdkVersion?: string | null;
    sdkOptions?: SdkOptions | null;
  };
  device?: {
    model?: string | null;
    apiLevel?: number | null;
    emulator?: boolean;
    renderer?: EmulatorRenderer | null;
    refreshRateHz?: number | null;
    cores?: number | null;
  };
  network?: {
    type?: RecordedNetworkType | null;
    mocksActive?: boolean;
  };
}

export interface SessionRecorderMetadataPatch {
  title?: string;
  app?: Partial<RecordedAppInfo>;
  device?: Partial<RecordedDeviceInfo>;
  network?: Partial<RecordedNetworkInfo>;
}

export type RecordedStreamName = Extract<SampleStream, 'cpu' | 'memory' | 'frames' | 'stalls' | 'inflates'>;

export interface RecorderSessionSource {
  readonly packageName: string;
  readonly startedAt: number;
  readonly visits: Pick<ScreenVisitStore, 'subscribeClosed' | 'currentOpen'>;
  readonly spans: Pick<SpanStore, 'forVisit'> & Partial<Pick<SpanStore, 'subscribeBatch'>>;
  readonly methodStats?: Pick<MethodStatsStore, 'getByVisitId'> &
    Partial<Pick<MethodStatsStore, 'subscribe'>>;
  readonly startups?: Pick<AppStartups, 'subscribe' | 'list'>;
  readonly subscribeStream: <S extends RecordedStreamName>(
    stream: S,
    listener: (items: readonly StreamItems[S][]) => void,
  ) => () => void;
  readonly subscribeCrash?: (listener: (crash: Pick<AppCrash, 'ts'>) => void) => () => void;
  readonly subscribeAnr?: (listener: (anr: { ts: number }) => void) => () => void;
  readonly currentScreen: () => ScreenRef | null;
}

export interface SessionRecorderOptions {
  /** Override sessions directory (defaults to `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions`). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  /** Whether automatic recording is enabled (default `true`). */
  enabled?: boolean;
  /** Live privacy permissions getter (defaults to all permissions enabled). */
  permissions?: () => Readonly<Permissions>;
  now?: () => number;
  /** Resource bucket period in ms (default `SESSION_BUCKET_MS` = 10_000). */
  bucketIntervalMs?: number;
  /** Set to false in deterministic fast-forward unit/benchmark tests without timer overhead. */
  useBucketTimer?: boolean;
  /** Coalescing delay (ms) before persisting an incomplete startup run (default 1500; 0 writes at once). */
  startupSettleMs?: number;
  maxVisits?: number;
  maxBuckets?: number;
  maxScreens?: number;
  maxSessionBytes?: number;
  maxStartups?: number;
  maxCrashes?: number;
  maxAnrs?: number;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxQueueEntries?: number;
  maxQueueBytes?: number;
  /** Called whenever a visible store-full or write-error notice is raised. */
  onNotice?: (notice: RecorderNotice) => void;
}

export interface RecoverInterruptedResult {
  recoveredIds: string[];
  removedTempFiles: number;
}

// ---------------------------------------------------------------------------
// Pure value & redaction helpers
// ---------------------------------------------------------------------------

/** Generates a filename-safe lowercase session ID matching `RECORDED_SESSION_ID_PATTERN`. */
export function generateRecordedSessionId(nowMs: number = Date.now()): string {
  const epochPart = Math.max(0, Math.floor(nowMs)).toString(36);
  const randPart = randomBytes(4).toString('hex');
  return `ses_${epochPart}_${randPart}`.slice(0, 64);
}

function round2(value: number): number {
  const scaled = value * 100;
  return Number.isFinite(scaled) ? Math.round(scaled) / 100 : 0;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function clampOffsetMs(value: number): number {
  return round2(clamp(value, 0, MAX_SESSION_DURATION_MS));
}

function sanitizeNullableText(value: string | null | undefined, maxChars: number): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = sanitizeSingleLine(redactFreeText(value), maxChars);
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeSdkOptions(opts: SdkOptions | null | undefined): SdkOptions | null {
  if (!opts) return null;
  if (!STALL_THRESHOLD_SET.has(opts.stallThresholdMs)) return null;
  return {
    stallThresholdMs: opts.stallThresholdMs,
    strictMode: Boolean(opts.strictMode),
    inflateTracking: Boolean(opts.inflateTracking),
    rxTracking: Boolean(opts.rxTracking),
    savedStateTracking: opts.savedStateTracking ?? true,
  };
}

function sanitizeTitle(title: string | undefined, packageName: string): string {
  const candidate = title ?? `${packageName} session`;
  return sanitizeSingleLine(redactFreeText(candidate), MAX_SESSION_TITLE_CHARS, 'Profiling session');
}

function redactScreenRef(
  screen: ScreenRef,
  storageReadAllowed: boolean,
): { screenKey: string; label: string } {
  const redactedName =
    redactSpanName('custom', screen.name, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    }).name || 'unknown';
  const redactedClass =
    redactSpanName('custom', screen.className, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    }).name || 'unknown';
  const label = sanitizeSingleLine(redactedName, MAX_SESSION_LABEL_CHARS, 'unknown');
  const screenKey = sanitizeSingleLine(
    formatScreenKey({ kind: screen.kind, className: redactedClass, name: redactedName }),
    MAX_SESSION_SCREEN_KEY_CHARS,
    'other:unknown:unknown',
  );
  return { screenKey, label };
}

function redactLibraryLabel(lib: string | undefined, storageReadAllowed: boolean): string {
  if (lib === undefined || lib === '') return APP_LIBRARY_LABEL;
  const cleaned = sanitizeSingleLine(redactFreeText(lib), MAX_SESSION_LABEL_CHARS, APP_LIBRARY_LABEL);
  if (!storageReadAllowed && looksLikeRawSql(cleaned)) return LIBRARY_OVERFLOW_PLACEHOLDER;
  return cleaned;
}

function buildInitialHeader(
  id: string,
  startedAt: number,
  input: SessionRecorderMetadataInput,
  privacy: RecordedPrivacyInfo,
): RecordedSessionHeader {
  const pkg = isValidPackageName(input.app.packageName) ? input.app.packageName : 'unknown.app';
  const safeStartedAt = Math.max(1, Math.floor(startedAt));
  const versionCode =
    input.app.versionCode !== null &&
    input.app.versionCode !== undefined &&
    Number.isSafeInteger(input.app.versionCode) &&
    input.app.versionCode >= 0
      ? input.app.versionCode
      : null;
  const apiLevel =
    input.device?.apiLevel !== null &&
    input.device?.apiLevel !== undefined &&
    Number.isSafeInteger(input.device.apiLevel) &&
    input.device.apiLevel >= 1 &&
    input.device.apiLevel <= 1000
      ? input.device.apiLevel
      : null;
  const refreshRateHz =
    input.device?.refreshRateHz !== null &&
    input.device?.refreshRateHz !== undefined &&
    Number.isFinite(input.device.refreshRateHz) &&
    input.device.refreshRateHz >= 1 &&
    input.device.refreshRateHz <= 1000
      ? round2(input.device.refreshRateHz)
      : null;
  const cores =
    input.device?.cores !== null &&
    input.device?.cores !== undefined &&
    Number.isSafeInteger(input.device.cores) &&
    input.device.cores >= 1 &&
    input.device.cores <= 1024
      ? input.device.cores
      : null;

  const app: RecordedAppInfo = {
    packageName: pkg,
    versionName: sanitizeNullableText(input.app.versionName, 128),
    versionCode,
    debuggable: input.app.debuggable ?? null,
    sdkVersion: sanitizeNullableText(input.app.sdkVersion, 64),
    sdkOptions: normalizeSdkOptions(input.app.sdkOptions),
  };

  const device: RecordedDeviceInfo = {
    model: sanitizeNullableText(input.device?.model, 128),
    apiLevel,
    emulator: Boolean(input.device?.emulator),
    renderer: input.device?.renderer ?? null,
    refreshRateHz,
    cores,
  };

  const network: RecordedNetworkInfo = {
    type: input.network?.type ?? null,
    mocksActive: Boolean(input.network?.mocksActive),
  };

  return {
    type: 'header',
    id,
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: safeStartedAt,
    endedAt: null,
    status: 'recording',
    title: sanitizeTitle(input.title, pkg),
    kept: false,
    app,
    device,
    network,
    privacy: {
      storageRead: Boolean(privacy.storageRead),
      networkBodies: Boolean(privacy.networkBodies),
    },
  };
}

// ---------------------------------------------------------------------------
// Breakdown, time-to-ready, detail & frames builders
// ---------------------------------------------------------------------------

function resolveSpanAttribution(span: StoredSpan): VisitAttribution {
  if (span.visitAttribution === 'causal') return 'causal';
  if (span.thread === 'main') return 'main_thread';
  return 'during_visit';
}

function resolveSpanConfidence(span: StoredSpan): BreakdownConfidence {
  return span.approximate || span.confidence !== 'measured' ? 'approximate' : 'measured';
}

function computePerLinkSelfNs(spans: readonly StoredSpan[]): Map<StoredSpan, bigint> {
  const result = new Map<StoredSpan, bigint>();
  if (spans.length === 0) return result;

  const firstLink = spans[0]!.linkId;
  let singleLink = true;
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.linkId !== firstLink) {
      singleLink = false;
      break;
    }
  }

  if (singleLink) {
    const selfMap = computeSpanSelfTime(spans);
    for (const span of spans) {
      const parsedDur = parseMonoNs(span.durNs);
      result.set(span, selfMap.get(span.id) ?? parsedDur ?? 0n);
    }
    return result;
  }

  const byLink = new Map<number, StoredSpan[]>();
  for (const span of spans) {
    const group = byLink.get(span.linkId);
    if (group) group.push(span);
    else byLink.set(span.linkId, [span]);
  }
  for (const group of byLink.values()) {
    const selfMap = computeSpanSelfTime(group);
    for (const span of group) {
      const parsedDur = parseMonoNs(span.durNs);
      result.set(span, selfMap.get(span.id) ?? parsedDur ?? 0n);
    }
  }
  return result;
}

function mapSpanToBreakdownCategory(
  span: StoredSpan,
  attribution: VisitAttribution,
  packageName: string,
): BreakdownCategory {
  switch (span.kind) {
    case 'api':
      return 'api';
    case 'db':
      return 'db';
    case 'inflate':
      return 'inflate';
    case 'image':
      return 'image';
    default:
      if (isThirdPartyLibrary(span.lib, packageName)) return 'third_party_sdk';
      if (attribution === 'main_thread' || (span.thread === 'main' && !isAsyncSpan(span))) {
        return 'main_thread';
      }
      return 'other';
  }
}

function spanStartOffsetMs(span: StoredSpan, visit: ScreenVisitRecord, enterMono: bigint | null): number {
  const startNs = enterMono !== null ? parseMonoNs(span.startNs) : null;
  if (enterMono !== null && startNs !== null) {
    return nsToMs(startNs - enterMono);
  }
  return span.ts - visit.start;
}

/**
 * Builds `RecordedVisitRecord.breakdown` following the R1 attribution rule:
 * - `waitingMs` counts `causal` and `main_thread` spans on the waiting path.
 * - Off-path spans (after `readyCutoffMs` or when `readyCutoffMs === null`) and `during_visit` spans
 *   go to `parallelMs`.
 * - `confidence` is `'measured'` ONLY when every contributing span is `causal` and `measured`.
 */
export function buildVisitBreakdown(
  spans: readonly StoredSpan[],
  visit: ScreenVisitRecord,
  readyCutoffMs: number | null,
  packageName: string,
): VisitBreakdown {
  if (spans.length === 0) return {};

  const enterMono = parseMonoNs(visit.startMonoNs);
  const selfNsBySpan = computePerLinkSelfNs(spans);
  const accByCat = new Map<
    BreakdownCategory,
    { waitingMs: number; parallelMs: number; allMeasuredCausal: boolean }
  >();

  for (const span of spans) {
    const selfNs = selfNsBySpan.get(span) ?? 0n;
    const selfMs = clamp(nsToMs(selfNs), 0, MAX_SESSION_DURATION_MS);
    if (selfMs <= 0) continue;

    const attribution = resolveSpanAttribution(span);
    const confidence = resolveSpanConfidence(span);
    const category = mapSpanToBreakdownCategory(span, attribution, packageName);

    let addWaiting = 0;
    let addParallel = 0;

    if (attribution === 'during_visit' || readyCutoffMs === null) {
      addParallel = selfMs;
    } else {
      const startOffset = spanStartOffsetMs(span, visit, enterMono);
      const durMs = Math.max(0, span.durationMs);
      const endOffset = startOffset + durMs;

      if (startOffset >= readyCutoffMs && !(readyCutoffMs === 0 && startOffset === 0)) {
        addParallel = selfMs;
      } else if (endOffset <= readyCutoffMs) {
        addWaiting = selfMs;
      } else {
        const clampedStart = Math.max(0, startOffset);
        const waitingPart = Math.min(selfMs, Math.max(0, readyCutoffMs - clampedStart));
        addWaiting = waitingPart;
        addParallel = Math.max(0, selfMs - waitingPart);
      }
    }

    if (addWaiting <= 0 && addParallel <= 0) continue;

    const isMeasuredCausal = attribution === 'causal' && confidence === 'measured';
    const existing = accByCat.get(category);
    if (!existing) {
      accByCat.set(category, {
        waitingMs: addWaiting,
        parallelMs: addParallel,
        allMeasuredCausal: isMeasuredCausal,
      });
    } else {
      existing.waitingMs += addWaiting;
      existing.parallelMs += addParallel;
      if (!isMeasuredCausal) existing.allMeasuredCausal = false;
    }
  }

  const out: VisitBreakdown = {};
  for (const [category, entry] of accByCat) {
    const waitingMs = round2(clamp(entry.waitingMs, 0, MAX_SESSION_DURATION_MS));
    const parallelMs = round2(clamp(entry.parallelMs, 0, MAX_SESSION_DURATION_MS));
    if (waitingMs === 0 && parallelMs === 0) continue;
    out[category] = {
      waitingMs,
      parallelMs,
      confidence: entry.allMeasuredCausal ? 'measured' : 'approximate',
    };
  }
  return out;
}

function simpleActivityName(activity: string): string {
  const slash = activity.lastIndexOf('/');
  const clean = slash >= 0 ? activity.slice(slash + 1) : activity;
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : clean;
}

function matchesStartupScreen(screen: ScreenRef, activity: string | null): boolean {
  if (activity === null) return true;
  return (
    activity === screen.className ||
    activity === screen.name ||
    simpleActivityName(activity) === screen.name ||
    simpleActivityName(activity) === simpleActivityName(screen.className)
  );
}

function computeVisitTimeToReady(
  visit: ScreenVisitRecord,
  spans: readonly StoredSpan[],
  stalls: readonly StallSample[],
  inflates: readonly InflateSample[],
  frames: readonly FrameSample[],
  startups: readonly AppStartupRun[],
): { ms: number | null; confidence?: BreakdownConfidence } {
  const visitEnd = visit.end ?? visit.start;
  const visitDurationMs = Math.max(0, visitEnd - visit.start);

  // 1. Causal Activity.reportFullyDrawn timestamp matching this screen within the visit window.
  let bestFullyDrawnMs: number | null = null;
  for (const run of startups) {
    if (run.fullyDrawnTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
    if (run.fullyDrawnTs < visit.start || run.fullyDrawnTs > visitEnd) continue;
    const ms = Math.max(0, run.fullyDrawnTs - visit.start);
    if (bestFullyDrawnMs === null || ms < bestFullyDrawnMs) bestFullyDrawnMs = ms;
  }
  if (bestFullyDrawnMs !== null) {
    return { ms: clampOffsetMs(bestFullyDrawnMs), confidence: 'measured' };
  }

  // 2. Approximate settle heuristic aligned with screenSummary.ts (`evaluateTimeToReady`).
  const enterMono = parseMonoNs(visit.startMonoNs);
  const intervals: { startMs: number; endMs: number }[] = [];

  for (const span of spans) {
    const attribution = resolveSpanAttribution(span);
    if (attribution === 'during_visit') continue;
    const rawStart = spanStartOffsetMs(span, visit, enterMono);
    const startMs = Math.max(0, rawStart);
    const endMs = Math.max(startMs, rawStart + Math.max(0, span.durationMs));
    intervals.push({ startMs, endMs });
  }
  for (const stall of stalls) {
    if (stall.debugger) continue;
    const startMs = Math.max(0, stall.ts - visit.start);
    intervals.push({ startMs, endMs: startMs + Math.max(0, stall.durationMs) });
  }
  for (const inflate of inflates) {
    const startMs = Math.max(0, inflate.ts - visit.start);
    intervals.push({ startMs, endMs: startMs + Math.max(0, inflate.maxMs) });
  }

  intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let readyCursorMs: number | null = null;
  for (const interval of intervals) {
    const gate = (readyCursorMs ?? 0) + READY_HEURISTIC_QUIET_GAP_MS;
    if (interval.startMs > gate) break;
    const boundedEnd = Math.min(interval.endMs, READY_HEURISTIC_MAX_MS);
    if (readyCursorMs === null || boundedEnd > readyCursorMs) {
      readyCursorMs = boundedEnd;
    }
  }

  if (readyCursorMs === null) {
    let bestTtid: number | null = null;
    for (const run of startups) {
      if (run.displayedTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
      if (run.displayedTs < visit.start || run.displayedTs > visitEnd) continue;
      const ms = Math.max(0, run.displayedTs - visit.start);
      if (bestTtid === null || ms < bestTtid) bestTtid = ms;
    }
    if (bestTtid !== null) readyCursorMs = Math.min(bestTtid, READY_HEURISTIC_MAX_MS);
  }

  if (readyCursorMs === null && frames.length > 0) {
    let firstFrame: FrameSample | null = null;
    for (const sample of frames) {
      if (sample.frameCount <= 0) continue;
      if (firstFrame === null || sample.ts < firstFrame.ts) firstFrame = sample;
    }
    if (firstFrame !== null) {
      readyCursorMs = Math.min(
        Math.max(firstFrame.ts - visit.start, firstFrame.p90Ms),
        READY_HEURISTIC_MAX_MS,
      );
    }
  }

  if (readyCursorMs === null) return { ms: null };
  const finalMs = visitDurationMs > 0 ? Math.min(readyCursorMs, visitDurationMs) : readyCursorMs;
  return { ms: clampOffsetMs(finalMs), confidence: 'approximate' };
}

function accumulateFrameSample(
  sample: FrameSample,
  acc: VisitFrames,
): { total: number; late: number; frozen: number } {
  const total = Math.max(0, Math.trunc(sample.frameCount));
  let rawFrozen = 0;
  for (const duration of sample.durationsMs) {
    if (Number.isFinite(duration) && duration >= FROZEN_FRAME_MS) rawFrozen += 1;
  }
  const late = Math.min(total, Math.max(0, Math.trunc(sample.jankCount), rawFrozen));
  const frozen = Math.min(rawFrozen, late);
  acc.total += total;
  acc.late += late;
  acc.frozen += frozen;
  return { total, late, frozen };
}

function buildDetailRecord(
  visit: ScreenVisitRecord,
  screenKey: string,
  slot: DetailVisitSlot,
  spans: readonly StoredSpan[],
  methodStats: StoredMethodStats | null,
  storageReadAllowed: boolean,
  packageName: string,
): { detail: RecordedDetailRecord; spansDropped: number; methodStatsDropped: number } {
  const enterMono = parseMonoNs(visit.startMonoNs);
  const selfNsBySpan = computePerLinkSelfNs(spans);

  // Cap spans at MAX_DETAIL_SPANS_PER_VISIT keeping the longest spans first, then sorting by start offset.
  let selectedSpans = [...spans];
  let spansDropped = 0;
  let spansTruncated = false;
  if (selectedSpans.length > MAX_DETAIL_SPANS_PER_VISIT) {
    spansDropped = selectedSpans.length - MAX_DETAIL_SPANS_PER_VISIT;
    spansTruncated = true;
    selectedSpans.sort((a, b) => b.durationMs - a.durationMs || a.seqId - b.seqId);
    selectedSpans = selectedSpans.slice(0, MAX_DETAIL_SPANS_PER_VISIT);
  }
  selectedSpans.sort(
    (a, b) =>
      spanStartOffsetMs(a, visit, enterMono) - spanStartOffsetMs(b, visit, enterMono) || a.seqId - b.seqId,
  );

  // Remap (linkId, sdkSpanId) -> sequential 1..N so multi-link visits never collide on span IDs.
  const idMap = new Map<string, number>();
  for (let i = 0; i < selectedSpans.length; i += 1) {
    const s = selectedSpans[i]!;
    idMap.set(`${s.linkId}:${s.id}`, i + 1);
  }

  const labels: string[] = [];
  const labelIndex = new Map<string, number>();
  const libraries: string[] = [];
  const libraryIndex = new Map<string, number>();

  const internLabel = (raw: string): number => {
    const existing = labelIndex.get(raw);
    if (existing !== undefined) return existing;
    if (labels.length < MAX_DETAIL_LABELS - 1) {
      const idx = labels.length;
      labels.push(raw);
      labelIndex.set(raw, idx);
      return idx;
    }
    const overflow = labelIndex.get(LABEL_OVERFLOW_PLACEHOLDER);
    if (overflow !== undefined) return overflow;
    const idx = labels.length;
    labels.push(LABEL_OVERFLOW_PLACEHOLDER);
    labelIndex.set(LABEL_OVERFLOW_PLACEHOLDER, idx);
    return idx;
  };

  const internLibrary = (raw: string): number => {
    const existing = libraryIndex.get(raw);
    if (existing !== undefined) return existing;
    if (libraries.length < MAX_DETAIL_LIBRARIES - 1) {
      const idx = libraries.length;
      libraries.push(raw);
      libraryIndex.set(raw, idx);
      return idx;
    }
    const overflow = libraryIndex.get(LIBRARY_OVERFLOW_PLACEHOLDER);
    if (overflow !== undefined) return overflow;
    const idx = libraries.length;
    libraries.push(LIBRARY_OVERFLOW_PLACEHOLDER);
    libraryIndex.set(LIBRARY_OVERFLOW_PLACEHOLDER, idx);
    return idx;
  };

  if (!storageReadAllowed && selectedSpans.some((s) => s.kind === 'db')) {
    internLabel(DB_LABEL_HIDDEN);
  }

  const compactSpans: RecordedCompactSpan[] = [];
  const parentOf = new Map<number, number | null>();

  for (let i = 0; i < selectedSpans.length; i += 1) {
    const span = selectedSpans[i]!;
    const mappedId = i + 1;
    let mappedParent: number | null =
      span.parent !== undefined ? (idMap.get(`${span.linkId}:${span.parent}`) ?? null) : null;
    if (mappedParent === mappedId) mappedParent = null;

    const redacted = redactSpanName(span.kind, span.name, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    });
    const safeLabel =
      span.kind === 'db' && !storageReadAllowed
        ? DB_LABEL_HIDDEN
        : sanitizeSingleLine(redacted.name, MAX_SESSION_LABEL_CHARS, '');
    const nameIdx = internLabel(safeLabel);

    const rawLib = isThirdPartyLibrary(span.lib, packageName) ? span.lib : APP_LIBRARY_LABEL;
    const libIdx = internLibrary(redactLibraryLabel(rawLib, storageReadAllowed));

    const durationMs = round2(clamp(span.durationMs, 0, MAX_SESSION_DURATION_MS));
    const rawSelfMs = round2(clamp(nsToMs(selfNsBySpan.get(span) ?? 0n), 0, MAX_SESSION_DURATION_MS));
    const selfMs = Math.min(rawSelfMs, durationMs);
    const startOffsetMs = round2(
      clamp(spanStartOffsetMs(span, visit, enterMono), -MAX_SESSION_DURATION_MS, MAX_SESSION_DURATION_MS),
    );
    const thread: 'main' | number =
      span.thread === 'main'
        ? 'main'
        : Number.isSafeInteger(span.thread) && span.thread >= 1 && span.thread <= MAX_JAVA_INT
          ? span.thread
          : 1;

    parentOf.set(mappedId, mappedParent);
    compactSpans.push({
      id: mappedId,
      parent: mappedParent,
      kind: span.kind,
      nameIdx,
      ...(span.kind === 'db' && redacted.labelHidden === true ? { labelHidden: true as const } : {}),
      libIdx,
      thread,
      startOffsetMs,
      durationMs,
      selfMs,
      attribution: resolveSpanAttribution(span),
      confidence: resolveSpanConfidence(span),
      ...(span.carriedOver ? { carriedOver: true as const } : {}),
      ...(span.async ? { async: true as const } : {}),
    });
  }

  // Break any parent cycles before emitting so `parseDetailRecord` always passes.
  const visitedState = new Map<number, 1 | 2>();
  for (const span of compactSpans) {
    let cursor: number | null = span.id;
    const trail: number[] = [];
    while (cursor !== null) {
      const state = visitedState.get(cursor);
      if (state === 2) break;
      if (state === 1) {
        const lastInCycle = compactSpans[trail[trail.length - 1]! - 1];
        if (lastInCycle) lastInCycle.parent = null;
        break;
      }
      visitedState.set(cursor, 1);
      trail.push(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    for (const id of trail) visitedState.set(id, 2);
  }

  let recordedMethodStats: RecordedMethodStats | null = null;
  let methodStatsDropped = 0;
  if (methodStats !== null) {
    const sortedRows = [...methodStats.rows].sort((a, b) => {
      const diff = BigInt(b.totalNs) - BigInt(a.totalNs);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    });
    if (sortedRows.length > MAX_DETAIL_METHOD_STATS_ROWS) {
      methodStatsDropped = sortedRows.length - MAX_DETAIL_METHOD_STATS_ROWS;
    }
    const keptRows = sortedRows.slice(0, MAX_DETAIL_METHOD_STATS_ROWS);
    const outRows: RecordedMethodStatRow[] = [];
    for (const row of keptRows) {
      if (!Number.isSafeInteger(row.count) || row.count < 1) continue;
      const rawLib = isThirdPartyLibrary(row.lib, packageName) ? row.lib : APP_LIBRARY_LABEL;
      const libIdx = internLibrary(redactLibraryLabel(rawLib, storageReadAllowed));
      let methodIdx: number | undefined;
      if (row.method !== undefined) {
        const redactedMethod = redactSpanName('method', row.method, {
          storageReadAllowed,
          maxChars: MAX_SESSION_LABEL_CHARS,
        }).name;
        methodIdx = internLabel(sanitizeSingleLine(redactedMethod, MAX_SESSION_LABEL_CHARS, ''));
      }
      const totalMs = round2(clamp(Number(row.totalNs) / 1_000_000, 0, 1e12));
      const maxMs = Math.min(
        totalMs,
        round2(clamp(Number(row.maxNs) / 1_000_000, 0, MAX_SESSION_DURATION_MS)),
      );
      outRows.push({
        libIdx,
        ...(methodIdx !== undefined ? { methodIdx } : {}),
        count: row.count,
        totalMs,
        maxMs,
      });
    }
    recordedMethodStats = {
      truncated: methodStats.truncated || methodStatsDropped > 0,
      ...(methodStats.calls !== undefined && Number.isSafeInteger(methodStats.calls) && methodStats.calls >= 0
        ? { calls: methodStats.calls }
        : {}),
      ...(methodStats.probeNsPerCall !== undefined &&
      Number.isFinite(methodStats.probeNsPerCall) &&
      methodStats.probeNsPerCall >= 0
        ? { probeNsPerCall: round2(clamp(methodStats.probeNsPerCall, 0, 1_000_000)) }
        : {}),
      ...(methodStats.untracked !== undefined &&
      Number.isSafeInteger(methodStats.untracked) &&
      methodStats.untracked >= 0
        ? { untracked: methodStats.untracked }
        : {}),
      rows: outRows,
    };
  }

  const detail: RecordedDetailRecord = {
    type: 'detail',
    visitId: visit.id,
    screenKey,
    slot,
    labels,
    libraries,
    spans: compactSpans,
    spansTruncated,
    methodStats: recordedMethodStats,
  };

  while (!detailRecordFitsBudget(detail)) {
    if (detail.spans.length > 0) {
      detail.spans.pop();
      detail.spansTruncated = true;
      spansDropped += 1;
    } else if (detail.methodStats && detail.methodStats.rows.length > 0) {
      detail.methodStats.rows.pop();
      detail.methodStats.truncated = true;
      methodStatsDropped += 1;
    } else {
      break;
    }
  }

  return { detail, spansDropped, methodStatsDropped };
}

// ---------------------------------------------------------------------------
// File & crash-recovery helpers
// ---------------------------------------------------------------------------

function isMissingError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

async function readSmallRegularFile(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return await handle.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readFirstJsonlHeader(jsonlPath: string): Promise<RecordedSessionHeader | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(jsonlPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size === 0) return null;
    const toRead = Math.min(stats.size, MAX_HEADER_LINE_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    const slice = buf.toString('utf8', 0, bytesRead);
    const nl = slice.indexOf('\n');
    const firstLine = (nl === -1 ? slice : slice.slice(0, nl)).replace(/\r$/, '');
    const parsed = parseRecordedSessionLine(firstLine, 1);
    return parsed.ok && parsed.value.type === 'header' ? parsed.value : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeAtomicJsonFile(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload)}\n`;
  try {
    await writeFile(tempPath, text, { flag: 'wx', mode: 0o600 });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function loadSessionHeader(
  dir: string,
  id: string,
): Promise<{ header: RecordedSessionHeader | null; sizeBytes: number }> {
  const metaPath = path.join(dir, `${id}.meta.json`);
  const jsonlPath = path.join(dir, `${id}.jsonl`);

  const [metaStat, jsonlStat] = await Promise.all([
    stat(metaPath).catch(() => null),
    stat(jsonlPath).catch(() => null),
  ]);
  const sizeBytes = (metaStat?.isFile() ? metaStat.size : 0) + (jsonlStat?.isFile() ? jsonlStat.size : 0);

  const metaRaw = await readSmallRegularFile(metaPath, MAX_SMALL_META_BYTES);
  if (metaRaw !== null) {
    try {
      const parsed = parseRecordedSessionHeader(JSON.parse(metaRaw));
      if (parsed.ok) return { header: parsed.value, sizeBytes };
    } catch {
      // Fall back to line 1 of the JSONL file if the sidecar was corrupted.
    }
  }

  return { header: await readFirstJsonlHeader(jsonlPath), sizeBytes };
}

/**
 * Scans `dir` for leftover temp files and unfinished (`status: 'recording'`) sessions, rewriting
 * their `.meta.json` sidecars atomically to `status: 'interrupted'` so readers distinguish crashed
 * recordings from normal completions.
 */
export async function recoverInterruptedSessions(dir: string): Promise<RecoverInterruptedResult> {
  const recoveredIds: string[] = [];
  let removedTempFiles = 0;

  let dirStat;
  try {
    dirStat = await lstat(dir);
  } catch (error) {
    if (isMissingError(error)) return { recoveredIds, removedTempFiles };
    throw error;
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Reports sessions path ${dir} is not a real directory`);
  }

  const entries = await readdir(dir, { withFileTypes: true });
  const sessionIds = new Set<string>();

  for (const entry of entries) {
    if (entry.name.endsWith('.tmp') && entry.isFile()) {
      await unlink(path.join(dir, entry.name)).catch(() => undefined);
      removedTempFiles += 1;
      continue;
    }
    if (entry.name.endsWith('.meta.json')) {
      const id = entry.name.slice(0, -'.meta.json'.length);
      if (isValidRecordedSessionId(id)) sessionIds.add(id);
    } else if (entry.name.endsWith('.jsonl')) {
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (isValidRecordedSessionId(id)) sessionIds.add(id);
    }
  }

  for (const id of [...sessionIds].sort()) {
    try {
      const { header } = await loadSessionHeader(dir, id);
      if (!header || header.status !== 'recording') continue;
      const interrupted: RecordedSessionHeader = {
        ...header,
        status: 'interrupted',
        endedAt: null,
      };
      const metaPath = path.join(dir, `${id}.meta.json`);
      await writeAtomicJsonFile(metaPath, interrupted);
      recoveredIds.push(id);
    } catch (error) {
      log.warn(`Failed to recover interrupted session ${id}: ${errorMessage(error)}`);
    }
  }

  return { recoveredIds, removedTempFiles };
}

// ---------------------------------------------------------------------------
// Active recording state types
// ---------------------------------------------------------------------------

interface ScreenDetailTracker {
  scores: number[];
  slowest: { visitId: number; scoreMs: number } | null;
  median: { visitId: number; scoreMs: number } | null;
}

interface BucketAccumulator {
  index: number;
  frames: VisitFrames;
  cpuSum: number;
  cpuCount: number;
  cpuMax: number | null;
  memoryPssKbMax: number | null;
  stallCount: number;
  hasData: boolean;
}

type WriteTask =
  | { kind: 'line'; line: string; bytes: number }
  | { kind: 'meta'; header: RecordedSessionHeader }
  | { kind: 'finish'; header: RecordedSessionHeader };

interface ActiveRecording {
  readonly id: string;
  readonly jsonlPath: string;
  readonly metaPath: string;
  header: RecordedSessionHeader;
  readonly source: RecorderSessionSource;
  readonly unsubscribers: (() => void)[];
  readonly openVisitSpans: Map<number, StoredSpan[]>;
  readonly unattributedSpans: StoredSpan[];
  readonly recentFrames: FrameSample[];
  readonly recentStalls: StallSample[];
  readonly recentInflates: InflateSample[];
  readonly distinctScreens: Set<string>;
  readonly recordedVisitIds: Set<number>;
  readonly recordedStartupIds: Set<number>;
  readonly pendingStartups: Map<number, { run: AppStartupRun; timer: ReturnType<typeof setTimeout> | null }>;
  readonly detailTrackers: Map<string, ScreenDetailTracker>;
  readonly latestDetailByVisitId: Map<
    number,
    { screenKey: string; slots: Set<DetailVisitSlot>; visit: ScreenVisitRecord; readyCutoffMs: number | null }
  >;
  readonly emittedTruncationReasons: Set<TruncationReason>;
  readonly bucket: BucketAccumulator;
  bucketTimer: ReturnType<typeof setInterval> | null;
  bytesWritten: number;
  maxOffsetMs: number;
  visitsWritten: number;
  bucketsWritten: number;
  startupsWritten: number;
  crashesWritten: number;
  anrsWritten: number;
  truncationsWritten: number;
  bytesCapped: boolean;
  initialized: boolean;
  failed: boolean;
  abortedStoreFull: boolean;
  finished: boolean;
  handle: FileHandle | null;
  readonly queue: WriteTask[];
  queueBytes: number;
  draining: boolean;
  drainPromise: Promise<void> | null;
  resolveFinish: (() => void) | null;
  finishPromise: Promise<void>;
}

interface StoredSessionEntry {
  id: string;
  kept: boolean;
  startedAt: number;
  sizeBytes: number;
}

const STORE_FULL_NOTICE_MESSAGE =
  'Automatic session recording stopped: kept sessions fill the Reports store (30 sessions / 256 MiB limit). Unkeep or delete old sessions to resume recording.';

// ---------------------------------------------------------------------------
// SessionRecorder
// ---------------------------------------------------------------------------

/**
 * Automatically records every Lionscope profiling session to append-only `RecordedSessionV1` JSONL
 * files (`<id>.jsonl`) and atomic metadata sidecars (`<id>.meta.json`) under
 * `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions/`.
 *
 * Guarantees:
 * - Writes are asynchronous through a bounded queue; I/O errors are logged and surfaced via
 *   `onNotice`, never thrown into live profiling stores or collectors.
 * - Enforces all ADR 0006 §4 per-session bounds with R1 `truncated` markers and store-level
 *   eviction (oldest unkept sessions first, never removing kept sessions).
 * - Redacts URLs and hides DB / SQL labels before truncation in accordance with active privacy
 *   permissions (`storageRead`, `networkBodies`).
 */
export class SessionRecorder {
  readonly dir: string;
  private enabled: boolean;
  private readonly permissions: () => Readonly<Permissions>;
  private readonly now: () => number;
  private readonly bucketIntervalMs: number;
  private readonly useBucketTimer: boolean;
  private readonly startupSettleMs: number;
  private readonly maxVisits: number;
  private readonly maxBuckets: number;
  private readonly maxScreens: number;
  private readonly maxSessionBytes: number;
  private readonly maxStartups: number;
  private readonly maxCrashes: number;
  private readonly maxAnrs: number;
  private readonly maxStoredSessions: number;
  private readonly maxStoreBytes: number;
  private readonly maxQueueEntries: number;
  private readonly maxQueueBytes: number;
  private readonly onNotice: ((notice: RecorderNotice) => void) | undefined;

  private active: ActiveRecording | null = null;
  private notice: RecorderNotice | null = null;
  private estimatedStoreBytes = 0;
  private storeOps: Promise<void> = Promise.resolve();
  private readonly pendingFinishes = new Set<Promise<void>>();
  private readonly trackedFinishes = new WeakSet<Promise<void>>();
  private closed = false;

  constructor(options: SessionRecorderOptions = {}) {
    this.dir = options.dir ?? defaultReportsSessionsDir(options.env);
    this.enabled = options.enabled ?? true;
    this.permissions = options.permissions ?? (() => DEFAULT_PERMISSIONS);
    this.now = options.now ?? Date.now;
    this.bucketIntervalMs = options.bucketIntervalMs ?? SESSION_BUCKET_MS;
    this.useBucketTimer = options.useBucketTimer ?? true;
    this.startupSettleMs = options.startupSettleMs ?? DEFAULT_STARTUP_SETTLE_MS;
    this.maxVisits = options.maxVisits ?? MAX_SESSION_VISITS;
    this.maxBuckets = options.maxBuckets ?? MAX_SESSION_BUCKETS;
    this.maxScreens = options.maxScreens ?? MAX_SESSION_SCREENS;
    this.maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES;
    this.maxStartups = options.maxStartups ?? MAX_SESSION_STARTUPS;
    this.maxCrashes = options.maxCrashes ?? MAX_SESSION_CRASHES;
    this.maxAnrs = options.maxAnrs ?? MAX_SESSION_ANRS;
    this.maxStoredSessions = options.maxStoredSessions ?? MAX_STORED_SESSIONS;
    this.maxStoreBytes = options.maxStoreBytes ?? MAX_STORE_BYTES;
    this.maxQueueEntries = options.maxQueueEntries ?? DEFAULT_MAX_QUEUE_ENTRIES;
    this.maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.onNotice = options.onNotice;
  }

  status(): RecorderStatus {
    return {
      enabled: this.enabled,
      recording:
        this.active !== null && !this.active.finished && !this.active.failed && !this.active.abortedStoreFull,
      activeSessionId: this.active?.id ?? null,
      notice: this.notice,
    };
  }

  /** Marks any unfinished (`status: 'recording'`) sessions on disk as `interrupted` at server startup. */
  recoverInterrupted(): Promise<RecoverInterruptedResult> {
    let result: RecoverInterruptedResult = { recoveredIds: [], removedTempFiles: 0 };
    const op = this.storeOps.then(async () => {
      result = await recoverInterruptedSessions(this.dir);
    });
    this.storeOps = op.catch((error: unknown) => {
      log.warn(`Reports recovery failed: ${errorMessage(error)}`);
    });
    return op.then(() => result);
  }

  /** Enables or disables automatic recording. Disabling stops any active recording cleanly. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled && this.active) {
      void this.stopRecording();
    }
  }

  /**
   * Starts recording a profiling session synchronously (attaching listeners immediately while opening
   * files asynchronously). Returns the assigned session ID, or `null` when recording is disabled or closed.
   */
  startRecording(source: RecorderSessionSource, metadata: SessionRecorderMetadataInput): string | null {
    if (this.closed || !this.enabled) return null;
    if (this.active) {
      void this.stopRecording();
    }

    const perms = this.permissions();
    const id = this.allocateSessionId(source.startedAt);
    const header = buildInitialHeader(id, source.startedAt, metadata, {
      storageRead: perms.storageRead,
      networkBodies: perms.networkBodies,
    });
    const headerLine = `${JSON.stringify(header)}\n`;
    const headerBytes = Buffer.byteLength(headerLine, 'utf8');

    let resolveFinish: (() => void) | null = null;
    const finishPromise = new Promise<void>((resolve) => {
      resolveFinish = resolve;
    });

    const recording: ActiveRecording = {
      id,
      jsonlPath: path.join(this.dir, `${id}.jsonl`),
      metaPath: path.join(this.dir, `${id}.meta.json`),
      header,
      source,
      unsubscribers: [],
      openVisitSpans: new Map(),
      unattributedSpans: [],
      recentFrames: [],
      recentStalls: [],
      recentInflates: [],
      distinctScreens: new Set(),
      recordedVisitIds: new Set(),
      recordedStartupIds: new Set(),
      pendingStartups: new Map(),
      detailTrackers: new Map(),
      latestDetailByVisitId: new Map(),
      emittedTruncationReasons: new Set(),
      bucket: {
        index: 0,
        frames: { total: 0, late: 0, frozen: 0 },
        cpuSum: 0,
        cpuCount: 0,
        cpuMax: null,
        memoryPssKbMax: null,
        stallCount: 0,
        hasData: false,
      },
      bucketTimer: null,
      bytesWritten: headerBytes,
      maxOffsetMs: 0,
      visitsWritten: 0,
      bucketsWritten: 0,
      startupsWritten: 0,
      crashesWritten: 0,
      anrsWritten: 0,
      truncationsWritten: 0,
      bytesCapped: false,
      initialized: false,
      failed: false,
      abortedStoreFull: false,
      finished: false,
      handle: null,
      queue: [],
      queueBytes: 0,
      draining: false,
      drainPromise: null,
      resolveFinish,
      finishPromise,
    };

    this.active = recording;
    this.subscribeSources(recording);

    if (this.useBucketTimer) {
      const timer = setInterval(() => {
        if (this.active !== recording || recording.finished) return;
        this.advanceBucketsTo(recording, this.now());
      }, this.bucketIntervalMs);
      timer.unref?.();
      recording.bucketTimer = timer;
    }

    // Open file after serialized store-level eviction check completes.
    this.storeOps = this.storeOps
      .then(() => this.initializeRecording(recording, headerLine, headerBytes))
      .catch((error: unknown) => {
        this.failRecording(recording, error);
      });

    return id;
  }

  /** Updates header metadata (app version, debuggable, network type, SDK options) atomically in `<id>.meta.json`. */
  updateMetadata(patch: SessionRecorderMetadataPatch): void {
    const recording = this.active;
    if (!recording || recording.finished || recording.failed || recording.abortedStoreFull) return;

    const current = recording.header;
    const nextApp: RecordedAppInfo = {
      ...current.app,
      ...(patch.app?.versionName !== undefined
        ? { versionName: sanitizeNullableText(patch.app.versionName, 128) }
        : {}),
      ...(patch.app?.versionCode !== undefined
        ? {
            versionCode:
              patch.app.versionCode !== null &&
              Number.isSafeInteger(patch.app.versionCode) &&
              patch.app.versionCode >= 0
                ? patch.app.versionCode
                : null,
          }
        : {}),
      ...(patch.app?.debuggable !== undefined ? { debuggable: patch.app.debuggable } : {}),
      ...(patch.app?.sdkVersion !== undefined
        ? { sdkVersion: sanitizeNullableText(patch.app.sdkVersion, 64) }
        : {}),
      ...(patch.app?.sdkOptions !== undefined
        ? { sdkOptions: normalizeSdkOptions(patch.app.sdkOptions) }
        : {}),
    };

    const nextDevice: RecordedDeviceInfo = {
      ...current.device,
      ...(patch.device?.model !== undefined ? { model: sanitizeNullableText(patch.device.model, 128) } : {}),
      ...(patch.device?.apiLevel !== undefined
        ? {
            apiLevel:
              patch.device.apiLevel !== null &&
              Number.isSafeInteger(patch.device.apiLevel) &&
              patch.device.apiLevel >= 1 &&
              patch.device.apiLevel <= 1000
                ? patch.device.apiLevel
                : null,
          }
        : {}),
      ...(patch.device?.emulator !== undefined ? { emulator: Boolean(patch.device.emulator) } : {}),
      ...(patch.device?.renderer !== undefined ? { renderer: patch.device.renderer } : {}),
      ...(patch.device?.refreshRateHz !== undefined
        ? {
            refreshRateHz:
              patch.device.refreshRateHz !== null &&
              Number.isFinite(patch.device.refreshRateHz) &&
              patch.device.refreshRateHz >= 1 &&
              patch.device.refreshRateHz <= 1000
                ? round2(patch.device.refreshRateHz)
                : null,
          }
        : {}),
      ...(patch.device?.cores !== undefined
        ? {
            cores:
              patch.device.cores !== null &&
              Number.isSafeInteger(patch.device.cores) &&
              patch.device.cores >= 1 &&
              patch.device.cores <= 1024
                ? patch.device.cores
                : null,
          }
        : {}),
    };

    const nextNetwork: RecordedNetworkInfo = {
      ...current.network,
      ...(patch.network?.type !== undefined ? { type: patch.network.type } : {}),
      ...(patch.network?.mocksActive !== undefined
        ? { mocksActive: Boolean(patch.network.mocksActive) }
        : {}),
    };

    const nextTitle =
      patch.title !== undefined ? sanitizeTitle(patch.title, current.app.packageName) : current.title;
    const updated: RecordedSessionHeader = {
      ...current,
      title: nextTitle,
      app: nextApp,
      device: nextDevice,
      network: nextNetwork,
    };

    recording.header = updated;
    this.enqueueTask(recording, { kind: 'meta', header: updated });
  }

  /** Flushes all pending startups, queued writes, and in-flight finalizations to disk (never rejects). */
  async flush(): Promise<void> {
    const recording = this.active;
    if (recording) {
      this.flushPendingStartups(recording);
    }
    await this.storeOps.catch(() => undefined);
    if (recording) {
      await this.drainQueue(recording);
    }
    if (this.pendingFinishes.size > 0) {
      await Promise.all([...this.pendingFinishes]);
    }
  }

  /** Finalizes the active recording (`status: 'complete'`), closes its file handle, and resolves when flushed. */
  stopRecording(): Promise<void> {
    const recording = this.active;
    if (!recording) {
      return Promise.all([this.storeOps.catch(() => undefined), ...this.pendingFinishes]).then(
        () => undefined,
      );
    }
    if (recording.finished) return recording.finishPromise;

    this.active = null;
    this.finalizeRecording(recording, 'complete');
    return recording.finishPromise;
  }

  /** Stops any active recording and waits for all background disk operations to settle. */
  async close(): Promise<void> {
    this.closed = true;
    await this.stopRecording();
    await this.storeOps.catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Store subscriptions & event handlers
  // -------------------------------------------------------------------------

  private allocateSessionId(startedAt: number): string {
    const candidate = generateRecordedSessionId(startedAt);
    return isValidRecordedSessionId(candidate) ? candidate : `ses_${randomBytes(6).toString('hex')}`;
  }

  private subscribeSources(recording: ActiveRecording): void {
    const { source } = recording;

    recording.unsubscribers.push(
      source.visits.subscribeClosed((visit) => this.onVisitClosed(recording, visit)),
    );

    if (source.spans.subscribeBatch) {
      recording.unsubscribers.push(
        source.spans.subscribeBatch((spans) => this.onSpansBatch(recording, spans)),
      );
    }

    if (source.methodStats?.subscribe) {
      recording.unsubscribers.push(
        source.methodStats.subscribe((stats) => this.onMethodStats(recording, stats)),
      );
    }

    if (source.startups) {
      for (const existing of source.startups.list()) {
        this.onStartupRun(recording, existing);
      }
      recording.unsubscribers.push(source.startups.subscribe((run) => this.onStartupRun(recording, run)));
    }

    recording.unsubscribers.push(
      source.subscribeStream('cpu', (items) => {
        for (const item of items) this.onCpuSample(recording, item);
      }),
      source.subscribeStream('memory', (items) => {
        for (const item of items) this.onMemorySample(recording, item);
      }),
      source.subscribeStream('frames', (items) => {
        for (const item of items) this.onFrameSample(recording, item);
      }),
      source.subscribeStream('stalls', (items) => {
        for (const item of items) this.onStallSample(recording, item);
      }),
      source.subscribeStream('inflates', (items) => {
        for (const item of items) this.onInflateSample(recording, item);
      }),
    );

    if (source.subscribeCrash) {
      recording.unsubscribers.push(source.subscribeCrash((crash) => this.onCrash(recording, crash.ts)));
    }

    if (source.subscribeAnr) {
      recording.unsubscribers.push(source.subscribeAnr((anr) => this.onAnr(recording, anr.ts)));
    }
  }

  private effectiveStorageRead(recording: ActiveRecording): boolean {
    return recording.header.privacy.storageRead && this.permissions().storageRead;
  }

  private relativeMs(recording: ActiveRecording, ts: number): number {
    return clampOffsetMs(ts - recording.header.startedAt);
  }

  private noteOffset(recording: ActiveRecording, offsetMs: number): void {
    if (Number.isFinite(offsetMs) && offsetMs > recording.maxOffsetMs) {
      recording.maxOffsetMs = Math.min(offsetMs, MAX_SESSION_DURATION_MS);
    }
  }

  private onSpansBatch(recording: ActiveRecording, spans: readonly StoredSpan[]): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    for (const span of spans) {
      if (span.visitId !== null) {
        let list = recording.openVisitSpans.get(span.visitId);
        if (!list) {
          list = [];
          recording.openVisitSpans.set(span.visitId, list);
        }
        if (list.length < MAX_OPEN_VISIT_SPANS) list.push(span);
      } else {
        if (recording.unattributedSpans.length >= MAX_UNATTRIBUTED_SPANS) {
          recording.unattributedSpans.shift();
        }
        recording.unattributedSpans.push(span);
      }
    }
  }

  private onCpuSample(recording: ActiveRecording, sample: CpuSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    const pct = clamp(sample.percent, 0, 100);
    recording.bucket.cpuSum += pct;
    recording.bucket.cpuCount += 1;
    recording.bucket.cpuMax = recording.bucket.cpuMax === null ? pct : Math.max(recording.bucket.cpuMax, pct);
    recording.bucket.hasData = true;
  }

  private onMemorySample(recording: ActiveRecording, sample: MemorySample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    const pss = clamp(sample.totalPssKb, 0, 1e12);
    recording.bucket.memoryPssKbMax =
      recording.bucket.memoryPssKbMax === null ? pss : Math.max(recording.bucket.memoryPssKbMax, pss);
    recording.bucket.hasData = true;
  }

  private onFrameSample(recording: ActiveRecording, sample: FrameSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    accumulateFrameSample(sample, recording.bucket.frames);
    recording.bucket.hasData = true;

    recording.recentFrames.push(sample);
    if (recording.recentFrames.length > MAX_RECENT_SAMPLES) {
      recording.recentFrames.shift();
    }
  }

  private onStallSample(recording: ActiveRecording, sample: StallSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    this.advanceBucketsTo(recording, sample.ts);
    if (!sample.debugger) {
      recording.bucket.stallCount += 1;
      recording.bucket.hasData = true;
    }
    recording.recentStalls.push(sample);
    if (recording.recentStalls.length > MAX_RECENT_SAMPLES) {
      recording.recentStalls.shift();
    }
  }

  private onInflateSample(recording: ActiveRecording, sample: InflateSample): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    recording.recentInflates.push(sample);
    if (recording.recentInflates.length > MAX_RECENT_SAMPLES) {
      recording.recentInflates.shift();
    }
  }

  private onVisitClosed(recording: ActiveRecording, visit: ScreenVisitRecord): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (visit.end === null || !Number.isSafeInteger(visit.id) || visit.id < 1) return;
    if (recording.recordedVisitIds.has(visit.id)) return;

    this.advanceBucketsTo(recording, visit.end);

    const storageReadAllowed = this.effectiveStorageRead(recording);
    const { screenKey, label } = redactScreenRef(visit.screen, storageReadAllowed);

    if (recording.visitsWritten >= this.maxVisits) {
      recording.openVisitSpans.delete(visit.id);
      this.emitTruncationOnce(recording, 'max_visits', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    if (!recording.distinctScreens.has(screenKey) && recording.distinctScreens.size >= this.maxScreens) {
      recording.openVisitSpans.delete(visit.id);
      this.emitTruncationOnce(recording, 'max_screens', this.relativeMs(recording, visit.end), {
        visitId: visit.id,
        screenKey,
      });
      return;
    }

    // Gather attributed spans from the closed visit's tracked list plus SpanStore.forVisit (merging by seqId).
    const tracked = recording.openVisitSpans.get(visit.id);
    recording.openVisitSpans.delete(visit.id);
    const storeSpans = recording.source.spans.forVisit(visit.id);
    const spanBySeq = new Map<number, StoredSpan>();
    if (tracked) {
      for (const s of tracked) spanBySeq.set(s.seqId, s);
    }
    for (const s of storeSpans) spanBySeq.set(s.seqId, s);
    const visitSpans = [...spanBySeq.values()];

    const visitEnd = visit.end;
    const visitFramesList = recording.recentFrames.filter((f) => f.ts >= visit.start && f.ts <= visitEnd);
    const visitStalls = recording.recentStalls.filter((s) => s.ts >= visit.start && s.ts < visitEnd);
    const visitInflates = recording.recentInflates.filter((i) => i.ts >= visit.start && i.ts < visitEnd);
    const startups = recording.source.startups?.list() ?? [];

    const frames: VisitFrames = { total: 0, late: 0, frozen: 0 };
    for (const f of visitFramesList) accumulateFrameSample(f, frames);

    let stallCount = 0;
    let stallBlockedMs = 0;
    for (const s of visitStalls) {
      if (s.debugger) continue;
      stallCount += 1;
      stallBlockedMs += Math.max(0, s.durationMs);
    }

    const ready = computeVisitTimeToReady(
      visit,
      visitSpans,
      visitStalls,
      visitInflates,
      visitFramesList,
      startups,
    );
    const breakdown = buildVisitBreakdown(visitSpans, visit, ready.ms, recording.header.app.packageName);

    const enterMs = this.relativeMs(recording, visit.start);
    const exitMs = Math.max(enterMs, this.relativeMs(recording, visitEnd));
    const durationMs = clampOffsetMs(Math.max(0, visitEnd - visit.start));

    const record: RecordedVisitRecord = {
      type: 'visit',
      visitId: visit.id,
      screenKey,
      label,
      enterMs,
      exitMs,
      timeToReadyMs: ready.ms,
      ...(ready.confidence !== undefined ? { timeToReadyConfidence: ready.confidence } : {}),
      durationMs,
      ongoing: false,
      frames,
      stalls: {
        count: stallCount,
        blockedMs: round2(clamp(stallBlockedMs, 0, 1e12)),
      },
      breakdown,
    };

    const appended = this.appendRecord(recording, record, exitMs);
    if (!appended) return;

    recording.visitsWritten += 1;
    recording.distinctScreens.add(screenKey);
    recording.recordedVisitIds.add(visit.id);
    this.pruneOldSamples(recording);

    const methodStats = recording.source.methodStats?.getByVisitId(visit.id) ?? null;
    this.maybeWriteDetails(recording, visit, screenKey, ready.ms, exitMs, visitSpans, methodStats);
  }

  private maybeWriteDetails(
    recording: ActiveRecording,
    visit: ScreenVisitRecord,
    screenKey: string,
    readyMs: number | null,
    atMs: number,
    visitSpans: readonly StoredSpan[],
    methodStats: StoredMethodStats | null,
  ): void {
    if (visitSpans.length === 0 && methodStats === null) return;

    const scoreMs = readyMs ?? Math.max(0, (visit.end ?? visit.start) - visit.start);
    let tracker = recording.detailTrackers.get(screenKey);
    if (!tracker) {
      tracker = { scores: [], slowest: null, median: null };
      recording.detailTrackers.set(screenKey, tracker);
    }

    // Insert score keeping sorted ascending for O(1) running median.
    let lo = 0;
    let hi = tracker.scores.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tracker.scores[mid]! < scoreMs) lo = mid + 1;
      else hi = mid;
    }
    tracker.scores.splice(lo, 0, scoreMs);

    const n = tracker.scores.length;
    const runningMedian =
      n % 2 === 1 ? tracker.scores[(n - 1) / 2]! : (tracker.scores[n / 2 - 1]! + tracker.scores[n / 2]!) / 2;

    const slotsToWrite: DetailVisitSlot[] = [];
    if (tracker.slowest === null || scoreMs > tracker.slowest.scoreMs) {
      tracker.slowest = { visitId: visit.id, scoreMs };
      slotsToWrite.push('slowest');
    }

    const prevMedian = tracker.median;
    const dist = Math.abs(scoreMs - runningMedian);
    const prevDist = prevMedian ? Math.abs(prevMedian.scoreMs - runningMedian) : Infinity;
    const replaceInitialAlias =
      prevMedian !== null &&
      prevMedian.visitId === tracker.slowest?.visitId &&
      visit.id !== tracker.slowest.visitId;
    const meaningfulImprovement = dist < prevDist && prevDist - dist >= Math.max(5, runningMedian * 0.02);

    if (prevMedian === null || replaceInitialAlias || meaningfulImprovement) {
      tracker.median = { visitId: visit.id, scoreMs };
      slotsToWrite.push('median');
    }

    if (slotsToWrite.length === 0) return;

    const storageReadAllowed = this.effectiveStorageRead(recording);
    let trackedEntry = recording.latestDetailByVisitId.get(visit.id);
    if (!trackedEntry) {
      trackedEntry = { screenKey, slots: new Set(), visit, readyCutoffMs: readyMs };
      recording.latestDetailByVisitId.set(visit.id, trackedEntry);
    }

    for (const slot of slotsToWrite) {
      const built = buildDetailRecord(
        visit,
        screenKey,
        slot,
        visitSpans,
        methodStats,
        storageReadAllowed,
        recording.header.app.packageName,
      );
      if (this.appendRecord(recording, built.detail, atMs)) {
        trackedEntry.slots.add(slot);
        if (built.spansDropped > 0) {
          this.emitTruncationOnce(recording, 'max_detail_spans', atMs, {
            dropped: built.spansDropped,
            screenKey,
            visitId: visit.id,
          });
        }
        if (built.methodStatsDropped > 0) {
          this.emitTruncationOnce(recording, 'max_detail_method_stats', atMs, {
            dropped: built.methodStatsDropped,
            screenKey,
            visitId: visit.id,
          });
        }
      }
    }

    // Evict stale visit references no longer occupying either active slot on this screen.
    const activeSlowest = tracker.slowest?.visitId;
    const activeMedian = tracker.median?.visitId;
    for (const [keptVisitId, info] of recording.latestDetailByVisitId) {
      if (info.screenKey !== screenKey) continue;
      if (keptVisitId !== activeSlowest && keptVisitId !== activeMedian) {
        recording.latestDetailByVisitId.delete(keptVisitId);
      }
    }
  }

  private onMethodStats(recording: ActiveRecording, stats: StoredMethodStats): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (stats.visitId === null || !recording.recordedVisitIds.has(stats.visitId)) return;

    const tracker = recording.detailTrackers;
    const info = recording.latestDetailByVisitId.get(stats.visitId);
    if (!info) return;

    const screenTracker = tracker.get(info.screenKey);
    if (!screenTracker) return;

    const activeSlots: DetailVisitSlot[] = [];
    if (screenTracker.slowest?.visitId === stats.visitId) activeSlots.push('slowest');
    if (screenTracker.median?.visitId === stats.visitId) activeSlots.push('median');
    if (activeSlots.length === 0) return;

    const storageReadAllowed = this.effectiveStorageRead(recording);
    const spans = recording.source.spans.forVisit(stats.visitId);
    const atMs = this.relativeMs(recording, stats.ts);

    for (const slot of activeSlots) {
      const built = buildDetailRecord(
        info.visit,
        info.screenKey,
        slot,
        spans,
        stats,
        storageReadAllowed,
        recording.header.app.packageName,
      );
      this.appendRecord(recording, built.detail, atMs);
    }
  }

  private onStartupRun(recording: ActiveRecording, run: AppStartupRun): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    if (recording.recordedStartupIds.has(run.id)) return;
    if (run.ttidMs === null && run.ttfdMs === null) return;

    const existing = recording.pendingStartups.get(run.id);
    if (existing) {
      existing.run = run;
      if (run.ttfdMs !== null && run.type !== 'unknown') {
        if (existing.timer) clearTimeout(existing.timer);
        recording.pendingStartups.delete(run.id);
        this.writeStartupRecord(recording, run);
      }
      return;
    }

    if (this.startupSettleMs <= 0 || (run.ttfdMs !== null && run.type !== 'unknown')) {
      this.writeStartupRecord(recording, run);
      return;
    }

    const timer = setTimeout(() => {
      const pending = recording.pendingStartups.get(run.id);
      if (!pending || recording.finished) return;
      recording.pendingStartups.delete(run.id);
      this.writeStartupRecord(recording, pending.run);
    }, this.startupSettleMs);
    timer.unref?.();
    recording.pendingStartups.set(run.id, { run, timer });
  }

  private flushPendingStartups(recording: ActiveRecording): void {
    for (const [id, entry] of recording.pendingStartups) {
      if (entry.timer) clearTimeout(entry.timer);
      recording.pendingStartups.delete(id);
      this.writeStartupRecord(recording, entry.run);
    }
  }

  private writeStartupRecord(recording: ActiveRecording, run: AppStartupRun): void {
    if (recording.recordedStartupIds.has(run.id)) return;

    const atMs = clamp(
      round2(run.ts - recording.header.startedAt),
      -MAX_STARTUP_DURATION_MS,
      MAX_SESSION_DURATION_MS,
    );
    if (recording.startupsWritten >= this.maxStartups) {
      recording.recordedStartupIds.add(run.id);
      this.emitTruncationOnce(recording, 'max_startups', Math.max(0, atMs));
      return;
    }

    const ttidMs =
      run.ttidMs !== null && Number.isFinite(run.ttidMs)
        ? round2(clamp(run.ttidMs, 0, MAX_STARTUP_DURATION_MS))
        : null;
    const ttfdMs =
      run.ttfdMs !== null && Number.isFinite(run.ttfdMs)
        ? round2(clamp(run.ttfdMs, 0, MAX_STARTUP_DURATION_MS))
        : null;

    const phases: AppStartupPhase[] = run.phases.slice(0, MAX_STARTUP_PHASES).map((phase) => ({
      kind: phase.kind,
      startMs: round2(clamp(phase.startMs, 0, MAX_STARTUP_DURATION_MS)),
      durationMs: round2(clamp(phase.durationMs, 0, MAX_STARTUP_DURATION_MS)),
    }));

    const record: RecordedStartupRecord = {
      type: 'startup',
      atMs,
      launchType: run.type,
      ttidMs,
      ttfdMs,
      source: run.source,
      phases,
    };

    if (this.appendRecord(recording, record, Math.max(0, atMs))) {
      recording.startupsWritten += 1;
      recording.recordedStartupIds.add(run.id);
    }
  }

  private onCrash(recording: ActiveRecording, ts: number): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.crashesWritten >= this.maxCrashes) {
      this.emitTruncationOnce(recording, 'max_crashes', atMs);
      return;
    }
    const screen = this.currentScreenKey(recording);
    const record: RecordedCrashRecord = { type: 'crash', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.crashesWritten += 1;
    }
  }

  private onAnr(recording: ActiveRecording, ts: number): void {
    if (recording.finished || recording.failed || recording.abortedStoreFull) return;
    const atMs = this.relativeMs(recording, ts);
    if (recording.anrsWritten >= this.maxAnrs) {
      this.emitTruncationOnce(recording, 'max_anrs', atMs);
      return;
    }
    const screen = this.currentScreenKey(recording);
    const record: RecordedAnrRecord = { type: 'anr', atMs, screen };
    if (this.appendRecord(recording, record, atMs)) {
      recording.anrsWritten += 1;
    }
  }

  private currentScreenKey(recording: ActiveRecording): string | null {
    const activeScreen = recording.source.currentScreen();
    if (!activeScreen) return null;
    return redactScreenRef(activeScreen, this.effectiveStorageRead(recording)).screenKey;
  }

  private advanceBucketsTo(recording: ActiveRecording, ts: number): void {
    const offset = Math.max(0, ts - recording.header.startedAt);
    const targetIndex = Math.floor(offset / this.bucketIntervalMs);
    while (recording.bucket.index < targetIndex) {
      if (recording.bucketsWritten >= this.maxBuckets) {
        this.emitTruncationOnce(
          recording,
          'max_buckets',
          clampOffsetMs(recording.bucket.index * this.bucketIntervalMs),
        );
        recording.bucket.index = targetIndex;
        this.resetBucket(recording.bucket);
        return;
      }
      this.flushCurrentBucket(recording);
      recording.bucket.index += 1;
      this.resetBucket(recording.bucket);
    }
  }

  private flushCurrentBucket(recording: ActiveRecording): void {
    if (recording.bucketsWritten >= this.maxBuckets) {
      this.emitTruncationOnce(
        recording,
        'max_buckets',
        clampOffsetMs(recording.bucket.index * this.bucketIntervalMs),
      );
      return;
    }
    const atMs = clampOffsetMs(recording.bucket.index * this.bucketIntervalMs);
    const b = recording.bucket;
    const cpuMean = b.cpuCount > 0 ? round2(clamp(b.cpuSum / b.cpuCount, 0, 100)) : null;
    const cpuMaxRaw = b.cpuMax !== null ? round2(clamp(b.cpuMax, 0, 100)) : null;
    const cpuMax = cpuMean !== null && cpuMaxRaw !== null ? Math.max(cpuMean, cpuMaxRaw) : cpuMaxRaw;

    const record: RecordedBucketRecord = {
      type: 'bucket',
      atMs,
      frames: { ...b.frames },
      cpuPercent: { mean: cpuMean, max: cpuMax },
      memoryPssKbMax: b.memoryPssKbMax !== null ? round2(clamp(b.memoryPssKbMax, 0, 1e12)) : null,
      stallCount: b.stallCount,
      screen: this.currentScreenKey(recording),
    };
    if (this.appendRecord(recording, record, atMs)) {
      recording.bucketsWritten += 1;
    }
  }

  private resetBucket(bucket: BucketAccumulator): void {
    bucket.frames = { total: 0, late: 0, frozen: 0 };
    bucket.cpuSum = 0;
    bucket.cpuCount = 0;
    bucket.cpuMax = null;
    bucket.memoryPssKbMax = null;
    bucket.stallCount = 0;
    bucket.hasData = false;
  }

  private pruneOldSamples(recording: ActiveRecording): void {
    const openStart = recording.source.visits.currentOpen()?.start;
    if (openStart === undefined) {
      recording.recentFrames.length = 0;
      recording.recentStalls.length = 0;
      recording.recentInflates.length = 0;
      return;
    }
    while (recording.recentFrames.length > 0 && recording.recentFrames[0]!.ts < openStart) {
      recording.recentFrames.shift();
    }
    while (recording.recentStalls.length > 0 && recording.recentStalls[0]!.ts < openStart) {
      recording.recentStalls.shift();
    }
    while (recording.recentInflates.length > 0 && recording.recentInflates[0]!.ts < openStart) {
      recording.recentInflates.shift();
    }
  }

  // -------------------------------------------------------------------------
  // Serialization, bounds & bounded async write queue
  // -------------------------------------------------------------------------

  private appendRecord(recording: ActiveRecording, record: RecordedSessionRecord, offsetMs: number): boolean {
    if (recording.finished || recording.failed || recording.abortedStoreFull || recording.bytesCapped) {
      return false;
    }

    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');

    if (bytes - 1 > MAX_SESSION_JSONL_LINE_BYTES) {
      return false;
    }

    if (recording.bytesWritten + bytes + TRUNCATION_MARKER_RESERVE_BYTES > this.maxSessionBytes) {
      recording.bytesCapped = true;
      this.emitTruncationOnce(recording, 'max_session_bytes', clampOffsetMs(offsetMs), {
        limit: this.maxSessionBytes,
        limitKind: 'bytes',
      });
      return false;
    }

    if (!this.enqueueTask(recording, { kind: 'line', line, bytes })) {
      return false;
    }
    recording.bytesWritten += bytes;
    this.noteOffset(recording, offsetMs);
    return true;
  }

  private emitTruncationOnce(
    recording: ActiveRecording,
    reason: TruncationReason,
    atMs: number,
    options: CreateTruncationMarkerOptions = {},
  ): void {
    if (recording.emittedTruncationReasons.has(reason)) return;
    if (recording.truncationsWritten >= MAX_SESSION_TRUNCATION_MARKERS) return;
    recording.emittedTruncationReasons.add(reason);

    const safeAtMs = clampOffsetMs(atMs);
    const marker = createTruncationMarker(reason, safeAtMs, options);
    const line = `${JSON.stringify(marker)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (recording.bytesWritten + bytes > this.maxSessionBytes) return;

    if (this.enqueueTask(recording, { kind: 'line', line, bytes })) {
      recording.bytesWritten += bytes;
      recording.truncationsWritten += 1;
      this.noteOffset(recording, safeAtMs);
    }
  }

  private enqueueTask(recording: ActiveRecording, task: WriteTask): boolean {
    if (recording.failed || recording.abortedStoreFull) return false;

    if (task.kind === 'line') {
      if (
        recording.queue.length >= this.maxQueueEntries ||
        recording.queueBytes + task.bytes > this.maxQueueBytes
      ) {
        this.surfaceNotice(
          'reports_write_error',
          'Session recorder write queue full; dropping a record to avoid blocking profiling.',
        );
        return false;
      }
      recording.queue.push(task);
      recording.queueBytes += task.bytes;
    } else {
      recording.queue.push(task);
    }

    this.scheduleDrain(recording);
    return true;
  }

  private scheduleDrain(recording: ActiveRecording): void {
    if (!recording.initialized || recording.draining || recording.queue.length === 0) return;
    void this.drainQueue(recording);
  }

  private drainQueue(recording: ActiveRecording): Promise<void> {
    if (recording.drainPromise) return recording.drainPromise;
    if (!recording.initialized || recording.queue.length === 0) return Promise.resolve();

    recording.draining = true;
    const promise = (async () => {
      while (recording.queue.length > 0) {
        const head = recording.queue[0]!;
        if (head.kind === 'line') {
          let batch = '';
          let batchBytes = 0;
          while (recording.queue.length > 0 && recording.queue[0]!.kind === 'line') {
            const next = recording.queue.shift() as Extract<WriteTask, { kind: 'line' }>;
            recording.queueBytes = Math.max(0, recording.queueBytes - next.bytes);
            batch += next.line;
            batchBytes += next.bytes;
            if (batchBytes >= 64 * 1024) break;
          }
          if (recording.abortedStoreFull || recording.failed || !recording.handle) continue;

          if (this.estimatedStoreBytes + batchBytes > this.maxStoreBytes) {
            const room = await this.ensureMidSessionStoreQuota(recording, batchBytes);
            if (!room) {
              return;
            }
          }

          await recording.handle.write(batch, null, 'utf8');
          this.estimatedStoreBytes += batchBytes;
          continue;
        }

        recording.queue.shift();
        if (head.kind === 'meta') {
          if (recording.abortedStoreFull || recording.failed) continue;
          await writeAtomicJsonFile(recording.metaPath, head.header);
          continue;
        }

        if (head.kind === 'finish') {
          await recording.handle?.close().catch(() => undefined);
          recording.handle = null;
          if (!recording.abortedStoreFull && !recording.failed) {
            await writeAtomicJsonFile(recording.metaPath, head.header);
          }
          recording.resolveFinish?.();
        }
      }
    })()
      .catch((error: unknown) => {
        this.failRecording(recording, error);
      })
      .finally(() => {
        recording.draining = false;
        recording.drainPromise = null;
        if (recording.queue.length > 0 && !recording.failed) {
          this.scheduleDrain(recording);
        }
      });

    recording.drainPromise = promise;
    return promise;
  }

  // -------------------------------------------------------------------------
  // Store-level eviction, quota & finalization
  // -------------------------------------------------------------------------

  private async scanSessions(excludeId?: string): Promise<{
    sessions: StoredSessionEntry[];
    totalCount: number;
    totalBytes: number;
  }> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if (isMissingError(error)) return { sessions: [], totalCount: 0, totalBytes: 0 };
      throw error;
    }

    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.name.endsWith('.meta.json')) {
        const id = entry.name.slice(0, -'.meta.json'.length);
        if (isValidRecordedSessionId(id) && id !== excludeId) ids.add(id);
      } else if (entry.name.endsWith('.jsonl')) {
        const id = entry.name.slice(0, -'.jsonl'.length);
        if (isValidRecordedSessionId(id) && id !== excludeId) ids.add(id);
      }
    }

    const sessions: StoredSessionEntry[] = [];
    let totalBytes = 0;

    for (const id of ids) {
      const { header, sizeBytes } = await loadSessionHeader(this.dir, id);
      totalBytes += sizeBytes;
      sessions.push({
        id,
        kept: header?.kept ?? false,
        startedAt: header?.startedAt ?? 0,
        sizeBytes,
      });
    }

    sessions.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { sessions, totalCount: sessions.length, totalBytes };
  }

  private async ensureStoreQuota(
    neededCount: number,
    neededBytes: number,
    excludeId?: string,
  ): Promise<boolean> {
    const scan = await this.scanSessions(excludeId);
    let remainingCount = scan.totalCount;
    let remainingBytes = scan.totalBytes;

    for (const entry of scan.sessions) {
      const countOk = remainingCount + neededCount <= this.maxStoredSessions;
      const bytesOk = remainingBytes + neededBytes <= this.maxStoreBytes;
      if (countOk && bytesOk) break;
      if (entry.kept) continue;

      await rm(path.join(this.dir, `${entry.id}.jsonl`), { force: true });
      await rm(path.join(this.dir, `${entry.id}.meta.json`), { force: true });
      remainingCount -= 1;
      remainingBytes = Math.max(0, remainingBytes - entry.sizeBytes);
    }

    this.estimatedStoreBytes = remainingBytes + (excludeId ? neededBytes : 0);
    return (
      remainingCount + neededCount <= this.maxStoredSessions &&
      remainingBytes + neededBytes <= this.maxStoreBytes
    );
  }

  private async initializeRecording(
    recording: ActiveRecording,
    headerLine: string,
    headerBytes: number,
  ): Promise<void> {
    if (recording.failed || recording.abortedStoreFull) return;

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(this.dir);
    if (!dirInfo.isDirectory()) {
      throw new Error(`Reports sessions path ${this.dir} is not a real directory`);
    }

    const estimatedInitialBytes = headerBytes + 512;
    const hasQuota = await this.ensureStoreQuota(1, estimatedInitialBytes);
    if (!hasQuota) {
      await this.abortStoreFull(recording, false);
      return;
    }

    const handle = await open(
      recording.jsonlPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    recording.handle = handle;
    await handle.write(headerLine, null, 'utf8');
    await writeAtomicJsonFile(recording.metaPath, recording.header);
    const metaBytes = Buffer.byteLength(JSON.stringify(recording.header), 'utf8') + 1;
    this.estimatedStoreBytes += headerBytes + metaBytes;
    if (this.notice?.code === 'reports_store_full') {
      this.notice = null;
    }

    recording.initialized = true;
    this.scheduleDrain(recording);
  }

  private async ensureMidSessionStoreQuota(
    recording: ActiveRecording,
    incomingBytes: number,
  ): Promise<boolean> {
    let resolved = false;
    const op = this.storeOps.then(async () => {
      const scan = await this.scanSessions(recording.id);
      const activeStat = await stat(recording.jsonlPath).catch(() => null);
      const activeMetaStat = await stat(recording.metaPath).catch(() => null);
      const activeBytes = (activeStat?.size ?? 0) + (activeMetaStat?.size ?? 0);
      let otherBytes = scan.totalBytes;

      for (const entry of scan.sessions) {
        if (otherBytes + activeBytes + incomingBytes <= this.maxStoreBytes) break;
        if (entry.kept) continue;
        await rm(path.join(this.dir, `${entry.id}.jsonl`), { force: true });
        await rm(path.join(this.dir, `${entry.id}.meta.json`), { force: true });
        otherBytes = Math.max(0, otherBytes - entry.sizeBytes);
      }

      this.estimatedStoreBytes = otherBytes + activeBytes;
      resolved = otherBytes + activeBytes + incomingBytes <= this.maxStoreBytes;
    });
    this.storeOps = op.catch(() => undefined);
    await op;

    if (!resolved) {
      if (recording.handle && !recording.bytesCapped) {
        const atMs = clampOffsetMs(recording.maxOffsetMs);
        const marker = createTruncationMarker('store_full_kept_sessions', atMs, {
          limit: this.maxStoreBytes,
          limitKind: 'bytes',
        });
        const markerLine = `${JSON.stringify(marker)}\n`;
        const markerBytes = Buffer.byteLength(markerLine, 'utf8');
        if (recording.bytesWritten + markerBytes <= this.maxSessionBytes) {
          await recording.handle.write(markerLine, null, 'utf8').catch(() => undefined);
          recording.bytesWritten += markerBytes;
          this.noteOffset(recording, atMs);
        }
      }
      await this.abortStoreFull(recording, true);
    }
    return resolved;
  }

  private trackPendingFinish(recording: ActiveRecording): void {
    if (this.trackedFinishes.has(recording.finishPromise)) return;
    this.trackedFinishes.add(recording.finishPromise);
    const trackedFinish = recording.finishPromise.finally(() => {
      this.pendingFinishes.delete(trackedFinish);
    });
    this.pendingFinishes.add(trackedFinish);
  }

  private async abortStoreFull(recording: ActiveRecording, finalizeExistingFile: boolean): Promise<void> {
    if (recording.abortedStoreFull) return;
    recording.abortedStoreFull = true;
    this.trackPendingFinish(recording);
    if (this.active === recording) {
      this.active = null;
    }
    this.unsubscribeSources(recording);
    recording.queue.length = 0;
    recording.queueBytes = 0;

    if (finalizeExistingFile) {
      const endedAt = Math.ceil(
        Math.max(
          recording.header.startedAt + Math.ceil(recording.maxOffsetMs),
          this.now(),
          recording.header.startedAt,
        ),
      );
      const completed: RecordedSessionHeader = {
        ...recording.header,
        status: 'complete',
        endedAt,
      };
      recording.header = completed;
      await recording.handle?.close().catch(() => undefined);
      recording.handle = null;
      await writeAtomicJsonFile(recording.metaPath, completed).catch(() => undefined);
    }
    recording.finished = true;
    recording.resolveFinish?.();

    this.surfaceNotice('reports_store_full', STORE_FULL_NOTICE_MESSAGE);
  }

  private finalizeRecording(recording: ActiveRecording, status: 'complete' | 'interrupted'): void {
    if (recording.finished) return;

    this.trackPendingFinish(recording);

    this.flushPendingStartups(recording);
    if (recording.bucket.hasData) {
      this.flushCurrentBucket(recording);
    }
    this.unsubscribeSources(recording);

    const endedAt =
      status === 'complete'
        ? Math.ceil(
            Math.max(
              recording.header.startedAt + Math.ceil(recording.maxOffsetMs),
              this.now(),
              recording.header.startedAt,
            ),
          )
        : null;

    const finalHeader: RecordedSessionHeader = {
      ...recording.header,
      status,
      endedAt,
    };
    recording.header = finalHeader;
    recording.finished = true;

    if (recording.abortedStoreFull || recording.failed) {
      recording.resolveFinish?.();
      return;
    }

    recording.queue.push({ kind: 'finish', header: finalHeader });
    if (recording.initialized) {
      this.scheduleDrain(recording);
    } else {
      this.storeOps = this.storeOps
        .then(() => this.drainQueue(recording))
        .catch((error: unknown) => this.failRecording(recording, error))
        .finally(() => recording.resolveFinish?.());
    }
  }

  private unsubscribeSources(recording: ActiveRecording): void {
    if (recording.bucketTimer) {
      clearInterval(recording.bucketTimer);
      recording.bucketTimer = null;
    }
    for (const entry of recording.pendingStartups.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    recording.pendingStartups.clear();
    for (const unsub of recording.unsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  private failRecording(recording: ActiveRecording, error: unknown): void {
    if (recording.failed) return;
    recording.failed = true;
    if (this.active === recording) {
      this.active = null;
    }
    this.unsubscribeSources(recording);
    recording.queue.length = 0;
    recording.queueBytes = 0;
    void recording.handle?.close().catch(() => undefined);
    recording.handle = null;
    recording.finished = true;
    recording.resolveFinish?.();

    const detail = errorMessage(error);
    this.surfaceNotice('reports_write_error', `Session recording stopped due to a write error: ${detail}`);
  }

  private surfaceNotice(code: RecorderNoticeCode, message: string): void {
    log.warn(message);
    const notice: RecorderNotice = { code, message, at: this.now() };
    this.notice = notice;
    try {
      this.onNotice?.(notice);
    } catch {
      // Notice callbacks must never throw into profiling.
    }
  }
}
