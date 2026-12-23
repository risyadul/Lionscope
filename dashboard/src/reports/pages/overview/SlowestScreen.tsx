import { Help } from '../../console/Help.tsx';
import { ArrowUpRight, Flame, Hourglass, Monitor, ChartColumn } from 'lucide-react';
import {
  NOT_AVAILABLE_YET,
  formatMsPlain,
  formatSlowestScreenHeadline,
  type SessionComparisonAnalysis,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { StatusLabel } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { BreakdownBar } from './BreakdownBar.tsx';
import { buildBreakdown, explainAverage, formatOverlapCaption } from './breakdownModel.ts';
import { buildOtherScreenCounts, buildSlowestChangeLink } from './overviewViewModel.ts';

export interface SlowestScreenProps {
  analysis: SessionReportAnalysis;
  activeSession: ReportsSessionListItem;
  previousComparable: ReportsSessionListItem | null;
  comparison: SessionComparisonAnalysis | null;
  buildScreenHref: (screenKey: string) => string;
  buildCompareHref: (beforeId: string, afterId: string) => string;
  onOpenScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

/** A fixed-size sparkline of the latest timed observations, in recording order. */
function TimingTrend({ values }: { values: number[] }) {
  const recent = values.slice(-24);
  if (recent.length < 2) return null;
  const peak = Math.max(1, ...recent);
  const points = recent
    .map((value, index) => `${(index * 84) / (recent.length - 1)},${29 - (value / peak) * 26}`)
    .join(' ');
  return (
    <svg aria-hidden="true" width="84" height="32" viewBox="0 0 84 32" className="metric-bars">
      <polygon points={`0,32 ${points} 84,32`} fill="currentColor" opacity="0.12" />
      <polyline points={points} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" fill="none" />
    </svg>
  );
}

/** Four summary metrics and details for the highlighted screen. */
export function SlowestScreen({
  analysis,
  activeSession,
  previousComparable,
  comparison,
  buildScreenHref,
  buildCompareHref,
  onOpenScreen,
  onOpenCompare,
}: SlowestScreenProps) {
  const slowestKey = analysis.tiles.slowestScreen.screenKey;
  const screen =
    slowestKey !== null ? (analysis.screens.find((item) => item.screenKey === slowestKey) ?? null) : null;
  const breakdown = screen ? buildBreakdown(screen) : null;
  const unexplainedSegment = breakdown?.segments.find((segment) => segment.kind === 'unexplained') ?? null;
  const overlapCaption = screen && breakdown ? formatOverlapCaption(screen, breakdown) : null;
  const changeLink = buildSlowestChangeLink(screen, activeSession, previousComparable, comparison);
  const startup = analysis.tiles.startup;
  const primaryStartup = analysis.startups.primary;
  const lateFrames = analysis.tiles.lateFrames;
  const slow = analysis.screens.reduce((sum, row) => sum + row.slowVisitCount, 0);
  const timed = analysis.screens.reduce((sum, row) => sum + row.readyVisitCount, 0);

  let startupSubtitle = 'No app startup recorded';
  if (primaryStartup && primaryStartup.measuredTtidCount > 0 && primaryStartup.vitalsLimitMs !== null) {
    startupSubtitle = `${primaryStartup.label} start, limit ${formatMsPlain(primaryStartup.vitalsLimitMs)}`;
  } else if (analysis.startups.unknownCount > 0) {
    startupSubtitle = 'Launch type not available yet';
  }

  let lateFramesSubtitle = 'No frame metrics recorded';
  if (lateFrames.totalFrames > 0) {
    lateFramesSubtitle = `${lateFrames.lateFrames.toLocaleString('en')} of ${lateFrames.totalFrames.toLocaleString('en')} frames`;
    if (lateFrames.frozenFrames > 0) {
      lateFramesSubtitle += `, ${lateFrames.frozenFrames.toLocaleString('en')} frozen`;
    }
  }

  const minutes = analysis.lateFramesByMinute;
  const peak = minutes.reduce((max, m) => Math.max(max, m.lateFrames), 1);
  const hasStabilityFailures = analysis.crashesCount > 0 || analysis.anrsCount > 0;

  return (
    <>
      <div className="metrics">
        <section>
          <div>
            <Flame />
            App start
          </div>
          <strong>{startup.ttidMs === null ? NOT_AVAILABLE_YET : startup.valueLabel}</strong>
          {startup.ttidMs !== null && (
            <TimingTrend
              values={analysis.startups.runs.flatMap((run) =>
                run.launchType === primaryStartup?.launchType && run.ttidMs !== null ? [run.ttidMs] : [],
              )}
            />
          )}
          <footer className="flex w-full flex-wrap items-center gap-x-2">
            <StatusLabel status={startup.status} />
            <Help label="App start timing">{startupSubtitle}</Help>
          </footer>
        </section>
        <section aria-labelledby="slowest-heading">
          <div>
            <Monitor />
            Slowest screen
          </div>
          <strong className={screen?.status === 'slow' ? 'figure-hero text-slow-text' : 'figure-hero'}>
            {analysis.tiles.slowestScreen.valueLabel}
          </strong>
          {screen && (
            <TimingTrend
              values={analysis.visitTimeline.flatMap((visit) =>
                visit.screenKey === slowestKey && visit.timeToReadyMs !== null ? [visit.timeToReadyMs] : [],
              )}
            />
          )}
          <footer className="flex w-full flex-wrap items-center gap-x-2">
            <h2
              id="slowest-heading"
              aria-label={screen ? formatSlowestScreenHeadline(screen) : analysis.headline}
            >
              {screen?.label ?? analysis.headline}
            </h2>
            {screen && <StatusLabel status={screen.status} />}
            {changeLink && (
              <a
                title={changeLink.text}
                aria-label={changeLink.text}
                href={buildCompareHref(changeLink.beforeId, changeLink.afterId)}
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
                  onOpenCompare(changeLink.beforeId, changeLink.afterId);
                }}
                className="link touch-target inline-flex items-center text-left"
              >
                <ArrowUpRight size={16} />
              </a>
            )}
            <Help label="Slowest screen timing">
              <p>
                {screen ? formatSlowestScreenHeadline(screen) : analysis.headline}. Median on a typical visit
                with ready timing.
              </p>
              <p>
                Other screens ·{' '}
                {buildOtherScreenCounts(analysis.screens, slowestKey)
                  .map((c) => c.label)
                  .join(', ') || 'None'}
              </p>
              {changeLink && <p>{changeLink.text}</p>}
              {screen && (
                <section aria-labelledby="where-heading" className="min-w-0">
                  <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h2 id="where-heading" className="text-base font-semibold text-ink-strong">
                      Where its time goes
                    </h2>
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
                      className="link touch-target inline-flex items-center text-sm"
                    >
                      Open {screen.label}
                    </a>
                  </div>
                  {breakdown ? (
                    <>
                      <BreakdownBar model={breakdown} screenLabel={screen.label} />
                      <p className="mt-1.5 text-xs text-ink-muted">
                        {explainAverage(screen, breakdown)}
                        {overlapCaption ? ` ${overlapCaption}` : ''}
                        {unexplainedSegment
                          ? ` Striped: ${formatMsPlain(unexplainedSegment.durationMs, { estimated: unexplainedSegment.isEstimated })} with no step recorded.`
                          : ''}
                      </p>
                    </>
                  ) : (
                    <p className="text-xs text-ink-muted">
                      {screen.readyVisitCount === 0
                        ? `${NOT_AVAILABLE_YET} — no timed visits were recorded for ${screen.label}.`
                        : `No waiting-path breakdown was recorded for ${screen.label}.`}
                    </p>
                  )}
                </section>
              )}
            </Help>
          </footer>
        </section>
        <section>
          <div>
            <Hourglass />
            Slow visits
          </div>
          {timed ? (
            <>
              <strong>
                {slow}
                <small> / {timed}</small>
              </strong>
              <span
                className="micro ml-auto"
                role="img"
                aria-label={slow + ' slow of ' + timed + ' timed visits'}
              >
                <span style={{ width: (slow / timed) * 100 + '%' }} />
              </span>
            </>
          ) : (
            NOT_AVAILABLE_YET
          )}
        </section>
        <section>
          <div>
            <ChartColumn />
            Late frames
          </div>
          <strong>{lateFrames.latePercent === null ? NOT_AVAILABLE_YET : lateFrames.valueLabel}</strong>
          {minutes.length > 0 && (
            <svg className="ml-auto" aria-hidden width="76" height="22" viewBox="0 0 76 22">
              {minutes.slice(-15).map((m, index) => {
                const h = (m.lateFrames / peak) * 22;
                return (
                  <rect
                    key={m.minuteIndex}
                    x={index * 5}
                    width={3}
                    y={22 - h}
                    height={h}
                    fill="var(--action)"
                  />
                );
              })}
            </svg>
          )}
          <footer className="flex w-full flex-wrap items-center gap-x-2">
            <StatusLabel status={lateFrames.status} />
            <Help label="Frame totals">
              <p>{lateFramesSubtitle}</p>
              {minutes.length > 0 && (
                <p>
                  The chart shows late frames per minute for the last {Math.min(minutes.length, 15)} recorded
                  buckets.
                </p>
              )}
            </Help>
          </footer>
        </section>
      </div>
      {hasStabilityFailures && (
        <p role="status" className="report-panel px-4 py-2 text-sm text-slow-text">
          Stability · {analysis.tiles.stability.valueLabel}
        </p>
      )}
    </>
  );
}
