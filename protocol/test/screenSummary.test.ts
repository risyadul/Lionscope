import { describe, expect, it } from 'vitest';
import {
  APP_LIBRARY_LABEL,
  attributeSpansToVisit,
  computeSpanSelfTime,
  FINDING_CONFIDENCES,
  isAsyncSpan,
  isThirdPartyLibrary,
  parseMonoNs,
  screenVisitFromSpan,
  summarizeScreenVisit,
  UNKNOWN_LIBRARY_LABEL,
  type MethodStatsInput,
  type PerfettoVisitInput,
  type ScreenReadyMark,
  type ScreenSummary,
  type ScreenSummaryInput,
  type ScreenVisitInput,
} from '../src/insights/index.ts';
import type {
  AppStartupRun,
  FrameBreakdownSample,
  FrameSample,
  HttpExchange,
  InflateSample,
  ScreenRef,
  ScreenSpan,
  SdkSpan,
  StackFrame,
  StallSample,
} from '../src/wire.ts';

const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);
const MONO_0 = 1_000_000_000_000n;
const MS = 1_000_000n;
const BIG_MONO = 9_007_199_254_740_993_000n; // > Number.MAX_SAFE_INTEGER (2^53 - 1)

const CATALOG_SCREEN: ScreenRef = {
  name: 'Catalog',
  className: 'com.example.shop.ui.CatalogFragment',
  kind: 'fragment',
};

function makeVisit(overrides: Partial<ScreenVisitInput> = {}): ScreenVisitInput {
  return {
    id: 1,
    screen: CATALOG_SCREEN,
    enterTs: T0,
    exitTs: T0 + 2000,
    enterMonoNs: MONO_0.toString(),
    exitMonoNs: (MONO_0 + 2000n * MS).toString(),
    ...overrides,
  };
}

function makeSpan(id: number, overrides: Partial<SdkSpan> = {}): SdkSpan {
  return {
    id,
    kind: 'method',
    name: `span_${id}`,
    thread: 'main',
    startNs: (MONO_0 + 10n * MS).toString(),
    durNs: (10n * MS).toString(),
    ...overrides,
  };
}

const APP_STACK_FRAME: StackFrame = {
  className: 'com.example.shop.ui.CatalogViewModel',
  method: 'bindItems',
  file: 'CatalogViewModel.kt',
  line: 42,
  inApp: true,
};

function makeStall(overrides: Partial<StallSample> = {}): StallSample {
  return {
    ts: T0 + 120,
    durationMs: 220,
    frames: [APP_STACK_FRAME],
    samples: 4,
    truncated: false,
    screen: 'Catalog',
    debugger: false,
    ...overrides,
  };
}

function makeInflate(overrides: Partial<InflateSample> = {}): InflateSample {
  return {
    ts: T0 + 20,
    layout: 'fragment_catalog',
    label: null,
    library: false,
    nested: false,
    screen: 'Catalog',
    count: 1,
    totalMs: 24,
    maxMs: 24,
    views: 48,
    ...overrides,
  };
}

function makeHttp(id: number, overrides: Partial<HttpExchange> = {}): HttpExchange {
  return {
    id,
    ts: T0 + 50,
    endTs: T0 + 190,
    method: 'GET',
    url: 'https://api.example.test/v1/catalog',
    state: 'complete',
    status: 200,
    headersMs: 90,
    durationMs: 140,
    requestSize: 120,
    responseSize: 4096,
    responseType: 'application/json',
    mockId: null,
    error: null,
    screen: 'Catalog',
    ...overrides,
  };
}

function makeBreakdown(overrides: Partial<FrameBreakdownSample> = {}): FrameBreakdownSample {
  return {
    ts: T0 + 500,
    screen: 'Catalog',
    frameCount: 30,
    jankCount: 2,
    slowCount: 4,
    meanStageMs: {
      input: 0.4,
      animation: 0.6,
      layout: 4.5,
      draw: 3.1,
      sync: 0.5,
      command: 1.2,
      swap: 0.8,
      delay: 1.0,
      gpu: 1.4,
    },
    p90TotalMs: 18.2,
    maxTotalMs: 34.0,
    frameIntervalMs: 16.67,
    ...overrides,
  };
}

function makeFrameSample(overrides: Partial<FrameSample> = {}): FrameSample {
  return {
    ts: T0 + 1000,
    frameCount: 60,
    jankCount: 6,
    slowCount: 9,
    fps: 60,
    p50Ms: 9,
    p90Ms: 19,
    p99Ms: 29,
    maxMs: 42,
    frameIntervalMs: 16.67,
    frameIntervalSource: 'reported',
    durationsMs: [9, 12, 19, 29, 42],
    source: 'sdk',
    ...overrides,
  };
}

function assertSummaryInvariants(summary: ScreenSummary): void {
  const texts: string[] = [
    summary.headline,
    summary.timeToReady.headline,
    ...summary.timeToReady.notes,
    summary.mainThreadBlocked.headline,
    ...summary.mainThreadBlocked.notes,
    summary.topLibraries.headline,
    ...summary.topLibraries.notes,
    summary.asyncWork.headline,
    ...summary.asyncWork.notes,
    summary.network.headline,
    ...summary.network.notes,
    summary.db.headline,
    ...summary.db.notes,
    summary.inflation.headline,
    ...summary.inflation.notes,
    summary.jank.headline,
    ...summary.jank.notes,
    summary.gc.headline,
    ...summary.gc.notes,
    summary.backgroundWork.headline,
    ...summary.backgroundWork.notes,
    ...summary.notes.map((n) => n.message),
  ];

  for (const finding of summary.findings) {
    expect(FINDING_CONFIDENCES).toContain(finding.confidence);
    expect(finding.sources.length).toBeGreaterThan(0);
    texts.push(finding.headline, ...finding.notes);
  }

  for (const text of texts) {
    expect(text, `wording must never claim causation: "${text}"`).not.toMatch(/\bcaused by\b/i);
  }
}

describe('parseMonoNs and isThirdPartyLibrary', () => {
  it('parses valid 64-bit ns strings and rejects invalid ones', () => {
    expect(parseMonoNs('0')).toBe(0n);
    expect(parseMonoNs(BIG_MONO.toString())).toBe(BIG_MONO);
    expect(parseMonoNs('9223372036854775807')).toBe(9_223_372_036_854_775_807n);
    expect(parseMonoNs('9223372036854775808')).toBeNull();
    expect(parseMonoNs('-1')).toBeNull();
    expect(parseMonoNs('01')).toBeNull();
    expect(parseMonoNs(undefined)).toBeNull();
    expect(parseMonoNs(null)).toBeNull();
  });

  it.each([
    { lib: undefined, pkg: 'com.example.shop', expected: false },
    { lib: '', pkg: 'com.example.shop', expected: false },
    { lib: APP_LIBRARY_LABEL, pkg: 'com.example.shop', expected: false },
    { lib: UNKNOWN_LIBRARY_LABEL, pkg: 'com.example.shop', expected: false },
    { lib: 'com.example.shop', pkg: 'com.example.shop', expected: false },
    { lib: 'com.example.shop.feature', pkg: 'com.example.shop', expected: false },
    { lib: 'com.example.shop:core', pkg: 'com.example.shop', expected: false },
    { lib: 'com.example.analytics:sdk', pkg: 'com.example.shop', expected: true },
    { lib: 'com.squareup.okhttp3:okhttp', pkg: 'com.example.shop', expected: true },
    { lib: 'androidx.room:room-runtime', pkg: 'com.example.shop', expected: true },
    { lib: 'com.example.shopper:sdk', pkg: 'com.example.shop', expected: true },
  ])('classifies library "$lib" (pkg=$pkg) -> thirdParty=$expected', ({ lib, pkg, expected }) => {
    expect(isThirdPartyLibrary(lib, pkg)).toBe(expected);
  });
});

describe('span attribution and carried-over rules', () => {
  const visit = makeVisit({
    id: 1,
    enterMonoNs: BIG_MONO.toString(),
    exitMonoNs: (BIG_MONO + 1000n * MS).toString(),
  });

  it.each([
    {
      name: 'causal span on main thread for this visit',
      span: makeSpan(1, { visit: 1, thread: 'main', startNs: (BIG_MONO + 5n * MS).toString() }),
      included: true,
      attribution: 'causal',
      ownWork: true,
      carriedOver: false,
    },
    {
      name: 'causal span on background thread for this visit counts as own work',
      span: makeSpan(2, { visit: 1, thread: 4120, startNs: (BIG_MONO + 5n * MS).toString() }),
      included: true,
      attribution: 'causal',
      ownWork: true,
      carriedOver: false,
    },
    {
      name: 'causal span for another visit is excluded even if startNs is inside [enter, exit)',
      span: makeSpan(3, { visit: 2, thread: 'main', startNs: (BIG_MONO + 5n * MS).toString() }),
      included: false,
    },
    {
      name: 'unlinked main-thread span at exact enterMonoNs boundary is included',
      span: makeSpan(4, { thread: 'main', startNs: BIG_MONO.toString(), durNs: (10n * MS).toString() }),
      included: true,
      attribution: 'main_thread',
      ownWork: true,
      carriedOver: false,
    },
    {
      name: 'unlinked main-thread span 1 ns before enterMonoNs (above 2^53) is excluded',
      span: makeSpan(5, {
        thread: 'main',
        startNs: (BIG_MONO - 1n).toString(),
        durNs: (10n * MS).toString(),
      }),
      included: false,
    },
    {
      name: 'unlinked main-thread span at exact exitMonoNs boundary is excluded (half-open)',
      span: makeSpan(6, {
        thread: 'main',
        startNs: (BIG_MONO + 1000n * MS).toString(),
        durNs: (10n * MS).toString(),
      }),
      included: false,
    },
    {
      name: 'unlinked span 1 ns before exitMonoNs crossing exit stays in first visit as carriedOver',
      span: makeSpan(7, {
        thread: 'main',
        startNs: (BIG_MONO + 1000n * MS - 1n).toString(),
        durNs: (50n * MS).toString(),
      }),
      included: true,
      attribution: 'main_thread',
      ownWork: true,
      carriedOver: true,
    },
    {
      name: 'unlinked background span inside [enter, exit) is marked during_visit (not ownWork)',
      span: makeSpan(8, {
        thread: 8001,
        lib: 'com.example.analytics:sdk',
        startNs: (BIG_MONO + 100n * MS).toString(),
        durNs: (20n * MS).toString(),
      }),
      included: true,
      attribution: 'during_visit',
      ownWork: false,
      carriedOver: false,
    },
  ])('$name', ({ span, included, attribution, ownWork, carriedOver }) => {
    const res = attributeSpansToVisit(visit, [span]);
    if (!included) {
      expect(res).toHaveLength(0);
    } else {
      expect(res).toHaveLength(1);
      expect(res[0]).toMatchObject({ attribution, ownWork, carriedOver });
    }
  });
});

describe('self-time derivation and top libraries ranking', () => {
  it.each([
    {
      name: 'nested ancestor chain splits self time accurately without double-counting',
      spans: [
        makeSpan(1, { startNs: (MONO_0 + 0n).toString(), durNs: (10n * MS).toString() }),
        makeSpan(2, {
          parent: 1,
          lib: 'com.example.libA:a',
          startNs: (MONO_0 + 2n * MS).toString(),
          durNs: (6n * MS).toString(),
        }),
        makeSpan(3, {
          parent: 2,
          lib: 'com.example.libB:b',
          startNs: (MONO_0 + 3n * MS).toString(),
          durNs: (2n * MS).toString(),
        }),
      ],
      expectedSelfNs: [
        [1, 4n * MS],
        [2, 4n * MS],
        [3, 2n * MS],
      ] as [number, bigint][],
    },
    {
      name: 'overlapping children (coarse-clock jitter) merge via interval union',
      spans: [
        makeSpan(1, { startNs: (MONO_0 + 0n).toString(), durNs: (20n * MS).toString() }),
        makeSpan(2, { parent: 1, startNs: (MONO_0 + 2n * MS).toString(), durNs: (10n * MS).toString() }),
        makeSpan(3, { parent: 1, startNs: (MONO_0 + 8n * MS).toString(), durNs: (8n * MS).toString() }),
      ],
      expectedSelfNs: [
        [1, 6n * MS], // union [2,16] = 14 ms -> 20 - 14 = 6 ms
        [2, 10n * MS],
        [3, 8n * MS],
      ] as [number, bigint][],
    },
    {
      name: 'child exceeding parent bounds clips to parent so self time never goes negative',
      spans: [
        makeSpan(1, { startNs: (MONO_0 + 10n * MS).toString(), durNs: (10n * MS).toString() }),
        makeSpan(2, { parent: 1, startNs: (MONO_0 + 8n * MS).toString(), durNs: (20n * MS).toString() }),
      ],
      expectedSelfNs: [
        [1, 0n],
        [2, 20n * MS],
      ] as [number, bigint][],
    },
    {
      name: 'cross-thread child does not subtract from parent self time',
      spans: [
        makeSpan(1, { thread: 4120, startNs: (MONO_0 + 0n).toString(), durNs: (50n * MS).toString() }),
        makeSpan(2, {
          parent: 1,
          thread: 'main',
          startNs: (MONO_0 + 5n * MS).toString(),
          durNs: (5n * MS).toString(),
        }),
      ],
      expectedSelfNs: [
        [1, 50n * MS],
        [2, 5n * MS],
      ] as [number, bigint][],
    },
    {
      name: 'missing parent and self-parent cycle are handled cleanly',
      spans: [
        makeSpan(1, { parent: 999, startNs: (MONO_0 + 0n).toString(), durNs: (7n * MS).toString() }),
        makeSpan(2, { parent: 2, startNs: (MONO_0 + 10n * MS).toString(), durNs: (3n * MS).toString() }),
      ],
      expectedSelfNs: [
        [1, 7n * MS],
        [2, 3n * MS],
      ] as [number, bigint][],
    },
  ])('$name', ({ spans, expectedSelfNs }) => {
    const selfMap = computeSpanSelfTime(spans);
    for (const [id, expected] of expectedSelfNs) {
      expect(selfMap.get(id)).toBe(expected);
    }
  });

  it('ranks top libraries by main-thread span self time and marks third-party libraries', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [
        // Root app span: 30 ms inclusive, child analytics span 22 ms -> app self = 8 ms
        makeSpan(1, {
          visit: 1,
          name: 'CatalogFragment.onViewCreated',
          lib: 'com.example.shop',
          startNs: (MONO_0 + 10n * MS).toString(),
          durNs: (30n * MS).toString(),
        }),
        makeSpan(2, {
          parent: 1,
          visit: 1,
          name: 'AnalyticsSdk.trackScreen',
          lib: 'com.example.analytics:sdk',
          startNs: (MONO_0 + 12n * MS).toString(),
          durNs: (22n * MS).toString(),
        }),
        // Independent Room main-thread span: 15 ms self
        makeSpan(3, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM items',
          lib: 'androidx.room:room-runtime',
          startNs: (MONO_0 + 50n * MS).toString(),
          durNs: (15n * MS).toString(),
        }),
        // Background span should NOT enter topLibraries (main-thread only)
        makeSpan(4, {
          visit: 1,
          thread: 4001,
          lib: 'com.example.bg:worker',
          startNs: (MONO_0 + 5n * MS).toString(),
          durNs: (500n * MS).toString(),
        }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.topLibraries.available).toBe(true);
    expect(summary.topLibraries.confidence).toBe('measured');
    expect(summary.topLibraries.sources).toEqual(['sdk_spans']);
    expect(summary.topLibraries.totalMainThreadSelfMs).toBeCloseTo(45, 5);
    expect(summary.topLibraries.libraries.map((l) => [l.lib, l.thirdParty, l.selfMs])).toEqual([
      ['com.example.analytics:sdk', true, 22],
      ['androidx.room:room-runtime', true, 15],
      [APP_LIBRARY_LABEL, false, 8],
    ]);
  });
});

describe('time to ready precedence and heuristic', () => {
  it.each<{
    name: string;
    input: Partial<ScreenSummaryInput>;
    expectedMethod: ScreenSummary['timeToReady']['method'];
    expectedConfidence: ScreenSummary['timeToReady']['confidence'];
    expectedSource: ScreenSummary['timeToReady']['sources'][number];
    expectedMs: number | null;
  }>([
    {
      name: 'Lionscope.reportFullyDrawn() takes precedence over Activity.reportFullyDrawn and heuristic',
      input: {
        readyMarks: [
          {
            source: 'activity_report_fully_drawn',
            visit: 1,
            monoNs: (MONO_0 + 350n * MS).toString(),
          },
          {
            source: 'lionscope_report_fully_drawn',
            visit: 1,
            monoNs: (MONO_0 + 480n * MS).toString(),
          },
        ],
        spans: [
          makeSpan(1, { visit: 1, startNs: (MONO_0 + 10n * MS).toString(), durNs: (60n * MS).toString() }),
        ],
      },
      expectedMethod: 'lionscope_report_fully_drawn',
      expectedConfidence: 'measured',
      expectedSource: 'sdk_fully_drawn',
      expectedMs: 480,
    },
    {
      name: 'Activity.reportFullyDrawn mark takes precedence over heuristic',
      input: {
        readyMarks: [
          {
            source: 'activity_report_fully_drawn',
            visit: 1,
            monoNs: (MONO_0 + 320n * MS).toString(),
          },
        ],
        spans: [
          makeSpan(1, { visit: 1, startNs: (MONO_0 + 10n * MS).toString(), durNs: (60n * MS).toString() }),
        ],
      },
      expectedMethod: 'activity_report_fully_drawn',
      expectedConfidence: 'measured',
      expectedSource: 'activity_fully_drawn',
      expectedMs: 320,
    },
    {
      name: 'AppStartupRun fullyDrawnTs serves as Activity.reportFullyDrawn when no explicit ReadyMark is present',
      input: {
        appStartups: [
          {
            id: 1,
            ts: T0 - 100,
            displayedTs: T0 + 150,
            fullyDrawnTs: T0 + 410,
            pid: 1234,
            type: 'cold',
            classificationSource: 'sdk_lifecycle',
            activity: CATALOG_SCREEN.className,
            ttidMs: 250,
            ttfdMs: 510,
            amStart: null,
            displayedMs: null,
            displayedTotalMs: null,
            fullyDrawnLogMs: null,
            source: 'sdk',
            phases: [],
            milestones: [],
          } satisfies AppStartupRun,
        ],
      },
      expectedMethod: 'activity_report_fully_drawn',
      expectedConfidence: 'measured',
      expectedSource: 'activity_fully_drawn',
      expectedMs: 410,
    },
    {
      name: 'marks from another visit are ignored and fall back to heuristic',
      input: {
        readyMarks: [
          { source: 'lionscope_report_fully_drawn', visit: 99, monoNs: (MONO_0 + 100n * MS).toString() },
        ],
        spans: [
          makeSpan(1, { visit: 1, startNs: (MONO_0 + 10n * MS).toString(), durNs: (90n * MS).toString() }),
          // Late user tap after quiet gap (> 500 ms) must not inflate heuristic ready time
          makeSpan(2, { visit: 1, startNs: (MONO_0 + 1500n * MS).toString(), durNs: (80n * MS).toString() }),
        ],
      },
      expectedMethod: 'heuristic',
      expectedConfidence: 'approximate',
      expectedSource: 'heuristic',
      expectedMs: 100,
    },
    {
      name: 'heuristic extends across chained initial burst (inflate -> HTTP -> render) and stops before quiet gap',
      input: {
        visit: makeVisit({ exitTs: T0 + 5000, exitMonoNs: (MONO_0 + 5000n * MS).toString() }),
        spans: [
          makeSpan(1, {
            visit: 1,
            kind: 'inflate',
            startNs: (MONO_0 + 0n).toString(),
            durNs: (80n * MS).toString(),
          }),
          makeSpan(2, {
            visit: 1,
            kind: 'api',
            thread: 4120,
            startNs: (MONO_0 + 30n * MS).toString(),
            durNs: (210n * MS).toString(),
          }),
          makeSpan(3, {
            visit: 1,
            kind: 'compose',
            startNs: (MONO_0 + 250n * MS).toString(),
            durNs: (40n * MS).toString(),
          }),
          // User tap at 3000 ms (gap > 500 ms) ignored
          makeSpan(4, {
            visit: 1,
            kind: 'method',
            startNs: (MONO_0 + 3000n * MS).toString(),
            durNs: (100n * MS).toString(),
          }),
        ],
      },
      expectedMethod: 'heuristic',
      expectedConfidence: 'approximate',
      expectedSource: 'heuristic',
      expectedMs: 290,
    },
    {
      name: 'empty visit with no signals yields unavailable',
      input: {},
      expectedMethod: 'unavailable',
      expectedConfidence: 'approximate',
      expectedSource: 'heuristic',
      expectedMs: null,
    },
  ])('$name', ({ input, expectedMethod, expectedConfidence, expectedSource, expectedMs }) => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      ...input,
    });
    assertSummaryInvariants(summary);
    expect(summary.timeToReady.method).toBe(expectedMethod);
    expect(summary.timeToReady.confidence).toBe(expectedConfidence);
    expect(summary.timeToReady.sources).toContain(expectedSource);
    if (expectedMs === null) expect(summary.timeToReady.ms).toBeNull();
    else expect(summary.timeToReady.ms).toBeCloseTo(expectedMs, 3);
  });

  it('supports Lionscope.reportFullyDrawn() on an ongoing visit (exitTs === null)', () => {
    const mark: ScreenReadyMark = {
      source: 'lionscope_report_fully_drawn',
      screen: 'Catalog',
      ts: T0 + 265,
    };
    const summary = summarizeScreenVisit({
      visit: makeVisit({ exitTs: null, exitMonoNs: null }),
      readyMarks: [mark],
    });
    assertSummaryInvariants(summary);
    expect(summary.visit.ongoing).toBe(true);
    expect(summary.timeToReady.method).toBe('lionscope_report_fully_drawn');
    expect(summary.timeToReady.ms).toBe(265);
  });
});

describe('main thread blocked rule', () => {
  it.each<{
    name: string;
    stalls?: StallSample[];
    spans?: SdkSpan[];
    perfetto?: PerfettoVisitInput;
    expectedBlockedMs: number;
    expectedStallCount: number;
    expectedDebuggerCount: number;
    expectedConfidence: ScreenSummary['mainThreadBlocked']['confidence'];
    expectedSources: ScreenSummary['mainThreadBlocked']['sources'];
  }>([
    {
      name: 'stalls only -> sampled with sdk_stalls, debugger stalls excluded',
      stalls: [
        makeStall({ ts: T0 + 100, durationMs: 180 }),
        makeStall({ ts: T0 + 400, durationMs: 320 }),
        makeStall({ ts: T0 + 600, durationMs: 2500, debugger: true }),
        makeStall({ ts: T0 + 700, durationMs: 400, screen: 'OtherScreen' }),
      ],
      expectedBlockedMs: 500,
      expectedStallCount: 2,
      expectedDebuggerCount: 1,
      expectedConfidence: 'sampled',
      expectedSources: ['sdk_stalls'],
    },
    {
      name: 'main-thread spans without stalls -> measured with sdk_spans',
      spans: [makeSpan(1, { visit: 1, durNs: (45n * MS).toString() })],
      expectedBlockedMs: 0,
      expectedStallCount: 0,
      expectedDebuggerCount: 0,
      expectedConfidence: 'measured',
      expectedSources: ['sdk_spans'],
    },
    {
      name: 'Perfetto thread state enriches stalls and upgrades confidence to measured',
      stalls: [makeStall({ durationMs: 210 })],
      perfetto: {
        threadState: { runningMs: 95, runnableMs: 40, sleepingMs: 55, ioWaitMs: 20 },
      },
      expectedBlockedMs: 210,
      expectedStallCount: 1,
      expectedDebuggerCount: 0,
      expectedConfidence: 'measured',
      expectedSources: ['perfetto_thread_state', 'sdk_stalls'],
    },
  ])(
    '$name',
    ({
      stalls,
      spans,
      perfetto,
      expectedBlockedMs,
      expectedStallCount,
      expectedDebuggerCount,
      expectedConfidence,
      expectedSources,
    }) => {
      const summary = summarizeScreenVisit({
        visit: makeVisit(),
        stalls,
        spans,
        perfetto,
      });
      assertSummaryInvariants(summary);
      expect(summary.mainThreadBlocked.blockedMs).toBe(expectedBlockedMs);
      expect(summary.mainThreadBlocked.stallCount).toBe(expectedStallCount);
      expect(summary.mainThreadBlocked.debuggerStallCount).toBe(expectedDebuggerCount);
      expect(summary.mainThreadBlocked.confidence).toBe(expectedConfidence);
      expect(summary.mainThreadBlocked.sources).toEqual(expectedSources);
      if (perfetto?.threadState) {
        expect(summary.mainThreadBlocked.threadState).toEqual(perfetto.threadState);
        expect(summary.mainThreadBlocked.headline).toContain('Running');
        expect(summary.mainThreadBlocked.headline).toContain('Runnable');
        expect(summary.mainThreadBlocked.headline).toContain('Sleeping');
        expect(summary.mainThreadBlocked.headline).toContain('IO');
      }
    },
  );
});

describe('network by library and third-party marking', () => {
  it('deduplicates api spans against HttpExchanges, groups by library, and marks third-party traffic', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [
        makeSpan(10, {
          visit: 1,
          kind: 'api',
          name: 'GET /v1/catalog',
          lib: 'com.example.shop',
          thread: 4100,
          startNs: (MONO_0 + 50n * MS).toString(),
          durNs: (140n * MS).toString(),
          ref: { http: 1 },
        }),
        makeSpan(11, {
          visit: 1,
          kind: 'api',
          name: 'POST /collect',
          lib: 'com.example.analytics:sdk',
          thread: 4101,
          startNs: (MONO_0 + 80n * MS).toString(),
          durNs: (90n * MS).toString(),
          ref: { http: 2 },
        }),
        makeSpan(12, {
          visit: 1,
          kind: 'api',
          name: 'GET /img.png',
          lib: 'com.bumptech.glide:glide',
          thread: 4102,
          startNs: (MONO_0 + 1950n * MS).toString(),
          durNs: (200n * MS).toString(), // carries over past 2000 ms exit
          ref: { http: 3 },
        }),
      ],
      http: [
        makeHttp(1, { lib: 'com.example.shop', durationMs: 140 }),
        makeHttp(2, {
          url: 'https://track.analytics.test/collect',
          method: 'POST',
          lib: 'com.example.analytics:sdk',
          status: 503,
          durationMs: 90,
          startup: true,
        }),
        makeHttp(3, {
          url: 'https://cdn.example.test/img.png',
          lib: 'com.bumptech.glide:glide',
          durationMs: 200,
          ts: T0 + 1950,
          endTs: T0 + 2150,
        }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.network.requestCount).toBe(3); // deduplicated (not 6)
    expect(summary.network.confidence).toBe('measured');
    expect(summary.network.sources).toEqual(['sdk_http', 'sdk_spans']);
    expect(summary.network.thirdPartyRequestCount).toBe(2);
    expect(summary.network.thirdPartyDurationMs).toBe(290);
    expect(summary.network.errorStatusCount).toBe(1);
    expect(summary.network.startupCount).toBe(1);
    expect(summary.network.carriedOverCount).toBe(1);

    const byLib = new Map(summary.network.byLibrary.map((entry) => [entry.lib, entry]));
    expect(byLib.get(APP_LIBRARY_LABEL)).toMatchObject({ thirdParty: false, requestCount: 1 });
    expect(byLib.get('com.example.analytics:sdk')).toMatchObject({
      thirdParty: true,
      requestCount: 1,
      errorStatusCount: 1,
      hosts: ['track.analytics.test'],
    });
    expect(byLib.get('com.bumptech.glide:glide')).toMatchObject({
      thirdParty: true,
      requestCount: 1,
      hosts: ['cdn.example.test'],
    });
  });

  it('marks unlinked background api spans as approximate during this visit', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [
        makeSpan(20, {
          kind: 'api',
          name: 'POST /ping',
          lib: 'com.example.ads:sdk',
          thread: 5100,
          startNs: (MONO_0 + 100n * MS).toString(),
          durNs: (60n * MS).toString(),
        }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.network.requestCount).toBe(1);
    expect(summary.network.thirdPartyRequestCount).toBe(1);
    expect(summary.network.confidence).toBe('approximate');
    expect(summary.network.sources).toEqual(['sdk_spans']);
  });
});

describe('database rule', () => {
  it.each([
    {
      name: 'main-thread DB query (< 500 ms) -> measured with warning severity',
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM products',
          lib: 'androidx.room:room-runtime',
          thread: 'main',
          durNs: (120n * MS).toString(),
        }),
      ],
      expectedCount: 1,
      expectedMainCount: 1,
      expectedDuringBg: 0,
      expectedConfidence: 'measured' as const,
      expectedSeverity: 'warning' as const,
    },
    {
      name: 'main-thread DB query (>= 500 ms) -> measured with critical severity',
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM products',
          lib: 'androidx.room:room-runtime',
          thread: 'main',
          durNs: (520n * MS).toString(),
        }),
      ],
      expectedCount: 1,
      expectedMainCount: 1,
      expectedDuringBg: 0,
      expectedConfidence: 'measured' as const,
      expectedSeverity: 'critical' as const,
    },
    {
      name: 'causally linked background DB query -> measured info',
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM cart',
          lib: 'androidx.room:room-runtime',
          thread: 4200,
          durNs: (14n * MS).toString(),
        }),
      ],
      expectedCount: 1,
      expectedMainCount: 0,
      expectedDuringBg: 0,
      expectedConfidence: 'measured' as const,
      expectedSeverity: 'info' as const,
    },
    {
      name: 'unlinked background DB query -> approximate during this visit',
      spans: [
        makeSpan(1, {
          kind: 'db',
          name: 'UPDATE WorkSpec SET state=1',
          lib: 'androidx.work:work-runtime',
          thread: 4300,
          startNs: (MONO_0 + 200n * MS).toString(),
          durNs: (18n * MS).toString(),
        }),
      ],
      expectedCount: 1,
      expectedMainCount: 0,
      expectedDuringBg: 1,
      expectedConfidence: 'approximate' as const,
      expectedSeverity: 'info' as const,
    },
  ])(
    '$name',
    ({ spans, expectedCount, expectedMainCount, expectedDuringBg, expectedConfidence, expectedSeverity }) => {
      const summary = summarizeScreenVisit({
        visit: makeVisit(),
        env: { packageName: 'com.example.shop', protocolVersion: 16 },
        spans,
      });
      assertSummaryInvariants(summary);
      expect(summary.db.available).toBe(true);
      expect(summary.db.queryCount).toBe(expectedCount);
      expect(summary.db.mainThreadCount).toBe(expectedMainCount);
      expect(summary.db.duringVisitBackgroundCount).toBe(expectedDuringBg);
      expect(summary.db.confidence).toBe(expectedConfidence);
      expect(summary.db.sources).toEqual(['sdk_spans']);
      const finding = summary.findings.find((f) => f.category === 'db');
      expect(finding?.severity).toBe(expectedSeverity);
    },
  );
});

describe('inflation rule', () => {
  it('prefers v16 inflate spans, avoids double-counting nested inflate spans, and keeps child method time', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'inflate',
          name: 'fragment_catalog',
          startNs: (MONO_0 + 10n * MS).toString(),
          durNs: (40n * MS).toString(),
        }),
        // Nested inflate span inside fragment_catalog must NOT be added again to totalMs
        makeSpan(2, {
          parent: 1,
          visit: 1,
          kind: 'inflate',
          name: 'include_header',
          startNs: (MONO_0 + 15n * MS).toString(),
          durNs: (12n * MS).toString(),
        }),
        // Child method span inside inflate stays part of fragment_catalog's 40 ms
        makeSpan(3, {
          parent: 1,
          visit: 1,
          kind: 'method',
          name: 'CustomBadge.<init>',
          startNs: (MONO_0 + 30n * MS).toString(),
          durNs: (8n * MS).toString(),
        }),
      ],
      // Legacy InflateSample present alongside v16 spans should not double-count
      inflates: [makeInflate({ totalMs: 40, maxMs: 40 })],
    });

    assertSummaryInvariants(summary);
    expect(summary.inflation.count).toBe(1);
    expect(summary.inflation.totalMs).toBe(40);
    expect(summary.inflation.maxMs).toBe(40);
    expect(summary.inflation.slowestLayout).toBe('fragment_catalog');
    expect(summary.inflation.confidence).toBe('measured');
    expect(summary.inflation.sources).toEqual(['sdk_spans']);
  });

  it('falls back to legacy non-nested InflateSamples with approximate confidence', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit({ id: null, enterMonoNs: null, exitMonoNs: null }),
      env: { protocolVersion: 14 },
      inflates: [
        makeInflate({ layout: 'fragment_catalog', count: 1, totalMs: 28, maxMs: 28, nested: false }),
        makeInflate({ layout: 'row_item', count: 6, totalMs: 18, maxMs: 5, nested: false }),
        makeInflate({ layout: 'include_badge', count: 6, totalMs: 9, maxMs: 2, nested: true }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.inflation.count).toBe(7);
    expect(summary.inflation.totalMs).toBe(46);
    expect(summary.inflation.maxMs).toBe(28);
    expect(summary.inflation.slowestLayout).toBe('fragment_catalog');
    expect(summary.inflation.confidence).toBe('approximate');
    expect(summary.inflation.sources).toEqual(['sdk_inflates']);
  });
});

describe('jank rules and emulator notes', () => {
  it.each<{
    name: string;
    env: ScreenSummaryInput['env'];
    breakdown?: FrameBreakdownSample[];
    frames?: FrameSample[];
    perfetto?: PerfettoVisitInput;
    expectedConfidence: ScreenSummary['jank']['confidence'];
    expectedSources: ScreenSummary['jank']['sources'];
    expectedJankFrames: number | null;
    expectedAppJank: number | null;
    expectedSfDominates: boolean;
    expectedNoteCodes: string[];
    expectedHeadlineContains: string;
  }>([
    {
      name: 'API 31+ FrameTimeline on emulator where SurfaceFlinger jank dominates',
      env: { apiLevel: 36, isEmulator: true, emulatorRenderer: 'host', protocolVersion: 16 },
      perfetto: {
        frameTimeline: {
          totalFrames: 100,
          appJankFrames: 2,
          surfaceFlingerJankFrames: 18,
          vsyncPeriodMs: 16.67,
        },
      },
      expectedConfidence: 'measured',
      expectedSources: ['perfetto_frame_timeline'],
      expectedJankFrames: 20,
      expectedAppJank: 2,
      expectedSfDominates: true,
      expectedNoteCodes: ['emulator_surfaceflinger_jank'],
      expectedHeadlineContains: '2 app-attributed, 18 SurfaceFlinger',
    },
    {
      name: 'API 31+ FrameTimeline on physical device reports app-attributed jank without emulator notes',
      env: { apiLevel: 34, isEmulator: false, protocolVersion: 16 },
      perfetto: {
        frameTimeline: {
          totalFrames: 100,
          appJankFrames: 12,
          surfaceFlingerJankFrames: 1,
          vsyncPeriodMs: 8.33,
        },
      },
      expectedConfidence: 'measured',
      expectedSources: ['perfetto_frame_timeline'],
      expectedJankFrames: 13,
      expectedAppJank: 12,
      expectedSfDominates: false,
      expectedNoteCodes: [],
      expectedHeadlineContains: '12 app-attributed, 1 SurfaceFlinger',
    },
    {
      name: 'API 29-30 uses SDK FrameMetrics for jank and Perfetto only for slow-frame explanations (ignores FrameTimeline)',
      env: { apiLevel: 29, isEmulator: false, protocolVersion: 16 },
      breakdown: [makeBreakdown({ frameCount: 50, jankCount: 7, slowCount: 9 })],
      perfetto: {
        // Even if passed by mistake on API 29, FrameTimeline does not exist before Android 12
        frameTimeline: { totalFrames: 50, appJankFrames: 1, surfaceFlingerJankFrames: 1 },
        cpuFrames: {
          totalFrames: 49,
          slowCpuFrames: 5,
          vsyncPeriodMs: 16.67,
          phases: [{ phase: 'RV OnBindView', count: 5, totalMs: 62, maxMs: 19 }],
        },
      },
      expectedConfidence: 'measured',
      expectedSources: ['sdk_breakdown', 'perfetto_cpu_frames'],
      expectedJankFrames: 7,
      expectedAppJank: null,
      expectedSfDominates: false,
      expectedNoteCodes: ['api_29_30_perfetto_jank'],
      expectedHeadlineContains: '7 of 50 frames',
    },
    {
      name: 'API 29-30 without SDK labels Perfetto CPU frame times with measured vsync period',
      env: { apiLevel: 30, isEmulator: false, protocolVersion: null },
      perfetto: {
        cpuFrames: {
          totalFrames: 80,
          slowCpuFrames: 9,
          vsyncPeriodMs: 11.11,
          phases: [{ phase: 'Choreographer#doFrame', count: 9, totalMs: 130, maxMs: 22 }],
        },
      },
      expectedConfidence: 'approximate',
      expectedSources: ['perfetto_cpu_frames'],
      expectedJankFrames: null,
      expectedAppJank: null,
      expectedSfDominates: false,
      expectedNoteCodes: ['no_sdk_cpu_frames'],
      expectedHeadlineContains: 'CPU frame time over 11.11 ms (presentation unknown before Android 12)',
    },
    {
      name: 'emulator with software renderer emits software renderer and emulator jank notes',
      env: { apiLevel: 36, isEmulator: true, emulatorRenderer: 'software', protocolVersion: 16 },
      breakdown: [makeBreakdown({ frameCount: 40, jankCount: 15, slowCount: 20 })],
      expectedConfidence: 'measured',
      expectedSources: ['sdk_breakdown'],
      expectedJankFrames: 15,
      expectedAppJank: null,
      expectedSfDominates: false,
      expectedNoteCodes: ['emulator_software_renderer', 'emulator_jank_caveat'],
      expectedHeadlineContains: '15 of 40 frames',
    },
    {
      name: 'gfxinfo FrameSample fallback without breakdown has approximate confidence',
      env: { apiLevel: 33, isEmulator: false, protocolVersion: 14 },
      frames: [makeFrameSample({ source: 'gfxinfo', frameCount: 60, jankCount: 3 })],
      expectedConfidence: 'approximate',
      expectedSources: ['gfxinfo'],
      expectedJankFrames: 3,
      expectedAppJank: null,
      expectedSfDominates: false,
      expectedNoteCodes: ['legacy_sdk'],
      expectedHeadlineContains: '3 of 60 frames',
    },
  ])(
    '$name',
    ({
      env,
      breakdown,
      frames,
      perfetto,
      expectedConfidence,
      expectedSources,
      expectedJankFrames,
      expectedAppJank,
      expectedSfDominates,
      expectedNoteCodes,
      expectedHeadlineContains,
    }) => {
      const summary = summarizeScreenVisit({
        visit: makeVisit(),
        env,
        breakdown,
        frames,
        perfetto,
      });
      assertSummaryInvariants(summary);
      expect(summary.jank.confidence).toBe(expectedConfidence);
      expect(summary.jank.sources).toEqual(expectedSources);
      expect(summary.jank.jankFrames).toBe(expectedJankFrames);
      expect(summary.jank.appJankFrames).toBe(expectedAppJank);
      expect(summary.jank.surfaceFlingerDominates).toBe(expectedSfDominates);
      expect(summary.jank.headline).toContain(expectedHeadlineContains);
      for (const code of expectedNoteCodes) {
        expect(summary.notes.map((n) => n.code)).toContain(code);
      }
      if (expectedSfDominates && env?.isEmulator) {
        expect(summary.notes.find((n) => n.code === 'emulator_surfaceflinger_jank')?.message).toBe(
          'emulator: SurfaceFlinger jank dominates',
        );
      }
    },
  );
});

describe('GC rule (optional Perfetto input)', () => {
  it.each([
    {
      name: 'without Perfetto, GC is unavailable and summary succeeds cleanly',
      perfetto: undefined,
      expectedAvailable: false,
      expectedCount: 0,
      expectedTotalMs: 0,
      expectedConfidence: 'approximate' as const,
      expectedSources: [] as string[],
    },
    {
      name: 'Perfetto present with zero GC events -> available and measured',
      perfetto: { gcEvents: [] },
      expectedAvailable: true,
      expectedCount: 0,
      expectedTotalMs: 0,
      expectedConfidence: 'measured' as const,
      expectedSources: ['perfetto_gc'],
    },
    {
      name: 'Perfetto monotonic GC events scoped to [enterMonoNs, exitMonoNs)',
      perfetto: {
        gcEvents: [
          { startNs: (MONO_0 - 10n * MS).toString(), durationMs: 50, pauseMs: 10 }, // before visit
          {
            startNs: (MONO_0 + 200n * MS).toString(),
            durationMs: 32,
            pauseMs: 4.5,
            freedBytes: 2_000_000,
          },
          {
            startNs: (MONO_0 + 900n * MS).toString(),
            durationMs: 45,
            pauseMs: 6.5,
            freedBytes: 3_500_000,
          },
          { startNs: (MONO_0 + 2000n * MS).toString(), durationMs: 80, pauseMs: 12 }, // at exit (excluded)
        ],
      },
      expectedAvailable: true,
      expectedCount: 2,
      expectedTotalMs: 77,
      expectedConfidence: 'measured' as const,
      expectedSources: ['perfetto_gc'],
    },
    {
      name: 'Perfetto wall-clock GC events -> approximate confidence',
      perfetto: {
        gcEvents: [{ ts: T0 + 300, durationMs: 25 }],
      },
      expectedAvailable: true,
      expectedCount: 1,
      expectedTotalMs: 25,
      expectedConfidence: 'approximate' as const,
      expectedSources: ['perfetto_gc'],
    },
  ])(
    '$name',
    ({
      perfetto,
      expectedAvailable,
      expectedCount,
      expectedTotalMs,
      expectedConfidence,
      expectedSources,
    }) => {
      const summary = summarizeScreenVisit({
        visit: makeVisit(),
        perfetto,
      });
      assertSummaryInvariants(summary);
      expect(summary.gc.available).toBe(expectedAvailable);
      expect(summary.gc.count).toBe(expectedCount);
      expect(summary.gc.totalMs).toBe(expectedTotalMs);
      expect(summary.gc.confidence).toBe(expectedConfidence);
      expect(summary.gc.sources).toEqual(expectedSources);
    },
  );
});

describe('overhead lower-bound note, truncation, dropped spans, carried-over spans, and background work', () => {
  it('words instrumentation overhead as "at least" and records truncation, dropped, carried-over, and background work', () => {
    const methodStats: MethodStatsInput = {
      visit: 1,
      truncated: true,
      calls: 27_254,
      probeNsPerCall: 4.6,
      untracked: 18,
      rows: [
        {
          lib: 'com.example.shop',
          method: 'CatalogVm.load',
          count: 4,
          totalNs: '18400000',
          maxNs: '7200000',
        },
      ],
    };

    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      methodStats,
      droppedSpans: 5,
      spans: [
        // Carried-over main-thread span
        makeSpan(1, {
          visit: 1,
          name: 'CatalogFragment.save',
          startNs: (MONO_0 + 1980n * MS).toString(),
          durNs: (50n * MS).toString(),
        }),
        // Unlinked background span -> "during this visit", approximate
        makeSpan(2, {
          thread: 7001,
          name: 'SyncWorker.flush',
          lib: 'com.example.analytics:sdk',
          startNs: (MONO_0 + 300n * MS).toString(),
          durNs: (42n * MS).toString(),
        }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.overhead).not.toBeNull();
    expect(summary.overhead!.lowerBoundMs).toBeCloseTo((27_254 * 4.6) / 1_000_000, 6);

    const overheadNote = summary.notes.find((n) => n.code === 'instrumentation_overhead');
    expect(overheadNote?.message).toContain('at least');
    expect(summary.notes.map((n) => n.code)).toEqual(
      expect.arrayContaining([
        'instrumentation_overhead',
        'method_stats_truncated',
        'spans_dropped',
        'spans_carried_over',
      ]),
    );

    expect(summary.carriedOverSpans.count).toBe(1);
    expect(summary.carriedOverSpans.spans[0]?.name).toBe('CatalogFragment.save');

    expect(summary.backgroundWork.spanCount).toBe(1);
    expect(summary.backgroundWork.confidence).toBe('approximate');
    expect(summary.backgroundWork.headline).toContain('during this visit');
    expect(
      summary.findings.some((f) => f.category === 'background_work' && f.confidence === 'approximate'),
    ).toBe(true);
  });
});

describe('old-SDK input (protocol < 16) without spans, methodStats, or Perfetto', () => {
  it('builds a full summary from screens, stalls, inflation, HTTP, and frames alone', () => {
    const legacyScreenSpan: ScreenSpan = {
      start: T0,
      end: T0 + 3000,
      screen: CATALOG_SCREEN,
    };

    const summary = summarizeScreenVisit({
      visit: screenVisitFromSpan(legacyScreenSpan),
      env: { apiLevel: 28, isEmulator: false, packageName: 'com.example.shop', protocolVersion: 14 },
      stalls: [makeStall({ ts: T0 + 150, durationMs: 260 })],
      inflates: [makeInflate({ ts: T0 + 15, layout: 'fragment_catalog', totalMs: 36, maxMs: 36 })],
      http: [
        makeHttp(1, { ts: T0 + 40, endTs: T0 + 220, durationMs: 180 }),
        makeHttp(2, {
          ts: T0 + 60,
          endTs: T0 + 310,
          durationMs: 250,
          status: 500,
          url: 'https://api.example.test/v1/recs',
        }),
      ],
      breakdown: [makeBreakdown({ ts: T0 + 500, frameCount: 60, jankCount: 4, slowCount: 7 })],
      frames: [makeFrameSample({ ts: T0 + 1000, frameCount: 60, jankCount: 4 })],
    });

    assertSummaryInvariants(summary);
    expect(summary.visit.legacySdk).toBe(true);
    expect(summary.visit.id).toBeNull();
    expect(summary.visit.durationMs).toBe(3000);

    // Ready heuristic flagged approximate
    expect(summary.timeToReady.method).toBe('heuristic');
    expect(summary.timeToReady.confidence).toBe('approximate');
    expect(summary.timeToReady.ms).toBeCloseTo(410, 3); // stall ends at 150+260 = 410 ms

    // Main thread blocked from watchdog stalls
    expect(summary.mainThreadBlocked.stallCount).toBe(1);
    expect(summary.mainThreadBlocked.blockedMs).toBe(260);
    expect(summary.mainThreadBlocked.confidence).toBe('sampled');
    expect(summary.mainThreadBlocked.sources).toEqual(['sdk_stalls']);
    expect(summary.mainThreadBlocked.threadState).toBeNull();

    // Top libraries & DB cleanly unavailable without v16 spans
    expect(summary.topLibraries.available).toBe(false);
    expect(summary.db.available).toBe(false);
    expect(summary.gc.available).toBe(false);

    // Network from old-SDK HttpExchanges (wall-clock, unknown lib)
    expect(summary.network.requestCount).toBe(2);
    expect(summary.network.errorStatusCount).toBe(1);
    expect(summary.network.confidence).toBe('approximate');
    expect(summary.network.sources).toEqual(['sdk_http']);
    expect(summary.network.byLibrary).toEqual([
      expect.objectContaining({
        lib: UNKNOWN_LIBRARY_LABEL,
        thirdParty: false,
        requestCount: 2,
      }),
    ]);

    // Inflation from legacy InflateSample
    expect(summary.inflation.count).toBe(1);
    expect(summary.inflation.totalMs).toBe(36);
    expect(summary.inflation.confidence).toBe('approximate');
    expect(summary.inflation.sources).toEqual(['sdk_inflates']);

    // Jank from SDK FrameMetrics breakdown
    expect(summary.jank.totalFrames).toBe(60);
    expect(summary.jank.jankFrames).toBe(4);
    expect(summary.jank.dominantStage?.stage).toBe('layout');
    expect(summary.jank.confidence).toBe('measured');
    expect(summary.jank.sources).toEqual(['sdk_breakdown']);

    expect(summary.notes.some((n) => n.code === 'legacy_sdk')).toBe(true);
    expect(summary.headline).toContain('Catalog:');
    expect(summary.findings.map((f) => f.category)).toEqual(
      expect.arrayContaining(['time_to_ready', 'main_thread_blocked', 'network', 'inflation', 'jank']),
    );
  });
});

describe('review regression tests (bugs 1-6 and nits 7-10)', () => {
  it('bug 1: does not count an HTTP exchange on a second visit when an api span references it on visit 1', () => {
    const visit1 = makeVisit({
      id: 1,
      enterTs: T0,
      exitTs: T0 + 1000,
      enterMonoNs: MONO_0.toString(),
      exitMonoNs: (MONO_0 + 1000n * MS).toString(),
    });
    const visit2 = makeVisit({
      id: 2,
      enterTs: T0 + 1000,
      exitTs: T0 + 2000,
      enterMonoNs: (MONO_0 + 1000n * MS).toString(),
      exitMonoNs: (MONO_0 + 2000n * MS).toString(),
    });
    const spans = [
      makeSpan(101, {
        visit: 1,
        kind: 'api',
        name: 'GET /items',
        lib: 'com.squareup.okhttp3:okhttp',
        thread: 4100,
        startNs: (MONO_0 + 995n * MS).toString(),
        durNs: (120n * MS).toString(),
        ref: { http: 7 },
      }),
    ];
    // Exchange 7 has wall-clock `ts` slightly after visit 2 enter (clock skew)
    const http = [makeHttp(7, { ts: T0 + 1005, endTs: T0 + 1125, durationMs: 120 })];

    const summary1 = summarizeScreenVisit({ visit: visit1, spans, http });
    const summary2 = summarizeScreenVisit({ visit: visit2, spans, http });

    expect(summary1.network.requestCount).toBe(1);
    expect(summary2.network.requestCount).toBe(0);
  });

  it('bug 2: rejects a ready mark that carries only durationMs without visit, ts, or monoNs', () => {
    const mark: ScreenReadyMark = {
      source: 'lionscope_report_fully_drawn',
      screen: 'Catalog',
      durationMs: 300,
    };
    const visit1 = makeVisit({
      id: 1,
      enterTs: T0,
      exitTs: T0 + 1000,
      enterMonoNs: MONO_0.toString(),
      exitMonoNs: (MONO_0 + 1000n * MS).toString(),
    });
    const visit2 = makeVisit({
      id: 2,
      enterTs: T0 + 1000,
      exitTs: T0 + 2000,
      enterMonoNs: (MONO_0 + 1000n * MS).toString(),
      exitMonoNs: (MONO_0 + 2000n * MS).toString(),
    });

    const summary1 = summarizeScreenVisit({ visit: visit1, readyMarks: [mark] });
    const summary2 = summarizeScreenVisit({ visit: visit2, readyMarks: [mark] });

    expect(summary1.timeToReady.method).toBe('unavailable');
    expect(summary1.timeToReady.ms).toBeNull();
    expect(summary2.timeToReady.method).toBe('unavailable');
    expect(summary2.timeToReady.ms).toBeNull();

    // A screenless durationMs-only mark is rejected too.
    const screenlessMark: ScreenReadyMark = {
      source: 'lionscope_report_fully_drawn',
      durationMs: 300,
    };
    expect(summarizeScreenVisit({ visit: visit1, readyMarks: [screenlessMark] }).timeToReady.method).toBe(
      'unavailable',
    );

    // A mark with `durationMs` bound to a specific visit id applies ONLY to that visit.
    const boundMark: ScreenReadyMark = {
      source: 'lionscope_report_fully_drawn',
      visit: 1,
      durationMs: 300,
    };
    expect(summarizeScreenVisit({ visit: visit1, readyMarks: [boundMark] }).timeToReady).toMatchObject({
      method: 'lionscope_report_fully_drawn',
      ms: 300,
      confidence: 'measured',
    });
    expect(summarizeScreenVisit({ visit: visit2, readyMarks: [boundMark] }).timeToReady.method).toBe(
      'unavailable',
    );
  });

  it('bug 3: does not attribute monotonic-only Perfetto GC events to a legacy visit without enterMonoNs', () => {
    const legacyVisit = makeVisit({
      id: null,
      enterMonoNs: null,
      exitMonoNs: null,
    });
    const summary = summarizeScreenVisit({
      visit: legacyVisit,
      env: { protocolVersion: 14 },
      perfetto: {
        gcEvents: [
          { startNs: (MONO_0 + 50_000n * MS).toString(), durationMs: 120 },
          { startNs: (MONO_0 + 90_000n * MS).toString(), durationMs: 180 },
        ],
      },
    });

    assertSummaryInvariants(summary);
    expect(summary.gc.available).toBe(false);
    expect(summary.gc.count).toBe(0);
    expect(summary.gc.totalMs).toBe(0);
    expect(summary.gc.confidence).toBe('approximate');
  });

  it('bug 4: does not let a pending HTTP request stretch heuristic time to ready to the whole visit', () => {
    const visit = makeVisit({
      id: null,
      enterTs: T0,
      exitTs: T0 + 8000,
      enterMonoNs: null,
      exitMonoNs: null,
    });
    const pendingLongPoll = makeHttp(1, {
      ts: T0 + 10,
      endTs: null,
      state: 'pending',
      status: null,
      headersMs: null,
      durationMs: null,
      url: 'https://stream.example.test/events',
    });

    // Visit with only a pending request must not report 8000 ms ready time.
    const onlyPending = summarizeScreenVisit({
      visit,
      env: { protocolVersion: 14 },
      http: [pendingLongPoll],
    });
    expect(onlyPending.timeToReady.ms).toBeNull();
    expect(onlyPending.timeToReady.method).toBe('unavailable');
    expect(onlyPending.network.pendingCount).toBe(1);

    // Visit with an initial 40 ms inflate plus a pending request reports ~50 ms, not 8000 ms.
    const withInflate = summarizeScreenVisit({
      visit,
      env: { protocolVersion: 14 },
      inflates: [makeInflate({ ts: T0 + 10, maxMs: 40, totalMs: 40 })],
      http: [pendingLongPoll],
    });
    expect(withInflate.timeToReady.method).toBe('heuristic');
    expect(withInflate.timeToReady.ms).toBeCloseTo(50, 3);
  });

  it('bug 5: avoids double-counting nested spans in background work, carried-over totals, and library inclusiveMs', () => {
    const visit = makeVisit({
      id: 1,
      enterTs: T0,
      exitTs: T0 + 1000,
      enterMonoNs: MONO_0.toString(),
      exitMonoNs: (MONO_0 + 1000n * MS).toString(),
    });
    const summary = summarizeScreenVisit({
      visit,
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [
        // Nested unlinked background spans: 100 ms parent containing 60 ms + 20 ms children -> 100 ms total
        makeSpan(1, {
          thread: 7001,
          lib: 'com.example.analytics:sdk',
          startNs: (MONO_0 + 100n * MS).toString(),
          durNs: (100n * MS).toString(),
        }),
        makeSpan(2, {
          parent: 1,
          thread: 7001,
          lib: 'com.example.analytics:sdk',
          startNs: (MONO_0 + 110n * MS).toString(),
          durNs: (60n * MS).toString(),
        }),
        makeSpan(3, {
          parent: 1,
          thread: 7001,
          lib: 'com.example.analytics:sdk',
          startNs: (MONO_0 + 175n * MS).toString(),
          durNs: (20n * MS).toString(),
        }),
        // Nested main-thread spans in the same library -> inclusiveMs must be 100 ms, not 160 ms
        makeSpan(10, {
          visit: 1,
          thread: 'main',
          lib: 'com.example.ui:lib',
          startNs: (MONO_0 + 50n * MS).toString(),
          durNs: (100n * MS).toString(),
        }),
        makeSpan(11, {
          parent: 10,
          visit: 1,
          thread: 'main',
          lib: 'com.example.ui:lib',
          startNs: (MONO_0 + 60n * MS).toString(),
          durNs: (60n * MS).toString(),
        }),
        // Nested carried-over spans -> carriedOverSpans.totalMs must be 100 ms, not 160 ms
        makeSpan(20, {
          visit: 1,
          thread: 'main',
          lib: 'com.example.shop',
          startNs: (MONO_0 + 950n * MS).toString(),
          durNs: (100n * MS).toString(),
        }),
        makeSpan(21, {
          parent: 20,
          visit: 1,
          thread: 'main',
          lib: 'com.example.shop',
          startNs: (MONO_0 + 960n * MS).toString(),
          durNs: (60n * MS).toString(),
        }),
      ],
    });

    assertSummaryInvariants(summary);
    expect(summary.backgroundWork.spanCount).toBe(3);
    expect(summary.backgroundWork.totalSpanMs).toBeCloseTo(100, 3);
    expect(summary.backgroundWork.byLibrary[0]?.totalSpanMs).toBeCloseTo(100, 3);

    const uiLib = summary.topLibraries.libraries.find((l) => l.lib === 'com.example.ui:lib');
    expect(uiLib?.selfMs).toBeCloseTo(100, 3);
    expect(uiLib?.inclusiveMs).toBeCloseTo(100, 3);

    expect(summary.carriedOverSpans.count).toBe(2);
    expect(summary.carriedOverSpans.totalMs).toBeCloseTo(100, 3);
  });

  it('bug 6: does not count a nested inflate span as top-level when its parent inflate started in the previous visit', () => {
    const visit1 = makeVisit({
      id: 1,
      enterTs: T0,
      exitTs: T0 + 1000,
      enterMonoNs: MONO_0.toString(),
      exitMonoNs: (MONO_0 + 1000n * MS).toString(),
    });
    const visit2 = makeVisit({
      id: 2,
      enterTs: T0 + 1000,
      exitTs: T0 + 2000,
      enterMonoNs: (MONO_0 + 1000n * MS).toString(),
      exitMonoNs: (MONO_0 + 2000n * MS).toString(),
    });
    const spans = [
      // Outer inflate starts 1 ms before visit 2 enter (80 ms, carried over on visit 1)
      makeSpan(1, {
        kind: 'inflate',
        name: 'fragment_outer',
        startNs: (MONO_0 + 999n * MS).toString(),
        durNs: (80n * MS).toString(),
      }),
      // Nested inflate starts after visit 2 enter (50 ms)
      makeSpan(2, {
        parent: 1,
        kind: 'inflate',
        name: 'include_inner',
        startNs: (MONO_0 + 1005n * MS).toString(),
        durNs: (50n * MS).toString(),
      }),
    ];

    const summary1 = summarizeScreenVisit({ visit: visit1, spans });
    const summary2 = summarizeScreenVisit({ visit: visit2, spans });

    expect(summary1.inflation.count).toBe(1);
    expect(summary1.inflation.totalMs).toBeCloseTo(80, 3);
    expect(summary2.inflation.count).toBe(0);
    expect(summary2.inflation.totalMs).toBe(0);
  });

  it('nit 7: uses half-open [enterTs, exitTs) for breakdown and frame samples at exact visit boundary', () => {
    const visit1 = makeVisit({ id: 1, enterTs: T0, exitTs: T0 + 1000 });
    const visit2 = makeVisit({ id: 2, enterTs: T0 + 1000, exitTs: T0 + 2000 });
    const boundaryBreakdown = makeBreakdown({ ts: T0 + 1000, frameCount: 30, jankCount: 2 });
    const boundaryFrame = makeFrameSample({ ts: T0 + 1000, frameCount: 60, jankCount: 3 });

    expect(summarizeScreenVisit({ visit: visit1, breakdown: [boundaryBreakdown] }).jank.totalFrames).toBe(0);
    expect(summarizeScreenVisit({ visit: visit2, breakdown: [boundaryBreakdown] }).jank.totalFrames).toBe(30);
    expect(summarizeScreenVisit({ visit: visit1, frames: [boundaryFrame] }).jank.totalFrames).toBe(0);
    expect(summarizeScreenVisit({ visit: visit2, frames: [boundaryFrame] }).jank.totalFrames).toBe(60);
  });

  it('nit 8: classifies main-thread DB queries consistently with main-thread blocked thresholds', () => {
    const warnSummary = summarizeScreenVisit({
      visit: makeVisit(),
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM items',
          thread: 'main',
          durNs: (120n * MS).toString(),
        }),
      ],
    });
    const critSummary = summarizeScreenVisit({
      visit: makeVisit(),
      spans: [
        makeSpan(1, {
          visit: 1,
          kind: 'db',
          name: 'SELECT * FROM items',
          thread: 'main',
          durNs: (520n * MS).toString(),
        }),
      ],
    });

    expect(warnSummary.findings.find((f) => f.category === 'db')?.severity).toBe('warning');
    expect(critSummary.findings.find((f) => f.category === 'db')?.severity).toBe('critical');
  });

  it('nit 9: ignores methodStats when visit.id is null', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit({ id: null, enterMonoNs: null, exitMonoNs: null }),
      methodStats: {
        visit: 7,
        truncated: true,
        calls: 10_000,
        probeNsPerCall: 5,
        rows: [],
      },
    });
    expect(summary.overhead).toBeNull();
    expect(summary.notes.some((n) => n.code === 'instrumentation_overhead')).toBe(false);
    expect(summary.notes.some((n) => n.code === 'method_stats_truncated')).toBe(false);
  });

  it('nit 10: omits app jank from the visit headline when FrameTimeline reports 0 app jank frames', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 35, isEmulator: false, protocolVersion: 16 },
      perfetto: {
        frameTimeline: {
          totalFrames: 120,
          appJankFrames: 0,
          surfaceFlingerJankFrames: 0,
        },
      },
    });
    expect(summary.headline).not.toContain('app jank');
    expect(summary.headline).not.toContain('jank');

    // SurfaceFlinger-only jank with 0 app jank also stays out of the app-jank headline.
    const sfOnly = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 35, isEmulator: true, protocolVersion: 16 },
      perfetto: {
        frameTimeline: {
          totalFrames: 120,
          appJankFrames: 0,
          surfaceFlingerJankFrames: 15,
        },
      },
    });
    expect(sfOnly.headline).not.toContain('jank');
  });

  it('re-review nit 2: falls back to wall-clock ts when a GC event has a malformed startNs', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      perfetto: {
        gcEvents: [
          { startNs: 'not-a-ns', ts: T0 + 250, durationMs: 35, pauseMs: 4 },
          { startNs: '-5', ts: T0 + 5000, durationMs: 90 }, // outside visit window
        ],
      },
    });
    assertSummaryInvariants(summary);
    expect(summary.gc.available).toBe(true);
    expect(summary.gc.count).toBe(1);
    expect(summary.gc.totalMs).toBe(35);
    expect(summary.gc.pauseMs).toBe(4);
    expect(summary.gc.confidence).toBe('approximate');
    expect(summary.gc.sources).toEqual(['perfetto_gc']);
  });

  it('downgrades Perfetto-derived findings to approximate when perfetto.approximate or perfetto.truncated is set', () => {
    const basePerfetto = {
      threadState: { runningMs: 40, runnableMs: 10, sleepingMs: 120, ioWaitMs: 5 },
      frameTimeline: { totalFrames: 60, appJankFrames: 3, surfaceFlingerJankFrames: 1 },
      gcEvents: [{ startNs: (MONO_0 + 200n * MS).toString(), durationMs: 18, pauseMs: 2 }],
    };

    const exact = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 34, protocolVersion: 16 },
      perfetto: basePerfetto,
    });
    assertSummaryInvariants(exact);
    expect(exact.mainThreadBlocked.confidence).toBe('measured');
    expect(exact.jank.confidence).toBe('measured');
    expect(exact.gc.confidence).toBe('measured');
    expect(exact.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(false);

    // Wall-clock fallback mapping (`approximate: true`) downgrades every Perfetto finding, including 0-GC.
    const approx = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 34, protocolVersion: 16 },
      perfetto: { ...basePerfetto, approximate: true },
    });
    assertSummaryInvariants(approx);
    expect(approx.mainThreadBlocked.confidence).toBe('approximate');
    expect(approx.jank.confidence).toBe('approximate');
    expect(approx.gc.confidence).toBe('approximate');

    const approxZeroGc = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 34, protocolVersion: 16 },
      perfetto: { gcEvents: [], approximate: true },
    });
    expect(approxZeroGc.gc.available).toBe(true);
    expect(approxZeroGc.gc.count).toBe(0);
    expect(approxZeroGc.gc.confidence).toBe('approximate');

    // Truncated Perfetto capture (`truncated: true`) downgrades Perfetto findings and adds summary note.
    const truncated = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 34, protocolVersion: 16 },
      perfetto: { ...basePerfetto, truncated: true },
    });
    assertSummaryInvariants(truncated);
    expect(truncated.mainThreadBlocked.confidence).toBe('approximate');
    expect(truncated.jank.confidence).toBe('approximate');
    expect(truncated.gc.confidence).toBe('approximate');
    expect(truncated.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);

    // Scoped per-section truncation only downgrades the affected section; unrelated findings stay measured.
    const threadOnlyTrunc = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 34, protocolVersion: 16 },
      perfetto: { ...basePerfetto, truncated: true, truncatedSections: { threadState: true } },
    });
    assertSummaryInvariants(threadOnlyTrunc);
    expect(threadOnlyTrunc.mainThreadBlocked.confidence).toBe('approximate');
    expect(threadOnlyTrunc.jank.confidence).toBe('measured');
    expect(threadOnlyTrunc.gc.confidence).toBe('measured');
    expect(threadOnlyTrunc.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);

    // SDK FrameMetrics jank counts (Case 3) stay `measured` even when Perfetto is approximate or truncated (R1b).
    const sdkBreakdownCase3 = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 29, protocolVersion: 16 },
      breakdown: [
        makeBreakdown({
          ts: T0 + 200,
          screen: 'Catalog',
          frameCount: 40,
          jankCount: 4,
        }),
      ],
      perfetto: {
        approximate: true,
        truncated: true,
        truncatedSections: { memoryCap: true, slices: true, threadState: true },
        cpuFrames: { totalFrames: 20, slowCpuFrames: 3, vsyncPeriodMs: 16.67, vsyncPeriodEstimated: true },
        threadState: { runningMs: 40, runnableMs: 10, sleepingMs: 120, ioWaitMs: 5 },
      },
    });
    assertSummaryInvariants(sdkBreakdownCase3);
    expect(sdkBreakdownCase3.jank.jankFrames).toBe(4);
    expect(sdkBreakdownCase3.jank.totalFrames).toBe(40);
    expect(sdkBreakdownCase3.jank.confidence).toBe('measured');
    expect(sdkBreakdownCase3.jank.notes.some((n) => n.includes('wall-clock'))).toBe(true);
    expect(sdkBreakdownCase3.jank.notes.some((n) => n.includes('slow-frame phase explanations'))).toBe(true);
    expect(sdkBreakdownCase3.jank.notes.some((n) => n.includes('HW_VSYNC') && n.includes('16.67 ms'))).toBe(
      true,
    );
    expect(sdkBreakdownCase3.mainThreadBlocked.confidence).toBe('approximate');

    // Estimated vsync period surfaces a note on CPU frame findings.
    const estVsync = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 29, protocolVersion: 16 },
      perfetto: {
        cpuFrames: { totalFrames: 20, slowCpuFrames: 2, vsyncPeriodMs: 16.67, vsyncPeriodEstimated: true },
      },
    });
    expect(estVsync.jank.notes.some((n) => n.includes('HW_VSYNC') && n.includes('16.67 ms'))).toBe(true);
  });

  it('flags unresolved #<id> method spans and methodStats rows in summary notes', () => {
    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 36, protocolVersion: 16, packageName: 'com.example.shop' },
      spans: [
        makeSpan(1, { kind: 'method', name: '#-12345', durNs: (12n * MS).toString() }),
        makeSpan(2, {
          kind: 'method',
          name: 'com.example.shop.HomeVm.load',
          lib: 'com.example.shop',
          durNs: (8n * MS).toString(),
        }),
      ],
      methodStats: {
        visit: 1,
        truncated: false,
        rows: [
          {
            lib: UNKNOWN_LIBRARY_LABEL,
            method: '#-12345',
            count: 4,
            totalNs: (15n * MS).toString(),
            maxNs: (12n * MS).toString(),
          },
          {
            lib: UNKNOWN_LIBRARY_LABEL,
            method: '#999',
            count: 2,
            totalNs: (5n * MS).toString(),
            maxNs: (3n * MS).toString(),
          },
        ],
      },
    });
    assertSummaryInvariants(summary);
    const note = summary.notes.find((n) => n.code === 'method_labels_unresolved');
    expect(note).toBeDefined();
    expect(note!.message).toContain('1 method span');
    expect(note!.message).toContain('2 methodStats rows');
    expect(note!.message).toContain('truncated');

    const resolvedOnly = summarizeScreenVisit({
      visit: makeVisit(),
      env: { apiLevel: 36, protocolVersion: 16, packageName: 'com.example.shop' },
      spans: [
        makeSpan(1, {
          kind: 'method',
          name: 'com.example.shop.HomeVm.load',
          lib: 'com.example.shop',
          durNs: (8n * MS).toString(),
        }),
      ],
      methodStats: {
        visit: 1,
        truncated: false,
        rows: [
          {
            lib: 'com.example.shop',
            method: 'com.example.shop.HomeVm.load',
            count: 1,
            totalNs: (8n * MS).toString(),
            maxNs: (8n * MS).toString(),
          },
        ],
      },
    });
    expect(resolvedOnly.notes.some((n) => n.code === 'method_labels_unresolved')).toBe(false);
  });
});

describe('async spans excluded from main-thread self time (#127)', () => {
  it('classifies async spans via explicit async: true flag and falls back to kind === image for old SDKs', () => {
    expect(isAsyncSpan({ kind: 'image', async: true })).toBe(true);
    expect(isAsyncSpan({ kind: 'image' })).toBe(true); // old v16 SDK without async flag
    expect(isAsyncSpan({ kind: 'api', async: true })).toBe(true);
    expect(isAsyncSpan({ kind: 'task', async: true })).toBe(true);
    expect(isAsyncSpan({ kind: 'method' })).toBe(false);
    expect(isAsyncSpan({ kind: 'db' })).toBe(false);
  });

  it('excludes concurrent Glide and Coil image spans started on main from topLibraries and mainThreadBlocked', () => {
    const glideLib = 'com.github.bumptech.glide:glide';
    const coilLib = 'io.coil-kt:coil';
    const glideSpans = Array.from({ length: 8 }, (_, idx) =>
      makeSpan(idx + 1, {
        visit: 1,
        kind: 'image',
        async: true,
        name: `glide:tile_${idx}.webp (300x300, REMOTE)`,
        lib: glideLib,
        thread: 'main',
        startNs: (MONO_0 + BigInt(100 + idx * 25) * MS).toString(),
        durNs: (1000n * MS).toString(),
      }),
    );
    // Legacy old-SDK Coil image span (no `async` field on wire)
    const legacyCoilSpan = makeSpan(20, {
      visit: 1,
      kind: 'image',
      name: 'coil:banner.webp (1080x400, NETWORK)',
      lib: coilLib,
      thread: 'main',
      startNs: (MONO_0 + 150n * MS).toString(),
      durNs: (600n * MS).toString(),
    });
    // Synchronous app span on main thread
    const appSpan = makeSpan(30, {
      visit: 1,
      kind: 'method',
      name: 'com.example.shop.GalleryAdapter.onBindViewHolder',
      lib: 'com.example.shop',
      thread: 'main',
      startNs: (MONO_0 + 20n * MS).toString(),
      durNs: (50n * MS).toString(),
    });

    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [...glideSpans, legacyCoilSpan, appSpan],
    });

    assertSummaryInvariants(summary);
    expect(summary.topLibraries.available).toBe(true);
    expect(summary.topLibraries.totalMainThreadSelfMs).toBeCloseTo(50, 3);
    expect(summary.topLibraries.libraries.map((l) => l.lib)).toEqual(['app']);

    expect(summary.mainThreadBlocked.mainThreadSpanMs).toBeCloseTo(50, 3);
    expect(summary.mainThreadBlocked.longestMainThreadSpan).toMatchObject({
      name: 'com.example.shop.GalleryAdapter.onBindViewHolder',
      lib: 'app',
      ms: 50,
    });

    // 8 Glide spans span [100, 1275] ms = 1175 ms wall; Coil [150, 750] ms is inside that window.
    expect(summary.asyncWork).toMatchObject({
      spanCount: 9,
      imageCount: 9,
      wallMs: 1175,
      totalDurationMs: 8600,
      maxDurationMs: 1000,
      duringVisitCount: 0,
      confidence: 'measured',
      sources: ['sdk_spans'],
    });
    expect(summary.asyncWork.byLibrary.map((entry) => entry.lib)).toEqual([glideLib, coilLib]);
    expect(summary.asyncWork.byLibrary[0]).toMatchObject({
      lib: glideLib,
      thirdParty: true,
      spanCount: 8,
      imageCount: 8,
      wallMs: 1175,
      totalDurationMs: 8000,
      maxDurationMs: 1000,
    });
    expect(summary.asyncWork.byLibrary[1]).toMatchObject({
      lib: coilLib,
      thirdParty: true,
      spanCount: 1,
      imageCount: 1,
      wallMs: 600,
      totalDurationMs: 600,
      maxDurationMs: 600,
    });
    expect(summary.findings.some((f) => f.category === 'async_work')).toBe(true);
  });

  it('keeps synchronous main-thread work and blocking main-thread HTTP counted while excluding non-blocking async spans', () => {
    const spans = [
      // Synchronous main-thread app work
      makeSpan(1, {
        visit: 1,
        kind: 'method',
        name: 'com.example.shop.ImageDecode.decodeSync',
        lib: 'com.example.shop',
        thread: 'main',
        startNs: (MONO_0 + 10n * MS).toString(),
        durNs: (45n * MS).toString(),
      }),
      // Synchronous main-thread Glide setup method span
      makeSpan(2, {
        visit: 1,
        kind: 'method',
        name: 'com.bumptech.glide.RequestManager.load',
        lib: 'com.github.bumptech.glide:glide',
        thread: 'main',
        startNs: (MONO_0 + 60n * MS).toString(),
        durNs: (15n * MS).toString(),
      }),
      // Async task started on main thread: excluded from topLibraries, visible in asyncWork
      makeSpan(3, {
        visit: 1,
        kind: 'task',
        async: true,
        name: 'PrefetchJob',
        lib: 'com.example.prefetch:sdk',
        thread: 'main',
        startNs: (MONO_0 + 80n * MS).toString(),
        durNs: (400n * MS).toString(),
      }),
      // Blocking main-thread HTTP (OkHttp execute() / HttpURLConnection on main): MUST still count
      // even if an SDK marked it async: true (or omitted async on an old SDK).
      makeSpan(4, {
        visit: 1,
        kind: 'api',
        async: true,
        name: 'GET /feed',
        lib: 'com.squareup.okhttp3:okhttp',
        thread: 'main',
        startNs: (MONO_0 + 90n * MS).toString(),
        durNs: (300n * MS).toString(),
      }),
      makeSpan(6, {
        visit: 1,
        kind: 'api',
        name: 'GET /legacy-sync',
        lib: 'com.squareup.okhttp3:okhttp',
        thread: 'main',
        startNs: (MONO_0 + 400n * MS).toString(),
        durNs: (100n * MS).toString(),
      }),
      // Async DB span started on main: does not inflate mainThreadCount
      makeSpan(5, {
        visit: 1,
        kind: 'db',
        async: true,
        name: 'SELECT * FROM items',
        lib: 'androidx.room:room-runtime',
        thread: 'main',
        startNs: (MONO_0 + 100n * MS).toString(),
        durNs: (120n * MS).toString(),
      }),
    ];

    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans,
    });

    assertSummaryInvariants(summary);
    expect(summary.topLibraries.totalMainThreadSelfMs).toBeCloseTo(460, 3);
    expect(summary.topLibraries.libraries.map((l) => ({ lib: l.lib, selfMs: l.selfMs }))).toEqual([
      { lib: 'com.squareup.okhttp3:okhttp', selfMs: 400 },
      { lib: 'app', selfMs: 45 },
      { lib: 'com.github.bumptech.glide:glide', selfMs: 15 },
    ]);
    expect(summary.mainThreadBlocked.mainThreadSpanMs).toBeCloseTo(460, 3);
    expect(summary.mainThreadBlocked.longestMainThreadSpan).toMatchObject({
      name: 'GET /feed',
      kind: 'api',
      lib: 'com.squareup.okhttp3:okhttp',
      ms: 300,
    });
    expect(summary.network.requestCount).toBe(2);
    expect(summary.db.queryCount).toBe(1);
    expect(summary.db.mainThreadCount).toBe(0);
    // asyncWork includes the async task and async db, not sync methods and not api spans.
    expect(summary.asyncWork.spanCount).toBe(2);
    expect(summary.asyncWork.imageCount).toBe(0);
    expect(summary.asyncWork.byLibrary.map((entry) => entry.lib)).toEqual([
      'com.example.prefetch:sdk',
      'androidx.room:room-runtime',
    ]);
  });

  it('does not let an async child subtract wall time from a synchronous parent on main in computeSpanSelfTime', () => {
    const syncParent = makeSpan(1, {
      kind: 'method',
      thread: 'main',
      startNs: (MONO_0 + 0n).toString(),
      durNs: (100n * MS).toString(),
    });
    const asyncChild = makeSpan(2, {
      parent: 1,
      kind: 'image',
      async: true,
      thread: 'main',
      startNs: (MONO_0 + 10n * MS).toString(),
      durNs: (80n * MS).toString(),
    });
    const selfMap = computeSpanSelfTime([syncParent, asyncChild]);
    expect(selfMap.get(1)).toBe(100n * MS);
    expect(selfMap.get(2)).toBe(80n * MS);
  });

  it('preserves worker-thread child subtraction for nested async api spans in computeSpanSelfTime and backgroundWork', () => {
    for (const asyncProp of [undefined, true] as const) {
      const asyncFields = asyncProp === true ? { async: true as const } : {};
      const spans = [
        makeSpan(1, {
          kind: 'api',
          name: 'GET /feed',
          lib: 'com.squareup.okhttp3:okhttp',
          thread: 4120,
          ...asyncFields,
          startNs: (MONO_0 + 100n * MS).toString(),
          durNs: (300n * MS).toString(),
        }),
        makeSpan(2, {
          parent: 1,
          kind: 'api',
          name: 'GET /token',
          lib: 'com.squareup.okhttp3:okhttp',
          thread: 4120,
          ...asyncFields,
          startNs: (MONO_0 + 120n * MS).toString(),
          durNs: (80n * MS).toString(),
        }),
        makeSpan(3, {
          parent: 1,
          kind: 'method',
          name: 'com.example.shop.AuthInterceptor.intercept',
          lib: 'com.example.shop',
          thread: 4120,
          startNs: (MONO_0 + 210n * MS).toString(),
          durNs: (40n * MS).toString(),
        }),
      ];

      const selfMap = computeSpanSelfTime(spans);
      expect(selfMap.get(1)).toBe(180n * MS);
      expect(selfMap.get(2)).toBe(80n * MS);
      expect(selfMap.get(3)).toBe(40n * MS);

      const summary = summarizeScreenVisit({
        visit: makeVisit(),
        env: { packageName: 'com.example.shop', protocolVersion: 16 },
        spans,
      });
      assertSummaryInvariants(summary);
      expect(summary.backgroundWork.spanCount).toBe(3);
      expect(summary.backgroundWork.totalSpanMs).toBeCloseTo(300, 3);
    }
  });

  it('marks asyncWork approximate for unlinked worker-thread image spans without double counting in backgroundWork', () => {
    const bgImage = makeSpan(1, {
      kind: 'image',
      async: true,
      name: 'coil:thumb.webp (128x128, DISK)',
      lib: 'io.coil-kt:coil',
      thread: 4851,
      startNs: (MONO_0 + 50n * MS).toString(),
      durNs: (250n * MS).toString(),
    });

    const summary = summarizeScreenVisit({
      visit: makeVisit(),
      env: { packageName: 'com.example.shop', protocolVersion: 16 },
      spans: [bgImage],
    });

    assertSummaryInvariants(summary);
    expect(summary.asyncWork.spanCount).toBe(1);
    expect(summary.asyncWork.duringVisitCount).toBe(1);
    expect(summary.asyncWork.confidence).toBe('approximate');
    expect(summary.asyncWork.notes.some((n) => n.includes('unlinked background async'))).toBe(true);
    expect(summary.backgroundWork.spanCount).toBe(0);
    expect(summary.backgroundWork.totalSpanMs).toBe(0);
  });
});
