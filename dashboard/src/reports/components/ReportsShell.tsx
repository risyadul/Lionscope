import { lazy, Suspense } from 'react';
import { NOT_AVAILABLE_YET, type SessionComparisonAnalysis } from '@lionscope/protocol/reports';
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
  formatByteCount,
  formatSessionOptionLabel,
  formatSessionStatus,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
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
  Disclosure,
  Panel,
  ReportsSelect,
  ReportsTooltip,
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

  const breadcrumbApp = activeSession
    ? activeSession.header.app.packageName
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

  const variableItems = buildVariableBarItems(activeSession);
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
            value={activeSession ? activeSession.id : null}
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

          <ReportsTooltip content="Session export opens once the Sessions view ships in a follow-up update.">
            <button
              type="button"
              className="r-ctl r-ctl--primary"
              aria-disabled="true"
              onClick={(event) => event.preventDefault()}
            >
              Export
            </button>
          </ReportsTooltip>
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
                <Suspense
                  fallback={
                    <Panel title="Loading screens">
                      <p className="r-placeholder-copy">Loading the Screens view.</p>
                    </Panel>
                  }
                >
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
              <div className="r-view-head">
                <h1 id="r-h-sessions" className="r-view-title">
                  Saved sessions
                </h1>
                <span className="r-view-sub">
                  {sessionsState.data
                    ? `${sessionList.length} ${sessionList.length === 1 ? 'recording' : 'recordings'} · ${formatByteCount(sessionsState.data.totalBytes)}`
                    : NOT_AVAILABLE_YET}
                </span>
              </div>
              <Panel title="Recorded sessions">
                <p className="r-placeholder-copy">
                  {sessionList.length > 0
                    ? `${sessionList.length} recorded ${sessionList.length === 1 ? 'session is' : 'sessions are'} available in the session picker above. Full session actions (keep, rename, delete, export, and import) will appear here.`
                    : 'No recorded sessions on disk yet. Full session management will appear here.'}
                </p>
              </Panel>
              {sessionsState.data && (
                <Disclosure
                  label="Show details"
                  openLabel="Hide details"
                  subtitle="store limits and recorder status"
                >
                  <dl className="r-meta-grid">
                    <div>
                      <dt>Stored size</dt>
                      <dd className="r-mono">
                        {formatByteCount(sessionsState.data.totalBytes)} /{' '}
                        {formatByteCount(sessionsState.data.limits.maxStoreBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Session limit</dt>
                      <dd className="r-mono">{sessionsState.data.limits.maxStoredSessions} sessions</dd>
                    </div>
                    <div>
                      <dt>Recorder</dt>
                      <dd className="r-mono">
                        {sessionsState.data.recorder
                          ? sessionsState.data.recorder.enabled
                            ? sessionsState.data.recorder.recording
                              ? 'Recording active'
                              : 'Ready (idle)'
                            : 'Disabled'
                          : NOT_AVAILABLE_YET}
                      </dd>
                    </div>
                  </dl>
                </Disclosure>
              )}
            </section>
          )}

          {route.menu === 'compare' && (
            <section className="r-view" aria-labelledby="r-h-compare">
              <div className="r-view-head">
                <h1 id="r-h-compare" className="r-view-title">
                  Compare
                </h1>
                {(route.before || route.after) && (
                  <span className="r-mono r-view-sub">
                    Before: {route.before ?? NOT_AVAILABLE_YET} · After: {route.after ?? NOT_AVAILABLE_YET}
                  </span>
                )}
              </div>
              <Panel title="Session comparison">
                <p className="r-placeholder-copy">
                  Comparability checks, delta tiles, and per-screen comparisons between recorded sessions will
                  appear here.
                </p>
              </Panel>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
