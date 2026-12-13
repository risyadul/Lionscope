import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import {
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatMsPlain,
  type VisitTimelinePoint,
} from '@lionscope/protocol/reports';
import { readReportsChartTokens, useReportsThemeAttribute } from '../lib/chartTokens.ts';
import { formatSessionOffsetLabel, type OverviewScatterModel } from '../lib/overviewModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { Disclosure, Panel, StatusChip } from '../ui/index.ts';
import './overviewCharts.css';

export interface VisitsScatterChartProps {
  model: OverviewScatterModel;
  resolvedTheme: ResolvedReportsTheme;
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

const SCATTER_HEIGHT = 220;
const FALLBACK_WIDTH = 280;
const HIT_RADIUS_PX = 22;

function canRenderCanvas(): boolean {
  if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return typeof canvas.getContext === 'function' && canvas.getContext('2d') !== null;
  } catch {
    return false;
  }
}

function hostWidth(host: HTMLElement): number {
  const width = Math.floor(host.clientWidth);
  return width > 0 ? Math.max(180, width) : FALLBACK_WIDTH;
}

function formatTimeTick(minVal: number, useSecondsAxis: boolean): string {
  if (useSecondsAxis) return `${Math.round(minVal * 60)} s`;
  const rounded = Number(minVal.toFixed(1));
  return `${Number.isInteger(rounded) ? rounded : rounded} min`;
}

function findNearestPoint(
  u: uPlot,
  points: readonly VisitTimelinePoint[],
  leftCss: number,
  topCss: number,
): VisitTimelinePoint | null {
  if (leftCss < 0 || topCss < 0) return null;
  let best: VisitTimelinePoint | null = null;
  let bestDist = HIT_RADIUS_PX;
  for (const point of points) {
    if (point.timeToReadyMs === null) continue;
    const px = u.valToPos(point.enterMs / 60_000, 'x');
    const py = u.valToPos(point.timeToReadyMs / 1_000, 'y');
    const dist = Math.hypot(px - leftCss, py - topCss);
    if (dist <= bestDist) {
      bestDist = dist;
      best = point;
    }
  }
  return best;
}

/** Visits-over-time scatter plot rendered with uPlot and backed by an accessible visit data table. */
export function VisitsScatterChart({
  model,
  resolvedTheme,
  buildScreenHref,
  onOpenScreen,
}: VisitsScatterChartProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const openScreenRef = useRef(onOpenScreen);
  const themeAttr = useReportsThemeAttribute();
  const [hovered, setHovered] = useState<{ model: OverviewScatterModel; visit: VisitTimelinePoint } | null>(
    null,
  );
  const hoveredVisit = hovered?.model === model ? hovered.visit : null;

  useLayoutEffect(() => {
    openScreenRef.current = onOpenScreen;
  }, [onOpenScreen]);

  const alignedData = useMemo<uPlot.AlignedData>(() => {
    const xs: number[] = [];
    const okY: Array<number | null> = [];
    const midY: Array<number | null> = [];
    const slowY: Array<number | null> = [];
    for (const point of model.points) {
      const sec = (point.timeToReadyMs ?? 0) / 1_000;
      xs.push(point.enterMs / 60_000);
      okY.push(point.status === 'ok' ? sec : null);
      midY.push(point.status === 'a_bit_slow' ? sec : null);
      slowY.push(point.status === 'slow' ? sec : null);
    }
    return [xs, okY, midY, slowY];
  }, [model.points]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || model.points.length === 0 || !canRenderCanvas()) return;

    const tokens = readReportsChartTokens(host, resolvedTheme);
    const monoFont = `500 11px ${tokens.fontMono}`;
    const okSec = TIME_TO_READY_OK_MAX_MS / 1_000;
    const slowSec = TIME_TO_READY_SLOW_THRESHOLD_MS / 1_000;
    const width = hostWidth(host);

    const makePointSeries = (label: string, fill: string): uPlot.Series => ({
      label,
      width: 0,
      paths: () => null,
      points: {
        show: () => true,
        size: 11,
        width: 2,
        stroke: tokens.panel,
        fill,
      },
    });

    const opts: uPlot.Options = {
      width,
      height: SCATTER_HEIGHT,
      legend: { show: false },
      padding: [10, 26, 0, 0],
      scales: {
        x: {
          time: false,
          range: () => [model.xStartMin, model.xEndMin],
        },
        y: {
          range: () => [0, model.yMaxSec],
        },
      },
      series: [
        {},
        makePointSeries('OK', tokens.statusOk),
        makePointSeries('A bit slow', tokens.statusMidBar),
        makePointSeries('Slow', tokens.statusSlow),
      ],
      axes: [
        {
          stroke: tokens.muted,
          font: monoFont,
          size: 28,
          gap: 6,
          space: 64,
          grid: { show: false },
          ticks: { stroke: tokens.borderStrong, width: 1, size: 4 },
          border: { show: true, stroke: tokens.borderStrong, width: 1 },
          values: (_u, splits) => splits.map((v) => formatTimeTick(v, model.useSecondsAxis)),
        },
        {
          stroke: tokens.muted,
          font: monoFont,
          size: 52,
          gap: 6,
          space: 36,
          grid: {
            stroke: tokens.divider,
            width: 1,
            filter: (_u, splits) =>
              splits.map((v) => (Math.abs(v - okSec) < 1e-6 || Math.abs(v - slowSec) < 1e-6 ? null : v)),
          },
          ticks: { show: false },
          border: { show: true, stroke: tokens.borderStrong, width: 1 },
          values: (_u, splits) => splits.map((v) => `${v.toFixed(1)} s`),
        },
      ],
      cursor: {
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
            const ySlow = Math.max(yTop, Math.min(yBottom, u.valToPos(slowSec, 'y', true)));
            const yOk = Math.max(yTop, Math.min(yBottom, u.valToPos(okSec, 'y', true)));

            ctx.save();
            ctx.beginPath();
            ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
            ctx.clip();

            if (ySlow > yTop) {
              ctx.fillStyle = tokens.zoneSlow;
              ctx.fillRect(bbox.left, yTop, bbox.width, ySlow - yTop);
            }
            if (yOk > ySlow) {
              ctx.fillStyle = tokens.zoneMid;
              ctx.fillRect(bbox.left, ySlow, bbox.width, yOk - ySlow);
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
            const ySlow = Math.max(yTop, Math.min(yBottom, u.valToPos(slowSec, 'y', true)));
            const yOk = Math.max(yTop, Math.min(yBottom, u.valToPos(okSec, 'y', true)));

            ctx.save();
            ctx.beginPath();
            ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
            ctx.clip();

            // Draw dashed thresholds after y-axis gridlines so 1.0 s / 1.5 s lines never get hidden by grid strokes.
            ctx.lineWidth = Math.max(1, Math.round(px));
            ctx.setLineDash([4 * px, 4 * px]);
            for (const [yPos, stroke] of [
              [yOk, tokens.thresholdMid],
              [ySlow, tokens.thresholdSlow],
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
          },
        ],
        setCursor: [
          (u) => {
            const left = u.cursor.left ?? -1;
            const top = u.cursor.top ?? -1;
            const hit = findNearestPoint(u, model.points, left, top);
            setHovered(hit ? { model, visit: hit } : null);
          },
        ],
      },
    };

    const plot = new uPlot(opts, alignedData, host);
    const over = plot.over;

    const handleLeave = () => setHovered(null);
    const handleClick = (event: MouseEvent) => {
      const rect = over.getBoundingClientRect();
      const target = findNearestPoint(
        plot,
        model.points,
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
      if (target) openScreenRef.current(target.screenKey);
    };

    over.addEventListener('mouseleave', handleLeave);
    over.addEventListener('click', handleClick);

    const resize = new ResizeObserver(() => {
      const nextWidth = hostWidth(host);
      if (nextWidth !== plot.width) {
        plot.setSize({ width: nextWidth, height: SCATTER_HEIGHT });
      }
    });
    resize.observe(host);

    let disposed = false;
    void document.fonts?.ready.then(() => {
      if (!disposed) plot.redraw(false, true);
    });

    return () => {
      disposed = true;
      over.removeEventListener('mouseleave', handleLeave);
      over.removeEventListener('click', handleClick);
      resize.disconnect();
      plot.destroy();
    };
  }, [alignedData, model, resolvedTheme, themeAttr]);

  const legend =
    model.points.length > 0 ? (
      <div className="r-chart-panel-legend" aria-label="Visit status counts">
        <span className="r-chart-legend-item">
          <span className="r-chart-dot r-chart-dot--slow" aria-hidden="true" />
          <span>Slow ({model.slowCount})</span>
        </span>
        <span className="r-chart-legend-item">
          <span className="r-chart-dot r-chart-dot--mid" aria-hidden="true" />
          <span>A bit slow ({model.aBitSlowCount})</span>
        </span>
        <span className="r-chart-legend-item">
          <span className="r-chart-dot r-chart-dot--ok" aria-hidden="true" />
          <span>OK ({model.okCount})</span>
        </span>
      </div>
    ) : undefined;

  return (
    <Panel
      title="Time until the screen is ready, every time it opened"
      meta={model.windowLabel ?? undefined}
      actions={legend}
    >
      {model.points.length === 0 ? (
        <p className="r-overview-empty">{model.emptyReason}</p>
      ) : (
        <>
          <figure className="r-chart-figure">
            <figcaption className="r-sr-only">{model.srSummary}</figcaption>
            <div
              ref={hostRef}
              className={
                hoveredVisit
                  ? 'r-chart-host r-chart-host--scatter r-chart-host--interactive'
                  : 'r-chart-host r-chart-host--scatter'
              }
              aria-hidden="true"
            />
            <p className="r-chart-readout" aria-live="polite">
              {hoveredVisit ? (
                <>
                  <strong>{hoveredVisit.label}</strong>
                  <span className="r-mono">{formatMsPlain(hoveredVisit.timeToReadyMs)}</span>
                  <StatusChip tone={hoveredVisit.status} label={hoveredVisit.statusLabel} />
                  <span className="r-mono r-chart-readout-muted">
                    at {formatSessionOffsetLabel(hoveredVisit.enterMs)}
                  </span>
                </>
              ) : (
                <span className="r-chart-readout-muted">
                  Hover a point to inspect a visit or click to open Screens; all points are also listed in the
                  table below.
                </span>
              )}
            </p>
          </figure>

          <Disclosure
            label="Show visit data table"
            openLabel="Hide visit data table"
            subtitle={`${model.points.length} ${model.points.length === 1 ? 'visit' : 'visits'}`}
            className="r-chart-table-wrap"
          >
            <div className="r-table-scroll" tabIndex={0} role="region" aria-label="Screen visits data table">
              <table className="r-table r-table--width-standard">
                <caption className="r-sr-only">{model.srSummary}</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Screen</th>
                    <th scope="col" data-align="right">
                      Time to ready
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {model.points.map((point) => (
                    <tr key={point.visitId}>
                      <td className="r-mono">{formatSessionOffsetLabel(point.enterMs)}</td>
                      <th scope="row">
                        <a
                          href={buildScreenHref(point.screenKey)}
                          className="r-inline-link"
                          onClick={(event) => {
                            if (
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey ||
                              event.button !== 0
                            ) {
                              return;
                            }
                            event.preventDefault();
                            onOpenScreen(point.screenKey);
                          }}
                        >
                          {point.label}
                        </a>
                      </th>
                      <td className="r-mono" data-align="right">
                        {formatMsPlain(point.timeToReadyMs)}
                      </td>
                      <td>
                        <StatusChip tone={point.status} label={point.statusLabel} />
                      </td>
                      <td>{point.evidence ?? 'SUSPECTED'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Disclosure>
        </>
      )}
    </Panel>
  );
}
