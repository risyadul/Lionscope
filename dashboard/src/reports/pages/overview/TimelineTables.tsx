import { useMemo, useState } from 'react';
import { MINUTE_MS, formatReadyTimePlain, type SessionReportAnalysis } from '@lionscope/protocol/reports';
import { NoValue, StatusLabel } from '../../console/index.ts';
import { Button } from '../../primitives/index.ts';
import { formatClock, isVisitMatch, type TimelineFilter, type TimelineRange } from './timelineModel.ts';

const PAGE_SIZE = 200;
const HEAD = 'sticky top-0 bg-panel py-1.5 pr-3 text-left font-medium text-ink-muted';
const CELL = 'border-t border-divider py-1 pr-3';

export interface TimelineTablesProps {
  analysis: SessionReportAnalysis;
  range: TimelineRange;
  filter: TimelineFilter;
  highlightedScreenKey: string | null;
  highlightedScreenLabel: string | null;
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

/** Accessible tabular alternative to `TimelineChart`, paged in batches of 200 so 10,000-visit sessions stay fast. */
export function TimelineTables(props: TimelineTablesProps) {
  const filterKey = `${props.analysis.sessionId}:${props.range.id}:${props.filter.screenKey}:${props.filter.status}`;
  return <TimelineTablesInner key={filterKey} {...props} />;
}

function TimelineTablesInner({
  analysis,
  range,
  filter,
  highlightedScreenKey,
  highlightedScreenLabel,
  buildScreenHref,
  onOpenScreen,
}: TimelineTablesProps) {
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const visits = useMemo(
    () =>
      analysis.visitTimeline.filter(
        (visit) =>
          (!range.isSubset || (visit.enterMs >= range.startMs && visit.enterMs <= range.endMs)) &&
          isVisitMatch(visit, filter),
      ),
    [analysis.visitTimeline, range.isSubset, range.startMs, range.endMs, filter],
  );

  const minutes = useMemo(
    () =>
      analysis.lateFramesByMinute.filter(
        (bucket) =>
          !range.isSubset || (bucket.startMs + MINUTE_MS > range.startMs && bucket.startMs < range.endMs),
      ),
    [analysis.lateFramesByMinute, range.isSubset, range.startMs, range.endMs],
  );

  const visibleVisits = visits.slice(0, visibleLimit);
  const hasMoreVisits = visits.length > visibleLimit;

  return (
    <div className="grid gap-x-8 gap-y-4 text-xs sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <div className="flex flex-col gap-2">
        <div className="h-[336px] overflow-auto" tabIndex={0} role="region" aria-label="Visits table">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th scope="col" className={HEAD}>
                  Opened at
                </th>
                <th scope="col" className={HEAD}>
                  Screen
                </th>
                <th scope="col" className={`${HEAD} text-right`}>
                  Time to ready
                </th>
                <th scope="col" className={HEAD}>
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleVisits.map((visit) => (
                <tr key={visit.visitId}>
                  <td className={`${CELL} font-mono whitespace-nowrap`}>{formatClock(visit.enterMs)}</td>
                  <th scope="row" className={`${CELL} text-left font-normal`}>
                    <a
                      href={buildScreenHref(visit.screenKey)}
                      className="link"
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
                        onOpenScreen(visit.screenKey);
                      }}
                    >
                      {visit.label}
                    </a>
                  </th>
                  <td className={`${CELL} text-right whitespace-nowrap`}>
                    {visit.timeToReadyMs === null ? (
                      <NoValue />
                    ) : (
                      formatReadyTimePlain(visit.timeToReadyMs, visit.evidence === 'SUSPECTED')
                    )}
                  </td>
                  <td className={CELL}>
                    <StatusLabel status={visit.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {visits.length > PAGE_SIZE && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
            <span>
              Showing {visibleVisits.length.toLocaleString('en')} of {visits.length.toLocaleString('en')}{' '}
              visits
            </span>
            {hasMoreVisits && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
              >
                Show {Math.min(PAGE_SIZE, visits.length - visibleLimit)} more
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="h-[336px] overflow-auto" tabIndex={0} role="region" aria-label="Late frames table">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th scope="col" className={HEAD}>
                Minute
              </th>
              <th scope="col" className={`${HEAD} text-right`}>
                Late frames
              </th>
              <th scope="col" className={HEAD}>
                {highlightedScreenLabel ? `${highlightedScreenLabel} opened` : 'Screens opened'}
              </th>
            </tr>
          </thead>
          <tbody>
            {minutes.map((bucket) => (
              <tr key={bucket.minuteIndex}>
                <th scope="row" className={`${CELL} text-left font-normal`}>
                  {bucket.minuteIndex + 1}
                </th>
                <td className={`${CELL} text-right font-mono`}>{bucket.lateFrames.toLocaleString('en')}</td>
                <td className={CELL}>
                  {highlightedScreenKey
                    ? bucket.screenOpens.some((item) => item.screenKey === highlightedScreenKey)
                      ? 'Yes'
                      : 'No'
                    : bucket.screenOpens.length > 0
                      ? bucket.screenOpens.map((item) => item.label).join(', ')
                      : 'None'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
