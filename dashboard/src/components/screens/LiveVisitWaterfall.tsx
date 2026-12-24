import { TraceExport } from './TraceExport.tsx';
import {
  Badge,
  Button,
  Select,
  SelectItem,
  SelectTrigger,
  SelectContent,
  Switch,
  Input,
  PageHeader,
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverTitle,
} from '../../ui/primitives/index.ts';
import { VisitStepper } from './VisitStepper.tsx';

import { VisitWaterfall } from '../../ui/waterfall/VisitWaterfall.tsx';
import { adaptLiveVisit } from '../../ui/waterfall/liveVisit.ts';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  DEFAULT_PERFETTO_EXPORT_NOTICE,
  formatTruncatedSections,
  isSafeExportUrl,
} from '../../lib/perfettoTimeline.ts';
import { screenColor } from '../../lib/screens.ts';
import {
  FILTERABLE_SPAN_KINDS,
  formatClockIso,
  formatMsCompact,
  SPAN_KIND_META,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type ThreadFilterValue,
  type TimelineFilters,
  type VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import type { VisitTimelineState } from '../../hooks/useScreenVisits.ts';
import { usePftraceExport } from '../../hooks/usePftraceExport.ts';

interface Props {
  visit: ScreenVisitListItem | null;
  summary: ScreenVisitSummaryResponse | null;
  timelineState: VisitTimelineState;
  filters: TimelineFilters;
  onFiltersChange: (next: TimelineFilters) => void;
  selectedSpanId: number | null;
  onInspectHttp: (http: VisitHttpSummary, id: number) => void;
  onOpenInNetwork: (http: VisitHttpSummary) => void;
  visitIndex: number;
  totalVisits: number;
  isRecording: boolean;
  onStepVisit: (delta: -1 | 1) => void;
  onCloseTimeline: () => void;
  onExportPerfetto?: (url: string, captureId: string) => void | Promise<void>;
}
const MIN_DURATIONS = [0, 1, 5, 16, 50];

function parseThreadSelect(raw: string): ThreadFilterValue {
  if (raw === 'all' || raw === 'main' || raw === 'background') return raw;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 'all';
}
export function LiveVisitWaterfall({
  visit,
  summary,
  timelineState,
  filters,
  onFiltersChange,
  selectedSpanId,
  onInspectHttp,
  onOpenInNetwork,
  visitIndex,
  totalVisits,
  isRecording,
  onStepVisit,
  onCloseTimeline,
  onExportPerfetto,
}: Props) {
  const {
    status,
    isRefetching,
    data,
    spans,
    pageCount,
    hasMore,
    loadingMore,
    error,
    loadMoreError,
    reload,
    loadMore,
  } = timelineState;
  const screenName =
    data?.visit.screen.name ?? summary?.visit.screenName ?? visit?.screen.name ?? 'Screen visit';
  const visitId = data?.visit.id ?? summary?.visit.id ?? visit?.id ?? null;
  const isOngoing = data?.visit.ongoing ?? summary?.visit.ongoing ?? visit?.ongoing ?? false;
  const visitDurationMs = data?.visit.durationMs ?? summary?.visit.durationMs ?? visit?.durationMs ?? null;
  const enteredAt = data?.visit.enteredAt ?? summary?.visit.enteredAt ?? visit?.enteredAt;
  const perfetto = data?.perfetto;
  const hasActiveFilters =
    filters.kind !== 'all' ||
    filters.thread !== 'all' ||
    filters.thirdPartyOnly ||
    filters.minDurationMs > 0 ||
    filters.lib.trim().length > 0 ||
    !filters.includeBackground;

  const notices: string[] = [];
  if (summary?.methodStats?.truncated) {
    const untracked = summary.methodStats.untracked ?? 0;
    notices.push(
      untracked > 0
        ? `Method stats truncated (${untracked} untracked)`
        : 'Method stats truncated at top 200 rows',
    );
  }
  const droppedNote = summary?.notes.find((n) => n.code === 'spans_dropped');
  if (droppedNote) notices.push(droppedNote.message);
  if (summary && summary.carriedOverSpans.count > 0) {
    notices.push(
      `${summary.carriedOverSpans.count} ${summary.carriedOverSpans.count === 1 ? 'span' : 'spans'} carried over past exit`,
    );
  }
  if (data && !data.dbLabelsAvailable && data.dbLabelsNote) {
    notices.push('Database labels hidden (Storage read disabled in Permissions)');
  }
  if (perfetto?.approximate) {
    notices.push('Perfetto overlay mapped via wall-clock fallback (approximate)');
  }
  if (perfetto?.truncated) {
    const sections = formatTruncatedSections(perfetto.truncatedSections);
    notices.push(
      sections
        ? `Perfetto capture truncated before visit end (${sections}); affected totals are lower bounds`
        : 'Perfetto capture truncated before visit end; affected totals are lower bounds',
    );
  }

  const showApi29FrameMetricsBanner =
    perfetto !== undefined && perfetto.frameTimeline === null && perfetto.cpuFrames !== null;
  const hasSdkFrameMetrics =
    summary !== null &&
    (summary.jank.sources.includes('sdk_breakdown') || summary.jank.sources.includes('sdk_frames')) &&
    summary.jank.jankFrames !== null;
  const exportNoticeId = useId();
  const canExportPerfetto = perfetto !== undefined && isSafeExportUrl(perfetto.exportUrl);
  const exportNoticeText = perfetto?.exportNotice || DEFAULT_PERFETTO_EXPORT_NOTICE;
  const {
    exporting: exportingPerfetto,
    error: exportPerfettoError,
    exportTrace,
  } = usePftraceExport({
    resetKey: perfetto?.exportUrl ?? null,
    onExport: onExportPerfetto,
  });
  const handleExportPerfetto = () => {
    if (!perfetto || !canExportPerfetto || exportingPerfetto) return;
    void exportTrace(perfetto.exportUrl, perfetto.captureId);
  };
  const availableThreads = data?.threads ?? [];

  const model = useMemo(
    () => (data ? adaptLiveVisit(data, spans, summary, visit) : null),
    [data, spans, summary, visit],
  );
  const [pageTarget, setPageTarget] = useState<number | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selectedSpanId === null) backRef.current?.focus();
  }, [selectedSpanId, visitId]);

  return (
    <section className="sv-canvas" aria-label="Live visit waterfall">
      <PageHeader className="sv-canvas-bar [&>div:first-child]:mr-0" title="Visit waterfall">
        <Badge className="mr-auto max-w-full" title={enteredAt ? formatClockIso(enteredAt) : undefined}>
          <span className="screen-swatch" data-color={screenColor(screenName)} aria-hidden />
          <span className="truncate max-w-52">{screenName}</span>
          <span className="whitespace-nowrap">
            #{visitId} ·{' '}
            <span>
              {isOngoing ? 'Now ' : 'Exit '}
              {formatMsCompact(visitDurationMs)}
            </span>
          </span>
        </Badge>
        {isRecording && (
          <span role="status" className="sr-only">
            Session recording
          </span>
        )}
        <Button
          variant="secondary"
          size="sm"
          shape="pill"
          ref={backRef}
          aria-label="Back to Live charts"
          title="Back to Live charts (Esc)"
          onClick={onCloseTimeline}
        >
          ← Back
        </Button>
        <VisitStepper visitIndex={visitIndex} totalVisits={totalVisits} onStepVisit={onStepVisit} />
        {canExportPerfetto && (
          <>
            <TraceExport
              key={perfetto.exportUrl}
              noticeId={exportNoticeId}
              busy={exportingPerfetto}
              onConfirm={handleExportPerfetto}
            />
            <span id={exportNoticeId} className="sv-timeline-export-notice sr-only">
              {exportNoticeText}
            </span>
          </>
        )}
        <Popover>
          <PopoverTrigger render={<Button variant="outline" shape="pill" size="sm" />}>
            Filters {hasActiveFilters ? '(active)' : ''}
          </PopoverTrigger>
          <PopoverContent align="end" className="sv-query w-96 max-h-[var(--available-height)] overflow-auto">
            <PopoverTitle>Live filters</PopoverTitle>
            {/* Filter Bar */}
            <div className="sv-filters" role="region" aria-label="Timeline filters">
              <div className="sv-kind-chips" role="group" aria-label="Filter by span kind">
                <Button
                  size="sm"
                  shape="pill"
                  variant="outline"
                  type="button"
                  className="sv-kind-chip"
                  aria-pressed={filters.kind === 'all'}
                  onClick={() => onFiltersChange({ ...filters, kind: 'all' })}
                >
                  All
                </Button>
                {FILTERABLE_SPAN_KINDS.map((kind) => {
                  const meta = SPAN_KIND_META[kind];
                  const count = data?.kinds[kind];
                  // Always show core kinds; hide absent minor kinds only when full kind counts are loaded and zero.
                  if (
                    data &&
                    count === undefined &&
                    filters.kind !== kind &&
                    !['lifecycle', 'inflate', 'compose', 'api', 'db', 'image', 'task', 'method'].includes(
                      kind,
                    )
                  ) {
                    return null;
                  }
                  return (
                    <Button
                      size="sm"
                      shape="pill"
                      variant="outline"
                      key={kind}
                      type="button"
                      className="sv-kind-chip"
                      aria-pressed={filters.kind === kind}
                      style={{ '--span-hue': meta.hueVar } as CSSProperties}
                      title={`${meta.label}${count !== undefined ? ` (${count})` : ''}`}
                      onClick={() =>
                        onFiltersChange({ ...filters, kind: filters.kind === kind ? 'all' : kind })
                      }
                    >
                      <span className="sv-kind-swatch" aria-hidden="true" />
                      {meta.code}
                    </Button>
                  );
                })}
              </div>

              <div className="sv-filter-controls">
                <Select
                  value={String(filters.thread)}
                  onValueChange={(next) => {
                    if (next !== null) onFiltersChange({ ...filters, thread: parseThreadSelect(next) });
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Filter by thread">
                    {filters.thread === 'all'
                      ? 'All threads'
                      : typeof filters.thread === 'number'
                        ? 'tid ' + filters.thread
                        : filters.thread + ' only'}
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All threads ({availableThreads.length})</SelectItem>
                    <SelectItem value="main">main only</SelectItem>
                    <SelectItem value="background">Background only</SelectItem>
                    {availableThreads
                      .filter((t): t is number => typeof t === 'number')
                      .map((tid) => (
                        <SelectItem key={tid} value={String(tid)}>
                          tid {tid}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                <Button
                  size="sm"
                  shape="pill"
                  variant="outline"
                  type="button"
                  className="sv-toggle-chip"
                  aria-pressed={filters.thirdPartyOnly}
                  onClick={() => onFiltersChange({ ...filters, thirdPartyOnly: !filters.thirdPartyOnly })}
                >
                  3P only
                </Button>

                <Select
                  value={filters.minDurationMs}
                  onValueChange={(next) => {
                    if (next !== null) onFiltersChange({ ...filters, minDurationMs: next });
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Minimum span duration">
                    ≥ {filters.minDurationMs} ms
                  </SelectTrigger>
                  <SelectContent>
                    {MIN_DURATIONS.map((ms) => (
                      <SelectItem key={ms} value={ms}>
                        ≥ {ms} ms
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  type="search"
                  className="sv-lib-input"
                  aria-label="Filter by library"
                  placeholder="Filter lib…"
                  value={filters.lib}
                  onChange={(e) => onFiltersChange({ ...filters, lib: e.target.value })}
                />

                <label className="sv-check">
                  <Switch
                    checked={filters.includeBackground}
                    onCheckedChange={(includeBackground) =>
                      onFiltersChange({ ...filters, includeBackground })
                    }
                  />
                  <span>During-visit bg</span>
                </label>
                {isRefetching && (
                  <span className="sv-head-meta mono" role="status" aria-live="polite">
                    Updating…
                  </span>
                )}
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </PageHeader>
      {exportPerfettoError && (
        <p className="sv-perfetto-error" role="alert">
          {exportPerfettoError}
        </p>
      )}
      {showApi29FrameMetricsBanner && perfetto.cpuFrames && (
        <div className="sv-notice-strip sv-notice-strip--api29" role="status">
          <span>
            <strong>API {perfetto.apiLevel}:</strong>{' '}
            {hasSdkFrameMetrics
              ? 'FrameMetrics counts jank (no app-vs-system attribution before Android 12). Perfetto explains slow CPU frames over '
              : 'No FrameTimeline or SDK FrameMetrics data for this visit (presentation unknown before Android 12). Perfetto shows slow CPU frames over '}
            {perfetto.cpuFrames.vsyncPeriodEstimated ? 'default' : 'measured'}{' '}
            <strong>{perfetto.cpuFrames.vsyncPeriodMs} ms</strong> vsync.
          </span>
        </div>
      )}
      {notices.length > 0 && (
        <div className="sv-notice-strip" role="status">
          <strong>Notice:</strong> {notices.join(' · ')}
        </div>
      )}
      {status === 'loading' && <p role="status">Loading visit steps…</p>}
      {error && (
        <p role="alert">
          {error}{' '}
          <Button variant="secondary" size="sm" shape="pill" onClick={reload}>
            Retry
          </Button>
        </p>
      )}
      {model && (
        <>
          {spans.length === 0 && <p role="status">{data?.note ?? 'No steps recorded for this selection.'}</p>}
          {(spans.length > 0 || perfetto || (model.detail.methodStats?.rows.length ?? 0) > 0) && (
            <VisitWaterfall
              key={visitId}
              {...model}
              focusId={pageTarget ?? selectedSpanId}
              live={{
                httpById: model.httpById,
                onInspectHttp,
                onOpenInNetwork,
                bodiesAvailable: data?.bodiesAvailable ?? false,
              }}
            />
          )}
          {loadMoreError && <p role="alert">{loadMoreError}</p>}
          {(hasMore || pageCount > 1) && (
            <div className="sv-footer">
              <span>
                {spans.length} of {data?.matchedSpans} steps · page {pageCount}
              </span>
              {hasMore && (
                <Button
                  variant="secondary"
                  size="sm"
                  shape="pill"
                  className="sv-btn-compact"
                  disabled={loadingMore || isRefetching}
                  onClick={async () => {
                    const id = await loadMore();
                    if (id !== null) setPageTarget(id);
                  }}
                >
                  {loadingMore ? 'Loading…' : 'Load next 100'}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
