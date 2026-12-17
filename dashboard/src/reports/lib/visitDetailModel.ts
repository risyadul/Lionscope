/**
 * Maps recorded visit details (`RecordedVisitRecord` + `RecordedDetailRecord`) and session analysis
 * into Show details tiles, visit picker options, prepared waterfall spans, and capture notes.
 */
import {
  NOT_AVAILABLE_YET,
  classifyDetailSpan,
  formatMsPlain,
  formatReadyTimePlain,
  type DetailSpanPath,
  type EvidenceLevel,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
  type ScreenAnalysis,
  type SessionReportAnalysis,
  type VisitAttribution,
} from '@lionscope/protocol/reports';
import type { BreakdownConfidence } from '@lionscope/protocol/reports';
import type { SpanKind } from '@lionscope/protocol/wire';
import {
  formatFlameThread,
  isNonBlockingMainAsync,
  listFlameThreads,
  type FlameThread,
  type FlameTone,
} from './flameGraph.ts';
import { splitFormattedMetric } from './overviewModel.ts';

export type SpanThread = 'main' | number;

export const SPAN_KIND_LABELS: Readonly<Record<SpanKind, string>> = Object.freeze({
  lifecycle: 'Lifecycle',
  inflate: 'Layout inflation',
  compose: 'Compose',
  api: 'API request',
  db: 'Database',
  image: 'Image',
  task: 'Task',
  message: 'Message',
  method: 'Method',
  custom: 'Custom',
});

export function formatThread(thread: SpanThread): string {
  return thread === 'main' ? 'main' : `thread ${thread}`;
}

export function pluralize(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/** Returns true only when the visit's ready time came from a measured fully drawn signal. */
export function hasFullyDrawnMeasurement(
  visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence'>,
): boolean {
  return visit.timeToReadyMs !== null && visit.timeToReadyConfidence === 'measured';
}

export interface DetailVisitOption {
  slot: 'median' | 'slowest';
  visitId: number;
  label: string;
}

/** Lists kept detail visits for a screen (typical first, then slowest if distinct) using protocol formatting. */
export function buildDetailVisitOptions(
  analysis: SessionReportAnalysis,
  screen: ScreenAnalysis,
): DetailVisitOption[] {
  const points = analysis.visitTimeline.filter((point) => point.screenKey === screen.screenKey);
  const describeVisit = (visitId: number) => {
    const index = points.findIndex((point) => point.visitId === visitId);
    if (index < 0) return `visit ${visitId}`;
    const point = points[index]!;
    return `visit ${index + 1} of ${points.length}, ${formatReadyTimePlain(point.timeToReadyMs, point.evidence === 'SUSPECTED')}`;
  };

  const options: DetailVisitOption[] = [];
  const { median, slowest } = screen.detailVisitIds;
  if (median !== null) {
    options.push({ slot: 'median', visitId: median, label: `Typical visit (${describeVisit(median)})` });
  }
  if (slowest !== null && slowest !== median) {
    options.push({ slot: 'slowest', visitId: slowest, label: `Slowest visit (${describeVisit(slowest)})` });
  }
  return options;
}

export interface DetailTechTile {
  id: 'ttid' | 'ttfd' | 'estimate' | 'blocked' | 'frames';
  label: string;
  value: string;
  subtitle: string;
  isMissing?: boolean;
}

/**
 * Technical summary tiles shown above the visit waterfall.
 * TTFD is reported only when `timeToReadyConfidence === 'measured'`; approximate readiness gets its own `~` tile.
 */
export function buildDetailTechTiles(visit: RecordedVisitRecord): DetailTechTile[] {
  const fullyDrawn = hasFullyDrawnMeasurement(visit);
  const tiles: DetailTechTile[] = [
    {
      id: 'ttid',
      label: 'TTID',
      value: NOT_AVAILABLE_YET,
      subtitle: 'only recorded for app start',
      isMissing: true,
    },
    fullyDrawn
      ? {
          id: 'ttfd',
          label: 'TTFD',
          value: formatMsPlain(visit.timeToReadyMs),
          subtitle: 'reported fully drawn',
        }
      : {
          id: 'ttfd',
          label: 'TTFD',
          value: NOT_AVAILABLE_YET,
          subtitle: 'reportFullyDrawn() was not called',
          isMissing: true,
        },
  ];

  if (!fullyDrawn && visit.timeToReadyMs !== null) {
    tiles.push({
      id: 'estimate',
      label: 'Estimated time to ready',
      value: formatReadyTimePlain(visit.timeToReadyMs, true),
      subtitle: 'when activity settled, not TTFD',
    });
  }

  tiles.push(
    {
      id: 'blocked',
      label: 'Main thread blocked',
      value: formatMsPlain(visit.stalls.blockedMs),
      subtitle: pluralize(visit.stalls.count, 'stall'),
    },
    {
      id: 'frames',
      label: 'Late frames',
      value: String(visit.frames.late),
      subtitle: `of ${visit.frames.total} frames, ${visit.frames.frozen} frozen`,
    },
  );

  return tiles;
}

export interface PreparedDetailSpan {
  readonly id: number;
  readonly parent: number | null;
  readonly kind: SpanKind;
  readonly name: string;
  readonly library: string;
  readonly thread: SpanThread;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly selfMs: number;
  readonly waitingMs: number;
  readonly attribution: VisitAttribution;
  readonly confidence: BreakdownConfidence;
  readonly detailEvidence: EvidenceLevel;
  readonly detailPath: DetailSpanPath;
  readonly carriedOver: boolean;
  readonly async: boolean;
  readonly labelHidden: boolean;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Resolves interned label/library strings and waiting-path classification for one recorded detail visit. */
export function prepareDetailSpans(
  visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence'>,
  detail: RecordedDetailRecord,
): PreparedDetailSpan[] {
  const seen = new Set<number>();
  const prepared: PreparedDetailSpan[] = [];

  for (const raw of detail.spans) {
    if (seen.has(raw.id)) continue;
    seen.add(raw.id);
    const startOffsetMs = finiteOrZero(raw.startOffsetMs);
    const durationMs = Math.max(0, finiteOrZero(raw.durationMs));
    const selfMs = Math.min(durationMs, Math.max(0, finiteOrZero(raw.selfMs)));
    const sanitized: RecordedCompactSpan = {
      ...raw,
      startOffsetMs,
      durationMs,
      selfMs,
    };
    const info = classifyDetailSpan(sanitized, visit);
    prepared.push({
      id: raw.id,
      parent: raw.parent,
      kind: raw.kind,
      name: detail.labels[raw.nameIdx] ?? '',
      library: detail.libraries[raw.libIdx] ?? 'unknown',
      thread: raw.thread,
      startOffsetMs,
      durationMs,
      selfMs,
      waitingMs: info.waitingMs,
      attribution: raw.attribution,
      confidence: raw.confidence,
      detailEvidence: info.evidence,
      detailPath: info.path,
      carriedOver: raw.carriedOver === true,
      async: raw.async === true,
      labelHidden: raw.labelHidden === true,
    });
  }

  return prepared;
}

/** Honest recording/privacy notes for truncated traces, masked DB queries, or carried-over spans. */
export function buildDetailNotes(detail: RecordedDetailRecord): string[] {
  const notes: string[] = [];
  if (detail.spansTruncated) {
    notes.push(
      `${pluralize(detail.spans.length, 'step')} kept. Earlier or shorter steps were dropped to fit the recording limit.`,
    );
  }
  if (detail.spans.some((span) => span.labelHidden === true)) {
    notes.push('Database query names are hidden because Storage read was off while recording.');
  }
  if (detail.spans.some((span) => span.carriedOver === true)) {
    notes.push('Steps marked as carried over started before this screen opened or ended after it closed.');
  }
  return notes;
}

// Legacy exports retained for Commit 1 bisectability; removed in Commit 2 alongside `flameGraph.ts`.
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

function describeLegacyEvidence({
  evidence,
  path,
}: {
  evidence: EvidenceLevel;
  path: DetailSpanPath;
}): string {
  if (evidence === 'MEASURED') return 'Measured · waiting path';
  if (path === 'waiting') return 'Suspected · waiting path, not proven';
  if (path === 'unknown') return 'Unknown · no ready time to compare';
  return 'Off the waiting path';
}

export function buildVisitDetailModel(
  visit: RecordedVisitRecord,
  detail: RecordedDetailRecord,
): VisitDetailModel {
  let hotSpanId: number | null = null;
  let hotWaiting = 0;
  const evidenceById = new Map<
    number,
    { evidence: EvidenceLevel; path: DetailSpanPath; waitingMs: number }
  >();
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
        evidenceText: describeLegacyEvidence(info),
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
