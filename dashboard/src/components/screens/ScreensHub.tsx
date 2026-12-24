import { Badge, Button } from '../../ui/primitives/index.ts';
import { ChevronRight, FileText } from 'lucide-react';
import { VisitStepper } from './VisitStepper.tsx';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { screenColor } from '../../lib/screens.ts';
import {
  formatClockIso,
  formatMsCompact,
  type ScreenVisitListItem,
  type VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import type { ScreenVisitsState, VisitSummaryState } from '../../hooks/useScreenVisits.ts';
import type { SystemTraceCaptureControl } from '../../hooks/useSystemTraceCapture.ts';
import type { VisitTimelinePerfetto } from '../../lib/screenVisits.ts';
import { VisitFindings } from './VisitFindings.tsx';
import './screenVisits.css';

export type ScreensSubMode = 'visits' | 'by_screen';

const PLUGIN_SNIPPET = `plugins {\n  id("io.github.risyadul.lionscope") version "0.15.0"\n}`;

interface Props {
  visitsState: ScreenVisitsState;
  summaryState: VisitSummaryState;
  /** True when the linked SDK speaks protocol 16 or v16 visits are already recorded. */
  hasV16Capability: boolean;
  deviceApiLevel?: number | null;
  canCaptureTrace?: boolean;
  captureControl?: SystemTraceCaptureControl;
  timelinePerfetto?: VisitTimelinePerfetto | null;
  /** Number of rows in the aggregated "By screen" table. */
  byScreenCount: number;
  selectedVisitId: number | null;
  onSelectVisit: (visitId: number | null) => void;
  onOpenTimeline: (id?: number) => void;
  onSelectHttp: (http: VisitHttpSummary) => void;
  byScreenPanel: ReactNode;
  /** Escape from the waterfall restores focus to its trigger. */
  timelineTriggerRef?: RefObject<HTMLButtonElement | null>;
  /** Ref populated with a focus-restore function when returning from Visit Summary to Visits list. */
  focusVisitRowRef?: RefObject<((visitId: number) => void) | null>;
  /** Ref populated with a focus-restore function when returning from Visit HTTP detail to Visit Summary. */
  focusSummaryHttpRef?: RefObject<((httpId: number) => void) | null>;
}

/**
 * Coordinates the Profiler "Screens" tab:
 * - Opens on "Visits" automatically when protocol 16 data exists (Owner Default #1), with "By screen" one click away.
 * - Keeps "By screen" active for pre-v16 SDKs or when no v16 visits exist yet, preserving existing workflows.
 * - Open instrumented visits directly in the waterfall. Summary stays available alongside live charts.
 */
export function ScreensHub({
  visitsState,
  summaryState,
  hasV16Capability,
  deviceApiLevel = null,
  canCaptureTrace = false,
  captureControl,
  timelinePerfetto = null,
  byScreenCount,
  selectedVisitId,
  onSelectVisit,
  onOpenTimeline,
  onSelectHttp,
  byScreenPanel,
  timelineTriggerRef,
  focusVisitRowRef,
  focusSummaryHttpRef,
}: Props) {
  const [userChoice, setUserChoice] = useState<ScreensSubMode | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingBackVisitFocusRef = useRef<number | null>(null);

  const hasV16Data = visitsState.hasV16Data;
  const activeMode: ScreensSubMode =
    selectedVisitId !== null
      ? 'visits'
      : userChoice !== null
        ? userChoice
        : hasV16Data || (hasV16Capability && byScreenCount === 0)
          ? 'visits'
          : 'by_screen';

  useEffect(() => {
    if (!focusVisitRowRef) return;
    focusVisitRowRef.current = (visitId: number) => {
      const btn = listRef.current?.querySelector<HTMLButtonElement>(`button[data-visit-id="${visitId}"]`);
      if (btn) {
        btn.focus();
      } else {
        pendingBackVisitFocusRef.current = visitId;
      }
    };
    return () => {
      focusVisitRowRef.current = null;
    };
  }, [focusVisitRowRef]);

  useEffect(() => {
    const targetId = pendingBackVisitFocusRef.current;
    if (targetId === null || selectedVisitId !== null || activeMode !== 'visits') return;
    const btn = listRef.current?.querySelector<HTMLButtonElement>(`button[data-visit-id="${targetId}"]`);
    if (btn) {
      pendingBackVisitFocusRef.current = null;
      btn.focus();
    }
  }, [selectedVisitId, activeMode, visitsState.visits]);

  const selectedIndex =
    selectedVisitId === null ? -1 : visitsState.visits.findIndex((v) => v.id === selectedVisitId);
  const selectedVisit: ScreenVisitListItem | null =
    selectedIndex >= 0 ? (visitsState.visits[selectedIndex] ?? null) : null;

  const stepVisit = (delta: -1 | 1) => {
    if (selectedIndex < 0) return;
    const target = visitsState.visits[selectedIndex + delta];
    if (target) onSelectVisit(target.id);
  };

  const handleBackToVisits = () => {
    const previousId = selectedVisitId;
    if (previousId !== null) pendingBackVisitFocusRef.current = previousId;
    onSelectVisit(null);
  };

  const handleModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const next: ScreensSubMode =
      event.key === 'Home'
        ? 'visits'
        : event.key === 'End'
          ? 'by_screen'
          : activeMode === 'visits'
            ? 'by_screen'
            : 'visits';
    setUserChoice(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`#sv-mode-${next}`)?.focus();
  };

  // Show Visit Summary when a visit is selected.
  if (selectedVisitId !== null) {
    return (
      <div className="sv-hub">
        <div className="sv-head">
          <div className="sv-nav-left">
            <Button
              variant="ghost"
              shape="pill"
              size="sm"
              type="button"
              className="sv-btn-compact"
              onClick={handleBackToVisits}
            >
              ← Visits
            </Button>
            <VisitStepper
              visitIndex={selectedIndex}
              totalVisits={visitsState.visits.length}
              onStepVisit={stepVisit}
            />
          </div>
          <Button
            variant="ghost"
            shape="pill"
            size="sm"
            type="button"
            className="bg-primary text-primary-foreground"
            ref={timelineTriggerRef}
            onClick={() => onOpenTimeline()}
          >
            Open visit waterfall
          </Button>
        </div>
        <VisitFindings
          visit={selectedVisit}
          summaryState={summaryState}
          deviceApiLevel={deviceApiLevel}
          canCaptureTrace={canCaptureTrace}
          captureControl={captureControl}
          timelinePerfetto={timelinePerfetto}
          onSelectHttp={onSelectHttp}
          focusSummaryHttpRef={focusSummaryHttpRef}
        />
      </div>
    );
  }

  // Only show the Visits | By screen toggle when v16 capability/visits exist OR user already switched to visits.
  const showModeToggle = hasV16Capability || visitsState.visits.length > 0 || userChoice === 'visits';

  if (!showModeToggle) {
    return <>{byScreenPanel}</>;
  }

  return (
    <div className="sv-hub">
      <div className="sv-head">
        <div
          className="segmented"
          role="tablist"
          aria-label="Screens view mode"
          onKeyDown={handleModeKeyDown}
        >
          <Button
            variant="ghost"
            shape="pill"
            size="sm"
            id="sv-mode-visits"
            type="button"
            role="tab"
            aria-selected={activeMode === 'visits'}
            tabIndex={activeMode === 'visits' ? 0 : -1}
            onClick={() => setUserChoice('visits')}
          >
            Visits{visitsState.total > 0 ? ` (${visitsState.total})` : ''}
          </Button>
          <Button
            variant="ghost"
            shape="pill"
            size="sm"
            id="sv-mode-by_screen"
            type="button"
            role="tab"
            aria-selected={activeMode === 'by_screen'}
            tabIndex={activeMode === 'by_screen' ? 0 : -1}
            onClick={() => setUserChoice('by_screen')}
          >
            By screen{byScreenCount > 0 ? ` (${byScreenCount})` : ''}
          </Button>
        </div>

        {activeMode === 'visits' && (
          <span className="sv-head-meta mono">
            {visitsState.visits.length > 0 ? 'Newest first' : '0 visits'}
          </span>
        )}
      </div>

      {activeMode === 'by_screen' ? (
        <div style={{ display: 'flex', flex: '1 1 auto', flexDirection: 'column', minHeight: 0 }}>
          {byScreenPanel}
        </div>
      ) : (
        <VisitsListBody
          onOpenTimeline={onOpenTimeline}
          listRef={listRef}
          visitsState={visitsState}
          hasV16Capability={hasV16Capability}
          onSelectVisit={onSelectVisit}
        />
      )}
    </div>
  );
}

function VisitsListBody({
  onOpenTimeline,
  listRef,
  visitsState,
  hasV16Capability,
  onSelectVisit,
}: {
  onOpenTimeline: (id: number) => void;
  listRef: RefObject<HTMLUListElement | null>;
  visitsState: ScreenVisitsState;
  hasV16Capability: boolean;
  onSelectVisit: (visitId: number) => void;
}) {
  const { status, visits, hasMore, loadingMore, error, reload, loadMore } = visitsState;

  if (status === 'loading' && visits.length === 0) {
    return (
      <div className="sv-body">
        <div className="sv-loading" role="status" aria-live="polite">
          <div className="sv-loading-row">
            <span className="sv-spinner" aria-hidden="true" />
            <span>Loading screen visits…</span>
          </div>
          <div className="sv-skel" style={{ width: '100%', height: '56px' }} />
          <div className="sv-skel" style={{ width: '100%', height: '56px' }} />
          <div className="sv-skel" style={{ width: '100%', height: '56px' }} />
        </div>
      </div>
    );
  }

  if (status === 'error' && visits.length === 0) {
    return (
      <div className="sv-body">
        <div className="sv-state-panel" data-tone="critical" role="alert">
          <p className="sv-state-title">Could not load screen visits</p>
          <p>{error ?? 'The server did not return the visit list.'}</p>
          <div className="sv-state-actions">
            <Button
              variant="ghost"
              shape="pill"
              size="sm"
              type="button"
              className="sv-btn-compact"
              onClick={reload}
            >
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (visits.length === 0) {
    return (
      <div className="sv-body">
        <div className="sv-state-panel">
          <p className="sv-state-title">
            {hasV16Capability
              ? 'No screen visits recorded yet'
              : 'Screen visit timelines require SDK protocol 16'}
          </p>
          <p>
            {hasV16Capability
              ? 'Navigate through the debug app to record per-screen summaries and span timelines.'
              : 'Add the Lionscope Gradle plugin to instrument debug builds automatically (OkHttp, Room, Navigation, inflation and method probes).'}
          </p>
          {!hasV16Capability && <pre className="screens-snippet mono">{PLUGIN_SNIPPET}</pre>}
          <p className="screens-empty-note">
            Release builds are never transformed. Legacy SDK links below protocol 16 still produce summaries
            from frames, stalls and HTTP.
          </p>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="sv-body">
        {error !== null && (
          <div className="sv-inline-error" role="alert">
            <span>Could not refresh visits: {error}</span>
            <Button
              variant="ghost"
              shape="pill"
              size="sm"
              type="button"
              className="sv-btn-compact"
              onClick={reload}
            >
              Retry
            </Button>
          </div>
        )}
        <ul ref={listRef} className="sv-visits-list" aria-label="Recorded screen visits">
          {visits.map((v) => (
            <li className="sv-visit-item" key={v.id}>
              <Button
                variant="ghost"
                shape="pill"
                size="sm"
                type="button"
                className="sv-visit-row h-auto whitespace-normal"
                data-visit-id={v.id}
                onClick={() => (v.legacySdk ? onSelectVisit(v.id) : onOpenTimeline(v.id))}
              >
                <span className="sv-visit-top">
                  <span
                    className="screen-swatch"
                    data-color={screenColor(v.screen.name)}
                    aria-hidden="true"
                  />
                  <span className="sv-visit-name">{v.screen.name}</span>
                  <Badge className="ml-auto whitespace-nowrap">{formatMsCompact(v.durationMs)}</Badge>
                  <ChevronRight size={14} aria-hidden />
                </span>
                <span className="flex flex-wrap items-center gap-2 text-xs text-ink-muted" title={v.headline}>
                  #{v.id} · {v.ongoing ? 'Ongoing' : formatClockIso(v.enteredAt).slice(0, 8)}
                  {v.legacySdk && <Badge>v15</Badge>}
                  {/\bcompose\b/i.test(v.headline) && <Badge>Compose</Badge>}
                  {v.jankPercent !== null && (
                    <Badge variant={v.jankPercent >= 5 ? 'slow' : 'neutral'}>
                      {v.jankPercent.toFixed(1)}% jank
                    </Badge>
                  )}
                  <span className="sr-only">
                    {v.headline} · TTR {formatMsCompact(v.timeToReadyMs)} · Blocked{' '}
                    {formatMsCompact(v.blockedMs)} · {v.requestCount} HTTP · {v.dbQueryCount} DB ·{' '}
                    {v.spanCount} spans
                  </span>
                </span>
              </Button>
              {!v.legacySdk && (
                <Button
                  variant="ghost"
                  shape="pill"
                  size="icon"
                  aria-label={`Summary #${v.id}`}
                  title="Visit summary"
                  data-summary-id={v.id}
                  onClick={() => onSelectVisit(v.id)}
                >
                  <FileText aria-hidden />
                </Button>
              )}
            </li>
          ))}
        </ul>
      </div>

      {hasMore && (
        <div className="sv-footer mono">
          <span>
            Showing {visits.length} of {visitsState.total} visits
          </span>
          <Button
            variant="ghost"
            shape="pill"
            size="sm"
            type="button"
            className="sv-btn-compact"
            disabled={loadingMore}
            onClick={loadMore}
          >
            {loadingMore ? 'Loading…' : 'Load older visits'}
          </Button>
        </div>
      )}
    </>
  );
}
