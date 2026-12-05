export interface ByteLimit<T> {
  maxBytes: number;
  sizeOf: (item: T) => number;
}

/**
 * Append-only buffer that keeps items whose `ts` lies within `windowMs` of the newest timestamp,
 * capped at `maxItems` and optionally at a total byte size. Items are expected in (roughly)
 * ascending ts order. Reads return copies.
 */
export class TimeWindowBuffer<T extends { ts: number }> {
  private items: T[] = [];
  private sizes: number[] = [];
  private head = 0;
  private bytes = 0;
  private droppedTs: number | null = null;

  constructor(
    readonly windowMs: number,
    readonly maxItems: number,
    private readonly byteLimit?: ByteLimit<T>,
  ) {}

  get size(): number {
    return this.items.length - this.head;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  /** The newest `ts` among the items dropped so far (null: none was): the buffer is complete after it. */
  get droppedThroughTs(): number | null {
    return this.droppedTs;
  }

  push(...items: T[]): void {
    for (const item of items) {
      this.items.push(item);
      if (this.byteLimit) {
        const size = this.byteLimit.sizeOf(item);
        this.sizes.push(size);
        this.bytes += size;
      }
    }
    const newest = this.items.at(-1);
    if (newest) this.prune(newest.ts);
  }

  /** The newest item, without copying the buffer. */
  last(): T | undefined {
    return this.size > 0 ? this.items.at(-1) : undefined;
  }

  /** The second-newest item (just before `last()`), without copying the buffer. */
  secondLast(): T | undefined {
    return this.size > 1 ? this.items[this.items.length - 2] : undefined;
  }

  /** Removes and returns the newest item, keeping byte-cap accounting consistent. */
  popLast(): T | undefined {
    if (this.size === 0) return undefined;
    const removed = this.items.pop();
    if (this.byteLimit) {
      const size = this.sizes.pop() ?? 0;
      this.bytes = Math.max(0, this.bytes - size);
    }
    return removed;
  }

  /** The newest item matching `predicate`, searching backwards from the end. */
  findLast(predicate: (item: T) => boolean): T | undefined {
    for (let i = this.items.length - 1; i >= this.head; i -= 1) {
      const item = this.items[i];
      if (item !== undefined && predicate(item)) return item;
    }
    return undefined;
  }

  /** Replace the newest item (e.g. to close an open span). No-op on an empty buffer. */
  replaceLast(item: T): void {
    const index = this.items.length - 1;
    if (index < this.head) return;
    this.items[index] = item;
    if (this.byteLimit) {
      const size = this.byteLimit.sizeOf(item);
      this.bytes += size - (this.sizes[index] ?? 0);
      this.sizes[index] = size;
    }
    this.prune(item.ts);
  }

  /**
   * Replaces the newest item matching `predicate` with `item` (or inserts `item` at its `ts` position if none
   * matches), preserving `ts`-ascending order, retention window bounds, and byte-cap accounting.
   */
  upsert(predicate: (item: T) => boolean, item: T): void {
    let found = -1;
    for (let i = this.items.length - 1; i >= this.head; i -= 1) {
      const existing = this.items[i];
      if (existing !== undefined && predicate(existing)) {
        found = i;
        break;
      }
    }
    const newestExistingTs = this.size > 0 ? (this.items.at(-1)?.ts ?? -Infinity) : -Infinity;
    const newestTs = Math.max(newestExistingTs, item.ts);
    if (found < 0) {
      // Drop out-of-order arrivals already older than the retention window of the current buffer.
      if (item.ts < newestTs - this.windowMs) return;
      this.items.push(item);
      if (this.byteLimit) {
        const size = this.byteLimit.sizeOf(item);
        this.sizes.push(size);
        this.bytes += size;
      }
      let i = this.items.length - 1;
      while (i > this.head && (this.items[i - 1]?.ts ?? -Infinity) > item.ts) {
        this.items[i] = this.items[i - 1]!;
        this.items[i - 1] = item;
        if (this.byteLimit) {
          const tmp = this.sizes[i]!;
          this.sizes[i] = this.sizes[i - 1]!;
          this.sizes[i - 1] = tmp;
        }
        i -= 1;
      }
      this.prune(newestTs);
      return;
    }
    const newSize = this.byteLimit ? this.byteLimit.sizeOf(item) : 0;
    if (this.byteLimit) {
      this.bytes += newSize - (this.sizes[found] ?? 0);
      this.sizes[found] = newSize;
    }
    this.items[found] = item;
    // Keep ascending ts order when an enriched marker shifts slightly in time.
    let i = found;
    while (i > this.head && (this.items[i - 1]?.ts ?? -Infinity) > item.ts) {
      this.items[i] = this.items[i - 1]!;
      this.items[i - 1] = item;
      if (this.byteLimit) {
        const tmp = this.sizes[i]!;
        this.sizes[i] = this.sizes[i - 1]!;
        this.sizes[i - 1] = tmp;
      }
      i -= 1;
    }
    while (i + 1 < this.items.length && (this.items[i + 1]?.ts ?? Infinity) < item.ts) {
      this.items[i] = this.items[i + 1]!;
      this.items[i + 1] = item;
      if (this.byteLimit) {
        const tmp = this.sizes[i]!;
        this.sizes[i] = this.sizes[i + 1]!;
        this.sizes[i + 1] = tmp;
      }
      i += 1;
    }
    const newest = this.items.at(-1);
    if (newest) this.prune(newest.ts);
  }

  /** Removes every active item matching `predicate`, preserving order and byte-cap accounting. */
  remove(predicate: (item: T) => boolean): boolean {
    let removed = false;
    const keptItems: T[] = [];
    const keptSizes: number[] = [];
    let bytes = 0;
    for (let i = this.head; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      if (predicate(item)) {
        removed = true;
        continue;
      }
      keptItems.push(item);
      if (this.byteLimit) {
        const size = this.sizes[i] ?? this.byteLimit.sizeOf(item);
        keptSizes.push(size);
        bytes += size;
      }
    }
    if (!removed) return false;
    this.items = keptItems;
    this.sizes = keptSizes;
    this.head = 0;
    this.bytes = bytes;
    return true;
  }

  /** Drop items older than `nowMs - windowMs` and anything beyond the item / byte caps. */
  prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    const maxBytes = this.byteLimit?.maxBytes ?? Infinity;
    while (
      this.head < this.items.length &&
      ((this.items[this.head]?.ts ?? Infinity) < cutoff || this.size > this.maxItems || this.bytes > maxBytes)
    ) {
      this.dropHead();
    }
    // Compact occasionally so the backing arrays don't grow without bound.
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      if (this.byteLimit) this.sizes = this.sizes.slice(this.head);
      this.head = 0;
    }
  }

  /** Snapshot of the current contents, optionally pruned against the wall clock first. */
  toArray(nowMs?: number): T[] {
    if (nowMs !== undefined) this.prune(nowMs);
    return this.items.slice(this.head);
  }

  private dropHead(): void {
    const ts = this.items[this.head]?.ts ?? -Infinity;
    this.droppedTs = Math.max(this.droppedTs ?? -Infinity, ts);
    if (this.byteLimit) this.bytes -= this.sizes[this.head] ?? 0;
    this.head += 1;
  }
}
