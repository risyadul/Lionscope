import type { AndroidCliStatusView, Permissions } from '@lionscope/protocol/wire';
/**
 * Dashboard state: a pure, immutable reducer over `ServerMessage`s plus a tiny external
 * store that batches high-frequency messages into one notification per animation frame.
 */
import type {
  AppInfo,
  AppStartupRun,
  CpuSample,
  DeviceInfo,
  DeviceLocation,
  EmulatorInfo,
  FrameBreakdownSample,
  FrameSample,
  HttpExchange,
  HttpExchangeDetail,
  InflateSample,
  InspectorSelection,
  InspectorSnapshot,
  LogEntry,
  MemorySample,
  NetworkMocksState,
  QrPairingUpdate,
  SavedStateInstance,
  SavedStateSample,
  ScreenSpan,
  ServerMessage,
  SessionState,
  Snapshot,
  StallSample,
  StorageConsent,
  StorageResponse,
  StorageWriteOutcome,
  StrictModeSample,
  TimelineEvent,
  TransactionFailure,
  ViewEditError,
  ViewTreeSample,
  WirelessActionResult,
} from '@lionscope/protocol/wire';
import { MAX_STARTUP_RUNS, PROTOCOL_VERSION } from '@lionscope/protocol/wire';
import { capAppStartupRuns, pruneSavedStateInstances } from '@lionscope/protocol/insights';

export const DEFAULT_BUFFER_WINDOW_MS = 10 * 60_000;
export const MAX_LOGS = 5000;

export interface LogRecord extends LogEntry {
  /** Monotonic id assigned on arrival; stable React key. */
  seq: number;
}

/** `closed`: the page closed the socket on purpose (e.g. entering the back-forward cache). */
export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

/**
 * Why the server last closed us, when it said so: 1008 = rate limit. (Over-capacity is refused
 * with HTTP 503 before the upgrade, which the browser only reports as a generic 1006 close.)
 */
export type CloseReason = 'rate-limited';

export interface ConnectionState {
  status: ConnectionStatus;
  /** Consecutive failed attempts since the connection was last stable. */
  attempt: number;
  /** Epoch ms of the next reconnect attempt while `reconnecting`. */
  retryAt: number | null;
  closeReason: CloseReason | null;
}

export interface ServerInfo {
  protocolVersion: number;
  serverVersion: string;
}

export interface ServerError {
  id: number;
  message: string;
  code?: string;
}

/** The server's answer to this client's `setViewProperty` / `revertViewProperties` (0.8.0). */
export interface ViewEditAnswer {
  requestId: number;
  ok: boolean;
  error?: ViewEditError;
  message?: string;
  liveEdits?: number;
}

export interface DashboardState {
  connection: ConnectionState;
  server: ServerInfo | null;
  bufferWindowMs: number;
  /** null until the first `devices` message. */
  devices: DeviceInfo[] | null;
  /** Every AVD (off or running); null until the first `emulators` message (older servers never send one). */
  emulators: EmulatorInfo[] | null;
  apps: { serial: string; apps: AppInfo[] } | null;
  session: SessionState;
  cpu: CpuSample[];
  memory: MemorySample[];
  frames: FrameSample[];
  logs: LogRecord[];
  events: TimelineEvent[];
  /** Top-screen spans from the in-app SDK, ascending by `start`; only the last can be open. */
  screens: ScreenSpan[];
  /** Monotonic counter bumped on each authoritative `screens` resync so visit views refresh even at unchanged length. */
  screensResyncSeq: number;
  /** SDK FrameMetrics aggregated per 500 ms bucket. */
  breakdown: FrameBreakdownSample[];
  /** Main-thread stalls from the SDK watchdog, ascending by start; starts are unique. */
  stalls: StallSample[];
  /** Coalesced StrictMode violations, ascending by `ts`. */
  strictMode: StrictModeSample[];
  /** Coalesced layout inflations (0.4.0), ascending by `ts` (the start of each window's slowest). */
  inflates: InflateSample[];
  /** One view-tree snapshot per screen visit (0.4.0), ascending by `ts`. */
  viewTrees: ViewTreeSample[];
  /** SDK saved-state reports (0.12.0), ascending by `ts`. */
  savedStates: SavedStateSample[];
  /** The session's TransactionTooLarge failures (0.12.0), by id (a later report of an id replaces it); kept all session. */
  transactionFailures: TransactionFailure[];
  /** App startup runs recorded during the session (upserted by id, oldest first, capped at MAX_STARTUP_RUNS). */
  appStartups: AppStartupRun[];
  /**
   * The SDK's Activity instances (0.12.0), upserted by `pid` and `id`; closed ones leave like the server's (by
   * `closedAt` against the window, then the cap).
   */
  savedStateInstances: SavedStateInstance[];
  /** The latest Layout Inspector snapshot (0.5.0), from any client; null until one is taken. */
  inspection: InspectorSnapshot | null;
  /** The element picked in the Inspector (by the user or an AI agent), for `inspection` only. */
  inspectorSelection: InspectorSelection | null;
  /** HTTP exchange summaries (0.7.0), ascending by `ts`; ids are unique (a later report of an id replaces it). */
  http: HttpExchange[];
  /** The latest `getHttpExchange` answer (`exchange` null: the server no longer keeps it); null until one. */
  httpDetail: HttpDetailAnswer | null;
  /** The session's mock rules (0.7.0); null until the server sends them (older servers never do). */
  networkMocks: NetworkMocksState | null;
  /** The latest refused `setNetworkMock`, for the mock editor (it also shows as `lastError`). */
  mockError: ServerError | null;
  /** Locations Lionscope put on devices (0.10.0); null until the server sends them (older servers never do). */
  locations: DeviceLocation[] | null;
  /** The latest refused `setLocation` / `clearLocation`, for the Location panel (it also shows as `lastError`). */
  locationError: ServerError | null;
  /** The latest answers to this client's live view edits, oldest first (at most MAX_VIEW_EDIT_ANSWERS). */
  viewEditAnswers: ViewEditAnswer[];
  /** Count of `viewEdit` messages: the answers past the one a reader saw last are the newest ones. */
  viewEditSeq: number;
  /** What the server's storage flags allow (0.13.0; `off` until its hello says otherwise, and from older servers). */
  androidCli: AndroidCliStatusView | null;
  permissions: Permissions | null;
  storageConsent: StorageConsent;
  /** The latest answers to this client's storage requests, oldest first (at most MAX_STORAGE_ANSWERS). */
  storageAnswers: StorageAnswer[];
  /** Final outcomes of writes that came after their answer (late, or after `provisional`), oldest first. */
  storageOutcomes: StorageOutcomeNotice[];
  /** Answers to this client's wireless device actions (connect, disconnect, pair, ...), oldest first. */
  wirelessAnswers: WirelessAnswer[];
  /** Latest status push for an active QR pairing session; null until one starts. */
  qrPairing: QrPairingUpdate | null;
  /**
   * Newest laptop-clock timestamp (cpu / memory / frames / events / screens / breakdown / stalls /
   * StrictMode / inflations / view trees / HTTP starts); the pruning reference.
   * Logs never advance it: they carry the device clock, which can jump.
   */
  latestTs: number;
  nextLogSeq: number;
  lastError: ServerError | null;
  /** Count of errors received; ids never repeat even after dismissal. */
  errorSeq: number;
  /** Count of `session` messages; lets the UI know a start/stop request was answered. */
  sessionSeq: number;
  /** Sticky until a device shows up: the server can't run adb at all. */
  adbUnavailable: string | null;
  /**
   * Sticky until a new session starts or the SDK connects: the server could not map the SDK
   * port (`adb reverse`), so the app's SDK can't reach it.
   */
  sdkLinkError: string | null;
}

/** The answer to one of this client's storage requests (`requestId` is the client's own). */
export interface StorageAnswer {
  requestId: number;
  response: StorageResponse;
}

/** The answer to one of this client's wireless device requests (`requestId` is the client's own). */
export interface WirelessAnswer {
  requestId: number;
  result: WirelessActionResult;
}

/** A write's final outcome that came after its answer, for the device `serial`. */
export interface StorageOutcomeNotice {
  serial: string;
  outcome: StorageWriteOutcome;
}

export interface HttpDetailAnswer {
  id: number;
  exchange: HttpExchangeDetail | null;
}

export const ADB_UNAVAILABLE_CODE = 'adb_unavailable';
export const SDK_LINK_UNAVAILABLE_CODE = 'sdk_link_unavailable';
/** The server refused a `setNetworkMock` (no session, too many rules, an unknown id, …). */
export const SET_NETWORK_MOCK_FAILED_CODE = 'setNetworkMock_failed';
export const LOCATION_FAILED_CODES: ReadonlySet<string> = new Set([
  'setLocation_failed',
  'clearLocation_failed',
]);
/** Mirrors the server's span buffer cap; the oldest spans go first. */
export const MAX_SCREEN_SPANS = 2000;
/** Caps on the stall / StrictMode buffers (the oldest go first); the server's byte limits are tighter. */
export const MAX_STALLS = 2000;
export const MAX_STRICT_MODE = 2000;
/** Inflations are coalesced per (layout, screen, second), so a busy list fills this faster than stalls do. */
export const MAX_INFLATES = 5000;
export const MAX_VIEW_TREES = 500;
/** Mirrors the server's caps: saved-state reports in the window, failures per session. */
export const MAX_SAVED_STATES = 500;
export const MAX_TRANSACTION_FAILURES = 50;
/** Mirrors the server's exchange cap (the oldest go first). */
export const MAX_HTTP = 5000;
/** More than the edits one client can have in flight (the socket allows 20 messages a second). */
export const MAX_VIEW_EDIT_ANSWERS = 64;
/** Storage answers kept for their readers (one request per device runs at a time). */
export const MAX_STORAGE_ANSWERS = 16;
export const MAX_STORAGE_OUTCOMES = 50;
export const MAX_WIRELESS_ANSWERS = 16;
/** A span start this far past the laptop clock can't move the pruning reference further. */
export const FUTURE_SLACK_MS = 5000;
/** A laptop clock step back larger than this resets the timeline instead of dropping samples. */
export const CLOCK_STEP_BACK_MS = 5000;

export const IDLE_SESSION: SessionState = {
  status: 'idle',
  serial: null,
  packageName: null,
  pid: null,
  startedAt: null,
};

export function createInitialState(): DashboardState {
  return {
    connection: { status: 'connecting', attempt: 0, retryAt: null, closeReason: null },
    server: null,
    bufferWindowMs: DEFAULT_BUFFER_WINDOW_MS,
    devices: null,
    emulators: null,
    apps: null,
    session: IDLE_SESSION,
    cpu: [],
    memory: [],
    frames: [],
    logs: [],
    events: [],
    screens: [],
    screensResyncSeq: 0,
    breakdown: [],
    stalls: [],
    strictMode: [],
    inflates: [],
    viewTrees: [],
    savedStates: [],
    transactionFailures: [],
    appStartups: [],
    savedStateInstances: [],
    inspection: null,
    inspectorSelection: null,
    http: [],
    httpDetail: null,
    networkMocks: null,
    mockError: null,
    locations: null,
    locationError: null,
    viewEditAnswers: [],
    viewEditSeq: 0,
    androidCli: null,
    permissions: null,
    storageConsent: 'off',
    storageAnswers: [],
    storageOutcomes: [],
    wirelessAnswers: [],
    qrPairing: null,
    latestTs: 0,
    nextLogSeq: 0,
    lastError: null,
    errorSeq: 0,
    sessionSeq: 0,
    adbUnavailable: null,
    sdkLinkError: null,
  };
}

export function isProtocolMismatch(state: DashboardState): boolean {
  return state.server !== null && state.server.protocolVersion !== PROTOCOL_VERSION;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Drops leading items older than `cutoff`. Returns the same array when nothing is dropped. */
export function pruneBefore<T extends { ts: number }>(items: T[], cutoff: number): T[] {
  let first = 0;
  while (first < items.length && (items[first]?.ts ?? Infinity) < cutoff) first++;
  return first === 0 ? items : items.slice(first);
}

/**
 * Drops leading spans that ended before `cutoff`. An open span ends "now" (`openEnd`), so the
 * current screen is never pruned. Returns the same array when nothing is dropped.
 */
export function pruneSpans(spans: ScreenSpan[], cutoff: number, openEnd: number): ScreenSpan[] {
  let first = 0;
  while (first < spans.length) {
    const span = spans[first];
    if (span === undefined || (span.end ?? openEnd) >= cutoff) break;
    first++;
  }
  return first === 0 ? spans : spans.slice(first);
}

/**
 * Sorts spans by start, keeps the last report for each start, drops empty closed spans and closes
 * every span at the next one's start, so starts are unique, only the last can stay open and spans
 * never overlap (a snapshot is trusted for content, not for shape).
 */
export function normalizeSpans(spans: readonly ScreenSpan[]): ScreenSpan[] {
  const byStart = new Map<number, ScreenSpan>();
  for (const span of spans) {
    if (span.end !== null && span.end <= span.start) continue;
    byStart.delete(span.start);
    byStart.set(span.start, span);
  }
  const sorted = [...byStart.values()].sort((a, b) => a.start - b.start);
  return capSpans(sorted).map((span, i, kept) => {
    const next = kept[i + 1];
    if (next === undefined) return { ...span };
    const end = span.end === null || span.end > next.start ? next.start : span.end;
    return { ...span, end };
  });
}

function capSpans(spans: ScreenSpan[]): ScreenSpan[] {
  return spans.length > MAX_SCREEN_SPANS ? spans.slice(spans.length - MAX_SCREEN_SPANS) : spans;
}

export type SpanAppendResult = { kind: 'append' | 'reset'; spans: ScreenSpan[] } | { kind: 'drop' };

/**
 * A new top screen closes the open span at its start. Like `appendSample`, a small step back is
 * dropped and a large one (laptop clock moved) restarts the buffer from this span.
 */
export function appendSpan(spans: ScreenSpan[], span: ScreenSpan): SpanAppendResult {
  const last = spans[spans.length - 1];
  const incoming: ScreenSpan = { ...span };
  if (last === undefined) return { kind: 'append', spans: [incoming] };
  // Same start: the newer report of that moment wins.
  if (span.start === last.start) return { kind: 'append', spans: [...spans.slice(0, -1), incoming] };
  if (span.start > last.start) {
    const closed: ScreenSpan =
      last.end === null || last.end > span.start ? { ...last, end: span.start } : last;
    return { kind: 'append', spans: capSpans([...spans.slice(0, -1), closed, incoming]) };
  }
  if (last.start - span.start > CLOCK_STEP_BACK_MS) return { kind: 'reset', spans: [incoming] };
  return { kind: 'drop' };
}

export type AppendResult<T> = { kind: 'append' | 'reset'; items: T[] } | { kind: 'drop' };

/**
 * Appends a sample in time order (uPlot needs ascending x). Small reorderings are dropped;
 * a step back of more than `CLOCK_STEP_BACK_MS` means the laptop clock moved, so the
 * buffer restarts from this sample instead of rejecting every sample from now on.
 */
export function appendSample<T extends { ts: number }>(items: T[], sample: T): AppendResult<T> {
  const last = items[items.length - 1];
  if (last === undefined || sample.ts > last.ts) return { kind: 'append', items: [...items, sample] };
  if (last.ts - sample.ts > CLOCK_STEP_BACK_MS) return { kind: 'reset', items: [sample] };
  return { kind: 'drop' };
}

function byTs<T extends { ts: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.ts - b.ts);
}

function capTail<T>(items: T[], max: number): T[] {
  return items.length > max ? items.slice(items.length - max) : items;
}

/**
 * Inserts a sample at its time position. Stalls are reported when the block ends, up to 30 s after
 * their start, so they arrive behind newer metric samples; that is never a clock step. With
 * `replaceSameTs`, a sample with the same `ts` replaces the stored one (a stall start is unique).
 */
export function insertByTs<T extends { ts: number }>(
  items: T[],
  sample: T,
  max: number,
  replaceSameTs: boolean,
): T[] {
  let at = items.length;
  while (at > 0 && (items[at - 1]?.ts ?? -Infinity) > sample.ts) at--;
  if (replaceSameTs && at > 0 && items[at - 1]?.ts === sample.ts) {
    return [...items.slice(0, at - 1), sample, ...items.slice(at)];
  }
  return capTail([...items.slice(0, at), sample, ...items.slice(at)], max);
}

/**
 * Drops leading stalls that ended before `cutoff`: one that started before the window's left edge is
 * still on screen. Stalls on one main thread never overlap, so ends ascend with starts.
 */
export function pruneStallsBefore(stalls: StallSample[], cutoff: number): StallSample[] {
  let first = 0;
  while (first < stalls.length) {
    const stall = stalls[first];
    if (stall === undefined || stall.ts + stall.durationMs >= cutoff) break;
    first++;
  }
  return first === 0 ? stalls : stalls.slice(first);
}

/** Sorted, one stall per start (the last report wins), capped. */
export function normalizeStalls(stalls: readonly StallSample[]): StallSample[] {
  const byStart = new Map<number, StallSample>();
  for (const stall of stalls) {
    byStart.delete(stall.ts);
    byStart.set(stall.ts, stall);
  }
  return capTail(byTs([...byStart.values()]), MAX_STALLS);
}

/**
 * Drops leading exchanges that started before `cutoff`, like the server's window: a pending one goes too, so an
 * old call that never ended can't pin every newer exchange behind it.
 */
export function pruneExchangesBefore(exchanges: HttpExchange[], cutoff: number): HttpExchange[] {
  return pruneBefore(exchanges, cutoff);
}

/** Sorted by start (then id), one entry per id (the last report wins), capped. */
export function normalizeExchanges(exchanges: readonly HttpExchange[]): HttpExchange[] {
  const byId = new Map<number, HttpExchange>();
  for (const exchange of exchanges) byId.set(exchange.id, exchange);
  const sorted = [...byId.values()].sort((a, b) => a.ts - b.ts || a.id - b.id);
  return capTail(sorted, MAX_HTTP);
}

/**
 * A summary replaces the stored one with its id in place (a response arrived, it failed); a new id slots in by
 * start. Ids are looked up from the end: updates are almost always for recent calls.
 */
export function upsertExchange(exchanges: HttpExchange[], exchange: HttpExchange): HttpExchange[] {
  for (let i = exchanges.length - 1; i >= 0; i--) {
    if (exchanges[i]?.id === exchange.id) {
      return [...exchanges.slice(0, i), exchange, ...exchanges.slice(i + 1)];
    }
  }
  return insertByTs(exchanges, exchange, MAX_HTTP, false);
}

function capLogs(logs: LogRecord[]): LogRecord[] {
  return logs.length > MAX_LOGS ? logs.slice(logs.length - MAX_LOGS) : logs;
}

function withSeq(entries: readonly LogEntry[], startSeq: number): LogRecord[] {
  return entries.map((entry, i) => ({ ...entry, seq: startSeq + i }));
}

function maxTs(...groups: ReadonlyArray<readonly { ts: number }[]>): number {
  let max = 0;
  for (const group of groups) for (const item of group) if (item.ts > max) max = item.ts;
  return max;
}

function maxSpanTs(spans: readonly ScreenSpan[]): number {
  let max = 0;
  for (const span of spans) max = Math.max(max, span.start, span.end ?? 0);
  return max;
}

/** Re-applies the time window to every buffer relative to `latestTs`. */
function pruneAll(state: DashboardState): DashboardState {
  if (state.latestTs === 0) {
    const logs = capLogs(state.logs);
    return logs === state.logs ? state : { ...state, logs };
  }
  const cutoff = state.latestTs - state.bufferWindowMs;
  const cpu = pruneBefore(state.cpu, cutoff);
  const memory = pruneBefore(state.memory, cutoff);
  const frames = pruneBefore(state.frames, cutoff);
  const logs = capLogs(pruneBefore(state.logs, cutoff));
  const events = pruneBefore(state.events, cutoff);
  const screens = pruneSpans(state.screens, cutoff, state.latestTs);
  const breakdown = pruneBefore(state.breakdown, cutoff);
  const stalls = pruneStallsBefore(state.stalls, cutoff);
  const strictMode = pruneBefore(state.strictMode, cutoff);
  const inflates = pruneBefore(state.inflates, cutoff);
  const viewTrees = pruneBefore(state.viewTrees, cutoff);
  const savedStates = pruneBefore(state.savedStates, cutoff);
  const savedStateInstances = pruneInstances(state.savedStateInstances, state.latestTs, state.bufferWindowMs);
  const http = pruneExchangesBefore(state.http, cutoff);
  if (
    cpu === state.cpu &&
    memory === state.memory &&
    frames === state.frames &&
    logs === state.logs &&
    events === state.events &&
    screens === state.screens &&
    breakdown === state.breakdown &&
    stalls === state.stalls &&
    strictMode === state.strictMode &&
    inflates === state.inflates &&
    viewTrees === state.viewTrees &&
    savedStates === state.savedStates &&
    savedStateInstances === state.savedStateInstances &&
    http === state.http
  ) {
    return state;
  }
  return {
    ...state,
    cpu,
    memory,
    frames,
    logs,
    events,
    screens,
    breakdown,
    stalls,
    strictMode,
    inflates,
    viewTrees,
    savedStates,
    savedStateInstances,
    http,
  };
}

/** The same array when nothing goes. */
function pruneInstances(
  instances: SavedStateInstance[],
  latestTs: number,
  windowMs: number,
): SavedStateInstance[] {
  const kept = pruneSavedStateInstances(instances, latestTs, windowMs);
  return kept.length === instances.length ? instances : kept;
}

function applySnapshot(state: DashboardState, snapshot: Snapshot, now: number): DashboardState {
  const logs = withSeq(byTs(snapshot.logs), state.nextLogSeq);
  const screens = normalizeSpans(snapshot.screens ?? []);
  const breakdown = byTs(snapshot.breakdown ?? []);
  const horizon = now + FUTURE_SLACK_MS;
  const stalls = normalizeStalls((snapshot.stalls ?? []).filter((s) => s.ts <= horizon));
  const strictMode = capTail(
    byTs((snapshot.strictMode ?? []).filter((v) => v.ts <= horizon)),
    MAX_STRICT_MODE,
  );
  // Older servers omit the 0.4.0 streams.
  const inflates = capTail(byTs((snapshot.inflates ?? []).filter((i) => i.ts <= horizon)), MAX_INFLATES);
  const viewTrees = capTail(byTs((snapshot.viewTrees ?? []).filter((v) => v.ts <= horizon)), MAX_VIEW_TREES);
  // Older servers omit the 0.12.0 streams.
  const savedStates = capTail(
    byTs((snapshot.savedStates ?? []).filter((s) => s.ts <= horizon)),
    MAX_SAVED_STATES,
  );
  const transactionFailures = [...(snapshot.transactionFailures ?? [])].sort((a, b) => a.id - b.id);
  const appStartups = capAppStartupRuns(
    [...(snapshot.appStartups ?? [])].sort((a, b) => a.id - b.id),
    MAX_STARTUP_RUNS,
  ).kept;
  const savedStateInstances = [...(snapshot.savedStateInstances ?? [])];
  // Older servers omit the 0.7.0 stream. A detail answer for an exchange the new list doesn't hold is dropped.
  const http = normalizeExchanges((snapshot.http ?? []).filter((e) => e.ts <= horizon));
  const detailId = state.httpDetail?.id;
  const httpDetail = detailId !== undefined && http.some((e) => e.id === detailId) ? state.httpDetail : null;
  const next: DashboardState = {
    ...state,
    cpu: byTs(snapshot.cpu),
    memory: byTs(snapshot.memory),
    frames: byTs(snapshot.frames),
    logs,
    events: byTs(snapshot.events),
    screens,
    breakdown,
    stalls,
    strictMode,
    inflates,
    viewTrees,
    savedStates,
    transactionFailures,
    appStartups,
    savedStateInstances,
    http,
    httpDetail,
    nextLogSeq: state.nextLogSeq + logs.length,
    latestTs: Math.max(
      maxTs(
        snapshot.cpu,
        snapshot.memory,
        snapshot.frames,
        snapshot.events,
        breakdown,
        stalls,
        strictMode,
        inflates,
        viewTrees,
        savedStates,
        http,
      ),
      maxSpanTs(screens),
    ),
  };
  return pruneAll(next);
}

function advance(state: DashboardState, ts: number): number {
  return ts > state.latestTs ? ts : state.latestTs;
}

type MetricKey = 'cpu' | 'memory' | 'frames' | 'breakdown';

/**
 * The laptop clock moved back: every laptop-clock buffer restarts at `ts`. The screen on top
 * is still on top, so an open span carries over, re-based to the reset.
 */
function resetTimeline(state: DashboardState, ts: number): DashboardState {
  const open = state.screens[state.screens.length - 1];
  const screens = open !== undefined && open.end === null ? [{ ...open, start: ts }] : [];
  return {
    ...state,
    cpu: [],
    memory: [],
    frames: [],
    events: [],
    screens,
    breakdown: [],
    stalls: [],
    strictMode: [],
    inflates: [],
    viewTrees: [],
    savedStates: [],
    http: [],
    httpDetail: null,
    latestTs: ts,
  };
}

function applyMetric<K extends MetricKey>(
  state: DashboardState,
  key: K,
  sample: DashboardState[K][number],
): DashboardState {
  const result = appendSample<DashboardState[K][number]>(state[key], sample);
  switch (result.kind) {
    case 'drop':
      return state;
    case 'append':
      return pruneAll({ ...state, [key]: result.items, latestTs: advance(state, sample.ts) });
    case 'reset':
      // The whole timeline shares one clock: restart every laptop-clock buffer together.
      return pruneAll({ ...resetTimeline(state, sample.ts), [key]: result.items });
  }
}

function applyScreen(state: DashboardState, span: ScreenSpan, now: number): DashboardState {
  const result = appendSpan(state.screens, span);
  switch (result.kind) {
    case 'drop':
      return state;
    case 'append': {
      // A bogus far-future start must not drag the window (and pruning) past the present.
      const reference = Math.min(span.start, now + FUTURE_SLACK_MS);
      return pruneAll({ ...state, screens: result.spans, latestTs: advance(state, reference) });
    }
    case 'reset':
      return pruneAll({ ...resetTimeline(state, span.start), screens: result.spans });
  }
}

/**
 * Replaces `screens` with an authoritative server resync (e.g. after a Protocol 16 startup replay
 * discards or lowers an open pre-welcome placeholder) without resetting any live metric buffers.
 */
function applyScreensResync(
  state: DashboardState,
  spans: readonly ScreenSpan[],
  now: number,
): DashboardState {
  const next = capSpans(spans.map((span) => ({ ...span })).sort((a, b) => a.start - b.start));
  const latest = next[next.length - 1];
  const reference = latest !== undefined ? Math.min(latest.start, now + FUTURE_SLACK_MS) : null;
  return pruneAll({
    ...state,
    screens: next,
    screensResyncSeq: state.screensResyncSeq + 1,
    latestTs: reference !== null ? advance(state, reference) : state.latestTs,
  });
}

/**
 * Stalls and violations slot in by time. One that claims to start more than `FUTURE_SLACK_MS` past the
 * laptop clock is bogus (both are reported after the fact): it is dropped, so it can't sit in the buffer
 * ahead of every real one or drag the window (and pruning) past the present.
 */
function applyStall(state: DashboardState, sample: StallSample, now: number): DashboardState {
  if (sample.ts > now + FUTURE_SLACK_MS) return state;
  const stalls = insertByTs(state.stalls, sample, MAX_STALLS, true);
  return pruneAll({ ...state, stalls, latestTs: advance(state, sample.ts) });
}

function applyStrictMode(state: DashboardState, sample: StrictModeSample, now: number): DashboardState {
  if (sample.ts > now + FUTURE_SLACK_MS) return state;
  const strictMode = insertByTs(state.strictMode, sample, MAX_STRICT_MODE, false);
  return pruneAll({ ...state, strictMode, latestTs: advance(state, sample.ts) });
}

/** Inflations and view trees are reported after the fact like stalls: slotted by time, bogus futures dropped. */
function applyInflate(state: DashboardState, sample: InflateSample, now: number): DashboardState {
  if (sample.ts > now + FUTURE_SLACK_MS) return state;
  const inflates = insertByTs(state.inflates, sample, MAX_INFLATES, false);
  return pruneAll({ ...state, inflates, latestTs: advance(state, sample.ts) });
}

function applyViewTree(state: DashboardState, sample: ViewTreeSample, now: number): DashboardState {
  if (sample.ts > now + FUTURE_SLACK_MS) return state;
  const viewTrees = insertByTs(state.viewTrees, sample, MAX_VIEW_TREES, false);
  return pruneAll({ ...state, viewTrees, latestTs: advance(state, sample.ts) });
}

function applySavedState(state: DashboardState, sample: SavedStateSample, now: number): DashboardState {
  if (sample.ts > now + FUTURE_SLACK_MS) return state;
  const savedStates = insertByTs(state.savedStates, sample, MAX_SAVED_STATES, false);
  return pruneAll({ ...state, savedStates, latestTs: advance(state, sample.ts) });
}

/** A failure is new or replaces the one with its id (its crash joined it); the oldest go past the cap. */
function applyTransactionFailure(state: DashboardState, failure: TransactionFailure): DashboardState {
  const others = state.transactionFailures.filter((known) => known.id !== failure.id);
  const transactionFailures = [...others, failure]
    .sort((a, b) => a.id - b.id)
    .slice(-MAX_TRANSACTION_FAILURES);
  return { ...state, transactionFailures };
}

/** A startup run is new or replaces the one with its id; server `appStartupRemoved` is authoritative, cap is a memory bound only. */
function applyAppStartup(state: DashboardState, run: AppStartupRun): DashboardState {
  const others = state.appStartups.filter((known) => known.id !== run.id);
  const sorted = [...others, run].sort((a, b) => a.id - b.id);
  const appStartups = capAppStartupRuns(sorted, MAX_STARTUP_RUNS).kept;
  return { ...state, appStartups };
}

/** An instance is new or replaces the one with its process and number. */
function applySavedStateInstance(state: DashboardState, instance: SavedStateInstance): DashboardState {
  const index = state.savedStateInstances.findIndex(
    (known) => known.pid === instance.pid && known.id === instance.id,
  );
  const savedStateInstances =
    index < 0
      ? [...state.savedStateInstances, instance]
      : state.savedStateInstances.map((known, i) => (i === index ? instance : known));
  return pruneAll({ ...state, savedStateInstances });
}

/** Exchanges start in the past (the server clamps them into the session): bogus futures are dropped like stalls. */
function applyHttp(state: DashboardState, exchange: HttpExchange, now: number): DashboardState {
  if (exchange.ts > now + FUTURE_SLACK_MS) return state;
  const http = upsertExchange(state.http, exchange);
  return pruneAll({ ...state, http, latestTs: advance(state, exchange.ts) });
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export function applyServerMessage(state: DashboardState, msg: ServerMessage): DashboardState {
  return applyServerMessageAt(state, msg, Date.now());
}

/** `now` (laptop clock) only bounds how far SDK spans / stalls / violations can move the pruning reference. */
export function applyServerMessageAt(state: DashboardState, msg: ServerMessage, now: number): DashboardState {
  switch (msg.type) {
    case 'hello': {
      const bufferWindowMs = msg.bufferWindowMs > 0 ? msg.bufferWindowMs : DEFAULT_BUFFER_WINDOW_MS;
      return pruneAll({
        ...state,
        server: { protocolVersion: msg.protocolVersion, serverVersion: msg.serverVersion },
        bufferWindowMs,
        storageConsent: msg.storageConsent ?? 'off',
        permissions: msg.permissions ?? null,
      });
    }
    case 'androidCli':
      return { ...state, androidCli: msg.androidCli };
    case 'permissions':
      return {
        ...state,
        permissions: msg.permissions,
        storageConsent: !msg.permissions.storageRead
          ? 'off'
          : msg.permissions.storageWrite
            ? 'read_write'
            : 'read',
        ...(!msg.permissions.storageRead ? { storageAnswers: [] } : {}),
      };
    case 'devices':
      return {
        ...state,
        devices: [...msg.devices],
        adbUnavailable: msg.devices.length > 0 ? null : state.adbUnavailable,
      };
    case 'emulators':
      return { ...state, emulators: [...msg.emulators] };
    case 'apps':
      return { ...state, apps: { serial: msg.serial, apps: [...msg.apps] } };
    case 'session': {
      const isNewSession = msg.session.startedAt !== state.session.startedAt;
      const sdkLinkError = msg.session.sdk?.connected === true || isNewSession ? null : state.sdkLinkError;
      return { ...state, session: { ...msg.session }, sessionSeq: state.sessionSeq + 1, sdkLinkError };
    }
    case 'snapshot':
      return applySnapshot(state, msg.snapshot, now);
    case 'cpu':
      return applyMetric(state, 'cpu', msg.sample);
    case 'memory':
      return applyMetric(state, 'memory', msg.sample);
    case 'frames':
      return applyMetric(state, 'frames', msg.sample);
    case 'logs': {
      if (msg.entries.length === 0) return state;
      const incoming = withSeq(msg.entries, state.nextLogSeq);
      return pruneAll({
        ...state,
        logs: capLogs([...state.logs, ...incoming]),
        nextLogSeq: state.nextLogSeq + incoming.length,
      });
    }
    case 'event': {
      const incoming = msg.event;
      const existing =
        incoming.startupRunId === undefined
          ? state.events
          : state.events.filter(
              (ev) => !(ev.kind === incoming.kind && ev.startupRunId === incoming.startupRunId),
            );
      return pruneAll({
        ...state,
        events: byTs([...existing, incoming]),
        latestTs: advance(state, incoming.ts),
      });
    }
    case 'eventRemoved': {
      const events = state.events.filter(
        (ev) => !(ev.kind === msg.kind && ev.startupRunId === msg.startupRunId),
      );
      return events.length === state.events.length ? state : { ...state, events };
    }
    case 'screen':
      return applyScreen(state, msg.span, now);
    case 'screens':
      return applyScreensResync(state, msg.screens, now);
    case 'breakdown':
      return applyMetric(state, 'breakdown', msg.sample);
    case 'stall':
      return applyStall(state, msg.sample, now);
    case 'strictmode':
      return applyStrictMode(state, msg.sample, now);
    case 'inflate':
      return applyInflate(state, msg.sample, now);
    case 'viewtree':
      return applyViewTree(state, msg.sample, now);
    case 'savedState':
      return applySavedState(state, msg.sample, now);
    case 'transactionFailure':
      return applyTransactionFailure(state, msg.failure);
    case 'appStartup':
      return applyAppStartup(state, msg.run);
    case 'appStartupRemoved': {
      if (!Array.isArray(msg.ids) || msg.ids.length === 0) return state;
      const removed = new Set(msg.ids);
      const appStartups = state.appStartups.filter((known) => !removed.has(known.id));
      return appStartups.length === state.appStartups.length ? state : { ...state, appStartups };
    }
    case 'savedStateInstance':
      return applySavedStateInstance(state, msg.instance);
    case 'inspection': {
      // A selection belongs to the snapshot it was made on.
      const keep = state.inspectorSelection?.snapshotId === msg.snapshot.id;
      return {
        ...state,
        inspection: msg.snapshot,
        inspectorSelection: keep ? state.inspectorSelection : null,
      };
    }
    case 'inspectorSelection':
      return { ...state, inspectorSelection: msg.selection };
    case 'http':
      return applyHttp(state, msg.exchange, now);
    case 'httpExchange':
      return { ...state, httpDetail: { id: msg.id, exchange: msg.exchange } };
    case 'networkMocks':
      return { ...state, networkMocks: msg.mocks };
    case 'locations':
      return { ...state, locations: msg.locations };
    case 'viewEdit': {
      const { type: _type, ...answer } = msg;
      return {
        ...state,
        viewEditAnswers: capTail([...state.viewEditAnswers, answer], MAX_VIEW_EDIT_ANSWERS),
        viewEditSeq: state.viewEditSeq + 1,
      };
    }
    case 'storage':
      return {
        ...state,
        storageAnswers: capTail(
          [...state.storageAnswers, { requestId: msg.requestId, response: msg.response }],
          MAX_STORAGE_ANSWERS,
        ),
      };
    case 'storageOutcome':
      return {
        ...state,
        storageOutcomes: capTail(
          [...state.storageOutcomes, { serial: msg.serial, outcome: msg.outcome }],
          MAX_STORAGE_OUTCOMES,
        ),
      };
    case 'wirelessResult': {
      const base =
        msg.result.action === 'startQr' ? scrubQrAnswers(state.wirelessAnswers) : state.wirelessAnswers;
      return {
        ...state,
        wirelessAnswers: capTail(
          [...base, { requestId: msg.requestId, result: msg.result }],
          MAX_WIRELESS_ANSWERS,
        ),
      };
    }
    case 'qrPairing':
      return {
        ...state,
        qrPairing: msg.update,
        wirelessAnswers: TERMINAL_QR_STATUSES.has(msg.update.status)
          ? scrubQrAnswers(state.wirelessAnswers, msg.update.sessionId)
          : state.wirelessAnswers,
      };
    case 'error': {
      const id = state.errorSeq + 1;
      const lastError: ServerError =
        msg.code === undefined ? { id, message: msg.message } : { id, message: msg.message, code: msg.code };
      const adbUnavailable = msg.code === ADB_UNAVAILABLE_CODE ? msg.message : state.adbUnavailable;
      const sdkLinkError = msg.code === SDK_LINK_UNAVAILABLE_CODE ? msg.message : state.sdkLinkError;
      const mockError = msg.code === SET_NETWORK_MOCK_FAILED_CODE ? lastError : state.mockError;
      const locationError =
        msg.code !== undefined && LOCATION_FAILED_CODES.has(msg.code) ? lastError : state.locationError;
      return { ...state, lastError, errorSeq: id, adbUnavailable, sdkLinkError, mockError, locationError };
    }
  }
}

export function setConnection(state: DashboardState, connection: ConnectionState): DashboardState {
  const prev = state.connection;
  if (
    prev.status === connection.status &&
    prev.attempt === connection.attempt &&
    prev.retryAt === connection.retryAt &&
    prev.closeReason === connection.closeReason
  ) {
    return state;
  }
  if (connection.status === 'open') {
    return { ...state, connection: { ...connection } };
  }
  return {
    ...state,
    connection: { ...connection },
    wirelessAnswers: scrubQrAnswers(state.wirelessAnswers),
    qrPairing: null,
  };
}

function scrubQrAnswers(answers: WirelessAnswer[], sessionId?: string): WirelessAnswer[] {
  let changed = false;
  const next = answers.filter((entry) => {
    if (entry.result.action !== 'startQr' || !entry.result.ok) return true;
    if (sessionId !== undefined && entry.result.sessionId !== sessionId) return true;
    changed = true;
    return false;
  });
  return changed ? next : answers;
}

const TERMINAL_QR_STATUSES: ReadonlySet<QrPairingUpdate['status']> = new Set([
  'paired',
  'expired',
  'failed',
  'cancelled',
]);

export function dismissError(state: DashboardState, id: number): DashboardState {
  return state.lastError?.id === id ? { ...state, lastError: null } : state;
}

// ---------------------------------------------------------------------------
// External store with frame batching
// ---------------------------------------------------------------------------

export type Action =
  | { kind: 'server'; msg: ServerMessage }
  | { kind: 'connection'; connection: ConnectionState }
  | { kind: 'dismissError'; id: number }
  | { kind: 'clearQrPayload'; sessionId?: string };

export function reduce(state: DashboardState, action: Action): DashboardState {
  switch (action.kind) {
    case 'server':
      return applyServerMessage(state, action.msg);
    case 'connection':
      return setConnection(state, action.connection);
    case 'dismissError':
      return dismissError(state, action.id);
    case 'clearQrPayload': {
      const wirelessAnswers = scrubQrAnswers(state.wirelessAnswers, action.sessionId);
      return wirelessAnswers === state.wirelessAnswers ? state : { ...state, wirelessAnswers };
    }
  }
}

/** Schedules `flush`; returns a cancel function. */
export type FlushScheduler = (flush: () => void) => () => void;

/** Max wait for a flush when animation frames are throttled (background tab). */
const FALLBACK_FLUSH_MS = 250;

export const frameScheduler: FlushScheduler = (flush) => {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    flush();
  };
  const raf = requestAnimationFrame(run);
  const timer = setTimeout(run, FALLBACK_FLUSH_MS);
  return () => {
    done = true;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
};

export interface DashboardStore {
  getState(): DashboardState;
  subscribe(listener: () => void): () => void;
  /** Queues an action; listeners are notified once per scheduled flush. */
  dispatch(action: Action): void;
  /** Applies queued actions immediately. */
  flush(): void;
}

/** Applies one action; a throwing reducer skips that action instead of losing the batch. */
function reduceSafely(state: DashboardState, action: Action): DashboardState {
  try {
    return reduce(state, action);
  } catch (error) {
    console.error('Lionscope: dropped a message the dashboard could not apply', action, error);
    return state;
  }
}

export function createStore(
  scheduler: FlushScheduler = frameScheduler,
  initial: DashboardState = createInitialState(),
): DashboardStore {
  let state = initial;
  let queue: Action[] = [];
  let cancelScheduled: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const flush = () => {
    cancelScheduled?.();
    cancelScheduled = null;
    if (queue.length === 0) return;
    const pending = queue;
    queue = [];
    const next = pending.reduce(reduceSafely, state);
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch(action) {
      queue.push(action);
      cancelScheduled ??= scheduler(flush);
    },
    flush,
  };
}
