import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import { serializeRecordedSessionJsonl, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log.ts';
import { SessionRecorder } from '../src/reports/sessionRecorder.ts';
import { recoverInterruptedSessions } from '../src/reports/sessionFiles.ts';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';
import { StoreMutationQueue } from '../src/reports/storeLock.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import { Base7128c75SessionStore, BASE_7128C75_HEADER_KEYS } from './helpers/base7128c75Store.ts';
import { makeHeader, makeSession } from './helpers/reportsHttpHarness.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-store-import-'));
  dirs.push(dir);
  return dir;
}

/** Holds the shared store queue until `release()`; resolves `started` once the holder runs. */
function holdQueue(queue: StoreMutationQueue): { started: Promise<void>; release: () => void } {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  void queue.run(async () => {
    markStarted();
    await gate;
  });
  return { started, release };
}

const STILL_WAITING = Symbol('still waiting');

/** Settles with the import's error, or STILL_WAITING when it has not settled within `ms`. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof STILL_WAITING>((resolve) => {
    timer = setTimeout(() => resolve(STILL_WAITING), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => 'imported',
        (error: unknown) => error,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('RecordedSessionStore import hardening', () => {
  it('re-redacts header free text (title, version name, SDK version, device model) on import', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir });
    const base = makeHeader();
    const crafted = makeSession({
      header: makeHeader({
        id: 'ses_header_secrets',
        title: 'Run https://api.example.com/v1/users/42?token=TITLE_SECRET',
        app: {
          ...base.app,
          versionName: '2.4.0 password=VERSION_SECRET',
          sdkVersion: 'Bearer SDK_SECRET',
        },
        device: { ...base.device, model: 'Pixel api_key=MODEL_SECRET' },
      }),
    });

    const imported = await store.importSession(JSON.stringify(crafted));
    const header = imported.session.header;
    const onDisk = [
      readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8'),
      readFileSync(path.join(dir, `${imported.item.id}.meta.json`), 'utf8'),
      (await store.exportSession(imported.item.id)).rawJson,
      JSON.stringify((await store.list())[0]),
    ].join('\n');

    for (const secret of ['TITLE_SECRET', 'VERSION_SECRET', 'SDK_SECRET', 'MODEL_SECRET']) {
      expect(onDisk).not.toContain(secret);
    }
    expect(header.title).toMatch(/^Run /);
    expect(header.app.versionName).toMatch(/^2\.4\.0 password=/);
    expect(header.app.sdkVersion).toMatch(/^Bearer /);
    expect(header.device.model).toMatch(/^Pixel api_key=/);
    // Ordinary header text passes through unchanged.
    const plain = await store.importSession(JSON.stringify(makeSession()));
    expect(plain.session.header.title).toBe(makeHeader().title);
    expect(plain.session.header.app).toEqual(makeHeader().app);
    expect(plain.session.header.device).toEqual(makeHeader().device);
  });

  it('masks only credentials in header text and keeps a renamed title as typed (docs/features/reports.md)', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir });
    const imported = await store.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({ title: 'Run https://example.test/users/alice?token=TITLE_SECRET&page=2#top' }),
        }),
      ),
    );
    // The lighter header filter: the credential value goes, the URL's path, other query values and fragment stay.
    expect(imported.session.header.title).toBe(
      'Run https://example.test/users/alice?token=‹redacted›&page=2#top',
    );

    await store.updateMetadata(imported.item.id, { title: 'Run password=TYPED_BY_USER' });
    expect((await store.exportSession(imported.item.id)).rawJson).toContain(
      '"title":"Run password=TYPED_BY_USER"',
    );
  });

  it('parses and validates an import before taking the shared store queue', async () => {
    const dir = makeTempDir();
    const storeQueue = new StoreMutationQueue();
    const store = new RecordedSessionStore({ dir, storeQueue, maxSessionBytes: 64 * 1024 });
    const hold = holdQueue(storeQueue);
    await hold.started;

    // While a recorder drain holds the queue, refusals are decided without waiting behind it.
    const invalidJson = await settleWithin(store.importSession('{"header":'), 1_000);
    const invalidShape = await settleWithin(store.importSession(JSON.stringify({ header: {} })), 1_000);
    const oversized = await settleWithin(store.importSession('x'.repeat(64 * 1024 + 1)), 1_000);
    expect(invalidJson).toBeInstanceOf(SessionStoreError);
    expect((invalidJson as SessionStoreError).code).toBe('invalid_json');
    expect((invalidShape as SessionStoreError).code).toBe('invalid_session');
    expect((oversized as SessionStoreError).code).toBe('payload_too_large');

    // A valid import still waits for the queue before it touches the store.
    const pending = store.importSession(JSON.stringify(makeSession()));
    expect(await settleWithin(pending, 50)).toBe(STILL_WAITING);
    expect(await store.list()).toEqual([]);
    hold.release();
    const imported = await pending;
    expect((await store.list()).map((item) => item.id)).toEqual([imported.item.id]);
  });

  it('never gives an import the id of the session still recording, even before it reaches disk', async () => {
    const dir = makeTempDir();
    const activeId = 'ses_still_recording';
    const generated = [activeId, activeId, 'ses_fresh_import'];
    const store = new RecordedSessionStore({
      dir,
      activeSessionId: () => activeId,
      generateId: () => generated.shift() ?? 'ses_unexpected',
    });

    const imported = await store.importSession(
      JSON.stringify(makeSession({ header: makeHeader({ id: activeId }) })),
    );
    expect(imported.item.id).toBe('ses_fresh_import');
    expect(generated).toEqual([]);
  });

  it('skips generated ids already used on disk and falls back to a random id', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir, generateId: () => 'ses_taken' });
    const first = await store.importSession(JSON.stringify(makeSession()));
    expect(first.item.id).toBe('ses_taken');

    const second = await store.importSession(JSON.stringify(makeSession()));
    expect(second.item.id).toMatch(/^ses_[0-9a-f]{16}$/);
    expect((await store.list()).map((item) => item.id).sort()).toEqual([second.item.id, 'ses_taken'].sort());
  });

  it('stamps importedAt on import, preserves pre-R16 recordings/exports, and keeps new files readable by old builds', async () => {
    const legacyHeaderKeys = [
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
    const dir = makeTempDir();
    let clock = 1_765_630_000_000;
    const store = new RecordedSessionStore({ dir, now: () => clock });

    // 1. Pre-R16 recording on disk (no `importedAt` in `.jsonl` or `.meta.json`).
    const legacyRecorded = makeSession({ header: makeHeader({ id: 'ses_legacy_rec' }) });
    writeFileSync(
      path.join(dir, 'ses_legacy_rec.jsonl'),
      serializeRecordedSessionJsonl(legacyRecorded),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'ses_legacy_rec.meta.json'),
      `${JSON.stringify(legacyRecorded.header)}\n`,
      'utf8',
    );

    const initialList = await store.list();
    expect(initialList).toHaveLength(1);
    expect(initialList[0]?.imported).toBeUndefined();
    expect(initialList[0]?.importedAt).toBeUndefined();

    const loadedLegacy = await store.read('ses_legacy_rec');
    expect(loadedLegacy.session.header.importedAt).toBeUndefined();

    await store.updateMetadata('ses_legacy_rec', { title: 'Legacy renamed', kept: true });
    const legacyExport = await store.exportSession('ses_legacy_rec');
    const parsedLegacyExport = JSON.parse(legacyExport.rawJson) as RecordedSessionV1;
    expect(Object.keys(parsedLegacyExport.header)).toEqual(legacyHeaderKeys);

    // 2. Importing a pre-R16 export stamps `imported: true` + `importedAt` and preserves them across rename/keep.
    const firstImportTime = clock;
    const imported = await store.importSession(legacyExport.rawJson);
    expect(imported.item.imported).toBe(true);
    expect(imported.item.importedAt).toBe(firstImportTime);
    expect(imported.session.header.importedAt).toBe(firstImportTime);

    const listedImported = (await store.list()).find((item) => item.id === imported.item.id);
    expect(listedImported?.imported).toBe(true);
    expect(listedImported?.importedAt).toBe(firstImportTime);

    const readImported = await store.read(imported.item.id);
    expect(readImported.session.header.importedAt).toBe(firstImportTime);

    const renamedImported = await store.updateMetadata(imported.item.id, {
      title: 'Renamed copy',
      kept: false,
    });
    expect(renamedImported.imported).toBe(true);
    expect(renamedImported.importedAt).toBe(firstImportTime);

    // 3. Both `.jsonl` line 1, `.meta.json`, and exports stay strictly on the 12 legacy keys;
    //    `importedAt` lives only in `<id>.import.json`.
    const jsonlFirstLine = readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8').split('\n')[0]!;
    const diskMeta = JSON.parse(
      readFileSync(path.join(dir, `${imported.item.id}.meta.json`), 'utf8'),
    ) as Record<string, unknown>;
    const importMarkerPath = path.join(dir, `${imported.item.id}.import.json`);
    const diskImportMarker = JSON.parse(readFileSync(importMarkerPath, 'utf8')) as Record<string, unknown>;

    expect(Object.keys(JSON.parse(jsonlFirstLine) as Record<string, unknown>)).toEqual(legacyHeaderKeys);
    expect(Object.keys(diskMeta)).toEqual(legacyHeaderKeys);
    expect(diskMeta.title).toBe('Renamed copy');
    expect(diskMeta.kept).toBe(false);
    expect(diskImportMarker).toEqual({ importedAt: firstImportTime });
    if (process.platform !== 'win32') {
      expect(statSync(importMarkerPath).mode & 0o777).toBe(0o600);
    }

    const reExported = await store.exportSession(imported.item.id);
    const reExportedHeader = (JSON.parse(reExported.rawJson) as { header: Record<string, unknown> }).header;
    expect(Object.keys(reExportedHeader)).toEqual(legacyHeaderKeys);

    // Every header file touched by the base build passes strict 12-key validation.
    const isOldBuildValidHeader = (obj: Record<string, unknown>) =>
      Object.keys(obj).every((key) => BASE_7128C75_HEADER_KEYS.has(key));
    expect(isOldBuildValidHeader(diskMeta)).toBe(true);
    expect(isOldBuildValidHeader(JSON.parse(jsonlFirstLine) as Record<string, unknown>)).toBe(true);
    expect(isOldBuildValidHeader(reExportedHeader)).toBe(true);

    // Re-importing the exported copy (or a payload carrying an older `importedAt`) stamps the new local time.
    clock += 60_000;
    const reImported = await store.importSession(reExported.rawJson);
    expect(reImported.item.imported).toBe(true);
    expect(reImported.item.importedAt).toBe(clock);

    clock += 30_000;
    const withOlderStamp = {
      ...(JSON.parse(reExported.rawJson) as RecordedSessionV1),
      header: { ...reExportedHeader, importedAt: firstImportTime },
    };
    const reStamped = await store.importSession(JSON.stringify(withOlderStamp));
    expect(reStamped.item.imported).toBe(true);
    expect(reStamped.item.importedAt).toBe(clock);
  });

  it('downgrade to base 7128c75 preserves renamed title, kept state, and keeps kept sessions safe from eviction', async () => {
    // First prove our 7128c75 fixture reproduces the old bug when `importedAt` is written into `.meta.json`.
    const buggyDir = makeTempDir();
    const buggySession = makeSession({
      header: makeHeader({
        id: 'ses_buggy_meta',
        startedAt: 1_765_610_000_000,
        endedAt: 1_765_610_010_000,
        title: 'Original pre-rename',
        kept: false,
      }),
    });
    writeFileSync(
      path.join(buggyDir, 'ses_buggy_meta.jsonl'),
      serializeRecordedSessionJsonl(buggySession),
      'utf8',
    );
    writeFileSync(
      path.join(buggyDir, 'ses_buggy_meta.meta.json'),
      `${JSON.stringify({ ...buggySession.header, title: 'Renamed kept', kept: true, importedAt: 1_765_630_001_000 })}\n`,
      'utf8',
    );
    const buggyOldStore = new Base7128c75SessionStore({ dir: buggyDir, maxStoredSessions: 1 });
    expect((await buggyOldStore.list())[0]).toMatchObject({ title: 'Original pre-rename', kept: false });
    const buggyReplacement = makeSession({
      header: makeHeader({
        id: 'ses_new',
        startedAt: 1_765_610_020_000,
        endedAt: 1_765_610_030_000,
        title: 'Replacement',
      }),
    });
    const buggyImport = await buggyOldStore.importSession(JSON.stringify(buggyReplacement));
    expect(buggyImport.evictedIds).toEqual(['ses_buggy_meta']);

    // Now test the real store written by this build (`maxStoredSessions: 2`).
    const dir = makeTempDir();
    let clock = 1_765_631_000_000;
    const newStore = new RecordedSessionStore({ dir, now: () => clock, maxStoredSessions: 2 });

    const importA = await newStore.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({
            id: 'ses_orig_a',
            startedAt: 1_765_610_100_000,
            endedAt: 1_765_610_110_000,
            title: 'Original title A',
            kept: false,
          }),
        }),
      ),
    );
    await newStore.updateMetadata(importA.item.id, { title: 'Renamed kept copy', kept: true });

    clock += 10_000;
    const importB = await newStore.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({
            id: 'ses_orig_b',
            startedAt: 1_765_610_200_000,
            endedAt: 1_765_610_210_000,
            title: 'Unkept newer copy B',
            kept: false,
          }),
        }),
      ),
    );

    // Base build 7128c75 opens the directory written by the new build.
    const oldStore = new Base7128c75SessionStore({ dir, maxStoredSessions: 2 });
    const oldListed = await oldStore.list();
    expect(oldListed.map((item) => ({ id: item.id, title: item.title, kept: item.kept }))).toEqual([
      { id: importB.item.id, title: 'Unkept newer copy B', kept: false },
      { id: importA.item.id, title: 'Renamed kept copy', kept: true },
    ]);
    const oldReadA = await oldStore.read(importA.item.id);
    expect(oldReadA.header.title).toBe('Renamed kept copy');
    expect(oldReadA.header.kept).toBe(true);

    // Base build imports session C (`kept: true`): must evict unkept B (even though A is older), keeping A intact.
    const sessionC = makeSession({
      header: makeHeader({
        id: 'ses_orig_c',
        startedAt: 1_765_610_300_000,
        endedAt: 1_765_610_310_000,
        title: 'Kept C from 7128c75',
        kept: true,
      }),
    });
    const oldImportedC = await oldStore.importSession(JSON.stringify(sessionC));
    expect(oldImportedC.evictedIds).toEqual([importB.item.id]);
    expect((await oldStore.read(importA.item.id)).header.title).toBe('Renamed kept copy');
    expect((await oldStore.read(importA.item.id)).header.kept).toBe(true);
    // Base 7128c75 left B's `.import.json` orphaned on disk when it evicted B.
    expect(existsSync(path.join(dir, `${importB.item.id}.import.json`))).toBe(true);

    // Both A and C are kept -> next import hits quota_exceeded on 7128c75 instead of evicting A.
    await expect(
      oldStore.importSession(
        JSON.stringify(
          makeSession({
            header: makeHeader({
              id: 'ses_orig_d',
              startedAt: 1_765_610_400_000,
              endedAt: 1_765_610_410_000,
              title: 'D',
            }),
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'quota_exceeded' });

    // Upgrade back to the new build: handles the orphan without error, keeps A intact, and recovery removes the orphan.
    const newListed = await newStore.list();
    expect(newListed.map((item) => item.id)).toEqual([oldImportedC.item.id, importA.item.id]);
    const newReadA = await newStore.read(importA.item.id);
    expect(newReadA.session.header.title).toBe('Renamed kept copy');
    expect(newReadA.session.header.kept).toBe(true);
    expect(newReadA.session.header.importedAt).toBe(1_765_631_000_000);

    const recovery = await recoverInterruptedSessions(dir);
    expect(recovery.removedOrphanImportMarkers).toBe(1);
    expect(existsSync(path.join(dir, `${importB.item.id}.import.json`))).toBe(false);
    expect(existsSync(path.join(dir, `${importA.item.id}.import.json`))).toBe(true);
  });

  it('handles missing, corrupt, oversized, symlinked, and orphaned .import.json sidecars and cleans orphans across store operations', async () => {
    const root = makeTempDir();
    const dir = path.join(root, 'sessions');
    const outside = path.join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'secret.json'), '{"importedAt":1765630000000}\n', 'utf8');

    let clock = 1_765_632_000_000;
    const store = new RecordedSessionStore({ dir, now: () => clock, maxStoredSessions: 4 });
    const imported = await store.importSession(JSON.stringify(makeSession()));
    const id = imported.item.id;
    const markerPath = path.join(dir, `${id}.import.json`);

    // 1. Missing `.import.json` degrades cleanly (reads/lists/updates/exports as non-imported).
    unlinkSync(markerPath);
    expect((await store.list())[0]?.imported).toBeUndefined();
    expect((await store.read(id)).session.header.importedAt).toBeUndefined();
    expect((await store.updateMetadata(id, { title: 'No marker' })).imported).toBeUndefined();
    expect((await store.exportSession(id)).rawJson).toContain('"No marker"');

    // 2. Corrupt, schema-invalid, and oversized `.import.json` values are ignored safely without logging contents.
    const warnSpy = vi.spyOn(log, 'warn');
    const badPayloads = [
      '{broken',
      '{}',
      '{"importedAt":"bad"}',
      '{"importedAt":0}',
      '{"importedAt":1765630000000,"extra":1}',
      JSON.stringify({ importedAt: 1_765_630_000_000, padding: 'CANARY_SECRET_CONTENT'.repeat(60) }),
    ];
    for (const payload of badPayloads) {
      writeFileSync(markerPath, payload, 'utf8');
      const items = await store.list();
      expect(items).toHaveLength(1);
      expect(items[0]?.imported).toBeUndefined();
      expect(items[0]?.importedAt).toBeUndefined();
      expect((await store.read(id)).session.header.importedAt).toBeUndefined();
      await store.updateMetadata(id, { title: 'Still works' });
    }
    const logged = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).not.toContain('CANARY_SECRET_CONTENT');
    warnSpy.mockRestore();

    // Explicit delete removes even a corrupt `.import.json`.
    await store.delete(id);
    expect(existsSync(markerPath)).toBe(false);

    // 3. Orphan `.import.json` markers are ignored in listing, rejected on delete, skipped on ID allocation,
    //    and removed on `importSession` / `delete`, while symlinked orphans are never followed or removed outside.
    const orphanId = 'ses_orphan_01';
    const orphanId2 = 'ses_orphan_02';
    const orphanPath = path.join(dir, `${orphanId}.import.json`);
    const orphanPath2 = path.join(dir, `${orphanId2}.import.json`);
    const symlinkOrphan = path.join(dir, 'ses_sym_orphan.import.json');
    writeFileSync(orphanPath, '{"importedAt":1765630000000}\n', 'utf8');
    writeFileSync(orphanPath2, '{"importedAt":1765630000000}\n', 'utf8');
    symlinkSync(path.join(outside, 'secret.json'), symlinkOrphan);

    expect(await store.list()).toEqual([]);
    await expect(store.delete(orphanId)).rejects.toMatchObject({ code: 'not_found' });

    const collisionAvoidingStore = new RecordedSessionStore({
      dir,
      now: () => clock,
      generateId: () => orphanId,
      maxStoredSessions: 2,
    });
    const allocated = await collisionAvoidingStore.importSession(JSON.stringify(makeSession()));
    expect(allocated.item.id).not.toBe(orphanId);
    // `importSession` cleaned up regular orphans, while leaving the symlink's external target untouched.
    expect(existsSync(orphanPath)).toBe(false);
    expect(existsSync(orphanPath2)).toBe(false);
    expect(existsSync(path.join(outside, 'secret.json'))).toBe(true);
    unlinkSync(symlinkOrphan);

    // Delete cleans up any new orphan `.import.json`.
    const extraOrphan = path.join(dir, 'ses_orphan_03.import.json');
    writeFileSync(extraOrphan, '{"importedAt":1765630000000}\n', 'utf8');
    await store.delete(allocated.item.id);
    expect(existsSync(extraOrphan)).toBe(false);

    // Symlinked `.import.json` attached to a real session is rejected cleanly with `security_violation`.
    const symTargetSession = await store.importSession(JSON.stringify(makeSession()));
    const attachedMarker = path.join(dir, `${symTargetSession.item.id}.import.json`);
    unlinkSync(attachedMarker);
    symlinkSync(path.join(outside, 'secret.json'), attachedMarker);
    await expect(store.read(symTargetSession.item.id)).rejects.toMatchObject({ code: 'security_violation' });
    await expect(store.updateMetadata(symTargetSession.item.id, { kept: true })).rejects.toMatchObject({
      code: 'security_violation',
    });
    await expect(store.delete(symTargetSession.item.id)).rejects.toMatchObject({
      code: 'security_violation',
    });
    unlinkSync(attachedMarker);
    await store.delete(symTargetSession.item.id);

    // 4. Recorder eviction unlinks evicted `.import.json` files and orphan markers too.
    clock += 1_000;
    const oldImported = await store.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({
            id: 'ses_rec_evict',
            startedAt: 1_765_610_000_000,
            endedAt: 1_765_610_010_000,
            kept: false,
          }),
        }),
      ),
    );
    const leftOrphanForRecorder = path.join(dir, 'ses_orphan_rec.import.json');
    writeFileSync(leftOrphanForRecorder, '{"importedAt":1765630000000}\n', 'utf8');
    expect(existsSync(path.join(dir, `${oldImported.item.id}.import.json`))).toBe(true);

    const recNow = clock + 50_000;
    const liveStore = new SessionStore({
      windowMs: 60_000,
      emit: () => undefined,
      now: () => recNow,
      packageName: 'com.example.shop',
    });
    const recorder = new SessionRecorder({
      dir,
      now: () => recNow,
      maxStoredSessions: 1,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    const recId = recorder.startRecording(
      {
        packageName: 'com.example.shop',
        startedAt: recNow,
        visits: liveStore.visits,
        spans: liveStore.spans,
        methodStats: liveStore.methodStats,
        startups: liveStore.startups,
        subscribeStream: (stream, listener) => liveStore.subscribeStream(stream, listener),
        subscribeCrash: () => () => undefined,
        subscribeAnr: () => () => undefined,
        currentScreen: () => liveStore.currentScreen(),
      },
      {
        app: {
          packageName: 'com.example.shop',
          versionName: '1.0',
          versionCode: 1,
          debuggable: true,
          sdkVersion: null,
          sdkOptions: { ...DEFAULT_SDK_OPTIONS },
        },
        device: {
          model: 'Pixel',
          apiLevel: 35,
          emulator: true,
          renderer: 'host',
          refreshRateHz: 60,
          cores: 4,
        },
        network: { type: 'wifi', mocksActive: false },
      },
    );
    await recorder.stopRecording();
    expect(recId).toBeTruthy();
    expect(existsSync(path.join(dir, `${oldImported.item.id}.jsonl`))).toBe(false);
    expect(existsSync(path.join(dir, `${oldImported.item.id}.import.json`))).toBe(false);
    expect(existsSync(leftOrphanForRecorder)).toBe(false);
  });
});
