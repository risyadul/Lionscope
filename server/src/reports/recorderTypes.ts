import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { AppStartupRun, Permissions, ScreenRef } from '@lionscope/protocol';
import type {
  RecordedDetailRecord,
  RecordedSessionHeader,
  TruncationReason,
} from '@lionscope/protocol/reports';
import type { AppStartups } from '../store/appStartups.ts';
import type { AppCrash } from '../store/crashLog.ts';
import type { MethodStatsStore } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord, ScreenVisitStore } from '../store/screenVisits.ts';
import type { SampleStream, StreamItems } from '../store/sessionStore.ts';
import type { SpanStore } from '../store/spanStore.ts';
import type { BucketAccumulator } from './recordBuilders.ts';
import {
  createBucketAccumulator,
  createSampleWindows,
  createVisitSpanState,
  type PendingVisitWorkItem,
  type PendingWorkItem,
  type SampleWindows,
  type StartupWorkItem,
  type VisitSpanState,
} from './recorderBuffers.ts';
import type { DiskSessionTarget, RecorderNotice, WriteTask } from './sessionWriter.ts';
import type { StoreMutationQueue } from './storeLock.ts';

export interface RecorderStatus {
  enabled: boolean;
  recording: boolean;
  activeSessionId: string | null;
  notice: RecorderNotice | null;
}

export interface RecorderDiagnostics {
  openVisitSpanBuckets: number;
  closedGraceEntries: number;
  pendingWorkCount: number;
}

export type RecordedStreamName = Extract<
  SampleStream,
  'cpu' | 'memory' | 'frames' | 'breakdown' | 'stalls' | 'inflates'
>;

export interface RecorderSessionSource {
  readonly packageName: string;
  readonly startedAt: number;
  readonly visits: Pick<ScreenVisitStore, 'subscribeClosed' | 'currentOpen'>;
  readonly spans: Pick<SpanStore, 'forVisit'> & Partial<Pick<SpanStore, 'subscribeBatch'>>;
  readonly methodStats?: Pick<MethodStatsStore, 'getByVisitId'> &
    Partial<Pick<MethodStatsStore, 'subscribe'>>;
  readonly startups?: Pick<AppStartups, 'subscribe' | 'list'>;
  readonly subscribeStream: <S extends RecordedStreamName>(
    stream: S,
    listener: (items: readonly StreamItems[S][]) => void,
  ) => () => void;
  readonly subscribeCrash?: (listener: (crash: Pick<AppCrash, 'ts'>) => void) => () => void;
  readonly subscribeAnr?: (listener: (anr: { ts: number }) => void) => () => void;
  readonly currentScreen: () => ScreenRef | null;
}

export interface SessionRecorderOptions {
  /** Override sessions directory (defaults to `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions`). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  /** Whether automatic recording is enabled (default `true`). */
  enabled?: boolean;
  /** Live privacy permissions getter (defaults to all permissions enabled). */
  permissions?: () => Readonly<Permissions>;
  now?: () => number;
  /** Resource bucket period in ms (default `SESSION_BUCKET_MS` = 10_000). */
  bucketIntervalMs?: number;
  /** Set to false in deterministic fast-forward unit/benchmark tests without timer overhead. */
  useBucketTimer?: boolean;
  /**
   * Coalescing delay (ms) before persisting an incomplete startup run (default 1500; 0 writes at once). It also
   * lets the `am start` and `Displayed` rows of one launch arrive before the adb row is chosen.
   */
  startupSettleMs?: number;
  /** Grace window (ms) after visit close during which visit record building waits so trailing spans from the SDK's next flush can attach before the visit record is written; flushed immediately on `flush()` or session stop (default 2000). */
  lateSpanGraceMs?: number;
  /** Maximum per-visit span buckets held in memory while open/in-grace (default 32). */
  maxOpenVisitBuckets?: number;
  maxVisits?: number;
  maxBuckets?: number;
  maxScreens?: number;
  maxSessionBytes?: number;
  maxDetailBytes?: number;
  maxLineBytes?: number;
  maxStartups?: number;
  maxCrashes?: number;
  maxAnrs?: number;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxQueueEntries?: number;
  maxQueueBytes?: number;
  /** Shared mutation queue coordinating recorder disk ops with `RecordedSessionStore`. */
  storeQueue?: StoreMutationQueue;
  /** Called whenever a visible store-full or write-error notice is raised. */
  onNotice?: (notice: RecorderNotice) => void;
}

export function markVisitSettled(recording: ActiveRecording, visitId: number, maxVisits: number): void {
  if (recording.settledVisitIds.size < maxVisits * 2) {
    recording.settledVisitIds.add(visitId);
  }
}

export interface DelayedVisitEntry {
  readonly item: PendingVisitWorkItem;
  readonly releaseAtMs: number;
  readonly initialSpanCount: number;
}

export interface ScreenDetailTracker {
  hasTimedVisit: boolean;
  scores: number[];
  slowest: { visitId: number; scoreMs: number } | null;
  median: { visitId: number; scoreMs: number } | null;
}

export interface TrackedDetailVisit {
  screenKey: string;
  visit: ScreenVisitRecord;
  readyCutoffMs: number | null;
  builtWithStorageRead: boolean;
  /** The latest payload line written for this visit (its `slot` is the slot it was written under). */
  detail: RecordedDetailRecord;
}

export interface ActiveRecording extends DiskSessionTarget {
  readonly source: RecorderSessionSource;
  readonly unsubscribers: (() => void)[];
  readonly spanState: VisitSpanState;
  readonly samples: SampleWindows;
  readonly distinctScreens: Set<string>;
  readonly seenSyncVisitIds: Set<number>;
  readonly recordedVisitIds: Set<number>;
  readonly settledVisitIds: Set<number>;
  /** Raw startup run ids the processor has written or truncated (later updates of them are ignored). */
  readonly recordedStartupIds: Set<number>;
  /** Raw adb startup run ids not written because another adb row of the same launch stands for them. */
  readonly suppressedStartupIds: Set<number>;
  /** The session holds as many startup rows as it may: runs not written yet are ignored. */
  startupBudgetFull: boolean;
  /** Startup rows queued for the processor, by raw run id, so a revision updates the queued row. */
  readonly queuedStartups: Map<number, StartupWorkItem>;
  /** The line written for each startup row, by raw run id, to reconcile late updates when the session ends. */
  readonly writtenStartupLines: Map<number, string>;
  /**
   * Every startup run this recording observed, at its latest revision (bounded; written rows are kept), so partner
   * decisions and late updates do not depend on what the live store (50 runs) still retains.
   */
  readonly observedStartupRuns: Map<number, AppStartupRun>;
  /** The latest known line of each written startup row, refreshed as observations arrive (see `currentStartupLines`). */
  readonly latestStartupLines: Map<number, string>;
  /** Observed runs that make up a written row's launch: kept in `observedStartupRuns` so its line never regresses. */
  readonly writtenLaunchRunIds: Set<number>;
  /** The session has an SDK startup: it is measured by the SDK, so adb rows are no longer written. */
  sdkStartupSeen: boolean;
  readonly pendingStartups: Map<number, { run: AppStartupRun; timer: ReturnType<typeof setTimeout> | null }>;
  readonly detailTrackers: Map<string, ScreenDetailTracker>;
  readonly latestDetailByVisitId: Map<number, TrackedDetailVisit>;
  readonly emittedTruncationReasons: Set<TruncationReason>;
  readonly bucket: BucketAccumulator;
  bucketTimer: ReturnType<typeof setInterval> | null;
  pendingWork: PendingWorkItem[];
  pendingWorkHead: number;
  readonly pendingVisitById: Map<number, PendingVisitWorkItem>;
  pendingWorkSpans: number;
  readonly delayedVisits: Map<number, DelayedVisitEntry>;
  delayedVisitSpans: number;
  delayedVisitTimer: ReturnType<typeof setTimeout> | null;
  pendingWorkTimer: ReturnType<typeof setImmediate> | null;
  pendingWorkDraining: boolean;
  readonly pendingWorkWaiters: (() => void)[];
  stopping: boolean;
  detailBytesWritten: number;
  detailBudgetCapped: boolean;
  visitsWritten: number;
  bucketsWritten: number;
  startupsWritten: number;
  crashesWritten: number;
  anrsWritten: number;
  truncationsWritten: number;
  queueDroppedCount: number;
  queueFirstDropAtMs: number | null;
  queueOverflowNoticeSent: boolean;
  overflowAwaitingHealthyDrain: boolean;
  lineOversizeDroppedCount: number;
  lineOversizeFirstDropAtMs: number | null;
  lateSpansDroppedCount: number;
  lateSpansFirstDropAtMs: number | null;
  handle: FileHandle | null;
  queue: WriteTask[];
  queueHead: number;
}

export function createActiveRecordingState(params: {
  id: string;
  dir: string;
  header: RecordedSessionHeader;
  headerBytes: number;
  source: RecorderSessionSource;
  onStopOrAbort: (recording: ActiveRecording) => void;
}): ActiveRecording {
  let resolveFinish: (() => void) | null = null;
  const finishPromise = new Promise<void>((resolve) => {
    resolveFinish = resolve;
  });

  const recording: ActiveRecording = {
    id: params.id,
    jsonlPath: path.join(params.dir, `${params.id}.jsonl`),
    metaPath: path.join(params.dir, `${params.id}.meta.json`),
    header: params.header,
    source: params.source,
    unsubscribers: [],
    spanState: createVisitSpanState(),
    samples: createSampleWindows(),
    distinctScreens: new Set(),
    seenSyncVisitIds: new Set(),
    recordedVisitIds: new Set(),
    settledVisitIds: new Set(),
    recordedStartupIds: new Set(),
    suppressedStartupIds: new Set(),
    startupBudgetFull: false,
    queuedStartups: new Map(),
    writtenStartupLines: new Map(),
    observedStartupRuns: new Map(),
    latestStartupLines: new Map(),
    writtenLaunchRunIds: new Set(),
    sdkStartupSeen: false,
    lineReplacements: [],
    pendingStartups: new Map(),
    detailTrackers: new Map(),
    latestDetailByVisitId: new Map(),
    emittedTruncationReasons: new Set(),
    bucket: createBucketAccumulator(),
    bucketTimer: null,
    pendingWork: [],
    pendingWorkHead: 0,
    pendingVisitById: new Map(),
    pendingWorkSpans: 0,
    delayedVisits: new Map(),
    delayedVisitSpans: 0,
    delayedVisitTimer: null,
    pendingWorkTimer: null,
    pendingWorkDraining: false,
    pendingWorkWaiters: [],
    stopping: false,
    bytesWritten: params.headerBytes,
    detailBytesWritten: 0,
    detailBudgetCapped: false,
    maxOffsetMs: 0,
    visitsWritten: 0,
    bucketsWritten: 0,
    startupsWritten: 0,
    crashesWritten: 0,
    anrsWritten: 0,
    truncationsWritten: 0,
    queueDroppedCount: 0,
    queueFirstDropAtMs: null,
    queueOverflowNoticeSent: false,
    overflowAwaitingHealthyDrain: false,
    lineOversizeDroppedCount: 0,
    lineOversizeFirstDropAtMs: null,
    lateSpansDroppedCount: 0,
    lateSpansFirstDropAtMs: null,
    bytesCapped: false,
    initialized: false,
    failed: false,
    abortedStoreFull: false,
    finished: false,
    handle: null,
    queue: [],
    queueHead: 0,
    queueBytes: 0,
    draining: false,
    drainPromise: null,
    resolveFinish,
    finishPromise,
    onStopOrAbort: () => params.onStopOrAbort(recording),
  };

  return recording;
}
