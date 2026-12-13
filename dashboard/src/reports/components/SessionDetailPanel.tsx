import { useEffect, useReducer, useRef, type KeyboardEvent } from 'react';
import { Download, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import {
  ReportsMutationError,
  deleteReportsSession,
  exportReportsSession,
  patchReportsSession,
  saveExportedSession,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
} from '../lib/api.ts';
import { findPreviousComparableSession } from '../lib/overviewModel.ts';
import {
  INITIAL_SESSION_ACTION_STATE,
  describeActionError,
  modeForSession,
  renameDraftTitle,
  sessionActionReducer,
  type SessionActionKind,
} from '../lib/sessionActions.ts';
import {
  SESSION_STATUS_LABELS,
  buildSessionMetadataRows,
  buildSessionTiles,
  buildTopSlowest,
  formatSessionStartTime,
  isSessionRecording,
  sessionStatusTone,
} from '../lib/sessionsModel.ts';
import { BarGauge, Disclosure, Panel, StatTile, StatusChip } from '../ui/index.ts';

export interface SessionDetailPanelProps {
  session: ReportsSessionListItem;
  sessions: readonly ReportsSessionListItem[];
  detailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  onSelectSession: (sessionId: string) => void;
  onClearSession: () => void;
  onSessionsChanged: () => void;
  onDeleted: (title: string) => void;
  onRetryDetail: () => void;
  onOpenOverview: (sessionId: string) => void;
  onOpenScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

const PENDING_LABELS: Readonly<Record<SessionActionKind, string>> = {
  keep: 'Saving…',
  rename: 'Renaming…',
  delete: 'Deleting…',
  export: 'Exporting…',
};

/** The session to select after deleting `id`: the next one in list order, else the previous, else none. */
function neighbourAfterDelete(sessions: readonly ReportsSessionListItem[], id: string): string | null {
  const index = sessions.findIndex((item) => item.id === id);
  const next = sessions[index + 1] ?? sessions[index - 1] ?? null;
  return next && next.id !== id ? next.id : null;
}

/** Selected-session panel: headline, tiles, slowest screens, actions (keep, rename, export, delete) and details. */
export function SessionDetailPanel({
  session,
  sessions,
  detailState,
  onSelectSession,
  onClearSession,
  onSessionsChanged,
  onDeleted,
  onRetryDetail,
  onOpenOverview,
  onOpenScreen,
  onOpenCompare,
}: SessionDetailPanelProps) {
  const [state, dispatch] = useReducer(sessionActionReducer, INITIAL_SESSION_ACTION_STATE);
  const mode = modeForSession(state.mode, session.id);
  const recording = isSessionRecording(session);
  const detail =
    detailState.status === 'ready' && detailState.sessionId === session.id ? detailState.data : null;
  const analysis = detail?.analysis ?? null;
  const previous = findPreviousComparableSession(session, sessions);

  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const previousModeKind = useRef(mode.kind);

  useEffect(() => {
    const before = previousModeKind.current;
    previousModeKind.current = mode.kind;
    if (mode.kind === 'renaming' && before !== 'renaming') {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    } else if (mode.kind === 'confirm-delete' && before !== 'confirm-delete') {
      cancelDeleteRef.current?.focus();
    } else if (mode.kind === 'idle' && before === 'renaming') {
      renameButtonRef.current?.focus();
    } else if (mode.kind === 'idle' && before === 'confirm-delete') {
      deleteButtonRef.current?.focus();
    }
  }, [mode.kind]);

  const pendingAction = mode.kind === 'pending' ? mode.action : null;
  const busy = pendingAction !== null;

  const run = async (action: SessionActionKind, work: () => Promise<string>) => {
    try {
      const text = await work();
      dispatch({ type: 'succeeded', sessionId: session.id, text });
    } catch (error) {
      dispatch({ type: 'failed', sessionId: session.id, text: describeActionError(action, error) });
      if (error instanceof ReportsMutationError && (error.status === 404 || error.status === 409)) {
        onSessionsChanged();
      }
    }
  };

  const handleKeep = () => {
    if (busy || recording) return;
    const nextKept = !session.kept;
    dispatch({ type: 'start', sessionId: session.id, action: 'keep' });
    void run('keep', async () => {
      await patchReportsSession(session.id, { kept: nextKept });
      onSessionsChanged();
      return nextKept
        ? 'Kept. This session will not be removed automatically when the store fills up.'
        : 'No longer kept. It can be removed automatically when the store fills up.';
    });
  };

  const handleRenameSubmit = () => {
    if (mode.kind !== 'renaming') return;
    const title = renameDraftTitle(mode.draft);
    dispatch({ type: 'submit-rename' });
    if (title === null) return;
    void run('rename', async () => {
      await patchReportsSession(session.id, { title });
      onSessionsChanged();
      return `Renamed to "${title}".`;
    });
  };

  const handleExport = () => {
    if (busy) return;
    dispatch({ type: 'start', sessionId: session.id, action: 'export' });
    void run('export', async () => {
      const file = await exportReportsSession(session.id);
      saveExportedSession(file);
      return `Exported as ${file.filename}.`;
    });
  };

  const handleConfirmDelete = async () => {
    if (busy || recording) return;
    dispatch({ type: 'start', sessionId: session.id, action: 'delete' });
    try {
      await deleteReportsSession(session.id);
      onDeleted(session.title);
      const next = neighbourAfterDelete(sessions, session.id);
      if (next) onSelectSession(next);
      else onClearSession();
      onSessionsChanged();
    } catch (error) {
      dispatch({ type: 'failed', sessionId: session.id, text: describeActionError('delete', error) });
      if (error instanceof ReportsMutationError && (error.status === 404 || error.status === 409)) {
        onSessionsChanged();
      }
    }
  };

  const handleEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dispatch({ type: 'cancel' });
    }
  };

  const tiles = buildSessionTiles(session, analysis);
  const topSlowest = analysis ? buildTopSlowest(analysis) : null;
  const metadataRows = buildSessionMetadataRows(session, detail);
  const recordingNote = recording
    ? 'This session is still recording. Stop profiling before you rename, keep or delete it.'
    : null;

  return (
    <section className="r-sess-detail" aria-labelledby="r-h-session-detail">
      <div className="r-sess-detail-head">
        <h2 id="r-h-session-detail" className="r-sess-detail-title">
          {session.title}
        </h2>
        <span className="r-sess-flags">
          <StatusChip
            tone={sessionStatusTone(session.status)}
            label={SESSION_STATUS_LABELS[session.status]}
          />
          {session.kept && (
            <span className="r-sess-kept">
              <Pin size={12} aria-hidden="true" />
              Kept
            </span>
          )}
        </span>
      </div>
      <p className="r-sess-detail-started">Started {formatSessionStartTime(session.startedAt)}</p>

      {detailState.status === 'error' && detailState.sessionId === session.id ? (
        <p className="r-sess-detail-error" role="alert">
          {detailState.error ?? 'Could not load this session.'}{' '}
          <button type="button" className="r-ctl" onClick={onRetryDetail}>
            Retry
          </button>
        </p>
      ) : (
        <p className="r-sess-headline">{analysis ? analysis.headline : 'Loading this session’s analysis…'}</p>
      )}

      <div className="r-sess-tiles">
        {tiles.map((tile) => (
          <StatTile
            key={tile.key}
            title={tile.title}
            value={tile.value}
            subtitle={tile.subtitle}
            className="r-sess-tile"
          />
        ))}
      </div>

      <Panel title="Slowest screens in this session" headingLevel={3} meta="median time to ready">
        {topSlowest ? (
          <BarGauge
            items={topSlowest.items.map((item) => ({ ...item, onSelect: () => onOpenScreen(item.id) }))}
            max={topSlowest.maxMs}
            emptyMessage={topSlowest.emptyMessage}
            ariaLabel="Slowest screens by median time to ready; open one in Screens"
          />
        ) : (
          <p className="r-placeholder-copy">Loading…</p>
        )}
      </Panel>

      <div className="r-sess-actions" role="group" aria-label="Session actions">
        <button type="button" className="r-ctl r-ctl--primary" onClick={() => onOpenOverview(session.id)}>
          Open its overview
        </button>
        {previous && (
          <button type="button" className="r-ctl" onClick={() => onOpenCompare(previous.id, session.id)}>
            Compare with {previous.title}
          </button>
        )}
        <button
          type="button"
          className="r-ctl"
          aria-pressed={session.kept}
          aria-disabled={busy || recording || undefined}
          aria-describedby={recordingNote ? 'r-sess-recording-note' : undefined}
          onClick={handleKeep}
        >
          {session.kept ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
          {pendingAction === 'keep' ? PENDING_LABELS.keep : session.kept ? 'Unkeep' : 'Keep'}
        </button>
        <button
          ref={renameButtonRef}
          type="button"
          className="r-ctl"
          aria-disabled={busy || recording || undefined}
          aria-describedby={recordingNote ? 'r-sess-recording-note' : undefined}
          onClick={() => {
            if (!busy && !recording)
              dispatch({ type: 'start-rename', sessionId: session.id, title: session.title });
          }}
        >
          <Pencil size={14} aria-hidden="true" />
          {pendingAction === 'rename' ? PENDING_LABELS.rename : 'Rename'}
        </button>
        <button type="button" className="r-ctl" aria-disabled={busy || undefined} onClick={handleExport}>
          <Download size={14} aria-hidden="true" />
          {pendingAction === 'export' ? PENDING_LABELS.export : 'Export'}
        </button>
        <button
          ref={deleteButtonRef}
          type="button"
          className="r-ctl r-ctl--danger"
          aria-disabled={busy || recording || undefined}
          aria-describedby={recordingNote ? 'r-sess-recording-note' : undefined}
          onClick={() => {
            if (!busy && !recording) dispatch({ type: 'request-delete', sessionId: session.id });
          }}
        >
          <Trash2 size={14} aria-hidden="true" />
          {pendingAction === 'delete' ? PENDING_LABELS.delete : 'Delete'}
        </button>
      </div>
      {recordingNote && (
        <p id="r-sess-recording-note" className="r-sess-note">
          {recordingNote}
        </p>
      )}

      {mode.kind === 'renaming' && (
        <form
          className="r-sess-rename"
          onSubmit={(event) => {
            event.preventDefault();
            handleRenameSubmit();
          }}
          onKeyDown={handleEscape}
        >
          <label className="r-sess-rename-label" htmlFor="r-sess-rename-input">
            Session name
          </label>
          <input
            ref={renameInputRef}
            id="r-sess-rename-input"
            className="r-sess-rename-input"
            type="text"
            value={mode.draft}
            maxLength={200}
            aria-invalid={mode.error !== null || undefined}
            aria-describedby={mode.error ? 'r-sess-rename-error' : undefined}
            onChange={(event) => dispatch({ type: 'edit-draft', draft: event.target.value })}
          />
          <div className="r-sess-rename-actions">
            <button type="submit" className="r-ctl r-ctl--primary">
              Save name
            </button>
            <button type="button" className="r-ctl" onClick={() => dispatch({ type: 'cancel' })}>
              Cancel
            </button>
          </div>
          {mode.error && (
            <p id="r-sess-rename-error" className="r-sess-field-error" role="alert">
              {mode.error}
            </p>
          )}
        </form>
      )}

      {mode.kind === 'confirm-delete' && (
        <div
          className="r-sess-confirm"
          role="alertdialog"
          aria-modal="false"
          aria-labelledby="r-sess-confirm-title"
          aria-describedby="r-sess-confirm-body"
          onKeyDown={handleEscape}
        >
          <p id="r-sess-confirm-title" className="r-sess-confirm-title">
            Delete “{session.title}”?
          </p>
          <p id="r-sess-confirm-body" className="r-sess-confirm-body">
            This removes the recording and its analysis from this computer. It cannot be undone.
            {session.kept ? ' The session is kept, but deleting it removes it anyway.' : ''} Export it first
            if you may need it later.
          </p>
          <div className="r-sess-confirm-actions">
            <button type="button" className="r-ctl r-ctl--danger" onClick={() => void handleConfirmDelete()}>
              Delete session
            </button>
            <button
              ref={cancelDeleteRef}
              type="button"
              className="r-ctl"
              onClick={() => dispatch({ type: 'cancel' })}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <p
        className={
          state.message?.tone === 'error' ? 'r-sess-message r-sess-message--error' : 'r-sess-message'
        }
        role={state.message?.tone === 'error' ? 'alert' : 'status'}
      >
        {state.message?.sessionId === session.id ? state.message.text : ''}
      </p>

      <Disclosure
        label="Show details"
        openLabel="Hide details"
        subtitle="device, SDK, privacy and file facts"
      >
        <div className="r-table-scroll" role="region" aria-label="Session details" tabIndex={0}>
          <table className="r-table r-table--width-compact r-sess-meta-table">
            <thead>
              <tr>
                <th scope="col">Property</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {metadataRows.map((row) => (
                <tr key={row.key}>
                  <th scope="row">{row.label}</th>
                  <td className="r-mono">{row.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Disclosure>
    </section>
  );
}
