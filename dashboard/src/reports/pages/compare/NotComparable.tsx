import { NOT_AVAILABLE_YET, type SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { formatSessionOptionLabel, type ReportsSessionListItem } from '../../lib/api.ts';
import { defaultBeforeFor } from '../../lib/compareModel.ts';
import { Button } from '../../primitives/index.ts';

export interface NotComparableProps {
  comparison: SessionComparisonAnalysis;
  after: ReportsSessionListItem;
  sessions: readonly ReportsSessionListItem[];
  onPickBefore: (sessionId: string) => void;
}

/** Explains every setup difference and offers a fair baseline. Shows no timings or direction words. */
export function NotComparable({ comparison, after, sessions, onPickBefore }: NotComparableProps) {
  const { reasons } = comparison.comparability;
  const alternative = defaultBeforeFor(after, sessions);

  return (
    <section aria-labelledby="answer-heading" className="max-w-3xl">
      <h1
        aria-label="These two cannot be compared"
        id="answer-heading"
        className="text-lg font-semibold text-ink-strong"
      >
        ≠ Not comparable
      </h1>
      <p className="mt-1.5 max-w-[68ch] text-sm">Different recording setups.</p>

      <div className="mt-4 rounded-[8px] bg-panel px-3 pt-3 pb-2 sm:px-4">
        <h2 className="text-base font-semibold text-ink-strong">What is different</h2>
        <div className="mt-1.5 overflow-x-auto" role="region" aria-label="What is different">
          <table className="w-full table-fixed border-collapse text-sm sm:table-auto">
            <colgroup>
              <col className="w-[44%] sm:w-auto" />
              <col className="w-[28%] sm:w-auto" />
              <col className="w-[28%] sm:w-auto" />
            </colgroup>
            <thead className="text-left text-xs text-ink-muted">
              <tr>
                <th scope="col" className="py-1 pr-2 font-normal sm:pr-3">
                  Setup
                </th>
                <th scope="col" className="py-1 pr-2 font-normal sm:pr-3">
                  Before
                </th>
                <th scope="col" className="py-1 font-normal">
                  After
                </th>
              </tr>
            </thead>
            <tbody>
              {reasons.map((reason) => (
                <tr key={reason.code} className="border-t border-divider">
                  <th
                    scope="row"
                    className="py-2 pr-2 text-left align-top font-medium break-words text-ink-strong [overflow-wrap:anywhere] sm:pr-3"
                  >
                    {reason.title}
                    <details className="text-xs font-normal text-ink-muted">
                      <summary className="cursor-pointer" aria-label={reason.title + ' explanation'}>
                        ⓘ
                      </summary>
                      {reason.message}
                    </details>
                  </th>
                  <td className="py-2 pr-2 align-top break-words [overflow-wrap:anywhere] sm:pr-3">
                    {reason.beforeValue ?? NOT_AVAILABLE_YET}
                  </td>
                  <td className="py-2 align-top break-words [overflow-wrap:anywhere]">
                    {reason.afterValue ?? NOT_AVAILABLE_YET}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <h2 className="mt-5 text-base font-semibold text-ink-strong">What you can do</h2>
      {alternative && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          <Button type="button" onClick={() => onPickBefore(alternative.id)}>
            Compare with {formatSessionOptionLabel(alternative)}
          </Button>
          <span>It was recorded the same way as {formatSessionOptionLabel(after)}.</span>
        </div>
      )}
      <p className="mt-2 text-sm">
        {alternative ? 'Or record' : 'Record'} both versions on the same device, Android version, network and
        build type.
      </p>
    </section>
  );
}
