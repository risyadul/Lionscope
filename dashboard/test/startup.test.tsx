import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AppStartupRun, InflateSample, StallSample, TimelineEvent } from '@lionscope/protocol/wire';
import { afterEach, describe, expect, it } from 'vitest';
import { StartupPanel } from '../src/components/startup/StartupPanel.tsx';
import { eventLabel } from '../src/components/timeline/marks.ts';
import { applyServerMessage, createInitialState } from '../src/lib/store.ts';

afterEach(cleanup);

function makeRun(overrides: Partial<AppStartupRun>): AppStartupRun {
  return {
    id: 1,
    ts: 1_800_000_000_000,
    displayedTs: 1_800_000_000_420,
    fullyDrawnTs: null,
    pid: 2048,
    processStartTicks: null,
    type: 'cold',
    classificationSource: 'application_start_info',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 420,
    ttfdMs: null,
    amStart: null,
    displayedMs: null,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'sdk',
    phases: [
      { kind: 'process_init', startMs: 0, durationMs: 70 },
      { kind: 'content_providers', startMs: 70, durationMs: 55 },
      { kind: 'application_on_create', startMs: 125, durationMs: 85 },
      { kind: 'activity_on_create', startMs: 210, durationMs: 120 },
      { kind: 'first_frame', startMs: 330, durationMs: 90 },
    ],
    milestones: [
      { name: 'process_start', offsetMs: 0 },
      { name: 'first_frame', offsetMs: 420 },
    ],
    ...overrides,
  };
}

describe('App Startup dashboard store and timeline marks', () => {
  it('upserts appStartup runs by id without duplicating', () => {
    const initial = createInitialState();
    const first = makeRun({ id: 1, ttidMs: 420, ttfdMs: null, source: 'sdk' });
    const afterFirst = applyServerMessage(initial, { type: 'appStartup', run: first });
    expect(afterFirst.appStartups).toHaveLength(1);

    const updated = makeRun({ id: 1, ttidMs: 410, ttfdMs: 900, source: 'sdk' });
    const afterUpdate = applyServerMessage(afterFirst, { type: 'appStartup', run: updated });
    expect(afterUpdate.appStartups).toHaveLength(1);
    expect(afterUpdate.appStartups[0]?.ttidMs).toBe(410);
    expect(afterUpdate.appStartups[0]?.ttfdMs).toBe(900);
  });

  it('upserts startup timeline markers by (kind, startupRunId) and removes them on eventRemoved', () => {
    const initial = createInitialState();
    const sdkMarker: TimelineEvent = {
      ts: 10_420,
      kind: 'startup_ttid',
      pid: 2048,
      source: 'sdk',
      detail: 'SDK COLD TTID 420 ms',
      startupRunId: 1,
    };
    const afterAdd = applyServerMessage(initial, { type: 'event', event: sdkMarker });
    expect(afterAdd.events).toEqual([sdkMarker]);

    const updatedMarker: TimelineEvent = {
      ts: 10_405,
      kind: 'startup_ttid',
      pid: 2048,
      source: 'sdk',
      detail: 'SDK COLD TTID 405 ms',
      startupRunId: 1,
    };
    const afterUpdate = applyServerMessage(afterAdd, { type: 'event', event: updatedMarker });
    expect(afterUpdate.events).toEqual([updatedMarker]);

    // When a correction clears TTID to null, eventRemoved deletes the stale marker.
    const afterRemove = applyServerMessage(afterUpdate, {
      type: 'eventRemoved',
      kind: 'startup_ttid',
      startupRunId: 1,
    });
    expect(afterRemove.events).toEqual([]);
  });

  it('formats startup TTID and TTFD timeline markers using source-labeled detail', () => {
    const ttid: TimelineEvent = {
      ts: 10_420,
      kind: 'startup_ttid',
      pid: 2048,
      source: 'sdk',
      detail: 'SDK COLD TTID 420 ms',
    };
    const ttfd: TimelineEvent = {
      ts: 10_950,
      kind: 'startup_ttfd',
      pid: 2048,
      source: 'adb',
      detail: 'ADB COLD TTFD 950 ms',
    };
    expect(eventLabel(ttid)).toBe('SDK COLD TTID 420 ms');
    expect(eventLabel(ttfd)).toBe('ADB COLD TTFD 950 ms');
  });
});

describe('StartupPanel', () => {
  it('renders per-source comparison groups, read-time linked SDK+ADB cold detail, filters, and stalls/inflations', () => {
    const coldAdb = makeRun({
      id: 1,
      ts: 1_800_000_000_000,
      displayedTs: 1_800_000_000_420,
      fullyDrawnTs: 1_800_000_000_980,
      pid: 2048,
      processStartTicks: 88_000,
      type: 'cold',
      classificationSource: 'am_start',
      ttidMs: 420,
      ttfdMs: 980,
      amStart: { launchState: 'cold', thisTimeMs: 420, totalTimeMs: 420, waitTimeMs: 438 },
      displayedMs: 420,
      fullyDrawnLogMs: 980,
      source: 'adb',
      phases: [],
      milestones: [],
    });
    const coldSdk = makeRun({
      id: 2,
      ts: 1_800_000_000_020,
      displayedTs: 1_800_000_000_420,
      fullyDrawnTs: 1_800_000_000_980,
      pid: 2048,
      processStartTicks: 88_000,
      type: 'cold',
      classificationSource: 'application_start_info',
      ttidMs: 400,
      ttfdMs: 960,
      source: 'sdk',
      phases: [
        { kind: 'process_init', startMs: 0, durationMs: 70 },
        { kind: 'content_providers', startMs: 70, durationMs: 55 },
        { kind: 'application_on_create', startMs: 125, durationMs: 85 },
        { kind: 'activity_on_create', startMs: 210, durationMs: 120 },
        { kind: 'first_frame', startMs: 330, durationMs: 70 },
        { kind: 'to_fully_drawn', startMs: 400, durationMs: 560 },
      ],
    });
    const warmAdb = makeRun({
      id: 3,
      ts: 1_800_000_010_000,
      displayedTs: 1_800_000_010_210,
      type: 'warm',
      classificationSource: 'am_start',
      ttidMs: 210,
      ttfdMs: null,
      amStart: { launchState: 'warm', thisTimeMs: 210, totalTimeMs: 210, waitTimeMs: 220 },
      displayedMs: 210,
      source: 'adb',
      phases: [],
      milestones: [],
    });
    const hotSdk = makeRun({
      id: 4,
      ts: 1_800_000_020_000,
      displayedTs: 1_800_000_020_055,
      type: 'hot',
      classificationSource: 'sdk_lifecycle',
      ttidMs: 55,
      ttfdMs: null,
      source: 'sdk',
      phases: [{ kind: 'first_frame', startMs: 0, durationMs: 55 }],
    });

    const stalls: StallSample[] = [
      {
        ts: 1_800_000_000_130,
        durationMs: 165,
        frames: [
          {
            className: 'com.example.shop.Init',
            method: 'boot',
            file: 'Init.kt',
            line: 18,
            inApp: true,
          },
        ],
        samples: 3,
        truncated: false,
        screen: 'MainActivity',
        debugger: false,
      },
    ];
    const inflates: InflateSample[] = [
      {
        ts: 1_800_000_000_250,
        layout: 'activity_main',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 1,
        totalMs: 38.4,
        maxMs: 38.4,
        views: 28,
      },
    ];

    render(
      <StartupPanel
        runs={[coldAdb, coldSdk, warmAdb, hotSdk]}
        stalls={stalls}
        inflates={inflates}
        isSdkCapable
      />,
    );

    expect(screen.getByText('Cold / Warm / Hot comparison')).toBeTruthy();
    expect(screen.getByText('In-app SDK timings')).toBeTruthy();
    expect(screen.getByText('System ADB timings')).toBeTruthy();
    // 4 stored rows -> coldAdb + coldSdk linked 1:1 -> 3 visible runs!
    expect(screen.getByText('Recorded launches (3)')).toBeTruthy();

    // Per-source cards keep SDK cold (400 ms) and ADB cold (420 ms) separate!
    const sdkColdCard = document.querySelector(
      '.startup-source-group[data-source="sdk"] .startup-card[data-type="cold"]',
    )!;
    const adbColdCard = document.querySelector(
      '.startup-source-group[data-source="adb"] .startup-card[data-type="cold"]',
    )!;
    expect(sdkColdCard.textContent).toContain('400 ms');
    expect(adbColdCard.textContent).toContain('420 ms');

    // Filter to Cold to inspect linked SDK + ADB badge, SDK TTID/TTFD strip, phase breakdown, and diagnostics.
    fireEvent.click(screen.getByRole('button', { name: 'Cold' }));
    expect(screen.getByText('Recorded launches (1)')).toBeTruthy();
    expect(screen.getByText('SDK + ADB')).toBeTruthy();
    expect(screen.getByText('SDK TTID')).toBeTruthy();
    expect(screen.getByText('SDK TTFD')).toBeTruthy();
    expect(screen.getByText('ContentProviders / AppStartup')).toBeTruthy();
    expect(screen.getByText('Application.onCreate')).toBeTruthy();
    expect(screen.getByText(/Main-thread stalls during startup:/)).toBeTruthy();
    expect(screen.getByText(/Init\.kt:18/)).toBeTruthy();
    expect(screen.getByText(/Layout inflations during startup:/)).toBeTruthy();
    expect(screen.getByText(/activity_main/)).toBeTruthy();

    // Filter to Warm (ADB-only run) to verify ADB-only note.
    fireEvent.click(screen.getByRole('button', { name: 'Warm' }));
    expect(screen.getByText(/ADB-only launch timing/)).toBeTruthy();
  });

  it('renders median TTFD (not latest) per source, custom milestones, Unknown filter, and flush-window inflation label', () => {
    const cold1 = makeRun({
      id: 1,
      ts: 1_800_000_000_000,
      displayedTs: 1_800_000_000_400,
      fullyDrawnTs: 1_800_000_000_900,
      ttidMs: 400,
      ttfdMs: 900,
    });
    const cold2 = makeRun({
      id: 2,
      ts: 1_800_000_010_000,
      displayedTs: 1_800_000_010_500,
      fullyDrawnTs: 1_800_000_011_100,
      ttidMs: 500,
      ttfdMs: 1100,
    });
    const cold3 = makeRun({
      id: 3,
      ts: 1_800_000_020_000,
      displayedTs: 1_800_000_020_700,
      fullyDrawnTs: 1_800_000_022_500,
      ttidMs: 700,
      ttfdMs: 2500,
      milestones: [
        { name: 'process_start', offsetMs: 0 },
        { name: 'di_ready', offsetMs: 185 },
        { name: 'first_frame', offsetMs: 700 },
      ],
    });
    const unknown = makeRun({
      id: 4,
      ts: 1_800_000_030_000,
      displayedTs: 1_800_000_030_240,
      type: 'unknown',
      classificationSource: 'unknown',
      ttidMs: 240,
      ttfdMs: null,
      displayedMs: 240,
      source: 'adb',
      phases: [],
      milestones: [],
    });
    const inflates: InflateSample[] = [
      {
        ts: 1_800_000_020_250,
        layout: 'item_product',
        label: null,
        library: false,
        nested: false,
        screen: 'MainActivity',
        count: 5,
        totalMs: 120,
        maxMs: 30,
        views: 12,
      },
    ];

    render(
      <StartupPanel runs={[cold1, cold2, cold3, unknown]} stalls={[]} inflates={inflates} isSdkCapable />,
    );

    const sdkColdCard = document.querySelector(
      '.startup-source-group[data-source="sdk"] .startup-card[data-type="cold"]',
    )!;
    expect(sdkColdCard.textContent).toContain('500 ms');
    expect(sdkColdCard.textContent).toContain('Med TTFD 1.10 s');
    expect(sdkColdCard.textContent).not.toContain('2.50 s');

    const adbUnknownCard = document.querySelector(
      '.startup-source-group[data-source="adb"] .startup-card[data-type="unknown"]',
    )!;
    expect(adbUnknownCard.textContent).toContain('1 run');
    expect(adbUnknownCard.textContent).toContain('240 ms');
    fireEvent.click(screen.getByRole('button', { name: 'Unknown' }));
    expect(screen.getByText('Recorded launches (1)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cold' }));
    expect(screen.getByText('di_ready')).toBeTruthy();
    expect(screen.getByText('+185 ms')).toBeTruthy();
    expect(
      screen.getByText(
        /1 overlapping sample \(30\.0 ms confirmed, max 30\.0 ms; 5 \/ 120\.0 ms in flush window\)/,
      ),
    ).toBeTruthy();
  });

  it('shows a helpful empty state when no launches were recorded yet', () => {
    render(<StartupPanel runs={[]} stalls={[]} inflates={[]} isSdkCapable={false} />);
    expect(screen.getByText(/No app launches recorded in this session yet/)).toBeTruthy();
  });
});
