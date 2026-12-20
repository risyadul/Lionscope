import {
  COMPARISON_MIN_VISITS_PER_SIDE,
  formatMsPlain,
  formatReadyTimePlain,
  formatSignedDeltaPlain,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import { VerdictLabel } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import {
  buildAppStartSummary,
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
    <div className="mt-2 flex flex-wrap items-end gap-x-3.5 gap-y-2">
      <span className={`figure-hero ${mainRow.verdict === 'slower' ? 'text-slow' : 'text-ink-strong'}`}>
        {formatSignedDeltaPlain(mainRow.deltaMedianMs, { estimated: mainRow.isEstimated })}
      </span>
      <div className="flex items-center gap-2 text-sm">
        <VerdictLabel verdict={mainRow.verdict} label={mainRow.verdictLabel} isLoud />
        <details>
          <summary aria-label="Visit counts and versions" className="cursor-pointer text-xs">
            ?
          </summary>
          <p>
            {beforeText} in {sideName(before, after)}, {afterText} in {sideName(after, before)}
          </p>
          <p className="text-ink-muted">
            on a typical visit, from {mainRow.before.readyVisitCount} and {mainRow.after.readyVisitCount}{' '}
            {visitNoun}
          </p>
        </details>
      </div>
    </div>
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

function MetricRow({ summary }: { summary: CompareMetricSummary }) {
  return (
    <section>
      <div>{summary.label}</div>
      {summary.delta && <strong>{summary.delta}</strong>}
      <VerdictLabel verdict={summary.verdict} label={summary.verdictLabel} />
      <details>
        <summary className="cursor-pointer text-ink-muted" aria-label={summary.label + ' calculation'}>
          ⓘ
        </summary>
        <span>{summary.value}</span>
        <p>{summary.note}</p>
      </details>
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
        <h1 className="text-lg font-semibold text-ink-strong" aria-label={headline} id="answer-heading">
          {title ?? headline}
        </h1>
        <ChangeFigure comparison={comparison} before={before} after={after} />
        <details>
          <summary className="cursor-pointer text-ink-muted" aria-label="Comparison explanation">
            ⓘ
          </summary>
          <p>{headline}</p>
          <Explanation comparison={comparison} before={before} after={after} onOpenScreen={onOpenScreen} />
          <p>{buildSameSetupSummary(comparison)}</p>
        </details>
      </section>
      <MetricRow summary={buildAppStartSummary(comparison)} />
      <MetricRow summary={buildLateFramesSummary(comparison)} />
    </div>
  );
}
