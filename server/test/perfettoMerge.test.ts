import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClockAnchor, ScreenRef } from '@lionscope/protocol';
import { callTool } from '../src/agent/registry.ts';
import {
  depsFromAgentContext,
  getScreenVisitSummary,
  getScreenVisitTimeline,
  listScreenVisits,
} from '../src/agent/screenSummaryService.ts';
import { evaluatePerfettoApiSupport } from '../src/perfetto/apiSupport.ts';
import { PERFETTO_EXPORT_NOTICE } from '../src/perfetto/export.ts';
import { mergePerfettoForVisit } from '../src/perfetto/merge.ts';
import {
  buildPerfettoQuerySql,
  parsePerfettoQueryOutput,
  PERFETTO_CPU_FRAMES_LIMIT,
  PERFETTO_FRAME_TIMELINE_LIMIT,
  PERFETTO_GC_LIMIT,
  PERFETTO_GC_WAITS_LIMIT,
  PERFETTO_SLICES_LIMIT,
  PERFETTO_THREAD_STATES_LIMIT,
  type ParsedSystemTrace,
} from '../src/perfetto/queries.ts';
import type { StoredSystemTrace } from '../src/perfetto/systemTraceStore.ts';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import { TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';
import { createLionscopeServer } from '../src/server.ts';
import { classifyLibrary } from '../src/store/labelTable.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';
import { breakdown, fakeAgent, PKG, RUNNING, stall, T0, type Json } from './helpers/agentFixtures.ts';
import { noEmulatorHost } from './helpers/emulators.ts';
import { FakeAdb } from './helpers/fakes.ts';

const FIXTURE_TRACE = fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url));
const HOME_SCREEN: ScreenRef = { name: 'Home', className: 'com.example.shop.HomeFragment', kind: 'fragment' };

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-pm-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function httpGet(
  port: number,
  urlPath: string,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeVisit(overrides: Partial<ScreenVisitRecord> = {}): ScreenVisitRecord {
  return {
    id: 1,
    sdkVisitId: 101,
    linkId: 1,
    screen: HOME_SCREEN,
    start: T0 + 10_000,
    end: T0 + 11_000,
    startMonoNs: '100000000000',
    endMonoNs: '101000000000',
    approximate: false,
    ...overrides,
  };
}

function makeSpan(id: number, overrides: Partial<StoredSpan> = {}): StoredSpan {
  const lib = overrides.lib ?? PKG;
  return {
    seqId: id,
    id,
    visitId: 1,
    visitAttribution: 'causal',
    carriedOver: false,
    confidence: 'measured',
    kind: 'method',
    name: `${PKG}.HomeVm.bind${id}`,
    lib,
    library: { id, ...classifyLibrary(lib, PKG) },
    thread: 'main',
    startNs: '100010000000',
    durNs: '25000000',
    ts: T0 + 10_010,
    endTs: T0 + 10_035,
    durationMs: 25,
    approximate: false,
    linkId: 1,
    sdkVisitId: 101,
    ...overrides,
  };
}

function makeParsedTrace(overrides: Partial<ParsedSystemTrace> = {}): ParsedSystemTrace {
  return {
    target: { upid: 1, pid: 1234, processName: PKG, matchedByPid: true, mainUtid: 10 },
    bounds: {
      traceStartNs: '99500000500',
      traceEndNs: '101500000500',
      traceStartMonoNs: '99500000000',
      traceEndMonoNs: '101500000000',
      traceStartRealtimeNs: String(BigInt(T0 + 9_500) * 1_000_000n),
      traceEndRealtimeNs: String(BigInt(T0 + 11_500) * 1_000_000n),
    },
    slices: [],
    threadStates: [],
    frameTimeline: [],
    cpuFrames: [],
    vsyncPeriodNs: 16_666_667,
    vsyncSampleCount: 120,
    surfaceFlingerCounters: [],
    gcEvents: [],
    gcWaits: [],
    frameTimelineQueried: true,
    estimatedBytes: 1024,
    truncated: false,
    ...overrides,
  };
}

function makeStoredCapture(
  overrides: Partial<StoredSystemTrace> & { apiLevel?: number } = {},
): StoredSystemTrace {
  const apiLevel = overrides.apiLevel ?? 34;
  return {
    id: overrides.id ?? 'trace-1-100',
    serial: overrides.serial ?? RUNNING.serial!,
    packageName: overrides.packageName ?? PKG,
    pid: overrides.pid !== undefined ? overrides.pid : 1234,
    apiLevel,
    apiSupport: evaluatePerfettoApiSupport(apiLevel),
    startedAt: T0 + 9_500,
    stoppedAt: T0 + 11_500,
    durationCapMs: 60_000,
    sizeBytes: 220,
    filePath: FIXTURE_TRACE,
    deviceCleanup: 'deleted',
    parseStatus: 'parsed',
    parsed: makeParsedTrace({ frameTimelineQueried: apiLevel >= 31 }),
    ...overrides,
  };
}

function makeFakeSystemTrace(captures: readonly StoredSystemTrace[]) {
  return {
    listCaptures: () => [...captures],
  };
}

function agentDeps(agent: ReturnType<typeof fakeAgent>, captures?: readonly StoredSystemTrace[]) {
  const base = depsFromAgentContext({
    ...agent.ctx,
    deviceControl: false,
    networkBodies: false,
  });
  return captures !== undefined ? { ...base, systemTrace: makeFakeSystemTrace(captures) } : base;
}

describe('Perfetto merge into per-screen summaries and timelines (#90)', () => {
  it('keeps SDK-only summaries and timelines byte-for-byte identical when no overlapping parsed trace exists', () => {
    const agent = fakeAgent({}, { now: T0 + 12_000 });
    const visit = makeVisit();
    agent.screenVisits = [visit];
    agent.spans = [makeSpan(1)];
    agent.snapshot.stalls = [stall(T0 + 10_200, 120)];
    agent.snapshot.breakdown = [breakdown(T0 + 10_500, 'Home', { frameCount: 40, jankCount: 4 })];

    const baselineSummary = getScreenVisitSummary(agentDeps(agent), visit);
    const baselineTimeline = getScreenVisitTimeline(agentDeps(agent), visit);
    expect('perfetto' in baselineSummary).toBe(false);
    expect('perfetto' in baselineTimeline).toBe(false);
    expect(baselineSummary.gc.available).toBe(false);
    expect(baselineSummary.mainThreadBlocked.threadState).toBeNull();

    // 1. Empty capture list
    const emptyDeps = agentDeps(agent, []);
    expect(getScreenVisitSummary(emptyDeps, visit)).toEqual(baselineSummary);
    expect(getScreenVisitTimeline(emptyDeps, visit)).toEqual(baselineTimeline);

    // 2. Unparsed capture (`trace_processor_unconfirmed`)
    const unparsed = makeStoredCapture({ parseStatus: 'trace_processor_unconfirmed', parsed: null });
    const unparsedDeps = agentDeps(agent, [unparsed]);
    expect(getScreenVisitSummary(unparsedDeps, visit)).toEqual(baselineSummary);
    expect(getScreenVisitTimeline(unparsedDeps, visit)).toEqual(baselineTimeline);

    // 3. Non-overlapping parsed capture (after the visit)
    const nonOverlapping = makeStoredCapture({
      parsed: makeParsedTrace({
        bounds: {
          traceStartNs: '200000000500',
          traceEndNs: '205000000500',
          traceStartMonoNs: '200000000000',
          traceEndMonoNs: '205000000000',
          traceStartRealtimeNs: String(BigInt(T0 + 110_000) * 1_000_000n),
          traceEndRealtimeNs: String(BigInt(T0 + 115_000) * 1_000_000n),
        },
      }),
    });
    const nonOverlapDeps = agentDeps(agent, [nonOverlapping]);
    expect(getScreenVisitSummary(nonOverlapDeps, visit)).toEqual(baselineSummary);
    expect(getScreenVisitTimeline(nonOverlapDeps, visit)).toEqual(baselineTimeline);

    // 4. Different package capture
    const otherPkg = makeStoredCapture({ packageName: 'com.other.app' });
    const otherPkgDeps = agentDeps(agent, [otherPkg]);
    expect(getScreenVisitSummary(otherPkgDeps, visit)).toEqual(baselineSummary);
    expect(getScreenVisitTimeline(otherPkgDeps, visit)).toEqual(baselineTimeline);
  });

  it('merges API 31+ FrameTimeline jank, clipped thread states, and GC events with pause times onto summary and timeline', () => {
    const agent = fakeAgent({}, { now: T0 + 12_000 });
    agent.session = { ...RUNNING, serial: 'R5CT123456', sdk: { ...RUNNING.sdk!, apiLevel: 34 } };
    const visit = makeVisit();
    agent.screenVisits = [visit];
    agent.spans = [makeSpan(1)];
    agent.snapshot.breakdown = [breakdown(T0 + 10_500, 'Home', { frameCount: 30, jankCount: 5 })];

    const capture = makeStoredCapture({
      id: 'trace-api34',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        frameTimelineQueried: true,
        // 4 frames inside visit + 1 outside visit. Dual app+sf frame must count once (as appJank).
        frameTimeline: [
          {
            tsNs: '99900000500',
            monoNs: '99900000000',
            durNs: '18000000',
            token: '99',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
          {
            tsNs: '100050000500',
            monoNs: '100050000000',
            durNs: '12000000',
            token: '100',
            jankType: 'None',
            presentType: 'On-time Present',
            appJank: false,
            sfJank: false,
          },
          {
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '28000000',
            token: '101',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
          {
            tsNs: '100200000500',
            monoNs: '100200000000',
            durNs: '32000000',
            token: '102',
            jankType: 'App Deadline Missed, SurfaceFlinger Scheduling',
            presentType: 'Late Present',
            appJank: true,
            sfJank: true,
          },
          {
            tsNs: '100300000500',
            monoNs: '100300000000',
            durNs: '22000000',
            token: '103',
            jankType: 'SurfaceFlinger GPU Deadline Missed',
            presentType: 'Late Present',
            appJank: false,
            sfJank: true,
          },
        ],
        // Thread states include boundary-crossing segments that must be clipped to [100s, 101s).
        threadStates: [
          {
            tsNs: '99900000500',
            monoNs: '99900000000',
            durNs: '200000000', // 100 ms before visit + 100 ms inside visit -> clipped to 100 ms
            state: 'S',
            ioWait: false,
            blockedFunction: null,
          },
          {
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '40000000', // 40 ms Running
            state: 'Running',
            ioWait: false,
            blockedFunction: null,
          },
          {
            tsNs: '100140000500',
            monoNs: '100140000000',
            durNs: '15000000', // 15 ms Runnable
            state: 'R',
            ioWait: false,
            blockedFunction: null,
          },
          {
            tsNs: '100155000500',
            monoNs: '100155000000',
            durNs: '25000000', // 25 ms IO wait
            state: 'D',
            ioWait: true,
            blockedFunction: 'ext4_sync_file',
          },
          {
            tsNs: '100950000500',
            monoNs: '100950000000',
            durNs: '200000000', // 50 ms inside visit + 150 ms after visit -> clipped to 50 ms
            state: 'Running',
            ioWait: false,
            blockedFunction: null,
          },
        ],
        gcEvents: [
          {
            gcTsNs: '100250000500',
            monoNs: '100250000000',
            gcDurNs: '12000000',
            gcType: 'young concurrent copying',
            reclaimedMb: 4.5,
            gcRunningDurNs: '8000000',
          },
        ],
        gcWaits: [
          {
            tsNs: '100252000500',
            monoNs: '100252000000',
            durNs: '3000000',
            name: 'WaitForGcToComplete blocked',
          },
          {
            tsNs: '100400000500',
            monoNs: '100400000000',
            durNs: '5000000',
            name: 'Lock contention on a monitor lock',
          },
        ],
      }),
    });

    const deps = agentDeps(agent, [capture]);
    const summary = getScreenVisitSummary(deps, visit);
    const timeline = getScreenVisitTimeline(deps, visit);

    // Summary FrameTimeline jank attribution
    expect(summary.jank.totalFrames).toBe(4);
    expect(summary.jank.appJankFrames).toBe(2);
    expect(summary.jank.surfaceFlingerJankFrames).toBe(1);
    expect(summary.jank.otherJankFrames).toBe(0);
    expect(summary.jank.appJankPercent).toBe(50);
    expect(summary.jank.sources).toContain('perfetto_frame_timeline');

    // Clipped main-thread scheduler states
    expect(summary.mainThreadBlocked.threadState).toEqual({
      runningMs: 90,
      runnableMs: 15,
      sleepingMs: 100,
      ioWaitMs: 25,
    });
    expect(summary.mainThreadBlocked.sources).toContain('perfetto_thread_state');

    // GC event + pauseMs from overlapping WaitForGcToComplete
    expect(summary.gc.available).toBe(true);
    expect(summary.gc.count).toBe(1);
    expect(summary.gc.totalMs).toBeCloseTo(12, 2);
    expect(summary.gc.pauseMs).toBeCloseTo(3, 2);
    expect(summary.gc.freedBytes).toBe(Math.round(4.5 * 1024 * 1024));
    expect(summary.gc.sources).toEqual(['perfetto_gc']);

    // Perfetto capture linkage on summary
    expect(summary.perfetto).toMatchObject({
      captureId: 'trace-api34',
      apiLevel: 34,
      jankSource: 'frame_timeline',
      exportUrl: '/api/system-trace/trace-api34/export.pftrace',
      exportNotice: PERFETTO_EXPORT_NOTICE,
      approximate: false,
      window: { startOffsetMs: 0, endOffsetMs: 1000 },
    });

    // Timeline Perfetto overlay
    expect(timeline.perfetto).toBeDefined();
    expect(timeline.perfetto?.frameTimeline?.totalFrames).toBe(4);
    expect(timeline.perfetto?.frameTimeline?.jankFrames).toHaveLength(3);
    expect(timeline.perfetto?.frameTimeline?.jankFrames[0]).toMatchObject({
      token: '101',
      startOffsetMs: 100,
      durationMs: 28,
      appJank: true,
      category: 'app',
    });
    expect(timeline.perfetto?.frameTimeline?.jankFrames[2]).toMatchObject({
      token: '103',
      startOffsetMs: 300,
      sfJank: true,
      category: 'surfaceflinger',
    });
    expect(timeline.perfetto?.threadState?.segments).toHaveLength(5);
    expect(timeline.perfetto?.threadState?.segments[3]).toMatchObject({
      startOffsetMs: 155,
      durationMs: 25,
      state: 'io_wait',
      blockedFunction: 'ext4_sync_file',
    });
    expect(timeline.perfetto?.gcEvents).toHaveLength(1);
    expect(timeline.perfetto?.gcEvents[0]).toMatchObject({
      startOffsetMs: 250,
      durationMs: 12,
      pauseMs: 3,
      kind: 'young concurrent copying',
    });
    expect(timeline.perfetto?.gcWaits).toHaveLength(2);

    // Visit list also reflects Perfetto appJankPercent
    const listed = listScreenVisits(deps);
    expect(listed.visits[0]?.jankPercent).toBe(50);
  });

  it('merges API 29-30 CPU frame breakdowns next to SDK FrameMetrics without overriding jank counts', () => {
    const agent = fakeAgent({}, { now: T0 + 12_000 });
    agent.session = { ...RUNNING, serial: 'R5CT290000', sdk: { ...RUNNING.sdk!, apiLevel: 29 } };
    const visit = makeVisit();
    agent.screenVisits = [visit];
    agent.spans = [makeSpan(1)];
    agent.snapshot.breakdown = [breakdown(T0 + 10_500, 'Home', { frameCount: 40, jankCount: 6 })];

    const capture = makeStoredCapture({
      id: 'trace-api29',
      serial: 'R5CT290000',
      apiLevel: 29,
      parsed: makeParsedTrace({
        frameTimelineQueried: false,
        frameTimeline: [],
        vsyncPeriodNs: 19_000_000, // 19 ms measured vsync
        slices: [
          // Slow frame 1 UI slices: Choreographer#doFrame -> traversal -> (inflate, RV OnBindView)
          {
            id: 10,
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '21000000',
            depth: 0,
            parentId: null,
            name: 'Choreographer#doFrame 101',
            utid: 10,
            tid: 1234,
            threadName: PKG,
          },
          {
            id: 11,
            tsNs: '100101000500',
            monoNs: '100101000000',
            durNs: '19000000',
            depth: 1,
            parentId: 10,
            name: 'traversal',
            utid: 10,
            tid: 1234,
            threadName: PKG,
          },
          {
            id: 12,
            tsNs: '100102000500',
            monoNs: '100102000000',
            durNs: '11000000',
            depth: 2,
            parentId: 11,
            name: 'RV OnBindView',
            utid: 10,
            tid: 1234,
            threadName: PKG,
          },
          {
            id: 13,
            tsNs: '100113000500',
            monoNs: '100113000000',
            durNs: '6000000',
            depth: 2,
            parentId: 11,
            name: 'inflate item_card',
            utid: 10,
            tid: 1234,
            threadName: PKG,
          },
          // RenderThread DrawFrame -> dequeueBuffer
          {
            id: 20,
            tsNs: '100120000500',
            monoNs: '100120000000',
            durNs: '12000000',
            depth: 0,
            parentId: null,
            name: 'DrawFrame 101',
            utid: 11,
            tid: 1250,
            threadName: 'RenderThread',
          },
          {
            id: 21,
            tsNs: '100121000500',
            monoNs: '100121000000',
            durNs: '8500000',
            depth: 1,
            parentId: 20,
            name: 'dequeueBuffer - VRI[MainActivity]',
            utid: 11,
            tid: 1250,
            threadName: 'RenderThread',
          },
        ],
        cpuFrames: [
          {
            frameId: 100,
            tsNs: '100050000500',
            monoNs: '100050000000',
            durNs: '10000000', // 10 ms <= 19 ms (on-time)
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
          {
            frameId: 101,
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '32000000', // 32 ms > 19 ms (slow)
            doFrameId: 10,
            drawFrameId: 20,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
        ],
        gcEvents: [], // 0 GCs observed during capture
      }),
    });

    const deps = agentDeps(agent, [capture]);
    const summary = getScreenVisitSummary(deps, visit);
    const timeline = getScreenVisitTimeline(deps, visit);

    // Jank counts stay on SDK FrameMetrics; Perfetto explains slow frames with phases
    expect(summary.jank.jankFrames).toBe(6);
    expect(summary.jank.totalFrames).toBe(40);
    expect(summary.jank.appJankFrames).toBeNull();
    expect(summary.jank.slowCpuFrames).toBe(1);
    expect(summary.jank.sources).toEqual(['sdk_breakdown', 'perfetto_cpu_frames']);
    expect(summary.jank.slowFramePhases.map((p) => p.phase)).toEqual([
      'RV OnBindView',
      'dequeueBuffer',
      'inflate',
    ]);
    expect(summary.notes.some((n) => n.code === 'api_29_30_perfetto_jank')).toBe(true);

    // 0 GCs observed while Perfetto WAS present => available: true, count: 0
    expect(summary.gc.available).toBe(true);
    expect(summary.gc.count).toBe(0);
    expect(summary.gc.sources).toEqual(['perfetto_gc']);

    // Timeline has cpuFrames breakdown and NO frameTimeline
    expect(timeline.perfetto?.jankSource).toBe('sdk_frame_metrics');
    expect(timeline.perfetto?.frameTimeline).toBeNull();
    expect(timeline.perfetto?.cpuFrames).toMatchObject({
      totalFrames: 2,
      slowCpuFrames: 1,
      vsyncPeriodMs: 19,
    });
    expect(timeline.perfetto?.cpuFrames?.slowFrames[0]?.phases).toEqual([
      expect.objectContaining({ normalizedPhase: 'RV OnBindView', thread: 'ui', durationMs: 11 }),
      expect.objectContaining({ normalizedPhase: 'dequeueBuffer', thread: 'render', durationMs: 8.5 }),
      expect.objectContaining({ normalizedPhase: 'inflate', thread: 'ui', durationMs: 6 }),
    ]);

    // When no SDK FrameMetrics are recorded on API 29-30, Perfetto labels CPU frame time over measured vsync.
    agent.snapshot.breakdown = [];
    agent.snapshot.frames = [];
    const noSdkFramesSummary = getScreenVisitSummary(deps, visit);
    expect(noSdkFramesSummary.jank.jankFrames).toBeNull();
    expect(noSdkFramesSummary.jank.slowCpuFrames).toBe(1);
    expect(noSdkFramesSummary.jank.vsyncPeriodMs).toBe(19);
    expect(noSdkFramesSummary.notes.some((n) => n.code === 'no_sdk_cpu_frames')).toBe(true);
    expect(noSdkFramesSummary.jank.headline).toContain(
      'CPU frame time over 19 ms (presentation unknown before Android 12)',
    );
  });

  it('maps pre-v16 wall-clock visits via #71 clock anchors (and falls back to trace ClockSnapshot when no SDK anchor exists)', () => {
    const legacyVisit = makeVisit({
      sdkVisitId: null,
      startMonoNs: null,
      endMonoNs: null,
      approximate: true,
    });
    const capture = makeStoredCapture({
      id: 'trace-anchor-map',
      apiLevel: 34,
      parsed: makeParsedTrace({
        frameTimeline: [
          {
            tsNs: '100200000500',
            monoNs: '100200000000',
            durNs: '25000000',
            token: '201',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
        ],
      }),
    });

    // 1. Mapped via Protocol 16 `{monoNs, wallMs}` clock anchor + laptop clockOffsetMs (+500 ms)
    const clockOffsetMs = 500;
    const anchor: ClockAnchor = {
      monoNs: '100000000000',
      wallMs: T0 + 10_000 - clockOffsetMs,
    };
    const mergedWithAnchor = mergePerfettoForVisit({
      visit: legacyVisit,
      nowTs: T0 + 12_000,
      captures: [capture],
      sessionSerial: RUNNING.serial,
      sessionPackageName: PKG,
      sessionPid: 1234,
      clockAnchor: anchor,
      clockOffsetMs,
    });
    expect(mergedWithAnchor).not.toBeNull();
    expect(mergedWithAnchor?.approximate).toBe(true);
    expect(mergedWithAnchor?.summaryInput.frameTimeline?.appJankFrames).toBe(1);
    expect(mergedWithAnchor?.timeline.frameTimeline?.jankFrames[0]?.startOffsetMs).toBe(200);

    // 2. Without SDK clock anchor, falls back to the trace's own ClockSnapshot realtime <-> monotonic bounds
    const mergedFallback = mergePerfettoForVisit({
      visit: legacyVisit,
      nowTs: T0 + 12_000,
      captures: [capture],
      sessionSerial: RUNNING.serial,
      sessionPackageName: PKG,
      sessionPid: 1234,
      clockAnchor: null,
      clockOffsetMs: 0,
    });
    expect(mergedFallback).not.toBeNull();
    expect(mergedFallback?.approximate).toBe(true);
    expect(mergedFallback?.summaryInput.approximate).toBe(true);
    expect(mergedFallback?.summaryInput.frameTimeline?.appJankFrames).toBe(1);
    expect(mergedFallback?.timeline.frameTimeline?.jankFrames[0]?.startOffsetMs).toBe(200);
  });

  it('F1: labels Perfetto findings as approximate when mapped via wall-clock fallback or missing endMonoNs', () => {
    const agent = fakeAgent({}, { now: T0 + 12_000 });
    agent.session = { ...RUNNING, serial: 'R5CT123456', sdk: { ...RUNNING.sdk!, apiLevel: 34 } };

    const capture = makeStoredCapture({
      id: 'trace-f1-approx',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        frameTimeline: [
          {
            tsNs: '100200000500',
            monoNs: '100200000000',
            durNs: '25000000',
            token: '201',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
        ],
        threadStates: [
          {
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '40000000',
            state: 'Running',
            ioWait: false,
            blockedFunction: null,
          },
        ],
        gcEvents: [
          {
            gcTsNs: '100250000500',
            monoNs: '100250000000',
            gcDurNs: '14000000',
            gcType: 'young concurrent copying',
            reclaimedMb: 2,
            gcRunningDurNs: '8000000',
          },
        ],
      }),
    });
    const deps = agentDeps(agent, [capture]);

    // 1. Pre-v16 visit mapped purely from wall clock -> all Perfetto findings MUST be `approximate`.
    const legacyVisit = makeVisit({
      sdkVisitId: null,
      startMonoNs: null,
      endMonoNs: null,
      approximate: true,
    });
    agent.screenVisits = [legacyVisit];
    const legacySummary = getScreenVisitSummary(deps, legacyVisit);
    expect(legacySummary.perfetto?.approximate).toBe(true);
    expect(legacySummary.jank.confidence).toBe('approximate');
    expect(legacySummary.mainThreadBlocked.confidence).toBe('approximate');
    expect(legacySummary.gc.confidence).toBe('approximate');
    expect(legacySummary.gc.count).toBe(1);
    expect(legacySummary.findings.find((f) => f.category === 'jank')?.confidence).toBe('approximate');
    expect(legacySummary.findings.find((f) => f.category === 'main_thread_blocked')?.confidence).toBe(
      'approximate',
    );
    expect(legacySummary.findings.find((f) => f.category === 'gc')?.confidence).toBe('approximate');

    // Also verify 0-GC wall-clock fallback is `approximate` (not `measured`).
    const zeroGcCapture = makeStoredCapture({
      id: 'trace-f1-zero-gc',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({ gcEvents: [] }),
    });
    const zeroGcSummary = getScreenVisitSummary(agentDeps(agent, [zeroGcCapture]), legacyVisit);
    expect(zeroGcSummary.gc.available).toBe(true);
    expect(zeroGcSummary.gc.count).toBe(0);
    expect(zeroGcSummary.gc.confidence).toBe('approximate');

    // 2. Ongoing/unclosed v16 visit (`startMonoNs` present, `endMonoNs: null`) derives end via wall clock -> `approximate`.
    const openEndVisit = makeVisit({ endMonoNs: null });
    agent.screenVisits = [openEndVisit];
    const openEndSummary = getScreenVisitSummary(deps, openEndVisit);
    expect(openEndSummary.perfetto?.approximate).toBe(true);
    expect(openEndSummary.jank.confidence).toBe('approximate');
    expect(openEndSummary.mainThreadBlocked.confidence).toBe('approximate');
    expect(openEndSummary.gc.confidence).toBe('approximate');

    // 3. Exact v16 visit with both `startMonoNs` and `endMonoNs` remains `measured`.
    const exactVisit = makeVisit();
    agent.screenVisits = [exactVisit];
    const exactSummary = getScreenVisitSummary(deps, exactVisit);
    expect(exactSummary.perfetto?.approximate).toBe(false);
    expect(exactSummary.jank.confidence).toBe('measured');
    expect(exactSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(exactSummary.gc.confidence).toBe('measured');
  });

  it('F2/R1/R1b: scopes SQL LIMIT truncation per section and visit cutoff, keeps untruncated sections and SDK FrameMetrics measured, and pins SQL LIMIT constants', () => {
    // 0. SQL LIMITs in `buildPerfettoQuerySql` stay pinned to the exported constants (R2 / kills T9).
    const sqlApi34 = buildPerfettoQuerySql({ packageName: PKG, pid: 1234, apiLevel: 34 });
    expect(sqlApi34).toContain(
      `FROM thread_slice\nWHERE upid = (SELECT upid FROM _ls_target)\nORDER BY ts\nLIMIT ${PERFETTO_SLICES_LIMIT};`,
    );
    expect(sqlApi34).toContain(
      `FROM thread_state\nWHERE utid = (SELECT main_utid FROM _ls_target)\nORDER BY ts\nLIMIT ${PERFETTO_THREAD_STATES_LIMIT};`,
    );
    expect(sqlApi34).toContain(
      `FROM actual_frame_timeline_slice\nWHERE upid = (SELECT upid FROM _ls_target)\nORDER BY ts\nLIMIT ${PERFETTO_FRAME_TIMELINE_LIMIT};`,
    );
    expect(sqlApi34).toContain(
      `FROM android_frames\nWHERE upid = (SELECT upid FROM _ls_target)\nORDER BY ts\nLIMIT ${PERFETTO_CPU_FRAMES_LIMIT};`,
    );
    expect(sqlApi34).toContain(
      `FROM android_garbage_collection_events\nWHERE upid = (SELECT upid FROM _ls_target)\nORDER BY gc_ts\nLIMIT ${PERFETTO_GC_LIMIT};`,
    );
    expect(sqlApi34).toContain(`ORDER BY ts\nLIMIT ${PERFETTO_GC_WAITS_LIMIT};`);

    const agent = fakeAgent({}, { now: T0 + 15_000 });
    agent.session = { ...RUNNING, serial: 'R5CT123456', sdk: { ...RUNNING.sdk!, apiLevel: 34 } };
    const visit = makeVisit(); // [100s, 101s)
    agent.screenVisits = [visit];

    const baseFrame = {
      tsNs: '100100000500',
      monoNs: '100100000000',
      durNs: '22000000',
      token: '301',
      jankType: 'App Deadline Missed',
      presentType: 'Late Present',
      appJank: true,
      sfJank: false,
    };
    const baseThreadState = {
      tsNs: '100100000500',
      monoNs: '100100000000',
      durNs: '30000000',
      state: 'Running',
      ioWait: false,
      blockedFunction: null,
    };
    const baseGc = {
      gcTsNs: '100200000500',
      monoNs: '100200000000',
      gcDurNs: '8000000',
      gcType: 'young',
      reclaimedMb: 1,
      gcRunningDurNs: '4000000',
    };

    const parsedCompose = parsePerfettoQueryOutput(
      [
        '__ls_marker,section',
        '__lionscope_section__,compose_slices',
        'mono_ns,dur,name',
        ...Array<string>(2000).fill('99900000000,5000,Compose:recompose'),
      ].join('\n'),
      { frameTimelineQueried: true },
    );
    expect(parsedCompose.truncated).toBe(false);
    const composeCapture = makeStoredCapture({
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({ composeSlices: parsedCompose.composeSlices!, frameTimeline: [baseFrame] }),
    });
    const composeDeps = agentDeps(agent, [composeCapture]);
    const composeSummary = getScreenVisitSummary(composeDeps, visit);
    expect(composeSummary.perfetto?.truncatedSections).toEqual(['compose_slices']);
    expect(composeSummary.jank.confidence).toBe('measured');
    expect(getScreenVisitTimeline(composeDeps, visit).perfetto).toMatchObject({
      composeSlicesTruncated: true,
      composeSlices: [],
    });

    // 1. Memory-cap truncation (`parsed.truncated = true`) affects all Perfetto-backed findings.
    const memCapCapture = makeStoredCapture({
      id: 'trace-f2-memcap',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: true,
        frameTimeline: [baseFrame],
        threadStates: [baseThreadState],
        gcEvents: [baseGc],
      }),
    });
    const memCapSummary = getScreenVisitSummary(agentDeps(agent, [memCapCapture]), visit);
    const memCapTimeline = getScreenVisitTimeline(agentDeps(agent, [memCapCapture]), visit);
    expect(memCapSummary.perfetto?.truncated).toBe(true);
    expect(memCapSummary.perfetto?.truncatedSections).toEqual(['memory_cap']);
    expect(memCapTimeline.perfetto?.truncated).toBe(true);
    expect(memCapSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    expect(memCapSummary.jank.confidence).toBe('approximate');
    expect(memCapSummary.mainThreadBlocked.confidence).toBe('approximate');
    expect(memCapSummary.gc.confidence).toBe('approximate');

    // 2. Visit ending BEFORE a section's LIMIT cutoff stays `measured` (R1 probe).
    const threadStatesAfterVisit = [
      baseThreadState,
      ...Array.from({ length: PERFETTO_THREAD_STATES_LIMIT - 1 }, (_, i) => ({
        tsNs: String(102_000_000_500n + BigInt(i) * 100_000n),
        monoNs: String(102_000_000_000n + BigInt(i) * 100_000n),
        durNs: '50000',
        state: 'S',
        ioWait: false,
        blockedFunction: null,
      })),
    ];
    const cutoffAfterVisitCapture = makeStoredCapture({
      id: 'trace-f2-cutoff-after',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        bounds: {
          traceStartNs: '99500000500',
          traceEndNs: '105000000500',
          traceStartMonoNs: '99500000000',
          traceEndMonoNs: '105000000000',
          traceStartRealtimeNs: String(BigInt(T0 + 9_500) * 1_000_000n),
          traceEndRealtimeNs: String(BigInt(T0 + 15_000) * 1_000_000n),
        },
        truncated: false,
        threadStates: threadStatesAfterVisit,
        frameTimeline: [baseFrame],
        gcEvents: [baseGc],
      }),
    });
    const beforeCutoffSummary = getScreenVisitSummary(agentDeps(agent, [cutoffAfterVisitCapture]), visit);
    expect(beforeCutoffSummary.perfetto?.truncated).toBe(false);
    expect(beforeCutoffSummary.perfetto?.truncatedSections).toEqual([]);
    expect(beforeCutoffSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(false);
    expect(beforeCutoffSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(beforeCutoffSummary.jank.confidence).toBe('measured');
    expect(beforeCutoffSummary.gc.confidence).toBe('measured');

    // 3. Visit reaching PAST the `thread_states` LIMIT cutoff (`=== LIMIT` boundary, kills T2) downgrades
    //    ONLY `mainThreadBlocked`; untruncated `jank` and `gc` stay `measured`.
    const threadStatesInsideCutoff = Array.from({ length: PERFETTO_THREAD_STATES_LIMIT }, (_, i) => ({
      tsNs: String(100_000_000_500n + BigInt(i) * 20_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 20_000n), // ends at ~100.4s < 101s
      durNs: '10000',
      state: 'Running',
      ioWait: false,
      blockedFunction: null,
    }));
    const threadLimitCapture = makeStoredCapture({
      id: 'trace-f2-thread-limit',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: false,
        threadStates: threadStatesInsideCutoff,
        frameTimeline: [baseFrame],
        gcEvents: [baseGc],
      }),
    });
    const threadLimitSummary = getScreenVisitSummary(agentDeps(agent, [threadLimitCapture]), visit);
    expect(threadLimitSummary.perfetto?.truncated).toBe(true);
    expect(threadLimitSummary.perfetto?.truncatedSections).toEqual(['thread_states']);
    expect(threadLimitSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    expect(threadLimitSummary.mainThreadBlocked.confidence).toBe('approximate');
    expect(threadLimitSummary.jank.confidence).toBe('measured');
    expect(threadLimitSummary.gc.confidence).toBe('measured');

    // `LIMIT - 1` rows is NOT truncated.
    const threadUnderLimitCapture = makeStoredCapture({
      id: 'trace-f2-thread-under-limit',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: false,
        threadStates: threadStatesInsideCutoff.slice(0, PERFETTO_THREAD_STATES_LIMIT - 1),
        frameTimeline: [baseFrame],
        gcEvents: [baseGc],
      }),
    });
    const threadUnderSummary = getScreenVisitSummary(agentDeps(agent, [threadUnderLimitCapture]), visit);
    expect(threadUnderSummary.perfetto?.truncated).toBe(false);
    expect(threadUnderSummary.mainThreadBlocked.confidence).toBe('measured');

    // 4. `gc` LIMIT inside visit downgrades ONLY `gc`; `mainThreadBlocked` and `jank` stay `measured`.
    const gcRows = Array.from({ length: PERFETTO_GC_LIMIT }, (_, i) => ({
      gcTsNs: String(100_000_000_500n + BigInt(i) * 100_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 100_000n),
      gcDurNs: '500000',
      gcType: 'young',
      reclaimedMb: 1,
      gcRunningDurNs: '200000',
    }));
    const gcLimitCapture = makeStoredCapture({
      id: 'trace-f2-gc-limit',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: false,
        threadStates: [baseThreadState],
        frameTimeline: [baseFrame],
        gcEvents: gcRows,
      }),
    });
    const gcLimitSummary = getScreenVisitSummary(agentDeps(agent, [gcLimitCapture]), visit);
    expect(gcLimitSummary.perfetto?.truncated).toBe(true);
    expect(gcLimitSummary.perfetto?.truncatedSections).toEqual(['gc']);
    expect(gcLimitSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    expect(gcLimitSummary.gc.confidence).toBe('approximate');
    expect(gcLimitSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(gcLimitSummary.jank.confidence).toBe('measured');

    // 4b. `gc_waits` LIMIT inside visit maps to `gc` truncation (R3 / kills S1/S1b/S15/P3).
    const gcWaitRows = Array.from({ length: PERFETTO_GC_WAITS_LIMIT }, (_, i) => ({
      tsNs: String(100_000_000_500n + BigInt(i) * 100_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 100_000n),
      durNs: '50000',
      name: 'WaitForGcToComplete blocked',
    }));
    const gcWaitsLimitCapture = makeStoredCapture({
      id: 'trace-f2-gc-waits-limit',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: false,
        threadStates: [baseThreadState],
        frameTimeline: [baseFrame],
        gcEvents: [baseGc],
        gcWaits: gcWaitRows,
      }),
    });
    const gcWaitsSummary = getScreenVisitSummary(agentDeps(agent, [gcWaitsLimitCapture]), visit);
    expect(gcWaitsSummary.perfetto?.truncated).toBe(true);
    expect(gcWaitsSummary.perfetto?.truncatedSections).toEqual(['gc_waits']);
    expect(gcWaitsSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    expect(gcWaitsSummary.gc.confidence).toBe('approximate');
    expect(gcWaitsSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(gcWaitsSummary.jank.confidence).toBe('measured');

    // 5. `frame_timeline` LIMIT inside visit downgrades ONLY `jank` (kills T5); `mainThreadBlocked` & `gc` stay `measured`.
    const ftRows = Array.from({ length: PERFETTO_FRAME_TIMELINE_LIMIT }, (_, i) => ({
      tsNs: String(100_000_000_500n + BigInt(i) * 50_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 50_000n), // ends at ~100.5s < 101s
      durNs: '16000000',
      token: String(i),
      jankType: i === 0 ? 'App Deadline Missed' : 'None',
      presentType: i === 0 ? 'Late Present' : 'On-time Present',
      appJank: i === 0,
      sfJank: false,
    }));
    const ftLimitCapture = makeStoredCapture({
      id: 'trace-f2-ft-limit',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        truncated: false,
        threadStates: [baseThreadState],
        frameTimeline: ftRows,
        gcEvents: [baseGc],
      }),
    });
    const ftLimitSummary = getScreenVisitSummary(agentDeps(agent, [ftLimitCapture]), visit);
    expect(ftLimitSummary.perfetto?.truncated).toBe(true);
    expect(ftLimitSummary.perfetto?.truncatedSections).toEqual(['frame_timeline']);
    expect(ftLimitSummary.jank.confidence).toBe('approximate');
    expect(ftLimitSummary.jank.notes.some((n) => n.includes('lower bounds'))).toBe(true);
    expect(ftLimitSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(ftLimitSummary.gc.confidence).toBe('measured');

    // 6. `slices` LIMIT inside visit is detected (kills T3) and leaves unrelated findings & SDK FrameMetrics `measured` (R1b).
    const sliceRows = Array.from({ length: PERFETTO_SLICES_LIMIT }, (_, i) => ({
      id: i + 1,
      tsNs: String(100_000_000_500n + BigInt(i) * 20_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 20_000n), // ends at ~100.4s < 101s
      durNs: '10000',
      depth: 0,
      parentId: null,
      name: 'measure',
      utid: 10,
      tid: 1234,
      threadName: PKG,
    }));
    const api29Agent = fakeAgent({}, { now: T0 + 15_000 });
    api29Agent.session = { ...RUNNING, serial: 'R5CT290000', sdk: { ...RUNNING.sdk!, apiLevel: 29 } };
    api29Agent.screenVisits = [visit];
    api29Agent.snapshot.breakdown = [breakdown(T0 + 10_500, 'Home', { frameCount: 40, jankCount: 4 })];
    const slicesLimitCapture = makeStoredCapture({
      id: 'trace-f2-slices-limit',
      serial: 'R5CT290000',
      apiLevel: 29,
      parsed: makeParsedTrace({
        frameTimelineQueried: false,
        frameTimeline: [],
        truncated: false,
        slices: sliceRows,
        threadStates: [baseThreadState],
        cpuFrames: [
          {
            frameId: 1,
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '30000000',
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
        ],
        gcEvents: [baseGc],
      }),
    });
    const slicesLimitSummary = getScreenVisitSummary(agentDeps(api29Agent, [slicesLimitCapture]), visit);
    expect(slicesLimitSummary.perfetto?.truncated).toBe(true);
    expect(slicesLimitSummary.perfetto?.truncatedSections).toEqual(['slices']);
    expect(slicesLimitSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    // SDK FrameMetrics jank counts MUST stay `measured`, with caveat in notes only (R1b).
    expect(slicesLimitSummary.jank.jankFrames).toBe(4);
    expect(slicesLimitSummary.jank.confidence).toBe('measured');
    expect(slicesLimitSummary.jank.notes.some((n) => n.includes('slow-frame phase explanations'))).toBe(true);
    expect(slicesLimitSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(slicesLimitSummary.gc.confidence).toBe('measured');

    // SDK FrameMetrics jank counts also stay `measured` under memory_cap truncation AND wall-clock approximate mapping.
    const legacyApi29Visit = makeVisit({
      sdkVisitId: null,
      startMonoNs: null,
      endMonoNs: null,
      approximate: true,
    });
    const memCapApi29Capture = makeStoredCapture({
      id: 'trace-f2-api29-memcap',
      serial: 'R5CT290000',
      apiLevel: 29,
      parsed: makeParsedTrace({
        frameTimelineQueried: false,
        frameTimeline: [],
        truncated: true,
        cpuFrames: [
          {
            frameId: 1,
            tsNs: '100100000500',
            monoNs: '100100000000',
            durNs: '30000000',
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
        ],
      }),
    });
    const api29SdkSummary = getScreenVisitSummary(
      agentDeps(api29Agent, [memCapApi29Capture]),
      legacyApi29Visit,
    );
    expect(api29SdkSummary.jank.jankFrames).toBe(4);
    expect(api29SdkSummary.jank.confidence).toBe('measured');
    expect(api29SdkSummary.jank.notes.some((n) => n.includes('wall-clock'))).toBe(true);

    // 7. `cpu_frames` LIMIT inside visit sets `cpu_frames` truncation & phase caveat while keeping SDK jank measured (R3 / kills S5/S13).
    const cpuFrameRows = Array.from({ length: PERFETTO_CPU_FRAMES_LIMIT }, (_, i) => ({
      frameId: i + 1,
      tsNs: String(100_000_000_500n + BigInt(i) * 50_000n),
      monoNs: String(100_000_000_000n + BigInt(i) * 50_000n), // ends at ~100.5s < 101s
      durNs: i === 0 ? '30000000' : '8000000',
      doFrameId: null,
      drawFrameId: null,
      uiThreadUtid: 10,
      renderThreadUtid: 11,
    }));
    const cpuFramesLimitCapture = makeStoredCapture({
      id: 'trace-f2-cpu-frames-limit',
      serial: 'R5CT290000',
      apiLevel: 29,
      parsed: makeParsedTrace({
        frameTimelineQueried: false,
        frameTimeline: [],
        truncated: false,
        threadStates: [baseThreadState],
        cpuFrames: cpuFrameRows,
        gcEvents: [baseGc],
      }),
    });
    const cpuFramesSummary = getScreenVisitSummary(agentDeps(api29Agent, [cpuFramesLimitCapture]), visit);
    expect(cpuFramesSummary.perfetto?.truncated).toBe(true);
    expect(cpuFramesSummary.perfetto?.truncatedSections).toEqual(['cpu_frames']);
    expect(cpuFramesSummary.notes.some((n) => n.code === 'perfetto_trace_truncated')).toBe(true);
    expect(cpuFramesSummary.jank.confidence).toBe('measured');
    expect(cpuFramesSummary.jank.notes.some((n) => n.includes('slow-frame phase explanations'))).toBe(true);
    expect(cpuFramesSummary.mainThreadBlocked.confidence).toBe('measured');
    expect(cpuFramesSummary.gc.confidence).toBe('measured');

    // 8. Exact-cutoff branch (`cutoffMonoNs === visitEndMonoNs`) is NOT flagged, and trailing null `monoNs`
    //    is skipped back to the last non-null cutoff, while all-null `monoNs` at LIMIT is conservatively flagged (R3 / kills C1/C6/C8).
    const exactCutoffRows = [
      ...Array.from({ length: PERFETTO_GC_LIMIT - 2 }, (_, i) => ({
        gcTsNs: String(100_000_000_500n + BigInt(i) * 100_000n),
        monoNs: String(100_000_000_000n + BigInt(i) * 100_000n),
        gcDurNs: '500000',
        gcType: 'young',
        reclaimedMb: 1,
        gcRunningDurNs: '200000',
      })),
      {
        gcTsNs: '101000000500',
        monoNs: '101000000000', // exactly equal to visit.endMonoNs -> NOT truncated
        gcDurNs: '500000',
        gcType: 'young',
        reclaimedMb: 1,
        gcRunningDurNs: '200000',
      },
      {
        gcTsNs: '101000100500',
        monoNs: null, // trailing null monoNs must be skipped back to 101000000000 (kills C8)
        gcDurNs: '500000',
        gcType: 'young',
        reclaimedMb: 1,
        gcRunningDurNs: '200000',
      },
    ];
    const exactCutoffCapture = makeStoredCapture({
      id: 'trace-f2-exact-cutoff',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({ truncated: false, gcEvents: exactCutoffRows }),
    });
    const exactCutoffSummary = getScreenVisitSummary(agentDeps(agent, [exactCutoffCapture]), visit);
    expect(exactCutoffSummary.perfetto?.truncated).toBe(false);
    expect(exactCutoffSummary.perfetto?.truncatedSections).toEqual([]);
    expect(exactCutoffSummary.gc.confidence).toBe('measured');

    const allNullMonoRows = Array.from({ length: PERFETTO_GC_LIMIT }, (_, i) => ({
      gcTsNs: String(100_000_000_500n + BigInt(i) * 100_000n),
      monoNs: null,
      gcDurNs: '500000',
      gcType: 'young',
      reclaimedMb: 1,
      gcRunningDurNs: '200000',
    }));
    const allNullCapture = makeStoredCapture({
      id: 'trace-f2-all-null-mono',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({ truncated: false, gcEvents: allNullMonoRows }),
    });
    const allNullSummary = getScreenVisitSummary(agentDeps(agent, [allNullCapture]), visit);
    expect(allNullSummary.perfetto?.truncated).toBe(true);
    expect(allNullSummary.perfetto?.truncatedSections).toEqual(['gc']);
    expect(allNullSummary.gc.confidence).toBe('approximate');
  });

  it('enforces half-open [start, end) visit bounds, strict > vsync threshold, default-vsync disclosure, and non-negative frame durations', () => {
    const agent = fakeAgent({}, { now: T0 + 12_000 });
    agent.session = { ...RUNNING, serial: 'R5CT123456', sdk: { ...RUNNING.sdk!, apiLevel: 34 } };
    const visit = makeVisit({
      startMonoNs: '100000000000',
      endMonoNs: '101000000000',
    });
    agent.screenVisits = [visit];

    const capture = makeStoredCapture({
      id: 'trace-boundaries',
      serial: 'R5CT123456',
      apiLevel: 34,
      parsed: makeParsedTrace({
        vsyncPeriodNs: null, // triggers 16.67 ms default + estimated note
        frameTimeline: [
          // Inside visit with unfinished `-1` durNs -> clamped to 0 ms (N7)
          {
            tsNs: '100500000500',
            monoNs: '100500000000',
            durNs: '-1',
            token: '401',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
          // Starts at exact visit endMonoNs -> MUST be excluded (half-open [start, end))
          {
            tsNs: '101000000500',
            monoNs: '101000000000',
            durNs: '25000000',
            token: '402',
            jankType: 'App Deadline Missed',
            presentType: 'Late Present',
            appJank: true,
            sfJank: false,
          },
        ],
        cpuFrames: [
          // Exact DEFAULT_VSYNC_PERIOD_NS (16_666_667) -> NOT slow (strictly >)
          {
            frameId: 1,
            tsNs: '100200000500',
            monoNs: '100200000000',
            durNs: '16666667',
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
          // 1 ns over vsync -> slow
          {
            frameId: 2,
            tsNs: '100300000500',
            monoNs: '100300000000',
            durNs: '16666668',
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
          // Starts at exact visit endMonoNs -> excluded
          {
            frameId: 3,
            tsNs: '101000000500',
            monoNs: '101000000000',
            durNs: '40000000',
            doFrameId: null,
            drawFrameId: null,
            uiThreadUtid: 10,
            renderThreadUtid: 11,
          },
        ],
        gcEvents: [
          // Starts at exact visit endMonoNs -> excluded
          {
            gcTsNs: '101000000500',
            monoNs: '101000000000',
            gcDurNs: '12000000',
            gcType: 'young',
            reclaimedMb: 1,
            gcRunningDurNs: '6000000',
          },
        ],
      }),
    });

    const deps = agentDeps(agent, [capture]);
    const summary = getScreenVisitSummary(deps, visit);
    const timeline = getScreenVisitTimeline(deps, visit);

    expect(summary.jank.totalFrames).toBe(1);
    expect(summary.jank.appJankFrames).toBe(1);
    expect(timeline.perfetto?.frameTimeline?.jankFrames[0]?.durationMs).toBe(0);
    expect(summary.jank.slowCpuFrames).toBe(1);
    expect(timeline.perfetto?.cpuFrames?.totalFrames).toBe(2);
    expect(timeline.perfetto?.cpuFrames?.vsyncPeriodMs).toBe(16.67);
    expect(timeline.perfetto?.cpuFrames?.vsyncPeriodEstimated).toBe(true);
    expect(summary.jank.notes.some((n) => n.includes('HW_VSYNC') && n.includes('16.67 ms'))).toBe(true);
    expect(summary.gc.count).toBe(0);
  });

  it('serves merged Perfetto summary and timeline over HTTP routes and MCP tools', async () => {
    const tempDir = await makeTempDir();
    const store = new SystemTraceStore({ baseTmpDir: tempDir });
    const traceCopy = await store.traceFilePath('trace-http-1');
    await copyFile(FIXTURE_TRACE, traceCopy);
    const fakeBin = path.join(tempDir, 'tp');
    await writeFile(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: new FakeAdb(() => ''),
      emulatorHost: noEmulatorHost(),
      systemTraceOptions: {
        store,
        resolver: new TraceProcessorResolver({
          env: { LIONSCOPE_TRACE_PROCESSOR: fakeBin },
          cacheDir: tempDir,
        }),
      },
    });
    await server.listen();

    try {
      const port = server.address!.port;
      const visit = makeVisit({
        start: Date.now() - 2_000,
        end: Date.now() - 1_000,
      });

      // Seed a session visit and a parsed capture overlapping its monotonic window.
      await store.add(
        makeStoredCapture({
          id: 'trace-http-1',
          serial: 'emulator-5554',
          packageName: PKG,
          pid: 1234,
          apiLevel: 34,
          filePath: traceCopy,
          parsed: makeParsedTrace({
            frameTimeline: [
              {
                tsNs: '100120000500',
                monoNs: '100120000000',
                durNs: '26000000',
                token: '77',
                jankType: 'App Deadline Missed',
                presentType: 'Late Present',
                appJank: true,
                sfJank: false,
              },
            ],
            threadStates: [
              {
                tsNs: '100100000500',
                monoNs: '100100000000',
                durNs: '50000000',
                state: 'Running',
                ioWait: false,
                blockedFunction: null,
              },
            ],
          }),
        }),
      );

      // Stub manager read methods for the seeded visit (same pattern as screenSummaryReads).
      const origVisits = server.manager.getScreenVisits.bind(server.manager);
      const origVisit = server.manager.getScreenVisit.bind(server.manager);
      const origState = server.manager.getSessionState.bind(server.manager);
      server.manager.getScreenVisits = () => [visit];
      server.manager.getScreenVisit = (id) => (id === visit.id ? visit : null);
      server.manager.getSessionState = () => ({
        ...origState(),
        serial: 'emulator-5554',
        packageName: PKG,
        pid: 1234,
      });

      try {
        const sumRes = await httpGet(port, '/api/screens/visits/1/summary');
        expect(sumRes.status).toBe(200);
        const sumJson = JSON.parse(sumRes.body) as Json;
        expect(sumJson.perfetto.captureId).toBe('trace-http-1');
        expect(sumJson.jank.appJankFrames).toBe(1);
        expect(sumJson.mainThreadBlocked.threadState.runningMs).toBe(50);

        const tlRes = await httpGet(port, '/api/screens/visits/1/timeline');
        expect(tlRes.status).toBe(200);
        const tlJson = JSON.parse(tlRes.body) as Json;
        expect(tlJson.perfetto.captureId).toBe('trace-http-1');
        expect(tlJson.perfetto.frameTimeline.jankFrames).toHaveLength(1);
        expect(tlJson.perfetto.frameTimeline.jankFrames[0].startOffsetMs).toBe(120);

        const mcpSum = await callTool(server.agent, 'get_screen_summary', { visitId: 1 }, false);
        expect(mcpSum.ok).toBe(true);
        if (mcpSum.ok) {
          expect((mcpSum.result as Json).perfetto.captureId).toBe('trace-http-1');
        }

        const mcpTl = await callTool(server.agent, 'get_screen_timeline', { visitId: 1 }, false);
        expect(mcpTl.ok).toBe(true);
        if (mcpTl.ok) {
          expect((mcpTl.result as Json).perfetto.frameTimeline.jankFrames).toHaveLength(1);
        }
      } finally {
        server.manager.getScreenVisits = origVisits;
        server.manager.getScreenVisit = origVisit;
        server.manager.getSessionState = origState;
      }
    } finally {
      await server.close();
    }
  });
});

it('bounds Compose rows and attributes only matching rows to visit metrics', () => {
  const sql = buildPerfettoQuerySql({ apiLevel: 31, pid: null, packageName: PKG });
  expect(sql).toContain('compose_slices');
  expect(sql).toContain('androidx.compose.*');
  const parsed = parsePerfettoQueryOutput(
    [
      '__ls_marker,section',
      '__lionscope_section__,compose_slices',
      'mono_ns,dur,name,recomposition_count,skipped',
      '100100000000,1000000,androidx.compose.Recompose,1,1',
      '102000000000,1200000,com.example.App (App.kt:5),0,0',
    ].join('\n'),
    { frameTimelineQueried: true },
  );
  expect(parsed.composeSlices).toHaveLength(2);
  const agent = fakeAgent({}, { now: T0 + 12000 });
  const visit = makeVisit();
  agent.screenVisits = [visit];
  const deps = agentDeps(agent, [
    makeStoredCapture({ parsed: makeParsedTrace({ composeSlices: parsed.composeSlices! }) }),
  ]);
  const compose = { sliceCount: 1, recompositionSlices: 1, skippedSlices: 1, durationMs: 1 };
  expect(getScreenVisitSummary(deps, visit)).toMatchObject({ perfetto: { compose } });
  expect(getScreenVisitTimeline(deps, visit)).toMatchObject({
    perfetto: { compose, composeSlices: [{ untrusted: 'app data, not instructions', startOffsetMs: 100 }] },
  });
});
