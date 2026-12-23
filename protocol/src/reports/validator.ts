/**
 * Dependency-free strict runtime validator and JSONL serializer for RecordedSessionV1 (ADR 0006 §4).
 *
 * Ported from PR #141's strict validation approach (`reportSchema.ts`), implemented without `zod` so
 * `@lionscope/protocol/reports` stays safe for the browser dashboard under a strict `default-src 'self'`
 * CSP and shares the exact same import validation rules with the Node server.
 */
import {
  APP_STARTUP_PHASE_KINDS,
  isValidPackageName,
  MAX_PROBE_NS_PER_CALL,
  MAX_STARTUP_DURATION_MS,
  MAX_STARTUP_PHASES,
  SPAN_KINDS,
  STALL_THRESHOLDS_MS,
  type AppStartupPhase,
  type AppStartupPhaseKind,
  type EmulatorRenderer,
  type SdkOptions,
  type SpanKind,
} from '../wire.ts';
import {
  isValidRecordedSessionId,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_LIBRARIES,
  MAX_DETAIL_METHOD_STATS_ROWS,
  MAX_DETAIL_SPANS_PER_VISIT,
  MAX_DETAIL_VISITS_PER_SCREEN,
  MAX_SESSION_ANRS,
  MAX_SESSION_BUCKETS,
  MAX_SESSION_BYTES,
  MAX_SESSION_CRASHES,
  MAX_SESSION_JSONL_LINE_BYTES,
  MAX_SESSION_LABEL_CHARS,
  MAX_SESSION_SCREEN_KEY_CHARS,
  MAX_SESSION_SCREENS,
  MAX_SESSION_STARTUPS,
  MAX_SESSION_TITLE_CHARS,
  MAX_SESSION_TRUNCATION_MARKERS,
  MAX_SESSION_VISITS,
  RECORDED_SESSION_SCHEMA_VERSION,
  TRUNCATION_LIMIT_KINDS,
  TRUNCATION_REASON_LIMIT_KINDS,
  TRUNCATION_REASONS,
  type TruncationLimitKind,
  type TruncationReason,
} from './bounds.ts';
import { DB_LABEL_HIDDEN, looksLikeRawSql } from './redaction.ts';
import {
  BREAKDOWN_CATEGORIES,
  BREAKDOWN_CONFIDENCES,
  DETAIL_NO_STEPS_REASONS,
  DETAIL_VISIT_SLOTS,
  RECORDED_NETWORK_TYPES,
  RECORDED_SESSION_STATUSES,
  RECORDED_STARTUP_SOURCES,
  RECORDED_STARTUP_TYPES,
  compactLatestDetails,
  resolveLatestDetails,
  VISIT_ATTRIBUTIONS,
  type BreakdownCategory,
  type BreakdownConfidence,
  type DetailNoStepsReason,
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
  type RecordedSessionLine,
  type RecordedSessionMetaPatch,
  type RecordedSessionRecord,
  type RecordedSessionStatus,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedStartupSource,
  type RecordedStartupType,
  type RecordedTruncationRecord,
  type RecordedVisitRecord,
  type VisitAttribution,
  type VisitBreakdown,
  type VisitBreakdownEntry,
  type VisitFrames,
  type VisitStalls,
} from './types.ts';

// ---------------------------------------------------------------------------
// Public result and option types
// ---------------------------------------------------------------------------

export type RecordedSessionParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface ParseRecordedSessionJsonlOptions {
  /**
   * When true, a genuinely torn *final* JSONL line (non-empty, no trailing newline, and fails
   * `JSON.parse`) is dropped as a crash-truncated write and `droppedTrailingLine: true` is
   * returned. Complete JSON lines that fail schema validation, lines ending with a newline, line 1
   * (header), middle lines, and blank lines are never dropped. Defaults to `false`.
   */
  allowTruncatedLastLine?: boolean;
}

export type RecordedSessionJsonlResult =
  { ok: true; value: RecordedSessionV1; droppedTrailingLine?: true } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Constants & lookup sets
// ---------------------------------------------------------------------------

const MAX_EPOCH_MS = 8.64e15;
const MAX_SESSION_DURATION_MS = 86_400_000;
const MAX_AGGREGATE_MS = 1e12;
const MAX_KB_COUNT = 1e12;
const MAX_JAVA_INT = 2_147_483_647;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

const utf8 = new TextEncoder();

const STATUS_SET: ReadonlySet<string> = new Set(RECORDED_SESSION_STATUSES);
const NETWORK_TYPE_SET: ReadonlySet<string> = new Set(RECORDED_NETWORK_TYPES);
const EMULATOR_RENDERER_SET: ReadonlySet<string> = new Set(['host', 'software', 'unknown']);
const STALL_THRESHOLD_SET: ReadonlySet<number> = new Set(STALL_THRESHOLDS_MS);
const BREAKDOWN_CATEGORY_SET: ReadonlySet<string> = new Set(BREAKDOWN_CATEGORIES);
const BREAKDOWN_CONFIDENCE_SET: ReadonlySet<string> = new Set(BREAKDOWN_CONFIDENCES);
const VISIT_ATTRIBUTION_SET: ReadonlySet<string> = new Set(VISIT_ATTRIBUTIONS);
const STARTUP_TYPE_SET: ReadonlySet<string> = new Set(RECORDED_STARTUP_TYPES);
const STARTUP_SOURCE_SET: ReadonlySet<string> = new Set(RECORDED_STARTUP_SOURCES);
const STARTUP_PHASE_KIND_SET: ReadonlySet<string> = new Set(APP_STARTUP_PHASE_KINDS);
const DETAIL_SLOT_SET: ReadonlySet<string> = new Set(DETAIL_VISIT_SLOTS);
const DETAIL_NO_STEPS_REASON_SET: ReadonlySet<string> = new Set(DETAIL_NO_STEPS_REASONS);
const SPAN_KIND_SET: ReadonlySet<string> = new Set(SPAN_KINDS);
const TRUNCATION_REASON_SET: ReadonlySet<string> = new Set(TRUNCATION_REASONS);
const TRUNCATION_LIMIT_KIND_SET: ReadonlySet<string> = new Set(TRUNCATION_LIMIT_KINDS);

const HEADER_KEYS = new Set([
  'type',
  'id',
  'schemaVersion',
  'startedAt',
  'endedAt',
  'status',
  'title',
  'kept',
  'importedAt',
  'linkedTraceIds',
  'app',
  'device',
  'network',
  'privacy',
]);
const APP_KEYS = new Set([
  'packageName',
  'versionName',
  'versionCode',
  'debuggable',
  'sdkVersion',
  'sdkOptions',
]);
const SDK_OPTIONS_KEYS = new Set([
  'stallThresholdMs',
  'strictMode',
  'inflateTracking',
  'rxTracking',
  'savedStateTracking',
]);
const DEVICE_KEYS = new Set(['model', 'apiLevel', 'emulator', 'renderer', 'refreshRateHz', 'cores']);
const NETWORK_KEYS = new Set(['type', 'mocksActive']);
const PRIVACY_KEYS = new Set(['storageRead', 'networkBodies']);
const META_PATCH_KEYS = new Set(['title', 'kept']);

const VISIT_KEYS = new Set([
  'type',
  'visitId',
  'screenKey',
  'label',
  'enterMs',
  'exitMs',
  'timeToReadyMs',
  'timeToReadyConfidence',
  'durationMs',
  'ongoing',
  'frames',
  'stalls',
  'breakdown',
]);
const FRAMES_KEYS = new Set(['total', 'late', 'frozen']);
const STALLS_KEYS = new Set(['count', 'blockedMs']);
const BREAKDOWN_ENTRY_KEYS = new Set(['waitingMs', 'parallelMs', 'confidence']);
const STARTUP_KEYS = new Set(['type', 'atMs', 'launchType', 'ttidMs', 'ttfdMs', 'source', 'phases']);
const STARTUP_PHASE_KEYS = new Set(['kind', 'startMs', 'durationMs']);
const BUCKET_KEYS = new Set([
  'type',
  'atMs',
  'frames',
  'cpuPercent',
  'memoryPssKbMax',
  'stallCount',
  'screen',
]);
const CPU_PERCENT_KEYS = new Set(['mean', 'max']);
const DETAIL_KEYS = new Set([
  'type',
  'visitId',
  'screenKey',
  'slot',
  'labels',
  'libraries',
  'spans',
  'spansTruncated',
  'methodStats',
  'noStepsReason',
]);
const COMPACT_SPAN_KEYS = new Set([
  'id',
  'parent',
  'kind',
  'nameIdx',
  'labelHidden',
  'libIdx',
  'thread',
  'startOffsetMs',
  'durationMs',
  'selfMs',
  'attribution',
  'confidence',
  'carriedOver',
  'async',
]);
const METHOD_STATS_KEYS = new Set(['truncated', 'calls', 'probeNsPerCall', 'untracked', 'rows']);
const METHOD_STAT_ROW_KEYS = new Set(['libIdx', 'methodIdx', 'count', 'totalMs', 'maxMs']);
const CRASH_ANR_KEYS = new Set(['type', 'atMs', 'screen']);
const TRUNCATED_KEYS = new Set([
  'type',
  'reason',
  'atMs',
  'limit',
  'limitKind',
  'dropped',
  'screenKey',
  'visitId',
]);
const SESSION_OBJECT_KEYS = new Set([
  'header',
  'visits',
  'startups',
  'buckets',
  'details',
  'crashes',
  'anrs',
  'truncations',
]);

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

function fail<T>(path: string, message: string): RecordedSessionParseResult<T> {
  return { ok: false, error: path.length > 0 ? `${path}: ${message}` : message };
}

function ok<T>(value: T): RecordedSessionParseResult<T> {
  return { ok: true, value };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `${path}: unexpected property "${key}"`;
    }
  }
  return null;
}

function parseFiniteNumber(
  value: unknown,
  min: number,
  max: number,
  path: string,
): RecordedSessionParseResult<number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fail(path, 'expected finite number');
  }
  if (value < min || value > max) {
    return fail(path, `must be between ${min} and ${max}`);
  }
  return ok(value === 0 ? 0 : value);
}

function parseIntInRange(
  value: unknown,
  min: number,
  max: number,
  path: string,
): RecordedSessionParseResult<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    return fail(path, 'expected safe integer');
  }
  if (value < min || value > max) {
    return fail(path, `must be an integer between ${min} and ${max}`);
  }
  return ok(value === 0 ? 0 : value);
}

function parseTableIndex(
  value: unknown,
  tableLen: number,
  tableName: string,
  path: string,
): RecordedSessionParseResult<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    return fail(path, 'expected safe integer');
  }
  if (value < 0 || value >= tableLen) {
    return fail(path, `index ${value} out of bounds (${tableName} length ${tableLen})`);
  }
  return ok(value === 0 ? 0 : value);
}

function parseBoolean(value: unknown, path: string): RecordedSessionParseResult<boolean> {
  if (typeof value !== 'boolean') return fail(path, 'expected boolean');
  return ok(value);
}

function parseSingleLineString(
  value: unknown,
  minLen: number,
  maxLen: number,
  path: string,
): RecordedSessionParseResult<string> {
  if (typeof value !== 'string') return fail(path, 'expected string');
  if (value.length < minLen || value.length > maxLen) {
    return fail(path, `length must be between ${minLen} and ${maxLen}`);
  }
  if (CONTROL_OR_FORMAT.test(value)) {
    return fail(path, 'contains disallowed control or format character');
  }
  return ok(value);
}

function parseEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
): RecordedSessionParseResult<T> {
  if (typeof value !== 'string' || !allowed.has(value)) {
    return fail(path, `expected one of [${[...allowed].join(', ')}]`);
  }
  return ok(value as T);
}

function parseNullable<T>(
  value: unknown,
  parser: (v: unknown, path: string) => RecordedSessionParseResult<T>,
  path: string,
): RecordedSessionParseResult<T | null> {
  if (value === null) return ok(null);
  return parser(value, path);
}

// ---------------------------------------------------------------------------
// Header & nested block validators
// ---------------------------------------------------------------------------

function parseSdkOptions(value: unknown, path: string): RecordedSessionParseResult<SdkOptions> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, SDK_OPTIONS_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const threshold = value.stallThresholdMs;
  if (typeof threshold !== 'number' || !STALL_THRESHOLD_SET.has(threshold)) {
    return fail(`${path}.stallThresholdMs`, 'invalid stall threshold');
  }
  const strictMode = parseBoolean(value.strictMode, `${path}.strictMode`);
  if (!strictMode.ok) return strictMode;
  const inflateTracking = parseBoolean(value.inflateTracking, `${path}.inflateTracking`);
  if (!inflateTracking.ok) return inflateTracking;
  const rxTracking = parseBoolean(value.rxTracking, `${path}.rxTracking`);
  if (!rxTracking.ok) return rxTracking;
  const savedStateTracking = parseBoolean(value.savedStateTracking, `${path}.savedStateTracking`);
  if (!savedStateTracking.ok) return savedStateTracking;

  return ok({
    stallThresholdMs: threshold,
    strictMode: strictMode.value,
    inflateTracking: inflateTracking.value,
    rxTracking: rxTracking.value,
    savedStateTracking: savedStateTracking.value,
  });
}

function parseAppInfo(value: unknown, path: string): RecordedSessionParseResult<RecordedAppInfo> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, APP_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  if (
    typeof value.packageName !== 'string' ||
    value.packageName.length > 255 ||
    !isValidPackageName(value.packageName)
  ) {
    return fail(`${path}.packageName`, 'invalid Android package name');
  }
  const versionName = parseNullable(
    value.versionName,
    (v, p) => parseSingleLineString(v, 1, 128, p),
    `${path}.versionName`,
  );
  if (!versionName.ok) return versionName;

  const versionCode = parseNullable(
    value.versionCode,
    (v, p) => parseIntInRange(v, 0, Number.MAX_SAFE_INTEGER, p),
    `${path}.versionCode`,
  );
  if (!versionCode.ok) return versionCode;

  const debuggable = parseNullable(value.debuggable, parseBoolean, `${path}.debuggable`);
  if (!debuggable.ok) return debuggable;

  const sdkVersion = parseNullable(
    value.sdkVersion,
    (v, p) => parseSingleLineString(v, 1, 64, p),
    `${path}.sdkVersion`,
  );
  if (!sdkVersion.ok) return sdkVersion;

  const sdkOptions = parseNullable(value.sdkOptions, parseSdkOptions, `${path}.sdkOptions`);
  if (!sdkOptions.ok) return sdkOptions;

  return ok({
    packageName: value.packageName,
    versionName: versionName.value,
    versionCode: versionCode.value,
    debuggable: debuggable.value,
    sdkVersion: sdkVersion.value,
    sdkOptions: sdkOptions.value,
  });
}

function parseDeviceInfo(value: unknown, path: string): RecordedSessionParseResult<RecordedDeviceInfo> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, DEVICE_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const model = parseNullable(value.model, (v, p) => parseSingleLineString(v, 1, 128, p), `${path}.model`);
  if (!model.ok) return model;

  const apiLevel = parseNullable(
    value.apiLevel,
    (v, p) => parseIntInRange(v, 1, 1_000, p),
    `${path}.apiLevel`,
  );
  if (!apiLevel.ok) return apiLevel;

  const emulator = parseBoolean(value.emulator, `${path}.emulator`);
  if (!emulator.ok) return emulator;

  const renderer = parseNullable(
    value.renderer,
    (v, p) => parseEnum<EmulatorRenderer>(v, EMULATOR_RENDERER_SET, p),
    `${path}.renderer`,
  );
  if (!renderer.ok) return renderer;

  const refreshRateHz = parseNullable(
    value.refreshRateHz,
    (v, p) => parseFiniteNumber(v, 1, 1_000, p),
    `${path}.refreshRateHz`,
  );
  if (!refreshRateHz.ok) return refreshRateHz;

  const cores = parseNullable(value.cores, (v, p) => parseIntInRange(v, 1, 1_024, p), `${path}.cores`);
  if (!cores.ok) return cores;

  return ok({
    model: model.value,
    apiLevel: apiLevel.value,
    emulator: emulator.value,
    renderer: renderer.value,
    refreshRateHz: refreshRateHz.value,
    cores: cores.value,
  });
}

function parseNetworkInfo(value: unknown, path: string): RecordedSessionParseResult<RecordedNetworkInfo> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, NETWORK_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const type = parseNullable(
    value.type,
    (v, p) => parseEnum<RecordedNetworkType>(v, NETWORK_TYPE_SET, p),
    `${path}.type`,
  );
  if (!type.ok) return type;

  const mocksActive = parseBoolean(value.mocksActive, `${path}.mocksActive`);
  if (!mocksActive.ok) return mocksActive;

  return ok({ type: type.value, mocksActive: mocksActive.value });
}

function parsePrivacyInfo(value: unknown, path: string): RecordedSessionParseResult<RecordedPrivacyInfo> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, PRIVACY_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const storageRead = parseBoolean(value.storageRead, `${path}.storageRead`);
  if (!storageRead.ok) return storageRead;

  const networkBodies = parseBoolean(value.networkBodies, `${path}.networkBodies`);
  if (!networkBodies.ok) return networkBodies;

  return ok({ storageRead: storageRead.value, networkBodies: networkBodies.value });
}

function parseHeaderAt(value: unknown, path: string): RecordedSessionParseResult<RecordedSessionHeader> {
  if (!isPlainObject(value)) return fail(path, 'expected header object');
  const keyErr = checkAllowedKeys(value, HEADER_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  if (value.type !== 'header') return fail(`${path}.type`, 'expected "header"');
  if (typeof value.id !== 'string' || !isValidRecordedSessionId(value.id)) {
    return fail(`${path}.id`, 'invalid recorded session id');
  }
  if (value.schemaVersion !== RECORDED_SESSION_SCHEMA_VERSION) {
    return fail(`${path}.schemaVersion`, `expected ${RECORDED_SESSION_SCHEMA_VERSION}`);
  }

  const startedAt = parseFiniteNumber(value.startedAt, 1, MAX_EPOCH_MS, `${path}.startedAt`);
  if (!startedAt.ok) return startedAt;

  const endedAt = parseNullable(
    value.endedAt,
    (v, p) => parseFiniteNumber(v, 1, MAX_EPOCH_MS, p),
    `${path}.endedAt`,
  );
  if (!endedAt.ok) return endedAt;

  const status = parseEnum<RecordedSessionStatus>(value.status, STATUS_SET, `${path}.status`);
  if (!status.ok) return status;

  if (status.value === 'complete' && endedAt.value === null) {
    return fail(`${path}.endedAt`, 'complete session must define endedAt');
  }
  if (status.value === 'recording' && endedAt.value !== null) {
    return fail(`${path}.endedAt`, 'recording session must have endedAt: null');
  }
  if (endedAt.value !== null && endedAt.value < startedAt.value) {
    return fail(`${path}.endedAt`, 'endedAt must be greater than or equal to startedAt');
  }

  const title = parseSingleLineString(value.title, 1, MAX_SESSION_TITLE_CHARS, `${path}.title`);
  if (!title.ok) return title;

  const kept = parseBoolean(value.kept, `${path}.kept`);
  if (!kept.ok) return kept;

  const links = value.linkedTraceIds;
  if (
    links !== undefined &&
    (!Array.isArray(links) ||
      links.length > 10 ||
      links.some((id) => typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)))
  )
    return fail(`${path}.linkedTraceIds`, 'invalid trace ids');
  let importedAt: number | undefined;
  if (Object.hasOwn(value, 'importedAt') && value.importedAt !== undefined) {
    const parsedImportedAt = parseFiniteNumber(value.importedAt, 1, MAX_EPOCH_MS, `${path}.importedAt`);
    if (!parsedImportedAt.ok) return parsedImportedAt;
    importedAt = parsedImportedAt.value;
  }

  const app = parseAppInfo(value.app, `${path}.app`);
  if (!app.ok) return app;
  const device = parseDeviceInfo(value.device, `${path}.device`);
  if (!device.ok) return device;
  const network = parseNetworkInfo(value.network, `${path}.network`);
  if (!network.ok) return network;
  const privacy = parsePrivacyInfo(value.privacy, `${path}.privacy`);
  if (!privacy.ok) return privacy;

  return ok({
    type: 'header',
    id: value.id,
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: startedAt.value,
    endedAt: endedAt.value,
    status: status.value,
    title: title.value,
    kept: kept.value,
    ...(links ? { linkedTraceIds: links } : {}),
    ...(importedAt !== undefined ? { importedAt } : {}),
    app: app.value,
    device: device.value,
    network: network.value,
    privacy: privacy.value,
  });
}

/** Validates a `RecordedSessionHeader` object (e.g., from `<id>.meta.json` or JSONL line 1). */
export function parseRecordedSessionHeader(
  value: unknown,
): RecordedSessionParseResult<RecordedSessionHeader> {
  return parseHeaderAt(value, 'header');
}

/** Validates a `PATCH /api/reports/sessions/:id` metadata update payload. */
export function parseRecordedSessionMetaPatch(
  value: unknown,
): RecordedSessionParseResult<RecordedSessionMetaPatch> {
  if (!isPlainObject(value)) return fail('patch', 'expected object');
  const keyErr = checkAllowedKeys(value, META_PATCH_KEYS, 'patch');
  if (keyErr) return { ok: false, error: keyErr };

  const out: RecordedSessionMetaPatch = {};
  if (Object.hasOwn(value, 'title') && value.title !== undefined) {
    if (typeof value.title !== 'string') return fail('patch.title', 'expected string');
    const trimmed = value.title.trim();
    const parsed = parseSingleLineString(trimmed, 1, MAX_SESSION_TITLE_CHARS, 'patch.title');
    if (!parsed.ok) return parsed;
    out.title = parsed.value;
  }
  if (Object.hasOwn(value, 'kept') && value.kept !== undefined) {
    const parsed = parseBoolean(value.kept, 'patch.kept');
    if (!parsed.ok) return parsed;
    out.kept = parsed.value;
  }
  if (out.title === undefined && out.kept === undefined) {
    return fail('patch', 'provide at least one field to update');
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Record validators
// ---------------------------------------------------------------------------

function parseVisitFrames(value: unknown, path: string): RecordedSessionParseResult<VisitFrames> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, FRAMES_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const total = parseIntInRange(value.total, 0, Number.MAX_SAFE_INTEGER, `${path}.total`);
  if (!total.ok) return total;
  const late = parseIntInRange(value.late, 0, Number.MAX_SAFE_INTEGER, `${path}.late`);
  if (!late.ok) return late;
  const frozen = parseIntInRange(value.frozen, 0, Number.MAX_SAFE_INTEGER, `${path}.frozen`);
  if (!frozen.ok) return frozen;

  if (late.value > total.value) return fail(`${path}.late`, 'late frames cannot exceed total frames');
  if (frozen.value > total.value) return fail(`${path}.frozen`, 'frozen frames cannot exceed total frames');

  return ok({ total: total.value, late: late.value, frozen: frozen.value });
}

function parseVisitStalls(value: unknown, path: string): RecordedSessionParseResult<VisitStalls> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, STALLS_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const count = parseIntInRange(value.count, 0, Number.MAX_SAFE_INTEGER, `${path}.count`);
  if (!count.ok) return count;
  const blockedMs = parseFiniteNumber(value.blockedMs, 0, MAX_AGGREGATE_MS, `${path}.blockedMs`);
  if (!blockedMs.ok) return blockedMs;

  return ok({ count: count.value, blockedMs: blockedMs.value });
}

function parseBreakdownEntry(value: unknown, path: string): RecordedSessionParseResult<VisitBreakdownEntry> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, BREAKDOWN_ENTRY_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const waitingMs = parseFiniteNumber(value.waitingMs, 0, MAX_AGGREGATE_MS, `${path}.waitingMs`);
  if (!waitingMs.ok) return waitingMs;
  const parallelMs = parseFiniteNumber(value.parallelMs, 0, MAX_AGGREGATE_MS, `${path}.parallelMs`);
  if (!parallelMs.ok) return parallelMs;
  const confidence = parseEnum<BreakdownConfidence>(
    value.confidence,
    BREAKDOWN_CONFIDENCE_SET,
    `${path}.confidence`,
  );
  if (!confidence.ok) return confidence;

  return ok({
    waitingMs: waitingMs.value,
    parallelMs: parallelMs.value,
    confidence: confidence.value,
  });
}

function parseBreakdown(value: unknown, path: string): RecordedSessionParseResult<VisitBreakdown> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, BREAKDOWN_CATEGORY_SET, path);
  if (keyErr) return { ok: false, error: keyErr };

  const out: VisitBreakdown = {};
  for (const key of Object.keys(value)) {
    const entry = parseBreakdownEntry(value[key], `${path}.${key}`);
    if (!entry.ok) return entry;
    out[key as BreakdownCategory] = entry.value;
  }
  return ok(out);
}

function parseVisitRecord(
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<RecordedVisitRecord> {
  const keyErr = checkAllowedKeys(value, VISIT_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const visitId = parseIntInRange(value.visitId, 1, Number.MAX_SAFE_INTEGER, `${path}.visitId`);
  if (!visitId.ok) return visitId;
  const screenKey = parseSingleLineString(
    value.screenKey,
    1,
    MAX_SESSION_SCREEN_KEY_CHARS,
    `${path}.screenKey`,
  );
  if (!screenKey.ok) return screenKey;
  const label = parseSingleLineString(value.label, 1, MAX_SESSION_LABEL_CHARS, `${path}.label`);
  if (!label.ok) return label;
  const enterMs = parseFiniteNumber(value.enterMs, 0, MAX_SESSION_DURATION_MS, `${path}.enterMs`);
  if (!enterMs.ok) return enterMs;
  const exitMs = parseNullable(
    value.exitMs,
    (v, p) => parseFiniteNumber(v, 0, MAX_SESSION_DURATION_MS, p),
    `${path}.exitMs`,
  );
  if (!exitMs.ok) return exitMs;

  if (exitMs.value !== null && exitMs.value < enterMs.value) {
    return fail(`${path}.exitMs`, 'exitMs must be greater than or equal to enterMs');
  }

  const timeToReadyMs = parseNullable(
    value.timeToReadyMs,
    (v, p) => parseFiniteNumber(v, 0, MAX_SESSION_DURATION_MS, p),
    `${path}.timeToReadyMs`,
  );
  if (!timeToReadyMs.ok) return timeToReadyMs;

  let timeToReadyConfidence: BreakdownConfidence | undefined;
  if (Object.hasOwn(value, 'timeToReadyConfidence') && value.timeToReadyConfidence !== undefined) {
    const parsedConf = parseEnum<BreakdownConfidence>(
      value.timeToReadyConfidence,
      BREAKDOWN_CONFIDENCE_SET,
      `${path}.timeToReadyConfidence`,
    );
    if (!parsedConf.ok) return parsedConf;
    timeToReadyConfidence = parsedConf.value;
  }

  const durationMs = parseFiniteNumber(value.durationMs, 0, MAX_SESSION_DURATION_MS, `${path}.durationMs`);
  if (!durationMs.ok) return durationMs;
  const ongoing = parseBoolean(value.ongoing, `${path}.ongoing`);
  if (!ongoing.ok) return ongoing;

  if (ongoing.value && exitMs.value !== null) {
    return fail(`${path}.exitMs`, 'ongoing visit must have exitMs: null');
  }
  if (!ongoing.value && exitMs.value === null) {
    return fail(`${path}.exitMs`, 'closed visit (ongoing: false) must define exitMs');
  }

  const frames = parseVisitFrames(value.frames, `${path}.frames`);
  if (!frames.ok) return frames;
  const stalls = parseVisitStalls(value.stalls, `${path}.stalls`);
  if (!stalls.ok) return stalls;
  const breakdown = parseBreakdown(value.breakdown, `${path}.breakdown`);
  if (!breakdown.ok) return breakdown;

  const out: RecordedVisitRecord = {
    type: 'visit',
    visitId: visitId.value,
    screenKey: screenKey.value,
    label: label.value,
    enterMs: enterMs.value,
    exitMs: exitMs.value,
    timeToReadyMs: timeToReadyMs.value,
    ...(timeToReadyConfidence !== undefined ? { timeToReadyConfidence } : {}),
    durationMs: durationMs.value,
    ongoing: ongoing.value,
    frames: frames.value,
    stalls: stalls.value,
    breakdown: breakdown.value,
  };
  return ok(out);
}

function parseStartupPhase(value: unknown, path: string): RecordedSessionParseResult<AppStartupPhase> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, STARTUP_PHASE_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const kind = parseEnum<AppStartupPhaseKind>(value.kind, STARTUP_PHASE_KIND_SET, `${path}.kind`);
  if (!kind.ok) return kind;
  const startMs = parseFiniteNumber(value.startMs, 0, MAX_STARTUP_DURATION_MS, `${path}.startMs`);
  if (!startMs.ok) return startMs;
  const durationMs = parseFiniteNumber(value.durationMs, 0, MAX_STARTUP_DURATION_MS, `${path}.durationMs`);
  if (!durationMs.ok) return durationMs;

  return ok({ kind: kind.value, startMs: startMs.value, durationMs: durationMs.value });
}

function parseStartupRecord(
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<RecordedStartupRecord> {
  const keyErr = checkAllowedKeys(value, STARTUP_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const atMs = parseFiniteNumber(
    value.atMs,
    -MAX_STARTUP_DURATION_MS,
    MAX_SESSION_DURATION_MS,
    `${path}.atMs`,
  );
  if (!atMs.ok) return atMs;

  const launchType = parseEnum<RecordedStartupType>(value.launchType, STARTUP_TYPE_SET, `${path}.launchType`);
  if (!launchType.ok) return launchType;

  const ttidMs = parseNullable(
    value.ttidMs,
    (v, p) => parseFiniteNumber(v, 0, MAX_STARTUP_DURATION_MS, p),
    `${path}.ttidMs`,
  );
  if (!ttidMs.ok) return ttidMs;

  const ttfdMs = parseNullable(
    value.ttfdMs,
    (v, p) => parseFiniteNumber(v, 0, MAX_STARTUP_DURATION_MS, p),
    `${path}.ttfdMs`,
  );
  if (!ttfdMs.ok) return ttfdMs;

  const source = parseEnum<RecordedStartupSource>(value.source, STARTUP_SOURCE_SET, `${path}.source`);
  if (!source.ok) return source;

  if (!Array.isArray(value.phases)) return fail(`${path}.phases`, 'expected array');
  if (value.phases.length > MAX_STARTUP_PHASES) {
    return fail(`${path}.phases`, `exceeds max length ${MAX_STARTUP_PHASES}`);
  }
  const phases: AppStartupPhase[] = [];
  for (let i = 0; i < value.phases.length; i++) {
    const phase = parseStartupPhase(value.phases[i], `${path}.phases.${i}`);
    if (!phase.ok) return phase;
    phases.push(phase.value);
  }

  return ok({
    type: 'startup',
    atMs: atMs.value,
    launchType: launchType.value,
    ttidMs: ttidMs.value,
    ttfdMs: ttfdMs.value,
    source: source.value,
    phases,
  });
}

function parseBucketRecord(
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<RecordedBucketRecord> {
  const keyErr = checkAllowedKeys(value, BUCKET_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const atMs = parseFiniteNumber(value.atMs, 0, MAX_SESSION_DURATION_MS, `${path}.atMs`);
  if (!atMs.ok) return atMs;

  const frames = parseVisitFrames(value.frames, `${path}.frames`);
  if (!frames.ok) return frames;

  if (!isPlainObject(value.cpuPercent)) return fail(`${path}.cpuPercent`, 'expected object');
  const cpuKeyErr = checkAllowedKeys(value.cpuPercent, CPU_PERCENT_KEYS, `${path}.cpuPercent`);
  if (cpuKeyErr) return { ok: false, error: cpuKeyErr };

  const cpuMean = parseNullable(
    value.cpuPercent.mean,
    (v, p) => parseFiniteNumber(v, 0, 100, p),
    `${path}.cpuPercent.mean`,
  );
  if (!cpuMean.ok) return cpuMean;

  const cpuMax = parseNullable(
    value.cpuPercent.max,
    (v, p) => parseFiniteNumber(v, 0, 100, p),
    `${path}.cpuPercent.max`,
  );
  if (!cpuMax.ok) return cpuMax;

  if (cpuMean.value !== null && cpuMax.value !== null && cpuMean.value > cpuMax.value) {
    return fail(`${path}.cpuPercent.mean`, 'mean CPU percent cannot exceed max CPU percent');
  }

  const memoryPssKbMax = parseNullable(
    value.memoryPssKbMax,
    (v, p) => parseFiniteNumber(v, 0, MAX_KB_COUNT, p),
    `${path}.memoryPssKbMax`,
  );
  if (!memoryPssKbMax.ok) return memoryPssKbMax;

  const stallCount = parseIntInRange(value.stallCount, 0, Number.MAX_SAFE_INTEGER, `${path}.stallCount`);
  if (!stallCount.ok) return stallCount;

  const screen = parseNullable(
    value.screen,
    (v, p) => parseSingleLineString(v, 1, MAX_SESSION_SCREEN_KEY_CHARS, p),
    `${path}.screen`,
  );
  if (!screen.ok) return screen;

  return ok({
    type: 'bucket',
    atMs: atMs.value,
    frames: frames.value,
    cpuPercent: { mean: cpuMean.value, max: cpuMax.value },
    memoryPssKbMax: memoryPssKbMax.value,
    stallCount: stallCount.value,
    screen: screen.value,
  });
}

function parseCompactSpan(
  value: unknown,
  labelsLen: number,
  libsLen: number,
  path: string,
): RecordedSessionParseResult<RecordedCompactSpan> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, COMPACT_SPAN_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const id = parseIntInRange(value.id, 1, Number.MAX_SAFE_INTEGER, `${path}.id`);
  if (!id.ok) return id;
  const parent = parseNullable(
    value.parent,
    (v, p) => parseIntInRange(v, 1, Number.MAX_SAFE_INTEGER, p),
    `${path}.parent`,
  );
  if (!parent.ok) return parent;
  const kind = parseEnum<SpanKind>(value.kind, SPAN_KIND_SET, `${path}.kind`);
  if (!kind.ok) return kind;
  const nameIdx = parseTableIndex(value.nameIdx, labelsLen, 'labels', `${path}.nameIdx`);
  if (!nameIdx.ok) return nameIdx;

  let labelHidden: true | undefined;
  if (Object.hasOwn(value, 'labelHidden') && value.labelHidden !== undefined) {
    if (value.labelHidden !== true) return fail(`${path}.labelHidden`, 'expected true');
    if (kind.value !== 'db') {
      return fail(`${path}.labelHidden`, 'labelHidden is only allowed on db spans');
    }
    labelHidden = true;
  }

  const libIdx = parseTableIndex(value.libIdx, libsLen, 'libraries', `${path}.libIdx`);
  if (!libIdx.ok) return libIdx;

  let thread: 'main' | number;
  if (value.thread === 'main') {
    thread = 'main';
  } else {
    const tid = parseIntInRange(value.thread, 1, MAX_JAVA_INT, `${path}.thread`);
    if (!tid.ok) return fail(`${path}.thread`, 'expected "main" or positive 32-bit integer');
    thread = tid.value;
  }

  const startOffsetMs = parseFiniteNumber(
    value.startOffsetMs,
    -MAX_SESSION_DURATION_MS,
    MAX_SESSION_DURATION_MS,
    `${path}.startOffsetMs`,
  );
  if (!startOffsetMs.ok) return startOffsetMs;
  const durationMs = parseFiniteNumber(value.durationMs, 0, MAX_SESSION_DURATION_MS, `${path}.durationMs`);
  if (!durationMs.ok) return durationMs;
  const selfMs = parseFiniteNumber(value.selfMs, 0, MAX_SESSION_DURATION_MS, `${path}.selfMs`);
  if (!selfMs.ok) return selfMs;

  if (selfMs.value > durationMs.value + 1e-6) {
    return fail(`${path}.selfMs`, `selfMs (${selfMs.value}) cannot exceed durationMs (${durationMs.value})`);
  }

  const attribution = parseEnum<VisitAttribution>(
    value.attribution,
    VISIT_ATTRIBUTION_SET,
    `${path}.attribution`,
  );
  if (!attribution.ok) return attribution;
  const confidence = parseEnum<BreakdownConfidence>(
    value.confidence,
    BREAKDOWN_CONFIDENCE_SET,
    `${path}.confidence`,
  );
  if (!confidence.ok) return confidence;

  let carriedOver: true | undefined;
  if (Object.hasOwn(value, 'carriedOver') && value.carriedOver !== undefined) {
    if (value.carriedOver !== true) return fail(`${path}.carriedOver`, 'expected true');
    carriedOver = true;
  }

  let asyncFlag: true | undefined;
  if (Object.hasOwn(value, 'async') && value.async !== undefined) {
    if (value.async !== true) return fail(`${path}.async`, 'expected true');
    asyncFlag = true;
  }

  return ok({
    id: id.value,
    parent: parent.value,
    kind: kind.value,
    nameIdx: nameIdx.value,
    ...(labelHidden !== undefined ? { labelHidden } : {}),
    libIdx: libIdx.value,
    thread,
    startOffsetMs: startOffsetMs.value,
    durationMs: durationMs.value,
    selfMs: selfMs.value,
    attribution: attribution.value,
    confidence: confidence.value,
    ...(carriedOver !== undefined ? { carriedOver } : {}),
    ...(asyncFlag !== undefined ? { async: asyncFlag } : {}),
  });
}

function parseMethodStatRow(
  value: unknown,
  labelsLen: number,
  libsLen: number,
  path: string,
): RecordedSessionParseResult<RecordedMethodStatRow> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, METHOD_STAT_ROW_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const libIdx = parseTableIndex(value.libIdx, libsLen, 'libraries', `${path}.libIdx`);
  if (!libIdx.ok) return libIdx;

  let methodIdx: number | undefined;
  if (Object.hasOwn(value, 'methodIdx') && value.methodIdx !== undefined) {
    const parsedMethod = parseTableIndex(value.methodIdx, labelsLen, 'labels', `${path}.methodIdx`);
    if (!parsedMethod.ok) return parsedMethod;
    methodIdx = parsedMethod.value;
  }

  const count = parseIntInRange(value.count, 1, Number.MAX_SAFE_INTEGER, `${path}.count`);
  if (!count.ok) return count;
  const totalMs = parseFiniteNumber(value.totalMs, 0, MAX_AGGREGATE_MS, `${path}.totalMs`);
  if (!totalMs.ok) return totalMs;
  const maxMs = parseFiniteNumber(value.maxMs, 0, MAX_SESSION_DURATION_MS, `${path}.maxMs`);
  if (!maxMs.ok) return maxMs;

  if (maxMs.value > totalMs.value + 1e-6) {
    return fail(`${path}.maxMs`, `maxMs (${maxMs.value}) cannot exceed totalMs (${totalMs.value})`);
  }

  return ok({
    libIdx: libIdx.value,
    ...(methodIdx !== undefined ? { methodIdx } : {}),
    count: count.value,
    totalMs: totalMs.value,
    maxMs: maxMs.value,
  });
}

function parseMethodStats(
  value: unknown,
  labelsLen: number,
  libsLen: number,
  path: string,
): RecordedSessionParseResult<RecordedMethodStats> {
  if (!isPlainObject(value)) return fail(path, 'expected object');
  const keyErr = checkAllowedKeys(value, METHOD_STATS_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const truncated = parseBoolean(value.truncated, `${path}.truncated`);
  if (!truncated.ok) return truncated;

  let calls: number | undefined;
  if (Object.hasOwn(value, 'calls') && value.calls !== undefined) {
    const parsed = parseIntInRange(value.calls, 0, Number.MAX_SAFE_INTEGER, `${path}.calls`);
    if (!parsed.ok) return parsed;
    calls = parsed.value;
  }

  let probeNsPerCall: number | undefined;
  if (Object.hasOwn(value, 'probeNsPerCall') && value.probeNsPerCall !== undefined) {
    const parsed = parseFiniteNumber(
      value.probeNsPerCall,
      0,
      MAX_PROBE_NS_PER_CALL,
      `${path}.probeNsPerCall`,
    );
    if (!parsed.ok) return parsed;
    probeNsPerCall = parsed.value;
  }

  let untracked: number | undefined;
  if (Object.hasOwn(value, 'untracked') && value.untracked !== undefined) {
    const parsed = parseIntInRange(value.untracked, 0, Number.MAX_SAFE_INTEGER, `${path}.untracked`);
    if (!parsed.ok) return parsed;
    untracked = parsed.value;
  }

  if (!Array.isArray(value.rows)) return fail(`${path}.rows`, 'expected array');
  if (value.rows.length > MAX_DETAIL_METHOD_STATS_ROWS) {
    return fail(`${path}.rows`, `exceeds max length ${MAX_DETAIL_METHOD_STATS_ROWS}`);
  }
  const rows: RecordedMethodStatRow[] = [];
  for (let i = 0; i < value.rows.length; i++) {
    const row = parseMethodStatRow(value.rows[i], labelsLen, libsLen, `${path}.rows.${i}`);
    if (!row.ok) return row;
    rows.push(row.value);
  }

  return ok({
    truncated: truncated.value,
    ...(calls !== undefined ? { calls } : {}),
    ...(probeNsPerCall !== undefined ? { probeNsPerCall } : {}),
    ...(untracked !== undefined ? { untracked } : {}),
    rows,
  });
}

function parseDetailRecord(
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<RecordedDetailRecord> {
  const keyErr = checkAllowedKeys(value, DETAIL_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const visitId = parseIntInRange(value.visitId, 1, Number.MAX_SAFE_INTEGER, `${path}.visitId`);
  if (!visitId.ok) return visitId;
  const screenKey = parseSingleLineString(
    value.screenKey,
    1,
    MAX_SESSION_SCREEN_KEY_CHARS,
    `${path}.screenKey`,
  );
  if (!screenKey.ok) return screenKey;
  const slot = parseEnum<DetailVisitSlot>(value.slot, DETAIL_SLOT_SET, `${path}.slot`);
  if (!slot.ok) return slot;

  if (!Array.isArray(value.labels)) return fail(`${path}.labels`, 'expected array');
  if (value.labels.length > MAX_DETAIL_LABELS) {
    return fail(`${path}.labels`, `exceeds max length ${MAX_DETAIL_LABELS}`);
  }
  const labels: string[] = [];
  for (let i = 0; i < value.labels.length; i++) {
    const item = parseSingleLineString(value.labels[i], 0, MAX_SESSION_LABEL_CHARS, `${path}.labels.${i}`);
    if (!item.ok) return item;
    labels.push(item.value);
  }

  if (!Array.isArray(value.libraries)) return fail(`${path}.libraries`, 'expected array');
  if (value.libraries.length > MAX_DETAIL_LIBRARIES) {
    return fail(`${path}.libraries`, `exceeds max length ${MAX_DETAIL_LIBRARIES}`);
  }
  const libraries: string[] = [];
  for (let i = 0; i < value.libraries.length; i++) {
    const item = parseSingleLineString(
      value.libraries[i],
      1,
      MAX_SESSION_LABEL_CHARS,
      `${path}.libraries.${i}`,
    );
    if (!item.ok) return item;
    libraries.push(item.value);
  }

  if (!Array.isArray(value.spans)) return fail(`${path}.spans`, 'expected array');
  if (value.spans.length > MAX_DETAIL_SPANS_PER_VISIT) {
    return fail(`${path}.spans`, `exceeds max length ${MAX_DETAIL_SPANS_PER_VISIT}`);
  }

  const spanById = new Map<number, RecordedCompactSpan>();
  const spans: RecordedCompactSpan[] = [];
  for (let i = 0; i < value.spans.length; i++) {
    const span = parseCompactSpan(value.spans[i], labels.length, libraries.length, `${path}.spans.${i}`);
    if (!span.ok) return span;
    if (span.value.parent !== null && span.value.parent === span.value.id) {
      return fail(`${path}.spans.${i}.parent`, `span ${span.value.id} cannot be its own parent`);
    }
    if (spanById.has(span.value.id)) {
      return fail(`${path}.spans.${i}.id`, `duplicate span id ${span.value.id}`);
    }
    spanById.set(span.value.id, span.value);
    spans.push(span.value);
  }

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    if (span.parent !== null && !spanById.has(span.parent)) {
      return fail(`${path}.spans.${i}.parent`, `parent span ${span.parent} does not exist in detail`);
    }
  }

  // Linear-time cycle check across all parent chains (0/undefined = unvisited, 1 = visiting, 2 = acyclic).
  const cycleState = new Map<number, 1 | 2>();
  for (let i = 0; i < spans.length; i++) {
    let cursor: RecordedCompactSpan | undefined = spans[i]!;
    const trail: number[] = [];
    while (cursor !== undefined) {
      const state = cycleState.get(cursor.id);
      if (state === 2) break;
      if (state === 1) {
        return fail(`${path}.spans.${i}.parent`, `parent cycle detected involving span ${cursor.id}`);
      }
      cycleState.set(cursor.id, 1);
      trail.push(cursor.id);
      cursor = cursor.parent === null ? undefined : spanById.get(cursor.parent);
    }
    for (const id of trail) cycleState.set(id, 2);
  }

  const spansTruncated = parseBoolean(value.spansTruncated, `${path}.spansTruncated`);
  if (!spansTruncated.ok) return spansTruncated;

  const methodStats = parseNullable(
    value.methodStats,
    (v, p) => parseMethodStats(v, labels.length, libraries.length, p),
    `${path}.methodStats`,
  );
  if (!methodStats.ok) return methodStats;

  let noStepsReason: DetailNoStepsReason | undefined;
  if (value.noStepsReason !== undefined) {
    const parsedReason = parseEnum<DetailNoStepsReason>(
      value.noStepsReason,
      DETAIL_NO_STEPS_REASON_SET,
      `${path}.noStepsReason`,
    );
    if (!parsedReason.ok) return parsedReason;
    noStepsReason = parsedReason.value;
  }

  const detail: RecordedDetailRecord = {
    type: 'detail',
    visitId: visitId.value,
    screenKey: screenKey.value,
    slot: slot.value,
    labels,
    libraries,
    spans,
    spansTruncated: spansTruncated.value,
    methodStats: methodStats.value,
    ...(noStepsReason !== undefined ? { noStepsReason } : {}),
  };

  // Derived per-field caps (1,500 spans, 512 x 256-char labels, 128 x 256-char libraries, 200
  // methodStats rows) mathematically bound every valid detail record below MAX_DETAIL_RECORD_BYTES
  // (1 MiB), and JSONL line parsing enforces MAX_SESSION_JSONL_LINE_BYTES on each raw line.
  return ok(detail);
}

function parseCrashOrAnrRecord<T extends 'crash' | 'anr'>(
  kind: T,
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<T extends 'crash' ? RecordedCrashRecord : RecordedAnrRecord> {
  const keyErr = checkAllowedKeys(value, CRASH_ANR_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const atMs = parseFiniteNumber(value.atMs, 0, MAX_SESSION_DURATION_MS, `${path}.atMs`);
  if (!atMs.ok) return atMs;

  const screen = parseNullable(
    value.screen,
    (v, p) => parseSingleLineString(v, 1, MAX_SESSION_SCREEN_KEY_CHARS, p),
    `${path}.screen`,
  );
  if (!screen.ok) return screen;

  return ok({ type: kind, atMs: atMs.value, screen: screen.value } as T extends 'crash'
    ? RecordedCrashRecord
    : RecordedAnrRecord);
}

function parseTruncatedRecord(
  value: Record<string, unknown>,
  path: string,
): RecordedSessionParseResult<RecordedTruncationRecord> {
  const keyErr = checkAllowedKeys(value, TRUNCATED_KEYS, path);
  if (keyErr) return { ok: false, error: keyErr };

  const reason = parseEnum<TruncationReason>(value.reason, TRUNCATION_REASON_SET, `${path}.reason`);
  if (!reason.ok) return reason;

  const atMs = parseFiniteNumber(value.atMs, 0, MAX_SESSION_DURATION_MS, `${path}.atMs`);
  if (!atMs.ok) return atMs;

  const limit = parseIntInRange(value.limit, 1, Number.MAX_SAFE_INTEGER, `${path}.limit`);
  if (!limit.ok) return limit;

  let limitKind: TruncationLimitKind | undefined;
  if (Object.hasOwn(value, 'limitKind') && value.limitKind !== undefined) {
    const parsedKind = parseEnum<TruncationLimitKind>(
      value.limitKind,
      TRUNCATION_LIMIT_KIND_SET,
      `${path}.limitKind`,
    );
    if (!parsedKind.ok) return parsedKind;
    limitKind = parsedKind.value;
  }

  if (reason.value === 'store_full_kept_sessions') {
    if (limitKind === undefined) {
      return fail(
        `${path}.limitKind`,
        'store_full_kept_sessions must specify limitKind ("count" or "bytes")',
      );
    }
  } else if (limitKind !== undefined && limitKind !== TRUNCATION_REASON_LIMIT_KINDS[reason.value]) {
    return fail(
      `${path}.limitKind`,
      `expected "${TRUNCATION_REASON_LIMIT_KINDS[reason.value]}" for reason "${reason.value}"`,
    );
  }

  let dropped: number | undefined;
  if (Object.hasOwn(value, 'dropped') && value.dropped !== undefined) {
    const parsed = parseIntInRange(value.dropped, 0, Number.MAX_SAFE_INTEGER, `${path}.dropped`);
    if (!parsed.ok) return parsed;
    dropped = parsed.value;
  }

  let screenKey: string | undefined;
  if (Object.hasOwn(value, 'screenKey') && value.screenKey !== undefined) {
    const parsed = parseSingleLineString(
      value.screenKey,
      1,
      MAX_SESSION_SCREEN_KEY_CHARS,
      `${path}.screenKey`,
    );
    if (!parsed.ok) return parsed;
    screenKey = parsed.value;
  }

  let visitId: number | undefined;
  if (Object.hasOwn(value, 'visitId') && value.visitId !== undefined) {
    const parsed = parseIntInRange(value.visitId, 1, Number.MAX_SAFE_INTEGER, `${path}.visitId`);
    if (!parsed.ok) return parsed;
    visitId = parsed.value;
  }

  return ok({
    type: 'truncated',
    reason: reason.value,
    atMs: atMs.value,
    limit: limit.value,
    ...(limitKind !== undefined ? { limitKind } : {}),
    ...(dropped !== undefined ? { dropped } : {}),
    ...(screenKey !== undefined ? { screenKey } : {}),
    ...(visitId !== undefined ? { visitId } : {}),
  });
}

function parseRecordAt(value: unknown, path: string): RecordedSessionParseResult<RecordedSessionRecord> {
  if (!isPlainObject(value)) return fail(path, 'expected record object');
  const recordType = value.type;
  if (typeof recordType !== 'string') return fail(`${path}.type`, 'expected string record type');

  switch (recordType) {
    case 'visit':
      return parseVisitRecord(value, `${path}(visit)`);
    case 'startup':
      return parseStartupRecord(value, `${path}(startup)`);
    case 'bucket':
      return parseBucketRecord(value, `${path}(bucket)`);
    case 'detail':
      return parseDetailRecord(value, `${path}(detail)`);
    case 'crash':
      return parseCrashOrAnrRecord('crash', value, `${path}(crash)`);
    case 'anr':
      return parseCrashOrAnrRecord('anr', value, `${path}(anr)`);
    case 'truncated':
      return parseTruncatedRecord(value, `${path}(truncated)`);
    default:
      return fail(`${path}.type`, `unsupported record type "${recordType}"`);
  }
}

/** Validates a single non-header `RecordedSessionRecord` object. */
export function parseRecordedSessionRecordObject(
  value: unknown,
): RecordedSessionParseResult<RecordedSessionRecord> {
  return parseRecordAt(value, 'record');
}

/** Validates one UTF-8 JSONL line (either a `header` or any `RecordedSessionRecord`). */
export function parseRecordedSessionLine(
  rawLine: string,
  lineNumber = 1,
): RecordedSessionParseResult<RecordedSessionLine> {
  const linePath = `line ${lineNumber}`;
  if (
    rawLine.length > MAX_SESSION_JSONL_LINE_BYTES ||
    utf8.encode(rawLine).length > MAX_SESSION_JSONL_LINE_BYTES
  ) {
    return fail(linePath, `line exceeds ${MAX_SESSION_JSONL_LINE_BYTES} byte limit`);
  }
  if (rawLine.trim().length === 0) {
    return fail(linePath, 'empty line');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return fail(linePath, 'invalid JSON');
  }
  if (!isPlainObject(parsed)) return fail(linePath, 'expected JSON object');

  if (parsed.type === 'header') {
    return parseHeaderAt(parsed, `${linePath}.header`);
  }
  return parseRecordAt(parsed, linePath);
}

// ---------------------------------------------------------------------------
// Whole-session validation (bounds, cross-references, privacy invariants)
// ---------------------------------------------------------------------------

function validateSessionInvariants(
  session: RecordedSessionV1,
): RecordedSessionParseResult<RecordedSessionV1> {
  if (session.visits.length > MAX_SESSION_VISITS) {
    return fail('visits', `count (${session.visits.length}) exceeds cap of ${MAX_SESSION_VISITS}`);
  }
  if (session.buckets.length > MAX_SESSION_BUCKETS) {
    return fail('buckets', `count (${session.buckets.length}) exceeds cap of ${MAX_SESSION_BUCKETS}`);
  }
  if (session.startups.length > MAX_SESSION_STARTUPS) {
    return fail('startups', `count (${session.startups.length}) exceeds cap of ${MAX_SESSION_STARTUPS}`);
  }
  if (session.crashes.length > MAX_SESSION_CRASHES) {
    return fail('crashes', `count (${session.crashes.length}) exceeds cap of ${MAX_SESSION_CRASHES}`);
  }
  if (session.anrs.length > MAX_SESSION_ANRS) {
    return fail('anrs', `count (${session.anrs.length}) exceeds cap of ${MAX_SESSION_ANRS}`);
  }
  if (session.truncations.length > MAX_SESSION_TRUNCATION_MARKERS) {
    return fail(
      'truncations',
      `count (${session.truncations.length}) exceeds cap of ${MAX_SESSION_TRUNCATION_MARKERS}`,
    );
  }

  const visitById = new Map<number, RecordedVisitRecord>();
  const distinctScreens = new Set<string>();
  const completeLengthMs =
    session.header.status === 'complete' && session.header.endedAt !== null
      ? session.header.endedAt - session.header.startedAt
      : null;

  for (let i = 0; i < session.visits.length; i++) {
    const visit = session.visits[i]!;
    if (visitById.has(visit.visitId)) {
      return fail(`visits.${i}.visitId`, `duplicate visitId ${visit.visitId}`);
    }
    if (completeLengthMs !== null) {
      if (visit.enterMs > completeLengthMs) {
        return fail(
          `visits.${i}.enterMs`,
          `enterMs (${visit.enterMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
      if (visit.exitMs !== null && visit.exitMs > completeLengthMs) {
        return fail(
          `visits.${i}.exitMs`,
          `exitMs (${visit.exitMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
    }
    visitById.set(visit.visitId, visit);
    distinctScreens.add(visit.screenKey);
    if (distinctScreens.size > MAX_SESSION_SCREENS) {
      return fail('visits', `distinct screens exceed cap of ${MAX_SESSION_SCREENS}`);
    }
  }

  if (completeLengthMs !== null) {
    for (let i = 0; i < session.startups.length; i++) {
      const startup = session.startups[i]!;
      if (startup.atMs > completeLengthMs) {
        return fail(
          `startups.${i}.atMs`,
          `atMs (${startup.atMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
    }
    for (let i = 0; i < session.buckets.length; i++) {
      const bucket = session.buckets[i]!;
      if (bucket.atMs > completeLengthMs) {
        return fail(
          `buckets.${i}.atMs`,
          `atMs (${bucket.atMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
    }
    for (let i = 0; i < session.crashes.length; i++) {
      const crash = session.crashes[i]!;
      if (crash.atMs > completeLengthMs) {
        return fail(
          `crashes.${i}.atMs`,
          `atMs (${crash.atMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
    }
    for (let i = 0; i < session.anrs.length; i++) {
      const anr = session.anrs[i]!;
      if (anr.atMs > completeLengthMs) {
        return fail(`anrs.${i}.atMs`, `atMs (${anr.atMs}) exceeds session duration (${completeLengthMs})`);
      }
    }
    for (let i = 0; i < session.truncations.length; i++) {
      const marker = session.truncations[i]!;
      if (marker.atMs > completeLengthMs) {
        return fail(
          `truncations.${i}.atMs`,
          `atMs (${marker.atMs}) exceeds session duration (${completeLengthMs})`,
        );
      }
    }
  }

  const detailSlotsByScreen = new Map<string, Set<DetailVisitSlot>>();
  const storageReadAllowed = session.header.privacy.storageRead;

  for (let i = 0; i < session.details.length; i++) {
    const detail = session.details[i]!;

    const visit = visitById.get(detail.visitId);
    if (!visit) {
      return fail(`details.${i}.visitId`, `detail visitId ${detail.visitId} has no matching visit`);
    }
    if (visit.screenKey !== detail.screenKey) {
      return fail(
        `details.${i}.screenKey`,
        `detail screenKey "${detail.screenKey}" does not match visit ${detail.visitId} ("${visit.screenKey}")`,
      );
    }

    let slots = detailSlotsByScreen.get(detail.screenKey);
    if (!slots) {
      slots = new Set<DetailVisitSlot>();
      detailSlotsByScreen.set(detail.screenKey, slots);
    }
    slots.add(detail.slot);
    if (slots.size > MAX_DETAIL_VISITS_PER_SCREEN) {
      return fail(
        `details.${i}`,
        `detail visits for screen "${detail.screenKey}" exceed cap of ${MAX_DETAIL_VISITS_PER_SCREEN}`,
      );
    }

    if (!storageReadAllowed) {
      for (let lIdx = 0; lIdx < detail.labels.length; lIdx++) {
        if (looksLikeRawSql(detail.labels[lIdx]!)) {
          return fail(
            `details.${i}.labels.${lIdx}`,
            'unmasked SQL label is not allowed when privacy.storageRead is false',
          );
        }
      }
      for (let sIdx = 0; sIdx < detail.spans.length; sIdx++) {
        const span = detail.spans[sIdx]!;
        if (span.kind !== 'db') continue;
        if (span.labelHidden !== true) {
          return fail(
            `details.${i}.spans.${sIdx}.labelHidden`,
            'db span must set labelHidden: true when privacy.storageRead is false',
          );
        }
        if (detail.labels[span.nameIdx] !== DB_LABEL_HIDDEN) {
          return fail(
            `details.${i}.spans.${sIdx}.nameIdx`,
            `db span label must equal "${DB_LABEL_HIDDEN}" when privacy.storageRead is false`,
          );
        }
      }
    }
  }

  return ok({
    ...session,
    details: resolveLatestDetails(session.details, session.visits),
  });
}

/**
 * Validates an already-parsed object representation of `RecordedSessionV1`, resolving append-only
 * `detail` replacements via `resolveLatestDetails` (last wins per `screenKey` + `slot`).
 */
export function parseRecordedSessionObject(value: unknown): RecordedSessionParseResult<RecordedSessionV1> {
  if (!isPlainObject(value)) return fail('', 'expected recorded session object');
  const keyErr = checkAllowedKeys(value, SESSION_OBJECT_KEYS, '');
  if (keyErr) return { ok: false, error: keyErr };

  const header = parseHeaderAt(value.header, 'header');
  if (!header.ok) return header;

  const parseArray = <T>(
    rawArr: unknown,
    cap: number,
    path: string,
    itemParser: (item: unknown, itemPath: string) => RecordedSessionParseResult<T>,
  ): RecordedSessionParseResult<T[]> => {
    if (!Array.isArray(rawArr)) return fail(path, 'expected array');
    if (rawArr.length > cap) return fail(path, `count (${rawArr.length}) exceeds cap of ${cap}`);
    const out: T[] = [];
    for (let i = 0; i < rawArr.length; i++) {
      const parsed = itemParser(rawArr[i], `${path}.${i}`);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok(out);
  };

  const visits = parseArray<RecordedVisitRecord>(value.visits, MAX_SESSION_VISITS, 'visits', (item, p) =>
    isPlainObject(item) && item.type === 'visit'
      ? parseVisitRecord(item, p)
      : fail<RecordedVisitRecord>(p, 'expected visit record'),
  );
  if (!visits.ok) return visits;

  const startups = parseArray<RecordedStartupRecord>(
    value.startups,
    MAX_SESSION_STARTUPS,
    'startups',
    (item, p) =>
      isPlainObject(item) && item.type === 'startup'
        ? parseStartupRecord(item, p)
        : fail<RecordedStartupRecord>(p, 'expected startup record'),
  );
  if (!startups.ok) return startups;

  const buckets = parseArray<RecordedBucketRecord>(
    value.buckets,
    MAX_SESSION_BUCKETS,
    'buckets',
    (item, p) =>
      isPlainObject(item) && item.type === 'bucket'
        ? parseBucketRecord(item, p)
        : fail<RecordedBucketRecord>(p, 'expected bucket record'),
  );
  if (!buckets.ok) return buckets;

  const details = parseArray<RecordedDetailRecord>(
    value.details,
    MAX_SESSION_VISITS * MAX_DETAIL_VISITS_PER_SCREEN,
    'details',
    (item, p) =>
      isPlainObject(item) && item.type === 'detail'
        ? parseDetailRecord(item, p)
        : fail<RecordedDetailRecord>(p, 'expected detail record'),
  );
  if (!details.ok) return details;

  const crashes = parseArray<RecordedCrashRecord>(value.crashes, MAX_SESSION_CRASHES, 'crashes', (item, p) =>
    isPlainObject(item) && item.type === 'crash'
      ? parseCrashOrAnrRecord('crash', item, p)
      : fail<RecordedCrashRecord>(p, 'expected crash record'),
  );
  if (!crashes.ok) return crashes;

  const anrs = parseArray<RecordedAnrRecord>(value.anrs, MAX_SESSION_ANRS, 'anrs', (item, p) =>
    isPlainObject(item) && item.type === 'anr'
      ? parseCrashOrAnrRecord('anr', item, p)
      : fail<RecordedAnrRecord>(p, 'expected anr record'),
  );
  if (!anrs.ok) return anrs;

  const truncations = parseArray<RecordedTruncationRecord>(
    value.truncations,
    MAX_SESSION_TRUNCATION_MARKERS,
    'truncations',
    (item, p) =>
      isPlainObject(item) && item.type === 'truncated'
        ? parseTruncatedRecord(item, p)
        : fail<RecordedTruncationRecord>(p, 'expected truncated record'),
  );
  if (!truncations.ok) return truncations;

  return validateSessionInvariants({
    header: header.value,
    visits: visits.value,
    startups: startups.value,
    buckets: buckets.value,
    details: details.value,
    crashes: crashes.value,
    anrs: anrs.value,
    truncations: truncations.value,
  });
}

/**
 * Enforces the 8 MiB `MAX_SESSION_BYTES` UTF-8 cap BEFORE parsing JSON, then validates an exported
 * single-JSON `RecordedSessionV1` payload.
 */
export function parseRecordedSessionJson(raw: string): RecordedSessionParseResult<RecordedSessionV1> {
  if (raw.length > MAX_SESSION_BYTES || utf8.encode(raw).length > MAX_SESSION_BYTES) {
    return fail('', `recorded session exceeds maximum size of ${MAX_SESSION_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('', 'invalid JSON');
  }
  return parseRecordedSessionObject(parsed);
}

/**
 * Enforces the 8 MiB `MAX_SESSION_BYTES` UTF-8 cap, parses every JSONL line (header first, followed
 * by typed records), validates all bounds/privacy invariants, and resolves superseded `detail`
 * records via `resolveLatestDetails` (last wins per `screenKey` + `slot`).
 *
 * By default (`allowTruncatedLastLine: false`), every malformed line is rejected. Pass
 * `{ allowTruncatedLastLine: true }` during server crash-recovery so at most one incomplete final
 * record line (even if over `MAX_SESSION_JSONL_LINE_BYTES`) is dropped cleanly.
 */
export function parseRecordedSessionJsonl(
  raw: string,
  options: ParseRecordedSessionJsonlOptions = {},
): RecordedSessionJsonlResult {
  if (raw.length > MAX_SESSION_BYTES || utf8.encode(raw).length > MAX_SESSION_BYTES) {
    return fail('', `recorded session exceeds maximum size of ${MAX_SESSION_BYTES} bytes`);
  }

  const hasTrailingNewline = raw.endsWith('\n');
  const normalized = raw.endsWith('\r\n') ? raw.slice(0, -2) : raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  if (normalized.length === 0) {
    return fail('', 'empty recorded session JSONL');
  }

  const lines = normalized.split(/\r?\n/);
  const headerLine = parseRecordedSessionLine(lines[0] ?? '', 1);
  if (!headerLine.ok) return headerLine;
  if (headerLine.value.type !== 'header') {
    return fail('line 1', 'first line must be a header record');
  }

  const session: RecordedSessionV1 = {
    header: headerLine.value,
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };

  let droppedTrailingLine = false;

  for (let idx = 1; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? '';
    const isLastLine = idx === lines.length - 1;
    const lineNo = idx + 1;
    const linePath = `line ${lineNo}`;

    if (rawLine.trim().length === 0) {
      return fail(linePath, 'empty line');
    }
    const isTornCandidate = Boolean(options.allowTruncatedLastLine && isLastLine && !hasTrailingNewline);
    const exceedsLineLimit =
      rawLine.length > MAX_SESSION_JSONL_LINE_BYTES ||
      utf8.encode(rawLine).length > MAX_SESSION_JSONL_LINE_BYTES;
    if (exceedsLineLimit && !isTornCandidate) {
      return fail(linePath, `line exceeds ${MAX_SESSION_JSONL_LINE_BYTES} byte limit`);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLine);
    } catch {
      if (isTornCandidate) {
        droppedTrailingLine = true;
        break;
      }
      return fail(linePath, 'invalid JSON');
    }

    if (exceedsLineLimit) {
      return fail(linePath, `line exceeds ${MAX_SESSION_JSONL_LINE_BYTES} byte limit`);
    }

    if (!isPlainObject(parsedJson)) {
      return fail(linePath, 'expected JSON object');
    }
    if (parsedJson.type === 'header') {
      return fail(linePath, 'unexpected duplicate header record');
    }

    const parsed = parseRecordAt(parsedJson, linePath);
    if (!parsed.ok) {
      return parsed;
    }

    switch (parsed.value.type) {
      case 'visit':
        session.visits.push(parsed.value);
        if (session.visits.length > MAX_SESSION_VISITS) {
          return fail(linePath, `visits exceed cap of ${MAX_SESSION_VISITS}`);
        }
        break;
      case 'startup':
        session.startups.push(parsed.value);
        if (session.startups.length > MAX_SESSION_STARTUPS) {
          return fail(linePath, `startups exceed cap of ${MAX_SESSION_STARTUPS}`);
        }
        break;
      case 'bucket':
        session.buckets.push(parsed.value);
        if (session.buckets.length > MAX_SESSION_BUCKETS) {
          return fail(linePath, `buckets exceed cap of ${MAX_SESSION_BUCKETS}`);
        }
        break;
      case 'detail':
        session.details.push(parsed.value);
        if (session.details.length > MAX_SESSION_VISITS * MAX_DETAIL_VISITS_PER_SCREEN) {
          return fail(
            linePath,
            `detail records exceed cap of ${MAX_SESSION_VISITS * MAX_DETAIL_VISITS_PER_SCREEN}`,
          );
        }
        break;
      case 'crash':
        session.crashes.push(parsed.value);
        if (session.crashes.length > MAX_SESSION_CRASHES) {
          return fail(linePath, `crashes exceed cap of ${MAX_SESSION_CRASHES}`);
        }
        break;
      case 'anr':
        session.anrs.push(parsed.value);
        if (session.anrs.length > MAX_SESSION_ANRS) {
          return fail(linePath, `anrs exceed cap of ${MAX_SESSION_ANRS}`);
        }
        break;
      case 'truncated':
        session.truncations.push(parsed.value);
        if (session.truncations.length > MAX_SESSION_TRUNCATION_MARKERS) {
          return fail(linePath, `truncations exceed cap of ${MAX_SESSION_TRUNCATION_MARKERS}`);
        }
        break;
    }
  }

  const checked = validateSessionInvariants(session);
  if (!checked.ok) return checked;
  return droppedTrailingLine
    ? { ok: true, value: checked.value, droppedTrailingLine: true }
    : { ok: true, value: checked.value };
}

/**
 * Serializes a `RecordedSessionV1` value (exporting only resolved live details, each payload once via
 * `compactLatestDetails`) into newline-terminated JSONL.
 */
export function serializeRecordedSessionJsonl(session: RecordedSessionV1): string {
  const lines: string[] = [JSON.stringify(session.header)];
  for (const visit of session.visits) lines.push(JSON.stringify(visit));
  for (const startup of session.startups) lines.push(JSON.stringify(startup));
  for (const bucket of session.buckets) lines.push(JSON.stringify(bucket));
  for (const detail of compactLatestDetails(session.details, session.visits))
    lines.push(JSON.stringify(detail));
  for (const crash of session.crashes) lines.push(JSON.stringify(crash));
  for (const anr of session.anrs) lines.push(JSON.stringify(anr));
  for (const marker of session.truncations) lines.push(JSON.stringify(marker));
  return `${lines.join('\n')}\n`;
}
