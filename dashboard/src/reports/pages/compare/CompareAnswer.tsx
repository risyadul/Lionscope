import { ScreenName } from '../../components/ScreenName.tsx';
import { Help } from '../../console/Help.tsx';
import {
  COMPARISON_MIN_VISITS_PER_SIDE,
  formatMsPlain,
  formatReadyTimePlain,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import { formatDelta } from '../../lib/formatDelta.ts';
import { VerdictLabel } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import {
  buildAppStartSummary,
  comparisonLaunchType,
  buildLateFramesSummary,
  buildSameSetupSummary,
  findNearestMissingVisits,
  sideName,
  type CompareMetricSummary,
} from '../../lib/compareModel.ts';

export interface CompareAnswerProps {
  comparison: SessionComparisonAnalysis;
  before: ReportsSessionListItem;
  after: ReportsSessionListItem;
  onOpenScreen: (screenKey: string, sessionId: string) => void;
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Scale within one metric only. Exact readings remain in the adjacent help. */
function MetricBars({ before, after }: { before: number | null; after: number | null }) {
  if (before === null || after === null) return null;
  const scale = Math.max(before, after);
  if (!scale) return null;
  return (
    <svg className="metric-bars" aria-hidden="true" width="92" height="32">
      <rect width="100%" height="4" y="4" rx="2" fill="var(--track)" />
      <rect width="100%" height="10" y="18" rx="3" fill="var(--track)" />
      <rect width={(before / scale) * 100 + '%'} height="4" y="4" rx="2" fill="var(--data-line)" />
      <rect width={(after / scale) * 100 + '%'} height="10" y="18" rx="3" fill="currentColor" />
    </svg>
  );
}

function ChangeFigure({
  comparison,
  before,
  after,
}: {
  comparison: SessionComparisonAnalysis;
  before: ReportsSessionListItem;
  after: ReportsSessionListItem;
}) {
  const { outcome, mainScreenKey } = comparison.verdict;
  if (outcome !== 'slower' && outcome !== 'faster' && outcome !== 'mixed') return null;
  const mainRow = comparison.screens.find((row) => row.screenKey === mainScreenKey) ?? null;
  if (!mainRow || mainRow.deltaMedianMs === null || !mainRow.before || !mainRow.after) return null;
  if (mainRow.verdict !== 'slower' && mainRow.verdict !== 'faster') return null;

  const beforeText = formatReadyTimePlain(
    mainRow.before.medianTimeToReadyMs,
    mainRow.before.timeToReadyEvidence === 'SUSPECTED',
  );
  const afterText = formatReadyTimePlain(
    mainRow.after.medianTimeToReadyMs,
    mainRow.after.timeToReadyEvidence === 'SUSPECTED',
  );
  const hasUntimed =
    mainRow.before.readyVisitCount < mainRow.before.visitCount ||
    mainRow.after.readyVisitCount < mainRow.after.visitCount;
  const visitNoun = hasUntimed ? 'timed visits' : 'visits';

  return (
    <>
      <strong className={`figure-hero ${mainRow.verdict === 'slower' ? 'text-slow' : 'text-ink-strong'}`}>
        {formatDelta(mainRow.deltaMedianMs, { estimated: mainRow.isEstimated })}
      </strong>
      <MetricBars before={mainRow.before.medianTimeToReadyMs} after={mainRow.after.medianTimeToReadyMs} />
      <span className="inline-flex w-full items-center gap-1 text-sm">
        <VerdictLabel verdict={mainRow.verdict} label={mainRow.verdictLabel} isLoud />
        <Help label="Visit counts and versions">
          <p>
            {beforeText} in {sideName(before, after)}, {afterText} in {sideName(after, before)}
          </p>
          <p className="text-ink-muted">
            on a typical visit, from {mainRow.before.readyVisitCount} and {mainRow.after.readyVisitCount}{' '}
            {visitNoun}
          </p>
        </Help>
      </span>
    </>
  );
}

/** Plain explanation of why Compare reached its outcome and what the reader can do next. */
function Explanation({ comparison, before, after, onOpenScreen }: CompareAnswerProps) {
  const { outcome, details, mainScreenKey } = comparison.verdict;

  if (outcome === 'no_real_change') {
    const largest =
      comparison.screens.find((row) => row.screenKey === mainScreenKey) ??
      comparison.screens.find((row) => row.verdict === 'no_real_change') ??
      null;
    const beforeVer = before.header.app.versionName?.trim() ?? '';
    const afterVer = after.header.app.versionName?.trim() ?? '';
    const sameVersion =
      beforeVer === afterVer && before.header.app.versionCode === after.header.app.versionCode;

    return (
      <>
        {largest && largest.deltaMedianMs !== null && largest.deadbandMs !== null && (
          <p>
            The largest difference is{' '}
            {formatMsPlain(Math.abs(largest.deltaMedianMs), { estimated: largest.isEstimated })}, on{' '}
            {largest.label}. There, anything under {formatMsPlain(largest.deadbandMs)} can happen between two
            runs of the same app.
          </p>
        )}
        {sameVersion ? (
          <p>Both sessions ran {afterVer || 'the same build'}, so this is what you would expect.</p>
        ) : largest ? (
          <p>
            Expected a difference? Check that the new build was running, then{' '}
            <button type="button" onClick={() => onOpenScreen(largest.screenKey, after.id)} className="link">
              open {largest.label}
            </button>{' '}
            and compare its steps.
          </p>
        ) : (
          <p>Expected a difference? Check that the new build was running and inspect the steps below.</p>
        )}
        {details.length > 0 && <p>{details.join(' ')}</p>}
      </>
    );
  }

  if (outcome === 'not_enough_data') {
    const nearest = findNearestMissingVisits(comparison)[0];
    return (
      <>
        <p>
          A screen needs {COMPARISON_MIN_VISITS_PER_SIDE} timed visits in both sessions. No screen has that
          here, so any difference could be chance.
        </p>
        {nearest && (
          <p>
            <strong className="font-medium text-ink-strong">
              Record {nearest.missingAfter > 0 ? sideName(after, before) : sideName(before, after)} again
            </strong>{' '}
            and open each screen you care about at least {COMPARISON_MIN_VISITS_PER_SIDE} times.{' '}
            {nearest.label} is closest: it needs{' '}
            {pluralize(Math.max(nearest.missingAfter, nearest.missingBefore), 'more visit')}.
          </p>
        )}
        {details.length > 0 && <p>{details.join(' ')}</p>}
      </>
    );
  }

  if (outcome === 'not_available') {
    return (
      <>
        <p>
          {comparison.screens.length === 0
            ? 'Neither session recorded any screen visits. Open the screens you care about while profiling with the Lionscope SDK, then compare again.'
            : comparison.pairedSummary.pairedCount === 0
              ? 'The two sessions did not open any shared screen. Open the same screens in both sessions, then compare again.'
              : 'No screen has a recorded time to ready in both sessions. Call Lionscope.reportFullyDrawn() or Activity.reportFullyDrawn() on the screens you care about and record again.'}
        </p>
        {details.length > 0 && <p>{details.join(' ')}</p>}
      </>
    );
  }

  return details.length > 0 ? <p>{details.join(' ')}</p> : null;
}

function MetricRow({
  summary,
  readings,
}: {
  summary: CompareMetricSummary;
  readings: { before: number | null; after: number | null };
}) {
  return (
    <section>
      <div>
        <span>{summary.label}</span>
        <Help label={summary.label + ' calculation'}>
          <span>{summary.value}</span>
          <p>{summary.note}</p>
        </Help>
      </div>
      {summary.delta && (
        <>
          <strong className={summary.verdict === 'slower' ? 'text-slow-text' : 'text-ink-strong'}>
            {summary.delta}
          </strong>
          <MetricBars {...readings} />
        </>
      )}
      <VerdictLabel
        verdict={summary.verdict}
        label={summary.verdictLabel}
        className="w-full whitespace-normal"
      />
    </section>
  );
}

export function CompareAnswer({ comparison, before, after, onOpenScreen }: CompareAnswerProps) {
  const { outcome, headline, mainScreenKey } = comparison.verdict;
  const label = comparison.screens.find((row) => row.screenKey === mainScreenKey)?.label;
  const title =
    outcome === 'no_real_change'
      ? 'No real change'
      : outcome === 'not_enough_data'
        ? 'Not enough data'
        : outcome === 'not_available'
          ? 'Not available yet'
          : label;
  return (
    <div className="metrics compare-metrics">
      <section aria-labelledby="answer-heading" className="min-w-0">
        <div>
          <h1 className="min-w-0 font-semibold text-ink-strong" aria-label={headline} id="answer-heading">
            <ScreenName label={title ?? headline} />
          </h1>
          <Help label="Comparison explanation">
            <p>{headline}</p>
            <Explanation comparison={comparison} before={before} after={after} onOpenScreen={onOpenScreen} />
            <p>{buildSameSetupSummary(comparison)}</p>
          </Help>
        </div>
        <ChangeFigure comparison={comparison} before={before} after={after} />
      </section>
      <MetricRow
        summary={buildAppStartSummary(comparison)}
        readings={comparison.startupDeltas[comparisonLaunchType(comparison)]}
      />
      <MetricRow summary={buildLateFramesSummary(comparison)} readings={comparison.lateFramePercentDelta} />
    </div>
  );
}
