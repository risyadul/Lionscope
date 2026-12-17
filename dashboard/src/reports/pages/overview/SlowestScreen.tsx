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

/** Answers Overview's first question: slowest screen + hero figure, breakdown, comparison link, and summary list. */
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
  const otherCounts = buildOtherScreenCounts(analysis.screens, screen?.screenKey ?? null);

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

  const hasStabilityFailures = analysis.crashesCount > 0 || analysis.anrsCount > 0;

  return (
    <div className="grid items-start gap-x-10 gap-y-5 md:grid-cols-2 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,1.25fr)_300px]">
      <section aria-labelledby="slowest-heading" className="min-w-0">
        <h1 id="slowest-heading" className="text-lg font-semibold break-words text-ink-strong">
          {screen ? formatSlowestScreenHeadline(screen) : analysis.headline}
        </h1>
        {screen && screen.medianTimeToReadyMs !== null ? (
          <div className="mt-2 flex flex-wrap items-end gap-x-3.5 gap-y-2">
            <span
              className={`figure-hero whitespace-nowrap ${
                screen.status === 'slow' ? 'text-slow' : 'text-ink-strong'
              }`}
            >
              {analysis.tiles.slowestScreen.valueLabel}
            </span>
            <div className="min-w-0 space-y-0.5 pb-0.5 text-sm">
              <StatusLabel status={screen.status} isLoud />
              <p>
                {screen.readyVisitCount < screen.visitCount
                  ? 'on a typical timed visit'
                  : 'on a typical visit'}
              </p>
              {changeLink && (
                <a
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
                  {changeLink.text}
                </a>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-2 space-y-1 text-sm">
            <StatusLabel status="unavailable" />
            <p className="text-ink-muted">
              {analysis.screens.length === 0
                ? 'No screen visits recorded yet'
                : `${analysis.screens.length} ${analysis.screens.length === 1 ? 'screen' : 'screens'} without ready timing`}
            </p>
          </div>
        )}
      </section>

      {screen && (
        <section aria-labelledby="where-heading" className="min-w-0">
          <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 id="where-heading" className="text-base font-semibold text-ink-strong">
              Where its time goes
            </h2>
            <a
              href={buildScreenHref(screen.screenKey)}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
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
                  ? ` Striped: ${formatMsPlain(unexplainedSegment.durationMs)} with no step recorded.`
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

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm md:col-span-2 xl:col-span-1">
        <dt className="text-ink-muted">App start</dt>
        <dd className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            {startup.ttidMs !== null && (
              <span className="font-semibold text-ink-strong">{startup.valueLabel}</span>
            )}
            <StatusLabel status={startup.status} />
          </span>
          <span className="block text-xs text-ink-muted">{startupSubtitle}</span>
        </dd>

        <dt className="text-ink-muted">Late frames</dt>
        <dd className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            {lateFrames.latePercent !== null && (
              <span className="font-semibold text-ink-strong">{lateFrames.valueLabel}</span>
            )}
            <StatusLabel status={lateFrames.status} />
          </span>
          <span className="block text-xs text-ink-muted">{lateFramesSubtitle}</span>
        </dd>

        <dt className="text-ink-muted">Other screens</dt>
        <dd className="min-w-0 text-ink">
          {otherCounts.length > 0 ? (
            otherCounts.map((item, index) => (
              <span key={item.status}>
                {index > 0 ? ', ' : ''}
                {item.label}
              </span>
            ))
          ) : (
            <span className="text-ink-muted">
              {analysis.screens.length === 0 ? 'No screens recorded yet' : 'None'}
            </span>
          )}
        </dd>

        {hasStabilityFailures && (
          <>
            <dt className="text-ink-muted">Stability</dt>
            <dd className="min-w-0 font-semibold text-slow-text">{analysis.tiles.stability.valueLabel}</dd>
          </>
        )}
      </dl>
    </div>
  );
}
