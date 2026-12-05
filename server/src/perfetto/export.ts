import path from 'node:path';
import protobuf from 'protobufjs';
import type { ClockAnchor } from '@lionscope/protocol';
import { ClockAnchorMapper } from '../store/clockAnchor.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import type { StoredSystemTrace } from './systemTraceStore.ts';
import { resolvePerfettoProtosDir } from './traceConfig.ts';

/**
 * Own `trusted_packet_sequence_id` for Lionscope-appended TrackEvent packets (ADR 0005).
 * Chosen high in uint32 space (`"LS\0\1"`) so it never collides with traced's low sequence ids.
 */
export const LIONSCOPE_EXPORT_SEQUENCE_ID = 0x4c53_0001;

/** `perfetto.protos.BuiltinClock.BUILTIN_CLOCK_MONOTONIC`. */
export const BUILTIN_CLOCK_MONOTONIC = 3;

/** `perfetto.protos.TracePacket.SequenceFlags.SEQ_INCREMENTAL_STATE_CLEARED`. */
const SEQ_INCREMENTAL_STATE_CLEARED = 1;

/** `perfetto.protos.TrackEvent.Type` values. */
const TRACK_EVENT_SLICE_BEGIN = 1;
const TRACK_EVENT_SLICE_END = 2;

/** Base 64-bit UUID namespace for Lionscope tracks so they never collide with device track UUIDs. */
const TRACK_UUID_BASE = 0x4c53_0000_0000_0000n;
const PROCESS_TRACK_UUID = TRACK_UUID_BASE + 1n;
const SCREENS_TRACK_UUID = TRACK_UUID_BASE + 2n;
const THREAD_TRACK_UUID_BASE = TRACK_UUID_BASE + 0x1_0000_0000n;
const LIONSCOPE_CHILD_UUID_BASE = TRACK_UUID_BASE + 0x2_0000_0000n;
const LIONSCOPE_OVERLAP_STRIDE = 65_536n;

/** Disclosure shown alongside trace downloads and export headers (ADR 0005). */
export const PERFETTO_EXPORT_NOTICE =
  'This export includes unfiltered device trace data from other processes (sched, binder, system_server) in addition to Lionscope tracks.';

/** Replacement label for DB spans when Storage read permission is disabled. */
export const EXPORT_DB_LABEL_HIDDEN = '[hidden: storage read disabled]';

/** Max spans serialized into one export overlay to bound memory and packet volume. */
export const MAX_EXPORT_SPANS = 50_000;
/** Max screen visits serialized into one export overlay. */
export const MAX_EXPORT_VISITS = 2_000;

export interface PerfettoExportInput {
  readonly capture: Pick<
    StoredSystemTrace,
    'id' | 'packageName' | 'pid' | 'startedAt' | 'stoppedAt' | 'parsed'
  >;
  readonly spans: readonly StoredSpan[];
  readonly visits: readonly ScreenVisitRecord[];
  /** Optional session PID fallback when capture metadata and parsed target have no PID. */
  readonly sessionPid?: number | null;
  /** Optional Protocol 16 `{monoNs, wallMs}` clock anchor for mapping wall-only visits. */
  readonly clockAnchor?: ClockAnchor | null;
  /** Session `clockOffsetMs` (`laptop - device`). */
  readonly clockOffsetMs?: number;
  /** When false, `kind: 'db'` span names are redacted. Defaults to true. */
  readonly storageRead?: boolean;
  /** Optional override for vendored Perfetto v59.1 protos directory (tests). */
  readonly protosDir?: string;
}

export interface PerfettoExportStats {
  readonly appPid: number | null;
  readonly exportedSpans: number;
  readonly skippedSectionedSpans: number;
  readonly skippedOutOfWindowSpans: number;
  readonly exportedVisits: number;
  readonly threadTracks: number;
  readonly overlapTracks: number;
  readonly packetCount: number;
}

export interface PerfettoOverlayResult {
  readonly bytes: Buffer;
  readonly stats: PerfettoExportStats;
}

export interface DecodedPerfettoDebugAnnotation {
  name?: string;
  bool_value?: boolean;
  uint_value?: string;
  int_value?: string;
  double_value?: number;
  string_value?: string;
}

export interface DecodedPerfettoTrackEvent {
  categories?: string[];
  name?: string;
  type?: string;
  track_uuid?: string;
  debug_annotations?: DecodedPerfettoDebugAnnotation[];
}

export interface DecodedPerfettoTrackDescriptor {
  uuid?: string;
  parent_uuid?: string;
  name?: string;
  static_name?: string;
  process?: { pid?: number; process_name?: string };
  thread?: { pid?: number; tid?: number; thread_name?: string };
  sibling_order_rank?: number;
}

export interface DecodedPerfettoTracePacket {
  timestamp?: string;
  timestamp_clock_id?: number;
  trusted_packet_sequence_id?: number;
  sequence_flags?: number;
  clock_snapshot?: {
    clocks?: Array<{ clock_id?: number; timestamp?: string }>;
    primary_trace_clock?: string;
  };
  track_descriptor?: DecodedPerfettoTrackDescriptor;
  track_event?: DecodedPerfettoTrackEvent;
}

export interface DecodedPerfettoTrace {
  packet?: DecodedPerfettoTracePacket[];
}

let cachedTraceType: protobuf.Type | null = null;
let cachedTraceProtosDir: string | null = null;

function loadTraceType(protosDir: string = resolvePerfettoProtosDir()): protobuf.Type {
  if (cachedTraceType && cachedTraceProtosDir === protosDir) return cachedTraceType;
  const root = new protobuf.Root();
  root.resolvePath = (_origin: string, target: string) =>
    path.isAbsolute(target) ? target : path.join(protosDir, target);
  root.loadSync('trace.proto', { keepCase: true });
  root.resolveAll();
  const type = root.lookupType('perfetto.protos.Trace');
  cachedTraceType = type;
  cachedTraceProtosDir = protosDir;
  return type;
}

function parseBigIntNs(raw: string | null | undefined): bigint | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/** Converts a 64-bit `bigint` into a `protobuf.util.Long` so both `verify()` and `encode()` preserve full precision. */
function bigIntToLong(value: bigint, unsigned = true): protobuf.Long {
  const low = Number(value & 0xffff_ffffn) | 0;
  const high = Number((value >> 32n) & 0xffff_ffffn) | 0;
  return new protobuf.util.Long(low, high, unsigned);
}

function threadTrackUuid(tid: number): bigint {
  return THREAD_TRACK_UUID_BASE + BigInt(Math.max(0, tid));
}

function lionscopeChildTrackUuid(tid: number, lane: number): bigint {
  return LIONSCOPE_CHILD_UUID_BASE + BigInt(Math.max(0, tid)) * LIONSCOPE_OVERLAP_STRIDE + BigInt(lane);
}

interface TraceWindowBounds {
  readonly startMonoNs: bigint | null;
  readonly endMonoNs: bigint | null;
  readonly startWallMs: number;
  readonly endWallMs: number;
}

function traceWindowOf(capture: PerfettoExportInput['capture']): TraceWindowBounds {
  const bounds = capture.parsed?.bounds;
  const startMonoNs = parseBigIntNs(bounds?.traceStartMonoNs);
  const endMonoNs = parseBigIntNs(bounds?.traceEndMonoNs);
  return {
    startMonoNs,
    endMonoNs,
    startWallMs: capture.startedAt,
    endWallMs: capture.stoppedAt,
  };
}

function buildWallMapper(input: PerfettoExportInput): ClockAnchorMapper | null {
  const offset = input.clockOffsetMs ?? 0;
  if (input.clockAnchor) {
    const mapper = new ClockAnchorMapper(() => offset);
    mapper.update(input.clockAnchor);
    return mapper;
  }
  const bounds = input.capture.parsed?.bounds;
  const monoNs = parseBigIntNs(bounds?.traceStartMonoNs);
  const realtimeNs = parseBigIntNs(bounds?.traceStartRealtimeNs);
  if (monoNs !== null && realtimeNs !== null) {
    const mapper = new ClockAnchorMapper(() => offset);
    mapper.update({
      monoNs: monoNs.toString(),
      wallMs: Number(realtimeNs / 1_000_000n),
    });
    return mapper;
  }
  return null;
}

interface ResolvedSpanForExport {
  readonly span: StoredSpan;
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly tid: number;
}

interface SliceEvent {
  readonly ts: bigint;
  readonly kind: 'begin' | 'end';
  readonly order: number;
  readonly span: StoredSpan;
}

/**
 * Partitions a thread's spans into LIFO-valid lanes so Perfetto `TYPE_SLICE_BEGIN` / `TYPE_SLICE_END`
 * pairs on each child track are always strictly nested (even when async spans or coarse-clock spans
 * partially overlap).
 */
function assignLanes(spans: readonly ResolvedSpanForExport[]): ResolvedSpanForExport[][] {
  const sorted = [...spans].sort((a, b) => {
    if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
    // Longer (outer) span first when two spans start at the exact same nanosecond.
    const aDur = a.endNs - a.startNs;
    const bDur = b.endNs - b.startNs;
    if (aDur !== bDur) return bDur < aDur ? -1 : 1;
    return a.span.seqId - b.span.seqId;
  });

  const lanes: Array<{ stack: bigint[]; items: ResolvedSpanForExport[] }> = [];

  for (const item of sorted) {
    let targetLane: { stack: bigint[]; items: ResolvedSpanForExport[] } | null = null;
    for (const lane of lanes) {
      while (lane.stack.length > 0 && lane.stack[lane.stack.length - 1]! <= item.startNs) {
        lane.stack.pop();
      }
      if (lane.stack.length === 0 || item.endNs <= lane.stack[lane.stack.length - 1]!) {
        targetLane = lane;
        break;
      }
    }
    if (!targetLane) {
      targetLane = { stack: [], items: [] };
      lanes.push(targetLane);
    }
    targetLane.stack.push(item.endNs);
    targetLane.items.push(item);
  }

  return lanes.map((lane) => lane.items);
}

/**
 * Emits strictly ordered `begin` / `end` events for one LIFO-valid lane:
 * - At equal timestamps, closes already-open slices before opening new ones.
 * - For simultaneous ends, closes inner (later-opened) slices before outer slices.
 * - For simultaneous begins, opens outer (longer) slices before inner slices.
 * - Zero-duration slices emit `begin` immediately before their own `end`.
 */
function buildLaneEvents(items: readonly ResolvedSpanForExport[]): SliceEvent[] {
  const events: SliceEvent[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    events.push({ ts: item.startNs, kind: 'begin', order: i, span: item.span });
    events.push({ ts: item.endNs, kind: 'end', order: i, span: item.span });
  }
  events.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    // Same span with zero duration: begin must precede end.
    if (a.order === b.order) return a.kind === 'begin' ? -1 : 1;
    // Across distinct spans at the same timestamp, close finished slices before opening new ones.
    if (a.kind !== b.kind) return a.kind === 'end' ? -1 : 1;
    // Two ends at the same timestamp: close inner (higher order) before outer (lower order).
    if (a.kind === 'end') return b.order - a.order;
    // Two begins at the same timestamp: open outer (lower order) before inner (higher order).
    return a.order - b.order;
  });
  return events;
}

function buildSpanAnnotations(span: StoredSpan): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [
    { name: 'kind', string_value: span.kind },
    { name: 'span_id', int_value: bigIntToLong(BigInt(span.id), false) },
  ];
  if (span.lib) out.push({ name: 'lib', string_value: span.lib });
  if (span.visitId !== null)
    out.push({ name: 'visit_id', int_value: bigIntToLong(BigInt(span.visitId), false) });
  if (span.visitAttribution !== null) {
    out.push({ name: 'attribution', string_value: span.visitAttribution });
  }
  if (span.startup) out.push({ name: 'startup', bool_value: true });
  if (span.carriedOver) out.push({ name: 'carried_over', bool_value: true });
  if (span.ref?.http !== undefined) {
    out.push({ name: 'http_id', int_value: bigIntToLong(BigInt(span.ref.http), false) });
  }
  return out;
}

function collectThreadNames(capture: PerfettoExportInput['capture']): Map<number, string> {
  const names = new Map<number, string>();
  for (const slice of capture.parsed?.slices ?? []) {
    if (slice.tid > 0 && slice.threadName && !names.has(slice.tid)) {
      names.set(slice.tid, slice.threadName);
    }
  }
  return names;
}

/**
 * Encodes Lionscope TrackEvent overlay packets (builtin MONOTONIC clock, own sequence id,
 * process track + "Lionscope Screens" child track + per-thread "Lionscope" child tracks,
 * skipping `sectioned: true` spans) as serialized `perfetto.protos.Trace` bytes ready to append
 * directly onto a device `.pftrace` capture (ADR 0005).
 */
export function encodeLionscopeOverlay(input: PerfettoExportInput): PerfettoOverlayResult {
  const Trace = loadTraceType(input.protosDir);
  const { capture } = input;
  const storageRead = input.storageRead ?? true;
  const window = traceWindowOf(capture);
  const wallMapper = buildWallMapper(input);

  const appPid = capture.parsed?.target?.pid ?? capture.pid ?? input.sessionPid ?? null;
  const threadNames = collectThreadNames(capture);

  let skippedSectionedSpans = 0;
  let skippedOutOfWindowSpans = 0;
  const byTid = new Map<number, ResolvedSpanForExport[]>();

  for (const span of input.spans) {
    if (span.sectioned) {
      skippedSectionedSpans += 1;
      continue;
    }
    const startNs = parseBigIntNs(span.startNs);
    const durNs = parseBigIntNs(span.durNs);
    if (startNs === null || durNs === null) continue;
    const endNs = startNs + durNs;

    if (window.startMonoNs !== null && window.endMonoNs !== null) {
      if (endNs < window.startMonoNs || startNs > window.endMonoNs) {
        skippedOutOfWindowSpans += 1;
        continue;
      }
    } else if (span.endTs < window.startWallMs - 2_000 || span.ts > window.endWallMs + 2_000) {
      skippedOutOfWindowSpans += 1;
      continue;
    }

    const tid = span.thread === 'main' ? (appPid ?? 0) : span.thread;
    const list = byTid.get(tid);
    const item: ResolvedSpanForExport = { span, startNs, endNs, tid };
    if (list) list.push(item);
    else byTid.set(tid, [item]);
  }

  // Enforce total span cap while preserving chronological order per thread.
  let exportedSpans = 0;
  for (const [tid, list] of byTid) {
    if (exportedSpans >= MAX_EXPORT_SPANS) {
      byTid.delete(tid);
      continue;
    }
    const remaining = MAX_EXPORT_SPANS - exportedSpans;
    if (list.length > remaining) {
      byTid.set(tid, list.slice(0, remaining));
      exportedSpans += remaining;
    } else {
      exportedSpans += list.length;
    }
  }

  // Resolve screen visits overlapping the trace window into monotonic intervals.
  interface ResolvedVisitForExport {
    readonly visit: ScreenVisitRecord;
    readonly startNs: bigint;
    readonly endNs: bigint;
  }
  const visitsForExport: ResolvedVisitForExport[] = [];
  for (const visit of input.visits) {
    if (visitsForExport.length >= MAX_EXPORT_VISITS) break;
    const startNs =
      parseBigIntNs(visit.startMonoNs) ??
      (wallMapper ? parseBigIntNs(wallMapper.laptopMsToMonoNs(visit.start)) : null);
    if (startNs === null) continue;

    let endNs = parseBigIntNs(visit.endMonoNs);
    if (endNs === null && visit.end !== null) {
      endNs =
        (wallMapper ? parseBigIntNs(wallMapper.laptopMsToMonoNs(visit.end)) : null) ??
        startNs + BigInt(Math.max(0, Math.round((visit.end - visit.start) * 1_000_000)));
    }
    if (endNs === null) {
      // Ongoing visit: close at the trace end so the slice is bounded inside the trace.
      endNs = window.endMonoNs !== null && window.endMonoNs >= startNs ? window.endMonoNs : startNs;
    }
    if (endNs < startNs) endNs = startNs;

    if (window.startMonoNs !== null && window.endMonoNs !== null) {
      if (endNs < window.startMonoNs || startNs > window.endMonoNs) continue;
    } else if (
      (visit.end ?? window.endWallMs) < window.startWallMs - 2_000 ||
      visit.start > window.endWallMs + 2_000
    ) {
      continue;
    }

    visitsForExport.push({ visit, startNs, endNs });
  }

  visitsForExport.sort((a, b) => {
    if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
    return a.visit.id - b.visit.id;
  });

  if (exportedSpans === 0 && visitsForExport.length === 0) {
    return {
      bytes: Buffer.alloc(0),
      stats: {
        appPid,
        exportedSpans: 0,
        skippedSectionedSpans,
        skippedOutOfWindowSpans,
        exportedVisits: 0,
        threadTracks: 0,
        overlapTracks: 0,
        packetCount: 0,
      },
    };
  }

  const packets: Record<string, unknown>[] = [];
  let emittedFirstPacket = false;

  const pushPacket = (body: Record<string, unknown>): void => {
    const packet: Record<string, unknown> = {
      trusted_packet_sequence_id: LIONSCOPE_EXPORT_SEQUENCE_ID,
      ...body,
    };
    if (!emittedFirstPacket) {
      packet.sequence_flags = SEQ_INCREMENTAL_STATE_CLEARED;
      emittedFirstPacket = true;
    }
    packets.push(packet);
  };

  // 1. Process descriptor track so trace_processor attaches Lionscope tracks to the app's existing upid.
  const processDescriptor: Record<string, unknown> = {
    uuid: bigIntToLong(PROCESS_TRACK_UUID),
    ...(appPid !== null
      ? {
          process: {
            pid: appPid,
            process_name: capture.packageName,
          },
        }
      : { name: capture.packageName }),
  };
  pushPacket({ track_descriptor: processDescriptor });

  // 2. Process-level "Lionscope Screens" track for screen visits.
  if (visitsForExport.length > 0) {
    pushPacket({
      track_descriptor: {
        uuid: bigIntToLong(SCREENS_TRACK_UUID),
        parent_uuid: bigIntToLong(PROCESS_TRACK_UUID),
        name: 'Lionscope Screens',
        sibling_order_rank: -10,
      },
    });

    // Screen visits are sequential; clamp any overlapping previous end so slices stay strictly valid.
    let lastEndNs: bigint | null = null;
    for (const item of visitsForExport) {
      const startNs: bigint = lastEndNs !== null && item.startNs < lastEndNs ? lastEndNs : item.startNs;
      const endNs: bigint = item.endNs >= startNs ? item.endNs : startNs;
      lastEndNs = endNs;

      pushPacket({
        timestamp: bigIntToLong(startNs),
        timestamp_clock_id: BUILTIN_CLOCK_MONOTONIC,
        track_event: {
          type: TRACK_EVENT_SLICE_BEGIN,
          track_uuid: bigIntToLong(SCREENS_TRACK_UUID),
          categories: ['lionscope', 'screen'],
          name: item.visit.screen.name,
          debug_annotations: [
            { name: 'visit_id', int_value: bigIntToLong(BigInt(item.visit.id), false) },
            { name: 'screen_class', string_value: item.visit.screen.className },
            { name: 'screen_kind', string_value: item.visit.screen.kind },
          ],
        },
      });
      pushPacket({
        timestamp: bigIntToLong(endNs),
        timestamp_clock_id: BUILTIN_CLOCK_MONOTONIC,
        track_event: {
          type: TRACK_EVENT_SLICE_END,
          track_uuid: bigIntToLong(SCREENS_TRACK_UUID),
        },
      });
    }
  }

  // 3. Per-thread descriptor tracks + "Lionscope" child track(s) under each thread so SDK spans
  //    stay on the app's threads without interleaving with atrace slices (ADR 0005).
  const sortedTids = [...byTid.keys()].sort((a, b) => {
    if (appPid !== null && a === appPid) return -1;
    if (appPid !== null && b === appPid) return 1;
    return a - b;
  });

  let threadTracks = 0;
  let overlapTracks = 0;

  for (const tid of sortedTids) {
    const threadSpans = byTid.get(tid);
    if (!threadSpans || threadSpans.length === 0) continue;

    const lanes = assignLanes(threadSpans);
    let parentTrackUuid: bigint;

    if (appPid !== null && tid > 0) {
      const tUuid = threadTrackUuid(tid);
      const tName = threadNames.get(tid) ?? (tid === appPid ? capture.packageName : `tid-${tid}`);
      pushPacket({
        track_descriptor: {
          uuid: bigIntToLong(tUuid),
          parent_uuid: bigIntToLong(PROCESS_TRACK_UUID),
          thread: {
            pid: appPid,
            tid,
            thread_name: tName,
          },
        },
      });
      parentTrackUuid = tUuid;
      threadTracks += 1;
    } else {
      parentTrackUuid = PROCESS_TRACK_UUID;
    }

    for (let laneIdx = 0; laneIdx < lanes.length; laneIdx += 1) {
      const laneItems = lanes[laneIdx]!;
      const childUuid = lionscopeChildTrackUuid(tid, laneIdx);
      const trackName = laneIdx === 0 ? 'Lionscope' : `Lionscope (overlap ${laneIdx})`;
      if (laneIdx > 0) overlapTracks += 1;

      pushPacket({
        track_descriptor: {
          uuid: bigIntToLong(childUuid),
          parent_uuid: bigIntToLong(parentTrackUuid),
          name: trackName,
          sibling_order_rank: laneIdx,
        },
      });

      const events = buildLaneEvents(laneItems);
      for (const ev of events) {
        if (ev.kind === 'begin') {
          const name = ev.span.kind === 'db' && !storageRead ? EXPORT_DB_LABEL_HIDDEN : ev.span.name;
          pushPacket({
            timestamp: bigIntToLong(ev.ts),
            timestamp_clock_id: BUILTIN_CLOCK_MONOTONIC,
            track_event: {
              type: TRACK_EVENT_SLICE_BEGIN,
              track_uuid: bigIntToLong(childUuid),
              categories: ['lionscope', ev.span.kind],
              name,
              debug_annotations: buildSpanAnnotations(ev.span),
            },
          });
        } else {
          pushPacket({
            timestamp: bigIntToLong(ev.ts),
            timestamp_clock_id: BUILTIN_CLOCK_MONOTONIC,
            track_event: {
              type: TRACK_EVENT_SLICE_END,
              track_uuid: bigIntToLong(childUuid),
            },
          });
        }
      }
    }
  }

  const payload = { packet: packets };
  const err = Trace.verify(payload);
  if (err) {
    throw new Error(`Invalid Perfetto export Trace payload: ${err}`);
  }
  const encoded = Trace.encode(Trace.create(payload)).finish();

  return {
    bytes: Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength),
    stats: {
      appPid,
      exportedSpans,
      skippedSectionedSpans,
      skippedOutOfWindowSpans,
      exportedVisits: visitsForExport.length,
      threadTracks,
      overlapTracks,
      packetCount: packets.length,
    },
  };
}

/**
 * Appends Lionscope TrackEvent packets directly to the device `.pftrace` bytes (protobuf
 * concatenation of repeated `Trace.packet` field 1).
 */
export function buildExportedPerfettoTrace(
  deviceTraceBytes: Uint8Array,
  input: PerfettoExportInput,
): { bytes: Buffer; stats: PerfettoExportStats } {
  const overlay = encodeLionscopeOverlay(input);
  const base = Buffer.isBuffer(deviceTraceBytes)
    ? deviceTraceBytes
    : Buffer.from(deviceTraceBytes.buffer, deviceTraceBytes.byteOffset, deviceTraceBytes.byteLength);
  return {
    bytes: overlay.bytes.length > 0 ? Buffer.concat([base, overlay.bytes]) : base,
    stats: overlay.stats,
  };
}

/** Decodes a binary `.pftrace` buffer using the vendored Perfetto v59.1 `trace.proto` (for tests). */
export function decodePerfettoTrace(
  bytes: Uint8Array,
  protosDir: string = resolvePerfettoProtosDir(),
): DecodedPerfettoTrace {
  const Trace = loadTraceType(protosDir);
  const decoded = Trace.decode(bytes);
  return Trace.toObject(decoded, {
    longs: String,
    enums: String,
    arrays: true,
    defaults: false,
  }) as DecodedPerfettoTrace;
}
