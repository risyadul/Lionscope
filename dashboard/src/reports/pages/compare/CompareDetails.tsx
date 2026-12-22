import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { ChevronDown } from 'lucide-react';
import { buildTechnicalRows } from '../../lib/compareModel.ts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../primitives/index.ts';

/** Collapsed-by-default side-by-side table of every recorded timing and stability count. */
export function CompareDetails({ comparison }: { comparison: SessionComparisonAnalysis }) {
  const rows = buildTechnicalRows(comparison);
  return (
    <Collapsible className="border-t border-divider pt-1.5 text-sm">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="group touch-target -mx-2 flex items-center gap-2 rounded-[4px] px-2 py-1.5 hover:bg-raised"
          />
        }
      >
        <ChevronDown
          className="size-4 shrink-0 text-ink-muted transition-transform group-data-panel-open:rotate-180"
          aria-hidden="true"
        />
        <span className="font-semibold text-ink-strong">Show details</span>
        <span className="text-ink-muted max-sm:hidden">Every number side by side</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        <div className="overflow-x-auto" role="region" aria-label="Technical comparison" tabIndex={0}>
          <table className="w-full max-w-3xl border-collapse text-xs">
            <thead className="text-ink-muted">
              <tr>
                <th scope="col" className="py-1.5 pr-3 text-left font-normal">
                  Number
                </th>
                {['Before', 'After', 'Change'].map((head) => (
                  <th key={head} scope="col" className="py-1.5 pl-3 text-right font-normal whitespace-nowrap">
                    {head}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-t border-divider">
                  <th scope="row" className="py-1 pr-3 text-left font-normal text-ink-strong">
                    {row.metric}
                  </th>
                  <td className="py-1 pl-3 text-right whitespace-nowrap">{row.before}</td>
                  <td className="py-1 pl-3 text-right whitespace-nowrap">{row.after}</td>
                  <td className="py-1 pl-3 text-right whitespace-nowrap">{row.delta ?? '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
