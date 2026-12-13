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
  emptyMessage?: string;
  className?: string;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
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
            <span>runs at the same time</span>
          </span>
        </div>
      )}

      <div className="r-wf-body" role="img" aria-label={ariaLabel}>
        <div className="r-wf-ruler" aria-hidden="true">
          <span className="r-wf-ruler-spacer" />
          <span className="r-wf-ruler-spacer" />
          <div className="r-mono r-wf-ticks">
            <span>0</span>
            <span>{formatSeconds(safeTotal / 2)}</span>
            <span>{formatSeconds(safeTotal)}</span>
          </div>
        </div>

        {segments.map((seg, idx) => {
          const startRatio = Math.max(0, Math.min(1, seg.startMs / safeTotal));
          const widthRatio = Math.max(0, Math.min(1 - startRatio, seg.durationMs / safeTotal));
          const x = Math.round(startRatio * 1000);
          const w = seg.durationMs > 0 ? Math.max(8, Math.round(widthRatio * 1000)) : 0;
          const durClass = seg.hot
            ? 'r-mono r-wf-dur r-wf-dur--hot'
            : seg.parallel
              ? 'r-mono r-wf-dur r-wf-dur--parallel'
              : 'r-mono r-wf-dur';
          const patternId = `${hatchPatternId}-${idx}`;

          return (
            <div key={seg.id} className="r-wf-row">
              <div className="r-wf-label">
                <span className="r-wf-name">{seg.label}</span>
                {seg.note && <span className="r-wf-note">{seg.note}</span>}
              </div>
              <span className={durClass}>{formatSeconds(seg.durationMs)}</span>
              <div className="r-wf-track">
                <svg className="r-wf-svg" viewBox="0 0 1000 16" preserveAspectRatio="none" aria-hidden="true">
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
                  {w > 0 && (
                    <rect
                      x={Math.min(1000 - w, x)}
                      y={0}
                      width={w}
                      height={16}
                      fill={seg.parallel ? `url(#${patternId})` : undefined}
                      className={seg.parallel ? undefined : seg.hot ? 'r-wf-bar-hot' : 'r-wf-bar-wait'}
                    />
                  )}
                </svg>
              </div>
            </div>
          );
        })}

        {summary && (
          <p className="r-mono r-wf-summary">
            <span>{summary}</span>
            {summaryNote && <span className="r-wf-summary-note"> {summaryNote}</span>}
          </p>
        )}
      </div>
    </div>
  );
}
