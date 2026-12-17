import { HatchPattern, segmentFill, useSvgId } from '../console/index.ts';
import type { ScreenBreakdownModel, ScreenParallelSegment } from '../lib/screensModel.ts';

const ROW_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[150px_68px_minmax(0,1fr)]';

function Bar({ startPct, widthPct, fill }: { startPct: number; widthPct: number; fill: string }) {
  const safeStart = Math.max(0, Math.min(100, startPct));
  const safeWidth = widthPct > 0 ? Math.max(0.5, Math.min(100 - safeStart, widthPct)) : 0;
  return (
    <svg
      width="100%"
      height="16"
      aria-hidden="true"
      className="col-span-2 block rounded-[3px] bg-raised sm:col-span-1"
    >
      <rect
        x={`${safeStart.toFixed(2)}%`}
        width={`${safeWidth.toFixed(2)}%`}
        height="16"
        rx="2"
        fill={fill}
      />
    </svg>
  );
}

/** Off-path parallel steps plotted in diagonal hatch so they stay distinct from waiting-path bars. */
export function ParallelRows({
  parallel,
  scaleMs,
}: {
  parallel: readonly ScreenParallelSegment[];
  scaleMs: number;
}) {
  const patternId = useSvgId();
  if (parallel.length === 0) return null;
  const effectiveScale = Math.max(scaleMs, 1);

  return (
    <div className="mt-3">
      <svg width="0" height="0" className="absolute" aria-hidden="true">
        <defs>
          <HatchPattern id={patternId} />
        </defs>
      </svg>
      <p className="mb-1.5 text-xs text-ink-muted">Ran at the same time, so it added no waiting</p>
      <ul className="space-y-2">
        {parallel.map((item) => (
          <li key={item.id} className={ROW_GRID}>
            <span className="text-ink">{item.label}</span>
            <span className="text-right whitespace-nowrap text-ink">{item.durationText}</span>
            <Bar
              startPct={0}
              widthPct={(item.durationMs / effectiveScale) * 100}
              fill={segmentFill('unexplained', patternId)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Average-visit waiting-path breakdown with overlap reconciliation, unexplained time, and parallel work. */
export function BreakdownRows({ model }: { model: ScreenBreakdownModel }) {
  const patternId = useSvgId();
  const pct = (ms: number) => (ms / model.scaleMs) * 100;

  return (
    <div>
      <svg width="0" height="0" className="absolute" aria-hidden="true">
        <defs>
          <HatchPattern id={patternId} />
        </defs>
      </svg>

      <ol className="space-y-2">
        {model.segments.map((segment) => {
          const isLargest = segment.kind === 'largest';
          const isStepEstimate = segment.kind !== 'unexplained' && segment.evidence === 'SUSPECTED';
          return (
            <li
              key={segment.id}
              data-segment={segment.id}
              data-overlap={model.hasOverlap ? 'true' : 'false'}
              className={ROW_GRID}
            >
              <span className={isLargest ? 'font-semibold text-ink-strong' : 'text-ink'}>
                {segment.label}
                {isStepEstimate && <span className="font-normal text-ink-muted"> (estimate)</span>}
              </span>
              <span
                className={`text-right whitespace-nowrap ${
                  isLargest ? 'font-semibold text-ink-strong' : 'text-ink'
                }`}
              >
                {segment.durationText}
              </span>
              <Bar
                startPct={pct(segment.startMs)}
                widthPct={pct(segment.durationMs)}
                fill={segmentFill(segment.kind, patternId)}
              />
            </li>
          );
        })}

        {model.hasOverlap && model.overlapText !== null && (
          <li className={ROW_GRID}>
            <span className="text-ink-muted">Ran at the same time (overlap)</span>
            <span className="text-right whitespace-nowrap text-ink-muted">{model.overlapText}</span>
          </li>
        )}

        <li className={`${ROW_GRID} border-t border-divider pt-2`}>
          <span className="font-medium text-ink-strong">Average visit</span>
          <span className="text-right font-semibold whitespace-nowrap text-ink-strong">
            {model.averageText}
          </span>
        </li>
      </ol>

      <ParallelRows parallel={model.parallel} scaleMs={model.parallelScaleMs} />
    </div>
  );
}
