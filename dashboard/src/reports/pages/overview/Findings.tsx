import {
  REPORT_STATUS_LABELS,
  formatMsPlain,
  type RecordedStartupRecord,
  type ReportFinding,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { EvidenceLabel, StatusIcon } from '../../console/index.ts';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../../primitives/index.ts';
import { groupFindingsByEvidence, selectStartupSteps } from './overviewViewModel.ts';

function StartupStepsPopover({
  startups,
  analysis,
  launchType,
}: {
  startups: readonly RecordedStartupRecord[];
  analysis: SessionReportAnalysis;
  launchType: 'cold' | 'warm' | 'hot' | null;
}) {
  const steps = selectStartupSteps(startups, analysis, launchType);
  const typeSummary = launchType ? analysis.startups.byType[launchType] : analysis.startups.primary;
  const ttidMs = typeSummary?.medianTtidMs ?? null;

  return (
    <Popover>
      <PopoverTrigger render={<button type="button" className="link touch-target text-sm" />}>
        See steps
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <PopoverTitle className="font-semibold text-ink-strong">App start, step by step</PopoverTitle>
        {steps.length > 0 ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-sm">
            {steps.map((step) => (
              <div key={step.name} className="contents">
                <dt className="text-ink-muted">{step.name}</dt>
                <dd className="text-right font-mono text-ink-strong">{formatMsPlain(step.durationMs)}</dd>
              </div>
            ))}
            {ttidMs !== null && (
              <div className="contents font-semibold text-ink-strong">
                <dt>First screen visible</dt>
                <dd className="text-right font-mono">{formatMsPlain(ttidMs)}</dd>
              </div>
            )}
          </dl>
        ) : (
          <div className="space-y-1.5 text-sm">
            <p className="text-ink-muted">Detailed startup phases were not recorded for this launch.</p>
            {ttidMs !== null && (
              <p className="font-semibold text-ink-strong">
                First screen visible: <span className="font-mono">{formatMsPlain(ttidMs)}</span>
              </p>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function FindingRow({
  finding,
  analysis,
  startups,
  screenLabelByKey,
  buildScreenHref,
  onOpenScreen,
  dashedDivider,
}: {
  finding: ReportFinding;
  analysis: SessionReportAnalysis;
  startups: readonly RecordedStartupRecord[];
  screenLabelByKey: ReadonlyMap<string, string>;
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
  dashedDivider: boolean;
}) {
  const screenLabel = finding.screenKey
    ? (screenLabelByKey.get(finding.screenKey) ?? finding.title)
    : finding.title;

  return (
    <li
      className={`grid items-center gap-x-5 gap-y-1.5 border-t py-2.5 md:grid-cols-[minmax(0,1fr)_84px_minmax(130px,auto)_112px] ${
        dashedDivider ? 'border-dashed border-control-line' : 'border-divider'
      }`}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-1 shrink-0" title={REPORT_STATUS_LABELS[finding.status]}>
          <StatusIcon status={finding.status} />
          <span className="sr-only">{REPORT_STATUS_LABELS[finding.status]}. </span>
        </span>
        <div className="min-w-0">
          <h4 className="text-sm font-medium break-words text-ink-strong">{finding.title}</h4>
          <p className="text-sm break-words text-ink-muted">{finding.summary}</p>
          {finding.evidence === 'SUSPECTED' && finding.confirmNote && (
            <p className="mt-0.5 text-xs break-words text-ink-muted">
              <strong className="font-medium text-ink">To confirm:</strong> {finding.confirmNote}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 max-md:pl-5 md:contents">
        <span>
          <EvidenceLabel level={finding.evidence} />
        </span>
        <span className="text-sm whitespace-nowrap md:text-right">
          <strong className="font-semibold text-ink-strong">{finding.impact.valueLabel}</strong>
          <span className="text-ink-muted"> {finding.impact.unitLabel}</span>
        </span>
        <span className="text-right max-md:ml-auto">
          {finding.screenKey !== null ? (
            <a
              href={buildScreenHref(finding.screenKey)}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                  return;
                }
                event.preventDefault();
                onOpenScreen(finding.screenKey!);
              }}
              className="link touch-target inline-flex items-center text-sm"
            >
              Open screen <span className="sr-only">({screenLabel})</span>
            </a>
          ) : (
            <StartupStepsPopover startups={startups} analysis={analysis} launchType={finding.launchType} />
          )}
        </span>
      </div>
    </li>
  );
}

export interface FindingsProps {
  analysis: SessionReportAnalysis;
  startups: readonly RecordedStartupRecord[];
  buildScreenHref: (screenKey: string) => string;
  onOpenScreen: (screenKey: string) => void;
}

/**
 * Ranked "What to look at first" list with Measured and Suspected kept in separate subsections
 * and late-frame cluster impacts labelled as estimated frame cost rather than wait time.
 */
export function Findings({ analysis, startups, buildScreenHref, onOpenScreen }: FindingsProps) {
  if (analysis.findings.length === 0) return null;

  const { measured, suspected, hasLateFrameCost } = groupFindingsByEvidence(analysis.findings);
  const screenLabelByKey = new Map(analysis.screens.map((screen) => [screen.screenKey, screen.label]));

  return (
    <section aria-labelledby="findings-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="findings-heading" className="text-base font-semibold text-ink-strong">
          What to look at first
        </h2>
        <p className="text-xs text-ink-muted">
          {hasLateFrameCost
            ? 'Extra wait: time past 1.0 s across all visits; late-frame values are estimated costs'
            : 'Extra wait: time past the limit for OK, all visits added up'}
        </p>
      </div>

      {measured.length > 0 && (
        <div aria-labelledby="findings-measured-heading">
          <h3 id="findings-measured-heading" className="mt-2 text-xs font-medium text-ink-muted">
            Measured
          </h3>
          <ol className="mt-1">
            {measured.map((finding) => (
              <FindingRow
                key={finding.id}
                finding={finding}
                analysis={analysis}
                startups={startups}
                screenLabelByKey={screenLabelByKey}
                buildScreenHref={buildScreenHref}
                onOpenScreen={onOpenScreen}
                dashedDivider={false}
              />
            ))}
          </ol>
        </div>
      )}

      {suspected.length > 0 && (
        <div aria-labelledby="findings-suspected-heading" className={measured.length > 0 ? 'mt-4' : 'mt-2'}>
          <h3 id="findings-suspected-heading" className="text-xs font-medium text-ink-muted">
            Suspected — not proven
          </h3>
          <ol className="mt-1">
            {suspected.map((finding) => (
              <FindingRow
                key={finding.id}
                finding={finding}
                analysis={analysis}
                startups={startups}
                screenLabelByKey={screenLabelByKey}
                buildScreenHref={buildScreenHref}
                onOpenScreen={onOpenScreen}
                dashedDivider
              />
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
