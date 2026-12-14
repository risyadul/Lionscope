import { lazy, Suspense, useState } from 'react';
import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import {
  ArrowLeft,
  ArrowLeftRight,
  Calendar,
  Contrast,
  LayoutDashboard,
  List,
  Moon,
  Smartphone,
  Sun,
} from 'lucide-react';
import {
  buildVariableBarItems,
  exportReportsSession,
  formatSessionOptionLabel,
  saveExportedSession,
  formatSessionStatus,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
import { describeActionError } from '../lib/sessionActions.ts';
import {
  REPORTS_THEME_LABELS,
  nextReportsThemeMode,
  type ReportsThemeMode,
  type ResolvedReportsTheme,
} from '../lib/theme.ts';
import {
  REPORTS_MENUS,
  REPORTS_MENU_LABELS,
  type ReportsMenu,
  type ReportsRouteState,
} from '../lib/urlState.ts';
import {
  Panel,
  ReportsSelect,
  ThresholdLegend,
  TimeRangePicker,
  VariableBar,
  type ReportsSelectOption,
  type TimeRangePreset,
} from '../ui/index.ts';
import { OverviewPage } from './OverviewPage.tsx';
import './reportsShell.css';

// Screens (with its flame graph) loads on first visit. The Reports entry chunk still grows by the UI kit
// modules Screens reaches through the kit barrel (Base UI Tabs and Waterfall); the Profiler bundle does not.
const ScreensPage = lazy(() =>
  import('./ScreensPage.tsx').then((module) => ({ default: module.ScreensPage })),
);
const SessionsPage = lazy(() =>
  import('./SessionsPage.tsx').then((module) => ({ default: module.SessionsPage })),
);
const ComparePage = lazy(() =>
  import('./ComparePage.tsx').then((module) => ({ default: module.ComparePage })),
);

export interface ReportsShellProps {
  route: ReportsRouteState;
  onSelectMenu: (menu: ReportsMenu) => void;
  onSelectSession: (sessionId: string) => void;
  onClearSession?: () => void;
  timeRange: TimeRangePreset;
  onTimeRangeChange: (preset: TimeRangePreset) => void;
  themeMode: ReportsThemeMode;
  resolvedTheme: ResolvedReportsTheme;
  onCycleTheme: () => void;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  activeSession: ReportsSessionListItem | null;
  /** The session the header picker, variable bar and Export describe (the "after" session on Compare). */
  headerSession?: ReportsSessionListItem | null;
  missingSessionId?: string | null;
  sessionDetailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  previousComparable?: ReportsSessionListItem | null;
  overviewComparison?: SessionComparisonAnalysis | null;
  onRetryLoad: () => void;
  onRetryDetail: () => void;
  onRefreshOverview: () => void;
  onOpenScreen: (screenKey: string | null) => void;
  onSelectScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
  onSessionsChanged: () => void;
  onSessionDeleted: (sessionId: string) => void;
  onOpenOverview: (sessionId: string) => void;
  onChangeComparePair: (beforeId: string | null, afterId: string | null) => void;
}

function MenuIcon({ menu }: { menu: ReportsMenu }) {
  switch (menu) {
    case 'overview':
      return <LayoutDashboard size={16} aria-hidden="true" />;
    case 'screens':
      return <Smartphone size={16} aria-hidden="true" />;
    case 'sessions':
      return <List size={16} aria-hidden="true" />;
    case 'compare':
      return <ArrowLeftRight size={16} aria-hidden="true" />;
  }
}

function ThemeIcon({ mode }: { mode: ReportsThemeMode }) {
  switch (mode) {
    case 'light':
      return <Sun size={14} aria-hidden="true" />;
    case 'dark':
      return <Moon size={14} aria-hidden="true" />;
    case 'system':
      return <Contrast size={14} aria-hidden="true" />;
  }
}

/** Standalone shell for `/reports`: header controls, sidebar navigation, variable bar, and page slot. */
export function ReportsShell({
  route,
  onSelectMenu,
  onSelectSession,
  onClearSession,
  timeRange,
  onTimeRangeChange,
  themeMode,
  resolvedTheme,
  onCycleTheme,
  sessionsState,
  activeSession,
  headerSession: headerSessionProp,
  missingSessionId = null,
  sessionDetailState,
  previousComparable = null,
  overviewComparison = null,
  onRetryLoad,
  onRetryDetail,
  onRefreshOverview,
  onOpenScreen,
  onSelectScreen,
  onOpenCompare,
  onSessionsChanged,
  onSessionDeleted,
  onOpenOverview,
  onChangeComparePair,
}: ReportsShellProps) {
  const sessionList = sessionsState.data?.sessions ?? [];
  const sessionOptions: ReportsSelectOption[] = sessionList.map((item) => ({
    value: item.id,
    label: formatSessionOptionLabel(item),
    description: `${item.header.app.packageName} · ${formatSessionStatus(item.status)}`,
  }));

  const sessionPlaceholder =
    sessionsState.status === 'loading'
      ? 'Loading…'
      : sessionsState.status === 'error'
        ? 'Unavailable'
        : missingSessionId !== null && sessionOptions.length > 0
          ? 'Session not found — pick another'
          : 'No recordings yet';

  const headerSession = headerSessionProp === undefined ? activeSession : headerSessionProp;
  const breadcrumbApp = headerSession
    ? headerSession.header.app.packageName
    : missingSessionId !== null
      ? 'Session not found'
      : sessionsState.status === 'loading'
        ? 'Loading sessions…'
        : 'No session selected';

  const nextTheme = nextReportsThemeMode(themeMode);
  const themeAria =
    themeMode === 'system'
      ? `Color theme: System (currently ${resolvedTheme}). Switch to ${REPORTS_THEME_LABELS[nextTheme]}`
      : `Color theme: ${REPORTS_THEME_LABELS[themeMode]}. Switch to ${REPORTS_THEME_LABELS[nextTheme]}`;

  const variableItems = buildVariableBarItems(headerSession);
  // Screens shows whole-session R2 analysis, so its range is fixed; Overview keeps its own choice.
  const timeRangeLocked = route.menu === 'screens';

  return (
    <div className="r-shell">
      <a className="r-skip-link" href="#reports-main">
        Skip to main content
      </a>

      <header className="r-header">
        <div className="r-header-crumb">
          <span className="r-brand">
            <svg
              className="r-brand-mark"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d="M3 17l5-6 4 4 4-7 5 9" />
              <path d="M3 21h18" />
            </svg>
            <span>Lionscope Reports</span>
          </span>
          <span className="r-crumb-sep" aria-hidden="true">
            /
          </span>
          <span className="r-crumb-app" title={breadcrumbApp}>
            {breadcrumbApp}
          </span>
          <span className="r-crumb-sep" aria-hidden="true">
            /
          </span>
          <span className="r-crumb-view">{REPORTS_MENU_LABELS[route.menu]}</span>
        </div>

        <div className="r-header-controls">
          <ReportsSelect
            value={headerSession ? headerSession.id : null}
            onValueChange={onSelectSession}
            options={sessionOptions}
            prefix="Session"
            placeholder={sessionPlaceholder}
            icon={<Calendar size={14} aria-hidden="true" />}
            ariaLabel="Recorded session"
            disabled={sessionOptions.length === 0}
            className="r-session-picker"
          />

          <TimeRangePicker
            value={timeRangeLocked ? 'whole' : timeRange}
            onChange={onTimeRangeChange}
            durationMs={activeSession?.durationMs ?? null}
            disabled={activeSession === null || timeRangeLocked}
            disabledReason={timeRangeLocked ? 'This view always covers the whole session.' : undefined}
          />

          <button
            type="button"
            className="r-ctl r-theme-btn"
            onClick={onCycleTheme}
            aria-label={themeAria}
            title={themeAria}
          >
            <ThemeIcon mode={themeMode} />
            <span className="r-theme-prefix">Theme</span>
            <span>{REPORTS_THEME_LABELS[themeMode]}</span>
          </button>

          <HeaderExportButton session={headerSession} />
        </div>
      </header>

      <div className="r-shell-body">
        <nav className="r-sidebar" aria-label="Reports menu">
          <ul className="r-nav-list">
            {REPORTS_MENUS.map((menu) => {
              const active = route.menu === menu;
              return (
                <li key={menu}>
                  <button
                    type="button"
                    className="r-nav-btn"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onSelectMenu(menu)}
                  >
                    <MenuIcon menu={menu} />
                    <span>{REPORTS_MENU_LABELS[menu]}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="r-sidebar-thresholds">
            <ThresholdLegend />
          </div>

          <div className="r-sidebar-footer">
            <a className="r-profiler-link" href="/">
              <ArrowLeft size={14} aria-hidden="true" />
              <span>Live Profiler</span>
            </a>
          </div>
        </nav>

        <main id="reports-main" className="r-main" tabIndex={-1}>
          <VariableBar items={variableItems} />

          {sessionsState.status === 'error' && (
            <Panel
              title="Could not load recorded sessions"
              actions={
                <button type="button" className="r-ctl" onClick={onRetryLoad}>
                  Retry
                </button>
              }
            >
              <p className="r-placeholder-copy" role="alert">
                {sessionsState.error ?? 'Failed to reach /api/reports/sessions.'}
              </p>
            </Panel>
          )}

          {missingSessionId !== null && (
            <Panel
              title="Session not found"
              meta={missingSessionId}
              actions={
                sessionList.length > 0 ? (
                  <button
                    type="button"
                    className="r-ctl r-ctl--primary"
                    onClick={() => onSelectSession(sessionList[0]!.id)}
                  >
                    Open latest session
                  </button>
                ) : onClearSession ? (
                  <button type="button" className="r-ctl" onClick={onClearSession}>
                    Clear selection
                  </button>
                ) : null
              }
            >
              <p className="r-placeholder-copy" role="status">
                {sessionList.length > 0
                  ? `Recorded session "${missingSessionId}" is not in the local store. Pick another recording from the Session selector above or open the latest session.`
                  : `Recorded session "${missingSessionId}" is not in the local store, and no recordings are available yet.`}
              </p>
            </Panel>
          )}

          {route.menu === 'overview' && (
            <section className="r-view" aria-labelledby="r-h-overview">
              <h1 id="r-h-overview" className="r-sr-only">
                Session overview
              </h1>
              {missingSessionId === null && (
                <OverviewPage
                  route={route}
                  timeRange={timeRange}
                  resolvedTheme={resolvedTheme}
                  sessionsState={sessionsState}
                  activeSession={activeSession}
                  detailState={sessionDetailState}
                  previousComparable={previousComparable}
                  comparison={overviewComparison}
                  onRetryDetail={onRetryDetail}
                  onRefresh={onRefreshOverview}
                  onOpenScreen={onOpenScreen}
                  onOpenCompare={onOpenCompare}
                />
              )}
            </section>
          )}

          {route.menu === 'screens' && (
            <section className="r-view" aria-labelledby="r-h-screens">
              {missingSessionId === null && (
                <Suspense fallback={<PageLoading title="Loading screens" />}>
                  <ScreensPage
                    screenKey={route.screen}
                    resolvedTheme={resolvedTheme}
                    sessionsState={sessionsState}
                    activeSession={activeSession}
                    detailState={sessionDetailState}
                    onRetryDetail={onRetryDetail}
                    onSelectScreen={onSelectScreen}
                  />
                </Suspense>
              )}
            </section>
          )}

          {route.menu === 'sessions' && (
            <section className="r-view" aria-labelledby="r-h-sessions">
              <Suspense fallback={<PageLoading title="Loading sessions" />}>
                <SessionsPage
                  sessionsState={sessionsState}
                  activeSession={activeSession}
                  detailState={sessionDetailState}
                  onSelectSession={onSelectSession}
                  onSessionsChanged={onSessionsChanged}
                  onSessionDeleted={onSessionDeleted}
                  onRetryDetail={onRetryDetail}
                  onOpenOverview={onOpenOverview}
                  onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
                  onOpenCompare={onOpenCompare}
                />
              </Suspense>
            </section>
          )}

          {route.menu === 'compare' && (
            <section className="r-view" aria-labelledby="r-h-compare">
              <Suspense fallback={<PageLoading title="Loading the comparison" />}>
                <ComparePage
                  route={route}
                  sessionsState={sessionsState}
                  onChangePair={onChangeComparePair}
                  onOpenSessions={() => onSelectMenu('sessions')}
                />
              </Suspense>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}

function PageLoading({ title }: { title: string }) {
  return (
    <Panel title={title}>
      <p className="r-placeholder-copy">Loading this view.</p>
    </Panel>
  );
}

type HeaderExportState = { kind: 'idle' } | { kind: 'pending' } | { kind: 'error'; text: string };

/** Header Export: downloads the selected session as one JSON file, or says why it could not. */
function HeaderExportButton({ session }: { session: ReportsSessionListItem | null }) {
  const [state, setState] = useState<HeaderExportState>({ kind: 'idle' });
  const pending = state.kind === 'pending';
  const handleClick = async () => {
    if (!session || pending) return;
    setState({ kind: 'pending' });
    try {
      saveExportedSession(await exportReportsSession(session.id));
      setState({ kind: 'idle' });
    } catch (error) {
      setState({ kind: 'error', text: describeActionError('export', error) });
    }
  };
  const label = session ? `Export ${session.title} as a session file` : 'Export: no session selected';
  return (
    <>
      <button
        type="button"
        className="r-ctl r-ctl--primary"
        aria-label={label}
        title={label}
        aria-disabled={!session || pending || undefined}
        onClick={() => void handleClick()}
      >
        {pending ? 'Exporting…' : 'Export'}
      </button>
      {state.kind === 'error' && (
        <p className="r-header-export-error" role="alert">
          {state.text}
        </p>
      )}
    </>
  );
}
