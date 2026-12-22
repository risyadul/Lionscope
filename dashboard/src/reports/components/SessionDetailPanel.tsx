import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, Pencil } from 'lucide-react';
import { checkSessionHeaderComparability } from '@lionscope/protocol/reports';
import {
  CONSOLE_STATUS_LABELS,
  SessionFacts,
  SessionPicker,
  StatusIcon,
  formatReadyTimePlain,
} from '../console/index.ts';
import {
  ReportsMutationError,
  exportReportsSession,
  patchReportsSession,
  saveExportedSession,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
} from '../lib/api.ts';
import { describeSessionActionError, type SessionActionKind } from '../lib/sessionMeta.ts';
import {
  defaultCompareTarget,
  formatSessionStartTime,
  getSessionImportedAt,
  hasImportedMarker,
  isSessionRecording,
} from '../lib/sessionsModel.ts';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Switch } from '../primitives/index.ts';
import { DeleteSession } from '../pages/sessions/DeleteSession.tsx';
import { RenameForm } from '../pages/sessions/RenameForm.tsx';
import { SessionState } from '../pages/sessions/SessionState.tsx';

const SLOWEST_SHOWN = 3;

export interface SessionDetailPanelProps {
  session: ReportsSessionListItem;
  sessions: readonly ReportsSessionListItem[];
  detailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  isDeleting: boolean;
  onSessionsChanged: () => void;
  onDelete: (sessionId: string, title: string) => void;
  onRetryDetail: () => void;
  onOpenOverview: (sessionId: string) => void;
  onOpenScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

interface ActionMessage {
  sessionId: string;
  tone: 'status' | 'error';
  text: string;
}

/** Selected-session detail panel ordered frequent-to-rare with isolated bottom Delete confirmation. */
export function SessionDetailPanel({
  session,
  sessions,
  detailState,
  isDeleting,
  onSessionsChanged,
  onDelete,
  onRetryDetail,
  onOpenOverview,
  onOpenScreen,
  onOpenCompare,
}: SessionDetailPanelProps) {
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [otherId, setOtherId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<SessionActionKind | null>(null);
  const [message, setMessage] = useState<ActionMessage | null>(null);
  const [exportDialogError, setExportDialogError] = useState<string | null>(null);

  const renameRef = useRef<HTMLButtonElement>(null);
  const wasRenaming = useRef(false);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(session.id);

  useEffect(() => {
    sessionIdRef.current = session.id;
  }, [session.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (wasRenaming.current && !isRenaming) {
      renameRef.current?.focus();
    }
    wasRenaming.current = isRenaming;
  }, [isRenaming]);

  const recording = isSessionRecording(session);
  const imported = hasImportedMarker(session);
  const importedAt = getSessionImportedAt(session);
  const busy = pendingAction !== null || isDeleting;
  const detail =
    detailState.status === 'ready' && detailState.sessionId === session.id ? detailState.data : null;
  const analysis = detail?.analysis ?? null;

  const others = sessions.filter((candidate) => candidate.id !== session.id);
  const other =
    others.find((candidate) => candidate.id === otherId) ?? defaultCompareTarget(session, sessions);
  const isComparable = (candidate: ReportsSessionListItem) =>
    checkSessionHeaderComparability(candidate.header, session.header).comparable;

  const visibleMessage = message?.sessionId === session.id ? message : null;

  const handleRenameSave = async (nextTitle: string) => {
    if (busy || recording) return;
    const targetId = session.id;
    setPendingAction('rename');
    setRenameError(null);
    setMessage(null);
    try {
      await patchReportsSession(targetId, { title: nextTitle });
      onSessionsChanged();
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      setIsRenaming(false);
      setMessage({ sessionId: targetId, tone: 'status', text: `Renamed to “${nextTitle}”.` });
    } catch (error) {
      const shouldRefresh =
        error instanceof ReportsMutationError && (error.status === 404 || error.status === 409);
      if (shouldRefresh) {
        onSessionsChanged();
      }
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      const errText = describeSessionActionError('rename', error);
      if (shouldRefresh) {
        setIsRenaming(false);
        setMessage({ sessionId: targetId, tone: 'error', text: errText });
      } else {
        setRenameError(errText);
      }
    } finally {
      if (mountedRef.current && sessionIdRef.current === targetId) {
        setPendingAction(null);
      }
    }
  };

  const handleKeepChange = async (nextKept: boolean) => {
    if (busy || recording) return;
    const targetId = session.id;
    setPendingAction('keep');
    setMessage(null);
    try {
      await patchReportsSession(targetId, { kept: nextKept });
      onSessionsChanged();
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      setMessage({
        sessionId: targetId,
        tone: 'status',
        text: nextKept
          ? 'Kept. This session will not be removed automatically when the store fills up.'
          : 'No longer kept. It can be removed automatically when the store fills up.',
      });
    } catch (error) {
      if (error instanceof ReportsMutationError && (error.status === 404 || error.status === 409)) {
        onSessionsChanged();
      }
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      setMessage({
        sessionId: targetId,
        tone: 'error',
        text: describeSessionActionError('keep', error),
      });
    } finally {
      if (mountedRef.current && sessionIdRef.current === targetId) {
        setPendingAction(null);
      }
    }
  };

  const handleExport = async (fromDeleteDialog = false) => {
    if (busy) return;
    const targetId = session.id;
    setPendingAction('export');
    setMessage(null);
    setExportDialogError(null);
    try {
      const exported = await exportReportsSession(targetId);
      saveExportedSession(exported);
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      setMessage({ sessionId: targetId, tone: 'status', text: `Exported as ${exported.filename}.` });
    } catch (error) {
      if (!mountedRef.current || sessionIdRef.current !== targetId) return;
      const errText = describeSessionActionError('export', error);
      if (fromDeleteDialog) {
        setExportDialogError(errText);
      }
      setMessage({ sessionId: targetId, tone: 'error', text: errText });
    } finally {
      if (mountedRef.current && sessionIdRef.current === targetId) {
        setPendingAction(null);
      }
    }
  };

  const topScreens = analysis
    ? analysis.screens.filter((screen) => screen.medianTimeToReadyMs !== null).slice(0, SLOWEST_SHOWN)
    : [];

  return (
    <section
      id="session-panel"
      aria-labelledby="session-heading"
      className="rounded-[8px] bg-panel p-4 text-sm xl:sticky xl:top-3"
    >
      {isRenaming ? (
        <RenameForm
          title={session.title}
          pending={pendingAction === 'rename'}
          serverError={renameError}
          onSave={(title) => void handleRenameSave(title)}
          onCancel={() => {
            setRenameError(null);
            setIsRenaming(false);
          }}
          onClearServerError={() => setRenameError(null)}
        />
      ) : (
        <div className="flex items-start justify-between gap-2">
          <h2 id="session-heading" className="min-w-0 text-lg font-semibold break-words text-ink-strong">
            {session.title}
          </h2>
          <Button
            ref={renameRef}
            type="button"
            variant="ghost"
            disabled={recording || busy}
            onClick={() => {
              setRenameError(null);
              setIsRenaming(true);
            }}
            className="-mr-2 shrink-0 text-xs"
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            Rename
          </Button>
        </div>
      )}

      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
        <SessionState status={session.status} kept={session.kept} imported={imported} />
      </div>

      {imported && (
        <p className="mt-1 text-xs text-ink-muted">
          {importedAt !== null
            ? `Imported ${formatSessionStartTime(importedAt)}. It keeps the name and start time of the original.`
            : 'Imported copy. It keeps the name and start time of the original.'}
        </p>
      )}

      {detailState.status === 'error' && detailState.sessionId === session.id ? (
        <div role="alert" className="mt-4 flex flex-wrap items-center gap-2 text-xs text-slow-text">
          <span>{detailState.error ?? 'Could not load this session.'}</span>
          <Button type="button" variant="outline" size="sm" onClick={onRetryDetail}>
            Retry
          </Button>
        </div>
      ) : analysis ? (
        <>
          <details className="peer group mt-3 text-xs text-ink-muted">
            <summary
              className="touch-target inline-flex items-center gap-1 cursor-pointer"
              aria-label="Session summary"
            >
              Summary <ChevronDown aria-hidden size={14} className="group-open:rotate-180" />
            </summary>
            <p>{analysis.headline}</p>
            <p>{formatSessionStartTime(session.startedAt)}</p>
          </details>
          {topScreens.length > 0 && (
            <ul
              className="mt-1 max-sm:hidden peer-open:block"
              aria-label="Slowest screens by median time to ready"
            >
              {topScreens.map((screen) => (
                <li key={screen.screenKey}>
                  <button
                    type="button"
                    onClick={() => onOpenScreen(screen.screenKey)}
                    className="touch-target -mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-[4px] px-2 py-1 text-left hover:bg-raised"
                  >
                    <StatusIcon status={screen.status} />
                    <span className="min-w-0 truncate text-ink-strong">{screen.label}</span>
                    <span className="shrink-0 text-xs text-ink-muted">
                      {CONSOLE_STATUS_LABELS[screen.status]}
                    </span>
                    <span className="ml-auto shrink-0 font-semibold text-ink-strong">
                      {formatReadyTimePlain(
                        screen.medianTimeToReadyMs,
                        screen.timeToReadyEvidence !== 'MEASURED',
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p role="status" className="mt-4 text-xs text-ink-muted">
          Loading this session’s analysis…
        </p>
      )}

      <Button
        type="button"
        onClick={() => onOpenOverview(session.id)}
        className="mt-2.5"
        aria-label="Open overview"
      >
        Overview
      </Button>

      {others.length > 0 && (
        <div className="mt-4 border-t border-divider pt-3">
          <div className="flex flex-wrap gap-2">
            <SessionPicker
              label="Compare with"
              value={other}
              sessions={others}
              onSelect={setOtherId}
              describe={(candidate) => (isComparable(candidate) ? '' : 'not comparable')}
              className="min-w-[140px] flex-1"
            />
            <Button
              type="button"
              variant="outline"
              disabled={!other}
              aria-label={other ? `Compare with ${other.title}` : 'Compare sessions'}
              onClick={() => {
                if (!other) return;
                const [before, after] =
                  other.startedAt < session.startedAt ||
                  (other.startedAt === session.startedAt && other.id < session.id)
                    ? [other, session]
                    : [session, other];
                onOpenCompare(before.id, after.id);
              }}
            >
              Compare
            </Button>
          </div>
          {other && !isComparable(other) && (
            <p className="mt-1 text-xs text-ink-muted">
              Recorded on a different setup, so Compare will only show what differs.
            </p>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-divider pt-3">
        <label className="touch-target flex flex-1 cursor-pointer items-center gap-2.5">
          <Switch
            checked={session.kept}
            disabled={recording || busy}
            onCheckedChange={(checked) => void handleKeepChange(checked)}
            aria-label="Keep this session"
          />
          <span>
            <span className="block font-medium text-ink-strong">Keep</span>
          </span>
        </label>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void handleExport()}>
          <Download className="size-4" aria-hidden="true" />
          {pendingAction === 'export' ? 'Exporting…' : 'Export'}
        </Button>
      </div>

      {visibleMessage && (
        <p
          role={visibleMessage.tone === 'error' ? 'alert' : 'status'}
          className={`mt-2 text-xs break-words ${
            visibleMessage.tone === 'error' ? 'text-slow-text' : 'text-ink-muted'
          }`}
        >
          {visibleMessage.text}
        </p>
      )}

      <Collapsible className="mt-3 border-t border-divider pt-1.5">
        <CollapsibleTrigger
          render={
            <button
              aria-label="Everything recorded about it"
              type="button"
              className="group touch-target -mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-[4px] px-2 py-1.5 text-left font-semibold text-ink-strong hover:bg-raised"
            />
          }
        >
          <ChevronDown
            className="size-4 shrink-0 text-ink-muted transition-transform group-data-panel-open:rotate-180"
            aria-hidden="true"
          />
          Details
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-1.5 pb-1">
          <SessionFacts session={session} detail={detail} imported={importedAt ?? (imported ? true : null)} />
        </CollapsibleContent>
      </Collapsible>

      <div className="mt-6">
        <DeleteSession
          title={session.title}
          kept={session.kept}
          isDisabled={recording || busy}
          isDeleting={isDeleting}
          isExporting={pendingAction === 'export'}
          exportError={exportDialogError}
          onExport={() => void handleExport(true)}
          onDelete={() => onDelete(session.id, session.title)}
        />
        {recording && (
          <p className="mt-1 text-xs text-ink-muted">
            Still recording. Stop it in Live Profiler before you rename, keep or delete it.
          </p>
        )}
      </div>
    </section>
  );
}
