import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_SDK_OPTIONS,
  type ClockAnchor,
  type FrameBreakdownSample,
  type Permissions,
  type ScreenRef,
  type SdkSpan,
} from '@lionscope/protocol';
import {
  analyzeRecordedSession,
  DB_LABEL_HIDDEN,
  parseRecordedSessionHeader,
  parseRecordedSessionJsonl,
  parseRecordedSessionObject,
  resolveLatestDetails,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { log } from '../src/log.ts';
import {
  DEFAULT_RECORDER_SETTINGS,
  RecorderSettings,
  SessionRecorder,
  buildVisitBreakdown,
  defaultReportsSessionsDir,
  recorderSettings,
  recoverInterruptedSessions,
  type RecorderNotice,
  type RecorderSessionSource,
} from '../src/reports/sessionRecorder.ts';
import { summarizeFrames } from '@lionscope/protocol/insights';
import {
  selectDetailSlotsForRecordedVisit,
  selectDetailSlotsForVisit,
} from '../src/reports/detailBuilder.ts';
import { accumulateFrameSample, computeVisitTimeToReady } from '../src/reports/recordBuilders.ts';
import {
  MAX_RECENT_SAMPLES,
  applyFrameSample,
  createBucketAccumulator,
  createSampleWindows,
  pruneSampleWindows,
} from '../src/reports/recorderBuffers.ts';
import type { ScreenDetailTracker } from '../src/reports/recorderTypes.ts';
import { SessionWriter } from '../src/reports/sessionWriter.ts';
import { ClockAnchorMapper } from '../src/store/clockAnchor.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = 'lionscope-recorder-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PKG = 'com.example.shop';
const SCREEN_HOME: ScreenRef = {
  kind: 'activity',
  className: `${PKG}.HomeActivity`,
  name: 'Home',
};
const SCREEN_CART: ScreenRef = {
  kind: 'fragment',
  className: `${PKG}.CartFragment`,
  name: 'Cart',
};
const SCREEN_CATALOG: ScreenRef = {
  kind: 'activity',
  className: `${PKG}.CatalogActivity`,
  name: 'Catalog',
};

function createFakeSource(
  startedAt: number,
  now: () => number,
  windowMs = 10 * 60 * 1000,
): {
  store: SessionStore;
  source: RecorderSessionSource;
  crashBus: EventEmitter;
  anrBus: EventEmitter;
  mapper: ClockAnchorMapper;
  anchorAt: (wallMs: number) => ClockAnchor;
} {
  const store = new SessionStore({
    windowMs,
    emit: () => undefined,
    now,
    packageName: PKG,
  });
  const crashBus = new EventEmitter();
  const anrBus = new EventEmitter();
  const mapper = new ClockAnchorMapper(() => 0);
  const baseMono = 1_000_000_000n;
  const anchorAt = (wallMs: number): ClockAnchor => {
    const monoNs = (baseMono + BigInt(Math.round(wallMs - startedAt)) * 1_000_000n).toString();
    const anchor = { monoNs, wallMs };
    mapper.update(anchor);
    return anchor;
  };
  anchorAt(startedAt);

  const source: RecorderSessionSource = {
    packageName: PKG,
    startedAt,
    visits: store.visits,
    spans: store.spans,
    methodStats: store.methodStats,
    startups: store.startups,
    subscribeStream: (stream, listener) => store.subscribeStream(stream, listener),
    subscribeCrash: (listener) => {
      crashBus.on('crash', listener);
      return () => crashBus.off('crash', listener);
    },
    subscribeAnr: (listener) => {
      anrBus.on('anr', listener);
      return () => anrBus.off('anr', listener);
    },
    currentScreen: () => store.currentScreen(),
  };

  return { store, source, crashBus, anrBus, mapper, anchorAt };
}

async function readAndValidateSession(
  dir: string,
  id: string,
  options: { allowTruncatedLastLine?: boolean } = {},
): Promise<{
  jsonl: RecordedSessionV1;
  meta: RecordedSessionHeader;
  combined: RecordedSessionV1;
  droppedTrailingLine: boolean;
}> {
  const jsonlRaw = await readFile(path.join(dir, `${id}.jsonl`), 'utf8');
  const parsedJsonl = parseRecordedSessionJsonl(jsonlRaw, options);
  if (!parsedJsonl.ok) {
    throw new Error(`Invalid JSONL for ${id}: ${parsedJsonl.error}`);
  }
  const metaRaw = await readFile(path.join(dir, `${id}.meta.json`), 'utf8');
  const parsedMeta = parseRecordedSessionHeader(JSON.parse(metaRaw));
  if (!parsedMeta.ok) {
    throw new Error(`Invalid meta header for ${id}: ${parsedMeta.error}`);
  }
  const combinedResult = parseRecordedSessionObject({
    ...parsedJsonl.value,
    header: parsedMeta.value,
  });
  if (!combinedResult.ok) {
    throw new Error(`Invalid combined session ${id}: ${combinedResult.error}`);
  }
  return {
    jsonl: parsedJsonl.value,
    meta: parsedMeta.value,
    combined: combinedResult.value,
    droppedTrailingLine: parsedJsonl.droppedTrailingLine === true,
  };
}

function makeBaseMeta(overrides: Partial<Parameters<SessionRecorder['startRecording']>[1]> = {}) {
  return {
    app: {
      packageName: PKG,
      versionName: '2.4.0',
      versionCode: 20_400,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      ...overrides.app,
    },
    device: {
      model: 'Pixel_9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host' as const,
      refreshRateHz: 60,
      cores: 8,
      ...overrides.device,
    },
    network: {
      type: 'wifi' as const,
      mocksActive: false,
      ...overrides.network,
    },
  };
}

describe('SessionRecorder', () => {
  it('records all visits, buckets, and startups over a 30-minute session beyond the 10-minute memory window', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, now);

    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
    });

    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    // Cold startup at t = 0.
    store.startups.addSdkStartup({
      pid: 1105,
      runId: 1,
      ts: clock,
      launchType: 'cold',
      classificationSource: 'application_start_info',
      activity: `${PKG}.HomeActivity`,
      ttidMs: 620,
      ttfdMs: 910,
      phases: [{ kind: 'process_init', startMs: 0, durationMs: 120 }],
      milestones: [],
    });

    // Simulate 30 minutes (180 buckets * 10 s, 60 visits = 1 visit every 30 s).
    const totalMinutes = 30;
    const totalSeconds = totalMinutes * 60;
    let spanSeq = 1;
    let visitSdkId = 1;

    for (let sec = 0; sec < totalSeconds; sec += 1) {
      clock = 1_765_620_000_000 + sec * 1000;
      store.append('cpu', { ts: clock, percent: 15 + (sec % 25), percentSingleCore: 40, threads: 18 });
      if (sec % 3 === 0) {
        store.append('memory', {
          ts: clock,
          totalPssKb: 120_000 + sec * 10,
          javaHeapKb: 40_000,
          nativeHeapKb: 30_000,
          codeKb: 20_000,
          stackKb: 4_000,
          graphicsKb: 12_000,
          privateOtherKb: 10_000,
          systemKb: 4_000,
        });
      }
      store.append('frames', {
        ts: clock,
        frameCount: 30,
        jankCount: sec % 10 === 0 ? 2 : 0,
        slowCount: sec % 10 === 0 ? 2 : 0,
        fps: 60,
        p50Ms: 8,
        p90Ms: 12,
        p99Ms: sec % 60 === 0 ? 750 : 14,
        maxMs: sec % 60 === 0 ? 750 : 14,
        frameIntervalMs: 16.67,
        frameIntervalSource: 'reported',
        durationsMs: sec % 60 === 0 ? [8, 750] : [8, 10],
        source: 'sdk',
      });

      if (sec % 30 === 0) {
        const screen = sec % 60 === 0 ? SCREEN_HOME : SCREEN_CART;
        const anchor = anchorAt(clock);
        const sdkV = visitSdkId++;
        store.appendScreen(clock, screen, {
          visit: sdkV,
          linkId: 1,
          monoNs: anchor.monoNs,
          approximate: false,
        });

        const sdkSpan: SdkSpan = {
          id: spanSeq++,
          visit: sdkV,
          kind: 'api',
          name: `GET https://api.example.com/v1/items/${sdkV}?token=secret123`,
          lib: 'com.squareup.okhttp3:okhttp',
          thread: 'main',
          startNs: anchor.monoNs,
          durNs: String((150 + (sec % 120)) * 1_000_000),
        };
        store.spans.addBatch(
          1,
          { type: 'spans', seq: visitSdkId, anchor, dropped: 0, spans: [sdkSpan] },
          mapper,
        );
      }
    }

    clock += 1000;
    const endAnchor = anchorAt(clock);
    store.closeScreen(clock, endAnchor.monoNs);
    await recorder.stopRecording();

    // Live memory buffer pruned older visits (10-min window holds ~20 of 60 visits).
    expect(store.visits.list().length).toBeLessThan(25);

    const validated = await readAndValidateSession(dir, id!);
    expect(validated.meta.status).toBe('complete');
    expect(validated.combined.visits).toHaveLength(60);
    expect(validated.combined.buckets).toHaveLength(180);
    expect(validated.combined.startups).toHaveLength(1);
    expect(validated.combined.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    expect(validated.combined.visits[0]?.breakdown.api?.confidence).toBe('measured');
    // URL query parameters & numeric IDs were redacted before writing.
    const apiDetail = validated.combined.details.find((d) => d.screenKey.includes('Home'));
    expect(apiDetail?.labels.some((l) => l.includes('token='))).toBe(false);
    expect(apiDetail?.labels.some((l) => l.includes('api.example.com/v1/items/{id}'))).toBe(true);
  });

  it('computes waitingMs vs parallelMs breakdown and confidence per R1 rules', () => {
    const visit: ScreenVisitRecord = {
      id: 1,
      sdkVisitId: 1,
      linkId: 1,
      screen: SCREEN_HOME,
      start: 1000,
      end: 2000,
      startMonoNs: '1000000000',
      endMonoNs: '2000000000',
      approximate: false,
    };

    const makeSpan = (
      partial: Partial<StoredSpan> & Pick<StoredSpan, 'seqId' | 'id' | 'kind'>,
    ): StoredSpan => ({
      name: 'op',
      visitId: 1,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      thread: 'main',
      startNs: '1000000000',
      durNs: '100000000',
      ts: 1000,
      endTs: 1100,
      durationMs: 100,
      approximate: false,
      linkId: 1,
      ...partial,
    });

    const spans: StoredSpan[] = [
      // Causal measured API on waiting path (100 ms parent + 40 ms child -> parent self=60ms, child=40ms? Let's do distinct):
      makeSpan({ seqId: 1, id: 10, kind: 'api', durNs: '120000000', durationMs: 120 }),
      // Child inflate inside API span -> 50ms inflate waiting, 70ms api waiting.
      makeSpan({
        seqId: 2,
        id: 11,
        parent: 10,
        kind: 'inflate',
        durNs: '50000000',
        durationMs: 50,
      }),
      // Main-thread interval DB span on waiting path -> waitingMs with approximate confidence.
      makeSpan({
        seqId: 3,
        id: 12,
        kind: 'db',
        visitAttribution: 'interval',
        thread: 'main',
        startNs: '1150000000',
        durNs: '80000000',
        durationMs: 80,
      }),
      // Background during_visit image span -> parallelMs, approximate.
      makeSpan({
        seqId: 4,
        id: 13,
        kind: 'image',
        visitAttribution: 'interval',
        confidence: 'approximate',
        thread: 42,
        startNs: '1050000000',
        durNs: '90000000',
        durationMs: 90,
      }),
      // Post-ready causal third-party SDK span (starts at 500ms >= readyCutoffMs 300ms) -> parallelMs, measured.
      makeSpan({
        seqId: 5,
        id: 14,
        kind: 'custom',
        lib: 'com.thirdparty:analytics',
        startNs: '1500000000',
        durNs: '60000000',
        durationMs: 60,
      }),
    ];

    const breakdown = buildVisitBreakdown(spans, visit, 300, PKG);
    expect(breakdown.api).toEqual({ waitingMs: 70, parallelMs: 0, confidence: 'measured' });
    expect(breakdown.inflate).toEqual({ waitingMs: 50, parallelMs: 0, confidence: 'measured' });
    expect(breakdown.db).toEqual({ waitingMs: 80, parallelMs: 0, confidence: 'approximate' });
    expect(breakdown.image).toEqual({ waitingMs: 0, parallelMs: 90, confidence: 'approximate' });
    expect(breakdown.third_party_sdk).toEqual({ waitingMs: 0, parallelMs: 60, confidence: 'measured' });
  });

  it('tracks slowest and near-median detail visits per screen (last wins) including late methodStats', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({ dir, now, useBucketTimer: false, startupSettleMs: 0 });
    const id = recorder.startRecording(source, makeBaseMeta());

    const runVisit = (sdkVisitId: number, spanDurMs: number) => {
      const anchor = anchorAt(clock);
      store.appendScreen(clock, SCREEN_HOME, { visit: sdkVisitId, linkId: 1, monoNs: anchor.monoNs });
      store.spans.addBatch(
        1,
        {
          type: 'spans',
          seq: sdkVisitId,
          anchor,
          dropped: 0,
          spans: [
            {
              id: sdkVisitId * 10,
              visit: sdkVisitId,
              kind: 'lifecycle',
              name: `visit_${sdkVisitId}_work`,
              thread: 'main',
              startNs: anchor.monoNs,
              durNs: String(spanDurMs * 1_000_000),
            },
          ],
        },
        mapper,
      );
      clock += spanDurMs + 50;
      const closeAnchor = anchorAt(clock);
      store.closeScreen(clock, closeAnchor.monoNs);
      clock += 600;
    };

    // Durations: 100, 900 (slowest), 500 (median of [100, 500, 900]), 480 (closer to median of [100, 480, 500, 900] = 490).
    runVisit(1, 100);
    runVisit(2, 900);
    runVisit(3, 500);
    // Emit late methodStats for visit 2 (slowest) after close.
    store.methodStats.upsert(1, {
      type: 'methodStats',
      visit: 2,
      truncated: false,
      calls: 10,
      rows: [{ lib: PKG, method: 'HomeActivity.bind', count: 3, totalNs: '45000000', maxNs: '20000000' }],
    });

    await recorder.stopRecording();
    const { combined } = await readAndValidateSession(dir, id!);
    const resolved = resolveLatestDetails(combined.details);
    expect(resolved).toHaveLength(2);
    const slowest = resolved.find((d) => d.slot === 'slowest');
    const median = resolved.find((d) => d.slot === 'median');
    expect(slowest?.visitId).toBe(2);
    expect(slowest?.methodStats?.rows).toHaveLength(1);
    expect(median?.visitId).toBe(3);
  });

  it('redacts URLs, respects storageRead=false (including live revocation), and strips crash/ANR stacks', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    let perms: Permissions = { ...DEFAULT_PERMISSIONS, storageRead: false };
    const { store, source, crashBus, anrBus, mapper, anchorAt } = createFakeSource(clock, now);

    const recorder = new SessionRecorder({
      dir,
      now,
      permissions: () => perms,
      useBucketTimer: false,
      startupSettleMs: 0,
    });

    const id = recorder.startRecording(source, makeBaseMeta());

    const a1 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_HOME, { visit: 1, linkId: 1, monoNs: a1.monoNs });
    store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: a1,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'db',
            name: 'SELECT * FROM users WHERE email = "a@b.com"',
            thread: 'main',
            startNs: a1.monoNs,
            durNs: '40000000',
          },
          {
            id: 2,
            visit: 1,
            kind: 'custom',
            name: 'SELECT secret_token FROM accounts',
            thread: 'main',
            startNs: a1.monoNs,
            durNs: '20000000',
          },
          {
            id: 3,
            visit: 1,
            kind: 'api',
            name: 'POST https://user:pw?x@api.shop.test/orders/987654/items?auth=Bearer+abc',
            thread: 'main',
            startNs: a1.monoNs,
            durNs: '60000000',
          },
        ],
      },
      mapper,
    );
    crashBus.emit('crash', { ts: clock + 10, stack: ['SECRET STACK TRACE'], message: 'secret msg' });
    anrBus.emit('anr', { ts: clock + 20 });
    clock += 200;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Enabling storageRead later in the same session keeps header.privacy.storageRead=false protection intact.
    perms = { ...DEFAULT_PERMISSIONS, storageRead: true };
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.header.privacy.storageRead).toBe(false);
    expect(combined.details.length).toBeGreaterThanOrEqual(1);
    for (const detail of combined.details) {
      expect(detail.labels).toContain(DB_LABEL_HIDDEN);
      expect(detail.labels.some((l) => l.includes('SELECT'))).toBe(false);
      expect(detail.labels.some((l) => l.includes('user:pw') || l.includes('auth='))).toBe(false);
      expect(detail.labels).toContain('POST api.shop.test/orders/{id}/items');
      expect(detail.spans.find((s) => s.kind === 'db')?.labelHidden).toBe(true);
      expect(detail.spans.find((s) => s.kind === 'custom')?.labelHidden).toBeUndefined();
    }

    // Crash and ANR contain time and screen only, never stack or message text.
    expect(combined.crashes).toEqual([
      { type: 'crash', atMs: 10, screen: 'activity:com.example.shop.HomeActivity:Home' },
    ]);
    expect(combined.anrs).toEqual([
      { type: 'anr', atMs: 20, screen: 'activity:com.example.shop.HomeActivity:Home' },
    ]);
  });

  it('masks subsequent db spans immediately when storageRead is revoked mid-session', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    let perms: Permissions = { ...DEFAULT_PERMISSIONS, storageRead: true };
    const { store, source, mapper, anchorAt } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({
      dir,
      now,
      permissions: () => perms,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    const id = recorder.startRecording(source, makeBaseMeta());

    const a1 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_HOME, { visit: 1, linkId: 1, monoNs: a1.monoNs });
    store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: a1,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'db',
            name: 'SELECT * FROM catalog',
            thread: 'main',
            startNs: a1.monoNs,
            durNs: '40000000',
          },
        ],
      },
      mapper,
    );
    clock += 100;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Revoke storageRead live and record a slower visit on the same screen.
    perms = { ...DEFAULT_PERMISSIONS, storageRead: false };
    clock += 500;
    const a2 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_HOME, { visit: 2, linkId: 1, monoNs: a2.monoNs });
    store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 2,
        anchor: a2,
        dropped: 0,
        spans: [
          {
            id: 2,
            visit: 2,
            kind: 'db',
            name: 'SELECT * FROM secrets',
            thread: 'main',
            startNs: a2.monoNs,
            durNs: '90000000',
          },
        ],
      },
      mapper,
    );
    clock += 200;
    store.closeScreen(clock, anchorAt(clock).monoNs);
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    const slowest = resolveLatestDetails(combined.details).find((d) => d.slot === 'slowest');
    expect(slowest?.visitId).toBe(2);
    expect(slowest?.labels).toContain(DB_LABEL_HIDDEN);
    expect(slowest?.labels.some((l) => l.includes('secrets'))).toBe(false);
    expect(slowest?.spans[0]?.labelHidden).toBe(true);
  });

  it('recovers from a torn trailing JSONL line after a crash mid-write', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({ dir, now, useBucketTimer: false, startupSettleMs: 0 });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    for (let i = 1; i <= 3; i += 1) {
      clock += 1000;
      store.appendScreen(clock, SCREEN_HOME, { visit: i });
      clock += 300;
      store.closeScreen(clock);
    }
    await recorder.stopRecording();

    // Simulate crash mid-write on disk: reset sidecar to 'recording' and append an unterminated trailing line.
    const metaPath = path.join(dir, `${id}.meta.json`);
    const jsonlPath = path.join(dir, `${id}.jsonl`);
    const savedMeta = JSON.parse(await readFile(metaPath, 'utf8')) as RecordedSessionHeader;
    await writeFile(
      metaPath,
      `${JSON.stringify({ ...savedMeta, status: 'recording', endedAt: null })}\n`,
      'utf8',
    );
    await appendFile(jsonlPath, '{"type":"visit","visitId":4,"screenKey":"trunc', 'utf8');

    const strict = parseRecordedSessionJsonl(await readFile(jsonlPath, 'utf8'));
    expect(strict.ok).toBe(false);

    const recovery = await recoverInterruptedSessions(dir);
    expect(recovery.recoveredIds).toEqual([id!]);

    const recovered = await readAndValidateSession(dir, id!, { allowTruncatedLastLine: true });
    expect(recovered.droppedTrailingLine).toBe(true);
    expect(recovered.meta.status).toBe('interrupted');
    expect(recovered.meta.endedAt).toBeNull();
    expect(recovered.combined.visits).toHaveLength(3);
  });

  it('marks unfinished recording sessions as interrupted on startup and cleans leftover tmp files', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source } = createFakeSource(clock, now);

    // 1. Start and finish a complete session.
    const r1 = new SessionRecorder({ dir, now, useBucketTimer: false, startupSettleMs: 0 });
    const completeId = r1.startRecording(source, makeBaseMeta());
    store.appendScreen(clock, SCREEN_HOME, { visit: 1 });
    clock += 100;
    store.closeScreen(clock);
    await r1.stopRecording();

    // 2. Write an unfinished 'recording' session (with meta sidecar) + one missing meta sidecar + leftover .tmp.
    const unfinishedId = 'ses_crash_01';
    const noMetaId = 'ses_crash_nometa';
    const unfinishedHeader: RecordedSessionHeader = {
      type: 'header',
      id: unfinishedId,
      schemaVersion: 1,
      startedAt: clock + 1000,
      endedAt: null,
      status: 'recording',
      title: 'Crashed session',
      kept: false,
      app: {
        packageName: PKG,
        versionName: '1.0',
        versionCode: 1,
        debuggable: true,
        sdkVersion: null,
        sdkOptions: null,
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
      privacy: { storageRead: true, networkBodies: true },
    };
    const noMetaHeader: RecordedSessionHeader = { ...unfinishedHeader, id: noMetaId };

    await writeFile(path.join(dir, `${unfinishedId}.jsonl`), `${JSON.stringify(unfinishedHeader)}\n`, 'utf8');
    await writeFile(
      path.join(dir, `${unfinishedId}.meta.json`),
      `${JSON.stringify(unfinishedHeader)}\n`,
      'utf8',
    );
    await writeFile(path.join(dir, `${noMetaId}.jsonl`), `${JSON.stringify(noMetaHeader)}\n`, 'utf8');
    await writeFile(path.join(dir, 'leftover.meta.json.deadbeef.tmp'), 'partial', 'utf8');

    const result = await recoverInterruptedSessions(dir);
    expect(result.removedTempFiles).toBe(1);
    expect(result.recoveredIds).toEqual([unfinishedId, noMetaId]);

    const completeMeta = parseRecordedSessionHeader(
      JSON.parse(await readFile(path.join(dir, `${completeId}.meta.json`), 'utf8')),
    );
    expect(completeMeta.ok && completeMeta.value.status).toBe('complete');

    for (const recoveredId of [unfinishedId, noMetaId]) {
      const meta = parseRecordedSessionHeader(
        JSON.parse(await readFile(path.join(dir, `${recoveredId}.meta.json`), 'utf8')),
      );
      expect(meta.ok).toBe(true);
      if (meta.ok) {
        expect(meta.value.status).toBe('interrupted');
        expect(meta.value.endedAt).toBeNull();
      }
    }
  });

  it('enforces per-session bounds with R1 truncation markers and produces validator-passing files', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source, crashBus, anrBus } = createFakeSource(clock, now);

    // 1. Cap visits, buckets, screens, startups, crashes, anrs.
    const rCounts = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxVisits: 3,
      maxBuckets: 2,
      maxScreens: 2,
      maxStartups: 1,
      maxCrashes: 1,
      maxAnrs: 1,
    });
    const id1 = rCounts.startRecording(source, makeBaseMeta());

    // 2 separate launches (1 s apart) -> 1 kept + max_startups marker.
    for (let i = 1; i <= 2; i += 1) {
      store.startups.addSdkStartup({
        pid: 100,
        runId: i,
        ts: clock + i * 1_000,
        launchType: 'warm',
        classificationSource: 'sdk_lifecycle',
        activity: `${PKG}.MainActivity`,
        ttidMs: 400,
        ttfdMs: null,
        phases: [],
        milestones: [],
      });
    }

    // 2 crashes, 2 ANRs -> 1 each + markers.
    crashBus.emit('crash', { ts: clock + 5 });
    crashBus.emit('crash', { ts: clock + 6 });
    anrBus.emit('anr', { ts: clock + 7 });
    anrBus.emit('anr', { ts: clock + 8 });

    // Advance 3 buckets -> 2 kept + max_buckets marker.
    clock += 35_000;
    store.append('cpu', { ts: clock, percent: 20, percentSingleCore: 40, threads: 4 });

    // 3 distinct screens -> 3rd triggers max_screens, 4th visit on screen 1 hits max_visits.
    for (let i = 1; i <= 4; i += 1) {
      const screen: ScreenRef =
        i <= 3 ? { kind: 'activity', className: `${PKG}.S${i}`, name: `S${i}` } : SCREEN_HOME;
      store.appendScreen(clock + i * 100, screen, { visit: i });
      store.closeScreen(clock + i * 100 + 50);
    }

    await rCounts.stopRecording();
    const s1 = await readAndValidateSession(dir, id1!);
    expect(s1.combined.startups).toHaveLength(1);
    expect(s1.combined.crashes).toHaveLength(1);
    expect(s1.combined.anrs).toHaveLength(1);
    expect(s1.combined.buckets).toHaveLength(2);
    expect(s1.combined.visits.length).toBeLessThanOrEqual(3);
    const reasons1 = new Set(s1.combined.truncations.map((t) => t.reason));
    expect(reasons1.has('max_startups')).toBe(true);
    expect(reasons1.has('max_crashes')).toBe(true);
    expect(reasons1.has('max_anrs')).toBe(true);
    expect(reasons1.has('max_buckets')).toBe(true);
    expect(reasons1.has('max_screens')).toBe(true);

    // 2. Cap session byte size cleanly (including truncation marker inside budget).
    const rBytes = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxSessionBytes: 2500,
    });
    const src2 = createFakeSource(clock, now);
    const id2 = rBytes.startRecording(src2.source, makeBaseMeta());
    for (let i = 1; i <= 30; i += 1) {
      clock += 100;
      src2.store.appendScreen(clock, SCREEN_HOME, { visit: i });
      src2.store.closeScreen(clock + 50);
    }
    await rBytes.stopRecording();
    const fileSize = (await stat(path.join(dir, `${id2}.jsonl`))).size;
    expect(fileSize).toBeLessThanOrEqual(2500);
    const s2 = await readAndValidateSession(dir, id2!);
    expect(s2.combined.truncations.some((t) => t.reason === 'max_session_bytes')).toBe(true);
  });

  it('evicts oldest unkept sessions first, preserves kept ones, and stops with visible notice when kept fill the store', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const notices: RecorderNotice[] = [];

    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxStoredSessions: 3,
      onNotice: (n) => notices.push(n),
    });

    const recordOne = async (kept: boolean): Promise<string> => {
      clock += 5000;
      const { store, source } = createFakeSource(clock, now);
      const id = recorder.startRecording(source, makeBaseMeta());
      expect(id).not.toBeNull();
      store.appendScreen(clock + 10, SCREEN_HOME, { visit: 1 });
      clock += 100;
      store.closeScreen(clock);
      await recorder.stopRecording();
      if (kept) {
        const metaPath = path.join(dir, `${id}.meta.json`);
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RecordedSessionHeader;
        await writeFile(metaPath, `${JSON.stringify({ ...meta, kept: true })}\n`, 'utf8');
      }
      return id!;
    };

    const keptOldest = await recordOne(true);
    const unkeptOld = await recordOne(false);
    const keptMid = await recordOne(true);

    // 4th session should evict `unkeptOld` (never `keptOldest`).
    const fourth = await recordOne(true);
    expect(await readAndValidateSession(dir, keptOldest)).toBeDefined();
    expect(await readAndValidateSession(dir, keptMid)).toBeDefined();
    expect(await readAndValidateSession(dir, fourth)).toBeDefined();
    await expect(stat(path.join(dir, `${unkeptOld}.jsonl`))).rejects.toThrow();

    // Now all 3 slots are kept! 5th session must stop recording and surface a visible notice.
    const { store: s5, source: src5 } = createFakeSource(clock + 5000, now);
    const id5 = recorder.startRecording(src5, makeBaseMeta());
    s5.appendScreen(clock + 5010, SCREEN_HOME, { visit: 1 });
    await recorder.flush();
    await recorder.stopRecording();

    expect(recorder.status().recording).toBe(false);
    expect(recorder.status().notice?.code).toBe('reports_store_full');
    expect(notices.some((n) => n.code === 'reports_store_full')).toBe(true);
    await expect(stat(path.join(dir, `${id5}.jsonl`))).rejects.toThrow();
    // All 3 kept sessions remain untouched.
    expect(await readAndValidateSession(dir, keptOldest)).toBeDefined();
    expect(await readAndValidateSession(dir, keptMid)).toBeDefined();
    expect(await readAndValidateSession(dir, fourth)).toBeDefined();
  });

  it('evicts the oldest unkept session strictly before newer unkept ones (kills M1b)', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;

    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxStoredSessions: 4,
    });

    const recordAt = async (startedAt: number, kept: boolean): Promise<string> => {
      clock = startedAt;
      const { store, source } = createFakeSource(startedAt, now);
      const id = recorder.startRecording(source, makeBaseMeta());
      store.appendScreen(startedAt + 10, SCREEN_HOME, { visit: 1 });
      clock = startedAt + 100;
      store.closeScreen(clock);
      await recorder.stopRecording();
      if (kept) {
        const metaPath = path.join(dir, `${id}.meta.json`);
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RecordedSessionHeader;
        await writeFile(metaPath, `${JSON.stringify({ ...meta, kept: true })}\n`, 'utf8');
      }
      return id!;
    };

    const kept0 = await recordAt(1_765_620_001_000, true);
    const unkeptOldest = await recordAt(1_765_620_002_000, false);
    const unkeptMiddle = await recordAt(1_765_620_003_000, false);
    const unkeptNewest = await recordAt(1_765_620_004_000, false);

    const fifth = await recordAt(1_765_620_005_000, false);
    await expect(stat(path.join(dir, `${unkeptOldest}.jsonl`))).rejects.toThrow();
    expect(await readAndValidateSession(dir, kept0)).toBeDefined();
    expect(await readAndValidateSession(dir, unkeptMiddle)).toBeDefined();
    expect(await readAndValidateSession(dir, unkeptNewest)).toBeDefined();
    expect(await readAndValidateSession(dir, fifth)).toBeDefined();
  });

  it('evicts unkept sessions and stops mid-session with marker + notice when kept sessions fill maxStoreBytes', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const notices: RecorderNotice[] = [];

    // Pre-populate 2 kept sessions totaling ~2400 bytes against a 3200-byte store cap.
    const preRecorder = new SessionRecorder({ dir, now, useBucketTimer: false, startupSettleMs: 0 });
    for (const keptIdSuffix of ['k1', 'k2']) {
      clock += 2000;
      const { store, source } = createFakeSource(clock, now);
      const id = preRecorder.startRecording(source, makeBaseMeta());
      for (let i = 1; i <= 4; i += 1) {
        store.appendScreen(clock + i * 10, SCREEN_HOME, { visit: i });
        store.closeScreen(clock + i * 10 + 5);
      }
      await preRecorder.stopRecording();
      const metaPath = path.join(dir, `${id}.meta.json`);
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RecordedSessionHeader;
      await writeFile(
        metaPath,
        `${JSON.stringify({ ...meta, kept: true, title: `Kept ${keptIdSuffix}` })}\n`,
      );
    }

    const existingSize = await (async () => {
      const files = await Promise.all(
        (await import('node:fs/promises').then((fs) => fs.readdir(dir))).map((f) =>
          stat(path.join(dir, f)).then((s) => s.size),
        ),
      );
      return files.reduce((a, b) => a + b, 0);
    })();

    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxStoreBytes: existingSize + 1800,
      onNotice: (n) => notices.push(n),
    });

    clock += 2000;
    const { store, source } = createFakeSource(clock, now);
    const activeId = recorder.startRecording(source, makeBaseMeta());
    for (let i = 1; i <= 40; i += 1) {
      clock += 100;
      store.appendScreen(clock, SCREEN_HOME, { visit: i });
      store.closeScreen(clock + 50);
    }
    await recorder.flush();
    await recorder.stopRecording();

    expect(notices.some((n) => n.code === 'reports_store_full')).toBe(true);
    const validated = await readAndValidateSession(dir, activeId!);
    expect(validated.combined.truncations.some((t) => t.reason === 'store_full_kept_sessions')).toBe(true);
  });

  it('isolates write and queue errors without throwing into profiling stores', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const parentFile = path.join(await makeTempDir(), 'not-a-directory');
    await writeFile(parentFile, 'occupied', 'utf8');

    const notices: RecorderNotice[] = [];
    const clock = 1_765_620_000_000;
    const { store, source } = createFakeSource(clock, () => clock);

    const recorder = new SessionRecorder({
      dir: parentFile,
      now: () => clock,
      useBucketTimer: false,
      onNotice: (n) => notices.push(n),
    });

    expect(() => recorder.startRecording(source, makeBaseMeta())).not.toThrow();
    expect(() => {
      store.appendScreen(clock + 10, SCREEN_HOME, { visit: 1 });
      store.closeScreen(clock + 50);
    }).not.toThrow();
    await recorder.stopRecording();

    expect(notices.some((n) => n.code === 'reports_write_error')).toBe(true);
    expect(recorder.status().notice?.code).toBe('reports_write_error');
  });

  it('caps detail spans, methodStats rows, and write queue cleanly while keeping R1 files valid', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    const id = recorder.startRecording(source, makeBaseMeta());

    const anchor = anchorAt(clock);
    store.appendScreen(clock, SCREEN_HOME, { visit: 1, linkId: 1, monoNs: anchor.monoNs });

    // > 1500 spans in one visit -> capped to 1500 + max_detail_spans marker.
    const manySpans: SdkSpan[] = Array.from({ length: 1600 }, (_, i) => ({
      id: i + 1,
      visit: 1,
      kind: 'method' as const,
      name: `fn_${i}`,
      lib: PKG,
      thread: 'main' as const,
      startNs: anchor.monoNs,
      durNs: String((i + 1) * 100_000),
    }));
    store.spans.addBatch(1, { type: 'spans', seq: 1, anchor, dropped: 0, spans: manySpans }, mapper);

    // 250 methodStats rows -> MethodStatsStore caps to 200 (truncated: true) and detail stays valid.
    store.methodStats.upsert(1, {
      type: 'methodStats',
      visit: 1,
      truncated: false,
      calls: 250,
      rows: Array.from({ length: 205 }, (_, i) => ({
        lib: PKG,
        method: `m_${i}`,
        count: 1,
        totalNs: String((i + 1) * 1000),
        maxNs: String((i + 1) * 1000),
      })),
    });

    clock += 400;
    store.closeScreen(clock, anchorAt(clock).monoNs);
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.details[0]?.spans).toHaveLength(1500);
    expect(combined.details[0]?.spansTruncated).toBe(true);
    expect(combined.truncations.some((t) => t.reason === 'max_detail_spans' && t.dropped === 100)).toBe(true);

    // Bounded write queue drops excess lines, rate-limits notices (1 per condition), and writes an aggregated marker.
    const notices: RecorderNotice[] = [];
    const qDir = await makeTempDir();
    const qSrc = createFakeSource(clock + 5000, now);
    const smallQueueRecorder = new SessionRecorder({
      dir: qDir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxQueueEntries: 4,
      onNotice: (n) => notices.push(n),
    });
    const qId = smallQueueRecorder.startRecording(qSrc.source, makeBaseMeta());
    for (let i = 1; i <= 15; i += 1) {
      qSrc.store.appendScreen(clock + 5000 + i * 10, SCREEN_HOME, { visit: i });
      qSrc.store.closeScreen(clock + 5000 + i * 10 + 5);
    }
    await smallQueueRecorder.stopRecording();

    const writeNotices = notices.filter((n) => n.code === 'reports_write_error');
    expect(writeNotices).toHaveLength(1);
    expect(smallQueueRecorder.status().notice?.code).toBe('reports_write_error');

    const qValidated = await readAndValidateSession(qDir, qId!);
    const overflowMarker = qValidated.combined.truncations.find((t) => t.reason === 'write_queue_overflow');
    expect(overflowMarker).toBeDefined();
    expect(overflowMarker?.limit).toBe(4);
    expect(overflowMarker?.limitKind).toBe('count');
    expect(overflowMarker?.dropped).toBeGreaterThanOrEqual(1);

    // Starting a new healthy session clears the prior sticky overflow notice (one closed visit emits
    // up to 3 synchronous records: visit + slowest detail + median alias, fitting below limit 4).
    const nextSrc = createFakeSource(clock + 20_000, now);
    const nextId = smallQueueRecorder.startRecording(nextSrc.source, makeBaseMeta());
    nextSrc.store.appendScreen(clock + 20_010, SCREEN_HOME, { visit: 1 });
    nextSrc.store.closeScreen(clock + 20_050);
    await smallQueueRecorder.stopRecording();
    expect(smallQueueRecorder.status().notice).toBeNull();
    expect(await readAndValidateSession(qDir, nextId!)).toBeDefined();
  });

  it('emits an aggregated max_line_bytes truncation marker when serialized records exceed maxLineBytes', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxLineBytes: 120,
    });
    const id = recorder.startRecording(source, makeBaseMeta());

    for (let i = 1; i <= 3; i += 1) {
      clock += 200;
      store.appendScreen(clock, SCREEN_HOME, { visit: i });
      clock += 50;
      store.closeScreen(clock);
    }
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.visits).toHaveLength(0);
    const lineMarker = combined.truncations.find((t) => t.reason === 'max_line_bytes');
    expect(lineMarker).toBeDefined();
    expect(lineMarker?.limit).toBe(120);
    expect(lineMarker?.limitKind).toBe('bytes');
    expect(lineMarker?.dropped).toBe(3);
  });

  it('caps detail bytes via sub-budget so improving details do not starve visits or buckets', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, now);

    // 120 KB session budget -> automatic 60 KB detail sub-budget reserves room for all visits and buckets.
    const recorder = new SessionRecorder({
      dir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
      maxSessionBytes: 120_000,
    });
    const id = recorder.startRecording(source, makeBaseMeta());

    const screens = Array.from({ length: 5 }, (_, idx) => ({
      kind: 'activity' as const,
      className: `${PKG}.DetailScreen${idx}Activity`,
      name: `DetailScreen${idx}`,
    }));

    let spanId = 1;
    let seq = 1;
    // 125 visits across 5 screens with steadily increasing durations so slowest keeps updating.
    for (let v = 0; v < 125; v += 1) {
      const enterTs = v === 0 ? clock : clock + 100;
      const durMs = 100 + v * 30;
      const exitTs = enterTs + durMs;
      clock = enterTs;
      const anchor = anchorAt(enterTs);
      store.appendScreen(enterTs, screens[v % screens.length]!, {
        visit: v + 1,
        linkId: 1,
        monoNs: anchor.monoNs,
        approximate: false,
      });

      const spans: SdkSpan[] = Array.from({ length: 60 }, (_, s) => ({
        id: spanId++,
        visit: v + 1,
        kind: 'custom' as const,
        name: `long_operation_${v}_${s}_with_distinct_label`,
        lib: PKG,
        thread: 'main' as const,
        startNs: (BigInt(anchor.monoNs) + BigInt(s * 500_000)).toString(),
        durNs: '400000',
      }));
      store.spans.addBatch(1, { type: 'spans', seq: seq++, anchor, dropped: 0, spans }, mapper);

      clock = exitTs;
      store.closeScreen(exitTs, anchorAt(exitTs).monoNs);
    }

    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.truncations.some((t) => t.reason === 'max_detail_bytes')).toBe(true);
    expect(combined.truncations.some((t) => t.reason === 'max_session_bytes')).toBe(false);
    expect(combined.visits).toHaveLength(125);
    expect(combined.buckets.length).toBeGreaterThan(0);
  });

  it('stops active recording immediately when disabled live via setEnabled(false) (kills M6)', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const now = () => clock;
    const { store, source } = createFakeSource(clock, now);
    const recorder = new SessionRecorder({ dir, now, useBucketTimer: false, startupSettleMs: 0 });
    const settings = new RecorderSettings(
      { enabled: true },
      { changed: (value) => recorder.setEnabled(value.enabled) },
    );

    const id = recorder.startRecording(source, makeBaseMeta());
    expect(recorder.status().recording).toBe(true);

    clock += 1000;
    store.appendScreen(clock, SCREEN_HOME, { visit: 1 });
    clock += 100;
    store.closeScreen(clock);

    // Disable live via RecorderSettings -> stops active recording synchronously and ignores subsequent visits.
    await settings.setEnabled(false);
    expect(recorder.status()).toMatchObject({
      enabled: false,
      recording: false,
      activeSessionId: null,
    });

    clock += 1000;
    store.appendScreen(clock, SCREEN_CART, { visit: 2 });
    clock += 100;
    store.closeScreen(clock);
    await recorder.flush();

    const { meta, combined } = await readAndValidateSession(dir, id!);
    expect(meta.status).toBe('complete');
    expect(combined.visits).toHaveLength(1);
    expect(combined.visits[0]?.visitId).toBe(1);
  });

  it('persists RecorderSettings per port and skips recording when disabled', async () => {
    const stateDir = await makeTempDir();
    const env = { LIONSCOPE_STATE_DIR: stateDir };
    expect(defaultReportsSessionsDir(env)).toBe(path.join(stateDir, 'reports', 'sessions'));

    const settingsIo = recorderSettings(18701, env);
    expect(await settingsIo.load()).toEqual(DEFAULT_RECORDER_SETTINGS);

    const controller = new RecorderSettings(await settingsIo.load(), {
      save: (v) => settingsIo.save(v),
      changed: () => undefined,
    });
    await controller.setEnabled(false);
    expect(await settingsIo.load()).toEqual({ enabled: false });
    if (process.platform !== 'win32') {
      expect((await stat(path.join(stateDir, '18701.recorder.json'))).mode & 0o777).toBe(0o600);
    }

    await writeFile(path.join(stateDir, '18701.recorder.json'), '{"bad":true}', 'utf8');
    await expect(settingsIo.load()).rejects.toThrow('Cannot read recorder settings');

    const clock = 1_765_620_000_000;
    const { store, source } = createFakeSource(clock, () => clock);
    const sessionsDir = defaultReportsSessionsDir(env);
    const recorder = new SessionRecorder({ dir: sessionsDir, enabled: false, useBucketTimer: false });
    expect(recorder.startRecording(source, makeBaseMeta())).toBeNull();
    store.appendScreen(clock + 10, SCREEN_HOME, { visit: 1 });
    store.closeScreen(clock + 50);
    await recorder.stopRecording();
    await expect(stat(sessionsDir)).rejects.toThrow();
  });

  it('awaits in-flight finalizations when flush() or stopRecording() runs after fire-and-forget stop', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_620_000_000;
    const { store, source } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
    });

    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    clock += 1000;
    store.appendScreen(clock, SCREEN_HOME, { visit: 1 });
    clock += 50;
    store.closeScreen(clock);

    // Simulate SessionManager's fire-and-forget stop hook followed immediately by flush().
    void recorder.stopRecording();
    await recorder.flush();

    const { meta, combined } = await readAndValidateSession(dir, id!);
    expect(meta.status).toBe('complete');
    expect(meta.endedAt).not.toBeNull();
    expect(combined.visits).toHaveLength(1);
  });

  it('cleans up listeners, timers, and open files when startRecording fails partway', async () => {
    const startClock = 1_765_620_000_000;
    const now = () => startClock;

    const makeTrackedSource = (opts: { throwOnFrames?: boolean } = {}) => {
      const base = createFakeSource(startClock, now);
      const unsubSpies: ReturnType<typeof vi.fn<() => void>>[] = [];
      const wrapUnsub = (realUnsub: () => void) => {
        const spy = vi.fn(() => realUnsub());
        unsubSpies.push(spy);
        return spy;
      };

      // Pre-populate an incomplete startup run so startRecording schedules a settle timer.
      base.store.startups.addSdkStartup({
        pid: 1200,
        runId: 1,
        ts: startClock,
        launchType: 'cold',
        classificationSource: 'application_start_info',
        activity: SCREEN_HOME.className,
        ttidMs: 420,
        ttfdMs: null,
        phases: [],
        milestones: [],
      });

      const trackedSource: RecorderSessionSource = {
        ...base.source,
        visits: {
          subscribeClosed: (listener) => wrapUnsub(base.source.visits.subscribeClosed(listener)),
          currentOpen: () => base.source.visits.currentOpen(),
        },
        spans: {
          forVisit: (visitId) => base.source.spans.forVisit(visitId),
          subscribeBatch: (listener) => wrapUnsub(base.source.spans.subscribeBatch!(listener)),
        },
        methodStats: {
          getByVisitId: (visitId) => base.source.methodStats!.getByVisitId(visitId),
          subscribe: (listener) => wrapUnsub(base.source.methodStats!.subscribe!(listener)),
        },
        startups: {
          list: () => base.source.startups!.list(),
          subscribe: (listener) => wrapUnsub(base.source.startups!.subscribe(listener)),
        },
        subscribeStream: (stream, listener) => {
          if (opts.throwOnFrames && stream === 'frames') {
            throw new Error('stream attach boom');
          }
          return wrapUnsub(base.source.subscribeStream(stream, listener));
        },
        subscribeCrash: (listener) => wrapUnsub(base.source.subscribeCrash!(listener)),
        subscribeAnr: (listener) => wrapUnsub(base.source.subscribeAnr!(listener)),
      };

      return { ...base, trackedSource, unsubSpies };
    };

    // (a) Synchronous failure mid-subscribeSources unsubscribes earlier listeners and clears startup timers.
    const dirA = await makeTempDir();
    const noticesA: RecorderNotice[] = [];
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const recorderA = new SessionRecorder({
      dir: dirA,
      now,
      useBucketTimer: false,
      startupSettleMs: 5_000,
      onNotice: (n) => noticesA.push(n),
    });
    const srcA = makeTrackedSource({ throwOnFrames: true });
    expect(recorderA.startRecording(srcA.trackedSource, makeBaseMeta())).toBeNull();
    expect(srcA.unsubSpies.length).toBeGreaterThanOrEqual(6);
    for (const spy of srcA.unsubSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(recorderA.status()).toMatchObject({
      enabled: true,
      recording: false,
      activeSessionId: null,
      notice: { code: 'reports_write_error' },
    });
    expect(recorderA.diagnostics()).toEqual({
      openVisitSpanBuckets: 0,
      closedGraceEntries: 0,
      pendingWorkCount: 0,
    });
    // Subsequent store events do not leak into the failed recorder, and a healthy start works cleanly.
    srcA.store.appendScreen(startClock + 10, SCREEN_HOME, { visit: 1 });
    srcA.store.closeScreen(startClock + 50);
    const cleanSource = createFakeSource(startClock + 1000, () => startClock + 1000);
    const cleanId = recorderA.startRecording(cleanSource.source, makeBaseMeta());
    expect(cleanId).not.toBeNull();
    cleanSource.store.appendScreen(startClock + 1010, SCREEN_HOME, { visit: 1 });
    cleanSource.store.closeScreen(startClock + 1050);
    await recorderA.stopRecording();
    expect(recorderA.status().notice).toBeNull();
    expect((await readAndValidateSession(dirA, cleanId!)).combined.visits).toHaveLength(1);

    // (b) Synchronous failure after bucketTimer creation clears the interval timer too.
    const dirB = await makeTempDir();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    vi.spyOn(SessionWriter.prototype, 'startDiskSession').mockImplementationOnce(() => {
      throw new Error('disk start boom');
    });
    const recorderB = new SessionRecorder({
      dir: dirB,
      now,
      useBucketTimer: true,
      bucketIntervalMs: 1_000,
      startupSettleMs: 5_000,
    });
    const srcB = makeTrackedSource();
    expect(recorderB.startRecording(srcB.trackedSource, makeBaseMeta())).toBeNull();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    for (const spy of srcB.unsubSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    expect(recorderB.status()).toMatchObject({
      recording: false,
      activeSessionId: null,
      notice: { code: 'reports_write_error' },
    });
    await recorderB.close();

    // (c) Asynchronous failure after openExclusiveJsonlFile opens the JSONL handle closes handle & cleans up.
    const dirC = await makeTempDir();
    const recorderC = new SessionRecorder({
      dir: dirC,
      now,
      useBucketTimer: true,
      bucketIntervalMs: 1_000,
      startupSettleMs: 5_000,
    });
    const srcC = makeTrackedSource();
    const idC = recorderC.startRecording(srcC.trackedSource, makeBaseMeta());
    expect(idC).not.toBeNull();
    // Create a directory at `<id>.meta.json` so initializeRecording opens & writes the JSONL handle,
    // then fails with EISDIR when atomically renaming the sidecar metadata file.
    mkdirSync(path.join(dirC, `${idC}.meta.json`), { recursive: true });
    await recorderC.flush();

    expect((await stat(path.join(dirC, `${idC}.jsonl`))).isFile()).toBe(true);
    for (const spy of srcC.unsubSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    expect(recorderC.status()).toMatchObject({
      recording: false,
      activeSessionId: null,
      notice: { code: 'reports_write_error' },
    });
    await recorderC.close();
  });

  it('tracks step-less and force-stopped visits in detail slots with plain noStepsReason', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_760_000_000;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 5_000,
    });

    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    // Visit 1: 2 s with a recorded span (becomes median).
    const a1 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_HOME, { visit: 1, linkId: 1, monoNs: a1.monoNs, approximate: false });
    store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: a1,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'lifecycle',
            name: 'HomeActivity.onCreate',
            lib: 'app',
            thread: 'main',
            startNs: a1.monoNs,
            durNs: '2000000000',
          },
        ],
      },
      mapper,
    );
    clock += 2_000;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Visit 2: 30 s ended by app stop with zero spans and null methodStats, plus a frame sample giving it a
    // ready time slower than Visit 1's 2 s (must become slowest in both Screens and Show details).
    clock += 500;
    const visit2Start = clock;
    const a2 = anchorAt(visit2Start);
    store.appendScreen(visit2Start, SCREEN_HOME, {
      visit: 2,
      linkId: 1,
      monoNs: a2.monoNs,
      approximate: false,
    });
    store.append('frames', {
      ts: visit2Start + 3_500,
      frameCount: 4,
      jankCount: 0,
      slowCount: 0,
      fps: 60,
      p50Ms: 8,
      p90Ms: 16,
      p99Ms: 16,
      maxMs: 16,
      frameIntervalMs: 16.67,
      frameIntervalSource: 'reported',
      durationsMs: [8, 10, 12, 16],
      source: 'sdk',
    });
    clock += 30_000;
    (store.closeScreen as (end: number, endMonoNs?: string | null, reason?: string) => void)(
      clock,
      anchorAt(clock).monoNs,
      'app_stopped',
    );

    // Separate screen with NO timed visits: falls back to open duration (`session_stopped` vs `no_steps_recorded`).
    clock += 500;
    const a3 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_CART, { visit: 3, linkId: 1, monoNs: a3.monoNs, approximate: false });
    clock += 200;
    store.closeScreen(clock, anchorAt(clock).monoNs);
    clock += 500;
    const a4 = anchorAt(clock);
    store.appendScreen(clock, SCREEN_CART, { visit: 4, linkId: 1, monoNs: a4.monoNs, approximate: false });
    clock += 4_000;
    (store.closeScreen as (end: number, endMonoNs?: string | null, reason?: string) => void)(
      clock,
      anchorAt(clock).monoNs,
      'session_stopped',
    );

    await recorder.stopRecording();
    const { combined } = await readAndValidateSession(dir, id!);
    const analysis = analyzeRecordedSession(combined);
    const homeScreen = analysis.screens.find((s) => s.screenKey.endsWith('.HomeActivity:Home'));
    const cartScreen = analysis.screens.find((s) => s.screenKey.endsWith('.CartFragment:Cart'));
    expect(homeScreen?.slowestTimeToReadyMs).toBe(3_500);
    expect(homeScreen?.detailVisitIds).toEqual({ slowest: 2, median: 1 });
    expect(cartScreen?.slowestTimeToReadyMs).toBeNull();
    expect(cartScreen?.detailVisitIds).toEqual({ slowest: 4, median: 3 });

    const homeDetails = combined.details.filter((d) => d.screenKey.endsWith('.HomeActivity:Home'));
    const homeSlowest = homeDetails.find((d) => d.slot === 'slowest') as
      (RecordedSessionV1['details'][number] & { noStepsReason?: string }) | undefined;
    const homeMedian = homeDetails.find((d) => d.slot === 'median');
    expect(homeSlowest?.visitId).toBe(2);
    expect(homeSlowest?.spans).toEqual([]);
    expect(homeSlowest?.noStepsReason).toBe('app_stopped');
    expect(homeMedian?.visitId).toBe(1);

    const cartDetails = combined.details.filter((d) => d.screenKey.endsWith('.CartFragment:Cart'));
    const cartMedian = cartDetails.find((d) => d.slot === 'median') as
      (RecordedSessionV1['details'][number] & { noStepsReason?: string }) | undefined;
    const cartSlowest = cartDetails.find((d) => d.slot === 'slowest') as
      (RecordedSessionV1['details'][number] & { noStepsReason?: string }) | undefined;
    expect(cartMedian?.visitId).toBe(3);
    expect(cartMedian?.noStepsReason).toBe('no_steps_recorded');
    expect(cartSlowest?.visitId).toBe(4);
    expect(cartSlowest?.noStepsReason).toBe('session_stopped');
    await recorder.close();
  });

  it('ranks Show details slots by timeToReadyMs among timed visits even when an untimed visit is longer', async () => {
    // Pure tracker transition: untimed fallback slots are replaced once a timed visit arrives,
    // and later untimed visits do not enter `scores` or displace timed slots.
    const tracker: ScreenDetailTracker = { hasTimedVisit: false, scores: [], slowest: null, median: null };
    expect(selectDetailSlotsForRecordedVisit(tracker, 1, null, 30_000)).toEqual(['slowest', 'median']);
    expect(tracker.hasTimedVisit).toBe(false);
    expect(selectDetailSlotsForRecordedVisit(tracker, 2, 300, 400)).toEqual(['slowest', 'median']);
    expect(tracker.hasTimedVisit).toBe(true);
    expect(selectDetailSlotsForRecordedVisit(tracker, 3, 400, 500)).toEqual(['slowest']);
    expect(selectDetailSlotsForRecordedVisit(tracker, 4, 500, 600)).toEqual(['slowest']);
    expect(selectDetailSlotsForRecordedVisit(tracker, 5, null, 60_000)).toEqual([]);
    expect(tracker.scores).toEqual([300, 400, 500]);
    expect(tracker.slowest?.visitId).toBe(4);

    // End-to-end SessionRecorder: both "timed then untimed 30 s" (Home) and
    // "untimed 30 s first then timed" (Catalog) match `Screens` slowest & median.
    const dir = await makeTempDir();
    let clock = 1_765_765_000_000;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 0,
    });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    let nextSpanSeq = 1;
    const addTimedVisit = (visitId: number, screen: ScreenRef, readyMs: number) => {
      const a = anchorAt(clock);
      store.appendScreen(clock, screen, { visit: visitId, linkId: 1, monoNs: a.monoNs, approximate: false });
      store.spans.addBatch(
        1,
        {
          type: 'spans',
          seq: nextSpanSeq++,
          anchor: a,
          dropped: 0,
          spans: [
            {
              id: visitId * 10,
              visit: visitId,
              kind: 'api',
              name: `GET https://api.example.com/v1/items/${visitId}`,
              lib: 'app',
              thread: 'main',
              startNs: a.monoNs,
              durNs: String(readyMs * 1_000_000),
            },
          ],
        },
        mapper,
      );
      clock += readyMs + 50;
      store.closeScreen(clock, anchorAt(clock).monoNs);
      clock += 200;
    };

    const addUntimedLongVisit = (visitId: number, screen: ScreenRef, openDurationMs: number) => {
      const a = anchorAt(clock);
      store.appendScreen(clock, screen, { visit: visitId, linkId: 1, monoNs: a.monoNs, approximate: false });
      clock += openDurationMs;
      store.closeScreen(clock, anchorAt(clock).monoNs);
      clock += 200;
    };

    // Home: 300, 400, 500 ms timed visits then untimed 30 s visit.
    addTimedVisit(1, SCREEN_HOME, 300);
    addTimedVisit(2, SCREEN_HOME, 400);
    addTimedVisit(3, SCREEN_HOME, 500);
    addUntimedLongVisit(4, SCREEN_HOME, 30_000);

    // Catalog: untimed 30 s visit first, then 300, 400, 500 ms timed visits.
    addUntimedLongVisit(5, SCREEN_CATALOG, 30_000);
    addTimedVisit(6, SCREEN_CATALOG, 300);
    addTimedVisit(7, SCREEN_CATALOG, 400);
    addTimedVisit(8, SCREEN_CATALOG, 500);

    await recorder.stopRecording();
    const { combined } = await readAndValidateSession(dir, id!);
    const analyzed = analyzeRecordedSession(combined);

    const homeAnalysis = analyzed.screens.find((s) => s.screenKey.endsWith('.HomeActivity:Home'));
    expect(homeAnalysis?.slowestTimeToReadyMs).toBe(500);
    expect(homeAnalysis?.medianTimeToReadyMs).toBe(400);
    expect(homeAnalysis?.detailVisitIds).toEqual({ slowest: 3, median: 2 });

    const catalogAnalysis = analyzed.screens.find((s) => s.screenKey.endsWith('.CatalogActivity:Catalog'));
    expect(catalogAnalysis?.slowestTimeToReadyMs).toBe(500);
    expect(catalogAnalysis?.medianTimeToReadyMs).toBe(400);
    expect(catalogAnalysis?.detailVisitIds).toEqual({ slowest: 8, median: 7 });

    const rawHomeDetails = combined.details.filter((d) => d.screenKey.endsWith('.HomeActivity:Home'));
    expect(rawHomeDetails.find((d) => d.slot === 'slowest')?.visitId).toBe(3);
    expect(rawHomeDetails.find((d) => d.slot === 'median')?.visitId).toBe(2);
    const rawCatalogDetails = combined.details.filter((d) =>
      d.screenKey.endsWith('.CatalogActivity:Catalog'),
    );
    expect(rawCatalogDetails.find((d) => d.slot === 'slowest')?.visitId).toBe(8);
    expect(rawCatalogDetails.find((d) => d.slot === 'median')?.visitId).toBe(7);
    await recorder.close();
  });

  it('keeps initial median alias on an exact 2-visit tie and resolves true median in [276, 249.5, 49, 2139, 288]', async () => {
    const tracker: ScreenDetailTracker = { hasTimedVisit: true, scores: [], slowest: null, median: null };
    expect(selectDetailSlotsForVisit(tracker, 1, 276)).toEqual(['slowest', 'median']);
    expect(selectDetailSlotsForVisit(tracker, 2, 249.5)).toEqual([]);
    expect(selectDetailSlotsForVisit(tracker, 3, 49)).toEqual([]);
    expect(selectDetailSlotsForVisit(tracker, 4, 2139)).toEqual(['slowest']);
    expect(selectDetailSlotsForVisit(tracker, 5, 288)).toEqual([]);
    expect(tracker.slowest?.visitId).toBe(4);
    expect(tracker.median?.visitId).toBe(1);

    const dir = await makeTempDir();
    let clock = 1_765_770_000_000;
    const { store, source, mapper, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    const readyTimes = [276, 249.5, 49, 2139, 288];
    for (let i = 0; i < readyTimes.length; i += 1) {
      const visitNum = i + 1;
      const readyMs = readyTimes[i]!;
      const enterAnchor = anchorAt(clock);
      store.appendScreen(clock, SCREEN_HOME, {
        visit: visitNum,
        linkId: 1,
        monoNs: enterAnchor.monoNs,
        approximate: false,
      });
      store.spans.addBatch(
        1,
        {
          type: 'spans',
          seq: visitNum,
          anchor: enterAnchor,
          dropped: 0,
          spans: [
            {
              id: visitNum * 10,
              visit: visitNum,
              kind: 'api',
              name: `GET https://api.example.com/step/${visitNum}`,
              lib: 'app',
              thread: 'main',
              startNs: enterAnchor.monoNs,
              durNs: String(Math.round(readyMs * 1_000_000)),
            },
          ],
        },
        mapper,
      );
      clock += Math.ceil(readyMs) + 40;
      store.closeScreen(clock, anchorAt(clock).monoNs);
      clock += 200;
    }

    await recorder.stopRecording();
    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.details.find((d) => d.slot === 'slowest')?.visitId).toBe(4);
    expect(combined.details.find((d) => d.slot === 'median')?.visitId).toBe(1);
    await recorder.close();
  });

  it('collects delayed frames and sdk_breakdown samples on grace release for short visits while bounding sample memory', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_780_000_000;
    const { store, source, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 80,
    });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    // Short 650 ms visit closes before SDK frames/breakdown buckets finish flushing.
    const t0 = clock;
    store.appendScreen(t0, SCREEN_CART, {
      visit: 1,
      linkId: 1,
      monoNs: anchorAt(t0).monoNs,
      approximate: false,
    });
    clock = t0 + 650;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Samples stamped inside [t0, t0 + 650] arrive AFTER closeScreen, within grace.
    clock = t0 + 700;
    store.append('frames', {
      ts: t0 + 500,
      frameCount: 12,
      jankCount: 1,
      slowCount: 2,
      fps: 60,
      p50Ms: 8,
      p90Ms: 22,
      p99Ms: 30,
      maxMs: 32,
      frameIntervalMs: 16.67,
      frameIntervalSource: 'reported',
      durationsMs: [8, 22, 32],
      source: 'sdk',
    });
    store.append('breakdown', {
      ts: t0 + 480,
      screen: 'Cart',
      frameCount: 12,
      jankCount: 1,
      slowCount: 2,
      meanStageMs: {
        input: 1,
        animation: 2,
        layout: 4,
        draw: 5,
        sync: 1,
        command: 1,
        swap: 1,
        delay: 0,
        gpu: 1,
      },
      p90TotalMs: 22,
      maxTotalMs: 32,
      frameIntervalMs: 16.67,
    });
    clock = t0 + 800;

    await new Promise((resolve) => setTimeout(resolve, 120));
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.visits).toHaveLength(1);
    const v = combined.visits[0]!;
    expect(v.frames).toEqual({ total: 12, late: 1, frozen: 0 });
    expect(v.timeToReadyMs).toBe(480);
    expect(v.timeToReadyConfidence).toBe('approximate');

    // Screen matching in sdk_breakdown fallback ignores another screen's breakdown sample.
    const cartVisit = store.visits.list()[0]!;
    const breakdownSamples: FrameBreakdownSample[] = [
      {
        ts: t0 + 300,
        screen: 'Home',
        frameCount: 5,
        jankCount: 0,
        slowCount: 0,
        meanStageMs: {
          input: 0,
          animation: 0,
          layout: 0,
          draw: 0,
          sync: 0,
          command: 0,
          swap: 0,
          delay: 0,
          gpu: 0,
        },
        p90TotalMs: 18,
        maxTotalMs: 18,
        frameIntervalMs: 16.67,
      },
      {
        ts: t0 + 450,
        screen: 'Cart',
        frameCount: 5,
        jankCount: 0,
        slowCount: 0,
        meanStageMs: {
          input: 0,
          animation: 0,
          layout: 0,
          draw: 0,
          sync: 0,
          command: 0,
          swap: 0,
          delay: 0,
          gpu: 0,
        },
        p90TotalMs: 18,
        maxTotalMs: 18,
        frameIntervalMs: 16.67,
      },
    ];
    const matchingBreakdownReady = computeVisitTimeToReady(cartVisit, [], [], [], [], [], breakdownSamples);
    expect(matchingBreakdownReady).toEqual({ ms: 450, confidence: 'approximate' });

    // Bounded sample window check: rings never retain > MAX_RECENT_SAMPLES entries and empty when settled.
    const windows = createSampleWindows();
    const dummyBucket = createBucketAccumulator();
    for (let i = 0; i < MAX_RECENT_SAMPLES + 50; i += 1) {
      applyFrameSample(dummyBucket, windows, {
        ts: t0 + i,
        frameCount: 1,
        jankCount: 0,
        slowCount: 0,
        fps: 60,
        p50Ms: 5,
        p90Ms: 5,
        p99Ms: 5,
        maxMs: 5,
        frameIntervalMs: 16.67,
        frameIntervalSource: 'reported',
        durationsMs: [5],
        source: 'sdk',
      });
    }
    expect(windows.frames.items.length - windows.frames.head).toBeLessThanOrEqual(MAX_RECENT_SAMPLES);
    pruneSampleWindows(windows, undefined);
    expect(windows.frames.items).toHaveLength(0);
    await recorder.close();
  });

  it('aligns recorded late frames with live summarizeFrames jankCount while tracking frozen independently', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_790_000_000;
    const t0 = clock;
    const { store, source, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 0,
    });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    const samples = [
      {
        ts: t0 + 200,
        frameCount: 10,
        jankCount: 0,
        slowCount: 1,
        fps: 60,
        p50Ms: 8,
        p90Ms: 18,
        p99Ms: 800,
        maxMs: 800,
        frameIntervalMs: 16.67,
        frameIntervalSource: 'reported' as const,
        durationsMs: [800, 12],
        source: 'sdk' as const,
      },
      {
        ts: t0 + 700,
        frameCount: 10,
        jankCount: 2,
        slowCount: 2,
        fps: 60,
        p50Ms: 10,
        p90Ms: 40,
        p99Ms: 750,
        maxMs: 750,
        frameIntervalMs: 16.67,
        frameIntervalSource: 'reported' as const,
        durationsMs: [750, 40],
        source: 'sdk' as const,
      },
    ];

    const directAcc = { total: 0, late: 0, frozen: 0 };
    for (const s of samples) accumulateFrameSample(s, directAcc);
    const liveSummary = summarizeFrames(samples, t0, t0 + 1_000);
    expect(directAcc.late).toBe(liveSummary.jankFrames);
    expect(directAcc.frozen).toBe(2);

    store.appendScreen(t0, SCREEN_HOME, {
      visit: 1,
      linkId: 1,
      monoNs: anchorAt(t0).monoNs,
      approximate: false,
    });
    store.append('frames', samples[0]!);
    store.append('frames', samples[1]!);
    clock = t0 + 1_000;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    await recorder.stopRecording();
    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.visits[0]?.frames).toEqual({
      total: liveSummary.renderedFrames,
      late: liveSummary.jankFrames,
      frozen: 2,
    });
    expect(combined.buckets[0]?.frames).toEqual({
      total: liveSummary.renderedFrames,
      late: liveSummary.jankFrames,
      frozen: 2,
    });
    await recorder.close();
  });

  it('preserves delayed visit samples when subsequent visits open and close within the grace window', async () => {
    const dir = await makeTempDir();
    let clock = 1_765_795_000_000;
    const t0 = clock;
    const { store, source, anchorAt } = createFakeSource(clock, () => clock);
    const recorder = new SessionRecorder({
      dir,
      now: () => clock,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 120,
    });
    const id = recorder.startRecording(source, makeBaseMeta());
    expect(id).not.toBeNull();

    // Visit 1 (Cart): short 650 ms visit closes before its frame/breakdown samples arrive.
    store.appendScreen(t0, SCREEN_CART, {
      visit: 1,
      linkId: 1,
      monoNs: anchorAt(t0).monoNs,
      approximate: false,
    });
    clock = t0 + 650;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Visit 2 (Home) opens immediately, while Visit 1's samples arrive late within grace.
    clock = t0 + 660;
    store.appendScreen(clock, SCREEN_HOME, {
      visit: 2,
      linkId: 1,
      monoNs: anchorAt(clock).monoNs,
      approximate: false,
    });
    clock = t0 + 690;
    store.append('frames', {
      ts: t0 + 500,
      frameCount: 12,
      jankCount: 1,
      slowCount: 2,
      fps: 60,
      p50Ms: 8,
      p90Ms: 22,
      p99Ms: 30,
      maxMs: 32,
      frameIntervalMs: 16.67,
      frameIntervalSource: 'reported',
      durationsMs: [8, 22, 32],
      source: 'sdk',
    });
    store.append('breakdown', {
      ts: t0 + 480,
      screen: 'Cart',
      frameCount: 12,
      jankCount: 1,
      slowCount: 2,
      meanStageMs: {
        input: 1,
        animation: 2,
        layout: 4,
        draw: 5,
        sync: 1,
        command: 1,
        swap: 1,
        delay: 0,
        gpu: 1,
      },
      p90TotalMs: 22,
      maxTotalMs: 32,
      frameIntervalMs: 16.67,
    });
    clock = t0 + 700;
    store.append('frames', {
      ts: t0 + 700,
      frameCount: 8,
      jankCount: 0,
      slowCount: 0,
      fps: 60,
      p50Ms: 7,
      p90Ms: 12,
      p99Ms: 14,
      maxMs: 14,
      frameIntervalMs: 16.67,
      frameIntervalSource: 'reported',
      durationsMs: [7, 12],
      source: 'sdk',
    });

    // Visit 3 (Catalog) opens and closes inside Visit 1's grace window, triggering pruneSampleWindows twice
    // (once with currentOpen = Visit 3 starting at t0 + 710, then with currentOpen = undefined).
    clock = t0 + 710;
    store.appendScreen(clock, SCREEN_CATALOG, {
      visit: 3,
      linkId: 1,
      monoNs: anchorAt(clock).monoNs,
      approximate: false,
    });
    clock = t0 + 730;
    store.closeScreen(clock, anchorAt(clock).monoNs);

    // Advance past grace and let delayed-visit timers settle before stopping.
    clock = t0 + 950;
    await new Promise((resolve) => setTimeout(resolve, 180));
    await recorder.stopRecording();

    const { combined } = await readAndValidateSession(dir, id!);
    expect(combined.visits.map((v) => v.visitId)).toEqual([1, 2, 3]);
    expect(combined.visits[0]?.frames).toEqual({ total: 12, late: 1, frozen: 0 });
    expect(combined.visits[0]?.timeToReadyMs).toBe(480);
    expect(combined.visits[1]?.frames).toEqual({ total: 8, late: 0, frozen: 0 });
    expect(combined.visits[2]?.frames).toEqual({ total: 0, late: 0, frozen: 0 });
    await recorder.close();
  });
});
