import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  DB_LABEL_HIDDEN,
  parseRecordedSessionHeader,
  parseRecordedSessionJson,
  parseRecordedSessionJsonl,
  parseRecordedSessionObject,
  RECORDED_SESSION_SCHEMA_VERSION,
  serializeRecordedSessionJsonl,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'lionscope-session-store-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PKG = 'com.example.shop';
const SCREEN_KEY = `activity:${PKG}.HomeActivity:Home`;

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_20261214_store01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_620_000_000,
    endedAt: 1_765_620_060_000,
    status: 'complete',
    title: 'Home checkout run',
    kept: false,
    app: {
      packageName: PKG,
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
    network: { type: 'wifi', mocksActive: false },
    privacy: { storageRead: true, networkBodies: false },
    ...overrides,
  };
}

function makeVisit(visitId: number, overrides: Partial<RecordedVisitRecord> = {}): RecordedVisitRecord {
  return {
    type: 'visit',
    visitId,
    screenKey: SCREEN_KEY,
    label: 'Home',
    enterMs: visitId * 1_000,
    exitMs: visitId * 1_000 + 850,
    timeToReadyMs: 620,
    timeToReadyConfidence: 'measured',
    durationMs: 850,
    ongoing: false,
    frames: { total: 48, late: 2, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {
      api: { waitingMs: 420, parallelMs: 0, confidence: 'measured' },
    },
    ...overrides,
  };
}

function makeDetail(
  visitId: number,
  slot: 'slowest' | 'median' = 'slowest',
  overrides: Partial<RecordedDetailRecord> = {},
): RecordedDetailRecord {
  return {
    type: 'detail',
    visitId,
    screenKey: SCREEN_KEY,
    slot,
    labels: ['GET api.example.com/v1/feed/{id}'],
    libraries: ['com.squareup.okhttp3:okhttp'],
    spans: [
      {
        id: 1,
        parent: null,
        kind: 'api',
        nameIdx: 0,
        libIdx: 0,
        thread: 'main',
        startOffsetMs: 12,
        durationMs: 420,
        selfMs: 420,
        attribution: 'causal',
        confidence: 'measured',
      },
    ],
    spansTruncated: false,
    methodStats: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
  return {
    header: makeHeader(),
    visits: [makeVisit(1)],
    startups: [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'cold',
        ttidMs: 520,
        ttfdMs: 910,
        source: 'sdk',
        phases: [{ kind: 'process_init', startMs: 0, durationMs: 110 }],
      },
    ],
    buckets: [
      {
        type: 'bucket',
        atMs: 0,
        frames: { total: 300, late: 2, frozen: 0 },
        cpuPercent: { mean: 18, max: 34 },
        memoryPssKbMax: 145_000,
        stallCount: 0,
        screen: SCREEN_KEY,
      },
    ],
    details: [makeDetail(1, 'slowest')],
    crashes: [],
    anrs: [],
    truncations: [],
    ...overrides,
  };
}

function writeSessionFiles(
  dir: string,
  session: RecordedSessionV1,
  options: { omitMeta?: boolean; metaHeader?: RecordedSessionHeader } = {},
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = session.header.id;
  writeFileSync(path.join(dir, `${id}.jsonl`), serializeRecordedSessionJsonl(session), { mode: 0o600 });
  if (!options.omitMeta) {
    writeFileSync(
      path.join(dir, `${id}.meta.json`),
      `${JSON.stringify(options.metaHeader ?? session.header)}\n`,
      { mode: 0o600 },
    );
  }
}

async function expectErrorCode(promise: Promise<unknown>, code: SessionStoreError['code']): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected SessionStoreError(${code}) but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(SessionStoreError);
    expect((error as SessionStoreError).code).toBe(code);
  }
}

describe('RecordedSessionStore', () => {
  it('lists empty when directory is missing without creating it, and sorts newest-first with active flag', async () => {
    const root = makeTempDir();
    const missingDir = path.join(root, 'not-created-yet');
    let activeId: string | null = null;
    const store = new RecordedSessionStore({
      dir: missingDir,
      activeSessionId: () => activeId,
    });

    expect(await store.list()).toEqual([]);
    expect(await store.listWithSummary()).toMatchObject({ sessions: [], totalBytes: 0 });
    expect(() => statSync(missingDir)).toThrow();

    const older = makeSession({
      header: makeHeader({ id: 'ses_older', startedAt: 1_765_620_001_000, title: 'Older' }),
    });
    const newer = makeSession({
      header: makeHeader({
        id: 'ses_newer',
        startedAt: 1_765_620_005_000,
        endedAt: null,
        status: 'recording',
        title: 'Live run',
      }),
    });
    writeSessionFiles(missingDir, older);
    writeSessionFiles(missingDir, newer);
    // Corrupt sidecar and stray .tmp / non-session files are ignored safely during list.
    writeFileSync(path.join(missingDir, 'ses_older.meta.json'), '{broken', 'utf8');
    writeFileSync(path.join(missingDir, 'leftover.meta.json.deadbeef.tmp'), 'tmp', 'utf8');
    writeFileSync(path.join(missingDir, 'BAD_ID.jsonl'), 'ignored', 'utf8');
    activeId = 'ses_newer';

    const summary = await store.listWithSummary();
    expect(summary.sessions.map((s) => s.id)).toEqual(['ses_newer', 'ses_older']);
    expect(summary.sessions[0]).toMatchObject({
      id: 'ses_newer',
      active: true,
      durationMs: null,
      status: 'recording',
    });
    expect(summary.sessions[1]).toMatchObject({
      id: 'ses_older',
      active: false,
      durationMs: 59_000,
      title: 'Older',
    });
    expect(summary.totalBytes).toBeGreaterThan(0);
  });

  it('reads sessions merging sidecar metadata, falling back to JSONL header, and recovering torn lines only when incomplete', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir });

    // 1. Complete session with updated sidecar title & kept flag.
    const base = makeSession({
      header: makeHeader({ id: 'ses_meta_merge', title: 'Original title', kept: false }),
    });
    writeSessionFiles(dir, base, {
      metaHeader: { ...base.header, title: 'Edited sidecar', kept: true },
    });
    const loaded = await store.read('ses_meta_merge');
    expect(loaded.session.header.title).toBe('Edited sidecar');
    expect(loaded.session.header.kept).toBe(true);
    expect(loaded.droppedTrailingLine).toBe(false);

    // 2. Missing sidecar + torn trailing line on interrupted session recovers cleanly.
    const interrupted = makeSession({
      header: makeHeader({ id: 'ses_torn_int', status: 'interrupted', endedAt: null }),
    });
    writeSessionFiles(dir, interrupted, { omitMeta: true });
    appendFileSync(path.join(dir, 'ses_torn_int.jsonl'), '{"type":"visit","visitId":99,"broken');
    const recovered = await store.read('ses_torn_int');
    expect(recovered.droppedTrailingLine).toBe(true);
    expect(recovered.session.visits).toHaveLength(1);

    // 3. Torn trailing line on a complete session is rejected as invalid_session.
    const completeTorn = makeSession({ header: makeHeader({ id: 'ses_torn_done', status: 'complete' }) });
    writeSessionFiles(dir, completeTorn);
    appendFileSync(path.join(dir, 'ses_torn_done.jsonl'), '{"type":"visit","visitId":99,"broken');
    await expectErrorCode(store.read('ses_torn_done'), 'invalid_session');

    // 4. Mismatched internal header id is rejected.
    writeFileSync(
      path.join(dir, 'ses_mismatch.jsonl'),
      serializeRecordedSessionJsonl(makeSession({ header: makeHeader({ id: 'ses_other' }) })),
    );
    await expectErrorCode(store.read('ses_mismatch'), 'invalid_session');
  });

  it('resolves visit detail (preferring slowest slot) and rejects missing/invalid visits', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir });
    const session = makeSession({
      header: makeHeader({ id: 'ses_details_01', privacy: { storageRead: false, networkBodies: false } }),
      visits: [makeVisit(1), makeVisit(2)],
      details: [
        makeDetail(1, 'median', { labels: [DB_LABEL_HIDDEN] }),
        makeDetail(1, 'slowest', { labels: ['GET api.example.com/v1/slowest'] }),
      ],
    });
    writeSessionFiles(dir, session);

    const detail = await store.getVisitDetail('ses_details_01', 1);
    expect(detail.detail.slot).toBe('slowest');
    expect(detail.slots).toEqual(['median', 'slowest']);
    expect(detail.privacy).toEqual({ storageRead: false, networkBodies: false });

    await expectErrorCode(store.getVisitDetail('ses_details_01', 2), 'not_found');
    await expectErrorCode(store.getVisitDetail('ses_details_01', 99), 'not_found');
    await expectErrorCode(store.getVisitDetail('ses_details_01', 0), 'invalid_id');
  });

  it('renames, keeps/unkeeps, and deletes completed sessions atomically while protecting active recordings', async () => {
    const dir = makeTempDir();
    let activeId: string | null = 'ses_live_01';
    const store = new RecordedSessionStore({ dir, activeSessionId: () => activeId });

    const completed = makeSession({
      header: makeHeader({ id: 'ses_done_01', title: 'Old title', kept: false }),
    });
    const live = makeSession({
      header: makeHeader({ id: 'ses_live_01', status: 'recording', endedAt: null, title: 'Live' }),
    });
    const diskRecording = makeSession({
      header: makeHeader({ id: 'ses_disk_rec', status: 'recording', endedAt: null, title: 'Disk rec' }),
    });
    writeSessionFiles(dir, completed);
    writeSessionFiles(dir, live);
    writeSessionFiles(dir, diskRecording);

    const beforeJsonl = readFileSync(path.join(dir, 'ses_done_01.jsonl'), 'utf8');
    const renamed = await store.updateMetadata('ses_done_01', { title: '  After fix  ', kept: true });
    expect(renamed.title).toBe('After fix');
    expect(renamed.kept).toBe(true);
    expect(readFileSync(path.join(dir, 'ses_done_01.jsonl'), 'utf8')).toBe(beforeJsonl);
    if (process.platform !== 'win32') {
      expect(statSync(path.join(dir, 'ses_done_01.meta.json')).mode & 0o777).toBe(0o600);
    }

    const unkept = await store.updateMetadata('ses_done_01', { kept: false });
    expect(unkept.kept).toBe(false);
    expect(unkept.title).toBe('After fix');

    await expectErrorCode(store.updateMetadata('ses_done_01', {}), 'invalid_session');

    // Active recording (both by callback and by on-disk status === 'recording') cannot be mutated or deleted,
    // only read or exported.
    await expectErrorCode(store.updateMetadata('ses_live_01', { title: 'Nope' }), 'active_recording');
    await expectErrorCode(store.delete('ses_live_01'), 'active_recording');
    await expectErrorCode(store.updateMetadata('ses_disk_rec', { kept: true }), 'active_recording');
    await expectErrorCode(store.delete('ses_disk_rec'), 'active_recording');

    expect((await store.read('ses_live_01')).active).toBe(true);
    const exportedLive = await store.exportSession('ses_live_01');
    expect(parseRecordedSessionJson(exportedLive.rawJson).ok).toBe(true);

    // Explicit delete succeeds even on kept sessions once not recording.
    await store.updateMetadata('ses_done_01', { kept: true });
    await store.delete('ses_done_01');
    await expectErrorCode(store.read('ses_done_01'), 'not_found');
    await expectErrorCode(store.delete('ses_done_01'), 'not_found');

    activeId = null;
  });

  it('rejects path-traversal ids and symlink escapes across read, update, and delete', async () => {
    const root = makeTempDir();
    const dir = path.join(root, 'sessions');
    const outside = path.join(root, 'outside');
    mkdirSync(dir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'secret.jsonl'), serializeRecordedSessionJsonl(makeSession()), 'utf8');
    writeFileSync(path.join(outside, 'secret.meta.json'), `${JSON.stringify(makeHeader())}\n`, 'utf8');

    const store = new RecordedSessionStore({ dir });

    for (const badId of ['../secret', 'a/b', 'a\\b', '..', 'UPPER', 'ses\0id', 'a'.repeat(65), '']) {
      await expectErrorCode(store.read(badId), 'invalid_id');
      await expectErrorCode(store.updateMetadata(badId, { kept: true }), 'invalid_id');
      await expectErrorCode(store.delete(badId), 'invalid_id');
      await expectErrorCode(store.exportSession(badId), 'invalid_id');
    }

    symlinkSync(path.join(outside, 'secret.jsonl'), path.join(dir, 'ses_sym_jsonl.jsonl'));
    await expectErrorCode(store.read('ses_sym_jsonl'), 'security_violation');
    await expectErrorCode(store.updateMetadata('ses_sym_jsonl', { kept: true }), 'security_violation');
    await expectErrorCode(store.delete('ses_sym_jsonl'), 'security_violation');

    const valid = makeSession({ header: makeHeader({ id: 'ses_sym_meta' }) });
    writeFileSync(path.join(dir, 'ses_sym_meta.jsonl'), serializeRecordedSessionJsonl(valid), 'utf8');
    symlinkSync(path.join(outside, 'secret.meta.json'), path.join(dir, 'ses_sym_meta.meta.json'));
    await expectErrorCode(store.read('ses_sym_meta'), 'security_violation');
    await expectErrorCode(store.delete('ses_sym_meta'), 'security_violation');

    // Symlinked sessions root is also rejected.
    const linkDir = path.join(root, 'linked-sessions');
    symlinkSync(outside, linkDir);
    const linkStore = new RecordedSessionStore({ dir: linkDir });
    await expectErrorCode(linkStore.list(), 'security_violation');
    await expectErrorCode(linkStore.read('ses_any'), 'security_violation');
  });

  it('round-trips export -> import through R1 validation, normalizes recording status, rejects malformed/oversized inputs, and preserves kept/active sessions on quota eviction', async () => {
    const dir = makeTempDir();
    let clock = 1_765_620_100_000;
    let activeId: string | null = null;
    const store = new RecordedSessionStore({
      dir,
      now: () => clock,
      activeSessionId: () => activeId,
      maxStoredSessions: 3,
      maxSessionBytes: 64 * 1024,
    });

    const source = makeSession({
      header: makeHeader({
        id: 'ses_source_export',
        status: 'recording',
        endedAt: null,
        title: 'Exported live run',
      }),
    });
    writeSessionFiles(dir, source);

    const exported = await store.exportSession('ses_source_export');
    const validatedExport = parseRecordedSessionJson(exported.rawJson);
    expect(validatedExport.ok).toBe(true);

    clock += 5000;
    const imported = await store.importSession(exported.rawJson);
    expect(imported.item.id).not.toBe('ses_source_export');
    expect(imported.session.header.id).toBe(imported.item.id);
    expect(imported.session.header.status).toBe('interrupted');
    expect(imported.session.header.endedAt).toBeNull();
    expect(imported.session.visits).toEqual(source.visits);

    const parsedImportedJsonl = parseRecordedSessionJsonl(
      readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8'),
    );
    const parsedImportedMeta = parseRecordedSessionHeader(
      JSON.parse(readFileSync(path.join(dir, `${imported.item.id}.meta.json`), 'utf8')),
    );
    expect(parsedImportedJsonl.ok).toBe(true);
    expect(parsedImportedMeta.ok).toBe(true);
    if (parsedImportedJsonl.ok && parsedImportedMeta.ok) {
      expect(
        parseRecordedSessionObject({ ...parsedImportedJsonl.value, header: parsedImportedMeta.value }).ok,
      ).toBe(true);
    }

    // Rejects malformed JSON, invalid schema, privacy violations, and oversized payloads.
    await expectErrorCode(store.importSession('{not-json'), 'invalid_json');
    await expectErrorCode(store.importSession(JSON.stringify({ header: {}, extra: 1 })), 'invalid_session');

    const unmaskedPrivate = makeSession({
      header: makeHeader({
        id: 'ses_bad_priv',
        privacy: { storageRead: false, networkBodies: false },
      }),
      details: [
        makeDetail(1, 'slowest', {
          labels: ['SELECT * FROM tokens'],
        }),
      ],
    });
    await expectErrorCode(store.importSession(JSON.stringify(unmaskedPrivate)), 'invalid_session');

    const oversized = JSON.stringify({
      ...source,
      header: { ...source.header, title: 'x'.repeat(70 * 1024) },
    });
    await expectErrorCode(store.importSession(oversized), 'payload_too_large');

    // Quota eviction: keep imported session, mark source active -> only evictable session is removed?
    // Wait: we currently have 2 sessions (`ses_source_export` status=recording, `imported.item.id` unkept).
    // Add an older unkept complete session (`ses_evict_me`), keep `imported.item.id`, mark `ses_source_export` active.
    await store.updateMetadata(imported.item.id, { kept: true });
    activeId = 'ses_source_export';
    const evictable = makeSession({
      header: makeHeader({ id: 'ses_evict_me', startedAt: 1_765_620_000_500, kept: false }),
    });
    writeSessionFiles(dir, evictable);

    clock += 5000;
    const fourth = await store.importSession(exported.rawJson);
    expect(fourth.item.id).toBeTruthy();
    // `ses_evict_me` was evicted while kept + active stayed intact.
    await expectErrorCode(store.read('ses_evict_me'), 'not_found');
    expect((await store.read(imported.item.id)).session.header.kept).toBe(true);
    expect((await store.read('ses_source_export')).active).toBe(true);

    // Mark fourth kept too -> store is now full of kept + active sessions (3/3) -> quota_exceeded.
    await store.updateMetadata(fourth.item.id, { kept: true });
    clock += 5000;
    await expectErrorCode(store.importSession(exported.rawJson), 'quota_exceeded');
    expect(readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('re-applies R1 redaction (URL query/ID templating, credentials, orphan labels, and privacy block) on import', async () => {
    const dir = makeTempDir();
    let clock = 1_765_620_200_000;
    const store = new RecordedSessionStore({ dir, now: () => clock });

    const dirtyScreenKey = `activity:${PKG}.WebActivity:Catalog?token=SCREEN_SECRET`;
    const crafted = makeSession({
      header: makeHeader({
        id: 'ses_crafted_raw',
        privacy: { storageRead: true, networkBodies: false },
      }),
      visits: [makeVisit(1, { screenKey: dirtyScreenKey, label: 'Catalog?token=SCREEN_SECRET' })],
      buckets: [
        {
          type: 'bucket',
          atMs: 0,
          frames: { total: 100, late: 0, frozen: 0 },
          cpuPercent: { mean: 10, max: 20 },
          memoryPssKbMax: 120_000,
          stallCount: 0,
          screen: dirtyScreenKey,
        },
      ],
      details: [
        makeDetail(1, 'slowest', {
          screenKey: dirtyScreenKey,
          labels: [
            'GET https://user:pw@api.example.com/v1/users/42?token=SECRET123&email=a@b.c#frag',
            'load https://cdn.example.com/avatars/98765?sig=TOPSECRET',
            'SELECT * FROM users WHERE token=DBSECRET',
            'https://api.example.com/v1/orders/99?api_key=MSECRET',
            'https://orphan.example.com/secret?token=ORPHAN_SECRET',
          ],
          libraries: [
            'com.squareup.okhttp3:okhttp',
            'https://sdk.example.com/lib?token=LIB_SECRET',
            'unused.example.com/orphan?secret=LIB_ORPHAN',
          ],
          spans: [
            {
              id: 1,
              parent: null,
              kind: 'api',
              nameIdx: 0,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 5,
              durationMs: 250,
              selfMs: 250,
              attribution: 'causal',
              confidence: 'measured',
            },
            {
              id: 2,
              parent: 1,
              kind: 'image',
              nameIdx: 1,
              libIdx: 1,
              thread: 2,
              startOffsetMs: 10,
              durationMs: 40,
              selfMs: 40,
              attribution: 'causal',
              confidence: 'measured',
            },
            {
              id: 3,
              parent: null,
              kind: 'db',
              nameIdx: 2,
              libIdx: 0,
              thread: 3,
              startOffsetMs: 15,
              durationMs: 30,
              selfMs: 30,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
          methodStats: {
            truncated: false,
            rows: [{ libIdx: 0, methodIdx: 3, count: 2, totalMs: 12, maxMs: 8 }],
          },
        }),
      ],
    });

    const imported = await store.importSession(JSON.stringify(crafted));
    const detail = await store.getVisitDetail(imported.item.id, 1);
    const exported = await store.exportSession(imported.item.id);
    const loaded = await store.read(imported.item.id);

    for (const secret of [
      'SECRET123',
      'TOPSECRET',
      'DBSECRET',
      'MSECRET',
      'ORPHAN_SECRET',
      'LIB_SECRET',
      'LIB_ORPHAN',
      'SCREEN_SECRET',
      'a@b.c',
      'user:pw',
      '?token=',
      '?sig=',
      '?api_key=',
    ]) {
      expect(exported.rawJson).not.toContain(secret);
      expect(JSON.stringify(detail)).not.toContain(secret);
    }

    expect(loaded.session.visits[0]?.screenKey).toBe(`activity:${PKG}.WebActivity:Catalog`);
    expect(loaded.session.visits[0]?.label).toBe('Catalog');
    expect(loaded.session.buckets[0]?.screen).toBe(`activity:${PKG}.WebActivity:Catalog`);
    expect(detail.detail.labels).toEqual([
      'GET api.example.com/v1/users/{id}',
      'load cdn.example.com/avatars/{id}',
      'SELECT * FROM users WHERE token=‹redacted›',
      'api.example.com/v1/orders/{id}',
    ]);
    expect(detail.detail.libraries).toEqual(['com.squareup.okhttp3:okhttp', 'sdk.example.com/lib']);

    // Respects header.privacy.storageRead = false (keeps DB_LABEL_HIDDEN + labelHidden and strips API queries).
    clock += 5_000;
    const privateCrafted = makeSession({
      header: makeHeader({
        id: 'ses_crafted_priv',
        privacy: { storageRead: false, networkBodies: false },
      }),
      details: [
        makeDetail(1, 'slowest', {
          labels: [DB_LABEL_HIDDEN, 'GET https://api.example.com/v2/items/77?token=PRIV_SECRET'],
          libraries: ['com.squareup.okhttp3:okhttp'],
          spans: [
            {
              id: 1,
              parent: null,
              kind: 'db',
              nameIdx: 0,
              labelHidden: true,
              libIdx: 0,
              thread: 2,
              startOffsetMs: 5,
              durationMs: 25,
              selfMs: 25,
              attribution: 'causal',
              confidence: 'measured',
            },
            {
              id: 2,
              parent: null,
              kind: 'api',
              nameIdx: 1,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 10,
              durationMs: 120,
              selfMs: 120,
              attribution: 'causal',
              confidence: 'measured',
            },
          ],
          methodStats: null,
        }),
      ],
    });
    const privImported = await store.importSession(JSON.stringify(privateCrafted));
    const privDetail = await store.getVisitDetail(privImported.item.id, 1);
    const privExport = await store.exportSession(privImported.item.id);
    expect(privExport.rawJson).not.toContain('PRIV_SECRET');
    expect(privDetail.detail.labels).toEqual([DB_LABEL_HIDDEN, 'GET api.example.com/v2/items/{id}']);
    expect(privDetail.detail.spans[0]?.labelHidden).toBe(true);
  });
});
