import { useLayoutEffect, useRef, useState } from 'react';
import {
  NOT_AVAILABLE_YET,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatAxisTimePlain,
  formatReadyTimePlain,
  type ReportStatus,
  type ScreenAnalysis,
} from '@lionscope/protocol/reports';
import { NoValue, StatusGlyph, StatusLabel } from '../../console/index.ts';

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

const BAR_FILL: Readonly<Record<ReportStatus, string>> = {
  slow: 'var(--slow)',
  sometimes_slow: 'var(--ok)',
  a_bit_slow: 'var(--mid)',
  ok: 'var(--ok)',
  unavailable: 'none',
};

function RangeBar({ screen, scaleMs }: { screen: ScreenAnalysis; scaleMs: number }) {
  const pct = (ms: number) => `${Math.min(100, Math.max(0, (ms / scaleMs) * 100)).toFixed(2)}%`;
  const medianMs = screen.medianTimeToReadyMs;
  const slowestMs = screen.slowestTimeToReadyMs;
  return (
    <svg width="100%" height="20" aria-hidden="true" className="block overflow-visible">
      {[TIME_TO_READY_OK_MAX_MS, TIME_TO_READY_SLOW_THRESHOLD_MS].map((ms) => (
        <line key={ms} x1={pct(ms)} x2={pct(ms)} y1={-12} y2={32} stroke="var(--divider)" />
      ))}
      {medianMs !== null && slowestMs !== null && (
        <>
          <line x1={pct(medianMs)} x2={pct(slowestMs)} y1={10} y2={10} stroke="var(--ink-muted)" />
          <rect width={pct(medianMs)} y={5} height={10} rx={2} fill={BAR_FILL[screen.status]} />
          {slowestMs > TIME_TO_READY_SLOW_THRESHOLD_MS ? (
            <svg x={pct(slowestMs)} y={10} className="overflow-visible">
              <StatusGlyph status="slow" cx={0} cy={0} r={3.5} />
            </svg>
          ) : (
            <line x1={pct(slowestMs)} x2={pct(slowestMs)} y1={6} y2={14} stroke="var(--ink-muted)" />
          )}
        </>
      )}
    </svg>
  );
}

export interface ScreenRankingProps {
  screens: readonly ScreenAnalysis[];
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

/** Screens ranked slowest first: typical-visit bar plus whisker out to the slowest visit. */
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

  const maxSlowest = screens.reduce(
    (max, item) => Math.max(max, item.slowestTimeToReadyMs ?? item.medianTimeToReadyMs ?? 0),
    0,
  );
  const scaleMs = Math.max(TIME_TO_READY_SLOW_THRESHOLD_MS, maxSlowest) * 1.03;
  const thresholdLabels = buildRankingThresholdLabels(scaleMs, trackWidthPx);

  return (
    <section aria-labelledby="ranking-heading" className="min-w-0 pt-3">
      <h2 id="ranking-heading" className="text-base font-semibold text-ink-strong">
        Screens, slowest first
      </h2>
      {screens.length === 0 ? (
        <p className="mt-1.5 text-xs text-ink-muted">
          {NOT_AVAILABLE_YET} — no screen visits were recorded in this session.
        </p>
      ) : (
        <>
          <p className="text-xs text-ink-muted">Bar: typical visit. Line: up to the slowest visit.</p>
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
            {screens.map((screen) => {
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
                    className="grid min-h-[44px] w-full grid-cols-[104px_minmax(0,1fr)_62px] items-center gap-3 rounded-[4px] px-2 text-left no-underline hover:bg-raised sm:grid-cols-[112px_minmax(0,1fr)_62px]"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-ink-strong">
                        {screen.label}
                      </span>
                      <StatusLabel status={screen.status} />
                    </span>
                    <RangeBar screen={screen} scaleMs={scaleMs} />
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
