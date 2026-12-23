import { useMemo, useState, useEffect } from 'react';
import { SortHeader, moveBetweenRows, useSortedRows } from '../../console/index.ts';
import {
  fetchReportsSession,
  type ReportsSessionListItem,
  type ReportsSessionDetailResponse,
} from '../../lib/api.ts';
import { buildSessionsTableRows, type SessionsTableRow } from '../../lib/sessionsModel.ts';
import { SessionState } from './SessionState.tsx';

type SortKey = 'startedAt' | 'durationMs' | 'sizeBytes';
const CELL = 'border-t border-divider px-3 py-1.5 align-middle';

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

function counts({ analysis }: ReportsSessionDetailResponse) {
  return analysis.screens.reduce(
    (sum, s) => ({ slow: sum.slow + s.slowVisitCount, timed: sum.timed + s.readyVisitCount }),
    { slow: 0, timed: 0 },
  );
}

// Listing metadata contains no analysis. Read one recording at a time and
// retain only the two counters, keyed by the current listing snapshot.
function useSlowVisits(
  sessions: SessionsTableProps['sessions'],
  selected: SessionsTableProps['selected'],
  detail: SessionsTableProps['detail'],
) {
  type Meter = ReturnType<typeof counts> | null;
  const [values, setValues] = useState(() => new Map<ReportsSessionListItem, Meter>());

  // The root already fetched this recording. Retain its counts when selection changes.
  if (selected && detail?.session.header.id === selected.id) {
    const current = counts(detail);
    const previous = values.get(selected);
    if (previous?.slow !== current.slow || previous.timed !== current.timed) {
      setValues(new Map([...values].filter(([item]) => sessions.includes(item))).set(selected, current));
    }
  }

  // One pending row at a time. A failed read stays unavailable until the next listing.
  const pending = sessions.find((item) => item !== selected && !values.has(item));
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const save = (value: Meter) => {
      if (!controller.signal.aborted) {
        setValues((prev) =>
          new Map([...prev].filter(([item]) => sessions.includes(item))).set(pending, value),
        );
      }
    };
    fetchReportsSession(pending.id, controller.signal)
      .then((result) => save(counts(result)))
      .catch(() => save(null));
    return () => controller.abort();
  }, [pending, sessions]);
  return new Map(sessions.map((item) => [item.id, values.get(item)]));
}

export interface SessionsTableProps {
  detail: ReportsSessionDetailResponse | null;
  sessions: readonly ReportsSessionListItem[];
  selected: ReportsSessionListItem | null;
  onSelect: (sessionId: string) => void;
}

/** Sortable list of recorded sessions with keyboard row selection and responsive columns. */
export function SessionsTable({ sessions, selected, onSelect, detail }: SessionsTableProps) {
  const visits = useSlowVisits(sessions, selected, detail);
  const rows = useMemo(() => buildSessionsTableRows(sessions, selected), [sessions, selected]);
  const { sort, setSort, sorted } = useSortedRows<SessionsTableRow, SortKey>(
    rows,
    { key: 'startedAt', isDescending: true },
    valueOf,
  );
  const sorting = { sort, onSort: setSort };

  return (
    <div className="report-panel overflow-x-auto" role="region" aria-label="Recorded sessions" tabIndex={0}>
      <table className="w-full border-collapse text-sm">
        <thead className="bg-raised text-xs">
          <tr>
            <SortHeader column="startedAt" label="Session" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-sm:hidden">
              Version
            </th>
            <th scope="col" className="px-2 font-normal text-ink-muted">
              Slow visits
            </th>
            <SortHeader column="durationMs" label="Length" className="max-sm:hidden" isNumeric {...sorting} />
            <SortHeader column="sizeBytes" label="Size" isNumeric className="max-md:hidden" {...sorting} />
            <th scope="col" className="px-3 pb-1.5 text-left font-normal text-ink-muted max-md:hidden">
              Comparable
            </th>
          </tr>
        </thead>
        <tbody onKeyDown={(event) => moveBetweenRows(event, onSelect)}>
          {sorted.map((row) => {
            const count = visits.get(row.id);
            const isSelected = selected !== null && row.id === selected.id;
            return (
              <tr
                key={row.id}
                onClick={() => onSelect(row.id)}
                className={`h-14 cursor-pointer ${isSelected ? 'bg-wash' : 'hover:bg-raised'}`}
              >
                <th scope="row" className={`${CELL} relative text-left font-normal`}>
                  {isSelected && (
                    <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />
                  )}
                  <button
                    type="button"
                    data-row={row.id}
                    title={row.startText}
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
                    <SessionState status={row.status} kept={row.kept} imported={row.imported} />
                  </span>
                </th>
                <td className={`${CELL} max-sm:hidden`}>
                  <span className="block whitespace-nowrap text-ink-strong" title={row.appBuildText}>
                    {row.versionText}
                  </span>
                </td>
                <td className="px-2 border-t border-divider text-center">
                  {count?.timed ? (
                    <span
                      className="inline-flex items-center gap-2"
                      role="img"
                      aria-label={count.slow + ' slow of ' + count.timed + ' timed visits'}
                    >
                      <span className="micro">
                        <span style={{ width: (count.slow / count.timed) * 100 + '%' }} />
                      </span>
                      {count.slow}
                    </span>
                  ) : (
                    <span aria-label="Slow visits unavailable">—</span>
                  )}
                </td>
                <td className={`${CELL} text-right whitespace-nowrap text-ink max-sm:hidden`}>
                  {row.durationText.replace(/ (min|s|h)$/, '$1')}
                </td>
                <td className={`${CELL} text-right whitespace-nowrap text-ink max-md:hidden`}>
                  {row.sizeText.replace(/ (KiB|MiB|GiB|B)$/, '$1')}
                </td>
                <td
                  title={row.comparable.description}
                  className={`${CELL} text-xs leading-5 text-ink-muted max-md:hidden`}
                >
                  {row.comparable.kind === 'not_comparable' ? (
                    <details onClick={(event) => event.stopPropagation()}>
                      <summary
                        className="touch-target touch-target-icon inline-flex items-center justify-center cursor-pointer"
                        aria-label="Not comparable"
                      >
                        ≠
                      </summary>
                      {row.comparable.text}
                    </details>
                  ) : (
                    <span role="img" aria-label={row.comparable.text}>
                      {row.comparable.kind === 'selected'
                        ? '●'
                        : row.comparable.kind === 'comparable'
                          ? '✓'
                          : '—'}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
