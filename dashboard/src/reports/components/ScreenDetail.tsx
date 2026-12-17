import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type {
  EvidenceLevel,
  ScreenAnalysis,
  ScreenClaim,
  SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { EvidenceLabel, StatusLabel, formatReadyTimePlain } from '../console/index.ts';
import { cn } from '../lib/cn.ts';
import {
  buildScreenBreakdown,
  buildScreenClaimPanels,
  buildScreenParallelOnly,
  describeEstimatedTimeToReady,
  describeMissingTimeToReady,
  describeSingleVisit,
} from '../lib/screensModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { ScreenDetails } from '../pages/details/index.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../primitives/index.ts';
import { BreakdownRows, ParallelRows } from './BreakdownRows.tsx';

const SECTION_HEADING = 'text-base font-semibold text-ink-strong';

function ClaimsGroup({ claims, level }: { claims: readonly ScreenClaim[]; level: EvidenceLevel }) {
  if (claims.length === 0) return null;
  return (
    <div
      className={`border-l-2 pl-3 ${
        level === 'MEASURED' ? 'border-control-line' : 'border-dashed border-control-line'
      }`}
    >
      <EvidenceLabel level={level} />
      <ul className="mt-1.5 space-y-2">
        {claims.map((claim) => (
          <li key={claim.id} className="min-w-0">
            <p className="font-medium [overflow-wrap:anywhere] text-ink-strong">{claim.title}</p>
            <p className="[overflow-wrap:anywhere] text-ink">{claim.summary}</p>
            {claim.confirmNote && (
              <p className="mt-0.5 text-xs [overflow-wrap:anywhere] text-ink-muted">
                To confirm: {claim.confirmNote}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface ScreenDetailProps {
  sessionId: string;
  analysis: SessionReportAnalysis;
  screen: ScreenAnalysis;
  resolvedTheme: ResolvedReportsTheme;
}

/** Selected-screen panel: timings, Where the time goes, Why (Measured/Suspected), What to try, and Show details. */
export function ScreenDetail({ sessionId, analysis, screen, resolvedTheme }: ScreenDetailProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isEstimated = screen.timeToReadyEvidence === 'SUSPECTED';
  const breakdown = buildScreenBreakdown(screen);
  const parallelOnly = breakdown ? [] : buildScreenParallelOnly(screen);
  const parallelOnlyScale = Math.max(1, ...parallelOnly.map((p) => p.durationMs));
  const panels = buildScreenClaimPanels(screen);
  const missingReady = describeMissingTimeToReady(screen);
  const estimatedNote = describeEstimatedTimeToReady(analysis, screen);
  const singleVisit = describeSingleVisit(screen);

  const timingFacts = [
    { label: 'Typical', value: screen.medianTimeToReadyMs },
    { label: 'Fastest', value: screen.fastestTimeToReadyMs },
    { label: 'Slowest', value: screen.slowestTimeToReadyMs },
  ];

  return (
    <section aria-labelledby="screen-heading" className="rounded-[8px] bg-panel p-4 text-sm">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-full">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2
              id="screen-heading"
              className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere] text-ink-strong"
            >
              {screen.label}
            </h2>
            <StatusLabel status={screen.status} isLoud />
          </div>
          <p className="font-mono text-xs break-all text-ink-muted">{screen.screenKey}</p>
        </div>

        {screen.readyVisitCount > 0 && (
          <dl aria-label={`Timings for ${screen.label}`} className="flex flex-wrap gap-x-7 gap-y-2">
            {timingFacts.map((fact, index) => (
              <div key={fact.label}>
                <dt className="text-xs text-ink-muted">{fact.label}</dt>
                <dd className={index === 0 ? 'text-lg font-semibold text-ink-strong' : 'text-lg text-ink'}>
                  {formatReadyTimePlain(fact.value, isEstimated)}
                </dd>
              </div>
            ))}
            <div>
              <dt className="text-xs text-ink-muted">Visits</dt>
              <dd className="text-lg text-ink">{screen.visitCount}</dd>
            </div>
          </dl>
        )}
      </div>

      <div className="mt-4 grid gap-x-9 gap-y-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <h3 className={SECTION_HEADING}>
            Where the time goes
            {breakdown && (
              <span className="ml-2 text-xs font-normal text-ink-muted">· {breakdown.titleCountLabel}</span>
            )}
          </h3>
          {breakdown ? (
            <>
              <p className="mt-0.5 mb-3 text-xs text-ink-muted">{breakdown.subtitle}</p>
              <BreakdownRows model={breakdown} />
            </>
          ) : (
            <>
              <p className="mt-1 [overflow-wrap:anywhere] text-ink">{missingReady}</p>
              <ParallelRows parallel={parallelOnly} scaleMs={parallelOnlyScale} />
            </>
          )}

          {estimatedNote && (
            <p className="mt-3 text-xs [overflow-wrap:anywhere] text-ink-muted">{estimatedNote}</p>
          )}
          {singleVisit && (
            <p className="mt-3 text-xs [overflow-wrap:anywhere] text-ink-muted">{singleVisit}</p>
          )}

          {panels.advice.length > 0 && (
            <div className="mt-5">
              <h3 className={SECTION_HEADING}>What to try</h3>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-ink">
                {panels.advice.map((item) => (
                  <li key={item} className="[overflow-wrap:anywhere]">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {(panels.measured.length > 0 || panels.suspected.length > 0) && (
          <div className="min-w-0 space-y-3">
            <h3 className={SECTION_HEADING}>Why</h3>
            <ClaimsGroup claims={panels.measured} level="MEASURED" />
            <ClaimsGroup claims={panels.suspected} level="SUSPECTED" />
          </div>
        )}
      </div>

      <Collapsible
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        className="r-screen-details mt-4 border-t border-divider pt-1.5"
      >
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="touch-target -mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-[4px] px-2 py-1.5 text-left hover:bg-raised"
            />
          }
        >
          <ChevronDown
            className={cn('size-4 shrink-0 text-ink-muted transition-transform', detailsOpen && 'rotate-180')}
            aria-hidden="true"
          />
          <span className="font-semibold whitespace-nowrap text-ink-strong">
            {detailsOpen ? 'Hide details' : 'Show details'}
          </span>
          <span className="text-ink-muted max-sm:hidden">Every step of one visit, on one time axis</span>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3">
          {detailsOpen && (
            <ScreenDetails
              sessionId={sessionId}
              analysis={analysis}
              screen={screen}
              resolvedTheme={resolvedTheme}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
