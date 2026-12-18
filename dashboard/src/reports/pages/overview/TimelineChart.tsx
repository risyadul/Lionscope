import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import {
  MINUTE_MS,
  NOT_AVAILABLE_YET,
  REPORT_STATUS_LABELS,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatAxisTimePlain,
  formatReadyTimePlain,
  type LateFrameMinuteBucket,
  type SessionReportAnalysis,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import { StatusLabel } from '../../console/index.ts';
import { useReportsThemeAttribute } from '../../lib/chartTokens.ts';
import type { ResolvedReportsTheme } from '../../lib/theme.ts';
import {
  computeLateFramesYMax,
  computeTimelineAxisTicksSec,
  computeTimelineYMaxSec,
  findNearestVisitRange,
  formatClock,
  isVisitMatch,
  placeSlowVisitLabels,
  readTimelinePaletteTokens,
  type ProjectedVisit,
  type TimelineFilter,
  type TimelinePaletteTokens,
  type TimelineRange,
} from './timelineModel.ts';
import '../../components/overviewCharts.css';

const VISITS_HEIGHT = 218;
const VISITS_WITH_AXIS_HEIGHT = 242;
const LATE_HEIGHT = 98;
const Y_AXIS_SIZE = 54;
const RIGHT_MARGIN_WIDE = 88;
const RIGHT_MARGIN_NARROW = 24;
const NARROW_WIDTH_PX = 560;
const FALLBACK_WIDTH = 300;
const HIT_RADIUS_PX = 18;
const TOOLTIP_WIDTH_PX = 216;
const OK_SEC = TIME_TO_READY_OK_MAX_MS / 1_000;
const SLOW_SEC = TIME_TO_READY_SLOW_THRESHOLD_MS / 1_000;
const HALO_SKIP_LIMIT = 500;

interface HoverState {
  readonly scope: string;
  readonly atMs: number;
  readonly visit: VisitTimelinePoint | null;
  readonly minute: LateFrameMinuteBucket | null;
  readonly leftPx: number;
  readonly topPx: number;
}

function canRenderCanvas(): boolean {
  if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return typeof canvas.getContext === 'function' && canvas.getContext('2d') !== null;
  } catch {
    return false;
  }
}

function readHostWidth(host: HTMLElement): number {
  const width = Math.floor(host.clientWidth);
  return width > 0 ? Math.max(220, width) : FALLBACK_WIDTH;
}

function buildLinearSplits(maxVal: number, step: number): number[] {
  const splits: number[] = [];
  for (let v = 0; v <= maxVal + 1e-6; v += step) {
    splits.push(Number(v.toFixed(4)));
  }
  return splits;
}

function drawStatusShape(
  ctx: CanvasRenderingContext2D,
  status: VisitTimelinePoint['status'],
  cx: number,
  cy: number,
  radius: number,
  fill: string,
  halo: string | null,
) {
  switch (status) {
    case 'slow': {
      const side = radius * 2;
      if (halo) {
        ctx.fillStyle = halo;
        ctx.fillRect(cx - radius - 1.5, cy - radius - 1.5, side + 3, side + 3);
      }
      ctx.fillStyle = fill;
      ctx.fillRect(cx - radius, cy - radius, side, side);
      break;
    }
    case 'a_bit_slow': {
      const d = radius * 1.18;
      ctx.beginPath();
      ctx.moveTo(cx, cy - d);
      ctx.lineTo(cx + d, cy);
      ctx.lineTo(cx, cy + d);
      ctx.lineTo(cx - d, cy);
      ctx.closePath();
      if (halo) {
        ctx.strokeStyle = halo;
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      ctx.fillStyle = fill;
      ctx.fill();
      break;
    }
    case 'ok': {
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 0.85, 0, Math.PI * 2);
      if (halo) {
        ctx.fillStyle = halo;
        ctx.fill();
      }
      ctx.strokeStyle = fill;
      ctx.lineWidth = Math.max(1.5, radius * 0.42);
      ctx.stroke();
      break;
    }
    default:
      break;
  }
}

function drawZoneLegendInMargin(
  ctx: CanvasRenderingContext2D,
  bbox: { left: number; top: number; width: number; height: number },
  yOk: number,
  ySlow: number,
  tokens: TimelinePaletteTokens,
  px: number,
) {
  if (typeof ctx.fillText !== 'function') return;
  const yTop = bbox.top;
  const yBottom = bbox.top + bbox.height;
  const xGlyph = bbox.left + bbox.width + 14 * px;
  const xText = bbox.left + bbox.width + 24 * px;
  const zones: Array<{ status: VisitTimelinePoint['status']; label: string; y: number; color: string }> = [
    { status: 'slow', label: REPORT_STATUS_LABELS.slow, y: (yTop + ySlow) / 2, color: tokens.slow },
    {
      status: 'a_bit_slow',
      label: REPORT_STATUS_LABELS.a_bit_slow,
      y: (ySlow + yOk) / 2,
      color: tokens.mid,
    },
    { status: 'ok', label: REPORT_STATUS_LABELS.ok, y: (yOk + yBottom) / 2, color: tokens.ok },
  ];

  ctx.save();
  ctx.font = `400 ${12 * px}px ${tokens.fontUi}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const zone of zones) {
    if (zone.y < yTop + 6 * px || zone.y > yBottom - 6 * px) continue;
    drawStatusShape(ctx, zone.status, xGlyph, zone.y, 4 * px, zone.color, null);
    ctx.fillStyle = tokens.inkMuted;
    ctx.fillText(zone.label, xText, zone.y);
  }
  ctx.restore();
}

export interface TimelineChartProps {
  analysis: SessionReportAnalysis;
  range: TimelineRange;
  filter: TimelineFilter;
  highlightedScreenKey: string | null;
  highlightedScreenLabel: string | null;
  resolvedTheme: ResolvedReportsTheme;
  onOpenScreen: (screenKey: string) => void;
}

/**
 * Dual stacked uPlot canvas charts sharing one aligned time axis:
 * every timed visit above and late frames per minute below, with one synchronized cursor.
 */
export function TimelineChart({
  analysis,
  range,
  filter,
  highlightedScreenKey,
  highlightedScreenLabel,
  resolvedTheme,
  onOpenScreen,
}: TimelineChartProps) {
  const syncKey = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const visitsHostRef = useRef<HTMLDivElement | null>(null);
  const lateHostRef = useRef<HTMLDivElement | null>(null);
  const visitsPlotRef = useRef<uPlot | null>(null);
  const latePlotRef = useRef<uPlot | null>(null);
  const filterRef = useRef(filter);
  const highlightedScreenRef = useRef(highlightedScreenKey);
  const activeVisitIdRef = useRef<number | null>(null);
  const onOpenScreenRef = useRef(onOpenScreen);

  const themeAttr = useReportsThemeAttribute();
  const [hostWidth, setHostWidth] = useState(760);
  const [hover, setHover] = useState<HoverState | null>(null);

  const scopeKey = `${analysis.sessionId}:${range.id}:${filter.screenKey}:${filter.status}`;
  const activeHover = hover?.scope === scopeKey ? hover : null;
  const activeVisit = activeHover?.visit ?? null;

  const timedVisits = useMemo(
    () => analysis.visitTimeline.filter((visit) => visit.timeToReadyMs !== null),
    [analysis.visitTimeline],
  );
  const hasTimedVisits = timedVisits.length > 0;
  const hasBuckets = analysis.lateFramesByMinute.length > 0;

  const matchingInRange = useMemo(
    () =>
      timedVisits.filter(
        (visit) =>
          visit.enterMs >= range.startMs && visit.enterMs <= range.endMs && isVisitMatch(visit, filter),
      ),
    [timedVisits, range.startMs, range.endMs, filter],
  );

  const xStartSec = range.startMs / 1_000;
  const xEndSec = Math.max(xStartSec + 1, range.endMs / 1_000);
  const { yMaxSec, yStepSec } = useMemo(() => computeTimelineYMaxSec(timedVisits), [timedVisits]);
  const ySplits = useMemo(() => buildLinearSplits(yMaxSec, yStepSec), [yMaxSec, yStepSec]);
  const lateMax = useMemo(
    () => computeLateFramesYMax(analysis.lateFramesByMinute),
    [analysis.lateFramesByMinute],
  );
  const bucketByMinute = useMemo(
    () => new Map(analysis.lateFramesByMinute.map((bucket) => [bucket.minuteIndex, bucket])),
    [analysis.lateFramesByMinute],
  );

  const isNarrow = hostWidth < NARROW_WIDTH_PX;

  useLayoutEffect(() => {
    filterRef.current = filter;
    highlightedScreenRef.current = highlightedScreenKey;
    onOpenScreenRef.current = onOpenScreen;
  }, [filter, highlightedScreenKey, onOpenScreen]);

  useLayoutEffect(() => {
    activeVisitIdRef.current = activeVisit?.visitId ?? null;
    visitsPlotRef.current?.redraw(false, true);
  }, [activeVisit?.visitId]);

  useLayoutEffect(() => {
    visitsPlotRef.current?.redraw(false, true);
    latePlotRef.current?.redraw(false, true);
  }, [filter, highlightedScreenKey]);

  const visitsAlignedData = useMemo<uPlot.AlignedData>(() => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const visit of timedVisits) {
      xs.push(visit.enterMs / 1_000);
      ys.push((visit.timeToReadyMs ?? 0) / 1_000);
    }
    return [xs, ys];
  }, [timedVisits]);

  const lateAlignedData = useMemo<uPlot.AlignedData>(() => {
    return [
      analysis.lateFramesByMinute.map((bucket) => (bucket.minuteIndex + 0.5) * 60),
      analysis.lateFramesByMinute.map((bucket) => bucket.lateFrames),
    ];
  }, [analysis.lateFramesByMinute]);

  // Mount and maintain synchronized uPlot instances whenever geometry, data, range, or theme changes.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const visitsHost = visitsHostRef.current;
    const lateHost = lateHostRef.current;
    if (!root || !canRenderCanvas()) return;

    const measuredWidth = readHostWidth(root);
    const tokens = readTimelinePaletteTokens(root, resolvedTheme);
    const uiFont = `400 12px ${tokens.fontUi}`;
    const narrow = measuredWidth < NARROW_WIDTH_PX;
    const rMargin = narrow ? RIGHT_MARGIN_NARROW : RIGHT_MARGIN_WIDE;
    const visitsHeight = hasBuckets ? VISITS_HEIGHT : VISITS_WITH_AXIS_HEIGHT;

    let visitsPlot: uPlot | null = null;
    let latePlot: uPlot | null = null;
    let disposed = false;

    const buildTooltipPosition = (plot: uPlot, atMs: number, yValSec: number | null) => {
      const plotW = Math.max(1, plot.width);
      const xCss = plot.valToPos(atMs / 1_000, 'x');
      const leftPx = Math.min(
        Math.max(0, xCss > plotW / 2 ? xCss - TOOLTIP_WIDTH_PX - 18 : xCss + 18),
        Math.max(0, plotW - TOOLTIP_WIDTH_PX),
      );
      const yCss = yValSec !== null ? plot.valToPos(yValSec, 'y') : visitsHeight - 40;
      const topPx = Math.max(8, Math.min(yCss, visitsHeight - 64));
      return { leftPx, topPx };
    };

    const pickNearestMatch = (plot: uPlot, leftCss: number, topCss: number): VisitTimelinePoint | null => {
      if (leftCss < 0 || topCss < 0 || typeof plot.posToVal !== 'function') return null;
      const minSec = plot.posToVal(leftCss - HIT_RADIUS_PX, 'x');
      const maxSec = plot.posToVal(leftCss + HIT_RADIUS_PX, 'x');
      const [lo, hi] = findNearestVisitRange(timedVisits, minSec * 1_000, maxSec * 1_000);
      const currentFilter = filterRef.current;
      let best: VisitTimelinePoint | null = null;
      let bestDist = HIT_RADIUS_PX;
      for (let i = lo; i < hi; i += 1) {
        const visit = timedVisits[i]!;
        if (!isVisitMatch(visit, currentFilter) || visit.timeToReadyMs === null) continue;
        const px = plot.valToPos(visit.enterMs / 1_000, 'x');
        const py = plot.valToPos(visit.timeToReadyMs / 1_000, 'y');
        const dist = Math.hypot(px - leftCss, py - topCss);
        if (dist <= bestDist) {
          bestDist = dist;
          best = visit;
        }
      }
      return best;
    };

    if (visitsHost && hasTimedVisits) {
      const visitsOpts: uPlot.Options = {
        width: measuredWidth,
        height: visitsHeight,
        legend: { show: false },
        padding: [10, rMargin, 0, 0],
        scales: {
          x: {
            time: false,
            range: () => [xStartSec, xEndSec],
          },
          y: {
            range: () => [0, yMaxSec],
          },
        },
        series: [
          {},
          {
            label: 'Visits',
            width: 0,
            paths: () => null,
            points: { show: false },
          },
        ],
        axes: [
          {
            stroke: tokens.inkMuted,
            font: uiFont,
            size: hasBuckets ? 6 : 26,
            gap: 6,
            space: 52,
            splits: (u) => computeTimelineAxisTicksSec(xStartSec, xEndSec, u.bbox.width / uPlot.pxRatio, 52),
            grid: { show: true, stroke: tokens.grid, width: 1 },
            ticks: hasBuckets ? { show: false } : { stroke: tokens.controlLine, width: 1, size: 4 },
            border: hasBuckets ? { show: false } : { show: true, stroke: tokens.controlLine, width: 1 },
            values: (_u, splits) => (hasBuckets ? [] : splits.map((v) => formatClock(v * 1_000))),
          },
          {
            stroke: tokens.inkMuted,
            font: uiFont,
            size: Y_AXIS_SIZE,
            gap: 16,
            space: 36,
            splits: () => ySplits,
            grid: {
              stroke: tokens.grid,
              width: 1,
              filter: (_u, splits) =>
                splits.map((v) => (Math.abs(v - OK_SEC) < 1e-6 || Math.abs(v - SLOW_SEC) < 1e-6 ? null : v)),
            },
            ticks: { show: false },
            border: { show: false },
            values: (_u, splits) => splits.map((v) => formatAxisTimePlain(v * 1_000, yStepSec * 1_000)),
          },
        ],
        cursor: {
          x: true,
          y: false,
          sync: { key: syncKey, setSeries: false, scales: ['x', null] },
          drag: { x: false, y: false, setScale: false },
          points: { show: false },
          focus: { prox: -1 },
        },
        hooks: {
          drawClear: [
            (u) => {
              const { ctx, bbox } = u;
              const yTop = bbox.top;
              const yBottom = bbox.top + bbox.height;
              const ySlow = Math.max(yTop, Math.min(yBottom, u.valToPos(SLOW_SEC, 'y', true)));
              ctx.save();
              ctx.beginPath();
              ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
              ctx.clip();
              if (ySlow > yTop) {
                ctx.fillStyle = tokens.slowZone;
                ctx.fillRect(bbox.left, yTop, bbox.width, ySlow - yTop);
              }
              ctx.restore();
            },
          ],
          drawAxes: [
            (u) => {
              const { ctx, bbox } = u;
              const px = uPlot.pxRatio;
              const yTop = bbox.top;
              const yBottom = bbox.top + bbox.height;
              const ySlow = Math.max(yTop, Math.min(yBottom, u.valToPos(SLOW_SEC, 'y', true)));
              const yOk = Math.max(yTop, Math.min(yBottom, u.valToPos(OK_SEC, 'y', true)));

              ctx.save();
              ctx.beginPath();
              ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
              ctx.clip();
              ctx.lineWidth = Math.max(1, Math.round(px));
              ctx.setLineDash([5 * px, 4 * px]);
              for (const [yPos, stroke] of [
                [yOk, tokens.mid],
                [ySlow, tokens.slow],
              ] as const) {
                if (yPos < yTop || yPos > yBottom) continue;
                const snappedY = Math.round(yPos) + 0.5;
                ctx.strokeStyle = stroke;
                ctx.beginPath();
                ctx.moveTo(bbox.left, snappedY);
                ctx.lineTo(bbox.left + bbox.width, snappedY);
                ctx.stroke();
              }
              ctx.restore();

              if (!narrow) {
                drawZoneLegendInMargin(ctx, bbox, yOk, ySlow, tokens, px);
              }
            },
          ],
          draw: [
            (u) => {
              const { ctx, bbox } = u;
              const px = uPlot.pxRatio;
              const [lo, hi] = findNearestVisitRange(timedVisits, range.startMs, range.endMs);
              const currentFilter = filterRef.current;
              const projected: ProjectedVisit[] = [];
              const dimmed: ProjectedVisit[] = [];
              const matchedOk: ProjectedVisit[] = [];
              const matchedMid: ProjectedVisit[] = [];
              const matchedSlow: ProjectedVisit[] = [];
              let slowestMatch: ProjectedVisit | null = null;
              let activePoint: ProjectedVisit | null = null;
              const activeId = activeVisitIdRef.current;

              for (let i = lo; i < hi; i += 1) {
                const visit = timedVisits[i]!;
                if (visit.timeToReadyMs === null) continue;
                const x = u.valToPos(visit.enterMs / 1_000, 'x', true);
                const y = u.valToPos(visit.timeToReadyMs / 1_000, 'y', true);
                const matched = isVisitMatch(visit, currentFilter);
                const item: ProjectedVisit = { visit, x, y, isMatch: matched };
                projected.push(item);
                if (!matched) {
                  dimmed.push(item);
                } else {
                  if (visit.status === 'slow') matchedSlow.push(item);
                  else if (visit.status === 'a_bit_slow') matchedMid.push(item);
                  else matchedOk.push(item);
                  if (
                    slowestMatch === null ||
                    visit.timeToReadyMs > (slowestMatch.visit.timeToReadyMs ?? -1)
                  ) {
                    slowestMatch = item;
                  }
                  if (activeId !== null && visit.visitId === activeId) {
                    activePoint = item;
                  }
                }
              }

              const halo = projected.length <= HALO_SKIP_LIMIT ? tokens.panel : null;
              const baseR = (projected.length <= HALO_SKIP_LIMIT ? 4.8 : 3.4) * px;

              ctx.save();
              ctx.beginPath();
              ctx.rect(bbox.left - 14 * px, bbox.top - 8 * px, bbox.width + 24 * px, bbox.height + 16 * px);
              ctx.clip();

              if (dimmed.length > 0) {
                ctx.save();
                ctx.globalAlpha = 0.22;
                for (const item of dimmed) {
                  const color =
                    item.visit.status === 'slow'
                      ? tokens.slow
                      : item.visit.status === 'a_bit_slow'
                        ? tokens.mid
                        : tokens.ok;
                  drawStatusShape(
                    ctx,
                    item.visit.status,
                    item.x,
                    item.y,
                    item.visit.status === 'ok' ? baseR * 0.9 : baseR,
                    color,
                    null,
                  );
                }
                ctx.restore();
              }

              for (const item of matchedOk) {
                drawStatusShape(ctx, 'ok', item.x, item.y, baseR * 0.9, tokens.ok, halo);
              }
              for (const item of matchedMid) {
                drawStatusShape(ctx, 'a_bit_slow', item.x, item.y, baseR, tokens.mid, halo);
              }
              if (matchedSlow.length > 0) {
                if (halo === null) {
                  ctx.fillStyle = tokens.slow;
                  for (const item of matchedSlow) {
                    ctx.fillRect(item.x - baseR, item.y - baseR, baseR * 2, baseR * 2);
                  }
                } else {
                  for (const item of matchedSlow) {
                    drawStatusShape(ctx, 'slow', item.x, item.y, baseR, tokens.slow, halo);
                  }
                }
              }

              // Slowest reticle
              if (slowestMatch) {
                ctx.save();
                ctx.strokeStyle = tokens.inkStrong;
                ctx.lineWidth = 1.5 * px;
                ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.arc(slowestMatch.x, slowestMatch.y, 10 * px, 0, Math.PI * 2);
                ctx.moveTo(slowestMatch.x, slowestMatch.y - 13.5 * px);
                ctx.lineTo(slowestMatch.x, slowestMatch.y - 8.5 * px);
                ctx.moveTo(slowestMatch.x, slowestMatch.y + 8.5 * px);
                ctx.lineTo(slowestMatch.x, slowestMatch.y + 13.5 * px);
                ctx.moveTo(slowestMatch.x - 13.5 * px, slowestMatch.y);
                ctx.lineTo(slowestMatch.x - 8.5 * px, slowestMatch.y);
                ctx.moveTo(slowestMatch.x + 8.5 * px, slowestMatch.y);
                ctx.lineTo(slowestMatch.x + 13.5 * px, slowestMatch.y);
                ctx.stroke();
                ctx.restore();
              }

              if (activePoint && activePoint !== slowestMatch) {
                ctx.save();
                ctx.strokeStyle = tokens.inkStrong;
                ctx.lineWidth = 1.5 * px;
                ctx.beginPath();
                ctx.arc(activePoint.x, activePoint.y, 9 * px, 0, Math.PI * 2);
                ctx.stroke();
                ctx.restore();
              }

              // Labels for slowest slow visits
              if (typeof ctx.fillText === 'function') {
                const labels = placeSlowVisitLabels(
                  projected.map((item) => ({
                    ...item,
                    x: item.x / px,
                    y: item.y / px,
                  })),
                  bbox.left / px,
                  (bbox.left + bbox.width) / px,
                  range.isSubset,
                  slowestMatch?.visit.visitId ?? null,
                  bbox.top / px,
                  (bbox.top + bbox.height) / px,
                  (text, isSlowest) => {
                    ctx.font = `${isSlowest ? 600 : 400} ${12 * px}px ${tokens.fontUi}`;
                    return ctx.measureText(text).width / px;
                  },
                );
                for (const label of labels) {
                  const lx = label.x * px;
                  const ly = label.y * px;
                  ctx.font = `${label.isSlowest ? 600 : 400} ${12 * px}px ${tokens.fontUi}`;
                  ctx.textAlign = label.anchor === 'start' ? 'left' : 'right';
                  ctx.textBaseline = 'middle';
                  ctx.lineJoin = 'round';
                  ctx.lineWidth = 3.5 * px;
                  ctx.strokeStyle = tokens.panel;
                  ctx.strokeText(label.text, lx, ly);
                  ctx.fillStyle = label.isSlowest ? tokens.inkStrong : tokens.ink;
                  ctx.fillText(label.text, lx, ly);
                }
              }

              ctx.restore();
            },
          ],
          setCursor: [
            (u) => {
              const left = u.cursor.left ?? -1;
              const top = u.cursor.top ?? -1;
              if (left < 0 || typeof u.posToVal !== 'function') return;
              const hit = pickNearestMatch(u, left, top);
              const atMs = hit
                ? hit.enterMs
                : Math.max(range.startMs, Math.min(range.endMs, u.posToVal(left, 'x') * 1_000));
              const minute = bucketByMinute.get(Math.floor(atMs / MINUTE_MS)) ?? null;
              const pos = buildTooltipPosition(
                u,
                atMs,
                hit?.timeToReadyMs !== null && hit?.timeToReadyMs !== undefined
                  ? hit.timeToReadyMs / 1_000
                  : null,
              );
              setHover((prev) => {
                const nextVisitId = hit?.visitId ?? null;
                const nextMin = minute?.minuteIndex ?? null;
                if (
                  prev &&
                  prev.scope === scopeKey &&
                  (prev.visit?.visitId ?? null) === nextVisitId &&
                  (prev.minute?.minuteIndex ?? null) === nextMin &&
                  Math.abs(prev.atMs - atMs) < 1_000
                ) {
                  return prev;
                }
                return {
                  scope: scopeKey,
                  atMs,
                  visit: hit,
                  minute,
                  leftPx: pos.leftPx,
                  topPx: pos.topPx,
                };
              });
            },
          ],
        },
      };

      visitsPlot = new uPlot(visitsOpts, visitsAlignedData, visitsHost);
      visitsPlotRef.current = visitsPlot;
    }

    if (lateHost && hasBuckets) {
      const lateOpts: uPlot.Options = {
        width: measuredWidth,
        height: LATE_HEIGHT,
        legend: { show: false },
        padding: [6, rMargin, 0, 0],
        scales: {
          x: {
            time: false,
            range: () => [xStartSec, xEndSec],
          },
          y: {
            range: () => [0, lateMax],
          },
        },
        series: [
          {},
          {
            label: 'Late frames',
            width: 0,
            paths: () => null,
            points: { show: false },
          },
        ],
        axes: [
          {
            stroke: tokens.inkMuted,
            font: uiFont,
            size: 26,
            gap: 6,
            space: 52,
            splits: (u) => computeTimelineAxisTicksSec(xStartSec, xEndSec, u.bbox.width / uPlot.pxRatio, 52),
            grid: { show: true, stroke: tokens.grid, width: 1 },
            ticks: { stroke: tokens.controlLine, width: 1, size: 4 },
            border: { show: true, stroke: tokens.controlLine, width: 1 },
            values: (_u, splits) => splits.map((v) => formatClock(v * 1_000)),
          },
          {
            stroke: tokens.inkMuted,
            font: uiFont,
            size: Y_AXIS_SIZE,
            gap: 16,
            space: 36,
            splits: () => [0, lateMax],
            grid: { stroke: tokens.grid, width: 1 },
            ticks: { show: false },
            border: { show: false },
            values: (_u, splits) => splits.map((v) => String(Math.round(v))),
          },
        ],
        cursor: {
          x: true,
          y: false,
          sync: { key: syncKey, setSeries: false, scales: ['x', null] },
          drag: { x: false, y: false, setScale: false },
          points: { show: false },
          focus: { prox: -1 },
        },
        hooks: {
          draw: [
            (u) => {
              const { ctx, bbox } = u;
              const px = uPlot.pxRatio;
              const baseLineY = u.valToPos(0, 'y', true);
              const targetScreen = highlightedScreenRef.current;

              ctx.save();
              ctx.beginPath();
              ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
              ctx.clip();

              for (const bucket of analysis.lateFramesByMinute) {
                const rawX0 = u.valToPos(bucket.minuteIndex * 60, 'x', true);
                const rawX1 = u.valToPos((bucket.minuteIndex + 1) * 60, 'x', true);
                const span = rawX1 - rawX0;
                const gap = span > 8 * px ? Math.min(3 * px, span * 0.14) : Math.max(0, span * 0.08);
                const x0 = Math.max(bbox.left, rawX0 + gap / 2);
                const x1 = Math.min(bbox.left + bbox.width, rawX1 - gap / 2);
                if (x1 <= x0) continue;
                const yTop = u.valToPos(bucket.lateFrames, 'y', true);
                const barH = Math.max(bucket.lateFrames > 0 ? Math.max(2, px) : 0, baseLineY - yTop);
                if (barH <= 0) continue;
                const openedTarget =
                  targetScreen !== null && bucket.screenOpens.some((item) => item.screenKey === targetScreen);
                ctx.fillStyle = openedTarget ? tokens.data1 : tokens.data2;
                ctx.fillRect(x0, baseLineY - barH, x1 - x0, barH);
              }

              ctx.restore();
            },
          ],
          drawAxes: [
            (u) => {
              if (narrow || typeof u.ctx.fillText !== 'function') return;
              const { ctx, bbox } = u;
              const px = uPlot.pxRatio;
              ctx.save();
              ctx.font = `400 ${12 * px}px ${tokens.fontUi}`;
              ctx.fillStyle = tokens.inkMuted;
              ctx.textAlign = 'left';
              ctx.textBaseline = 'top';
              ctx.fillText('min:sec', bbox.left + bbox.width + 24 * px, bbox.top + bbox.height + 6 * px);
              ctx.restore();
            },
          ],
          setCursor: [
            (u) => {
              const left = u.cursor.left ?? -1;
              if (left < 0 || typeof u.posToVal !== 'function') return;
              // If the user is hovering directly over the late-frames canvas, show time + minute count.
              if (u.cursor.top !== undefined && u.cursor.top >= 0) {
                const atMs = Math.max(range.startMs, Math.min(range.endMs, u.posToVal(left, 'x') * 1_000));
                const minute = bucketByMinute.get(Math.floor(atMs / MINUTE_MS)) ?? null;
                const refPlot = visitsPlotRef.current ?? u;
                const pos = buildTooltipPosition(refPlot, atMs, null);
                setHover((prev) => {
                  const nextMin = minute?.minuteIndex ?? null;
                  if (
                    prev &&
                    prev.scope === scopeKey &&
                    prev.visit === null &&
                    (prev.minute?.minuteIndex ?? null) === nextMin &&
                    Math.abs(prev.atMs - atMs) < 1_000
                  ) {
                    return prev;
                  }
                  return {
                    scope: scopeKey,
                    atMs,
                    visit: null,
                    minute,
                    leftPx: pos.leftPx,
                    topPx: pos.topPx,
                  };
                });
              }
            },
          ],
        },
      };

      latePlot = new uPlot(lateOpts, lateAlignedData, lateHost);
      latePlotRef.current = latePlot;
    }

    const visitsOver = visitsPlot?.over ?? null;
    const handleClick = (event: MouseEvent) => {
      if (!visitsPlot || !visitsOver) return;
      const rect = visitsOver.getBoundingClientRect();
      const hit = pickNearestMatch(visitsPlot, event.clientX - rect.left, event.clientY - rect.top);
      if (hit) onOpenScreenRef.current(hit.screenKey);
    };
    const handleLeave = () => setHover(null);

    visitsOver?.addEventListener('click', handleClick);
    root.addEventListener('mouseleave', handleLeave);

    const resizeObserver = new ResizeObserver(() => {
      const nextWidth = readHostWidth(root);
      setHostWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      if (visitsPlot && nextWidth !== visitsPlot.width) {
        visitsPlot.setSize({ width: nextWidth, height: visitsHeight });
      }
      if (latePlot && nextWidth !== latePlot.width) {
        latePlot.setSize({ width: nextWidth, height: LATE_HEIGHT });
      }
    });
    resizeObserver.observe(root);

    void document.fonts?.ready.then(() => {
      if (disposed) return;
      visitsPlot?.redraw(false, true);
      latePlot?.redraw(false, true);
    });

    return () => {
      disposed = true;
      visitsOver?.removeEventListener('click', handleClick);
      root.removeEventListener('mouseleave', handleLeave);
      resizeObserver.disconnect();
      visitsPlot?.destroy();
      latePlot?.destroy();
      visitsPlotRef.current = null;
      latePlotRef.current = null;
    };
  }, [
    analysis.lateFramesByMinute,
    bucketByMinute,
    hasBuckets,
    hasTimedVisits,
    hostWidth,
    lateAlignedData,
    lateMax,
    range.endMs,
    range.isSubset,
    range.startMs,
    resolvedTheme,
    scopeKey,
    syncKey,
    themeAttr,
    timedVisits,
    visitsAlignedData,
    xEndSec,
    xStartSec,
    yMaxSec,
    ySplits,
    yStepSec,
  ]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (matchingInRange.length === 0) return;
    const currentIndex = activeVisit
      ? matchingInRange.findIndex((visit) => visit.visitId === activeVisit.visitId)
      : -1;
    const last = matchingInRange.length - 1;
    const nextIndex = {
      ArrowRight: Math.min(last, currentIndex + 1),
      ArrowLeft: currentIndex < 0 ? last : Math.max(0, currentIndex - 1),
      Home: 0,
      End: last,
    }[event.key];

    if (nextIndex !== undefined) {
      event.preventDefault();
      const target = matchingInRange[nextIndex]!;
      const minute = bucketByMinute.get(Math.floor(target.enterMs / MINUTE_MS)) ?? null;
      const plot = visitsPlotRef.current;
      let leftPx = 24;
      let topPx = 24;
      if (plot) {
        const plotW = Math.max(1, plot.width);
        const xCss = plot.valToPos(target.enterMs / 1_000, 'x');
        leftPx = Math.min(
          Math.max(0, xCss > plotW / 2 ? xCss - TOOLTIP_WIDTH_PX - 18 : xCss + 18),
          Math.max(0, plotW - TOOLTIP_WIDTH_PX),
        );
        const yCss =
          target.timeToReadyMs !== null
            ? plot.valToPos(target.timeToReadyMs / 1_000, 'y')
            : VISITS_HEIGHT - 40;
        topPx = Math.max(8, Math.min(yCss, VISITS_HEIGHT - 64));
        if (typeof (plot as unknown as { setCursor?: unknown }).setCursor === 'function') {
          plot.setCursor({ left: xCss, top: yCss });
        }
      }
      setHover({
        scope: scopeKey,
        atMs: target.enterMs,
        visit: target,
        minute,
        leftPx,
        topPx,
      });
    } else if (event.key === 'Enter' && activeVisit) {
      event.preventDefault();
      onOpenScreen(activeVisit.screenKey);
    } else if (event.key === 'Escape') {
      setHover(null);
    }
  };

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      role="group"
      aria-label="Visits over time. Left and right arrows move between visits, Enter opens the screen."
      onKeyDown={handleKeyDown}
      onBlur={() => setHover(null)}
      className="relative rounded-[4px] select-none"
    >
      {hasTimedVisits ? (
        <div
          ref={visitsHostRef}
          data-slot="timeline-visits-canvas"
          aria-hidden="true"
          className={`r-timeline-host ${activeVisit ? 'r-timeline-host--interactive' : ''}`}
        />
      ) : (
        <p className="py-6 text-xs text-ink-muted">
          {analysis.visitTimeline.length === 0
            ? `${NOT_AVAILABLE_YET} — no screen visits were recorded in this session.`
            : `${NOT_AVAILABLE_YET} — screen visits were recorded without time-to-ready measurements.`}
        </p>
      )}

      <div className="mt-2 mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-sm font-medium text-ink-strong">Late frames per minute</h3>
        {highlightedScreenLabel && hasBuckets && (
          <p className="flex items-center gap-1.5 text-xs text-ink-muted">
            <svg width="10" height="10" aria-hidden="true">
              <rect width="10" height="10" rx="1" fill="var(--data-1)" />
            </svg>
            <span>{highlightedScreenLabel} opened in this minute</span>
          </p>
        )}
      </div>

      {hasBuckets ? (
        <div
          ref={lateHostRef}
          data-slot="timeline-late-canvas"
          aria-hidden="true"
          className="r-timeline-host"
        />
      ) : (
        <p className="py-2 text-xs text-ink-muted">
          {NOT_AVAILABLE_YET} — no 10-second frame buckets were recorded in this session.
        </p>
      )}

      {isNarrow && hasTimedVisits && (
        <div
          className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted"
          aria-hidden="true"
        >
          <span>
            Thresholds: dashed {formatAxisTimePlain(TIME_TO_READY_OK_MAX_MS, 500)} A bit slow,{' '}
            {formatAxisTimePlain(TIME_TO_READY_SLOW_THRESHOLD_MS, 500)} Slow
          </span>
        </div>
      )}

      {activeHover && (
        <div
          style={{
            width: TOOLTIP_WIDTH_PX,
            left: activeHover.leftPx,
            top: activeHover.topPx,
          }}
          className="pointer-events-none absolute z-10 rounded-[4px] border border-divider bg-overlay px-2.5 py-2 text-xs shadow-lg"
        >
          {activeHover.visit && (
            <div className="mb-1.5">
              <div className="flex items-center justify-between gap-2 text-sm font-semibold text-ink-strong">
                <span className="truncate">{activeHover.visit.label}</span>
                <span className="shrink-0">
                  {formatReadyTimePlain(
                    activeHover.visit.timeToReadyMs,
                    activeHover.visit.evidence === 'SUSPECTED',
                  )}
                </span>
              </div>
              <StatusLabel status={activeHover.visit.status} className="mt-0.5" />
            </div>
          )}
          <p className="text-ink">At {formatClock(activeHover.atMs)}</p>
          {activeHover.minute && (
            <p className="text-ink-muted">
              {activeHover.minute.lateFrames.toLocaleString('en')}{' '}
              {activeHover.minute.lateFrames === 1 ? 'late frame' : 'late frames'} in minute{' '}
              {activeHover.minute.minuteIndex + 1}
            </p>
          )}
        </div>
      )}

      <p className="sr-only" aria-live="polite">
        {activeVisit &&
          `${activeVisit.label}, ${formatReadyTimePlain(activeVisit.timeToReadyMs, activeVisit.evidence === 'SUSPECTED')}, at ${formatClock(activeVisit.enterMs)}`}
      </p>
    </div>
  );
}
