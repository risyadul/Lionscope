import type { AndroidCliService } from '../androidCli/capabilities.ts';
import {
  AndroidTrace,
  command,
  creationArgs,
  terminate,
  traceOptions,
  type CliSession,
  type PreparedTraceSession,
  type TraceOptions,
} from './androidTrace.ts';
import { rm, lstat as stat } from 'node:fs/promises';
import { isValidPackageName, isValidSerial } from '@lionscope/protocol';
import type { ClockAnchor } from '@lionscope/protocol';
import { adbShell } from '../adb/adb.ts';
import type { Adb } from '../adb/adb.ts';
import { errorMessage, log } from '../log.ts';
import { parsePositiveInt } from '../parsers/shellValues.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import { evaluatePerfettoApiSupport } from './apiSupport.ts';
import type { PerfettoApiSupport } from './apiSupport.ts';
import { PerfettoError, tracedDisabledError, unsupportedApiError } from './errors.ts';
import { encodeLionscopeOverlay, PERFETTO_EXPORT_NOTICE } from './export.ts';
import type { PerfettoExportStats } from './export.ts';
import {
  encodeMinimalShrinkTraceConfig,
  encodeTraceConfig,
  validateCaptureDurationMs,
} from './traceConfig.ts';
import { MAX_TRACE_BYTES, runTraceProcessorQueries } from './traceProcessor.ts';
import type { TraceProcessorSpawn } from './traceProcessor.ts';
import { TraceProcessorResolver } from './traceProcessorResolver.ts';
import type { TraceProcessorReady, TraceProcessorResolution } from './traceProcessorResolver.ts';
import { SystemTraceStore } from './systemTraceStore.ts';
import type { DeviceCleanupStatus, StoredSystemTrace } from './systemTraceStore.ts';

/** Fixed on-device trace path (ADR 0005): Android 10 denies `rm`, so one fixed file prevents leftover growth. */
export const DEVICE_TRACE_PATH = '/data/misc/perfetto-traces/lionscope.pftrace';

const ADB_PROP_TIMEOUT_MS = 5_000;
const PERFETTO_START_TIMEOUT_MS = 10_000;
const PERFETTO_STOP_POLL_MS = 150;
const PERFETTO_EXIT_TIMEOUT_MS = 15_000;
const PERFETTO_ABORT_TERM_WAIT_MS = 3_000;
const PERFETTO_ABORT_KILL_WAIT_MS = 2_000;
const PERFETTO_PULL_TIMEOUT_MS = 60_000;
const PERFETTO_SHRINK_TIMEOUT_MS = 10_000;

export interface ActiveCaptureInfo {
  readonly id: string;
  readonly serial: string;
  readonly packageName: string;
  readonly pid: number | null;
  readonly perfettoPid: number;
  readonly engine: 'adb' | 'android-cli';
  readonly apiLevel: number;
  readonly apiSupport: PerfettoApiSupport;
  readonly startedAt: number;
  readonly durationCapMs: number;
  readonly state: 'recording' | 'stopping';
}

interface StartingSlot {
  readonly kind: 'starting';
  controller: AbortController;
  readonly serial: string;
  abortRequested: boolean;
  readonly settled: Promise<void>;
  readonly resolveSettled: () => void;
}

interface ActiveCaptureState {
  readonly kind: 'active';
  cli?: {
    cliStartedAt: number;
    durationSec: number | undefined;
    session: CliSession;
    file: string;
    controller: AbortController;
  };
  id: string;
  serial: string;
  packageName: string;
  pid: number | null;
  perfettoPid: number;
  apiLevel: number;
  apiSupport: PerfettoApiSupport;
  startedAt: number;
  durationCapMs: number;
  state: 'recording' | 'stopping';
  stoppingPromise: Promise<StoredSystemTrace> | null;
  autoStopTimer: ReturnType<typeof setTimeout> | null;
}

interface CleaningSlot {
  readonly kind: 'cleaning';
  readonly serial: string;
  readonly cleanupPromise: Promise<void>;
}

interface PreparedSlot {
  kind: 'prepared';
  serial: string;
  session: CliSession;
}
type DeviceSlot = PreparedSlot | StartingSlot | ActiveCaptureState | CleaningSlot;

export interface StartCaptureInput extends TraceOptions {
  serial: string;
  packageName: string;
  pid?: number | null;
  durationMs?: number;
}

export interface DevicePerfettoProbe {
  readonly apiLevel: number | null;
  readonly apiSupport: PerfettoApiSupport;
  readonly tracedState: string | null;
  readonly tracedRunning: boolean;
}

export interface SystemTraceServiceOptions {
  adb: Adb;
  androidCli?: AndroidCliService;
  resolver?: TraceProcessorResolver;
  store?: SystemTraceStore;
  now?: () => number;
  /** Path to vendored Perfetto v59.1 config protos (optional override for tests). */
  protosDir?: string;
  /** Injectable `trace_processor_shell` spawner (tests). */
  spawnTraceProcessor?: TraceProcessorSpawn;
  /** Poll interval while waiting for `/proc/<pid>` to disappear after `kill -TERM`. */
  stopPollMs?: number;
  /** Timeout waiting for `/proc/<pid>` to disappear after `kill -TERM`. */
  stopExitTimeoutMs?: number;
  /** Max trace size accepted (defaults to 128 MB). */
  maxTraceBytes?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PerfettoError('capture_failed', 'System trace operation aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PerfettoError('capture_failed', 'System trace operation aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseFirstPositiveInt(text: string): number | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\d+$/.test(trimmed)) {
      const value = Number(trimmed);
      if (Number.isSafeInteger(value) && value > 0) return value;
    }
  }
  return null;
}

function looksLikeTracedDisconnected(stderr: string): boolean {
  return /disconnected from the perfetto traced service|failed to connect to.*traced|traced.*not running/i.test(
    stderr,
  );
}

/**
 * Manages Perfetto system trace capture on API 29+ over adb (ADR 0005):
 * - Single binary TraceConfig encoded with `protobufjs` from vendored Perfetto v59.1 protos.
 * - Pre-flight `getprop init.svc.traced` check (never sets `persist.traced.enable`).
 * - Fixed on-device path `/data/misc/perfetto-traces/lionscope.pftrace`.
 * - Serial reservation per device across start, recording, stop, and cleanup so two starts or a
 *   trailing abort cleanup can never race on the shared trace file.
 * - Stop sends `kill -TERM` (never gated on caller abort), waits until `/proc/<pid>` exits before
 *   pulling, verifies size, cleans up (delete on API 30+, shrink on API 29), stores, and parses if
 *   `trace_processor_shell` is ready (never downloads silently; lazily re-parses waiting captures
 *   once `trace_processor_shell` becomes available).
 */
export class SystemTraceService {
  private readonly adb: Adb;
  readonly android: AndroidTrace;

  preparedSessions(): PreparedTraceSession[] {
    return [...this.slotsBySerial.values()].flatMap((slot) => {
      if (slot.kind !== 'prepared') return [];
      const { serial, sessionId, packageName, keepSession } = slot.session;
      return [{ serial, sessionId, packageName, keepSession }];
    });
  }
  readonly resolver: TraceProcessorResolver;
  readonly store: SystemTraceStore;
  private readonly now: () => number;
  private readonly protosDir: string | undefined;
  private readonly spawnTraceProcessor: TraceProcessorSpawn | undefined;
  private readonly stopPollMs: number;
  private readonly stopExitTimeoutMs: number;
  private readonly maxTraceBytes: number;
  private readonly slotsBySerial = new Map<string, DeviceSlot>();
  private readonly parsingById = new Map<string, Promise<boolean>>();
  private nextCaptureSeq = 0;
  private closed = false;

  constructor(options: SystemTraceServiceOptions) {
    this.adb = options.adb;
    this.android = new AndroidTrace(options.adb, options.androidCli);
    this.resolver = options.resolver ?? new TraceProcessorResolver();
    this.store = options.store ?? new SystemTraceStore();
    this.now = options.now ?? Date.now;
    this.protosDir = options.protosDir;
    this.spawnTraceProcessor = options.spawnTraceProcessor;
    this.stopPollMs = options.stopPollMs ?? PERFETTO_STOP_POLL_MS;
    this.stopExitTimeoutMs = options.stopExitTimeoutMs ?? PERFETTO_EXIT_TIMEOUT_MS;
    this.maxTraceBytes = options.maxTraceBytes ?? MAX_TRACE_BYTES;
  }

  /** Read-only probe of API level and `init.svc.traced` state on `serial`. */
  async probeDevice(serial: string, signal?: AbortSignal): Promise<DevicePerfettoProbe> {
    if (!isValidSerial(serial)) throw new PerfettoError('capture_failed', 'Invalid adb serial');
    const [rawApi, rawTraced] = await Promise.all([
      adbShell(this.adb, serial, 'getprop ro.build.version.sdk', {
        timeoutMs: ADB_PROP_TIMEOUT_MS,
        signal,
      }).catch(() => ''),
      adbShell(this.adb, serial, 'getprop init.svc.traced', {
        timeoutMs: ADB_PROP_TIMEOUT_MS,
        signal,
      }).catch(() => ''),
    ]);
    const apiLevel = parsePositiveInt(rawApi);
    const tracedState = rawTraced.trim() || null;
    return {
      apiLevel,
      apiSupport: evaluatePerfettoApiSupport(apiLevel),
      tracedState,
      tracedRunning: tracedState === 'running',
    };
  }

  activeCaptures(): ActiveCaptureInfo[] {
    const active: ActiveCaptureInfo[] = [];
    for (const slot of this.slotsBySerial.values()) {
      if (slot.kind === 'active') active.push(this.toActiveInfo(slot));
    }
    return active;
  }

  activeCapture(serial: string): ActiveCaptureInfo | null {
    const slot = this.slotsBySerial.get(serial);
    return slot?.kind === 'active' ? this.toActiveInfo(slot) : null;
  }

  /**
   * Resolves which serial a parameter-less stop should target:
   * explicit serial first, then session serial only if it has an active capture, then the sole active capture.
   */
  resolveStopSerial(explicitSerial: string | undefined, sessionSerial: string | null): string | null {
    if (explicitSerial) return explicitSerial;
    if (sessionSerial && this.activeCapture(sessionSerial)) return sessionSerial;
    const active = this.activeCaptures();
    if (active.length) return active.length === 1 ? active[0]!.serial : null;
    const prepared = this.preparedSessions();
    if (sessionSerial && prepared.some((s) => s.serial === sessionSerial)) return sessionSerial;
    return prepared.length === 1 ? prepared[0]!.serial : null;
  }

  listCaptures(): StoredSystemTrace[] {
    return this.store.list();
  }

  getCapture(id: string): StoredSystemTrace | null {
    return this.store.get(id);
  }

  /**
   * Validates capture `id`, stats its on-device `.pftrace` file without buffering it, and encodes
   * the Lionscope TrackEvent overlay (screens + non-sectioned SDK spans on per-thread "Lionscope"
   * child tracks, builtin MONOTONIC clock, own sequence id) so HTTP handlers can answer `HEAD`
   * without reading the file and stream `GET` directly from disk (ADR 0005).
   */
  async prepareExportCapture(
    id: string,
    overlay: {
      readonly spans: readonly StoredSpan[];
      readonly visits: readonly ScreenVisitRecord[];
      readonly sessionPid?: number | null;
      readonly clockAnchor?: ClockAnchor | null;
      readonly clockOffsetMs?: number;
      readonly storageRead?: boolean;
    },
  ): Promise<{
    readonly filePath: string;
    readonly deviceBytesLength: number;
    readonly overlayBytes: Buffer;
    readonly totalBytes: number;
    readonly capture: StoredSystemTrace;
    readonly stats: PerfettoExportStats;
    readonly fileName: string;
    readonly notice: string;
  }> {
    const capture = this.store.get(id);
    if (!capture) {
      throw new PerfettoError(
        'capture_not_found',
        `No stored system trace capture with id "${id}". It may have been evicted (max 10 captures / 512 MiB).`,
        { id },
      );
    }

    let info;
    try {
      info = await stat(capture.filePath);
    } catch {
      throw new PerfettoError(
        'capture_failed',
        `Stored trace file for capture "${id}" is no longer available.`,
      );
    }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size === 0) {
      throw new PerfettoError('capture_failed', `Stored trace file for capture "${id}" is empty or invalid.`);
    }
    if (info.size > this.maxTraceBytes) {
      throw new PerfettoError(
        'trace_too_large',
        `Stored trace file for capture "${id}" is ${info.size} bytes, exceeding the ${this.maxTraceBytes}-byte cap.`,
        { sizeBytes: info.size, maxTraceBytes: this.maxTraceBytes },
      );
    }

    const encoded = encodeLionscopeOverlay({
      capture,
      spans: overlay.spans,
      visits: overlay.visits,
      ...(overlay.sessionPid !== undefined ? { sessionPid: overlay.sessionPid } : {}),
      ...(overlay.clockAnchor !== undefined ? { clockAnchor: overlay.clockAnchor } : {}),
      ...(overlay.clockOffsetMs !== undefined ? { clockOffsetMs: overlay.clockOffsetMs } : {}),
      ...(overlay.storageRead !== undefined ? { storageRead: overlay.storageRead } : {}),
      ...(this.protosDir ? { protosDir: this.protosDir } : {}),
    });

    const safeId = capture.id.replace(/[^A-Za-z0-9_-]/g, '_');
    return {
      filePath: capture.filePath,
      deviceBytesLength: info.size,
      overlayBytes: encoded.bytes,
      totalBytes: info.size + encoded.bytes.byteLength,
      capture,
      stats: encoded.stats,
      fileName: `lionscope-${safeId}.pftrace`,
      notice: PERFETTO_EXPORT_NOTICE,
    };
  }

  traceProcessorStatus(): Promise<TraceProcessorResolution> {
    return this.resolver.resolve();
  }

  /**
   * Lazily parses any stored captures waiting for `trace_processor_shell` (`trace_processor_unconfirmed`
   * or `trace_processor_unavailable`) once the resolver reports `ready` (for example after the user ran
   * `lionscope trace-processor install` in another terminal or fixed `LIONSCOPE_TRACE_PROCESSOR`).
   * Never downloads `trace_processor_shell`.
   */
  async reparsePendingCaptures(
    options: { ids?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const candidates = this.store.list().filter((capture) => {
      if (
        capture.parseStatus !== 'trace_processor_unconfirmed' &&
        capture.parseStatus !== 'trace_processor_unavailable'
      ) {
        return false;
      }
      return options.ids ? options.ids.includes(capture.id) : true;
    });
    if (candidates.length === 0) return [];

    const quick = await this.resolver.resolve();
    if (quick.status !== 'ready') return [];

    const verified = await this.resolver.resolveForExecution();
    if (verified.status !== 'ready') return [];

    const parsedIds: string[] = [];
    for (const capture of candidates) {
      const ok = await this.parseSingleCapture(capture, verified.path, options.signal);
      if (ok) parsedIds.push(capture.id);
    }
    return parsedIds;
  }

  /**
   * Explicitly downloads `trace_processor_shell` after one-time user confirmation, then parses
   * any stored captures that were waiting for confirmation.
   */
  async downloadTraceProcessorConfirmed(options: { signal?: AbortSignal } = {}): Promise<{
    traceProcessor: TraceProcessorReady;
    parsedCaptureIds: string[];
  }> {
    const ready = await this.resolver.downloadConfirmed(options);
    const parsedCaptureIds = await this.reparsePendingCaptures(options);
    return { traceProcessor: ready, parsedCaptureIds };
  }

  /**
   * Starts a background Perfetto capture on `serial` with the binary TraceConfig piped via stdin.
   * Synchronously reserves `serial` before any await so concurrent starts or trailing cleanups cannot
   * race on `/data/misc/perfetto-traces/lionscope.pftrace`.
   */
  async startCapture(
    input: StartCaptureInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActiveCaptureInfo> {
    return this.begin(input, false, options.signal);
  }
  async prepareCapture(input: StartCaptureInput, options: { signal?: AbortSignal } = {}) {
    return this.begin(input, true, options.signal);
  }
  private begin(input: StartCaptureInput, prepare: true, signal?: AbortSignal): Promise<PreparedTraceSession>;
  private begin(input: StartCaptureInput, prepare: false, signal?: AbortSignal): Promise<ActiveCaptureInfo>;
  private async begin(
    input: StartCaptureInput,
    prepare: boolean,
    signal?: AbortSignal,
  ): Promise<PreparedTraceSession | ActiveCaptureInfo> {
    if (
      !traceOptions.safeParse(input).success ||
      (input.activity?.includes('/') && !input.activity.startsWith(input.packageName + '/'))
    )
      throw new PerfettoError('capture_failed', 'Invalid trace options or activity.');
    if (this.closed) throw new PerfettoError('capture_failed', 'System trace service is shutting down.');
    if (!isValidSerial(input.serial)) throw new PerfettoError('capture_failed', 'Invalid adb serial.');
    if (!isValidPackageName(input.packageName)) {
      throw new PerfettoError('capture_failed', 'Invalid Android package name.');
    }
    const durationMs = validateCaptureDurationMs(input.durationMs);

    const existing = this.slotsBySerial.get(input.serial);
    const prepared =
      existing?.kind === 'prepared' &&
      !prepare &&
      input.engine !== 'adb' &&
      input.packageName === existing.session.packageName
        ? existing.session
        : undefined;
    if (existing && existing.kind !== 'prepared') {
      const reason =
        existing.kind === 'cleaning'
          ? `Previous system trace cleanup is still finishing on ${input.serial}. Retry once it completes.`
          : `A system trace capture is already running on ${input.serial}. Stop it before starting another.`;
      throw new PerfettoError('capture_in_progress', reason, { serial: input.serial });
    }

    // Reserve synchronously BEFORE the first await.
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const reservation: StartingSlot = {
      kind: 'starting',
      controller: new AbortController(),
      serial: input.serial,
      abortRequested: false,
      settled,
      resolveSettled,
    };
    this.slotsBySerial.set(input.serial, reservation);

    const options = {
      signal: signal
        ? AbortSignal.any([signal, reservation.controller.signal])
        : reservation.controller.signal,
    };
    if (existing?.kind === 'prepared' && !prepared) await terminate(existing.session);
    let session = prepared;
    let file: string | undefined;
    try {
      const probe = await this.probeDevice(input.serial, options.signal);
      if (this.closed || reservation.abortRequested) {
        throw new PerfettoError('capture_failed', `System trace start aborted on ${input.serial}.`);
      }
      if (prepared && (probe.apiLevel ?? 0) < 31)
        throw new PerfettoError('unsupported_api', 'Prepared traces require API 31+.');
      if (!probe.apiSupport.supported || probe.apiLevel === null) {
        throw unsupportedApiError(probe.apiLevel);
      }
      session ??= (await this.android.select(input, probe.apiLevel, prepare, options.signal)) ?? undefined;
      if (options.signal.aborted) throw new PerfettoError('capture_failed', 'Trace start aborted.');
      if (!probe.tracedRunning) {
        throw tracedDisabledError(input.serial, probe.tracedState);
      }

      const id = `trace-${++this.nextCaptureSeq}-${this.now()}`;
      let perfettoPid = 0;
      let cliStartedAt = 0;
      const durationSec = input.durationMs === undefined ? undefined : Math.round(durationMs / 1000);
      if (session) {
        const args = prepared ? [] : creationArgs(input);
        if (prepare) {
          if (input.launch) args.push('--launch');
          await command(session, 'prepare', args, options.signal);
          if (options.signal.aborted) throw new PerfettoError('capture_failed', 'Trace prepare aborted.');
          this.slotsBySerial.set(input.serial, { kind: 'prepared', serial: input.serial, session });
          reservation.resolveSettled();
          return this.preparedSessions().find((p) => p.serial === input.serial)!;
        }
        session.keepSession = input.keepSession ?? false;
        file = await this.store.traceFilePath(id);
        args.unshift('--output', file);
        if (durationSec !== undefined) {
          args.push('--duration', String(durationSec));
          if (session.keepSession) args.push('--keep-session');
        }
        if (input.launch) args.push('--launch');
        cliStartedAt = this.now();
        await command(session, 'start', args, options.signal);
        if (options.signal.aborted) throw new PerfettoError('capture_failed', 'Trace start aborted.');
      } else {
        const configBytes = encodeTraceConfig({ packageName: input.packageName, durationMs }, this.protosDir);
        const { stdout, stderr } = await this.runPerfettoWithStdin(
          input.serial,
          `perfetto -c - --background -o ${DEVICE_TRACE_PATH}`,
          configBytes,
          PERFETTO_START_TIMEOUT_MS,
          // Wait for the adb PID even on shutdown so the cleanup below can stop it.
          signal,
        );

        const resultPid = parseFirstPositiveInt(stdout);
        if (resultPid === null) {
          if (looksLikeTracedDisconnected(stderr)) {
            throw tracedDisabledError(input.serial, 'stopped');
          }
          const detail = stderr.trim() || stdout.trim() || 'no PID returned';
          throw new PerfettoError('capture_failed', `Failed to start perfetto on ${input.serial}: ${detail}`);
        }

        perfettoPid = resultPid;
        // If close() or abortCaptureOn() fired while perfetto was starting, immediately clean up that PID!
        if (this.closed || reservation.abortRequested) {
          const cleanupPromise = this.forceStopAndCleanup(
            input.serial,
            perfettoPid,
            probe.apiSupport,
          ).finally(() => {
            if (this.slotsBySerial.get(input.serial)?.kind === 'cleaning') {
              this.slotsBySerial.delete(input.serial);
            }
          });
          this.slotsBySerial.set(input.serial, {
            kind: 'cleaning',
            serial: input.serial,
            cleanupPromise,
          });
          reservation.resolveSettled();
          await cleanupPromise;
          throw new PerfettoError('capture_failed', `System trace start aborted on ${input.serial}.`);
        }
      }
      const state: ActiveCaptureState = {
        kind: 'active',
        ...(session && file
          ? { cli: { session, file, controller: reservation.controller, cliStartedAt, durationSec } }
          : {}),
        id,
        serial: input.serial,
        packageName: input.packageName,
        pid: input.launch ? null : (input.pid ?? null),
        perfettoPid,
        apiLevel: probe.apiLevel,
        apiSupport: probe.apiSupport,
        startedAt: session ? cliStartedAt : this.now(),
        durationCapMs: durationMs,
        state: 'recording',
        stoppingPromise: null,
        autoStopTimer: null,
      };

      // Safety timer: if nobody calls stopCapture before duration_ms finishes, finalize automatically.
      state.autoStopTimer = setTimeout(() => {
        if (this.slotsBySerial.get(input.serial) !== state || state.stoppingPromise) return;
        void this.stopCapture(input.serial).catch((error: unknown) => {
          log.warn(`Auto-finalizing system trace on ${input.serial} failed: ${errorMessage(error)}`);
        });
      }, durationMs + 2_000);
      state.autoStopTimer.unref?.();

      this.slotsBySerial.set(input.serial, state);
      reservation.resolveSettled();
      return this.toActiveInfo(state);
    } catch (error) {
      if (session) await terminate(session);
      if (file) await rm(file, { force: true }).catch(() => undefined);
      if (this.slotsBySerial.get(input.serial) === reservation) {
        this.slotsBySerial.delete(input.serial);
      }
      reservation.resolveSettled();
      if (session && !(error instanceof PerfettoError))
        throw new PerfettoError('capture_failed', 'Unable to start Android CLI trace.');
      throw error;
    }
  }

  /** A prepared session has no recording to finalize. Cancel it under the cleanup reservation. */
  async stopOrCancel(
    serial: string,
    options: { signal?: AbortSignal; keepSession?: boolean | undefined } = {},
  ) {
    if (this.slotsBySerial.get(serial)?.kind !== 'prepared') return this.stopCapture(serial, options);
    await this.abortCaptureOn(serial);
    return null;
  }

  /**
   * Stops the active Perfetto capture on `serial`, waits for `/proc/<pid>` to exit, verifies size,
   * pulls the fixed trace file, cleans up (delete on API 30+, shrink on API 29), stores, and parses
   * if `trace_processor_shell` is already available (never downloads).
   */
  async stopCapture(
    serial: string,
    options: { signal?: AbortSignal; keepSession?: boolean | undefined } = {},
  ): Promise<StoredSystemTrace> {
    if (!isValidSerial(serial)) throw new PerfettoError('capture_failed', 'Invalid adb serial.');
    const slot = this.slotsBySerial.get(serial);
    if (!slot || slot.kind !== 'active') {
      throw new PerfettoError('no_active_capture', `No active system trace capture on ${serial}.`, {
        serial,
      });
    }
    if (slot.stoppingPromise) return slot.stoppingPromise;

    if (slot.autoStopTimer) {
      clearTimeout(slot.autoStopTimer);
      slot.autoStopTimer = null;
    }
    slot.state = 'stopping';
    const work = slot.cli
      ? this.finalizeCli(slot, slot.cli, options.keepSession ?? slot.cli.session.keepSession, options.signal)
      : this.finalizeCapture(slot, options.signal);
    slot.stoppingPromise = work.finally(() => {
      if (this.slotsBySerial.get(serial) === slot) {
        this.slotsBySerial.delete(serial);
      }
    });
    return slot.stoppingPromise;
  }

  /**
   * Runs a bounded capture window for `durationMs` (waiting for the window or early stop) and returns
   * the completed capture record. Aborting cancels the capture and cleans up the device cleanly.
   */
  async captureForDuration(
    input: StartCaptureInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<StoredSystemTrace> {
    const durationMs = validateCaptureDurationMs(input.durationMs);
    const active = await this.startCapture({ ...input, durationMs }, options);
    try {
      await sleep(durationMs, options.signal);
    } catch (error) {
      if (this.activeCapture(active.serial)?.id === active.id) await this.abortCaptureOn(active.serial);
      throw error;
    }
    if (this.activeCapture(active.serial)?.id !== active.id) {
      const stored = this.getCapture(active.id);
      if (stored) return stored;
      throw new PerfettoError('no_active_capture', 'Capture ended before the requested duration.');
    }
    return this.stopCapture(active.serial, options);
  }

  /**
   * Best-effort abort and device cleanup for `serial` (called on `stop_session` and emulator shutdown).
   * Keeps a `'cleaning'` reservation in `slotsBySerial` until device cleanup completes so a subsequent
   * start on the same device cannot race with `rm -f` or the API 29 shrink trace.
   */
  async abortCaptureOn(serial: string): Promise<void> {
    const slot = this.slotsBySerial.get(serial);
    if (!slot) return;

    if (slot.kind === 'starting') {
      slot.abortRequested = true;
      slot.controller.abort();
      await slot.settled;
      const after = this.slotsBySerial.get(serial);
      if (after && after !== slot) {
        await this.abortCaptureOn(serial);
      }
      return;
    }

    if (slot.kind === 'cleaning') {
      await slot.cleanupPromise;
      return;
    }

    if (slot.kind === 'prepared') {
      const cleanupPromise = terminate(slot.session).finally(() => {
        this.slotsBySerial.delete(serial);
      });
      this.slotsBySerial.set(serial, { kind: 'cleaning', serial, cleanupPromise });
      return cleanupPromise;
    }
    slot.cli?.controller.abort();
    if (slot.autoStopTimer) clearTimeout(slot.autoStopTimer);
    if (slot.stoppingPromise) {
      await slot.stoppingPromise.catch(() => undefined);
      return;
    }

    const cleanupPromise = (
      slot.cli
        ? Promise.all([
            terminate(slot.cli.session),
            rm(slot.cli.file, { force: true }).catch(() => undefined),
          ]).then(() => undefined)
        : this.forceStopAndCleanup(serial, slot.perfettoPid, slot.apiSupport)
    ).finally(() => {
      const current = this.slotsBySerial.get(serial);
      if (current?.kind === 'cleaning' && current.cleanupPromise === cleanupPromise) {
        this.slotsBySerial.delete(serial);
      }
    });
    this.slotsBySerial.set(serial, {
      kind: 'cleaning',
      serial,
      cleanupPromise,
    });
    await cleanupPromise;
  }

  /**
   * Aborts any active capture on the session's device when a new profiling session starts on that device.
   * Leaves captures on other devices and already-stored traces intact (bounded by SystemTraceStore caps).
   */
  async onSessionStarted(serial: string | null): Promise<void> {
    if (serial) await this.abortCaptureOn(serial);
  }

  /** Stops and cleans up any active capture when a profiling session stops. */
  async onSessionStopped(serial: string | null): Promise<void> {
    if (serial) await this.abortCaptureOn(serial);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slotsBySerial.keys()].map((serial) => this.abortCaptureOn(serial)));
    await this.store.close();
  }

  private async finalizeCli(
    active: ActiveCaptureState,
    cli: NonNullable<ActiveCaptureState['cli']>,
    keep: boolean,
    caller?: AbortSignal,
  ) {
    const { session, file, controller } = cli;
    const startedKept = session.keepSession;
    // A failed stop can itself leave a partial pull. Only accept output already present at expiry.
    const expired = cli.durationSec !== undefined && this.now() - cli.cliStartedAt >= cli.durationSec * 1000;
    const completedBytes = expired
      ? await stat(file).then(
          (info) => (info.isFile() ? info.size : 0),
          () => 0,
        )
      : 0;
    session.keepSession = keep;
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    try {
      try {
        await command(session, 'stop', keep ? ['--keep-session'] : [], signal);
      } catch (error) {
        // A --duration recording may already have auto-stopped and pulled its output.
        if (
          (keep && !startedKept) ||
          signal.aborted ||
          !completedBytes ||
          (await stat(file)).size !== completedBytes
        )
          throw error;
        if (!keep) await terminate(session);
      }
      const info = await stat(file);
      if (!info.isFile() || !info.size || signal.aborted)
        throw new PerfettoError('capture_failed', 'Android CLI produced no valid trace.');
      if (info.size > this.maxTraceBytes)
        throw new PerfettoError('trace_too_large', 'Android CLI trace exceeds the size limit.');
      const record = await this.finish(active, file, info.size, this.now(), 'android-cli', signal);
      if (keep && !signal.aborted && !this.closed)
        this.slotsBySerial.set(active.serial, { kind: 'prepared', serial: active.serial, session });
      else if (keep || signal.aborted) await terminate(session);
      return record;
    } catch (error) {
      await terminate(session);
      await rm(file, { force: true }).catch(() => undefined);
      if (error instanceof PerfettoError) throw error;
      throw new PerfettoError('capture_failed', 'Unable to store Android CLI trace.');
    }
  }

  private async finalizeCapture(
    active: ActiveCaptureState,
    signal?: AbortSignal,
  ): Promise<StoredSystemTrace> {
    const { serial, perfettoPid } = active;
    // 1. Always signal perfetto to stop WITHOUT passing caller's AbortSignal so a cancelled request
    //    never leaves an untracked perfetto process recording on the device.
    await adbShell(this.adb, serial, `kill -TERM ${perfettoPid}`, {
      timeoutMs: ADB_PROP_TIMEOUT_MS,
    }).catch(() => undefined);

    // 2. Wait for `/proc/<pid>` to disappear BEFORE pulling (ADR 0005: pulling earlier gets 0 bytes).
    //    On caller abort, transient adb error, or timeout, run emergency kill + device cleanup before
    //    releasing the serial reservation so nothing stays running or uncleaned.
    let exited: boolean;
    try {
      exited = await this.waitForProcessExit(serial, perfettoPid, this.stopExitTimeoutMs, signal);
    } catch (error) {
      await this.forceStopAndCleanup(serial, perfettoPid, active.apiSupport);
      throw error;
    }
    if (!exited) {
      await this.forceStopAndCleanup(serial, perfettoPid, active.apiSupport, { skipTerm: true });
      throw new PerfettoError(
        'capture_failed',
        `Perfetto process ${perfettoPid} on ${serial} did not exit within ${this.stopExitTimeoutMs} ms.`,
      );
    }

    const stoppedAt = this.now();

    // 3. Check on-device file size before pulling.
    const remoteSize = await this.readRemoteFileSize(serial, signal);
    if (signal?.aborted) {
      await this.cleanupDeviceTraceFile(serial, active.apiSupport);
      throw new PerfettoError('capture_failed', `System trace stop aborted on ${serial}.`);
    }
    if (remoteSize === null || remoteSize === 0) {
      await this.cleanupDeviceTraceFile(serial, active.apiSupport);
      throw new PerfettoError(
        'capture_failed',
        `Perfetto exited on ${serial}, but ${DEVICE_TRACE_PATH} was empty (0 bytes).`,
      );
    }
    if (remoteSize > this.maxTraceBytes) {
      await this.cleanupDeviceTraceFile(serial, active.apiSupport);
      throw new PerfettoError(
        'trace_too_large',
        `Captured trace on ${serial} is ${remoteSize} bytes, exceeding the ${this.maxTraceBytes}-byte cap.`,
        { sizeBytes: remoteSize, maxTraceBytes: this.maxTraceBytes },
      );
    }

    // 4. Pull the trace into SystemTraceStore's private temp dir.
    const localPath = await this.store.traceFilePath(active.id).catch(async () => {
      await this.cleanupDeviceTraceFile(serial, active.apiSupport);
      throw new PerfettoError('capture_failed', 'Unable to stage trace.');
    });
    let pulledBytes: number;
    try {
      await this.adb.exec(['-s', serial, 'pull', DEVICE_TRACE_PATH, localPath], {
        timeoutMs: PERFETTO_PULL_TIMEOUT_MS,
        signal,
      });
      const localStat = await stat(localPath);
      pulledBytes = localStat.size;
      if (pulledBytes === 0) {
        throw new PerfettoError('capture_failed', `Pulled trace file from ${serial} is empty (0 bytes).`);
      }
      if (pulledBytes > this.maxTraceBytes) {
        throw new PerfettoError(
          'trace_too_large',
          `Pulled trace file from ${serial} is ${pulledBytes} bytes, exceeding the ${this.maxTraceBytes}-byte cap.`,
          { sizeBytes: pulledBytes, maxTraceBytes: this.maxTraceBytes },
        );
      }
    } catch (error) {
      await rm(localPath, { force: true }).catch(() => undefined);
      await this.cleanupDeviceTraceFile(serial, active.apiSupport);
      if (error instanceof PerfettoError) throw error;
      throw new PerfettoError('capture_failed', `Failed to pull Perfetto trace from ${serial}.`);
    }

    // 5. Clean up the fixed on-device trace file (delete on API 30+, shrink on API 29).
    const deviceCleanup = await this.cleanupDeviceTraceFile(serial, active.apiSupport);

    return this.finish(active, localPath, pulledBytes, stoppedAt, deviceCleanup, signal);
  }

  private async finish(
    active: ActiveCaptureState,
    localPath: string,
    pulledBytes: number,
    stoppedAt: number,
    deviceCleanup: DeviceCleanupStatus,
    signal?: AbortSignal,
  ) {
    const { serial } = active;
    // 6. Parse if trace_processor_shell is already available (NEVER download silently).
    const record: StoredSystemTrace = {
      id: active.id,
      engine: active.cli ? 'android-cli' : 'adb',
      serial,
      packageName: active.packageName,
      pid: active.pid,
      apiLevel: active.apiLevel,
      apiSupport: active.apiSupport,
      startedAt: active.startedAt,
      stoppedAt,
      durationCapMs: active.durationCapMs,
      sizeBytes: pulledBytes,
      filePath: localPath,
      deviceCleanup,
      parseStatus: 'trace_processor_unconfirmed',
      parsed: null,
    };

    try {
      const resolution = await this.resolver.resolveForExecution();
      if (resolution.status === 'ready') {
        record.parsed = await runTraceProcessorQueries({
          binaryPath: resolution.path,
          tracePath: localPath,
          packageName: active.packageName,
          pid: active.pid,
          apiLevel: active.apiLevel,
          maxTraceBytes: this.maxTraceBytes,
          ...(signal ? { signal } : {}),
          ...(this.spawnTraceProcessor ? { spawnProcess: this.spawnTraceProcessor } : {}),
        });
        record.parseStatus = 'parsed';
      } else if (resolution.status === 'confirmation_required') {
        record.parseStatus = 'trace_processor_unconfirmed';
      } else if (resolution.status === 'invalid_override') {
        record.parseStatus = 'trace_processor_unavailable';
        record.parseError = resolution.error;
      } else {
        record.parseStatus = 'trace_processor_unavailable';
      }
    } catch (error) {
      record.parseStatus = 'parse_failed';
      record.parseError = errorMessage(error);
    }

    return this.store.add(record).catch((error) => {
      if (error instanceof PerfettoError) throw error;
      throw new PerfettoError('capture_failed', 'Unable to persist trace.');
    });
  }

  private async parseSingleCapture(
    capture: StoredSystemTrace,
    binaryPath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const existing = this.parsingById.get(capture.id);
    if (existing) return existing;

    const work = (async () => {
      if (capture.parseStatus === 'parsed') return false;
      try {
        capture.parsed = await runTraceProcessorQueries({
          binaryPath,
          tracePath: capture.filePath,
          packageName: capture.packageName,
          pid: capture.pid,
          apiLevel: capture.apiLevel,
          maxTraceBytes: this.maxTraceBytes,
          ...(signal ? { signal } : {}),
          ...(this.spawnTraceProcessor ? { spawnProcess: this.spawnTraceProcessor } : {}),
        });
        capture.parseStatus = 'parsed';
        delete capture.parseError;
        return true;
      } catch (error) {
        capture.parseStatus = 'parse_failed';
        capture.parseError = errorMessage(error);
        return false;
      }
    })().finally(() => {
      this.parsingById.delete(capture.id);
    });

    this.parsingById.set(capture.id, work);
    return work;
  }

  /**
   * Uncancellable best-effort termination + device trace cleanup used on abort, stop failure, or shutdown.
   * Sends TERM (unless skipped), escalates to KILL if still alive, then deletes/shrinks the trace file.
   */
  private async forceStopAndCleanup(
    serial: string,
    perfettoPid: number,
    apiSupport: PerfettoApiSupport,
    options: { skipTerm?: boolean } = {},
  ): Promise<void> {
    try {
      let gone = false;
      if (!options.skipTerm) {
        await adbShell(this.adb, serial, `kill -TERM ${perfettoPid}`, {
          timeoutMs: ADB_PROP_TIMEOUT_MS,
        }).catch(() => undefined);
        gone = await this.waitForProcessExit(
          serial,
          perfettoPid,
          Math.min(PERFETTO_ABORT_TERM_WAIT_MS, this.stopExitTimeoutMs),
        ).catch(() => false);
      }
      if (!gone) {
        await adbShell(this.adb, serial, `kill -KILL ${perfettoPid}`, {
          timeoutMs: ADB_PROP_TIMEOUT_MS,
        }).catch(() => undefined);
        await this.waitForProcessExit(
          serial,
          perfettoPid,
          Math.min(PERFETTO_ABORT_KILL_WAIT_MS, this.stopExitTimeoutMs),
        ).catch(() => false);
      }
      await this.cleanupDeviceTraceFile(serial, apiSupport);
    } catch (error) {
      log.warn(`Cleanup of Perfetto capture on ${serial} failed: ${errorMessage(error)}`);
    }
  }

  private async waitForProcessExit(
    serial: string,
    pid: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = (
        await adbShell(this.adb, serial, `[ -d /proc/${pid} ] && echo alive || echo gone`, {
          timeoutMs: ADB_PROP_TIMEOUT_MS,
          signal,
        })
      ).trim();
      if (state === 'gone') return true;
      if (Date.now() >= deadline) return false;
      await sleep(this.stopPollMs, signal);
    }
  }

  private async readRemoteFileSize(serial: string, signal?: AbortSignal): Promise<number | null> {
    try {
      const raw = await adbShell(this.adb, serial, `wc -c < ${DEVICE_TRACE_PATH}`, {
        timeoutMs: ADB_PROP_TIMEOUT_MS,
        signal,
      });
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
      return null;
    } catch {
      return null;
    }
  }

  /**
   * On API 30+, deletes `/data/misc/perfetto-traces/lionscope.pftrace`.
   * On API 29 (or if `rm` is denied by SELinux), overwrites it with a minimal ~0.1 s trace so the
   * single fixed file stays tiny.
   */
  private async cleanupDeviceTraceFile(
    serial: string,
    apiSupport: PerfettoApiSupport,
  ): Promise<DeviceCleanupStatus> {
    if (apiSupport.canDeleteTraceFile) {
      try {
        await adbShell(this.adb, serial, `rm -f ${DEVICE_TRACE_PATH}`, {
          timeoutMs: ADB_PROP_TIMEOUT_MS,
        });
        return 'deleted';
      } catch (error) {
        log.warn(
          `Could not delete ${DEVICE_TRACE_PATH} on ${serial} (${errorMessage(error)}); shrinking instead`,
        );
      }
    }
    try {
      const shrinkBytes = encodeMinimalShrinkTraceConfig(this.protosDir);
      await this.runPerfettoWithStdin(
        serial,
        `perfetto -c - -o ${DEVICE_TRACE_PATH}`,
        shrinkBytes,
        PERFETTO_SHRINK_TIMEOUT_MS,
      );
      return 'shrunk';
    } catch (error) {
      log.warn(`Could not shrink ${DEVICE_TRACE_PATH} on ${serial}: ${errorMessage(error)}`);
      return 'failed';
    }
  }

  private runPerfettoWithStdin(
    serial: string,
    shellCommand: string,
    stdinBytes: Uint8Array,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      // `-T` disables PTY allocation and `-e none` disables the `~` escape char so binary protobuf stdin is never mangled.
      const child = this.adb.spawn(['-s', serial, 'shell', '-T', '-e', 'none', shellCommand]);
      let stdout = '';
      let stderr = '';
      let exitCode: number | null | undefined;
      let stdoutEnded = !child.stdout;
      let stderrEnded = !child.stderr;
      let settled = false;

      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) {
          child.kill();
          reject(error);
        } else {
          resolve({ stdout, stderr });
        }
      };

      const maybeDone = () => {
        if (!stdoutEnded || !stderrEnded || exitCode === undefined) return;
        if (exitCode === 0) {
          finish(null);
        } else {
          if (looksLikeTracedDisconnected(stderr)) {
            finish(tracedDisabledError(serial, 'stopped'));
            return;
          }
          const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
          finish(
            new PerfettoError('capture_failed', `perfetto failed on ${serial}: ${detail.slice(0, 500)}`),
          );
        }
      };

      const timer = setTimeout(
        () => finish(new PerfettoError('capture_failed', `perfetto command timed out on ${serial}`)),
        timeoutMs,
      );
      const onAbort = () =>
        finish(new PerfettoError('capture_failed', `perfetto command aborted on ${serial}`));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout = (stdout + chunk).slice(-4096);
      });
      child.stdout?.on('end', () => {
        stdoutEnded = true;
        maybeDone();
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      child.stderr?.on('end', () => {
        stderrEnded = true;
        maybeDone();
      });
      child.on('exit', (code) => {
        exitCode = code;
        maybeDone();
      });
      child.on('error', (error) => finish(error));

      if (child.stdin) {
        child.stdin.on('error', () => undefined);
        child.stdin.end(Buffer.from(stdinBytes));
      }
    });
  }

  private toActiveInfo(active: ActiveCaptureState): ActiveCaptureInfo {
    return {
      id: active.id,
      engine: active.cli ? 'android-cli' : 'adb',
      serial: active.serial,
      packageName: active.packageName,
      pid: active.pid,
      perfettoPid: active.perfettoPid,
      apiLevel: active.apiLevel,
      apiSupport: active.apiSupport,
      startedAt: active.startedAt,
      durationCapMs: active.durationCapMs,
      state: active.state,
    };
  }
}
