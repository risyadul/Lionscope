import { cleanup, render } from '@testing-library/react';
import type uPlot from 'uplot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LateFrameMinuteBucket } from '@lionscope/protocol/reports';
import { LateFramesChart } from '../src/reports/components/LateFramesChart.tsx';
import type { OverviewLateFramesModel } from '../src/reports/lib/overviewModel.ts';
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

function bucket(minuteIndex: number): LateFrameMinuteBucket {
  return {
    minuteIndex,
    startMs: minuteIndex * 60_000,
    totalFrames: 600,
    lateFrames: 3,
    frozenFrames: 0,
    stallCount: 0,
    lateFramePercent: 0.5,
    activeScreens: [],
    screenOpens: [],
  };
}

/** The chart model for a session of `minutes` (the x range runs to the next whole minute, as Overview builds it). */
function model(minutes: number): OverviewLateFramesModel {
  const xEndMin = Math.max(Math.ceil(minutes), 1);
  return {
    buckets: Array.from({ length: xEndMin }, (_, i) => bucket(i)),
    markers: [],
    annotatedLabel: null,
    xStartMin: 0,
    xEndMin,
    yMax: 5,
    totalLateInWindow: 3 * xEndMin,
    totalFramesInWindow: 600 * xEndMin,
    suspectedText: '',
    windowLabel: null,
    emptyReason: null,
    srSummary: '',
  };
}

/** Renders the chart and returns the x-axis labels its uPlot options would draw on a plot `plotWidthPx` wide. */
function renderedMinuteLabels(minutes: number, plotWidthPx: number): string[] {
  render(<LateFramesChart model={model(minutes)} resolvedTheme="light" />);
  expect(plots).toHaveLength(1);
  const opts = plots[0]!.opts as unknown as uPlot.Options;
  const xAxis = opts.axes![0]!;
  expect(typeof xAxis.splits).toBe('function');
  expect(typeof xAxis.values).toBe('function');
  const u = { bbox: { width: plotWidthPx, height: 100, left: 0, top: 0 } } as unknown as uPlot;
  const splitsFn = xAxis.splits as (self: uPlot, axisIdx: number, min: number, max: number) => number[];
  const valuesFn = xAxis.values as (self: uPlot, splits: number[], axisIdx: number) => string[];
  const { xStartMin, xEndMin } = model(minutes);
  const splits = splitsFn(u, 0, xStartMin, xEndMin);
  return valuesFn(u, splits, 0);
}

describe('Late frames per minute chart x-axis', () => {
  it.each([
    ['a 42 s session', 0.7, ['0 min', '1 min']],
    ['a 3.5 min session', 3.5, ['0 min', '1 min', '2 min', '3 min', '4 min']],
  ])('labels %s with unique whole minutes', (_name, minutes, expected) => {
    const labels = renderedMinuteLabels(minutes, 1_100);
    expect(labels).toEqual(expected);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('keeps 30 min labels unique and evenly spaced on a narrow plot', () => {
    const labels = renderedMinuteLabels(30, 300);
    expect(labels).toEqual(['0 min', '10 min', '20 min', '30 min']);
  });
});
