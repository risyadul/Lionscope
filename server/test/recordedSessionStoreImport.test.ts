import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serializeRecordedSessionJsonl, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it } from 'vitest';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';
import { StoreMutationQueue } from '../src/reports/storeLock.ts';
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

    // 3. Old-build compatibility on new files: `.jsonl` line 1 and export JSON only carry the 12 legacy keys.
    const jsonlFirstLine = readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8').split('\n')[0]!;
    const diskMeta = JSON.parse(
      readFileSync(path.join(dir, `${imported.item.id}.meta.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(JSON.parse(jsonlFirstLine) as Record<string, unknown>)).toEqual(legacyHeaderKeys);
    expect(diskMeta.importedAt).toBe(firstImportTime);

    const reExported = await store.exportSession(imported.item.id);
    const reExportedHeader = (JSON.parse(reExported.rawJson) as { header: Record<string, unknown> }).header;
    expect(Object.keys(reExportedHeader)).toEqual(legacyHeaderKeys);

    // Simulate an old build rejecting unknown `.meta.json` keys and falling back to `.jsonl` line 1 + export JSON.
    const legacyKeySet = new Set(legacyHeaderKeys);
    const isOldBuildValidHeader = (obj: Record<string, unknown>) =>
      Object.keys(obj).every((key) => legacyKeySet.has(key));
    expect(isOldBuildValidHeader(diskMeta)).toBe(false);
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
});
