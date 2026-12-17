import { useMemo, useState, type KeyboardEvent } from 'react';

export interface Sort<K extends string> {
  readonly key: K;
  readonly isDescending: boolean;
}

type SortValue = string | number | null;

/** Sorts table rows by one column; `null` values always sink to the bottom in either direction. */
export function useSortedRows<T, K extends string>(
  rows: readonly T[],
  initial: Sort<K>,
  valueOf: (row: T, key: K) => SortValue,
) {
  const [sort, setSort] = useState(initial);
  const sorted = useMemo(
    () =>
      [...rows].sort((a, b) => {
        const [x, y] = [valueOf(a, sort.key), valueOf(b, sort.key)];
        if (x === y) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        const order = typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y);
        return sort.isDescending ? -order : order;
      }),
    [rows, sort, valueOf],
  );
  return { sort, setSort, sorted };
}

/** Moves focus and triggers selection across `button[data-row]` cells on `ArrowUp`/`ArrowDown`. */
export function moveBetweenRows(
  event: KeyboardEvent<HTMLTableSectionElement>,
  onSelect: (id: string) => void,
): void {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-row]')];
  const index = buttons.findIndex((b) => b === document.activeElement);
  const next = buttons[Math.min(buttons.length - 1, Math.max(0, index + step))];
  next?.focus();
  if (next?.dataset.row) onSelect(next.dataset.row);
}
