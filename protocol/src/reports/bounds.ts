/**
 * RecordedSessionV1 bounds, retention limits, schema version, and truncation reason codes (ADR 0006 §4).
 *
 * Strictly dependency-free so both the Node server and the browser dashboard (under strict CSP)
 * can import `@lionscope/protocol/reports`.
 */

/** Current RecordedSessionV1 JSONL file and sidecar schema version. */
export const RECORDED_SESSION_SCHEMA_VERSION = 1 as const;

/** Maximum character length of a recorded session identifier. */
export const MAX_RECORDED_SESSION_ID_CHARS = 64;

/**
 * Filename-safe recorded session id (lowercase ASCII letters, digits, hyphens, underscores).
 * Avoids path separators, dots, and case-insensitive filesystem collisions.
 */
export const RECORDED_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidRecordedSessionId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_RECORDED_SESSION_ID_CHARS &&
    RECORDED_SESSION_ID_PATTERN.test(value)
  );
}

// ---------------------------------------------------------------------------
// Primary ADR 0006 §4 per-session and store bounds
// ---------------------------------------------------------------------------

/** Maximum `visit` records persisted in one recorded session. */
export const MAX_SESSION_VISITS = 10_000;
/** Maximum 10-second `bucket` records persisted in one recorded session (2 hours). */
export const MAX_SESSION_BUCKETS = 720;
/** Duration of one recorded resource bucket in milliseconds (10 s). */
export const SESSION_BUCKET_MS = 10_000;
/** Maximum `detail` visit payloads retained per distinct screen (`slowest` + `median`). */
export const MAX_DETAIL_VISITS_PER_SCREEN = 2;
/** Maximum distinct screens (`screenKey`) tracked per recorded session. */
export const MAX_SESSION_SCREENS = 100;
/** Maximum serialized UTF-8 byte size of one recorded session JSONL file (8 MiB). */
export const MAX_SESSION_BYTES = 8 * 1024 * 1024;

/** Maximum recorded sessions retained on disk in the Reports store. */
export const MAX_STORED_SESSIONS = 30;
/** Maximum aggregate disk footprint of all recorded sessions in the Reports store (256 MiB). */
export const MAX_STORE_BYTES = 256 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Secondary per-record and untrusted-import bounds
// ---------------------------------------------------------------------------

/** Maximum `startup` records retained in one recorded session. */
export const MAX_SESSION_STARTUPS = 50;
/** Maximum `crash` records retained in one recorded session. */
export const MAX_SESSION_CRASHES = 100;
/** Maximum `anr` records retained in one recorded session. */
export const MAX_SESSION_ANRS = 100;
/** Maximum compact spans retained inside one `detail` record. */
export const MAX_DETAIL_SPANS_PER_VISIT = 1_500;
/** Maximum method aggregate rows retained inside one `detail` record. */
export const MAX_DETAIL_METHOD_STATS_ROWS = 200;
/** Maximum interned label strings inside one `detail` record. */
export const MAX_DETAIL_LABELS = 512;
/** Maximum interned library strings inside one `detail` record. */
export const MAX_DETAIL_LIBRARIES = 128;
/** Maximum UTF-16 length of a user-editable session title. */
export const MAX_SESSION_TITLE_CHARS = 120;
/** Maximum UTF-16 length of a span, method, library, or screen display label. */
export const MAX_SESSION_LABEL_CHARS = 256;
/** Maximum UTF-16 length of a canonical `screenKey` (`kind:className:name`). */
export const MAX_SESSION_SCREEN_KEY_CHARS = 512;
/** Maximum UTF-16 length of a redacted URL template (`host/path/{id}`). */
export const MAX_SESSION_URL_TEMPLATE_CHARS = 256;
/** Maximum UTF-8 byte size of a single JSONL line on import/parse (1 MiB). */
export const MAX_SESSION_JSONL_LINE_BYTES = 1024 * 1024;
/** Maximum UTF-8 JSON byte budget for one serialized `detail` record (aligned with
 * `MAX_SESSION_JSONL_LINE_BYTES`; per-field caps are derived so a maximal detail record stays under 1 MiB).
 */
export const MAX_DETAIL_RECORD_BYTES = MAX_SESSION_JSONL_LINE_BYTES;
/** Maximum total UTF-8 bytes allocated to `detail` records in one recorded session (half of `MAX_SESSION_BYTES`). */
export const MAX_SESSION_DETAIL_BYTES = 4 * 1024 * 1024;
/**
 * Maximum queued records buffered in memory by the asynchronous session recorder.
 * Paired with the server's `8 MiB` serialized writer byte cap and `200,000` deferred pending span
 * reference cap so paced realistic sessions drop zero records while worst-case memory stays bounded.
 */
export const MAX_RECORDER_QUEUE_ENTRIES = 4_096;
/** Maximum open or grace-retained per-visit span buckets tracked in memory by the recorder. */
export const MAX_RECORDER_OPEN_VISIT_BUCKETS = 32;
/** Maximum `truncated` marker records in one recorded session. */
export const MAX_SESSION_TRUNCATION_MARKERS = 1_000;

/** Consolidated readonly view of RecordedSessionV1 bounds and retention limits. */
export const RECORDED_SESSION_LIMITS = Object.freeze({
  schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
  maxSessionIdChars: MAX_RECORDED_SESSION_ID_CHARS,
  maxVisits: MAX_SESSION_VISITS,
  maxBuckets: MAX_SESSION_BUCKETS,
  bucketIntervalMs: SESSION_BUCKET_MS,
  maxDetailVisitsPerScreen: MAX_DETAIL_VISITS_PER_SCREEN,
  maxScreens: MAX_SESSION_SCREENS,
  maxSessionBytes: MAX_SESSION_BYTES,
  maxDetailBytes: MAX_SESSION_DETAIL_BYTES,
  maxStoredSessions: MAX_STORED_SESSIONS,
  maxStoreBytes: MAX_STORE_BYTES,
  maxStartups: MAX_SESSION_STARTUPS,
  maxCrashes: MAX_SESSION_CRASHES,
  maxAnrs: MAX_SESSION_ANRS,
  maxDetailSpansPerVisit: MAX_DETAIL_SPANS_PER_VISIT,
  maxDetailMethodStatsRows: MAX_DETAIL_METHOD_STATS_ROWS,
  maxDetailLabels: MAX_DETAIL_LABELS,
  maxDetailLibraries: MAX_DETAIL_LIBRARIES,
  maxDetailRecordBytes: MAX_DETAIL_RECORD_BYTES,
  maxRecorderQueueEntries: MAX_RECORDER_QUEUE_ENTRIES,
  maxRecorderOpenVisitBuckets: MAX_RECORDER_OPEN_VISIT_BUCKETS,
  maxTitleChars: MAX_SESSION_TITLE_CHARS,
  maxLabelChars: MAX_SESSION_LABEL_CHARS,
  maxScreenKeyChars: MAX_SESSION_SCREEN_KEY_CHARS,
  maxUrlTemplateChars: MAX_SESSION_URL_TEMPLATE_CHARS,
  maxJsonlLineBytes: MAX_SESSION_JSONL_LINE_BYTES,
  maxTruncationMarkers: MAX_SESSION_TRUNCATION_MARKERS,
});

// ---------------------------------------------------------------------------
// Truncation marker codes
// ---------------------------------------------------------------------------

/** Explicit reason codes recorded when a recorder or store bound stops further persistence. */
export const TRUNCATION_REASONS = [
  'max_visits',
  'max_buckets',
  'max_detail_visits_per_screen',
  'max_screens',
  'max_session_bytes',
  'max_detail_bytes',
  'max_startups',
  'max_crashes',
  'max_anrs',
  'max_detail_spans',
  'max_detail_method_stats',
  'max_line_bytes',
  'write_queue_overflow',
  'late_spans_dropped',
  'store_full_kept_sessions',
] as const;

export type TruncationReason = (typeof TRUNCATION_REASONS)[number];

/** Unit of the bound reported on a truncation marker (`count` of items/sessions vs `bytes`). */
export const TRUNCATION_LIMIT_KINDS = ['count', 'bytes'] as const;
export type TruncationLimitKind = (typeof TRUNCATION_LIMIT_KINDS)[number];

/** Default configured bound corresponding to each `TruncationReason`. */
export const TRUNCATION_REASON_LIMITS: Readonly<Record<TruncationReason, number>> = Object.freeze({
  max_visits: MAX_SESSION_VISITS,
  max_buckets: MAX_SESSION_BUCKETS,
  max_detail_visits_per_screen: MAX_DETAIL_VISITS_PER_SCREEN,
  max_screens: MAX_SESSION_SCREENS,
  max_session_bytes: MAX_SESSION_BYTES,
  max_detail_bytes: MAX_SESSION_DETAIL_BYTES,
  max_startups: MAX_SESSION_STARTUPS,
  max_crashes: MAX_SESSION_CRASHES,
  max_anrs: MAX_SESSION_ANRS,
  max_detail_spans: MAX_DETAIL_SPANS_PER_VISIT,
  max_detail_method_stats: MAX_DETAIL_METHOD_STATS_ROWS,
  max_line_bytes: MAX_SESSION_JSONL_LINE_BYTES,
  write_queue_overflow: MAX_RECORDER_QUEUE_ENTRIES,
  late_spans_dropped: MAX_RECORDER_OPEN_VISIT_BUCKETS,
  store_full_kept_sessions: MAX_STORED_SESSIONS,
});

/** Default limit unit corresponding to each `TruncationReason`. */
export const TRUNCATION_REASON_LIMIT_KINDS: Readonly<Record<TruncationReason, TruncationLimitKind>> =
  Object.freeze({
    max_visits: 'count',
    max_buckets: 'count',
    max_detail_visits_per_screen: 'count',
    max_screens: 'count',
    max_session_bytes: 'bytes',
    max_detail_bytes: 'bytes',
    max_startups: 'count',
    max_crashes: 'count',
    max_anrs: 'count',
    max_detail_spans: 'count',
    max_detail_method_stats: 'count',
    max_line_bytes: 'bytes',
    write_queue_overflow: 'count',
    late_spans_dropped: 'count',
    store_full_kept_sessions: 'count',
  });
