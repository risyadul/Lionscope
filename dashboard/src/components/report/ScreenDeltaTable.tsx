/**
 * Isolated leaf table components for Before vs After per-screen deltas (`@tanstack/react-table` v9).
 * Paired screens (`presence === 'both'`) stay cleanly separated from unpaired (`before_only` /
 * `after_only`) rows and paired-only aggregate rollups.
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
  MetricDelta,
  MetricDirection,
  PairedScreenSummary,
  ScreenDiffRow,
} from '@lionscope/protocol/report';
import { EMPTY, formatBlockMs, formatFixed } from '../../lib/format.ts';
import {
  directionBadgeLabel,
  formatCompareValue,
  formatSignedCompareDelta,
  type CompareDeltaUnit,
} from '../../lib/reportCompare.ts';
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

function directionBadgeClass(direction: MetricDirection): string {
  if (direction === 'improved') return styles.badgeGood ?? '';
  if (direction === 'regressed') return styles.badgeCritical ?? '';
  if (direction === 'unavailable') return styles.badgeApprox ?? '';
  return styles.badgeNeutral ?? '';
}

function deltaToneClass(direction: MetricDirection): string {
  if (direction === 'improved') return styles.deltaGood ?? '';
  if (direction === 'regressed') return styles.deltaCritical ?? '';
  return styles.deltaNeutral ?? '';
}

function DeltaCell({
  delta,
  unit,
  compactMs = false,
}: {
  delta: MetricDelta;
  unit: CompareDeltaUnit;
  compactMs?: boolean;
}) {
  if (delta.direction === 'unavailable') {
    return <span className={`${styles.mono} ${styles.deltaMuted}`}>{EMPTY}</span>;
  }
  const beforeStr = compactMs
    ? delta.before !== null
      ? formatMsCompact(delta.before)
      : EMPTY
    : formatCompareValue(delta.before, unit);
  const afterStr = compactMs
    ? delta.after !== null
      ? formatMsCompact(delta.after)
      : EMPTY
    : formatCompareValue(delta.after, unit);
  const deltaStr = formatSignedCompareDelta(delta.delta, unit);
  return (
    <div className={styles.deltaCell}>
      <strong className={`${styles.mono} ${deltaToneClass(delta.direction)}`}>{deltaStr}</strong>
      <span className={`${styles.deltaSub} ${styles.mono}`}>
        {beforeStr} → {afterStr}
      </span>
    </div>
  );
}

const pairedScreenHelper = createColumnHelper<typeof SORT_FEATURES, ScreenDiffRow>();

function PairedScreenTable({ rows }: { rows: readonly ScreenDiffRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      pairedScreenHelper.columns([
        pairedScreenHelper.accessor('name', {
          header: 'Screen',
          cell: (info) => {
            const row = info.row.original;
            return (
              <div className={styles.deltaNameCell}>
                <span className={styles.cellEllipsis} title={row.className ?? row.name}>
                  <strong>{row.name}</strong>
                </span>
                {row.className && row.className !== row.name && (
                  <span
                    className={`${styles.deltaSub} ${styles.mono} ${styles.cellEllipsis}`}
                    title={row.className}
                  >
                    {row.className}
                  </span>
                )}
              </div>
            );
          },
        }),
        pairedScreenHelper.accessor(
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
        pairedScreenHelper.accessor((row) => row.metrics.jankPercent.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'jankPercent',
          header: 'Jank % Δ',
          cell: (info) => <DeltaCell delta={info.row.original.metrics.jankPercent} unit="pp" />,
        }),
        pairedScreenHelper.accessor((row) => row.metrics.typicalP90Ms.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'typicalP90Ms',
          header: 'p90 Δ',
          cell: (info) => <DeltaCell delta={info.row.original.metrics.typicalP90Ms} unit="ms" />,
        }),
        pairedScreenHelper.accessor(
          (row) => row.metrics.medianTimeToReadyMs.delta ?? Number.NEGATIVE_INFINITY,
          {
            id: 'medianTimeToReadyMs',
            header: 'Ready Δ',
            cell: (info) => (
              <DeltaCell delta={info.row.original.metrics.medianTimeToReadyMs} unit="blockMs" compactMs />
            ),
          },
        ),
        pairedScreenHelper.accessor((row) => row.metrics.blockedMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'blockedMs',
          header: 'Blocked Δ',
          cell: (info) => <DeltaCell delta={info.row.original.metrics.blockedMs} unit="blockMs" />,
        }),
        pairedScreenHelper.accessor((row) => row.metrics.mainThreadSelfMs.delta ?? Number.NEGATIVE_INFINITY, {
          id: 'mainThreadSelfMs',
          header: 'Self ms Δ',
          cell: (info) => <DeltaCell delta={info.row.original.metrics.mainThreadSelfMs} unit="blockMs" />,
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
        No screens appeared in both captures. Unpaired screens are listed separately below.
      </p>
    );
  }

  return (
    <div className={styles.tableWrap} role="region" aria-label="Paired screen deltas">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id !== 'name' && header.id !== 'status';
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
              key={row.original.key}
              data-screen-presence={row.original.presence}
              data-screen-status={row.original.status}
            >
              {row.getAllCells().map((cell) => {
                const isNum = cell.column.id !== 'name' && cell.column.id !== 'status';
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

const unpairedScreenHelper = createColumnHelper<typeof SORT_FEATURES, ScreenDiffRow>();

function UnpairedScreenTable({ rows }: { rows: readonly ScreenDiffRow[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      unpairedScreenHelper.columns([
        unpairedScreenHelper.accessor('name', {
          header: 'Screen',
          cell: (info) => {
            const row = info.row.original;
            return (
              <div className={styles.deltaNameCell}>
                <span className={styles.cellEllipsis} title={row.className ?? row.name}>
                  <strong>{row.name}</strong>
                </span>
                {row.className && row.className !== row.name && (
                  <span
                    className={`${styles.deltaSub} ${styles.mono} ${styles.cellEllipsis}`}
                    title={row.className}
                  >
                    {row.className}
                  </span>
                )}
              </div>
            );
          },
        }),
        unpairedScreenHelper.accessor('presence', {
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
        unpairedScreenHelper.accessor((row) => (row.after ?? row.before)?.visitCount ?? 0, {
          id: 'visitCount',
          header: 'Visits',
          cell: (info) => <span className={styles.mono}>{info.getValue()}</span>,
        }),
        unpairedScreenHelper.accessor((row) => (row.after ?? row.before)?.jankPercent ?? -1, {
          id: 'jankPercent',
          header: 'Jank %',
          cell: (info) => {
            const val = (info.row.original.after ?? info.row.original.before)?.jankPercent ?? null;
            return <span className={styles.mono}>{val !== null ? `${formatFixed(val, 1)}%` : EMPTY}</span>;
          },
        }),
        unpairedScreenHelper.accessor((row) => (row.after ?? row.before)?.typicalP90Ms ?? -1, {
          id: 'typicalP90Ms',
          header: 'p90',
          cell: (info) => {
            const val = (info.row.original.after ?? info.row.original.before)?.typicalP90Ms ?? null;
            return <span className={styles.mono}>{val !== null ? `${formatFixed(val, 1)} ms` : EMPTY}</span>;
          },
        }),
        unpairedScreenHelper.accessor(
          (row) => {
            const side = row.after ?? row.before;
            return side?.mainThreadSelfMs ?? side?.blockedMs ?? 0;
          },
          {
            id: 'selfOrBlocked',
            header: 'Self / Blocked',
            cell: (info) => {
              const side = info.row.original.after ?? info.row.original.before;
              const val =
                side && side.mainThreadSelfMs !== null && side.mainThreadSelfMs > 0
                  ? side.mainThreadSelfMs
                  : (side?.blockedMs ?? null);
              return <span className={styles.mono}>{val !== null ? formatBlockMs(val) : EMPTY}</span>;
            },
          },
        ),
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
    <div className={styles.tableWrap} role="region" aria-label="Unpaired screens table">
      <table className={styles.table}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const dir = header.column.getIsSorted();
                const isNum = header.id !== 'name' && header.id !== 'presence';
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
            <tr key={row.original.key} data-screen-presence={row.original.presence}>
              {row.getAllCells().map((cell) => {
                const isNum = cell.column.id !== 'name' && cell.column.id !== 'presence';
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

export interface ScreenDeltaTableProps {
  rows: readonly ScreenDiffRow[];
  pairedSummary: PairedScreenSummary;
}

export function ScreenDeltaTable({ rows, pairedSummary }: ScreenDeltaTableProps) {
  const pairedRows = useMemo(() => rows.filter((row) => row.presence === 'both'), [rows]);
  const unpairedRows = useMemo(() => rows.filter((row) => row.presence !== 'both'), [rows]);
  const unpairedCount = pairedSummary.beforeOnlyCount + pairedSummary.afterOnlyCount;

  if (rows.length === 0) {
    return (
      <p className={styles.emptyNote}>
        No per-screen breakdown recorded in either snapshot. Connect the debug SDK to compare per-screen jank
        and visit timings.
      </p>
    );
  }

  return (
    <div className={styles.deltaTableStack} data-testid="screen-delta-section">
      {/* Paired-only aggregate rollup */}
      <div className={styles.rollupStrip} data-testid="screen-paired-rollup">
        <div className={styles.rollupHeader}>
          <span className={styles.rollupTitle}>
            Paired screens aggregate ({pairedSummary.pairedCount} matched
            {unpairedCount > 0 ? ` · excludes ${unpairedCount} unpaired` : ''})
          </span>
          <div className={styles.rollupBadges}>
            {pairedSummary.regressedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeCritical}`}>
                {pairedSummary.regressedCount} Regressed
              </span>
            )}
            {pairedSummary.improvedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeGood}`}>
                {pairedSummary.improvedCount} Improved
              </span>
            )}
            {pairedSummary.unchangedCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeNeutral}`}>
                {pairedSummary.unchangedCount} Unchanged
              </span>
            )}
            {pairedSummary.afterOnlyCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeInfo}`}>
                {pairedSummary.afterOnlyCount} After only
              </span>
            )}
            {pairedSummary.beforeOnlyCount > 0 && (
              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                {pairedSummary.beforeOnlyCount} Before only
              </span>
            )}
          </div>
        </div>

        {pairedSummary.pairedCount > 0 && (
          <div className={styles.rollupMetrics}>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Jank %</span>
              <DeltaCell delta={pairedSummary.totals.jankPercent} unit="pp" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired p90</span>
              <DeltaCell delta={pairedSummary.totals.typicalP90Ms} unit="ms" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Ready</span>
              <DeltaCell delta={pairedSummary.totals.medianTimeToReadyMs} unit="blockMs" compactMs />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Blocked</span>
              <DeltaCell delta={pairedSummary.totals.blockedMs} unit="blockMs" />
            </div>
            <div className={styles.rollupMetric}>
              <span className={styles.rollupMetricLabel}>Paired Self ms</span>
              <DeltaCell delta={pairedSummary.totals.mainThreadSelfMs} unit="blockMs" />
            </div>
          </div>
        )}
      </div>

      {/* Primary sortable paired table */}
      <PairedScreenTable rows={pairedRows} />

      {/* Visibly separated unpaired screens */}
      {unpairedRows.length > 0 && (
        <div className={styles.unpairedSection} data-testid="screen-unpaired-section">
          <div className={styles.unpairedHead}>
            <h3 className={styles.sectionSubTitle}>Unpaired Screens ({unpairedRows.length})</h3>
            <span className={styles.sectionSub}>
              Appeared in only one capture — excluded from paired aggregate rollups above
            </span>
          </div>
          <UnpairedScreenTable rows={unpairedRows} />
        </div>
      )}
    </div>
  );
}
