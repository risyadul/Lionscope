/**
 * Pure formatting, classification, and layout helpers for Perfetto overlays inside
 * Visit Summary and Option A Wide Span Timeline (#90, ADR 0005).
 */
import type { FindingConfidence, PerfettoThreadState } from '@lionscope/protocol/insights';
import {
  formatMsCompact,
  type NormalizedThreadState,
  type TimelineCpuFramePhase,
  type TimelineSlowCpuFrame,
  type TimelineThreadStateSegment,
} from './screenVisits.ts';

export type PerfettoApiSupportState = 'supported' | 'too_low' | 'unknown';
export type CpuFramePhaseGroup = 'ui' | 'inflate' | 'render';

export const DEFAULT_PERFETTO_EXPORT_NOTICE =
  'Export appends Lionscope tracks to the device trace and includes unfiltered other-process data (sched, binder, system_server).';

const SAFE_EXPORT_PATH_PATTERN = /^\/api\/system-trace\/[A-Za-z0-9_-]{1,128}\/export\.pftrace$/;

const TRUNCATED_SECTION_LABELS: Readonly<Record<string, string>> = {
  memory_cap: '8 MB memory cap',
  slices: 'slices',
  thread_states: 'thread states',
  frame_timeline: 'FrameTimeline',
  cpu_frames: 'CPU frames',
  gc: 'GC',
  gc_waits: 'GC waits',
};

/** Returns whether a device API level supports Perfetto system traces (API 29+). */
export function isPerfettoApiSupported(apiLevel: number | null | undefined): PerfettoApiSupportState {
  if (typeof apiLevel !== 'number' || !Number.isFinite(apiLevel) || apiLevel <= 0) return 'unknown';
  return apiLevel >= 29 ? 'supported' : 'too_low';
}

/** Validates that a Perfetto export URL points strictly to the same-origin Lionscope export route. */
export function isSafeExportUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && SAFE_EXPORT_PATH_PATTERN.test(url);
}

/** Triggers a native browser download of the merged `.pftrace` without buffering bytes in JS memory. */
export function triggerPftraceExport(exportUrl: string, captureId?: string): boolean {
  if (!isSafeExportUrl(exportUrl)) return false;
  const link = document.createElement('a');
  link.href = exportUrl;
  const safeId = (captureId ?? 'trace').replace(/[^A-Za-z0-9_-]/g, '_');
  link.download = `lionscope-${safeId}.pftrace`;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
  return true;
}

/** Formats server truncation section identifiers for human-readable notices and badges. */
export function formatTruncatedSections(sections: readonly string[]): string {
  if (sections.length === 0) return '';
  return sections.map((key) => TRUNCATED_SECTION_LABELS[key] ?? key).join(', ');
}

/** Checks whether a specific summary section was truncated (either directly or via the 8 MB memory cap). */
export function isSectionTruncated(
  truncatedSections: readonly string[] | undefined,
  keys: readonly string[],
): boolean {
  if (!truncatedSections || truncatedSections.length === 0) return false;
  if (truncatedSections.includes('memory_cap')) return true;
  return keys.some((key) => truncatedSections.includes(key));
}

/** Prefixes a formatted metric value with `~` when its confidence is `approximate`. */
export function formatConfidenceValue(formatted: string, confidence: FindingConfidence): string {
  if (formatted === 'n/a' || confidence !== 'approximate') return formatted;
  return formatted.startsWith('~') ? formatted : `~${formatted}`;
}

export interface ThreadStateBreakdownRow {
  readonly key: NormalizedThreadState;
  readonly label: string;
  readonly ms: number;
  readonly pct: number;
}

/** Computes total duration and share percentages for main-thread scheduler states. */
export function computeThreadStateBreakdown(state: PerfettoThreadState): {
  totalMs: number;
  rows: readonly ThreadStateBreakdownRow[];
} {
  const runningMs = Math.max(0, state.runningMs);
  const runnableMs = Math.max(0, state.runnableMs);
  const ioWaitMs = Math.max(0, state.ioWaitMs);
  const sleepingMs = Math.max(0, state.sleepingMs);
  const totalMs = runningMs + runnableMs + ioWaitMs + sleepingMs;
  const pct = (ms: number) => (totalMs > 0 ? (ms / totalMs) * 100 : 0);

  return {
    totalMs,
    rows: [
      { key: 'running', label: 'Running', ms: runningMs, pct: pct(runningMs) },
      { key: 'runnable', label: 'Runnable', ms: runnableMs, pct: pct(runnableMs) },
      { key: 'io_wait', label: 'IO wait', ms: ioWaitMs, pct: pct(ioWaitMs) },
      { key: 'sleeping', label: 'Sleeping', ms: sleepingMs, pct: pct(sleepingMs) },
    ],
  };
}

/** Classifies a slow-frame phase into UI, Inflate, or RenderThread for consistent color + legend mapping. */
export function classifyCpuFramePhaseGroup(
  phase: Pick<TimelineCpuFramePhase, 'thread' | 'normalizedPhase'>,
): CpuFramePhaseGroup {
  if (phase.thread === 'render') return 'render';
  if (phase.normalizedPhase.toLowerCase().includes('inflate')) return 'inflate';
  return 'ui';
}

/** Classifies a summary `PerfettoSlowFramePhase` name into UI, Inflate, or RenderThread. */
export function classifySummaryPhaseName(phaseName: string): CpuFramePhaseGroup {
  const lower = phaseName.toLowerCase();
  if (lower.includes('inflate')) return 'inflate';
  if (
    lower.includes('drawframe') ||
    lower.includes('dequeuebuffer') ||
    lower.includes('queuebuffer') ||
    lower.includes('syncframestate') ||
    lower.includes('flush commands') ||
    lower.includes('eglswapbuffers')
  ) {
    return 'render';
  }
  return 'ui';
}

export interface CpuFramePhaseSegment {
  readonly group: CpuFramePhaseGroup;
  readonly widthPct: number;
  readonly label: string;
}

/** Computes proportional phase sub-bars inside a slow CPU frame marker. */
export function computeCpuFrameSegments(frame: TimelineSlowCpuFrame): readonly CpuFramePhaseSegment[] {
  const valid = frame.phases.filter((p) => p.durationMs > 0);
  if (valid.length === 0) {
    return [{ group: 'ui', widthPct: 100, label: `CPU frame ${formatMsCompact(frame.durationMs)}` }];
  }
  const totals: Record<CpuFramePhaseGroup, number> = { ui: 0, inflate: 0, render: 0 };
  for (const phase of valid) {
    totals[classifyCpuFramePhaseGroup(phase)] += phase.durationMs;
  }
  const sum = totals.ui + totals.inflate + totals.render;
  if (sum <= 0) {
    return [{ group: 'ui', widthPct: 100, label: `CPU frame ${formatMsCompact(frame.durationMs)}` }];
  }
  const order: CpuFramePhaseGroup[] = ['ui', 'inflate', 'render'];
  const labels: Record<CpuFramePhaseGroup, string> = {
    ui: 'UI thread',
    inflate: 'Layout inflate',
    render: 'RenderThread',
  };
  const segments: CpuFramePhaseSegment[] = [];
  for (const group of order) {
    const ms = totals[group];
    if (ms <= 0) continue;
    segments.push({
      group,
      widthPct: (ms / sum) * 100,
      label: `${labels[group]} ${formatMsCompact(ms)}`,
    });
  }
  return segments;
}

/** Compact GC kind label for tight timeline pills; full kind remains in tooltips and aria-label. */
export function shortGcKind(kind: string): string {
  const trimmed = kind.trim();
  if (!trimmed) return 'GC';
  const lower = trimmed.toLowerCase();
  if (lower.includes('young') && lower.includes('concurrent') && lower.includes('copying')) return 'Young CC';
  if (lower.includes('concurrent') && lower.includes('copying')) return 'CC GC';
  if (lower.includes('collector transition')) return 'Transition';
  if (lower.includes('explicit')) return 'Explicit';
  if (lower.includes('alloc')) return 'Alloc GC';
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 11)}…`;
}

/** Clamps an overlay bar's left and width percentages onto `[0, 100]` of the shared timeline ruler. */
export function computeOverlayBarPosition(
  startOffsetMs: number,
  durationMs: number,
  axisDurationMs: number,
  minWidthPct = 1.5,
): { leftPct: number; widthPct: number } {
  const safeAxis = Math.max(1, axisDurationMs);
  const rawLeft = (Math.max(0, startOffsetMs) / safeAxis) * 100;
  const leftPct = Math.min(100 - minWidthPct, Math.max(0, rawLeft));
  const rawWidth = (Math.max(0, durationMs) / safeAxis) * 100;
  const widthPct = Math.min(100 - leftPct, Math.max(minWidthPct, rawWidth));
  return { leftPct, widthPct };
}

/** Aggregates IO wait timeline segments by kernel `blockedFunction` and returns the top offender. */
export function summarizeTopIoWait(
  segments: readonly TimelineThreadStateSegment[] | undefined,
): { fn: string; ms: number } | null {
  if (!segments || segments.length === 0) return null;
  const byFn = new Map<string, number>();
  for (const seg of segments) {
    if (seg.state !== 'io_wait' || !seg.blockedFunction) continue;
    byFn.set(seg.blockedFunction, (byFn.get(seg.blockedFunction) ?? 0) + Math.max(0, seg.durationMs));
  }
  let top: { fn: string; ms: number } | null = null;
  for (const [fn, ms] of byFn) {
    if (top === null || ms > top.ms) top = { fn, ms };
  }
  return top;
}
