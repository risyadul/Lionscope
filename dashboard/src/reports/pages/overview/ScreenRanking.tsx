import { Help } from '../../console/Help.tsx';
import { WaitTrack } from './BreakdownBar.tsx';
import { buildBreakdown } from './breakdownModel.ts';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  NOT_AVAILABLE_YET,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatAxisTimePlain,
  formatReadyTimePlain,
  type ScreenAnalysis,
} from '@lionscope/protocol/reports';
import { NoValue, StatusLabel } from '../../console/index.ts';

const MIN_SEPARATE_LINE_GAP_PX = 4;

export interface RankingThresholdLabel {
  readonly key: string;
  readonly text: string;
  readonly xPct: string;
  readonly dx: number;
  readonly textAnchor: 'start' | 'end';
}

/**
 * Anchors `"1.0 s"` ending at its line and `"1.5 s"` starting at its line so both threshold labels stay
 * visible without overlapping even when bars shrink at 320 px or on 5 s+ slow sessions.
 */
export function buildRankingThresholdLabels(
  scaleMs: number,
  trackWidthPx: number | null,
): readonly RankingThresholdLabel[] {
  const safeScaleMs = Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, scaleMs);
  const okPct = `${((TIME_TO_READY_OK_MAX_MS / safeScaleMs) * 100).toFixed(2)}%`;
  const slowPct = `${((TIME_TO_READY_SLOW_THRESHOLD_MS / safeScaleMs) * 100).toFixed(2)}%`;
  const spanFraction = (TIME_TO_READY_SLOW_THRESHOLD_MS - TIME_TO_READY_OK_MAX_MS) / safeScaleMs;
  const linesSeparated =
    trackWidthPx !== null && trackWidthPx > 0
      ? spanFraction * trackWidthPx >= MIN_SEPARATE_LINE_GAP_PX
      : spanFraction >= 0.03;

  if (!linesSeparated) {
    return [
      {
        key: 'combined',
        text: '1.0 / 1.5\u00a0s',
        xPct: okPct,
        dx: 0,
        textAnchor: 'start',
      },
    ];
  }

  return [
    {
      key: String(TIME_TO_READY_OK_MAX_MS),
      text: formatAxisTimePlain(TIME_TO_READY_OK_MAX_MS, 500).replace(' ', '\u00a0'),
      xPct: okPct,
      dx: -2,
      textAnchor: 'end',
    },
    {
      key: String(TIME_TO_READY_SLOW_THRESHOLD_MS),
      text: formatAxisTimePlain(TIME_TO_READY_SLOW_THRESHOLD_MS, 500).replace(' ', '\u00a0'),
      xPct: slowPct,
      dx: 2,
      textAnchor: 'start',
    },
  ];
}

export interface ScreenRankingProps {
  screens: readonly ScreenAnalysis[];
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

/** Screens ranked slowest first: median readiness on a common scale, coloured by mean wait shares. */
export function ScreenRanking({ screens, buildScreenHref, onOpenScreen }: ScreenRankingProps) {
  const scaleSvgRef = useRef<SVGSVGElement>(null);
  const [trackWidthPx, setTrackWidthPx] = useState<number | null>(null);

  useLayoutEffect(() => {
    const svg = scaleSvgRef.current;
    if (!svg || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const next = Math.round(svg.getBoundingClientRect().width || svg.clientWidth);
      if (next > 0) setTrackWidthPx((prev) => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [screens.length]);

  const rows = screens.map((screen) => ({ screen, model: buildBreakdown(screen) }));
  const scaleMs =
    Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, ...screens.map((screen) => screen.medianTimeToReadyMs ?? 0)) *
    1.03;
  const thresholdLabels = buildRankingThresholdLabels(scaleMs, trackWidthPx);

  return (
    <section aria-labelledby="ranking-heading" className="report-panel p-4">
      <h2 id="ranking-heading" className="inline text-base font-semibold text-ink-strong">
        Screen ranking
      </h2>
      {screens.length === 0 ? (
        <p className="mt-1.5 text-xs text-ink-muted">
          {NOT_AVAILABLE_YET} — no screen visits were recorded in this session.
        </p>
      ) : (
        <>
          <Help label="Reading screen ranking">
            Bar length and number show the typical time to ready, slowest first. Colours show each category’s
            share of average wait. Stripes mark unattributed time. Separate lanes overlap.
          </Help>
          <div
            className="mt-2 grid grid-cols-[104px_minmax(0,1fr)_62px] gap-3 text-xs text-ink-muted sm:grid-cols-[112px_minmax(0,1fr)_62px]"
            aria-hidden="true"
          >
            <svg ref={scaleSvgRef} width="100%" height="16" className="col-start-2 block overflow-visible">
              {thresholdLabels.map((label) => (
                <text
                  key={label.key}
                  x={label.xPct}
                  dx={label.dx}
                  y={11}
                  textAnchor={label.textAnchor}
                  fill="currentColor"
                >
                  {label.text}
                </text>
              ))}
            </svg>
          </div>
          <ul className="-mx-2">
            {rows.map(({ screen, model }) => {
              const isEstimated = screen.timeToReadyEvidence !== 'MEASURED';
              const readyText =
                screen.medianTimeToReadyMs === null
                  ? NOT_AVAILABLE_YET
                  : formatReadyTimePlain(screen.medianTimeToReadyMs, isEstimated);
              return (
                <li key={screen.screenKey}>
                  <a
                    href={buildScreenHref(screen.screenKey)}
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
                      onOpenScreen(screen.screenKey);
                    }}
                    className="grid min-h-[52px] border-t border-divider w-full grid-cols-[104px_minmax(0,1fr)_62px] items-center gap-3 rounded-[4px] px-2 text-left no-underline hover:bg-raised sm:grid-cols-[112px_minmax(0,1fr)_62px]"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-ink-strong">
                        {screen.label}
                      </span>
                      <StatusLabel status={screen.status} />
                    </span>
                    <span className="relative block">
                      <svg className="absolute inset-0 overflow-visible" width="100%" height="20" aria-hidden>
                        {[TIME_TO_READY_OK_MAX_MS, TIME_TO_READY_SLOW_THRESHOLD_MS].map((ms) => (
                          <line
                            key={ms}
                            x1={(ms / scaleMs) * 100 + '%'}
                            x2={(ms / scaleMs) * 100 + '%'}
                            y1="-12"
                            y2="24"
                            stroke="var(--divider)"
                          />
                        ))}
                      </svg>
                      {model ? (
                        <WaitTrack
                          model={model}
                          scaleMs={scaleMs}
                          medianMs={screen.medianTimeToReadyMs ?? 0}
                        />
                      ) : (
                        <span className="text-center text-ink-muted">—</span>
                      )}
                    </span>{' '}
                    <span className="text-right text-sm font-semibold whitespace-nowrap text-ink-strong">
                      {screen.medianTimeToReadyMs === null ? <NoValue /> : readyText}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
