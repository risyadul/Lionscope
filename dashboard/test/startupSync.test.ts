/// <reference types="node" />
/**
 * End-to-end server SessionStore → real dashboard store reducer (`applyServerMessage`) synchronization tests
 * for server-authoritative startup eviction (`appStartupRemoved`) and timeline marker finalization (Round 10).
 */
import type { LogEntry, ServerMessage, TimelineEvent } from '@lionscope/protocol';
import { MAX_STARTUP_RUNS } from '@lionscope/protocol';
import { describe, expect, it } from 'vitest';
import { SessionStore } from '../../server/src/store/sessionStore.ts';
import { applyServerMessage, createInitialState } from '../src/lib/store.ts';

const PKG = 'com.example.shop';

function logLine(tag: string, message: string, ts: number): LogEntry {
  return { ts, pid: 500, tid: 500, level: 'I', tag, message };
}

function markerSignature(events: readonly TimelineEvent[]): string[] {
  return events
    .filter((ev) => ev.kind === 'startup_ttid' || ev.kind === 'startup_ttfd')
    .map((ev) => `${ev.ts}|${ev.kind}|${ev.startupRunId ?? ''}|${ev.detail ?? ''}`)
    .sort();
}

describe('SessionStore → dashboard reducer startup eviction sync (Round 10)', () => {
  type Scenario = 'am_first' | 'displayed_first' | 'row2_correction' | 'fd_displayed_first' | 'fd_first';
  type ClientStart = 'missing_row1' | 'missing_filler' | 'synchronized';

  const FILLER_OMITTED_ID = 25;

  function runScenario(scenario: Scenario) {
    let now = 10_000;
    let recording = false;
    const trace: { msg: ServerMessage; snapshot: ReturnType<SessionStore['snapshot']> }[] = [];

    const store = new SessionStore({
      windowMs: 600_000,
      emit: (msg) => {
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
        processInstanceId: `fa000000${String(index + 1).padStart(8, '0')}`,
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

    let triggerRow51: () => void;
    if (scenario === 'am_first') {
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
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
      triggerRow51 = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
        ]);
    } else if (scenario === 'displayed_first') {
      store.startups.addLogs([
        logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
      ]);
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
      triggerRow51 = () =>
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
    } else if (scenario === 'row2_correction') {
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
      for (let i = 0; i < MAX_STARTUP_RUNS - 2; i += 1) addFiller(i);
      triggerRow51 = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_200),
        ]);
    } else if (scenario === 'fd_displayed_first') {
      store.startups.addLogs([
        logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
      ]);
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
      triggerRow51 = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Fully drawn ${PKG}/.MainActivity: +300ms`, 10_300),
        ]);
    } else {
      store.startups.addLogs([
        logLine('ActivityTaskManager', `Fully drawn ${PKG}/.MainActivity: +300ms`, 10_300),
      ]);
      for (let i = 0; i < MAX_STARTUP_RUNS - 1; i += 1) addFiller(i);
      triggerRow51 = () =>
        store.startups.addLogs([
          logLine('ActivityTaskManager', `Displayed ${PKG}/.MainActivity: +100ms`, 10_100),
        ]);
    }

    const preSnapshot = store.snapshot();
    recording = true;
    triggerRow51();
    const finalSnapshot = store.snapshot();
    return { preSnapshot, trace, finalSnapshot };
  }

  function initialClientState(preSnapshot: ReturnType<SessionStore['snapshot']>, mode: ClientStart) {
    const appStartups =
      mode === 'missing_row1'
        ? (preSnapshot.appStartups ?? []).filter((r) => r.id !== 1)
        : mode === 'missing_filler'
          ? (preSnapshot.appStartups ?? []).filter((r) => r.id !== FILLER_OMITTED_ID)
          : [...(preSnapshot.appStartups ?? [])];
    return applyServerMessage(createInitialState(), {
      type: 'snapshot',
      snapshot: { ...preSnapshot, appStartups },
    });
  }

  it('converges to exact server row IDs and timeline markers across client states (a) 49 rows missing row 1, (b) missing unrelated filler, and (c) synchronized, for AM-first, Displayed-first, and row-2-correction (live and resync at every callback)', () => {
    const scenarios: Scenario[] = ['am_first', 'displayed_first', 'row2_correction'];
    const clientModes: ClientStart[] = ['missing_row1', 'missing_filler', 'synchronized'];

    for (const scenario of scenarios) {
      const { preSnapshot, trace, finalSnapshot } = runScenario(scenario);
      const serverIds = (finalSnapshot.appStartups ?? []).map((r) => r.id);
      const serverMarkers = markerSignature(finalSnapshot.events);

      expect(serverIds).toHaveLength(MAX_STARTUP_RUNS - 1);
      expect(serverIds).not.toContain(1);
      expect(serverIds).not.toContain(MAX_STARTUP_RUNS + 1);
      expect(trace.length).toBeGreaterThanOrEqual(2);
      // Every snapshot observed inside ANY callback must already be capped to the final server IDs.
      for (const step of trace) {
        expect((step.snapshot.appStartups ?? []).map((r) => r.id)).toEqual(serverIds);
      }

      for (const mode of clientModes) {
        // 1. Live delivery through the real dashboard reducer.
        let live = initialClientState(preSnapshot, mode);
        for (const step of trace) {
          live = applyServerMessage(live, step.msg);
        }
        const expectedLiveIds =
          mode === 'missing_filler' ? serverIds.filter((id) => id !== FILLER_OMITTED_ID) : serverIds;
        expect(
          live.appStartups.map((r) => r.id),
          `${scenario}/${mode}/live ids`,
        ).toEqual(expectedLiveIds);
        expect(live.appStartups.map((r) => r.id)).not.toContain(1);
        expect(live.appStartups.map((r) => r.id)).not.toContain(MAX_STARTUP_RUNS + 1);
        expect(markerSignature(live.events), `${scenario}/${mode}/live markers`).toEqual(serverMarkers);
        if (scenario === 'row2_correction') {
          expect(live.appStartups.find((r) => r.id === 2)?.type).toBe('unknown');
        }

        // 2. Resync at EVERY callback index k (wsGateway sends snapshot in place of trace[k], then trace[k+1..]).
        for (let k = 0; k < trace.length; k += 1) {
          let client = initialClientState(preSnapshot, mode);
          for (let i = 0; i < k; i += 1) {
            client = applyServerMessage(client, trace[i]!.msg);
          }
          client = applyServerMessage(client, { type: 'snapshot', snapshot: trace[k]!.snapshot });
          for (let j = k + 1; j < trace.length; j += 1) {
            client = applyServerMessage(client, trace[j]!.msg);
          }
          expect(
            client.appStartups.map((r) => r.id),
            `${scenario}/${mode}/resync@${k} (${trace[k]!.msg.type}) ids`,
          ).toEqual(serverIds);
          expect(
            markerSignature(client.events),
            `${scenario}/${mode}/resync@${k} (${trace[k]!.msg.type}) markers`,
          ).toEqual(serverMarkers);
          if (scenario === 'row2_correction') {
            expect(client.appStartups.find((r) => r.id === 2)?.type).toBe('unknown');
          }
        }
      }
    }
  });

  it('preserves finalized TTID + TTFD markers for an evicted Fully drawn / Displayed pair at row 51 in both orders on live and resynced dashboard clients', () => {
    for (const scenario of ['fd_displayed_first', 'fd_first'] as const) {
      const { preSnapshot, trace, finalSnapshot } = runScenario(scenario);
      const serverIds = (finalSnapshot.appStartups ?? []).map((r) => r.id);
      const serverMarkers = markerSignature(finalSnapshot.events);
      const pairMarkers = finalSnapshot.events.filter(
        (ev) =>
          (ev.kind === 'startup_ttid' && ev.ts === 10_100) ||
          (ev.kind === 'startup_ttfd' && ev.ts === 10_300),
      );
      expect(pairMarkers.map((ev) => ev.detail).sort()).toEqual(['ADB TTFD 300 ms', 'ADB TTID 100 ms']);

      // Live client (all 3 starting states) and resync at every callback index k.
      for (const mode of ['missing_row1', 'missing_filler', 'synchronized'] as const) {
        let live = initialClientState(preSnapshot, mode);
        for (const step of trace) live = applyServerMessage(live, step.msg);
        expect(markerSignature(live.events)).toEqual(serverMarkers);
        expect(live.appStartups.map((r) => r.id)).not.toContain(1);
        expect(live.appStartups.map((r) => r.id)).not.toContain(MAX_STARTUP_RUNS + 1);

        for (let k = 0; k < trace.length; k += 1) {
          let client = initialClientState(preSnapshot, mode);
          for (let i = 0; i < k; i += 1) client = applyServerMessage(client, trace[i]!.msg);
          client = applyServerMessage(client, { type: 'snapshot', snapshot: trace[k]!.snapshot });
          for (let j = k + 1; j < trace.length; j += 1) client = applyServerMessage(client, trace[j]!.msg);
          expect(client.appStartups.map((r) => r.id)).toEqual(serverIds);
          expect(markerSignature(client.events)).toEqual(serverMarkers);
        }
      }
    }
  });
});
