import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { ReportSnapshotV1 } from '@lionscope/protocol/report';
import { formatDuration, formatFixed, formatMb } from '../../lib/format.ts';
import { buildSessionChartSeries, type SessionChartSeries } from '../../lib/reportDerived.ts';
import { screenColor, type ScreenColor } from '../../lib/screens.ts';
import styles from './ReportWorkspace.module.css';

type OverviewWindow = 'full' | 'startup';

interface MiniPlotTheme {
  ink: string;
  muted: string;
  grid: string;
  frameLine: string;
  jankLine: string;
  budgetLine: string;
  stallMark: string;
  cpuLine: string;
  memLine: string;
  bandColors: Record<ScreenColor, string>;
  fontMono: string;
}

function readReportPlotTheme(theme: 'light' | 'dark'): MiniPlotTheme {
  if (theme === 'dark') {
    return {
      ink: '#edf1f7',
      muted: '#8b95a5',
      grid: '#26303d',
      frameLine: '#4e97ef',
      jankLine: '#f0a429',
      budgetLine: '#dfb02c',
      stallMark: '#f26c72',
      cpuLine: '#34b892',
      memLine: '#9583ec',
      bandColors: {
        screen1: 'rgba(78,151,239,0.09)',
        screen2: 'rgba(213,81,129,0.09)',
        screen3: 'rgba(52,184,146,0.09)',
      },
      fontMono: '"IBM Plex Mono", ui-monospace, monospace',
    };
  }
  return {
    ink: '#14171c',
    muted: '#596270',
    grid: '#e3dfd5',
    frameLine: '#236fd1',
    jankLine: '#c96818',
    budgetLine: '#b18200',
    stallMark: '#c4232d',
    cpuLine: '#1b8c6b',
    memLine: '#6b52cf',
    bandColors: {
      screen1: 'rgba(35,111,209,0.07)',
      screen2: 'rgba(232,123,164,0.07)',
      screen3: 'rgba(27,140,107,0.07)',
    },
    fontMono: '"IBM Plex Mono", ui-monospace, monospace',
  };
}

function formatOffsetTick(sec: number, startSec: number): string {
  const delta = Math.max(0, Math.round(sec - startSec));
  const m = Math.floor(delta / 60);
  const s = delta % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function SingleUPlot({
  data,
  xMin,
  xMax,
  startSec,
  theme,
  series,
  height,
  budgetMs,
  screenBands,
  stallMarks,
  yFormat,
}: {
  data: uPlot.AlignedData;
  xMin: number;
  xMax: number;
  startSec: number;
  theme: MiniPlotTheme;
  series: uPlot.Series[];
  height: number;
  budgetMs?: number;
  screenBands: SessionChartSeries['screenBands'];
  stallMarks?: SessionChartSeries['stallMarks'];
  yFormat: (v: number) => string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || data[0].length === 0) return;

    const width = Math.max(220, Math.floor(host.clientWidth) || 640);
    const opts: uPlot.Options = {
      width,
      height,
      legend: { show: false },
      cursor: { show: true, drag: { x: false, y: false }, points: { show: false } },
      scales: {
        x: { time: false, min: xMin, max: xMax > xMin ? xMax : xMin + 1 },
        y: {
          auto: true,
          range: (_u, min, max) => [
            Math.min(0, min ?? 0),
            Math.max(budgetMs ? budgetMs * 1.4 : 10, (max ?? 10) * 1.15),
          ],
        },
      },
      axes: [
        {
          stroke: theme.muted,
          font: `10px ${theme.fontMono}`,
          grid: { show: true, stroke: theme.grid, width: 1 },
          ticks: { show: false },
          values: (_u, vals) => vals.map((v) => formatOffsetTick(v, startSec)),
        },
        {
          stroke: theme.muted,
          font: `10px ${theme.fontMono}`,
          size: 46,
          grid: { show: true, stroke: theme.grid, width: 1 },
          ticks: { show: false },
          values: (_u, vals) => vals.map((v) => (v == null ? '' : yFormat(v))),
        },
      ],
      series: [{}, ...series],
      hooks: {
        drawClear: [
          (u) => {
            const { ctx } = u;
            const { left, top, width: w, height: h } = u.bbox;
            if (w <= 0 || h <= 0) return;
            ctx.save();
            ctx.beginPath();
            ctx.rect(left, top, w, h);
            ctx.clip();
            for (const band of screenBands) {
              const bx0 = u.valToPos(band.startSec, 'x', true);
              const bx1 = u.valToPos(band.endSec, 'x', true);
              if (bx1 <= left || bx0 >= left + w) continue;
              ctx.fillStyle = theme.bandColors[screenColor(band.name)];
              ctx.fillRect(
                Math.max(left, bx0),
                top,
                Math.max(1, Math.min(left + w, bx1) - Math.max(left, bx0)),
                h,
              );
            }
            ctx.restore();
          },
        ],
        draw: [
          (u) => {
            const { ctx } = u;
            const { left, top, width: w, height: h } = u.bbox;
            if (w <= 0 || h <= 0) return;
            ctx.save();
            ctx.beginPath();
            ctx.rect(left, top, w, h);
            ctx.clip();

            if (budgetMs !== undefined) {
              const by = u.valToPos(budgetMs, 'y', true);
              if (by >= top && by <= top + h) {
                ctx.strokeStyle = theme.budgetLine;
                ctx.lineWidth = 1;
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(left, by);
                ctx.lineTo(left + w, by);
                ctx.stroke();
                ctx.setLineDash([]);
              }
            }

            if (stallMarks && stallMarks.length > 0) {
              ctx.fillStyle = theme.stallMark;
              for (const mark of stallMarks) {
                const mx = u.valToPos(mark.tsSec, 'x', true);
                if (mx < left || mx > left + w) continue;
                ctx.fillRect(mx - 1.5, top, 3, h);
              }
            }
            ctx.restore();
          },
        ],
      },
    };

    const plot = new uPlot(opts, data, host);
    const resize = new ResizeObserver(() => {
      const nextWidth = Math.max(220, Math.floor(host.clientWidth));
      if (nextWidth > 0 && nextWidth !== plot.width) {
        plot.setSize({ width: nextWidth, height });
      }
    });
    resize.observe(host);

    return () => {
      resize.disconnect();
      plot.destroy();
    };
  }, [data, xMin, xMax, startSec, theme, series, height, budgetMs, screenBands, stallMarks, yFormat]);

  return <div ref={hostRef} className={height >= 140 ? styles.chartHost : styles.chartHostCompact} />;
}

export interface SessionOverviewChartsProps {
  snapshot: ReportSnapshotV1;
  effectiveTheme: 'light' | 'dark';
}

export function SessionOverviewCharts({ snapshot, effectiveTheme }: SessionOverviewChartsProps) {
  const [windowMode, setWindowMode] = useState<OverviewWindow>('full');
  const chartData = useMemo(() => buildSessionChartSeries(snapshot), [snapshot]);
  const plotTheme = useMemo(() => readReportPlotTheme(effectiveTheme), [effectiveTheme]);

  const startSec = chartData.startTs / 1000;
  const endSec = chartData.endTs / 1000;
  const hasStartupWindow = endSec - startSec > 15 && snapshot.streams.appStartups.length > 0;
  const xMin = startSec;
  const xMax = windowMode === 'startup' && hasStartupWindow ? Math.min(endSec, startSec + 15) : endSec;

  const hasFrameSeries = chartData.p90FrameMs.some((v) => v !== null);
  const hasCpuOrMemSeries =
    chartData.cpuPct.some((v) => v !== null) || chartData.pssMb.some((v) => v !== null);

  const frameAligned = useMemo<uPlot.AlignedData>(
    () => [
      chartData.timestampsSec as number[],
      chartData.p90FrameMs as (number | null)[],
      chartData.jankPct as (number | null)[],
    ],
    [chartData.timestampsSec, chartData.p90FrameMs, chartData.jankPct],
  );

  const resourceAligned = useMemo<uPlot.AlignedData>(
    () => [
      chartData.timestampsSec as number[],
      chartData.cpuPct as (number | null)[],
      chartData.pssMb as (number | null)[],
    ],
    [chartData.timestampsSec, chartData.cpuPct, chartData.pssMb],
  );

  const frameSeriesConfig = useMemo<uPlot.Series[]>(
    () => [
      { label: 'p90 Frame ms', stroke: plotTheme.frameLine, width: 2, spanGaps: true },
      { label: 'Jank %', stroke: plotTheme.jankLine, width: 1.5, dash: [3, 3], spanGaps: true },
    ],
    [plotTheme.frameLine, plotTheme.jankLine],
  );

  const resourceSeriesConfig = useMemo<uPlot.Series[]>(
    () => [
      { label: 'CPU %', stroke: plotTheme.cpuLine, width: 1.8, spanGaps: true },
      { label: 'PSS MB', stroke: plotTheme.memLine, width: 1.8, spanGaps: true },
    ],
    [plotTheme.cpuLine, plotTheme.memLine],
  );

  return (
    <div className={styles.chartStack}>
      <div className={styles.sectionHead}>
        <div>
          <h2 className={styles.sectionTitle}>4. Session Timeline &amp; Supporting Evidence</h2>
          <span className={styles.sectionSub}>
            Synchronized frame latency, jank, stalls, CPU, and memory across{' '}
            {formatDuration(snapshot.durationMs)}
          </span>
        </div>
        {hasStartupWindow && (
          <div className={styles.filterGroup} role="group" aria-label="Session overview window">
            <button
              type="button"
              className={styles.pill}
              aria-pressed={windowMode === 'full'}
              onClick={() => setWindowMode('full')}
            >
              Full session
            </button>
            <button
              type="button"
              className={styles.pill}
              aria-pressed={windowMode === 'startup'}
              onClick={() => setWindowMode('startup')}
            >
              Launch window (0–15s)
            </button>
          </div>
        )}
      </div>

      {!hasFrameSeries && !hasCpuOrMemSeries ? (
        <div className={styles.chartCard}>
          <p className={styles.emptyNote}>
            No frame, CPU, or memory time-series samples were recorded in this snapshot.
          </p>
        </div>
      ) : (
        <>
          {hasFrameSeries && (
            <div className={styles.chartCard}>
              <div className={styles.chartHead}>
                <span className={styles.chartTitle}>
                  p90 Frame Time (ms), Jank %, &amp; Main-Thread Stalls
                </span>
                <div className={styles.budgetLegend}>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.frameLine }} />
                    p90 Frame ms
                  </span>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.jankLine }} />
                    Jank %
                  </span>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.budgetLine }} />
                    {formatFixed(chartData.frameIntervalMs, 1)} ms budget
                  </span>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.stallMark }} />
                    Stall ({chartData.stallMarks.length})
                  </span>
                </div>
              </div>
              <SingleUPlot
                data={frameAligned}
                xMin={xMin}
                xMax={xMax}
                startSec={startSec}
                theme={plotTheme}
                series={frameSeriesConfig}
                height={156}
                budgetMs={chartData.frameIntervalMs}
                screenBands={chartData.screenBands}
                stallMarks={chartData.stallMarks}
                yFormat={(v) => `${Math.round(v)} ms`}
              />
            </div>
          )}

          {hasCpuOrMemSeries && (
            <div className={styles.chartCard}>
              <div className={styles.chartHead}>
                <span className={styles.chartTitle}>CPU (%) &amp; Memory PSS (MB)</span>
                <div className={styles.budgetLegend}>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.cpuLine }} />
                    CPU % (peak {formatFixed(snapshot.aggregates.kpis.peakCpuPercent, 0)}%)
                  </span>
                  <span className={styles.legendItem}>
                    <span className={styles.dot} style={{ backgroundColor: plotTheme.memLine }} />
                    PSS MB (peak {formatMb(snapshot.aggregates.kpis.peakPssMb)} MB)
                  </span>
                </div>
              </div>
              <SingleUPlot
                data={resourceAligned}
                xMin={xMin}
                xMax={xMax}
                startSec={startSec}
                theme={plotTheme}
                series={resourceSeriesConfig}
                height={118}
                screenBands={chartData.screenBands}
                yFormat={(v) => `${Math.round(v)}`}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
