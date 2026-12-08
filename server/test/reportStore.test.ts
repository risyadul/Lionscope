import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_SDK_OPTIONS,
  REPORT_ID_PATTERN,
  REPORT_SCHEMA_VERSION,
  type ReportSnapshotV1,
} from '@lionscope/protocol';
import { generateReportId, ReportStore, ReportStoreError } from '../src/reports/reportStore.ts';

const BASE_TS = 1_735_000_000_000;

function makeSnapshot(id: string, overrides: Partial<ReportSnapshotV1> = {}): ReportSnapshotV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    id,
    title: `Report ${id}`,
    notes: '',
    tags: ['baseline'],
    createdAt: BASE_TS,
    updatedAt: BASE_TS,
    sessionStartedAt: BASE_TS - 1_000,
    windowStartTs: BASE_TS - 1_000,
    windowEndTs: BASE_TS,
    durationMs: 1_000,
    ongoingAtCapture: false,
    environment: {
      packageName: 'com.example.shop',
      appVersion: null,
      processName: 'com.example.shop',
      deviceSerial: 'emulator-5554',
      deviceModel: 'Pixel_8',
      deviceProduct: 'sdk_gphone64_arm64',
      apiLevel: 34,
      isEmulator: true,
      emulatorRenderer: null,
      cores: 4,
      vsyncPeriodMs: 16.67,
      sdkConnected: false,
      sdkVersion: '0.14.0',
      deviceProtocolVersion: 16,
      sdkOptions: DEFAULT_SDK_OPTIONS,
      frameSource: 'sdk',
      permissions: DEFAULT_PERMISSIONS,
      serverVersion: '0.14.0',
    },
    privacy: {
      includesRawLogcat: false,
      includesHttpBodies: false,
      httpRedacted: true,
      storageReadAllowed: true,
      dbLabelsMasked: false,
    },
    dataQuality: {
      truncated: false,
      truncatedStreams: [],
      downsampledStreams: [],
      droppedSpans: 0,
      evictedSpans: 0,
      totalSpansSeen: 0,
      droppedFrames: 0,
      hasPerfetto: false,
      perfettoTruncated: false,
      approximateClock: false,
      notes: [],
    },
    aggregates: {
      kpis: {
        durationMs: 1_000,
        renderedFrames: 60,
        jankFrames: 2,
        slowFrames: 3,
        jankPercent: 3.33,
        slowPercent: 5,
        meanFps: 60,
        p50FrameMs: 8,
        p90FrameMs: 14,
        p99FrameMs: 22,
        maxFrameMs: 24,
        frameIntervalMs: 16.67,
        meanCpuPercent: 20,
        peakCpuPercent: 40,
        meanPssMb: 120,
        peakPssMb: 140,
        peakJavaHeapMb: 50,
        peakNativeHeapMb: 40,
        stallCount: 0,
        totalStallMs: 0,
        worstStallMs: null,
        strictModeCount: 0,
        inflateCount: 0,
        totalInflateMs: 0,
        maxInflateMs: null,
        httpCount: 0,
        httpErrorCount: 0,
        httpFailedCount: 0,
        httpTotalDurationMs: 0,
        httpP90DurationMs: null,
        httpTotalRequestBytes: 0,
        httpTotalResponseBytes: 0,
        visitCount: 0,
        spanCount: 0,
        mainThreadSelfMs: null,
        thirdPartyMainThreadSelfMs: null,
        thirdPartyMainThreadSharePercent: null,
        coldStartTtidMedianMs: null,
        coldStartTtfdMedianMs: null,
        crashCount: 0,
        transactionFailureCount: 0,
        maxSavedStateBytes: null,
      },
      byScreen: [],
      byLibrary: [],
      bottlenecks: [],
      startup: null,
    },
    tables: { labels: [], libraries: [] },
    visits: [],
    streams: {
      cpu: [],
      memory: [],
      frames: [],
      breakdown: [],
      screens: [],
      events: [],
      stalls: [],
      strictMode: [],
      inflates: [],
      viewTrees: [],
      http: [],
      savedStates: [],
      transactionFailures: [],
      appStartups: [],
      crashes: [],
    },
    ...overrides,
  };
}

describe('ReportStore', () => {
  let tempRoot: string;
  let reportsDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'lionscope-reports-test-'));
    reportsDir = path.join(tempRoot, 'reports');
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('saves, lists, reads, updates metadata, deletes, and sets 0700/0600 permissions', async () => {
    let now = BASE_TS;
    const store = new ReportStore({ dir: reportsDir, now: () => now });
    expect(await store.list()).toEqual([]);

    const id = generateReportId(now);
    expect(REPORT_ID_PATTERN.test(id)).toBe(true);

    const saved = await store.save(makeSnapshot(id, { title: 'Before fix' }));
    expect(saved.item.id).toBe(id);
    expect(saved.item.title).toBe('Before fix');
    expect(saved.sizeBytes).toBeGreaterThan(0);

    if (process.platform !== 'win32') {
      const dirStat = await stat(reportsDir);
      const fileStat = await stat(path.join(reportsDir, `${id}.json`));
      const indexStat = await stat(path.join(reportsDir, 'index.json'));
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(indexStat.mode & 0o777).toBe(0o600);
    }

    const loaded = await store.get(id);
    expect(loaded.title).toBe('Before fix');

    now += 5_000;
    const updated = await store.updateMetadata(id, {
      title: 'After fix',
      notes: 'Reduced jank',
      tags: ['after', 'release'],
    });
    expect(updated.item.title).toBe('After fix');
    expect(updated.item.notes).toBe('Reduced jank');
    expect(updated.item.tags).toEqual(['after', 'release']);
    expect(updated.item.updatedAt).toBe(now);

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.title).toBe('After fix');

    await store.delete(id);
    expect(await store.list()).toEqual([]);
    await expect(store.get(id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('auto-rebuilds index.json when missing, corrupt, or out of sync with disk files', async () => {
    const store = new ReportStore({ dir: reportsDir });
    const id1 = generateReportId(BASE_TS);
    const id2 = generateReportId(BASE_TS + 1_000);
    await store.save(makeSnapshot(id1, { createdAt: BASE_TS }));
    await store.save(makeSnapshot(id2, { createdAt: BASE_TS + 1_000 }));

    // 1. Corrupt index.json
    await writeFile(path.join(reportsDir, 'index.json'), '{not-valid-json', 'utf8');
    const afterCorrupt = await store.list();
    expect(afterCorrupt.map((r) => r.id)).toEqual([id2, id1]);

    // 2. Delete index.json
    await rm(path.join(reportsDir, 'index.json'));
    const afterMissing = await store.list();
    expect(afterMissing.map((r) => r.id)).toEqual([id2, id1]);

    // 3. Out-of-sync index.json (extra report dropped on disk directly)
    const id3 = generateReportId(BASE_TS + 2_000);
    await writeFile(
      path.join(reportsDir, `${id3}.json`),
      JSON.stringify(makeSnapshot(id3, { createdAt: BASE_TS + 2_000 })),
      'utf8',
    );
    const afterOutOfSync = await store.list();
    expect(afterOutOfSync.map((r) => r.id)).toEqual([id3, id2, id1]);
  });

  it('rejects invalid IDs, path traversal attempts, and symlinks (O_NOFOLLOW)', async () => {
    const store = new ReportStore({ dir: reportsDir });
    const goodId = generateReportId(BASE_TS);
    await store.save(makeSnapshot(goodId));

    for (const badId of [
      '../secret',
      'rpt_abc_12345678/../../etc/passwd',
      'index',
      'live',
      'rpt_BAD_12345678',
    ]) {
      await expect(store.get(badId)).rejects.toMatchObject({ code: 'invalid_id' });
      await expect(store.delete(badId)).rejects.toMatchObject({ code: 'invalid_id' });
    }

    // Create a secret file outside reportsDir and symlink a valid-looking report id to it.
    const outsideFile = path.join(tempRoot, 'outside.json');
    const symId = 'rpt_m1abc234_aabbccdd';
    await writeFile(outsideFile, JSON.stringify(makeSnapshot(symId)), 'utf8');
    await symlink(outsideFile, path.join(reportsDir, `${symId}.json`));

    await expect(store.get(symId)).rejects.toMatchObject({ code: 'security_violation' });
    await expect(store.delete(symId)).rejects.toMatchObject({ code: 'security_violation' });
    // list() ignores symlinks rather than indexing outside files.
    const listed = await store.list();
    expect(listed.map((r) => r.id)).toEqual([goodId]);

    // Symlinked reports directory itself must be rejected.
    const realTarget = path.join(tempRoot, 'real-target');
    const linkedDir = path.join(tempRoot, 'linked-reports');
    await symlink(realTarget, linkedDir);
    const symlinkDirStore = new ReportStore({ dir: linkedDir });
    await expect(symlinkDirStore.list()).rejects.toMatchObject({ code: 'security_violation' });
  });

  it('enforces maxSavedReports, maxTotalBytes (409 quota_exceeded without evicting), maxReportBytes, and serializes concurrent saves', async () => {
    // 1. Count quota (max 2) + concurrent saves must never overshoot.
    const countStore = new ReportStore({ dir: reportsDir, maxSavedReports: 2 });
    const ids = [
      generateReportId(BASE_TS),
      generateReportId(BASE_TS + 1),
      generateReportId(BASE_TS + 2),
      generateReportId(BASE_TS + 3),
    ];
    const results = await Promise.allSettled(
      ids.map((id, i) => countStore.save(makeSnapshot(id, { createdAt: BASE_TS + i }))),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ReportStoreError);
      expect(((r as PromiseRejectedResult).reason as ReportStoreError).code).toBe('quota_exceeded');
    }
    expect(await countStore.list()).toHaveLength(2);

    // 2. Total bytes quota: allow 1 report, refuse 2nd without evicting 1st.
    const sampleSize = Buffer.byteLength(JSON.stringify(makeSnapshot(ids[0]!)), 'utf8');
    const bytesDir = path.join(tempRoot, 'bytes-reports');
    const bytesStore = new ReportStore({
      dir: bytesDir,
      maxSavedReports: 50,
      maxTotalBytes: Math.floor(sampleSize * 1.5),
    });
    await bytesStore.save(makeSnapshot(ids[0]!));
    await expect(bytesStore.save(makeSnapshot(ids[1]!))).rejects.toMatchObject({ code: 'quota_exceeded' });
    expect((await bytesStore.list()).map((r) => r.id)).toEqual([ids[0]!]);

    // 3. Single report max bytes cap.
    const smallStore = new ReportStore({
      dir: path.join(tempRoot, 'small-reports'),
      maxReportBytes: Math.floor(sampleSize / 2),
    });
    await expect(smallStore.save(makeSnapshot(ids[0]!))).rejects.toMatchObject({
      code: 'payload_too_large',
    });
  });
});
