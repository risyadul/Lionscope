import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  serializeRecordedSessionJsonl,
  type RecordedDetailRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { SessionRecorder, type RecorderSessionSource } from '../src/reports/sessionRecorder.ts';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';
import { formatRecorderErrorNotice } from '../src/reports/sessionWriter.ts';
import { StoreMutationQueue } from '../src/reports/storeLock.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'lionscope-store-concurrency-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PKG = 'com.example.shop';
const SCREEN_KEY = `activity:${PKG}.HomeActivity:Home`;

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_20261214_conc01',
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

function writeSessionFiles(dir: string, session: RecordedSessionV1): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = session.header.id;
  writeFileSync(path.join(dir, `${id}.jsonl`), serializeRecordedSessionJsonl(session), { mode: 0o600 });
  writeFileSync(path.join(dir, `${id}.meta.json`), `${JSON.stringify(session.header)}\n`, { mode: 0o600 });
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

function makeFakeRecorderSource(startedAt: number): {
  source: RecorderSessionSource;
  closeVisit: (id: number, label: string) => void;
} {
  type ClosedCb = Parameters<RecorderSessionSource['visits']['subscribeClosed']>[0];
  let onClosed: ClosedCb | null = null;
  return {
    source: {
      packageName: PKG,
      startedAt,
      visits: {
        subscribeClosed: (fn) => {
          onClosed = fn;
          return () => {
            onClosed = null;
          };
        },
        currentOpen: () => null,
      },
      spans: { forVisit: () => [] },
      subscribeStream: () => () => undefined,
      currentScreen: () => null,
    },
    closeVisit: (id, label) => {
      const start = startedAt + id * 1_000;
      onClosed?.({
        id,
        sdkVisitId: id,
        linkId: 1,
        screen: { kind: 'activity', className: `${PKG}.${label}`, name: label },
        start,
        end: start + 500,
        startMonoNs: String(id * 1_000_000_000),
        endMonoNs: String(id * 1_000_000_000 + 500_000_000),
        approximate: false,
      });
    },
  };
}

describe('RecordedSessionStore concurrency and quota coordination', () => {
  it('serializes PATCH keep with recorder start-eviction on shared StoreMutationQueue', async () => {
    const dir = makeTempDir();
    const storeQueue = new StoreMutationQueue();
    const startedAt = 1_765_620_300_000;
    writeSessionFiles(
      dir,
      makeSession({
        header: makeHeader({
          id: 'ses_race_old',
          startedAt: startedAt - 20_000,
          endedAt: startedAt - 10_000,
        }),
      }),
    );
    writeSessionFiles(
      dir,
      makeSession({
        header: makeHeader({ id: 'ses_race_mid', startedAt: startedAt - 10_000, endedAt: startedAt - 5_000 }),
      }),
    );

    const { source } = makeFakeRecorderSource(startedAt);
    const recorder = new SessionRecorder({
      dir,
      storeQueue,
      maxStoredSessions: 2,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 0,
    });
    const store = new RecordedSessionStore({
      dir,
      storeQueue,
      activeSessionId: () => recorder.status().activeSessionId,
      maxStoredSessions: 2,
    });

    let releaseGate!: () => void;
    const gateEntered = new Promise<void>((resolveEntered) => {
      void storeQueue.run(
        () =>
          new Promise<void>((resolveGate) => {
            releaseGate = resolveGate;
            resolveEntered();
          }),
      );
    });
    await gateEntered;

    let keepSettled = false;
    const keepPromise = store.updateMetadata('ses_race_old', { kept: true }).finally(() => {
      keepSettled = true;
    });
    const recId = recorder.startRecording(source, { app: { packageName: PKG } });
    expect(recId).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(keepSettled).toBe(false);
    expect(statSync(path.join(dir, 'ses_race_old.jsonl')).isFile()).toBe(true);
    expect(statSync(path.join(dir, 'ses_race_mid.jsonl')).isFile()).toBe(true);

    releaseGate();
    await keepPromise;
    await recorder.flush();
    await recorder.close();

    expect((await store.read('ses_race_old')).session.header.kept).toBe(true);
    await expectErrorCode(store.read('ses_race_mid'), 'not_found');
    expect((await store.read(recId!)).session.header.status).toBe('complete');
  });

  it('coordinates mid-session byte-quota eviction with PATCH keep and enforces import byte quota', async () => {
    const dir = makeTempDir('lionscope-byte-quota-');
    const storeQueue = new StoreMutationQueue();
    const startedAt = 1_765_620_400_000;
    const fake = makeFakeRecorderSource(startedAt);
    const maxStoreBytes = 6_200;
    const recorder = new SessionRecorder({
      dir,
      storeQueue,
      maxStoredSessions: 10,
      maxStoreBytes,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 0,
    });
    const store = new RecordedSessionStore({
      dir,
      storeQueue,
      activeSessionId: () => recorder.status().activeSessionId,
      maxStoredSessions: 10,
      maxStoreBytes,
    });

    expect(recorder.startRecording(fake.source, { app: { packageName: PKG } })).toBeTruthy();
    await recorder.flush();

    const impOld = await store.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({
            id: 'ses_imp_old',
            startedAt: startedAt - 20_000,
            endedAt: startedAt - 10_000,
          }),
        }),
      ),
    );
    const impMid = await store.importSession(
      JSON.stringify(
        makeSession({
          header: makeHeader({
            id: 'ses_imp_mid',
            startedAt: startedAt - 10_000,
            endedAt: startedAt - 5_000,
          }),
        }),
      ),
    );
    expect(impOld.sizeBytes + impMid.sizeBytes).toBeGreaterThan(2_500);

    let releaseGate!: () => void;
    const gateEntered = new Promise<void>((resolveEntered) => {
      void storeQueue.run(
        () =>
          new Promise<void>((resolveGate) => {
            releaseGate = resolveGate;
            resolveEntered();
          }),
      );
    });
    await gateEntered;

    let keepSettled = false;
    const keepOld = store.updateMetadata(impOld.item.id, { kept: true }).finally(() => {
      keepSettled = true;
    });
    fake.closeVisit(1, 'X'.repeat(500));

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(keepSettled).toBe(false);
    expect(statSync(path.join(dir, `${impOld.item.id}.jsonl`)).isFile()).toBe(true);
    expect(statSync(path.join(dir, `${impMid.item.id}.jsonl`)).isFile()).toBe(true);

    releaseGate();
    await keepOld;
    await recorder.flush();
    await recorder.close();

    expect((await store.read(impOld.item.id)).session.header.kept).toBe(true);
    await expectErrorCode(store.read(impMid.item.id), 'not_found');

    // Store now holds impOld (kept) + closed recording (unkept), under maxStoredSessions=10.
    const summaryBeforeImport = await store.listWithSummary();
    expect(summaryBeforeImport.sessions).toHaveLength(2);
    const unkeptRec = summaryBeforeImport.sessions.find((s) => !s.kept)!;
    expect(unkeptRec).toBeDefined();

    // Import exceeds maxStoreBytes unless unkeptRec is evicted; evicting it fits under maxStoreBytes.
    const smallPayload = JSON.stringify(
      makeSession({
        header: makeHeader({
          id: 'ses_kept_byte',
          startedAt: startedAt - 4_000,
          endedAt: startedAt - 1_000,
        }),
      }),
    );
    const impFit = await store.importSession(smallPayload);
    expect(summaryBeforeImport.totalBytes + impFit.sizeBytes).toBeGreaterThan(maxStoreBytes);
    await expectErrorCode(store.read(unkeptRec.id), 'not_found');
    expect((await store.read(impOld.item.id)).session.header.kept).toBe(true);

    // Pin the newly imported session too -> kept sessions fill maxStoreBytes while count (2) < maxStoredSessions (10).
    await store.updateMetadata(impFit.item.id, { kept: true });
    const summaryAfterKeep = await store.listWithSummary();
    expect(summaryAfterKeep.sessions).toHaveLength(2);
    expect(summaryAfterKeep.totalBytes + impFit.sizeBytes).toBeGreaterThan(maxStoreBytes);
    await expectErrorCode(store.importSession(smallPayload), 'quota_exceeded');
    expect((await store.read(impOld.item.id)).session.header.kept).toBe(true);
    expect((await store.read(impFit.item.id)).session.header.kept).toBe(true);
  });

  it('kills active-id guard mutants when disk status is complete and prevents active import id collision', async () => {
    const dir = makeTempDir('lionscope-active-guard-');
    let activeId: string | null = 'ses_active_complete';
    const store = new RecordedSessionStore({
      dir,
      activeSessionId: () => activeId,
      maxStoredSessions: 2,
    });
    writeSessionFiles(
      dir,
      makeSession({ header: makeHeader({ id: 'ses_active_complete', status: 'complete', kept: false }) }),
    );
    const origJsonl = readFileSync(path.join(dir, 'ses_active_complete.jsonl'), 'utf8');
    const origMeta = readFileSync(path.join(dir, 'ses_active_complete.meta.json'), 'utf8');

    await expectErrorCode(
      store.updateMetadata('ses_active_complete', { title: 'Hijacked' }),
      'active_recording',
    );
    await expectErrorCode(store.updateMetadata('ses_active_complete', { kept: true }), 'active_recording');
    await expectErrorCode(store.delete('ses_active_complete'), 'active_recording');
    expect(readFileSync(path.join(dir, 'ses_active_complete.jsonl'), 'utf8')).toBe(origJsonl);
    expect(readFileSync(path.join(dir, 'ses_active_complete.meta.json'), 'utf8')).toBe(origMeta);

    const imp1 = await store.importSession(
      JSON.stringify(makeSession({ header: makeHeader({ id: 'ses_active_complete' }) })),
    );
    expect(imp1.item.id).not.toBe('ses_active_complete');
    expect(readFileSync(path.join(dir, 'ses_active_complete.jsonl'), 'utf8')).toBe(origJsonl);
    expect(readFileSync(path.join(dir, 'ses_active_complete.meta.json'), 'utf8')).toBe(origMeta);
    await store.updateMetadata(imp1.item.id, { kept: true });

    // Store has 2/2 slots: active unkept (complete on disk) + imp1 kept -> next import must fail quota_exceeded.
    await expectErrorCode(
      store.importSession(JSON.stringify(makeSession({ header: makeHeader({ id: 'ses_active_complete' }) }))),
      'quota_exceeded',
    );
    expect(statSync(path.join(dir, 'ses_active_complete.jsonl')).isFile()).toBe(true);

    // Importing a payload matching an active session id not yet flushed to disk also allocates a fresh id.
    const pendingDir = makeTempDir('lionscope-pending-active-');
    activeId = 'ses_pending_active';
    const pendingStore = new RecordedSessionStore({
      dir: pendingDir,
      activeSessionId: () => activeId,
      maxStoredSessions: 2,
    });
    const impPending = await pendingStore.importSession(
      JSON.stringify(makeSession({ header: makeHeader({ id: 'ses_pending_active' }) })),
    );
    expect(impPending.item.id).not.toBe('ses_pending_active');
    expect(existsSync(path.join(pendingDir, 'ses_pending_active.jsonl'))).toBe(false);
    expect(existsSync(path.join(pendingDir, 'ses_pending_active.meta.json'))).toBe(false);
  });

  it('omits Unix and Windows filesystem paths from formatRecorderErrorNotice and startRecording failures', async () => {
    const unixErrno = Object.assign(
      new Error("EACCES: permission denied, open '/Users/alice/.lionscope/reports/sessions/ses_1.jsonl'"),
      { code: 'EACCES' },
    );
    const unixMsg = formatRecorderErrorNotice('Session recording stopped due to a write error', unixErrno);
    expect(unixMsg).toBe('Session recording stopped due to a write error (EACCES).');
    expect(unixMsg).not.toContain('/');
    expect(unixMsg).not.toContain('alice');
    expect(unixMsg).not.toContain('ses_1');

    const winPlain = new Error('Failed writing C:\\Users\\alice\\.lionscope\\sessions\\ses_2.jsonl');
    const winMsg = formatRecorderErrorNotice('Session recording failed to start', winPlain);
    expect(winMsg).toBe('Session recording failed to start.');
    expect(winMsg).not.toContain('\\');
    expect(winMsg).not.toContain('C:');
    expect(winMsg).not.toContain('alice');

    const dir = makeTempDir('lionscope-start-notice-');
    const { source } = makeFakeRecorderSource(1_765_620_500_000);
    const recorder = new SessionRecorder({
      dir,
      useBucketTimer: false,
      permissions: () => {
        throw unixErrno;
      },
    });
    expect(recorder.startRecording(source, { app: { packageName: PKG } })).toBeNull();
    const notice = recorder.status().notice;
    expect(notice?.code).toBe('reports_write_error');
    expect(notice?.message).toBe('Session recording failed to start (EACCES).');
    expect(notice?.message).not.toContain('/');
    expect(notice?.message).not.toContain('alice');
    await recorder.close();
  });
});
