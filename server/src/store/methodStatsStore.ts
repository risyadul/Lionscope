import { MAX_METHOD_STATS_ROWS } from '@lionscope/protocol';
import type { DeviceMessage, MethodStatsRow } from '@lionscope/protocol';
import { LabelTable, LibraryTable } from './labelTable.ts';
import type { LibraryEntry } from './labelTable.ts';
import type { ScreenVisitStore } from './screenVisits.ts';

export type SdkMethodStatsMessage = Extract<DeviceMessage, { type: 'methodStats' }>;

/** Max visits retained in `MethodStatsStore` (ADR 0005). */
export const MAX_METHOD_STATS_VISITS = 500;
/** Max memory budget for `MethodStatsStore` including interned label and library tables (ADR 0005). */
export const MAX_METHOD_STATS_STORE_BYTES = 4 * 1024 * 1024;
/** Fixed per-visit record overhead (excluding interned strings). */
export const VISIT_RECORD_OVERHEAD_BYTES = 64;
/** Fixed per-row record overhead (excluding interned `lib` and `method` strings, counted once). */
export const METHOD_STATS_ROW_OVERHEAD_BYTES = 32;

export interface StoredMethodStatsRow {
  readonly lib: string;
  readonly library: LibraryEntry;
  readonly method?: string;
  readonly count: number;
  readonly totalNs: string;
  readonly maxNs: string;
}

export interface StoredMethodStats {
  /** Resolved server visit id when known, else null. */
  readonly visitId: number | null;
  /** SDK-assigned visit id from the wire message. */
  readonly sdkVisitId: number;
  readonly linkId: number;
  /** Laptop epoch ms when this visit's stats were stored or replaced (used for 10-minute window eviction). */
  readonly ts: number;
  readonly truncated: boolean;
  readonly rows: StoredMethodStatsRow[];
  readonly calls?: number;
  readonly probeNsPerCall?: number;
  readonly untracked?: number;
}

interface InternalRow {
  readonly libId: number;
  readonly methodId: number | null;
  readonly count: number;
  readonly totalNs: string;
  readonly maxNs: string;
}

interface InternalVisitStats {
  readonly key: string;
  readonly linkId: number;
  readonly sdkVisitId: number;
  readonly visitId: number | null;
  readonly ts: number;
  readonly truncated: boolean;
  readonly rows: InternalRow[];
  readonly calls: number | undefined;
  readonly probeNsPerCall: number | undefined;
  readonly untracked: number | undefined;
  readonly recordBytes: number;
}

export interface MethodStatsStoreOptions {
  windowMs: number;
  now: () => number;
  packageName?: string;
  visits?: ScreenVisitStore;
  maxVisits?: number;
  maxRowsPerVisit?: number;
  maxBytes?: number;
  /** Called whenever a row carries a `lib` string so a session-level library catalog can record it. */
  onLibrary?: (lib: string) => void;
}

function visitKey(linkId: number, sdkVisitId: number): string {
  return `${linkId}:${sdkVisitId}`;
}

function topRows(
  rows: readonly MethodStatsRow[],
  limit: number,
): { rows: readonly MethodStatsRow[]; trimmed: boolean } {
  if (rows.length <= limit) return { rows, trimmed: false };
  const sorted = [...rows].sort((a, b) => {
    const diff = BigInt(b.totalNs) - BigInt(a.totalNs);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
  return { rows: sorted.slice(0, limit), trimmed: true };
}

/**
 * Windowed, bounded store for Protocol 16 per-visit method statistics (default 500 visits × top 200 rows,
 * 4 MB, 10-minute window, replaced per visit).
 *
 * Distinct `method` labels and `lib` coordinates are interned and reference-counted in `labelTable` and
 * `libraryTable` so each distinct string is charged once against the 4 MB cap and freed when no remaining
 * visit references it.
 */
export class MethodStatsStore {
  readonly labelTable = new LabelTable();
  readonly libraryTable: LibraryTable;
  private readonly maxVisits: number;
  private readonly maxRowsPerVisit: number;
  private readonly maxBytes: number;
  /** Keyed by `${linkId}:${sdkVisitId}`, in insertion/replacement order (oldest first). */
  private readonly entries = new Map<string, InternalVisitStats>();
  private readonly listeners = new Set<(stats: StoredMethodStats) => void>();
  private recordBytesTotal = 0;
  private evictedCount = 0;

  constructor(private readonly options: MethodStatsStoreOptions) {
    this.maxVisits = options.maxVisits ?? MAX_METHOD_STATS_VISITS;
    this.maxRowsPerVisit = options.maxRowsPerVisit ?? MAX_METHOD_STATS_ROWS;
    this.maxBytes = options.maxBytes ?? MAX_METHOD_STATS_STORE_BYTES;
    this.libraryTable = new LibraryTable({ packageName: options.packageName ?? '' });
  }

  subscribe(listener: (stats: StoredMethodStats) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Number of visits currently stored (without triggering clock pruning). */
  get size(): number {
    return this.entries.size;
  }

  /** Number of visits kept after pruning expired entries against `now()`. */
  count(): number {
    this.prune();
    return this.entries.size;
  }

  /** Total bytes charged: per-visit/row overhead plus deduplicated label and library table bytes. */
  get totalBytes(): number {
    return this.recordBytesTotal + this.labelTable.totalBytes + this.libraryTable.totalBytes;
  }

  /** Visits evicted by the time window, visit cap, or byte cap. */
  get evicted(): number {
    return this.evictedCount;
  }

  /**
   * Store or replace the method statistics for `(linkId, message.visit)`. Replacing an existing visit
   * releases its previous interned string references before charging the new snapshot.
   */
  upsert(linkId: number, message: SdkMethodStatsMessage, visitId?: number | null): void {
    const key = visitKey(linkId, message.visit);
    const existing = this.entries.get(key);
    if (existing) this.deleteEntry(existing, false);

    const { rows: bounded, trimmed } = topRows(message.rows, this.maxRowsPerVisit);
    const internalRows: InternalRow[] = [];
    for (const row of bounded) {
      const libId = this.libraryTable.intern(row.lib).id;
      this.options.onLibrary?.(row.lib);
      const methodId = row.method !== undefined ? this.labelTable.intern(row.method).id : null;
      internalRows.push({
        libId,
        methodId,
        count: row.count,
        totalNs: row.totalNs,
        maxNs: row.maxNs,
      });
    }

    const resolvedVisitId =
      visitId !== undefined
        ? visitId
        : (this.options.visits?.findBySdkVisit(message.visit, linkId)?.id ?? null);
    const recordBytes = VISIT_RECORD_OVERHEAD_BYTES + internalRows.length * METHOD_STATS_ROW_OVERHEAD_BYTES;
    const entry: InternalVisitStats = {
      key,
      linkId,
      sdkVisitId: message.visit,
      visitId: resolvedVisitId,
      ts: this.options.now(),
      truncated: message.truncated || trimmed,
      rows: internalRows,
      calls: message.calls,
      probeNsPerCall: message.probeNsPerCall,
      untracked: message.untracked,
      recordBytes,
    };

    this.entries.set(key, entry);
    this.recordBytesTotal += recordBytes;
    if (this.listeners.size > 0) {
      const materialized = this.materialize(entry, resolvedVisitId);
      for (const listener of this.listeners) {
        try {
          listener(materialized);
        } catch {
          // Store subscribers must never break method stats ingestion.
        }
      }
    }
    this.prune();
  }

  /** Look up one visit's stats by `(sdkVisitId, linkId?)`, newest match when `linkId` is omitted. */
  getBySdkVisit(sdkVisitId: number, linkId?: number): StoredMethodStats | null {
    this.prune();
    if (linkId !== undefined) {
      const found = this.entries.get(visitKey(linkId, sdkVisitId));
      return found ? this.materialize(found) : null;
    }
    let match: InternalVisitStats | null = null;
    for (const entry of this.entries.values()) {
      if (entry.sdkVisitId === sdkVisitId) match = entry;
    }
    return match ? this.materialize(match) : null;
  }

  /** Look up one visit's stats by server-assigned `visitId`. */
  getByVisitId(visitId: number): StoredMethodStats | null {
    this.prune();
    for (const entry of this.entries.values()) {
      const resolved = this.resolveVisitId(entry);
      if (resolved === visitId) return this.materialize(entry, resolved);
    }
    return null;
  }

  /** All stored visit stats within the retention window, oldest-updated first. */
  list(): StoredMethodStats[] {
    this.prune();
    return [...this.entries.values()].map((entry) => this.materialize(entry));
  }

  /** Evict oldest visits outside the 10-minute window or exceeding the visit/byte caps. */
  prune(): void {
    const cutoff = this.options.now() - this.options.windowMs;
    for (const entry of this.entries.values()) {
      const over = this.entries.size > this.maxVisits || this.totalBytes > this.maxBytes;
      if (!over && entry.ts >= cutoff) return;
      this.deleteEntry(entry, true);
    }
  }

  private deleteEntry(entry: InternalVisitStats, evicted: boolean): void {
    this.entries.delete(entry.key);
    this.recordBytesTotal -= entry.recordBytes;
    for (const row of entry.rows) {
      this.libraryTable.release(row.libId);
      if (row.methodId !== null) this.labelTable.release(row.methodId);
    }
    if (evicted) this.evictedCount += 1;
  }

  private resolveVisitId(entry: InternalVisitStats): number | null {
    return entry.visitId ?? this.options.visits?.findBySdkVisit(entry.sdkVisitId, entry.linkId)?.id ?? null;
  }

  private materialize(entry: InternalVisitStats, visitId = this.resolveVisitId(entry)): StoredMethodStats {
    const rows: StoredMethodStatsRow[] = entry.rows.map((row) => {
      const library = this.libraryTable.get(row.libId)!;
      const method = row.methodId !== null ? this.labelTable.get(row.methodId) : undefined;
      return {
        lib: library.lib,
        library,
        ...(method !== undefined ? { method } : {}),
        count: row.count,
        totalNs: row.totalNs,
        maxNs: row.maxNs,
      };
    });
    return {
      visitId,
      sdkVisitId: entry.sdkVisitId,
      linkId: entry.linkId,
      ts: entry.ts,
      truncated: entry.truncated,
      rows,
      ...(entry.calls !== undefined ? { calls: entry.calls } : {}),
      ...(entry.probeNsPerCall !== undefined ? { probeNsPerCall: entry.probeNsPerCall } : {}),
      ...(entry.untracked !== undefined ? { untracked: entry.untracked } : {}),
    };
  }
}
