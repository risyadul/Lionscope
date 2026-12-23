import { formatMsPlain } from '@lionscope/protocol/reports';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import type { FunctionTime, FunctionTimesSummary } from '../../reports/lib/functionTimes.ts';
import { pluralize } from '../../reports/lib/visitDetailModel.ts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../reports/primitives/index.ts';

const SHOWN_AT_FIRST = 10;
const NUMBER = 'py-1 pl-3 text-right whitespace-nowrap';

interface FunctionTimesTableProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  summary: FunctionTimesSummary;
  pickedKey: string | null;
  onPick: (picked: FunctionTime | null) => void;
  canMark?: boolean;
}

/**
 * Per-visit function timing breakdown, collapsed by default under the waterfall.
 * Uses `detail.methodStats` for inclusive totals/call counts when recorded, joining to spans to mark steps.
 */
export function FunctionTimesTable({
  isOpen,
  onOpenChange,
  summary,
  pickedKey,
  onPick,
  canMark = true,
}: FunctionTimesTableProps) {
  const { source, rows, notes } = summary;
  const isMethodStats = source === 'method_stats';
  const [isShowingAll, setIsShowingAll] = useState(false);
  const shown = isShowingAll ? rows : rows.slice(0, SHOWN_AT_FIRST);

  const subtitle = isMethodStats
    ? canMark
      ? 'Probed calls (inclusive total) plus recorded steps (own time). Pick one with recorded steps to mark it above.'
      : 'All probed calls with inclusive total time (including steps inside). No recorded steps to mark.'
    : 'Recorded steps only (own time, without steps inside). Pick one to mark it above.';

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
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1">
        <p className="text-xs text-ink-muted">{subtitle}</p>
        {notes.length > 0 && (
          <ul className="mb-2 list-disc space-y-1 pl-5 text-xs leading-relaxed text-ink-muted">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
        <table className="w-full table-fixed border-collapse text-xs">
          <thead className="text-ink-muted">
            <tr>
              <th scope="col" className="py-1.5 pl-2 text-left font-normal">
                Function
              </th>
              <th
                scope="col"
                className={`${isMethodStats ? 'w-36' : 'w-[180px]'} py-1.5 pl-3 text-left font-normal max-md:hidden`}
              >
                Library
              </th>
              <th scope="col" className="w-14 py-1.5 pl-3 text-right font-normal sm:w-16">
                {isMethodStats ? 'Calls' : 'Steps'}
              </th>
              {isMethodStats ? (
                <>
                  <th scope="col" className="w-24 py-1.5 pl-3 text-right font-normal max-md:pr-2 sm:w-28">
                    Total (inclusive)
                  </th>
                  <th scope="col" className="w-24 py-1.5 pl-3 text-right font-normal max-md:hidden">
                    Own (steps)
                  </th>
                </>
              ) : (
                <th scope="col" className="w-24 py-1.5 pl-3 text-right font-normal max-sm:pr-2 sm:w-32">
                  Own time (steps)
                </th>
              )}
              <th scope="col" className="w-24 py-1.5 pr-2 pl-3 text-right font-normal max-sm:hidden sm:w-28">
                {isMethodStats ? 'Longest call' : 'Longest step'}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((fn) => {
              const isMarkable = canMark && fn.spanIds.length > 0;
              const isPicked = isMarkable && fn.key === pickedKey;
              const isSpanOnlyInStats = isMethodStats && fn.rowSource === 'spans';
              const noteParts: string[] = [];
              if (isSpanOnlyInStats) {
                noteParts.push(fn.calls === 1 ? 'Recorded step only' : 'Recorded steps only');
              } else if (isMethodStats) {
                if (fn.spanIds.length < fn.calls) {
                  noteParts.push(`${fn.spanIds.length} of ${pluralize(fn.calls, 'call')} recorded as steps`);
                }
                if (fn.boundaryAdjusted) {
                  noteParts.push(
                    noteParts.length > 0
                      ? 'includes steps across visit boundary'
                      : 'Includes steps across visit boundary',
                  );
                }
              }
              if (fn.isHiddenDb) {
                noteParts.push('Storage read was off');
              }
              const detailNote = noteParts.length > 0 ? noteParts.join(' · ') : null;

              return (
                <tr
                  key={fn.key}
                  onClick={isMarkable ? () => onPick(isPicked ? null : fn) : undefined}
                  className={`border-t border-divider ${
                    isMarkable
                      ? `cursor-pointer ${isPicked ? 'bg-hover' : 'hover:bg-raised'}`
                      : 'cursor-default'
                  }`}
                >
                  <th scope="row" className="relative py-1 pl-2 text-left font-normal">
                    {isPicked && (
                      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />
                    )}
                    {isMarkable ? (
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
                    ) : (
                      <span className="inline-block py-1 font-mono break-all text-ink-strong">{fn.name}</span>
                    )}
                    {detailNote && (
                      <div className="pb-0.5 text-xs text-ink-muted">
                        {detailNote}
                        {isSpanOnlyInStats && fn.ownMs !== null && (
                          <span className="md:hidden"> · {formatMsPlain(fn.ownMs)} own</span>
                        )}
                      </div>
                    )}
                  </th>
                  <td className="truncate py-1 pl-3 text-ink-muted max-md:hidden">{fn.library}</td>
                  <td className={NUMBER}>{fn.calls}</td>
                  {isMethodStats ? (
                    <>
                      <td
                        className={`${NUMBER} max-md:pr-2 ${
                          fn.totalMs !== null ? 'font-semibold text-ink-strong' : 'text-ink-muted'
                        }`}
                        aria-label={fn.totalMs === null ? 'Inclusive total not recorded' : undefined}
                      >
                        {fn.totalMs !== null ? formatMsPlain(fn.totalMs) : '—'}
                      </td>
                      <td
                        className={`${NUMBER} max-md:hidden ${
                          fn.ownMs !== null
                            ? fn.totalMs === null
                              ? 'font-semibold text-ink-strong'
                              : 'text-ink'
                            : 'text-ink-muted'
                        }`}
                        aria-label={fn.ownMs === null ? 'No recorded steps' : undefined}
                      >
                        {fn.ownMs !== null ? formatMsPlain(fn.ownMs) : '—'}
                      </td>
                    </>
                  ) : (
                    <td className={`${NUMBER} font-semibold text-ink-strong max-sm:pr-2`}>
                      {formatMsPlain(fn.ownMs)}
                    </td>
                  )}
                  <td className={`${NUMBER} pr-2 max-sm:hidden`}>{formatMsPlain(fn.longestMs)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length > SHOWN_AT_FIRST && (
          <button
            type="button"
            onClick={() => setIsShowingAll((prev) => !prev)}
            className="link touch-target mt-1.5 text-xs"
          >
            {isShowingAll ? `Show the top ${SHOWN_AT_FIRST}` : `Show all ${rows.length} functions`}
          </button>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
