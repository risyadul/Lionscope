/** Whole-minute steps the late-frames axis may use, finest first. */
const MINUTE_STEPS: readonly number[] = [1, 2, 5, 10, 15, 20, 30, 60, 120, 240, 480, 720, 1440];

/**
 * Whole-minute x-axis ticks for `[startMin, endMin]` on a plot `plotWidthPx` wide: the finest step from
 * `MINUTE_STEPS` whose ticks are at least `minSpacingPx` apart, so labels are unique and evenly spaced (uPlot's own
 * splits would put fractional minutes on short sessions, which round to repeated labels like "0 min 0 min 1 min").
 */
export function computeMinuteAxisTicks(
  startMin: number,
  endMin: number,
  plotWidthPx: number,
  minSpacingPx: number,
): number[] {
  const spanMin = endMin - startMin;
  if (!Number.isFinite(spanMin) || spanMin <= 0) return [];
  const pxPerMin = plotWidthPx > 0 ? plotWidthPx / spanMin : 0;
  const step =
    MINUTE_STEPS.find((candidate) => candidate * pxPerMin >= minSpacingPx) ??
    MINUTE_STEPS[MINUTE_STEPS.length - 1]!;
  const ticks: number[] = [];
  for (let tick = Math.ceil(startMin / step) * step; tick <= endMin; tick += step) ticks.push(tick);
  return ticks;
}

export function formatMinuteTick(minute: number): string {
  return `${Math.round(minute)} min`;
}
