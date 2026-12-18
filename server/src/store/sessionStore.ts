import type {
  CpuSample,
  FrameBreakdownSample,
  FrameSample,
  InflateSample,
  LogEntry,
  MemorySample,
  SavedStateSample,
  ScreenRef,
  ScreenSpan,
  ServerMessage,
  Snapshot,
  StallSample,
  StrictModeSample,
  TimelineEvent,
  TimelineEventKind,
  ViewTreeSample,
} from '@lionscope/protocol';
import { AppStartups } from './appStartups.ts';
import { LibraryTable } from './labelTable.ts';
import { MethodStatsStore } from './methodStatsStore.ts';
import { NetworkStore } from './networkStore.ts';
import { SavedStateInstances } from './savedStateInstances.ts';
import { ScreenVisitStore, type ScreenVisitCloseReason } from './screenVisits.ts';
import { SpanStore } from './spanStore.ts';
import { TransactionFailures } from './transactionFailures.ts';
import { TimeWindowBuffer } from './timeWindowBuffer.ts';
import type { ByteLimit } from './timeWindowBuffer.ts';

/** Item type of every timestamped stream. */
export interface StreamItems {
  cpu: CpuSample;
  memory: MemorySample;
  frames: FrameSample;
  logs: LogEntry;
  events: TimelineEvent;
  breakdown: FrameBreakdownSample;
  stalls: StallSample;
  strictMode: StrictModeSample;
  inflates: InflateSample;
  viewTrees: ViewTreeSample;
  savedStates: SavedStateSample;
}
export type SampleStream = keyof StreamItems;

interface StreamSpec<S extends SampleStream> {
  maxItems: number;
  byteLimit?: ByteLimit<StreamItems[S]>;
  /** Items must have strictly increasing `ts` (two producers hand over the stream); others are dropped. */
  increasing?: true;
  /** The dashboard messages announcing freshly appended items. */
  toMessages: (items: StreamItems[S][]) => ServerMessage[];
}

const MAX_SAMPLES = 5000;
/** Log lines kept (within the window and 8 MB); a chatty app fills this in well under the window. */
export const MAX_LOG_ENTRIES = 5000;
const MAX_SCREEN_SPANS = 2000;
/** Distinct wire `lib` strings tracked in the session-level library display catalog. */
export const MAX_SESSION_LIBRARIES = 4096;
/**
 * Stalls / StrictMode violations: rare, but each carries a stack of up to MAX_STACK_FRAMES frames. Sized as
 * serialised (they arrive at a low rate), so each stream stays well within a client's send buffer in a snapshot.
 */
const MAX_EVENTS = 2000;
/** View trees come once per screen visit; each is up to ~64 path nodes plus 10 classes. */
const MAX_VIEW_TREES = 500;
export const MAX_EVENT_STREAM_BYTES = 2 * 1024 * 1024;
/** Layout streams are bulkier per second than stalls but less valuable per item: a smaller cap each. */
export const MAX_LAYOUT_STREAM_BYTES = 1024 * 1024;
/** Inflations arrive at 10-30 lines/s, so a 10 min window needs more than MAX_EVENTS (rows are ~200 B). */
const MAX_INFLATES = 5000;
/** Saved-state reports come once per Activity save; each lists up to 30 keys. */
const MAX_SAVED_STATES = 500;
const eventLimit = {
  maxBytes: MAX_EVENT_STREAM_BYTES,
  sizeOf: (item: object) => Buffer.byteLength(JSON.stringify(item)),
};

const layoutLimit = { ...eventLimit, maxBytes: MAX_LAYOUT_STREAM_BYTES };

const STREAMS: { [S in SampleStream]: StreamSpec<S> } = {
  cpu: { maxItems: MAX_SAMPLES, toMessages: (items) => items.map((sample) => ({ type: 'cpu', sample })) },
  memory: {
    maxItems: MAX_SAMPLES,
    toMessages: (items) => items.map((sample) => ({ type: 'memory', sample })),
  },
  frames: {
    maxItems: MAX_SAMPLES,
    increasing: true,
    toMessages: (items) => items.map((sample) => ({ type: 'frames', sample })),
  },
  logs: {
    maxItems: MAX_LOG_ENTRIES,
    byteLimit: {
      maxBytes: 8 * 1024 * 1024,
      // UTF-16 text plus a rough per-entry overhead.
      sizeOf: (entry) => 2 * (entry.message.length + entry.tag.length) + 64,
    },
    toMessages: (entries) => [{ type: 'logs', entries }],
  },
  events: { maxItems: 1000, toMessages: (items) => items.map((event) => ({ type: 'event', event })) },
  breakdown: {
    maxItems: MAX_SAMPLES,
    increasing: true,
    toMessages: (items) => items.map((sample) => ({ type: 'breakdown', sample })),
  },
  stalls: {
    maxItems: MAX_EVENTS,
    byteLimit: eventLimit,
    toMessages: (items) => items.map((sample) => ({ type: 'stall', sample })),
  },
  strictMode: {
    maxItems: MAX_EVENTS,
    byteLimit: eventLimit,
    toMessages: (items) => items.map((sample) => ({ type: 'strictmode', sample })),
  },
  inflates: {
    maxItems: MAX_INFLATES,
    byteLimit: layoutLimit,
    toMessages: (items) => items.map((sample) => ({ type: 'inflate', sample })),
  },
  viewTrees: {
    maxItems: MAX_VIEW_TREES,
    byteLimit: layoutLimit,
    toMessages: (items) => items.map((sample) => ({ type: 'viewtree', sample })),
  },
  savedStates: {
    maxItems: MAX_SAVED_STATES,
    byteLimit: layoutLimit,
    toMessages: (items) => items.map((sample) => ({ type: 'savedState', sample })),
  },
};

export const SAMPLE_STREAMS = Object.keys(STREAMS) as SampleStream[];

function sameScreen(a: ScreenRef | null, b: ScreenRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.name === b.name && a.className === b.className && a.kind === b.kind;
}

/** Screen spans are pruned by their end, so an old but still open span stays visible. */
interface ScreenEntry {
  ts: number;
  span: ScreenSpan;
}

type Buffers = { [S in SampleStream]: TimeWindowBuffer<StreamItems[S]> };
type Arrays = { [S in SampleStream]: StreamItems[S][] };

export function emptySnapshot(): Required<Snapshot> {
  const streams = Object.fromEntries(SAMPLE_STREAMS.map((stream) => [stream, []])) as unknown as Arrays;
  return {
    ...streams,
    screens: [],
    http: [],
    transactionFailures: [],
    savedStateInstances: [],
    appStartups: [],
  };
}

export interface SessionStoreOptions {
  windowMs: number;
  emit: (message: ServerMessage) => void;
  now: () => number;
  packageName?: string;
}

export interface AppendScreenMeta {
  /** Protocol 16 SDK screen visit id. */
  visit?: number;
  /** SDK link generation id scoping `visit`. */
  linkId?: number;
  /** Monotonic enter timestamp (`System.nanoTime()` decimal string) when present. */
  monoNs?: string | null;
  /** True when `start` came from wall-clock ms without `monoNs` or a clock anchor. */
  approximate?: boolean;
}

/**
 * Every data stream of one profiling session: a TimeWindowBuffer per stream, and the single place where
 * new data is buffered and announced. Buffers are written before broadcasting, so a snapshot taken for a
 * resync always contains the item that triggered it.
 */
export class SessionStore {
  /** The session's HTTP exchanges (in the snapshot as `http` summaries). */
  readonly http: NetworkStore;
  /** The session's TransactionTooLarge failures (kept all session, in the snapshot as `transactionFailures`). */
  readonly transactions: TransactionFailures;
  /** The SDK's Activity instances (`liveActivities`; in the snapshot as `savedStateInstances`). */
  readonly instances: SavedStateInstances;
  /** The session's app startup launches (kept all session, in the snapshot as `appStartups`). */
  readonly startups: AppStartups;
  /** Session-level library display catalog keyed by wire `lib` string (spans, method stats, HTTP). */
  readonly libraries: LibraryTable;
  /** Per-screen visit records (10-minute window) with optional Protocol 16 monotonic intervals. */
  readonly visits: ScreenVisitStore;
  /** Protocol 16 spans (50 000 spans, 16 MB, 10-minute window). */
  readonly spans: SpanStore;
  /** Protocol 16 per-visit method statistics (500 visits × top 200 rows, 4 MB, 10-minute window). */
  readonly methodStats: MethodStatsStore;
  private readonly buffers: Buffers;
  private readonly screens: TimeWindowBuffer<ScreenEntry>;
  private readonly streamListeners = new Map<SampleStream, Set<(items: readonly unknown[]) => void>>();

  constructor(private readonly options: SessionStoreOptions) {
    const packageName = options.packageName ?? '';
    const recordLibrary = (lib: string) => {
      this.libraries.record(lib);
    };
    const buffer = <S extends SampleStream>(stream: S): TimeWindowBuffer<StreamItems[S]> =>
      new TimeWindowBuffer(options.windowMs, STREAMS[stream].maxItems, STREAMS[stream].byteLimit);
    this.buffers = {
      cpu: buffer('cpu'),
      memory: buffer('memory'),
      frames: buffer('frames'),
      logs: buffer('logs'),
      events: buffer('events'),
      breakdown: buffer('breakdown'),
      stalls: buffer('stalls'),
      strictMode: buffer('strictMode'),
      inflates: buffer('inflates'),
      viewTrees: buffer('viewTrees'),
      savedStates: buffer('savedStates'),
    };
    this.screens = new TimeWindowBuffer(options.windowMs, MAX_SCREEN_SPANS);
    this.libraries = new LibraryTable({ packageName, maxEntries: MAX_SESSION_LIBRARIES });
    this.visits = new ScreenVisitStore({ windowMs: options.windowMs, now: options.now });
    this.spans = new SpanStore({
      windowMs: options.windowMs,
      now: options.now,
      packageName,
      visits: this.visits,
      onLibrary: recordLibrary,
    });
    this.methodStats = new MethodStatsStore({
      windowMs: options.windowMs,
      now: options.now,
      packageName,
      visits: this.visits,
      onLibrary: recordLibrary,
    });
    this.http = new NetworkStore({
      windowMs: options.windowMs,
      emit: options.emit,
      now: options.now,
      topScreenAt: (ts) => this.topScreenAt(ts),
      onLibrary: recordLibrary,
    });
    this.instances = new SavedStateInstances({
      windowMs: options.windowMs,
      emit: options.emit,
      now: options.now,
    });
    this.startups = new AppStartups({
      packageName: options.packageName ?? '',
      emit: options.emit,
      onMilestone: (event) => this.upsertEvent(event),
      onMilestoneRemoved: (kind, startupRunId) => this.removeEvent(kind, startupRunId),
    });
    this.transactions = new TransactionFailures({
      emit: options.emit,
      topScreenAt: (ts) => this.topScreenAt(ts),
      onNew: (failure) =>
        this.append('events', {
          ts: failure.ts,
          kind: 'transaction_too_large',
          pid: failure.pid,
          detail:
            failure.parcelBytes === null
              ? 'TransactionTooLargeException'
              : `parcel size ${failure.parcelBytes} bytes`,
        }),
    });
  }

  subscribeStream<S extends SampleStream>(
    stream: S,
    listener: (items: readonly StreamItems[S][]) => void,
  ): () => void {
    let listeners = this.streamListeners.get(stream);
    if (!listeners) {
      listeners = new Set();
      this.streamListeners.set(stream, listeners);
    }
    const wrapped = listener as (items: readonly unknown[]) => void;
    listeners.add(wrapped);
    return () => {
      listeners.delete(wrapped);
      if (listeners.size === 0) this.streamListeners.delete(stream);
    };
  }

  append<S extends SampleStream>(stream: S, ...items: StreamItems[S][]): void {
    const buffer = this.buffers[stream];
    let latest = buffer.last()?.ts ?? -Infinity;
    const fresh = STREAMS[stream].increasing
      ? items.filter((item) => {
          if (item.ts <= latest) return false;
          latest = item.ts;
          return true;
        })
      : items;
    if (fresh.length === 0) return;
    buffer.push(...fresh);
    for (const message of STREAMS[stream].toMessages(fresh)) this.options.emit(message);
    const listeners = this.streamListeners.get(stream);
    if (listeners && listeners.size > 0) {
      for (const listener of listeners) {
        try {
          listener(fresh);
        } catch {
          // Store subscribers must never break metric ingestion.
        }
      }
    }
  }

  /** Appends or replaces a startup milestone event keyed by `(kind, startupRunId)` and broadcasts it. */
  upsertEvent(event: TimelineEvent): void {
    if (event.startupRunId === undefined) {
      this.append('events', event);
      return;
    }
    this.buffers.events.upsert(
      (existing) => existing.kind === event.kind && existing.startupRunId === event.startupRunId,
      event,
    );
    this.options.emit({ type: 'event', event });
  }

  /** Removes a previously emitted startup milestone event keyed by `(kind, startupRunId)` and notifies clients. */
  removeEvent(kind: TimelineEventKind, startupRunId: number): void {
    const removed = this.buffers.events.remove(
      (existing) => existing.kind === kind && existing.startupRunId === startupRunId,
    );
    if (removed) this.options.emit({ type: 'eventRemoved', kind, startupRunId });
  }

  /** The newest item of a stream. */
  last<S extends SampleStream>(stream: S): StreamItems[S] | undefined {
    return this.buffers[stream].last();
  }

  /**
   * A new top screen from `start` on; closes the open span (starts never go backwards). Repeating the
   * screen that is already on top is a no-op for `ScreenSpan` (and for visits unless a new `visit` id arrives).
   */
  appendScreen(start: number, screen: ScreenRef | null, meta?: AppendScreenMeta): void {
    const sdkVisitId = meta?.visit ?? null;
    const linkId = meta?.linkId ?? null;
    const monoNs = meta?.monoNs ?? null;
    const approximate = meta?.approximate ?? (monoNs === undefined || monoNs === null);

    // When a v16 visit-bearing screen arrives while the open visit is a pre-welcome placeholder
    // (`sdkVisitId === null`) from the same link, either upgrade it in place (same screen, lowering
    // start if a startup replay began earlier) or discard it (multi-screen startup replay) so
    // replayed visits keep their real timestamps and no 0 ms null-id placeholder survives.
    const openPlaceholder =
      screen !== null && sdkVisitId !== null ? this.visits.openPlaceholderForLink(linkId) : null;

    let discardedPlaceholder = false;
    if (openPlaceholder && !sameScreen(openPlaceholder.screen, screen)) {
      this.visits.discardOpenPlaceholder(linkId);
      const tailSpan = this.screens.last()?.span;
      if (tailSpan && tailSpan.end === null && sameScreen(tailSpan.screen, openPlaceholder.screen)) {
        this.screens.popLast();
        discardedPlaceholder = true;
      }
    }

    const previous = this.screens.last()?.span;
    if (openPlaceholder && sameScreen(openPlaceholder.screen, screen)) {
      const priorSpan = this.screens.secondLast()?.span;
      const priorFloor = priorSpan ? (priorSpan.end ?? priorSpan.start) : start;
      const upgradedStart = Math.min(openPlaceholder.start, Math.max(start, priorFloor));
      this.visits.record({
        start: upgradedStart,
        screen,
        sdkVisitId,
        linkId,
        monoNs,
        approximate,
      });
      if (previous && previous.end === null && upgradedStart < previous.start) {
        const updatedSpan: ScreenSpan = { ...previous, start: upgradedStart };
        this.screens.replaceLast({ ts: updatedSpan.start, span: updatedSpan });
        this.options.emit({ type: 'screens', screens: this.screens.toArray().map((entry) => entry.span) });
      }
      return;
    }

    const floor = previous ? (previous.end ?? previous.start) : start;
    const clampedStart = Math.max(start, floor);
    this.visits.record({
      start: clampedStart,
      screen,
      sdkVisitId,
      linkId,
      monoNs,
      approximate,
    });
    if (previous?.end === null && sameScreen(previous.screen, screen)) return;
    const span: ScreenSpan = { start: clampedStart, end: null, screen };
    this.closeOpenSpan(span.start);
    this.screens.push({ ts: span.start, span });
    if (discardedPlaceholder) {
      this.options.emit({ type: 'screens', screens: this.screens.toArray().map((entry) => entry.span) });
    } else {
      this.options.emit({ type: 'screen', span });
    }
  }

  /**
   * End the open span at `end` (SDK link closed, session stopped). Announced as a `screen` message carrying
   * the closed span: it has the same `start` as the open one, which it replaces.
   */
  closeScreen(end: number, endMonoNs: string | null = null, closeReason?: ScreenVisitCloseReason): void {
    this.visits.close(end, endMonoNs, closeReason);
    const closed = this.closeOpenSpan(end);
    if (closed) this.options.emit({ type: 'screen', span: closed });
  }

  /** `ScreenRef.name` on top at `ts`, or null (no span, background, or after the last span closed). */
  topScreenAt(ts: number): string | null {
    const span = this.screens.findLast((entry) => entry.span.start <= ts)?.span;
    if (!span || (span.end !== null && span.end <= ts)) return null;
    return span.screen?.name ?? null;
  }

  /** Currently active SDK screen from the open span (`end === null`), or null when none is open. */
  currentScreen(): ScreenRef | null {
    const last = this.screens.last()?.span;
    return last && last.end === null ? last.screen : null;
  }

  /** The newest `ts` of a log line already dropped (window, line or byte cap); null while none was. */
  logsDroppedThrough(): number | null {
    return this.buffers.logs.droppedThroughTs;
  }

  snapshot(): Required<Snapshot> {
    const now = this.options.now();
    const streams = Object.fromEntries(
      SAMPLE_STREAMS.map((stream) => [stream, this.buffers[stream].toArray(now)]),
    ) as unknown as Arrays;
    const cutoff = now - this.options.windowMs;
    const screens = this.screens
      .toArray()
      .map((entry) => entry.span)
      .filter((span) => (span.end ?? Infinity) >= cutoff);
    return {
      ...streams,
      screens,
      http: this.http.summaries(),
      transactionFailures: this.transactions.list(),
      savedStateInstances: this.instances.list(),
      appStartups: this.startups.list(),
    };
  }

  /** Returns the span it closed, or null when none was open. */
  private closeOpenSpan(end: number): ScreenSpan | null {
    const last = this.screens.last()?.span;
    if (!last || last.end !== null) return null;
    const closed: ScreenSpan = { ...last, end: Math.max(end, last.start) };
    this.screens.replaceLast({ ts: closed.end ?? closed.start, span: closed });
    return closed;
  }
}
