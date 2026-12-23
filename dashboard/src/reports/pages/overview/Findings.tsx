import { Help } from '../../console/Help.tsx';
import {
  REPORT_STATUS_LABELS,
  formatMsPlain,
  type RecordedStartupRecord,
  type ReportFinding,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { EvidenceLabel, StatusIcon } from '../../console/index.ts';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../../primitives/index.ts';
import { formatFindingsLegend, groupFindingsByEvidence, selectStartupSteps } from './overviewViewModel.ts';

function StartupStepsPopover({
  startups,
  analysis,
  launchType,
}: {
  startups: readonly RecordedStartupRecord[];
  analysis: SessionReportAnalysis;
  launchType: 'cold' | 'warm' | 'hot' | null;
}) {
  const selection = selectStartupSteps(startups, analysis, launchType);

  return (
    <Popover>
      <PopoverTrigger render={<button type="button" className="link touch-target text-sm" />}>
        See steps
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <PopoverTitle className="font-semibold text-ink-strong">App start, step by step</PopoverTitle>
        {selection.caption && <p className="mb-2 text-xs text-ink-muted">{selection.caption}</p>}
        {selection.steps.length > 0 ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-sm">
            {selection.steps.map((step) => (
              <div key={step.name} className="contents">
                <dt className="text-ink-muted">{step.name}</dt>
                <dd className="text-right font-mono text-ink-strong">{formatMsPlain(step.durationMs)}</dd>
              </div>
            ))}
            {selection.totalMs !== null && (
              <div className="contents font-semibold text-ink-strong">
                <dt>First screen visible</dt>
                <dd className="text-right font-mono">{formatMsPlain(selection.totalMs)}</dd>
              </div>
            )}
          </dl>
        ) : (
          <div className="space-y-1.5 text-sm">
            <p className="text-ink-muted">Detailed startup phases were not recorded for these launches.</p>
            {selection.totalMs !== null && (
              <p className="font-semibold text-ink-strong">
                {selection.launchCount > 1 ? 'First screen visible (median):' : 'First screen visible:'}{' '}
                <span className="font-mono">{formatMsPlain(selection.totalMs)}</span>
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
      className={`grid items-center gap-x-5 gap-y-1.5 border-t first:border-t-0 py-3  ${
        dashedDivider ? 'border-dashed border-control-line' : 'border-divider'
      }`}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className="mt-1 shrink-0"
          role="img"
          aria-label={REPORT_STATUS_LABELS[finding.status]}
          title={REPORT_STATUS_LABELS[finding.status]}
        >
          <StatusIcon status={finding.status} />
        </span>
        <div className="min-w-0">
          <details>
            <summary className="touch-target touch-target-icon inline-flex items-center gap-1 cursor-pointer text-sm font-semibold [overflow-wrap:anywhere]">
              {finding.kind === 'slow_startup'
                ? finding.launchType
                  ? 'App start (' + finding.launchType + ')'
                  : 'App start'
                : (finding.screenKeys?.length ?? 0) > 1
                  ? 'Late frames'
                  : screenLabel}{' '}
              <span className="text-ink-muted">ⓘ</span>
            </summary>
            <h4 className="text-sm font-medium break-words text-ink-strong">{finding.title}</h4>
            <p className="text-sm break-words text-ink-muted">{finding.summary}</p>
            {finding.evidence === 'SUSPECTED' && finding.confirmNote && (
              <p className="mt-0.5 text-xs break-words text-ink-muted">
                <strong className="font-medium text-ink">To confirm:</strong> {finding.confirmNote}
              </p>
            )}
          </details>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-5">
        <span>
          <EvidenceLabel level={finding.evidence} />
        </span>
        <span className="text-sm whitespace-nowrap md:text-right">
          <strong className="text-base font-semibold text-ink-strong">{finding.impact.valueLabel}</strong>
          <span className="text-ink-muted"> {finding.impact.unitLabel}</span>
        </span>
        <span className="text-right ml-auto">
          {finding.kind === 'slow_startup' ? (
            <StartupStepsPopover startups={startups} analysis={analysis} launchType={finding.launchType} />
          ) : finding.screenKeys && finding.screenKeys.length > 1 ? (
            <div className="flex flex-wrap justify-end gap-x-2.5 gap-y-0.5">
              {finding.screenKeys.map((key) => {
                const name = screenLabelByKey.get(key) ?? key;
                return (
                  <a
                    key={key}
                    href={buildScreenHref(key)}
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
                      onOpenScreen(key);
                    }}
                    className="link touch-target inline-flex items-center text-sm"
                  >
                    Open {name}
                  </a>
                );
              })}
            </div>
          ) : finding.screenKey !== null ? (
            <a
              aria-label={`Open screen (${screenLabel})`}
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
              <span aria-hidden>→</span>
            </a>
          ) : null}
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
 * Ranked "Bottlenecks" list with Measured and Suspected kept in separate subsections
 * and late-frame cluster impacts labelled as estimated frame cost rather than wait time.
 */
export function Findings({ analysis, startups, buildScreenHref, onOpenScreen }: FindingsProps) {
  if (analysis.findings.length === 0) return null;

  const { measured, suspected } = groupFindingsByEvidence(analysis.findings);
  const screenLabelByKey = new Map(analysis.screens.map((screen) => [screen.screenKey, screen.label]));
  const legendText = formatFindingsLegend(analysis.findings);

  return (
    <section className="grid min-w-0 gap-3 lg:grid-cols-2" aria-labelledby="findings-heading">
      <div className="col-span-full flex items-center gap-1">
        <h2 id="findings-heading" className="text-base font-semibold text-ink-strong">
          Bottlenecks
        </h2>
        <Help label="Bottleneck methodology">{legendText}</Help>
      </div>

      {measured.length > 0 && (
        <div
          aria-labelledby="findings-measured-heading"
          className="report-panel px-4 py-1 last:col-span-full"
        >
          <h3 id="findings-measured-heading" className="sr-only" aria-label="Measured" />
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
        <div
          aria-labelledby="findings-suspected-heading"
          className={`report-panel px-4 py-1 ${measured.length ? '' : 'col-span-full'}`}
        >
          <h3 id="findings-suspected-heading" className="sr-only" aria-label="Suspected — not proven" />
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
