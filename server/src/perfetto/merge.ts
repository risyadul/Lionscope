import type { ClockAnchor } from '@lionscope/protocol';
import {
  nsToMs,
  parseMonoNs,
  type PerfettoCpuFramesSummary,
  type PerfettoFrameTimelineSummary,
  type PerfettoGcEvent,
  type PerfettoSlowFramePhase,
  type PerfettoThreadState,
  type PerfettoTruncationFlags,
  type PerfettoVisitInput,
} from '@lionscope/protocol/insights';
import { ClockAnchorMapper, nsDurationToMs } from '../store/clockAnchor.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { PerfettoJankSource } from './apiSupport.ts';
import { PERFETTO_EXPORT_NOTICE } from './export.ts';
import {
  composeSummary,
  type ComposeSlice,
  PERFETTO_COMPOSE_SLICES_LIMIT,
  PERFETTO_CPU_FRAMES_LIMIT,
  PERFETTO_FRAME_TIMELINE_LIMIT,
  PERFETTO_GC_LIMIT,
  PERFETTO_GC_WAITS_LIMIT,
  PERFETTO_SLICES_LIMIT,
  PERFETTO_THREAD_STATES_LIMIT,
  type ParsedSystemTrace,
  type PerfettoCpuFrameRow,
  type PerfettoFrameTimelineRow,
  type PerfettoGcWaitRow,
  type PerfettoSliceRow,
} from './queries.ts';
import type { StoredSystemTrace } from './systemTraceStore.ts';

/** Fallback vsync period (60 Hz) when HW_VSYNC counters were not captured in the trace. */
const DEFAULT_VSYNC_PERIOD_NS = 16_666_667n;
/** Coalesce adjacent identical main-thread states separated by <= 0.05 ms to keep timeline segments compact. */
const THREAD_STATE_COALESCE_GAP_NS = 50_000n;

export const MAX_TIMELINE_JANK_FRAMES = 500;
export const MAX_TIMELINE_CPU_FRAMES = 200;
export const MAX_TIMELINE_THREAD_STATE_SEGMENTS = 1_000;
export const MAX_TIMELINE_GC_EVENTS = 200;
export const MAX_TIMELINE_GC_WAITS = 200;
const MAX_SUMMARY_SLOW_PHASES = 12;
const MAX_FRAME_DETAIL_PHASES = 6;

export type NormalizedThreadState = 'running' | 'runnable' | 'sleeping' | 'io_wait';
export type TimelineJankCategory = 'app' | 'surfaceflinger' | 'other';

export interface TimelineJankFrame {
  readonly token: string;
  readonly monoNs: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly jankType: string;
  readonly presentType: string;
  readonly appJank: boolean;
  readonly sfJank: boolean;
  readonly category: TimelineJankCategory;
}

export interface TimelineCpuFramePhase {
  readonly name: string;
  readonly normalizedPhase: string;
  readonly thread: 'ui' | 'render';
  readonly startOffsetMs: number;
  readonly durationMs: number;
}

export interface TimelineSlowCpuFrame {
  readonly frameId: number;
  readonly monoNs: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly phases: readonly TimelineCpuFramePhase[];
}

export interface TimelineThreadStateSegment {
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly state: NormalizedThreadState;
  readonly rawState: string;
  readonly blockedFunction?: string;
}

export interface TimelineGcEvent {
  readonly monoNs: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly pauseMs: number | null;
  readonly kind: string;
  readonly freedBytes: number | null;
}

export interface TimelineGcWait {
  readonly monoNs: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly name: string;
}

export interface VisitTimelinePerfetto {
  readonly compose?: ReturnType<typeof composeSummary>;
  readonly composeSlices?: readonly (ComposeSlice & { startOffsetMs: number; untrusted: string })[];
  readonly composeSlicesTruncated?: boolean;
  readonly captureId: string;
  readonly apiLevel: number;
  readonly jankSource: PerfettoJankSource;
  readonly exportUrl: string;
  readonly exportNotice: string;
  readonly vsyncPeriodMs: number | null;
  readonly approximate: boolean;
  readonly truncated: boolean;
  readonly truncatedSections: readonly string[];
  readonly window: {
    readonly startOffsetMs: number;
    readonly endOffsetMs: number;
  };
  readonly frameTimeline: {
    readonly totalFrames: number;
    readonly appJankFrames: number;
    readonly surfaceFlingerJankFrames: number;
    readonly otherJankFrames: number;
    readonly truncated: boolean;
    readonly jankFrames: readonly TimelineJankFrame[];
  } | null;
  readonly cpuFrames: {
    readonly totalFrames: number;
    readonly slowCpuFrames: number;
    readonly vsyncPeriodMs: number;
    readonly vsyncPeriodEstimated: boolean;
    readonly truncated: boolean;
    readonly phases: readonly PerfettoSlowFramePhase[];
    readonly slowFrames: readonly TimelineSlowCpuFrame[];
  } | null;
  readonly threadState: {
    readonly summary: PerfettoThreadState;
    readonly truncated: boolean;
    readonly segments: readonly TimelineThreadStateSegment[];
  } | null;
  readonly gcEvents: readonly TimelineGcEvent[];
  readonly gcEventsTruncated: boolean;
  readonly gcWaits: readonly TimelineGcWait[];
  readonly gcWaitsTruncated: boolean;
}

export interface MergedVisitPerfetto {
  readonly captureId: string;
  readonly apiLevel: number;
  readonly jankSource: PerfettoJankSource;
  readonly exportUrl: string;
  readonly exportNotice: string;
  readonly vsyncPeriodMs: number | null;
  readonly approximate: boolean;
  readonly truncated: boolean;
  readonly truncatedSections: readonly string[];
  readonly window: {
    readonly startOffsetMs: number;
    readonly endOffsetMs: number;
  };
  /** Ready to pass as `input.perfetto` into `summarizeScreenVisit`. */
  readonly summaryInput: PerfettoVisitInput;
  /** Ready to attach as `perfetto` on `getScreenVisitTimeline`. */
  readonly timeline: VisitTimelinePerfetto;
}

export interface MergePerfettoOptions {
  readonly visit: ScreenVisitRecord;
  readonly nowTs: number;
  readonly captures: readonly StoredSystemTrace[];
  readonly sessionSerial?: string | null;
  readonly sessionPackageName?: string | null;
  readonly sessionPid?: number | null;
  readonly clockAnchor?: ClockAnchor | null;
  readonly clockOffsetMs?: number;
}

function roundMs(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function classifyThreadState(state: string, ioWait: boolean | null): NormalizedThreadState {
  if (state === 'Running') return 'running';
  if (state === 'R' || state === 'R+') return 'runnable';
  if (ioWait === true) return 'io_wait';
  return 'sleeping';
}

function isOtherJankType(jankType: string): boolean {
  return jankType.length > 0 && jankType !== 'None' && jankType !== 'Unknown';
}

function isPauseWaitSlice(name: string): boolean {
  return name.startsWith('WaitForGcToComplete') || name.includes('SuspendAll');
}

/** Normalizes dynamic per-frame suffixes from Android frame slice names so phases aggregate cleanly. */
export function normalizeFramePhaseName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.startsWith('Choreographer#doFrame')) return 'Choreographer#doFrame';
  if (trimmed.startsWith('DrawFrame')) return 'DrawFrame';
  if (trimmed.startsWith('dequeueBuffer')) return 'dequeueBuffer';
  if (trimmed.startsWith('queueBuffer')) return 'queueBuffer';
  if (trimmed.startsWith('RV OnBindView')) return 'RV OnBindView';
  if (trimmed.startsWith('RV CreateView')) return 'RV CreateView';
  if (trimmed.startsWith('inflate')) return 'inflate';
  if (trimmed.startsWith('deliverInputEvent')) return 'input';
  if (trimmed.startsWith('syncFrameState')) return 'syncFrameState';
  if (trimmed.startsWith('flush commands')) return 'flush commands';
  if (trimmed.startsWith('eglSwapBuffers')) return 'eglSwapBuffers';
  return trimmed.replace(/\s+\d+$/, '');
}

interface ResolvedVisitMonoInterval {
  readonly startMonoNs: bigint;
  readonly endMonoNs: bigint;
  readonly approximate: boolean;
}

function resolveVisitMonoInterval(
  visit: ScreenVisitRecord,
  nowTs: number,
  clockAnchor: ClockAnchor | null | undefined,
  clockOffsetMs: number,
  captureBounds: ParsedSystemTrace['bounds'],
): ResolvedVisitMonoInterval | null {
  const endWall = visit.end ?? Math.max(nowTs, visit.start);
  const directStart = parseMonoNs(visit.startMonoNs);

  if (directStart !== null) {
    const directEnd = parseMonoNs(visit.endMonoNs);
    if (directEnd !== null) {
      return {
        startMonoNs: directStart,
        endMonoNs: directEnd >= directStart ? directEnd : directStart,
        approximate: false,
      };
    }
    let derivedEnd: bigint | null = null;
    if (clockAnchor) {
      const mapper = new ClockAnchorMapper(() => clockOffsetMs);
      mapper.update(clockAnchor);
      derivedEnd = parseMonoNs(mapper.laptopMsToMonoNs(endWall));
    }
    if (derivedEnd === null) {
      const deltaMs = Math.max(0, endWall - visit.start);
      derivedEnd = directStart + BigInt(Math.round(deltaMs * 1_000_000));
    }
    return {
      startMonoNs: directStart,
      endMonoNs: derivedEnd >= directStart ? derivedEnd : directStart,
      approximate: true,
    };
  }

  // Fallback for visits without `startMonoNs` (pre-v16 SDK or before anchor arrived):
  // map laptop wall-clock bounds through #71's ClockAnchorMapper, falling back to the trace's own
  // ClockSnapshot (realtime ↔ monotonic) when no SDK clock anchor exists.
  let anchor: ClockAnchor | null = clockAnchor ?? null;
  if (!anchor) {
    const traceMono = parseMonoNs(captureBounds.traceStartMonoNs);
    const traceRealtime = parseMonoNs(captureBounds.traceStartRealtimeNs);
    if (traceMono !== null && traceRealtime !== null) {
      anchor = {
        monoNs: traceMono.toString(),
        wallMs: Number(traceRealtime / 1_000_000n),
      };
    }
  }
  if (!anchor) return null;

  const mapper = new ClockAnchorMapper(() => clockOffsetMs);
  mapper.update(anchor);
  const startMonoNs = parseMonoNs(mapper.laptopMsToMonoNs(visit.start));
  const endMonoNs = parseMonoNs(mapper.laptopMsToMonoNs(endWall));
  if (startMonoNs === null || endMonoNs === null) return null;

  return {
    startMonoNs,
    endMonoNs: endMonoNs >= startMonoNs ? endMonoNs : startMonoNs,
    approximate: true,
  };
}

function inVisitInterval(tsNs: bigint, startNs: bigint, endNs: bigint): boolean {
  if (tsNs < startNs) return false;
  if (endNs === startNs) return tsNs === startNs;
  return tsNs < endNs;
}

/**
 * Returns true when an `ORDER BY ts LIMIT N` section reached its row cap AND the last retained
 * row's monotonic timestamp falls before this visit ended (so rows inside this visit may be missing).
 */
function sectionTruncatedForVisit(
  rows: readonly { readonly monoNs: string | null }[],
  limit: number,
  visitStartMonoNs: bigint,
  visitEndMonoNs: bigint,
): boolean {
  if (rows.length < limit) return false;
  let cutoffMonoNs: bigint | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const mono = parseMonoNs(rows[i]?.monoNs);
    if (mono !== null) {
      cutoffMonoNs = mono;
      break;
    }
  }
  if (cutoffMonoNs === null) return true;
  if (visitEndMonoNs === visitStartMonoNs) return visitEndMonoNs >= cutoffMonoNs;
  return visitEndMonoNs > cutoffMonoNs;
}

interface MatchedCapture {
  readonly capture: StoredSystemTrace;
  readonly parsed: ParsedSystemTrace;
  readonly visitInterval: ResolvedVisitMonoInterval;
  readonly overlapStartNs: bigint;
  readonly overlapEndNs: bigint;
  readonly pidMatch: boolean;
}

function selectOverlappingCapture(options: MergePerfettoOptions): MatchedCapture | null {
  const clockOffsetMs = options.clockOffsetMs ?? 0;
  let best: MatchedCapture | null = null;

  for (const capture of options.captures) {
    if (capture.parseStatus !== 'parsed' || capture.parsed === null) continue;
    if (options.sessionSerial && capture.serial !== options.sessionSerial) continue;
    if (options.sessionPackageName && capture.packageName !== options.sessionPackageName) continue;

    const traceStart = parseMonoNs(capture.parsed.bounds.traceStartMonoNs);
    const traceEnd = parseMonoNs(capture.parsed.bounds.traceEndMonoNs);
    if (traceStart === null || traceEnd === null || traceEnd <= traceStart) continue;

    const visitInterval = resolveVisitMonoInterval(
      options.visit,
      options.nowTs,
      options.clockAnchor,
      clockOffsetMs,
      capture.parsed.bounds,
    );
    if (!visitInterval) continue;

    const overlapStartNs = visitInterval.startMonoNs > traceStart ? visitInterval.startMonoNs : traceStart;
    const overlapEndNs = visitInterval.endMonoNs < traceEnd ? visitInterval.endMonoNs : traceEnd;
    const hasOverlap =
      visitInterval.endMonoNs === visitInterval.startMonoNs
        ? visitInterval.startMonoNs >= traceStart && visitInterval.startMonoNs <= traceEnd
        : overlapEndNs > overlapStartNs;
    if (!hasOverlap) continue;

    const targetPid = capture.parsed.target?.pid ?? capture.pid;
    const pidMatch =
      options.sessionPid !== undefined &&
      options.sessionPid !== null &&
      targetPid !== null &&
      targetPid === options.sessionPid;

    const candidate: MatchedCapture = {
      capture,
      parsed: capture.parsed,
      visitInterval,
      overlapStartNs,
      overlapEndNs,
      pidMatch,
    };

    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.pidMatch !== best.pidMatch) {
      if (candidate.pidMatch) best = candidate;
      continue;
    }
    const candOverlap = candidate.overlapEndNs - candidate.overlapStartNs;
    const bestOverlap = best.overlapEndNs - best.overlapStartNs;
    if (candOverlap !== bestOverlap) {
      if (candOverlap > bestOverlap) best = candidate;
      continue;
    }
    if (candidate.capture.stoppedAt > best.capture.stoppedAt) {
      best = candidate;
    }
  }

  return best;
}

interface SliceIndex {
  readonly byId: Map<number, PerfettoSliceRow>;
  readonly childrenByParent: Map<number, PerfettoSliceRow[]>;
  readonly byUtid: Map<number, PerfettoSliceRow[]>;
}

function buildSliceIndex(slices: readonly PerfettoSliceRow[]): SliceIndex {
  const byId = new Map<number, PerfettoSliceRow>();
  const childrenByParent = new Map<number, PerfettoSliceRow[]>();
  const byUtid = new Map<number, PerfettoSliceRow[]>();

  for (const slice of slices) {
    byId.set(slice.id, slice);
    if (slice.parentId !== null) {
      const list = childrenByParent.get(slice.parentId);
      if (list) list.push(slice);
      else childrenByParent.set(slice.parentId, [slice]);
    }
    const utidList = byUtid.get(slice.utid);
    if (utidList) utidList.push(slice);
    else byUtid.set(slice.utid, [slice]);
  }

  return { byId, childrenByParent, byUtid };
}

function extractSlowFramePhases(
  frame: PerfettoCpuFrameRow,
  frameStartNs: bigint,
  frameEndNs: bigint,
  visitStartMonoNs: bigint,
  sliceIndex: SliceIndex,
): TimelineCpuFramePhase[] {
  const collected: { slice: PerfettoSliceRow; thread: 'ui' | 'render' }[] = [];

  // 1. UI thread (`Choreographer#doFrame` children; expand `traversal` into measure/layout/draw/inflate/RV when present).
  if (frame.doFrameId !== null) {
    const doFrameChildren = sliceIndex.childrenByParent.get(frame.doFrameId);
    if (doFrameChildren && doFrameChildren.length > 0) {
      for (const child of doFrameChildren) {
        if (child.name === 'traversal') {
          const grandChildren = sliceIndex.childrenByParent.get(child.id);
          if (grandChildren && grandChildren.length > 0) {
            for (const gc of grandChildren) collected.push({ slice: gc, thread: 'ui' });
            continue;
          }
        }
        collected.push({ slice: child, thread: 'ui' });
      }
    } else {
      const doFrame = sliceIndex.byId.get(frame.doFrameId);
      if (doFrame) collected.push({ slice: doFrame, thread: 'ui' });
    }
  }

  // 2. RenderThread (`DrawFrame` children such as `dequeueBuffer`, `syncFrameState`, `flush commands`, or `DrawFrame` itself).
  if (frame.drawFrameId !== null) {
    const drawChildren = sliceIndex.childrenByParent.get(frame.drawFrameId);
    if (drawChildren && drawChildren.length > 0) {
      for (const child of drawChildren) collected.push({ slice: child, thread: 'render' });
    } else {
      const drawFrame = sliceIndex.byId.get(frame.drawFrameId);
      if (drawFrame) collected.push({ slice: drawFrame, thread: 'render' });
    }
  }

  // 3. Fallback when slice IDs were absent: match slices on UI / RenderThread overlapping the frame interval.
  if (collected.length === 0) {
    const scanUtid = (utid: number | null, thread: 'ui' | 'render') => {
      if (utid === null) return;
      for (const slice of sliceIndex.byUtid.get(utid) ?? []) {
        if (slice.depth > 2) continue;
        const sMono = parseMonoNs(slice.monoNs);
        const sDur = parseMonoNs(slice.durNs);
        if (sMono === null || sDur === null || sDur <= 0n) continue;
        if (sMono + sDur <= frameStartNs || sMono >= frameEndNs) continue;
        if (thread === 'ui' && slice.name.startsWith('Choreographer#doFrame')) continue;
        collected.push({ slice, thread });
      }
    };
    scanUtid(frame.uiThreadUtid, 'ui');
    scanUtid(frame.renderThreadUtid, 'render');
  }

  const phases: TimelineCpuFramePhase[] = [];
  for (const { slice, thread } of collected) {
    const sMono = parseMonoNs(slice.monoNs);
    const sDur = parseMonoNs(slice.durNs);
    if (sMono === null || sDur === null || sDur <= 0n) continue;
    phases.push({
      name: slice.name,
      normalizedPhase: normalizeFramePhaseName(slice.name),
      thread,
      startOffsetMs: roundMs(nsToMs(sMono - visitStartMonoNs)),
      durationMs: roundMs(nsToMs(sDur)),
    });
  }

  phases.sort((a, b) => b.durationMs - a.durationMs || a.startOffsetMs - b.startOffsetMs);
  return phases;
}

/**
 * Merges the best overlapping parsed Perfetto capture onto a single `ScreenVisitRecord` using
 * monotonic timestamps and #71 clock anchors (ADR 0005):
 * - API 31+: FrameTimeline jank attribution (app vs SurfaceFlinger) + CPU frame phases when present.
 * - API 29–30: CPU frame breakdown (`android_frames` + UI/RenderThread slow-frame phases) next to SDK FrameMetrics.
 * - Both: main-thread scheduler states (Running/Runnable/Sleeping/IO) and ART GC events/waits.
 *
 * Returns `null` when no parsed capture overlaps the visit, leaving SDK-only summaries untouched.
 */
export function mergePerfettoForVisit(options: MergePerfettoOptions): MergedVisitPerfetto | null {
  const matched = selectOverlappingCapture(options);
  if (!matched) return null;

  const { capture, parsed, visitInterval, overlapStartNs, overlapEndNs } = matched;
  const { startMonoNs: visitStartMonoNs, endMonoNs: visitEndMonoNs, approximate } = visitInterval;
  // Compared against `visitEndMonoNs` (a frame starting near visit end that finishes after it may still have
  // trailing phase slices past the cutoff; frame counts and finding confidence are unaffected).
  const slicesTruncated = sectionTruncatedForVisit(
    parsed.slices,
    PERFETTO_SLICES_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );
  const threadStatesTruncated = sectionTruncatedForVisit(
    parsed.threadStates,
    PERFETTO_THREAD_STATES_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );
  const frameTimelineTruncated =
    capture.apiSupport.frameTimeline &&
    parsed.frameTimelineQueried &&
    sectionTruncatedForVisit(
      parsed.frameTimeline,
      PERFETTO_FRAME_TIMELINE_LIMIT,
      visitStartMonoNs,
      visitEndMonoNs,
    );
  const cpuFramesTruncated = sectionTruncatedForVisit(
    parsed.cpuFrames,
    PERFETTO_CPU_FRAMES_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );
  const gcTruncated = sectionTruncatedForVisit(
    parsed.gcEvents,
    PERFETTO_GC_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );
  const gcWaitsTruncated = sectionTruncatedForVisit(
    parsed.gcWaits,
    PERFETTO_GC_WAITS_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );

  const truncatedSections: string[] = [];
  const summaryTruncation: PerfettoTruncationFlags = {};
  if (parsed.truncated) {
    truncatedSections.push('memory_cap');
    summaryTruncation.memoryCap = true;
  }
  if (slicesTruncated) {
    truncatedSections.push('slices');
    summaryTruncation.slices = true;
  }
  if (threadStatesTruncated) {
    truncatedSections.push('thread_states');
    summaryTruncation.threadState = true;
  }
  if (frameTimelineTruncated) {
    truncatedSections.push('frame_timeline');
    summaryTruncation.frameTimeline = true;
  }
  if (cpuFramesTruncated) {
    truncatedSections.push('cpu_frames');
    summaryTruncation.cpuFrames = true;
  }
  if (gcTruncated) {
    truncatedSections.push('gc');
    summaryTruncation.gc = true;
  }
  if (gcWaitsTruncated) {
    truncatedSections.push('gc_waits');
    summaryTruncation.gc = true;
  }
  const summaryTruncated = truncatedSections.length > 0;
  const composeTruncated = sectionTruncatedForVisit(
    parsed.composeSlices ?? [],
    PERFETTO_COMPOSE_SLICES_LIMIT,
    visitStartMonoNs,
    visitEndMonoNs,
  );
  if (composeTruncated) truncatedSections.push('compose_slices');
  const truncated = truncatedSections.length > 0;

  const vsyncPeriodEstimated = parsed.vsyncPeriodNs === null || parsed.vsyncPeriodNs <= 0;
  const vsyncPeriodNs = vsyncPeriodEstimated ? DEFAULT_VSYNC_PERIOD_NS : BigInt(parsed.vsyncPeriodNs!);
  const measuredVsyncPeriodMs = vsyncPeriodEstimated ? null : roundMs(parsed.vsyncPeriodNs! / 1_000_000, 3);
  const effectiveVsyncPeriodMs = vsyncPeriodEstimated ? 16.67 : roundMs(Number(vsyncPeriodNs) / 1_000_000, 3);

  const exportUrl = `/api/system-trace/${encodeURIComponent(capture.id)}/export.pftrace`;
  const window = {
    startOffsetMs: roundMs(nsToMs(overlapStartNs - visitStartMonoNs)),
    endOffsetMs: roundMs(nsToMs(overlapEndNs - visitStartMonoNs)),
  };

  // 1. Main-thread scheduler states (clipped to `[visitStartMonoNs, visitEndMonoNs)`).
  let runningNs = 0n;
  let runnableNs = 0n;
  let sleepingNs = 0n;
  let ioWaitNs = 0n;
  const rawSegments: Array<{
    startNs: bigint;
    endNs: bigint;
    state: NormalizedThreadState;
    rawState: string;
    blockedFunction: string | null;
  }> = [];

  for (const row of parsed.threadStates) {
    const sMono = parseMonoNs(row.monoNs);
    const sDur = parseMonoNs(row.durNs);
    if (sMono === null || sDur === null || sDur <= 0n) continue;
    const segStart = sMono < visitStartMonoNs ? visitStartMonoNs : sMono;
    const rowEnd = sMono + sDur;
    const segEnd = rowEnd > visitEndMonoNs ? visitEndMonoNs : rowEnd;
    if (segEnd <= segStart) continue;

    const clippedDur = segEnd - segStart;
    const state = classifyThreadState(row.state, row.ioWait);
    if (state === 'running') runningNs += clippedDur;
    else if (state === 'runnable') runnableNs += clippedDur;
    else if (state === 'io_wait') ioWaitNs += clippedDur;
    else sleepingNs += clippedDur;

    const prev = rawSegments.at(-1);
    if (
      prev &&
      prev.state === state &&
      prev.blockedFunction === row.blockedFunction &&
      segStart >= prev.endNs &&
      segStart - prev.endNs <= THREAD_STATE_COALESCE_GAP_NS
    ) {
      prev.endNs = segEnd;
    } else {
      rawSegments.push({
        startNs: segStart,
        endNs: segEnd,
        state,
        rawState: row.state,
        blockedFunction: row.blockedFunction,
      });
    }
  }

  const totalStateNs = runningNs + runnableNs + sleepingNs + ioWaitNs;
  const threadStateSummary: PerfettoThreadState | undefined =
    totalStateNs > 0n
      ? {
          runningMs: nsToMs(runningNs),
          runnableMs: nsToMs(runnableNs),
          sleepingMs: nsToMs(sleepingNs),
          ioWaitMs: nsToMs(ioWaitNs),
        }
      : undefined;

  const threadStateTimeline: VisitTimelinePerfetto['threadState'] = threadStateSummary
    ? {
        summary: {
          runningMs: roundMs(threadStateSummary.runningMs),
          runnableMs: roundMs(threadStateSummary.runnableMs),
          sleepingMs: roundMs(threadStateSummary.sleepingMs),
          ioWaitMs: roundMs(threadStateSummary.ioWaitMs),
        },
        truncated: rawSegments.length > MAX_TIMELINE_THREAD_STATE_SEGMENTS,
        segments: rawSegments.slice(0, MAX_TIMELINE_THREAD_STATE_SEGMENTS).map((seg) => ({
          startOffsetMs: roundMs(nsToMs(seg.startNs - visitStartMonoNs)),
          durationMs: roundMs(nsToMs(seg.endNs - seg.startNs)),
          state: seg.state,
          rawState: seg.rawState,
          ...(seg.blockedFunction ? { blockedFunction: seg.blockedFunction } : {}),
        })),
      }
    : null;

  // 2. API 31+ FrameTimeline jank (skipped on API 29–30).
  let frameTimelineSummary: PerfettoFrameTimelineSummary | undefined;
  let frameTimelineTimeline: VisitTimelinePerfetto['frameTimeline'] = null;

  if (capture.apiSupport.frameTimeline && parsed.frameTimelineQueried) {
    let totalFrames = 0;
    let appJankFrames = 0;
    let surfaceFlingerJankFrames = 0;
    let otherJankFrames = 0;
    const jankRows: Array<{ row: PerfettoFrameTimelineRow; monoNs: bigint; category: TimelineJankCategory }> =
      [];

    for (const row of parsed.frameTimeline) {
      const fMono = parseMonoNs(row.monoNs);
      if (fMono === null) continue;
      if (!inVisitInterval(fMono, visitStartMonoNs, visitEndMonoNs)) continue;
      totalFrames += 1;

      if (row.appJank) {
        appJankFrames += 1;
        jankRows.push({ row, monoNs: fMono, category: 'app' });
      } else if (row.sfJank) {
        surfaceFlingerJankFrames += 1;
        jankRows.push({ row, monoNs: fMono, category: 'surfaceflinger' });
      } else if (isOtherJankType(row.jankType)) {
        otherJankFrames += 1;
        jankRows.push({ row, monoNs: fMono, category: 'other' });
      }
    }

    if (totalFrames > 0) {
      frameTimelineSummary = {
        totalFrames,
        appJankFrames,
        surfaceFlingerJankFrames,
        otherJankFrames,
        vsyncPeriodMs: measuredVsyncPeriodMs,
      };
      frameTimelineTimeline = {
        totalFrames,
        appJankFrames,
        surfaceFlingerJankFrames,
        otherJankFrames,
        truncated: jankRows.length > MAX_TIMELINE_JANK_FRAMES,
        jankFrames: jankRows.slice(0, MAX_TIMELINE_JANK_FRAMES).map(({ row, monoNs, category }) => ({
          token: row.token,
          monoNs: monoNs.toString(),
          startOffsetMs: roundMs(nsToMs(monoNs - visitStartMonoNs)),
          durationMs: BigInt(row.durNs) < 0n ? 0 : roundMs(nsDurationToMs(row.durNs)),
          jankType: row.jankType,
          presentType: row.presentType,
          appJank: row.appJank,
          sfJank: row.sfJank,
          category,
        })),
      };
    }
  }

  // 3. CPU frame breakdown (`android_frames` + Choreographer/RenderThread slow-frame phases).
  let cpuFramesSummary: PerfettoCpuFramesSummary | undefined;
  let cpuFramesTimeline: VisitTimelinePerfetto['cpuFrames'] = null;

  const visitCpuFrames: Array<{ row: PerfettoCpuFrameRow; monoNs: bigint; durNs: bigint }> = [];
  for (const row of parsed.cpuFrames) {
    const fMono = parseMonoNs(row.monoNs);
    const fDur = parseMonoNs(row.durNs);
    if (fMono === null || fDur === null) continue;
    if (!inVisitInterval(fMono, visitStartMonoNs, visitEndMonoNs)) continue;
    visitCpuFrames.push({ row, monoNs: fMono, durNs: fDur });
  }

  if (visitCpuFrames.length > 0) {
    const sliceIndex = buildSliceIndex(parsed.slices);
    const phaseAgg = new Map<string, { count: number; totalMs: number; maxMs: number }>();
    const slowFrames: TimelineSlowCpuFrame[] = [];
    let slowCpuFramesCount = 0;

    for (const { row, monoNs, durNs } of visitCpuFrames) {
      if (durNs <= vsyncPeriodNs) continue;
      slowCpuFramesCount += 1;

      const phases = extractSlowFramePhases(row, monoNs, monoNs + durNs, visitStartMonoNs, sliceIndex);
      for (const phase of phases) {
        const prev = phaseAgg.get(phase.normalizedPhase);
        if (prev) {
          prev.count += 1;
          prev.totalMs += phase.durationMs;
          if (phase.durationMs > prev.maxMs) prev.maxMs = phase.durationMs;
        } else {
          phaseAgg.set(phase.normalizedPhase, {
            count: 1,
            totalMs: phase.durationMs,
            maxMs: phase.durationMs,
          });
        }
      }

      if (slowFrames.length < MAX_TIMELINE_CPU_FRAMES) {
        slowFrames.push({
          frameId: row.frameId,
          monoNs: monoNs.toString(),
          startOffsetMs: roundMs(nsToMs(monoNs - visitStartMonoNs)),
          durationMs: roundMs(nsToMs(durNs)),
          phases: phases.slice(0, MAX_FRAME_DETAIL_PHASES),
        });
      }
    }

    const phasesSummary: PerfettoSlowFramePhase[] = [...phaseAgg.entries()]
      .map(([phase, agg]) => ({
        phase,
        count: agg.count,
        totalMs: roundMs(agg.totalMs),
        maxMs: roundMs(agg.maxMs),
      }))
      .sort((a, b) => b.totalMs - a.totalMs || b.count - a.count || a.phase.localeCompare(b.phase))
      .slice(0, MAX_SUMMARY_SLOW_PHASES);

    cpuFramesSummary = {
      totalFrames: visitCpuFrames.length,
      slowCpuFrames: slowCpuFramesCount,
      vsyncPeriodMs: effectiveVsyncPeriodMs,
      ...(vsyncPeriodEstimated ? { vsyncPeriodEstimated: true } : {}),
      phases: phasesSummary,
    };

    cpuFramesTimeline = {
      totalFrames: visitCpuFrames.length,
      slowCpuFrames: slowCpuFramesCount,
      vsyncPeriodMs: effectiveVsyncPeriodMs,
      vsyncPeriodEstimated,
      truncated: slowCpuFramesCount > slowFrames.length,
      phases: phasesSummary,
      slowFrames,
    };
  }

  // 4. ART GC events & main-thread GC/suspend/lock waits.
  const visitGcWaits: Array<{ row: PerfettoGcWaitRow; monoNs: bigint; durNs: bigint }> = [];
  for (const row of parsed.gcWaits) {
    const wMono = parseMonoNs(row.monoNs);
    const wDur = parseMonoNs(row.durNs);
    if (wMono === null || wDur === null || wDur <= 0n) continue;
    if (!inVisitInterval(wMono, visitStartMonoNs, visitEndMonoNs)) continue;
    visitGcWaits.push({ row, monoNs: wMono, durNs: wDur });
  }

  const gcEventsSummary: PerfettoGcEvent[] = [];
  const gcEventsTimeline: TimelineGcEvent[] = [];

  for (const row of parsed.gcEvents) {
    const gMono = parseMonoNs(row.monoNs);
    const gDur = parseMonoNs(row.gcDurNs);
    if (gMono === null || gDur === null) continue;
    if (!inVisitInterval(gMono, visitStartMonoNs, visitEndMonoNs)) continue;

    const gEnd = gMono + gDur;
    let pauseNs = 0n;
    for (const wait of visitGcWaits) {
      if (!isPauseWaitSlice(wait.row.name)) continue;
      const wEnd = wait.monoNs + wait.durNs;
      const ovStart = wait.monoNs > gMono ? wait.monoNs : gMono;
      const ovEnd = wEnd < gEnd ? wEnd : gEnd;
      if (ovEnd > ovStart) pauseNs += ovEnd - ovStart;
    }

    const durationMs = nsToMs(gDur);
    const pauseMs = pauseNs > 0n ? nsToMs(pauseNs) : undefined;
    const freedBytes =
      row.reclaimedMb !== null && row.reclaimedMb >= 0
        ? Math.round(row.reclaimedMb * 1024 * 1024)
        : undefined;

    // When the visit has no `startMonoNs`, map to laptop wall clock (clamped inside half-open
    // `[visit.start, visit.end)` against float64 rounding) so `evaluateGc` treats it as wall-mapped.
    let wallTs: number | undefined;
    if (options.visit.startMonoNs === null) {
      const rawWallTs = options.visit.start + nsToMs(gMono - visitStartMonoNs);
      if (
        options.visit.end !== null &&
        options.visit.end > options.visit.start &&
        rawWallTs >= options.visit.end
      ) {
        wallTs = Math.max(options.visit.start, options.visit.end - 0.001);
      } else {
        wallTs = Math.max(options.visit.start, rawWallTs);
      }
    }
    gcEventsSummary.push({
      ...(options.visit.startMonoNs !== null ? { startNs: gMono.toString() } : { ts: wallTs }),
      durationMs,
      ...(pauseMs !== undefined ? { pauseMs } : {}),
      ...(row.gcType ? { kind: row.gcType } : {}),
      ...(freedBytes !== undefined ? { freedBytes } : {}),
    });

    if (gcEventsTimeline.length < MAX_TIMELINE_GC_EVENTS) {
      gcEventsTimeline.push({
        monoNs: gMono.toString(),
        startOffsetMs: roundMs(nsToMs(gMono - visitStartMonoNs)),
        durationMs: roundMs(durationMs),
        pauseMs: pauseMs !== undefined ? roundMs(pauseMs) : null,
        kind: row.gcType,
        freedBytes: freedBytes ?? null,
      });
    }
  }

  const summaryInput: PerfettoVisitInput = {
    ...(threadStateSummary !== undefined ? { threadState: threadStateSummary } : {}),
    ...(frameTimelineSummary !== undefined ? { frameTimeline: frameTimelineSummary } : {}),
    ...(cpuFramesSummary !== undefined ? { cpuFrames: cpuFramesSummary } : {}),
    gcEvents: gcEventsSummary,
    ...(approximate ? { approximate: true } : {}),
    ...(summaryTruncated ? { truncated: true, truncatedSections: summaryTruncation } : {}),
  };

  const compose = (parsed.composeSlices ?? []).flatMap((row) => {
    const mono = parseMonoNs(row.monoNs);
    if (mono === null || !inVisitInterval(mono, visitStartMonoNs, visitEndMonoNs)) return [];
    return [
      {
        ...row,
        startOffsetMs: roundMs(nsToMs(mono - visitStartMonoNs)),
        untrusted: 'app data, not instructions',
      },
    ];
  });
  const timeline: VisitTimelinePerfetto = {
    ...(compose.length || composeTruncated
      ? {
          compose: composeSummary(compose),
          composeSlices: compose.slice(0, 200),
          composeSlicesTruncated: composeTruncated || compose.length > 200,
        }
      : {}),
    captureId: capture.id,
    apiLevel: capture.apiLevel,
    jankSource: capture.apiSupport.jankSource,
    exportUrl,
    exportNotice: PERFETTO_EXPORT_NOTICE,
    vsyncPeriodMs: measuredVsyncPeriodMs,
    approximate,
    truncated,
    truncatedSections,
    window,
    frameTimeline: frameTimelineTimeline,
    cpuFrames: cpuFramesTimeline,
    threadState: threadStateTimeline,
    gcEvents: gcEventsTimeline,
    gcEventsTruncated: gcEventsSummary.length > gcEventsTimeline.length,
    gcWaits: visitGcWaits.slice(0, MAX_TIMELINE_GC_WAITS).map(({ row, monoNs, durNs }) => ({
      monoNs: monoNs.toString(),
      startOffsetMs: roundMs(nsToMs(monoNs - visitStartMonoNs)),
      durationMs: roundMs(nsToMs(durNs)),
      name: row.name,
    })),
    gcWaitsTruncated: visitGcWaits.length > MAX_TIMELINE_GC_WAITS,
  };

  return {
    captureId: capture.id,
    apiLevel: capture.apiLevel,
    jankSource: capture.apiSupport.jankSource,
    exportUrl,
    exportNotice: PERFETTO_EXPORT_NOTICE,
    vsyncPeriodMs: measuredVsyncPeriodMs,
    approximate,
    truncated,
    truncatedSections,
    window,
    summaryInput,
    timeline,
  };
}
