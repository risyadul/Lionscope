import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  analyzeRecordedSession,
  type RecordedBucketRecord,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { cleanup, render } from '@testing-library/react';
import type uPlot from 'uplot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimelineChart } from '../src/reports/pages/overview/TimelineChart.tsx';
import { REPORTS_PALETTE_LIGHT } from '../src/reports/styles/paletteTokens.ts';
import { plots, resetPlots } from './uplotMock.ts';

vi.mock('uplot', () => import('./uplotMock.ts'));

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  resetPlots();
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({}) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function buildSession(minutes: number): RecordedSessionV1 {
  const durationMs = Math.round(minutes * 60_000);
  const bucketCount = Math.max(1, Math.ceil(minutes));
  const buckets: RecordedBucketRecord[] = Array.from({ length: bucketCount }, (_, i) => ({
    type: 'bucket',
    atMs: i * 60_000 + 10_000,
    frames: { total: 600, late: 3, frozen: 0 },
    cpuPercent: { mean: 12, max: 20 },
    memoryPssKbMax: 150_000,
    stallCount: 0,
    screen: null,
  }));
  const visits: RecordedVisitRecord[] = [
    {
      type: 'visit',
      visitId: 1,
      screenKey: 'activity:com.example.notes.HomeActivity:Home',
      label: 'Home',
      enterMs: Math.min(5_000, Math.max(100, durationMs - 500)),
      exitMs: Math.min(6_800, durationMs),
      timeToReadyMs: 1_800,
      timeToReadyConfidence: 'measured',
      durationMs: 1_800,
      ongoing: false,
      frames: { total: 60, late: 2, frozen: 0 },
      stalls: { count: 0, blockedMs: 0 },
      breakdown: {},
    },
  ];
  return {
    header: {
      type: 'header',
      id: `ses_${minutes}`,
      schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
      startedAt: 1_765_700_000_000,
      endedAt: 1_765_700_000_000 + durationMs,
      status: 'complete',
      title: 'Axis test',
      kept: false,
      app: {
        packageName: 'com.example.notes',
        versionName: '1.0.0',
        versionCode: 100,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
      device: {
        model: 'Pixel 8',
        apiLevel: 35,
        emulator: true,
        renderer: 'host',
        refreshRateHz: 60,
        cores: 8,
      },
      network: { type: 'wifi', mocksActive: false },
      privacy: { storageRead: true, networkBodies: true },
    },
    visits,
    startups: [],
    buckets,
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

function renderedClockLabels(minutes: number, plotWidthPx: number): string[] {
  const analysis = analyzeRecordedSession(buildSession(minutes));
  const totalEndMs = Math.max(analysis.metadata.durationMs, Math.ceil(minutes) * 60_000);
  render(
    <TimelineChart
      analysis={analysis}
      range={{
        id: 'whole',
        label: 'Whole session',
        startMs: 0,
        endMs: totalEndMs,
        timedCount: 1,
        totalCount: 1,
        isSubset: false,
      }}
      filter={{ screenKey: 'all', status: 'all' }}
      highlightedScreenKey={null}
      highlightedScreenLabel={null}
      resolvedTheme="light"
      onOpenScreen={() => {}}
    />,
  );
  // Two plots mount: visits top plot and late-frames bottom plot sharing the exact same x-axis.
  expect(plots).toHaveLength(2);
  const lateOpts = plots[1]!.opts as unknown as uPlot.Options;
  const xAxis = lateOpts.axes![0]!;
  const u = { bbox: { width: plotWidthPx, height: 100, left: 0, top: 0 } } as unknown as uPlot;
  const splitsFn = xAxis.splits as (self: uPlot, axisIdx: number, min: number, max: number) => number[];
  const valuesFn = xAxis.values as (self: uPlot, splits: number[], axisIdx: number) => string[];
  const splits = splitsFn(u, 0, 0, totalEndMs / 1_000);
  return valuesFn(u, splits, 0);
}

describe('Overview dual-plot uPlot axes and threshold hooks', () => {
  it.each([
    [
      'a 42 s session',
      0.7,
      [
        '0:00',
        '0:05',
        '0:10',
        '0:15',
        '0:20',
        '0:25',
        '0:30',
        '0:35',
        '0:40',
        '0:45',
        '0:50',
        '0:55',
        '1:00',
      ],
    ],
    [
      'a 3.5 min session',
      3.5,
      [
        '0:00',
        '0:15',
        '0:30',
        '0:45',
        '1:00',
        '1:15',
        '1:30',
        '1:45',
        '2:00',
        '2:15',
        '2:30',
        '2:45',
        '3:00',
        '3:15',
        '3:30',
        '3:45',
        '4:00',
      ],
    ],
  ])('labels %s with unique m:ss timestamps on the shared time axis', (_name, minutes, expected) => {
    const labels = renderedClockLabels(minutes, 1_100);
    expect(labels).toEqual(expected);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('keeps 30 min labels unique and evenly spaced on a narrow plot', () => {
    const labels = renderedClockLabels(30, 300);
    expect(labels).toEqual(['0:00', '10:00', '20:00', '30:00']);
  });

  it('draws slowZone in drawClear and dashed 1.0 s / 1.5 s threshold lines in drawAxes after grid filtering', () => {
    const mockCtx = () => {
      const fills: string[] = [];
      const strokes: Array<{ strokeStyle: string | CanvasGradient | CanvasPattern; y: number }> = [];
      let lastMoveY = 0;
      const ctx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        fillRect: vi.fn(() => {
          fills.push(String(ctx.fillStyle));
        }),
        setLineDash: vi.fn(),
        moveTo: vi.fn((_x: number, y: number) => {
          lastMoveY = y;
        }),
        lineTo: vi.fn(),
        stroke: vi.fn(() => {
          strokes.push({ strokeStyle: ctx.strokeStyle, y: lastMoveY });
        }),
      };
      return { ctx, fills, strokes };
    };

    const analysis = analyzeRecordedSession(buildSession(5));
    render(
      <TimelineChart
        analysis={analysis}
        range={{
          id: 'whole',
          label: 'Whole session',
          startMs: 0,
          endMs: 300_000,
          timedCount: 1,
          totalCount: 1,
          isSubset: false,
        }}
        filter={{ screenKey: 'all', status: 'all' }}
        highlightedScreenKey={null}
        highlightedScreenLabel={null}
        resolvedTheme="light"
        onOpenScreen={() => {}}
      />,
    );

    const visitsOpts = plots[0]!.opts as unknown as uPlot.Options;
    const clearPass = mockCtx();
    const fakeUClear = {
      ctx: clearPass.ctx,
      bbox: { left: 48, top: 10, width: 400, height: 180 },
      valToPos: (val: number) => 10 + ((2.5 - val) / 2.5) * 180,
    } as unknown as uPlot;
    visitsOpts.hooks?.drawClear?.[0]?.(fakeUClear);
    expect(clearPass.fills).toEqual([REPORTS_PALETTE_LIGHT['slow-zone']]);
    expect(clearPass.strokes).toEqual([]);

    const axesPass = mockCtx();
    const fakeUAxes = {
      ctx: axesPass.ctx,
      bbox: { left: 48, top: 10, width: 400, height: 180 },
      valToPos: (val: number) => 10 + ((2.5 - val) / 2.5) * 180,
    } as unknown as uPlot;
    visitsOpts.hooks?.drawAxes?.[0]?.(fakeUAxes);
    expect(axesPass.ctx.setLineDash).toHaveBeenCalledTimes(1);
    expect(axesPass.strokes).toEqual([
      { strokeStyle: REPORTS_PALETTE_LIGHT.mid, y: 118.5 },
      { strokeStyle: REPORTS_PALETTE_LIGHT.slow, y: 82.5 },
    ]);

    const yGridFilter = visitsOpts.axes?.[1]?.grid?.filter;
    expect(yGridFilter).toBeTypeOf('function');
    expect(yGridFilter!(fakeUAxes, [0, 0.5, 1, 1.5, 2, 2.5], 1, 36, 1)).toEqual([0, 0.5, null, null, 2, 2.5]);
  });
});
