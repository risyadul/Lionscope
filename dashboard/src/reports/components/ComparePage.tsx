import { useEffect, useMemo, useState } from 'react';
import { compareRecordedSessions, type SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { ArrowLeftRight } from 'lucide-react';
import {
  fetchReportsSession,
  toRecordedSessionV1,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
import { buildCompareOptions, resolveComparePair, type ComparePairResolution } from '../lib/compareModel.ts';
import type { ReportsRouteState } from '../lib/urlState.ts';
import { Panel, ReportsSelect } from '../ui/index.ts';
import { ComparisonResult } from './ComparisonResult.tsx';
import './comparePage.css';

export interface ComparePageProps {
  route: Pick<ReportsRouteState, 'before' | 'after' | 'session'>;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  onChangePair: (beforeId: string | null, afterId: string | null) => void;
  onOpenSessions: () => void;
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

function pairIds(resolution: ComparePairResolution): { beforeId: string | null; afterId: string | null } {
  switch (resolution.status) {
    case 'ready':
      return { beforeId: resolution.before.id, afterId: resolution.after.id };
    case 'same':
    case 'missing':
      return { beforeId: resolution.beforeId, afterId: resolution.afterId };
    default:
      return { beforeId: null, afterId: null };
  }
}

/** Reports Compare page: before/after pickers, comparability banner and the R2 comparison. */
export function ComparePage({ route, sessionsState, onChangePair, onOpenSessions }: ComparePageProps) {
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

  const { beforeId, afterId } = pairIds(resolution);
  const list = sessions ?? [];
  const beforeItem = list.find((item) => item.id === beforeId) ?? null;
  const afterItem = list.find((item) => item.id === afterId) ?? null;

  return (
    <>
      <div className="r-view-head">
        <h1 id="r-h-compare" className="r-view-title">
          {ready ? compareTitle(ready.before, ready.after) : 'Compare sessions'}
        </h1>
        <span className="r-view-sub">
          Differences under 100 ms or 10 %, whichever is larger, count as no real change
        </span>
      </div>

      {resolution.status === 'loading' && (
        <Panel title="Loading sessions">
          <p className="r-placeholder-copy">Loading recorded sessions from the local store.</p>
        </Panel>
      )}

      {resolution.status === 'too_few' && (
        <Panel
          title="Compare needs two recorded sessions"
          actions={
            <button type="button" className="r-ctl" onClick={onOpenSessions}>
              Open Sessions
            </button>
          }
        >
          <p className="r-placeholder-copy">
            {resolution.sessionCount === 0
              ? 'There are no recorded sessions yet.'
              : 'There is only one recorded session.'}{' '}
            Record another session of the same app on the same device, or import one, then compare them here.
          </p>
        </Panel>
      )}

      {sessions !== null && sessions.length >= 2 && (
        <Panel padding="compact" className="r-cmp-pickers-panel" aria-label="Sessions to compare">
          <div className="r-cmp-pickers">
            <ReportsSelect
              value={beforeId}
              onValueChange={(value) => onChangePair(value, afterId)}
              options={buildCompareOptions(sessions, afterItem)}
              prefix="Before"
              placeholder="Pick a session"
              ariaLabel="Before session"
              className="r-cmp-picker"
            />
            <button
              type="button"
              className="r-ctl r-cmp-swap"
              onClick={() => onChangePair(afterId, beforeId)}
              disabled={beforeId === null || afterId === null}
              aria-label="Swap before and after"
              title="Swap before and after"
            >
              <ArrowLeftRight size={14} aria-hidden="true" />
              <span className="r-cmp-swap-text">Swap</span>
            </button>
            <ReportsSelect
              value={afterId}
              onValueChange={(value) => onChangePair(beforeId, value)}
              options={buildCompareOptions(sessions, beforeItem)}
              prefix="After"
              placeholder="Pick a session"
              ariaLabel="After session"
              className="r-cmp-picker"
            />
          </div>
        </Panel>
      )}

      {resolution.status === 'same' && (
        <Panel title="Pick two different sessions">
          <p className="r-placeholder-copy" role="status">
            “{resolution.session.title}” is picked as both before and after. Choose a different session for
            one side to see what changed.
          </p>
        </Panel>
      )}

      {resolution.status === 'missing' && (
        <Panel title="Session not found">
          <p className="r-placeholder-copy" role="status">
            {[
              resolution.missingBefore !== null
                ? `The before session “${resolution.missingBefore}” is not in the local store.`
                : null,
              resolution.missingAfter !== null
                ? `The after session “${resolution.missingAfter}” is not in the local store.`
                : null,
            ]
              .filter(Boolean)
              .join(' ')}{' '}
            Pick another session above.
          </p>
        </Panel>
      )}

      {ready && !load && (
        <Panel title="Loading the comparison">
          <p className="r-placeholder-copy">Loading both sessions and their analysis.</p>
        </Panel>
      )}

      {ready && load?.status === 'error' && (
        <Panel
          title="Could not load the comparison"
          actions={
            <button type="button" className="r-ctl" onClick={() => setReload((count) => count + 1)}>
              Retry
            </button>
          }
        >
          <p className="r-placeholder-copy" role="alert">
            {load.error}
          </p>
        </Panel>
      )}

      {ready && comparison && (
        <ComparisonResult comparison={comparison} before={ready.before} after={ready.after} sessions={list} />
      )}
    </>
  );
}

function compareTitle(before: ReportsSessionListItem, after: ReportsSessionListItem): string {
  const b = before.header.app.versionName?.trim();
  const a = after.header.app.versionName?.trim();
  if (b && a && b !== a) return `Compare build ${b} → ${a}`;
  return 'Compare sessions';
}
