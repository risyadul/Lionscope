import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  analyzeStartups,
  parseRecordedSessionJsonl,
  type RecordedStartupRecord,
} from '@lionscope/protocol/reports';
import { SessionRecorder, type RecorderSessionSource } from '../src/reports/sessionRecorder.ts';
import { recoverInterruptedSessions } from '../src/reports/sessionFiles.ts';
import { SessionStore } from '../src/store/sessionStore.ts';

const PKG = 'com.example.shop';
const ACTIVITY = `${PKG}.HomeActivity`;
const T0 = 1_765_620_000_000;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function setup(options: { startupSettleMs: number; maxQueueEntries?: number; lateSpanGraceMs?: number }) {
  return (async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-recorder-startups-'));
    dirs.push(dir);
    const now = () => T0;
    const store = new SessionStore({ windowMs: 600_000, emit: () => undefined, now, packageName: PKG });
    const source: RecorderSessionSource = {
      packageName: PKG,
      startedAt: T0,
      visits: store.visits,
      spans: store.spans,
      methodStats: store.methodStats,
      startups: store.startups,
      subscribeStream: (stream, listener) => store.subscribeStream(stream, listener),
      currentScreen: () => store.currentScreen(),
    };
    const recorder = new SessionRecorder({ dir, now, useBucketTimer: false, ...options });
    const id = recorder.startRecording(source, {
      app: {
        packageName: PKG,
        versionName: '2.4.0',
        versionCode: 20_400,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
      device: {
        model: 'Pixel_9a',
        apiLevel: 35,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
      network: { type: 'wifi', mocksActive: false },
    });
    expect(id).not.toBeNull();

    const readStartups = async (): Promise<RecordedStartupRecord[]> => {
      // The recorder's work slices are unref'd timers; keep the test worker's event loop alive while it stops.
      const keepAlive = setInterval(() => undefined, 10);
      try {
        await recorder.stopRecording();
      } finally {
        clearInterval(keepAlive);
      }
      const parsed = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.value.startups;
    };
    return { store, readStartups, dir, id: id!, recorder };
  })();
}

/** The device E2E cold launch: logcat `Displayed` (+1310 ms), then `am start -W` (TotalTime 1310). */
function addAdbColdLaunch(store: SessionStore, startOffsetMs: number, clockReliable = true): void {
  const displayedTs = T0 + startOffsetMs + 1_310;
  store.startups.addLogs([
    {
      ts: displayedTs,
      pid: 500,
      tid: 500,
      level: 'I',
      tag: 'ActivityTaskManager',
      message: `Displayed ${PKG}/.HomeActivity: +1s310ms`,
    },
  ]);
  store.startups.addAmStart({
    startedAt: T0 + startOffsetMs - 40,
    ts: displayedTs + 8,
    clockReliable,
    activity: `${PKG}/.HomeActivity`,
    launchState: 'cold',
    thisTimeMs: 1_310,
    totalTimeMs: 1_310,
    waitTimeMs: 1_330,
    forcedCold: true,
  });
}

function addSdkLaunch(
  store: SessionStore,
  runId: number,
  ts: number,
  launchType: 'cold' | 'hot',
  ttidMs: number,
): void {
  store.startups.addSdkStartup({
    pid: 1105,
    runId,
    ts: T0 + ts,
    launchType,
    classificationSource: 'application_start_info',
    activity: ACTIVITY,
    ttidMs,
    ttfdMs: null,
    phases: [],
    milestones: [],
  });
}

/** A hot `am start -W` with no Displayed line; `timed: false` reports only LaunchState and WaitTime. */
function addHotAmStart(store: SessionStore, startOffsetMs: number, timed: boolean): void {
  store.startups.addAmStart({
    startedAt: T0 + startOffsetMs - 50,
    ts: T0 + startOffsetMs + 210,
    clockReliable: true,
    activity: `${PKG}/.HomeActivity`,
    launchState: 'hot',
    thisTimeMs: timed ? 60 : null,
    totalTimeMs: timed ? 60 : null,
    waitTimeMs: 65,
    forcedCold: false,
  });
}

/** Lets settle timers fire and the writer flush while the session keeps recording. */
async function settle(ms = 300): Promise<void> {
  const keepAlive = setInterval(() => undefined, 10);
  try {
    await delay(ms);
  } finally {
    clearInterval(keepAlive);
  }
}

async function recordedStartups(dir: string, id: string): Promise<RecordedStartupRecord[]> {
  const parsed = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value.startups;
}

/** The launches analysis counts from recorded rows: `[source, launch type, TTID]` each. */
function launchesOf(startups: readonly RecordedStartupRecord[]): (string | number | null)[][] {
  return analyzeStartups(startups).runs.map((run) => [run.source, run.launchType, run.ttidMs]);
}

describe('SessionRecorder startups in an SDK session', () => {
  it('counts each launch once with its SDK values when adb also saw it', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    for (const [i, offset] of [842, 30_842, 60_842].entries()) {
      addAdbColdLaunch(store, offset);
      addSdkLaunch(store, i + 1, offset + 160, 'cold', 1_107);
    }

    expect(launchesOf(await readStartups())).toEqual([
      ['sdk', 'cold', 1_107],
      ['sdk', 'cold', 1_107],
      ['sdk', 'cold', 1_107],
    ]);
  });

  it('keeps a cold SDK launch and a separate hot SDK launch 40 ms after its first frame', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addSdkLaunch(store, 1, 1_002, 'cold', 1_107); // 1002..2109
    addSdkLaunch(store, 2, 2_149, 'hot', 60);
    addHotAmStart(store, 2_149, true);

    expect(launchesOf(await readStartups())).toEqual([
      ['sdk', 'cold', 1_107],
      ['sdk', 'hot', 60],
    ]);
  });

  it('does not count a launch only adb saw (e.g. before the SDK started), as documented', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842); // the SDK was not up yet
    addSdkLaunch(store, 1, 30_000, 'cold', 1_050);

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_050]]);
  });
});

describe('SessionRecorder startups in an adb-only session', () => {
  it('writes one row per launch for its am start and Displayed rows, before the session stops', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    await settle();

    expect((await recordedStartups(dir, id)).map((s) => [s.source, s.launchType, s.ttidMs, s.atMs])).toEqual([
      ['adb', 'cold', 1_310, 842],
    ]);
    expect(launchesOf(await readStartups())).toEqual([['adb', 'cold', 1_310]]);
  });

  it('writes separate launches separately, as they settle', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    addHotAmStart(store, 20_000, true);
    await settle();

    expect(await recordedStartups(dir, id)).toHaveLength(2);
    expect(launchesOf(await readStartups())).toEqual([
      ['adb', 'cold', 1_310],
      ['adb', 'hot', 60],
    ]);
  });

  it('counts a confirmed am start launch without timings once, never using WaitTime as TTID', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addHotAmStart(store, 1_000, false);
    await settle();

    expect((await recordedStartups(dir, id)).map((s) => [s.launchType, s.ttidMs, s.ttfdMs])).toEqual([
      ['hot', null, null],
    ]);
    expect(launchesOf(await readStartups())).toEqual([['adb', 'hot', null]]);
  });

  it('pairs am start with Displayed only on a calibrated clock, like the Profiler (documented limit)', async () => {
    const calibrated = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(calibrated.store, 842, true);
    expect(launchesOf(await calibrated.readStartups())).toEqual([['adb', 'cold', 1_310]]);

    // Uncalibrated device clock: the Profiler cannot pair the two rows, so the launch counts twice.
    const uncalibrated = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(uncalibrated.store, 842, false);
    expect(await uncalibrated.readStartups()).toHaveLength(2);

    // An am start-only launch (no Displayed line) counts once either way.
    const amOnly = await setup({ startupSettleMs: 20 });
    addHotAmStart(amOnly.store, 1_000, true);
    expect(launchesOf(await amOnly.readStartups())).toEqual([['adb', 'hot', 60]]);
  });

  it('records its rows when the session stops before they settle', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addAdbColdLaunch(store, 842);

    expect(launchesOf(await readStartups())).toEqual([['adb', 'cold', 1_310]]);
  });
});

describe('SessionRecorder startup durability', () => {
  it('recovers the startups written so far from a mid-session snapshot, without any side file', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    for (let i = 0; i < 4; i += 1) addAdbColdLaunch(store, 842 + i * 30_000);
    await settle();

    const snapshot = await mkdtemp(path.join(tmpdir(), 'lionscope-recorder-snapshot-'));
    dirs.push(snapshot);
    await cp(dir, snapshot, { recursive: true });
    expect((await readdir(snapshot)).sort()).toEqual([`${id}.jsonl`, `${id}.meta.json`]);
    expect(await recoverInterruptedSessions(snapshot)).toMatchObject({ recoveredIds: [id] });
    expect((await recordedStartups(snapshot, id)).map((s) => [s.source, s.atMs, s.ttidMs])).toEqual([
      ['adb', 842, 1_310],
      ['adb', 30_842, 1_310],
      ['adb', 60_842, 1_310],
      ['adb', 90_842, 1_310],
    ]);

    expect(await readStartups()).toHaveLength(4);
  });
});

describe('SessionRecorder startups: earlier review probes that still apply', () => {
  it('measures by the SDK when it reports a launch after adb did, even seconds later (round 1)', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    await settle(400);
    addSdkLaunch(store, 1, 1_002, 'cold', 1_107);

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });

  it('counts a hot launch once when am start replied late (round 1)', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addSdkLaunch(store, 2, 1_000, 'hot', 60);
    addHotAmStart(store, 1_150, true);

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'hot', 60]]);
  });

  it('counts one SDK launch whatever its am start and Displayed rows say (round 2)', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addSdkLaunch(store, 1, 1_002, 'cold', 1_107);
    addAdbColdLaunch(store, 842, false); // uncalibrated clock: am start and Displayed are not paired

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });

  it('keeps two separate am start launches in an adb-only session (round 2)', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addHotAmStart(store, 1_000, true);
    addHotAmStart(store, 1_500, true);

    expect(launchesOf(await readStartups())).toEqual([
      ['adb', 'hot', 60],
      ['adb', 'hot', 60],
    ]);
  });

  it('recovers every written startup, including one with a long activity name (round 3)', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    addAdbColdLaunch(store, 30_842);
    store.startups.addLogs([
      {
        ts: T0 + 65_000,
        pid: 500,
        tid: 500,
        level: 'I',
        tag: 'ActivityTaskManager',
        message: `Displayed ${PKG}/.${'product.'.repeat(31)}HomeActivity: +120ms`,
      },
    ]);
    await settle();
    const snapshot = await mkdtemp(path.join(tmpdir(), 'lionscope-recorder-snapshot-'));
    dirs.push(snapshot);
    await cp(dir, snapshot, { recursive: true });

    expect(await readStartups()).toHaveLength(3);
    await recoverInterruptedSessions(snapshot);
    expect(await recordedStartups(snapshot, id)).toHaveLength(3);
  });

  it('recovers an SDK session from a snapshot and still measures it by the SDK (round 3)', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    await settle(100);
    addSdkLaunch(store, 1, 1_002, 'cold', 1_107);
    await settle();
    const snapshot = await mkdtemp(path.join(tmpdir(), 'lionscope-recorder-snapshot-'));
    dirs.push(snapshot);
    await cp(dir, snapshot, { recursive: true });
    await recoverInterruptedSessions(snapshot);

    expect(launchesOf(await recordedStartups(snapshot, id))).toEqual([['sdk', 'cold', 1_107]]);
    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });
});

describe('SessionRecorder startup revisions', () => {
  it('keeps a launch whose SDK revisions arrive before the processor writes it, with the newest values', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    for (const [revision, ttfdMs] of [
      [1, 1_500],
      [2, 1_640],
    ] as const) {
      store.startups.addSdkStartup({
        pid: 1105,
        runId: 1,
        revision,
        ts: T0 + 1_000,
        launchType: 'cold',
        classificationSource: 'application_start_info',
        activity: ACTIVITY,
        ttidMs: 1_000,
        ttfdMs,
        phases: [],
        milestones: [],
      });
    }

    const startups = await readStartups();
    expect(startups).toHaveLength(1);
    expect(startups[0]).toMatchObject({ source: 'sdk', ttidMs: 1_000, ttfdMs: 1_640 });
  });
});

describe('SessionRecorder startup queue overflow', () => {
  it('writes a later revision of an SDK row the full queue dropped', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 0, maxQueueEntries: 1 });
    const sdkRun = (runId: number, ts: number, revision: number, ttfdMs: number | null) =>
      store.startups.addSdkStartup({
        pid: 1105,
        runId,
        revision,
        ts: T0 + ts,
        launchType: 'hot',
        classificationSource: 'application_start_info',
        activity: ACTIVITY,
        ttidMs: 60,
        ttfdMs,
        phases: [],
        milestones: [],
      });
    sdkRun(1, 1_000, 1, null);
    sdkRun(2, 5_000, 1, null); // the queue holds one item: this row is dropped
    const keepAlive = setInterval(() => undefined, 10);
    try {
      await delay(100); // let the processor drain the queue
    } finally {
      clearInterval(keepAlive);
    }
    sdkRun(2, 5_000, 2, 90);

    expect((await readStartups()).map((s) => [s.atMs, s.ttfdMs])).toEqual([
      [1_000, null],
      [5_000, 90],
    ]);
  });
});

function addWarmSdk(
  store: SessionStore,
  ttidMs: number | null,
  ttfdMs: number | null,
  revision?: number,
): void {
  store.startups.addSdkStartup({
    pid: 1105,
    runId: 1,
    ...(revision === undefined ? {} : { revision }),
    ts: T0 + 1_000,
    launchType: 'warm',
    classificationSource: 'sdk_lifecycle',
    activity: ACTIVITY,
    ttidMs,
    ttfdMs,
    phases: [],
    milestones: [],
  });
}

function logAt(store: SessionStore, atMs: number, message: string): void {
  store.startups.addLogs([
    { ts: T0 + atMs, pid: 500, tid: 500, level: 'I', tag: 'ActivityTaskManager', message },
  ]);
}

async function recordedVisits(dir: string, id: string) {
  const parsed = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value.visits;
}

describe('SessionRecorder untimed SDK startups', () => {
  it('records an SDK startup without TTID or TTFD and measures the session by the SDK', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addWarmSdk(store, null, null); // e.g. a process started in the background
    addHotAmStart(store, 20_000, true);

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'warm', null]]);
  });

  it('lets a revision fill in an untimed SDK startup while it is still settling', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addWarmSdk(store, null, null, 1);
    addWarmSdk(store, 420, null, 2);

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'warm', 420]]);
  });
});

describe('SessionRecorder screen time to ready uses one startup source', () => {
  it('stores a visit measured by the SDK fully drawn time, not an earlier adb Fully drawn line', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    store.appendScreen(
      T0 + 1_000,
      { kind: 'activity', name: 'HomeActivity', className: ACTIVITY },
      { visit: 1 },
    );
    addWarmSdk(store, 300, 800);
    logAt(store, 1_500, `Fully drawn ${PKG}/.HomeActivity: +500ms`);
    store.closeScreen(T0 + 3_000);

    expect(analyzeStartups(await readStartups()).source).toBe('sdk');
    expect((await recordedVisits(dir, id)).map((visit) => visit.timeToReadyMs)).toEqual([800]);
  });

  it('never takes a visit time to ready from adb rows, even before the SDK reports the launch', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20, lateSpanGraceMs: 0 });
    store.appendScreen(
      T0 + 1_000,
      { kind: 'activity', name: 'HomeActivity', className: ACTIVITY },
      { visit: 1 },
    );
    logAt(store, 1_500, `Fully drawn ${PKG}/.HomeActivity: +500ms`);
    store.closeScreen(T0 + 3_000);
    await settle(); // the visit is written before the SDK report arrives
    addWarmSdk(store, 300, 800);

    expect(analyzeStartups(await readStartups()).source).toBe('sdk');
    const visits = await recordedVisits(dir, id);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.timeToReadyMs).not.toBe(500);
  });
});

describe('SessionRecorder reconciles late same-source partners when the session stops', () => {
  it('applies a calibrated am start result that arrives after its Displayed row was written', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    logAt(store, 2_152, `Displayed ${PKG}/.HomeActivity: +1s310ms`);
    await settle();
    expect((await recordedStartups(dir, id)).map((s) => s.launchType)).toEqual(['unknown']);
    store.startups.addAmStart({
      startedAt: T0 + 802,
      ts: T0 + 2_160,
      clockReliable: true,
      activity: ACTIVITY,
      launchState: 'cold',
      thisTimeMs: 1_310,
      totalTimeMs: 1_310,
      waitTimeMs: 1_330,
      forcedCold: true,
    });

    expect(launchesOf(await readStartups())).toEqual([['adb', 'cold', 1_310]]);
  });

  it('applies a Fully drawn line that arrives after its launch was written', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 1_000);
    await settle();
    logAt(store, 5_000, `Fully drawn ${PKG}/.HomeActivity: +4s`);

    expect((await readStartups()).map((s) => [s.ttidMs, s.ttfdMs])).toEqual([[1_310, 4_000]]);
  });

  it('applies an SDK revision (TTFD) that arrives after the row was written', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addWarmSdk(store, 300, null, 1);
    await settle();
    addWarmSdk(store, 300, 900, 2);

    expect((await readStartups()).map((s) => [s.source, s.ttidMs, s.ttfdMs])).toEqual([['sdk', 300, 900]]);
  });

  it('keeps one row when an am start result settles before its Displayed line arrives', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    store.startups.addAmStart({
      startedAt: T0 + 802,
      ts: T0 + 2_160,
      clockReliable: true,
      activity: ACTIVITY,
      launchState: 'cold',
      thisTimeMs: 1_310,
      totalTimeMs: 1_310,
      waitTimeMs: 1_330,
      forcedCold: true,
    });
    await settle();
    logAt(store, 2_152, `Displayed ${PKG}/.HomeActivity: +1s310ms`);

    expect(launchesOf(await readStartups())).toEqual([['adb', 'cold', 1_310]]);
  });
});

describe('SessionRecorder startup capacity', () => {
  it('pairs am start and Displayed rows still settling even after the live store evicted them', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    for (let i = 0; i < 26; i += 1) addAdbColdLaunch(store, 1_000 + i * 20_000); // 52 rows: the store keeps 50

    expect(launchesOf(await readStartups())).toHaveLength(26);
  });

  it('stops writing adb rows once the session has an SDK row, so SDK launches keep the 50-row budget', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    for (let i = 0; i < 26; i += 1) {
      addAdbColdLaunch(store, 1_000 + i * 20_000);
      addSdkLaunch(store, i + 1, 1_160 + i * 20_000, 'cold', 1_107);
      await settle(45);
    }

    expect(analyzeStartups(await readStartups()).totalCount).toBe(26);
  });
});

describe('SessionRecorder keeps startup partner decisions and late updates beyond the live store', () => {
  it('pairs am start and Displayed once on the settle-timer path after the live store evicted them', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    for (let i = 0; i < 26; i += 1) addAdbColdLaunch(store, 1_000 + i * 20_000); // 52 rows: the store keeps 50
    await settle(); // every settle timer fires before stop

    expect(launchesOf(await readStartups())).toHaveLength(26);
  });

  it('gives a written am start row the TTFD of the Fully drawn line associated through its Displayed line', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    store.startups.addAmStart({
      startedAt: T0 + 802,
      ts: T0 + 2_160,
      clockReliable: true,
      activity: ACTIVITY,
      launchState: 'cold',
      thisTimeMs: 1_310,
      totalTimeMs: 1_310,
      waitTimeMs: 1_330,
      forcedCold: true,
    });
    await settle();
    logAt(store, 2_152, `Displayed ${PKG}/.HomeActivity: +1s310ms`);
    logAt(store, 4_842, `Fully drawn ${PKG}/.HomeActivity: +4s`);

    expect((await readStartups()).map((s) => [s.launchType, s.ttidMs, s.ttfdMs])).toEqual([
      ['cold', 1_310, 4_000],
    ]);
  });

  it('keeps a late SDK revision of a written row after the live store rolled over', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addWarmSdk(store, 300, null, 1);
    await settle();
    addWarmSdk(store, 300, 900, 2);
    for (let i = 0; i < 26; i += 1) {
      addAdbColdLaunch(store, 10_000 + i * 20_000);
      addSdkLaunch(store, i + 2, 10_160 + i * 20_000, 'cold', 1_107);
      await settle(35);
    }

    const startups = await readStartups();
    expect(startups).toHaveLength(27);
    expect(startups[0]).toMatchObject({ source: 'sdk', ttidMs: 300, ttfdMs: 900 });
  });

  it('writes the pending revision of an untimed SDK row as it settles, before the session stops', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 20 });
    addWarmSdk(store, null, null, 1);
    addWarmSdk(store, 300, null, 2);
    await settle();

    expect((await recordedStartups(dir, id)).map((s) => s.ttidMs)).toEqual([300]);
    await readStartups();
  });
});

/** The live recording state, to check what the recorder keeps in memory. */
function activeOf(recorder: SessionRecorder): {
  recordedStartupIds: Set<number>;
  suppressedStartupIds: Set<number>;
} {
  return (
    recorder as unknown as { active: { recordedStartupIds: Set<number>; suppressedStartupIds: Set<number> } }
  ).active;
}

describe('SessionRecorder keeps its startup bookkeeping bounded in long sessions', () => {
  it('keeps recorded and suppressed ids bounded in a long SDK session also seen by adb', async () => {
    const { store, readStartups, recorder } = await setup({ startupSettleMs: 0 });
    for (let i = 0; i < 260; i += 1) {
      addAdbColdLaunch(store, 1_000 + i * 20_000);
      addSdkLaunch(store, i + 1, 1_160 + i * 20_000, 'cold', 1_107);
      if (i % 20 === 19) await settle(20);
    }
    await settle(50);

    const active = activeOf(recorder);
    expect(active.recordedStartupIds.size).toBeLessThanOrEqual(50);
    expect(active.suppressedStartupIds.size).toBeLessThanOrEqual(200);
    expect(await readStartups()).toHaveLength(50);
  }, 20_000);

  it('keeps recorded and suppressed ids bounded in a long adb-only session', async () => {
    const { store, readStartups, recorder } = await setup({ startupSettleMs: 0 });
    for (let i = 0; i < 260; i += 1) {
      addAdbColdLaunch(store, 1_000 + i * 20_000);
      if (i % 20 === 19) await settle(20);
    }
    await settle(50);

    const active = activeOf(recorder);
    expect(active.recordedStartupIds.size).toBeLessThanOrEqual(50);
    expect(active.suppressedStartupIds.size).toBeLessThanOrEqual(200);
    expect(await readStartups()).toHaveLength(50);
  }, 20_000);

  it('keeps one row when Displayed arrives after its am start and Fully drawn rows were written', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    store.startups.addAmStart({
      startedAt: T0 + 802,
      ts: T0 + 2_160,
      clockReliable: true,
      activity: ACTIVITY,
      launchState: 'cold',
      thisTimeMs: 1_310,
      totalTimeMs: 1_310,
      waitTimeMs: 1_330,
      forcedCold: true,
    });
    logAt(store, 4_842, `Fully drawn ${PKG}/.HomeActivity: +4s`);
    await settle();
    logAt(store, 2_152, `Displayed ${PKG}/.HomeActivity: +1s310ms`);

    expect((await readStartups()).map((s) => [s.launchType, s.ttidMs, s.ttfdMs])).toEqual([
      ['cold', 1_310, 4_000],
    ]);
  });
});
