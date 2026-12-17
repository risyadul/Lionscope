import { describe, expect, it } from 'vitest';
import { computeMinuteAxisTicks, formatMinuteTick } from '../src/reports/lib/minuteTicks.ts';

const MIN_SPACING_PX = 64;

function expectCleanTicks(ticks: readonly number[], startMin: number, endMin: number, widthPx: number) {
  expect(ticks.length).toBeGreaterThanOrEqual(2);
  for (const tick of ticks) {
    expect(Number.isInteger(tick)).toBe(true);
    expect(tick).toBeGreaterThanOrEqual(startMin);
    expect(tick).toBeLessThanOrEqual(endMin);
  }
  const labels = ticks.map(formatMinuteTick);
  expect(new Set(labels).size).toBe(labels.length);
  const steps = ticks.slice(1).map((tick, i) => tick - ticks[i]!);
  expect(new Set(steps).size).toBe(1);
  expect((steps[0]! / (endMin - startMin)) * widthPx).toBeGreaterThanOrEqual(MIN_SPACING_PX);
}

describe('Late frames per minute x-axis ticks', () => {
  it.each([
    ['42 s session', 0, 1],
    ['3.5 min session', 0, 4],
    ['30 min session', 0, 30],
    ['a 2-5 min range', 2, 5],
  ])('gives unique, evenly spaced whole minutes for a %s', (_name, startMin, endMin) => {
    for (const widthPx of [1_100, 580, 300]) {
      expectCleanTicks(
        computeMinuteAxisTicks(startMin, endMin, widthPx, MIN_SPACING_PX),
        startMin,
        endMin,
        widthPx,
      );
    }
  });

  it('uses every minute when there is room and a coarser step when there is not', () => {
    expect(computeMinuteAxisTicks(0, 4, 1_100, MIN_SPACING_PX)).toEqual([0, 1, 2, 3, 4]);
    expect(computeMinuteAxisTicks(0, 30, 1_100, MIN_SPACING_PX)).toEqual([
      0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30,
    ]);
    expect(computeMinuteAxisTicks(0, 30, 300, MIN_SPACING_PX)).toEqual([0, 10, 20, 30]);
  });

  it('labels whole minutes', () => {
    expect(formatMinuteTick(0)).toBe('0 min');
    expect(formatMinuteTick(12)).toBe('12 min');
  });
});
