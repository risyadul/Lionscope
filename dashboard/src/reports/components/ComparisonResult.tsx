import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import type { ReportsSessionListItem } from '../lib/api.ts';
import { Causes } from '../pages/compare/Causes.tsx';
import { ChangeTable } from '../pages/compare/ChangeTable.tsx';
import { CompareAnswer } from '../pages/compare/CompareAnswer.tsx';
import { CompareDetails } from '../pages/compare/CompareDetails.tsx';
import { NotComparable } from '../pages/compare/NotComparable.tsx';

export interface ComparisonResultProps {
  comparison: SessionComparisonAnalysis;
  before: ReportsSessionListItem;
  after: ReportsSessionListItem;
  sessions: readonly ReportsSessionListItem[];
  onPickBefore: (sessionId: string) => void;
  onOpenScreen: (screenKey: string, sessionId: string) => void;
}

/** Everything below the Compare header once both sessions are loaded and analyzed by R12. */
export function ComparisonResult({
  comparison,
  before,
  after,
  sessions,
  onPickBefore,
  onOpenScreen,
}: ComparisonResultProps) {
  if (!comparison.comparability.comparable) {
    return (
      <NotComparable comparison={comparison} after={after} sessions={sessions} onPickBefore={onPickBefore} />
    );
  }

  const hasCauses = comparison.screens.some((row) => row.verdict === 'slower' || row.verdict === 'faster');

  return (
    <div className="space-y-4">
      <CompareAnswer comparison={comparison} before={before} after={after} onOpenScreen={onOpenScreen} />
      <div
        className={
          hasCauses
            ? 'report-panel grid divide-divider xl:divide-x xl:grid-cols-[minmax(0,1fr)_380px]'
            : 'report-panel'
        }
      >
        <ChangeTable comparison={comparison} before={before} after={after} onOpenScreen={onOpenScreen} />
        <Causes comparison={comparison} after={after} onOpenScreen={onOpenScreen} />
      </div>
      {comparison.comparability.notices.length > 0 && (
        <section aria-labelledby="notes-heading" className="flex gap-2 text-sm">
          <h2 id="notes-heading" className="font-semibold text-ink-strong">
            Good to know
          </h2>
          <details>
            <summary aria-label="Comparison notices" className="cursor-pointer text-xs text-ink-muted">
              ⓘ
            </summary>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
              {comparison.comparability.notices.map((notice) => (
                <li key={notice.code}>{notice.message}</li>
              ))}
            </ul>
          </details>
        </section>
      )}
      <CompareDetails comparison={comparison} />
    </div>
  );
}
