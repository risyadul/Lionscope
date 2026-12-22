import type { DeviceMessage, SpanKind } from '@lionscope/protocol';
import type { ClockAnchorMapper } from './clockAnchor.ts';
import { nsDurationToMs } from './clockAnchor.ts';
import { LabelTable, LibraryTable } from './labelTable.ts';
import type { LibraryEntry } from './labelTable.ts';
import type { ScreenVisitRecord, ScreenVisitStore } from './screenVisits.ts';

export type SdkSpansMessage = Extract<DeviceMessage, { type: 'spans' }>;

/** Max spans kept per session (ADR 0005). */
export const MAX_SPANS = 50_000;
/** Max memory budget for `SpanStore` including interned label and library tables (ADR 0005). */
export const MAX_SPAN_STORE_BYTES = 16 * 1024 * 1024;
/** Fixed per-span record overhead (excluding interned `name` and `lib` strings, which are counted once). */
export const SPAN_RECORD_OVERHEAD_BYTES = 128;

export type SpanVisitAttribution = 'causal' | 'interval';
export type SpanConfidence = 'measured' | 'approximate';

/** One stored span as read out of `SpanStore` (with resolved labels, timestamps and visit attribution). */
export interface StoredSpan {
  /** Server-assigned monotonically increasing sequence id within this store. */
  readonly seqId: number;
  /** SDK span id (scoped to `linkId`). */
  readonly id: number;
  readonly parent?: number;
  /** Causal SDK visit id when reported on the wire. */
  readonly sdkVisitId?: number;
  /** Resolved server visit id (causal or monotonic interval), or null when unattributed. */
  readonly visitId: number | null;
  /** How `visitId` was resolved (`causal` from `span.visit`, `interval` from `[enter, exit)`), or null. */
  readonly visitAttribution: SpanVisitAttribution | null;
  /** True when the span started during its visit and extended past the visit's exit. */
  readonly carriedOver: boolean;
  /** `'measured'` for main-thread or causally linked spans; `'approximate'` for non-causal background spans. */
  readonly confidence: SpanConfidence;
  readonly sectioned?: true;
  readonly startup?: true;
  readonly async?: true;
  readonly kind: SpanKind;
  readonly name: string;
  readonly lib?: string;
  /** Derived display classification from `LibraryTable` when `lib` is present. */
  readonly library?: LibraryEntry;
  readonly thread: 'main' | number;
  /** Original monotonic start timestamp in nanoseconds (decimal string). */
  readonly startNs: string;
  /** Original monotonic duration in nanoseconds (decimal string). */
  readonly durNs: string;
  /** Mapped laptop start epoch ms (monotonic → device wall → laptop). */
  readonly ts: number;
  /** Mapped laptop end epoch ms (`ts + durationMs`). */
  readonly endTs: number;
  /** Span duration in milliseconds. */
  readonly durationMs: number;
  /** True when timestamp mapping fell back to wall-clock ms without a monotonic anchor. */
  readonly approximate: boolean;
  readonly ref?: { http?: number };
  readonly linkId: number;
}

interface InternalSpan {
  readonly seqId: number;
  readonly id: number;
  readonly parent: number | null;
  readonly linkId: number;
  readonly sdkVisitId: number | null;
  readonly sectioned: boolean;
  readonly startup: boolean;
  readonly async: boolean;
  readonly kind: SpanKind;
  readonly nameId: number;
  readonly libId: number | null;
  readonly thread: 'main' | number;
  readonly startNs: string;
  readonly durNs: string;
  readonly ts: number;
  readonly endTs: number;
  readonly durationMs: number;
  readonly approximate: boolean;
  readonly sdkRefHttp: number | null;
  refHttp: number | null;
  readonly recordBytes: number;
}

export interface SpanStoreOptions {
  windowMs: number;
  now: () => number;
  packageName?: string;
  visits?: ScreenVisitStore;
  maxSpans?: number;
  maxBytes?: number;
  /** Called whenever a span carries a `lib` string so a session-level library catalog can record it. */
  onLibrary?: (lib: string) => void;
}

function isCarriedOver(span: InternalSpan, visit: ScreenVisitRecord): boolean {
  if (visit.endMonoNs !== null) {
    return BigInt(span.startNs) + BigInt(span.durNs) > BigInt(visit.endMonoNs);
  }
  if (visit.end !== null) {
    return span.endTs > visit.end;
  }
  return false;
}

/**
 * Windowed, bounded store for Protocol 16 spans (default 50 000 spans, 16 MB, 10-minute window).
 *
 * Distinct span names and library labels are interned and reference-counted in `labelTable` and
 * `libraryTable` so repeated strings are charged once against the byte cap and freed when the last
 * referencing span is evicted.
 */
export class SpanStore {
  readonly labelTable = new LabelTable();
  readonly libraryTable: LibraryTable;
  private readonly maxSpans: number;
  private readonly maxBytes: number;
  private readonly pendingHttpRefs = new Map<number, Map<number, InternalSpan[]>>();
  private readonly batchListeners = new Set<(spans: readonly StoredSpan[]) => void>();
  private items: InternalSpan[] = [];
  private head = 0;
  private nextSeqId = 1;
  private recordBytesTotal = 0;
  private seenCount = 0;
  private droppedCount = 0;
  private evictedCount = 0;
  private expiredCount = 0;

  constructor(private readonly options: SpanStoreOptions) {
    this.maxSpans = options.maxSpans ?? MAX_SPANS;
    this.maxBytes = options.maxBytes ?? MAX_SPAN_STORE_BYTES;
    this.libraryTable = new LibraryTable({ packageName: options.packageName ?? '' });
  }

  subscribeBatch(listener: (spans: readonly StoredSpan[]) => void): () => void {
    this.batchListeners.add(listener);
    return () => {
      this.batchListeners.delete(listener);
    };
  }

  /** Live spans currently held (without triggering clock pruning). */
  get size(): number {
    return this.items.length - this.head;
  }

  /** Live spans currently held within the retention window after pruning expired items against `now()`. */
  count(): number {
    this.prune();
    const cutoff = this.options.now() - this.options.windowMs;
    let live = 0;
    for (let i = this.head; i < this.items.length; i += 1) {
      const item = this.items[i];
      if (item && item.endTs >= cutoff) live += 1;
    }
    return live;
  }

  /** Total bytes charged: per-span record overhead plus deduplicated label and library table bytes. */
  get totalBytes(): number {
    return this.recordBytesTotal + this.labelTable.totalBytes + this.libraryTable.totalBytes;
  }

  /** Spans ingested across the session, kept or evicted (excluding spans already expired on arrival). */
  get totalSeen(): number {
    return this.seenCount;
  }

  /** Spans reported dropped on the device (`batch.dropped`), summed over the session. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Spans evicted from this store by the time window, count cap, or byte cap. */
  get evicted(): number {
    return this.evictedCount;
  }

  /** Incoming spans skipped on arrival because they ended before the current retention window. */
  get expiredOnArrival(): number {
    return this.expiredCount;
  }

  /**
   * Ingest one Protocol 16 `spans` batch using its `{monoNs, wallMs}` anchor to map each span's monotonic
   * start timestamp to device wall time and laptop time (without mutating `mapper`). Returns the number of
   * spans accepted into the store. Unresolved `ref.http` SDK ids are omitted until the matching `httpRequest`
   * arrives on the same `linkId` (`linkHttpExchange`), so spans never link to unrelated server exchanges.
   */
  addBatch(
    linkId: number,
    batch: SdkSpansMessage,
    mapper: ClockAnchorMapper,
    resolveHttpId?: (sdkHttpId: number) => number | null,
  ): number {
    this.droppedCount += batch.dropped;
    const cutoff = this.options.now() - this.options.windowMs;
    const addedItems: InternalSpan[] | null = this.batchListeners.size > 0 ? [] : null;
    let accepted = 0;

    for (const span of batch.spans) {
      const mapped = mapper.mapMonoNs(span.startNs, batch.anchor);
      if (!mapped) continue;
      const durationMs = nsDurationToMs(span.durNs);
      const endTs = mapped.ts + durationMs;
      if (endTs < cutoff) {
        this.expiredCount += 1;
        continue;
      }
      const { id: nameId } = this.labelTable.intern(span.name);
      let libId: number | null = null;
      if (span.lib !== undefined) {
        libId = this.libraryTable.intern(span.lib).id;
        this.options.onLibrary?.(span.lib);
      }
      const rawHttp = span.ref?.http;
      const sdkRefHttp = rawHttp ?? null;
      const refHttp = rawHttp !== undefined && resolveHttpId ? resolveHttpId(rawHttp) : null;
      const recordBytes = SPAN_RECORD_OVERHEAD_BYTES + span.startNs.length + span.durNs.length;

      const item: InternalSpan = {
        seqId: this.nextSeqId++,
        id: span.id,
        parent: span.parent ?? null,
        linkId,
        sdkVisitId: span.visit ?? null,
        sectioned: span.sectioned === true,
        startup: span.startup === true,
        async: span.async === true,
        kind: span.kind,
        nameId,
        libId,
        thread: span.thread,
        startNs: span.startNs,
        durNs: span.durNs,
        ts: mapped.ts,
        endTs,
        durationMs,
        approximate: mapped.approximate,
        sdkRefHttp,
        refHttp,
        recordBytes,
      };
      this.items.push(item);
      if (addedItems) addedItems.push(item);
      if (sdkRefHttp !== null && refHttp === null) {
        this.trackPendingHttpRef(linkId, sdkRefHttp, item);
      }
      this.recordBytesTotal += recordBytes;
      this.seenCount += 1;
      accepted += 1;
    }

    if (addedItems && addedItems.length > 0 && this.batchListeners.size > 0) {
      const materialized = addedItems.map((item) => this.materialize(item));
      for (const listener of this.batchListeners) {
        try {
          listener(materialized);
        } catch {
          // Store subscribers must never break span ingestion.
        }
      }
    }

    this.prune();
    return accepted;
  }

  /**
   * Resolves previously stored spans on `linkId` whose `ref.http` pointed at `sdkHttpId` once that
   * exchange arrives (for example paced startup HTTP exchanges arriving after their `api` spans).
   */
  linkHttpExchange(linkId: number, sdkHttpId: number, serverHttpId: number): number {
    const bySdkId = this.pendingHttpRefs.get(linkId);
    const waiting = bySdkId?.get(sdkHttpId);
    if (!bySdkId || !waiting) return 0;
    bySdkId.delete(sdkHttpId);
    if (bySdkId.size === 0) this.pendingHttpRefs.delete(linkId);
    let linked = 0;
    for (const item of waiting) {
      if (item.refHttp === null) {
        item.refHttp = serverHttpId;
        linked += 1;
      }
    }
    return linked;
  }

  /** Clears unresolved `ref.http` waiters for a closed link so future links cannot cross-link. */
  clearPendingHttpRefs(linkId: number): void {
    this.pendingHttpRefs.delete(linkId);
  }

  /** All spans currently kept within the retention window, in arrival order. */
  list(): StoredSpan[] {
    this.prune();
    const cutoff = this.options.now() - this.options.windowMs;
    const result: StoredSpan[] = [];
    for (let i = this.head; i < this.items.length; i += 1) {
      const item = this.items[i];
      if (item && item.endTs >= cutoff) result.push(this.materialize(item));
    }
    return result;
  }

  /** All kept spans attributed to `visitId` (causal or monotonic `[enter, exit)` interval). */
  forVisit(visitId: number): StoredSpan[] {
    this.prune();
    const cutoff = this.options.now() - this.options.windowMs;
    const result: StoredSpan[] = [];
    for (let i = this.head; i < this.items.length; i += 1) {
      const item = this.items[i];
      if (!item || item.endTs < cutoff) continue;
      const resolved = this.resolveVisit(item);
      if (resolved.visitId === visitId) result.push(this.materialize(item, resolved));
    }
    return result;
  }

  /** Evict oldest spans outside the 10-minute window or exceeding the count/byte caps. */
  prune(): void {
    const cutoff = this.options.now() - this.options.windowMs;
    while (this.head < this.items.length) {
      const item = this.items[this.head];
      if (!item) break;
      const over = this.size > this.maxSpans || this.totalBytes > this.maxBytes;
      if (!over && item.endTs >= cutoff) break;
      this.dropHead();
    }
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  private dropHead(): void {
    const item = this.items[this.head];
    this.head += 1;
    if (!item) return;
    if (item.refHttp === null && item.sdkRefHttp !== null) {
      this.untrackPendingHttpRef(item.linkId, item.sdkRefHttp, item);
    }
    this.recordBytesTotal -= item.recordBytes;
    this.labelTable.release(item.nameId);
    if (item.libId !== null) this.libraryTable.release(item.libId);
    this.evictedCount += 1;
  }

  private trackPendingHttpRef(linkId: number, sdkHttpId: number, item: InternalSpan): void {
    let bySdkId = this.pendingHttpRefs.get(linkId);
    if (!bySdkId) {
      bySdkId = new Map();
      this.pendingHttpRefs.set(linkId, bySdkId);
    }
    let list = bySdkId.get(sdkHttpId);
    if (!list) {
      list = [];
      bySdkId.set(sdkHttpId, list);
    }
    list.push(item);
  }

  private untrackPendingHttpRef(linkId: number, sdkHttpId: number, item: InternalSpan): void {
    const bySdkId = this.pendingHttpRefs.get(linkId);
    const list = bySdkId?.get(sdkHttpId);
    if (!bySdkId || !list) return;
    const idx = list.indexOf(item);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) {
      bySdkId.delete(sdkHttpId);
      if (bySdkId.size === 0) this.pendingHttpRefs.delete(linkId);
    }
  }

  private resolveVisit(item: InternalSpan): {
    visitId: number | null;
    visitAttribution: SpanVisitAttribution | null;
    carriedOver: boolean;
    confidence: SpanConfidence;
  } {
    const visits = this.options.visits;
    if (item.sdkVisitId !== null) {
      const visit = visits?.findBySdkVisit(item.sdkVisitId, item.linkId) ?? null;
      return {
        visitId: visit?.id ?? null,
        visitAttribution: visit ? 'causal' : null,
        carriedOver: visit ? isCarriedOver(item, visit) : false,
        confidence: 'measured',
      };
    }
    const visit = visits?.findByMonoNs(item.startNs, item.linkId, item.ts) ?? null;
    if (!visit) {
      return {
        visitId: null,
        visitAttribution: null,
        carriedOver: false,
        confidence: item.thread === 'main' ? 'measured' : 'approximate',
      };
    }
    return {
      visitId: visit.id,
      visitAttribution: 'interval',
      carriedOver: isCarriedOver(item, visit),
      confidence: item.thread === 'main' ? 'measured' : 'approximate',
    };
  }

  private materialize(item: InternalSpan, resolved = this.resolveVisit(item)): StoredSpan {
    const name = this.labelTable.get(item.nameId) ?? '';
    const library = item.libId !== null ? this.libraryTable.get(item.libId) : undefined;
    return {
      seqId: item.seqId,
      id: item.id,
      ...(item.parent !== null ? { parent: item.parent } : {}),
      ...(item.sdkVisitId !== null ? { sdkVisitId: item.sdkVisitId } : {}),
      visitId: resolved.visitId,
      visitAttribution: resolved.visitAttribution,
      carriedOver: resolved.carriedOver,
      confidence: resolved.confidence,
      ...(item.sectioned ? { sectioned: true as const } : {}),
      ...(item.startup ? { startup: true as const } : {}),
      ...(item.async ? { async: true as const } : {}),
      kind: item.kind,
      name,
      ...(library ? { lib: library.lib, library } : {}),
      thread: item.thread,
      startNs: item.startNs,
      durNs: item.durNs,
      ts: item.ts,
      endTs: item.endTs,
      durationMs: item.durationMs,
      approximate: item.approximate,
      ...(item.refHttp !== null ? { ref: { http: item.refHttp } } : {}),
      linkId: item.linkId,
    };
  }
}
