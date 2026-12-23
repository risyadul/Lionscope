/**
 * Maps recorded visit details (`RecordedVisitRecord` + `RecordedDetailRecord`) and session analysis
 * into Show details tiles, visit picker options, prepared waterfall spans, and capture notes.
 */
import {
  NOT_AVAILABLE_YET,
  classifyDetailSpan,
  formatMsPlain,
  formatReadyTimePlain,
  type BreakdownConfidence,
  type DetailNoStepsReason,
  type DetailSpanPath,
  type EvidenceLevel,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
  type ScreenAnalysis,
  type SessionReportAnalysis,
  type VisitAttribution,
} from '@lionscope/protocol/reports';
import type { SpanKind } from '@lionscope/protocol/wire';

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
  readonly nameIdx: number;
  readonly name: string;
  readonly libIdx: number;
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
  detail: Pick<RecordedDetailRecord, 'spans' | 'labels' | 'libraries'>,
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
      nameIdx: raw.nameIdx,
      name: detail.labels[raw.nameIdx] ?? '',
      libIdx: raw.libIdx,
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

/** Plain-language empty-state copy when a visit detail record contains no trace spans. */
export function describeNoStepsReason(reason?: DetailNoStepsReason): {
  title: string;
  description?: string;
} {
  switch (reason) {
    case 'app_stopped':
      return {
        title: `${NOT_AVAILABLE_YET}. No steps were recorded for this visit.`,
        description: 'The app stopped before detailed step timings were sent for this visit.',
      };
    case 'session_stopped':
      return {
        title: `${NOT_AVAILABLE_YET}. No steps were recorded for this visit.`,
        description: 'Recording stopped before detailed step timings finished sending for this visit.',
      };
    case 'no_steps_recorded':
    case undefined:
      return {
        title: `${NOT_AVAILABLE_YET}. No steps were recorded for this visit.`,
      };
  }
}
