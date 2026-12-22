import { formatMsPlain } from '@lionscope/protocol/reports';
import { HatchPattern, useSvgId } from '../../console/index.ts';
import type { BreakdownModel, BreakdownSegment } from './breakdownModel.ts';

const categories = new Map([
  ['api', ['API', 'accent']],
  ['db', ['DB', 'db']],
  ['inflate', ['Layout inflate', 'inflate']],
  ['main_thread', ['Main thread', 'main']],
  ['third_party_sdk', ['3P SDK', 'third']],
  ['unexplained', ['Unattributed', 'ink-muted']],
  ['image', ['Image', 'data-1']],
  ['other', ['Other', 'data-2']],
]);
function color(id: string) {
  return 'var(--' + (categories.get(id)?.[1] ?? 'ink-muted') + ')';
}
function fill(segment: BreakdownSegment, id: string) {
  return segment.kind === 'unexplained' ? 'url(#' + id + ')' : color(segment.id);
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
                    fill={fill(segment, patternId)}
                  />
                </svg>
              </li>
            );
          })}
        </ol>
      </figure>
    );
  }

  return (
    <figure
      role="img"
      aria-label={`Average ${screenLabel} visit, ${visitPhrase}: ${description}`}
      data-layout="stacked"
    >
      <WaitTrack model={model} scaleMs={scaleMs} />
      <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-3 lg:grid-cols-6" aria-hidden>
        {model.segments.map((segment) => (
          <div key={segment.id}>
            <span className="flex items-center gap-1 text-ink-muted">
              <span
                className={segment.kind === 'unexplained' ? 'bar-striped size-2' : 'size-2'}
                style={segment.kind === 'unexplained' ? undefined : { background: color(segment.id) }}
              />
              {categories.get(segment.id)?.[0] ?? segment.label}
            </span>
            <strong className="text-base">
              {formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}
            </strong>
          </div>
        ))}
      </div>
    </figure>
  );
}

/** One lane per category when steps overlap. Never add concurrent durations. */
export function WaitTrack({
  model,
  scaleMs,
  medianMs,
}: {
  model: BreakdownModel;
  scaleMs: number;
  medianMs?: number;
}) {
  const id = useSvgId();
  const lanes = model.layout === 'overlapping' ? model.segments.length : 1;
  // Ranking scales the whole stack to the median. Keep the original means in tooltips.
  const extent = (medianMs ?? model.scaleMs) / Math.max(1, scaleMs);
  const basis =
    medianMs !== undefined && model.layout === 'stacked'
      ? model.segments.reduce((sum, segment) => sum + segment.durationMs, 0)
      : model.scaleMs;
  const pct = (ms: number) => (ms / basis) * extent * 100 + '%';
  return (
    <svg width="100%" height={lanes === 1 ? 12 : lanes * 5} aria-hidden className="block rounded-sm bg-track">
      <defs>
        <HatchPattern id={id} />
      </defs>
      {lanes > 1 && medianMs !== undefined && (
        <rect width={pct(basis)} height="100%" fill="var(--data-2)" fillOpacity="0.25" />
      )}
      {model.segments.map((segment, i) => (
        <rect
          key={segment.id}
          x={pct(segment.startMs)}
          y={lanes === 1 ? 0 : i * 5}
          width={pct(segment.durationMs)}
          height={lanes === 1 ? 12 : 4}
          fill={fill(segment, id)}
          stroke="var(--panel)"
          strokeWidth={1}
        >
          <title>
            {segment.label} {formatMsPlain(segment.durationMs, { estimated: segment.isEstimated })}
            {medianMs !== undefined ? ' on average' : ''}
          </title>
        </rect>
      ))}
    </svg>
  );
}
