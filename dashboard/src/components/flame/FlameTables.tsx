/**
 * Isolated leaf table components backed by `@tanstack/react-table` v9 (`useTable`).
 * Keeping table hook usage in dedicated leaf components keeps React Compiler /
 * `eslint-plugin-react-hooks` v7 warning-free and isolates sort state cleanly.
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
import { ArrowDown, ArrowUp, ArrowUpDown, Info } from 'lucide-react';
import { isUnresolvedMethodLabel, type FlameSymbolRow } from '../../lib/flameGraph.ts';
import {
  formatMsCompact,
  shortLibraryName,
  SPAN_KIND_META,
  type TimelineSpanItem,
  type VisitMethodStatsSummary,
} from '../../lib/screenVisits.ts';

const SORT_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

function SortIcon({ direction }: { direction: false | 'asc' | 'desc' }) {
  if (direction === 'asc') return <ArrowUp size={11} aria-hidden="true" />;
  if (direction === 'desc') return <ArrowDown size={11} aria-hidden="true" />;
  return <ArrowUpDown size={11} className="fl-sort-idle" aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// 1. Synced Left-Heavy Symbol Summary Table
// ---------------------------------------------------------------------------

const symbolHelper = createColumnHelper<typeof SORT_FEATURES, FlameSymbolRow>();

export interface FlameSymbolTableProps {
  rows: readonly FlameSymbolRow[];
  selectedSymbolKey: string | null;
  onSelectSymbol: (row: FlameSymbolRow) => void;
}

export function FlameSymbolTable({ rows, selectedSymbolKey, onSelectSymbol }: FlameSymbolTableProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'selfMs', desc: true }]);

  const data = useMemo(() => [...rows], [rows]);

  const columns = useMemo(
    () =>
      symbolHelper.columns([
        symbolHelper.accessor('name', {
          header: 'Symbol',
          cell: (info) => {
            const row = info.row.original;
            return (
              <span className="fl-cell-symbol mono" title={row.name}>
                {row.unresolvedLabel ? <span className="fl-unresolved-label">{row.name}</span> : row.name}
              </span>
            );
          },
        }),
        symbolHelper.accessor('kind', {
          header: 'Kind',
          cell: (info) => <span className="sv-tag">{SPAN_KIND_META[info.getValue()].code}</span>,
        }),
        symbolHelper.accessor('displayLib', {
          header: 'Library',
          cell: (info) => {
            const row = info.row.original;
            return (
              <span className="fl-cell-lib mono" title={row.lib}>
                {row.displayLib}
                {row.thirdParty && <span className="sv-tag sv-tag--3p">3P</span>}
              </span>
            );
          },
        }),
        symbolHelper.accessor('spanCount', {
          header: 'Calls',
          cell: (info) => <span className="mono">{info.getValue()}</span>,
        }),
        symbolHelper.accessor('selfMs', {
          header: 'Self',
          cell: (info) => <strong className="mono">{formatMsCompact(info.getValue())}</strong>,
        }),
        symbolHelper.accessor('totalMs', {
          header: 'Total',
          cell: (info) => <span className="mono">{formatMsCompact(info.getValue())}</span>,
        }),
        symbolHelper.accessor('totalPct', {
          header: '% Root',
          cell: (info) => <span className="mono">{info.getValue().toFixed(1)}%</span>,
        }),
        symbolHelper.display({
          id: 'flags',
          header: 'Flags',
          enableSorting: false,
          cell: (info) => {
            const row = info.row.original;
            return (
              <span className="fl-flag-group">
                {row.unparentedMainApi && (
                  <span
                    className="fl-info-pill"
                    title="Unparented main-thread API span inside an enclosing synchronous span (#130)"
                  >
                    <Info size={11} aria-hidden="true" />
                    <span>API #130</span>
                  </span>
                )}
                {row.unresolvedLabel && (
                  <span className="sv-tag sv-tag--approx" title="Unresolved method id (#132)">
                    unresolved
                  </span>
                )}
              </span>
            );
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
    return <p className="fl-table-empty mono">No symbols recorded for the active thread and filters.</p>;
  }

  return (
    <div className="fl-table-wrap" role="region" aria-label="Aggregated symbol table">
      <table className="sv-table fl-table">
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const canSort = header.column.getCanSort();
                const dir = header.column.getIsSorted();
                const isNum =
                  header.id === 'spanCount' ||
                  header.id === 'selfMs' ||
                  header.id === 'totalMs' ||
                  header.id === 'totalPct';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    data-num={isNum || undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    {canSort ? (
                      <button
                        type="button"
                        className="fl-sort-btn"
                        onClick={header.column.getToggleSortingHandler()}
                      >
                        <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                        <SortIcon direction={dir} />
                      </button>
                    ) : (
                      flexRender(header.column.columnDef.header, header.getContext())
                    )}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const item = row.original;
            const isSelected = item.key === selectedSymbolKey;
            return (
              <tr
                key={item.key}
                className={isSelected ? 'sv-row--selected' : undefined}
                aria-selected={isSelected}
              >
                {row.getAllCells().map((cell, idx) => {
                  const isNum =
                    cell.column.id === 'spanCount' ||
                    cell.column.id === 'selfMs' ||
                    cell.column.id === 'totalMs' ||
                    cell.column.id === 'totalPct';
                  return (
                    <td key={cell.id} data-num={isNum || undefined}>
                      {idx === 0 ? (
                        <button
                          type="button"
                          className="fl-row-btn"
                          aria-pressed={isSelected}
                          onClick={() => onSelectSymbol(item)}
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
// 2. Synced Time-Order Span Table
// ---------------------------------------------------------------------------

const spanHelper = createColumnHelper<typeof SORT_FEATURES, TimelineSpanItem>();

export interface FlameSpanTableProps {
  spans: readonly TimelineSpanItem[];
  selectedSpanId: number | null;
  unparentedMainApiIds?: ReadonlySet<number>;
  onSelectSpan: (spanId: number) => void;
}

export function FlameSpanTable({
  spans,
  selectedSpanId,
  unparentedMainApiIds,
  onSelectSpan,
}: FlameSpanTableProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'startOffsetMs', desc: false }]);
  const data = useMemo(() => [...spans], [spans]);

  const columns = useMemo(
    () =>
      spanHelper.columns([
        spanHelper.accessor('name', {
          header: 'Span',
          cell: (info) => {
            const item = info.row.original;
            const unresolved = isUnresolvedMethodLabel(item.name);
            return (
              <span className="fl-cell-symbol mono" title={item.name}>
                {unresolved ? <span className="fl-unresolved-label">{item.name}</span> : item.name}
              </span>
            );
          },
        }),
        spanHelper.accessor('kind', {
          header: 'Kind',
          cell: (info) => <span className="sv-tag">{SPAN_KIND_META[info.getValue()].code}</span>,
        }),
        spanHelper.accessor('thread', {
          header: 'Thread',
          cell: (info) => {
            const t = info.getValue();
            return (
              <span className={`sv-tag ${t === 'main' ? 'sv-tag--main' : ''}`}>
                {t === 'main' ? 'main' : `tid ${t}`}
              </span>
            );
          },
        }),
        spanHelper.accessor((row) => row.libraryDisplayName ?? shortLibraryName(row.lib), {
          id: 'library',
          header: 'Library',
          cell: (info) => {
            const item = info.row.original;
            return (
              <span className="fl-cell-lib mono" title={item.lib}>
                {info.getValue()}
                {item.thirdParty && <span className="sv-tag sv-tag--3p">3P</span>}
              </span>
            );
          },
        }),
        spanHelper.accessor((row) => row.startOffsetMs ?? 0, {
          id: 'startOffsetMs',
          header: 'Start',
          cell: (info) => <span className="mono">+{formatMsCompact(info.row.original.startOffsetMs)}</span>,
        }),
        spanHelper.accessor((row) => row.durationMs ?? 0, {
          id: 'durationMs',
          header: 'Dur',
          cell: (info) => <strong className="mono">{formatMsCompact(info.row.original.durationMs)}</strong>,
        }),
        spanHelper.accessor((row) => row.selfMs ?? 0, {
          id: 'selfMs',
          header: 'Self',
          cell: (info) => <span className="mono">{formatMsCompact(info.row.original.selfMs)}</span>,
        }),
        spanHelper.display({
          id: 'flags',
          header: 'Flags',
          enableSorting: false,
          cell: (info) => {
            const item = info.row.original;
            const isUnparentedApi = unparentedMainApiIds?.has(item.id) ?? false;
            const unresolved = isUnresolvedMethodLabel(item.name);
            return (
              <span className="fl-flag-group">
                {isUnparentedApi && (
                  <span
                    className="fl-info-pill"
                    title="Unparented main-thread API span inside an enclosing sync span (#130)"
                  >
                    <Info size={11} aria-hidden="true" />
                    <span>API #130</span>
                  </span>
                )}
                {unresolved && <span className="sv-tag sv-tag--approx">unresolved</span>}
                {item.async && <span className="sv-tag">async</span>}
                {item.carriedOver && <span className="sv-tag sv-tag--3p">→</span>}
                {item.attribution === 'during_visit' && <span className="sv-tag sv-tag--approx">approx</span>}
              </span>
            );
          },
        }),
      ]),
    [unparentedMainApiIds],
  );

  const table = useTable({
    features: SORT_FEATURES,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (spans.length === 0) {
    return <p className="fl-table-empty mono">No spans match the active filters.</p>;
  }

  return (
    <div className="fl-table-wrap" role="region" aria-label="Span list table">
      <table className="sv-table fl-table">
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const canSort = header.column.getCanSort();
                const dir = header.column.getIsSorted();
                const isNum =
                  header.id === 'startOffsetMs' || header.id === 'durationMs' || header.id === 'selfMs';
                return (
                  <th
                    key={header.id}
                    scope="col"
                    data-num={isNum || undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                  >
                    {canSort ? (
                      <button
                        type="button"
                        className="fl-sort-btn"
                        onClick={header.column.getToggleSortingHandler()}
                      >
                        <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                        <SortIcon direction={dir} />
                      </button>
                    ) : (
                      flexRender(header.column.columnDef.header, header.getContext())
                    )}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const item = row.original;
            const isSelected = item.id === selectedSpanId;
            return (
              <tr
                key={item.seqId}
                className={isSelected ? 'sv-row--selected' : undefined}
                aria-selected={isSelected}
              >
                {row.getAllCells().map((cell, idx) => {
                  const isNum =
                    cell.column.id === 'startOffsetMs' ||
                    cell.column.id === 'durationMs' ||
                    cell.column.id === 'selfMs';
                  return (
                    <td key={cell.id} data-num={isNum || undefined}>
                      {idx === 0 ? (
                        <button
                          type="button"
                          className="fl-row-btn"
                          data-span-row-id={item.id}
                          aria-pressed={isSelected}
                          onClick={() => onSelectSpan(item.id)}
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
// 3. Companion Sub-Threshold Method Stats Table (#132)
// ---------------------------------------------------------------------------

type MethodStatsRowItem = VisitMethodStatsSummary['rows'][number];

const methodStatsHelper = createColumnHelper<typeof SORT_FEATURES, MethodStatsRowItem>();

export interface MethodStatsTableProps {
  methodStats: VisitMethodStatsSummary | null | undefined;
}

export function MethodStatsTable({ methodStats }: MethodStatsTableProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'totalMs', desc: true }]);

  const data = useMemo(() => [...(methodStats?.rows ?? [])], [methodStats]);

  const columns = useMemo(
    () =>
      methodStatsHelper.columns([
        methodStatsHelper.accessor((row) => row.method ?? row.lib, {
          id: 'method',
          header: 'Method',
          cell: (info) => {
            const val = info.getValue();
            const unresolved = isUnresolvedMethodLabel(val);
            return (
              <span className="fl-cell-symbol mono" title={val}>
                {unresolved ? (
                  <>
                    <span className="fl-unresolved-label">{val}</span>{' '}
                    <span className="sv-tag sv-tag--approx">unresolved</span>
                  </>
                ) : (
                  val
                )}
              </span>
            );
          },
        }),
        methodStatsHelper.accessor((row) => row.library?.displayName ?? shortLibraryName(row.lib), {
          id: 'library',
          header: 'Library',
          cell: (info) => {
            const row = info.row.original;
            return (
              <span className="fl-cell-lib mono" title={row.lib}>
                {info.getValue()}
                {row.library?.isThirdParty && <span className="sv-tag sv-tag--3p">3P</span>}
              </span>
            );
          },
        }),
        methodStatsHelper.accessor('count', {
          header: 'Calls',
          cell: (info) => <span className="mono">{info.getValue().toLocaleString()}</span>,
        }),
        methodStatsHelper.accessor((row) => row.totalMs ?? 0, {
          id: 'totalMs',
          header: 'Inclusive Total',
          cell: (info) => <strong className="mono">{formatMsCompact(info.row.original.totalMs)}</strong>,
        }),
        methodStatsHelper.accessor((row) => row.maxMs ?? 0, {
          id: 'maxMs',
          header: 'Max Call',
          cell: (info) => <span className="mono">{formatMsCompact(info.row.original.maxMs)}</span>,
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

  if (!methodStats) {
    return <p className="fl-table-empty mono">No sub-threshold method stats were recorded for this visit.</p>;
  }

  const untracked = methodStats.untracked ?? 0;
  const showBanner = methodStats.truncated || untracked > 0;

  return (
    <div className="fl-method-stats" role="region" aria-label="Sub-threshold method stats">
      {showBanner && (
        <div className="sv-notice-strip fl-method-banner" role="status">
          <strong>Method stats notice:</strong>{' '}
          {[
            methodStats.truncated
              ? `Truncated at top ${methodStats.rows.length} rows (inclusive aggregates)`
              : null,
            untracked > 0 ? `${untracked.toLocaleString()} methods untracked due to table cap` : null,
            methodStats.calls !== undefined && methodStats.probeNsPerCall !== undefined
              ? `${methodStats.calls.toLocaleString()} probed calls (~${Math.round(methodStats.probeNsPerCall)} ns/call lower bound)`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {methodStats.rows.length === 0 ? (
        <p className="fl-table-empty mono">No sub-threshold method rows reported.</p>
      ) : (
        <div className="fl-table-wrap">
          <table className="sv-table fl-table">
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
                        data-num={isNum || undefined}
                        aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                      >
                        <button
                          type="button"
                          className="fl-sort-btn"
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
              {table.getRowModel().rows.map((row, idx) => (
                <tr key={`${row.original.lib}-${row.original.method ?? idx}`}>
                  {row.getAllCells().map((cell) => {
                    const isNum =
                      cell.column.id === 'count' ||
                      cell.column.id === 'totalMs' ||
                      cell.column.id === 'maxMs';
                    return (
                      <td key={cell.id} data-num={isNum || undefined}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
