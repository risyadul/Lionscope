import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  DEFAULT_PERFETTO_EXPORT_NOTICE,
  formatTruncatedSections,
  isSafeExportUrl,
} from '../../lib/perfettoTimeline.ts';
import { screenColor } from '../../lib/screens.ts';
import {
  buildTimelineLayout,
  DEFAULT_TIMELINE_FILTERS,
  FILTERABLE_SPAN_KINDS,
  formatClockIso,
  formatMsCompact,
  shortLibraryName,
  SPAN_KIND_META,
  spanHueVar,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type ThreadFilterValue,
  type TimelineFilters,
  type TimelineSpanItem,
} from '../../lib/screenVisits.ts';
import type { VisitTimelineState } from '../../hooks/useScreenVisits.ts';
import { usePftraceExport } from '../../hooks/usePftraceExport.ts';
import { Select } from '../ui/Select.tsx';
import {
  PerfettoTimelineLegend,
  PerfettoTimelineStrips,
  type PerfettoSelectedMarker,
} from './PerfettoTimelineStrips.tsx';

interface Props {
  visit: ScreenVisitListItem | null;
  summary: ScreenVisitSummaryResponse | null;
  timelineState: VisitTimelineState;
  filters: TimelineFilters;
  onFiltersChange: (next: TimelineFilters) => void;
  selectedSpanId: number | null;
  onSelectSpan: (spanId: number) => void;
  /** Optional ref holding a span ID to focus once rendered (e.g. after returning from contextual HTTP detail). */
  pendingFocusSpanRef?: RefObject<number | null>;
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

function httpStatusClass(status: number | null, error?: unknown): string {
  if (error || (status !== null && status >= 500)) return 'sv-http-status--err';
  if (status !== null && status >= 400) return 'sv-http-status--warn';
  return 'sv-http-status--ok';
}

/**
 * Option A Wide Span Timeline (ADR 0005):
 * Replaces the live Profiler charts canvas reversibly (`← Live charts` / `Esc`) while session recording continues.
 * Combines multi-thread Gantt swimlanes on top with a synchronized indented span table and keyset paging below.
 */
export function VisitTimelineCanvas({
  visit,
  summary,
  timelineState,
  filters,
  onFiltersChange,
  selectedSpanId,
  onSelectSpan,
  pendingFocusSpanRef,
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
  const ganttRef = useRef<HTMLDivElement>(null);
  const tableBodyRef = useRef<HTMLTableSectionElement>(null);
  const pendingLoadMoreFocusRef = useRef<number | null>(null);
  const [markerState, setMarkerState] = useState<{
    scope: string;
    marker: PerfettoSelectedMarker;
  } | null>(null);

  const screenName =
    data?.visit.screen.name ?? summary?.visit.screenName ?? visit?.screen.name ?? 'Screen visit';
  const visitId = data?.visit.id ?? summary?.visit.id ?? visit?.id ?? null;
  const isOngoing = data?.visit.ongoing ?? summary?.visit.ongoing ?? visit?.ongoing ?? false;
  const visitDurationMs = data?.visit.durationMs ?? summary?.visit.durationMs ?? visit?.durationMs ?? null;
  const enteredAt = data?.visit.enteredAt ?? summary?.visit.enteredAt ?? visit?.enteredAt ?? '';
  const timeToReadyMs = summary?.timeToReady.ms ?? visit?.timeToReadyMs ?? null;
  const perfetto = data?.perfetto;
  const markerScope = `${visitId ?? 'none'}|${perfetto?.captureId ?? 'none'}`;
  const selectedPerfettoMarker = markerState?.scope === markerScope ? markerState.marker : null;
  const setSelectedPerfettoMarker = (marker: PerfettoSelectedMarker | null) => {
    setMarkerState(marker ? { scope: markerScope, marker } : null);
  };

  const layout = useMemo(() => buildTimelineLayout(spans, visitDurationMs), [spans, visitDurationMs]);
  const showEndMarker = visitDurationMs !== null && visitDurationMs > 0;
  const exitPct = Math.min(100, (layout.visitDurationMs / layout.axisDurationMs) * 100);
  const readyPct =
    timeToReadyMs !== null && timeToReadyMs >= 0 && timeToReadyMs <= layout.axisDurationMs
      ? (timeToReadyMs / layout.axisDurationMs) * 100
      : null;

  // Ordered Gantt bars for roving tabindex and arrow-key navigation across swimlanes.
  const ganttSpanOrder = useMemo(() => {
    const ids: number[] = [];
    for (const lane of layout.swimlanes) {
      for (let rowIdx = 0; rowIdx < lane.rowCount; rowIdx++) {
        for (const item of lane.placed) {
          if (item.row === rowIdx) ids.push(item.span.id);
        }
      }
    }
    return ids;
  }, [layout.swimlanes]);
  const activeGanttTabId =
    selectedSpanId !== null && ganttSpanOrder.includes(selectedSpanId)
      ? selectedSpanId
      : (ganttSpanOrder[0] ?? null);

  // Move focus to the requested span row once committed (either after Load next or returning from HTTP detail).
  useEffect(() => {
    const loadMoreTarget = pendingLoadMoreFocusRef.current;
    const returnTarget = pendingFocusSpanRef?.current ?? null;
    const targetId = loadMoreTarget ?? returnTarget;
    if (targetId === null) return;
    const btn = tableBodyRef.current?.querySelector<HTMLButtonElement>(
      `button[data-span-row-id="${targetId}"]`,
    );
    if (!btn) return;
    btn.focus();
    if (loadMoreTarget === targetId) {
      pendingLoadMoreFocusRef.current = null;
    }
    if (pendingFocusSpanRef && returnTarget === targetId) {
      pendingFocusSpanRef.current = null;
    }
  }, [spans, pendingFocusSpanRef]);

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

  const handleLoadMore = async () => {
    const firstNewId = await loadMore();
    if (firstNewId !== null) {
      const btn = tableBodyRef.current?.querySelector<HTMLButtonElement>(
        `button[data-span-row-id="${firstNewId}"]`,
      );
      if (btn) {
        btn.focus();
      } else {
        pendingLoadMoreFocusRef.current = firstNewId;
      }
    }
  };

  const handleGanttBarKeyDown = (event: KeyboardEvent<HTMLButtonElement>, spanId: number) => {
    const idx = ganttSpanOrder.indexOf(spanId);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIdx = Math.min(ganttSpanOrder.length - 1, idx + 1);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIdx = Math.max(0, idx - 1);
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = ganttSpanOrder.length - 1;
    }
    if (nextIdx === null || nextIdx === idx) return;
    const nextId = ganttSpanOrder[nextIdx];
    if (nextId === undefined) return;
    event.preventDefault();
    onSelectSpan(nextId);
    ganttRef.current?.querySelector<HTMLButtonElement>(`button[data-gantt-span-id="${nextId}"]`)?.focus();
  };

  const handleTableKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = Math.min(layout.orderedRows.length - 1, index + 1);
    else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - 1);
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = layout.orderedRows.length - 1;
    if (nextIndex === null || nextIndex === index) return;
    const nextItem = layout.orderedRows[nextIndex];
    if (!nextItem) return;
    event.preventDefault();
    onSelectSpan(nextItem.span.id);
    const btn = tableBodyRef.current?.querySelector<HTMLButtonElement>(
      `button[data-span-row-id="${nextItem.span.id}"]`,
    );
    btn?.focus();
  };

  const availableThreads = data?.threads ?? [];
  const totalSpans = data?.totalSpans ?? spans.length;
  const matchedSpans = data?.matchedSpans ?? spans.length;

  return (
    <section className="sv-canvas" aria-label="Visit span timeline">
      {/* Context Bar */}
      <header className="sv-canvas-bar">
        <button type="button" className="btn sv-btn-compact" onClick={onCloseTimeline}>
          ← Live charts <span className="mono sv-head-meta">Esc</span>
        </button>

        <div className="sv-canvas-title">
          <span className="screen-swatch" data-color={screenColor(screenName)} aria-hidden="true" />
          <span>{screenName}</span>
          {visitId !== null && <span className="sv-tag mono">Visit #{visitId}</span>}
          <span className="sv-canvas-meta mono">
            {formatMsCompact(visitDurationMs)}
            {enteredAt ? ` · ${formatClockIso(enteredAt)}` : ''}
          </span>
        </div>

        <div className="sv-canvas-right">
          {perfetto !== undefined && (
            <>
              <span
                className={`sv-tag ${perfetto.jankSource === 'frame_timeline' ? 'sv-tag--startup' : 'sv-tag--3p'}`}
              >
                Perfetto · API {perfetto.apiLevel}
                {perfetto.jankSource !== 'frame_timeline' ? ' (CPU frames)' : ''}
              </span>
              {perfetto.approximate && <span className="sv-tag sv-tag--approx">Approx</span>}
              {perfetto.truncated && <span className="sv-tag sv-tag--3p">Truncated</span>}
              {canExportPerfetto && (
                <button
                  type="button"
                  className="btn sv-btn-compact sv-export-btn"
                  aria-describedby={exportNoticeId}
                  aria-busy={exportingPerfetto || undefined}
                  disabled={exportingPerfetto}
                  onClick={handleExportPerfetto}
                >
                  {exportingPerfetto ? 'Exporting…' : '↓ Export .pftrace'}
                </button>
              )}
            </>
          )}
          {totalVisits > 1 && visitIndex >= 0 && (
            <div className="sv-stepper" aria-label="Step between visits">
              <button
                type="button"
                className="btn sv-btn-icon"
                aria-label="Newer visit"
                disabled={visitIndex <= 0}
                onClick={() => onStepVisit(-1)}
              >
                ‹
              </button>
              <span className="sv-step-pos mono">
                {visitIndex + 1} / {totalVisits}
              </span>
              <button
                type="button"
                className="btn sv-btn-icon"
                aria-label="Older visit"
                disabled={visitIndex < 0 || visitIndex >= totalVisits - 1}
                onClick={() => onStepVisit(1)}
              >
                ›
              </button>
            </div>
          )}
          {isRecording && (
            <span className="sv-recording-badge" role="status">
              <span className="sv-recording-dot" aria-hidden="true" />
              Session recording
            </span>
          )}
        </div>
        {canExportPerfetto && (
          <div className="sv-timeline-export-meta">
            <p id={exportNoticeId} className="sv-timeline-export-notice">
              {exportNoticeText}
            </p>
            {exportPerfettoError && (
              <p className="sv-perfetto-error sv-timeline-export-error" role="alert">
                {exportPerfettoError}
              </p>
            )}
          </div>
        )}
      </header>

      {/* Filter Bar */}
      <div className="sv-filters" role="region" aria-label="Timeline filters">
        <div className="sv-kind-chips" role="group" aria-label="Filter by span kind">
          <button
            type="button"
            className="sv-kind-chip"
            aria-pressed={filters.kind === 'all'}
            onClick={() => onFiltersChange({ ...filters, kind: 'all' })}
          >
            All
          </button>
          {FILTERABLE_SPAN_KINDS.map((kind) => {
            const meta = SPAN_KIND_META[kind];
            const count = data?.kinds[kind];
            // Always show core kinds; hide absent minor kinds only when full kind counts are loaded and zero.
            if (
              data &&
              count === undefined &&
              filters.kind !== kind &&
              !['lifecycle', 'inflate', 'compose', 'api', 'db', 'image', 'task', 'method'].includes(kind)
            ) {
              return null;
            }
            return (
              <button
                key={kind}
                type="button"
                className="sv-kind-chip"
                aria-pressed={filters.kind === kind}
                style={{ '--span-hue': meta.hueVar } as CSSProperties}
                title={`${meta.label}${count !== undefined ? ` (${count})` : ''}`}
                onClick={() => onFiltersChange({ ...filters, kind: filters.kind === kind ? 'all' : kind })}
              >
                <span className="sv-kind-swatch" aria-hidden="true" />
                {meta.code}
              </button>
            );
          })}
        </div>

        <div className="sv-filter-controls">
          <Select
            aria-label="Filter by thread"
            value={String(filters.thread)}
            onChange={(e) => onFiltersChange({ ...filters, thread: parseThreadSelect(e.target.value) })}
          >
            <option value="all">
              All threads{availableThreads.length > 0 ? ` (${availableThreads.length})` : ''}
            </option>
            <option value="main">main only</option>
            <option value="background">Background only</option>
            {availableThreads
              .filter((t): t is number => typeof t === 'number')
              .map((tid) => (
                <option key={tid} value={String(tid)}>
                  tid {tid}
                </option>
              ))}
          </Select>

          <button
            type="button"
            className="sv-toggle-chip"
            aria-pressed={filters.thirdPartyOnly}
            onClick={() => onFiltersChange({ ...filters, thirdPartyOnly: !filters.thirdPartyOnly })}
          >
            3P only
          </button>

          <Select
            aria-label="Minimum span duration"
            value={String(filters.minDurationMs)}
            onChange={(e) => onFiltersChange({ ...filters, minDurationMs: Number(e.target.value) })}
          >
            {MIN_DURATIONS.map((ms) => (
              <option key={ms} value={String(ms)}>
                ≥ {ms} ms
              </option>
            ))}
          </Select>

          <input
            type="search"
            className="sv-lib-input"
            aria-label="Filter by library"
            placeholder="Filter lib…"
            value={filters.lib}
            onChange={(e) => onFiltersChange({ ...filters, lib: e.target.value })}
          />

          <label className="sv-check">
            <input
              type="checkbox"
              checked={filters.includeBackground}
              onChange={(e) => onFiltersChange({ ...filters, includeBackground: e.target.checked })}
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

      {/* Body states: loading / error / legacy-empty / filtered-empty / populated */}
      {status === 'loading' && spans.length === 0 ? (
        <div className="sv-body">
          <div className="sv-loading" role="status" aria-live="polite">
            <div className="sv-loading-row">
              <span className="sv-spinner" aria-hidden="true" />
              <span>Loading spans for {visitId !== null ? `Visit #${visitId}` : 'visit'}…</span>
            </div>
            <div className="sv-skel" style={{ width: '100%', height: '32px' }} />
            <div className="sv-skel" style={{ width: '84%', height: '32px' }} />
            <div className="sv-skel" style={{ width: '68%', height: '32px' }} />
          </div>
        </div>
      ) : status === 'error' && spans.length === 0 ? (
        <div className="sv-body">
          <div className="sv-state-panel" data-tone="critical" role="alert">
            <p className="sv-state-title">Could not load span timeline</p>
            <p>{error ?? 'The server did not return spans for this visit.'}</p>
            <div className="sv-state-actions">
              <button type="button" className="btn sv-btn-compact" onClick={reload}>
                Retry
              </button>
              <button type="button" className="btn sv-btn-compact" onClick={onCloseTimeline}>
                Back to live charts
              </button>
            </div>
          </div>
        </div>
      ) : totalSpans === 0 ? (
        <div className="sv-body">
          <div className="sv-state-panel">
            <p className="sv-state-title">
              {data?.note
                ? `No protocol 16 spans for Visit #${visitId ?? ''}`
                : 'No spans recorded for this visit'}
            </p>
            <p>
              {data?.note ??
                'This visit finished without emitting any protocol 16 spans. Ensure the Lionscope Gradle plugin is applied to the debug build.'}
            </p>
            <div className="sv-state-actions">
              <button type="button" className="btn sv-btn-compact" onClick={onCloseTimeline}>
                Back to Summary &amp; live charts
              </button>
            </div>
          </div>
        </div>
      ) : spans.length === 0 ? (
        <div className="sv-body">
          <div className="sv-state-panel">
            <p className="sv-state-title">No spans match these filters</p>
            <p>
              {totalSpans} {totalSpans === 1 ? 'span was' : 'spans were'} recorded for this visit, but none
              matched the active filters.
            </p>
            {hasActiveFilters && (
              <div className="sv-state-actions">
                <button
                  type="button"
                  className="btn sv-btn-compact"
                  onClick={() => onFiltersChange(DEFAULT_TIMELINE_FILTERS)}
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Multi-thread Gantt swimlanes */}
          <div ref={ganttRef} className="sv-gantt-scroll" role="region" aria-label="Thread swimlanes">
            <div className="sv-gantt-grid">
              <div className="sv-ruler-row">
                <div className="sv-ruler-gutter">{perfetto ? 'Track / Thread' : 'Thread / Nesting'}</div>
                <div className="sv-ruler-axis mono">
                  {layout.ticksMs.map((ms) => (
                    <span
                      key={ms}
                      className="sv-tick"
                      style={{ left: `${((ms / layout.axisDurationMs) * 100).toFixed(2)}%` }}
                    >
                      {ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`}
                    </span>
                  ))}
                  {readyPct !== null && (
                    <span
                      className="sv-marker-pill sv-marker-pill--ready"
                      style={{ left: `${readyPct.toFixed(2)}%` }}
                    >
                      Ready {formatMsCompact(timeToReadyMs)}
                    </span>
                  )}
                  {showEndMarker && (
                    <span
                      className={`sv-marker-pill ${isOngoing ? 'sv-marker-pill--now' : 'sv-marker-pill--exit'}`}
                      style={{ left: `${exitPct.toFixed(2)}%` }}
                    >
                      {isOngoing
                        ? `Now ${formatMsCompact(layout.visitDurationMs)}`
                        : `Exit ${formatMsCompact(layout.visitDurationMs)}`}
                    </span>
                  )}
                </div>
              </div>

              {perfetto !== undefined && (
                <PerfettoTimelineStrips
                  perfetto={perfetto}
                  axisDurationMs={layout.axisDurationMs}
                  ticksMs={layout.ticksMs}
                  readyPct={readyPct}
                  exitPct={exitPct}
                  showEndMarker={showEndMarker}
                  selectedMarker={selectedPerfettoMarker}
                  onSelectMarker={setSelectedPerfettoMarker}
                />
              )}

              {layout.swimlanes.map((lane) => (
                <div
                  key={String(lane.thread)}
                  className="sv-swimlane"
                  data-main={lane.isMain || undefined}
                  data-approx={lane.isApproxOnly || undefined}
                >
                  <div className="sv-thread-meta">
                    <div className="sv-thread-head">
                      <span className="sv-thread-name mono">{lane.label}</span>
                      {lane.isMain && <span className="sv-tag sv-tag--main">MAIN</span>}
                    </div>
                    <span className="sv-thread-sub">{lane.subtitle}</span>
                  </div>
                  <div className="sv-track-area">
                    {layout.ticksMs.map((ms) => (
                      <span
                        key={ms}
                        className="sv-guide"
                        style={{ left: `${((ms / layout.axisDurationMs) * 100).toFixed(2)}%` }}
                      />
                    ))}
                    {readyPct !== null && (
                      <span
                        className="sv-guide sv-guide--ready"
                        style={{ left: `${readyPct.toFixed(2)}%` }}
                        title={`Time to ready: ${formatMsCompact(timeToReadyMs)}`}
                      />
                    )}
                    {showEndMarker && (
                      <span
                        className="sv-guide sv-guide--exit"
                        style={{ left: `${exitPct.toFixed(2)}%` }}
                        title={
                          isOngoing
                            ? `Ongoing visit elapsed: ${formatMsCompact(layout.visitDurationMs)}`
                            : `Visit exit: ${formatMsCompact(layout.visitDurationMs)}`
                        }
                      />
                    )}

                    {Array.from({ length: lane.rowCount }, (_, rowIdx) => {
                      const rowItems = lane.placed.filter((p) => p.row === rowIdx);
                      if (rowItems.length === 0) return null;
                      return (
                        <div className="sv-depth-row" key={rowIdx}>
                          {rowItems.map(({ span, startMs, durMs }) => {
                            const leftPct = (startMs / layout.axisDurationMs) * 100;
                            const widthPct = Math.min(
                              100 - leftPct,
                              Math.max(2.0, (durMs / layout.axisDurationMs) * 100),
                            );
                            const meta = SPAN_KIND_META[span.kind];
                            const isSelected = span.id === selectedSpanId;
                            const showName = widthPct >= 7;
                            const showDur = widthPct >= 14.5;
                            return (
                              <button
                                key={span.seqId}
                                type="button"
                                className="sv-span-bar"
                                data-gantt-span-id={span.id}
                                tabIndex={span.id === activeGanttTabId ? 0 : -1}
                                aria-pressed={isSelected}
                                data-approx={span.attribution === 'during_visit' || undefined}
                                data-carried={span.carriedOver || undefined}
                                style={
                                  {
                                    left: `${leftPct.toFixed(2)}%`,
                                    width: `${widthPct.toFixed(2)}%`,
                                    '--span-hue': spanHueVar(span),
                                  } as CSSProperties
                                }
                                title={`${span.name} · ${formatMsCompact(span.durationMs)} · ${span.lib}`}
                                onClick={() => onSelectSpan(span.id)}
                                onKeyDown={(e) => handleGanttBarKeyDown(e, span.id)}
                              >
                                <span className="sv-span-code">{meta.code}</span>
                                {showName && <span className="sv-span-name mono">{span.name}</span>}
                                {span.carriedOver && <span className="sv-tag sv-tag--3p">→</span>}
                                {showDur && (
                                  <span className="sv-span-dur mono">{formatMsCompact(span.durationMs)}</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {perfetto !== undefined && (
            <PerfettoTimelineLegend
              perfetto={perfetto}
              selectedMarker={selectedPerfettoMarker}
              onClearMarker={() => setSelectedPerfettoMarker(null)}
            />
          )}

          {/* Synchronized Indented Span Table */}
          <div className="sv-table-wrap" role="region" aria-label="Span list">
            <table className="sv-table">
              <thead>
                <tr>
                  <th scope="col">Span</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Thread</th>
                  <th scope="col">Library</th>
                  <th scope="col" data-col="flags">
                    Flags
                  </th>
                  <th scope="col" data-col="start" data-num>
                    Start
                  </th>
                  <th scope="col" data-col="dur" data-num>
                    Dur
                  </th>
                  <th scope="col" data-col="self" data-num>
                    Self
                  </th>
                </tr>
              </thead>
              <tbody ref={tableBodyRef}>
                {layout.orderedRows.map(({ span, depth }, index) => (
                  <SpanTableRow
                    key={span.seqId}
                    span={span}
                    depth={depth}
                    selected={span.id === selectedSpanId}
                    onSelect={() => onSelectSpan(span.id)}
                    onKeyDown={(e) => handleTableKeyDown(e, index)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Legend + Keyset Paging Footer */}
      <footer className="sv-footer">
        <div className="sv-legend mono">
          <span>Dashed = unlinked during visit (approx)</span>
          <span>·</span>
          <span>Open right edge → carried over</span>
        </div>

        <div className="sv-paging mono">
          {loadMoreError && (
            <span style={{ color: 'var(--log-e)' }} role="alert">
              {loadMoreError}
            </span>
          )}
          <span>
            Loaded <strong>{spans.length}</strong> of <strong>{matchedSpans}</strong>
            {matchedSpans !== totalSpans ? ` (${totalSpans} total)` : ''} spans (page {pageCount})
          </span>
          {hasMore && (
            <button
              type="button"
              className="btn sv-btn-compact"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? 'Loading…' : `Load next ${data?.limit ?? 100}`}
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}

function SpanTableRow({
  span,
  depth,
  selected,
  onSelect,
  onKeyDown,
}: {
  span: TimelineSpanItem;
  depth: number;
  selected: boolean;
  onSelect: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLTableSectionElement>) => void;
}) {
  const meta = SPAN_KIND_META[span.kind];
  const hue = spanHueVar(span);
  return (
    <tr
      data-selected={selected || undefined}
      style={{ '--depth': depth, '--span-hue': hue } as CSSProperties}
      onClick={onSelect}
    >
      <td>
        <button
          type="button"
          className="sv-row-btn"
          data-span-row-id={span.id}
          aria-pressed={selected}
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
              onKeyDown(e as unknown as KeyboardEvent<HTMLTableSectionElement>);
            }
          }}
        >
          {depth > 0 && (
            <span className="sv-tree-branch" aria-hidden="true">
              └
            </span>
          )}
          <span
            className="sv-kind-swatch"
            style={{ '--span-hue': hue } as CSSProperties}
            aria-hidden="true"
          />
          <span className="sv-row-btn-name mono">{span.name}</span>
        </button>
      </td>
      <td className="mono">{meta.code}</td>
      <td className="mono">
        {span.thread === 'main' ? <span className="sv-tag sv-tag--main">main</span> : `tid ${span.thread}`}
      </td>
      <td className="mono">
        {shortLibraryName(span.lib)}
        {span.thirdParty && (
          <>
            {' '}
            <span className="sv-tag sv-tag--3p">3P</span>
          </>
        )}
      </td>
      <td data-col="flags">
        <span className="sv-table-flags">
          {span.startup && <span className="sv-tag sv-tag--startup">STARTUP</span>}
          {span.carriedOver && <span className="sv-tag sv-tag--3p">CARRIED</span>}
          {span.attribution === 'during_visit' && <span className="sv-tag sv-tag--approx">APPROX</span>}
          {span.http && (
            <span className={`sv-http-status ${httpStatusClass(span.http.status, span.http.error)}`}>
              {span.http.status ?? (span.http.error ? 'ERR' : '…')}
            </span>
          )}
        </span>
      </td>
      <td className="mono" data-col="start" data-num>
        +{formatMsCompact(span.startOffsetMs)}
      </td>
      <td className="mono" data-col="dur" data-num>
        <strong>{formatMsCompact(span.durationMs)}</strong>
      </td>
      <td className="mono" data-col="self" data-num>
        {formatMsCompact(span.selfMs)}
      </td>
    </tr>
  );
}
