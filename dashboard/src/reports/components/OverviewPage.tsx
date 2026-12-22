import { Fragment, useMemo } from 'react';
import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import {
  buildBarGaugeModel,
  buildComparisonStripModel,
  buildFindingsModel,
  buildLateFramesModel,
  buildOverviewStatTiles,
  buildScatterModel,
} from '../lib/overviewModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { serializeReportsUrlState, type ReportsRouteState } from '../lib/urlState.ts';
import { BarGauge, EvidenceChip, Panel, StatTile, StatusChip, type TimeRangePreset } from '../ui/index.ts';
import { LateFramesChart } from './LateFramesChart.tsx';
import { VisitsScatterChart } from './VisitsScatterChart.tsx';
import './overviewPage.css';

export interface OverviewPageProps {
  route: ReportsRouteState;
  timeRange: TimeRangePreset;
  resolvedTheme: ResolvedReportsTheme;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  activeSession: ReportsSessionListItem | null;
  detailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  previousComparable: ReportsSessionListItem | null;
  comparison: SessionComparisonAnalysis | null;
  onRetryDetail: () => void;
  onRefresh: () => void;
  onOpenScreen: (screenKey: string | null) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

/** Reports Overview page rendering R2 analysis output from R4 session data (ADR 0006). */
export function OverviewPage({
  route,
  timeRange,
  resolvedTheme,
  sessionsState,
  activeSession,
  detailState,
  previousComparable,
  comparison,
  onRetryDetail,
  onRefresh,
  onOpenScreen,
  onOpenCompare,
}: OverviewPageProps) {
  const analysis = detailState.status === 'ready' ? (detailState.data?.analysis ?? null) : null;

  const statTiles = useMemo(
    () => (analysis ? buildOverviewStatTiles(analysis, comparison, previousComparable) : []),
    [analysis, comparison, previousComparable],
  );
  const scatterModel = useMemo(
    () => (analysis ? buildScatterModel(analysis, timeRange) : null),
    [analysis, timeRange],
  );
  const gaugeModel = useMemo(() => (analysis ? buildBarGaugeModel(analysis) : null), [analysis]);
  const findingsModel = useMemo(() => (analysis ? buildFindingsModel(analysis) : []), [analysis]);
  const lateFramesModel = useMemo(
    () => (analysis ? buildLateFramesModel(analysis, timeRange) : null),
    [analysis, timeRange],
  );
  const comparisonStrip = useMemo(
    () =>
      activeSession && analysis
        ? buildComparisonStripModel(previousComparable, activeSession.id, comparison)
        : null,
    [activeSession, analysis, previousComparable, comparison],
  );

  const buildRouteHref = (patch: Partial<ReportsRouteState>) => {
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '/reports';
    const search = typeof window !== 'undefined' ? window.location.search : '';
    return `${pathname}${serializeReportsUrlState({ ...route, ...patch }, search)}`;
  };

  const buildScreenHref = (screenKey: string | null) =>
    buildRouteHref({ menu: 'screens', screen: screenKey });

  const buildCompareHref = (beforeId: string, afterId: string) =>
    buildRouteHref({ menu: 'compare', screen: null, before: beforeId, after: afterId });

  if (sessionsState.status === 'loading') {
    return (
      <Panel title="Loading session overview">
        <p className="r-placeholder-copy">Loading recorded sessions from the local Lionscope server.</p>
      </Panel>
    );
  }

  if (sessionsState.status === 'ready' && (sessionsState.data?.sessions.length ?? 0) === 0) {
    return (
      <Panel title="No recorded sessions yet">
        <p className="r-placeholder-copy">
          Start profiling an app in Live Profiler to record a session automatically. Completed and live
          sessions appear here as soon as recording starts.
        </p>
        <div className="r-overview-empty-cta">
          <a className="r-ctl r-ctl--primary" href="/">
            Open Live Profiler
          </a>
        </div>
      </Panel>
    );
  }

  if (!activeSession) {
    return null;
  }

  if (detailState.status === 'loading' || detailState.status === 'idle') {
    return (
      <Panel title="Loading session overview" meta={activeSession.title}>
        <p className="r-placeholder-copy">Loading session records and analysis from the local store.</p>
      </Panel>
    );
  }

  if (detailState.status === 'error' || !detailState.data || !analysis) {
    return (
      <Panel
        title="Could not load session overview"
        meta={activeSession.id}
        actions={
          <button type="button" className="r-ctl" onClick={onRetryDetail}>
            Retry
          </button>
        }
      >
        <p className="r-placeholder-copy" role="alert">
          {detailState.error ?? `Failed to load session "${activeSession.id}".`}
        </p>
      </Panel>
    );
  }

  const detail = detailState.data;
  const isRecording = detail.active || detail.session.header.status === 'recording';
  const isInterrupted = !isRecording && detail.session.header.status === 'interrupted';
  const hasTruncations = analysis.truncations.length > 0 || detail.droppedTrailingLine;

  return (
    <>
      {isRecording && (
        <div className="r-overview-banner" role="status">
          <p className="r-overview-banner-copy">
            <strong>Recording in progress.</strong> Numbers below reflect visits, startups, and 10-second
            buckets flushed so far; ongoing screens update once they settle.
          </p>
          <button type="button" className="r-ctl" onClick={onRefresh}>
            Refresh
          </button>
        </div>
      )}

      {(isInterrupted || hasTruncations) && (
        <div className="r-overview-banner r-overview-banner--quiet" role="status">
          <p className="r-overview-banner-copy">
            {isInterrupted ? 'This recording was interrupted before ending cleanly. ' : ''}
            {hasTruncations
              ? 'Capture bounds or an incomplete trailing line truncated part of this recording.'
              : 'Showing the records safely written before interruption.'}
          </p>
        </div>
      )}

      <Panel className="r-overview-headline-card">
        <div className="r-overview-headline-main">
          <p className="r-overview-overline">In short</p>
          <p className="r-overview-headline-text">{analysis.headline}</p>
        </div>
        <div className="r-overview-legend" aria-label="Evidence key">
          <EvidenceChip level="MEASURED" note="recorded directly" />
          <EvidenceChip level="SUSPECTED" note="happened at the same time, not proven" />
        </div>
      </Panel>

      <div className="r-overview-stats" aria-label="Key session metrics">
        {statTiles.map((tile) => (
          <StatTile
            key={tile.id}
            title={tile.title}
            value={tile.value}
            unit={tile.unit}
            tone={tile.tone}
            subtitle={tile.subtitle}
            subtitleTone={tile.subtitleTone}
            sparkline={tile.sparkline}
            sparklineMax={tile.sparklineMax}
            sparklineAriaLabel={tile.sparklineAriaLabel}
          />
        ))}
      </div>

      {scatterModel && (
        <VisitsScatterChart
          model={scatterModel}
          resolvedTheme={resolvedTheme}
          buildScreenHref={(screenKey) => buildScreenHref(screenKey)}
          onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
        />
      )}

      <div className="r-overview-split">
        <Panel title="Screens, slowest first" meta="median · click for details" padding="none">
          {gaugeModel && (
            <BarGauge
              ariaLabel="Screens ranked slowest first by median time to ready"
              max={gaugeModel.maxMs}
              emptyMessage={gaugeModel.emptyMessage}
              items={gaugeModel.items.map((item) => ({
                ...item,
                href: buildScreenHref(item.id),
                onSelect: () => onOpenScreen(item.id),
              }))}
            />
          )}
        </Panel>

        <Panel title="Findings" meta="up to 3 longest waits" padding="none">
          {findingsModel.length === 0 ? (
            <p className="r-overview-findings-empty">{analysis.headline}</p>
          ) : (
            <ol className="r-findings-list">
              {findingsModel.map((finding) => {
                const targetScreenKey = finding.screenKey;
                return (
                  <li key={finding.id} className="r-finding-item">
                    <div className="r-finding-top">
                      <span className="r-finding-heading">
                        <StatusChip tone={finding.status} label={finding.statusLabel} />
                        <strong className="r-finding-title">{finding.title}</strong>
                      </span>
                      <span className="r-mono r-finding-metric">{finding.metricLabel}</span>
                    </div>
                    <p className="r-finding-summary">{finding.summary}</p>
                    {finding.confirmNote && <p className="r-finding-confirm">{finding.confirmNote}</p>}
                    <div className="r-finding-meta">
                      <EvidenceChip level={finding.evidence} />
                      {finding.secondarySuspectedNote && (
                        <>
                          <EvidenceChip level="SUSPECTED" />
                          <span className="r-finding-suspected-note">{finding.secondarySuspectedNote}</span>
                        </>
                      )}
                      <a
                        href={buildScreenHref(targetScreenKey)}
                        className="r-inline-link"
                        onClick={(event) => {
                          if (
                            event.metaKey ||
                            event.ctrlKey ||
                            event.shiftKey ||
                            event.altKey ||
                            event.button !== 0
                          ) {
                            return;
                          }
                          event.preventDefault();
                          onOpenScreen(targetScreenKey);
                        }}
                      >
                        Open in Screens{' '}
                        <span className="r-sr-only">
                          (
                          {finding.screenLabel
                            ? finding.kind === 'late_frame_cluster'
                              ? `${finding.screenLabel}, late frames`
                              : finding.screenLabel
                            : finding.title}
                          )
                        </span>
                      </a>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </Panel>
      </div>

      {lateFramesModel && <LateFramesChart model={lateFramesModel} resolvedTheme={resolvedTheme} />}

      {comparisonStrip && (
        <Panel padding="compact" className="r-overview-compare">
          <p className="r-overview-compare-copy">
            <strong>Compared with {comparisonStrip.beforeLabel}:</strong>{' '}
            {comparisonStrip.kind === 'changes'
              ? comparisonStrip.highlights.map((highlight, index) => (
                  <Fragment key={highlight.label}>
                    {index > 0 ? ', ' : ''}
                    {highlight.label}{' '}
                    <span
                      className={highlight.tone === 'good' ? 'r-mono r-delta-good' : 'r-mono r-delta-bad'}
                    >
                      {highlight.deltaText}
                    </span>
                  </Fragment>
                ))
              : comparisonStrip.fallbackText}
          </p>
          <a
            href={buildCompareHref(comparisonStrip.beforeId, comparisonStrip.afterId)}
            className="r-ctl"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                return;
              }
              event.preventDefault();
              onOpenCompare(comparisonStrip.beforeId, comparisonStrip.afterId);
            }}
          >
            See comparison
          </a>
        </Panel>
      )}
    </>
  );
}
