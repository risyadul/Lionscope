import { Button } from '../../ui/primitives/index.ts';
import { TraceExport } from './TraceExport.tsx';
import { useId } from 'react';
import type { GcFinding, JankFinding, MainThreadBlockedFinding } from '@lionscope/protocol/insights';
import {
  classifySummaryPhaseName,
  computeThreadStateBreakdown,
  DEFAULT_PERFETTO_EXPORT_NOTICE,
  formatConfidenceValue,
  formatTruncatedSections,
  isPerfettoApiSupported,
  isSafeExportUrl,
  isSectionTruncated,
  summarizeTopIoWait,
} from '../../lib/perfettoTimeline.ts';
import {
  formatBytesCompact,
  formatMsCompact,
  type VisitSummaryPerfettoMeta,
  type VisitTimelinePerfetto,
} from '../../lib/screenVisits.ts';
import { usePftraceExport } from '../../hooks/usePftraceExport.ts';
import type { SystemTraceCaptureControl } from '../../hooks/useSystemTraceCapture.ts';

export function PerfettoTraceCard({
  perfetto,
  deviceApiLevel,
  canCaptureTrace,
  captureControl,
  onExport,
}: {
  perfetto: VisitSummaryPerfettoMeta | undefined;
  deviceApiLevel: number | null;
  canCaptureTrace: boolean;
  captureControl?: SystemTraceCaptureControl;
  onExport?: (url: string, captureId: string) => void | Promise<void>;
}) {
  const noticeId = useId();
  const {
    exporting,
    error: exportError,
    exportTrace,
  } = usePftraceExport({
    resetKey: perfetto?.exportUrl ?? null,
    onExport,
  });
  const apiSupport = isPerfettoApiSupported(perfetto?.apiLevel ?? deviceApiLevel);

  // State 1: Overlapping parsed Perfetto trace present.
  if (perfetto !== undefined) {
    const canDownload = isSafeExportUrl(perfetto.exportUrl);
    const isCpuOnly = perfetto.jankSource !== 'frame_timeline';
    const noticeText = perfetto.exportNotice || DEFAULT_PERFETTO_EXPORT_NOTICE;
    const handleExport = () => {
      if (!canDownload || exporting) return;
      void exportTrace(perfetto.exportUrl, perfetto.captureId);
    };

    return (
      <section
        className="sv-perfetto-card"
        data-approximate={perfetto.approximate || undefined}
        data-truncated={perfetto.truncated || undefined}
        aria-label="Perfetto system trace"
      >
        <div className="sv-perfetto-card-head">
          <div className="sv-perfetto-card-meta">
            <span className="overline sv-perfetto-card-title">Perfetto trace</span>
            <span className={`sv-tag ${isCpuOnly ? 'sv-tag--3p' : 'sv-tag--measured'}`}>
              API {perfetto.apiLevel}
              {isCpuOnly ? ' · CPU frames' : ''}
            </span>
            <span className="sv-perfetto-window mono">
              {Math.round(perfetto.window.startOffsetMs)}–{Math.round(perfetto.window.endOffsetMs)} ms
            </span>
            {perfetto.approximate && <span className="sv-tag sv-tag--approx">Wall-clock approx</span>}
            {perfetto.truncated && (
              <span
                className="sv-tag sv-tag--3p"
                title={`Truncated sections: ${formatTruncatedSections(perfetto.truncatedSections)}`}
              >
                Truncated
              </span>
            )}
          </div>
          {canDownload && (
            <TraceExport
              key={perfetto.exportUrl}
              noticeId={noticeId}
              busy={exporting}
              onConfirm={handleExport}
            />
          )}
        </div>
        {perfetto.truncated && perfetto.truncatedSections.length > 0 && (
          <p className="sv-perfetto-caveat mono">
            Partial capture ({formatTruncatedSections(perfetto.truncatedSections)} hit limit before visit
            end).
          </p>
        )}
        <p id={noticeId} className="sv-perfetto-disclosure">
          {noticeText}
        </p>
        {exportError && (
          <p className="sv-perfetto-error" role="alert">
            {exportError}
          </p>
        )}
      </section>
    );
  }

  // State 2: Device API <= 28 (SDK-only; hide both capture and export).
  if (apiSupport === 'too_low') {
    return (
      <section className="sv-perfetto-card sv-perfetto-card--empty" aria-label="System trace unavailable">
        <div className="sv-perfetto-card-head">
          <div className="sv-perfetto-card-meta">
            <span className="overline">System trace · Unavailable</span>
            <span className="sv-tag">API {deviceApiLevel} · SDK-only</span>
          </div>
        </div>
        <p className="sv-perfetto-disclosure">
          Perfetto system traces require Android 10 (API 29) or newer. On API {deviceApiLevel}, Lionscope uses
          the SDK-only summary and span timeline.
        </p>
      </section>
    );
  }

  // State 3: API 29+ (or unknown API) with no overlapping trace — one quiet optional card.
  const phase = captureControl?.phase ?? 'idle';
  const showCaptureButton = canCaptureTrace && captureControl !== undefined && apiSupport === 'supported';

  return (
    <section className="sv-perfetto-card sv-perfetto-card--empty" aria-label="Optional system trace">
      <div className="sv-perfetto-card-head">
        <div className="sv-perfetto-card-meta">
          <span className="overline">System trace · Optional</span>
          <span className="sv-tag sv-tag--approx">No trace</span>
        </div>
        {showCaptureButton &&
          (phase === 'recording' || phase === 'stopping' ? (
            <Button
              size="sm"
              shape="pill"
              type="button"
              variant="primary"
              disabled={phase === 'stopping'}
              onClick={() => void captureControl.stop()}
            >
              {phase === 'stopping' ? 'Stopping trace…' : '■ Stop trace'}
            </Button>
          ) : (
            <Button
              size="sm"
              shape="pill"
              type="button"
              variant="outline"
              disabled={phase === 'starting' || phase === 'downloading'}
              onClick={() => void captureControl.start()}
            >
              {phase === 'starting' ? 'Starting trace…' : '● Capture trace'}
            </Button>
          ))}
      </div>
      <p className="sv-perfetto-disclosure">
        No Perfetto trace overlaps this visit. Summaries and span timelines work from SDK data alone;
        capturing a trace adds FrameTimeline jank, main-thread scheduler states, ART GC, and{' '}
        <code className="mono">.pftrace</code> export.
      </p>
      {captureControl?.needsTraceProcessorConfirm && (
        <div className="sv-perfetto-action-row" role="status">
          <span>
            Trace saved on disk; one-time <code className="mono">trace_processor_shell</code> download needed
            to parse it.
          </span>
          <Button
            size="sm"
            shape="pill"
            type="button"
            variant="outline"
            disabled={phase === 'downloading'}
            onClick={() => void captureControl.confirmTraceProcessorDownload()}
          >
            {phase === 'downloading' ? 'Downloading…' : 'Download & parse'}
          </Button>
        </div>
      )}
      {captureControl?.error && (
        <p className="sv-perfetto-error" role="alert">
          {captureControl.error}
        </p>
      )}
    </section>
  );
}

export function PerfettoSlowFramePhasesSection({
  jank,
  perfetto,
  timelinePerfetto,
}: {
  jank: JankFinding;
  perfetto: VisitSummaryPerfettoMeta;
  timelinePerfetto?: VisitTimelinePerfetto | null;
}) {
  if (jank.slowFramePhases.length === 0) return null;

  const cpuTimeline = timelinePerfetto?.cpuFrames ?? null;
  const vsyncEstimated =
    cpuTimeline?.vsyncPeriodEstimated === true || jank.notes.some((n) => n.includes('HW_VSYNC'));
  const vsyncMs = cpuTimeline?.vsyncPeriodMs ?? jank.vsyncPeriodMs ?? perfetto.vsyncPeriodMs;
  const maxPhaseTotal = Math.max(1, ...jank.slowFramePhases.map((p) => p.totalMs));
  const phasesTruncated = isSectionTruncated(perfetto.truncatedSections, ['slices', 'cpu_frames']);
  const isApprox = perfetto.approximate || phasesTruncated;

  return (
    <section
      className="sv-section"
      data-confidence={isApprox ? 'approximate' : 'measured'}
      aria-label="Slow CPU frame phases"
    >
      <div className="sv-section-head">
        <h3 className="overline">
          Slow CPU frame phases
          {vsyncMs !== null
            ? ` · > ${Number.isInteger(vsyncMs) ? vsyncMs : vsyncMs.toFixed(2)} ms${vsyncEstimated ? ' (est.)' : ''}`
            : ''}
        </h3>
        <span className="sv-section-meta mono">
          {cpuTimeline
            ? `${cpuTimeline.slowCpuFrames} of ${cpuTimeline.totalFrames} frames`
            : jank.slowCpuFrames !== null
              ? `${jank.slowCpuFrames} slow CPU`
              : `${jank.slowFramePhases.length} phases`}
        </span>
      </div>
      {phasesTruncated && (
        <p className="sv-perfetto-caveat mono">
          Lower bound: slice or CPU frame query reached its limit before this visit ended.
        </p>
      )}
      <ul className="sv-phase-list mono">
        {jank.slowFramePhases.slice(0, 6).map((phase) => {
          const group = classifySummaryPhaseName(phase.phase);
          const pct = Math.max(4, Math.min(100, (phase.totalMs / maxPhaseTotal) * 100));
          const threadTag = group === 'render' ? 'RT' : 'UI';
          const totalText = formatConfidenceValue(
            formatMsCompact(phase.totalMs),
            isApprox ? 'approximate' : 'measured',
          );
          const maxText = formatConfidenceValue(
            formatMsCompact(phase.maxMs),
            isApprox ? 'approximate' : 'measured',
          );
          return (
            <li className="sv-phase-row" key={phase.phase}>
              <div className="sv-phase-top">
                <span className="sv-phase-name">
                  <span>{phase.phase}</span>{' '}
                  <span className="sv-tag">
                    {threadTag} · {phase.count}×
                  </span>
                </span>
                <strong className={isApprox ? 'sv-val--approx' : undefined}>
                  {totalText} (max {maxText})
                </strong>
              </div>
              <div className="sv-phase-bar" data-group={group}>
                <span style={{ width: `${pct.toFixed(1)}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function PerfettoThreadStateSection({
  mainThreadBlocked,
  perfetto,
  timelinePerfetto,
}: {
  mainThreadBlocked: MainThreadBlockedFinding;
  perfetto: VisitSummaryPerfettoMeta;
  timelinePerfetto?: VisitTimelinePerfetto | null;
}) {
  const threadState = mainThreadBlocked.threadState;
  if (threadState === null) return null;

  const { totalMs, rows } = computeThreadStateBreakdown(threadState);
  const confidence = mainThreadBlocked.confidence;
  const isApprox = confidence === 'approximate';
  const truncated = isSectionTruncated(perfetto.truncatedSections, ['thread_states']);
  const topIoWait = summarizeTopIoWait(timelinePerfetto?.threadState?.segments);

  const barAriaLabel = rows
    .map((r) => `${r.label} ${Math.round(r.pct)}% (${formatMsCompact(r.ms)})`)
    .join(', ');

  return (
    <section className="sv-section" data-confidence={confidence} aria-label="Main thread scheduler states">
      <div className="sv-section-head">
        <h3 className="overline">Main thread state · Perfetto</h3>
        <div className="sv-section-badges">
          {truncated && <span className="sv-tag sv-tag--3p">Lower bound</span>}
          <span className={`sv-tag ${confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}>
            {confidence}
          </span>
          <span className={`sv-section-meta mono ${isApprox ? 'sv-val--approx' : ''}`}>
            {formatConfidenceValue(formatMsCompact(totalMs), confidence)}
          </span>
        </div>
      </div>

      <div
        className={`sv-state-bar ${isApprox ? 'sv-state-bar--approx' : ''}`}
        role="img"
        aria-label={barAriaLabel}
      >
        {rows.map((row) =>
          row.pct > 0 ? (
            <span
              key={row.key}
              className={`sv-state-seg sv-state-seg--${row.key}`}
              style={{ width: `${row.pct.toFixed(2)}%` }}
            />
          ) : null,
        )}
      </div>

      <table className="sv-state-table mono" aria-label="Main thread state durations">
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-state={row.key}>
              <th scope="row">
                <span className="sv-state-label">
                  <span className={`sv-swatch sv-swatch--${row.key}`} aria-hidden="true" />
                  <span>{row.label}</span>
                </span>
              </th>
              <td className="sv-state-pct">{Math.round(row.pct)}%</td>
              <td
                className={`sv-state-ms ${row.key === 'io_wait' && row.ms > 0 ? 'sv-state-ms--io' : ''} ${isApprox ? 'sv-val--approx' : ''}`}
              >
                <strong>{formatConfidenceValue(formatMsCompact(row.ms), confidence)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {topIoWait && (
        <p className="sv-perfetto-caveat mono">
          Top IO wait kernel fn: <strong>{topIoWait.fn}</strong> ({formatMsCompact(topIoWait.ms)})
        </p>
      )}
    </section>
  );
}

export function PerfettoGcSection({ gc, perfetto }: { gc: GcFinding; perfetto: VisitSummaryPerfettoMeta }) {
  if (!gc.available) return null;

  const confidence = gc.confidence;
  const isApprox = confidence === 'approximate';
  const truncated = isSectionTruncated(perfetto.truncatedSections, ['gc', 'gc_waits']);

  return (
    <section className="sv-section" data-confidence={confidence} aria-label="Garbage collection">
      <div className="sv-section-head">
        <h3 className="overline">Garbage collection · Perfetto</h3>
        <div className="sv-section-badges">
          {truncated && <span className="sv-tag sv-tag--3p">Lower bound</span>}
          <span className={`sv-tag ${confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}>
            {confidence}
          </span>
        </div>
      </div>

      {gc.count === 0 ? (
        <p className="sv-kv-line mono">
          <span>
            {isApprox ? '~0' : '0'} GC events observed during this visit
            {truncated ? ' (lower bound — GC query hit limit)' : ''}.
          </span>
        </p>
      ) : (
        <div className="sv-gc-metrics mono">
          <span>
            <strong className={isApprox ? 'sv-val--approx' : undefined}>
              {isApprox ? `~${gc.count}` : gc.count}
            </strong>{' '}
            {gc.count === 1 ? 'event' : 'events'}
          </span>
          <span>
            Total{' '}
            <strong className={isApprox ? 'sv-val--approx' : undefined}>
              {formatConfidenceValue(formatMsCompact(gc.totalMs), confidence)}
            </strong>
          </span>
          {gc.maxMs !== null && (
            <span>
              Max{' '}
              <strong className={isApprox ? 'sv-val--approx' : undefined}>
                {formatConfidenceValue(formatMsCompact(gc.maxMs), confidence)}
              </strong>
            </span>
          )}
          {gc.pauseMs !== null && (
            <span>
              Pause{' '}
              <strong className={isApprox ? 'sv-val--approx' : undefined}>
                {formatConfidenceValue(formatMsCompact(gc.pauseMs), confidence)}
              </strong>
            </span>
          )}
          {gc.freedBytes !== null && (
            <span>
              Freed{' '}
              <strong className={isApprox ? 'sv-val--approx' : undefined}>
                {formatConfidenceValue(formatBytesCompact(gc.freedBytes), confidence)}
              </strong>
            </span>
          )}
        </div>
      )}
    </section>
  );
}
