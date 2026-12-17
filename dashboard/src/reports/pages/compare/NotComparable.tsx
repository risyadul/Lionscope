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
      <h1 id="answer-heading" className="text-lg font-semibold text-ink-strong">
        These two cannot be compared
      </h1>
      <p className="mt-1.5 max-w-[68ch] text-sm">
        They were recorded on different setups. A difference in speed would say more about the setup than
        about the app, so no times are compared.
      </p>

      <div className="mt-4 rounded-[8px] bg-panel px-4 pt-3 pb-2">
        <h2 className="text-base font-semibold text-ink-strong">What is different</h2>
        <div className="mt-1.5 overflow-x-auto" role="region" aria-label="What is different" tabIndex={0}>
          <table className="w-full min-w-[360px] border-collapse text-sm sm:min-w-0">
            <thead className="text-left text-xs text-ink-muted">
              <tr>
                <th scope="col" className="py-1 pr-3 font-normal">
                  Setup
                </th>
                <th scope="col" className="py-1 pr-3 font-normal">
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
                  <th scope="row" className="py-2 pr-3 text-left align-top font-medium text-ink-strong">
                    {reason.title}
                    <span className="mt-0.5 block text-xs font-normal text-ink-muted">{reason.message}</span>
                  </th>
                  <td className="py-2 pr-3 align-top break-words">
                    {reason.beforeValue ?? NOT_AVAILABLE_YET}
                  </td>
                  <td className="py-2 align-top break-words">{reason.afterValue ?? NOT_AVAILABLE_YET}</td>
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
