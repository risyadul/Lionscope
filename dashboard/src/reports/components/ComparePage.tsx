import { useCallback, useEffect, useMemo, useState } from 'react';
import { compareRecordedSessions, type SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { ErrorView, LoadingView } from '../console/index.ts';
import {
  fetchReportsSession,
  toRecordedSessionV1,
  type ReportsSessionDetailResponse,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
import { buildMissingRecovery, resolveComparePair, type ComparePairResolution } from '../lib/compareModel.ts';
import { serializeReportsUrlState, type ReportsRouteState } from '../lib/urlState.ts';
import { Button } from '../primitives/index.ts';
import { ComparisonResult } from './ComparisonResult.tsx';

export interface ComparePageProps {
  route: Pick<ReportsRouteState, 'before' | 'after' | 'session'>;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  onChangePair: (beforeId: string | null, afterId: string | null) => void;
  onOpenSessions: () => void;
  onOpenScreen?: (screenKey: string, sessionId: string) => void;
}

type PairLoad =
  | {
      key: string;
      status: 'ready';
      before: ReportsSessionDetailResponse;
      after: ReportsSessionDetailResponse;
    }
  | { key: string; status: 'error'; error: string };

/** Loads both sessions of a pair; results stay bound to the pair key they were requested for. */
function usePairDetails(beforeId: string | null, afterId: string | null, reload: number) {
  const key = beforeId && afterId ? `${beforeId}|${afterId}|${reload}` : null;
  const [load, setLoad] = useState<PairLoad | null>(null);

  useEffect(() => {
    if (!key || !beforeId || !afterId) return;
    const controller = new AbortController();
    Promise.all([
      fetchReportsSession(beforeId, controller.signal),
      fetchReportsSession(afterId, controller.signal),
    ])
      .then(([before, after]) => {
        if (!controller.signal.aborted) setLoad({ key, status: 'ready', before, after });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoad({
            key,
            status: 'error',
            error: error instanceof Error ? error.message : 'Failed to load the sessions',
          });
        }
      });
    return () => controller.abort();
  }, [key, beforeId, afterId]);

  return load && load.key === key ? load : null;
}

function defaultOpenScreen(
  screenKey: string,
  sessionId: string,
  route: Pick<ReportsRouteState, 'before' | 'after'>,
) {
  if (typeof window === 'undefined') return;
  const nextSearch = serializeReportsUrlState(
    {
      menu: 'screens',
      session: sessionId,
      screen: screenKey,
      before: route.before,
      after: route.after,
    },
    window.location.search,
  );
  if (window.location.search !== nextSearch) {
    window.history.pushState(null, '', `${window.location.pathname}${nextSearch}${window.location.hash}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

function MissingSessionView({
  resolution,
  route,
  sessions,
  onChangePair,
  onOpenSessions,
}: {
  resolution: Extract<ComparePairResolution, { status: 'missing' }>;
  route: Pick<ReportsRouteState, 'before' | 'after' | 'session'>;
  sessions: NonNullable<ComparePageProps['sessionsState']['data']>['sessions'];
  onChangePair: (beforeId: string | null, afterId: string | null) => void;
  onOpenSessions: () => void;
}) {
  // When only `?session=` is missing with no `?before=`/`?after=`, `ReportsShell` renders `Session not found`.
  if (
    resolution.missingBefore === null &&
    route.after === null &&
    route.session !== null &&
    resolution.missingAfter === route.session
  ) {
    return null;
  }

  const shellAlsoShowsNotFound =
    route.session !== null && !sessions.some((item) => item.id === route.session);
  const recovery = buildMissingRecovery(resolution, sessions);
  const details = [
    resolution.missingBefore !== null
      ? `The before session “${resolution.missingBefore}” is not in the local store.`
      : null,
    resolution.missingAfter !== null
      ? `The after session “${resolution.missingAfter}” is not in the local store.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');
  const guidance =
    sessions.length >= 2
      ? 'Pick another recording in Before or After above, or open a comparable pair below.'
      : 'Open Sessions to record or import another session.';

  return (
    <section aria-labelledby="compare-missing-heading" className="max-w-2xl space-y-3 text-sm">
      <h1 id="compare-missing-heading" className="text-lg font-semibold text-ink-strong">
        {shellAlsoShowsNotFound ? 'Compared session not found' : 'Session not found'}
      </h1>
      <p role="status" className="break-words text-ink">
        {details} {guidance}
      </p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {recovery ? (
          <Button type="button" onClick={() => onChangePair(recovery.beforeId, recovery.afterId)}>
            {recovery.label}
          </Button>
        ) : null}
        <Button type="button" variant={recovery ? 'outline' : 'default'} onClick={onOpenSessions}>
          Open Sessions
        </Button>
      </div>
    </section>
  );
}

/** Reports Compare page: Console answer-first comparison, screens table, causes, and technical details. */
export function ComparePage({
  route,
  sessionsState,
  onChangePair,
  onOpenSessions,
  onOpenScreen,
}: ComparePageProps) {
  const sessions = useMemo(
    () => (sessionsState.status === 'ready' ? (sessionsState.data?.sessions ?? []) : null),
    [sessionsState.status, sessionsState.data],
  );
  const resolution = useMemo(() => resolveComparePair(route, sessions), [route, sessions]);
  const [reload, setReload] = useState(0);
  const ready = resolution.status === 'ready' ? resolution : null;
  const load = usePairDetails(ready?.before.id ?? null, ready?.after.id ?? null, reload);

  const comparison = useMemo<SessionComparisonAnalysis | null>(() => {
    if (!load || load.status !== 'ready') return null;
    return compareRecordedSessions(
      toRecordedSessionV1(load.before.session),
      toRecordedSessionV1(load.after.session),
    );
  }, [load]);

  const handleOpenScreen = useCallback(
    (screenKey: string, sessionId: string) => {
      if (onOpenScreen) {
        onOpenScreen(screenKey, sessionId);
        return;
      }
      defaultOpenScreen(screenKey, sessionId, route);
    },
    [onOpenScreen, route],
  );

  if (sessionsState.status === 'error' && !sessionsState.data) {
    return null;
  }

  if (resolution.status === 'loading') {
    return <LoadingView label="Loading recorded sessions…" />;
  }

  if (resolution.status === 'too_few') {
    return (
      <section aria-labelledby="compare-too-few-heading" className="max-w-md py-[12vh] text-sm">
        <h1 id="compare-too-few-heading" className="text-lg font-semibold text-ink-strong">
          Compare needs two recorded sessions
        </h1>
        <p className="mt-1.5 text-ink">
          {resolution.sessionCount === 0
            ? 'There are no recorded sessions yet.'
            : 'There is only one recorded session.'}{' '}
          Record another session of the same app on the same device, or import one, then compare them here.
        </p>
        <Button type="button" variant="outline" onClick={onOpenSessions} className="mt-4">
          Open Sessions
        </Button>
      </section>
    );
  }

  const list = sessions ?? [];

  if (resolution.status === 'missing') {
    return (
      <MissingSessionView
        resolution={resolution}
        route={route}
        sessions={list}
        onChangePair={onChangePair}
        onOpenSessions={onOpenSessions}
      />
    );
  }

  if (resolution.status === 'pick_before' || resolution.status === 'pick_after') {
    const isBefore = resolution.status === 'pick_before';
    return (
      <section aria-labelledby="compare-pick-before-heading" className="max-w-md text-sm">
        <h1 id="compare-pick-before-heading" className="text-lg font-semibold text-ink-strong">
          Pick a session to compare with
        </h1>
        <p className="mt-1.5 text-ink">
          {isBefore
            ? 'No earlier session was recorded the same way as this one. Pick any session in Before above, or record the same app again on this device.'
            : 'No newer session was recorded the same way as this one. Pick any session in After above, or record the same app again on this device.'}
        </p>
        <Button type="button" variant="outline" onClick={onOpenSessions} className="mt-4">
          Open Sessions
        </Button>
      </section>
    );
  }

  if (resolution.status === 'same') {
    return (
      <section aria-labelledby="compare-same-heading" className="max-w-md text-sm">
        <h1 id="compare-same-heading" className="text-lg font-semibold text-ink-strong">
          Pick two different sessions
        </h1>
        <p role="status" className="mt-1.5 text-ink">
          “{resolution.session.title}” is picked as both before and after. Choose a different session for one
          side in the header above to see what changed.
        </p>
      </section>
    );
  }

  if (ready && !load) {
    return <LoadingView label="Loading the comparison…" />;
  }

  if (ready && load?.status === 'error') {
    return (
      <ErrorView
        title="Could not load the comparison"
        message={load.error}
        onRetry={() => setReload((count) => count + 1)}
      />
    );
  }

  if (ready && comparison) {
    return (
      <ComparisonResult
        comparison={comparison}
        before={ready.before}
        after={ready.after}
        sessions={list}
        onPickBefore={(beforeId) => onChangePair(beforeId, ready.after.id)}
        onOpenScreen={handleOpenScreen}
      />
    );
  }

  return null;
}
