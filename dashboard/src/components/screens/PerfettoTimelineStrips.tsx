import { useRef, useState, type KeyboardEvent } from 'react';
import {
  computeCpuFrameSegments,
  computeOverlayBarPosition,
  isSectionTruncated,
  shortGcKind,
} from '../../lib/perfettoTimeline.ts';
import {
  formatBytesCompact,
  formatMsCompact,
  type NormalizedThreadState,
  type VisitTimelinePerfetto,
} from '../../lib/screenVisits.ts';

export interface PerfettoSelectedMarker {
  readonly strip: 'frame_timeline' | 'cpu_frames' | 'gc' | 'thread_state';
  readonly key: string;
  readonly summary: string;
}

const STATE_LABELS: Readonly<Record<NormalizedThreadState, string>> = {
  running: 'Running',
  runnable: 'Runnable',
  io_wait: 'IO wait',
  sleeping: 'Sleeping',
};

function handleStripRovingKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  container: HTMLDivElement | null,
  currentIndex: number,
  total: number,
  onMoveIndex: (nextIndex: number) => void,
): void {
  if (total <= 1) return;
  let next: number | null = null;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    next = Math.min(total - 1, currentIndex + 1);
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    next = Math.max(0, currentIndex - 1);
  } else if (event.key === 'Home') {
    next = 0;
  } else if (event.key === 'End') {
    next = total - 1;
  }
  if (next === null || next === currentIndex) return;
  event.preventDefault();
  onMoveIndex(next);
  container?.querySelector<HTMLButtonElement>(`button[data-strip-idx="${next}"]`)?.focus();
}

function SharedGuides({
  ticksMs,
  axisDurationMs,
  readyPct,
  exitPct,
  showEndMarker,
}: {
  ticksMs: readonly number[];
  axisDurationMs: number;
  readyPct: number | null;
  exitPct: number;
  showEndMarker: boolean;
}) {
  return (
    <>
      {ticksMs.map((ms) => (
        <span
          key={ms}
          className="sv-guide"
          style={{ left: `${((ms / axisDurationMs) * 100).toFixed(2)}%` }}
        />
      ))}
      {readyPct !== null && (
        <span className="sv-guide sv-guide--ready" style={{ left: `${readyPct.toFixed(2)}%` }} />
      )}
      {showEndMarker && (
        <span className="sv-guide sv-guide--exit" style={{ left: `${exitPct.toFixed(2)}%` }} />
      )}
    </>
  );
}

/**
 * Perfetto overlay strips rendered inside `.sv-gantt-grid` above the `main` thread swimlane
 * on the exact same ruler (`axisDurationMs`).
 * - API 31+: FrameTimeline app/SF jank, ART GC pills (with pause tick), Main state ribbon.
 * - API 29–30: CPU frames breakdown strip, ART GC (if present), Main state ribbon.
 */
export function PerfettoTimelineStrips({
  perfetto,
  axisDurationMs,
  ticksMs,
  readyPct,
  exitPct,
  showEndMarker,
  selectedMarker,
  onSelectMarker,
}: {
  perfetto: VisitTimelinePerfetto;
  axisDurationMs: number;
  ticksMs: readonly number[];
  readyPct: number | null;
  exitPct: number;
  showEndMarker: boolean;
  selectedMarker: PerfettoSelectedMarker | null;
  onSelectMarker: (marker: PerfettoSelectedMarker | null) => void;
}) {
  const ftTrackRef = useRef<HTMLDivElement>(null);
  const cpuTrackRef = useRef<HTMLDivElement>(null);
  const gcTrackRef = useRef<HTMLDivElement>(null);
  const tsTrackRef = useRef<HTMLDivElement>(null);

  const [ftTabIdx, setFtTabIdx] = useState(0);
  const [cpuTabIdx, setCpuTabIdx] = useState(0);
  const [gcTabIdx, setGcTabIdx] = useState(0);
  const [tsTabIdx, setTsTabIdx] = useState(0);

  const ft = perfetto.frameTimeline;
  const cpuFrames = ft === null ? perfetto.cpuFrames : null;
  const gcEvents = perfetto.gcEvents;
  const threadState = perfetto.threadState;
  const activeTsSegments = (threadState?.segments ?? []).filter((seg) => seg.state !== 'sleeping');

  const ftTruncated =
    ft !== null && (ft.truncated || isSectionTruncated(perfetto.truncatedSections, ['frame_timeline']));
  const cpuTruncated =
    cpuFrames !== null &&
    (cpuFrames.truncated || isSectionTruncated(perfetto.truncatedSections, ['slices', 'cpu_frames']));
  const gcTruncated =
    perfetto.gcEventsTruncated ||
    perfetto.gcWaitsTruncated ||
    isSectionTruncated(perfetto.truncatedSections, ['gc', 'gc_waits']);
  const tsTruncated =
    threadState !== null &&
    (threadState.truncated || isSectionTruncated(perfetto.truncatedSections, ['thread_states']));

  const toggleMarker = (marker: PerfettoSelectedMarker) => {
    onSelectMarker(selectedMarker?.key === marker.key ? null : marker);
  };

  return (
    <>
      {/* 1a. API 31+ FrameTimeline Jank strip */}
      {ft !== null && (
        <div
          className="sv-swimlane sv-perfetto-row"
          data-strip="frame-timeline"
          data-approx={perfetto.approximate || undefined}
          data-truncated={ftTruncated || undefined}
          role="group"
          aria-label="Perfetto FrameTimeline jank strip"
        >
          <div className="sv-thread-meta sv-perfetto-gutter">
            <div className="sv-thread-head">
              <span className="sv-thread-name" title="Perfetto FrameTimeline">
                FrameTimeline
              </span>
            </div>
            <span
              className="sv-thread-sub mono"
              title={`${ft.appJankFrames} app jank · ${ft.surfaceFlingerJankFrames} SurfaceFlinger jank · ${ft.totalFrames} frames`}
            >
              <span className={ft.appJankFrames > 0 ? 'sv-perfetto-sub-crit' : undefined}>
                {ft.appJankFrames} app
              </span>{' '}
              · {ft.surfaceFlingerJankFrames} SF
            </span>
            {ftTruncated && (
              <span
                className="sv-tag sv-tag--3p sv-perfetto-partial"
                title="FrameTimeline hit query limit before visit end"
              >
                partial
              </span>
            )}
          </div>
          <div ref={ftTrackRef} className="sv-track-area sv-track-area--compact">
            <SharedGuides
              ticksMs={ticksMs}
              axisDurationMs={axisDurationMs}
              readyPct={readyPct}
              exitPct={exitPct}
              showEndMarker={showEndMarker}
            />
            {ft.jankFrames.length === 0 ? (
              <span className="sv-perfetto-empty-note mono">0 janky frames in visit window</span>
            ) : (
              ft.jankFrames.map((frame, index) => {
                const { leftPct, widthPct } = computeOverlayBarPosition(
                  frame.startOffsetMs,
                  frame.durationMs,
                  axisDurationMs,
                  2.4,
                );
                const key = `ft-${frame.token}-${frame.monoNs}`;
                const isSelected = selectedMarker?.key === key;
                const categoryLabel =
                  frame.category === 'app'
                    ? 'App jank'
                    : frame.category === 'surfaceflinger'
                      ? 'SurfaceFlinger jank'
                      : 'Other jank';
                const shortLabel =
                  frame.category === 'app'
                    ? `#${frame.token} ${formatMsCompact(frame.durationMs)}`
                    : frame.category === 'surfaceflinger'
                      ? `SF ${formatMsCompact(frame.durationMs)}`
                      : `Jank ${formatMsCompact(frame.durationMs)}`;
                const summary = `${categoryLabel} · Frame #${frame.token} at +${formatMsCompact(frame.startOffsetMs)}, duration ${formatMsCompact(frame.durationMs)} (${frame.jankType || frame.presentType})`;
                const activeIdx = Math.min(ftTabIdx, Math.max(0, ft.jankFrames.length - 1));
                return (
                  <button
                    key={key}
                    type="button"
                    data-strip-idx={index}
                    tabIndex={index === activeIdx ? 0 : -1}
                    aria-pressed={isSelected}
                    aria-label={summary}
                    title={summary}
                    className={`sv-jank-bar sv-jank-bar--${frame.category} mono`}
                    style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                    onClick={() => {
                      setFtTabIdx(index);
                      toggleMarker({ strip: 'frame_timeline', key, summary });
                    }}
                    onKeyDown={(e) =>
                      handleStripRovingKeyDown(
                        e,
                        ftTrackRef.current,
                        index,
                        ft.jankFrames.length,
                        setFtTabIdx,
                      )
                    }
                  >
                    {widthPct >= 10
                      ? shortLabel
                      : widthPct >= 6
                        ? frame.category === 'app'
                          ? 'App'
                          : 'SF'
                        : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* 1b. API 29-30 CPU Frames strip */}
      {cpuFrames !== null && (
        <div
          className="sv-swimlane sv-perfetto-row"
          data-strip="cpu-frames"
          data-approx={perfetto.approximate || undefined}
          data-truncated={cpuTruncated || undefined}
          role="group"
          aria-label="Perfetto slow CPU frames strip"
        >
          <div className="sv-thread-meta sv-perfetto-gutter">
            <div className="sv-thread-head">
              <span className="sv-thread-name" title="Perfetto CPU frames">
                CPU frames
              </span>
            </div>
            <span
              className="sv-thread-sub mono"
              title={`${cpuFrames.slowCpuFrames} slow of ${cpuFrames.totalFrames} frames (> ${cpuFrames.vsyncPeriodMs} ms${cpuFrames.vsyncPeriodEstimated ? ' est.' : ''})`}
            >
              <span className={cpuFrames.slowCpuFrames > 0 ? 'sv-perfetto-sub-warn' : undefined}>
                {cpuFrames.slowCpuFrames} slow
              </span>{' '}
              · {cpuFrames.totalFrames}f
            </span>
            {cpuTruncated && (
              <span
                className="sv-tag sv-tag--3p sv-perfetto-partial"
                title="CPU frames or slices hit query limit before visit end"
              >
                partial
              </span>
            )}
          </div>
          <div ref={cpuTrackRef} className="sv-track-area sv-track-area--compact">
            <SharedGuides
              ticksMs={ticksMs}
              axisDurationMs={axisDurationMs}
              readyPct={readyPct}
              exitPct={exitPct}
              showEndMarker={showEndMarker}
            />
            {cpuFrames.slowFrames.length === 0 ? (
              <span className="sv-perfetto-empty-note mono">
                0 CPU frames over {cpuFrames.vsyncPeriodMs} ms
              </span>
            ) : (
              cpuFrames.slowFrames.map((frame, index) => {
                const { leftPct, widthPct } = computeOverlayBarPosition(
                  frame.startOffsetMs,
                  frame.durationMs,
                  axisDurationMs,
                  2.6,
                );
                const segments = computeCpuFrameSegments(frame);
                const phaseDetails = frame.phases
                  .slice(0, 4)
                  .map((p) => `${p.normalizedPhase} ${formatMsCompact(p.durationMs)}`)
                  .join(', ');
                const key = `cpu-${frame.frameId}-${frame.monoNs}`;
                const isSelected = selectedMarker?.key === key;
                const summary = `Slow CPU frame #${frame.frameId} at +${formatMsCompact(frame.startOffsetMs)}, duration ${formatMsCompact(frame.durationMs)}${phaseDetails ? ` (${phaseDetails})` : ''}`;
                const activeIdx = Math.min(cpuTabIdx, Math.max(0, cpuFrames.slowFrames.length - 1));
                return (
                  <button
                    key={key}
                    type="button"
                    data-strip-idx={index}
                    tabIndex={index === activeIdx ? 0 : -1}
                    aria-pressed={isSelected}
                    aria-label={summary}
                    title={summary}
                    className="sv-cpu-frame-bar"
                    style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                    onClick={() => {
                      setCpuTabIdx(index);
                      toggleMarker({ strip: 'cpu_frames', key, summary });
                    }}
                    onKeyDown={(e) =>
                      handleStripRovingKeyDown(
                        e,
                        cpuTrackRef.current,
                        index,
                        cpuFrames.slowFrames.length,
                        setCpuTabIdx,
                      )
                    }
                  >
                    {segments.map((seg) => (
                      <span
                        key={seg.group}
                        className={`sv-cpu-phase sv-cpu-phase--${seg.group}`}
                        style={{ width: `${seg.widthPct.toFixed(1)}%` }}
                        aria-hidden="true"
                      />
                    ))}
                    {widthPct >= 5.5 && <span className="sv-cpu-frame-label mono">#{frame.frameId}</span>}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* 2. ART GC strip */}
      {gcEvents.length > 0 && (
        <div
          className="sv-swimlane sv-perfetto-row"
          data-strip="gc"
          data-approx={perfetto.approximate || undefined}
          data-truncated={gcTruncated || undefined}
          role="group"
          aria-label="Perfetto ART garbage collection strip"
        >
          <div className="sv-thread-meta sv-perfetto-gutter">
            <div className="sv-thread-head">
              <span className="sv-thread-name">ART GC</span>
              <span className="sv-tag sv-tag--startup">{gcEvents.length}</span>
            </div>
            {(() => {
              const totalMs = gcEvents.reduce((sum, ev) => sum + ev.durationMs, 0);
              const totalPause = gcEvents.reduce((sum, ev) => sum + (ev.pauseMs ?? 0), 0);
              const fullTitle = `${formatMsCompact(totalMs)} total${totalPause > 0 ? ` · ${formatMsCompact(totalPause)} pause` : ''}`;
              return (
                <span className="sv-thread-sub mono" title={fullTitle}>
                  {formatMsCompact(totalMs)}
                  {totalPause > 0 ? ` · ${formatMsCompact(totalPause)} pause` : ''}
                </span>
              );
            })()}
            {gcTruncated && (
              <span
                className="sv-tag sv-tag--3p sv-perfetto-partial"
                title="GC events or waits hit query limit before visit end"
              >
                partial
              </span>
            )}
          </div>
          <div ref={gcTrackRef} className="sv-track-area sv-track-area--compact">
            <SharedGuides
              ticksMs={ticksMs}
              axisDurationMs={axisDurationMs}
              readyPct={readyPct}
              exitPct={exitPct}
              showEndMarker={showEndMarker}
            />
            {gcEvents.map((ev, index) => {
              const { leftPct } = computeOverlayBarPosition(
                ev.startOffsetMs,
                ev.durationMs,
                axisDurationMs,
                2,
              );
              const key = `gc-${index}-${ev.monoNs}`;
              const isSelected = selectedMarker?.key === key;
              const hasPause = ev.pauseMs !== null && ev.pauseMs > 0;
              const summary = `ART GC (${ev.kind || 'GC'}) at +${formatMsCompact(ev.startOffsetMs)}, duration ${formatMsCompact(ev.durationMs)}${hasPause ? `, pause ${formatMsCompact(ev.pauseMs)}` : ''}${ev.freedBytes !== null ? `, freed ${formatBytesCompact(ev.freedBytes)}` : ''}`;
              const activeIdx = Math.min(gcTabIdx, Math.max(0, gcEvents.length - 1));
              return (
                <button
                  key={key}
                  type="button"
                  data-strip-idx={index}
                  tabIndex={index === activeIdx ? 0 : -1}
                  aria-pressed={isSelected}
                  aria-label={summary}
                  title={summary}
                  className="sv-gc-pill mono"
                  style={{ left: `${leftPct.toFixed(2)}%` }}
                  onClick={() => {
                    setGcTabIdx(index);
                    toggleMarker({ strip: 'gc', key, summary });
                  }}
                  onKeyDown={(e) =>
                    handleStripRovingKeyDown(e, gcTrackRef.current, index, gcEvents.length, setGcTabIdx)
                  }
                >
                  {hasPause && <span className="sv-gc-pause" aria-hidden="true" />}
                  <span>
                    {shortGcKind(ev.kind)} {formatMsCompact(ev.durationMs)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. Main thread scheduler state ribbon */}
      {threadState !== null && (
        <div
          className="sv-swimlane sv-perfetto-row"
          data-strip="main-state"
          data-approx={perfetto.approximate || undefined}
          data-truncated={tsTruncated || undefined}
          role="group"
          aria-label="Perfetto main thread scheduler state strip"
        >
          <div className="sv-thread-meta sv-perfetto-gutter">
            <div className="sv-thread-head">
              <span className="sv-thread-name">Main state</span>
            </div>
            <span
              className="sv-thread-sub mono"
              title={`Running ${formatMsCompact(threadState.summary.runningMs)} · Runnable ${formatMsCompact(threadState.summary.runnableMs)} · IO wait ${formatMsCompact(threadState.summary.ioWaitMs)} · Sleeping ${formatMsCompact(threadState.summary.sleepingMs)}`}
            >
              {threadState.summary.ioWaitMs > 0
                ? `IO ${formatMsCompact(threadState.summary.ioWaitMs)}`
                : `Run ${formatMsCompact(threadState.summary.runningMs)}`}
            </span>
            {tsTruncated && (
              <span
                className="sv-tag sv-tag--3p sv-perfetto-partial"
                title="Thread state rows hit query limit before visit end"
              >
                partial
              </span>
            )}
          </div>
          <div ref={tsTrackRef} className="sv-track-area sv-track-area--compact">
            <SharedGuides
              ticksMs={ticksMs}
              axisDurationMs={axisDurationMs}
              readyPct={readyPct}
              exitPct={exitPct}
              showEndMarker={showEndMarker}
            />
            <div
              className="sv-ts-ribbon"
              role="group"
              aria-label={`Main thread states: Running ${formatMsCompact(threadState.summary.runningMs)}, Runnable ${formatMsCompact(threadState.summary.runnableMs)}, IO wait ${formatMsCompact(threadState.summary.ioWaitMs)}, Sleeping ${formatMsCompact(threadState.summary.sleepingMs)}`}
            >
              {activeTsSegments.map((seg, index) => {
                const { leftPct, widthPct } = computeOverlayBarPosition(
                  seg.startOffsetMs,
                  seg.durationMs,
                  axisDurationMs,
                  0.6,
                );
                const key = `ts-${index}-${seg.startOffsetMs}`;
                const isSelected = selectedMarker?.key === key;
                const stateLabel = STATE_LABELS[seg.state];
                const summary = `Main thread ${stateLabel} at +${formatMsCompact(seg.startOffsetMs)}, duration ${formatMsCompact(seg.durationMs)}${seg.blockedFunction ? ` (${seg.blockedFunction})` : ''}`;
                const activeIdx = Math.min(tsTabIdx, Math.max(0, activeTsSegments.length - 1));
                return (
                  <button
                    key={key}
                    type="button"
                    data-strip-idx={index}
                    data-state={seg.state}
                    tabIndex={index === activeIdx ? 0 : -1}
                    aria-pressed={isSelected}
                    aria-label={summary}
                    title={summary}
                    className={`sv-ts-seg sv-ts-seg--${seg.state}`}
                    style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                    onClick={() => {
                      setTsTabIdx(index);
                      toggleMarker({ strip: 'thread_state', key, summary });
                    }}
                    onKeyDown={(e) =>
                      handleStripRovingKeyDown(
                        e,
                        tsTrackRef.current,
                        index,
                        activeTsSegments.length,
                        setTsTabIdx,
                      )
                    }
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** Compact legend for active Perfetto strips, pairing every color with a non-color cue and label. */
export function PerfettoTimelineLegend({
  perfetto,
  selectedMarker,
  onClearMarker,
}: {
  perfetto: VisitTimelinePerfetto;
  selectedMarker: PerfettoSelectedMarker | null;
  onClearMarker: () => void;
}) {
  const showFrameTimeline = perfetto.frameTimeline !== null;
  const showCpuFrames = !showFrameTimeline && perfetto.cpuFrames !== null;
  const showGc = perfetto.gcEvents.length > 0;
  const showThreadState = perfetto.threadState !== null;

  return (
    <div className="sv-perfetto-legend-wrap">
      <div className="sv-perfetto-legend mono" aria-label="Perfetto strip legend">
        {showFrameTimeline && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--app-jank" aria-hidden="true" />
              App jank
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--sf-jank" aria-hidden="true" />
              SF jank
            </span>
          </>
        )}
        {showCpuFrames && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-ui" aria-hidden="true" />
              UI (doFrame / RV)
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-inflate" aria-hidden="true" />
              inflate
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-render" aria-hidden="true" />
              RenderThread
            </span>
          </>
        )}
        {showThreadState && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--running" aria-hidden="true" />
              Running
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--runnable" aria-hidden="true" />
              Runnable
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--io_wait" aria-hidden="true" />
              IO wait
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--sleeping" aria-hidden="true" />
              Sleeping
            </span>
          </>
        )}
        {showGc && (
          <span className="sv-swatch-item">
            <span className="sv-swatch sv-swatch--gc" aria-hidden="true" />
            GC (bar = pause)
          </span>
        )}
      </div>
      {selectedMarker && (
        <div className="sv-perfetto-detail mono" role="status" aria-live="polite">
          <span>{selectedMarker.summary}</span>
          <button
            type="button"
            className="btn sv-btn-compact"
            aria-label="Clear selected Perfetto marker"
            onClick={onClearMarker}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
