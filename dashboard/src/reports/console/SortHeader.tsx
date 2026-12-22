import { ArrowDown, ArrowUp } from 'lucide-react';
import type { Sort } from './useSortedRows.ts';

export interface SortHeaderProps<K extends string> {
  column: K;
  label: string;
  sort: Sort<K>;
  onSort: (sort: Sort<K>) => void;
  isNumeric?: boolean;
  className?: string;
}

/** Sortable `<th scope="col">` header button with explicit `aria-sort` state and touch sizing. */
export function SortHeader<K extends string>(props: SortHeaderProps<K>) {
  const { column, label, sort, onSort, isNumeric = false, className = '' } = props;
  const isActive = sort.key === column;
  const activeOrder = sort.isDescending ? 'descending' : 'ascending';
  const Arrow = sort.isDescending ? ArrowDown : ArrowUp;
  return (
    <th
      scope="col"
      aria-sort={isActive ? activeOrder : 'none'}
      className={`px-3 pb-1.5 font-normal ${isNumeric ? 'text-right' : 'text-left'} ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort({ key: column, isDescending: isActive ? !sort.isDescending : isNumeric })}
        className={`touch-target inline-flex items-center gap-1 hover:text-ink-strong ${isActive ? 'text-ink-strong' : 'text-ink-muted'}`}
      >
        {label}
        {isActive && <Arrow className="size-3" aria-hidden="true" />}
      </button>
    </th>
  );
}
