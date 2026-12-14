import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Pin, Upload } from 'lucide-react';
import {
  importReportsSession,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from '../lib/api.ts';
import { checkImportFile, describeImportError } from '../lib/sessionActions.ts';
import { buildSessionsTableRows, buildStoreUsage, type SessionsTableRow } from '../lib/sessionsModel.ts';
import { DataTable, Panel, StatusChip, createReportsColumnHelper } from '../ui/index.ts';
import { SessionDetailPanel } from './SessionDetailPanel.tsx';
import './sessionsPage.css';

const rowHelper = createReportsColumnHelper<SessionsTableRow>();
const SESSION_COLUMNS = rowHelper.columns([
  rowHelper.accessor('startedAt', {
    header: 'Session',
    cell: (info) => (
      <span className="r-sess-name">
        <span className="r-sess-title">{info.row.original.title}</span>{' '}
        <span className="r-sess-start r-mono">{info.row.original.startText}</span>
      </span>
    ),
    sortDescFirst: true,
  }),
  rowHelper.accessor('status', {
    header: 'Status',
    cell: (info) => (
      <span className="r-sess-flags">
        <StatusChip tone={info.row.original.statusTone} label={info.row.original.statusLabel} />
        {info.row.original.kept && (
          <span className="r-sess-kept">
            <Pin size={12} aria-hidden="true" />
            Kept
          </span>
        )}
      </span>
    ),
  }),
  rowHelper.accessor('versionText', { header: 'App version', meta: { numeric: true } }),
  rowHelper.accessor('buildTypeText', { header: 'Build' }),
  rowHelper.accessor('deviceText', {
    header: 'Device',
    cell: (info) => <span className="r-sess-device">{info.getValue()}</span>,
  }),
  rowHelper.accessor('durationMs', {
    header: 'Length',
    cell: (info) => info.row.original.durationText,
    sortUndefined: 'last',
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.accessor('sizeBytes', {
    header: 'Size',
    cell: (info) => info.row.original.sizeText,
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.display({
    id: 'comparable',
    header: 'Versus selected',
    cell: (info) => {
      const badge = info.row.original.comparable;
      if (badge.kind === 'selected') return <span className="r-sess-selected-note">Selected</span>;
      if (badge.kind === 'none') return <span aria-label={badge.description}>—</span>;
      return (
        <span className="r-sess-badge" title={badge.description}>
          <StatusChip tone={badge.kind === 'comparable' ? 'good' : 'unavailable'} label={badge.label} />
          {badge.reasons.length > 0 && <span className="r-sess-reasons">{badge.reasons.join('; ')}</span>}
        </span>
      );
    },
  }),
]);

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
  /** Removes a confirmed-deleted session from the listing and moves the selection to its neighbour. */
  onSessionDeleted: (sessionId: string) => void;
  onRetryDetail: () => void;
  onOpenOverview: (sessionId: string) => void;
  onOpenScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

/** Reports Sessions page: the recorded-session list with store usage, import, and the selected session's panel. */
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
  const rows = useMemo(() => buildSessionsTableRows(sessions, activeSession), [sessions, activeSession]);
  const usage = listing ? buildStoreUsage(listing) : null;
  const [deletedNotice, setDeletedNotice] = useState<string | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    // The deleted session's panel unmounts with its Delete button, so move focus to the outcome.
    if (deletedNotice) noticeRef.current?.focus();
  }, [deletedNotice]);

  return (
    <>
      <div className="r-view-head">
        <h1 id="r-h-sessions" className="r-view-title">
          Saved sessions
        </h1>
        <span className="r-view-sub">
          {usage
            ? [usage.summary, usage.recorderText].filter((part) => part !== null).join(' · ')
            : 'Loading recorded sessions…'}
        </span>
      </div>

      <p ref={noticeRef} className="r-sess-deleted" role="status" tabIndex={-1}>
        {deletedNotice}
      </p>

      {usage?.warning && (
        <p className="r-sess-warning" role="status">
          {usage.warning}
        </p>
      )}

      <Panel
        title="Recorded sessions"
        meta={usage ? `${usage.countText} · ${usage.sizeText}` : undefined}
        actions={
          listing ? (
            <ImportControl
              maxBytes={listing.limits.maxSessionBytes}
              onImported={(sessionId) => {
                onSelectSession(sessionId);
                onSessionsChanged();
              }}
            />
          ) : undefined
        }
        padding="none"
        className="r-sess-table-panel"
      >
        {sessionsState.status === 'loading' && (
          <p className="r-placeholder-copy r-sess-pad">Loading recorded sessions from the local store.</p>
        )}
        {sessionsState.status === 'ready' && sessions.length === 0 && (
          <p className="r-placeholder-copy r-sess-pad">
            No recorded sessions yet. Start profiling an app in Live Profiler and a session is recorded
            automatically, or import a session file exported from another Lionscope.
          </p>
        )}
        {sessions.length > 0 && (
          <DataTable
            data={rows}
            columns={SESSION_COLUMNS}
            getRowId={(row) => row.id}
            initialSorting={[{ id: 'startedAt', desc: true }]}
            selectedRowId={activeSession?.id ?? null}
            onRowSelect={(row) => onSelectSession(row.id)}
            ariaLabel="Recorded sessions"
            minTableWidth="wide"
          />
        )}
      </Panel>

      {activeSession && (
        <SessionDetailPanel
          key={activeSession.id}
          session={activeSession}
          sessions={sessions}
          detailState={detailState}
          onSessionsChanged={onSessionsChanged}
          onDeleted={(sessionId, title) => {
            setDeletedNotice(`Deleted "${title}".`);
            onSessionDeleted(sessionId);
          }}
          onRetryDetail={onRetryDetail}
          onOpenOverview={onOpenOverview}
          onOpenScreen={onOpenScreen}
          onOpenCompare={onOpenCompare}
        />
      )}
    </>
  );
}

type ImportStatus =
  | { kind: 'idle' }
  | { kind: 'pending'; fileName: string }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string };

function readFileText(file: File): Promise<string | null> {
  return file.text().then(
    (text) => text,
    () => null,
  );
}

/** File picker that checks the file locally, uploads it, and explains every refusal in plain words. */
function ImportControl({
  maxBytes,
  onImported,
}: {
  maxBytes: number;
  onImported: (sessionId: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<ImportStatus>({ kind: 'idle' });
  const pending = status.kind === 'pending';

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    // Reset so picking the same file again still fires a change event.
    event.target.value = '';
    if (!file || pending) return;
    setStatus({ kind: 'pending', fileName: file.name });
    const text = file.size > 0 && file.size <= maxBytes ? await readFileText(file) : null;
    const checked = checkImportFile({ name: file.name, size: file.size }, text, maxBytes);
    if (!checked.ok) {
      setStatus({ kind: 'error', text: checked.error });
      return;
    }
    try {
      const result = await importReportsSession(checked.text);
      setStatus({ kind: 'done', text: `Imported "${result.session.title}" as a new session.` });
      onImported(result.session.id);
    } catch (error) {
      setStatus({ kind: 'error', text: describeImportError(file.name, error) });
    }
  };

  return (
    <div className="r-sess-import">
      <input
        ref={inputRef}
        type="file"
        accept=".json,application/json"
        className="r-sr-only"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="session-import-input"
        onChange={(event) => void handleFile(event)}
      />
      <button
        type="button"
        className="r-ctl"
        aria-disabled={pending || undefined}
        aria-describedby="r-sess-import-status"
        onClick={() => {
          if (!pending) inputRef.current?.click();
        }}
      >
        <Upload size={14} aria-hidden="true" />
        {pending ? 'Importing…' : 'Import session'}
      </button>
      <p
        id="r-sess-import-status"
        className={
          status.kind === 'error'
            ? 'r-sess-import-status r-sess-import-status--error'
            : status.kind === 'done'
              ? 'r-sess-import-status r-sess-import-status--done'
              : 'r-sess-import-status'
        }
        role={status.kind === 'error' ? 'alert' : 'status'}
      >
        {status.kind === 'pending' && `Checking "${status.fileName}"…`}
        {(status.kind === 'done' || status.kind === 'error') && status.text}
      </p>
    </div>
  );
}
