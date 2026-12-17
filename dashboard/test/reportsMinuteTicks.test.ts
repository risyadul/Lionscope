import { describe, expect, it } from 'vitest';
import { computeTimelineAxisTicksSec, formatClock } from '../src/reports/pages/overview/timelineModel.ts';

const MIN_SPACING_PX = 52;

function expectCleanTicks(ticks: readonly number[], startSec: number, endSec: number, widthPx: number) {
  expect(ticks.length).toBeGreaterThanOrEqual(2);
  for (const tick of ticks) {
    expect(tick).toBeGreaterThanOrEqual(startSec);
    expect(tick).toBeLessThanOrEqual(endSec);
  }
  const labels = ticks.map((sec) => formatClock(sec * 1_000));
  expect(new Set(labels).size).toBe(labels.length);
  const steps = ticks.slice(1).map((tick, i) => tick - ticks[i]!);
  expect(new Set(steps).size).toBe(1);
  expect((steps[0]! / (endSec - startSec)) * widthPx).toBeGreaterThanOrEqual(MIN_SPACING_PX);
}

describe('Overview timeline x-axis ticks', () => {
  it.each([
    ['42 s session', 0, 42],
    ['3.5 min session', 0, 210],
    ['12 min session', 0, 720],
    ['30 min session', 0, 1_800],
    ['a 2-5 min cluster range', 120, 300],
  ])('gives unique, evenly spaced m:ss ticks for a %s', (_name, startSec, endSec) => {
    for (const widthPx of [1_100, 580, 300]) {
      expectCleanTicks(
        computeTimelineAxisTicksSec(startSec, endSec, widthPx, MIN_SPACING_PX),
        startSec,
        endSec,
        widthPx,
      );
    }
  });

  it('uses finer steps when there is room and coarser steps on narrow plots', () => {
    expect(computeTimelineAxisTicksSec(0, 720, 800, MIN_SPACING_PX)).toEqual([
      0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600, 660, 720,
    ]);
    expect(computeTimelineAxisTicksSec(0, 1_800, 300, MIN_SPACING_PX)).toEqual([0, 600, 1_200, 1_800]);
  });

  it('formats session clock positions as m:ss', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(30_000)).toBe('0:30');
    expect(formatClock(720_000)).toBe('12:00');
    expect(formatClock(7_200_000)).toBe('120:00');
  });
});
