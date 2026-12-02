import {
  DEFAULT_SDK_OPTIONS,
  DEVICE_PROTOCOL_V14,
  DEVICE_PROTOCOL_V15,
  MAX_STARTUP_RUNS,
} from '@lionscope/protocol';
import type { AppStartupRun, LogEntry, ServerMessage } from '@lionscope/protocol';
import { capAppStartupRuns, summarizeAppStartups } from '@lionscope/protocol/insights';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTool } from '../src/agent/registry.ts';
import type { ToolOutcome } from '../src/agent/registry.ts';
import { resolveTool } from '../src/cli/queryCommand.ts';
import { DISCONNECTED_SDK } from '../src/device/sdkBridge.ts';
import {
  isRecordedAmStart,
  normalizeActivityName,
  parseAmStartOutput,
  parseAndroidDurationMs,
  parseStartupLogLine,
} from '../src/parsers/appStartup.ts';
import { parseDeviceEpochReading } from '../src/parsers/shellValues.ts';
import { ProfilingSession } from '../src/session/profilingSession.ts';
import { AppStartups } from '../src/store/appStartups.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import { fakeAgent, inflate, PKG, RUNNING, stall, T0 } from './helpers/agentFixtures.ts';
import type { FakeAgent, Json } from './helpers/agentFixtures.ts';
import { FakeAdb, FakeDevice } from './helpers/fakes.ts';
import { FakeLink, HELLO } from './helpers/sdkSession.ts';

async function runTool(agent: FakeAgent, name: string, args: unknown = {}, deviceControl = false) {
  const outcome: ToolOutcome = await callTool(agent.ctx, name, args, deviceControl);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.result as Json;
}

function logLine(tag: string, message: string, ts: number): LogEntry {
  return { ts, pid: 500, tid: 500, level: 'I', tag, message };
}

describe('appStartup parsers', () => {
  it('parses am start -W output including LaunchState, ThisTime, TotalTime, WaitTime', () => {
    const out = [
      'Starting: Intent { cmp=com.example.shop/.ui.MainActivity }',
      'Status: ok',
      'LaunchState: COLD',
      'Activity: com.example.shop/.ui.MainActivity',
      'ThisTime: 412',
      'TotalTime: 615',
      'WaitTime: 632',
      'Complete',
    ].join('\n');
    expect(parseAmStartOutput(out, PKG)).toEqual({
      status: 'ok',
      warning: null,
      launchState: 'cold',
      activity: 'com.example.shop.ui.MainActivity',
      thisTimeMs: 412,
      totalTimeMs: 615,
      waitTimeMs: 632,
    });
    expect(isRecordedAmStart(parseAmStartOutput(out, PKG))).toBe(true);
    expect(normalizeActivityName(PKG, 'com.example.shop/com.example.shop.MainActivity')).toBe(
      'com.example.shop.MainActivity',
    );
  });

  it('distinguishes millisecond vs whole-second date probe precision (Finding 5)', () => {
    expect(parseDeviceEpochReading('1792516375123')).toEqual({ epochMs: 1792516375123, precision: 'ms' });
    expect(parseDeviceEpochReading('1792516375%3N')).toEqual({ epochMs: 1792516375500, precision: 'sec' });
    expect(parseDeviceEpochReading('1792516375')).toEqual({ epochMs: 1792516375500, precision: 'sec' });
    expect(parseDeviceEpochReading('bogus')).toBeNull();
  });

  it('rejects Status: timeout and non-launch am start -W warnings while keeping task-to-front hot launches', () => {
    const timedOut = parseAmStartOutput(
      [
        'Starting: Intent { cmp=com.example.shop/.MainActivity }',
        'Status: timeout',
        'LaunchState: COLD',
      ].join('\n'),
      PKG,
    );
    expect(isRecordedAmStart(timedOut)).toBe(false);

    for (const warning of [
      'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
      'Warning: Activity not started because intent should be handled by the caller',
      'Warning: Activity not started because the current activity is being kept for the user.',
    ]) {
      const parsed = parseAmStartOutput(
        [
          'Starting: Intent { cmp=com.example.shop/.MainActivity }',
          warning,
          'Status: ok',
          'WaitTime: 16',
        ].join('\n'),
        PKG,
      );
      expect(isRecordedAmStart(parsed)).toBe(false);
    }

    const taskToFront = parseAmStartOutput(
      [
        'Starting: Intent { cmp=com.example.shop/.MainActivity }',
        'Warning: Activity not started, its current task has been brought to the front',
        'Status: ok',
        'LaunchState: HOT',
        'Activity: com.example.shop/.MainActivity',
        'ThisTime: 65',
        'TotalTime: 65',
        'WaitTime: 74',
        'Complete',
      ].join('\n'),
      PKG,
    );
    expect(isRecordedAmStart(taskToFront)).toBe(true);
  });

  it('parses Android duration strings from TimeUtils.formatDuration', () => {
    expect(parseAndroidDurationMs('+543ms')).toBe(543);
    expect(parseAndroidDurationMs('+1s234ms')).toBe(1234);
    expect(parseAndroidDurationMs('+1m2s345ms')).toBe(62_345);
    expect(parseAndroidDurationMs('+1h0m1s5ms')).toBe(3_601_005);
    expect(parseAndroidDurationMs('bogus')).toBeNull();
  });

  it('parses Displayed, Fully drawn, and Start proc hosting types for main process only', () => {
    expect(
      parseStartupLogLine(
        logLine(
          'ActivityTaskManager',
          'Displayed com.example.shop/.MainActivity for user 0: +410ms (total +920ms)',
          10_000,
        ),
        PKG,
      ),
    ).toEqual({
      kind: 'displayed',
      ts: 10_000,
      activity: 'com.example.shop.MainActivity',
      displayedMs: 410,
      totalMs: 920,
    });

    expect(
      parseStartupLogLine(
        logLine(
          'ActivityTaskManager',
          'Fully drawn com.example.shop/.MainActivity for user 0: +1s820ms',
          11_000,
        ),
        PKG,
      ),
    ).toEqual({
      kind: 'fully_drawn',
      ts: 11_000,
      activity: 'com.example.shop.MainActivity',
      fullyDrawnMs: 1820,
    });

    expect(
      parseStartupLogLine(
        logLine(
          'ActivityManager',
          'Start proc 4242:com.example.shop/u0a123 for pre-top-activity {com.example.shop/com.example.shop.MainActivity}',
          9_500,
        ),
        PKG,
      ),
    ).toEqual({
      kind: 'process_start',
      ts: 9_500,
      pid: 4242,
      hostingType: 'pre-top-activity',
      isActivityLaunch: true,
      activity: 'com.example.shop.MainActivity',
    });

    expect(
      parseStartupLogLine(
        logLine(
          'ActivityManager',
          'Start proc 4242:com.example.shop/u0a123 for service {com.example.shop/.SyncService}',
          9_500,
        ),
        PKG,
      ),
    ).toEqual({
      kind: 'process_start',
      ts: 9_500,
      pid: 4242,
      hostingType: 'service',
      isActivityLaunch: false,
      activity: null,
    });

    expect(
      parseStartupLogLine(
        logLine(
          'ActivityManager',
          'Start proc 4242:com.example.shop/u0a123 for content provider {com.example.shop/.InitProvider}',
          9_500,
        ),
        PKG,
      ),
    ).toEqual({
      kind: 'process_start',
      ts: 9_500,
      pid: 4242,
      hostingType: 'content provider',
      isActivityLaunch: false,
      activity: null,
    });

    expect(
      parseStartupLogLine(
        logLine('ActivityTaskManager', 'Displayed com.other.app/.Main: +200ms', 10_000),
        PKG,
      ),
    ).toBeNull();
    expect(
      parseStartupLogLine(
        logLine('ActivityManager', 'Start proc 4243:com.example.shop:remote/u0a123 for service', 10_000),
        PKG,
      ),
    ).toBeNull();
  });
});

describe('AppStartups raw observation store & read-time relationships', () => {
  it('invalidates stale ADB token on Start proc after PID reuse and handles both arrival orders (Finding 1)', () => {
    // Order A: Process 1 (pid 2001, token 100) runs; PID 2001 is reused; Start proc + Displayed arrive BEFORE cpuTick.
    // The new ADB row must stay tokenless until a post-Start proc stat sample arrives, then upsert its new token (200).
    const orderAEmitted: ServerMessage[] = [];
    const orderA = new AppStartups({ packageName: PKG, emit: (m) => orderAEmitted.push(m) });

    // Process 1: Start proc + stat(100) + Displayed + SDK(100).
    orderA.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        5_000,
      ),
    ]);
    orderA.noteProcStartTime(2001, 100, 5_100);
    orderA.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 5_400)]);
    orderA.addSdkStartup({
      pid: 2001,
      processStartTicks: 100,
      runId: 1,
      ts: 5_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 380,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    // Process 2 reuses PID 2001: Start proc at 10_000 invalidates stale token 100!
    orderA.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        10_000,
      ),
    ]);
    // Displayed arrives BEFORE next cpuTick -> MUST have processStartTicks=null (NOT stale 100)!
    orderA.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 10_350)]);
    expect(orderA.list()[2]).toMatchObject({
      id: 3,
      source: 'adb',
      type: 'cold',
      pid: 2001,
      processStartTicks: null,
    });
    // Because row 3 is tokenless, Process 1 (token 100) remains cleanly 1:1 linked while row 3 stays unlinked.
    const beforePoll = summarizeAppStartups(orderA.list());
    expect(beforePoll.runs).toHaveLength(2);
    expect(beforePoll.runs.find((e) => e.run.id === 3)?.linked).toBe(false);
    expect(beforePoll.runs.find((e) => e.run.id === 2)?.linked).toBe(true);

    // Stale in-flight stat poll started BEFORE Start proc (sampleTs=9_900, token=100) must be ignored!
    orderA.noteProcStartTime(2001, 100, 9_900);
    expect(orderA.list()[2]?.processStartTicks).toBeNull();

    // Post-Start proc reuse poll arrives at sampleTs=10_500 with new token 200 -> upserts row 3 with token 200!
    orderA.noteProcessStart(2001, 10_500, true, 200);
    expect(orderA.list()[2]).toMatchObject({ id: 3, type: 'cold', processStartTicks: 200 });
    expect(orderAEmitted.at(-1)).toMatchObject({
      type: 'appStartup',
      run: { id: 3, processStartTicks: 200 },
    });

    // Process 2 SDK arrives with token 200 -> links 1:1 with row 3!
    orderA.addSdkStartup({
      pid: 2001,
      processStartTicks: 200,
      runId: 1,
      ts: 10_010,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 340,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    const afterPoll = summarizeAppStartups(orderA.list());
    expect(afterPoll.runs).toHaveLength(2);
    expect(afterPoll.runs.every((e) => e.linked)).toBe(true);

    // Order B1: Start proc (top-activity) arrives -> reuse poll (reused=true, token=200) arrives BEFORE Displayed.
    // The reuse poll MUST NOT discard the already-observed activity Start proc!
    const orderB1 = new AppStartups({ packageName: PKG, emit: () => undefined });
    orderB1.noteProcStartTime(2001, 100, 5_000);
    orderB1.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        10_000,
      ),
    ]);
    orderB1.noteProcessStart(2001, 10_200, true, 200);
    orderB1.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 10_350)]);
    expect(orderB1.list()[0]).toMatchObject({
      id: 1,
      type: 'cold',
      classificationSource: 'process_start',
      pid: 2001,
      processStartTicks: 200,
    });

    // Order B2: Reuse poll arrives at sampleTs=10_200 (token=200) BEFORE buffered Start proc (ts=10_000) ->
    // buffered Start proc attaches activity metadata without wiping the post-Start proc token!
    const orderB2 = new AppStartups({ packageName: PKG, emit: () => undefined });
    orderB2.noteProcStartTime(2001, 100, 5_000);
    orderB2.noteProcessStart(2001, 10_200, true, 200);
    orderB2.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        10_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 10_350),
    ]);
    expect(orderB2.list()[0]).toMatchObject({
      id: 1,
      type: 'cold',
      classificationSource: 'process_start',
      pid: 2001,
      processStartTicks: 200,
    });
  });

  it('associates AM ↔ Displayed purely at read time across both arrival orders (1 display vs 2 displays in window) and deduplicates timeline markers (Finding 2)', () => {
    const runScenario = (arrivalOrder: 'displayed-first' | 'am-first') => {
      const store = new SessionStore({
        windowMs: 120_000,
        emit: () => undefined,
        now: () => 20_000,
        packageName: PKG,
      });
      const addDisplayed1 = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_110),
        ]);
      const addAm1 = () =>
        store.startups.addAmStart({
          startedAt: 10_000,
          ts: 10_140,
          clockReliable: true,
          activity: `${PKG}/.MainActivity`,
          launchState: 'hot',
          thisTimeMs: 100,
          totalTimeMs: 100,
          waitTimeMs: 115,
          forcedCold: false,
        });

      if (arrivalOrder === 'displayed-first') {
        addDisplayed1();
        addAm1();
      } else {
        addAm1();
        addDisplayed1();
      }

      // Store keeps both raw rows; read-time summary counts ONCE and timeline has EXACTLY ONE marker!
      expect(store.startups.list()).toHaveLength(2);
      const oneDisplaySummary = summarizeAppStartups(store.startups.list());
      expect(oneDisplaySummary.runs).toHaveLength(1);
      expect(oneDisplaySummary.runs[0]?.run).toMatchObject({
        type: 'hot',
        classificationSource: 'am_start',
        displayedMs: 100,
        amStart: { launchState: 'hot', totalTimeMs: 100, waitTimeMs: 115 },
      });
      expect(oneDisplaySummary.bySource.adb.hot.count).toBe(1);
      expect(oneDisplaySummary.bySource.adb.unknown.count).toBe(0);
      expect(store.snapshot().events).toHaveLength(1);
      expect(store.snapshot().events[0]).toMatchObject({
        kind: 'startup_ttid',
        source: 'adb',
        detail: 'ADB HOT TTID 100 ms',
      });

      // Now test TWO displays inside ONE AM window [30_000, 30_220] in both arrival orders -> MUST stay unassociated!
      const addAm2 = () =>
        store.startups.addAmStart({
          startedAt: 30_000,
          ts: 30_220,
          clockReliable: true,
          activity: `${PKG}/.MainActivity`,
          launchState: 'hot',
          thisTimeMs: 100,
          totalTimeMs: 100,
          waitTimeMs: 110,
          forcedCold: false,
        });
      const addTwoDisplays = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 30_080),
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 30_180),
        ]);

      if (arrivalOrder === 'displayed-first') {
        addTwoDisplays();
        addAm2();
      } else {
        addAm2();
        addTwoDisplays();
      }

      const twoDisplaySummary = summarizeAppStartups(store.startups.list());
      // 1 associated launch from [10_000..10_140] + 3 unassociated rows from [30_000..30_220] = 4 runs total!
      expect(twoDisplaySummary.runs).toHaveLength(4);
      const windowRuns = twoDisplaySummary.runs.filter((e) => (e.run.displayedTs ?? e.run.ts) >= 30_000);
      expect(windowRuns).toHaveLength(3);
      expect(windowRuns.filter((e) => e.run.amStart !== null && e.run.displayedMs !== null)).toHaveLength(0);
      // Timeline has 1 marker for launch 1 + 3 separate markers for the ambiguous group = 4 markers.
      expect(store.snapshot().events).toHaveLength(4);
    };

    runScenario('displayed-first');
    runScenario('am-first');
  });

  it('requires explicit clockReliable === true (omitted counts as false) to allow AM association (Finding 5)', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
    startups.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_110)]);
    // clockReliable omitted -> must NOT set amWindow and must NOT associate!
    startups.addAmStart({
      startedAt: 10_000,
      ts: 10_140,
      activity: `${PKG}/.MainActivity`,
      launchState: 'warm',
      thisTimeMs: 100,
      totalTimeMs: 100,
      waitTimeMs: 112,
      forcedCold: false,
    });
    expect(startups.list()[1]?.amWindow).toBeNull();
    const summary = summarizeAppStartups(startups.list());
    expect(summary.runs).toHaveLength(2);
    expect(summary.runs.every((e) => !(e.run.amStart !== null && e.run.displayedMs !== null))).toBe(true);
  });

  it('never turns AM WaitTime-only output into TTID and emits no marker (Finding 8)', () => {
    const milestones: { kind: string; detail?: string }[] = [];
    const startups = new AppStartups({
      packageName: PKG,
      emit: () => undefined,
      onMilestone: (ev) => milestones.push({ kind: ev.kind, detail: ev.detail }),
    });

    startups.addAmStart({
      startedAt: 10_000,
      ts: 10_180,
      clockReliable: true,
      activity: `${PKG}/.MainActivity`,
      launchState: 'hot',
      thisTimeMs: null,
      totalTimeMs: null,
      waitTimeMs: 180,
      forcedCold: false,
    });

    expect(startups.list()).toHaveLength(1);
    expect(startups.list()[0]).toMatchObject({
      type: 'hot',
      ttidMs: null,
      displayedTs: null,
      amStart: { launchState: 'hot', thisTimeMs: null, totalTimeMs: null, waitTimeMs: 180 },
    });
    expect(milestones).toHaveLength(0);
  });

  it('stores Fully drawn as raw rows and resolves against Displayed at read time in both orders and with a later competing Displayed (Round 6 Finding 4)', () => {
    const runOrder = (fullyDrawnFirst: boolean) => {
      const store = new SessionStore({
        windowMs: 120_000,
        emit: () => undefined,
        now: () => 25_000,
        packageName: PKG,
      });
      const d1 = logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 10_400);
      const d2 = logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 11_900);
      const fd = logLine('ActivityTaskManager', `Fully drawn ${PKG}/.MainActivity: +2s0ms`, 12_000);
      if (fullyDrawnFirst) {
        store.startups.addLogs([fd, d1, d2]);
      } else {
        store.startups.addLogs([d1, d2, fd]);
      }
      const summary = summarizeAppStartups(store.startups.list());
      const ttfdMarkers = store.snapshot().events.filter((ev) => ev.kind === 'startup_ttfd');
      return { rawCount: store.startups.list().length, summary, ttfdMarkers };
    };

    const displayedFirst = runOrder(false);
    const fullyDrawnFirst = runOrder(true);
    expect(displayedFirst.rawCount).toBe(3);
    expect(fullyDrawnFirst.rawCount).toBe(3);
    expect(displayedFirst.summary.runs).toHaveLength(2);
    expect(fullyDrawnFirst.summary.runs).toHaveLength(2);
    expect(displayedFirst.ttfdMarkers).toHaveLength(1);
    expect(fullyDrawnFirst.ttfdMarkers).toHaveLength(1);
    expect(displayedFirst.summary.runs.find((e) => e.run.ts === 10_000)?.run).toMatchObject({
      ttidMs: 400,
      ttfdMs: 2000,
      fullyDrawnTs: 12_000,
      fullyDrawnLogMs: 2000,
    });
    expect(fullyDrawnFirst.summary.runs.find((e) => e.run.ts === 10_000)?.run).toMatchObject({
      ttidMs: 400,
      ttfdMs: 2000,
      fullyDrawnTs: 12_000,
      fullyDrawnLogMs: 2000,
    });
    expect(displayedFirst.summary.runs.find((e) => e.run.ts === 11_500)?.run.ttfdMs).toBeNull();

    // A later competing Displayed with the same implied origin (within 50 ms) breaks uniqueness -> standalone TTFD!
    const store = new SessionStore({
      windowMs: 120_000,
      emit: () => undefined,
      now: () => 25_000,
      packageName: PKG,
    });
    store.startups.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 10_400),
      logLine('ActivityTaskManager', `Fully drawn ${PKG}/.MainActivity: +2s0ms`, 12_000),
    ]);
    expect(summarizeAppStartups(store.startups.list()).runs).toHaveLength(1);
    // Competing Displayed (origin 10_020, within 50 ms of 10_000) arrives later!
    store.startups.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +500ms`, 10_520),
    ]);
    const afterCompete = summarizeAppStartups(store.startups.list());
    expect(afterCompete.runs).toHaveLength(3);
    expect(
      afterCompete.runs.filter((e) => e.run.displayedMs !== null).every((e) => e.run.ttfdMs === null),
    ).toBe(true);
    expect(afterCompete.runs.find((e) => e.run.displayedMs === null)?.run).toMatchObject({
      ttidMs: null,
      ttfdMs: 2000,
      fullyDrawnLogMs: 2000,
    });
    // Still exactly 1 TTFD marker (moved back onto the standalone Fully drawn row).
    expect(store.snapshot().events.filter((ev) => ev.kind === 'startup_ttfd')).toHaveLength(1);
  });

  it('consumes cold-claim opportunity on first eligible Displayed even on redirect mismatch so revisiting A cannot steal cold (Round 6 Finding 1)', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
    // Start proc for A (SplashActivity), first Displayed is B (MainActivity) after redirect, then later Displayed is A (50 ms).
    startups.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 4001:${PKG}/u0a12 for top-activity {${PKG}/.SplashActivity}`,
        10_000,
      ),
    ]);
    startups.noteProcStartTime(4001, 77_000, 10_050);
    startups.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +420ms`, 10_420),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.SplashActivity: +50ms`, 12_050),
    ]);
    // SDK reports B's genuine cold launch on the same process (token 77_000).
    startups.addSdkStartup({
      pid: 4001,
      processStartTicks: 77_000,
      processInstanceId: '1111222233334444',
      revision: 1,
      runId: 1,
      ts: 10_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 400,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    const raw = startups.list();
    expect(raw[0]).toMatchObject({
      activity: `${PKG}.MainActivity`,
      type: 'unknown',
      classificationSource: 'unknown',
    });
    expect(raw[1]).toMatchObject({
      activity: `${PKG}.SplashActivity`,
      type: 'unknown',
      classificationSource: 'unknown',
      ttidMs: 50,
    });
    // Neither ADB row falsely linked its 50 ms revisit to B's SDK cold launch!
    const summary = summarizeAppStartups(raw);
    expect(summary.runs).toHaveLength(3);
    expect(summary.runs.every((e) => !e.linked)).toBe(true);
  });

  it('reconciles classification when Displayed arrives before its buffered Start proc (Ordering Note 1)', () => {
    const store = new SessionStore({
      windowMs: 120_000,
      emit: () => undefined,
      now: () => 12_000,
      packageName: PKG,
    });
    // Displayed arrives BEFORE buffered Start proc.
    store.startups.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 10_400),
    ]);
    expect(store.startups.list()[0]).toMatchObject({ type: 'unknown', pid: null });
    expect(store.snapshot().events[0]?.detail).toBe('ADB TTID 400 ms');

    store.startups.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 4002:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        9_950,
      ),
    ]);
    expect(store.startups.list()[0]).toMatchObject({
      type: 'cold',
      classificationSource: 'process_start',
      pid: 4002,
    });
    expect(store.snapshot().events).toHaveLength(1);
    expect(store.snapshot().events[0]?.detail).toBe('ADB COLD TTID 400 ms');
  });

  it('reassigns token by timestamp on delayed Start proc and does not blacklist a pre-Start proc stat sample (Round 6 Finding 3)', () => {
    // Sequence 3A: unsampled Gen 1 -> stat sample for reused PID (token 200 at 9_100) -> buffered Gen 2 Start proc (9_000).
    // Token 200 must be cleared from Gen 1's old ADB row and reassigned to Gen 2!
    const seqA = new AppStartups({ packageName: PKG, emit: () => undefined });
    seqA.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 5001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        5_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 5_400),
    ]);
    expect(seqA.list()[0]?.processStartTicks).toBeNull();
    // Reused PID stat arrives BEFORE Gen 2's buffered Start proc.
    seqA.noteProcStartTime(5001, 200, 9_100);
    expect(seqA.list()[0]?.processStartTicks).toBe(200);
    // Gen 2's buffered Start proc arrives with ts=9_000 (<= 9_100) -> clears 200 from Gen 1 row, assigns 200 to Gen 2!
    seqA.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 5001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        9_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 9_350),
    ]);
    seqA.addSdkStartup({
      pid: 5001,
      processStartTicks: 200,
      processInstanceId: 'aaaa0000bbbb1111',
      revision: 1,
      runId: 1,
      ts: 9_010,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 340,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    expect(seqA.list()[0]).toMatchObject({ id: 1, processStartTicks: null });
    expect(seqA.list()[1]).toMatchObject({ id: 2, processStartTicks: 200, type: 'cold' });
    const summaryA = summarizeAppStartups(seqA.list());
    expect(summaryA.runs).toHaveLength(2);
    const linkedA = summaryA.runs.find((e) => e.linked);
    expect(linkedA?.run.id).toBe(3);
    expect(linkedA?.linkedAdbRun?.id).toBe(2);
    expect(summaryA.runs.find((e) => e.run.id === 1)?.linked).toBe(false);

    // Sequence 3B: stat sample just BEFORE Start proc (8_980 < 9_000) must NOT blacklist token 200 for the session!
    const seqB = new AppStartups({ packageName: PKG, emit: () => undefined });
    seqB.noteProcStartTime(5002, 200, 8_980);
    seqB.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 5002:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        9_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 9_350),
    ]);
    expect(seqB.list()[0]?.processStartTicks).toBeNull();
    // Next cpuTick at 9_980 (>= 9_000) samples 200 again -> attaches cleanly to Gen 2!
    seqB.noteProcStartTime(5002, 200, 9_980);
    expect(seqB.list()[0]?.processStartTicks).toBe(200);

    // Contradiction fallback: if an earlier corroborated gen held token 100 from 5_100 AND a post-boundary stat
    // STILL reports token 100 at 9_500, clear 100 from BOTH rows so neither can falsely link.
    const seqC = new AppStartups({ packageName: PKG, emit: () => undefined });
    seqC.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 5003:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        5_000,
      ),
    ]);
    seqC.noteProcStartTime(5003, 100, 5_100);
    seqC.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 5_400),
      logLine(
        'ActivityManager',
        `Start proc 5003:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        9_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 9_350),
    ]);
    seqC.noteProcStartTime(5003, 100, 9_500);
    expect(seqC.list()[0]?.processStartTicks).toBeNull();
    expect(seqC.list()[1]?.processStartTicks).toBeNull();
  });

  it('evicts associated AM/Displayed pairs as one unit at the cap in both orders and ignores replays of evicted SDK runs (Round 6 Finding 2)', () => {
    const testCapOrder = (amFirst: boolean) => {
      let now = 10_000;
      const store = new SessionStore({
        windowMs: 600_000,
        emit: () => undefined,
        now: () => now,
        packageName: PKG,
      });
      const addDisplayed = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
        ]);
      const addAm = () =>
        store.startups.addAmStart({
          startedAt: 10_000,
          ts: 10_120,
          clockReliable: true,
          activity: `${PKG}/.MainActivity`,
          launchState: 'hot',
          thisTimeMs: 100,
          totalTimeMs: 100,
          waitTimeMs: 108,
          forcedCold: false,
        });
      if (amFirst) {
        addAm();
        addDisplayed();
      } else {
        addDisplayed();
        addAm();
      }
      // Push 49 unrelated rows so total hits 51 (> MAX_STARTUP_RUNS = 50), triggering eviction of the pair.
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) {
        now = 20_000 + i * 1000;
        store.startups.addSdkStartup({
          pid: 6000 + i,
          processStartTicks: 10_000 + i,
          processInstanceId: String(i + 1).padStart(16, '0'),
          revision: 1,
          runId: 1,
          ts: now,
          launchType: 'cold',
          classificationSource: 'sdk_lifecycle',
          activity: `${PKG}.MainActivity`,
          ttidMs: 250,
          ttfdMs: null,
          phases: [],
          milestones: [],
        });
      }
      const hotMarkers = store
        .snapshot()
        .events.filter((ev) => ev.kind === 'startup_ttid' && ev.ts === 10_100);
      return { hotMarkers, remainingIds: store.startups.list().map((r) => r.id) };
    };

    const displayedFirst = testCapOrder(false);
    const amFirst = testCapOrder(true);
    // Both orders keep EXACTLY ONE `ADB HOT TTID 100 ms` marker and neither row of the evicted pair remains orphaned!
    expect(displayedFirst.hotMarkers).toHaveLength(1);
    expect(displayedFirst.hotMarkers[0]?.detail).toBe('ADB HOT TTID 100 ms');
    expect(displayedFirst.remainingIds.includes(1)).toBe(false);
    expect(displayedFirst.remainingIds.includes(2)).toBe(false);

    expect(amFirst.hotMarkers).toHaveLength(1);
    expect(amFirst.hotMarkers[0]?.detail).toBe('ADB HOT TTID 100 ms');
    expect(amFirst.remainingIds.includes(1)).toBe(false);
    expect(amFirst.remainingIds.includes(2)).toBe(false);

    // SDK reconnect replay of an evicted run at the cap must be ignored (no second marker, no displacement of newer rows)!
    let now = 10_000;
    const sdkStore = new SessionStore({
      windowMs: 600_000,
      emit: () => undefined,
      now: () => now,
      packageName: PKG,
    });
    const firstSdk = {
      pid: 7001,
      processStartTicks: 90_001,
      processInstanceId: 'deadbeef00000001',
      revision: 1,
      runId: 1,
      ts: 10_000,
      launchType: 'cold' as const,
      classificationSource: 'sdk_lifecycle' as const,
      activity: `${PKG}.MainActivity`,
      ttidMs: 300,
      ttfdMs: null,
      phases: [],
      milestones: [],
    };
    sdkStore.startups.addSdkStartup(firstSdk);
    for (let i = 1; i <= MAX_STARTUP_RUNS; i += 1) {
      now = 20_000 + i * 1000;
      sdkStore.startups.addSdkStartup({
        ...firstSdk,
        pid: 7001 + i,
        processStartTicks: 90_001 + i,
        processInstanceId: `deadbeef${String(i + 1).padStart(8, '0')}`,
        ts: now,
      });
    }
    const idsBeforeReplay = sdkStore.startups.list().map((r) => r.id);
    const markersBeforeReplay = sdkStore.snapshot().events.filter((ev) => ev.ts === 10_300);
    expect(idsBeforeReplay).toHaveLength(MAX_STARTUP_RUNS);
    expect(idsBeforeReplay[0]).toBe(2);
    expect(markersBeforeReplay).toHaveLength(1);

    // Reconnect replays the evicted firstSdk -> MUST be ignored!
    expect(sdkStore.startups.addSdkStartup(firstSdk)).toBeNull();
    expect(sdkStore.startups.list().map((r) => r.id)).toEqual(idsBeforeReplay);
    expect(sdkStore.snapshot().events.filter((ev) => ev.ts === 10_300)).toHaveLength(1);
  });

  it('keys tokenless SDK deduplication by (pid, processInstanceId, runId) without linking to ADB, and ignores stale revisions (Round 6 Finding 5 & Ordering Note 2)', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
    // ADB cold row on PID 8001 with kernel token 55_000.
    startups.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 8001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        10_000,
      ),
    ]);
    startups.noteProcStartTime(8001, 55_000, 10_050);
    startups.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 10_400)]);

    // Process 1 (PID 8001, tokenless) sends runId 1 with processInstanceId A.
    startups.addSdkStartup({
      pid: 8001,
      processStartTicks: null,
      processInstanceId: '000000000000000a',
      revision: 1,
      runId: 1,
      ts: 10_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 380,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    // Revision 2 adds TTFD = 900.
    startups.addSdkStartup({
      pid: 8001,
      processStartTicks: null,
      processInstanceId: '000000000000000a',
      revision: 2,
      runId: 1,
      ts: 10_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 380,
      ttfdMs: 900,
      phases: [],
      milestones: [],
    });
    // Stale revision 1 delivered out of order must NOT overwrite revision 2's TTFD!
    startups.addSdkStartup({
      pid: 8001,
      processStartTicks: null,
      processInstanceId: '000000000000000a',
      revision: 1,
      runId: 1,
      ts: 10_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 380,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    // Process 2 reuses PID 8001 (also tokenless) with distinct processInstanceId B and runId 1 -> MUST NOT collide!
    startups.addSdkStartup({
      pid: 8001,
      processStartTicks: null,
      processInstanceId: '000000000000000b',
      revision: 1,
      runId: 1,
      ts: 20_020,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 310,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    const raw = startups.list();
    expect(raw).toHaveLength(3);
    expect(raw[1]).toMatchObject({
      source: 'sdk',
      pid: 8001,
      processStartTicks: null,
      ttidMs: 380,
      ttfdMs: 900,
    });
    expect(raw[2]).toMatchObject({
      source: 'sdk',
      pid: 8001,
      processStartTicks: null,
      ttidMs: 310,
      ttfdMs: null,
    });
    // Tokenless SDK rows MUST NOT link with ADB cold row (kernel processStartTicks is still required for ADB linking).
    const summary = summarizeAppStartups(raw);
    expect(summary.runs).toHaveLength(3);
    expect(summary.runs.every((e) => !e.linked)).toBe(true);
  });

  it('finalizes markers for an evicted ADB pair when the matching partner itself arrives as row 51 in both orders (Round 7 Finding 1)', () => {
    const runAtCap = (fullyDrawnFirst: boolean) => {
      let now = 10_000;
      const store = new SessionStore({
        windowMs: 600_000,
        emit: () => undefined,
        now: () => now,
        packageName: PKG,
      });
      const addDisplayed = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
        ]);
      const addFullyDrawn = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Fully drawn ${PKG}/.MainActivity: +300ms`, 10_300),
        ]);

      // Row 1: first half of the pair.
      if (fullyDrawnFirst) addFullyDrawn();
      else addDisplayed();

      // Rows 2..50: 49 unrelated runs fill the store to MAX_STARTUP_RUNS (50).
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) {
        now = 20_000 + i * 1000;
        store.startups.addSdkStartup({
          pid: 9000 + i,
          processStartTicks: 20_000 + i,
          processInstanceId: `f1000000${String(i + 1).padStart(8, '0')}`,
          revision: 1,
          runId: 1,
          ts: now,
          launchType: 'cold',
          classificationSource: 'sdk_lifecycle',
          activity: `${PKG}.MainActivity`,
          ttidMs: 200,
          ttfdMs: null,
          phases: [],
          milestones: [],
        });
      }

      // Row 51: matching partner arrives, triggering atomic eviction of {1, 51}.
      if (fullyDrawnFirst) addDisplayed();
      else addFullyDrawn();

      const launchMarkers = store
        .snapshot()
        .events.filter(
          (ev) =>
            (ev.kind === 'startup_ttid' && ev.ts === 10_100) ||
            (ev.kind === 'startup_ttfd' && ev.ts === 10_300),
        );
      return {
        launchMarkers,
        retainedIds: store.startups.list().map((r) => r.id),
      };
    };

    const displayedFirst = runAtCap(false);
    const fullyDrawnFirst = runAtCap(true);

    for (const result of [displayedFirst, fullyDrawnFirst]) {
      expect(result.retainedIds).toHaveLength(MAX_STARTUP_RUNS - 1);
      expect(result.retainedIds.includes(1)).toBe(false);
      expect(result.retainedIds.includes(MAX_STARTUP_RUNS + 1)).toBe(false);
      expect(result.launchMarkers).toHaveLength(2);
      expect(result.launchMarkers.map((ev) => ev.detail).sort()).toEqual([
        'ADB TTFD 300 ms',
        'ADB TTID 100 ms',
      ]);
      // Both markers belong to the same Displayed run id (no orphaned standalone marker left behind).
      expect(result.launchMarkers[0]?.startupRunId).toBe(result.launchMarkers[1]?.startupRunId);
    }
  });

  it('never exposes a 51-row intermediate snapshot inside the broadcast callback so resyncing clients agree with server eviction in both orders (Round 8 Blocking)', () => {
    const runResyncAtCap = (amFirst: boolean) => {
      let now = 10_000;
      const resyncSnapshots: ReturnType<SessionStore['snapshot']>[] = [];
      let takeSnapshotOnNextAppStartup = false;
      const observedLengthsDuringEmit: number[] = [];

      const store = new SessionStore({
        windowMs: 600_000,
        emit: (msg) => {
          const snap = store.snapshot();
          observedLengthsDuringEmit.push((snap.appStartups ?? []).length);
          // Simulate wsGateway's synchronous resync snapshot inside broadcast() when row 51 is emitted.
          if (takeSnapshotOnNextAppStartup && msg.type === 'appStartup') {
            takeSnapshotOnNextAppStartup = false;
            resyncSnapshots.push(snap);
          }
        },
        now: () => now,
        packageName: PKG,
      });

      const addDisplayed = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
        ]);
      const addAm = () =>
        store.startups.addAmStart({
          startedAt: 10_000,
          ts: 10_120,
          clockReliable: true,
          activity: `${PKG}/.MainActivity`,
          launchState: 'hot',
          thisTimeMs: 100,
          totalTimeMs: 100,
          waitTimeMs: 108,
          forcedCold: false,
        });

      // Rows 1 & 2: associated AM + Displayed pair in either arrival order.
      if (amFirst) {
        addAm();
        addDisplayed();
      } else {
        addDisplayed();
        addAm();
      }

      // Rows 3..50: 48 unrelated SDK runs fill the store to MAX_STARTUP_RUNS (50).
      for (let i = 0; i < MAX_STARTUP_RUNS - 2; i += 1) {
        now = 20_000 + i * 1000;
        store.startups.addSdkStartup({
          pid: 9200 + i,
          processStartTicks: 30_000 + i,
          processInstanceId: `f8000000${String(i + 1).padStart(8, '0')}`,
          revision: 1,
          runId: 1,
          ts: now,
          launchType: 'cold',
          classificationSource: 'sdk_lifecycle',
          activity: `${PKG}.MainActivity`,
          ttidMs: 200,
          ttfdMs: null,
          phases: [],
          milestones: [],
        });
      }

      // Row 51 arrives and triggers atomic eviction of {1, 2}; a recovering WS client takes snapshot inside broadcast.
      takeSnapshotOnNextAppStartup = true;
      now = 20_000 + MAX_STARTUP_RUNS * 1000;
      store.startups.addSdkStartup({
        pid: 9999,
        processStartTicks: 39_999,
        processInstanceId: 'f800000099999999',
        revision: 1,
        runId: 1,
        ts: now,
        launchType: 'cold',
        classificationSource: 'sdk_lifecycle',
        activity: `${PKG}.MainActivity`,
        ttidMs: 200,
        ttfdMs: null,
        phases: [],
        milestones: [],
      });

      const serverRuns = store.startups.list();
      expect(resyncSnapshots).toHaveLength(1);
      const snapshotRuns = resyncSnapshots[0]?.appStartups ?? [];
      // Even if a client naively slices the snapshot to MAX_STARTUP_RUNS, it must agree with server counts!
      const dashboardNaiveSlice = [...snapshotRuns].sort((a, b) => a.id - b.id).slice(-MAX_STARTUP_RUNS);
      return {
        maxObservedLength: Math.max(...observedLengthsDuringEmit),
        serverSummary: summarizeAppStartups(serverRuns),
        resyncSummary: summarizeAppStartups(dashboardNaiveSlice),
        serverAdbCount: serverRuns.filter((r) => r.source === 'adb').length,
        resyncAdbCount: dashboardNaiveSlice.filter((r) => r.source === 'adb').length,
      };
    };

    for (const result of [runResyncAtCap(false), runResyncAtCap(true)]) {
      expect(result.maxObservedLength).toBeLessThanOrEqual(MAX_STARTUP_RUNS);
      expect(result.serverAdbCount).toBe(0);
      expect(result.resyncAdbCount).toBe(0);
      expect(result.resyncSummary.runs).toHaveLength(result.serverSummary.runs.length);
      expect(result.resyncSummary.bySource.adb.hot.count).toBe(0);
      expect(result.resyncSummary.bySource.adb.unknown.count).toBe(0);
    }
  });

  it('broadcasts authoritative appStartupRemoved and never emits an evicted appStartup row across all callback indices (AM-first, Displayed-first, and row-2-correction) (Round 10)', () => {
    const reduceDashboardStartups = (rows: AppStartupRun[], msg: ServerMessage): AppStartupRun[] => {
      if (msg.type === 'snapshot') {
        return capAppStartupRuns(
          [...(msg.snapshot.appStartups ?? [])].sort((a, b) => a.id - b.id),
          MAX_STARTUP_RUNS,
        ).kept;
      }
      if (msg.type === 'appStartupRemoved') {
        const removed = new Set(msg.ids);
        return rows.filter((known) => !removed.has(known.id));
      }
      if (msg.type === 'appStartup') {
        const others = rows.filter((known) => known.id !== msg.run.id);
        return capAppStartupRuns(
          [...others, msg.run].sort((a, b) => a.id - b.id),
          MAX_STARTUP_RUNS,
        ).kept;
      }
      return rows;
    };

    const verifyAllCallbacks = (scenario: 'displayed_first' | 'am_first' | 'row2_correction') => {
      let now = 10_000;
      let recording = false;
      const trace: { msg: ServerMessage; snapshot: ReturnType<SessionStore['snapshot']> }[] = [];
      let liveRows: AppStartupRun[] = [];

      const store = new SessionStore({
        windowMs: 600_000,
        emit: (msg) => {
          liveRows = reduceDashboardStartups(liveRows, msg);
          if (recording) {
            trace.push({ msg, snapshot: store.snapshot() });
          }
        },
        now: () => now,
        packageName: PKG,
      });

      const addFiller = (index: number) => {
        now = 20_000 + index * 1000;
        store.startups.addSdkStartup({
          pid: 9300 + index,
          processStartTicks: 40_000 + index,
          processInstanceId: `f9000000${String(index + 1).padStart(8, '0')}`,
          revision: 1,
          runId: 1,
          ts: now,
          launchType: 'cold',
          classificationSource: 'sdk_lifecycle',
          activity: `${PKG}.MainActivity`,
          ttidMs: 200,
          ttfdMs: null,
          phases: [],
          milestones: [],
        });
      };

      if (scenario === 'displayed_first' || scenario === 'am_first') {
        const addDisplayed = () =>
          store.startups.addLogs([
            logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
          ]);
        const addAm = () =>
          store.startups.addAmStart({
            startedAt: 10_000,
            ts: 10_120,
            clockReliable: true,
            activity: `${PKG}/.MainActivity`,
            launchState: 'hot',
            thisTimeMs: 100,
            totalTimeMs: 100,
            waitTimeMs: 108,
            forcedCold: false,
          });
        if (scenario === 'am_first') {
          addAm();
          for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
          recording = true;
          addDisplayed(); // Row 51 matches AM row 1 -> evicts {1, 51}.
        } else {
          addDisplayed();
          for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
          recording = true;
          addAm(); // Row 51 matches Displayed row 1 -> evicts {1, 51}.
        }
      } else {
        store.startups.addLogs([
          logLine(
            'ActivityManager',
            `Start proc 9501:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
            10_000,
          ),
        ]);
        store.startups.addAmStart({
          startedAt: 10_050,
          ts: 10_250,
          clockReliable: true,
          activity: `${PKG}/.MainActivity`,
          launchState: 'hot',
          thisTimeMs: 100,
          totalTimeMs: 100,
          waitTimeMs: 108,
          forcedCold: false,
        });
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_300),
        ]);
        expect(store.startups.list()[1]).toMatchObject({ id: 2, type: 'cold' });
        for (let i = 0; i < MAX_STARTUP_RUNS - 2; i += 1) addFiller(i);
        recording = true;
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_200),
        ]);
      }

      const serverIds = store.startups.list().map((r) => r.id);
      expect(serverIds).toHaveLength(MAX_STARTUP_RUNS - 1);
      expect(trace.length).toBeGreaterThanOrEqual(2);
      // Authoritative removal is broadcast first; evicted row 51 is NEVER broadcast as an appStartup upsert.
      expect(trace[0]?.msg).toEqual({ type: 'appStartupRemoved', ids: [1, MAX_STARTUP_RUNS + 1] });
      for (const step of trace) {
        if (step.msg.type === 'appStartup') {
          expect(serverIds).toContain(step.msg.run.id);
        }
      }
      if (scenario === 'row2_correction') {
        expect(store.startups.list()[0]).toMatchObject({ id: 2, type: 'unknown' });
        expect(trace.filter((t) => t.msg.type === 'appStartup')).toHaveLength(1);
      } else {
        expect(trace.filter((t) => t.msg.type === 'appStartup')).toHaveLength(0);
      }

      expect(liveRows.map((r) => r.id)).toEqual(serverIds);
      for (let k = 0; k < trace.length; k += 1) {
        let clientRows = reduceDashboardStartups([], {
          type: 'snapshot',
          snapshot: trace[k]!.snapshot,
        });
        for (let j = k + 1; j < trace.length; j += 1) {
          clientRows = reduceDashboardStartups(clientRows, trace[j]!.msg);
        }
        expect(
          clientRows.map((r) => r.id),
          `scenario=${scenario} resyncAt=${k} (${trace[k]!.msg.type})`,
        ).toEqual(serverIds);
      }
    };

    verifyAllCallbacks('displayed_first');
    verifyAllCallbacks('am_first');
    verifyAllCallbacks('row2_correction');
  });

  it('never rebinds Displayed to a dead PID and preserves a newer observed PID while its stat token is pending in both orders (Round 7 Finding 2)', () => {
    const runSequence = (displayedBeforeStat: boolean, passDeathTimestamp: boolean) => {
      const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
      // Historical PID 2001 starts and gets token 100, then dies.
      startups.addLogs([
        logLine(
          'ActivityManager',
          `Start proc 2001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
          5_000,
        ),
      ]);
      startups.noteProcStartTime(2001, 100, 5_100);
      startups.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`, 5_400)]);
      if (passDeathTimestamp) startups.noteProcessDied(2001, 10_000);
      else startups.noteProcessDied(2001);

      // pidof discovers newer PID 3002 with no new Start proc line.
      startups.noteProcessStart(3002, 12_000, false, null);
      if (displayedBeforeStat) {
        startups.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +250ms`, 12_400)]);
        // While 3002's token is still pending, row must keep PID 3002 (never dead PID 2001 / token 100).
        expect(startups.list()[1]).toMatchObject({ pid: 3002, processStartTicks: null });
        startups.noteProcStartTime(3002, 200, 12_500);
      } else {
        startups.noteProcStartTime(3002, 200, 12_200);
        startups.addLogs([logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +250ms`, 12_400)]);
      }
      return startups.list()[1];
    };

    expect(runSequence(true, true)).toMatchObject({
      pid: 3002,
      processStartTicks: 200,
      type: 'unknown',
      ttidMs: 250,
    });
    expect(runSequence(false, true)).toMatchObject({
      pid: 3002,
      processStartTicks: 200,
      type: 'unknown',
      ttidMs: 250,
    });
    // Also works when noteProcessDied is called without an explicit timestamp.
    expect(runSequence(true, false)).toMatchObject({
      pid: 3002,
      processStartTicks: 200,
      type: 'unknown',
      ttidMs: 250,
    });
  });

  it('discards empty poll-only generations after rebinding Displayed to buffered Start proc so repeated tokens are not falsely contradicted (Round 7 Finding 3)', () => {
    const runOrder = (displayedBeforeStartProc: boolean) => {
      const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
      // Stat sample for token 222 arrives just BEFORE the Start proc log timestamp (8_980 < 9_000).
      startups.noteProcStartTime(4001, 222, 8_980);
      const displayedLog = logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +350ms`, 9_350);
      const startProcLog = logLine(
        'ActivityManager',
        `Start proc 4001:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        9_000,
      );
      if (displayedBeforeStartProc) {
        startups.addLogs([displayedLog]);
        startups.addLogs([startProcLog]);
      } else {
        startups.addLogs([startProcLog]);
        startups.addLogs([displayedLog]);
      }
      // Two subsequent post-Start proc stat samples report token 222.
      startups.noteProcStartTime(4001, 222, 9_500);
      startups.noteProcStartTime(4001, 222, 10_500);

      startups.addSdkStartup({
        pid: 4001,
        processStartTicks: 222,
        processInstanceId: 'cafe0000babe0001',
        revision: 1,
        runId: 1,
        ts: 9_020,
        launchType: 'cold',
        classificationSource: 'sdk_lifecycle',
        activity: `${PKG}.MainActivity`,
        ttidMs: 330,
        ttfdMs: null,
        phases: [],
        milestones: [],
      });
      return summarizeAppStartups(startups.list());
    };

    const startProcFirst = runOrder(false);
    const displayedFirst = runOrder(true);
    for (const summary of [startProcFirst, displayedFirst]) {
      expect(summary.runs).toHaveLength(1);
      expect(summary.runs[0]?.linked).toBe(true);
      expect(summary.runs[0]?.run).toMatchObject({ source: 'sdk', pid: 4001, processStartTicks: 222 });
      expect(summary.runs[0]?.linkedAdbRun).toMatchObject({
        source: 'adb',
        type: 'cold',
        pid: 4001,
        processStartTicks: 222,
        ttidMs: 350,
      });
    }
  });

  it('ignores unnumbered SDK updates once a key has a numbered revision while keeping updates from consistently unnumbered senders (Round 7 Finding 4)', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });

    // Key A: versioned sender reaches revision 2 with TTFD = 900.
    startups.addSdkStartup({
      pid: 8101,
      processStartTicks: 60_001,
      processInstanceId: '000000000000010a',
      revision: 2,
      runId: 1,
      ts: 10_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 350,
      ttfdMs: 900,
      phases: [],
      milestones: [],
    });
    // Unnumbered stale payload for Key A must be IGNORED (must not clear TTFD).
    startups.addSdkStartup({
      pid: 8101,
      processStartTicks: 60_001,
      processInstanceId: '000000000000010a',
      runId: 1,
      ts: 10_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 350,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });

    // Key B: sender consistently omits `revision` -> later unnumbered updates continue working.
    startups.addSdkStartup({
      pid: 8102,
      processStartTicks: 60_002,
      processInstanceId: '000000000000010b',
      runId: 1,
      ts: 20_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 400,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    startups.addSdkStartup({
      pid: 8102,
      processStartTicks: 60_002,
      processInstanceId: '000000000000010b',
      runId: 1,
      ts: 20_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 400,
      ttfdMs: 1100,
      phases: [],
      milestones: [],
    });

    expect(startups.list()).toHaveLength(2);
    expect(startups.list()[0]).toMatchObject({ pid: 8101, ttidMs: 350, ttfdMs: 900 });
    expect(startups.list()[1]).toMatchObject({ pid: 8102, ttidMs: 400, ttfdMs: 1100 });
  });

  it('classifies ADB cold ONLY when activity Start proc component matches Displayed (conflicts & service starts stay unknown) (Findings 5 & 6)', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });

    // 1. Service start followed by display 30 minutes later -> unknown.
    startups.addLogs([
      logLine('ActivityManager', `Start proc 3001:${PKG}/u0a12 for service {${PKG}/.SyncService}`, 10_000),
    ]);
    startups.noteProcStartTime(3001, 44_000, 10_100);
    const thirtyMinLater = 10_000 + 30 * 60_000;
    startups.addLogs([
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +280ms`, thirtyMinLater),
    ]);
    expect(startups.list()[0]).toMatchObject({
      id: 1,
      pid: 3001,
      type: 'unknown',
      classificationSource: 'unknown',
    });

    // 2. Activity Start proc for SplashActivity, but Displayed is OtherActivity (conflicting component) -> unknown!
    startups.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 3002:${PKG}/u0a12 for top-activity {${PKG}/.SplashActivity}`,
        thirtyMinLater + 5_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.OtherActivity: +350ms`, thirtyMinLater + 5_350),
    ]);
    expect(startups.list()[1]).toMatchObject({
      id: 2,
      pid: 3002,
      activity: `${PKG}.OtherActivity`,
      type: 'unknown',
      classificationSource: 'unknown',
    });

    // 3. Activity Start proc for MainActivity matching Displayed MainActivity within 10 s -> cold!
    startups.addLogs([
      logLine(
        'ActivityManager',
        `Start proc 3003:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
        thirtyMinLater + 10_000,
      ),
      logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +450ms`, thirtyMinLater + 10_450),
    ]);
    expect(startups.list()[2]).toMatchObject({
      id: 3,
      pid: 3003,
      type: 'cold',
      classificationSource: 'process_start',
      ttidMs: 450,
    });
  });

  it('labels markers with source and removes stale COLD TTID marker when an SDK correction clears TTID to null (Finding 6)', () => {
    let now = 10_000;
    const emitted: ServerMessage[] = [];
    const store = new SessionStore({
      windowMs: 120_000,
      emit: (msg) => emitted.push(msg),
      now: () => now,
      packageName: PKG,
    });

    store.startups.addSdkStartup({
      pid: 2001,
      processStartTicks: 50_000,
      runId: 1,
      ts: 10_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 240,
      ttfdMs: null,
      phases: [{ kind: 'first_frame', startMs: 160, durationMs: 80 }],
      milestones: [{ name: 'first_frame', offsetMs: 240 }],
    });

    expect(store.snapshot().events).toEqual([
      {
        ts: 10_240,
        kind: 'startup_ttid',
        pid: 2001,
        source: 'sdk',
        detail: 'SDK COLD TTID 240 ms',
        startupRunId: 1,
      },
    ]);

    now = 40_300;
    store.startups.addSdkStartup({
      pid: 2001,
      processStartTicks: 50_000,
      runId: 1,
      ts: 40_000,
      launchType: 'warm',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: null,
      ttfdMs: null,
      phases: [
        { kind: 'activity_on_create', startMs: 0, durationMs: 120 },
        { kind: 'first_frame', startMs: 120, durationMs: 80 },
      ],
      milestones: [{ name: 'first_frame', offsetMs: 200 }],
    });

    expect(store.snapshot().events).toEqual([]);
    expect(emitted).toContainEqual({ type: 'eventRemoved', kind: 'startup_ttid', startupRunId: 1 });
    expect(store.startups.list()).toHaveLength(1);
    expect(store.startups.list()[0]).toMatchObject({ id: 1, type: 'warm', ttidMs: null, displayedTs: null });

    const countBefore = emitted.length;
    expect(store.snapshot().appStartups).toHaveLength(1);
    expect(store.startups.list()).toHaveLength(1);
    expect(emitted.length).toBe(countBefore);
  });

  it('caps retained runs at MAX_STARTUP_RUNS by dropping the oldest', () => {
    const startups = new AppStartups({ packageName: PKG, emit: () => undefined });
    for (let i = 1; i <= MAX_STARTUP_RUNS + 10; i += 1) {
      startups.addSdkStartup({
        pid: 2000 + i,
        processStartTicks: i * 100,
        runId: 1,
        ts: i * 10_000,
        launchType: 'cold',
        classificationSource: 'sdk_lifecycle',
        activity: `${PKG}.MainActivity`,
        ttidMs: 250,
        ttfdMs: null,
        phases: [],
        milestones: [],
      });
    }
    expect(startups.list()).toHaveLength(MAX_STARTUP_RUNS);
    expect(startups.list()[0]?.id).toBe(11);
  });
});

describe('ProfilingSession startup collection & SDK v15', () => {
  const START = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ now: START });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('disables AM association when device date +%s%3N falls back to whole-second precision (Finding 5)', async () => {
    const device = new FakeDevice();
    const adb = new FakeAdb(
      () => '',
      (command) => {
        if (command === 'date +%s%3N') {
          // Simulate shell without %N support -> whole-second fallback (`precision: 'sec'`).
          return `${Math.floor((START - 5000) / 1000)}%3N\n`;
        }
        return device.handle(command);
      },
    );
    const session = new ProfilingSession({
      adb,
      serial: 'emulator-5554',
      packageName: PKG,
      emit: () => undefined,
    });
    await session.start();

    const tDisplayedDevice = START - 5000 + 200;
    const sec = Math.floor(tDisplayedDevice / 1000);
    const ms = String(tDisplayedDevice % 1000).padStart(3, '0');
    adb.startupLogcats[0]?.child.stdout.write(
      `   ${sec}.${ms}   500   500 I ActivityTaskManager: Displayed ${PKG}/.MainActivity: +100ms\n`,
    );
    await vi.advanceTimersByTimeAsync(300);

    session.recordAmStartLaunch({
      startedAt: START,
      ts: START + 300,
      activity: `${PKG}/.MainActivity`,
      launchState: 'hot',
      thisTimeMs: 100,
      totalTimeMs: 100,
      waitTimeMs: 110,
      forcedCold: false,
    });

    // Whole-second clock fallback -> AM row has amWindow: null and stays unassociated!
    const stored = session.appStartups();
    expect(stored).toHaveLength(2);
    expect(stored[1]?.amWindow).toBeNull();
    expect(summarizeAppStartups(stored).runs).toHaveLength(2);
    session.stop();
  });

  it('quietly drops replayed SDK runs that finished minutes before the session, without a clock error', async () => {
    const device = new FakeDevice();
    const adb = new FakeAdb(
      () => '',
      (command) => device.handle(command),
    );
    const emitted: { type: string }[] = [];
    const session = new ProfilingSession({
      adb,
      serial: 'emulator-5554',
      packageName: PKG,
      emit: (message) => emitted.push(message),
    });
    await session.start();
    await vi.advanceTimersByTimeAsync(300);

    const handler = session.attachSdk(
      { ...HELLO, packageName: PKG, processName: PKG, pid: 1105, protocolVersion: DEVICE_PROTOCOL_V15 },
      new FakeLink(DEVICE_PROTOCOL_V15),
      true,
      true,
    );
    // Run 1 of a process that started 10 minutes before the session, replayed on link (device clock = laptop - 5 s).
    handler.onMessage({
      type: 'appStartup',
      runId: 1,
      ts: START - 5000 - 600_000,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 420,
      ttfdMs: null,
      phases: [],
      milestones: [],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(session.appStartups().filter((run) => run.source === 'sdk')).toEqual([]);
    expect(emitted.filter((message) => message.type === 'error')).toEqual([]);
    session.stop();
  });

  it('does NOT copy cached ADB /proc startTime onto SDK reports and keeps warm runs separate per source', async () => {
    const device = new FakeDevice();
    const adb = new FakeAdb(
      () => '',
      (command) => device.handle(command),
    );
    const session = new ProfilingSession({
      adb,
      serial: 'emulator-5554',
      packageName: PKG,
      emit: () => undefined,
    });

    await session.start();
    expect(adb.startupLogcats).toHaveLength(1);
    expect(adb.startupLogcats[0]?.args).toContain('ActivityTaskManager:I');

    const tDisplayedDevice = START - 5000 + 200;
    const sec = Math.floor(tDisplayedDevice / 1000);
    const ms = String(tDisplayedDevice % 1000).padStart(3, '0');
    adb.startupLogcats[0]?.child.stdout.write(
      `   ${sec}.${ms}   500   500 I ActivityTaskManager: Displayed ${PKG}/.MainActivity: +350ms\n`,
    );
    await vi.advanceTimersByTimeAsync(300);

    const link = new FakeLink(DEVICE_PROTOCOL_V15);
    const handler = session.attachSdk(
      { ...HELLO, packageName: PKG, processName: PKG, pid: 1105, protocolVersion: DEVICE_PROTOCOL_V15 },
      link,
      true,
      true,
    );
    handler.onMessage({
      type: 'appStartup',
      runId: 1,
      ts: tDisplayedDevice - 350,
      launchType: 'warm',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 348,
      ttfdMs: 610,
      phases: [{ kind: 'first_frame', startMs: 210, durationMs: 138 }],
      milestones: [{ name: 'first_frame', offsetMs: 348 }],
    });

    const runs = session.appStartups();
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      source: 'adb',
      type: 'unknown',
      ttidMs: 350,
      processStartTicks: device.startTime,
    });
    expect(runs[1]).toMatchObject({
      source: 'sdk',
      type: 'warm',
      ttidMs: 348,
      ttfdMs: 610,
      processStartTicks: null,
    });

    const oldLink = new FakeLink(DEVICE_PROTOCOL_V14);
    const oldHandler = session.attachSdk(
      { ...HELLO, packageName: PKG, processName: PKG, pid: 1105, protocolVersion: DEVICE_PROTOCOL_V14 },
      oldLink,
      true,
      true,
    );
    oldHandler.onMessage({ type: 'heartbeat', ts: START + 3000, droppedMessages: 0 });
    expect(session.state.sdk?.protocolVersion).toBe(DEVICE_PROTOCOL_V14);

    session.stop();
  });

  it('links cold ADB and SDK rows via post-Start proc /proc startTime and separates a reused PID 3.5 s later (Finding 1)', async () => {
    const device = new FakeDevice();
    const adb = new FakeAdb(
      () => '',
      (command) => device.handle(command),
    );
    const session = new ProfilingSession({
      adb,
      serial: 'emulator-5554',
      packageName: PKG,
      emit: () => undefined,
    });
    const writeLog = (deviceMs: number, tag: string, msg: string) => {
      const sec = Math.floor(deviceMs / 1000);
      const ms = String(deviceMs % 1000).padStart(3, '0');
      adb.startupLogcats[0]?.child.stdout.write(`   ${sec}.${ms}   500   500 I ${tag}: ${msg}\n`);
    };

    await session.start();
    const token1 = device.startTime;
    const t1Device = START - 5000 + 200;
    // Buffered Start proc at t1Device - 400 (predates cpuTick at START) -> corroborates initial cpuTick token1!
    writeLog(
      t1Device - 400,
      'ActivityManager',
      `Start proc 1105:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
    );
    writeLog(t1Device, 'ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +400ms`);
    await vi.advanceTimersByTimeAsync(300);

    const link1 = new FakeLink(DEVICE_PROTOCOL_V15);
    const h1 = session.attachSdk(
      { ...HELLO, packageName: PKG, processName: PKG, pid: 1105, protocolVersion: DEVICE_PROTOCOL_V15 },
      link1,
      true,
      true,
    );
    h1.onMessage({
      type: 'appStartup',
      runId: 1,
      ts: t1Device - 390,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 390,
      ttfdMs: null,
      phases: [],
      milestones: [],
      processStartTicks: token1,
    });

    // 3.5 s later, PID 1105 is reused: Start proc + Displayed arrive BEFORE cpuTick notices the new startTime!
    await vi.advanceTimersByTimeAsync(2800);
    device.startTime += 350;
    const token2 = device.startTime;

    const t2Device = START + 3100 - 5000 + 360;
    writeLog(
      t2Device - 360,
      'ActivityManager',
      `Start proc 1105:${PKG}/u0a12 for top-activity {${PKG}/.MainActivity}`,
    );
    writeLog(t2Device, 'ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +360ms`);
    // Flush logcat + allow next cpuTick (1 s interval) to sample /proc/1105/stat AFTER Start proc and backfill token2!
    await vi.advanceTimersByTimeAsync(1200);

    const link2 = new FakeLink(DEVICE_PROTOCOL_V15);
    const h2 = session.attachSdk(
      { ...HELLO, packageName: PKG, processName: PKG, pid: 1105, protocolVersion: DEVICE_PROTOCOL_V15 },
      link2,
      true,
      true,
    );
    h2.onMessage({
      type: 'appStartup',
      runId: 1,
      ts: t2Device - 350,
      launchType: 'cold',
      classificationSource: 'sdk_lifecycle',
      activity: `${PKG}.MainActivity`,
      ttidMs: 350,
      ttfdMs: null,
      phases: [],
      milestones: [],
      processStartTicks: token2,
    });

    const stored = session.appStartups();
    expect(stored).toHaveLength(4);
    const summary = summarizeAppStartups(stored);
    expect(summary.runs).toHaveLength(2);
    expect(summary.runs[0]?.linked).toBe(true);
    expect(summary.runs[0]?.run).toMatchObject({ source: 'sdk', ttidMs: 350, processStartTicks: token2 });
    expect(summary.runs[0]?.linkedAdbRun).toMatchObject({
      source: 'adb',
      ttidMs: 360,
      processStartTicks: token2,
    });
    expect(summary.runs[1]?.linked).toBe(true);
    expect(summary.runs[1]?.run).toMatchObject({ source: 'sdk', ttidMs: 390, processStartTicks: token1 });
    expect(summary.runs[1]?.linkedAdbRun).toMatchObject({
      source: 'adb',
      ttidMs: 400,
      processStartTicks: token1,
    });
    session.stop();
  });
});

describe('get_app_startup MCP/CLI tool', () => {
  it('resolves through CLI short name app-startup and full name get_app_startup', () => {
    expect(resolveTool('app-startup')?.name).toBe('get_app_startup');
    expect(resolveTool('get_app_startup')?.name).toBe('get_app_startup');
  });

  it('returns per-source summary stats, read-time linked cold system/in-app fields, and overlapping stalls/inflations', async () => {
    const runs: AppStartupRun[] = [
      {
        id: 1,
        ts: T0 + 1000,
        displayedTs: T0 + 1480,
        fullyDrawnTs: T0 + 2100,
        pid: 1234,
        processStartTicks: 77_000,
        type: 'cold',
        classificationSource: 'am_start',
        activity: `${PKG}.MainActivity`,
        ttidMs: 480,
        ttfdMs: 1100,
        amStart: { launchState: 'cold', thisTimeMs: 480, totalTimeMs: 480, waitTimeMs: 498 },
        displayedMs: 480,
        displayedTotalMs: null,
        fullyDrawnLogMs: 1100,
        source: 'adb',
        phases: [],
        milestones: [],
      },
      {
        id: 2,
        ts: T0 + 1020,
        displayedTs: T0 + 1480,
        fullyDrawnTs: T0 + 2100,
        pid: 1234,
        processStartTicks: 77_000,
        type: 'cold',
        classificationSource: 'application_start_info',
        activity: `${PKG}.MainActivity`,
        ttidMs: 460,
        ttfdMs: 1080,
        amStart: null,
        displayedMs: null,
        displayedTotalMs: null,
        fullyDrawnLogMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 90 },
          { kind: 'application_on_create', startMs: 90, durationMs: 160 },
          { kind: 'activity_on_create', startMs: 250, durationMs: 130 },
          { kind: 'first_frame', startMs: 380, durationMs: 80 },
          { kind: 'to_fully_drawn', startMs: 460, durationMs: 620 },
        ],
        milestones: [
          { name: 'process_start', offsetMs: 0 },
          { name: 'first_frame', offsetMs: 460 },
          { name: 'fully_drawn', offsetMs: 1080 },
        ],
      },
      {
        id: 3,
        ts: T0 + 10_000,
        displayedTs: T0 + 10_075,
        fullyDrawnTs: null,
        pid: 1234,
        processStartTicks: 77_000,
        type: 'hot',
        classificationSource: 'am_start',
        activity: `${PKG}.MainActivity`,
        ttidMs: 75,
        ttfdMs: null,
        amStart: { launchState: 'hot', thisTimeMs: 75, totalTimeMs: 75, waitTimeMs: 82 },
        displayedMs: 75,
        displayedTotalMs: null,
        fullyDrawnLogMs: null,
        source: 'adb',
        phases: [],
        milestones: [],
      },
    ];

    const agent = fakeAgent(
      {
        appStartups: runs,
        stalls: [stall(T0 + 1150, 210)],
        inflates: [inflate(T0 + 1280, 'activity_main', { totalMs: 34.5, maxMs: 34.5 })],
      },
      {
        session: {
          ...RUNNING,
          sdk: {
            ...DISCONNECTED_SDK,
            connected: true,
            protocolVersion: DEVICE_PROTOCOL_V15,
            options: DEFAULT_SDK_OPTIONS,
          },
        },
      },
    );

    const all = await runTool(agent, 'get_app_startup');
    expect(all.untrusted).toContain('app data');
    expect(all.sdk).toEqual({ connected: true, capable: true });
    expect(all.totalRuns).toBe(2);
    expect(all.summary.adb.cold.latestTtidMs).toBe(480);
    expect(all.summary.adb.cold.latestTtfdMs).toBe(1100);
    expect(all.summary.sdk.cold.latestTtidMs).toBe(460);
    expect(all.summary.sdk.cold.latestTtfdMs).toBe(1080);
    expect(all.summary.adb.hot.latestTtidMs).toBe(75);
    expect(all.summary.sdk.hot.count).toBe(0);
    expect(all.runs[0]).toMatchObject({ id: 3, type: 'hot', source: 'adb', linked: false, ttidMs: 75 });
    expect(all.runs[1]).toMatchObject({
      id: 2,
      linkedAdbId: 1,
      type: 'cold',
      source: 'sdk',
      linked: true,
      ttidMs: 480,
      ttfdMs: 1100,
      sdkTtidMs: 460,
      sdkTtfdMs: 1080,
      stalls: { count: 1, totalMs: 210, worstMs: 210, topCulprit: 'HomeViewModel.kt:87' },
      inflates: {
        sampleCount: 1,
        confirmedMs: 34.5,
        maxMs: 34.5,
        slowestLayout: 'activity_main',
        windowCount: 1,
        windowTotalMs: 34.5,
      },
    });
    expect(all.runs[1].phases).toHaveLength(5);

    const coldOnly = await runTool(agent, 'get_app_startup', { type: 'cold', limit: 1 });
    expect(coldOnly.totalRuns).toBe(1);
    expect(coldOnly.runs).toHaveLength(1);
    expect(coldOnly.runs[0].type).toBe('cold');
  });

  it('works in ADB-only mode with an explanatory note when no v15 SDK is linked', async () => {
    const agent = fakeAgent(
      {
        appStartups: [
          {
            id: 1,
            ts: T0 + 500,
            displayedTs: T0 + 1100,
            fullyDrawnTs: null,
            pid: 1234,
            type: 'cold',
            classificationSource: 'am_start',
            activity: `${PKG}.MainActivity`,
            ttidMs: 600,
            ttfdMs: null,
            amStart: { launchState: 'cold', thisTimeMs: 600, totalTimeMs: 600, waitTimeMs: 620 },
            displayedMs: 600,
            displayedTotalMs: null,
            fullyDrawnLogMs: null,
            source: 'adb',
            phases: [],
            milestones: [],
          },
        ],
      },
      { session: RUNNING },
    );

    const result = await runTool(agent, 'get_app_startup');
    expect(result.sdk).toEqual({ connected: false, capable: false });
    expect(result.note).toContain('ADB');
    expect(result.summary.adb.cold.medianTtidMs).toBe(600);
    expect(result.summary.sdk.cold.count).toBe(0);
    expect(result.runs[0]).toMatchObject({
      source: 'adb',
      linked: false,
      type: 'cold',
      ttidMs: 600,
      amStart: { launchState: 'cold', totalTimeMs: 600, waitTimeMs: 620 },
    });
  });

  it('launch_app captures host [startedAt, ts] around am start -W and skips non-launch warnings/timeouts', async () => {
    let amOutput = '';
    let clock = 50_000;
    const adb = new FakeAdb((args) => {
      const cmd = args.at(-1) ?? '';
      if (cmd.startsWith('cmd package resolve-activity')) {
        return `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n${PKG}/.MainActivity\n`;
      }
      if (cmd.startsWith('am start -W')) {
        clock += 410;
        return amOutput;
      }
      return '';
    });
    const agent = fakeAgent({}, { adb, session: RUNNING });
    agent.ctx.now = () => clock;
    const recordSpy = vi.spyOn(agent.ctx.sessions, 'recordAmStartLaunch');

    amOutput = [
      `Starting: Intent { cmp=${PKG}/.MainActivity }`,
      'Status: timeout',
      'LaunchState: COLD',
      `Activity: ${PKG}/.MainActivity`,
      'WaitTime: 10000',
    ].join('\n');
    await runTool(agent, 'launch_app', { packageName: PKG, cold: true }, true);
    expect(recordSpy).not.toHaveBeenCalled();

    amOutput = [
      `Starting: Intent { cmp=${PKG}/.MainActivity }`,
      'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
      'Status: ok',
      `Activity: ${PKG}/.MainActivity`,
      'WaitTime: 14',
      'Complete',
    ].join('\n');
    await runTool(agent, 'launch_app', { packageName: PKG, cold: false }, true);
    expect(recordSpy).not.toHaveBeenCalled();

    amOutput = [
      `Starting: Intent { cmp=${PKG}/.MainActivity }`,
      'Status: ok',
      'LaunchState: COLD',
      `Activity: ${PKG}/.MainActivity`,
      'ThisTime: 410',
      'TotalTime: 410',
      'WaitTime: 430',
      'Complete',
    ].join('\n');
    const beforeCall = clock;
    await runTool(agent, 'launch_app', { packageName: PKG, cold: true }, true);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy.mock.calls[0]?.[2]).toMatchObject({
      startedAt: beforeCall,
      ts: beforeCall + 410,
      totalTimeMs: 410,
      thisTimeMs: 410,
      waitTimeMs: 430,
      forcedCold: true,
    });
  });
});
