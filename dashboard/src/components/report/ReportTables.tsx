/**
 * Isolated leaf table components backed by `@tanstack/react-table` v9 (`useTable`).
 * Keeping table hook calls inside dedicated leaf components keeps `eslint-plugin-react-hooks` v7
 * completely warning-free while providing accessible column sorting.
 */
import { useMemo, useState } from 'react';
import {
  createColumnHelper,
  createSortedRowModel,
  flexRender,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type SortingState,
} from '@tanstack/react-table';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { ReportScreenScorecardRow } from '@lionscope/protocol/report';
import { EMPTY, formatBlockMs, formatFixed } from '../../lib/format.ts';
import {
  formatStageLabel,
  type LayoutEvidenceRow,
  type NetworkDbEvidenceRow,
  type StallEvidenceRow,
  type StartupEvidenceRow,
} from '../../lib/reportDerived.ts';
import { formatMsCompact } from '../../lib/screenVisits.ts';
import styles from './ReportWorkspace.module.css';

const SORT_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

function SortIcon({ direction }: { direction: false | 'asc' | 'desc' }) {
  if (direction === 'asc') return <ArrowUp size={11} aria-hidden="true" />;
  if (direction === 'desc') return <ArrowDown size={11} aria-hidden="true" />;
  return <ArrowUpDown size={11} aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// 1. Screen Pain Scorecard
// ---------------------------------------------------------------------------

const scorecardHelper = createColumnHelper<typeof SORT_FEATURES, ReportScreenScorecardRow>();

export interface ScreenScorecardTableProps {
  rows: readonly ReportScreenScorecardRow[];
  selectedScreenKey: string | null;
  onSelectScreen: (screenKey: string) => void;
}

export function ScreenScorecardTable({ rows, selectedScreenKey, onSelectScreen }: ScreenScorecardTableProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'jankPercent', desc: true }]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      scorecardHelper.columns([
        scorecardHelper.accessor('name', {
          header: 'Screen',
          cell: (info) => {
            const row = info.row.original;
            return (
              <span className={styles.cellEllipsis} title={row.className ?? row.name}>
                {row.name}
              </span>
            );
          },
        }),
        scorecardHelper.accessor('visitCount', {
          header: 'Visits',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        scorecardHelper.accessor((row) => row.medianTimeToReadyMs ?? -1, {
          id: 'medianTimeToReadyMs',
          header: 'Ready',
          cell: (info) => {
            const val = info.row.original.medianTimeToReadyMs;
            return <span className={styles.mono}>{val !== null ? formatMsCompact(val) : EMPTY}</span>;
          },
        }),
        scorecardHelper.accessor((row) => row.jankPercent ?? -1, {
          id: 'jankPercent',
          header: 'Jank %',
          cell: (info) => {
            const val = info.row.original.jankPercent;
            if (val === null) return <span className={styles.mono}>{EMPTY}</span>;
            const tone = val >= 10 ? styles.badgeCritical : val >= 4 ? styles.badgeWarning : styles.badgeGood;
            return <span className={`${styles.badge} ${tone} ${styles.mono}`}>{formatFixed(val, 1)}%</span>;
          },
        }),
        scorecardHelper.accessor((row) => row.typicalP90Ms ?? -1, {
          id: 'typicalP90Ms',
          header: 'p90',
          cell: (info) => {
            const val = info.row.original.typicalP90Ms;
            return <span className={styles.mono}>{val !== null ? `${formatFixed(val, 1)} ms` : EMPTY}</span>;
          },
        }),
        scorecardHelper.accessor((row) => row.mainThreadSelfMs ?? row.blockedMs, {
          id: 'blockedMs',
          header: 'Blocked / Self',
          cell: (info) => {
            const row = info.row.original;
            const val =
              row.mainThreadSelfMs !== null && row.mainThreadSelfMs > 0
                ? row.mainThreadSelfMs
                : row.blockedMs;
            return <strong className={styles.mono}>{formatBlockMs(val)}</strong>;
          },
        }),
        scorecardHelper.accessor((row) => row.dominantStage?.stage ?? '', {
          id: 'dominantStage',
          header: 'Top Stage',
          cell: (info) => {
            const stage = info.row.original.dominantStage;
            return <span>{stage ? formatStageLabel(stage.stage) : EMPTY}</span>;
          },
        }),
      ]),
    [],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return (
      <p className={styles.emptyNote}>
        No per-screen breakdown recorded in this snapshot. Connect the debug SDK to track per-screen jank and
        visits.
      </p>
    );
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Screen pain scorecard">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum =
                  header.id === 'visitCount' ||
                  header.id === 'medianTimeToReadyMs' ||
                  header.id === 'jankPercent' ||
                  header.id === 'typicalP90Ms' ||
                  header.id === 'blockedMs';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={isNum ? styles.numCell : undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                      <SortIcon direction={dir} />
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const item = row.original;
            const isSelected = item.key === selectedScreenKey;
            return (
              <tr key={item.key} data-selected={isSelected ? 'true' : undefined}>
                {row.getAllCells().map((cell, idx) => {
                  const isNum =
                    cell.column.id === 'visitCount' ||
                    cell.column.id === 'medianTimeToReadyMs' ||
                    cell.column.id === 'jankPercent' ||
                    cell.column.id === 'typicalP90Ms' ||
                    cell.column.id === 'blockedMs';
                  return (
                    <td key={cell.id} className={isNum ? styles.numCell : undefined}>
                      {idx === 0 ? (
                        <button
                          type="button"
                          className={styles.rowBtn}
                          aria-pressed={isSelected}
                          onClick={() => onSelectScreen(item.key)}
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </button>
                      ) : (
                        flexRender(cell.column.columnDef.cell, cell.getContext())
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Stall Offenders Evidence Table
// ---------------------------------------------------------------------------

const stallHelper = createColumnHelper<typeof SORT_FEATURES, StallEvidenceRow>();

export function StallEvidenceTable({ rows }: { rows: readonly StallEvidenceRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'totalMs', desc: true }]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      stallHelper.columns([
        stallHelper.accessor('origin', {
          header: 'Origin',
          cell: (info) => (
            <span className={styles.cellEllipsis} title={info.getValue()}>
              {info.getValue()}
            </span>
          ),
        }),
        stallHelper.accessor('detail', {
          header: 'Line / Violation',
          cell: (info) => (
            <span className={`${styles.cellEllipsis} ${styles.mono}`} title={info.getValue()}>
              {info.getValue()}
            </span>
          ),
        }),
        stallHelper.accessor('screen', { header: 'Screen' }),
        stallHelper.accessor('count', {
          header: 'Count',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        stallHelper.accessor('totalMs', {
          header: 'Total Blocked',
          cell: (info) => (
            <strong className={styles.mono}>
              {info.row.original.kind === 'strict_mode' ? EMPTY : formatBlockMs(info.getValue())}
            </strong>
          ),
        }),
        stallHelper.accessor('maxMs', {
          header: 'Max Stall',
          cell: (info) => (
            <span className={styles.mono}>
              {info.row.original.kind === 'strict_mode' ? EMPTY : formatBlockMs(info.getValue())}
            </span>
          ),
        }),
      ]),
    [],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return (
      <p className={styles.emptyNote}>
        No main-thread stalls or StrictMode violations match the active filter.
      </p>
    );
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Stall offenders table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id === 'count' || header.id === 'totalMs' || header.id === 'maxMs';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={isNum ? styles.numCell : undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                      <SortIcon direction={dir} />
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.original.id}>
              {row.getAllCells().map((cell) => {
                const isNum =
                  cell.column.id === 'count' || cell.column.id === 'totalMs' || cell.column.id === 'maxMs';
                return (
                  <td key={cell.id} className={isNum ? styles.numCell : undefined}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Slow HTTP & DB Evidence Table
// ---------------------------------------------------------------------------

const netHelper = createColumnHelper<typeof SORT_FEATURES, NetworkDbEvidenceRow>();

export function NetworkDbEvidenceTable({
  rows,
  highlightedRowId = null,
}: {
  rows: readonly NetworkDbEvidenceRow[];
  highlightedRowId?: string | null;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'durationMs', desc: true }]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      netHelper.columns([
        netHelper.accessor('target', {
          header: 'Request / Query',
          cell: (info) => (
            <span className={`${styles.cellEllipsis} ${styles.mono}`} title={info.getValue()}>
              {info.getValue()}
            </span>
          ),
        }),
        netHelper.accessor('lib', {
          header: 'Library',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        netHelper.accessor('screen', { header: 'Screen' }),
        netHelper.accessor('statusLabel', {
          header: 'Status / Source',
          cell: (info) => {
            const row = info.row.original;
            const tone = row.isError ? styles.badgeCritical : styles.badgeNeutral;
            return <span className={`${styles.badge} ${tone}`}>{info.getValue()}</span>;
          },
        }),
        netHelper.accessor('durationMs', {
          header: 'Duration',
          cell: (info) => <strong className={styles.mono}>{formatMsCompact(info.getValue())}</strong>,
        }),
        netHelper.accessor('mainThreadNote', {
          header: 'Main Thread',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
      ]),
    [],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return <p className={styles.emptyNote}>No HTTP requests or database queries match the active filters.</p>;
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Slow HTTP and DB table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id === 'durationMs';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={isNum ? styles.numCell : undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                      <SortIcon direction={dir} />
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr
              key={row.original.id}
              data-evidence-row-id={row.original.id}
              data-selected={row.original.id === highlightedRowId ? 'true' : undefined}
            >
              {row.getAllCells().map((cell) => (
                <td key={cell.id} className={cell.column.id === 'durationMs' ? styles.numCell : undefined}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Layout Inflations Evidence Table
// ---------------------------------------------------------------------------

const layoutHelper = createColumnHelper<typeof SORT_FEATURES, LayoutEvidenceRow>();

export function LayoutEvidenceTable({ rows }: { rows: readonly LayoutEvidenceRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'totalMs', desc: true }]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      layoutHelper.columns([
        layoutHelper.accessor('layout', {
          header: 'Layout XML',
          cell: (info) => (
            <span className={`${styles.cellEllipsis} ${styles.mono}`} title={info.getValue()}>
              {info.getValue()}
            </span>
          ),
        }),
        layoutHelper.accessor('screen', { header: 'Screen' }),
        layoutHelper.accessor('count', {
          header: 'Inflates',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        layoutHelper.accessor('totalMs', {
          header: 'Total Inflate',
          cell: (info) => <strong className={styles.mono}>{formatMsCompact(info.getValue())}</strong>,
        }),
        layoutHelper.accessor('maxMs', {
          header: 'Worst Inflate',
          cell: (info) => <span className={styles.mono}>{formatMsCompact(info.getValue())}</span>,
        }),
        layoutHelper.accessor('views', {
          header: 'Views',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
      ]),
    [],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return <p className={styles.emptyNote}>No XML layout inflations match the active filters.</p>;
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Layout inflations table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum =
                  header.id === 'count' ||
                  header.id === 'totalMs' ||
                  header.id === 'maxMs' ||
                  header.id === 'views';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={isNum ? styles.numCell : undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                      <SortIcon direction={dir} />
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.original.id}>
              {row.getAllCells().map((cell) => {
                const isNum =
                  cell.column.id === 'count' ||
                  cell.column.id === 'totalMs' ||
                  cell.column.id === 'maxMs' ||
                  cell.column.id === 'views';
                return (
                  <td key={cell.id} className={isNum ? styles.numCell : undefined}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Startup Phases Evidence Table
// ---------------------------------------------------------------------------

const startupHelper = createColumnHelper<typeof SORT_FEATURES, StartupEvidenceRow>();

export function StartupEvidenceTable({ rows }: { rows: readonly StartupEvidenceRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      startupHelper.columns([
        startupHelper.accessor('phase', { header: 'Phase / Milestone' }),
        startupHelper.accessor('launchType', {
          header: 'Launch',
          cell: (info) => <span className={`${styles.badge} ${styles.badgeNeutral}`}>{info.getValue()}</span>,
        }),
        startupHelper.accessor('durationMs', {
          header: 'Duration',
          cell: (info) => <strong className={styles.mono}>{formatMsCompact(info.getValue())}</strong>,
        }),
        startupHelper.accessor('shareLabel', {
          header: 'Share',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        startupHelper.accessor('source', {
          header: 'Source',
          cell: (info) => <span className={styles.mono}>{info.getValue().toUpperCase()}</span>,
        }),
        startupHelper.accessor('notes', { header: 'Notes' }),
      ]),
    [],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (rows.length === 0) {
    return (
      <p className={styles.emptyNote}>
        No app launch milestones were recorded during this profiling session.
      </p>
    );
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Startup phases table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id === 'durationMs' || header.id === 'shareLabel';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={isNum ? styles.numCell : undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                      <SortIcon direction={dir} />
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.original.id}>
              {row.getAllCells().map((cell) => {
                const isNum = cell.column.id === 'durationMs' || cell.column.id === 'shareLabel';
                return (
                  <td key={cell.id} className={isNum ? styles.numCell : undefined}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
