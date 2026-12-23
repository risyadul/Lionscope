/**
 * Lionscope wire contract: constants, identifier rules and message types.
 *
 * Dependency-free on purpose so the dashboard can import it without bundling zod (zod probes
 * `new Function` at load time, which a strict CSP reports as a violation). Runtime validation of
 * dashboard → server messages lives in `./index.ts`.
 */

import {
  isAdbMdnsTransportSerial,
  isAdbTransportSerial,
  isReservedTransportHostPort,
  parseWirelessAddress,
} from './wireless.ts';
import type { DeviceTransport } from './wireless.ts';

export * from './wireless.ts';

/** Dashboard ↔ server. They ship together; a cached dashboard of another version shows a mismatch banner. */
export const PROTOCOL_VERSION = 16;

/** WebSocket path on the dashboard HTTP server. */
export const WS_PATH = '/ws';
export const DEFAULT_DASHBOARD_PORT = 8701;
/** Reserved for the in-app SDK gateway (Phase 2). */
export const DEFAULT_DEVICE_GATEWAY_PORT = 8700;

// ---------------------------------------------------------------------------
// Identifiers (validated because they end up in adb arguments / device shell commands)
// ---------------------------------------------------------------------------

/** Maximum accepted length for any adb serial (covers 253-char RFC 1123 hostname + `:65535`). */
export const MAX_SERIAL_LENGTH = 260;
/** adb serials: `emulator-5554`, `R58M123ABC`, `192.168.1.5:5555`, `[fd00::1]:5555`, `[::ffff:192.168.1.20]:5555`, `vsock:2:5555`, `adb-R58M._adb-tls-connect._tcp`. */
export const SERIAL_PATTERN =
  /^(?:\[[0-9A-Fa-f:.]{2,45}\]:[1-9]\d{0,4}|[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127})$/;
/** Android application id (at least two segments, Java identifier rules). */
export const PACKAGE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

export function isValidSerial(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SERIAL_LENGTH || value.startsWith('-')) return false;
  if (value.startsWith('[')) {
    return parseWirelessAddress(value).ok;
  }
  if (value.includes(':')) {
    return (
      parseWirelessAddress(value).ok || isAdbTransportSerial(value) || isReservedTransportHostPort(value)
    );
  }
  if (isAdbMdnsTransportSerial(value)) return true;
  return value.length <= 128 && SERIAL_PATTERN.test(value);
}

export function isValidPackageName(value: string): boolean {
  return value.length <= 255 && PACKAGE_NAME_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// Domain models
// ---------------------------------------------------------------------------

export type DeviceState = 'device' | 'offline' | 'unauthorized' | 'unknown';

export interface DeviceInfo {
  serial: string;
  state: DeviceState;
  model?: string;
  product?: string;
  transportId?: string;
  transport?: DeviceTransport;
}

export interface AppInfo {
  packageName: string;
  /** PID when the app process is running, otherwise null. */
  pid: number | null;
  thirdParty: boolean;
}

/** All timestamps are epoch milliseconds (laptop clock unless stated otherwise). */
export interface CpuSample {
  ts: number;
  /** App CPU usage normalized to all cores (0–100). */
  percent: number;
  /** App CPU usage relative to one core (can exceed 100 on multi-core). */
  percentSingleCore: number;
  threads: number;
}

export interface MemorySample {
  ts: number;
  totalPssKb: number;
  javaHeapKb: number;
  nativeHeapKb: number;
  codeKb: number;
  stackKb: number;
  graphicsKb: number;
  privateOtherKb: number;
  systemKb: number;
}

export interface FrameSample {
  ts: number;
  /** Valid frames (Flags = 0) rendered since the previous sample. */
  frameCount: number;
  /**
   * Frames that missed their deadline (FrameCompleted > FrameDeadline, API 31+), matching Android's own
   * jank accounting. Below API 31 there is no deadline column, so this equals `slowCount`.
   */
  jankCount: number;
  /** Frames slower than one vsync interval (duration > frameIntervalMs). Always ≥ jankCount on API 31+. */
  slowCount: number;
  /** frameCount / elapsed seconds since previous sample. */
  fps: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Vsync period: FrameInterval (API 31+), else inferred from IntendedVsync gaps, else 16.67 ms. */
  frameIntervalMs: number;
  /** Where frameIntervalMs came from; 'default' means no evidence yet (treat high-refresh numbers with care). */
  frameIntervalSource: 'reported' | 'inferred' | 'default';
  /** Individual frame durations (ms), capped to the most recent MAX_FRAME_DURATIONS. */
  durationsMs: number[];
  /** Where the frames came from; absent on samples from older servers (= 'gfxinfo'). */
  source?: FrameSource;
}

/** `gfxinfo` = adb `dumpsys gfxinfo` polling; `sdk` = FrameMetrics streamed by the in-app SDK. */
export type FrameSource = 'gfxinfo' | 'sdk';

export const MAX_FRAME_DURATIONS = 240;

export type LogLevel = 'V' | 'D' | 'I' | 'W' | 'E' | 'F';

export interface LogEntry {
  /**
   * Epoch ms on the laptop clock: the device timestamp from `logcat -v epoch`, shifted by the
   * device↔laptop clock offset measured at session start, so logs line up with the charts.
   */
  ts: number;
  pid: number;
  tid: number;
  level: LogLevel;
  tag: string;
  message: string;
}

/**
 * `transaction_too_large` (0.12.0): a binder call of the app failed as too large (TransactionFailure), from logcat, with
 * or without the SDK. `saved_state` (0.12.0): the SDK measured an Activity saved state of LARGE_SAVED_STATE_BYTES or
 * more (SavedStateSample); `detail` names it. `startup_ttid` / `startup_ttfd`: app startup milestones (TTID / TTFD).
 */
export type TimelineEventKind =
  | 'process_start'
  | 'process_restart'
  | 'process_died'
  | 'transaction_too_large'
  | 'saved_state'
  | 'startup_ttid'
  | 'startup_ttfd';

export interface TimelineEvent {
  ts: number;
  kind: TimelineEventKind;
  pid: number | null;
  /** Producer of the event; absent = 'adb'. */
  source?: 'adb' | 'sdk';
  /** Optional human-readable detail shown with the marker. */
  detail?: string;
  /** Session-local startup run id for `startup_ttid` / `startup_ttfd` markers (used to upsert on enrichment). */
  startupRunId?: number;
}

export type SessionStatus = 'idle' | 'waiting_for_process' | 'running' | 'error';

export interface SdkStatus {
  /** Session-local SDK connection generation, including replacements without an observable disconnect. */
  linkGeneration?: number;
  /** An SDK connection for the session's app is live. */
  connected: boolean;
  sdkVersion: string | null;
  processName: string | null;
  apiLevel: number | null;
  /** SDK frames are flowing, so the gfxinfo poller is paused. */
  framesActive: boolean;
  /** Negotiated device protocol version of the live link (null when not connected); absent on older servers. */
  protocolVersion?: number | null;
  /** SDK options for this session (applied to protocol ≥ 2 links); absent on older servers. */
  options?: SdkOptions;
  /**
   * 0.7.0. Network capture on the live link: `active` (a v7 session link whose welcome carries the link proof, see
   * LINK_KEY_RECEIVER), `needs_sdk` (the SDK is older than device protocol v7), `unverified` (the link key could not
   * be handed to the app, so the SDK keeps capture and mocks off). Null or absent while not connected.
   */
  network?: SdkNetworkState | null;
}

export type SdkNetworkState = 'active' | 'needs_sdk' | 'unverified';

/** Per-session SDK options, set from the dashboard (`setSdkOptions`) and pushed to the SDK as `config`. */
export interface SdkOptions {
  /** Main-thread watchdog threshold: a block at least this long is reported as a stall. One of STALL_THRESHOLDS_MS. */
  stallThresholdMs: number;
  /** StrictMode thread/VM violation reporting (off by default; it changes the app's StrictMode policies). */
  strictMode: boolean;
  /**
   * Layout inflation timing (0.4.0, on by default; Android 10+ only). Turning it off stops recording; the SDK's
   * LayoutInflater factory stays installed on Activities created while it was on (it can't be removed).
   * Absent on older servers / SDK links below device protocol 3 (read as true).
   */
  inflateTracking: boolean;
  /**
   * 0.9.0. RxJava 2 hooks (on by default; device protocol 9): a chained `RxJavaPlugins` schedule handler and
   * subscribe hooks name the Rx chain and the line that subscribed it for each stall (StallRx). Absent on older
   * servers (read as true); the SDK runs them only on a v9 session link with RxJava 2 in the app.
   */
  rxTracking: boolean;
  /**
   * 0.12.0. Saved-state profiling (on by default; device protocol 10): the SDK measures each Activity's complete saved
   * state (SavedStateSample). Absent on older servers (read as true); runs only on a v10 session link.
   */
  savedStateTracking: boolean;
}

export const STALL_THRESHOLDS_MS = [100, 150, 250, 500, 1000] as const;
export const DEFAULT_SDK_OPTIONS: SdkOptions = {
  stallThresholdMs: 150,
  strictMode: false,
  inflateTracking: true,
  rxTracking: true,
  savedStateTracking: true,
};

export interface SessionState {
  status: SessionStatus;
  serial: string | null;
  packageName: string | null;
  pid: number | null;
  startedAt: number | null;
  error?: string;
  /** Present once a session exists; absent on older servers. */
  sdk?: SdkStatus;
}

/** `destination`: a navigation-compose destination tracked with `Lionscope.trackNavigation` (device protocol v6). */
export type ScreenKind = 'activity' | 'fragment' | 'dialog' | 'destination';

export interface ScreenRef {
  /**
   * Display name: the app's own screen alias (e.g. `ScreenName.getScreen().value`) or the simple class name; for a
   * navigation destination its route pattern (`product/{id}`) or, for a type-safe route, its class's simple name.
   */
  name: string;
  /** Fully-qualified class name of the Activity / Fragment; a destination's whole route pattern. */
  className: string;
  kind: ScreenKind;
}

/** A period during which `screen` was the top screen (laptop clock). `end` is null while still on top. */
export interface ScreenSpan {
  start: number;
  end: number | null;
  /** null = app in background / no screen. */
  screen: ScreenRef | null;
}

export const FRAME_STAGES = [
  'input',
  'animation',
  'layout',
  'draw',
  'sync',
  'command',
  'swap',
  'delay',
  'gpu',
] as const;
export type FrameStage = (typeof FRAME_STAGES)[number];

/** SDK FrameMetrics aggregated per 500 ms bucket (laptop clock). */
export interface FrameBreakdownSample {
  ts: number;
  /** `ScreenRef.name` that was on top at the end of the bucket. */
  screen: string | null;
  frameCount: number;
  jankCount: number;
  slowCount: number;
  /** Mean milliseconds per stage across the bucket's frames (`gpu` = 0 below API 31). */
  meanStageMs: Record<FrameStage, number>;
  p90TotalMs: number;
  maxTotalMs: number;
  frameIntervalMs: number;
}

/** One stack frame as captured on the device (`StackTraceElement`). */
export interface StackFrame {
  className: string;
  method: string;
  /** Source file name (e.g. `HomeViewModel.kt`), null when unknown. */
  file: string | null;
  /** Line number; null when unknown; -2 for native methods (as in `StackTraceElement`). */
  line: number | null;
  /** The frame belongs to the app (same ownership rule as screens: Activity / applicationId package root). */
  inApp: boolean;
}

/** Max frames per captured stack (innermost first); longer stacks are cut and flagged `truncated`. */
export const MAX_STACK_FRAMES = 64;

/** `stall.outerFrames` keeps at most this many of the stack's outermost frames (device protocol 9). */
export const MAX_OUTER_FRAMES = 16;
/** `StallRx.subscribedAt` keeps at most this many frames of the subscribe call's stack. */
export const MAX_RX_SITE_FRAMES = 8;
/** Longest `StallRx.task` / `consumer` class name and `stall.coroutine` text. */
export const MAX_ORIGIN_TEXT_LENGTH = 200;

/**
 * What the SDK's RxJava 2 hooks (SdkOptions.rxTracking) saw on the main thread during a stall (device protocol 9):
 * the Rx task the main-thread scheduler was running, the chain's final consumer and where the chain was subscribed.
 */
export interface StallRx {
  /** Class of the scheduled task, e.g. `io.reactivex.internal.operators.observable.ObservableObserveOn$ObserveOnObserver`. */
  task: string;
  /** Class of the chain's final consumer (the `subscribe` lambda, or the app's own Observer); null when not found. */
  consumer: string | null;
  /**
   * The stack of the `subscribe` call of the chain's `observeOn` (Rx and SDK frames dropped, innermost first, at most
   * MAX_RX_SITE_FRAMES); empty when it was not captured (subscribed before the session, or over the capture rate).
   */
  subscribedAt: StackFrame[];
}

/** A main-thread block detected by the SDK watchdog (laptop clock). */
export interface StallSample {
  /** Start of the block (when the watchdog's tick was posted). */
  ts: number;
  durationMs: number;
  /** Representative main-thread stack (the most frequent of the samples taken while blocked), innermost first. */
  frames: StackFrame[];
  /** How many stack samples were taken while blocked. */
  samples: number;
  truncated: boolean;
  /** Top screen name when the block started (SDK's view), null if unknown/background. */
  screen: string | null;
  /** A debugger was attached (blocks are likely breakpoints, not app work). */
  debugger: boolean;
  /**
   * 0.9.0. The outermost frames of the sampled stack (innermost first, at most MAX_OUTER_FRAMES), when `frames` was cut
   * before them: they hold the Looper dispatch the work came from. Absent otherwise and from older SDKs.
   */
  outerFrames?: StackFrame[];
  /** 0.9.0. What the SDK's RxJava hooks saw (absent without RxJava, with `rxTracking` off, or outside Rx work). */
  rx?: StallRx;
  /** 0.9.0. The coroutine on the main thread (`name#id`), when the app runs kotlinx.coroutines debug mode. */
  coroutine?: string;
}

export type StrictModePolicy = 'thread' | 'vm';

/** StrictMode violation(s) reported by the SDK, coalesced per stack (laptop clock). */
export interface StrictModeSample {
  ts: number;
  policy: StrictModePolicy;
  /** Violation class simple name, e.g. `DiskReadViolation`, `NetworkViolation`, `LeakedClosableViolation`. */
  violation: string;
  message: string | null;
  frames: StackFrame[];
  /** Occurrences of this violation+stack coalesced into this sample. */
  count: number;
  screen: string | null;
}

// ---------------------------------------------------------------------------
// Layouts (0.4.0): XML inflation timing and view trees, measured by the SDK
// ---------------------------------------------------------------------------

/**
 * Layout inflations coalesced per (layout, screen, nested) over one SDK flush window (usually ≤ 1 s; windows held
 * at cold start or deferred by the SDK's line budget can span up to 10 s), laptop clock. One inflation = one
 * `LayoutInflater.inflate` of `layout` on the main thread, measured from the first view's creation to the end of
 * the last one (a lower bound: parser setup is not included). A layout inflated inside another one's inflation
 * (an `<include>`, or a compound view's own layout) is reported with `nested: true`; its time and views are also
 * part of the enclosing layout's, so per-screen totals add up `nested: false` samples only.
 */
export interface InflateSample {
  /** Start of the slowest inflation in the window (timeline markers use `ts` + `maxMs`). */
  ts: number;
  /** Layout resource entry name, e.g. `fragment_home`; null when the SDK could not resolve it. */
  layout: string | null;
  /** Fallback label when `layout` is null: `<FirstViewSimpleClassName>:<xml line>` (ASCII), else null. */
  label: string | null;
  /** The layout comes from a library or the framework (`android:` package or a known library prefix like `abc_`). */
  library: boolean;
  /** Inflated inside another layout's inflation (its time and views are already counted in that one). */
  nested: boolean;
  /** Screen whose view was being created when the layout was inflated, else the top screen; null = unknown. */
  screen: string | null;
  /** Inflations of this layout in the window. */
  count: number;
  totalMs: number;
  maxMs: number;
  /** Views created by the slowest inflation (including views of nested includes). */
  views: number;
}

/** Inflations at least this long are drawn as markers on the Main thread lane. */
export const SLOW_INFLATE_MS = 16;

/** One step of `ViewTreeSample.deepestPath`, root first. */
export interface ViewPathNode {
  /** Simple class name, e.g. `ConstraintLayout`. */
  className: string;
  /** View id entry name (`R.id` name without package), null when the view has no id. */
  id: string | null;
}

export const MAX_VIEW_PATH_NODES = 64;
export const MAX_VIEW_TREE_CLASSES = 10;

/** Snapshot of a screen's view hierarchy, taken once per screen visit after its first frame (laptop clock). */
export interface ViewTreeSample {
  ts: number;
  /** Screen on top when the snapshot was taken. */
  screen: string | null;
  /** Window it was taken from: the Activity's simple class name, or `Dialog · <name>` for dialog windows. */
  window: string;
  /** All views in the window's hierarchy, ViewGroups included. */
  views: number;
  viewGroups: number;
  /** Depth of the deepest view (the decor view = 1). */
  maxDepth: number;
  /** The path to the deepest view, root first, at most MAX_VIEW_PATH_NODES (cut at the root end). */
  deepestPath: ViewPathNode[];
  /** Most frequent view classes, at most MAX_VIEW_TREE_CLASSES, most frequent first. */
  topClasses: { className: string; count: number }[];
}

// ---------------------------------------------------------------------------
// Saved state (0.12.0): TransactionTooLargeException from logcat, and the SDK's saved-state attribution
// ---------------------------------------------------------------------------

/**
 * A binder call of the app that failed because its data was too large (TransactionTooLargeException), read from logcat
 * without the SDK: JavaBinder's `!!! FAILED BINDER TRANSACTION !!! (parcel size = N)` line of the app's process, and/or
 * an app crash caused by `android.os.TransactionTooLargeException` (Android 7+ crashes when an Activity's saved state
 * does not fit `activityStopped`; older versions only log). One failure joins the two (same PID within
 * TRANSACTION_FAILURE_JOIN_MS). Laptop clock.
 */
export interface TransactionFailure {
  /** Server-assigned, increasing; a later `transactionFailure` with the same id replaces it (the crash joined). */
  id: number;
  ts: number;
  pid: number;
  /** Bytes of the failed parcel (`parcel size = N`, or `data parcel size N bytes`); null when neither was logged. */
  parcelBytes: number | null;
  /** The JavaBinder line was seen. */
  binderLine: boolean;
  /** The app crashed with it (the crash is in get_crashes). */
  crashed: boolean;
  /** The failed call from the crash stack, e.g. `IActivityManager.activityStopped` (an Activity's saved state); null if unknown. */
  transaction: string | null;
  /** Top screen (SDK) when it failed, null when unknown. */
  screen: string | null;
  /**
   * The SDK's newest saved-state report of this process within TRANSACTION_FAILURE_JOIN_MS of the failure (measured
   * just before the system sent it, so it explains it), null without the SDK or when none came.
   */
  savedState: { ts: number; activity: string; totalBytes: number; instanceId: number | null } | null;
  /**
   * The whole report `savedState` summarises (its keys), kept with the failure for the session, apart from the
   * windowed `savedStates` stream; null without one, or once MAX_FAILURE_REPORT_BYTES (all failures' reports
   * together) dropped it, oldest failure first (the summary stays).
   */
  report: SavedStateSample | null;
}

/** A failure and its crash (and an SDK saved-state report) are joined when this close. */
export const TRANSACTION_FAILURE_JOIN_MS = 3000;
/** The reports kept with the session's failures (TransactionFailure.report) take at most this many bytes as JSON. */
export const MAX_FAILURE_REPORT_BYTES = 1024 * 1024;
/** Saved states from this size on get a timeline marker (and the SDK's per-key breakdown). */
export const LARGE_SAVED_STATE_BYTES = 64 * 1024;

/** What a SavedStateEntry is: a nested Bundle, a Fragment's saved state, or a plain value. */
export type SavedStateEntryKind = 'bundle' | 'fragment' | 'value';

/** One key of a saved state and the bytes it takes when parceled (key and value, nested content included). */
export interface SavedStateEntry {
  /** Keys from the Activity's bundle down, at most MAX_SAVED_STATE_DEPTH (`fragment_<who>` for a Fragment's state). */
  path: string[];
  bytes: number;
  kind: SavedStateEntryKind;
  /** The Fragment class whose state holds it (or that it is, kind `fragment`), when the SDK could tell. */
  fragment: string | null;
  /** The value's class (`byte[]`, `android.os.Bundle`); never the value. */
  valueClass: string | null;
}

export const MAX_SAVED_STATE_ENTRIES = 30;
/**
 * Path keys per entry at most: fragment 1.4 nests a child fragment's key 9 deep (1.5+: 7). 30 entries of 12 keys of
 * 120 characters stay under MAX_DEVICE_LINE_BYTES.
 */
export const MAX_SAVED_STATE_DEPTH = 12;

/**
 * An Activity's saved state as the SDK measured it once the save was complete (device protocol 10): the size of the
 * bundle the system sends to system_server when the Activity stops, and above LARGE_SAVED_STATE_BYTES its largest keys
 * (recursive, into nested and child Fragments). Laptop clock.
 */
export interface SavedStateSample {
  ts: number;
  /** Fully-qualified Activity class. */
  activity: string;
  /** The app process (SDK hello) the report came from; with `instanceId`, its SavedStateInstance. */
  pid: number;
  /**
   * The SDK's number for the Activity object that saved (SavedStateInstance.id), null from a pre-release v10 SDK
   * that did not send one.
   */
  instanceId: number | null;
  /** The Activity's screen name (alias or simple class name). */
  screen: string | null;
  /** `post_save`: onActivityPostSaveInstanceState (API 29+); `posted`: a main-thread post after the save (API 23-28). */
  hook: 'post_save' | 'posted';
  totalBytes: number;
  /** Main-thread time of the total's Parcel write, and of the breakdown (null: below LARGE_SAVED_STATE_BYTES). */
  measureMs: number;
  breakdownMs: number | null;
  /** Largest first, at most MAX_SAVED_STATE_ENTRIES; empty below LARGE_SAVED_STATE_BYTES. */
  entries: SavedStateEntry[];
  /** More keys than listed, or deeper than MAX_SAVED_STATE_DEPTH. */
  truncated: boolean;
}

/**
 * One Activity object of the app as the SDK numbers them (device protocol 10 `liveActivities`): its `id` counts up
 * per process from 1, so `(pid, id)` is the key. `prevId` links it to the instance it replaced in a configuration
 * change (rotation), whose saves it continues. `live` while the SDK lists it; `closed` once a list of its process left
 * it out (finished, or destroyed while the link was down: `closedAt` is when the server learned it); `process_ended`
 * once its process is gone or replaced. Laptop clock.
 */
export interface SavedStateInstance {
  pid: number;
  id: number;
  /** Fully-qualified Activity class. */
  activity: string;
  prevId: number | null;
  /** When the server first learned of it. */
  firstSeen: number;
  state: 'live' | 'closed' | 'process_ended';
  closedAt: number | null;
}

/** A `liveActivities` list holds at most this many instances (the newest); more are flagged `truncated`. */
export const MAX_LIVE_ACTIVITIES = 64;
/** Saved-state instances a session keeps: beyond this, the longest-closed go (live ones never). */
export const MAX_SAVED_STATE_INSTANCES = 500;

// ---------------------------------------------------------------------------
// App Startup profiling: ADB launch timings (am start -W, Displayed / Fully drawn) + SDK v15 milestones
// ---------------------------------------------------------------------------

export type AppStartupType = 'cold' | 'warm' | 'hot' | 'unknown';
export type AppStartupSource = 'adb' | 'sdk';
export type AppStartupClassificationSource =
  'am_start' | 'application_start_info' | 'process_start' | 'sdk_lifecycle' | 'unknown';

export const APP_STARTUP_PHASE_KINDS = [
  'process_init',
  'content_providers',
  'application_on_create',
  'providers_and_app',
  'activity_launch',
  'activity_on_create',
  'first_frame',
  'to_fully_drawn',
] as const;
export type AppStartupPhaseKind = (typeof APP_STARTUP_PHASE_KINDS)[number];

export interface AppStartupPhase {
  kind: AppStartupPhaseKind;
  /** Offset from startup origin (`ts`), ms. */
  startMs: number;
  /** Phase duration, ms. */
  durationMs: number;
}

export interface AppStartupMilestone {
  /** Standard milestone name or app-supplied startup marker. */
  name: string;
  /** Offset from startup origin (`ts`), ms. */
  offsetMs: number;
}

export interface AmStartMetrics {
  launchState: AppStartupType | null;
  thisTimeMs: number | null;
  totalTimeMs: number | null;
  waitTimeMs: number | null;
}

/**
 * One measured app launch (laptop clock), captured from a single source: either ADB (`am start -W`,
 * `ActivityTaskManager` / `ActivityManager` `Displayed` & `Fully drawn` logcat lines, and `Start proc`)
 * or the in-app debug SDK (device protocol v15). Rows are never merged across sources in the store; cold
 * ADB and SDK rows whose `pid` and `processStartTicks` (`/proc/<pid>/stat` field 22) match 1:1 are linked
 * at read time in `summarizeAppStartups`. Updates to the same run keep the same `id` (upsert).
 */
export interface AppStartupRun {
  /** Server-assigned, increasing; a later `appStartup` with the same id replaces it. */
  id: number;
  /** Laptop epoch ms when the launch started. */
  ts: number;
  /** Laptop epoch ms when TTID completed; null if not yet observed. */
  displayedTs: number | null;
  /** Laptop epoch ms when TTFD completed; null if `reportFullyDrawn()` was not observed. */
  fullyDrawnTs: number | null;
  pid: number | null;
  /**
   * Kernel `/proc/<pid>/stat` field 22 (process start time in clock ticks since boot): from the server's
   * `/proc/<pid>/stat` read on ADB rows, and from the SDK's own `/proc/self/stat` read on SDK rows.
   */
  processStartTicks?: number | null;
  type: AppStartupType;
  classificationSource: AppStartupClassificationSource;
  /** Activity class or component name (`com.example.shop.MainActivity`), null if unknown. */
  activity: string | null;
  /** Time to Initial Display (ms). */
  ttidMs: number | null;
  /** Time to Full Display (ms). */
  ttfdMs: number | null;
  /** `am start -W` metrics on raw AM observations (or read-time associated ADB rows). */
  amStart: AmStartMetrics | null;
  /**
   * Host `[before, after]` execution window of a raw `am start -W` observation when millisecond clock
   * calibration was reliable; used at read time for order-independent AM ↔ Displayed association.
   */
  amWindow?: { before: number; after: number } | null;
  /** `Displayed` logcat duration (ms), when observed. */
  displayedMs: number | null;
  /** `Displayed ... (total +Xms)` when a splash/trampoline activity preceded this one. */
  displayedTotalMs: number | null;
  /** `Fully drawn` logcat duration (ms), when observed. */
  fullyDrawnLogMs: number | null;
  /** `adb` for system/ADB observations; `sdk` for in-app debug SDK observations. */
  source: AppStartupSource;
  /** Non-overlapping startup phase durations relative to `ts`, populated on SDK runs. */
  phases: AppStartupPhase[];
  /** Key startup milestones as offsets from `ts` (ms), populated on SDK runs. */
  milestones: AppStartupMilestone[];
}

export const MAX_STARTUP_PHASES = 16;
export const MAX_STARTUP_MILESTONES = 32;
export const MAX_STARTUP_RUNS = 50;
export const MAX_STARTUP_NAME_CHARS = 128;
export const MAX_STARTUP_DURATION_MS = 120_000;
/** `Fully drawn` arriving within this window after TTID joins the matching ADB launch run. */
export const FULLY_DRAWN_JOIN_MS = 60_000;

export interface Snapshot {
  cpu: CpuSample[];
  memory: MemorySample[];
  frames: FrameSample[];
  logs: LogEntry[];
  events: TimelineEvent[];
  /** Phase 2 streams are optional: older servers omit them (dashboard reads `?? []`). */
  screens?: ScreenSpan[];
  breakdown?: FrameBreakdownSample[];
  /** Phase 3 streams, optional like the Phase 2 ones. */
  stalls?: StallSample[];
  strictMode?: StrictModeSample[];
  /** 0.4.0 streams, optional like the Phase 2 ones. */
  inflates?: InflateSample[];
  viewTrees?: ViewTreeSample[];
  /** 0.7.0: the session's HTTP exchanges (summaries, oldest first); details come with `getHttpExchange`. */
  http?: HttpExchange[];
  /** 0.12.0: SDK saved-state reports in the window, and the session's TransactionTooLarge failures (kept all session). */
  savedStates?: SavedStateSample[];
  transactionFailures?: TransactionFailure[];
  /** 0.12.0: the SDK's Activity instances (live, and closed ones in the window), oldest first. */
  savedStateInstances?: SavedStateInstance[];
  /** App startup runs recorded during the session (kept all session, up to MAX_STARTUP_RUNS), oldest first. */
  appStartups?: AppStartupRun[];
}

// ---------------------------------------------------------------------------
// Emulators (0.3.0): boot AVDs headless, mirror and operate them in the dashboard
//
// The server talks to each emulator over its own gRPC endpoint (EmulatorController), found through the
// emulator's discovery file (`pid_<pid>.ini`: `port.serial`, `grpc.port`, `grpc.token`). The token never
// leaves the server. Physical devices (0.3.1) are mirrored through scrcpy-server instead (`server/src/scrcpy`).
// ---------------------------------------------------------------------------

/**
 * AVD ids as `emulator -list-avds` prints them (`Pixel_9a`). Validated: they end up in emulator arguments, so a
 * leading `-` (which would read as a flag) is refused. The server also requires the name to be listed.
 */
export const AVD_NAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/;

export function isValidAvdName(value: string): boolean {
  return AVD_NAME_PATTERN.test(value);
}

/** `quick` loads the Quick Boot snapshot and saves it on shutdown; `cold` boots from scratch (`-no-snapshot-load`). */
export type BootMode = 'quick' | 'cold';

export type EmulatorState = 'off' | 'booting' | 'running' | 'shutting_down';

/**
 * How the emulator renders. `software` (SwiftShader / lavapipe, e.g. `-no-window` without `-gpu host`) burns host
 * CPU and makes frame times meaningless, so the dashboard warns. `unknown` until the server has checked.
 */
export type EmulatorRenderer = 'host' | 'software' | 'unknown';

export interface EmulatorInfo {
  avdName: string;
  /** `avd.ini.displayname` (`Pixel 9a`) when the AVD config has one. */
  displayName: string | null;
  state: EmulatorState;
  /** adb serial (`emulator-5554`) while it runs; null when off or before adb sees it. */
  serial: string | null;
  /**
   * Booted by this server: shut down when the server stops. Any running emulator can be shut down from the
   * dashboard; one this server did not boot (Android Studio, a terminal) needs `confirmUnmanaged`.
   */
  managed: boolean;
  /** gRPC endpoint and token found: the screen can be mirrored and operated. */
  canMirror: boolean;
  renderer: EmulatorRenderer;
}

/**
 * Screen mirror WebSocket on the dashboard HTTP server:
 * `/ws/screen?serial=<serial>&size=<SCREEN_SIZES>&fps=<5–60>&codec=<SCREEN_CODEC_MODES>` (`size`, `fps` and
 * `codec` optional; `fps` is a whole number in decimal, anything else is refused with HTTP 400).
 */
export const SCREEN_WS_PATH = '/ws/screen';

/** Frame size presets: pixels along the screen's SHORT edge (aspect ratio kept, also in landscape). */
export const SCREEN_SIZES = [360, 540, 720] as const;
export type ScreenSize = (typeof SCREEN_SIZES)[number];
export const DEFAULT_SCREEN_SIZE: ScreenSize = 540;

/**
 * Emulator frame rate cap (0.12.0), frames per second: any whole number from MIN_SCREEN_FPS_CAP to
 * MAX_SCREEN_FPS_CAP (the emulator never streams faster than 60). Frames the cap skips are never encoded by the
 * emulator; the last frame of a change always arrives. Physical devices (scrcpy) ignore the cap.
 */
export type ScreenFpsCap = number;
export const MIN_SCREEN_FPS_CAP = 5;
export const MAX_SCREEN_FPS_CAP = 60;
/** The dashboard's presets; any other cap in range is a custom one. */
export const SCREEN_FPS_CAPS: readonly ScreenFpsCap[] = [15, 30, 60];
export const DEFAULT_SCREEN_FPS_CAP: ScreenFpsCap = 30;

/** A whole number of frames per second in range. The server refuses anything else (it does not clamp). */
export function isValidScreenFpsCap(value: unknown): value is ScreenFpsCap {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_SCREEN_FPS_CAP &&
    value <= MAX_SCREEN_FPS_CAP
  );
}

/**
 * Physical-device (scrcpy) stream presets.
 * - `standard`: 60 fps with scrcpy's default bitrate (~8 Mbps), matching existing USB behavior.
 * - `wifi`: 30 fps at 2 Mbps for smooth, low-latency mirroring over Wi-Fi.
 * - `low`: 15 fps at 1 Mbps for congested or weak Wi-Fi links.
 */
export const DEVICE_STREAM_PRESETS = ['standard', 'wifi', 'low'] as const;
export type DeviceStreamPreset = (typeof DEVICE_STREAM_PRESETS)[number];
export const DEFAULT_DEVICE_STREAM_PRESET: DeviceStreamPreset = 'standard';

export interface DeviceStreamPresetSpec {
  maxFps: number;
  /** Omitted uses scrcpy's default bitrate (~8 Mbps). */
  bitRate?: number;
}

export const DEVICE_STREAM_PRESET_SPECS: Readonly<Record<DeviceStreamPreset, DeviceStreamPresetSpec>> = {
  standard: { maxFps: 60 },
  wifi: { maxFps: 30, bitRate: 2_000_000 },
  low: { maxFps: 15, bitRate: 1_000_000 },
};

export function isValidDeviceStreamPreset(value: unknown): value is DeviceStreamPreset {
  return typeof value === 'string' && (DEVICE_STREAM_PRESETS as readonly string[]).includes(value);
}

/** The emulator accepts up to 10 concurrent touch points. */
export const MAX_TOUCH_POINTS = 10;
export const MAX_SCREEN_TEXT_CHARS = 256;
/** W3C `KeyboardEvent.key` values are short (`a`, `Enter`, `ArrowLeft`, `GoBack`). */
export const MAX_SCREEN_KEY_CHARS = 32;
/** Max accepted size of one dashboard → server screen message, in bytes (`clipboard` / `paste` excepted). */
export const MAX_SCREEN_CLIENT_MESSAGE_BYTES = 2048;
/** Clipboard text in either direction, UTF-8 bytes; the socket's frame cap leaves room for the JSON around it. */
export const MAX_SCREEN_CLIPBOARD_BYTES = 32 * 1024;
export const MAX_SCREEN_SOCKET_FRAME_BYTES = MAX_SCREEN_CLIPBOARD_BYTES + 1024;
/** Input messages per second per screen socket before the server drops them (touch moves come at ~60–120/s). */
export const MAX_SCREEN_INPUT_PER_SECOND = 400;

/**
 * Binary server → dashboard messages on the screen socket: one kind byte, then the payload.
 * - `frame` (emulators): a live, scaled PNG frame.
 * - `screenshot`: the full-resolution PNG answering a `screenshot` request (emulators and physical devices).
 * - `video` (physical devices, 0.3.1): one H.264 access unit, see SCREEN_VIDEO_HEADER_BYTES.
 */
export const SCREEN_BINARY_KIND = { frame: 1, screenshot: 2, video: 3 } as const;

/**
 * `video` messages: kind byte, then a flags byte (SCREEN_VIDEO_FLAG), then the PTS in microseconds as a
 * big-endian float64 (0 for config packets), then the H.264 Annex B payload (start codes included). Config
 * packets carry SPS/PPS: the dashboard (re)configures its decoder from them; a key frame always follows one.
 */
export const SCREEN_VIDEO_HEADER_BYTES = 1 + 1 + 8;
export const SCREEN_VIDEO_FLAG = { config: 1, key: 2 } as const;

/** How a screen socket delivers pixels: PNG frames (emulator gRPC) or an H.264 stream (scrcpy or host encoder). */
export type ScreenCodec = 'png' | 'h264';

/** Requested screen codec preference on `/ws/screen?codec=...` (`auto` prefers H.264 when available). */
export const SCREEN_CODEC_MODES = ['auto', 'png', 'h264'] as const;
export type ScreenCodecMode = (typeof SCREEN_CODEC_MODES)[number];
export const DEFAULT_SCREEN_CODEC_MODE: ScreenCodecMode = 'auto';

/** Whether `value` is a supported `/ws/screen` codec preference. */
export function isValidScreenCodecMode(value: unknown): value is ScreenCodecMode {
  return typeof value === 'string' && SCREEN_CODEC_MODES.some((mode) => mode === value);
}

/** Degrees clockwise from the display's natural (portrait) orientation, as the frame is shown. */
export type ScreenRotation = 0 | 90 | 180 | 270;

export type ScreenErrorCode =
  /**
   * The serial can't be mirrored: not an adb device in the `device` state (offline, unauthorized, gone), or an
   * emulator without gRPC (see `unavailable`). The name predates physical-device mirroring (0.3.1).
   */
  | 'not_emulator'
  /** A physical device: the mirroring server (scrcpy) could not be started; `message` says why. */
  | 'mirror_failed'
  /**
   * A physical device refused input injection (screen mirroring still works). On Xiaomi / HyperOS this needs
   * "USB debugging (Security settings)" turned on in Developer options.
   */
  | 'input_denied'
  /** The emulator has no usable gRPC endpoint or token (too old, or started with `-grpc` without a token). */
  | 'unavailable'
  /** The emulator rejected the token. */
  | 'auth'
  /** The stream ended: emulator shut down, crashed or stopped responding. */
  | 'ended'
  /** Too many open screen sockets. */
  | 'busy';

/** Text server → dashboard messages on the screen socket. */
export type ScreenServerMessage =
  /**
   * Sent before the first frame and again before the first frame after any change. `displayWidth/Height` are
   * the display's natural (unrotated) size in device pixels; `frameWidth/Height` the PNG or video size as
   * delivered (already rotated: a landscape frame is wider than tall). Physical devices rotate by themselves,
   * so their `rotation` follows the device and a new `screenInfo` arrives with each rotation.
   */
  | {
      type: 'screenInfo';
      serial: string;
      codec: ScreenCodec;
      displayWidth: number;
      displayHeight: number;
      rotation: ScreenRotation;
      frameWidth: number;
      frameHeight: number;
    }
  | { type: 'screenError'; code: ScreenErrorCode; message: string }
  /**
   * Text copied inside Android, only while the dashboard has `clipboardSync` on. The emulator's initial
   * clipboard state and echoes of the dashboard's own `clipboard`/`paste` are not forwarded.
   */
  | { type: 'clipboard'; text: string };

/**
 * One touch point in FRAME coordinates normalized to 0..1 (0,0 = top-left of the frame as shown, after
 * rotation). The server maps them to the emulator's native display coordinates (touches are always injected
 * unrotated: verified on emulator 36.6 in REVERSE_LANDSCAPE, frame (x, y) = (H − nativeY, nativeX)).
 * `pressure` 0 lifts the point. `id` 0..MAX_TOUCH_POINTS-1 tracks a finger for the whole gesture.
 */
export interface ScreenTouchPoint {
  id: number;
  x: number;
  y: number;
  pressure: number;
}

export type ScreenNavButton = 'back' | 'home' | 'recents' | 'power';

/** Text dashboard → server messages on the screen socket (JSON, ≤ MAX_SCREEN_CLIENT_MESSAGE_BYTES, or ≤ MAX_SCREEN_SOCKET_FRAME_BYTES for `clipboard` / `paste`). */
export type ScreenClientMessage =
  /** Every point currently changing (move/down/up); 1..MAX_TOUCH_POINTS points. */
  | { type: 'touch'; touches: ScreenTouchPoint[] }
  /**
   * Mouse wheel at a frame position; 120 = one notch, positive dy = wheel away from the user (scroll up),
   * |dx|, |dy| ≤ MAX_SCREEN_WHEEL_DELTA (protocol index.ts). AVDs have no mouse device, so the server turns
   * the wheel into a short touch drag at that position (never shorter than the touch slop, so it never taps).
   */
  | { type: 'wheel'; x: number; y: number; dx: number; dy: number }
  /** A physical key by its W3C `key` value. */
  | { type: 'key'; key: string; eventType: 'keydown' | 'keyup' | 'keypress' }
  /** Typed or pasted text (printable ASCII is reliable; the emulator may drop other characters). */
  | { type: 'text'; text: string }
  | { type: 'nav'; button: ScreenNavButton }
  /** Rotate the virtual device a quarter turn. */
  | { type: 'rotate'; direction: 'left' | 'right' }
  | { type: 'setSize'; size: ScreenSize }
  /**
   * Emulators: the most frames per second to stream from now on (0.12.0), a whole number 5–60; a message with
   * any other value is ignored like every invalid message. Ignored for physical devices.
   */
  | { type: 'setFpsCap'; fps: ScreenFpsCap }
  /** Physical devices: switch scrcpy stream preset (`standard`, `wifi`, `low`); restarts capture. Ignored for emulators. */
  | { type: 'setPreset'; preset: DeviceStreamPreset }
  /** Answered with one SCREEN_BINARY_KIND.screenshot message (full resolution, as shown). */
  | { type: 'screenshot' }
  /**
   * Share clipboard on/off for this socket (default off until the dashboard sends it). While off the server
   * neither forwards Android's clipboard nor accepts `clipboard` messages.
   */
  | { type: 'clipboardSync'; enabled: boolean }
  /** Put desktop text on Android's clipboard (Unicode-safe, ≤ MAX_SCREEN_CLIPBOARD_BYTES); no key is pressed. */
  | { type: 'clipboard'; text: string }
  /** Cmd/Ctrl+V on the screen: put the text on Android's clipboard, then press Paste in the focused field. */
  | { type: 'paste'; text: string }
  /**
   * Physical devices: the dashboard dropped video until the next key frame (decoder reset, backpressure, first
   * key frame lost while configuring). The server asks the encoder for one now (scrcpy RESET_VIDEO), at most
   * a few times per second. Ignored for emulators (PNG frames need none).
   */
  | { type: 'keyFrame' };

// ---------------------------------------------------------------------------
// Layout Inspector (0.5.0): a frozen snapshot of the device's view hierarchy, aligned with a screenshot
//
// Source `sdk`: the in-app SDK walks every window of the app (Android 10+), with the XML layout and line each view
// was inflated from and its owning Fragment / Activity, and (0.6.0, device protocol v6) the composables of Compose
// windows with the Kotlin file and line they are called from. Source `uiautomator`: the accessibility tree from
// `uiautomator dump` (apps without the SDK, Compose it cannot read, system UI); no source, owner or layout params.
// ---------------------------------------------------------------------------

export type InspectorSource = 'sdk' | 'uiautomator';
/** [left, top, right, bottom] in device screen pixels (the current rotation). */
export type PixelRect = [number, number, number, number];

export const MAX_INSPECTOR_NODES = 5000;

export interface InspectorWindow {
  /** Index in `InspectorSnapshot.windows`, bottom-most first. */
  id: number;
  /** WindowManager.LayoutParams.type (1 = application, 2 = dialog, …), null when unknown. */
  type: number | null;
  bounds: PixelRect;
}

/**
 * One view (SDK) or accessibility node (uiautomator). Siblings are listed in drawing order: the ViewGroup's custom
 * drawing order when enabled (getChildDrawingOrder), then stably by Z (elevation + translationZ). A later sibling
 * draws over an earlier one, so for overlapping nodes the later one in pre-order is on top.
 */
export interface InspectorNode {
  /** Unique within its snapshot (pre-order index). */
  id: number;
  /** Parent node id, null for a window's root. */
  parent: number | null;
  window: number;
  /** Fully-qualified class (SDK) or the accessibility class name (uiautomator); a composable's name (`Button`). */
  className: string;
  /**
   * Resource id entry name for the app's own ids (`btn_checkout`), `package:id/name` for others, a composable's
   * `testTag`, null if none.
   */
  resourceId: string | null;
  /**
   * TextView text as set (not caps-transformed), or the accessibility text. Password fields (password input types,
   * password transformation, password autofill hints) never send their text or content description; text under a
   * custom transformation is sent as displayed.
   */
  text: string | null;
  contentDescription: string | null;
  /** Unclipped bounds. */
  bounds: PixelRect;
  /** Bounds clipped to its ancestors and the screen; null when nothing of it is on screen. */
  visibleBounds: PixelRect | null;
  visibility: 'visible' | 'invisible' | 'gone';
  alpha: number | null;
  enabled: boolean | null;
  clickable: boolean | null;
  focused: boolean | null;
  selected: boolean | null;
  /** Checkable state: true / false when checkable, null otherwise. */
  checked: boolean | null;
  /** [left, top, right, bottom] px, SDK only. */
  padding: PixelRect | null;
  /** MarginLayoutParams margins [left, top, right, bottom] px, SDK only. */
  margin: PixelRect | null;
  /** `match_parent`, `wrap_content` or `<n>px`, SDK only. */
  layoutWidth: string | null;
  layoutHeight: string | null;
  /**
   * The XML layout this view was inflated from (`fragment_home`) and the line of its tag. `line` is where the start
   * tag ENDS (its `>`), as recorded by aapt2, not the `<Tag` line. Null for views built in code, ViewStubs, views
   * inflated off the main thread or before tracking, and for uiautomator nodes.
   */
  source: { layout: string; line: number } | null;
  /** Owning Fragment / Activity (fully-qualified class), SDK only. */
  fragment: string | null;
  activity: string | null;
  /**
   * 0.6.0 (SDK, device protocol v6). Set on composables only: the Kotlin file the composable is CALLED from
   * (`HomeScreen.kt`, no path) and the 1-based line of that call, null when the compiler recorded none. A composable
   * has its name as `className`, no alpha, padding, margin or layout params, and `source` null. `draws` (when the SDK
   * knows) says whether the composable's own layout node paints anything (a background, border, image, text, a
   * drawBehind…): a full-size `Box` that draws nothing, like an idle toast or snackbar host, is let through when
   * picking on the screen.
   */
  composable?: { file: string | null; line: number | null; draws?: boolean };
  /**
   * 0.6.0 (SDK, v6). Set on AndroidComposeView nodes: `read` when its composables follow as its children, else why
   * not (`disabled`: composed before Lionscope enabled Compose inspection, or the app opted out; `no_source`: built
   * without Compose source information; `failed`: reading threw).
   */
  composition?: 'read' | 'disabled' | 'no_source' | 'failed';
  /** 0.6.0 (SDK, v6). The navigation destination (screen name) the node is drawn for, inherited by its subtree. */
  destination?: string | null;
  /**
   * 0.8.0 (SDK, device protocol v8). Set on the app's own Views (never on composables): what editing it live needs.
   * Without it a node is read-only (uiautomator, composables, SDKs before 0.8.0).
   */
  view?: ViewState;
}

export interface InspectorSnapshot {
  /** Server-assigned id; screenshot at `/inspector/<id>.png` (same origin, served while the snapshot is kept). */
  id: string;
  /** Laptop clock when captured. */
  ts: number;
  serial: string;
  packageName: string | null;
  source: InspectorSource;
  /** Top screen name (SDK's view) when captured, null if unknown. */
  screen: string | null;
  /** Device screen size and rotation (0, 90, 180, 270) the bounds and the screenshot use. */
  display: { width: number; height: number; rotation: number };
  windows: InspectorWindow[];
  nodes: InspectorNode[];
  /** More than MAX_INSPECTOR_NODES nodes: the rest were dropped (deepest-first). */
  truncated: boolean;
  /** Main-thread time the SDK spent capturing, ms (SDK source only). */
  captureMs: number | null;
  /**
   * Why the SDK source was not used, when `source` is `uiautomator` (e.g. `no_sdk`, `old_sdk`). 0.5.2 adds
   * `sdk_linking` (the inspect-only link was just mapped and no SDK connected in time: inspect again),
   * `sdk_needs_session` (an SDK older than device protocol v5 is in the app: it links only during a session) and
   * `sdk_link_busy` (another live Lionscope server holds the device's `adb reverse tcp:8700`). `compose`: a Compose
   * top window the SDK cannot read; 0.6.0 says why with `compose_disabled` / `compose_no_source` / `compose_failed`.
   */
  fallbackReason: string | null;
  /**
   * 0.8.0 (SDK, v8). Live edits in effect in the app's process when captured (on any of its views, also ones not in
   * this snapshot); absent for other snapshots.
   */
  liveEdits?: number;
  /**
   * 0.8.0 (SDK, v8). Why the views of this snapshot can't be edited live although the SDK reads them: the app only
   * takes edits from a link with the link proof (LINK_KEY_RECEIVER). `needs_session`: an inspect-only link (it never
   * gets a proof): Start a session. `unverified`: a session link whose welcome carried no proof (the link key could not
   * be handed to the app). Absent when they can be edited.
   */
  editBlocked?: 'needs_session' | 'unverified';
}

/** The element the user picked in the dashboard's Inspector (shared with AI agents via get_inspector_selection). */
export interface InspectorSelection {
  snapshotId: string;
  nodeId: number;
  /** Laptop clock when selected. */
  ts: number;
  /**
   * Who picked it: `user` (a click in a dashboard) or `agent` (select_inspector_node). An agent's own selection only
   * points at an element: get_inspector_selection then returns its structure (class, id, source, owner, bounds)
   * but not its text, content description or image, so an agent cannot read the screen without device control.
   */
  origin: 'user' | 'agent';
}

// ---------------------------------------------------------------------------
// Network (0.7.0): HTTP exchanges captured by the SDK's OkHttp interceptor, and mock rules
//
// Captured only during a proven profiling session. Protocol 14 preserves original Network values; legacy links
// redact credentials on the device and server (`HTTP_REDACTED`). Bodies are captured for text types only,
// up to MAX_HTTP_BODY_BYTES. Everything stays in the server's memory.
// ---------------------------------------------------------------------------

/** One header as sent or received, in order: `[name, value]`. Repeated headers are separate entries. */
export type HttpHeader = [name: string, value: string];

/** What replaces a redacted header value, query parameter value or form field value. */
export const HTTP_REDACTED = '‹redacted›';
/** Max UTF-8 bytes of a captured body's text; longer bodies are cut (`HttpBody.truncated`). */
export const MAX_HTTP_BODY_BYTES = 64 * 1024;
export const MAX_HTTP_URL_CHARS = 4096;
/** Summaries (`http`, snapshots) carry at most this much of the URL, so a snapshot of 5000 stays small. */
export const MAX_HTTP_SUMMARY_URL_CHARS = 1024;
/** An HTTP method token (`GET`, `PROPFIND`, …). */
export const MAX_HTTP_METHOD_CHARS = 16;
/** Headers per request or response side; the SDK keeps the first ones that fit MAX_HTTP_HEADER_BYTES. */
export const MAX_HTTP_HEADERS = 64;
export const MAX_HTTP_HEADER_NAME_CHARS = 256;
export const MAX_HTTP_HEADER_VALUE_CHARS = 4096;
/** UTF-8 bytes of all header names and values of one side. */
export const MAX_HTTP_HEADER_BYTES = 16 * 1024;
export const MAX_HTTP_CONTENT_TYPE_CHARS = 256;
export const MAX_HTTP_ERROR_CHARS = 256;
/** Exchanges the SDK records per second at most (a token bucket with HTTP_EXCHANGE_BURST); the rest are counted. */
export const HTTP_EXCHANGES_PER_SECOND = 20;
export const HTTP_EXCHANGE_BURST = 50;

/**
 * Why a body's text was not captured: `type` (not a text type: binary, multipart, unknown), `streaming` (SSE,
 * WebSocket upgrade, duplex), `encoding` (a Content-Encoding the SDK can't decode, e.g. `br`), `one_shot` (a request
 * body that can be written only once), `error` (reading it for the capture failed; the app's call was unaffected).
 */
export type HttpBodyOmission = 'type' | 'streaming' | 'encoding' | 'one_shot' | 'error';

export interface HttpBody {
  /** Bytes of the body as the app sent or read it (after OkHttp's own gzip decoding); null when unknown. */
  size: number | null;
  /** The Content-Type as sent, null when there is none. */
  contentType: string | null;
  /** The captured text (charset-decoded, gunzipped), null when not captured (see `omitted`). */
  text: string | null;
  /** `text` holds only the start of the body. */
  truncated: boolean;
  omitted: HttpBodyOmission | null;
}

/**
 * Why an exchange failed: `timeout`, `connection` (refused, unreachable, DNS), `canceled`, `io` (any other
 * IOException, or an error thrown by another interceptor); `lost` is set by the server when the SDK link closed
 * before the response.
 */
export interface HttpFailure {
  kind: 'timeout' | 'connection' | 'canceled' | 'io' | 'lost';
  /** The exception's class and message (cut to MAX_HTTP_ERROR_CHARS), null when there is none. */
  message: string | null;
}

export type HttpExchangeState = 'pending' | 'complete' | 'failed';

/** One request and its response, as the list, the timeline and get_network show it (laptop clock). */
export interface HttpExchange {
  /** Server-assigned, increasing, unique for the server's lifetime. */
  id: number;
  /** When the call entered the interceptor. */
  ts: number;
  /** ts + durationMs once it ended, null while pending. */
  endTs: number | null;
  method: string;
  /** Captured URL (legacy links redact); cut to MAX_HTTP_SUMMARY_URL_CHARS here, whole in HttpExchangeDetail. */
  url: string;
  state: HttpExchangeState;
  /** HTTP status, null while pending or when it failed before a response. */
  status: number | null;
  /** Call start → response headers. */
  headersMs: number | null;
  /** Call start → end (body read, streaming headers, or failure), null while pending. */
  durationMs: number | null;
  requestSize: number | null;
  responseSize: number | null;
  /** Response Content-Type. */
  responseType: string | null;
  /** The mock rule that answered it (the network was never asked), null for a real exchange. */
  mockId: string | null;
  error: HttpFailure | null;
  /** Top screen when it started (SDK screens), null when unknown. */
  screen: string | null;
  /** v16. Library coordinate that built the client or opened the connection (from the plugin's library table). */
  lib?: string;
  /** v16. True when the request was captured in the startup buffer before a profiling session connected. */
  startup?: true;
}

/** An exchange with its headers and bodies (`httpExchange`, get_network_request). */
export interface HttpExchangeDetail extends HttpExchange {
  /** The captured URL within the wire limit; legacy links redact credentials. */
  url: string;
  /** Negotiated device protocol 14: values were captured without credential redaction. */
  originalValues?: true;
  /** URL, headers and request body survived capture and encoding without loss (v14). */
  requestComplete?: boolean;
  /** `http/1.1`, `h2`, … as OkHttp names it; null for mocks and failures. */
  protocol: string | null;
  requestHeaders: HttpHeader[];
  responseHeaders: HttpHeader[];
  requestBody: HttpBody | null;
  responseBody: HttpBody | null;
}

export type MockMatch = 'exact' | 'prefix' | 'glob';
/** `respond` answers with the rule's response; the others throw an IOException in the app (no network call). */
export type MockAction = 'respond' | 'timeout' | 'connection_error';

export const MAX_NETWORK_MOCKS = 32;
export const MAX_MOCK_URL_CHARS = 2048;
/** `*` wildcards in a glob pattern at most. */
export const MAX_MOCK_GLOB_STARS = 8;
/** UTF-8 bytes of one rule's body, and of all rules' bodies together. */
export const MAX_MOCK_BODY_BYTES = 256 * 1024;
export const MAX_MOCK_SET_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_MOCK_HEADERS = 32;
/** UTF-8 bytes of one rule's header names and values. */
export const MAX_MOCK_HEADER_BYTES = 8 * 1024;
export const MAX_MOCK_DELAY_MS = 30_000;

/** What the dashboard (or set_network_mock) sends to create a rule, or to replace the rule with `id`. */
export interface NetworkMockInput {
  /** Replace this rule; absent = a new rule. */
  id?: string;
  /** An HTTP method token, or null for any method. */
  method: string | null;
  match: MockMatch;
  /**
   * `http(s)://host/path…` (glob: `*` may stand anywhere, `*://` too). Compared with the request URL without its
   * query unless the pattern contains `?`.
   */
  url: string;
  action: MockAction;
  /** 100..599 (`respond` only; ignored otherwise). */
  status: number;
  headers: HttpHeader[];
  /** UTF-8 text (`respond` only). */
  body: string;
  /** Wait this long before answering (or failing), 0..MAX_MOCK_DELAY_MS. */
  delayMs: number;
  enabled: boolean;
}

/** A rule as the server keeps it: normalised (scheme and host lower case, default port dropped). */
export interface NetworkMockRule extends Omit<NetworkMockInput, 'id'> {
  /** `m1`, `m2`, … (server-assigned). */
  id: string;
  /** Who set it: a dashboard user or an AI agent (set_network_mock). */
  origin: 'user' | 'agent';
  /** Laptop clock of its last change (newer wins between otherwise equal rules). */
  updatedAt: number;
}

/** The session's mock rules (`networkMocks`); no session = no rules. */
export interface NetworkMocksState {
  /** In precedence order: the first enabled rule that matches answers. */
  rules: NetworkMockRule[];
  /** Increases with every change. */
  rev: number;
  /** The rev the session's SDK confirmed (`mocksApplied`); null while no v7 SDK link is live. */
  appliedRev: number | null;
}

// ---------------------------------------------------------------------------
// Live view edits (0.8.0): change a View's properties from the Inspector, temporarily
//
// Only Views of an SDK snapshot (device protocol v8) of the app on an SDK link of that app; composables and
// uiautomator nodes are read-only. The SDK applies an edit on the main thread with the platform setter (which may
// run the app's own listeners, e.g. a TextWatcher) and keeps the original value, so it can be reverted. An edit lasts
// until it is reverted, the app sets the property itself (a RecyclerView row rebound) or the view is recreated.
// ---------------------------------------------------------------------------

/** What can be edited, in this order everywhere (`ViewState.edited`). Padding and margins are set side by side. */
export const VIEW_PROPERTIES = [
  'visibility',
  'alpha',
  'enabled',
  'paddingLeft',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'marginLeft',
  'marginTop',
  'marginRight',
  'marginBottom',
  'layoutWidth',
  'layoutHeight',
  'translationX',
  'translationY',
  'elevation',
  'backgroundColor',
  'text',
  'textSize',
  'textColor',
] as const;
export type ViewProperty = (typeof VIEW_PROPERTIES)[number];
/** Names a revert may use for the four sides of padding or margins at once. */
export const VIEW_PROPERTY_GROUPS = {
  padding: ['paddingLeft', 'paddingTop', 'paddingRight', 'paddingBottom'],
  margin: ['marginLeft', 'marginTop', 'marginRight', 'marginBottom'],
} as const satisfies Record<string, readonly ViewProperty[]>;
export type ViewPropertyGroup = keyof typeof VIEW_PROPERTY_GROUPS;
/**
 * A property's value on the wire: `visibility` `visible` | `invisible` | `gone`; `alpha` 0-1; `enabled` a boolean;
 * padding (px) 0..MAX_EDIT_PADDING_PX and margins (px) ±MAX_EDIT_MARGIN_PX, integers; `layoutWidth` / `layoutHeight`
 * `match_parent`, `wrap_content` or `<n>px` (0..MAX_EDIT_SIZE_PX); `translationX` / `translationY` (px)
 * ±MAX_EDIT_TRANSLATION_PX; `elevation` (px) 0..MAX_EDIT_ELEVATION_PX; colors `#AARRGGBB` (a solid color); `text` at
 * most MAX_EDIT_TEXT_CHARS UTF-16 units, no control characters but line breaks and tabs, no format characters but
 * the joiners; `textSize` (sp)
 * MIN_EDIT_TEXT_SIZE_SP..MAX_EDIT_TEXT_SIZE_SP.
 */
export type ViewPropertyValue = string | number | boolean;

export const MAX_EDIT_PADDING_PX = 2000;
export const MAX_EDIT_MARGIN_PX = 2000;
export const MAX_EDIT_SIZE_PX = 10_000;
export const MAX_EDIT_TRANSLATION_PX = 10_000;
export const MAX_EDIT_ELEVATION_PX = 1000;
export const MIN_EDIT_TEXT_SIZE_SP = 1;
export const MAX_EDIT_TEXT_SIZE_SP = 200;
export const MAX_EDIT_TEXT_CHARS = 500;
/** Live edits an app's process keeps at most (one per view and property); a further one is refused (`limit`). */
export const MAX_LIVE_EDITS = 256;
/** Edits (and reverts) per device: a burst, then this many per second, from every dashboard and agent together. */
export const VIEW_EDIT_BURST = 10;
export const VIEW_EDITS_PER_SECOND = 5;
/** The server gives up on an SDK's answer to an edit after this long. */
export const VIEW_EDIT_TIMEOUT_MS = 3000;

/** 0.8.0 (SDK, v8). The editable state of one View in a snapshot (`InspectorNode.view`). */
export interface ViewState {
  /**
   * The SDK's id of this View object in its app's process: the same in every snapshot while the object lives, never
   * given to another one. Edits name the view by it.
   */
  key: number;
  /** px */
  translationX: number;
  translationY: number;
  elevation: number;
  /** `#AARRGGBB` when the background is a single color (a ColorDrawable), else null (none, an image, a shape). */
  backgroundColor: string | null;
  /** TextView only (else null): its text size in sp and its current text color (`#AARRGGBB`). */
  textSize: number | null;
  textColor: string | null;
  /** A password field: its text is never sent, read or set (its size and color may be). */
  password: boolean;
  /** Properties changed live and in effect (not reverted, not set by the app since), VIEW_PROPERTIES order. */
  edited?: ViewProperty[];
}

/**
 * Why an edit was refused or failed. `stale`: the snapshot is not the current one, or the view is not in the app's
 * latest capture (recreated, removed): inspect again. `not_editable`: not an SDK View, or the property does not apply
 * to it (margins without MarginLayoutParams, text on a non-TextView, layout size of a window root). `password`: the
 * text of a password field. `invalid_value`: out of bounds or malformed. `old_sdk`: the app's SDK is older than 0.8.0.
 * `no_link`: the app's SDK link is gone. `rate_limited`: too many edits on the device. `limit`: MAX_LIVE_EDITS are in
 * effect: revert some. `timeout`: the SDK did not answer. `failed`: the setter threw, or anything else.
 * `unauthenticated`: the app's SDK link has no link proof (InspectorSnapshot.editBlocked): edits need a profiling
 * session whose link proof checked out.
 */
export type ViewEditError =
  | 'stale'
  | 'not_editable'
  | 'password'
  | 'invalid_value'
  | 'old_sdk'
  | 'no_link'
  | 'rate_limited'
  | 'limit'
  | 'timeout'
  | 'failed'
  | 'unauthenticated';

/** Integer px within ±max (or 0..max when `negative` is false). */
function isPixels(value: ViewPropertyValue, max: number, negative: boolean): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value <= max && value >= (negative ? -max : 0)
  );
}

function isFiniteIn(value: ViewPropertyValue, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const LAYOUT_PX = /^(\d{1,5})px$/;
/**
 * Control characters (C0, DEL, C1) other than tab and line feed, format characters (Cf: bidi embeddings, overrides and
 * isolates, zero-width spaces, soft hyphens... they can make text read differently than it is stored, and edited
 * text flows back into snapshots agents read) other than the joiners ZWNJ and ZWJ (emoji and many scripts need
 * them), and lone surrogates.
 */
const BAD_EDIT_TEXT = /[^\P{Cc}\t\n]|[^\P{Cf}\u200c\u200d]|\p{Cs}/u;

/** `#RRGGBB` / `#AARRGGBB` (any case) as `#AARRGGBB` upper case; null when it is not a hex color. */
export function normalizeColor(value: string): string | null {
  if (!HEX_COLOR.test(value)) return null;
  const digits = value.slice(1).toUpperCase();
  return `#${digits.length === 6 ? `FF${digits}` : digits}`;
}

/**
 * `value` as the wire carries it for `property` (a color as `#AARRGGBB`, a layout size given as a number as `<n>px`),
 * or null when it is not a valid value of that property. The server checks every edit with this, the SDK again.
 */
export function normalizeViewValue(
  property: ViewProperty,
  value: ViewPropertyValue,
): ViewPropertyValue | null {
  switch (property) {
    case 'visibility':
      return value === 'visible' || value === 'invisible' || value === 'gone' ? value : null;
    case 'alpha':
      return isFiniteIn(value, 0, 1) ? value : null;
    case 'enabled':
      return typeof value === 'boolean' ? value : null;
    case 'paddingLeft':
    case 'paddingTop':
    case 'paddingRight':
    case 'paddingBottom':
      return isPixels(value, MAX_EDIT_PADDING_PX, false) ? value : null;
    case 'marginLeft':
    case 'marginTop':
    case 'marginRight':
    case 'marginBottom':
      return isPixels(value, MAX_EDIT_MARGIN_PX, true) ? value : null;
    case 'layoutWidth':
    case 'layoutHeight': {
      if (isPixels(value, MAX_EDIT_SIZE_PX, false)) return `${value}px`;
      if (value === 'match_parent' || value === 'wrap_content') return value;
      const px = typeof value === 'string' ? LAYOUT_PX.exec(value) : null;
      return px && Number(px[1]) <= MAX_EDIT_SIZE_PX ? `${Number(px[1])}px` : null;
    }
    case 'translationX':
    case 'translationY':
      return isFiniteIn(value, -MAX_EDIT_TRANSLATION_PX, MAX_EDIT_TRANSLATION_PX) ? value : null;
    case 'elevation':
      return isFiniteIn(value, 0, MAX_EDIT_ELEVATION_PX) ? value : null;
    case 'backgroundColor':
    case 'textColor':
      return typeof value === 'string' ? normalizeColor(value) : null;
    case 'text':
      return typeof value === 'string' && value.length <= MAX_EDIT_TEXT_CHARS && !BAD_EDIT_TEXT.test(value)
        ? value
        : null;
    case 'textSize':
      return isFiniteIn(value, MIN_EDIT_TEXT_SIZE_SP, MAX_EDIT_TEXT_SIZE_SP) ? value : null;
  }
}

/**
 * The properties `node` can be edited live by (VIEW_PROPERTIES order); none without `view`. Margins need
 * MarginLayoutParams (`margin` set), the layout size layout params and a parent (not a window root), the text ones a
 * TextView, and `text` one that is not a password field.
 */
export function editableProperties(node: InspectorNode): ViewProperty[] {
  const view = node.view;
  if (!view) return [];
  return VIEW_PROPERTIES.filter((property) => {
    switch (property) {
      case 'marginLeft':
      case 'marginTop':
      case 'marginRight':
      case 'marginBottom':
        return node.margin !== null;
      case 'layoutWidth':
      case 'layoutHeight':
        return node.parent !== null && node.layoutWidth !== null && node.layoutHeight !== null;
      case 'text':
        return view.textSize !== null && !view.password;
      case 'textSize':
      case 'textColor':
        return view.textSize !== null;
      default:
        return true;
    }
  });
}

// ---------------------------------------------------------------------------
// Location (0.10.0): put a device somewhere else, like the Android Studio emulator's Location controls
//
// Emulators get the point as their GPS fix (gRPC setGps, or `adb emu geo fix` without gRPC): apps see a real
// location. Physical devices (Android 12+) get it from test providers that `cmd location` adds for the shell
// (`gps`, `network`, `fused`), refreshed every second: apps see `Location.isMock()` = true. The server removes
// them again on Reset, when it stops, and (after a crash) the next time it sees the device.
// ---------------------------------------------------------------------------

/** How a location reaches the device: the emulator's own GPS, or Android's test (mock) location providers. */
export type LocationMethod = 'emulator' | 'mock_provider';

/** Physical devices need `cmd location` test providers, added in Android 12 (API 31). */
export const MIN_MOCK_LOCATION_API = 31;

/** A location Lionscope put on a device; it stays until it is reset, the device goes away or the server stops. */
export interface DeviceLocation {
  serial: string;
  /** WGS 84 degrees: -90..90 and -180..180. */
  latitude: number;
  longitude: number;
  method: LocationMethod;
  /** When it was set (laptop epoch ms). */
  since: number;
  /**
   * Something that keeps apps from seeing it, e.g. the device's location switch is off. Null when nothing is
   * known to be wrong.
   */
  warning: string | null;
}

// ---------------------------------------------------------------------------
// Storage inspector (0.13.0, device protocol v11): read and edit the app's SharedPreferences and the Room databases it
// registers with `Lionscope.trackDatabase`, live, through the SDK
//
// Off unless the server runs with --allow-storage-read (and --allow-storage-write for edits); the flags cover the
// dashboard and the agent tools alike. Only a profiling session's SDK link with the link proof is asked (the server
// refuses before sending anything otherwise, and the SDK refuses again). Values travel typed (StorageValue): integers
// as decimal strings, floating point by its raw bits, so nothing is rounded on the way. Edits are compare-and-set:
// they name the value they expect and change nothing when the app holds another. Values whose name or content looks
// like a credential are redacted on the device and again on the server, and can never be edited.
// ---------------------------------------------------------------------------

/** Server flags: `off` (default), `read` (--allow-storage-read), `read_write` (both flags). */
export type StorageConsent = 'off' | 'read' | 'read_write';
export const STORAGE_CONSENTS: readonly StorageConsent[] = ['off', 'read', 'read_write'];

/** Serialized bytes of one SDK storage answer at most (measured by the SDK while it builds it). */
export const MAX_STORAGE_REPLY_BYTES = 240 * 1024;
/** Max bytes of a `storage*Result` line on a v11 link (MAX_STORAGE_REPLY_BYTES plus slack). */
export const MAX_STORAGE_LINE_BYTES = 256 * 1024;
/** UTF-16 code units of a TEXT / String (or bytes of a BLOB) sent per value; longer ones are cut and read-only. */
export const MAX_STORAGE_VALUE_UNITS = 16 * 1024;
/** A serialized server → SDK storage line longer than this is refused (`invalid_value:too_large`) before it is sent. */
export const MAX_STORAGE_REQUEST_LINE_BYTES = 60 * 1024;
/** The server gives up on an SDK storage answer after this long (`timeout`). */
export const STORAGE_TIMEOUT_MS = 5000;
/** Time the SDK may spend inside one database transaction (read or write), from when it got it. */
export const STORAGE_TX_BUDGET_MS = 250;
/** Time a SharedPreferences `commit()` gets before the answer says `persisted: "timeout"` (a late outcome follows). */
export const STORAGE_COMMIT_BUDGET_MS = 1000;
export const DEFAULT_STORAGE_ROWS = 50;
export const MAX_STORAGE_ROWS = 200;
/** Table pages read in one request (one transaction, one consistent snapshot). */
export const MAX_STORAGE_PAGES = 4;
export const MAX_STORAGE_PREFS_FILES = 128;
export const DEFAULT_STORAGE_KEYS = 500;
export const MAX_STORAGE_KEYS = 500;
export const MAX_STORAGE_TABLES = 256;
export const MAX_STORAGE_COLUMNS = 256;
/** Max databases listed on links below device protocol 16. */
export const MAX_STORAGE_DATABASES = 16;
/** Max databases listed on device protocol 16 links (app databases first, with an `untracked` overflow count). */
export const MAX_STORAGE_DATABASES_V16 = 32;
/** Elements of a `stringSet` value sent at most (more: cut, read-only). */
export const MAX_STORAGE_SET_ELEMENTS = 500;
/** Storage writes per device: a burst, then this many per second (server and SDK alike). */
export const STORAGE_WRITE_BURST = 10;
export const STORAGE_WRITES_PER_SECOND = 5;
/** Requests the SDK keeps waiting for its storage worker; one more is answered `busy`. */
export const MAX_STORAGE_QUEUED = 8;
/** Write audit entries the server keeps (in memory, per server run). */
export const MAX_STORAGE_AUDIT = 1000;
/** Max bytes of a dashboard `storageWrite` frame (two 16 K values, JSON-escaped, and the rest). */
export const MAX_STORAGE_CLIENT_MESSAGE_BYTES = 256 * 1024;
/** Characters of a prefs name, key, database, table or column name the wire accepts. */
export const MAX_STORAGE_NAME_CHARS = 1024;
/** Characters of an SDK paging cursor at most (an opaque token: STORAGE_CURSOR_PATTERN). */
export const MAX_STORAGE_CURSOR_CHARS = 64;
/**
 * A paging cursor: an opaque token the SDK hands out and keeps the position of itself (never a key or primary key
 * value, which could be a credential). Valid for the prefs file / table it pages, on the link connection that gave it.
 */
export const STORAGE_CURSOR_PATTERN = /^c1\.[0-9a-f]{32}$/;
/** UTF-16 code units of a prefs key sent at most; a longer key is cut (`keyLength` its length) and read-only. */
export const MAX_STORAGE_KEY_UNITS = MAX_STORAGE_NAME_CHARS;

/**
 * One value, typed. `string` / `int` / `long` / `float` / `bool` / `stringSet` are SharedPreferences types; `string`,
 * `integer`, `real`, `blob`, `null` are SQLite storage classes (of the cell, not the column's affinity).
 * - Integers are decimal strings (`-9223372036854775808`), never JSON numbers: nothing may parse them into a Number.
 * - `float` / `real`: `bits` (`0x` + 8 / 16 lower-case hex digits, the raw IEEE bits) is the value; `v` is for display
 *   only. Compare-and-set compares bits: `0.0` is not `-0.0`.
 * - A cut value (`complete: false`, over MAX_STORAGE_VALUE_UNITS, or a set over MAX_STORAGE_SET_ELEMENTS) is read-only.
 * - `redacted`: the name or the content looks like a credential. `preview` (strings only): the text with the
 *   credentials replaced, when the rest is worth seeing (a JSON object with a `token` key). Never editable, never
 *   an `expected` value.
 */
export type StorageValue =
  | { t: 'string'; v: string; complete?: false; length?: number }
  | { t: 'int' | 'long' | 'integer'; v: string }
  | { t: 'float' | 'real'; v: string; bits: string }
  | { t: 'bool'; v: boolean }
  | { t: 'stringSet'; v: string[]; complete?: false }
  | { t: 'blob'; b64: string; size: number; complete: boolean }
  | { t: 'null' }
  | { t: 'redacted'; orig: StorageValueType; preview?: string };

export type StorageValueType = Exclude<StorageValue['t'], 'redacted'>;
export const STORAGE_VALUE_TYPES: readonly StorageValueType[] = [
  'string',
  'int',
  'long',
  'integer',
  'float',
  'real',
  'bool',
  'stringSet',
  'blob',
  'null',
];
/** Decimal integers as the wire writes them (range checked per type). */
export const STORAGE_INTEGER_PATTERN = /^(0|-?[1-9][0-9]*)$/;
export const STORAGE_FLOAT_BITS_PATTERN = /^0x[0-9a-f]{8}$/;
export const STORAGE_REAL_BITS_PATTERN = /^0x[0-9a-f]{16}$/;

/**
 * Result codes: `ok`, `conflict` (the current value is not `expected`; it is sent back, redacted),
 * `already_applied_or_concurrent` (the current value already is the new one: a retry after a lost answer, or another
 * writer; nothing was written), `concurrent_after_write` (another writer changed it right after this write),
 * `type_mismatch`, `constraint_failed`, `not_found`, `read_only:<reason>`, `invalid_identifier`,
 * `invalid_value[:nan_not_storable|nan_payload|lone_surrogate|too_large|…]`, `unsupported:<reason>`, `consent_required`, `unauthenticated`,
 * `needs_sdk`, `needs_profiling_session`, `busy`, `timeout`, `failed`.
 */
export type StorageCode = string;
export const STORAGE_CODE_PATTERN =
  /^(ok|conflict|already_applied_or_concurrent|concurrent_after_write|type_mismatch|constraint_failed|not_found|invalid_identifier|consent_required|unauthenticated|needs_sdk|needs_profiling_session|busy|timeout|failed|read_only:[a-z_]{1,32}|invalid_value(:[a-z_]{1,32})?|unsupported:[a-z_]{1,32})$/;

/** Why a table, column or cell can't be edited (`read_only:<reason>`). */
export type StorageReadOnlyReason =
  | 'no_explicit_pk'
  | 'pk_column'
  | 'view'
  | 'virtual'
  | 'internal'
  | 'redacted'
  | 'truncated'
  | 'library'
  | `unsupported:${string}`;

/** A file in `shared_prefs/` (name without `.xml`); `backupOnly`: only `<name>.xml.bak` is there (Android restores it). */
export interface StoragePrefsFile {
  name: string;
  backupOnly: boolean;
}

/** A database the app registered (`Lionscope.trackDatabase` or auto-registered on v16): `ok`, or `unsupported:closed` / `unsupported:driver`. */
export interface StorageDatabase {
  name: string;
  status: 'ok' | `unsupported:${string}`;
  /** v16. Library coordinate that owns this database (read-only in v1); absent for app databases and links below v16. */
  lib?: string;
  /** v16. True when registered automatically by the Room hook rather than `Lionscope.trackDatabase`. */
  auto?: boolean;
}

export interface StorageColumn {
  name: string;
  /** Declared type as written in the schema (`INTEGER`, `TEXT`, ``), affinity decides nothing on the wire. */
  type: string;
  notNull: boolean;
  /** 1-based position in the primary key, 0 when not part of it. */
  pk: number;
}

/** One table (or view, virtual table, SQLite / Room internal table) of a database. */
export interface StorageTable {
  name: string;
  kind: 'table' | 'view' | 'virtual' | 'internal';
  withoutRowid: boolean;
  columns: StorageColumn[];
  /** Primary key columns in key order; empty without an explicit primary key. */
  pk: string[];
  /** Why rows of it can't be edited at all (null: supported cells can be). */
  readOnly: StorageReadOnlyReason | null;
}

/** One row of a page: cells in the page's `columns` order, and the digest a delete must name (null when read-only). */
export interface StorageRow {
  cells: StorageValue[];
  digest: string | null;
}

/**
 * Which app (and which of its SDK links) a storage answer came from. `link` changes whenever the app's link is
 * another one: a new session, another app, the app restarted or reconnected. A write naming a `target` is refused
 * unless it still is the current one, so nothing read from one app, process or link is written to another.
 */
export interface StorageTarget {
  serial: string;
  packageName: string;
  link: number;
}

/** One table page of a database read (rows in primary key order, keyset paging). */
export interface StoragePage {
  table: string;
  columns: string[];
  pk: string[];
  readOnly: StorageReadOnlyReason | null;
  rows: StorageRow[];
  /** Pass back as `cursor` for the next page; null at the end. */
  nextCursor: string | null;
  /** Rows were left out to stay under MAX_STORAGE_REPLY_BYTES (`nextCursor` continues there). */
  truncated: boolean;
}

export interface StoragePrefsEntry {
  key: string;
  /** Present when `key` was cut (its full length): the entry is read-only. */
  keyLength?: number;
  value: StorageValue;
}

/** A page of a database read: `table`, optionally only some `columns` (exact names), from `cursor`, `limit` rows. */
export interface StoragePageRequest {
  table: string;
  columns?: string[];
  cursor?: string | null;
  limit?: number;
}

/** What to read: one prefs file (a key page), a database's schema (no `pages`), or up to MAX_STORAGE_PAGES pages. */
export type StorageReadInput =
  | { store: 'prefs'; name: string; cursor?: string | null; limit?: number }
  | { store: 'db'; name: string; pages?: StoragePageRequest[] };

/**
 * An edit (compare-and-set). Prefs: `update` a key's value (same type) or `remove` the key; database: `update` one cell or v12 `updateRow` multiple fields
 * of the row with primary key `pk` (values in key order) or `delete` that row (`rowDigest` from the read). `undoOf`:
 * the `opId` whose edit this one reverts (only an `undo` the server offered is accepted, on the link it was made on).
 * `target`: the answer's `target` the values were read from; the edit is refused when the app's link is another now.
 */
export interface StorageFieldValue {
  column: string;
  value: StorageValue;
}

export interface StorageFieldEdit {
  column: string;
  expected: StorageValue;
  value: StorageValue;
}

export type StorageWriteInput =
  | {
      store: 'prefs';
      name: string;
      op: 'update';
      key: string;
      expected: StorageValue;
      value: StorageValue;
      undoOf?: string;
      target?: StorageTarget;
    }
  | {
      store: 'prefs';
      name: string;
      op: 'remove';
      key: string;
      expected: StorageValue;
      target?: StorageTarget;
    }
  | {
      store: 'db';
      name: string;
      op: 'update';
      table: string;
      column: string;
      pk: StorageValue[];
      expected: StorageValue;
      value: StorageValue;
      undoOf?: string;
      target?: StorageTarget;
    }
  | {
      store: 'db';
      name: string;
      op: 'updateRow';
      table: string;
      pk: StorageValue[];
      edits: StorageFieldEdit[];
      undoOf?: string;
      target?: StorageTarget;
    }
  | {
      store: 'db';
      name: string;
      op: 'delete';
      table: string;
      pk: StorageValue[];
      rowDigest: string;
      target?: StorageTarget;
    };

/** The phase of a write's answer: `provisional` (prefs whose commit is still running), `final`. */
export type StorageWritePhase = 'provisional' | 'final';

/**
 * The outcome of one write. `phase` is absent when the SDK never answered (`timeout`, `busy`, refusals). Prefs:
 * `memory` (`applied`: read back from the app's instance equal to the new value), `persisted` (`commit()` true /
 * false / still running after STORAGE_COMMIT_BUDGET_MS), `observers` `posted_unverified` (Android was asked to notify
 * the app's listeners; whether they ran, or reacted, is not known). Database: `changes` (rows the statement changed, authoritative),
 * `totalChangesDelta` (informational: Room's own triggers count too), `observers` `room_invalidation` (Room was told
 * the table changed; not that any screen changed). `stored`: the value read back inside the same transaction (REAL
 * `-0.0` is stored as `0.0`: `normalized`). `undo`: the edit that reverts this one, only when it may be undone (an
 * `ok` final answer in time, prefs persisted). `late`: a final answer that arrived after the request had timed out.
 */
export interface StorageQueryInput {
  name: string;
  sql: string;
  target: StorageTarget;
  limit?: number;
  offset?: number;
}

export interface StorageQueryData {
  readOnly: boolean;
  columns: string[];
  rows: StorageValue[][];
  hasMore: boolean;
  truncated: boolean;
  offset: number;
}

export interface StorageWriteOutcome {
  opId: string;
  code: StorageCode;
  phase?: StorageWritePhase;
  late: boolean;
  /** v13 SQL console: projections are read-only and have no row-editor identity. */
  query?: StorageQueryData;
  /** Untrusted SQLite diagnostic, bounded to 1,024 characters. */
  queryError?: string;
  current?: StorageValue;
  stored?: StorageValue;
  /** v12 row edits: readback/conflicts by column and confirmed post-write primary key. */
  storedFields?: StorageFieldValue[];
  rowDigest?: string;
  currentFields?: StorageFieldValue[];
  pk?: StorageValue[];
  normalized?: boolean;
  memory?: 'applied' | 'not_applied';
  persisted?: boolean | 'timeout';
  observers?: 'posted_unverified' | 'room_invalidation';
  changes?: number;
  totalChangesDelta?: number;
  /** ms the SDK held the database transaction (or waited for `commit()`). */
  txMs?: number;
  undo?: StorageWriteInput;
  /** Human-readable explanation of a refusal or warning (never app values). */
  message?: string;
}

/** The answer to a storage request (dashboard `storage` message, agent tools). */
export type StorageResponse =
  | { ok: false; code: StorageCode; message: string }
  | {
      ok: true;
      kind: 'list';
      target: StorageTarget;
      prefs: StoragePrefsFile[];
      prefsTruncated: boolean;
      databases: StorageDatabase[];
      /** v16. Databases that did not fit the 32-database cap (omitted when 0 or on links below v16). */
      untracked?: number;
    }
  | {
      ok: true;
      kind: 'prefs';
      target: StorageTarget;
      name: string;
      entries: StoragePrefsEntry[];
      nextCursor: string | null;
      truncated: boolean;
    }
  | {
      ok: true;
      kind: 'schema';
      target: StorageTarget;
      name: string;
      tables: StorageTable[];
      tablesTruncated: boolean;
    }
  | {
      ok: true;
      kind: 'pages';
      target: StorageTarget;
      name: string;
      pages: StoragePage[];
      txMs: number;
    }
  | { ok: true; kind: 'write'; target: StorageTarget; outcome: StorageWriteOutcome }
  | { ok: true; kind: 'query'; target: StorageTarget; outcome: StorageWriteOutcome }
  /** The server's write audit, oldest first (no values). */
  | { ok: true; kind: 'audit'; entries: StorageAuditEntry[] };

/**
 * One write in the server's audit (no values: neither old, new, expected nor stored). `field`: the key or column
 * (a credential-looking name is `[redacted-name]`); `pkDigest`: SHA-256 of the row's primary key (canonical JSON).
 */
export interface StorageAuditEntry {
  ts: number;
  opId: string;
  serial: string;
  packageName: string;
  store: 'prefs' | 'db';
  name: string;
  table: string | null;
  field: string | null;
  pkDigest: string | null;
  op: 'update' | 'updateRow' | 'remove' | 'delete' | 'query';
  code: StorageCode;
  phase: StorageWritePhase | null;
  late: boolean;
  persisted: boolean | 'timeout' | null;
  changes: number | null;
  totalChangesDelta: number | null;
}

/** What replaces a credential-looking key or column name in the audit. */
export const STORAGE_REDACTED_NAME = '[redacted-name]';

// ---------------------------------------------------------------------------
// Server → dashboard
// ---------------------------------------------------------------------------

export interface Permissions {
  deviceControl: boolean;
  networkBodies: boolean;
  storageRead: boolean;
  storageWrite: boolean;
}

export const DEFAULT_PERMISSIONS: Readonly<Permissions> = Object.freeze({
  deviceControl: true,
  networkBodies: true,
  storageRead: true,
  storageWrite: true,
});

export interface DiscoveredWirelessDevice {
  instanceName: string;
  host: string;
  port: number;
  target: string;
  serial: string;
  connected: boolean;
}

export type QrPairingUpdate =
  | { sessionId: string; status: 'waiting' }
  | { sessionId: string; status: 'pairing'; target: string }
  | {
      sessionId: string;
      status: 'paired';
      target: string;
      host: string;
      connectedSerial: string | null;
      /** Discovered connect endpoint when automatic connect was skipped (e.g. public IP requiring review). */
      discoveredTarget?: string;
      connectNote?: string;
    }
  | { sessionId: string; status: 'failed'; message: string }
  | { sessionId: string; status: 'expired' }
  | { sessionId: string; status: 'cancelled' };

export type WirelessActionResult =
  | { action: 'connect'; ok: true; serial: string; target: string; alreadyConnected: boolean }
  | { action: 'connect'; ok: false; message: string }
  | { action: 'disconnect'; ok: true; target: string }
  | { action: 'disconnect'; ok: false; message: string }
  | {
      action: 'pair';
      ok: true;
      target: string;
      host: string;
      /** Serial connected after pairing (from explicit connect port or mDNS discovery), or null if user must enter connect port. */
      connectedSerial: string | null;
      /** Discovered connect endpoint when automatic connect was skipped (e.g. public IP requiring review). */
      discoveredTarget?: string;
      /** Non-fatal note if pairing succeeded but follow-up connect failed or needs a manual connect port. */
      connectNote?: string;
    }
  | { action: 'pair'; ok: false; message: string }
  | { action: 'mdns'; ok: true; services: DiscoveredWirelessDevice[] }
  | { action: 'mdns'; ok: false; message: string }
  | {
      action: 'startQr';
      ok: true;
      sessionId: string;
      payload: string;
      serviceName: string;
      expiresAt: number;
    }
  | { action: 'startQr'; ok: false; message: string }
  | {
      action: 'tcpip';
      ok: true;
      usbSerial: string;
      serial: string;
      target: string;
      port: number;
      alreadyConnected: boolean;
    }
  | {
      action: 'tcpip';
      ok: false;
      /** True when the device reported a public Wi-Fi IP and the user must confirm exact serial + host + port first. */
      needsPublicConfirmation: true;
      /** One-shot confirmation token bound on the server to the WS connection, USB serial, and exact target. */
      confirmationId: string;
      usbSerial: string;
      host: string;
      port: number;
      target: string;
      message: string;
    }
  | { action: 'tcpip'; ok: false; needsPublicConfirmation?: false; message: string };

export interface AndroidCliCapabilities {
  deltaInstall: boolean;
  annotatedScreenshot: boolean;
  screenResolve: boolean;
  systemtrace: boolean;
  systemtracePrepare: boolean;
  composeTracing: boolean;
  heapdump: boolean;
  analyze: boolean;
  profilerSession: boolean;
  experimental: { leakcanary: boolean };
}

export interface AndroidCliStatusView {
  installed: boolean;
  source: 'flag' | 'env' | 'env_invalid' | 'path' | 'local_bin' | 'none';
  path: string | null;
  version: string | null;
  probedAt: string;
  capabilities: AndroidCliCapabilities;
  hints: {
    code: 'install_android_cli' | 'upgrade_android_cli' | 'invalid_env_override';
    message: string;
    docsUrl: string;
  }[];
}

export type ServerMessage =
  | { type: 'androidCli'; androidCli: AndroidCliStatusView }
  | {
      type: 'hello';
      protocolVersion: number;
      serverVersion: string;
      bufferWindowMs: number;
      /** 0.13.0. What the server's storage flags allow (absent on older servers: `off`). */
      storageConsent?: StorageConsent;
      /** Runtime permissions; absent on servers without permission settings. */
      permissions?: Permissions;
    }
  | { type: 'permissions'; permissions: Permissions }
  | { type: 'devices'; devices: DeviceInfo[] }
  /** Every AVD (off or running) and its state; sent on connect, on refresh and on every state change. */
  | { type: 'emulators'; emulators: EmulatorInfo[] }
  | { type: 'apps'; serial: string; apps: AppInfo[] }
  | { type: 'session'; session: SessionState }
  /** Sent on connect and when a new session starts: full ring-buffer contents. */
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'cpu'; sample: CpuSample }
  | { type: 'memory'; sample: MemorySample }
  | { type: 'frames'; sample: FrameSample }
  | { type: 'logs'; entries: LogEntry[] }
  | { type: 'event'; event: TimelineEvent }
  /** Removes a previously emitted startup marker when a run correction clears its TTID or TTFD. */
  | { type: 'eventRemoved'; kind: TimelineEventKind; startupRunId: number }
  /**
   * Screen span update. If a span with the same `start` exists, replace it (the server re-sends a span with
   * `end` set when it closes on SDK disconnect / session stop). Otherwise it is a new top screen: close the
   * previous open span at `span.start` and append. Snapshots hold the authoritative list.
   */
  | { type: 'screen'; span: ScreenSpan }
  /**
   * Authoritative replacement of the session's `screens` span list without touching other live metric buffers
   * (emitted when a Protocol 16 startup replay discards or lowers an open pre-welcome placeholder span).
   */
  | { type: 'screens'; screens: ScreenSpan[] }
  | { type: 'breakdown'; sample: FrameBreakdownSample }
  | { type: 'stall'; sample: StallSample }
  | { type: 'strictmode'; sample: StrictModeSample }
  | { type: 'inflate'; sample: InflateSample }
  | { type: 'viewtree'; sample: ViewTreeSample }
  /** 0.12.0. A saved-state report of the SDK. */
  | { type: 'savedState'; sample: SavedStateSample }
  /** 0.12.0. A TransactionTooLarge failure, new or updated (upsert by `failure.id`). */
  | { type: 'transactionFailure'; failure: TransactionFailure }
  /** An app startup run, new or updated (upsert by `run.id`). */
  | { type: 'appStartup'; run: AppStartupRun }
  /** Removes app startup runs evicted from the server's retained set (server-authoritative eviction). */
  | { type: 'appStartupRemoved'; ids: number[] }
  /**
   * 0.12.0. An Activity instance of the SDK, new or changed (upsert by `pid` and `id`). Closed ones leave by the
   * window like other samples (by `closedAt`); snapshots hold the authoritative list.
   */
  | { type: 'savedStateInstance'; instance: SavedStateInstance }
  /** 0.5.0. A new Inspector snapshot (answer to `inspect`, from any client); replaces the previous one. */
  | { type: 'inspection'; snapshot: InspectorSnapshot }
  /** 0.5.0. The current Inspector selection changed (null = cleared); sent on connect too. */
  | { type: 'inspectorSelection'; selection: InspectorSelection | null }
  /**
   * 0.7.0. An HTTP exchange started or changed (a response arrived, it failed): upsert by `exchange.id`. A live
   * stream; snapshots hold the authoritative list.
   */
  | { type: 'http'; exchange: HttpExchange }
  /** 0.7.0. Answer to `getHttpExchange` (to that client only); `exchange` null when it is no longer kept. */
  | { type: 'httpExchange'; id: number; exchange: HttpExchangeDetail | null }
  /** 0.7.0. The session's mock rules; sent on connect and on every change (including the SDK's confirmation). */
  | { type: 'networkMocks'; mocks: NetworkMocksState }
  /**
   * 0.8.0. The answer to this client's `setViewProperty` or `revertViewProperties` (`requestId` is the client's own).
   * `liveEdits`: the app's live edits in effect after it (when the SDK answered). After a change a new `inspection`
   * of the device follows on its own, keeping the selection on the same view.
   */
  | {
      type: 'viewEdit';
      requestId: number;
      ok: boolean;
      error?: ViewEditError;
      message?: string;
      liveEdits?: number;
    }
  /** 0.10.0. Every location Lionscope has put on a device; sent on connect and on every change. */
  | { type: 'locations'; locations: DeviceLocation[] }
  /** 0.13.0. The answer to this client's `storageList` / `storageRead` / `storageWrite` (`requestId` is the client's). */
  | { type: 'storage'; requestId: number; response: StorageResponse }
  /**
   * 0.13.0. The final outcome of a write that came after its answer (a late SDK answer after `timeout`, or a prefs
   * commit that finished after a `provisional` answer), to every client. Never undoable.
   */
  | { type: 'storageOutcome'; serial: string; outcome: StorageWriteOutcome }
  /** Answer to this client's wireless device action (`connectDevice` / `disconnectDevice` / ...). */
  | { type: 'wirelessResult'; requestId: number; result: WirelessActionResult }
  /** Status transition of a client's active QR pairing session (`startQrPairing`). */
  | { type: 'qrPairing'; update: QrPairingUpdate }
  /** `code` includes `inspect_failed` (with a human-readable message) for a failed `inspect`. */
  | { type: 'error'; message: string; code?: string };

export type ServerMessageType = ServerMessage['type'];

/**
 * Control messages are always delivered. Every other server message type is a "live" stream that may be
 * dropped for a slow client, which is then resynced with a `snapshot`. New streams (e.g. Phase 2 SDK data)
 * are therefore droppable by default; only add a type here if losing it would desync the dashboard.
 */
export const CONTROL_SERVER_MESSAGE_TYPES: ReadonlySet<ServerMessageType> = new Set([
  'hello',
  'permissions',
  'androidCli',
  'devices',
  'emulators',
  'apps',
  'session',
  'snapshot',
  'inspection',
  'inspectorSelection',
  'httpExchange',
  'networkMocks',
  'viewEdit',
  'locations',
  'storage',
  'storageOutcome',
  'wirelessResult',
  'qrPairing',
  'error',
]);

// ---------------------------------------------------------------------------
// Dashboard → server
// ---------------------------------------------------------------------------

export type ClientMessage =
  /** Also refreshes the AVD list (`emulators`). */
  | { type: 'refreshDevices' }
  /**
   * Refused with an `error` when the AVD is unknown or already running; if the emulator process later exits
   * unexpectedly (while booting or running) the server sends `error` with code `emulator_exited`.
   */
  | { type: 'bootEmulator'; avdName: string; mode: BootMode }
  /**
   * Shut down a running emulator, after ending a profiling session on it. One this server did not boot is shut
   * down only with `confirmUnmanaged: true` (the dashboard asks the user first), otherwise refused with an
   * `error`. Graceful (gRPC SHUTDOWN, which saves the Quick Boot snapshot unless it was started with
   * -no-snapshot-save), then `adb emu kill` on its serial as a fallback.
   */
  | { type: 'shutdownEmulator'; avdName: string; confirmUnmanaged?: boolean }
  | { type: 'listApps'; serial: string }
  | { type: 'startSession'; serial: string; packageName: string }
  | { type: 'stopSession' }
  /** Change SDK options for the current session (partial). The server answers with an updated `session`. */
  | {
      type: 'setSdkOptions';
      stallThresholdMs?: number;
      strictMode?: boolean;
      inflateTracking?: boolean;
      /** 0.9.0 (dashboard protocol 8). */
      rxTracking?: boolean;
      /** 0.12.0 (dashboard protocol 10). */
      savedStateTracking?: boolean;
    }
  /**
   * 0.5.0. Capture an Inspector snapshot of `serial`'s screen: from the SDK when the session's app on that device is
   * linked at device protocol ≥ 4 and on top, else from uiautomator. Answered with `inspection` (to every client) or
   * `error` code `inspect_failed`. At most one capture runs per device; a second request joins it.
   */
  | { type: 'inspect'; serial: string }
  /** 0.5.0. Select a node of the current snapshot (null clears). Answered with `inspectorSelection` to every client. */
  | { type: 'selectInspectorNode'; snapshotId: string; nodeId: number | null }
  /**
   * 0.5.2. This dashboard shows the Inspector for `serial` (the Inspector view, or the Inspector tab, while the page is
   * visible); null = it no longer does. While any client focuses a device, and for INSPECT_LINK_LINGER_MS after the
   * last `inspect` of it (from any client or agent), the server keeps an inspect-only SDK link to that device, so
   * Inspect gets the SDK tree without a profiling session. Re-sent on reconnect; the latest per client wins.
   */
  | { type: 'inspectorFocus'; serial: string | null }
  /** 0.7.0. Headers and bodies of one exchange; answered with `httpExchange` to this client. */
  | { type: 'getHttpExchange'; id: number }
  /**
   * 0.7.0. Create a mock rule for the running session, or replace the one with `rule.id`. Refused with an `error`
   * (code `setNetworkMock_failed`) without a session, over MAX_NETWORK_MOCKS or MAX_MOCK_SET_BODY_BYTES, or for an
   * unknown id; answered with the `networkMocks` broadcast. May be up to MAX_MOCK_CLIENT_MESSAGE_BYTES.
   */
  | { type: 'setNetworkMock'; rule: NetworkMockInput }
  /** 0.7.0. Remove one rule (`id`), or every rule (`id` absent). Answered with `networkMocks`. */
  | { type: 'clearNetworkMocks'; id?: string }
  /**
   * 0.8.0. Edit a property of a View of the current snapshot live (`editableProperties`), until it is reverted, the app
   * sets it itself or the view is recreated. `requestId` is the client's own (0..2^31-1), echoed in `viewEdit`.
   */
  | {
      type: 'setViewProperty';
      requestId: number;
      snapshotId: string;
      nodeId: number;
      property: ViewProperty;
      value: ViewPropertyValue;
    }
  /**
   * 0.8.0. Revert live edits of the current snapshot's app: one property (or the four sides of `padding` / `margin`)
   * of the view `nodeId`, every property of it (no `property`), or every edit in the app (no `nodeId`).
   */
  | {
      type: 'revertViewProperties';
      requestId: number;
      snapshotId: string;
      nodeId?: number;
      property?: ViewProperty | ViewPropertyGroup;
    }
  /**
   * 0.10.0. Put `serial` at this point (WGS 84 degrees) until `clearLocation`. Answered with the `locations` broadcast,
   * a refusal (a physical device below Android 12, one that refuses mock locations) with `setLocation_failed`.
   */
  | { type: 'setLocation'; serial: string; latitude: number; longitude: number }
  /**
   * 0.10.0. Undo `setLocation`: a physical device gets its real location back, an emulator the GPS fix it had before.
   * Answered with the `locations` broadcast.
   */
  | { type: 'clearLocation'; serial: string }
  /**
   * 0.13.0. Storage inspector (needs --allow-storage-read; writes --allow-storage-write too): list the prefs files and
   * registered databases of the session's app, read one, or edit one value. Answered with `storage` (same
   * `requestId`, the client's own 0..2^31-1). `storageWrite` frames may be up to MAX_STORAGE_CLIENT_MESSAGE_BYTES.
   */
  | { type: 'storageList'; requestId: number }
  | { type: 'storageRead'; requestId: number; read: StorageReadInput }
  | { type: 'storageWrite'; requestId: number; write: StorageWriteInput }
  | { type: 'storageQuery'; requestId: number; query: StorageQueryInput }
  /** 0.13.0. The server's storage write audit (needs --allow-storage-read): answered with `storage` (`kind: 'audit'`). */
  | { type: 'storageAudit'; requestId: number }
  /** Connect to a wireless ADB device (`host:port` or mDNS serial); answered with `wirelessResult`. */
  | { type: 'connectDevice'; requestId: number; address: string }
  /** Disconnect a wireless ADB device (`host:port` or mDNS serial); answered with `wirelessResult`. */
  | { type: 'disconnectDevice'; requestId: number; serial: string }
  /**
   * Pair an Android 11+ wireless device (`adb pair <address> <code>`) and optionally connect on the
   * separate connect port (or via mDNS discovery). The pairing code is never stored, logged, or echoed.
   */
  | {
      type: 'pairDevice';
      requestId: number;
      address: string;
      code: string;
      connectAddress?: string;
    }
  /** List wireless devices discovered via `adb mdns services` (`_adb-tls-connect._tcp`). */
  | { type: 'listMdnsServices'; requestId: number }
  /** Start an ephemeral QR pairing session; answered with `wirelessResult` (`startQr`) + `qrPairing` updates. */
  | { type: 'startQrPairing'; requestId: number }
  /** Cancel an active QR pairing session (stops polling and erases its ephemeral password). */
  | { type: 'cancelQrPairing'; sessionId: string }
  /** Switch a USB physical device to TCP/IP mode (`adb tcpip <port>`) and connect over Wi-Fi. */
  | {
      type: 'enableWirelessTcpip';
      requestId: number;
      serial: string;
      port?: number;
      /** One-shot dashboard confirmation bound to the server-issued confirmationId, serial, and exact `host:port`. */
      confirmPublic?: { confirmationId: string; target: string };
    };

/** Max accepted size of a dashboard → server frame, in bytes (`setNetworkMock` excepted). */
export const MAX_CLIENT_MESSAGE_BYTES = 4096;
/** `setNetworkMock` frames: a 256 KB body, JSON-escaped, and the rest of the rule. */
export const MAX_MOCK_CLIENT_MESSAGE_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// In-app SDK ↔ server (device gateway)
//
// Plain TCP, one JSON object per line (UTF-8, `\n`-terminated), over `adb reverse tcp:8700`. The SDK sends
// `hello` first. All `ts` / `deviceWallMs` values are device wall-clock epoch ms; the server converts them to
// the laptop clock. Golden examples: `protocol/fixtures/device-messages.ndjson` (shared by SDK and server tests).
// ---------------------------------------------------------------------------

/**
 * Highest device protocol version this build speaks. The SDK sends its own in `hello`; the server accepts any
 * version from MIN_DEVICE_PROTOCOL_VERSION to MAX_DEVICE_PROTOCOL_VERSION and answers
 * `welcome.protocolVersion = min(sdk, server)`. Both sides only use message types available in the negotiated
 * version, and the server ignores (counts) unknown `type`s instead of closing the link, so from 0.1.1 on, newer
 * SDKs keep working against older servers and vice versa. (A 0.1.0 server rejects any `protocolVersion` other
 * than 1 and closes the link on unknown types.)
 */
export const DEVICE_PROTOCOL_VERSION = 16;
export const MIN_DEVICE_PROTOCOL_VERSION = 1;
/**
 * Message types per negotiated version. v1: hello, screen, frames, heartbeat / welcome, bye.
 * v2 adds SDK → server `stall` and `strictmode`, and server → SDK `config`. Neither side sends a v2 type on a
 * link negotiated at 1.
 * v3 adds SDK → server `inflate` and `viewtree`, and the `config.inflateTracking` field (a v2 SDK ignores it).
 * v4 adds server → SDK `inspect` and SDK → server `inspectBegin`, `inspectNodes` and `inspectError`.
 * v5 adds `welcome.mode`: `session` (a profiling session: every collector runs, as before) or `inspect` (an
 * inspect-only link outside a session: the SDK sends only `hello`, `screen` and `heartbeat` and answers `inspect`;
 * no FrameMetrics, watchdog, StrictMode, inflate or view-tree reports, and the server sends no `config`). A missing
 * `mode` means `session` (servers before v5 only link during a session). Links below v5 are never welcomed in
 * `inspect` mode.
 * v6 (0.6.0): Inspector nodes may be composables (`composable`, `destination`) under AndroidComposeView nodes
 * (`composition`), and `screen.kind` may be `destination`, in both modes. Both are SDK → server only; an SDK sends
 * none of it on a link negotiated below 6 (a destination is then a `fragment`).
 * v7 adds the network inspector, on `session` links only: SDK → server `httpRequest`, `httpResponse` and
 * `mocksApplied`, and server → SDK `mocks` and `mock` (a rule set, see GatewayMessage). `httpRequest` /
 * `httpResponse` lines may be up to MAX_HTTP_LINE_BYTES.
 * v8 (0.8.0): live view edits. Inspector View nodes carry `view` (their key and editable state) and `inspectBegin`
 * `liveEdits`; server → SDK `setViewProperty` and `revertViewProperties`, answered by `viewPropertyResult`. The SDK
 * applies edits only on a link with the link proof (a v7+ session link), else it answers `unauthenticated`. Below v8
 * neither side sends any of it.
 * v9 (0.9.0): stall origins. `stall` may carry `outerFrames`, `rx` and `coroutine` (all optional), and `config`
 * carries `rxTracking` (appended last, v9 links only). Below v9 neither side sends them.
 * v10 (0.12.0): saved state. SDK → server `savedState` (session links only) with `instanceId`, and `liveActivities`
 * (session links only: the Activity objects alive in the app, each numbered and linked to the one a configuration
 * change replaced), and `config` carries `savedStateTracking` (appended last, v10 links only). Below v10 neither side
 * sends them. Pre-release v10 builds send `savedState` without `instanceId` and no `liveActivities`: both are
 * optional to the server.
 * v11 (0.13.0): the storage inspector, on `session` links only. Server → SDK `storageList`, `storageRead` and
 * `storageWrite`, answered by `storageListResult`, `storageReadResult` and `storageWriteResult` (lines up to
 * MAX_STORAGE_LINE_BYTES); `config` carries `storageConsent` (appended last, v11 links only; absent = `off`). The
 * server sends them only on a link whose welcome carried the link proof and only as far as its consent flags allow;
 * the SDK answers only on such a link and within the consent it was told (none of these types is in its
 * `UnprovenType` allowlist). Below v11 neither side sends any of it.
 * v12: original Storage values and atomic `updateRow` edits (including primary keys). Row outcomes carry
 * `storedFields`, `currentFields`, the confirmed `pk` and `rowDigest`. Older negotiated links retain v11 behavior.
 */
export const DEVICE_PROTOCOL_V2 = 2;
export const DEVICE_PROTOCOL_V3 = 3;
export const DEVICE_PROTOCOL_V4 = 4;
export const DEVICE_PROTOCOL_V5 = 5;
export const DEVICE_PROTOCOL_V6 = 6;
export const DEVICE_PROTOCOL_V7 = 7;
export const DEVICE_PROTOCOL_V8 = 8;
export const DEVICE_PROTOCOL_V9 = 9;
export const DEVICE_PROTOCOL_V10 = 10;
export const DEVICE_PROTOCOL_V11 = 11;
export const DEVICE_PROTOCOL_V12 = 12;
/** SQL console on the registered Room connection. */
export const DEVICE_PROTOCOL_V13 = 13;
/** Original Network values and request completeness for copying a captured request as cURL. */
export const DEVICE_PROTOCOL_V14 = 14;
/** App startup milestones and phase breakdown (`appStartup`, session links only). */
export const DEVICE_PROTOCOL_V15 = 15;
/**
 * Per-screen timelines and library attribution (ADR 0005): `spans`, `methodStats` (with `truncated` and optional
 * `calls`, `probeNsPerCall`, `untracked`), `screen.visit` / `screen.monoNs`, clock `anchor` on `hello`, `heartbeat`
 * and `spans`, `httpRequest.lib` / `httpRequest.startup`, storage database `lib` / `auto`, listing `untracked` and
 * 32-database cap (16 below v16), and `library` table read-only reason (`unsupported:library` below v16).
 */
export const DEVICE_PROTOCOL_V16 = 16;

// ---------------------------------------------------------------------------
// Per-screen timelines & library labels (device protocol v16, ADR 0005)
// ---------------------------------------------------------------------------

/** Non-negative 64-bit decimal nanosecond string (fits signed int64; checked against Long.MAX_VALUE). */
export const MONO_NS_PATTERN = /^(0|[1-9][0-9]{0,18})$/;
/** Max spans in one `spans` batch (lines also stay under MAX_DEVICE_LINE_BYTES). */
export const MAX_SPANS_PER_BATCH = 512;
export const MAX_SPAN_NAME_CHARS = 256;
/** Max characters of a library coordinate label (`group:artifact`, e.g. `androidx.work:work-runtime`). */
export const MAX_LIB_NAME_CHARS = 200;
/** Max rows in one `methodStats` message (top 200 by inclusive total time). */
export const MAX_METHOD_STATS_ROWS = 200;
export const MAX_METHOD_NAME_CHARS = 256;
/** Upper bound on calibrated probe cost per call (ns): 1 ms is far above any real probe. */
export const MAX_PROBE_NS_PER_CALL = 1_000_000;

/** Back-to-back CLOCK_MONOTONIC ns and device wall-clock epoch ms reading for timeline clock mapping. */
export interface ClockAnchor {
  /** Monotonic nanoseconds (`System.nanoTime()`) as a decimal string. */
  monoNs: string;
  /** Device wall-clock epoch ms (`System.currentTimeMillis()`). */
  wallMs: number;
}

export const SPAN_KINDS = [
  'api',
  'db',
  'inflate',
  'lifecycle',
  'message',
  'task',
  'image',
  'compose',
  'method',
  'custom',
] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];

/** Optional cross-reference from a span to another record (e.g. an HTTP exchange id). */
export interface SdkSpanRef {
  http?: number;
}

/** One timed span emitted by the SDK recorder on a v16 link. */
export interface SdkSpan {
  id: number;
  parent?: number;
  visit?: number;
  /** True when the SDK also emitted an `android.os.Trace` section (skipped during Perfetto export). */
  sectioned?: true;
  /** True when flushed from the pre-session startup buffer. */
  startup?: true;
  /**
   * True when the span measures asynchronous or cross-thread work (e.g. Glide/Coil image loads or
   * worker-thread HTTP requests) whose `thread` records the initiating thread rather than
   * synchronous blocking execution; omitted on synchronous spans.
   */
  async?: true;
  kind: SpanKind;
  name: string;
  lib?: string;
  /** `'main'` for the main thread, or the positive Linux TID (`Process.myTid()`). */
  thread: 'main' | number;
  /** Monotonic start timestamp in nanoseconds (decimal string). */
  startNs: string;
  /** Span duration in nanoseconds (decimal string). */
  durNs: string;
  ref?: SdkSpanRef;
}

/** One inclusive aggregate row in a per-visit `methodStats` message. */
export interface MethodStatsRow {
  lib: string;
  method?: string;
  count: number;
  /** Inclusive total duration in nanoseconds (decimal string). */
  totalNs: string;
  /** Maximum observed single-call duration in nanoseconds (decimal string, lower bound). */
  maxNs: string;
}
/** Max bytes of one `httpRequest` / `httpResponse` line on a v7 link (a 64 KB body, JSON-escaped, and headers). */
export const MAX_HTTP_LINE_BYTES = 256 * 1024;
/** Max bytes of one server → SDK line (a `mock` with a 256 KB body in base64); the SDK skips longer ones. */
export const MAX_GATEWAY_LINE_BYTES = 512 * 1024;
/**
 * v7 link proof. Anything on the phone can listen on 127.0.0.1:8700 while no `adb reverse` maps it, and the SDK can't
 * tell that listener from the server; network capture and mocks therefore need proof that the server is the one
 * adb trusts. Before welcoming a v7 `session` link whose hello carries a `nonce`, the server makes a fresh random
 * key (LINK_KEY_BYTES) and hands it to the app over adb: `am broadcast -n <package>/<LINK_KEY_RECEIVER> --es key
 * <hex> --ei pid <hello.pid>`. The receiver is exported but guarded by `android.permission.DUMP`, which only the
 * shell and the system hold, so no other app can set the key; it keeps the key only when `pid` is its own process.
 * Once the broadcast completed, the welcome carries `proof` = hex(HMAC-SHA256(key, `<nonce>:<protocolVersion>:<mode>`)).
 * The SDK turns capture and mocks on only when the proof matches the key it holds. Frames, screens, stalls, layouts
 * and Inspector trees don't need the proof (as before 0.7.0).
 */
export const LINK_KEY_RECEIVER = 'io.github.risyadul.lionscope.LinkKeyReceiver';
export const LINK_KEY_BYTES = 32;
/** `hello.nonce`: 16 random bytes, lower-case hex. */
export const LINK_NONCE_PATTERN = /^[0-9a-f]{32}$/;
/** `welcome.proof`: an HMAC-SHA256, lower-case hex. */
export const LINK_PROOF_PATTERN = /^[0-9a-f]{64}$/;
/** An inspect-only link stays mapped this long after the last `inspect` of its device (and while a client focuses it). */
export const INSPECT_LINK_LINGER_MS = 5 * 60_000;
/**
 * A fresh inspect-only mapping gets this long for an SDK to connect before `inspect` falls back (`sdk_linking`): it
 * covers the SDK's 1 s / 2 s / 5 s reconnect backoff plus its connect timeout.
 */
export const INSPECT_LINK_WAIT_MS = 6000;
/** Max serialized bytes of one `inspectNodes` line (well under MAX_DEVICE_LINE_BYTES). */
export const MAX_INSPECT_CHUNK_BYTES = 32 * 1024;
/** Max total bytes of one `inspect` answer (all its lines); the SDK sends `inspectError failed` instead of more. */
export const MAX_INSPECT_ANSWER_BYTES = 8 * 1024 * 1024;
/** The server gives up on an `inspect` request after this long without the last chunk. */
export const INSPECT_TIMEOUT_MS = 5000;
/**
 * Highest `hello.protocolVersion` the server accepts (and negotiates down). It bounds the field to a plausible
 * range: anything above is garbage, not a future SDK.
 */
export const MAX_DEVICE_PROTOCOL_VERSION = 1000;
/** Port the SDK connects to on the device (`adb reverse tcp:8700 tcp:<gateway port>`). */
export const DEVICE_LINK_PORT = DEFAULT_DEVICE_GATEWAY_PORT;
/** Max bytes per line from the SDK (a frames batch at 120 Hz × 0.5 s is ~10 KB). */
export const MAX_DEVICE_LINE_BYTES = 64 * 1024;
/** Max frames per `frames` message. */
export const MAX_SDK_FRAMES_PER_BATCH = 256;

/** One frame from `Window.OnFrameMetricsAvailableListener`, durations in ms. */
export interface SdkFrame {
  /** Device wall-clock ms of INTENDED_VSYNC (API 26+; callback time below). */
  ts: number;
  totalMs: number;
  inputMs: number;
  animationMs: number;
  layoutMs: number;
  drawMs: number;
  syncMs: number;
  commandMs: number;
  swapMs: number;
  delayMs: number;
  /** GPU_DURATION (API 31+), else null. */
  gpuMs: number | null;
  /** DEADLINE (API 31+), else null. */
  deadlineMs: number | null;
  /** FIRST_DRAW_FRAME: first frame of a window (layout-heavy by nature). */
  firstDraw: boolean;
}

export type DeviceMessage =
  | {
      type: 'hello';
      protocolVersion: number;
      sdkVersion: string;
      packageName: string;
      processName: string;
      pid: number;
      apiLevel: number;
      deviceWallMs: number;
      refreshRateHz: number;
      /** v7. A fresh random challenge for the link proof (LINK_NONCE_PATTERN); absent from older SDKs. */
      nonce?: string;
      /** v16. Clock anchor pair read back-to-back for monotonic ↔ wall-clock mapping. */
      anchor?: ClockAnchor;
    }
  /** The top screen changed; `screen: null` when the app went to background. */
  | {
      type: 'screen';
      ts: number;
      screen: ScreenRef | null;
      /** v16. Monotonically increasing per-process screen visit id. */
      visit?: number;
      /** v16. Monotonic timestamp (`System.nanoTime()`) as a decimal string. */
      monoNs?: string;
    }
  | {
      type: 'frames';
      window: string;
      intervalMs: number;
      frames: SdkFrame[];
      /** Frames FrameMetrics dropped before the SDK saw them (`dropCountSinceLastInvocation`); absent = 0. */
      droppedFrames?: number;
    }
  | {
      type: 'heartbeat';
      ts: number;
      droppedMessages: number;
      /** v16. Clock anchor pair read back-to-back (sent only on negotiated v16+ links). */
      anchor?: ClockAnchor;
    }
  /** v2. A main-thread block ≥ the configured threshold; sent when the block ends (or is cut at 30 s). */
  | {
      type: 'stall';
      ts: number;
      durationMs: number;
      frames: StackFrame[];
      samples: number;
      truncated: boolean;
      screen: string | null;
      debugger: boolean;
      /** v9. Sent only when `truncated` cut frames off before them (StallSample.outerFrames). */
      outerFrames?: StackFrame[];
      /** v9 (StallSample.rx). */
      rx?: StallRx;
      /** v9 (StallSample.coroutine). */
      coroutine?: string;
    }
  /** v2. Coalesced StrictMode violation(s) with the same violation + stack, at most one per stack per second. */
  | {
      type: 'strictmode';
      ts: number;
      policy: StrictModePolicy;
      violation: string;
      message: string | null;
      frames: StackFrame[];
      count: number;
      screen: string | null;
    }
  /** v3. Coalesced layout inflations per (layout, screen, nested), at most one per key per flush window. */
  | {
      type: 'inflate';
      ts: number;
      layout: string | null;
      label: string | null;
      library: boolean;
      nested: boolean;
      screen: string | null;
      count: number;
      totalMs: number;
      maxMs: number;
      views: number;
    }
  /** v3. A screen's view hierarchy, once per screen visit after its first frame. */
  | {
      type: 'viewtree';
      ts: number;
      screen: string | null;
      window: string;
      views: number;
      viewGroups: number;
      maxDepth: number;
      deepestPath: ViewPathNode[];
      topClasses: { className: string; count: number }[];
    }
  /**
   * v4. Start of the answer to gateway `inspect` with the same `requestId`: the snapshot was taken on the main thread
   * at `ts`; `nodeCount` nodes follow in `inspectNodes` chunks (seq 0, 1, …; the one with `last: true` ends it).
   * Node ids are pre-order indexes; windows are bottom-most first.
   */
  | {
      type: 'inspectBegin';
      requestId: number;
      ts: number;
      screen: string | null;
      display: { width: number; height: number; rotation: number };
      windows: InspectorWindow[];
      nodeCount: number;
      truncated: boolean;
      captureMs: number;
      /**
       * True when a window holds an AndroidComposeView. On v6 its node says whether its composition was read
       * (`composition`); before, the server prefers uiautomator for a Compose top window.
       */
      compose: boolean;
      /** v8. Live edits in effect in the app's process (InspectorSnapshot.liveEdits). */
      liveEdits?: number;
    }
  /** v4. One chunk of the snapshot's nodes (complete InspectorNode objects, in id order), at most MAX_INSPECT_CHUNK_BYTES per line. */
  | { type: 'inspectNodes'; requestId: number; seq: number; last: boolean; nodes: InspectorNode[] }
  /** v4. The snapshot could not be taken (`background`, `no_window`, `disabled`, `failed`). */
  | { type: 'inspectError'; requestId: number; reason: 'background' | 'no_window' | 'disabled' | 'failed' }
  /**
   * v7. A call entered the SDK's OkHttp interceptor (`ts`); its `httpResponse` with the same `id` follows when it
   * ends. `id` is unique per SDK process. `dropped`: calls not recorded since the previous `httpRequest` (over
   * HTTP_EXCHANGES_PER_SECOND). `mockId`: the rule that answers it. Original values on v14, redacted below it.
   */
  | {
      type: 'httpRequest';
      id: number;
      ts: number;
      method: string;
      url: string;
      headers: HttpHeader[];
      body: HttpBody | null;
      mockId: string | null;
      dropped: number;
      /** v14 only; false for omitted, transformed or truncated request data. */
      requestComplete?: boolean;
      /** v16 only; library coordinate that built the client or opened the connection. */
      lib?: string;
      /** v16 only; true when flushed from the pre-session startup network buffer. */
      startup?: true;
    }
  /**
   * v7. The call ended at `ts`: its response body was read to the end or closed, or (bodiless, streaming) its
   * headers arrived, or it failed (`error`, `status` null when no response came). Durations are from the call's
   * start, on a monotonic clock.
   */
  | {
      type: 'httpResponse';
      id: number;
      ts: number;
      status: number | null;
      protocol: string | null;
      headers: HttpHeader[];
      body: HttpBody | null;
      headersMs: number | null;
      durationMs: number;
      error: { kind: 'timeout' | 'connection' | 'canceled' | 'io'; message: string | null } | null;
    }
  /** v10. An Activity's complete saved state, measured after its save (SavedStateSample, device clock). */
  | {
      type: 'savedState';
      ts: number;
      activity: string;
      /** The Activity object (liveActivities `id`); absent from pre-release v10 SDKs. */
      instanceId?: number;
      screen: string | null;
      hook: 'post_save' | 'posted';
      totalBytes: number;
      measureMs: number;
      breakdownMs: number | null;
      entries: SavedStateEntry[];
      truncated: boolean;
    }
  /**
   * v10. Every Activity object alive in the app (device clock), sent whole (idempotent) when one is created or
   * destroyed (at most four a second, the last change always sent), and after each welcome: `id` ascending, the newest
   * MAX_LIVE_ACTIVITIES; `truncated` when there were more. `prevId` (always written): the instance a configuration
   * change replaced with this one, else null.
   */
  | {
      type: 'liveActivities';
      ts: number;
      activities: { id: number; activity: string; prevId: number | null }[];
      truncated: boolean;
    }
  /** v7. The mock rule set `rev` (with `count` rules) is now the active one. */
  | { type: 'mocksApplied'; rev: number; count: number }
  /**
   * v8. The answer to `setViewProperty` / `revertViewProperties` with the same `requestId`; `liveEdits` is the
   * number in effect after it. Errors: `stale` (no view with that key in the latest capture, or it is no longer
   * attached), `unsupported` (the property does not apply to that view), `password`, `invalid` (a value out of
   * bounds), `limit` (MAX_LIVE_EDITS in effect), `failed` (the setter threw), `disabled` (no editor in this SDK),
   * `busy` (a flood of requests: past the SDK's own rate limit or queue, nothing was done), `unauthenticated` (the
   * link has no link proof: an inspect-only link, or a session whose link key could not be handed over).
   */
  | {
      type: 'viewPropertyResult';
      requestId: number;
      ok: boolean;
      error?:
        | 'stale'
        | 'unsupported'
        | 'password'
        | 'invalid'
        | 'limit'
        | 'failed'
        | 'disabled'
        | 'busy'
        | 'unauthenticated';
      liveEdits: number;
    }
  /**
   * v11. The answer to `storageList`: `code` `ok` or why not (`consent_required`, `busy`, `failed`, …); the prefs
   * files (at most MAX_STORAGE_PREFS_FILES, `prefsTruncated` when there were more) and the registered databases
   * (at most MAX_STORAGE_DATABASES below v16, or MAX_STORAGE_DATABASES_V16 on v16 links with optional `untracked`).
   */
  | {
      type: 'storageListResult';
      requestId: number;
      code: StorageCode;
      prefs: StoragePrefsFile[];
      prefsTruncated: boolean;
      databases: StorageDatabase[];
      /** v16 only; count of databases beyond MAX_STORAGE_DATABASES_V16 that could not be tracked. */
      untracked?: number;
    }
  /**
   * v11. The answer to `storageRead`: for prefs `entries` (keys in order from the cursor, `nextCursor` /
   * `truncated`), for a database without pages its `tables` (`tablesTruncated`), with pages its `pages` read in one
   * transaction of `txMs`. Every value is redacted where it looks like a credential.
   */
  | {
      type: 'storageReadResult';
      requestId: number;
      code: StorageCode;
      entries?: StoragePrefsEntry[];
      nextCursor?: string | null;
      truncated?: boolean;
      tables?: StorageTable[];
      tablesTruncated?: boolean;
      pages?: StoragePage[];
      txMs?: number;
    }
  /**
   * v11. The answer to `storageWrite` with the same `requestId` and `opId` (StorageWriteOutcome without `late` /
   * `undo`, which only the server knows). Exactly one `final` per write the SDK started, even after the server gave up
   * on it; a prefs write whose commit is still running answers `provisional` first.
   */
  | {
      type: 'storageWriteResult';
      requestId: number;
      opId: string;
      phase: StorageWritePhase;
      code: StorageCode;
      query?: StorageQueryData;
      queryError?: string;
      current?: StorageValue;
      stored?: StorageValue;
      storedFields?: StorageFieldValue[];
      rowDigest?: string;
      currentFields?: StorageFieldValue[];
      pk?: StorageValue[];
      normalized?: boolean;
      memory?: 'applied' | 'not_applied';
      persisted?: boolean | 'timeout';
      observers?: 'posted_unverified' | 'room_invalidation';
      changes?: number;
      totalChangesDelta?: number;
      txMs?: number;
    }
  /**
   * v15. In-app startup timing captured by the debug SDK (device wall-clock ms). Sent on session links once the first
   * frame (TTID) is drawn, and updated once if `reportFullyDrawn()` (TTFD) is subsequently observed for the same
   * launch (`runId` counts up per process from 1).
   */
  | {
      type: 'appStartup';
      runId: number;
      ts: number;
      launchType: AppStartupType;
      classificationSource: 'application_start_info' | 'sdk_lifecycle';
      activity: string;
      ttidMs: number | null;
      ttfdMs: number | null;
      phases: AppStartupPhase[];
      milestones: AppStartupMilestone[];
      /** `/proc/self/stat` field 22 (process start time in clock ticks since boot), read off the main thread. */
      processStartTicks?: number;
      /** Random 64-bit hex id generated once per SDK process so tokenless processes never collide on PID reuse. */
      processInstanceId?: string;
      /** Monotonic per-run revision counter (1, 2, …) so out-of-order stale reports never overwrite newer state. */
      revision?: number;
    }
  /**
   * v16. Batched spans from the SDK recorder (semantic hooks and method probes above threshold), staying within
   * MAX_DEVICE_LINE_BYTES. Sent only on verified v16 profiling sessions.
   */
  | {
      type: 'spans';
      anchor: ClockAnchor;
      seq: number;
      dropped: number;
      spans: SdkSpan[];
    }
  /**
   * v16. Per-visit inclusive method aggregates (top MAX_METHOD_STATS_ROWS by totalNs). Sent only on verified v16
   * profiling sessions. `calls` and `probeNsPerCall` carry session-level calibration for the overhead note;
   * `untracked` counts calls to methods that could not be inserted once the method table hit 75% load.
   */
  | {
      type: 'methodStats';
      visit: number;
      truncated: boolean;
      rows: MethodStatsRow[];
      calls?: number;
      probeNsPerCall?: number;
      untracked?: number;
    };

export type DeviceMessageType = DeviceMessage['type'];

/**
 * Server → SDK. Contract: each line is a flat JSON object serialised with `type` as its FIRST key and with no
 * nested objects that contain `type` or `protocolVersion` keys, because the SDK reads these lines with a
 * dependency-free top-level scan rather than a full JSON parser. New fields must be appended after `type`. The v7
 * `mocks` / `mock` lines and the v8 edit lines are flat objects of strings, numbers and booleans only (their strings
 * may hold any text, JSON-escaped), read whole by the SDK's flat-object parser; golden lines:
 * `protocol/fixtures/gateway-messages.ndjson`, reproduced byte for byte by the server. Lines are at most
 * MAX_GATEWAY_LINE_BYTES.
 */
export type GatewayMessage =
  | {
      type: 'storageQuery';
      requestId: number;
      opId: string;
      name: string;
      sql: string;
      limit: number;
      offset: number;
    }
  /** v5 adds `mode` (sent on v5 links only; absent = `session`). */
  | {
      type: 'welcome';
      protocolVersion: number;
      mode?: 'session' | 'inspect';
      /** v7 session links: the link proof over the hello's nonce (LINK_KEY_RECEIVER); absent when no key was handed over. */
      proof?: string;
    }
  /** The server will close the connection; the SDK retries with backoff. */
  | { type: 'bye'; reason: 'no_session' | 'package_mismatch' | 'protocol_error' | 'too_many_connections' }
  /** v2. Current SDK options; sent right after `welcome` and whenever they change. */
  | {
      type: 'config';
      stallThresholdMs: number;
      strictMode: boolean;
      inflateTracking: boolean;
      /** v9 links only. */
      rxTracking?: boolean;
      /** v10 links only. */
      savedStateTracking?: boolean;
      /** v11 links only, last: what storage requests the SDK may answer (StorageConsent). */
      storageConsent?: StorageConsent;
    }
  /** v4. Take an Inspector snapshot of the app's windows now; answered with `inspectBegin`/`inspectNodes` or `inspectError`. */
  | { type: 'inspect'; requestId: number }
  /**
   * v7 (session links). A complete mock rule set follows: `count` `mock` lines with this `rev` (index 0..count-1,
   * in precedence order: the first enabled match answers). It replaces the active set once all arrived (count 0:
   * at once); a newer `mocks` discards a set still arriving. Answered with `mocksApplied`.
   */
  | { type: 'mocks'; rev: number; count: number }
  /**
   * v7. One rule of set `rev`, flat for the SDK's scan: `method` `*` = any; `action` `respond` uses `status`,
   * `headers` (`Name: value` lines joined by `\n`) and `bodyBase64` (the UTF-8 body); `timeout` /
   * `connection_error` send status 0 and empty headers and body. See NetworkMockInput for the matching rules.
   */
  | {
      type: 'mock';
      rev: number;
      index: number;
      id: string;
      method: string;
      match: MockMatch;
      url: string;
      action: MockAction;
      status: number;
      headers: string;
      bodyBase64: string;
      delayMs: number;
    }
  /**
   * v8. Set `property` of the view whose `ViewState.key` is `viewKey` (one of the latest capture) to `value`
   * (normalizeViewValue); answered with `viewPropertyResult`. `value` is a string, number or boolean, never an object.
   */
  | {
      type: 'setViewProperty';
      requestId: number;
      viewKey: number;
      property: ViewProperty;
      value: ViewPropertyValue;
    }
  /** v8. Revert live edits: `property` (or a group) of `viewKey`, all of `viewKey`, or all (neither); `viewPropertyResult`. */
  | {
      type: 'revertViewProperties';
      requestId: number;
      viewKey?: number;
      property?: ViewProperty | ViewPropertyGroup;
    }
  /** v11 (session links with the link proof). List the prefs files and registered databases: `storageListResult`. */
  | { type: 'storageList'; requestId: number }
  /**
   * v11. Read a prefs file (`cursor` / `limit` page its keys) or a registered database: its schema without `pages`,
   * else `pages` (a JSON array of StoragePageRequest, as a string: the line stays flat). Answered `storageReadResult`.
   */
  | {
      type: 'storageRead';
      requestId: number;
      store: 'prefs' | 'db';
      name: string;
      cursor?: string;
      limit?: number;
      pages?: string;
    }
  /**
   * v11. One compare-and-set edit (StorageWriteInput without `undoOf`): typed values (`expected`, `value`) and the
   * primary key (`pk`, a JSON array) are JSON strings, parsed by one strict codec on the device. `opId` is the
   * server's id of the edit. Answered `storageWriteResult` (`provisional`, then `final`).
   */
  | {
      type: 'storageWrite';
      requestId: number;
      opId: string;
      store: 'prefs' | 'db';
      name: string;
      op: 'update' | 'updateRow' | 'remove' | 'delete';
      key?: string;
      table?: string;
      column?: string;
      pk?: string;
      expected?: string;
      value?: string;
      rowDigest?: string;
      /** v12 only: canonical JSON of StorageFieldEdit[]. */
      edits?: string;
    };
