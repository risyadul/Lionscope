import { TIME_TO_READY_SLOW_THRESHOLD_MS } from '@lionscope/protocol/reports';
import { NoValue, StatusGlyph } from '../console/index.ts';
import type { VisitStripPoint } from '../lib/screensModel.ts';

const STEP_PX = 13;
const HEIGHT_PX = 24;

export interface VisitStripProps {
  visits: readonly VisitStripPoint[];
  readyVisitCount: number;
  scaleMs: number;
  ariaLabel: string;
  sampledNote: string | null;
}

/** Compact SVG strip plotting each visit in order against the 1.5 s slow threshold. */
export function VisitStrip({ visits, readyVisitCount, scaleMs, ariaLabel, sampledNote }: VisitStripProps) {
  if (readyVisitCount === 0) return <NoValue />;
  const width = Math.max(STEP_PX, visits.length * STEP_PX);
  const effectiveScale = Math.max(scaleMs, TIME_TO_READY_SLOW_THRESHOLD_MS, 1);
  const yOf = (ms: number) =>
    HEIGHT_PX - 5 - (Math.min(ms, effectiveScale) / effectiveScale) * (HEIGHT_PX - 10);

  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width={width} height={HEIGHT_PX} role="img" aria-label={ariaLabel} className="block shrink-0">
        <line
          x1={0}
          x2={width}
          y1={yOf(TIME_TO_READY_SLOW_THRESHOLD_MS)}
          y2={yOf(TIME_TO_READY_SLOW_THRESHOLD_MS)}
          stroke="var(--control-line)"
          strokeDasharray="2 3"
        />
        {visits.map((visit, index) => (
          <g key={visit.visitId} data-visit-id={visit.visitId}>
            <StatusGlyph
              status={visit.status}
              cx={index * STEP_PX + STEP_PX / 2}
              cy={yOf(visit.timeToReadyMs ?? 0)}
              r={visit.status === 'ok' ? 3.25 : 3.75}
            />
          </g>
        ))}
      </svg>
      {sampledNote && (
        <span className="text-xs whitespace-nowrap text-ink-muted" aria-hidden="true">
          {sampledNote}
        </span>
      )}
    </span>
  );
}
