/**
 * Isolated leaf table components for Before vs After per-library attribution deltas
 * (`@tanstack/react-table` v9). Keeps paired library rollups cleanly separated from
 * `before_only` / `after_only` libraries.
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
import type {
  LibraryDiffRow,
  LibraryDiffSummary,
  MetricDelta,
  MetricDirection,
} from '@lionscope/protocol/report';
import { EMPTY, formatBlockMs, formatFixed } from '../../lib/format.ts';
import {
  directionBadgeLabel,
  formatCompareValue,
  formatSignedCompareDelta,
  libraryOwnershipLabel,
  type CompareDeltaUnit,
} from '../../lib/reportCompare.ts';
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

function directionBadgeClass(direction: MetricDirection): string {
  if (direction === 'improved') return styles.badgeGood ?? '';
  if (direction === 'regressed') return styles.badgeCritical ?? '';
  if (direction === 'unavailable') return styles.badgeApprox ?? '';
  return styles.badgeNeutral ?? '';
}

function deltaToneClass(direction: MetricDirection, forceNeutral = false): string {
  if (forceNeutral) return styles.deltaNeutral ?? '';
  if (direction === 'improved') return styles.deltaGood ?? '';
  if (direction === 'regressed') return styles.deltaCritical ?? '';
  return styles.deltaNeutral ?? '';
}

function LibraryDeltaCell({
  delta,
  unit,
  forceNeutral = false,
}: {
  delta: MetricDelta;
  unit: CompareDeltaUnit;
  forceNeutral?: boolean;
}) {
  if (delta.direction === 'unavailable') {
    return <span className={`${styles.mono} ${styles.deltaMuted}`}>{EMPTY}</span>;
  }
  const beforeStr = formatCompareValue(delta.before, unit);
  const afterStr = formatCompareValue(delta.after, unit);
  const deltaStr = formatSignedCompareDelta(delta.delta, unit);
  return (
    <div className={styles.deltaCell}>
      <strong className={`${styles.mono} ${deltaToneClass(delta.direction, forceNeutral)}`}>
        {deltaStr}
      </strong>
      <span className={`${styles.deltaSub} ${styles.mono}`}>
        {beforeStr} → {afterStr}
      </span>
    </div>
  );
}

const pairedLibHelper = createColumnHelper<typeof SORT_FEATURES, LibraryDiffRow>();

function PairedLibraryTable({ rows }: { rows: readonly LibraryDiffRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      pairedLibHelper.columns([
        pairedLibHelper.accessor('displayName', {
          header: 'Library / SDK',
          cell: (info) => {
            const row = info.row.original;
            return (
              <div className={styles.deltaNameCell}>
                <span className={`${styles.cellEllipsis} ${styles.mono}`} title={row.lib}>
                  <strong>{row.displayName}</strong>
                </span>
                <span className={styles.deltaSub}>
                  {libraryOwnershipLabel(row.kind)}
                  {row.lib !== row.displayName ? ` · ${row.lib}` : ''}
                </span>
              </div>
            );
          },
        }),
        pairedLibHelper.accessor(
          (row) =>
            row.status === 'regressed'
              ? 3
              : row.status === 'improved'
                ? 2
                : row.status === 'unchanged'
                  ? 1
                  : 0,
          {
            id: 'status',
            header: 'Status',
            cell: (info) => {
              const row = info.row.original;
              return (
                <span className={`${styles.badge} ${directionBadgeClass(row.status)}`}>
                  {directionBadgeLabel(row.status)}
                </span>
              );
            },
          },
        ),
        pairedLibHelper.accessor((row) => row.metrics.mainThreadSelfMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'mainThreadSelfMs',
          header: 'Main-Thread Self Δ',
          cell: (info) => (
            <LibraryDeltaCell delta={info.row.original.metrics.mainThreadSelfMs} unit="blockMs" />
          ),
        }),
        pairedLibHelper.accessor((row) => row.metrics.sharePercent.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'sharePercent',
          header: 'Share Shift (pp)',
          cell: (info) => (
            <LibraryDeltaCell delta={info.row.original.metrics.sharePercent} unit="pp" forceNeutral />
          ),
        }),
        pairedLibHelper.accessor((row) => row.metrics.httpTotalDurationMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'httpTotalDurationMs',
          header: 'HTTP Δ',
          cell: (info) => (
            <LibraryDeltaCell delta={info.row.original.metrics.httpTotalDurationMs} unit="blockMs" />
          ),
        }),
        pairedLibHelper.accessor((row) => row.metrics.dbTotalMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'dbTotalMs',
          header: 'DB Δ',
          cell: (info) => <LibraryDeltaCell delta={info.row.original.metrics.dbTotalMs} unit="blockMs" />,
        }),
        pairedLibHelper.accessor((row) => row.metrics.inflateMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'inflateMs',
          header: 'Inflate Δ',
          cell: (info) => <LibraryDeltaCell delta={info.row.original.metrics.inflateMs} unit="blockMs" />,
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
        No libraries appeared in both captures. Unpaired libraries are listed separately below.
      </p>
    );
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Paired library deltas">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id !== 'displayName' && header.id !== 'status';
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
              key={row.original.lib}
              data-library-presence={row.original.presence}
              data-library-status={row.original.status}
            >
              {row.getAllCells().map((cell) => {
                const isNum = cell.column.id !== 'displayName' && cell.column.id !== 'status';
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

const unpairedLibHelper = createColumnHelper<typeof SORT_FEATURES, LibraryDiffRow>();

function UnpairedLibraryTable({ rows }: { rows: readonly LibraryDiffRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      unpairedLibHelper.columns([
        unpairedLibHelper.accessor('displayName', {
          header: 'Library / SDK',
          cell: (info) => {
            const row = info.row.original;
            return (
              <div className={styles.deltaNameCell}>
                <span className={`${styles.cellEllipsis} ${styles.mono}`} title={row.lib}>
                  <strong>{row.displayName}</strong>
                </span>
                <span className={styles.deltaSub}>
                  {libraryOwnershipLabel(row.kind)}
                  {row.lib !== row.displayName ? ` · ${row.lib}` : ''}
                </span>
              </div>
            );
          },
        }),
        unpairedLibHelper.accessor('presence', {
          header: 'Presence',
          cell: (info) => {
            const presence = info.getValue();
            return (
              <span
                className={`${styles.badge} ${
                  presence === 'after_only' ? styles.badgeInfo : styles.badgeWarning
                }`}
              >
                {presence === 'after_only' ? 'After only' : 'Before only'}
              </span>
            );
          },
        }),
        unpairedLibHelper.accessor((row) => (row.after ?? row.before)?.mainThreadSelfMs ?? 0, {
          id: 'mainThreadSelfMs',
          header: 'Main-Thread Self',
          cell: (info) => {
            const val = (info.row.original.after ?? info.row.original.before)?.mainThreadSelfMs ?? null;
            return <strong className={styles.mono}>{val !== null ? formatBlockMs(val) : EMPTY}</strong>;
          },
        }),
        unpairedLibHelper.accessor((row) => (row.after ?? row.before)?.sharePercent ?? 0, {
          id: 'sharePercent',
          header: 'Share %',
          cell: (info) => {
            const val = (info.row.original.after ?? info.row.original.before)?.sharePercent ?? null;
            return <span className={styles.mono}>{val !== null ? `${formatFixed(val, 1)}%` : EMPTY}</span>;
          },
        }),
        unpairedLibHelper.accessor((row) => (row.after ?? row.before)?.spanCount ?? 0, {
          id: 'spanCount',
          header: 'Spans',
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

  return (
    <div className={styles.tableWrap} role="region" aria-label="Unpaired libraries table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id !== 'displayName' && header.id !== 'presence';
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
            <tr key={row.original.lib} data-library-presence={row.original.presence}>
              {row.getAllCells().map((cell) => {
                const isNum = cell.column.id !== 'displayName' && cell.column.id !== 'presence';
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

export interface LibraryDeltaTableProps {
  summary: LibraryDiffSummary;
}

export function LibraryDeltaTable({ summary }: LibraryDeltaTableProps) {
  const pairedRows = useMemo(() => summary.rows.filter((row) => row.presence === 'both'), [summary.rows]);
  const unpairedRows = useMemo(() => summary.rows.filter((row) => row.presence !== 'both'), [summary.rows]);
  const unpairedCount = summary.beforeOnlyCount + summary.afterOnlyCount;

  if (summary.rows.length === 0) {
    return (
      <p className={styles.emptyNote}>
        No per-library span attribution recorded in either snapshot. Protocol 16 SDK instrumentation is
        required to compare library ownership.
      </p>
    );
  }

  return (
    <div className={styles.deltaTableStack} data-testid="library-delta-section">
      {/* Paired-only aggregate rollup */}
      <div className={styles.rollupStrip} data-testid="library-paired-rollup">
        <div className={styles.rollupHeader}>
          <span className={styles.rollupTitle}>
            Paired libraries aggregate ({summary.pairedCount} matched
            {unpairedCount > 0 ? ` · excludes ${unpairedCount} unpaired` : ''})
          </span>
          <div className={styles.rollupBadges}>
            {summary.regressedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeCritical}`}>
                {summary.regressedCount} Regressed
              </span>
            )}
            {summary.improvedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeGood}`}>{summary.improvedCount} Improved</span>
            )}
            {summary.unchangedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeNeutral}`}>
                {summary.unchangedCount} Unchanged
              </span>
            )}
            {summary.afterOnlyCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeInfo}`}>
                {summary.afterOnlyCount} After only
              </span>
            )}
            {summary.beforeOnlyCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                {summary.beforeOnlyCount} Before only
              </span>
            )}
          </div>
        </div>

        {summary.pairedCount > 0 && (
          <div className={styles.rollupMetrics}>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Self ms</span>
              <LibraryDeltaCell delta={summary.pairedTotals.mainThreadSelfMs} unit="blockMs" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired 3rd-Party ms</span>
              <LibraryDeltaCell delta={summary.pairedTotals.thirdPartyMainThreadSelfMs} unit="blockMs" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired HTTP ms</span>
              <LibraryDeltaCell delta={summary.pairedTotals.httpTotalDurationMs} unit="blockMs" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired DB ms</span>
              <LibraryDeltaCell delta={summary.pairedTotals.dbTotalMs} unit="blockMs" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Inflate ms</span>
              <LibraryDeltaCell delta={summary.pairedTotals.inflateMs} unit="blockMs" />
            </div>
          </div>
        )}
      </div>

      {/* Primary sortable paired table */}
      <PairedLibraryTable rows={pairedRows} />

      {/* Visibly separated unpaired libraries */}
      {unpairedRows.length > 0 && (
        <div className={styles.unpairedSection} data-testid="library-unpaired-section">
          <div className={styles.unpairedHead}>
            <h3 className={styles.sectionSubTitle}>Unpaired Libraries ({unpairedRows.length})</h3>
            <span className={styles.sectionSub}>
              Added or removed between captures — excluded from paired aggregate rollups above
            </span>
          </div>
          <UnpairedLibraryTable rows={unpairedRows} />
        </div>
      )}
    </div>
  );
}
