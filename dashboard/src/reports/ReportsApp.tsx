import { useCallback, useEffect, useMemo, useState } from 'react';
import { ReportsShell } from './components/ReportsShell.tsx';
import {
  fetchReportsSessions,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from './lib/api.ts';
import { useReportsTheme } from './lib/theme.ts';
import { useReportsUrlState, type ReportsMenu } from './lib/urlState.ts';
import { ReportsCspProvider, ReportsTooltipProvider, type TimeRangePreset } from './ui/index.ts';

interface SessionsLoadState {
  status: 'loading' | 'ready' | 'error';
  data: ReportsSessionListResponse | null;
  error: string | null;
}

/** Root application component for the standalone `/reports` page (ADR 0006 §7). */
export function ReportsApp() {
  const { route, updateRoute } = useReportsUrlState();
  const { mode: themeMode, resolved: resolvedTheme, cycleTheme } = useReportsTheme();
  const [timeRange, setTimeRange] = useState<TimeRangePreset>('whole');
  const [reloadCount, setReloadCount] = useState(0);
  const [sessionsState, setSessionsState] = useState<SessionsLoadState>({
    status: 'loading',
    data: null,
    error: null,
  });

  useEffect(() => {
    const controller = new AbortController();
    fetchReportsSessions(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setSessionsState({ status: 'ready', data, error: null });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : 'Failed to load sessions';
          setSessionsState({ status: 'error', data: null, error: message });
        }
      });
    return () => controller.abort();
  }, [reloadCount]);

  const sessions = useMemo(() => sessionsState.data?.sessions ?? [], [sessionsState.data]);
  const matchedSession: ReportsSessionListItem | null =
    route.session !== null ? (sessions.find((item) => item.id === route.session) ?? null) : null;
  const missingSessionId =
    sessionsState.status === 'ready' && route.session !== null && matchedSession === null
      ? route.session
      : null;
  const activeSession: ReportsSessionListItem | null =
    sessionsState.status === 'ready'
      ? route.session === null
        ? (sessions[0] ?? null)
        : matchedSession
      : null;

  useEffect(() => {
    if (sessionsState.status === 'ready' && route.session === null && sessions.length > 0) {
      updateRoute({ session: sessions[0]!.id }, { replace: true });
    }
  }, [sessionsState.status, route.session, sessions, updateRoute]);

  const handleSelectMenu = useCallback(
    (menu: ReportsMenu) => {
      updateRoute({ menu });
    },
    [updateRoute],
  );

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      updateRoute({ session: sessionId });
    },
    [updateRoute],
  );

  const handleClearSession = useCallback(() => {
    updateRoute({ session: null });
  }, [updateRoute]);

  const handleRetryLoad = useCallback(() => {
    setSessionsState((prev) => ({ ...prev, status: 'loading', error: null }));
    setReloadCount((count) => count + 1);
  }, []);

  return (
    <ReportsCspProvider>
      <ReportsTooltipProvider>
        <ReportsShell
          route={route}
          onSelectMenu={handleSelectMenu}
          onSelectSession={handleSelectSession}
          onClearSession={handleClearSession}
          timeRange={timeRange}
          onTimeRangeChange={setTimeRange}
          themeMode={themeMode}
          resolvedTheme={resolvedTheme}
          onCycleTheme={cycleTheme}
          sessionsState={sessionsState}
          activeSession={activeSession}
          missingSessionId={missingSessionId}
          onRetryLoad={handleRetryLoad}
        />
      </ReportsTooltipProvider>
    </ReportsCspProvider>
  );
}
