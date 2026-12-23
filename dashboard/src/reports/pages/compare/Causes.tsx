import { ScreenName } from '../../components/ScreenName.tsx';
import { Help } from '../../console/Help.tsx';
import {
  formatMsPlain,
  type ComparisonDriver,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import { formatDelta } from '../../lib/formatDelta.ts';
import { EvidenceLabel } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { buildCauseGroups } from '../../lib/compareModel.ts';

function CauseRow({ driver, peak }: { driver: ComparisonDriver; peak: number }) {
  const estimated = driver.evidence !== 'MEASURED';
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3">
      <dt className="min-w-0 text-ink">{driver.label}</dt>
      <dd className="min-w-[56px] text-right font-semibold whitespace-nowrap text-ink-strong">
        {formatDelta(driver.deltaWaitingMs, { estimated })}
      </dd>
      <dd aria-hidden="true" className="col-span-full block h-2 overflow-hidden rounded-full bg-track">
        <span
          className={`block h-full rounded-full ${estimated ? 'bar-striped' : 'bg-primary'}`}
          style={{ width: (Math.abs(driver.deltaWaitingMs) / peak) * 100 + '%' }}
        />
      </dd>
    </div>
  );
}

export interface CausesProps {
  comparison: SessionComparisonAnalysis;
  after: ReportsSessionListItem;
  onOpenScreen: (screenKey: string, sessionId: string) => void;
}

/**
 * Steps behind each real screen change, showing ONLY steps that moved in the same direction as the
 * screen. Opposite-direction steps appear separately as offsetting context, never as causes.
 */
export function Causes({ comparison, after, onOpenScreen }: CausesProps) {
  const groups = buildCauseGroups(comparison);
  if (groups.length === 0) return null;
  const peak = Math.max(
    1,
    ...groups.flatMap((group) => group.causes.map((driver) => Math.abs(driver.deltaWaitingMs))),
  );

  return (
    <section aria-labelledby="causes-heading" className="report-panel p-4">
      <h2 id="causes-heading" className="text-base font-semibold text-ink-strong">
        Changed steps
      </h2>

      <ul className="mt-3 space-y-5 border-t border-divider pt-4 text-sm">
        {groups.map((group) => {
          const isSuspected = group.evidence === 'SUSPECTED';
          return (
            <li
              key={group.screenKey}
              className={`border-l-2 border-control-line pl-3 ${isSuspected ? 'border-dashed' : ''}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="min-w-0 font-semibold text-ink-strong [overflow-wrap:anywhere]">
                  <ScreenName label={group.label} />
                </h3>
                <span className="inline-flex items-center gap-1">
                  <EvidenceLabel level={group.evidence} />
                  <Help label={group.label + ' evidence'}>
                    Average waiting time per step.
                    {group.causes.map((driver) => (
                      <p key={driver.category}>
                        {driver.label} ·{' '}
                        {formatMsPlain(driver.beforeWaitingMs, {
                          estimated: driver.evidence === 'SUSPECTED',
                        })}{' '}
                        →{' '}
                        {formatMsPlain(driver.afterWaitingMs, { estimated: driver.evidence === 'SUSPECTED' })}
                      </p>
                    ))}
                    {isSuspected && group.confirmNote ? (
                      <p className="mt-1.5 text-xs text-ink-muted">To confirm: {group.confirmNote}</p>
                    ) : group.averageDeltaMs !== null && group.deltaMedianMs !== null ? (
                      <p className="mt-1.5 text-xs text-ink-muted">
                        Together the average visit changed by {formatDelta(group.averageDeltaMs)}. The{' '}
                        {formatDelta(group.deltaMedianMs)} above is for a typical visit.
                      </p>
                    ) : null}
                    {group.offsets.map((offset) => (
                      <p key={offset.category} className="mt-1 text-xs text-ink-muted">
                        {offset.label} went the other way (
                        {formatDelta(offset.deltaWaitingMs, {
                          estimated: offset.evidence !== 'MEASURED',
                        })}
                        ) and hid part of the change.
                      </p>
                    ))}
                  </Help>
                </span>
                <button
                  type="button"
                  onClick={() => onOpenScreen(group.screenKey, after.id)}
                  className="link touch-target ml-auto"
                  aria-label="Open screen"
                >
                  <span aria-hidden>→</span>
                </button>
              </div>
              {group.causes.length > 0 ? (
                <dl className="mt-1.5 space-y-1">
                  {group.causes.map((driver) => (
                    <CauseRow key={driver.category} driver={driver} peak={peak} />
                  ))}
                </dl>
              ) : (
                <p className="mt-1.5">No recorded step explains this change.</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
