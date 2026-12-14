import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import { parseRecordedSessionJsonl, type RecordedStartupRecord } from '@lionscope/protocol/reports';
import { SessionRecorder, type RecorderSessionSource } from '../src/reports/sessionRecorder.ts';
import { SessionStore } from '../src/store/sessionStore.ts';

const PKG = 'com.example.shop';
const ACTIVITY = `${PKG}.HomeActivity`;
const T0 = 1_765_620_000_000;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function setup(options: { startupSettleMs: number }) {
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
    return { store, readStartups };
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
