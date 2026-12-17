import { formatMsPlain } from '@lionscope/protocol/reports';
import { HatchPattern, segmentFill, useSvgId } from '../../console/index.ts';
import type { BreakdownModel, BreakdownSegment } from './breakdownModel.ts';

const NARROW_PCT = 18;
const MAX_ALIGNED_LABELS = 3;

function canAlignLabelsUnderBar(segments: readonly BreakdownSegment[], totalScaleMs: number): boolean {
  const labeled = segments.filter((segment) => segment.kind !== 'unexplained');
  if (labeled.length === 0 || labeled.length > MAX_ALIGNED_LABELS) return false;
  let consecutiveNarrow = 0;
  for (const segment of labeled) {
    const pct = (segment.durationMs / totalScaleMs) * 100;
    if (pct < NARROW_PCT) {
      consecutiveNarrow += 1;
      if (consecutiveNarrow >= 2) return false;
    } else {
      consecutiveNarrow = 0;
    }
  }
  return true;
}

export interface BreakdownBarProps {
  model: BreakdownModel;
  screenLabel: string;
}

/**
 * Renders where a screen's average visit time went:
 * - `'stacked'` lays sequential waiting steps plus striped unexplained time end-to-end.
 * - `'overlapping'` draws every step from `0 s` on its own track so overlapping steps are never summed end-to-end.
 */
export function BreakdownBar({ model, screenLabel }: BreakdownBarProps) {
  const patternId = useSvgId();
  const scaleMs = Math.max(1, model.scaleMs);
  const pct = (ms: number) => Math.max(0, Math.min(100, (ms / scaleMs) * 100));

  const description = model.segments
    .map(
      (segment) =>
        `${segment.label} ${formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}`,
    )
    .join(', ');
  const overlapEstimated =
    model.isAverageEstimated ||
    model.segments.some((segment) => segment.kind !== 'unexplained' && segment.isEstimated);
  const overlapNote =
    model.overlapMs > 0
      ? `; ${formatMsPlain(model.overlapMs, { estimated: overlapEstimated })} step overlap`
      : '';
  const visitPhrase = `${formatMsPlain(model.averageMs, { estimated: model.isAverageEstimated })}${overlapNote}`;

  if (model.layout === 'overlapping') {
    return (
      <figure
        role="img"
        aria-label={`Average ${screenLabel} visit, ${visitPhrase}: ${description}`}
        data-layout="overlapping"
      >
        <svg width="0" height="0" className="absolute" aria-hidden="true">
          <defs>
            <HatchPattern id={patternId} />
          </defs>
        </svg>
        <ol className="space-y-1.5">
          {model.segments.map((segment) => {
            const widthPct = Math.max(1, pct(segment.durationMs));
            return (
              <li
                key={segment.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-xs sm:grid-cols-[118px_minmax(0,1fr)_56px]"
              >
                <span
                  className={`truncate ${
                    segment.kind === 'largest' ? 'font-semibold text-ink-strong' : 'text-ink'
                  }`}
                >
                  {segment.label}
                </span>
                <span
                  className={`text-right sm:col-start-3 sm:row-start-1 ${
                    segment.kind === 'largest' ? 'font-semibold text-ink-strong' : 'text-ink'
                  }`}
                >
                  {formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}
                </span>
                <svg
                  width="100%"
                  height="12"
                  aria-hidden="true"
                  className="col-span-2 block rounded-[3px] bg-track sm:col-span-1 sm:col-start-2 sm:row-start-1"
                >
                  <rect
                    x="0"
                    width={`${widthPct.toFixed(2)}%`}
                    height="12"
                    rx="2"
                    fill={segmentFill(segment.kind, patternId)}
                  />
                </svg>
              </li>
            );
          })}
        </ol>
      </figure>
    );
  }

  const alignDesktop = canAlignLabelsUnderBar(model.segments, scaleMs);

  return (
    <figure
      role="img"
      aria-label={`Average ${screenLabel} visit, ${visitPhrase}: ${description}`}
      data-layout="stacked"
    >
      <div className="flex h-7 gap-0.5 overflow-hidden rounded-[3px]">
        {model.segments.map((segment) => (
          <svg
            key={segment.id}
            width={`${pct(segment.durationMs).toFixed(2)}%`}
            height="28"
            className="block min-w-0"
          >
            {segment.kind === 'unexplained' && (
              <defs>
                <HatchPattern id={patternId} />
              </defs>
            )}
            <rect width="100%" height="28" fill={segmentFill(segment.kind, patternId)} />
          </svg>
        ))}
      </div>

      {alignDesktop && (
        <div className="mt-1.5 hidden gap-0.5 text-xs leading-4 whitespace-nowrap sm:flex" aria-hidden="true">
          {model.segments.map((segment) => {
            const segmentPct = pct(segment.durationMs);
            return (
              <div
                key={segment.id}
                style={{ width: `${segmentPct.toFixed(2)}%` }}
                className={`flex min-w-0 shrink-0 flex-col ${
                  segment.startMs > 0 && segmentPct < NARROW_PCT ? 'items-end' : ''
                }`}
              >
                {segment.kind !== 'unexplained' && (
                  <>
                    <span
                      className={segment.kind === 'largest' ? 'font-semibold text-ink-strong' : 'text-ink'}
                    >
                      {formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}
                    </span>
                    <span className="truncate text-ink-muted">{segment.label}</span>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div
        className={`mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs leading-4 ${
          alignDesktop ? 'sm:hidden' : ''
        }`}
        aria-hidden="true"
      >
        {model.segments
          .filter((segment) => segment.kind !== 'unexplained')
          .map((segment) => (
            <div key={segment.id} className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
              <svg width="8" height="8" className="shrink-0 self-center" aria-hidden="true">
                <rect width="8" height="8" rx="1.5" fill={segmentFill(segment.kind, patternId)} />
              </svg>
              <span className={segment.kind === 'largest' ? 'font-semibold text-ink-strong' : 'text-ink'}>
                {formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}
              </span>
              <span className="text-ink-muted">{segment.label}</span>
            </div>
          ))}
      </div>
    </figure>
  );
}
