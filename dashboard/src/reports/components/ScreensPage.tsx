import { useMemo } from 'react';
import type { ScreenAnalysis, SessionReportAnalysis } from '@lionscope/protocol/reports';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import {
  buildScreenClaimPanels,
  buildScreenWaterfall,
  buildScreensSummary,
  buildScreensTableRows,
  buildSelectedScreenTiles,
  describeMissingTimeToReady,
  describeSingleVisit,
  resolveSelectedScreen,
  type ScreensTableRow,
} from '../lib/screensModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import {
  DataTable,
  Disclosure,
  EvidenceChip,
  Panel,
  Sparkline,
  StatTile,
  StatusChip,
  Waterfall,
  createReportsColumnHelper,
} from '../ui/index.ts';
import { ScreenDetails } from '../pages/details/index.tsx';
import './screensPage.css';

const rowHelper = createReportsColumnHelper<ScreensTableRow>();
const SCREEN_COLUMNS = rowHelper.columns([
  rowHelper.accessor('label', { header: 'Screen or action' }),
  rowHelper.accessor('medianMs', {
    header: 'Median',
    cell: (info) => info.row.original.medianText,
    sortUndefined: 'last',
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.accessor('slowestMs', {
    header: 'Slowest',
    cell: (info) => info.row.original.slowestText,
    sortUndefined: 'last',
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.accessor('visitCount', {
    header: 'Visits',
    cell: (info) => `${info.getValue()}×`,
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.accessor('statusRank', {
    header: 'Status',
    cell: (info) => <StatusChip tone={info.row.original.status} label={info.row.original.statusLabel} />,
    sortDescFirst: true,
  }),
  rowHelper.display({
    id: 'sparkline',
    header: 'Each visit',
    cell: (info) => (
      <span className="r-screens-spark">
        <Sparkline
          bars={info.row.original.sparkline}
          ariaLabel={info.row.original.sparklineAriaLabel}
          barWidth={5}
          gap={2}
        />
        {info.row.original.sparklineNote && (
          <span className="r-screens-spark-note" aria-hidden="true">
            {info.row.original.sparklineNote}
          </span>
        )}
      </span>
    ),
  }),
  rowHelper.accessor('biggestMs', {
    header: 'Biggest time cost',
    cell: (info) => <span className="r-screens-biggest">{info.row.original.biggestText}</span>,
    sortUndefined: 'last',
    sortDescFirst: true,
  }),
]);

export interface ScreensPageProps {
  screenKey: string | null;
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
  onRetryDetail: () => void;
  onSelectScreen: (screenKey: string) => void;
}

/** Reports Screens page: per-screen table, selected-screen tiles, waterfall, evidence panels and Show details. */
export function ScreensPage({
  screenKey,
  resolvedTheme,
  sessionsState,
  activeSession,
  detailState,
  onRetryDetail,
  onSelectScreen,
}: ScreensPageProps) {
  const analysis = detailState.status === 'ready' ? (detailState.data?.analysis ?? null) : null;
  const rows = useMemo(() => (analysis ? buildScreensTableRows(analysis) : []), [analysis]);

  if (sessionsState.status === 'loading') {
    return <ScreensHeading summary={null} />;
  }
  if (sessionsState.status === 'ready' && (sessionsState.data?.sessions.length ?? 0) === 0) {
    return (
      <>
        <ScreensHeading summary={null} />
        <Panel title="No recorded sessions yet">
          <p className="r-placeholder-copy">
            Start profiling an app in Live Profiler to record a session. Screens appear here once a visit
            closes.
          </p>
        </Panel>
      </>
    );
  }
  if (!activeSession) return null;

  if (detailState.status === 'loading' || detailState.status === 'idle') {
    return (
      <>
        <ScreensHeading summary={null} />
        <Panel title="Loading screens" meta={activeSession.title}>
          <p className="r-placeholder-copy">Loading session records and analysis from the local store.</p>
        </Panel>
      </>
    );
  }
  if (detailState.status === 'error' || !analysis) {
    return (
      <>
        <ScreensHeading summary={null} />
        <Panel
          title="Could not load screens"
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
      </>
    );
  }

  if (analysis.screens.length === 0) {
    return (
      <>
        <ScreensHeading summary={null} />
        <Panel title="No screen visits recorded">
          <p className="r-placeholder-copy">
            This session has no closed screen visits yet. Screens appear once the app embeds the Lionscope SDK
            and a visit ends.
          </p>
        </Panel>
      </>
    );
  }

  const { screen, missingKey } = resolveSelectedScreen(analysis, screenKey);

  return (
    <>
      <ScreensHeading summary={buildScreensSummary(analysis)} />
      <Panel padding="none" className="r-screens-table-panel">
        <DataTable
          data={rows}
          columns={SCREEN_COLUMNS}
          getRowId={(row) => row.screenKey}
          selectedRowId={screen?.screenKey ?? null}
          onRowSelect={(row) => onSelectScreen(row.screenKey)}
          ariaLabel="Screens and actions in this session"
          minTableWidth="wide"
        />
      </Panel>
      {missingKey !== null && (
        <p className="r-screens-missing" role="status">
          This session has no screen <span className="r-mono">{missingKey}</span>. Showing the slowest screen
          instead.
        </p>
      )}
      {screen && (
        <SelectedScreen
          key={`${analysis.sessionId}:${screen.screenKey}`}
          sessionId={analysis.sessionId}
          analysis={analysis}
          screen={screen}
          resolvedTheme={resolvedTheme}
        />
      )}
    </>
  );
}

function ScreensHeading({ summary }: { summary: string | null }) {
  return (
    <div className="r-view-head">
      <h1 id="r-h-screens" className="r-view-title">
        Screens
      </h1>
      {summary && <span className="r-view-sub">{summary}</span>}
    </div>
  );
}

function SelectedScreen({
  sessionId,
  analysis,
  screen,
  resolvedTheme,
}: {
  sessionId: string;
  analysis: SessionReportAnalysis;
  screen: ScreenAnalysis;
  resolvedTheme: ResolvedReportsTheme;
}) {
  const tiles = buildSelectedScreenTiles(screen);
  const waterfall = buildScreenWaterfall(screen);
  const panels = buildScreenClaimPanels(screen);
  const missingReady = describeMissingTimeToReady(screen);
  const singleVisit = describeSingleVisit(screen);

  return (
    <section className="r-screen-selected" aria-labelledby="r-h-selected-screen">
      <div className="r-screen-selected-head">
        <h2 id="r-h-selected-screen" className="r-screen-selected-title">
          {screen.label}
        </h2>
        <StatusChip tone={screen.status} label={screen.statusLabel} />
      </div>
      <p className="r-screen-key r-mono">{screen.screenKey}</p>

      {(missingReady || singleVisit) && (
        <p className="r-screens-note" role="note">
          {missingReady ?? singleVisit}
        </p>
      )}

      <div className="r-screen-tiles" aria-label={`Timings for ${screen.label}`}>
        {tiles.map((tile) => (
          <StatTile
            key={tile.id}
            title={tile.title}
            value={tile.value}
            unit={tile.unit}
            tone={tile.tone}
            subtitle={tile.subtitle}
          />
        ))}
      </div>

      <Panel
        title={waterfall?.title ?? 'Where the time went'}
        headingLevel={3}
        padding="none"
        className="r-screen-wf"
      >
        {waterfall ? (
          <>
            <Waterfall
              segments={waterfall.segments}
              totalMs={waterfall.totalMs}
              summary={waterfall.summary}
              summaryNote={waterfall.summaryNote}
              ariaLabel={waterfall.ariaLabel}
              timing="aggregate"
            />
            <p className="r-screen-wf-note">
              Steps are ordered by size. The recording keeps the total time per kind of work, not the order in
              which it ran; open Show details for the exact timeline of one visit.
            </p>
          </>
        ) : (
          <p className="r-screen-wf-note">
            No waiting-path breakdown was recorded for this screen. Show details lists any spans that were
            kept.
          </p>
        )}
      </Panel>

      <div className="r-screen-claims">
        <Panel padding="compact" className="r-screen-claim">
          <p className="r-screen-claim-chip">
            <EvidenceChip level="MEASURED" note="recorded directly" />
          </p>
          {panels.measured.length === 0 ? (
            <p className="r-screen-claim-empty">
              Nothing about this screen was measured directly on the waiting path.
            </p>
          ) : (
            <ul className="r-screen-claim-list">
              {panels.measured.map((claim) => (
                <li key={claim.id}>
                  <strong>{claim.title}.</strong> {claim.summary}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel padding="compact" variant="suspected" className="r-screen-claim">
          <p className="r-screen-claim-chip">
            <EvidenceChip level="SUSPECTED" label="SUSPECTED · NOT PROVEN" />
          </p>
          {panels.suspected.length === 0 ? (
            <p className="r-screen-claim-empty">No unproven signals for this screen.</p>
          ) : (
            <ul className="r-screen-claim-list">
              {panels.suspected.map((claim) => (
                <li key={claim.id}>
                  <strong>{claim.title}.</strong> {claim.summary}
                  {claim.confirmNote && (
                    <span className="r-screen-confirm">
                      <span className="r-screen-confirm-label">What would confirm it:</span>{' '}
                      {claim.confirmNote}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {panels.advice.length > 0 && (
          <Panel padding="compact" className="r-screen-claim">
            <p className="r-screen-advice-title">
              Worth checking first <span className="r-screen-advice-sub">(suggestions, not a diagnosis)</span>
            </p>
            <ul className="r-screen-advice-list">
              {panels.advice.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </Panel>
        )}
      </div>

      <Disclosure
        label="Show details"
        openLabel="Hide details"
        subtitle="technical metrics, flame graph, spans"
        className="r-screen-details"
      >
        <ScreenDetails
          sessionId={sessionId}
          analysis={analysis}
          screen={screen}
          resolvedTheme={resolvedTheme}
        />
      </Disclosure>
    </section>
  );
}
