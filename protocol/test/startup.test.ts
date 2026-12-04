// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  appStartupRemovedMessageSchema,
  DEVICE_PROTOCOL_V14,
  DEVICE_PROTOCOL_V15,
  DEVICE_PROTOCOL_VERSION,
  MAX_STARTUP_DURATION_MS,
  MAX_STARTUP_MILESTONES,
  MAX_STARTUP_PHASES,
  MAX_STARTUP_RUNS,
  parseDeviceMessage,
  PROTOCOL_VERSION,
} from '../src/index.ts';
import type { AppStartupRun, InflateSample, StallSample } from '../src/wire.ts';
import {
  APP_STARTUP_PHASE_LABELS,
  capAppStartupRuns,
  inflatesDuringStartup,
  stallsDuringStartup,
  startupEndTs,
  summarizeAppStartups,
} from '../src/insights/startup.ts';

const fixtureLines = readFileSync(new URL('../fixtures/device-messages.ndjson', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '');

const startupFixtureLines = fixtureLines.filter((line) => line.startsWith('{"type":"appStartup"'));

describe('appStartup wire protocol v15', () => {
  it('announces protocol version 16', () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(16);
    expect(PROTOCOL_VERSION).toBe(16);
  });

  it('parses golden appStartup lines on v15 and gates them below v15', () => {
    expect(startupFixtureLines.length).toBeGreaterThanOrEqual(2);
    for (const line of startupFixtureLines) {
      const ok = parseDeviceMessage(line, DEVICE_PROTOCOL_V15);
      expect(ok.ok, `${line}: ${ok.ok ? '' : ok.error}`).toBe(true);
      const old = parseDeviceMessage(line, DEVICE_PROTOCOL_V14);
      expect(old).toEqual({
        ok: false,
        error: 'appStartup needs protocol version 15',
        unnegotiated: { type: 'appStartup', since: DEVICE_PROTOCOL_V15 },
      });
    }
  });

  it('flags invalid appStartup messages as skippable diagnostics', () => {
    const base = JSON.parse(startupFixtureLines[0]!) as Record<string, unknown>;
    const badCases = [
      { ...base, runId: 0 },
      { ...base, launchType: 'lukewarm' },
      { ...base, ttidMs: MAX_STARTUP_DURATION_MS + 1 },
      {
        ...base,
        phases: Array.from({ length: MAX_STARTUP_PHASES + 1 }, () => ({
          kind: 'first_frame',
          startMs: 0,
          durationMs: 1,
        })),
      },
      {
        ...base,
        milestones: Array.from({ length: MAX_STARTUP_MILESTONES + 1 }, (_, i) => ({
          name: `m${i}`,
          offsetMs: i,
        })),
      },
      { ...base, activity: '' },
      { ...base, processStartTicks: -1 },
      { ...base, processStartTicks: 1.5 },
      { ...base, processStartTicks: '123456' },
      { ...base, processInstanceId: 'not-hex-16-chars' },
      { ...base, processInstanceId: 'ABCDEF0123456789' },
      { ...base, processInstanceId: 'a1b2c3' },
      { ...base, revision: 0 },
      { ...base, revision: -1 },
      { ...base, revision: 1.5 },
    ];
    for (const bad of badCases) {
      const parsed = parseDeviceMessage(JSON.stringify(bad), DEVICE_PROTOCOL_V15);
      expect(parsed).toMatchObject({ ok: false, invalidDiagnostic: 'appStartup' });
    }
  });

  it('validates appStartupRemoved server messages with Zod (Round 10)', () => {
    expect(
      appStartupRemovedMessageSchema.safeParse({ type: 'appStartupRemoved', ids: [1, 51] }).success,
    ).toBe(true);
    expect(appStartupRemovedMessageSchema.safeParse({ type: 'appStartupRemoved', ids: [] }).success).toBe(
      false,
    );
    expect(appStartupRemovedMessageSchema.safeParse({ type: 'appStartupRemoved', ids: [0] }).success).toBe(
      false,
    );
    expect(
      appStartupRemovedMessageSchema.safeParse({
        type: 'appStartupRemoved',
        ids: Array.from({ length: MAX_STARTUP_RUNS + 2 }, (_, i) => i + 1),
      }).success,
    ).toBe(false);
    expect(
      appStartupRemovedMessageSchema.safeParse({ type: 'appStartupRemoved', ids: [1], extra: true }).success,
    ).toBe(false);
  });
});

function run(overrides: Partial<AppStartupRun>): AppStartupRun {
  return {
    id: 1,
    ts: 10_000,
    displayedTs: 10_420,
    fullyDrawnTs: null,
    pid: 1234,
    type: 'cold',
    classificationSource: 'sdk_lifecycle',
    activity: 'com.example.shop.MainActivity',
    ttidMs: 420,
    ttfdMs: null,
    amStart: null,
    displayedMs: 420,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'sdk',
    phases: [],
    milestones: [],
    ...overrides,
  };
}

describe('appStartup insights', () => {
  it('computes startup end timestamps and joins overlapping stalls and inflations', () => {
    const cold = run({
      id: 1,
      ts: 10_000,
      displayedTs: 10_400,
      fullyDrawnTs: 10_900,
      ttidMs: 400,
      ttfdMs: 900,
    });
    expect(startupEndTs(cold)).toBe(10_900);

    const stalls: StallSample[] = [
      {
        ts: 10_100,
        durationMs: 180,
        frames: [
          { className: 'com.example.shop.Init', method: 'load', file: 'Init.kt', line: 24, inApp: true },
        ],
        samples: 4,
        truncated: false,
        screen: 'MainActivity',
        debugger: false,
      },
      {
        ts: 10_200,
        durationMs: 500,
        frames: [],
        samples: 5,
        truncated: false,
        screen: 'MainActivity',
        debugger: true,
      },
      {
        ts: 12_000,
        durationMs: 250,
        frames: [],
        samples: 5,
        truncated: false,
        screen: 'MainActivity',
        debugger: false,
      },
    ];
    const inflates: InflateSample[] = [
      {
        ts: 10_250,
        layout: 'activity_main',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 42.5,
        maxMs: 42.5,
        views: 30,
      },
      {
        ts: 10_260,
        layout: 'view_card',
        label: null,
        library: false,
        nested: true,
        screen: 'MainActivity',
        count: 3,
        totalMs: 15,
        maxMs: 6,
        views: 8,
      },
    ];

    expect(stallsDuringStartup(stalls, cold.ts, startupEndTs(cold))).toEqual({
      count: 1,
      totalMs: 180,
      worstMs: 180,
      topCulprit: 'Init.kt:24',
    });
    expect(inflatesDuringStartup(inflates, cold.ts, startupEndTs(cold))).toEqual({
      sampleCount: 1,
      confirmedMs: 42.5,
      maxMs: 42.5,
      slowestLayout: 'activity_main',
      windowCount: 1,
      windowTotalMs: 42.5,
    });
  });

  it('separates confirmed overlapping slowest samples from broader SDK flush-window inflation totals', () => {
    const inflates: InflateSample[] = [
      {
        ts: 10_200,
        layout: 'item_product',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 5,
        totalMs: 120,
        maxMs: 30,
        views: 14,
      },
      {
        ts: 10_320,
        layout: 'activity_main',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 42,
        maxMs: 42,
        views: 30,
      },
    ];
    expect(inflatesDuringStartup(inflates, 10_000, 10_400)).toEqual({
      sampleCount: 2,
      confirmedMs: 72,
      maxMs: 42,
      slowestLayout: 'activity_main',
      windowCount: 6,
      windowTotalMs: 162,
    });
  });

  it('sums only interval intersection in confirmedMs, excludes zero-length touch, and keeps full maxMs', () => {
    const inflates: InflateSample[] = [
      {
        // 100 ms inflation [10_375, 10_475] overlaps startup [10_000, 10_400] by only 25 ms.
        ts: 10_375,
        layout: 'heavy_feed',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 100,
        maxMs: 100,
        views: 40,
      },
      {
        // Zero-length boundary touch [10_400, 10_450] with startup [10_000, 10_400] -> excluded!
        ts: 10_400,
        layout: 'post_startup_row',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 50,
        maxMs: 50,
        views: 10,
      },
    ];
    expect(inflatesDuringStartup(inflates, 10_000, 10_400)).toEqual({
      sampleCount: 1,
      confirmedMs: 25,
      maxMs: 100,
      slowestLayout: 'heavy_feed',
      windowCount: 1,
      windowTotalMs: 100,
    });
  });

  it('bounds analysis window by observed SDK phases and milestones when ttidMs is null (Finding 7)', () => {
    const bgWarm = run({
      id: 10,
      ts: 50_000,
      displayedTs: null,
      fullyDrawnTs: null,
      type: 'warm',
      source: 'sdk',
      displayedMs: null,
      ttidMs: null,
      ttfdMs: null,
      phases: [
        { kind: 'activity_on_create', startMs: 0, durationMs: 120 },
        { kind: 'first_frame', startMs: 120, durationMs: 80 },
      ],
      milestones: [
        { name: 'activity_on_create_start', offsetMs: 0 },
        { name: 'first_frame', offsetMs: 200 },
        { name: 'late_hook', offsetMs: 260 },
      ],
    });
    expect(startupEndTs(bgWarm)).toBe(50_260);

    const stalls: StallSample[] = [
      {
        ts: 50_080,
        durationMs: 110,
        frames: [],
        samples: 2,
        truncated: false,
        screen: 'MainActivity',
        debugger: false,
      },
    ];
    const inflates: InflateSample[] = [
      {
        ts: 50_130,
        layout: 'activity_main',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 32,
        maxMs: 32,
        views: 20,
      },
    ];
    const summary = summarizeAppStartups([bgWarm], stalls, inflates);
    expect(summary.runs[0]?.endTs).toBe(50_260);
    expect(summary.runs[0]?.stalls.count).toBe(1);
    expect(summary.runs[0]?.inflates.sampleCount).toBe(1);
  });

  it('links 1:1 cold ADB and SDK rows at read time regardless of input order and leaves unmatched/ambiguous rows unlinked', () => {
    const adbCold = run({
      id: 1,
      ts: 1000,
      displayedTs: 1500,
      fullyDrawnTs: 2000,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'adb',
      ttidMs: 500,
      ttfdMs: 1000,
      displayedMs: 500,
      fullyDrawnLogMs: 1000,
    });
    const sdkCold = run({
      id: 2,
      ts: 1040,
      displayedTs: 1500,
      fullyDrawnTs: 2000,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'sdk',
      displayedMs: null,
      amStart: null,
      ttidMs: 460,
      ttfdMs: 960,
    });
    // Pure SDK cold run with missing token -> must stay unlinked.
    const sdkNoToken = run({
      id: 3,
      ts: 3000,
      displayedTs: 3300,
      fullyDrawnTs: 3700,
      pid: 2002,
      processStartTicks: null,
      type: 'cold',
      source: 'sdk',
      displayedMs: null,
      amStart: null,
      ttidMs: 300,
      ttfdMs: 700,
    });
    // Warm launch with matching token -> warm launches NEVER link across sources.
    const adbWarm = run({
      id: 4,
      ts: 5000,
      displayedTs: 5220,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'warm',
      source: 'adb',
      ttidMs: 220,
      ttfdMs: null,
      displayedMs: 220,
    });
    const sdkWarm = run({
      id: 5,
      ts: 5020,
      displayedTs: 5200,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'warm',
      source: 'sdk',
      displayedMs: null,
      ttidMs: 180,
      ttfdMs: null,
    });
    // Pure SDK hot run.
    const sdkHot = run({
      id: 6,
      ts: 7000,
      displayedTs: 7060,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'hot',
      source: 'sdk',
      displayedMs: null,
      ttidMs: 60,
      ttfdMs: null,
    });

    const forward = summarizeAppStartups([adbCold, sdkCold, sdkNoToken, adbWarm, sdkWarm, sdkHot]);
    const reversed = summarizeAppStartups([sdkHot, sdkWarm, adbWarm, sdkNoToken, sdkCold, adbCold]);

    // Order-independent: linked cold pair counts ONCE -> 5 entries total (not 6).
    expect(forward.runs).toHaveLength(5);
    expect(reversed.runs).toHaveLength(5);
    expect(
      forward.runs.map((e) => ({ id: e.run.id, linked: e.linked, adbId: e.linkedAdbRun?.id ?? null })),
    ).toEqual(
      reversed.runs.map((e) => ({ id: e.run.id, linked: e.linked, adbId: e.linkedAdbRun?.id ?? null })),
    );

    const linkedCold = forward.runs.find((e) => e.linked);
    expect(linkedCold?.run.id).toBe(2);
    expect(linkedCold?.linkedAdbRun?.id).toBe(1);

    // SDK cold stats aggregate only SDK in-app values (460, 300 -> median 380; TTFD 960, 700 -> median 830).
    expect(forward.bySource.sdk.cold).toEqual({
      type: 'cold',
      count: 2,
      latestTtidMs: 300,
      minTtidMs: 300,
      medianTtidMs: 380,
      maxTtidMs: 460,
      latestTtfdMs: 700,
      medianTtfdMs: 830,
    });
    // ADB cold stats aggregate only ADB system values (500 / 1000).
    expect(forward.bySource.adb.cold).toEqual({
      type: 'cold',
      count: 1,
      latestTtidMs: 500,
      minTtidMs: 500,
      medianTtidMs: 500,
      maxTtidMs: 500,
      latestTtfdMs: 1000,
      medianTtfdMs: 1000,
    });
    // Warm stats stay completely separate per source (ADB 220 vs SDK 180).
    expect(forward.bySource.adb.warm.count).toBe(1);
    expect(forward.bySource.adb.warm.medianTtidMs).toBe(220);
    expect(forward.bySource.sdk.warm.count).toBe(1);
    expect(forward.bySource.sdk.warm.medianTtidMs).toBe(180);
    expect(forward.bySource.sdk.hot.latestTtidMs).toBe(60);
    expect(forward.bySource.adb.hot.count).toBe(0);
    expect(forward.bySource.adb.unknown.count).toBe(0);
    expect(forward.bySource.sdk.unknown.count).toBe(0);

    // Ambiguous candidates (>1 ADB cold with same token) must stay unlinked!
    const dupAdbCold = run({ ...adbCold, id: 7, ts: 1010, displayedTs: 1510 });
    const ambiguous = summarizeAppStartups([adbCold, dupAdbCold, sdkCold]);
    expect(ambiguous.runs).toHaveLength(3);
    expect(ambiguous.runs.every((e) => !e.linked)).toBe(true);

    // Mismatched tokens must stay unlinked!
    const mismatchSdk = run({ ...sdkCold, id: 8, processStartTicks: 99_999 });
    const mismatched = summarizeAppStartups([adbCold, mismatchSdk]);
    expect(mismatched.runs).toHaveLength(2);
    expect(mismatched.runs.every((e) => !e.linked)).toBe(true);

    expect(APP_STARTUP_PHASE_LABELS.first_frame).toContain('TTID');
  });

  it('computes cold links and AM associations over ALL retained rows before applying [fromTs, toTs] (Finding 3)', () => {
    // 1. Two ADB cold rows with the same token (at t=1500 and t=5500) + one SDK cold row (at t=5500).
    // Ambiguous across all retained rows -> filtering to [4000, 6000] must NOT manufacture a cold link!
    const adbColdEarly = run({
      id: 1,
      ts: 1000,
      displayedTs: 1500,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'adb',
      displayedMs: 500,
      ttidMs: 500,
    });
    const adbColdLate = run({
      id: 2,
      ts: 5000,
      displayedTs: 5500,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'adb',
      displayedMs: 500,
      ttidMs: 500,
    });
    const sdkColdLate = run({
      id: 3,
      ts: 5020,
      displayedTs: 5500,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'sdk',
      displayedMs: null,
      ttidMs: 480,
    });
    const filteredCold = summarizeAppStartups([adbColdEarly, adbColdLate, sdkColdLate], [], [], 4000, 6000);
    expect(filteredCold.runs).toHaveLength(2);
    expect(filteredCold.runs.every((e) => !e.linked)).toBe(true);

    // 2. Two Displayed rows inside one AM window [10_000, 10_220] (at 10_080 and 10_180).
    // Ambiguous across all retained rows -> filtering to [10_100, 10_300] must NOT manufacture an AM association!
    const d1 = run({
      id: 10,
      ts: 9_980,
      displayedTs: 10_080,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: 100,
      ttidMs: 100,
      amStart: null,
    });
    const d2 = run({
      id: 11,
      ts: 10_080,
      displayedTs: 10_180,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: 100,
      ttidMs: 100,
      amStart: null,
    });
    const am = run({
      id: 12,
      ts: 10_120,
      displayedTs: 10_220,
      type: 'hot',
      classificationSource: 'am_start',
      source: 'adb',
      displayedMs: null,
      ttidMs: 100,
      amStart: { launchState: 'hot', thisTimeMs: 100, totalTimeMs: 100, waitTimeMs: 112 },
      amWindow: { before: 10_000, after: 10_220 },
    });
    const filteredAm = summarizeAppStartups([d1, d2, am], [], [], 10_100, 10_300);
    expect(filteredAm.runs).toHaveLength(2);
    expect(filteredAm.runs.find((e) => e.run.id === 11)?.run.amStart).toBeNull();
    expect(filteredAm.runs.find((e) => e.run.id === 12)?.run.displayedMs).toBeNull();
  });

  it('associates AM and Displayed at read time independently of arrival order and counts once when unique (Finding 2)', () => {
    const displayed = run({
      id: 1,
      ts: 10_010,
      displayedTs: 10_110,
      pid: 2001,
      processStartTicks: 77_000,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: 100,
      ttidMs: 100,
      amStart: null,
    });
    const am = run({
      id: 2,
      ts: 10_040,
      displayedTs: 10_140,
      pid: null,
      processStartTicks: null,
      type: 'cold',
      classificationSource: 'am_start',
      source: 'adb',
      displayedMs: null,
      ttidMs: 100,
      amStart: { launchState: 'cold', thisTimeMs: 100, totalTimeMs: 100, waitTimeMs: 112 },
      amWindow: { before: 10_000, after: 10_140 },
    });

    const order1 = summarizeAppStartups([displayed, am]);
    const order2 = summarizeAppStartups([am, displayed]);
    expect(order1.runs).toHaveLength(1);
    expect(order2.runs).toHaveLength(1);
    expect(order1.runs[0]?.run).toMatchObject({
      id: 1,
      type: 'cold',
      classificationSource: 'am_start',
      displayedMs: 100,
      amStart: { launchState: 'cold', totalTimeMs: 100, waitTimeMs: 112 },
    });
    expect(order2.runs[0]?.run).toEqual(order1.runs[0]?.run);
    expect(order1.bySource.adb.cold.count).toBe(1);
    expect(order1.bySource.adb.unknown.count).toBe(0);
  });

  it('associates Fully drawn with Displayed at read time in both orders and keeps standalone on later competing Displayed (Round 6 Finding 4)', () => {
    const displayed = run({
      id: 1,
      ts: 10_000,
      displayedTs: 10_400,
      fullyDrawnTs: null,
      type: 'cold',
      classificationSource: 'process_start',
      source: 'adb',
      displayedMs: 400,
      ttidMs: 400,
      ttfdMs: null,
      fullyDrawnLogMs: null,
    });
    const fullyDrawn = run({
      id: 2,
      ts: 10_010,
      displayedTs: null,
      fullyDrawnTs: 11_210,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: null,
      ttidMs: null,
      ttfdMs: 1200,
      fullyDrawnLogMs: 1200,
    });

    const displayedFirst = summarizeAppStartups([displayed, fullyDrawn]);
    const fullyDrawnFirst = summarizeAppStartups([fullyDrawn, displayed]);
    expect(displayedFirst.runs).toHaveLength(1);
    expect(fullyDrawnFirst.runs).toHaveLength(1);
    expect(displayedFirst.runs[0]?.run).toMatchObject({
      id: 1,
      type: 'cold',
      ttidMs: 400,
      ttfdMs: 1200,
      fullyDrawnLogMs: 1200,
      fullyDrawnTs: 11_210,
    });
    expect(fullyDrawnFirst.runs[0]?.run).toEqual(displayedFirst.runs[0]?.run);

    // A later competing Displayed with the same implied origin (within 50 ms) breaks uniqueness -> standalone TTFD!
    const competingDisplayed = run({
      id: 3,
      ts: 10_020,
      displayedTs: 10_520,
      fullyDrawnTs: null,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: 500,
      ttidMs: 500,
      ttfdMs: null,
      fullyDrawnLogMs: null,
    });
    const ambiguous = summarizeAppStartups([displayed, fullyDrawn, competingDisplayed]);
    expect(ambiguous.runs).toHaveLength(3);
    expect(ambiguous.runs.find((e) => e.run.id === 1)?.run.ttfdMs).toBeNull();
    expect(ambiguous.runs.find((e) => e.run.id === 3)?.run.ttfdMs).toBeNull();
    expect(ambiguous.runs.find((e) => e.run.id === 2)?.run).toMatchObject({
      ttidMs: null,
      ttfdMs: 1200,
      fullyDrawnLogMs: 1200,
    });
  });

  it('evicts associated AM/Displayed pairs as one unit at the cap in both orders (Round 6 Finding 2)', () => {
    const displayed = run({
      id: 1,
      ts: 10_000,
      displayedTs: 10_100,
      type: 'unknown',
      classificationSource: 'unknown',
      source: 'adb',
      displayedMs: 100,
      ttidMs: 100,
      amStart: null,
    });
    const am = run({
      id: 2,
      ts: 10_010,
      displayedTs: 10_110,
      type: 'hot',
      classificationSource: 'am_start',
      source: 'adb',
      displayedMs: null,
      ttidMs: 100,
      amStart: { launchState: 'hot', thisTimeMs: 100, totalTimeMs: 100, waitTimeMs: 105 },
      amWindow: { before: 9_990, after: 10_110 },
    });
    const fillers = Array.from({ length: 4 }, (_, i) =>
      run({
        id: 10 + i,
        ts: 20_000 + i * 1000,
        displayedTs: 20_100 + i * 1000,
        source: 'sdk',
        displayedMs: null,
        ttidMs: 100,
      }),
    );

    const capped1 = capAppStartupRuns([displayed, am, ...fillers], 5);
    expect(capped1.evicted.map((r) => r.id)).toEqual([1, 2]);
    expect(capped1.kept.map((r) => r.id)).toEqual([10, 11, 12, 13]);

    const capped2 = capAppStartupRuns([am, displayed, ...fillers], 5);
    expect(capped2.evicted.map((r) => r.id)).toEqual([2, 1]);
    expect(capped2.kept.map((r) => r.id)).toEqual([10, 11, 12, 13]);
  });

  it('includes a linked entry in filtered runs when either source is in range while scoping per-source stats to each source (Round 6 Finding 6)', () => {
    // SDK displayedTs = 1070 (in [-Infinity, 1150]), ADB displayedTs = 1200 (above upper bound 1150).
    const sdkCold = run({
      id: 1,
      ts: 700,
      displayedTs: 1070,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'sdk',
      displayedMs: null,
      ttidMs: 370,
    });
    const adbCold = run({
      id: 2,
      ts: 700,
      displayedTs: 1200,
      pid: 2001,
      processStartTicks: 88_000,
      type: 'cold',
      source: 'adb',
      displayedMs: 500,
      ttidMs: 500,
    });

    const filtered = summarizeAppStartups([sdkCold, adbCold], [], [], -Infinity, 1150);
    expect(filtered.runs).toHaveLength(1);
    expect(filtered.runs[0]?.linked).toBe(true);
    expect(filtered.runs[0]?.run.id).toBe(1);
    expect(filtered.runs[0]?.linkedAdbRun?.id).toBe(2);
    expect(filtered.bySource.sdk.cold.count).toBe(1);
    expect(filtered.bySource.sdk.cold.latestTtidMs).toBe(370);
    expect(filtered.bySource.adb.cold.count).toBe(0);
    expect(filtered.bySource.adb.cold.latestTtidMs).toBeNull();
  });
});
