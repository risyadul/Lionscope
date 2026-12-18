import {
  MINUTE_MS,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatReadyTimePlain,
  type LateFrameMinuteBucket,
  type SessionReportAnalysis,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import type { ResolvedReportsTheme } from '../../lib/theme.ts';
import { REPORTS_PALETTE_DARK, REPORTS_PALETTE_LIGHT } from '../../styles/paletteTokens.ts';

const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const CLUSTER_GAP_MS = 2 * MINUTE_MS;
const CLUSTER_SNAP_MS = 30_000;
const CLUSTER_TRAILING_MS = 5_000;
const AXIS_STEPS_SEC: readonly number[] = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_200, 1_800, 3_600];
const LABEL_CHAR_PX = 7.2;
const LABEL_GAP_PX = 14;
const LABEL_HEIGHT_PX = 15;
const MAX_WHOLE_LABELS = 6;
const MAX_ZOOMED_LABELS = 8;
const DENSE_POINT_BOX_LIMIT = 250;

export interface TimelineRange {
  readonly id: string;
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly timedCount: number;
  readonly totalCount: number;
  readonly isSubset: boolean;
}

export type TimelineStatusFilter = 'all' | 'slow' | 'a_bit_slow' | 'ok';

export interface TimelineFilter {
  readonly screenKey: string;
  readonly status: TimelineStatusFilter;
}

export interface ProjectedVisit {
  readonly visit: VisitTimelinePoint;
  readonly x: number;
  readonly y: number;
  readonly isMatch: boolean;
}

export interface TimelinePointLabel {
  readonly visitId: number;
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly anchor: 'start' | 'end';
  readonly isSlowest: boolean;
}

export interface TimelinePaletteTokens {
  readonly panel: string;
  readonly slow: string;
  readonly mid: string;
  readonly ok: string;
  readonly slowZone: string;
  readonly grid: string;
  readonly divider: string;
  readonly controlLine: string;
  readonly inkStrong: string;
  readonly ink: string;
  readonly inkMuted: string;
  readonly data1: string;
  readonly data2: string;
  readonly fontUi: string;
}

/** Formats session-relative offset as `m:ss` (e.g. `0:00`, `5:30`, `12:00`). */
export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1_000));
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

function readVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (!styles) return fallback;
  const val = styles.getPropertyValue(name).trim();
  return val.length > 0 ? val : fallback;
}

/** Reads R10/R11 CSS custom properties for canvas drawing, with verified fallback palette. */
export function readTimelinePaletteTokens(
  element: HTMLElement | null,
  resolvedTheme: ResolvedReportsTheme,
): TimelinePaletteTokens {
  const p = resolvedTheme === 'dark' ? REPORTS_PALETTE_DARK : REPORTS_PALETTE_LIGHT;
  const styles =
    element && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(element)
      : null;

  return {
    panel: readVar(styles, '--panel', p.panel),
    slow: readVar(styles, '--slow', p.slow),
    mid: readVar(styles, '--mid', p.mid),
    ok: readVar(styles, '--ok', p.ok),
    slowZone: readVar(styles, '--slow-zone', p['slow-zone']),
    grid: readVar(styles, '--grid', p.grid),
    divider: readVar(styles, '--divider', p.divider),
    controlLine: readVar(styles, '--control-line', p['control-line']),
    inkStrong: readVar(styles, '--ink-strong', p['ink-strong']),
    ink: readVar(styles, '--ink', p.ink),
    inkMuted: readVar(styles, '--ink-muted', p['ink-muted']),
    data1: readVar(styles, '--data-1', p['data-1']),
    data2: readVar(styles, '--data-2', p['data-2']),
    fontUi: readVar(styles, '--font-ui', "'IBM Plex Sans', system-ui, sans-serif"),
  };
}

function countVisitsInRange(
  visits: readonly VisitTimelinePoint[],
  startMs: number,
  endMs: number,
): { timedCount: number; totalCount: number } {
  let timedCount = 0;
  let totalCount = 0;
  for (const visit of visits) {
    if (visit.enterMs < startMs || visit.enterMs > endMs) continue;
    totalCount += 1;
    if (visit.timeToReadyMs !== null) timedCount += 1;
  }
  return { timedCount, totalCount };
}

/**
 * Builds named time ranges for the Overview timeline in a single O(N) pass:
 * `Whole session`, followed by activity clusters (when 2–4 distinct bursts exist) or `First 5 min` / `Last 5 min`
 * for continuous sessions longer than 5 minutes.
 */
export function buildNamedTimeRanges(analysis: SessionReportAnalysis): TimelineRange[] {
  const visits = analysis.visitTimeline;
  let maxEnterMs = 0;
  let totalTimed = 0;
  for (const visit of visits) {
    if (visit.enterMs > maxEnterMs) maxEnterMs = visit.enterMs;
    if (visit.timeToReadyMs !== null) totalTimed += 1;
  }
  let maxBucketEndMs = 0;
  for (const bucket of analysis.lateFramesByMinute) {
    const end = (bucket.minuteIndex + 1) * MINUTE_MS;
    if (end > maxBucketEndMs) maxBucketEndMs = end;
  }
  const rawMaxMs = Math.max(analysis.metadata.durationMs, maxEnterMs, maxBucketEndMs);
  const totalEndMs = rawMaxMs > 0 ? rawMaxMs : MINUTE_MS;

  const ranges: TimelineRange[] = [
    {
      id: 'whole',
      label: 'Whole session',
      startMs: 0,
      endMs: totalEndMs,
      timedCount: totalTimed,
      totalCount: visits.length,
      isSubset: false,
    },
  ];

  // Detect bursts separated by > 2 minutes of inactivity.
  const rawClusters: Array<{ startMs: number; endMs: number }> = [];
  let clusterStartMs = 0;
  let prevEnterMs = -1;
  for (const visit of visits) {
    if (prevEnterMs < 0) {
      clusterStartMs = visit.enterMs;
    } else if (visit.enterMs - prevEnterMs > CLUSTER_GAP_MS) {
      rawClusters.push({ startMs: clusterStartMs, endMs: prevEnterMs });
      clusterStartMs = visit.enterMs;
    }
    prevEnterMs = visit.enterMs;
  }
  if (prevEnterMs >= 0) {
    rawClusters.push({ startMs: clusterStartMs, endMs: prevEnterMs });
  }

  if (rawClusters.length >= 2 && rawClusters.length <= 4) {
    const merged: Array<{ startMs: number; endMs: number }> = [];
    for (const raw of rawClusters) {
      const snappedStart = Math.floor(raw.startMs / CLUSTER_SNAP_MS) * CLUSTER_SNAP_MS;
      const snappedEnd = Math.min(
        totalEndMs,
        Math.max(
          snappedStart + CLUSTER_SNAP_MS,
          Math.ceil((raw.endMs + CLUSTER_TRAILING_MS) / CLUSTER_SNAP_MS) * CLUSTER_SNAP_MS,
        ),
      );
      const prev = merged.at(-1);
      if (prev && snappedStart <= prev.endMs) {
        prev.endMs = Math.max(prev.endMs, snappedEnd);
      } else {
        merged.push({ startMs: snappedStart, endMs: snappedEnd });
      }
    }
    if (merged.length >= 2) {
      merged.forEach((cluster, index) => {
        const counts = countVisitsInRange(visits, cluster.startMs, cluster.endMs);
        ranges.push({
          id: `cluster-${index}`,
          label: `${formatClock(cluster.startMs)} to ${formatClock(cluster.endMs)}`,
          startMs: cluster.startMs,
          endMs: cluster.endMs,
          timedCount: counts.timedCount,
          totalCount: counts.totalCount,
          isSubset: true,
        });
      });
      return ranges;
    }
  }

  if (totalEndMs > FIVE_MINUTES_MS) {
    const firstCounts = countVisitsInRange(visits, 0, FIVE_MINUTES_MS);
    ranges.push({
      id: 'first_5m',
      label: 'First 5 min',
      startMs: 0,
      endMs: FIVE_MINUTES_MS,
      timedCount: firstCounts.timedCount,
      totalCount: firstCounts.totalCount,
      isSubset: true,
    });
    const lastStartMs = Math.max(0, totalEndMs - FIVE_MINUTES_MS);
    const lastCounts = countVisitsInRange(visits, lastStartMs, totalEndMs);
    ranges.push({
      id: 'last_5m',
      label: 'Last 5 min',
      startMs: lastStartMs,
      endMs: totalEndMs,
      timedCount: lastCounts.timedCount,
      totalCount: lastCounts.totalCount,
      isSubset: true,
    });
  }

  return ranges;
}

/** Checks whether a timed timeline visit passes the active screen and status filters. */
export function isVisitMatch(visit: VisitTimelinePoint, filter: TimelineFilter): boolean {
  return (
    (filter.screenKey === 'all' || visit.screenKey === filter.screenKey) &&
    (filter.status === 'all' || visit.status === filter.status)
  );
}

/** Computes a round y-axis ceiling (seconds) and tick step that keep 1.0 s and 1.5 s bands clear. */
export function computeTimelineYMaxSec(visits: readonly VisitTimelinePoint[]): {
  yMaxSec: number;
  yStepSec: number;
} {
  let maxMs = 0;
  for (const visit of visits) {
    if (visit.timeToReadyMs !== null && visit.timeToReadyMs > maxMs) maxMs = visit.timeToReadyMs;
  }
  const maxSec = maxMs / 1_000;
  const yStepSec =
    maxSec <= 4.0 ? 0.5 : maxSec <= 10.0 ? 1 : maxSec <= 20.0 ? 2 : Math.max(5, Math.ceil(maxSec / 5));
  const padded = Math.max(
    maxSec * 1.12,
    TIME_TO_READY_SLOW_THRESHOLD_MS / 1_000 + 0.5,
    TIME_TO_READY_OK_MAX_MS / 1_000 + 1,
  );
  const yMaxSec = Math.max(2.0, Math.ceil(padded / yStepSec) * yStepSec);
  return { yMaxSec, yStepSec };
}

/** Computes a clean integer upper bound for the late-frames-per-minute plot. */
export function computeLateFramesYMax(buckets: readonly LateFrameMinuteBucket[]): number {
  let maxLate = 0;
  for (const bucket of buckets) {
    if (bucket.lateFrames > maxLate) maxLate = bucket.lateFrames;
  }
  if (maxLate <= 10) return Math.max(5, Math.ceil(maxLate / 5) * 5);
  if (maxLate <= 50) return Math.ceil(maxLate / 10) * 10;
  if (maxLate <= 200) return Math.ceil(maxLate / 50) * 50;
  return Math.ceil(maxLate / 100) * 100;
}

/**
 * Evenly spaced x-axis splits in seconds for `[startSec, endSec]` whose `m:ss` labels stay
 * separated by at least `minSpacingPx`.
 */
export function computeTimelineAxisTicksSec(
  startSec: number,
  endSec: number,
  plotWidthPx: number,
  minSpacingPx = 52,
): number[] {
  const spanSec = endSec - startSec;
  if (!Number.isFinite(spanSec) || spanSec <= 0) return [];
  const pxPerSec = plotWidthPx > 0 ? plotWidthPx / spanSec : 0;

  for (const step of AXIS_STEPS_SEC) {
    if (step * pxPerSec < minSpacingPx) continue;
    const first = Math.ceil(startSec / step) * step;
    const ticks: number[] = [];
    for (let tick = first; tick <= endSec + 1e-6; tick += step) {
      ticks.push(Math.round(tick));
    }
    if (ticks.length >= 2) {
      return ticks;
    }
  }

  const startLabel = formatClock(startSec * 1_000);
  const endLabel = formatClock(endSec * 1_000);
  return startLabel === endLabel ? [Math.round(startSec)] : [Math.round(startSec), Math.round(endSec)];
}

/** Binary search returning `[lo, hi)` indices within `[minMs, maxMs]` on `enterMs`-sorted visits. */
export function findNearestVisitRange(
  visits: readonly VisitTimelinePoint[],
  minMs: number,
  maxMs: number,
): [lo: number, hi: number] {
  let lo = 0;
  let hi = visits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (visits[mid]!.enterMs < minMs) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = visits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (visits[mid]!.enterMs <= maxMs) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo];
}

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const boxesOverlap = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * Places non-overlapping labels for slow visits (1 per screen in Whole view, up to 8 zoomed),
 * preserving `~` prefixes when estimated and staying O(1) on label boxes when plotting 10,000 points.
 */
export function placeSlowVisitLabels(
  points: readonly ProjectedVisit[],
  plotLeft: number,
  plotRight: number,
  isZoomed: boolean,
  slowestVisitId: number | null,
  plotTop = 10,
  plotBottom = 212,
  measureTextWidth?: (text: string, isSlowest: boolean) => number,
): TimelinePointLabel[] {
  const candidates: ProjectedVisit[] = [];
  for (const point of points) {
    if (point.isMatch && point.visit.status === 'slow' && point.visit.timeToReadyMs !== null) {
      candidates.push(point);
    }
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => (b.visit.timeToReadyMs ?? 0) - (a.visit.timeToReadyMs ?? 0));

  const chosen: ProjectedVisit[] = [];
  if (isZoomed) {
    for (let i = 0; i < candidates.length && chosen.length < MAX_ZOOMED_LABELS; i += 1) {
      chosen.push(candidates[i]!);
    }
  } else {
    const seenScreens = new Set<string>();
    for (const candidate of candidates) {
      if (seenScreens.has(candidate.visit.screenKey)) continue;
      seenScreens.add(candidate.visit.screenKey);
      chosen.push(candidate);
      if (chosen.length >= MAX_WHOLE_LABELS) break;
    }
  }

  const taken: Box[] =
    points.length <= DENSE_POINT_BOX_LIMIT
      ? points.map((p) => ({ left: p.x - 6, right: p.x + 6, top: p.y - 6, bottom: p.y + 6 }))
      : [];

  const labels: TimelinePointLabel[] = [];
  for (const { visit, x, y } of chosen) {
    const isSlowest = visit.visitId === slowestVisitId;
    const text = `${visit.label} ${formatReadyTimePlain(visit.timeToReadyMs, visit.evidence === 'SUSPECTED')}`;
    const width = Math.max(
      text.length * 4,
      measureTextWidth ? measureTextWidth(text, isSlowest) : text.length * LABEL_CHAR_PX,
    );
    const gap = isSlowest ? LABEL_GAP_PX + 4 : LABEL_GAP_PX;
    const horizontalOptions = [
      { anchor: 'start' as const, left: x + gap, labelY: y },
      { anchor: 'end' as const, left: x - gap - width, labelY: y },
    ];
    let placed = false;
    for (const { anchor, left, labelY } of horizontalOptions) {
      const box: Box = {
        left,
        right: left + width,
        top: labelY - LABEL_HEIGHT_PX / 2,
        bottom: labelY + LABEL_HEIGHT_PX / 2,
      };
      if (
        box.left < plotLeft + 2 ||
        box.right > plotRight - 2 ||
        taken.some((other) => boxesOverlap(other, box))
      ) {
        continue;
      }
      labels.push({
        visitId: visit.visitId,
        text,
        x: anchor === 'start' ? left : left + width,
        y: labelY,
        anchor,
        isSlowest,
      });
      taken.push(box);
      placed = true;
      break;
    }

    if (!placed && isSlowest) {
      const verticalOffset = LABEL_HEIGHT_PX + 7;
      const centeredLeft = Math.max(plotLeft + 4, Math.min(x - width / 2, plotRight - width - 4));
      for (const labelY of [y - verticalOffset, y + verticalOffset]) {
        const box: Box = {
          left: centeredLeft,
          right: centeredLeft + width,
          top: labelY - LABEL_HEIGHT_PX / 2,
          bottom: labelY + LABEL_HEIGHT_PX / 2,
        };
        if (
          box.top < plotTop + 2 ||
          box.bottom > plotBottom - 2 ||
          box.left < plotLeft + 2 ||
          box.right > plotRight - 2 ||
          taken.some((other) => boxesOverlap(other, box))
        ) {
          continue;
        }
        labels.push({
          visitId: visit.visitId,
          text,
          x: centeredLeft,
          y: labelY,
          anchor: 'start',
          isSlowest,
        });
        taken.push(box);
        break;
      }
    }
  }

  return labels;
}
