import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { AppStartupRun, Permissions, ScreenRef } from '@lionscope/protocol';
import type { DetailVisitSlot, RecordedSessionHeader, TruncationReason } from '@lionscope/protocol/reports';
import type { AppStartups } from '../store/appStartups.ts';
import type { AppCrash } from '../store/crashLog.ts';
import type { MethodStatsStore } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord, ScreenVisitStore } from '../store/screenVisits.ts';
import type { SampleStream, StreamItems } from '../store/sessionStore.ts';
import type { SpanStore, StoredSpan } from '../store/spanStore.ts';
import type { BucketAccumulator } from './recordBuilders.ts';
import { createBucketAccumulator, type SampleWindows } from './recorderBuffers.ts';
import type { DiskSessionTarget, RecorderNotice, WriteTask } from './sessionWriter.ts';

export interface RecorderStatus {
  enabled: boolean;
  recording: boolean;
  activeSessionId: string | null;
  notice: RecorderNotice | null;
}

export type RecordedStreamName = Extract<SampleStream, 'cpu' | 'memory' | 'frames' | 'stalls' | 'inflates'>;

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
  /** Coalescing delay (ms) before persisting an incomplete startup run (default 1500; 0 writes at once). */
  startupSettleMs?: number;
  maxVisits?: number;
  maxBuckets?: number;
  maxScreens?: number;
  maxSessionBytes?: number;
  maxStartups?: number;
  maxCrashes?: number;
  maxAnrs?: number;
  maxStoredSessions?: number;
  maxStoreBytes?: number;
  maxQueueEntries?: number;
  maxQueueBytes?: number;
  /** Called whenever a visible store-full or write-error notice is raised. */
  onNotice?: (notice: RecorderNotice) => void;
}

export interface ScreenDetailTracker {
  scores: number[];
  slowest: { visitId: number; scoreMs: number } | null;
  median: { visitId: number; scoreMs: number } | null;
}

export interface TrackedDetailVisit {
  screenKey: string;
  slots: Set<DetailVisitSlot>;
  visit: ScreenVisitRecord;
  readyCutoffMs: number | null;
}

export interface ActiveRecording extends DiskSessionTarget {
  readonly source: RecorderSessionSource;
  readonly unsubscribers: (() => void)[];
  readonly openVisitSpans: Map<number, StoredSpan[]>;
  readonly unattributedSpans: StoredSpan[];
  readonly samples: SampleWindows;
  readonly distinctScreens: Set<string>;
  readonly recordedVisitIds: Set<number>;
  readonly recordedStartupIds: Set<number>;
  readonly pendingStartups: Map<number, { run: AppStartupRun; timer: ReturnType<typeof setTimeout> | null }>;
  readonly detailTrackers: Map<string, ScreenDetailTracker>;
  readonly latestDetailByVisitId: Map<number, TrackedDetailVisit>;
  readonly emittedTruncationReasons: Set<TruncationReason>;
  readonly bucket: BucketAccumulator;
  bucketTimer: ReturnType<typeof setInterval> | null;
  visitsWritten: number;
  bucketsWritten: number;
  startupsWritten: number;
  crashesWritten: number;
  anrsWritten: number;
  truncationsWritten: number;
  handle: FileHandle | null;
  queue: WriteTask[];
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
    openVisitSpans: new Map(),
    unattributedSpans: [],
    samples: { frames: [], stalls: [], inflates: [] },
    distinctScreens: new Set(),
    recordedVisitIds: new Set(),
    recordedStartupIds: new Set(),
    pendingStartups: new Map(),
    detailTrackers: new Map(),
    latestDetailByVisitId: new Map(),
    emittedTruncationReasons: new Set(),
    bucket: createBucketAccumulator(),
    bucketTimer: null,
    bytesWritten: params.headerBytes,
    maxOffsetMs: 0,
    visitsWritten: 0,
    bucketsWritten: 0,
    startupsWritten: 0,
    crashesWritten: 0,
    anrsWritten: 0,
    truncationsWritten: 0,
    bytesCapped: false,
    initialized: false,
    failed: false,
    abortedStoreFull: false,
    finished: false,
    handle: null,
    queue: [],
    queueBytes: 0,
    draining: false,
    drainPromise: null,
    resolveFinish,
    finishPromise,
    onStopOrAbort: () => params.onStopOrAbort(recording),
  };

  return recording;
}
