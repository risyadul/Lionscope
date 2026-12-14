import { appendFile, cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

function setup(options: { startupSettleMs: number; maxQueueEntries?: number }) {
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
    return { store, readStartups, dir, id: id! };
  })();
}

/** The device E2E cold launch: logcat `Displayed` (+1310 ms), then `am start -W` (TotalTime 1310). */
function addAdbColdLaunch(store: SessionStore, startOffsetMs: number): void {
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
    clockReliable: true,
    activity: `${PKG}/.HomeActivity`,
    launchState: 'cold',
    thisTimeMs: 1_310,
    totalTimeMs: 1_310,
    waitTimeMs: 1_330,
    forcedCold: true,
  });
}

function addSdkColdLaunch(store: SessionStore, startOffsetMs: number, runId = 1): void {
  store.startups.addSdkStartup({
    pid: 1105,
    runId,
    ts: T0 + startOffsetMs + 160,
    launchType: 'cold',
    classificationSource: 'application_start_info',
    activity: ACTIVITY,
    ttidMs: 1_107,
    ttfdMs: null,
    phases: [{ kind: 'process_init', startMs: 0, durationMs: 120 }],
    milestones: [],
  });
}

describe('SessionRecorder records one startup per app launch', () => {
  it('stores only the SDK row for a cold launch seen as AM, Displayed and SDK rows', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    addSdkColdLaunch(store, 842);
    await delay(250); // let every settle timer fire before stopping

    const startups = await readStartups();
    expect(startups).toHaveLength(1);
    expect(startups[0]).toMatchObject({ source: 'sdk', launchType: 'cold', ttidMs: 1_107 });
  });

  it('prefers the SDK row when the session stops before the ADB rows settle', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addAdbColdLaunch(store, 842);
    addSdkColdLaunch(store, 842);

    const startups = await readStartups();
    expect(startups).toHaveLength(1);
    expect(startups[0]).toMatchObject({ source: 'sdk', ttidMs: 1_107 });
  });

  it('stores one ADB row (the Displayed row, classified by am start) when no SDK row arrives', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 20 });
    addAdbColdLaunch(store, 842);
    await delay(200);

    const startups = await readStartups();
    expect(startups).toHaveLength(1);
    expect(startups[0]).toMatchObject({ source: 'adb', launchType: 'cold', ttidMs: 1_310, atMs: 842 });
  });

  it('replaces the ADB rows with the SDK row when it arrives after them, even with no settle delay', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 0 });
    addAdbColdLaunch(store, 842);
    await delay(20);
    addSdkColdLaunch(store, 842);

    const startups = await readStartups();
    expect(startups).toHaveLength(1);
    expect(startups[0]).toMatchObject({ source: 'sdk', ttidMs: 1_107 });
  });

  it('replaces the ADB rows with an SDK row that arrives more than 5 s later, before stop', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addAdbColdLaunch(store, 842);
    await delay(5_250);
    addSdkColdLaunch(store, 842);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.ttidMs])).toEqual([['sdk', 1_107]]);
  }, 15_000);

  it('keeps an adb-only launch when the session stops before any settle delay', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addAdbColdLaunch(store, 842);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.ttidMs])).toEqual([['adb', 1_310]]);
  });

  it('still stores separate launches separately', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addAdbColdLaunch(store, 842);
    addSdkColdLaunch(store, 842, 1);
    addAdbColdLaunch(store, 20_000);
    store.startups.addSdkStartup({
      pid: 1206,
      runId: 1,
      ts: T0 + 20_160,
      launchType: 'cold',
      classificationSource: 'application_start_info',
      activity: ACTIVITY,
      ttidMs: 1_050,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.ttidMs])).toEqual([
      ['sdk', 1_107],
      ['sdk', 1_050],
    ]);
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

function addSdkHotLaunch(store: SessionStore, offsetMs: number, runId = 2): void {
  store.startups.addSdkStartup({
    pid: 1105,
    runId,
    ts: T0 + offsetMs,
    launchType: 'hot',
    classificationSource: 'application_start_info',
    activity: ACTIVITY,
    ttidMs: 60,
    ttfdMs: null,
    phases: [],
    milestones: [],
  });
}

/** A hot `am start -W` whose shell reply came back 150 ms after the 60 ms launch drew (no Displayed line). */
function addLateHotAmStart(store: SessionStore, timed: boolean): void {
  store.startups.addAmStart({
    startedAt: T0 + 950,
    ts: T0 + 1_210,
    clockReliable: true,
    activity: `${PKG}/.HomeActivity`,
    launchState: 'hot',
    thisTimeMs: timed ? 60 : null,
    totalTimeMs: timed ? 60 : null,
    waitTimeMs: 65,
    forcedCold: false,
  });
}

describe('SessionRecorder matches adb startups to SDK launches', () => {
  it('counts a hot launch once when am start returned after the SDK launch drew', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addSdkHotLaunch(store, 1_000);
    addLateHotAmStart(store, true);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.launchType, s.ttidMs])).toEqual([['sdk', 'hot', 60]]);
  });

  it('keeps a cold SDK launch and a separate hot SDK launch 40 ms after its first frame', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addSdkColdLaunch(store, 842); // 1002..2109
    addSdkHotLaunch(store, 2_149);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.launchType, s.ttidMs])).toEqual([
      ['sdk', 'cold', 1_107],
      ['sdk', 'hot', 60],
    ]);
  });

  it('keeps a confirmed am start launch without timings, never using WaitTime as TTID', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addLateHotAmStart(store, false);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.launchType, s.ttidMs, s.ttfdMs])).toEqual([
      ['adb', 'hot', null, null],
    ]);
  });

  it('folds an untimed am start launch into the SDK row of the same launch', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addLateHotAmStart(store, false);
    addSdkHotLaunch(store, 1_000);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.ttidMs])).toEqual([['sdk', 60]]);
  });

  it('folds an untimed am start launch into the Displayed row of the same launch', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addLateHotAmStart(store, false);
    store.startups.addLogs([
      {
        ts: T0 + 1_060,
        pid: 500,
        tid: 500,
        level: 'I',
        tag: 'ActivityTaskManager',
        message: `Displayed ${PKG}/.HomeActivity: +60ms`,
      },
    ]);

    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.launchType, s.ttidMs])).toEqual([['adb', 'hot', 60]]);
  });
});

/** A `launch_app` style `am start -W`: command starts 20 ms before the launch, replies `replyLagMs` after it drew. */
function addAmCommand(
  store: SessionStore,
  launchStartMs: number,
  totalMs: number,
  options: { launchState?: 'hot' | 'warm' | 'cold'; replyLagMs?: number; clockReliable?: boolean } = {},
): void {
  const launchState = options.launchState ?? 'hot';
  store.startups.addAmStart({
    startedAt: T0 + launchStartMs - 20,
    ts: T0 + launchStartMs + totalMs + (options.replyLagMs ?? 10),
    clockReliable: options.clockReliable ?? true,
    activity: `${PKG}/.HomeActivity`,
    launchState,
    thisTimeMs: totalMs,
    totalTimeMs: totalMs,
    waitTimeMs: totalMs + 5,
    forcedCold: launchState === 'cold',
  });
}

function addDisplayed(store: SessionStore, displayedOffsetMs: number, text: string): void {
  store.startups.addLogs([
    {
      ts: T0 + displayedOffsetMs,
      pid: 500,
      tid: 500,
      level: 'I',
      tag: 'ActivityTaskManager',
      message: `Displayed ${PKG}/.HomeActivity: ${text}`,
    },
  ]);
}

/** The recorded rows, and the launch count analysis derives from them (the JSONL boundary). */
function launchesOf(startups: readonly RecordedStartupRecord[]): (string | number | null)[][] {
  expect(analyzeStartups(startups).totalCount).toBe(startups.length);
  return startups.map((s) => [s.source, s.launchType, s.ttidMs]);
}

describe('SessionRecorder resolves startups by capture-time identity', () => {
  it('keeps two separate am start launches with disjoint command windows apart', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addAmCommand(store, 1_000, 60);
    addAmCommand(store, 1_500, 62);

    expect(launchesOf(await readStartups())).toEqual([
      ['adb', 'hot', 60],
      ['adb', 'hot', 62],
    ]);
  });

  it('does not let an SDK launch outside an am start command window absorb that launch', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addSdkHotLaunch(store, 1_000); // 1000..1060
    addAmCommand(store, 1_500, 180); // window 1480..1690

    expect(launchesOf(await readStartups())).toEqual([
      ['sdk', 'hot', 60],
      ['adb', 'hot', 180],
    ]);
  });

  it('matches only the SDK launch inside each of two non-overlapping command windows', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addSdkHotLaunch(store, 1_000); // inside the first window only
    addAmCommand(store, 1_000, 60, { replyLagMs: 400 }); // window 980..1460, row stamped 1400..1460
    addAmCommand(store, 1_500, 62); // window 1480..1572

    expect(launchesOf(await readStartups())).toEqual([
      ['sdk', 'hot', 60],
      ['adb', 'hot', 62],
    ]);
  });

  it('keeps an am start launch apart from an SDK launch that overlaps its row but began before the command', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    store.startups.addSdkStartup({
      pid: 1105,
      runId: 3,
      ts: T0 + 1_000,
      launchType: 'warm',
      classificationSource: 'sdk_lifecycle',
      activity: ACTIVITY,
      ttidMs: 650, // 1000..1650
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    addAmCommand(store, 1_500, 180, { launchState: 'warm' }); // window 1480..1690, row 1510..1690

    // Analysis of this file would merge the two overlapping rows (a documented limit), so check the rows only.
    const startups = await readStartups();
    expect(startups.map((s) => [s.source, s.launchType, s.ttidMs])).toEqual([
      ['sdk', 'warm', 650],
      ['adb', 'warm', 180],
    ]);
  });

  it('matches an am start row to the SDK launch in its window even when the reply came 700 ms late', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 1_500 });
    addSdkHotLaunch(store, 1_000); // 1000..1060
    addAmCommand(store, 1_000, 60, { replyLagMs: 700 }); // row 1700..1760, window 980..1770

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'hot', 60]]);
  });

  it('matches a cold Displayed row to the SDK run with the same process token even when their clocks disagree', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    store.startups.addLogs([
      {
        ts: T0 + 800,
        pid: 2001,
        tid: 2001,
        level: 'I',
        tag: 'ActivityManager',
        message: `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.HomeActivity}`,
      },
    ]);
    store.startups.noteProcStartTime(2001, 100, T0 + 900);
    addDisplayed(store, 2_152, '+1s310ms'); // 842..2152
    store.startups.addSdkStartup({
      pid: 2001,
      processStartTicks: 100,
      runId: 1,
      ts: T0 + 4_000, // SDK clock mapped 3 s late: no overlap with the Displayed row
      launchType: 'cold',
      classificationSource: 'application_start_info',
      activity: ACTIVITY,
      ttidMs: 1_107,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });

  it('drops the Displayed and am start rows of one launch together when am start durations disagree', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addSdkColdLaunch(store, 842); // 1002..2109
    addDisplayed(store, 2_152, '+1s310ms'); // 842..2152
    addAmCommand(store, 842, 1_315, { launchState: 'cold' }); // TotalTime 1315 vs Displayed 1310

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });

  it('drops the Displayed and am start rows of one launch together when the device clock is not reliable', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addSdkColdLaunch(store, 842);
    addDisplayed(store, 2_152, '+1s310ms');
    addAmCommand(store, 842, 1_310, { launchState: 'cold', clockReliable: false });

    expect(launchesOf(await readStartups())).toEqual([['sdk', 'cold', 1_107]]);
  });

  it('keeps an adb-only launch whose Displayed and am start rows agree as one row', async () => {
    const { store, readStartups } = await setup({ startupSettleMs: 60_000 });
    addDisplayed(store, 2_152, '+1s310ms');
    addAmCommand(store, 842, 1_315, { launchState: 'cold', clockReliable: false });

    expect(launchesOf(await readStartups())).toEqual([['adb', 'cold', 1_310]]);
  });
});

/** Copies the session folder as a crash would leave it, while the recorder keeps running. */
async function snapshotOf(dir: string): Promise<string> {
  const keepAlive = setInterval(() => undefined, 10);
  try {
    await delay(300); // let the writer flush what the recorder queued
  } finally {
    clearInterval(keepAlive);
  }
  const snapshot = await mkdtemp(path.join(tmpdir(), 'lionscope-recorder-snapshot-'));
  dirs.push(snapshot);
  await cp(dir, snapshot, { recursive: true });
  return snapshot;
}

async function recordedStartups(dir: string, id: string): Promise<RecordedStartupRecord[]> {
  const parsed = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value.startups;
}

const evidenceFilesIn = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.endsWith('.startup-evidence.json'));

describe('SessionRecorder keeps adb startups durable before stop', () => {
  it('recovers the adb-only startups seen so far from a mid-session snapshot', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 1_500 });
    for (let i = 0; i < 4; i += 1) addAdbColdLaunch(store, 842 + i * 30_000);

    const snapshot = await snapshotOf(dir);
    expect(await recoverInterruptedSessions(snapshot)).toMatchObject({ recoveredIds: [id] });
    expect((await recordedStartups(snapshot, id)).map((s) => [s.source, s.atMs, s.ttidMs])).toEqual([
      ['adb', 842, 1_310],
      ['adb', 30_842, 1_310],
      ['adb', 60_842, 1_310],
      ['adb', 90_842, 1_310],
    ]);
    expect(await evidenceFilesIn(snapshot)).toEqual([]);

    expect(await readStartups()).toHaveLength(4);
    expect(await evidenceFilesIn(dir)).toEqual([]);
  });

  it('recovers each launch once, as the SDK row when the SDK reported it before the snapshot', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 0 });
    addAdbColdLaunch(store, 842);
    addSdkColdLaunch(store, 842);
    addAdbColdLaunch(store, 30_842);

    const snapshot = await snapshotOf(dir);
    await recoverInterruptedSessions(snapshot);
    expect((await recordedStartups(snapshot, id)).map((s) => [s.source, s.ttidMs])).toEqual([
      ['sdk', 1_107],
      ['adb', 1_310],
    ]);
    expect((await readStartups()).map((s) => [s.source, s.ttidMs])).toEqual([
      ['sdk', 1_107],
      ['adb', 1_310],
    ]);
  });

  it('does not append the same startups twice when recovery runs again after a crash mid-recovery', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 1_500 });
    addAdbColdLaunch(store, 842);
    addAdbColdLaunch(store, 30_842);

    const snapshot = await snapshotOf(dir);
    const evidenceName = (await evidenceFilesIn(snapshot))[0]!;
    const evidence = await readFile(path.join(snapshot, evidenceName), 'utf8');
    const meta = await readFile(path.join(snapshot, `${id}.meta.json`), 'utf8');
    await recoverInterruptedSessions(snapshot);
    // As if the process died after appending the rows but before removing the evidence and marking the session.
    await writeFile(path.join(snapshot, evidenceName), evidence);
    await writeFile(path.join(snapshot, `${id}.meta.json`), meta);
    await recoverInterruptedSessions(snapshot);

    expect(await recordedStartups(snapshot, id)).toHaveLength(2);
    await readStartups();
  });

  it('removes startup evidence left beside a session that finished normally', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 1_500 });
    addAdbColdLaunch(store, 842);
    expect(await readStartups()).toHaveLength(1);
    await writeFile(path.join(dir, `${id}.startup-evidence.json`), '{"version":1,"adb":[],"sdk":[]}');

    expect(await recoverInterruptedSessions(dir)).toMatchObject({ recoveredIds: [] });
    expect(await evidenceFilesIn(dir)).toEqual([]);
    expect(await recordedStartups(dir, id)).toHaveLength(1);
  });

  it('drops a torn last line before appending recovered startups', async () => {
    const { store, readStartups, dir, id } = await setup({ startupSettleMs: 1_500 });
    addAdbColdLaunch(store, 842);

    const snapshot = await snapshotOf(dir);
    await appendFile(path.join(snapshot, `${id}.jsonl`), '{"type":"bucket","atMs":10');
    await recoverInterruptedSessions(snapshot);
    expect((await recordedStartups(snapshot, id)).map((s) => [s.source, s.ttidMs])).toEqual([['adb', 1_310]]);
    await readStartups();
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
