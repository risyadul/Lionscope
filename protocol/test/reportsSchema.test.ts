// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  aggregateTruncationMarkers,
  analyzeRecordedSession,
  BREAKDOWN_CATEGORIES,
  BREAKDOWN_CONFIDENCES,
  createTruncationMarker,
  DB_LABEL_HIDDEN,
  DB_LABEL_URL_PLACEHOLDER,
  DETAIL_VISIT_SLOTS,
  detailRecordFitsBudget,
  formatScreenKey,
  isValidRecordedSessionId,
  looksLikeRawSql,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_LIBRARIES,
  MAX_DETAIL_METHOD_STATS_ROWS,
  MAX_DETAIL_RECORD_BYTES,
  MAX_DETAIL_SPANS_PER_VISIT,
  MAX_DETAIL_VISITS_PER_SCREEN,
  MAX_RECORDER_OPEN_VISIT_BUCKETS,
  MAX_RECORDER_QUEUE_ENTRIES,
  MAX_RECORDED_SESSION_ID_CHARS,
  MAX_SESSION_ANRS,
  MAX_SESSION_BUCKETS,
  MAX_SESSION_BYTES,
  MAX_SESSION_CRASHES,
  MAX_SESSION_DETAIL_BYTES,
  MAX_SESSION_JSONL_LINE_BYTES,
  MAX_SESSION_LABEL_CHARS,
  MAX_SESSION_SCREEN_KEY_CHARS,
  MAX_SESSION_SCREENS,
  MAX_SESSION_STARTUPS,
  MAX_SESSION_TITLE_CHARS,
  MAX_SESSION_TRUNCATION_MARKERS,
  MAX_SESSION_URL_TEMPLATE_CHARS,
  MAX_SESSION_VISITS,
  MAX_STORE_BYTES,
  MAX_STORED_SESSIONS,
  measureRecordedRecordBytes,
  parseRecordedSessionHeader,
  parseRecordedSessionJson,
  parseRecordedSessionJsonl,
  parseRecordedSessionLine,
  parseRecordedSessionMetaPatch,
  parseRecordedSessionObject,
  parseRecordedSessionRecordObject,
  RECORDED_NETWORK_TYPES,
  RECORDED_RECORD_TYPES,
  RECORDED_SESSION_ID_PATTERN,
  RECORDED_SESSION_LIMITS,
  RECORDED_SESSION_SCHEMA_VERSION,
  RECORDED_SESSION_STATUSES,
  RECORDED_STARTUP_SOURCES,
  RECORDED_STARTUP_TYPES,
  redactApiSpanName,
  redactDbLabel,
  redactSpanName,
  redactUrlToTemplate,
  replaceDbLabelUrls,
  compactLatestDetails,
  createDetailSlotAlias,
  isDetailSlotAlias,
  resolveLatestDetails,
  safeTruncate,
  sanitizeSingleLine,
  serializeRecordedSessionJsonl,
  SESSION_BUCKET_MS,
  TRUNCATION_LIMIT_KINDS,
  TRUNCATION_REASON_LIMIT_KINDS,
  TRUNCATION_REASON_LIMITS,
  TRUNCATION_REASONS,
  URL_TEMPLATE_PLACEHOLDER,
  VISIT_ATTRIBUTIONS,
  type RecordedAnrRecord,
  type RecordedBucketRecord,
  type RecordedCrashRecord,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedTruncationRecord,
  type RecordedVisitRecord,
  type TruncationReason,
} from '@lionscope/protocol/reports';
import { DEFAULT_SDK_OPTIONS } from '../src/wire.ts';

/** Every database-label URL probe from the Reports R9 reviews, with its stored form (Storage read on). */
const DB_LABEL_URL_CASES = JSON.parse(
  readFileSync(new URL('../fixtures/db-label-urls.json', import.meta.url), 'utf8'),
) as Array<{ sql: string; stored: string }>;
/** Parts of the probe URLs (userinfo, hosts, path ids, query values, fragments) that must never be stored. */
const DB_LABEL_URL_LEAKS =
  /demo|pw@|user:|PASS|PA\u200bSS|prefix|suffix|example\.(?:test|com)|internal\.test|other\.test|localhost|2001:db8|a\.test|☃|424242|123|456|４２|%34|SYNTHETIC|QUERYVAL|FRAGVAL|PRIVATE_VALUE|VISIBLE|fragment|#f|\?x=|\?name=|\?next=|York|customer/;

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_20261213_test01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_620_000_000,
    endedAt: 1_765_620_045_000,
    status: 'complete',
    title: 'Catalog scroll check',
    kept: false,
    app: {
      packageName: 'com.example.shop',
      versionName: '2.4.0',
      versionCode: 20_400,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel 9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
    },
    privacy: {
      storageRead: true,
      networkBodies: false,
    },
    ...overrides,
  };
}

function makeVisit(
  visitId: number,
  screenKey = 'activity:com.example.shop.CatalogActivity:Catalog',
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  return {
    type: 'visit',
    visitId,
    screenKey,
    label: 'Catalog',
    enterMs: visitId * 1_000,
    exitMs: visitId * 1_000 + 500,
    timeToReadyMs: 320,
    timeToReadyConfidence: 'measured',
    durationMs: 500,
    ongoing: false,
    frames: { total: 30, late: 1, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {
      api: { waitingMs: 180, parallelMs: 0, confidence: 'measured' },
    },
    ...overrides,
  };
}

function makeBucket(atMs: number, overrides: Partial<RecordedBucketRecord> = {}): RecordedBucketRecord {
  return {
    type: 'bucket',
    atMs,
    frames: { total: 600, late: 4, frozen: 0 },
    cpuPercent: { mean: 18.5, max: 42.0 },
    memoryPssKbMax: 160_000,
    stallCount: 0,
    screen: 'activity:com.example.shop.CatalogActivity:Catalog',
    ...overrides,
  };
}

function makeDetail(
  visitId: number,
  slot: 'slowest' | 'median',
  screenKey = 'activity:com.example.shop.CatalogActivity:Catalog',
  overrides: Partial<RecordedDetailRecord> = {},
): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId,
    screenKey,
    slot,
    labels: ['GET api.example.com/v1/items/{id}'],
    libraries: ['com.squareup.okhttp3:okhttp'],
    spans: [
      {
        id: visitId * 100 + 1,
        parent: null,
        kind: 'api',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 10,
        durationMs: 180,
        selfMs: 180,
        attribution: 'causal',
        confidence: 'measured',
      },
    ],
    spansTruncated: false,
    methodStats: null,
    ...overrides,
  };
}

function makeStartup(atMs = 0, overrides: Partial<RecordedStartupRecord> = {}): RecordedStartupRecord {
  return {
    type: 'startup',
    atMs,
    launchType: 'cold',
    ttidMs: 640,
    ttfdMs: 1_180,
    source: 'sdk',
    phases: [{ kind: 'process_init', startMs: 0, durationMs: 110 }],
    ...overrides,
  };
}

function makeCrash(atMs = 5_000): RecordedCrashRecord {
  return { type: 'crash', atMs, screen: 'activity:com.example.shop.CatalogActivity:Catalog' };
}

function makeAnr(atMs = 8_000): RecordedAnrRecord {
  return { type: 'anr', atMs, screen: 'activity:com.example.shop.CatalogActivity:Catalog' };
}

function makeMinimalSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
  return {
    header: makeHeader(),
    visits: [makeVisit(1)],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
    ...overrides,
  };
}

function collectReportTsFiles(dirUrl: URL, prefix = ''): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const relPath = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      collected.push(...collectReportTsFiles(new URL(`${entry.name}/`, dirUrl), `${relPath}/`));
    } else {
      collected.push(relPath);
    }
  }
  return collected;
}

describe('@lionscope/protocol/reports CSP and package contract', () => {
  it('stays strictly dependency-free (no zod or Node built-in imports)', () => {
    const dir = new URL('../src/reports/', import.meta.url);
    const files = collectReportTsFiles(dir);
    expect(files.length).toBeGreaterThanOrEqual(14);
    for (const file of files) {
      expect(file).toMatch(/\.ts$/);
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source).not.toMatch(/\brequire\s*\(/);
      const pattern = file.startsWith('analysis/')
        ? /^(?:\.\/[a-zA-Z]+\.ts|\.\.\/[a-zA-Z]+\.ts|\.\.\/\.\.\/wire\.ts|\.\.\/\.\.\/insights\/[a-zA-Z]+\.ts)$/
        : /^(?:\.\/[a-zA-Z]+\.ts|\.\/analysis\/[a-zA-Z]+\.ts|\.\.\/wire\.ts|\.\.\/insights\/[a-zA-Z]+\.ts)$/;
      for (const [, specifier] of source.matchAll(/(?:from|import(?:\s*\()?)\s*['"]([^'"]+)['"]/g)) {
        expect(specifier, `${file} imports ${specifier}`).toMatch(pattern);
      }
    }
  });

  it('wires ./reports in protocol/package.json exports', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports['./reports']).toBe('./src/reports/index.ts');
  });

  it('exports aligned ADR 0006 §4 constants and enum tuples', () => {
    expect(RECORDED_SESSION_SCHEMA_VERSION).toBe(1);
    expect(MAX_SESSION_VISITS).toBe(10_000);
    expect(MAX_SESSION_BUCKETS).toBe(720);
    expect(SESSION_BUCKET_MS).toBe(10_000);
    expect(MAX_DETAIL_VISITS_PER_SCREEN).toBe(2);
    expect(MAX_SESSION_SCREENS).toBe(100);
    expect(MAX_SESSION_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_STORED_SESSIONS).toBe(30);
    expect(MAX_STORE_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_DETAIL_SPANS_PER_VISIT).toBe(1_500);
    expect(MAX_DETAIL_LABELS).toBe(512);
    expect(MAX_DETAIL_LIBRARIES).toBe(128);
    expect(MAX_DETAIL_RECORD_BYTES).toBe(1024 * 1024);
    expect(MAX_SESSION_TRUNCATION_MARKERS).toBe(1_000);
    expect(TRUNCATION_LIMIT_KINDS).toEqual(['count', 'bytes']);
    expect(RECORDED_SESSION_LIMITS).toMatchObject({
      schemaVersion: 1,
      maxSessionIdChars: MAX_RECORDED_SESSION_ID_CHARS,
      maxVisits: 10_000,
      maxBuckets: 720,
      bucketIntervalMs: 10_000,
      maxDetailVisitsPerScreen: 2,
      maxScreens: 100,
      maxSessionBytes: 8 * 1024 * 1024,
      maxStoredSessions: 30,
      maxStoreBytes: 256 * 1024 * 1024,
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
    expect(RECORDED_SESSION_STATUSES).toEqual(['recording', 'complete', 'interrupted']);
    expect(RECORDED_NETWORK_TYPES).toEqual(['wifi', 'cellular', 'none']);
    expect(BREAKDOWN_CATEGORIES).toEqual([
      'api',
      'db',
      'inflate',
      'main_thread',
      'image',
      'third_party_sdk',
      'other',
    ]);
    expect(BREAKDOWN_CONFIDENCES).toEqual(['measured', 'approximate']);
    expect(VISIT_ATTRIBUTIONS).toEqual(['causal', 'main_thread', 'during_visit']);
    expect(RECORDED_STARTUP_TYPES).toEqual(['cold', 'warm', 'hot', 'unknown']);
    expect(RECORDED_STARTUP_SOURCES).toEqual(['adb', 'sdk']);
    expect(DETAIL_VISIT_SLOTS).toEqual(['slowest', 'median']);
    expect(RECORDED_RECORD_TYPES).toEqual([
      'visit',
      'startup',
      'bucket',
      'detail',
      'crash',
      'anr',
      'truncated',
    ]);
    expect(
      formatScreenKey({
        kind: 'activity',
        className: 'com.example.shop.CatalogActivity',
        name: 'Catalog',
      }),
    ).toBe('activity:com.example.shop.CatalogActivity:Catalog');
  });
});

describe('golden fixture and round-trip serialization', () => {
  it('parses protocol/fixtures/recorded-session-v1.jsonl and round-trips JSONL and JSON', () => {
    const raw = readFileSync(new URL('../fixtures/recorded-session-v1.jsonl', import.meta.url), 'utf8');
    const parsed = parseRecordedSessionJsonl(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.droppedTrailingLine).toBeUndefined();
    expect(parsed.value.header.id).toBe('ses_20261213_shop01');
    expect(parsed.value.header.app.packageName).toBe('com.example.shop');
    expect(parsed.value.header.app.debuggable).toBe(true);
    expect(parsed.value.header.network).toEqual({ type: 'wifi', mocksActive: false });
    expect(parsed.value.header.privacy).toEqual({ storageRead: true, networkBodies: false });
    expect(parsed.value.visits).toHaveLength(2);
    expect(parsed.value.visits[0]?.breakdown.api).toEqual({
      waitingMs: 820,
      parallelMs: 140,
      confidence: 'measured',
    });
    expect(parsed.value.visits[0]?.breakdown.db).toEqual({
      waitingMs: 0,
      parallelMs: 180,
      confidence: 'approximate',
    });
    expect(parsed.value.visits[0]?.breakdown.main_thread).toEqual({
      waitingMs: 310,
      parallelMs: 0,
      confidence: 'approximate',
    });
    expect(parsed.value.details[0]?.spans[3]).toMatchObject({
      id: 104,
      attribution: 'main_thread',
      confidence: 'approximate',
      durationMs: 310,
    });
    expect(parsed.value.visits[1]?.breakdown.main_thread).toEqual({
      waitingMs: 190,
      parallelMs: 0,
      confidence: 'measured',
    });
    expect(parsed.value.startups).toHaveLength(1);
    expect(parsed.value.buckets).toHaveLength(2);
    expect(parsed.value.details).toHaveLength(2);
    expect(parsed.value.crashes).toHaveLength(1);
    expect(parsed.value.anrs).toHaveLength(1);
    expect(parsed.value.truncations).toHaveLength(1);

    // Unknown network.type (null) and launchType ('unknown') validate as unavailable without coercion
    const unknownEnvSession = makeMinimalSession({
      header: makeHeader({ network: { type: null, mocksActive: false } }),
      startups: [makeStartup(0, { launchType: 'unknown', source: 'adb' })],
    });
    expect(parseRecordedSessionObject(unknownEnvSession)).toEqual({ ok: true, value: unknownEnvSession });

    const serialized = serializeRecordedSessionJsonl(parsed.value);
    const reparsedJsonl = parseRecordedSessionJsonl(serialized);
    expect(reparsedJsonl).toEqual({ ok: true, value: parsed.value });

    const reparsedJson = parseRecordedSessionJson(JSON.stringify(parsed.value));
    expect(reparsedJson).toEqual({ ok: true, value: parsed.value });
  });

  it('validates standalone headers, sidecar patches, and individual lines/records', () => {
    const header = makeHeader({ status: 'recording', endedAt: null, kept: true });
    expect(parseRecordedSessionHeader(header)).toEqual({ ok: true, value: header });

    const interrupted = makeHeader({ status: 'interrupted', endedAt: null });
    expect(parseRecordedSessionHeader(interrupted)).toEqual({ ok: true, value: interrupted });

    expect(parseRecordedSessionMetaPatch({ title: '  Updated title  ' })).toEqual({
      ok: true,
      value: { title: 'Updated title' },
    });
    expect(parseRecordedSessionMetaPatch({ kept: true })).toEqual({ ok: true, value: { kept: true } });
    expect(parseRecordedSessionMetaPatch({ title: 'Pinned', kept: true })).toEqual({
      ok: true,
      value: { title: 'Pinned', kept: true },
    });

    const visit = makeVisit(1);
    expect(parseRecordedSessionRecordObject(visit)).toEqual({ ok: true, value: visit });
    expect(parseRecordedSessionLine(JSON.stringify(header), 1)).toEqual({ ok: true, value: header });
    expect(parseRecordedSessionLine(JSON.stringify(visit), 2)).toEqual({ ok: true, value: visit });
  });
});

describe('bounds enforcement and truncation markers', () => {
  it('validates a truncation marker for every configured bound', () => {
    const expectedLimits: Record<TruncationReason, number> = {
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
    };

    expect(TRUNCATION_REASON_LIMITS).toEqual(expectedLimits);
    for (const reason of TRUNCATION_REASONS) {
      const marker = createTruncationMarker(reason, 12_345, {
        dropped: 3,
        screenKey: 'activity:com.example.shop.CatalogActivity:Catalog',
        visitId: 7,
      });
      expect(marker).toEqual({
        type: 'truncated',
        reason,
        atMs: 12_345,
        limit: expectedLimits[reason],
        limitKind: TRUNCATION_REASON_LIMIT_KINDS[reason],
        dropped: 3,
        screenKey: 'activity:com.example.shop.CatalogActivity:Catalog',
        visitId: 7,
      });
      const parsed = parseRecordedSessionRecordObject(marker);
      expect(parsed).toEqual({ ok: true, value: marker });
    }

    // store_full_kept_sessions distinguishes count (30 sessions) vs bytes (256 MiB)
    const storeCountMarker = createTruncationMarker('store_full_kept_sessions', 60_000, {
      limitKind: 'count',
    });
    expect(storeCountMarker).toEqual({
      type: 'truncated',
      reason: 'store_full_kept_sessions',
      atMs: 60_000,
      limitKind: 'count',
      limit: MAX_STORED_SESSIONS,
    });
    expect(parseRecordedSessionRecordObject(storeCountMarker)).toEqual({
      ok: true,
      value: storeCountMarker,
    });

    const storeByteMarker = createTruncationMarker('store_full_kept_sessions', 60_000, {
      limitKind: 'bytes',
    });
    expect(storeByteMarker).toEqual({
      type: 'truncated',
      reason: 'store_full_kept_sessions',
      atMs: 60_000,
      limitKind: 'bytes',
      limit: MAX_STORE_BYTES,
    });
    expect(parseRecordedSessionRecordObject(storeByteMarker)).toEqual({
      ok: true,
      value: storeByteMarker,
    });

    // Store marker without limitKind and mismatched unit for other reasons are rejected
    expect(
      parseRecordedSessionRecordObject({
        type: 'truncated',
        reason: 'store_full_kept_sessions',
        atMs: 60_000,
        limit: MAX_STORED_SESSIONS,
      }).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionRecordObject({
        type: 'truncated',
        reason: 'max_session_bytes',
        atMs: 60_000,
        limit: MAX_SESSION_BYTES,
        limitKind: 'count',
      }).ok,
    ).toBe(false);
  });

  it('enforces MAX_SESSION_VISITS (10,000 pass / 10,001 fail)', () => {
    const longHeader = makeHeader({ endedAt: 1_765_620_000_000 + 12_000_000 });
    const visits = Array.from({ length: MAX_SESSION_VISITS }, (_, i) => makeVisit(i + 1));
    const session = makeMinimalSession({ header: longHeader, visits });
    expect(parseRecordedSessionObject(session).ok).toBe(true);

    const overflow = makeMinimalSession({
      header: longHeader,
      visits: [...visits, makeVisit(MAX_SESSION_VISITS + 1)],
    });
    const objRes = parseRecordedSessionObject(overflow);
    expect(objRes.ok).toBe(false);
    if (!objRes.ok) expect(objRes.error).toContain(String(MAX_SESSION_VISITS));

    const jsonlRes = parseRecordedSessionJsonl(serializeRecordedSessionJsonl(overflow));
    expect(jsonlRes.ok).toBe(false);
    if (!jsonlRes.ok) expect(jsonlRes.error).toContain(String(MAX_SESSION_VISITS));
  });

  it('enforces MAX_SESSION_BUCKETS (720 pass / 721 fail)', () => {
    const longHeader = makeHeader({ endedAt: 1_765_620_000_000 + 12_000_000 });
    const buckets = Array.from({ length: MAX_SESSION_BUCKETS }, (_, i) => makeBucket(i * SESSION_BUCKET_MS));
    const atLimit = makeMinimalSession({ header: longHeader, buckets });
    expect(parseRecordedSessionObject(atLimit).ok).toBe(true);

    const overLimit = makeMinimalSession({
      header: longHeader,
      buckets: [...buckets, makeBucket(MAX_SESSION_BUCKETS * SESSION_BUCKET_MS)],
    });
    expect(parseRecordedSessionObject(overLimit).ok).toBe(false);
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(overLimit)).ok).toBe(false);
  });

  it('resolves a slot alias to the latest payload of its visit and writes each payload once on export', () => {
    const screenKey = 'activity:com.example.shop.CatalogActivity:Catalog';
    const first = makeDetail(1, 'slowest', screenKey);
    const alias = createDetailSlotAlias(first, 'median');
    const updated = makeDetail(1, 'slowest', screenKey, {
      methodStats: { truncated: false, rows: [{ libIdx: 0, count: 2, totalMs: 4, maxMs: 3 }] },
    });
    const takesSlowest = makeDetail(3, 'slowest', screenKey);
    expect(isDetailSlotAlias(alias)).toBe(true);
    expect(isDetailSlotAlias(first)).toBe(false);

    // Visit 1 filled both slots, got an update, then lost `slowest`: its alias still resolves to the update.
    const appended = [first, alias, updated, takesSlowest];
    const resolved = resolveLatestDetails(appended);
    expect(resolved).toEqual([takesSlowest, { ...updated, slot: 'median' }]);
    // An alias with no payload line for its visit stays as it is.
    expect(resolveLatestDetails([alias])).toEqual([alias]);

    const session = makeMinimalSession({
      visits: [makeVisit(1, screenKey), makeVisit(3, screenKey)],
      details: appended,
    });
    const parsed = parseRecordedSessionJsonl(
      [JSON.stringify(session.header), ...session.visits.map((v) => JSON.stringify(v))]
        .concat(appended.map((d) => JSON.stringify(d)))
        .join('\n') + '\n',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.details).toEqual(resolved);
    const reparsed = parseRecordedSessionJsonl(serializeRecordedSessionJsonl(parsed.value));
    expect(reparsed.ok && reparsed.value.details).toEqual(resolved);

    // A median repeating its visit's slowest payload is written as an alias; a different payload is kept.
    const both = [first, { ...first, slot: 'median' as const }];
    expect(compactLatestDetails(both)).toEqual([first, createDetailSlotAlias(first, 'median')]);
    expect(resolveLatestDetails(compactLatestDetails(both))).toEqual(resolveLatestDetails(both));
    const differing = [first, { ...updated, slot: 'median' as const }];
    expect(compactLatestDetails(differing)).toEqual(differing);
  });

  it('resolves slowest and median from recorded visit timings on read including cd89480 files', () => {
    const screenKey = 'activity:com.example.shop.HomeActivity:Home';
    // Reproduces R18 E2E sequence: 276 -> 249.5 -> 49 -> 2139 -> 288 (true median = 276 ms, slowest = 2139 ms).
    const visits = [
      makeVisit(1, screenKey, { timeToReadyMs: 276, durationMs: 310 }),
      makeVisit(2, screenKey, { timeToReadyMs: 249.5, durationMs: 290 }),
      makeVisit(3, screenKey, { timeToReadyMs: 49, durationMs: 90 }),
      makeVisit(4, screenKey, { timeToReadyMs: 2139, durationMs: 2200 }),
      makeVisit(5, screenKey, { timeToReadyMs: 288, durationMs: 320 }),
    ];
    const v1Slow = makeDetail(1, 'slowest', screenKey);
    const v1Alias = createDetailSlotAlias(v1Slow, 'median');
    const v2StaleMedian = makeDetail(2, 'median', screenKey);
    const v4Slow = makeDetail(4, 'slowest', screenKey);

    const oldStream = [v1Slow, v1Alias, v2StaleMedian, v4Slow];
    const header = makeHeader();
    const rawJsonl =
      [
        JSON.stringify(header),
        ...visits.map((v) => JSON.stringify(v)),
        ...oldStream.map((d) => JSON.stringify(d)),
      ].join('\n') + '\n';

    const parsed = parseRecordedSessionJsonl(rawJsonl);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.details.find((d) => d.slot === 'slowest')?.visitId).toBe(4);
    expect(parsed.value.details.find((d) => d.slot === 'median')?.visitId).toBe(1);

    // Duplicate non-alias cd89480 style payload lines also resolve cleanly.
    const dupStyleResolved = resolveLatestDetails(
      [v1Slow, { ...v1Slow, slot: 'median' }, v2StaleMedian, v4Slow],
      visits,
    );
    expect(dupStyleResolved.find((d) => d.slot === 'slowest')?.visitId).toBe(4);
    expect(dupStyleResolved.find((d) => d.slot === 'median')?.visitId).toBe(1);

    // Single-slot recordings do not fabricate an extra median entry.
    const singleSlot = resolveLatestDetails([v1Slow], [visits[0]!]);
    expect(singleSlot).toHaveLength(1);
    expect(singleSlot[0]?.slot).toBe('slowest');

    // Legacy 2-visit tie (`cd89480` Screen1 shape: 1500.8 and 1000.8) preserves distinct slowest/median slots.
    const tieVisits = [
      makeVisit(3, screenKey, { timeToReadyMs: 1500.8, durationMs: 1600 }),
      makeVisit(4, screenKey, { timeToReadyMs: 1000.8, durationMs: 1100 }),
    ];
    const tieResolved = resolveLatestDetails(
      [
        makeDetail(3, 'slowest', screenKey),
        makeDetail(3, 'median', screenKey),
        makeDetail(4, 'median', screenKey),
      ],
      tieVisits,
    );
    expect(tieResolved.find((d) => d.slot === 'slowest')?.visitId).toBe(3);
    expect(tieResolved.find((d) => d.slot === 'median')?.visitId).toBe(4);
  });

  it('ranks slowest and median by timeToReadyMs among timed visits and falls back to duration only when no visit is timed', () => {
    const homeKey = 'activity:com.example.shop.HomeActivity:Home';
    const cartKey = 'fragment:com.example.shop.CartFragment:Cart';
    const checkoutKey = 'activity:com.example.shop.CheckoutActivity:Checkout';

    // 1. Pure resolver case: timed visits [300, 400, 500] plus an untimed 30 s visit.
    // `slowest` and `median` must follow `Screens` (500 ms and 400 ms), ignoring the 30 s untimed visit.
    const homeVisits = [
      makeVisit(1, homeKey, { label: 'Home', timeToReadyMs: 300, durationMs: 400 }),
      makeVisit(2, homeKey, { label: 'Home', timeToReadyMs: 400, durationMs: 500 }),
      makeVisit(3, homeKey, { label: 'Home', timeToReadyMs: 500, durationMs: 600 }),
      makeVisit(4, homeKey, {
        label: 'Home',
        timeToReadyMs: null,
        timeToReadyConfidence: undefined,
        durationMs: 30_000,
      }),
    ];
    const homeDetails = [
      makeDetail(1, 'slowest', homeKey),
      createDetailSlotAlias(makeDetail(1, 'slowest', homeKey), 'median'),
      makeDetail(2, 'median', homeKey),
      makeDetail(3, 'slowest', homeKey),
      makeDetail(4, 'slowest', homeKey),
    ];
    const homeResolved = resolveLatestDetails(homeDetails, homeVisits);
    expect(homeResolved.find((d) => d.slot === 'slowest')?.visitId).toBe(3);
    expect(homeResolved.find((d) => d.slot === 'median')?.visitId).toBe(2);

    const homeAnalysis = analyzeRecordedSession(
      makeMinimalSession({
        header: makeHeader({ endedAt: 1_765_620_045_000 }),
        visits: homeVisits,
        details: homeDetails,
      }),
    );
    const homeScreen = homeAnalysis.screens.find((s) => s.screenKey === homeKey);
    expect(homeScreen?.medianTimeToReadyMs).toBe(400);
    expect(homeScreen?.slowestTimeToReadyMs).toBe(500);
    expect(homeScreen?.detailVisitIds).toEqual({ slowest: 3, median: 2 });

    // 2. Real-world cd89480-like screen: an untimed 4.28 s visit among timed visits [276.8, 250.3, 49.8, 288.8].
    const legacyVisits = [
      makeVisit(1, homeKey, { label: 'Home', timeToReadyMs: 276.8, durationMs: 300 }),
      makeVisit(2, homeKey, { label: 'Home', timeToReadyMs: 250.3, durationMs: 280 }),
      makeVisit(3, homeKey, { label: 'Home', timeToReadyMs: 49.8, durationMs: 80 }),
      makeVisit(4, homeKey, {
        label: 'Home',
        timeToReadyMs: null,
        timeToReadyConfidence: undefined,
        durationMs: 4_278,
      }),
      makeVisit(5, homeKey, { label: 'Home', timeToReadyMs: 288.8, durationMs: 320 }),
    ];
    const legacyResolved = resolveLatestDetails(
      [
        makeDetail(1, 'slowest', homeKey),
        makeDetail(2, 'median', homeKey),
        makeDetail(4, 'slowest', homeKey),
        makeDetail(5, 'slowest', homeKey),
      ],
      legacyVisits,
    );
    expect(legacyResolved.find((d) => d.slot === 'slowest')?.visitId).toBe(5);
    expect(legacyResolved.find((d) => d.slot === 'median')?.visitId).toBe(2);

    // 3. Screen with NO timed visits at all falls back to open duration (`durationMs`).
    const cartVisits = [
      makeVisit(10, cartKey, {
        label: 'Cart',
        timeToReadyMs: null,
        timeToReadyConfidence: undefined,
        durationMs: 200,
      }),
      makeVisit(11, cartKey, {
        label: 'Cart',
        timeToReadyMs: null,
        timeToReadyConfidence: undefined,
        durationMs: 4_000,
      }),
    ];
    const cartResolved = resolveLatestDetails(
      [makeDetail(10, 'median', cartKey), makeDetail(11, 'slowest', cartKey)],
      cartVisits,
    );
    expect(cartResolved.find((d) => d.slot === 'slowest')?.visitId).toBe(11);
    expect(cartResolved.find((d) => d.slot === 'median')?.visitId).toBe(10);

    // 4. Edge case: timed visit exists in `visits`, but only an untimed detail payload is on disk.
    const checkoutVisits = [
      makeVisit(20, checkoutKey, {
        label: 'Checkout',
        timeToReadyMs: null,
        timeToReadyConfidence: undefined,
        durationMs: 500,
      }),
      makeVisit(21, checkoutKey, { label: 'Checkout', timeToReadyMs: 300, durationMs: 350 }),
    ];
    const checkoutOnlyUntimedPayload = makeDetail(20, 'slowest', checkoutKey);
    expect(resolveLatestDetails([checkoutOnlyUntimedPayload], checkoutVisits)).toEqual([
      checkoutOnlyUntimedPayload,
    ]);
  });

  it('supports append-only detail replacement (last wins per screen+slot), resolves live details on parse/export, and rejects unknown slots', () => {
    const screenKey = 'activity:com.example.shop.CatalogActivity:Catalog';
    const otherScreenKey = 'activity:com.example.shop.CartActivity:Cart';
    const appendedDetails: RecordedDetailRecord[] = [
      makeDetail(1, 'slowest', screenKey),
      makeDetail(2, 'median', screenKey),
      // Append-only replacement: visit 3 becomes slowest, visit 1 demoted to median, plus another screen
      makeDetail(3, 'slowest', screenKey),
      makeDetail(1, 'median', screenKey),
      makeDetail(4, 'slowest', otherScreenKey),
    ];
    const visits = [
      makeVisit(1, screenKey),
      makeVisit(2, screenKey),
      makeVisit(3, screenKey),
      makeVisit(4, otherScreenKey),
    ];
    const okSession = makeMinimalSession({
      visits,
      details: appendedDetails,
    });

    const expectedLive = resolveLatestDetails(appendedDetails);
    expect(expectedLive).toHaveLength(3);
    expect(expectedLive.find((d) => d.screenKey === screenKey && d.slot === 'slowest')?.visitId).toBe(3);
    expect(expectedLive.find((d) => d.screenKey === screenKey && d.slot === 'median')?.visitId).toBe(1);
    expect(expectedLive.find((d) => d.screenKey === otherScreenKey && d.slot === 'slowest')?.visitId).toBe(4);

    // parseRecordedSessionObject and parseRecordedSessionJson resolve superseded details to live ones
    const objRes = parseRecordedSessionObject(okSession);
    expect(objRes.ok).toBe(true);
    if (objRes.ok) {
      expect(objRes.value.details).toEqual(expectedLive);
    }
    const jsonRes = parseRecordedSessionJson(JSON.stringify(okSession));
    expect(jsonRes.ok).toBe(true);
    if (jsonRes.ok) {
      expect(jsonRes.value.details).toEqual(expectedLive);
    }

    // Raw append-only JSONL containing all 5 appended detail lines parses to the 3 live details,
    // and serializeRecordedSessionJsonl exports only the 3 live details (omitting superseded ones).
    const rawAppendOnlyJsonl =
      [
        JSON.stringify(okSession.header),
        ...visits.map((v) => JSON.stringify(v)),
        ...appendedDetails.map((d) => JSON.stringify(d)),
      ].join('\n') + '\n';
    const reparsed = parseRecordedSessionJsonl(rawAppendOnlyJsonl);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.value.details).toEqual(expectedLive);

    const exportedFromParsed = serializeRecordedSessionJsonl(reparsed.value);
    const exportedFromUnresolved = serializeRecordedSessionJsonl(okSession);
    expect(exportedFromUnresolved).toBe(exportedFromParsed);
    const exportedLines = exportedFromParsed
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; visitId?: number; slot?: string });
    const exportedDetails = exportedLines.filter((l) => l.type === 'detail');
    expect(exportedDetails).toHaveLength(3);
    expect(exportedDetails.some((d) => d.visitId === 2 && d.slot === 'median')).toBe(false);

    // Superseded detail records are still validated before resolution (e.g. unmasked SQL or invalid visitId)
    const invalidSuperseded = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      visits: [makeVisit(1, screenKey), makeVisit(3, screenKey)],
      details: [
        makeDetail(1, 'slowest', screenKey, { labels: ['SELECT * FROM users'] }),
        makeDetail(3, 'slowest', screenKey, { labels: ['GET api.example.com/v1/items/{id}'] }),
      ],
    });
    expect(parseRecordedSessionObject(invalidSuperseded).ok).toBe(false);

    // Invalid slot still rejected
    const invalidSlot = makeMinimalSession({
      visits: [makeVisit(1, screenKey), makeVisit(2, screenKey), makeVisit(3, screenKey)],
      details: [
        makeDetail(1, 'slowest', screenKey),
        makeDetail(2, 'median', screenKey),
        { ...makeDetail(3, 'median', screenKey), slot: 'extra' as 'median' },
      ],
    });
    expect(parseRecordedSessionObject(invalidSlot).ok).toBe(false);
  });

  it('enforces MAX_SESSION_SCREENS (100 pass / 101 fail)', () => {
    const longHeader = makeHeader({ endedAt: 1_765_620_000_000 + 12_000_000 });
    const visits = Array.from({ length: MAX_SESSION_SCREENS }, (_, i) =>
      makeVisit(i + 1, `activity:com.example.shop.Screen${i}:Screen${i}`),
    );
    expect(parseRecordedSessionObject(makeMinimalSession({ header: longHeader, visits })).ok).toBe(true);

    const overScreens = makeMinimalSession({
      header: longHeader,
      visits: [...visits, makeVisit(MAX_SESSION_SCREENS + 1, 'activity:com.example.shop.Extra:Extra')],
    });
    const res = parseRecordedSessionObject(overScreens);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(String(MAX_SESSION_SCREENS));
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(overScreens)).ok).toBe(false);
  });

  it('enforces MAX_SESSION_BYTES (8 MiB) before JSON parsing including multibyte UTF-8', () => {
    const overAscii = 'x'.repeat(MAX_SESSION_BYTES + 1);
    const jsonlRes = parseRecordedSessionJsonl(overAscii);
    expect(jsonlRes.ok).toBe(false);
    if (!jsonlRes.ok) expect(jsonlRes.error).toContain(String(MAX_SESSION_BYTES));

    const jsonRes = parseRecordedSessionJson(overAscii);
    expect(jsonRes.ok).toBe(false);
    if (!jsonRes.ok) expect(jsonRes.error).toContain(String(MAX_SESSION_BYTES));

    // String length < 8 MiB in UTF-16 code units, but > 8 MiB in UTF-8 bytes (3 bytes per char).
    const multiByte = '€'.repeat(Math.ceil((MAX_SESSION_BYTES + 3) / 3));
    expect(multiByte.length).toBeLessThan(MAX_SESSION_BYTES);
    expect(parseRecordedSessionJsonl(multiByte).ok).toBe(false);
    expect(parseRecordedSessionJson(multiByte).ok).toBe(false);
  });

  it('enforces secondary collection and per-record bounds', () => {
    const longHeader = makeHeader({ endedAt: 1_765_620_000_000 + 12_000_000 });
    const startups = Array.from({ length: MAX_SESSION_STARTUPS }, (_, i) => makeStartup(i * 1_000));
    expect(parseRecordedSessionObject(makeMinimalSession({ header: longHeader, startups })).ok).toBe(true);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({ header: longHeader, startups: [...startups, makeStartup(99_000)] }),
      ).ok,
    ).toBe(false);

    const crashes = Array.from({ length: MAX_SESSION_CRASHES }, (_, i) => makeCrash(i * 100));
    expect(parseRecordedSessionObject(makeMinimalSession({ header: longHeader, crashes })).ok).toBe(true);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({ header: longHeader, crashes: [...crashes, makeCrash(99_000)] }),
      ).ok,
    ).toBe(false);

    const anrs = Array.from({ length: MAX_SESSION_ANRS }, (_, i) => makeAnr(i * 100));
    expect(parseRecordedSessionObject(makeMinimalSession({ header: longHeader, anrs })).ok).toBe(true);
    expect(
      parseRecordedSessionObject(makeMinimalSession({ header: longHeader, anrs: [...anrs, makeAnr(99_000)] }))
        .ok,
    ).toBe(false);

    // 33+ per-visit truncation markers pass up to MAX_SESSION_TRUNCATION_MARKERS and aggregate cleanly
    const fortyPerVisitMarkers: RecordedTruncationRecord[] = Array.from({ length: 40 }, (_, i) =>
      createTruncationMarker('max_detail_spans', (i + 1) * 1_000, {
        dropped: 2,
        screenKey: 'activity:com.example.shop.CatalogActivity:Catalog',
        visitId: i + 1,
      }),
    );
    const sessionWithManyMarkers = makeMinimalSession({
      header: longHeader,
      truncations: fortyPerVisitMarkers,
    });
    expect(parseRecordedSessionObject(sessionWithManyMarkers).ok).toBe(true);
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(sessionWithManyMarkers)).ok).toBe(true);
    expect(aggregateTruncationMarkers(fortyPerVisitMarkers)).toEqual([
      {
        reason: 'max_detail_spans',
        limitKind: 'count',
        limit: MAX_DETAIL_SPANS_PER_VISIT,
        count: 40,
        firstAtMs: 1_000,
        totalDropped: 80,
      },
    ]);

    const truncations: RecordedTruncationRecord[] = Array.from(
      { length: MAX_SESSION_TRUNCATION_MARKERS },
      (_, i) => createTruncationMarker('max_visits', i * 100),
    );
    expect(parseRecordedSessionObject(makeMinimalSession({ header: longHeader, truncations })).ok).toBe(true);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: longHeader,
          truncations: [...truncations, createTruncationMarker('max_buckets', 99_000)],
        }),
      ).ok,
    ).toBe(false);

    const maxSpans = Array.from({ length: MAX_DETAIL_SPANS_PER_VISIT }, (_, i) => ({
      id: i + 1,
      parent: null,
      kind: 'method' as const,
      nameIdx: 0,
      libIdx: 0,
      thread: 'main' as const,
      startOffsetMs: i,
      durationMs: 1,
      selfMs: 1,
      attribution: 'causal' as const,
      confidence: 'measured' as const,
    }));
    const atSpanCap = makeDetail(1, 'slowest', undefined, { spans: maxSpans });
    expect(parseRecordedSessionRecordObject(atSpanCap).ok).toBe(true);
    const overSpanCap = makeDetail(1, 'slowest', undefined, {
      spans: [...maxSpans, { ...maxSpans[0]!, id: MAX_DETAIL_SPANS_PER_VISIT + 1 }],
    });
    expect(parseRecordedSessionRecordObject(overSpanCap).ok).toBe(false);

    const maxMethodRows = Array.from({ length: MAX_DETAIL_METHOD_STATS_ROWS }, (_, i) => ({
      libIdx: 0,
      methodIdx: 0,
      count: i + 1,
      totalMs: i + 2,
      maxMs: 2,
    }));
    const atMethodCap = makeDetail(1, 'slowest', undefined, {
      methodStats: { truncated: false, rows: maxMethodRows },
    });
    expect(parseRecordedSessionRecordObject(atMethodCap).ok).toBe(true);
    const overMethodCap = makeDetail(1, 'slowest', undefined, {
      methodStats: { truncated: false, rows: [...maxMethodRows, maxMethodRows[0]!] },
    });
    expect(parseRecordedSessionRecordObject(overMethodCap).ok).toBe(false);

    // Maximal detail record (1,500 spans, 512 × 256-char labels, 128 × 256-char libraries, 200 methodStats rows)
    // stays strictly under the 1 MiB line budget even with worst-case 3-byte UTF-8 characters.
    const maximalDetail = makeDetail(1, 'slowest', 'activity:com.example.shop.CatalogActivity:Catalog', {
      labels: Array.from(
        { length: MAX_DETAIL_LABELS },
        (_, i) => `${String(i).padStart(3, '0')}${'€'.repeat(MAX_SESSION_LABEL_CHARS - 3)}`,
      ),
      libraries: Array.from(
        { length: MAX_DETAIL_LIBRARIES },
        (_, i) => `${String(i).padStart(3, '0')}${'€'.repeat(MAX_SESSION_LABEL_CHARS - 3)}`,
      ),
      spans: maxSpans.map((span, i) => ({
        ...span,
        nameIdx: i % MAX_DETAIL_LABELS,
        libIdx: i % MAX_DETAIL_LIBRARIES,
        carriedOver: true as const,
        async: true as const,
      })),
      spansTruncated: true,
      methodStats: {
        truncated: true,
        calls: 999_999,
        probeNsPerCall: 250,
        untracked: 42,
        rows: maxMethodRows.map((row, i) => ({
          ...row,
          libIdx: i % MAX_DETAIL_LIBRARIES,
          methodIdx: i % MAX_DETAIL_LABELS,
        })),
      },
    });
    expect(measureRecordedRecordBytes(maximalDetail)).toBeLessThanOrEqual(MAX_DETAIL_RECORD_BYTES);
    expect(detailRecordFitsBudget(maximalDetail)).toBe(true);
    expect(
      detailRecordFitsBudget(
        makeDetail(1, 'slowest', undefined, {
          labels: ['a'.repeat(MAX_DETAIL_RECORD_BYTES + 1)],
        }),
      ),
    ).toBe(false);
    expect(parseRecordedSessionLine(JSON.stringify(maximalDetail), 2).ok).toBe(true);

    // Labels/libraries caps enforced
    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          labels: Array.from({ length: MAX_DETAIL_LABELS + 1 }, () => 'x'),
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          libraries: Array.from({ length: MAX_DETAIL_LIBRARIES + 1 }, () => 'app'),
        }),
      ).ok,
    ).toBe(false);

    const overLineBytes = 'a'.repeat(MAX_SESSION_JSONL_LINE_BYTES + 1);
    const lineRes = parseRecordedSessionLine(overLineBytes, 2);
    expect(lineRes.ok).toBe(false);
    if (!lineRes.ok) expect(lineRes.error).toContain(String(MAX_SESSION_JSONL_LINE_BYTES));
  });
});

describe('privacy redaction helpers', () => {
  it('redacts URLs to host + templated path before truncation', () => {
    expect(
      redactUrlToTemplate(
        'https://alice:hunter2@api.example.com:443/v1/users/987654/orders/550e8400-e29b-41d4-a716-446655440000/receipt?token=secret_value&next=/home#section/1',
      ),
    ).toBe(`api.example.com/v1/users/${URL_TEMPLATE_PLACEHOLDER}/orders/${URL_TEMPLATE_PLACEHOLDER}/receipt`);

    // Query slash before path or bare origin must not leak query or userinfo
    expect(redactUrlToTemplate('https://user:pw@api.example.com?redirect=https://evil.test/steal')).toBe(
      'api.example.com/',
    );

    // Redaction MUST happen BEFORE truncation: a short maxChars cut must never leak userinfo/query/id
    const sensitiveLongUrl = `https://admin:supersecret@api.example.com/v1/${'route/'.repeat(6)}users/123456789?access_token=topsecret`;
    const truncated = redactUrlToTemplate(sensitiveLongUrl, 40);
    expect(truncated.length).toBeLessThanOrEqual(40);
    expect(truncated).not.toContain('admin');
    expect(truncated).not.toContain('supersecret');
    expect(truncated).not.toContain('topsecret');
    expect(truncated).not.toContain('123456789');
    expect(truncated.startsWith('api.example.com/v1/')).toBe(true);

    // Templates hex IDs, JWTs, emails (raw and percent-encoded), and opaque tokens, while keeping normal routes
    expect(redactUrlToTemplate('https://api.example.com/v1/docs/507f1f77bcf86cd799439011')).toBe(
      'api.example.com/v1/docs/{id}',
    );
    expect(
      redactUrlToTemplate(
        'https://api.example.com/v1/sessions/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_part_here',
      ),
    ).toBe('api.example.com/v1/sessions/{id}');
    expect(redactUrlToTemplate('https://api.example.com/v1/accounts/alice%40example.com/profile')).toBe(
      'api.example.com/v1/accounts/{id}/profile',
    );
    expect(redactUrlToTemplate('https://api.example.com/v1/tokens/tok_9a8b7c6d5e4f3g2h1i0j/verify')).toBe(
      'api.example.com/v1/tokens/{id}/verify',
    );
    expect(redactUrlToTemplate('https://api.example.com/v1/how-to-build-an-android-app-2026/items')).toBe(
      'api.example.com/v1/how-to-build-an-android-app-2026/items',
    );

    // Keeps non-default ports and IPv6 brackets, strips default :80/:443
    expect(redactUrlToTemplate('http://[::1]:8080/api/items/42')).toBe('[::1]:8080/api/items/{id}');
    expect(redactUrlToTemplate('http://api.example.com:80/v1/health')).toBe('api.example.com/v1/health');

    // Relative paths & malformed percent encoding do not throw
    expect(redactUrlToTemplate('/v1/orders/42/%E0%A4%A?secret=1')).toBe('/v1/orders/{id}/%E0%A4%A');

    // Userinfo containing '?' or '#' must not leak before host extraction
    expect(redactUrlToTemplate('https://user:pa?ss@host.com/x')).toBe('host.com/x');
    expect(redactUrlToTemplate('https://user:pa#ss@host.com/x?token=1')).toBe('host.com/x');
    expect(redactUrlToTemplate('https://user:p@ss?w@host.com/x')).toBe('host.com/x');
    expect(redactUrlToTemplate('https://host.com?email=a@b.com')).toBe('host.com/');
  });

  it('redacts API span names before truncation', () => {
    expect(redactApiSpanName('GET https://user:pw@api.example.com/v1/users/42?token=secret')).toBe(
      'GET api.example.com/v1/users/{id}',
    );
    expect(redactApiSpanName('POST /v1/orders/550e8400-e29b-41d4-a716-446655440000?key=1')).toBe(
      'POST /v1/orders/{id}',
    );
    // Relative / hostless API targets still redact query strings and path IDs before truncation
    expect(redactApiSpanName('GET users/123456/orders?email=a@b.com')).toBe('GET users/{id}/orders');
    const shortRelative = redactApiSpanName('GET users/123456/orders?email=a@b.com', 18);
    expect(shortRelative.length).toBeLessThanOrEqual(18);
    expect(shortRelative).not.toContain('123456');
    expect(shortRelative).not.toContain('a@b.com');
    expect(redactApiSpanName('GET content://com.example.provider/users/987654/profile?auth=secret')).toBe(
      'GET com.example.provider/users/{id}/profile',
    );
    const short = redactApiSpanName(
      'GET https://user:pw@api.example.com/v1/users/9988776655/details?auth=leak',
      35,
    );
    expect(short.length).toBeLessThanOrEqual(35);
    expect(short).not.toContain('pw');
    expect(short).not.toContain('leak');
    expect(short).not.toContain('9988776655');
    expect(redactApiSpanName('GET custom-rpc-call token=abc123')).toBe(
      'GET custom-rpc-call token=‹redacted›',
    );
  });

  it('masks DB labels when Storage read is off and templates URL-like tokens across all spans', () => {
    expect(redactDbLabel('SELECT * FROM orders', false)).toEqual({
      label: DB_LABEL_HIDDEN,
      hidden: true,
    });
    expect(redactSpanName('db', 'CatalogDao.loadItems', { storageReadAllowed: false })).toEqual({
      name: DB_LABEL_HIDDEN,
      labelHidden: true,
    });

    expect(redactSpanName('db', 'CatalogDao.loadItems', { storageReadAllowed: true })).toEqual({
      name: 'CatalogDao.loadItems',
    });
    // Storage read only decides SQL masking: a URL in an allowed database label is still replaced, whole.
    expect(
      redactDbLabel("SELECT * FROM items WHERE link = 'https://example.test/users/424242?name=q#frag'", true),
    ).toEqual({ label: "SELECT * FROM items WHERE link = '{url}", hidden: false });

    // SQL without `://` is never changed: placeholders, assignments and division stay as written.
    for (const sql of [
      'SELECT * FROM items WHERE id=?1',
      'UPDATE t SET a=?,b=? WHERE id=?',
      'SELECT price/100 FROM items',
      'SELECT * FROM items WHERE name=:name AND total=a/b',
    ]) {
      expect(redactDbLabel(sql, true)).toEqual({ label: sql, hidden: false });
    }
    expect(
      redactDbLabel("SELECT * FROM items WHERE link='https://user:pw@example.com/a/123?x=1#f'", true),
    ).toEqual({ label: "SELECT * FROM items WHERE link='{url}", hidden: false });
    // Credential masking still applies to the rest of the SQL.
    expect(redactDbLabel('SELECT * FROM t WHERE api_key=abc123', true).label).toBe(
      'SELECT * FROM t WHERE api_key=‹redacted›',
    );

    expect(
      redactSpanName('image', 'load https://cdn.example.com/u/123456/avatar.jpg?sig=secret', {
        storageReadAllowed: false,
      }),
    ).toEqual({
      name: 'load cdn.example.com/u/{id}/avatar.jpg',
    });

    // Non-http schemes, scheme-less, and relative URL-like tokens in other spans
    expect(
      redactSpanName(
        'image',
        'load content://com.example.provider/users/12345/photo?sig=secret&email=a@b.com',
        { storageReadAllowed: true },
      ),
    ).toEqual({
      name: 'load com.example.provider/users/{id}/photo',
    });
    expect(
      redactSpanName('image', 'load //cdn.example.com/u/12345/img.jpg?sig=secret&email=a@b.com', {
        storageReadAllowed: true,
      }),
    ).toEqual({
      name: 'load cdn.example.com/u/{id}/img.jpg',
    });
    expect(
      redactSpanName('custom', 'fetch cdn.example.com/u/12345/img?sig=secret&email=a@b.com', {
        storageReadAllowed: true,
      }),
    ).toEqual({
      name: 'fetch cdn.example.com/u/{id}/img',
    });
    expect(
      redactSpanName('custom', 'open users/123456/profile?sig=abc&email=a@b.com', {
        storageReadAllowed: true,
      }),
    ).toEqual({
      name: 'open users/{id}/profile',
    });

    // Normal code symbols and fractions stay intact
    expect(redactSpanName('method', 'HomeActivity.onCreate', { storageReadAllowed: true }).name).toBe(
      'HomeActivity.onCreate',
    );
    expect(redactSpanName('method', 'Choreographer#doFrame', { storageReadAllowed: true }).name).toBe(
      'Choreographer#doFrame',
    );
    expect(redactSpanName('method', 'onClick(View?)', { storageReadAllowed: true }).name).toBe(
      'onClick(View?)',
    );
    expect(redactSpanName('custom', 'loaded 3/10 items', { storageReadAllowed: true }).name).toBe(
      'loaded 3/10 items',
    );
  });

  it.each(DB_LABEL_URL_CASES)(
    'replaces URLs in database labels whole with {url}: $sql',
    ({ sql, stored }) => {
      expect(redactDbLabel(sql, true)).toEqual({ label: stored, hidden: false });
      if (sql.includes('://')) {
        // No userinfo, host, path id, query value or fragment survives, whatever quoting or comments surround it.
        expect(stored).toContain(DB_LABEL_URL_PLACEHOLDER);
        expect(stored).not.toContain('://');
        expect(stored).not.toMatch(DB_LABEL_URL_LEAKS);
      } else {
        expect(stored).not.toContain(DB_LABEL_URL_PLACEHOLDER);
      }
    },
  );

  it('keeps the text before a URL and splits URLs only at real whitespace', () => {
    expect(replaceDbLabelUrls("SELECT [foo'bar],'https://a.test/1 x")).toBe("SELECT [foo'bar],'{url} x");
    // The URL starts at the first letter of the scheme run; a run without a letter leaves only `://` as the start.
    expect(replaceDbLabelUrls('x 1a2b+c://h/1 y')).toBe('x 1{url} y');
    expect(replaceDbLabelUrls('x 12-.://h/1 y')).toBe('x 12-.{url} y');
    expect(replaceDbLabelUrls('x ://h/1 y')).toBe('x {url} y');
    // Only ASCII whitespace ends a URL. A raw ASCII space (never valid inside a URL) ends it even mid-URL, so the text
    // after it is kept; a non-ASCII space does not end it, so its suffix is replaced too.
    expect(replaceDbLabelUrls("x 'https://demo:PA SS@h/1' y")).toBe("x '{url} SS@h/1' y");
    expect(replaceDbLabelUrls("x 'https://demo:PA\u3000SS@h/1' y")).toBe("x '{url} y");
    // A line break or tab ends a URL; zero-width and other format characters do not.
    expect(replaceDbLabelUrls('a https://h/1\nb https://h/2\tc')).toBe('a {url}\nb {url}\tc');
    for (const invisible of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff']) {
      expect(replaceDbLabelUrls(`a https://u:p${invisible}w@h/1?q=V z`)).toBe('a {url} z');
    }
    expect(replaceDbLabelUrls('SELECT 1')).toBe('SELECT 1');
  });

  it.each([
    ['one long word', 'a'.repeat(64 * 1024)],
    ['a long scheme run before every marker', ('a'.repeat(61) + '://').repeat(1024)],
    ['scheme characters without letters', ('-'.repeat(1021) + '://').repeat(64)],
    ['markers only', '://'.repeat(21_845)],
    ['short URLs between spaces', 'a://b '.repeat(13_107)],
    ['spaces only', ' '.repeat(64 * 1024)],
    ['non-ASCII spaces after one marker', `a://${'\u3000'.repeat(64 * 1024 - 4)}`],
    ['letter-less scheme runs before every marker', ('1'.repeat(61) + '://').repeat(1024)],
  ])('replaces URLs in a 64 KiB label in linear steps (%s)', (_name, text) => {
    const stats = { steps: 0 };
    const out = replaceDbLabelUrls(text, stats);
    expect(stats.steps).toBeLessThanOrEqual(3 * text.length);
    expect(out.length).toBeLessThanOrEqual(2 * text.length);
    expect(out).not.toContain('://');
  });

  it('masks SQL-like non-db span names when storageReadAllowed is false so every redacted label passes validator', () => {
    const sqlLikeNonDbNames = [
      { kind: 'custom' as const, raw: 'Delete from cart' },
      { kind: 'method' as const, raw: 'Update profile set' },
      { kind: 'task' as const, raw: 'Select items from list' },
      { kind: 'api' as const, raw: 'DELETE from/12345?email=a@b.com' },
      { kind: 'custom' as const, raw: 'SELECT * FROM users' },
    ];

    for (const sample of sqlLikeNonDbNames) {
      expect(redactSpanName(sample.kind, sample.raw, { storageReadAllowed: false })).toEqual({
        name: DB_LABEL_HIDDEN,
      });
    }

    // Benign UI/task wording remains visible when storageReadAllowed is true
    expect(redactSpanName('custom', 'Delete from cart', { storageReadAllowed: true })).toEqual({
      name: 'Delete from cart',
    });
    expect(redactSpanName('method', 'Update profile set', { storageReadAllowed: true })).toEqual({
      name: 'Update profile set',
    });
    expect(redactSpanName('task', 'Select items from list', { storageReadAllowed: true })).toEqual({
      name: 'Select items from list',
    });

    // Full round-trip: every label produced by shipped redaction across db and non-db kinds passes validator
    const samples = [
      { kind: 'db' as const, raw: 'CatalogDao.loadItems' },
      { kind: 'db' as const, raw: 'SELECT * FROM users WHERE id = 42' },
      { kind: 'api' as const, raw: 'GET https://user:pa?ss@api.example.com/v1/users/42?token=secret' },
      { kind: 'api' as const, raw: 'DELETE from/12345?email=a@b.com' },
      { kind: 'image' as const, raw: 'load content://com.example.provider/users/99/img?sig=s' },
      { kind: 'inflate' as const, raw: 'fragment_catalog_list' },
      { kind: 'lifecycle' as const, raw: 'CatalogActivity.onStart' },
      { kind: 'message' as const, raw: 'Handler.dispatchMessage' },
      { kind: 'task' as const, raw: 'Select items from list' },
      { kind: 'compose' as const, raw: 'CatalogScreen' },
      { kind: 'method' as const, raw: 'Update profile set' },
      { kind: 'custom' as const, raw: 'Delete from cart' },
      { kind: 'custom' as const, raw: 'INSERT INTO audit VALUES (1)' },
    ];

    const labels: string[] = [];
    const spans = samples.map((sample, idx) => {
      const redacted = redactSpanName(sample.kind, sample.raw, { storageReadAllowed: false });
      let nameIdx = labels.indexOf(redacted.name);
      if (nameIdx === -1) {
        nameIdx = labels.length;
        labels.push(redacted.name);
      }
      return {
        id: idx + 1,
        parent: null,
        kind: sample.kind,
        nameIdx,
        ...(redacted.labelHidden ? { labelHidden: true as const } : {}),
        libIdx: 0,
        thread: 'main' as const,
        startOffsetMs: idx * 5,
        durationMs: 5,
        selfMs: 5,
        attribution: 'causal' as const,
        confidence: 'measured' as const,
      };
    });

    const roundTripSession = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      details: [
        makeDetail(1, 'slowest', undefined, {
          labels,
          libraries: ['app'],
          spans,
        }),
      ],
    });

    expect(parseRecordedSessionObject(roundTripSession).ok).toBe(true);
    expect(parseRecordedSessionJsonl(serializeRecordedSessionJsonl(roundTripSession)).ok).toBe(true);
  });

  it('truncates surrogate pairs safely and sanitizes single-line text', () => {
    const emojiText = 'ab😀cd'; // index 2..3 is surrogate pair for 😀
    const cut = safeTruncate(emojiText, 4);
    expect(cut).toBe('ab…');
    expect(sanitizeSingleLine('  hello\n\t\u0007world  ', 20)).toBe('hello world');
  });
});

describe('validator rejection of malformed lines and privacy violations', () => {
  it('rejects malformed, empty, out-of-order, and duplicate-header JSONL inputs', () => {
    expect(parseRecordedSessionJsonl('').ok).toBe(false);
    expect(parseRecordedSessionJsonl('not-json').ok).toBe(false);

    // Line 1 must be a header
    expect(parseRecordedSessionJsonl(`${JSON.stringify(makeVisit(1))}\n`).ok).toBe(false);

    // Trailing double newline (empty line) rejected strictly
    const valid = serializeRecordedSessionJsonl(makeMinimalSession());
    expect(parseRecordedSessionJsonl(`${valid}\n`).ok).toBe(false);

    // Blank middle line rejected
    const headerStr = JSON.stringify(makeHeader());
    const visitStr = JSON.stringify(makeVisit(1));
    expect(parseRecordedSessionJsonl(`${headerStr}\n\n${visitStr}\n`).ok).toBe(false);

    // Duplicate header on line 2 rejected (even with allowTruncatedLastLine)
    expect(parseRecordedSessionJsonl(`${headerStr}\n${headerStr}\n`).ok).toBe(false);
    expect(parseRecordedSessionJsonl(`${headerStr}\n${headerStr}`, { allowTruncatedLastLine: true }).ok).toBe(
      false,
    );

    // Genuinely torn last line (no trailing newline and fails JSON.parse) dropped ONLY with allowTruncatedLastLine: true
    const truncatedAtEnd = `${headerStr}\n${visitStr}\n{"type":"bucket","atMs":100`;
    expect(parseRecordedSessionJsonl(truncatedAtEnd).ok).toBe(false);
    const recovered = parseRecordedSessionJsonl(truncatedAtEnd, { allowTruncatedLastLine: true });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.droppedTrailingLine).toBe(true);
      expect(recovered.value.visits).toHaveLength(1);
    }

    // Invalid JSON last line WITH trailing newline is NOT torn and must be rejected
    expect(parseRecordedSessionJsonl(`${truncatedAtEnd}\n`, { allowTruncatedLastLine: true }).ok).toBe(false);

    // Complete JSON but schema-invalid last line must be rejected even without trailing newline
    const schemaInvalidLast = `${headerStr}\n${visitStr}\n{"type":"bucket","atMs":-1}`;
    expect(parseRecordedSessionJsonl(schemaInvalidLast, { allowTruncatedLastLine: true }).ok).toBe(false);
    expect(parseRecordedSessionJsonl(`${schemaInvalidLast}\n`, { allowTruncatedLastLine: true }).ok).toBe(
      false,
    );

    // Genuinely torn final line OVER 1 MiB (no trailing newline, unparseable) is dropped cleanly
    // during crash recovery, whereas a trailing newline or valid >1 MiB JSON line is still rejected.
    const oversizedTornLast = `${headerStr}\n${visitStr}\n{"type":"detail","labels":["${'a'.repeat(MAX_SESSION_JSONL_LINE_BYTES + 100)}`;
    expect(parseRecordedSessionJsonl(oversizedTornLast).ok).toBe(false);
    const recoveredOversizedTorn = parseRecordedSessionJsonl(oversizedTornLast, {
      allowTruncatedLastLine: true,
    });
    expect(recoveredOversizedTorn.ok).toBe(true);
    if (recoveredOversizedTorn.ok) {
      expect(recoveredOversizedTorn.droppedTrailingLine).toBe(true);
      expect(recoveredOversizedTorn.value.visits).toHaveLength(1);
    }
    expect(parseRecordedSessionJsonl(`${oversizedTornLast}\n`, { allowTruncatedLastLine: true }).ok).toBe(
      false,
    );
    const oversizedValidJsonLast = `${headerStr}\n${visitStr}\n${JSON.stringify({ type: 'bucket', pad: 'a'.repeat(MAX_SESSION_JSONL_LINE_BYTES + 100) })}`;
    const oversizedJsonRes = parseRecordedSessionJsonl(oversizedValidJsonLast, {
      allowTruncatedLastLine: true,
    });
    expect(oversizedJsonRes.ok).toBe(false);
    if (!oversizedJsonRes.ok) {
      expect(oversizedJsonRes.error).toContain(String(MAX_SESSION_JSONL_LINE_BYTES));
    }

    // Corrupt middle line STILL fails even with allowTruncatedLastLine: true
    const corruptMiddle = `${headerStr}\n{"type":"visit","bad":true}\n${visitStr}`;
    expect(parseRecordedSessionJsonl(corruptMiddle, { allowTruncatedLastLine: true }).ok).toBe(false);

    // Corrupt line 1 STILL fails even with allowTruncatedLastLine: true
    expect(parseRecordedSessionJsonl('{"type":"header"', { allowTruncatedLastLine: true }).ok).toBe(false);
  });

  it('rejects privacy violations (logcat/HTTP headers/bodies/crash stack text and unmasked DB spans)', () => {
    const header = makeHeader();

    // Crash / ANR must NEVER accept stack, message, or exception fields
    const crashWithStack = { ...makeCrash(100), stack: ['at com.example.Foo.bar(Foo.kt:1)'] };
    expect(parseRecordedSessionRecordObject(crashWithStack).ok).toBe(false);
    const anrWithMessage = { ...makeAnr(200), message: 'Input dispatching timed out' };
    expect(parseRecordedSessionRecordObject(anrWithMessage).ok).toBe(false);

    // Unexpected logcat / HTTP headers / HTTP body fields rejected on records and sessions
    expect(parseRecordedSessionRecordObject({ ...makeVisit(1), logs: ['secret'] }).ok).toBe(false);
    expect(
      parseRecordedSessionObject({ ...makeMinimalSession(), logcat: ['V/Tag: secret'] } as unknown).ok,
    ).toBe(false);
    expect(parseRecordedSessionRecordObject({ ...makeDetail(1, 'slowest'), headers: [] }).ok).toBe(false);

    // Unmasked DB span when header.privacy.storageRead is false
    const maskedSession = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      details: [
        makeDetail(1, 'slowest', undefined, {
          labels: [DB_LABEL_HIDDEN],
          libraries: ['androidx.room:room-runtime'],
          spans: [
            {
              id: 10,
              parent: null,
              kind: 'db',
              nameIdx: 0,
              labelHidden: true,
              libIdx: 0,
              thread: 12,
              startOffsetMs: 5,
              durationMs: 25,
              selfMs: 25,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ],
    });
    expect(parseRecordedSessionObject(maskedSession).ok).toBe(true);

    // Missing labelHidden: true when storageRead is false
    const missingHiddenFlag = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      details: [
        makeDetail(1, 'slowest', undefined, {
          labels: [DB_LABEL_HIDDEN],
          libraries: ['androidx.room:room-runtime'],
          spans: [
            {
              id: 10,
              parent: null,
              kind: 'db',
              nameIdx: 0,
              libIdx: 0,
              thread: 12,
              startOffsetMs: 5,
              durationMs: 25,
              selfMs: 25,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ],
    });
    expect(parseRecordedSessionObject(missingHiddenFlag).ok).toBe(false);

    // Unmasked label text when storageRead is false
    const leakedDbLabel = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      details: [
        makeDetail(1, 'slowest', undefined, {
          labels: ['SELECT * FROM users'],
          libraries: ['androidx.room:room-runtime'],
          spans: [
            {
              id: 10,
              parent: null,
              kind: 'db',
              nameIdx: 0,
              labelHidden: true,
              libIdx: 0,
              thread: 12,
              startOffsetMs: 5,
              durationMs: 25,
              selfMs: 25,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ],
    });
    expect(parseRecordedSessionObject(leakedDbLabel).ok).toBe(false);

    // When storageRead is false, raw SQL in ANY detail label (orphan or non-DB span) is rejected
    expect(looksLikeRawSql('SELECT * FROM users')).toBe(true);
    expect(looksLikeRawSql('CatalogDao.selectFromCache')).toBe(false);
    expect(looksLikeRawSql('GET api.example.com/v1/select/from')).toBe(false);

    const orphanSql = makeMinimalSession({
      header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
      details: [
        makeDetail(1, 'slowest', undefined, {
          labels: ['GET api.example.com/v1/items/{id}', 'SELECT * FROM users'],
          libraries: ['com.squareup.okhttp3:okhttp'],
        }),
      ],
    });
    const orphanRes = parseRecordedSessionObject(orphanSql);
    expect(orphanRes.ok).toBe(false);
    if (!orphanRes.ok) expect(orphanRes.error).toContain('labels.1');

    for (const sqlText of [
      'UPDATE accounts SET balance = 0',
      'INSERT INTO tokens VALUES (1)',
      'DELETE FROM sessions',
      "PRAGMA key = 'secret'",
    ]) {
      const nonDbSql = makeMinimalSession({
        header: makeHeader({ privacy: { storageRead: false, networkBodies: false } }),
        details: [
          makeDetail(1, 'slowest', undefined, {
            labels: [sqlText],
            libraries: ['app'],
            spans: [
              {
                id: 10,
                parent: null,
                kind: 'method',
                nameIdx: 0,
                libIdx: 0,
                thread: 'main',
                startOffsetMs: 1,
                durationMs: 5,
                selfMs: 5,
                attribution: 'causal',
                confidence: 'measured',
              },
            ],
          }),
        ],
      });
      expect(parseRecordedSessionObject(nonDbSql).ok).toBe(false);
    }

    expect(parseRecordedSessionHeader(header).ok).toBe(true);
  });

  it('rejects invalid header, visit, bucket, detail, and prototype-pollution payloads', () => {
    // Session id pattern (path traversal, uppercase, empty)
    expect(RECORDED_SESSION_ID_PATTERN.test('ses_01')).toBe(true);
    expect(isValidRecordedSessionId('ses_01')).toBe(true);
    expect(isValidRecordedSessionId('../escape')).toBe(false);
    expect(isValidRecordedSessionId('SES_UPPER')).toBe(false);
    expect(isValidRecordedSessionId('')).toBe(false);

    expect(parseRecordedSessionHeader(makeHeader({ id: '../evil' })).ok).toBe(false);
    expect(parseRecordedSessionHeader(makeHeader({ schemaVersion: 2 as 1 })).ok).toBe(false);
    expect(parseRecordedSessionHeader(makeHeader({ status: 'complete', endedAt: null })).ok).toBe(false);
    expect(
      parseRecordedSessionHeader(makeHeader({ status: 'recording', endedAt: 1_765_620_045_000 })).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionHeader(makeHeader({ startedAt: 2_000, endedAt: 1_000, status: 'complete' })).ok,
    ).toBe(false);
    expect(parseRecordedSessionHeader(makeHeader({ title: 'bad\nline' })).ok).toBe(false);
    expect(
      parseRecordedSessionHeader(
        makeHeader({
          app: {
            ...makeHeader().app,
            packageName: 'invalid',
          },
        }),
      ).ok,
    ).toBe(false);

    // __proto__ pollution key
    const protoLine = JSON.stringify(makeVisit(1)).slice(0, -1) + ',"__proto__":{"polluted":true}}';
    expect(parseRecordedSessionLine(protoLine, 2).ok).toBe(false);

    // Patch validation
    expect(parseRecordedSessionMetaPatch({}).ok).toBe(false);
    expect(parseRecordedSessionMetaPatch({ title: '   ' }).ok).toBe(false);
    expect(parseRecordedSessionMetaPatch({ title: 'ok', extra: 1 }).ok).toBe(false);

    // Visit invariants
    expect(parseRecordedSessionRecordObject(makeVisit(1, undefined, { ongoing: true, exitMs: 500 })).ok).toBe(
      false,
    );
    expect(
      parseRecordedSessionRecordObject(makeVisit(1, undefined, { ongoing: false, exitMs: null })).ok,
    ).toBe(false);
    expect(parseRecordedSessionRecordObject(makeVisit(1, undefined, { enterMs: 500, exitMs: 200 })).ok).toBe(
      false,
    );
    expect(
      parseRecordedSessionRecordObject(makeVisit(1, undefined, { frames: { total: 5, late: 6, frozen: 0 } }))
        .ok,
    ).toBe(false);
    expect(
      parseRecordedSessionRecordObject(makeVisit(1, undefined, { frames: { total: 5, late: 2, frozen: 3 } }))
        .ok,
    ).toBe(true);
    expect(
      parseRecordedSessionRecordObject(makeVisit(1, undefined, { frames: { total: 5, late: 2, frozen: 6 } }))
        .ok,
    ).toBe(false);
    expect(
      parseRecordedSessionRecordObject(
        makeVisit(1, undefined, {
          breakdown: { unknown_cat: {} } as unknown as RecordedVisitRecord['breakdown'],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionRecordObject(
        makeVisit(1, undefined, {
          breakdown: {
            api: { waitingMs: 10, parallelMs: 0, confidence: 'measured', visitAttribution: 'causal' },
          } as unknown as RecordedVisitRecord['breakdown'],
        }),
      ).ok,
    ).toBe(false);

    // Bucket invariants (mean <= max, NaN/Infinity rejected)
    expect(parseRecordedSessionRecordObject(makeBucket(0, { cpuPercent: { mean: 50, max: 20 } })).ok).toBe(
      false,
    );
    expect(parseRecordedSessionRecordObject(makeBucket(0, { memoryPssKbMax: Number.NaN })).ok).toBe(false);

    // Detail invariants (bounds, index types, labelHidden on non-db, dangling/cyclic parents, duplicate span ids)
    const idxOutOfBounds = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [
          {
            id: 1,
            parent: null,
            kind: 'api',
            nameIdx: 99,
            libIdx: 0,
            thread: 'main',
            startOffsetMs: 0,
            durationMs: 10,
            selfMs: 10,
            attribution: 'causal',
            confidence: 'measured',
          },
        ],
      }),
    );
    expect(idxOutOfBounds.ok).toBe(false);
    if (!idxOutOfBounds.ok) expect(idxOutOfBounds.error).toContain('out of bounds');

    const idxTypeErr = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [
          {
            id: 1,
            parent: null,
            kind: 'api',
            nameIdx: '0' as unknown as number,
            libIdx: 0,
            thread: 'main',
            startOffsetMs: 0,
            durationMs: 10,
            selfMs: 10,
            attribution: 'causal',
            confidence: 'measured',
          },
        ],
      }),
    );
    expect(idxTypeErr.ok).toBe(false);
    if (!idxTypeErr.ok) expect(idxTypeErr.error).toContain('expected safe integer');

    const libIdxTypeErr = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [
          {
            id: 1,
            parent: null,
            kind: 'api',
            nameIdx: 0,
            libIdx: 1.5,
            thread: 'main',
            startOffsetMs: 0,
            durationMs: 10,
            selfMs: 10,
            attribution: 'causal',
            confidence: 'measured',
          },
        ],
      }),
    );
    expect(libIdxTypeErr.ok).toBe(false);
    if (!libIdxTypeErr.ok) expect(libIdxTypeErr.error).toContain('expected safe integer');

    const methodIdxTypeErr = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        methodStats: {
          truncated: false,
          rows: [
            {
              libIdx: 0,
              methodIdx: null as unknown as number,
              count: 1,
              totalMs: 5,
              maxMs: 5,
            },
          ],
        },
      }),
    );
    expect(methodIdxTypeErr.ok).toBe(false);
    if (!methodIdxTypeErr.ok) expect(methodIdxTypeErr.error).toContain('expected safe integer');

    // labelHidden on non-db span rejected
    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          spans: [
            {
              id: 1,
              parent: null,
              kind: 'api',
              nameIdx: 0,
              labelHidden: true,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 0,
              durationMs: 10,
              selfMs: 10,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ).ok,
    ).toBe(false);

    // Valid multi-level parent chain passes; dangling parent & cycles rejected
    const baseSpan = {
      kind: 'method' as const,
      nameIdx: 0,
      libIdx: 0,
      thread: 'main' as const,
      startOffsetMs: 0,
      durationMs: 10,
      selfMs: 2,
      attribution: 'causal' as const,
      confidence: 'measured' as const,
    };
    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          spans: [
            { ...baseSpan, id: 1, parent: null },
            { ...baseSpan, id: 2, parent: 1 },
            { ...baseSpan, id: 3, parent: 2 },
          ],
        }),
      ).ok,
    ).toBe(true);

    const danglingParent = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [{ ...baseSpan, id: 1, parent: 999 }],
      }),
    );
    expect(danglingParent.ok).toBe(false);
    if (!danglingParent.ok) expect(danglingParent.error).toContain('does not exist');

    const twoCycle = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [
          { ...baseSpan, id: 1, parent: 2 },
          { ...baseSpan, id: 2, parent: 1 },
        ],
      }),
    );
    expect(twoCycle.ok).toBe(false);
    if (!twoCycle.ok) expect(twoCycle.error).toContain('cycle');

    const threeCycle = parseRecordedSessionRecordObject(
      makeDetail(1, 'slowest', undefined, {
        spans: [
          { ...baseSpan, id: 1, parent: 3 },
          { ...baseSpan, id: 2, parent: 1 },
          { ...baseSpan, id: 3, parent: 2 },
        ],
      }),
    );
    expect(threeCycle.ok).toBe(false);
    if (!threeCycle.ok) expect(threeCycle.error).toContain('cycle');

    // Complete session rejects record offsets beyond session length; interrupted session allows them
    const complete45s = makeHeader({ startedAt: 1_000_000, endedAt: 1_045_000, status: 'complete' });
    const interrupted = makeHeader({ startedAt: 1_000_000, endedAt: null, status: 'interrupted' });
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          visits: [makeVisit(1, undefined, { enterMs: 50_000, exitMs: 50_500 })],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          visits: [makeVisit(1, undefined, { enterMs: 1_000, exitMs: 46_000 })],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          startups: [makeStartup(46_000)],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          buckets: [makeBucket(46_000)],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          crashes: [makeCrash(46_000)],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          anrs: [makeAnr(46_000)],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: complete45s,
          truncations: [createTruncationMarker('max_visits', 46_000)],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          header: interrupted,
          visits: [makeVisit(1, undefined, { enterMs: 50_000, exitMs: 50_500 })],
        }),
      ).ok,
    ).toBe(true);

    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          spans: [
            {
              id: 1,
              parent: 1,
              kind: 'api',
              nameIdx: 0,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 0,
              durationMs: 10,
              selfMs: 10,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ).ok,
    ).toBe(false);

    expect(
      parseRecordedSessionRecordObject(
        makeDetail(1, 'slowest', undefined, {
          spans: [
            {
              id: 1,
              parent: null,
              kind: 'api',
              nameIdx: 0,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 0,
              durationMs: 10,
              selfMs: 12,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
        }),
      ).ok,
    ).toBe(false);

    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          visits: [makeVisit(1)],
          details: [makeDetail(999, 'slowest')],
        }),
      ).ok,
    ).toBe(false);

    expect(
      parseRecordedSessionObject(
        makeMinimalSession({
          visits: [makeVisit(1, 'activity:com.example.shop.A:A')],
          details: [makeDetail(1, 'slowest', 'activity:com.example.shop.B:B')],
        }),
      ).ok,
    ).toBe(false);
  });

  it('supports optional importedAt marker while keeping non-imported headers on the 12 legacy keys', () => {
    const legacyKeys = [
      'type',
      'id',
      'schemaVersion',
      'startedAt',
      'endedAt',
      'status',
      'title',
      'kept',
      'app',
      'device',
      'network',
      'privacy',
    ];

    const rawFixture = readFileSync(
      new URL('../fixtures/recorded-session-v1.jsonl', import.meta.url),
      'utf8',
    );
    const parsedFixture = parseRecordedSessionJsonl(rawFixture);
    expect(parsedFixture.ok).toBe(true);
    if (!parsedFixture.ok) return;
    expect(Object.hasOwn(parsedFixture.value.header, 'importedAt')).toBe(false);
    expect(Object.keys(parsedFixture.value.header)).toEqual(legacyKeys);

    const importedAt = 1_765_630_000_000;
    const importedHeader = makeHeader({ importedAt });
    expect(parseRecordedSessionHeader(importedHeader)).toEqual({ ok: true, value: importedHeader });
    expect(parseRecordedSessionLine(JSON.stringify(importedHeader), 1)).toEqual({
      ok: true,
      value: importedHeader,
    });

    const importedSession = makeMinimalSession({ header: importedHeader });
    expect(parseRecordedSessionObject(importedSession)).toEqual({ ok: true, value: importedSession });
    expect(parseRecordedSessionJson(JSON.stringify(importedSession))).toEqual({
      ok: true,
      value: importedSession,
    });
    const serialized = serializeRecordedSessionJsonl(importedSession);
    expect(parseRecordedSessionJsonl(serialized)).toEqual({ ok: true, value: importedSession });

    for (const bad of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 9e15, '2026-12-17', true]) {
      const res = parseRecordedSessionHeader({ ...makeHeader(), importedAt: bad });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('importedAt');
    }

    const patchRes = parseRecordedSessionMetaPatch({ importedAt });
    expect(patchRes.ok).toBe(false);
    if (!patchRes.ok) expect(patchRes.error).toContain('importedAt');
  });

  it('validates noStepsReason on detail records and preserves it across slot alias compaction', () => {
    for (const reason of ['app_stopped', 'session_stopped', 'no_steps_recorded'] as const) {
      const detail = makeDetail(2, 'slowest', undefined, {
        labels: [],
        libraries: [],
        spans: [],
        spansTruncated: false,
        methodStats: null,
        ...({ noStepsReason: reason } as Partial<RecordedDetailRecord>),
      });
      const session = makeMinimalSession({
        visits: [makeVisit(1), makeVisit(2)],
        details: [detail],
      });
      const parsed = parseRecordedSessionObject(session);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const serialized = serializeRecordedSessionJsonl(parsed.value);
      const roundtrip = parseRecordedSessionJsonl(serialized);
      expect(roundtrip).toEqual({ ok: true, value: parsed.value });
    }

    for (const bad of ['crashed', '', 123, null]) {
      const badSession = makeMinimalSession({
        details: [
          makeDetail(1, 'slowest', undefined, {
            labels: [],
            libraries: [],
            spans: [],
            spansTruncated: false,
            methodStats: null,
            ...({ noStepsReason: bad } as unknown as Partial<RecordedDetailRecord>),
          }),
        ],
      });
      const res = parseRecordedSessionObject(badSession);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('noStepsReason');
    }

    const stoppedSlowest = makeDetail(1, 'slowest', undefined, {
      labels: [],
      libraries: [],
      spans: [],
      spansTruncated: false,
      methodStats: null,
      ...({ noStepsReason: 'app_stopped' } as Partial<RecordedDetailRecord>),
    });
    expect(isDetailSlotAlias(stoppedSlowest)).toBe(false);
    const compacted = compactLatestDetails([stoppedSlowest, { ...stoppedSlowest, slot: 'median' }]);
    expect(compacted.map((d) => ({ slot: d.slot, alias: isDetailSlotAlias(d) }))).toEqual([
      { slot: 'slowest', alias: false },
      { slot: 'median', alias: true },
    ]);
    const resolved = resolveLatestDetails(compacted);
    expect(resolved).toHaveLength(2);
    expect(
      resolved.map((d) => (d as RecordedDetailRecord & { noStepsReason?: string }).noStepsReason),
    ).toEqual(['app_stopped', 'app_stopped']);
  });
});
