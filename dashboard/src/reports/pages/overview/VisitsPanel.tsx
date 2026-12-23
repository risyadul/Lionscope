import { Help } from '../../console/Help.tsx';
import { useMemo, useState } from 'react';
import {
  NOT_AVAILABLE_YET,
  REPORT_STATUS_LABELS,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { StatusIcon } from '../../console/index.ts';
import type { ResolvedReportsTheme } from '../../lib/theme.ts';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/index.ts';
import { TimelineChart } from './TimelineChart.tsx';
import { TimelineTables } from './TimelineTables.tsx';
import { formatVisitCountPhrase } from './overviewViewModel.ts';
import { buildNamedTimeRanges, type TimelineFilter, type TimelineStatusFilter } from './timelineModel.ts';

const VISIT_STATUSES: readonly Exclude<TimelineStatusFilter, 'all'>[] = ['slow', 'a_bit_slow', 'ok'];
const TOGGLE =
  'touch-target relative inline-flex min-h-7 items-center gap-1.5 rounded-[4px] px-2 text-xs whitespace-nowrap text-ink-muted hover:text-ink-strong aria-pressed:bg-hover aria-pressed:font-medium aria-pressed:text-ink-strong aria-pressed:after:absolute aria-pressed:after:inset-x-2 aria-pressed:after:bottom-0 aria-pressed:after:h-0.5 aria-pressed:after:bg-link';

export interface VisitsPanelProps {
  analysis: SessionReportAnalysis;
  resolvedTheme: ResolvedReportsTheme;
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

/**
 * The one raised panel on Overview: timed visits and late frames per minute on one time axis,
 * with named zoom ranges, screen select, status filter buttons doubling as the legend, and table toggle.
 */
export function VisitsPanel({ analysis, resolvedTheme, buildScreenHref, onOpenScreen }: VisitsPanelProps) {
  const ranges = useMemo(() => buildNamedTimeRanges(analysis), [analysis]);
  const [rangeId, setRangeId] = useState<string>('whole');
  const [filter, setFilter] = useState<TimelineFilter>({ screenKey: 'all', status: 'all' });
  const [isTable, setIsTable] = useState(false);

  const activeRange = ranges.find((item) => item.id === rangeId) ?? ranges[0]!;
  const pickedScreen =
    filter.screenKey !== 'all'
      ? (analysis.screens.find((screen) => screen.screenKey === filter.screenKey) ?? null)
      : null;

  const { timedCount, untimedCount, statusCounts } = useMemo(() => {
    let timed = 0;
    let untimed = 0;
    const counts: Record<Exclude<TimelineStatusFilter, 'all'>, number> = {
      slow: 0,
      a_bit_slow: 0,
      ok: 0,
    };
    for (const visit of analysis.visitTimeline) {
      if (filter.screenKey !== 'all' && visit.screenKey !== filter.screenKey) continue;
      if (visit.timeToReadyMs === null) {
        untimed += 1;
        continue;
      }
      timed += 1;
      if (
        activeRange.isSubset &&
        (visit.enterMs < activeRange.startMs || visit.enterMs > activeRange.endMs)
      ) {
        continue;
      }
      if (visit.status === 'slow' || visit.status === 'a_bit_slow' || visit.status === 'ok') {
        counts[visit.status] += 1;
      }
    }
    return { timedCount: timed, untimedCount: untimed, statusCounts: counts };
  }, [analysis.visitTimeline, filter.screenKey, activeRange]);

  const slowestKey = analysis.tiles.slowestScreen.screenKey;
  const topCluster = analysis.lateFrameClusters[0] ?? null;
  const highlightedScreenKey = pickedScreen?.screenKey ?? topCluster?.screenKey ?? slowestKey ?? null;
  const highlightedScreenLabel =
    pickedScreen?.label ?? topCluster?.label ?? (slowestKey ? analysis.tiles.slowestScreen.label : null);

  const hasAnyTimelineData = analysis.visitTimeline.length > 0 || analysis.lateFramesByMinute.length > 0;

  return (
    <section aria-labelledby="visits-heading" className="report-panel px-4 pt-3 pb-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h2 id="visits-heading" className="text-base font-semibold text-ink-strong">
            Visit timeline
          </h2>
          <Help label="Reading the timeline">
            Dashed lines mark 1.0 s and 1.5 s. A square marks a slow visit, a diamond a slightly slow visit
            and a ring an OK visit. Bright bars mark minutes when the highlighted screen opened.
          </Help>
          <span className="text-xs text-ink-muted">
            {formatVisitCountPhrase(timedCount, timedCount + untimedCount)}
            {untimedCount > 0 && `, ${untimedCount.toLocaleString('en')} more without a time`}
          </span>
        </div>

        {hasAnyTimelineData && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {analysis.screens.length > 0 && (
              <Select
                value={filter.screenKey}
                onValueChange={(next) => {
                  if (typeof next === 'string') {
                    setFilter((prev) => ({ ...prev, screenKey: next }));
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label="Show visits to" className="max-w-full text-xs">
                  <SelectValue>{pickedScreen?.label ?? 'All screens'}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false} className="w-56">
                  <SelectItem value="all">All screens</SelectItem>
                  {analysis.screens.map((screen) => (
                    <SelectItem key={screen.screenKey} value={screen.screenKey}>
                      {screen.label}, {screen.visitCount.toLocaleString('en')}{' '}
                      {screen.visitCount === 1 ? 'visit' : 'visits'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <button
              type="button"
              aria-pressed={isTable}
              onClick={() => setIsTable((prev) => !prev)}
              className="link touch-target px-1 text-xs whitespace-nowrap"
            >
              {isTable ? 'Show chart' : 'Show table'}
            </button>
          </div>
        )}
      </div>

      {hasAnyTimelineData ? (
        <>
          <div className="mt-1 mb-1 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
            {ranges.length > 1 && (
              <div role="group" aria-label="Time range" className="-ml-2 flex flex-wrap items-center gap-0.5">
                {ranges.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    title={formatVisitCountPhrase(item.timedCount, item.totalCount)}
                    aria-label={item.label}
                    aria-pressed={activeRange.id === item.id}
                    onClick={() => setRangeId(item.id)}
                    className={TOGGLE}
                  >
                    {item.label === 'Whole session' ? 'All' : item.label.replace('5 min', '5m')}
                  </button>
                ))}
              </div>
            )}

            <div role="group" aria-label="Status" className="-ml-2 flex flex-wrap items-center gap-0.5">
              {VISIT_STATUSES.map((status) => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={filter.status === status}
                  onClick={() =>
                    setFilter((prev) => ({
                      ...prev,
                      status: prev.status === status ? 'all' : status,
                    }))
                  }
                  className={TOGGLE}
                >
                  <StatusIcon status={status} />
                  <span>{REPORT_STATUS_LABELS[status]}</span>
                  <span className="text-ink-muted">{statusCounts[status].toLocaleString('en')}</span>
                </button>
              ))}
            </div>
          </div>

          {isTable ? (
            <TimelineTables
              analysis={analysis}
              range={activeRange}
              filter={filter}
              highlightedScreenKey={highlightedScreenKey}
              highlightedScreenLabel={highlightedScreenLabel}
              buildScreenHref={buildScreenHref}
              onOpenScreen={onOpenScreen}
            />
          ) : (
            <TimelineChart
              analysis={analysis}
              range={activeRange}
              filter={filter}
              highlightedScreenKey={highlightedScreenKey}
              highlightedScreenLabel={highlightedScreenLabel}
              resolvedTheme={resolvedTheme}
              onOpenScreen={onOpenScreen}
            />
          )}
        </>
      ) : (
        <p className="py-6 text-xs text-ink-muted">
          {NOT_AVAILABLE_YET} — no screen visits or 10-second frame buckets were recorded in this session.
        </p>
      )}
    </section>
  );
}
