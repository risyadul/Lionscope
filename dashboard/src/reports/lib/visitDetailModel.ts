/**
 * Maps one R4 visit detail (`RecordedVisitRecord` + `RecordedDetailRecord`) to the Show details view:
 * technical tiles, span rows with R2 evidence labels, flame tones and capture notes.
 */
import {
  classifyDetailSpan,
  formatMsPlain,
  type DetailSpanEvidence,
  type DetailSpanPath,
  type EvidenceLevel,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import {
  formatFlameThread,
  isNonBlockingMainAsync,
  listFlameThreads,
  SPAN_KIND_LABELS,
  type FlameThread,
  type FlameTone,
} from './flameGraph.ts';
import { splitFormattedMetric } from './overviewModel.ts';

/** Formats milliseconds as seconds with three decimals for the span table (`0.150`). */
export function formatSpanSeconds(ms: number): string {
  return Number.isFinite(ms) ? (ms / 1000).toFixed(3) : '–';
}

export interface DetailTileModel {
  id: 'ttid' | 'ttfd' | 'estimate' | 'blocked' | 'frames';
  title: string;
  value: string | null;
  unit?: string;
  subtitle: string;
}

function msTile(ms: number | null): { value: string | null; unit?: string } {
  const parts = splitFormattedMetric(formatMsPlain(ms));
  return parts ? { value: parts.value, unit: parts.unit } : { value: null };
}

/** Returns true only when the visit's ready time came from a fully drawn signal (`reportFullyDrawn`). */
export function hasFullyDrawnMeasurement(visit: RecordedVisitRecord): boolean {
  return visit.timeToReadyMs !== null && visit.timeToReadyConfidence === 'measured';
}

/**
 * Builds the technical tiles. TTFD is shown only for a fully drawn measurement; an estimated time to ready
 * (from quiet intervals, first display or a frame sample) gets its own tile and is never called TTFD.
 */
export function buildDetailTiles(visit: RecordedVisitRecord): DetailTileModel[] {
  const stallCount = visit.stalls.count;
  const fullyDrawn = hasFullyDrawnMeasurement(visit);
  const tiles: DetailTileModel[] = [
    {
      id: 'ttid',
      title: 'TTID',
      value: null,
      subtitle: 'first frame shown · recorded for app start only',
    },
    fullyDrawn
      ? {
          id: 'ttfd',
          title: 'TTFD',
          ...msTile(visit.timeToReadyMs),
          subtitle: 'full content shown · reported fully drawn',
        }
      : {
          id: 'ttfd',
          title: 'TTFD',
          value: null,
          subtitle: 'no fully drawn signal was reported for this visit',
        },
  ];
  if (!fullyDrawn && visit.timeToReadyMs !== null) {
    tiles.push({
      id: 'estimate',
      title: 'Estimated time to ready',
      ...msTile(visit.timeToReadyMs),
      subtitle: 'from visit activity, not a fully drawn signal',
    });
  }
  return [
    ...tiles,
    {
      id: 'blocked',
      title: 'Main thread blocked',
      ...msTile(visit.stalls.blockedMs),
      subtitle: `${stallCount} ${stallCount === 1 ? 'stall' : 'stalls'}${stallCount > 0 ? ' · screen not responding' : ''}`,
    },
    {
      id: 'frames',
      title: 'Late frames',
      value: String(visit.frames.late),
      subtitle: `of ${visit.frames.total} frames · ${visit.frames.frozen} frozen`,
    },
  ];
}

export interface DetailSpanRow {
  id: string;
  spanId: number;
  name: string;
  kindLabel: string;
  library: string;
  thread: FlameThread;
  threadLabel: string;
  startMs: number;
  durationMs: number;
  selfMs: number;
  /** Own time that counted towards the waiting path (ms), from the recorder's split. */
  waitingMs: number;
  evidence: EvidenceLevel;
  path: DetailSpanPath;
  evidenceText: string;
  carriedOver: boolean;
  hot: boolean;
}

export interface VisitDetailModel {
  rows: DetailSpanRow[];
  threads: FlameThread[];
  spanCountByThread: ReadonlyMap<FlameThread, number>;
  hotSpanId: number | null;
  toneOfSpan: (span: RecordedCompactSpan) => FlameTone;
  notes: string[];
}

function describeEvidence({ evidence, path }: DetailSpanEvidence): string {
  if (evidence === 'MEASURED') return 'Measured · waiting path';
  if (path === 'waiting') return 'Suspected · waiting path, not proven';
  if (path === 'unknown') return 'Unknown · no ready time to compare';
  return 'Off the waiting path';
}

/**
 * Builds span rows (chronological), the thread list and flame tones. Evidence and waiting time come from
 * R2 `classifyDetailSpan`, which shares the recorder's waiting-path split. The "hot" span is the MEASURED
 * span with the largest waiting portion, so work after ready never wins the colour.
 */
export function buildVisitDetailModel(
  visit: RecordedVisitRecord,
  detail: RecordedDetailRecord,
): VisitDetailModel {
  let hotSpanId: number | null = null;
  let hotWaiting = 0;
  const evidenceById = new Map<number, DetailSpanEvidence>();
  for (const span of detail.spans) {
    const info = classifyDetailSpan(span, visit);
    evidenceById.set(span.id, info);
    if (info.evidence === 'MEASURED' && info.waitingMs > hotWaiting) {
      hotWaiting = info.waitingMs;
      hotSpanId = span.id;
    }
  }

  const rows: DetailSpanRow[] = detail.spans
    .map((span) => {
      const info = evidenceById.get(span.id)!;
      return {
        id: String(span.id),
        spanId: span.id,
        name: detail.labels[span.nameIdx] ?? '',
        kindLabel: SPAN_KIND_LABELS[span.kind] ?? span.kind,
        library: detail.libraries[span.libIdx] ?? 'unknown',
        thread: span.thread,
        threadLabel: formatFlameThread(span.thread),
        startMs: span.startOffsetMs,
        durationMs: span.durationMs,
        selfMs: span.selfMs,
        waitingMs: info.waitingMs,
        evidence: info.evidence,
        path: info.path,
        evidenceText: describeEvidence(info),
        carriedOver: span.carriedOver === true,
        hot: span.id === hotSpanId,
      };
    })
    .sort((a, b) => a.startMs - b.startMs || a.spanId - b.spanId);

  const spanCountByThread = new Map<FlameThread, number>();
  for (const span of detail.spans) {
    spanCountByThread.set(span.thread, (spanCountByThread.get(span.thread) ?? 0) + 1);
  }

  const notes: string[] = [];
  if (detail.spansTruncated) {
    // The recorder keeps the longest spans (and trims to a byte budget), so this is not a time prefix.
    notes.push(`${detail.spans.length} spans retained. This graph is partial.`);
  }
  if (detail.spans.some((span) => span.labelHidden === true)) {
    notes.push('Database query names are hidden because Storage read was off while recording.');
  }
  const asyncCount = detail.spans.filter((span) => isNonBlockingMainAsync(span)).length;
  if (asyncCount > 0) {
    notes.push(
      `${asyncCount} async main-thread ${asyncCount === 1 ? 'span does' : 'spans do'} not block the thread, so the main-thread graph leaves ${asyncCount === 1 ? 'it' : 'them'} out. The span table still lists ${asyncCount === 1 ? 'it' : 'them'}.`,
    );
  }
  if (detail.spans.some((span) => span.carriedOver === true)) {
    notes.push('Spans marked "carried over" started before this screen opened or ended after it closed.');
  }

  return {
    rows,
    threads: listFlameThreads(detail.spans),
    spanCountByThread,
    hotSpanId,
    toneOfSpan: (span) => {
      if (span.id === hotSpanId) return 'hot';
      return evidenceById.get(span.id)?.path === 'waiting' ? 'main' : 'other';
    },
    notes,
  };
}
