import { useMemo } from 'react';
import { SortHeader, moveBetweenRows, useSortedRows } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { buildSessionsTableRows, type SessionsTableRow } from '../../lib/sessionsModel.ts';
import { SessionState } from './SessionState.tsx';

type SortKey = 'startedAt' | 'durationMs' | 'sizeBytes';
const CELL = 'border-t border-divider px-3 py-1.5 align-top';

const valueOf = (row: SessionsTableRow, key: SortKey) => {
  switch (key) {
    case 'startedAt':
      return row.startedAt;
    case 'durationMs':
      return row.durationMs;
    case 'sizeBytes':
      return row.sizeBytes;
  }
};

export interface SessionsTableProps {
  sessions: readonly ReportsSessionListItem[];
  selected: ReportsSessionListItem | null;
  onSelect: (sessionId: string) => void;
}

/** Sortable list of recorded sessions with keyboard row selection and responsive columns. */
export function SessionsTable({ sessions, selected, onSelect }: SessionsTableProps) {
  const rows = useMemo(() => buildSessionsTableRows(sessions, selected), [sessions, selected]);
  const { sort, setSort, sorted } = useSortedRows<SessionsTableRow, SortKey>(
    rows,
    { key: 'startedAt', isDescending: true },
    valueOf,
  );
  const sorting = { sort, onSort: setSort };

  return (
    <div className="min-w-0 overflow-x-auto" role="region" aria-label="Recorded sessions" tabIndex={0}>
      <table className="w-full border-collapse text-sm">
        <thead className="text-xs">
          <tr>
            <SortHeader column="startedAt" label="Session" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-sm:hidden">
              App and device
            </th>
            <SortHeader column="durationMs" label="Length" isNumeric {...sorting} />
            <SortHeader column="sizeBytes" label="Size" isNumeric className="max-md:hidden" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-md:hidden">
              Can be compared
            </th>
          </tr>
        </thead>
        <tbody onKeyDown={(event) => moveBetweenRows(event, onSelect)}>
          {sorted.map((row) => {
            const isSelected = selected !== null && row.id === selected.id;
            return (
              <tr
                key={row.id}
                onClick={() => onSelect(row.id)}
                className={`cursor-pointer ${isSelected ? 'bg-raised' : 'hover:bg-raised'}`}
              >
                <th scope="row" className={`${CELL} relative text-left font-normal`}>
                  {isSelected && (
                    <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />
                  )}
                  <button
                    type="button"
                    data-row={row.id}
                    aria-pressed={isSelected}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(row.id);
                    }}
                    className={`touch-target block w-full text-left break-words text-ink-strong ${
                      isSelected ? 'font-semibold' : 'font-medium'
                    }`}
                  >
                    {row.title}
                  </button>
                  <span className="flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
                    <span>{row.startText}</span>
                    <SessionState status={row.status} kept={row.kept} imported={row.imported} />
                  </span>
                </th>
                <td className={`${CELL} max-sm:hidden`}>
                  <span className="block whitespace-nowrap text-ink-strong">{row.appBuildText}</span>
                  <span className="block text-xs whitespace-nowrap text-ink-muted">
                    {row.deviceShortText}
                  </span>
                </td>
                <td className={`${CELL} text-right whitespace-nowrap text-ink`}>{row.durationText}</td>
                <td className={`${CELL} text-right whitespace-nowrap text-ink max-md:hidden`}>
                  {row.sizeText}
                </td>
                <td
                  title={row.comparable.description}
                  className={`${CELL} w-[164px] text-xs leading-5 text-ink-muted max-md:hidden lg:w-[190px]`}
                >
                  {row.comparable.text}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
