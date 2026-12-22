import { useMemo, useState } from 'react';
import {
  createColumnHelper,
  createSortedRowModel,
  flexRender,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
  type SortingState,
} from '@tanstack/react-table';
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react';
import './dataTable.css';

export interface ReportsTableColumnMeta {
  align?: 'left' | 'right';
  numeric?: boolean;
}

export const REPORTS_TABLE_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
  columnMeta: {} as ReportsTableColumnMeta,
});

export type ReportsTableFeatures = typeof REPORTS_TABLE_FEATURES;
export type ReportsTableColumnDef<TData extends RowData> = ColumnDef<ReportsTableFeatures, TData>;

/** Creates a TanStack Table v9 column helper typed with Reports sorting and alignment metadata. */
export function createReportsColumnHelper<TData extends RowData>() {
  return createColumnHelper<ReportsTableFeatures, TData>();
}

function SortIcon({ direction }: { direction: false | 'asc' | 'desc' }) {
  if (direction === 'asc') return <ArrowUp size={12} aria-hidden="true" />;
  if (direction === 'desc') return <ArrowDown size={12} aria-hidden="true" />;
  return <ArrowUpDown size={12} className="r-sort-idle" aria-hidden="true" />;
}

export interface DataTableProps<TData extends RowData> {
  data: readonly TData[];
  columns: ReadonlyArray<ReportsTableColumnDef<TData>>;
  initialSorting?: SortingState;
  getRowId?: (row: TData, index: number) => string;
  selectedRowId?: string | null;
  onRowSelect?: (row: TData) => void;
  filterPlaceholder?: string;
  filterFn?: (row: TData, query: string) => boolean;
  ariaLabel: string;
  emptyMessage?: string;
  emptyFilterMessage?: string;
  minTableWidth?: 'auto' | 'compact' | 'standard' | 'wide';
  className?: string;
}

/**
 * Sortable, optionally filterable data table backed by `@tanstack/react-table` v9.
 * Wide multi-column tables scroll horizontally inside their region container so phones stay overflow-free.
 */
export function DataTable<TData extends RowData>({
  data,
  columns,
  initialSorting = [],
  getRowId,
  selectedRowId,
  onRowSelect,
  filterPlaceholder,
  filterFn,
  ariaLabel,
  emptyMessage = 'No rows available.',
  emptyFilterMessage = 'No rows match the current filter.',
  minTableWidth = 'standard',
  className,
}: DataTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [query, setQuery] = useState('');

  const filteredData = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed || !filterFn) return [...data];
    return data.filter((row) => filterFn(row, trimmed));
  }, [data, filterFn, query]);

  const table = useTable({
    features: REPORTS_TABLE_FEATURES,
    data: filteredData,
    columns,
    getRowId: getRowId ? (row, idx) => getRowId(row, idx) : undefined,
    state: { sorting },
    onSortingChange: setSorting,
  });

  const rows = table.getRowModel().rows;

  return (
    <div className={className ? `r-table-shell ${className}` : 'r-table-shell'}>
      {filterFn && (
        <div className="r-table-toolbar">
          <label className="r-table-search">
            <Search size={14} className="r-table-search-icon" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={filterPlaceholder ?? 'Filter rows'}
              aria-label={filterPlaceholder ?? 'Filter rows'}
              className="r-table-search-input"
            />
          </label>
        </div>
      )}

      {rows.length === 0 ? (
        <p className="r-table-empty">
          {data.length > 0 && query.trim().length > 0 ? emptyFilterMessage : emptyMessage}
        </p>
      ) : (
        <div className="r-table-scroll" role="region" aria-label={ariaLabel} tabIndex={0}>
          <table className={`r-table r-table--width-${minTableWidth}`}>
            <thead>
              {table.getHeaderGroups().map((group) => (
                <tr key={group.id}>
                  {group.headers.map((header) => {
                    const canSort = header.column.getCanSort();
                    const dir = header.column.getIsSorted();
                    const meta = header.column.columnDef.meta;
                    const align = meta?.align ?? 'left';

                    return (
                      <th
                        key={header.id}
                        scope="col"
                        data-align={align}
                        aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                      >
                        {canSort ? (
                          <button
                            type="button"
                            className="r-th-sort"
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
              {rows.map((row) => {
                const isSelected =
                  selectedRowId !== undefined && selectedRowId !== null && row.id === selectedRowId;
                const cells = row.getAllCells();
                return (
                  <tr key={row.id} data-selected={isSelected || undefined}>
                    {cells.map((cell, idx) => {
                      const meta = cell.column.columnDef.meta;
                      const align = meta?.align ?? 'left';
                      const cellClass = meta?.numeric ? 'r-mono' : undefined;
                      const rendered = flexRender(cell.column.columnDef.cell, cell.getContext());

                      if (idx === 0) {
                        return (
                          <th key={cell.id} scope="row" data-align={align} className={cellClass}>
                            {onRowSelect ? (
                              <button
                                type="button"
                                className="r-table-row-btn"
                                aria-pressed={isSelected}
                                onClick={() => onRowSelect(row.original)}
                              >
                                <span
                                  aria-hidden="true"
                                  className={
                                    isSelected ? 'r-table-sel-dot r-table-sel-dot--active' : 'r-table-sel-dot'
                                  }
                                />
                                <span className="r-table-row-label">{rendered}</span>
                              </button>
                            ) : (
                              rendered
                            )}
                          </th>
                        );
                      }

                      return (
                        <td key={cell.id} data-align={align} className={cellClass}>
                          {rendered}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
