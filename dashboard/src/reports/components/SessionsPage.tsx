import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyView, LoadingView, Notice } from '../console/index.ts';
import {
  ReportsMutationError,
  deleteReportsSession,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
import { describeSessionActionError } from '../lib/sessionMeta.ts';
import { buildStoreUsage } from '../lib/sessionsModel.ts';
import { SessionsTable } from '../pages/sessions/SessionsTable.tsx';
import { clearSessionsNotice, setSessionsNotice, useSessionsNotice } from '../pages/sessions/noticeStore.ts';
import { SessionDetailPanel } from './SessionDetailPanel.tsx';

export interface SessionsPageProps {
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
  onSelectSession: (sessionId: string) => void;
  onSessionsChanged: () => void;
  onSessionDeleted: (sessionId: string) => void;
  onRetryDetail: () => void;
  onOpenOverview: (sessionId: string) => void;
  onOpenScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

/** Reports Sessions page: session table beside sticky detail panel, storage-full & action notices, and empty state. */
export function SessionsPage({
  sessionsState,
  activeSession,
  detailState,
  onSelectSession,
  onSessionsChanged,
  onSessionDeleted,
  onRetryDetail,
  onOpenOverview,
  onOpenScreen,
  onOpenCompare,
}: SessionsPageProps) {
  const listing = sessionsState.data;
  const sessions = useMemo(() => listing?.sessions ?? [], [listing]);
  const usage = useMemo(() => (listing ? buildStoreUsage(listing) : null), [listing]);
  const notice = useSessionsNotice();
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | null>(activeSession?.id ?? null);

  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id ?? null;
  }, [activeSession?.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSelectRow = (sessionId: string) => {
    onSelectSession(sessionId);
    if (typeof window !== 'undefined' && window.innerWidth < 1280) {
      window.requestAnimationFrame(() => {
        document.getElementById('session-panel')?.scrollIntoView?.({ block: 'nearest' });
      });
    }
  };

  const handleDelete = async (targetId: string, targetTitle: string) => {
    if (deletingIds.has(targetId)) return;
    setDeletingIds((prev) => new Set(prev).add(targetId));
    clearSessionsNotice();
    try {
      await deleteReportsSession(targetId);
      if (mountedRef.current) {
        setSessionsNotice({
          isProblem: false,
          title: `Deleted “${targetTitle}”`,
          takesFocus: activeSessionIdRef.current === targetId,
        });
      }
      onSessionDeleted(targetId);
    } catch (error) {
      if (mountedRef.current) {
        setSessionsNotice({
          isProblem: true,
          title: `Could not delete “${targetTitle}”`,
          text: describeSessionActionError('delete', error),
          takesFocus: true,
        });
      }
      if (error instanceof ReportsMutationError && (error.status === 404 || error.status === 409)) {
        onSessionsChanged();
      }
    } finally {
      if (mountedRef.current) {
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(targetId);
          return next;
        });
      }
    }
  };

  if (sessionsState.status === 'error' && !listing) {
    return null;
  }

  if (sessionsState.status === 'loading' && !listing) {
    return <LoadingView label="Loading recorded sessions…" />;
  }

  if (sessionsState.status === 'ready' && sessions.length === 0) {
    return (
      <div className="space-y-3">
        {notice && <Notice notice={notice} onDismiss={clearSessionsNotice} />}
        <EmptyView />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {notice && <Notice notice={notice} onDismiss={clearSessionsNotice} />}
      {usage?.storeFullNotice && <Notice notice={usage.storeFullNotice} />}
      <div className="report-panel grid items-start divide-divider xl:divide-x xl:grid-cols-[minmax(0,1fr)_372px]">
        <SessionsTable
          detail={detailState.data}
          sessions={sessions}
          selected={activeSession}
          onSelect={handleSelectRow}
        />
        {activeSession && (
          <SessionDetailPanel
            key={activeSession.id}
            session={activeSession}
            sessions={sessions}
            detailState={detailState}
            isDeleting={deletingIds.has(activeSession.id)}
            onSessionsChanged={onSessionsChanged}
            onDelete={(id, title) => void handleDelete(id, title)}
            onRetryDetail={onRetryDetail}
            onOpenOverview={onOpenOverview}
            onOpenScreen={onOpenScreen}
            onOpenCompare={onOpenCompare}
          />
        )}
      </div>
    </div>
  );
}
