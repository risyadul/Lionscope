import { formatMsPlain } from '@lionscope/protocol/reports';
import { ChevronDown } from 'lucide-react';
import { useMemo, useState } from 'react';
import { functionTimes, type FunctionTime } from '../lib/functionTimes.ts';
import type { PreparedDetailSpan } from '../lib/visitDetailModel.ts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../primitives/index.ts';

const SHOWN_AT_FIRST = 10;
const NUMBER = 'py-1 pl-3 text-right whitespace-nowrap';

interface FunctionTimesTableProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  spans: readonly PreparedDetailSpan[];
  pickedKey: string | null;
  onPick: (picked: FunctionTime | null) => void;
}

/** Aggregated own time per function across all calls in one visit, collapsed by default under the waterfall. */
export function FunctionTimesTable({
  isOpen,
  onOpenChange,
  spans,
  pickedKey,
  onPick,
}: FunctionTimesTableProps) {
  const functions = useMemo(() => functionTimes(spans), [spans]);
  const [isShowingAll, setIsShowingAll] = useState(false);
  const shown = isShowingAll ? functions : functions.slice(0, SHOWN_AT_FIRST);

  return (
    <Collapsible open={isOpen} onOpenChange={onOpenChange} className="mt-3">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="group touch-target -mx-2 flex items-center gap-2 rounded-[4px] px-2 py-1.5 text-left hover:bg-raised"
          />
        }
      >
        <ChevronDown
          className="size-4 shrink-0 text-ink-muted group-data-panel-open:rotate-180"
          aria-hidden="true"
        />
        <span className="font-semibold whitespace-nowrap text-ink-strong">Time per function</span>
        <span className="text-ink-muted max-sm:hidden">
          All calls added up, without the steps inside them. Pick one to mark it above.
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1">
        <table className="w-full table-fixed border-collapse text-xs">
          <thead className="text-ink-muted">
            <tr>
              <th scope="col" className="py-1.5 pl-2 text-left font-normal">
                Function
              </th>
              <th scope="col" className="w-[190px] py-1.5 pl-3 text-left font-normal max-md:hidden">
                Library
              </th>
              <th scope="col" className="w-12 py-1.5 pl-3 text-right font-normal sm:w-16">
                Calls
              </th>
              <th scope="col" className="w-20 py-1.5 pl-3 text-right font-normal max-sm:pr-2 sm:w-28">
                Own time
              </th>
              <th scope="col" className="w-28 py-1.5 pr-2 pl-3 text-right font-normal max-sm:hidden">
                Longest call
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((fn) => {
              const isPicked = fn.key === pickedKey;
              return (
                <tr
                  key={fn.key}
                  onClick={() => onPick(isPicked ? null : fn)}
                  className={`cursor-pointer border-t border-divider ${isPicked ? 'bg-hover' : 'hover:bg-raised'}`}
                >
                  <th scope="row" className="relative py-1 pl-2 text-left font-normal">
                    {isPicked && (
                      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />
                    )}
                    <button
                      type="button"
                      aria-pressed={isPicked}
                      onClick={(event) => {
                        event.stopPropagation();
                        onPick(isPicked ? null : fn);
                      }}
                      className="touch-target text-left font-mono break-all text-ink-strong"
                    >
                      {fn.name}
                    </button>
                  </th>
                  <td className="truncate py-1 pl-3 text-ink-muted max-md:hidden">{fn.library}</td>
                  <td className={NUMBER}>{fn.spanIds.length}</td>
                  <td className={`${NUMBER} font-semibold text-ink-strong max-sm:pr-2`}>
                    {formatMsPlain(fn.ownMs)}
                  </td>
                  <td className={`${NUMBER} pr-2 max-sm:hidden`}>{formatMsPlain(fn.longestMs)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {functions.length > SHOWN_AT_FIRST && (
          <button
            type="button"
            onClick={() => setIsShowingAll((prev) => !prev)}
            className="link touch-target mt-1.5 text-xs"
          >
            {isShowingAll ? `Show the top ${SHOWN_AT_FIRST}` : `Show all ${functions.length} functions`}
          </button>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
