import { useCallback, useMemo, useState, type RefObject } from 'react';
import type { ReportSnapshotV1, ReportVisitEntry } from '@lionscope/protocol/report';
import { formatFixed } from '../../lib/format.ts';
import { sliceWithActiveItem } from '../../lib/reportDerived.ts';
import type { VisitSummaryState } from '../../hooks/useScreenVisits.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  formatMsCompact,
  type TimelineFilters,
  type VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import {
  buildSnapshotVisitList,
  buildSnapshotVisitSummary,
  useLiveVisitFlame,
  useSnapshotVisitFlame,
} from '../../lib/visitDataAdapter.ts';
import { buildLeftHeavyFlameGraph } from '../../lib/flameGraph.ts';
import { FlameView, type FlameViewMode } from '../flame/FlameView.tsx';
import { SpanInspectorPanel } from '../screens/SpanInspectorPanel.tsx';
import styles from './ReportWorkspace.module.css';

export interface ReportFlameSectionProps {
  sectionRef: RefObject<HTMLElement | null>;
  snapshot: ReportSnapshotV1;
  activeVisit: ReportVisitEntry | null;
  matchingVisits: readonly ReportVisitEntry[];
  flameViewKey: number;
  initialFlameMode: FlameViewMode;
  isOfflineSnapshot: boolean;
  onSelectVisitId: (visitId: number) => void;
  onInspectHttp: (http: VisitHttpSummary) => void;
}

const NOOP_RELOAD = () => {};

/**
 * Section 3: Per-Screen Flame View embedded inside the Report workspace.
 * Uses `useSnapshotVisitFlame` against the active `ReportSnapshotV1` so saved snapshots work
 * 100% offline with zero network calls and live snapshots stay synchronized with the rendered brief.
 */
export function ReportFlameSection({
  sectionRef,
  snapshot,
  activeVisit,
  matchingVisits,
  flameViewKey,
  initialFlameMode,
  isOfflineSnapshot,
  onSelectVisitId,
  onInspectHttp,
}: ReportFlameSectionProps) {
  const [filters, setFilters] = useState<TimelineFilters>(DEFAULT_TIMELINE_FILTERS);
  const [selectedSpanId, setSelectedSpanId] = useState<number | null>(null);

  const activeVisitId = activeVisit?.id ?? null;
  const visitScopeKey = `${snapshot.id}:${activeVisitId ?? 'none'}`;

  // Reset selected span whenever the active visit or report snapshot changes from parent controls,
  // and reset span filters when switching between reports (render-time state sync; no extra effect).
  const [trackedScopeKey, setTrackedScopeKey] = useState(visitScopeKey);
  const [trackedSnapshotId, setTrackedSnapshotId] = useState(snapshot.id);
  if (trackedScopeKey !== visitScopeKey) {
    setTrackedScopeKey(visitScopeKey);
    setSelectedSpanId(null);
  }
  if (trackedSnapshotId !== snapshot.id) {
    setTrackedSnapshotId(snapshot.id);
    setFilters(DEFAULT_TIMELINE_FILTERS);
  }

  const liveFlameState = useLiveVisitFlame({
    visitId: !isOfflineSnapshot ? activeVisitId : null,
    enabled: !isOfflineSnapshot && activeVisitId !== null,
    filters,
    refreshKey: `${snapshot.id}:${snapshot.updatedAt}`,
  });

  const snapshotFlameState = useSnapshotVisitFlame({
    snapshot,
    visitId: activeVisitId,
    filters,
  });

  const flameState =
    !isOfflineSnapshot && liveFlameState.status === 'ready' && liveFlameState.data !== null
      ? liveFlameState
      : snapshotFlameState;

  const visitListItems = useMemo(() => buildSnapshotVisitList(snapshot), [snapshot]);
  const activeVisitItem = useMemo(
    () => (activeVisitId !== null ? (visitListItems.find((v) => v.id === activeVisitId) ?? null) : null),
    [visitListItems, activeVisitId],
  );

  const summaryData = useMemo(
    () => (activeVisitId !== null ? buildSnapshotVisitSummary(snapshot, activeVisitId) : null),
    [snapshot, activeVisitId],
  );

  const summaryState = useMemo<VisitSummaryState>(
    () => ({
      status: summaryData ? 'ready' : 'idle',
      data: summaryData,
      error: null,
      reload: NOOP_RELOAD,
    }),
    [summaryData],
  );

  const unparentedMainApiIds = useMemo(() => {
    if (!flameState.data) return new Set<number>();
    const lh = buildLeftHeavyFlameGraph(flameState.filteredSpans, flameState.data.tables, {
      thread: 'main',
    });
    return new Set<number>(lh.unparentedMainApi.keys());
  }, [flameState.data, flameState.filteredSpans]);

  const handleSelectVisit = useCallback(
    (visitId: number) => {
      setSelectedSpanId(null);
      onSelectVisitId(visitId);
    },
    [onSelectVisitId],
  );

  const visibleVisits = useMemo(
    () => sliceWithActiveItem(matchingVisits, 8, (visit) => visit.id === activeVisitId),
    [matchingVisits, activeVisitId],
  );

  const isLegacySdk =
    snapshot.environment.deviceProtocolVersion !== null && snapshot.environment.deviceProtocolVersion < 16;
  const isAdbOnly = snapshot.environment.deviceProtocolVersion === null;

  return (
    <section
      ref={sectionRef}
      className={`${styles.card} ${styles.section}`}
      aria-label="Per-Screen Flame View"
      id="report-flame-section"
    >
      <div className={styles.sectionHead}>
        <div>
          <h2 className={styles.sectionTitle}>
            3. Per-Screen Flame View
            {activeVisit ? ` — ${activeVisit.screen.name}` : ''}
          </h2>
          <span className={`${styles.sectionSub} ${styles.mono}`}>
            {activeVisit
              ? `Visit #${activeVisit.id} · ${formatMsCompact(activeVisit.durationMs)}${
                  activeVisit.summary.jank.jankPercent !== null
                    ? ` · Jank ${formatFixed(activeVisit.summary.jank.jankPercent, 1)}%`
                    : ''
                } · ${activeVisit.totalSpans} spans${activeVisit.perfetto ? ' · Perfetto attached' : ''}`
              : 'Time Order, Left-Heavy, and Side-by-Side call stacks for captured screen visits'}
          </span>
        </div>

        {matchingVisits.length > 1 && (
          <div className={styles.filterGroup} role="group" aria-label="Select screen visit">
            <span className={styles.filterLabel}>Visit</span>
            {visibleVisits.map((visit) => (
              <button
                key={visit.id}
                type="button"
                className={styles.pill}
                aria-pressed={visit.id === activeVisitId}
                onClick={() => handleSelectVisit(visit.id)}
              >
                <span className={styles.mono}>#{visit.id}</span>
                <span className={styles.pillText}>{visit.screen.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {activeVisit === null ? (
        <div className={styles.noticeStrip}>
          <span>
            {isAdbOnly
              ? 'ADB-only snapshot: per-screen visit flame graphs require the Lionscope debug SDK (protocol 16).'
              : isLegacySdk
                ? `Recorded with SDK protocol v${snapshot.environment.deviceProtocolVersion}: upgrade to protocol 16 to capture per-visit flame stacks.`
                : 'No screen visits were captured for the active screen filter.'}
          </span>
        </div>
      ) : (
        <div className={styles.flameLayout}>
          <div className={styles.flameMain}>
            <FlameView
              key={`${snapshot.id}:${activeVisit.id}:${flameViewKey}`}
              flameState={flameState}
              filters={filters}
              onFiltersChange={setFilters}
              selectedSpanId={selectedSpanId}
              onSelectSpan={setSelectedSpanId}
              initialViewMode={initialFlameMode}
              isRecording={!isOfflineSnapshot && snapshot.ongoingAtCapture}
            />
          </div>
          <div className={styles.flameInspectorWrap}>
            <SpanInspectorPanel
              visit={activeVisitItem}
              summaryState={summaryState}
              spans={flameState.allSpans}
              selectedSpanId={selectedSpanId}
              bodiesAvailable={false}
              deviceApiLevel={snapshot.environment.apiLevel}
              canCaptureTrace={false}
              timelinePerfetto={activeVisit.perfetto ?? null}
              offline={true}
              unparentedMainApiIds={unparentedMainApiIds}
              onSelectSpan={setSelectedSpanId}
              onInspectHttp={onInspectHttp}
            />
          </div>
        </div>
      )}
    </section>
  );
}
