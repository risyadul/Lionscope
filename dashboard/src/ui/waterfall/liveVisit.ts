import type { RecordedDetailRecord, RecordedVisitRecord } from '@lionscope/protocol/reports';
import type {
  ScreenVisitListItem,
  ScreenVisitTimelineResponse,
  ScreenVisitSummaryResponse,
  TimelineSpanItem,
  VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import { prepareDetailSpans } from '../../reports/lib/visitDetailModel.ts';

function dictionary() {
  const values: string[] = [];
  const indices = new Map<string, number>();
  function intern(value: string) {
    const index = indices.get(value);
    if (index !== undefined) return index;
    indices.set(value, values.length);
    return values.push(value) - 1;
  }
  return { values, intern };
}

/** Reuse the recorder's evidence classification. Never infer HTTP identity from names or timestamps. */
export function adaptLiveVisit(
  timeline: ScreenVisitTimelineResponse,
  items: readonly TimelineSpanItem[],
  summary: ScreenVisitSummaryResponse | null,
  listItem: ScreenVisitListItem | null = null,
) {
  const matching = summary?.visit.id === timeline.visit.id ? summary : null;
  const fallback = listItem?.id === timeline.visit.id ? listItem : null;
  // A matching summary can explicitly report unavailable readiness.
  const ready = matching
    ? matching.timeToReady
    : { ms: fallback?.timeToReadyMs, confidence: fallback?.timeToReadyConfidence };
  const visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence' | 'durationMs'> = {
    durationMs: timeline.visit.durationMs ?? timeline.perfetto?.window.endOffsetMs ?? 0,
    timeToReadyMs: ready?.ms ?? null,
    timeToReadyConfidence: ready?.confidence === 'measured' ? 'measured' : 'approximate',
  };
  const labels = dictionary();
  const libraries = dictionary();
  const httpById = new Map<number, VisitHttpSummary>();
  const stats = matching?.methodStats;
  const detail: Pick<
    RecordedDetailRecord,
    'labels' | 'libraries' | 'spans' | 'spansTruncated' | 'methodStats'
  > = {
    labels: labels.values,
    libraries: libraries.values,
    spansTruncated: timeline.hasMore || !!matching?.notes.some((note) => note.code === 'spans_dropped'),
    spans: items.map((item) => {
      if (item.http) httpById.set(item.id, item.http);
      const hidden = item.labelHidden || (item.kind === 'db' && !timeline.dbLabelsAvailable);
      return {
        id: item.id,
        parent: item.parent,
        kind: item.kind,
        thread: item.thread,
        nameIdx: labels.intern(hidden ? 'Database query' : item.name),
        libIdx: libraries.intern(item.lib),
        startOffsetMs: item.startOffsetMs ?? item.ts - timeline.visit.enterTs,
        durationMs: item.durationMs ?? Number(item.durNs) / 1e6,
        selfMs: item.selfMs ?? 0,
        attribution: item.attribution,
        confidence:
          item.confidence === 'measured' &&
          !item.approximate &&
          item.startOffsetMs !== null &&
          item.selfMs !== null
            ? 'measured'
            : 'approximate',
        ...(hidden ? { labelHidden: true } : {}),
        ...(item.async ? { async: true } : {}),
        ...(item.carriedOver ? { carriedOver: true } : {}),
      };
    }),
    methodStats: stats
      ? {
          ...stats,
          rows: stats.rows.flatMap((row) =>
            row.totalMs === null || row.maxMs === null
              ? []
              : [
                  {
                    libIdx: libraries.intern(row.lib),
                    ...(row.method ? { methodIdx: labels.intern(row.method) } : {}),
                    count: row.count,
                    totalMs: row.totalMs,
                    maxMs: row.maxMs,
                  },
                ],
          ),
        }
      : null,
  };
  return { visit, detail, spans: prepareDetailSpans(visit, detail), httpById, perfetto: timeline.perfetto };
}
