import { useCallback, useId, useMemo, useState, type CSSProperties } from 'react';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { Tabs } from '@base-ui/react/tabs';
import { AlertTriangle, Download, Info, Layers, RotateCcw } from 'lucide-react';
import type { ReportHttpSummary } from '@lionscope/protocol/report';
import {
  buildLeftHeavyFlameGraph,
  buildTimeOrderFlameLayout,
  selectFlameThreads,
  type FlameLayoutNode,
  type FlameSymbolRow,
} from '../../lib/flameGraph.ts';
import { DEFAULT_PERFETTO_EXPORT_NOTICE, isSafeExportUrl } from '../../lib/perfettoTimeline.ts';
import { screenColor } from '../../lib/screens.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  FILTERABLE_SPAN_KINDS,
  formatClockIso,
  formatMsCompact,
  SPAN_KIND_META,
  type TimelineFilters,
} from '../../lib/screenVisits.ts';
import { resolveCompactMethodStats, type VisitFlameState } from '../../lib/visitDataAdapter.ts';
import { usePftraceExport } from '../../hooks/usePftraceExport.ts';
import { Segmented, type SegmentedOption } from '../ui/Segmented.tsx';
import { Select } from '../ui/Select.tsx';
import { FlameCanvas } from './FlameCanvas.tsx';
import { FlameSpanTable, FlameSymbolTable, MethodStatsTable } from './FlameTables.tsx';
import '../screens/screenVisits.css';
import './flameView.css';

export type FlameViewMode = 'time-order' | 'left-heavy' | 'side-by-side';
export type FlameTableTab = 'symbols' | 'spans' | 'methods';

const VIEW_MODE_OPTIONS: readonly SegmentedOption<FlameViewMode>[] = [
  { value: 'time-order', label: 'Time Order', title: 'Chronological span stack along the visit axis' },
  { value: 'left-heavy', label: 'Left-Heavy', title: 'Aggregated call trie sorted widest-first' },
  { value: 'side-by-side', label: 'Side-by-Side', title: 'Synchronized Time Order and Left-Heavy views' },
];

const MIN_DURATIONS = [0, 1, 5, 16, 50];

function parseFlameThread(raw: string): 'main' | number {
  if (raw === 'main') return 'main';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 'main';
}

export interface FlameViewProps {
  flameState: VisitFlameState;
  filters: TimelineFilters;
  onFiltersChange: (next: TimelineFilters) => void;
  selectedSpanId: number | null;
  onSelectSpan: (spanId: number | null) => void;
  initialViewMode?: FlameViewMode;
  isRecording?: boolean;
  onClose?: () => void;
  onExportPerfetto?: (url: string, captureId: string) => void | Promise<void>;
}

/**
 * Shared Time Order + Left-Heavy + Side-by-Side Flame View (#138).
 * Works identically across live `/api/screens/visits/:id/flame` data and offline `ReportSnapshotV1`.
 * Live-only actions (`Export .pftrace`) are automatically hidden when inspecting offline snapshots.
 */
export function FlameView({
  flameState,
  filters,
  onFiltersChange,
  selectedSpanId,
  onSelectSpan,
  initialViewMode = 'left-heavy',
  isRecording = false,
  onClose,
  onExportPerfetto,
}: FlameViewProps) {
  const { status, data, filteredSpans, spans, totalSpans, partialLabel, capabilities, error, reload } =
    flameState;

  const [viewMode, setViewMode] = useState<FlameViewMode>(initialViewMode);
  const [requestedThread, setRequestedThread] = useState<'main' | number>('main');
  const [selectedLeftNodeId, setSelectedLeftNodeId] = useState<string | null>(null);
  const [tableTab, setTableTab] = useState<FlameTableTab>(
    initialViewMode === 'time-order' ? 'spans' : 'symbols',
  );

  const availableThreads = useMemo(() => {
    const all = selectFlameThreads(filteredSpans, data?.threads ?? []);
    return filters.thread === 'background' ? all.filter((t) => t !== 'main') : all;
  }, [filteredSpans, data?.threads, filters.thread]);

  const activeThread: 'main' | number = useMemo(() => {
    if (typeof filters.thread === 'number') return filters.thread;
    if (filters.thread === 'main') return 'main';
    if (filters.thread === 'background') {
      if (requestedThread !== 'main' && availableThreads.includes(requestedThread)) {
        return requestedThread;
      }
      return availableThreads[0] ?? 'main';
    }
    if (availableThreads.includes(requestedThread)) return requestedThread;
    if (availableThreads.includes('main')) return 'main';
    return availableThreads[0] ?? 'main';
  }, [filters.thread, availableThreads, requestedThread]);

  const handleClearFilters = useCallback(() => {
    setRequestedThread('main');
    onFiltersChange(DEFAULT_TIMELINE_FILTERS);
  }, [onFiltersChange]);

  const httpById = useMemo(() => {
    const map = new Map<number, ReportHttpSummary>();
    for (const item of data?.http ?? []) {
      map.set(item.id, item);
    }
    return map;
  }, [data?.http]);

  const emptyTables = useMemo(() => ({ labels: [], libraries: [] }), []);
  const tables = data?.tables ?? emptyTables;

  const leftHeavy = useMemo(
    () => buildLeftHeavyFlameGraph(filteredSpans, tables, { thread: activeThread, httpById }),
    [filteredSpans, tables, activeThread, httpById],
  );

  const timeOrderLayout = useMemo(
    () =>
      buildTimeOrderFlameLayout(filteredSpans, tables, {
        thread: activeThread,
        visitDurationMs: data?.visit.durationMs ?? null,
        enterMonoNs: data?.visit.enterMonoNs ?? null,
        httpById,
      }),
    [filteredSpans, tables, activeThread, data?.visit.durationMs, data?.visit.enterMonoNs, httpById],
  );

  const resolvedMethodStats = useMemo(
    () => resolveCompactMethodStats(data?.methodStats, tables),
    [data?.methodStats, tables],
  );

  const unparentedMainApiIds = useMemo(
    () => new Set<number>(leftHeavy.unparentedMainApi.keys()),
    [leftHeavy.unparentedMainApi],
  );

  // Synced selection between Time Order canvas, Left-Heavy canvas, and tables.
  const effectiveLeftNodeId = useMemo(() => {
    if (selectedLeftNodeId !== null && leftHeavy.layout.nodesById.has(selectedLeftNodeId)) {
      const node = leftHeavy.layout.nodesById.get(selectedLeftNodeId)!;
      if (selectedSpanId === null || node.synthetic || node.spanIds.includes(selectedSpanId)) {
        return selectedLeftNodeId;
      }
    }
    if (selectedSpanId !== null) {
      return leftHeavy.layout.nodeIdBySpanId.get(selectedSpanId) ?? null;
    }
    return null;
  }, [selectedLeftNodeId, leftHeavy.layout, selectedSpanId]);

  const effectiveTimeNodeId = useMemo(
    () => (selectedSpanId !== null ? (timeOrderLayout.nodeIdBySpanId.get(selectedSpanId) ?? null) : null),
    [selectedSpanId, timeOrderLayout.nodeIdBySpanId],
  );

  const highlightedSymbolKey = useMemo(() => {
    if (effectiveLeftNodeId !== null) {
      const node = leftHeavy.layout.nodesById.get(effectiveLeftNodeId);
      if (node && !node.synthetic) return node.symbolKey;
    }
    if (effectiveTimeNodeId !== null) {
      const node = timeOrderLayout.nodesById.get(effectiveTimeNodeId);
      if (node && !node.synthetic) return node.symbolKey;
    }
    return null;
  }, [effectiveLeftNodeId, effectiveTimeNodeId, leftHeavy.layout.nodesById, timeOrderLayout.nodesById]);

  const handleSelectLeftNode = useCallback(
    (node: FlameLayoutNode | null) => {
      setSelectedLeftNodeId(node?.id ?? null);
      onSelectSpan(node?.primarySpanId ?? null);
    },
    [onSelectSpan],
  );

  const handleSelectTimeNode = useCallback(
    (node: FlameLayoutNode | null) => {
      if (node === null) {
        setSelectedLeftNodeId(null);
        onSelectSpan(null);
        return;
      }
      const spanId = node.primarySpanId;
      setSelectedLeftNodeId(spanId !== null ? (leftHeavy.layout.nodeIdBySpanId.get(spanId) ?? null) : null);
      onSelectSpan(spanId);
    },
    [leftHeavy.layout.nodeIdBySpanId, onSelectSpan],
  );

  const handleSelectSymbolRow = useCallback(
    (row: FlameSymbolRow) => {
      setSelectedLeftNodeId(row.nodeIds[0] ?? null);
      onSelectSpan(row.primarySpanId);
    },
    [onSelectSpan],
  );

  const handleSelectSpanFromTable = useCallback(
    (spanId: number) => {
      setSelectedLeftNodeId(leftHeavy.layout.nodeIdBySpanId.get(spanId) ?? null);
      onSelectSpan(spanId);
    },
    [leftHeavy.layout.nodeIdBySpanId, onSelectSpan],
  );

  const handleViewModeChange = useCallback(
    (next: FlameViewMode) => {
      setViewMode(next);
      if (next === 'time-order' && tableTab === 'symbols') setTableTab('spans');
      if (next === 'left-heavy' && tableTab === 'spans') setTableTab('symbols');
    },
    [tableTab],
  );

  // Live-only Perfetto export (strictly hidden in offline snapshot mode).
  const perfetto = data?.perfetto;
  const exportNoticeId = useId();
  const exportUrl = capabilities.canExportPerfetto ? perfetto?.exportUrl : undefined;
  const canExportPerfetto =
    !capabilities.isOffline && capabilities.canExportPerfetto && isSafeExportUrl(exportUrl);
  const {
    exporting: exportingPerfetto,
    error: exportPerfettoError,
    exportTrace,
  } = usePftraceExport({
    resetKey: exportUrl ?? null,
    onExport: onExportPerfetto,
  });

  const handleExportPerfetto = () => {
    if (!canExportPerfetto || !exportUrl || !perfetto || exportingPerfetto) return;
    void exportTrace(exportUrl, perfetto.captureId);
  };

  const hasActiveFilters =
    filters.kind !== 'all' ||
    filters.thread !== 'all' ||
    filters.thirdPartyOnly ||
    filters.minDurationMs > 0 ||
    filters.lib.trim().length > 0 ||
    !filters.includeBackground;

  const screenName = data?.visit.screen.name ?? 'Screen visit';
  const visitId = data?.visit.id ?? null;
  const visitDurationMs = data?.visit.durationMs ?? null;
  const enteredAt = data?.visit.enteredAt ?? '';

  const notices: string[] = [];
  if (partialLabel) notices.push(partialLabel);
  if (data && !data.dbLabelsAvailable && data.dbLabelsNote) {
    notices.push(data.dbLabelsNote);
  }
  if (leftHeavy.elidedTotalNs > 0n) {
    notices.push(
      `${formatMsCompact(leftHeavy.elidedTotalMs)} attributed to unshown / cross-visit / filtered children`,
    );
  }
  if (leftHeavy.unresolvedSymbolCount > 0) {
    notices.push(
      `${leftHeavy.unresolvedSymbolCount} unresolved method ${leftHeavy.unresolvedSymbolCount === 1 ? 'label' : 'labels'} (#<id>, hatched)`,
    );
  }

  return (
    <CSPProvider disableStyleElements>
      <section className="sv-canvas fl-view" aria-label="Visit flame view">
        {/* Header Bar */}
        <header className="sv-canvas-bar fl-header">
          <div className="fl-header-left">
            {onClose && (
              <button type="button" className="btn sv-btn-compact" onClick={onClose}>
                ← Back
              </button>
            )}
            <div className="sv-canvas-title">
              <span className="screen-swatch" data-color={screenColor(screenName)} aria-hidden="true" />
              <span>{screenName}</span>
              {visitId !== null && <span className="sv-tag mono">Visit #{visitId}</span>}
              {capabilities.isOffline && <span className="sv-tag sv-tag--approx">Offline snapshot</span>}
              {partialLabel && (
                <span className="sv-tag sv-tag--3p" role="status" title="Visit span payload was capped">
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>{partialLabel}</span>
                </span>
              )}
              <span className="sv-canvas-meta mono">
                {formatMsCompact(visitDurationMs)}
                {enteredAt ? ` · ${formatClockIso(enteredAt)}` : ''}
              </span>
            </div>
          </div>

          <div className="fl-header-right">
            <Segmented
              options={VIEW_MODE_OPTIONS}
              value={viewMode}
              onChange={handleViewModeChange}
              label="Flame visualization mode"
            />

            {canExportPerfetto && (
              <button
                type="button"
                className="btn sv-btn-compact sv-export-btn"
                aria-describedby={exportNoticeId}
                aria-busy={exportingPerfetto || undefined}
                disabled={exportingPerfetto}
                onClick={handleExportPerfetto}
              >
                <Download size={13} aria-hidden="true" />
                <span>{exportingPerfetto ? 'Exporting…' : 'Export .pftrace'}</span>
              </button>
            )}

            {!capabilities.isOffline && isRecording && (
              <span className="sv-recording-badge" role="status">
                <span className="sv-recording-dot" aria-hidden="true" />
                Session recording
              </span>
            )}
          </div>

          {canExportPerfetto && (
            <div className="sv-timeline-export-meta">
              <p id={exportNoticeId} className="sv-timeline-export-notice">
                {perfetto?.exportNotice || DEFAULT_PERFETTO_EXPORT_NOTICE}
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
        <div className="sv-filters" role="region" aria-label="Flame filters">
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
              aria-label="Flame thread"
              value={String(activeThread)}
              onChange={(e) => {
                const nextThread = parseFlameThread(e.target.value);
                setRequestedThread(nextThread);
                if (filters.thread !== 'all') {
                  onFiltersChange({ ...filters, thread: nextThread });
                }
              }}
            >
              {availableThreads.length === 0 ? (
                <option value="main">main</option>
              ) : (
                availableThreads.map((t) => (
                  <option key={String(t)} value={String(t)}>
                    {t === 'main' ? 'main (UI)' : `tid ${t}`}
                  </option>
                ))
              )}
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

            {hasActiveFilters && (
              <button type="button" className="btn sv-btn-compact" onClick={handleClearFilters}>
                <RotateCcw size={12} aria-hidden="true" />
                <span>Clear</span>
              </button>
            )}
          </div>
        </div>

        {/* Notices + #130 subtle info callout */}
        {(notices.length > 0 || leftHeavy.unparentedMainApi.size > 0) && (
          <div className="fl-notices">
            {notices.length > 0 && (
              <div className="sv-notice-strip" role="status">
                <strong>Notice:</strong> {notices.join(' · ')}
              </div>
            )}
            {leftHeavy.unparentedMainApi.size > 0 && (
              <div className="fl-info-strip" role="note">
                <Info size={13} aria-hidden="true" />
                <span>
                  {leftHeavy.unparentedMainApi.size} unparented main-thread{' '}
                  {leftHeavy.unparentedMainApi.size === 1 ? 'API span overlaps' : 'API spans overlap'} an
                  enclosing synchronous main-thread span (#130).
                </span>
              </div>
            )}
          </div>
        )}

        {/* Body States */}
        {status === 'loading' && data === null ? (
          <div className="sv-body">
            <div className="sv-loading" role="status" aria-live="polite">
              <div className="sv-loading-row">
                <span className="sv-spinner" aria-hidden="true" />
                <span>Loading flame data…</span>
              </div>
            </div>
          </div>
        ) : status === 'error' && data === null ? (
          <div className="sv-body">
            <div className="sv-state-panel" data-tone="critical" role="alert">
              <p className="sv-state-title">Could not load flame view</p>
              <p>{error ?? 'Flame data is unavailable for this visit.'}</p>
              {!capabilities.isOffline && (
                <div className="sv-state-actions">
                  <button type="button" className="btn sv-btn-compact" onClick={reload}>
                    Retry
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : data === null || totalSpans === 0 ? (
          <div className="sv-body">
            <div className="sv-state-panel">
              <p className="sv-state-title">No spans recorded for this visit</p>
              <p>{data?.note ?? 'This visit completed without emitting any protocol 16 spans.'}</p>
            </div>
          </div>
        ) : filteredSpans.length === 0 ? (
          <div className="sv-body">
            <div className="sv-state-panel">
              <p className="sv-state-title">No spans match these filters</p>
              <p>
                {totalSpans} {totalSpans === 1 ? 'span was' : 'spans were'} recorded for this visit, but none
                matched the active filters.
              </p>
              {hasActiveFilters && (
                <div className="sv-state-actions">
                  <button type="button" className="btn sv-btn-compact" onClick={handleClearFilters}>
                    Clear filters
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="fl-content">
            {/* Canvas Panes */}
            <div className="fl-panes" data-view-mode={viewMode}>
              {(viewMode === 'time-order' || viewMode === 'side-by-side') && (
                <FlameCanvas
                  layout={timeOrderLayout}
                  title="Time Order"
                  selectedNodeId={effectiveTimeNodeId}
                  highlightedSymbolKey={highlightedSymbolKey}
                  onSelectNode={handleSelectTimeNode}
                  emptyMessage={`No synchronous spans on ${activeThread === 'main' ? 'main' : `tid ${activeThread}`}.`}
                />
              )}
              {(viewMode === 'left-heavy' || viewMode === 'side-by-side') && (
                <FlameCanvas
                  layout={leftHeavy.layout}
                  title="Left-Heavy"
                  selectedNodeId={effectiveLeftNodeId}
                  highlightedSymbolKey={highlightedSymbolKey}
                  onSelectNode={handleSelectLeftNode}
                  emptyMessage={`No synchronous spans on ${activeThread === 'main' ? 'main' : `tid ${activeThread}`}.`}
                />
              )}
            </div>

            {/* Async work during visit strip (#127 / #131) */}
            {activeThread === 'main' && leftHeavy.asyncSpans.length > 0 && (
              <section className="fl-async-strip" aria-label="Async work during visit">
                <div className="fl-async-head">
                  <div className="fl-async-title">
                    <Layers size={13} aria-hidden="true" />
                    <span className="overline">Async work during visit</span>
                    <span className="sv-tag mono">{leftHeavy.asyncSpans.length}</span>
                  </div>
                  <span className="sv-head-meta mono">
                    Wall {formatMsCompact(leftHeavy.asyncWallMs)} · Excluded from main-thread blocking (#131)
                  </span>
                </div>
                <div className="fl-async-list">
                  {leftHeavy.asyncSpans.map((item) => {
                    const isSelected = item.id === selectedSpanId;
                    return (
                      <button
                        key={item.seqId}
                        type="button"
                        className="fl-async-chip mono"
                        aria-pressed={isSelected}
                        style={{ '--span-hue': SPAN_KIND_META[item.kind].hueVar } as CSSProperties}
                        title={`${item.name} · ${formatMsCompact(item.durationMs)} · ${item.lib}`}
                        onClick={() => handleSelectSpanFromTable(item.id)}
                      >
                        <span className="sv-kind-swatch" aria-hidden="true" />
                        <span className="fl-async-name">{item.name}</span>
                        <span className="fl-async-dur">{formatMsCompact(item.durationMs)}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Synced Accessible Tables (Base UI Tabs + TanStack Table Leaf Components) */}
            <Tabs.Root
              className="fl-tabs"
              value={tableTab}
              onValueChange={(next) => {
                if (next === 'symbols' || next === 'spans' || next === 'methods') {
                  setTableTab(next);
                }
              }}
            >
              <Tabs.List className="fl-tab-list" aria-label="Flame data tables">
                <Tabs.Tab className="fl-tab" value="symbols">
                  <span>Symbols</span>
                  <span className="sv-tag mono">{leftHeavy.symbols.length}</span>
                </Tabs.Tab>
                <Tabs.Tab className="fl-tab" value="spans">
                  <span>Spans</span>
                  <span className="sv-tag mono">{spans.length}</span>
                </Tabs.Tab>
                {resolvedMethodStats && (
                  <Tabs.Tab className="fl-tab" value="methods">
                    <span>Method stats</span>
                    <span className="sv-tag mono">{resolvedMethodStats.rows.length}</span>
                    {resolvedMethodStats.truncated && <span className="sv-tag sv-tag--3p">truncated</span>}
                  </Tabs.Tab>
                )}
              </Tabs.List>

              <Tabs.Panel className="fl-tab-panel" value="symbols">
                <FlameSymbolTable
                  rows={leftHeavy.symbols}
                  selectedSymbolKey={highlightedSymbolKey}
                  onSelectSymbol={handleSelectSymbolRow}
                />
              </Tabs.Panel>

              <Tabs.Panel className="fl-tab-panel" value="spans">
                <FlameSpanTable
                  spans={spans}
                  selectedSpanId={selectedSpanId}
                  unparentedMainApiIds={unparentedMainApiIds}
                  onSelectSpan={handleSelectSpanFromTable}
                />
              </Tabs.Panel>

              {resolvedMethodStats && (
                <Tabs.Panel className="fl-tab-panel" value="methods">
                  <MethodStatsTable methodStats={resolvedMethodStats} />
                </Tabs.Panel>
              )}
            </Tabs.Root>
          </div>
        )}
      </section>
    </CSPProvider>
  );
}
