import { useId } from 'react';
import { NOT_AVAILABLE_YET } from '@lionscope/protocol/reports';
import './waterfall.css';

export interface WaterfallSegment {
  id: string;
  label: string;
  note?: string;
  startMs: number;
  durationMs: number;
  parallel?: boolean;
  hot?: boolean;
}

export interface WaterfallProps {
  segments: readonly WaterfallSegment[];
  totalMs: number;
  summary?: string;
  summaryNote?: string;
  ariaLabel: string;
  showLegend?: boolean;
  /**
   * `timeline` (default) positions are real start times. `aggregate` positions are only a layout of totals,
   * so assistive text omits start times and hatched work is described as off the waiting path.
   */
  timing?: 'timeline' | 'aggregate';
  emptyMessage?: string;
  className?: string;
}

/** Rounds to the nearest 10 ms, the precision every waterfall number is shown at. */
export function roundWaterfallMs(ms: number): number {
  return Math.round(ms / 10) * 10;
}

/** Seconds with two decimals after 10 ms rounding (`565` → `0.57`), shared by rows, ruler and path sums. */
export function formatWaterfallSecondsValue(ms: number): string {
  return (roundWaterfallMs(ms) / 1000).toFixed(2);
}

function formatSeconds(ms: number): string {
  return `${formatWaterfallSecondsValue(ms)} s`;
}

/**
 * Waiting-path vs parallel waterfall breakdown chart.
 * Uses container queries to stack label/duration above full-width bars on phones so labels never overlap.
 */
export function Waterfall({
  segments,
  totalMs,
  summary,
  summaryNote,
  ariaLabel,
  showLegend = true,
  timing = 'timeline',
  emptyMessage = NOT_AVAILABLE_YET,
  className,
}: WaterfallProps) {
  const rawId = useId();
  const hatchPatternId = `r-wf-hatch-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const safeTotal = totalMs > 0 ? totalMs : Math.max(...segments.map((s) => s.startMs + s.durationMs), 0);

  if (segments.length === 0 || safeTotal <= 0) {
    return <p className="r-wf-empty">{emptyMessage}</p>;
  }

  return (
    <div className={className ? `r-wf ${className}` : 'r-wf'}>
      {showLegend && (
        <div className="r-wf-legend">
          <span className="r-wf-legend-item">
            <span className="r-wf-swatch r-wf-swatch--hot" aria-hidden="true" />
            <span>longest step on the waiting path</span>
          </span>
          <span className="r-wf-legend-item">
            <span className="r-wf-swatch r-wf-swatch--wait" aria-hidden="true" />
            <span>waiting path</span>
          </span>
          <span className="r-wf-legend-item">
            <span className="r-wf-swatch r-hatch" aria-hidden="true" />
            <span>{timing === 'aggregate' ? 'off the waiting path' : 'runs at the same time'}</span>
          </span>
        </div>
      )}

      <figure className="r-wf-body" aria-label={ariaLabel}>
        <div className="r-wf-ruler" aria-hidden="true">
          <span className="r-wf-ruler-spacer" />
          <span className="r-wf-ruler-spacer" />
          <div className="r-mono r-wf-ticks">
            <span>0</span>
            <span>{formatSeconds(safeTotal / 2)}</span>
            <span>{formatSeconds(safeTotal)}</span>
          </div>
        </div>

        <ol className="r-wf-list">
          {segments.map((seg, idx) => {
            const startRatio = Math.max(0, Math.min(1, seg.startMs / safeTotal));
            const widthRatio = Math.max(0, Math.min(1 - startRatio, seg.durationMs / safeTotal));
            const startPct = startRatio * 100;
            const widthPct = seg.durationMs > 0 ? Math.max(0.8, widthRatio * 100) : 0;
            const clampedStartPct = Math.max(0, Math.min(100 - widthPct, startPct));
            const durClass = seg.hot
              ? 'r-mono r-wf-dur r-wf-dur--hot'
              : seg.parallel
                ? 'r-mono r-wf-dur r-wf-dur--parallel'
                : 'r-mono r-wf-dur';
            const roleText =
              timing === 'aggregate'
                ? seg.parallel
                  ? 'off the waiting path, not added to the waiting path'
                  : seg.hot
                    ? 'longest step on the waiting path'
                    : 'waiting path'
                : seg.parallel
                  ? `runs at the same time, starts at ${formatSeconds(seg.startMs)}`
                  : seg.hot
                    ? `longest step on the waiting path, starts at ${formatSeconds(seg.startMs)}`
                    : `waiting path, starts at ${formatSeconds(seg.startMs)}`;
            const patternId = `${hatchPatternId}-${idx}`;

            return (
              <li key={seg.id} className="r-wf-row">
                <div className="r-wf-label">
                  <span className="r-wf-name">{seg.label}</span>
                  {seg.note && <span className="r-wf-note">{seg.note}</span>}
                  <span className="r-sr-only"> ({roleText})</span>
                </div>
                <span className={durClass}>{formatSeconds(seg.durationMs)}</span>
                <div className="r-wf-track" aria-hidden="true">
                  <svg className="r-wf-svg" width="100%" height={16} aria-hidden="true">
                    {seg.parallel && (
                      <defs>
                        <pattern
                          id={patternId}
                          width={8}
                          height={8}
                          patternUnits="userSpaceOnUse"
                          patternTransform="rotate(45)"
                        >
                          <rect width={8} height={8} className="r-wf-hatch-a" />
                          <rect width={3} height={8} className="r-wf-hatch-b" />
                        </pattern>
                      </defs>
                    )}
                    {widthPct > 0 && (
                      <rect
                        x={`${clampedStartPct.toFixed(3)}%`}
                        y={0}
                        width={`${widthPct.toFixed(3)}%`}
                        height={16}
                        fill={seg.parallel ? `url(#${patternId})` : undefined}
                        className={seg.parallel ? undefined : seg.hot ? 'r-wf-bar-hot' : 'r-wf-bar-wait'}
                      />
                    )}
                  </svg>
                </div>
              </li>
            );
          })}
        </ol>

        {summary && (
          <figcaption className="r-mono r-wf-summary">
            <span>{summary}</span>
            {summaryNote && <span className="r-wf-summary-note"> {summaryNote}</span>}
          </figcaption>
        )}
      </figure>
    </div>
  );
}
