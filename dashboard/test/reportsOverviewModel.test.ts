import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  compareRecordedSessions,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { describe, expect, it } from 'vitest';
import type { ReportsSessionListItem } from '../src/reports/lib/api.ts';
import { findPreviousComparableSession } from '../src/reports/lib/sessionMeta.ts';
import {
  buildBreakdown,
  explainAverage,
  formatOverlapCaption,
} from '../src/reports/pages/overview/breakdownModel.ts';
import {
  buildOtherScreenCounts,
  buildSlowestChangeLink,
  formatFindingsLegend,
  formatVisitCountPhrase,
  groupFindingsByEvidence,
  selectStartupSteps,
} from '../src/reports/pages/overview/overviewViewModel.ts';
import { buildRankingThresholdLabels } from '../src/reports/pages/overview/ScreenRanking.tsx';
import {
  buildNamedTimeRanges,
  computeLateFramesYMax,
  computeTimelineYMaxSec,
  findNearestVisitRange,
  isVisitMatch,
  placeSlowVisitLabels,
} from '../src/reports/pages/overview/timelineModel.ts';

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  const { app, device, network, privacy, ...rest } = overrides;
  return {
    type: 'header',
    id: rest.id ?? 'ses_20261214_notes_02',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_700_000_000,
    endedAt: 1_765_700_540_000,
    status: 'complete',
    title: 'Field shift run',
    kept: false,
    ...rest,
    app: {
      packageName: 'com.example.fieldnotes',
      versionName: '3.2.0',
      versionCode: 320,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      ...app,
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
      ...device,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
      ...network,
    },
    privacy: {
      storageRead: true,
      networkBodies: true,
      ...privacy,
    },
  };
}

function makeListItem(header: RecordedSessionHeader): ReportsSessionListItem {
  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs: header.endedAt !== null ? header.endedAt - header.startedAt : null,
    sizeBytes: 128_000,
    active: header.status === 'recording',
    header,
  };
}

function makeVisit(
  visitId: number,
  screenKey: string,
  enterMs: number,
  timeToReadyMs: number | null,
  overrides: Partial<RecordedVisitRecord> = {},
): RecordedVisitRecord {
  const label = overrides.label ?? (screenKey.split(':')[2] || 'Screen');
  return {
    type: 'visit',
    visitId,
    screenKey,
    label,
    enterMs,
    exitMs: enterMs + (timeToReadyMs ?? 500) + 150,
    timeToReadyMs,
    timeToReadyConfidence: timeToReadyMs === null ? undefined : 'measured',
    durationMs: (timeToReadyMs ?? 500) + 150,
    ongoing: false,
    frames: { total: 60, late: 1, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: {},
    ...overrides,
  };
}

function makeSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
  return {
    header: makeHeader(),
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
    ...overrides,
  };
}

describe('Reports overview data mapping and empty states', () => {
  it('selects the newest earlier completed comparable session and ignores mismatches', () => {
    const activeHeader = makeHeader({ id: 'ses_curr', startedAt: 1_765_700_000_000 });
    const newerActive = makeListItem(activeHeader);
    const nonComparableDevice = makeListItem(
      makeHeader({
        id: 'ses_other_dev',
        startedAt: 1_765_699_000_000,
        device: {
          model: 'Galaxy A54',
          apiLevel: 34,
          emulator: false,
          renderer: null,
          refreshRateHz: 120,
          cores: 8,
        },
      }),
    );
    const interruptedRun = makeListItem(
      makeHeader({
        id: 'ses_interrupted',
        startedAt: 1_765_698_000_000,
        status: 'interrupted',
      }),
    );
    const comparableRecent = makeListItem(
      makeHeader({
        id: 'ses_prev_ok',
        startedAt: 1_765_695_000_000,
        app: {
          packageName: 'com.example.fieldnotes',
          versionName: '3.1.0',
          versionCode: 310,
          debuggable: true,
          sdkVersion: '0.14.0',
          sdkOptions: { ...DEFAULT_SDK_OPTIONS },
        },
      }),
    );
    const olderComparable = makeListItem(
      makeHeader({
        id: 'ses_prev_older',
        startedAt: 1_765_690_000_000,
      }),
    );

    const newerImportedCopy: ReportsSessionListItem = {
      ...makeListItem(
        makeHeader({
          id: 'ses_imported_copy',
          startedAt: 1_765_699_500_000,
          importedAt: 1_765_700_100_000,
        }),
      ),
      imported: true,
      importedAt: 1_765_700_100_000,
    };
    const headerOnlyImportedCopy = makeListItem(
      makeHeader({
        id: 'ses_imported_header_only',
        startedAt: 1_765_699_400_000,
        importedAt: 1_765_700_100_000,
      }),
    );

    const found = findPreviousComparableSession(newerActive, [
      newerActive,
      newerImportedCopy,
      headerOnlyImportedCopy,
      nonComparableDevice,
      interruptedRun,
      olderComparable,
      comparableRecent,
    ]);
    expect(found?.id).toBe('ses_prev_ok');

    expect(findPreviousComparableSession(newerActive, [newerActive, newerImportedCopy])).toBeNull();
    expect(findPreviousComparableSession(newerActive, [newerActive, nonComparableDevice])).toBeNull();
  });
});

describe('R13 Overview view models', () => {
  it('buildBreakdown lays sequential steps end-to-end with unexplained rest and obeys breakdownStepOrder', () => {
    const checkoutKey = 'activity:com.example.fieldnotes.CheckoutActivity:Checkout';
    const session = makeSession({
      visits: [
        makeVisit(1, checkoutKey, 10_000, 1_960, {
          breakdown: {
            api: { waitingMs: 1_180, parallelMs: 0, confidence: 'measured' },
            inflate: { waitingMs: 420, parallelMs: 0, confidence: 'measured' },
            main_thread: { waitingMs: 220, parallelMs: 0, confidence: 'approximate' },
          },
        }),
      ],
      details: [
        {
          type: 'detail',
          visitId: 1,
          screenKey: checkoutKey,
          slot: 'slowest',
          labels: ['Inflate', 'Quote', 'Bind'],
          libraries: ['com.example.fieldnotes'],
          spansTruncated: false,
          spans: [
            {
              id: 1,
              parent: null,
              kind: 'inflate',
              nameIdx: 0,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 0,
              durationMs: 420,
              selfMs: 420,
              attribution: 'causal',
              confidence: 'measured',
            },
            {
              id: 2,
              parent: null,
              kind: 'api',
              nameIdx: 1,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 420,
              durationMs: 1_180,
              selfMs: 1_180,
              attribution: 'causal',
              confidence: 'measured',
            },
            {
              id: 3,
              parent: null,
              kind: 'method',
              nameIdx: 2,
              libIdx: 0,
              thread: 'main',
              startOffsetMs: 1_600,
              durationMs: 220,
              selfMs: 220,
              attribution: 'main_thread',
              confidence: 'approximate',
            },
          ],
          methodStats: null,
        },
      ],
    });
    const analysis = analyzeRecordedSession(session);
    const screen = analysis.screens[0]!;
    const model = buildBreakdown(screen);
    expect(model).not.toBeNull();
    expect(model?.layout).toBe('stacked');
    expect(model?.overlapMs).toBe(0);
    expect(model?.isOrderKnown).toBe(true);
    expect(model?.segments.map((s) => [s.id, s.startMs, s.durationMs, s.kind])).toEqual([
      ['inflate', 0, 420, 'step'],
      ['api', 420, 1_180, 'largest'],
      ['main_thread', 1_600, 220, 'step'],
      ['unexplained', 1_820, 140, 'unexplained'],
    ]);
    expect(explainAverage(screen, model!)).toBe('The one recorded visit, 1.96 s.');
    expect(formatOverlapCaption(screen, model!)).toBeNull();
  });

  it('buildBreakdown never lays overlapping steps end-to-end when overlapWaitingMs > 0', () => {
    const cartKey = 'activity:com.example.fieldnotes.CartActivity:Cart';
    const session = makeSession({
      visits: [
        makeVisit(1, cartKey, 10_000, 1_200, {
          breakdown: {
            api: { waitingMs: 900, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 600, parallelMs: 0, confidence: 'measured' },
          },
        }),
        makeVisit(2, cartKey, 20_000, 1_500, {
          breakdown: {
            api: { waitingMs: 1_000, parallelMs: 0, confidence: 'measured' },
            db: { waitingMs: 800, parallelMs: 0, confidence: 'measured' },
          },
        }),
      ],
    });
    const screen = analyzeRecordedSession(session).screens[0]!;
    expect(screen.overlapWaitingMs).toBe(300);
    const model = buildBreakdown(screen);
    expect(model).not.toBeNull();
    expect(model?.layout).toBe('overlapping');
    expect(model?.overlapMs).toBe(300);
    expect(model?.segments.every((s) => s.startMs === 0)).toBe(true);
    expect(model?.segments.map((s) => [s.id, s.durationMs])).toEqual([
      ['api', 950],
      ['db', 700],
    ]);
    expect(explainAverage(screen, model!)).toContain('1.35 s');
    expect(formatOverlapCaption(screen, model!)).toContain('0.30 s');
  });

  it('buildBreakdown and explainAverage carry ~ on estimated times and use timed visits when untimed exist', () => {
    const invKey = 'activity:com.example.fieldnotes.InventoryActivity:Inventory';
    const session = makeSession({
      visits: [
        makeVisit(1, invKey, 10_000, 1_100, {
          timeToReadyConfidence: 'approximate',
          breakdown: { db: { waitingMs: 600, parallelMs: 0, confidence: 'approximate' } },
        }),
        makeVisit(2, invKey, 20_000, 2_000, {
          timeToReadyConfidence: 'approximate',
          breakdown: { db: { waitingMs: 1_200, parallelMs: 0, confidence: 'approximate' } },
        }),
        makeVisit(3, invKey, 30_000, null),
      ],
    });
    const screen = analyzeRecordedSession(session).screens[0]!;
    const model = buildBreakdown(screen)!;
    expect(model.segments[0]?.isEstimated).toBe(true);
    expect(model.segments.find((s) => s.kind === 'unexplained')).toMatchObject({
      isEstimated: true,
      durationMs: 650,
      evidence: 'SUSPECTED',
    });
    const caption = explainAverage(screen, model);
    expect(caption).toContain('timed visit');
    expect(caption).toContain('~1.55 s');
  });

  it('renders timed visits without captured steps as fully unattributed, leaving untimed visits blank', () => {
    const screen = analyzeRecordedSession(
      makeSession({ visits: [makeVisit(1, 'main', 0, 1250, { breakdown: {} })] }),
    ).screens[0]!;
    expect(buildBreakdown(screen)?.segments).toEqual([
      expect.objectContaining({ kind: 'unexplained', durationMs: 1250, startMs: 0 }),
    ]);
    expect(buildBreakdown({ ...screen, meanTimeToReadyMs: null })).toBeNull();
  });
  it('buildNamedTimeRanges detects clusters, falls back to First/Last 5 min for long sessions, and handles 10,000 visits cleanly', () => {
    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const clustered = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt: 1_765_700_000_000, endedAt: 1_765_700_720_000 }),
        visits: [
          makeVisit(1, homeKey, 10_000, 400),
          makeVisit(2, homeKey, 45_000, 420),
          makeVisit(3, homeKey, 340_000, 1_650),
          makeVisit(4, homeKey, 390_000, 1_800),
          makeVisit(5, homeKey, 610_000, 500),
        ],
      }),
    );
    const clusterRanges = buildNamedTimeRanges(clustered);
    expect(clusterRanges.map((r) => r.label)).toEqual([
      'Whole session',
      '0:00 to 1:00',
      '5:30 to 7:00',
      '10:00 to 10:30',
    ]);
    expect(clusterRanges[1]?.timedCount).toBe(2);
    expect(clusterRanges[2]?.timedCount).toBe(2);

    // Continuous 30-min session with 10,000 visits falls back to Whole + First 5 min + Last 5 min
    const denseVisits: RecordedVisitRecord[] = Array.from({ length: 10_000 }, (_, i) =>
      makeVisit(i + 1, homeKey, i * 180, i % 50 === 0 ? 1_900 : 420),
    );
    const denseAnalysis = analyzeRecordedSession(
      makeSession({
        header: makeHeader({ startedAt: 1_765_700_000_000, endedAt: 1_765_701_800_000 }),
        visits: denseVisits,
      }),
    );
    const t0 = performance.now();
    const denseRanges = buildNamedTimeRanges(denseAnalysis);
    const rangeElapsed = performance.now() - t0;
    expect(rangeElapsed).toBeLessThan(100);
    expect(denseRanges.map((r) => r.label)).toEqual(['Whole session', 'First 5 min', 'Last 5 min']);
    expect(denseRanges[0]?.timedCount).toBe(10_000);

    // Binary search slice lookup on 10,000 sorted visits
    const slice = findNearestVisitRange(denseAnalysis.visitTimeline, 900_000, 905_000);
    expect(slice[1] - slice[0]).toBeLessThan(100);

    // Slow-visit label placement completes swiftly on 10,000 visits and carries ~ on estimated points
    const projected = denseAnalysis.visitTimeline.map((visit, idx) => ({
      visit,
      x: 48 + (idx / 10_000) * 600,
      y: 20 + (visit.timeToReadyMs ?? 0) / 20,
      isMatch: true,
    }));
    const labels = placeSlowVisitLabels(projected, 48, 648, false, denseAnalysis.visitTimeline[0]!.visitId);
    expect(labels.length).toBeGreaterThanOrEqual(1);
    expect(labels.length).toBeLessThanOrEqual(6);
  });

  it('timeline helpers compute y scales, late-frame y max, status filtering, and estimated ~ labels', () => {
    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const invKey = 'activity:com.example.fieldnotes.InvActivity:Inv';
    const visits = [
      makeVisit(1, homeKey, 10_000, 2_100, { timeToReadyConfidence: 'approximate' }),
      makeVisit(2, invKey, 20_000, 800),
    ];
    const analysis = analyzeRecordedSession(makeSession({ visits }));
    expect(computeTimelineYMaxSec(analysis.visitTimeline)).toEqual({ yMaxSec: 2.5, yStepSec: 0.5 });
    expect(computeLateFramesYMax([])).toBe(5);

    const projected = analysis.visitTimeline.map((visit, idx) => ({
      visit,
      x: 100 + idx * 120,
      y: 50,
      isMatch: isVisitMatch(visit, { screenKey: 'all', status: 'all' }),
    }));
    const labels = placeSlowVisitLabels(projected, 48, 648, false, null);
    expect(labels[0]?.text).toBe('Home ~2.10 s');
  });

  it('buildSlowestChangeLink, buildOtherScreenCounts, selectStartupSteps, and groupFindingsByEvidence honor R12 verdicts and evidence rules', () => {
    const checkoutKey = 'activity:com.example.fieldnotes.CheckoutActivity:Checkout';
    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const prevHeader = makeHeader({
      id: 'ses_prev',
      title: 'Prev shift',
      startedAt: 1_765_690_000_000,
      endedAt: 1_765_690_420_000,
      app: {
        packageName: 'com.example.fieldnotes',
        versionName: '3.1.4',
        versionCode: 314,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    });
    const currHeader = makeHeader({ id: 'ses_curr' });

    const prevSession = makeSession({
      header: prevHeader,
      visits: [1, 2, 3].map((i) => makeVisit(i, checkoutKey, i * 10_000, 1_610)),
    });
    const currSession = makeSession({
      header: currHeader,
      visits: [
        ...[1, 2, 3].map((i) =>
          makeVisit(i, checkoutKey, i * 15_000, 1_920, {
            breakdown: { api: { waitingMs: 1_100, parallelMs: 0, confidence: 'measured' } },
          }),
        ),
        makeVisit(4, homeKey, 90_000, 500),
      ],
      startups: [
        {
          type: 'startup',
          atMs: 0,
          launchType: 'cold',
          ttidMs: 5_180,
          ttfdMs: 5_900,
          source: 'sdk',
          phases: [
            { kind: 'process_init', startMs: 0, durationMs: 420 },
            { kind: 'providers_and_app', startMs: 420, durationMs: 1_960 },
          ],
        },
        {
          type: 'startup',
          atMs: 5_000,
          launchType: 'cold',
          ttidMs: 4_800,
          ttfdMs: null,
          source: 'adb',
          phases: [{ kind: 'process_init', startMs: 0, durationMs: 999 }],
        },
      ],
      buckets: [
        {
          type: 'bucket',
          atMs: 65_000,
          frames: { total: 300, late: 32, frozen: 0 },
          cpuPercent: { mean: 20, max: 40 },
          memoryPssKbMax: 150_000,
          stallCount: 0,
          screen: homeKey,
        },
        {
          type: 'bucket',
          atMs: 125_000,
          frames: { total: 300, late: 2, frozen: 0 },
          cpuPercent: { mean: 10, max: 18 },
          memoryPssKbMax: 140_000,
          stallCount: 0,
          screen: checkoutKey,
        },
      ],
    });

    const currAnalysis = analyzeRecordedSession(currSession);
    const prevListItem = makeListItem(prevHeader);
    const currListItem = makeListItem(currHeader);
    const comparison = compareRecordedSessions(prevSession, currSession);

    const changeLink = buildSlowestChangeLink(
      currAnalysis.screens[0]!,
      currListItem,
      prevListItem,
      comparison,
    );
    expect(changeLink).toEqual({
      text: '0.31 s slower than 3.1.4',
      beforeId: 'ses_prev',
      afterId: 'ses_curr',
    });

    // Not-enough-data never contains slower/faster
    const smallCurr = makeSession({
      header: currHeader,
      visits: [makeVisit(1, checkoutKey, 10_000, 1_920)],
    });
    const smallComp = compareRecordedSessions(
      makeSession({ header: prevHeader, visits: [makeVisit(1, checkoutKey, 10_000, 1_200)] }),
      smallCurr,
    );
    const smallLink = buildSlowestChangeLink(
      analyzeRecordedSession(smallCurr).screens[0]!,
      currListItem,
      prevListItem,
      smallComp,
    );
    expect(smallLink?.text).toBe('Not enough data to compare with 3.1.4');
    expect(smallLink?.text).not.toMatch(/slower|faster/i);

    // Other screen counts excludes slowest screen
    expect(buildOtherScreenCounts(currAnalysis.screens, checkoutKey)).toEqual([
      { status: 'ok', count: 1, label: '1\u00a0OK' },
    ]);

    // Single-source startup steps (ignores adb rows when sdk is present)
    expect(selectStartupSteps(currSession.startups, currAnalysis, 'cold')).toEqual({
      steps: [
        { name: 'Process init', durationMs: 420 },
        { name: 'Providers + Application.onCreate', durationMs: 1_960 },
      ],
      totalMs: 5_180,
      launchIndex: 1,
      launchCount: 1,
      atMs: 0,
      caption: null,
    });

    // Findings separated into Measured and Suspected with typed impact
    const grouped = groupFindingsByEvidence(currAnalysis.findings);
    expect(grouped.measured).toHaveLength(2);
    expect(grouped.measured.every((f) => f.evidence === 'MEASURED')).toBe(true);
    expect(grouped.suspected).toHaveLength(1);
    expect(grouped.suspected[0]?.impact.kind).toBe('estimated_late_frame_cost');
    expect(grouped.hasLateFrameCost).toBe(true);

    expect(formatVisitCountPhrase(2, 3)).toBe('2 timed visits');
    expect(formatVisitCountPhrase(3, 3)).toBe('3 visits');
  });

  it('selectStartupSteps pairs phases and total from the single launch closest to the median TTID', () => {
    const launches: RecordedStartupRecord[] = [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'cold',
        ttidMs: 5_200,
        ttfdMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 400 },
          { kind: 'providers_and_app', startMs: 400, durationMs: 1_200 },
        ],
      },
      {
        type: 'startup',
        atMs: 60_000,
        launchType: 'cold',
        ttidMs: 5_400,
        ttfdMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 500 },
          { kind: 'providers_and_app', startMs: 500, durationMs: 1_800 },
        ],
      },
      {
        type: 'startup',
        atMs: 120_000,
        launchType: 'cold',
        ttidMs: 9_000,
        ttfdMs: null,
        source: 'sdk',
        phases: [
          { kind: 'process_init', startMs: 0, durationMs: 700 },
          { kind: 'providers_and_app', startMs: 700, durationMs: 6_100 },
        ],
      },
    ];
    const analysis = analyzeRecordedSession(makeSession({ startups: launches }));
    expect(analysis.startups.primary?.medianTtidMs).toBe(5_400);

    const picked = selectStartupSteps(launches, analysis, 'cold');
    expect(picked.launchIndex).toBe(2);
    expect(picked.launchCount).toBe(3);
    expect(picked.totalMs).toBe(5_400);
    expect(picked.steps).toEqual([
      { name: 'Process init', durationMs: 500 },
      { name: 'Providers + Application.onCreate', durationMs: 1_800 },
    ]);
    expect(picked.caption).toBe('Launch #2 of 3 (at 1:00), matching the median');

    // When the median launch itself has no recorded phases, both steps and totalMs come from Launch #1.
    const partialPhases: RecordedStartupRecord[] = [
      launches[0]!,
      { ...launches[1]!, phases: [] },
      launches[2]!,
    ];
    const pickedPartial = selectStartupSteps(partialPhases, analysis, 'cold');
    expect(pickedPartial.launchIndex).toBe(1);
    expect(pickedPartial.totalMs).toBe(5_200);
    expect(pickedPartial.caption).toBe('Launch #1 of 3 (at 0:00), closest to median 5.40\u00a0s');
  });

  it('formatFindingsLegend describes startup, screen, and late-frame limits accurately', () => {
    const startupOnly = analyzeRecordedSession(
      makeSession({
        startups: [
          {
            type: 'startup',
            atMs: 0,
            launchType: 'cold',
            ttidMs: 5_400,
            ttfdMs: null,
            source: 'sdk',
            phases: [],
          },
        ],
      }),
    );
    const startupLegend = formatFindingsLegend(startupOnly.findings);
    expect(startupLegend).toBe('Extra wait: time past the app-start limit across launches');
    expect(startupLegend).not.toContain('1.0 s');
    expect(startupLegend).not.toContain('visits');

    const homeKey = 'activity:com.example.fieldnotes.HomeActivity:Home';
    const combined = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, homeKey, 10_000, 1_900)],
        startups: [
          {
            type: 'startup',
            atMs: 0,
            launchType: 'cold',
            ttidMs: 5_400,
            ttfdMs: null,
            source: 'sdk',
            phases: [],
          },
        ],
        buckets: [
          {
            type: 'bucket',
            atMs: 10_000,
            frames: { total: 300, late: 28, frozen: 0 },
            cpuPercent: { mean: 20, max: 40 },
            memoryPssKbMax: 150_000,
            stallCount: 0,
            screen: homeKey,
          },
          {
            type: 'bucket',
            atMs: 70_000,
            frames: { total: 300, late: 1, frozen: 0 },
            cpuPercent: { mean: 10, max: 20 },
            memoryPssKbMax: 140_000,
            stallCount: 0,
            screen: null,
          },
        ],
      }),
    );
    expect(formatFindingsLegend(combined.findings)).toBe(
      'Extra wait: time past 1.0 s across visits, or past the app-start limit across launches; late-frame values are estimated costs',
    );
  });

  it('buildRankingThresholdLabels keeps both 1.0 s and 1.5 s visible with end/start anchors across 3 s and 5 s sessions', () => {
    for (const widthPx of [106, 158, 176]) {
      for (const scaleMs of [2_451, 3_090, 5_150]) {
        const labels = buildRankingThresholdLabels(scaleMs, widthPx);
        expect(labels.map((l) => l.text)).toEqual(['1.0\u00a0s', '1.5\u00a0s']);
        expect(labels[0]).toMatchObject({ dx: -2, textAnchor: 'end' });
        expect(labels[1]).toMatchObject({ dx: 2, textAnchor: 'start' });
      }
    }

    const collapsed = buildRankingThresholdLabels(20_000, 106);
    expect(collapsed.map((l) => l.text)).toEqual(['1.0 / 1.5\u00a0s']);
    expect(collapsed[0]?.textAnchor).toBe('start');
  });

  it('buildSlowestChangeLink returns null whenever sessions are not comparable', () => {
    const screenKey = 'activity:com.example.fieldnotes.CheckoutActivity:Checkout';
    const prevHeader = makeHeader({
      id: 'ses_prev_api34',
      device: {
        model: 'Pixel 8',
        apiLevel: 34,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
    });
    const currHeader = makeHeader({
      id: 'ses_curr_api35',
      device: {
        model: 'Pixel 8',
        apiLevel: 35,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
    });
    const prevSession = makeSession({
      header: prevHeader,
      visits: [1, 2, 3].map((i) => makeVisit(i, screenKey, i * 10_000, 1_200)),
    });
    const currSession = makeSession({
      header: currHeader,
      visits: [1, 2, 3].map((i) => makeVisit(i, screenKey, i * 10_000, 1_900)),
    });
    const comparison = compareRecordedSessions(prevSession, currSession);
    expect(comparison.comparability.comparable).toBe(false);

    const currAnalysis = analyzeRecordedSession(currSession);
    expect(
      buildSlowestChangeLink(
        currAnalysis.screens[0]!,
        makeListItem(currHeader),
        makeListItem(prevHeader),
        comparison,
      ),
    ).toBeNull();

    // Pin comparability guard even if a screen row itself contains a numeric delta/verdict.
    const sameDeviceComp = compareRecordedSessions(
      makeSession({ header: currHeader, visits: prevSession.visits }),
      currSession,
    );
    expect(sameDeviceComp.comparability.comparable).toBe(true);
    expect(
      buildSlowestChangeLink(currAnalysis.screens[0]!, makeListItem(currHeader), makeListItem(prevHeader), {
        ...sameDeviceComp,
        comparability: comparison.comparability,
      }),
    ).toBeNull();
  });

  it('keeps ~ on estimated overlap captions and preserves slowest visit label on narrow widths', () => {
    const cartKey = 'activity:com.example.fieldnotes.CartActivity:Cart';
    const estScreen = analyzeRecordedSession(
      makeSession({
        visits: [
          makeVisit(1, cartKey, 10_000, 1_200, {
            timeToReadyConfidence: 'approximate',
            breakdown: {
              api: { waitingMs: 900, parallelMs: 0, confidence: 'approximate' },
              db: { waitingMs: 600, parallelMs: 0, confidence: 'approximate' },
            },
          }),
        ],
      }),
    ).screens[0]!;
    const model = buildBreakdown(estScreen)!;
    expect(formatOverlapCaption(estScreen, model)).toContain('~0.30 s');

    const slowestKey = 'activity:com.example.fieldnotes.InvoiceActivity:Invoice';
    const otherKey = 'activity:com.example.fieldnotes.ReceiptActivity:Receipt';
    const narrowAnalysis = analyzeRecordedSession(
      makeSession({
        visits: [
          makeVisit(1, slowestKey, 10_000, 2_240),
          makeVisit(2, slowestKey, 30_000, 2_380),
          makeVisit(3, otherKey, 42_000, 1_650),
        ],
      }),
    );
    const pts = narrowAnalysis.visitTimeline.map((visit) => ({
      visit,
      x: visit.visitId === 1 ? 105 : visit.visitId === 2 ? 195 : 220,
      y: visit.visitId === 3 ? 110 : 52,
      isMatch: true,
    }));
    const labels = placeSlowVisitLabels(pts, 48, 250, false, 2, 10, 212);
    expect(labels.some((l) => l.visitId === 2 && l.text === 'Invoice 2.38 s')).toBe(true);
  });

  it('uses measureTextWidth and 7.2 px/char fallback in placeSlowVisitLabels to avoid right-edge overflow', () => {
    const cartKey = 'activity:com.example.fieldnotes.CartActivity:Cart';
    const analysis = analyzeRecordedSession(
      makeSession({
        visits: [makeVisit(1, cartKey, 10_000, 1_850)],
      }),
    );
    const pts = analysis.visitTimeline.map((visit) => ({
      visit,
      x: 146,
      y: 60,
      isMatch: true,
    }));

    // "Cart 1.85 s" (11 chars -> 79.2 px at 7.2 px/char) fits horizontally when plotRight = 250.
    const fitsFallback = placeSlowVisitLabels(pts, 48, 250, false, 1, 10, 212);
    expect(fitsFallback[0]).toMatchObject({ visitId: 1, y: 60, anchor: 'start' });

    // Tightening plotRight to 244 exceeds 146 + 18 + 79.2 = 243.2 > 242, forcing vertical placement.
    const rejectsFallback = placeSlowVisitLabels(pts, 48, 244, false, 1, 10, 212);
    expect(rejectsFallback[0]).toMatchObject({ visitId: 1, y: 38, anchor: 'start' });

    // Even when plotRight = 250 fits the 7.2 px estimate, a wider measureTextWidth forces vertical fallback.
    const measuredWider = placeSlowVisitLabels(pts, 48, 250, false, 1, 10, 212, () => 95);
    expect(measuredWider[0]).toMatchObject({ visitId: 1, y: 38, anchor: 'start' });
  });
});
