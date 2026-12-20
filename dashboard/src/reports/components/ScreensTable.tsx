import { ScreenName } from './ScreenName.tsx';
import { NoValue, SortHeader, StatusLabel, moveBetweenRows, useSortedRows } from '../console/index.ts';
import type { ScreensTableRow } from '../lib/screensModel.ts';
import { VisitStrip } from './VisitStrip.tsx';

type SortKey = 'label' | 'fastestMs' | 'medianMs' | 'slowestMs' | 'visitCount';

const LABEL_CELL = 'relative border-t border-divider px-3 py-0 text-left font-normal';
const CELL = 'border-t border-divider px-3 py-0 whitespace-nowrap';

const valueOf = (row: ScreensTableRow, key: SortKey) => row[key];

export interface ScreensTableProps {
  rows: readonly ScreensTableRow[];
  scaleMs: number;
  selectedKey: string;
  onSelect: (screenKey: string) => void;
}

/** Sortable, keyboard-navigable Screens table with per-visit status markers. */
export function ScreensTable({ rows, scaleMs, selectedKey, onSelect }: ScreensTableProps) {
  const { sort, setSort, sorted } = useSortedRows<ScreensTableRow, SortKey>(
    rows,
    { key: 'medianMs', isDescending: true },
    valueOf,
  );
  const sorting = { sort, onSort: setSort };

  return (
    <div
      role="region"
      aria-label="Screens and actions in this session"
      className="report-panel relative overflow-x-auto"
    >
      <table className="w-full border-collapse text-sm max-[360px]:[&_td]:px-1.5 max-[360px]:[&_th]:px-1.5">
        <thead className="bg-raised text-xs">
          <tr>
            <SortHeader column="label" label="Screen" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted">
              Status
            </th>
            <SortHeader column="medianMs" label="Typical" isNumeric {...sorting} />
            <SortHeader column="slowestMs" label="Slowest" isNumeric className="max-sm:hidden" {...sorting} />
            <SortHeader column="visitCount" label="Visits" isNumeric className="max-sm:hidden" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-md:hidden">
              Each visit
            </th>
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-lg:hidden">
              Takes the most time
            </th>
            <SortHeader column="fastestMs" label="Fastest" isNumeric className="max-lg:hidden" {...sorting} />
          </tr>
        </thead>
        <tbody onKeyDown={(event) => moveBetweenRows(event, onSelect)}>
          {sorted.map((row) => {
            const isSelected = row.screenKey === selectedKey;
            return (
              <tr
                key={row.screenKey}
                onClick={() => onSelect(row.screenKey)}
                className={`h-14 cursor-pointer ${isSelected ? 'bg-wash' : 'hover:bg-raised'}`}
              >
                <th scope="row" className={LABEL_CELL}>
                  {isSelected && (
                    <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />
                  )}
                  <button
                    type="button"
                    data-row={row.screenKey}
                    aria-pressed={isSelected}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(row.screenKey);
                    }}
                    className={`touch-target min-h-8 max-w-[8.5rem] py-1 text-left [overflow-wrap:anywhere] focus-visible:outline-offset-[-2px] sm:max-w-[14rem] md:min-w-[7rem] lg:max-w-xs ${isSelected ? 'font-semibold' : 'font-medium'} text-ink-strong`}
                  >
                    <ScreenName label={row.label} />
                  </button>
                </th>
                <td className={CELL}>
                  <StatusLabel status={row.status} className="align-middle" />
                </td>
                <td className={`${CELL} text-right font-semibold text-ink-strong`}>
                  {row.medianText ?? <NoValue />}
                </td>
                <td className={`${CELL} text-right max-sm:hidden`}>{row.slowestText ?? <NoValue />}</td>
                <td className={`${CELL} text-right max-sm:hidden`}>{row.visitCount}</td>
                <td className={`${CELL} max-md:hidden`}>
                  <VisitStrip
                    visits={row.visits}
                    readyVisitCount={row.readyVisitCount}
                    scaleMs={scaleMs}
                    ariaLabel={row.visitsAriaLabel}
                    sampledNote={row.visitsSampledNote}
                  />
                </td>
                <td className={`${CELL} max-lg:hidden`}>
                  {row.biggestCostLabel && row.biggestCostAvgText ? (
                    <>
                      {row.biggestCostLabel}
                      <span className="text-ink-muted">, {row.biggestCostAvgText} on average</span>
                    </>
                  ) : (
                    <NoValue />
                  )}
                </td>
                <td className={`${CELL} text-right max-lg:hidden`}>{row.fastestText ?? <NoValue />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
