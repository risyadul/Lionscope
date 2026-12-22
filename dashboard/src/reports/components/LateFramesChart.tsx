import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { NOT_AVAILABLE_YET, type LateFrameMinuteBucket } from '@lionscope/protocol/reports';
import { readReportsChartTokens, useReportsThemeAttribute } from '../lib/chartTokens.ts';
import { computeMinuteAxisTicks, formatMinuteTick } from '../lib/minuteTicks.ts';
import type { OverviewLateFramesModel } from '../lib/overviewModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { Disclosure, EvidenceChip, Panel } from '../ui/index.ts';
import './overviewCharts.css';

export interface LateFramesChartProps {
  model: OverviewLateFramesModel;
  resolvedTheme: ResolvedReportsTheme;
}

const LATE_FRAMES_HEIGHT = 136;
const FALLBACK_WIDTH = 280;
/** Minimum gap between x-axis minute labels (fits "120 min" in the 11 px mono font). */
const MINUTE_TICK_SPACING_PX = 64;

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

function formatMinuteOpens(bucket: LateFrameMinuteBucket): string {
  if (bucket.screenOpens.length === 0) return 'No recorded opens';
  return bucket.screenOpens
    .map((item) => (item.openCount > 1 ? `${item.label} (${item.openCount}×)` : item.label))
    .join(', ');
}

/** Late frames per minute bar chart rendered via uPlot with screen-open markers and SUSPECTED label. */
export function LateFramesChart({ model, resolvedTheme }: LateFramesChartProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const themeAttr = useReportsThemeAttribute();
  const [hovered, setHovered] = useState<{
    model: OverviewLateFramesModel;
    bucket: LateFrameMinuteBucket;
  } | null>(null);
  const hoveredBucket = hovered?.model === model ? hovered.bucket : null;

  const alignedData = useMemo<uPlot.AlignedData>(() => {
    return [
      model.buckets.map((bucket) => bucket.minuteIndex + 0.5),
      model.buckets.map((bucket) => bucket.lateFrames),
    ];
  }, [model.buckets]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || model.buckets.length === 0 || !canRenderCanvas()) return;

    const tokens = readReportsChartTokens(host, resolvedTheme);
    const monoFont = `500 11px ${tokens.fontMono}`;
    const width = hostWidth(host);
    const bucketByMinute = new Map(model.buckets.map((bucket) => [bucket.minuteIndex, bucket]));

    const opts: uPlot.Options = {
      width,
      height: LATE_FRAMES_HEIGHT,
      legend: { show: false },
      padding: [10, 26, 0, 0],
      scales: {
        x: {
          time: false,
          range: () => [model.xStartMin, model.xEndMin],
        },
        y: {
          range: () => [0, model.yMax],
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
          stroke: tokens.muted,
          font: monoFont,
          size: 28,
          gap: 6,
          space: MINUTE_TICK_SPACING_PX,
          splits: (u) =>
            computeMinuteAxisTicks(
              model.xStartMin,
              model.xEndMin,
              u.bbox.width / uPlot.pxRatio,
              MINUTE_TICK_SPACING_PX,
            ),
          grid: { show: false },
          ticks: { stroke: tokens.borderStrong, width: 1, size: 4 },
          border: { show: true, stroke: tokens.borderStrong, width: 1 },
          values: (_u, splits) => splits.map(formatMinuteTick),
        },
        {
          stroke: tokens.muted,
          font: monoFont,
          size: 52,
          gap: 6,
          space: 36,
          grid: { stroke: tokens.divider, width: 1 },
          ticks: { show: false },
          border: { show: true, stroke: tokens.borderStrong, width: 1 },
          values: (_u, splits) => splits.map((v) => String(Math.round(v))),
        },
      ],
      cursor: {
        y: false,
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

            ctx.save();
            ctx.beginPath();
            ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
            ctx.clip();

            ctx.fillStyle = tokens.series;
            for (const bucket of model.buckets) {
              const rawX0 = u.valToPos(bucket.minuteIndex, 'x', true);
              const rawX1 = u.valToPos(bucket.minuteIndex + 1, 'x', true);
              const span = rawX1 - rawX0;
              const gap = span > 8 * px ? Math.min(4 * px, span * 0.14) : Math.max(0, span * 0.08);
              const x0 = Math.max(bbox.left, rawX0 + gap / 2);
              const x1 = Math.min(bbox.left + bbox.width, rawX1 - gap / 2);
              if (x1 <= x0) continue;
              const yTop = u.valToPos(bucket.lateFrames, 'y', true);
              const height = Math.max(bucket.lateFrames > 0 ? Math.max(2, px) : 0, baseLineY - yTop);
              if (height <= 0) continue;
              ctx.fillRect(x0, baseLineY - height, x1 - x0, height);
            }

            if (model.markers.length > 0) {
              ctx.strokeStyle = tokens.marker;
              ctx.lineWidth = Math.max(2, Math.round(2 * px));
              ctx.setLineDash([4 * px, 3 * px]);
              for (const marker of model.markers) {
                const x = Math.round(u.valToPos(marker.atMin, 'x', true)) + 0.5;
                if (x < bbox.left || x > bbox.left + bbox.width) continue;
                ctx.beginPath();
                ctx.moveTo(x, bbox.top);
                ctx.lineTo(x, bbox.top + bbox.height);
                ctx.stroke();
              }
            }

            ctx.restore();
          },
        ],
        setCursor: [
          (u) => {
            const left = u.cursor.left ?? -1;
            if (left < 0) {
              setHovered(null);
              return;
            }
            const xMin = u.posToVal(left, 'x');
            const minute = Math.floor(xMin);
            const match = bucketByMinute.get(minute) ?? null;
            setHovered(match ? { model, bucket: match } : null);
          },
        ],
      },
    };

    const plot = new uPlot(opts, alignedData, host);
    const over = plot.over;
    const handleLeave = () => setHovered(null);
    over.addEventListener('mouseleave', handleLeave);

    const resize = new ResizeObserver(() => {
      const nextWidth = hostWidth(host);
      if (nextWidth !== plot.width) {
        plot.setSize({ width: nextWidth, height: LATE_FRAMES_HEIGHT });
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
      resize.disconnect();
      plot.destroy();
    };
  }, [alignedData, model, resolvedTheme, themeAttr]);

  const legend =
    model.buckets.length > 0 ? (
      <div className="r-chart-panel-legend" aria-label="Late frames chart key">
        <span className="r-chart-legend-item">
          <span className="r-chart-swatch-bar" aria-hidden="true" />
          <span>late frames</span>
        </span>
        {model.annotatedLabel && (
          <span className="r-chart-legend-item">
            <span className="r-chart-swatch-marker" aria-hidden="true" />
            <span>{model.annotatedLabel}</span>
          </span>
        )}
      </div>
    ) : undefined;

  return (
    <Panel title="Late frames per minute" meta={model.windowLabel ?? undefined} actions={legend}>
      {model.buckets.length === 0 ? (
        <p className="r-overview-empty">{model.emptyReason}</p>
      ) : (
        <>
          <figure className="r-chart-figure">
            <figcaption className="r-sr-only">{model.srSummary}</figcaption>
            <div ref={hostRef} className="r-chart-host r-chart-host--bars" aria-hidden="true" />
            <p className="r-chart-readout" aria-live="polite">
              {hoveredBucket ? (
                <>
                  <span className="r-mono">
                    Minute {hoveredBucket.minuteIndex}–{hoveredBucket.minuteIndex + 1}
                  </span>
                  <strong className="r-mono">{hoveredBucket.lateFrames} late</strong>
                  <span className="r-mono r-chart-readout-muted">
                    of {hoveredBucket.totalFrames} frames
                    {hoveredBucket.lateFramePercent !== null
                      ? ` (${hoveredBucket.lateFramePercent.toFixed(1)}%)`
                      : ''}
                  </span>
                  <span className="r-chart-readout-muted">{formatMinuteOpens(hoveredBucket)}</span>
                </>
              ) : (
                <span className="r-chart-readout-muted">
                  Hover a minute bar for late-frame counts and screen opens, or view all minutes below.
                </span>
              )}
            </p>
          </figure>

          <p className="r-chart-suspected">
            <EvidenceChip level="SUSPECTED" />
            <span className="r-chart-suspected-text">{model.suspectedText}</span>
          </p>

          <Disclosure
            label="Show minute data table"
            openLabel="Hide minute data table"
            subtitle={`${model.buckets.length} ${model.buckets.length === 1 ? 'minute' : 'minutes'}`}
            className="r-chart-table-wrap"
          >
            <div className="r-table-scroll" tabIndex={0} role="region" aria-label="Late frames minute table">
              <table className="r-table r-table--width-standard">
                <caption className="r-sr-only">{model.srSummary}</caption>
                <thead>
                  <tr>
                    <th scope="col">Minute</th>
                    <th scope="col" data-align="right">
                      Late frames
                    </th>
                    <th scope="col" data-align="right">
                      Frozen frames
                    </th>
                    <th scope="col" data-align="right">
                      Total frames
                    </th>
                    <th scope="col" data-align="right">
                      Late %
                    </th>
                    <th scope="col">Screens opened</th>
                  </tr>
                </thead>
                <tbody>
                  {model.buckets.map((bucket) => (
                    <tr key={bucket.minuteIndex}>
                      <th scope="row" className="r-mono">
                        {bucket.minuteIndex}–{bucket.minuteIndex + 1} min
                      </th>
                      <td className="r-mono" data-align="right">
                        {bucket.lateFrames}
                      </td>
                      <td className="r-mono" data-align="right">
                        {bucket.frozenFrames}
                      </td>
                      <td className="r-mono" data-align="right">
                        {bucket.totalFrames}
                      </td>
                      <td className="r-mono" data-align="right">
                        {bucket.lateFramePercent !== null
                          ? `${bucket.lateFramePercent.toFixed(1)}%`
                          : NOT_AVAILABLE_YET}
                      </td>
                      <td>{formatMinuteOpens(bucket)}</td>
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
