import { useEffect, useRef, type RefObject } from 'react';
import { formatConfidenceValue } from '../../lib/perfettoTimeline.ts';
import { screenColor } from '../../lib/screens.ts';
import {
  formatClockIso,
  formatMsCompact,
  httpDisplayPath,
  shortLibraryName,
  type ReportVisitPerfetto,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import type { VisitSummaryState } from '../../hooks/useScreenVisits.ts';
import type { SystemTraceCaptureControl } from '../../hooks/useSystemTraceCapture.ts';
import {
  PerfettoGcSection,
  PerfettoSlowFramePhasesSection,
  PerfettoThreadStateSection,
  PerfettoTraceCard,
} from './PerfettoSummarySections.tsx';

interface Props {
  visit: ScreenVisitListItem | null;
  summaryState: VisitSummaryState;
  visitIndex: number;
  totalVisits: number;
  deviceApiLevel?: number | null;
  canCaptureTrace?: boolean;
  captureControl?: SystemTraceCaptureControl;
  timelinePerfetto?: ReportVisitPerfetto | null;
  onExportPerfetto?: (url: string, captureId: string) => void;
  onBackToVisits?: () => void;
  onStepVisit?: (delta: -1 | 1) => void;
  onOpenTimeline?: () => void;
  onSelectHttp: (http: VisitHttpSummary) => void;
  /** True when rendered inside the Span Inspector's secondary "Visit summary" tab. */
  embeddedInInspector?: boolean;
  /** True when inspecting an offline report snapshot (hides Capture Perfetto & Export .pftrace). */
  offline?: boolean;
  timelineTriggerRef?: RefObject<HTMLButtonElement | null>;
  focusSummaryHttpRef?: RefObject<((httpId: number) => void) | null>;
}

function httpStatusClass(http: VisitHttpSummary): string {
  if (http.error || (http.status !== null && http.status >= 500)) return 'sv-http-status--err';
  if (http.status !== null && http.status >= 400) return 'sv-http-status--warn';
  return 'sv-http-status--ok';
}

function readyMethodLabel(method: ScreenVisitSummaryResponse['timeToReady']['method']): string {
  switch (method) {
    case 'lionscope_report_fully_drawn':
      return 'Lionscope.reportFullyDrawn()';
    case 'activity_report_fully_drawn':
      return 'Activity.reportFullyDrawn()';
    case 'heuristic':
      return 'quiet-gap heuristic';
    case 'unavailable':
      return 'unavailable';
  }
}

/**
 * Per-visit Summary panel (ADR 0005).
 * Shows Perfetto trace card (export / optional / API ≤ 28 unavailable), headline, notices
 * (truncated/untracked/dropped/carried-over/DB hidden/emulator/overhead), key readouts with
 * distinct approximate styling, Perfetto slow-frame phases, main-thread scheduler states, ART GC,
 * top libraries by main-thread self time, network by library, database, and unlinked background work.
 */
export function VisitSummaryView({
  visit,
  summaryState,
  visitIndex,
  totalVisits,
  deviceApiLevel = null,
  canCaptureTrace = false,
  captureControl,
  timelinePerfetto = null,
  onExportPerfetto,
  onBackToVisits,
  onStepVisit,
  onOpenTimeline,
  onSelectHttp,
  embeddedInInspector = false,
  offline = false,
  timelineTriggerRef,
  focusSummaryHttpRef,
}: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const { status, data, error, reload } = summaryState;

  useEffect(() => {
    if (!focusSummaryHttpRef || embeddedInInspector) return;
    focusSummaryHttpRef.current = (httpId: number) => {
      bodyRef.current?.querySelector<HTMLButtonElement>(`button[data-visit-http-id="${httpId}"]`)?.focus();
    };
    return () => {
      focusSummaryHttpRef.current = null;
    };
  }, [focusSummaryHttpRef, embeddedInInspector]);
  const screenName = data?.visit.screenName ?? visit?.screen.name ?? 'Screen visit';
  const className = data?.visit.screen?.className ?? visit?.screen.className ?? null;
  const visitId = data?.visit.id ?? visit?.id ?? null;
  const isLegacy = data?.visit.legacySdk ?? visit?.legacySdk ?? false;
  const isOngoing = data?.visit.ongoing ?? visit?.ongoing ?? false;
  const spanCount = visit?.spanCount ?? null;

  const headerNav = !embeddedInInspector && (
    <div className="sv-head">
      <div className="sv-nav-left">
        {onBackToVisits && (
          <button type="button" className="btn sv-btn-compact" onClick={onBackToVisits}>
            ← Visits
          </button>
        )}
        {onStepVisit && totalVisits > 1 && visitIndex >= 0 && (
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
      </div>

      {onOpenTimeline && (
        <div className="segmented" role="group" aria-label="Visit detail view">
          <button type="button" aria-pressed="true">
            Summary
          </button>
          <button type="button" aria-pressed="false" onClick={onOpenTimeline} ref={timelineTriggerRef}>
            Timeline
          </button>
        </div>
      )}
    </div>
  );

  if (status === 'loading' && data === null) {
    return (
      <>
        {headerNav}
        <div className="sv-body">
          <div className="sv-loading" role="status" aria-live="polite">
            <div className="sv-loading-row">
              <span className="sv-spinner" aria-hidden="true" />
              <span>
                Loading {visitId !== null ? `Visit #${visitId}` : 'visit'} summary ({screenName})…
              </span>
            </div>
            <div className="sv-skel" style={{ width: '70%' }} />
            <div className="sv-skel" style={{ width: '92%' }} />
            <div className="sv-kpi-grid">
              <div className="sv-skel sv-skel--card" />
              <div className="sv-skel sv-skel--card" />
              <div className="sv-skel sv-skel--card" />
              <div className="sv-skel sv-skel--card" />
            </div>
            <div className="sv-skel" style={{ width: '48%' }} />
            <div className="sv-skel" style={{ width: '100%', height: '24px' }} />
            <div className="sv-skel" style={{ width: '88%', height: '24px' }} />
          </div>
        </div>
      </>
    );
  }

  if (status === 'error' && data === null) {
    return (
      <>
        {headerNav}
        <div className="sv-body">
          <div className="sv-state-panel" data-tone="critical" role="alert">
            <p className="sv-state-title">Could not load visit summary</p>
            <p>{error ?? 'The server did not return a summary for this visit.'}</p>
            <div className="sv-state-actions">
              <button type="button" className="btn sv-btn-compact" onClick={reload}>
                Retry
              </button>
              {onBackToVisits && (
                <button type="button" className="btn sv-btn-compact" onClick={onBackToVisits}>
                  Back to visits
                </button>
              )}
            </div>
          </div>
        </div>
      </>
    );
  }

  if (data === null) {
    return (
      <>
        {headerNav}
        <div className="sv-body">
          <div className="sv-state-panel">
            <p className="sv-state-title">No visit selected</p>
            <p>Choose a screen visit to inspect its summary and span timeline.</p>
          </div>
        </div>
      </>
    );
  }

  const notices: { key: string; tone: 'warn' | 'quiet'; text: string }[] = [];
  const truncatedStats = data.methodStats?.truncated === true;
  const untrackedCount = data.methodStats?.untracked ?? 0;

  if (truncatedStats || untrackedCount > 0) {
    const parts: string[] = [];
    if (truncatedStats) parts.push('Method stats truncated at top 200 rows');
    if (untrackedCount > 0) parts.push(`${untrackedCount} methods untracked`);
    notices.push({ key: 'method-stats', tone: 'warn', text: `${parts.join(' · ')}.` });
  }

  for (const note of data.notes) {
    if (note.code === 'method_stats_truncated' && truncatedStats) continue;
    if (note.code === 'instrumentation_overhead') continue;
    const tone: 'warn' | 'quiet' = note.code === 'spans_carried_over' ? 'quiet' : 'warn';
    notices.push({ key: note.code, tone, text: note.message });
  }

  if (!data.dbLabelsAvailable && data.dbLabelsNote) {
    notices.push({ key: 'db-labels', tone: 'warn', text: data.dbLabelsNote });
  }

  if (data.overhead !== null) {
    notices.push({
      key: 'overhead',
      tone: 'quiet',
      text: `Instrumentation overhead lower bound: ~${formatMsCompact(data.overhead.lowerBoundMs)} (${data.overhead.calls.toLocaleString()} calls × ${Math.round(data.overhead.probeNsPerCall)} ns).`,
    });
  }

  const jankPct = data.jank.appJankPercent ?? data.jank.jankPercent;
  const mainBlockedMs = data.mainThreadBlocked.blockedMs;
  const perfetto = data.perfetto;
  const hasPerfetto = perfetto !== undefined;
  const effectiveApiLevel = perfetto?.apiLevel ?? deviceApiLevel;

  const jankLabel =
    data.jank.appJankFrames !== null
      ? 'Jank · FrameTimeline'
      : data.jank.jankFrames === null && data.jank.slowCpuFrames !== null
        ? 'CPU frames'
        : hasPerfetto && data.jank.slowCpuFrames !== null
          ? 'Jank · FrameMetrics'
          : 'Jank';

  const jankValue =
    jankPct !== null
      ? formatConfidenceValue(`${jankPct.toFixed(1)}%`, data.jank.confidence)
      : data.jank.slowCpuFrames !== null
        ? formatConfidenceValue(`${data.jank.slowCpuFrames} slow`, data.jank.confidence)
        : 'n/a';

  const jankSub =
    data.jank.appJankFrames !== null
      ? `${data.jank.appJankFrames} app · ${data.jank.surfaceFlingerJankFrames ?? 0} SF / ${data.jank.totalFrames} frames`
      : data.jank.jankFrames === null && data.jank.slowCpuFrames !== null
        ? `${data.jank.slowCpuFrames} / ${data.jank.totalFrames} frames (no SDK)`
        : hasPerfetto && data.jank.slowCpuFrames !== null
          ? `${data.jank.jankFrames ?? 0} / ${data.jank.totalFrames} SDK · ${data.jank.slowCpuFrames} slow CPU`
          : `${data.jank.jankFrames ?? 0} / ${data.jank.totalFrames} frames`;

  return (
    <>
      {headerNav}
      <div className="sv-body" ref={bodyRef}>
        <div className="sv-summary">
          {error !== null && (
            <div className="sv-notice sv-notice--critical sv-notice-row" role="alert">
              <span>Could not refresh visit summary: {error}</span>
              <button type="button" className="btn sv-btn-compact" onClick={reload}>
                Retry
              </button>
            </div>
          )}
          <div className="sv-title-block">
            <div className="sv-title-row">
              <span className="screen-swatch" data-color={screenColor(screenName)} aria-hidden="true" />
              <h2 className="sv-title">{screenName}</h2>
              {visitId !== null && <span className="sv-tag mono">Visit #{visitId}</span>}
              <span className="sv-tag mono">{formatMsCompact(data.visit.durationMs)}</span>
              {isOngoing && <span className="sv-tag sv-tag--measured">Ongoing</span>}
              {isLegacy && <span className="sv-tag sv-tag--3p">v15</span>}
              {data.visit.approximate && <span className="sv-tag sv-tag--approx">Approx</span>}
            </div>
            <p className="sv-class mono">
              {className ? `${className} · ` : ''}
              {formatClockIso(data.visit.enteredAt)}
            </p>
          </div>

          <PerfettoTraceCard
            perfetto={perfetto}
            deviceApiLevel={effectiveApiLevel}
            canCaptureTrace={offline ? false : canCaptureTrace}
            captureControl={offline ? undefined : captureControl}
            onExport={offline ? undefined : onExportPerfetto}
            offline={offline}
          />

          <p className="sv-headline-box">{data.headline}</p>

          {notices.length > 0 && (
            <div className="sv-notices" role="region" aria-label="Measurement notices">
              {notices.map((n) => (
                <p key={n.key} className={`sv-notice ${n.tone === 'quiet' ? 'sv-notice--quiet' : ''}`}>
                  {n.text}
                </p>
              ))}
            </div>
          )}

          {/* Key 2×2 instrument readouts with visual distinction for approximate findings. */}
          <div className="sv-kpi-grid">
            <div className="sv-kpi" data-confidence={data.timeToReady.confidence}>
              <div className="sv-kpi-head">
                <span className="overline">Time to ready</span>
                <span
                  className={`sv-tag ${data.timeToReady.confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}
                >
                  {data.timeToReady.confidence}
                </span>
              </div>
              <span
                className={`sv-kpi-val mono ${data.timeToReady.confidence === 'approximate' ? 'sv-kpi-val--approx' : ''}`}
              >
                {formatConfidenceValue(formatMsCompact(data.timeToReady.ms), data.timeToReady.confidence)}
              </span>
              <span className="sv-kpi-sub mono">{readyMethodLabel(data.timeToReady.method)}</span>
            </div>

            <div className="sv-kpi" data-confidence={data.mainThreadBlocked.confidence}>
              <div className="sv-kpi-head">
                <span className="overline">Main thread</span>
                <span
                  className={`sv-tag ${data.mainThreadBlocked.confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}
                >
                  {data.mainThreadBlocked.confidence}
                </span>
              </div>
              <span
                className={`sv-kpi-val mono ${mainBlockedMs >= 500 ? 'sv-kpi-val--crit' : mainBlockedMs >= 100 ? 'sv-kpi-val--warn' : ''} ${data.mainThreadBlocked.confidence === 'approximate' ? 'sv-kpi-val--approx' : ''}`}
              >
                {formatConfidenceValue(formatMsCompact(mainBlockedMs), data.mainThreadBlocked.confidence)}
              </span>
              <span className="sv-kpi-sub mono">
                {data.mainThreadBlocked.stallCount}{' '}
                {data.mainThreadBlocked.stallCount === 1 ? 'stall' : 'stalls'}
                {hasPerfetto && data.mainThreadBlocked.threadState !== null
                  ? ` · ${formatConfidenceValue(formatMsCompact(data.mainThreadBlocked.threadState.runningMs), data.mainThreadBlocked.confidence)} run`
                  : data.mainThreadBlocked.mainThreadSpanMs > 0
                    ? ` · ${formatMsCompact(data.mainThreadBlocked.mainThreadSpanMs)} spans`
                    : ''}
              </span>
            </div>

            <div className="sv-kpi" data-confidence={data.inflation.confidence}>
              <div className="sv-kpi-head">
                <span className="overline">Inflation</span>
                <span
                  className={`sv-tag ${data.inflation.confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}
                >
                  {data.inflation.confidence}
                </span>
              </div>
              <span
                className={`sv-kpi-val mono ${data.inflation.confidence === 'approximate' ? 'sv-kpi-val--approx' : ''}`}
              >
                {formatConfidenceValue(formatMsCompact(data.inflation.totalMs), data.inflation.confidence)}
              </span>
              <span className="sv-kpi-sub mono">
                {data.inflation.count} {data.inflation.count === 1 ? 'layout' : 'layouts'}
                {data.inflation.maxMs !== null ? ` · max ${formatMsCompact(data.inflation.maxMs)}` : ''}
              </span>
            </div>

            <div className="sv-kpi" data-confidence={data.jank.confidence}>
              <div className="sv-kpi-head">
                <span className="overline">{jankLabel}</span>
                <span
                  className={`sv-tag ${data.jank.confidence === 'measured' ? 'sv-tag--measured' : 'sv-tag--approx'}`}
                >
                  {data.jank.confidence}
                </span>
              </div>
              <span
                className={`sv-kpi-val mono ${(jankPct ?? 0) >= 15 ? 'sv-kpi-val--crit' : (jankPct ?? 0) >= 5 ? 'sv-kpi-val--warn' : ''} ${data.jank.confidence === 'approximate' ? 'sv-kpi-val--approx' : ''}`}
              >
                {jankValue}
              </span>
              <span className="sv-kpi-sub mono">{jankSub}</span>
            </div>
          </div>

          {hasPerfetto && (
            <>
              <PerfettoSlowFramePhasesSection
                jank={data.jank}
                perfetto={perfetto}
                timelinePerfetto={timelinePerfetto}
              />
              <PerfettoThreadStateSection
                mainThreadBlocked={data.mainThreadBlocked}
                perfetto={perfetto}
                timelinePerfetto={timelinePerfetto}
              />
              <PerfettoGcSection gc={data.gc} perfetto={perfetto} />
            </>
          )}

          {data.mainThreadBlocked.topCulprit && (
            <p className="sv-kv-line mono">
              <span>
                Top stall culprit: <strong>{data.mainThreadBlocked.topCulprit}</strong>
              </span>
            </p>
          )}

          {/* Top libraries by main-thread self time */}
          {data.topLibraries.available && data.topLibraries.libraries.length > 0 && (
            <section className="sv-section" aria-label="Top libraries on main thread">
              <div className="sv-section-head">
                <h3 className="overline">Top libraries · main-thread self time</h3>
                <span className="sv-section-meta mono">
                  {formatMsCompact(data.topLibraries.totalMainThreadSelfMs)} total
                </span>
              </div>
              <ul className="sv-lib-list">
                {data.topLibraries.libraries.slice(0, 6).map((lib) => (
                  <li className="sv-lib-row" key={lib.lib}>
                    <div className="sv-lib-top">
                      <span className="sv-lib-name mono" title={lib.lib}>
                        {lib.lib}
                      </span>
                      {lib.thirdParty && <span className="sv-tag sv-tag--3p">3P</span>}
                      <span className="sv-lib-figs mono">
                        {formatMsCompact(lib.selfMs)}{' '}
                        <span className="sv-lib-share">({lib.sharePercent.toFixed(1)}%)</span>
                      </span>
                    </div>
                    <div className="sv-lib-bar" data-third-party={lib.thirdParty}>
                      <span style={{ width: `${Math.max(4, Math.min(100, lib.sharePercent))}%` }} />
                    </div>
                    {lib.topSpan && (
                      <span className="sv-lib-top-span mono">
                        Top: {lib.topSpan.name} ({formatMsCompact(lib.topSpan.selfMs)})
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Network by library + clickable requests */}
          <section className="sv-section" aria-label="Network during visit">
            <div className="sv-section-head">
              <h3 className="overline">Network · by library</h3>
              <span className="sv-section-meta mono">
                {data.network.requestCount} {data.network.requestCount === 1 ? 'call' : 'calls'}
                {data.network.thirdPartyRequestCount > 0
                  ? ` · ${data.network.thirdPartyRequestCount} 3P (${formatMsCompact(data.network.thirdPartyDurationMs)})`
                  : ''}
              </span>
            </div>
            {data.requests.length > 0 ? (
              <ul className="sv-mini-list">
                {data.requests.slice(0, 8).map((req) => (
                  <li className="sv-mini-item" key={req.id}>
                    <button
                      type="button"
                      className="sv-mini-btn"
                      data-visit-http-id={req.id}
                      onClick={() => onSelectHttp(req)}
                      title={`${req.method} ${req.url}`}
                    >
                      <span className={`sv-http-status ${httpStatusClass(req)}`}>
                        {req.status ?? (req.error ? 'ERR' : '…')}
                      </span>
                      <span className="sv-mini-path mono">
                        {req.method} {httpDisplayPath(req)}
                        <span className="sv-mini-sub">
                          {shortLibraryName(req.lib)}
                          {data.network.byLibrary.find((l) => l.lib === req.lib)?.thirdParty ? ' · 3P' : ''}
                          {req.startup ? ' · startup' : ''}
                          {req.mockId ? ' · mocked' : ''}
                        </span>
                      </span>
                      <span className="mono">{formatMsCompact(req.durationMs)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sv-kv-line">No HTTP requests recorded during this visit.</p>
            )}
          </section>

          {/* Database */}
          {data.db.available && (
            <section className="sv-section" aria-label="Database queries">
              <div className="sv-section-head">
                <h3 className="overline">Database</h3>
                <span className="sv-section-meta mono">
                  {data.db.queryCount} {data.db.queryCount === 1 ? 'query' : 'queries'} ·{' '}
                  {formatMsCompact(data.db.totalMs)}
                </span>
              </div>
              {data.db.queryCount > 0 ? (
                <>
                  <p className="sv-kv-line mono">
                    <span>
                      Main thread:{' '}
                      <strong style={data.db.mainThreadCount > 0 ? { color: 'var(--jank-text)' } : undefined}>
                        {data.db.mainThreadCount} ({formatMsCompact(data.db.mainThreadMs)})
                      </strong>
                    </span>
                    <span>
                      Background:{' '}
                      <strong>
                        {data.db.backgroundCount} ({formatMsCompact(data.db.backgroundMs)})
                      </strong>
                    </span>
                  </p>
                  {data.db.slowestQuery && (
                    <p className="sv-kv-line mono">
                      <span>
                        Slowest: <strong>{data.db.slowestQuery.name}</strong> (
                        {formatMsCompact(data.db.slowestQuery.ms)})
                      </span>
                    </p>
                  )}
                </>
              ) : (
                <p className="sv-kv-line">No Room / SQLite queries recorded during this visit.</p>
              )}
            </section>
          )}

          {/* Async work (image loads & non-HTTP async spans excluded from main-thread self time) */}
          {data.asyncWork.spanCount > 0 && (
            <section
              className="sv-section"
              data-confidence={data.asyncWork.confidence}
              aria-label="Async work during visit"
            >
              <div className="sv-section-head">
                <h3 className="overline">
                  {data.asyncWork.imageCount === data.asyncWork.spanCount
                    ? 'Async · images'
                    : data.asyncWork.imageCount > 0
                      ? 'Async · images & other'
                      : 'Async · other'}
                </h3>
                {data.asyncWork.confidence === 'approximate' ? (
                  <span className="sv-tag sv-tag--approx">approx</span>
                ) : (
                  <span className="sv-section-meta mono">
                    {data.asyncWork.spanCount} {data.asyncWork.spanCount === 1 ? 'span' : 'spans'} ·{' '}
                    {formatMsCompact(data.asyncWork.wallMs)} wall
                  </span>
                )}
              </div>
              <p className="sv-kv-line mono">
                {data.asyncWork.confidence === 'approximate' ? (
                  <span>
                    <strong>
                      {data.asyncWork.spanCount} {data.asyncWork.spanCount === 1 ? 'span' : 'spans'}
                    </strong>{' '}
                    ({formatMsCompact(data.asyncWork.wallMs)} wall
                    {data.asyncWork.maxDurationMs !== null
                      ? ` · max ${formatMsCompact(data.asyncWork.maxDurationMs)}`
                      : ''}
                    )
                  </span>
                ) : (
                  data.asyncWork.maxDurationMs !== null && (
                    <span>max {formatMsCompact(data.asyncWork.maxDurationMs)}</span>
                  )
                )}
                {data.asyncWork.byLibrary.slice(0, 4).map((entry) => (
                  <span key={entry.lib} title={entry.lib}>
                    {shortLibraryName(entry.lib)} {entry.spanCount} ({formatMsCompact(entry.wallMs)} wall)
                  </span>
                ))}
              </p>
            </section>
          )}

          {/* Unlinked background work ("during this visit", never "caused by") */}
          {data.backgroundWork.spanCount > 0 && (
            <section className="sv-section" aria-label="Unlinked background work during visit">
              <div className="sv-section-head">
                <h3 className="overline">During this visit · unlinked background</h3>
                <span className="sv-tag sv-tag--approx">approx</span>
              </div>
              <p className="sv-kv-line mono">
                <span>
                  <strong>{data.backgroundWork.spanCount} spans</strong> (
                  {formatMsCompact(data.backgroundWork.totalSpanMs)})
                </span>
                {data.backgroundWork.byLibrary.slice(0, 4).map((b) => (
                  <span key={b.lib}>
                    {shortLibraryName(b.lib)} {formatMsCompact(b.totalSpanMs)}
                  </span>
                ))}
              </p>
            </section>
          )}
        </div>
      </div>

      {!embeddedInInspector && onOpenTimeline && (
        <div className="sv-footer">
          <span className="mono sv-head-meta">
            {isLegacy
              ? 'Legacy SDK (v15) · no v16 spans'
              : spanCount !== null
                ? `${spanCount} ${spanCount === 1 ? 'span' : 'spans'}`
                : 'Protocol 16 spans'}
          </span>
          <button type="button" className="btn btn--primary sv-btn-compact" onClick={onOpenTimeline}>
            Open Span Timeline
          </button>
        </div>
      )}
    </>
  );
}
