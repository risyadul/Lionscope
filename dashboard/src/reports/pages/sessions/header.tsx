import { Help } from '../../console/Help.tsx';
import { describeSessionTruncations } from '../../console/index.ts';
import { useRef, useState, type ChangeEvent } from 'react';
import { ChevronDown, Upload } from 'lucide-react';
import {
  RecorderOffNotice,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
} from '../../console/index.ts';
import {
  importReportsSession,
  type ReportsRecorderStatus,
  type ReportsSessionListResponse,
} from '../../lib/api.ts';
import { checkImportFile, describeImportError } from '../../lib/sessionActions.ts';
import { buildStoreUsage } from '../../lib/sessionsModel.ts';
import { Button } from '../../primitives/index.ts';
import { setSessionsNotice, useKeepSessionsNoticeAlive } from './noticeStore.ts';

function readFileText(file: File): Promise<string | null> {
  return file.text().then(
    (text) => text,
    () => null,
  );
}

interface SessionsHeaderProps {
  partial: string | null;
  listing: ReportsSessionListResponse | null;
  status: 'loading' | 'ready' | 'error';
  recorder: ReportsRecorderStatus | null;
  onSelectSession: (sessionId: string) => void;
  onSessionsChanged: () => void;
}

/** Page title, storage capacity and next-to-remove session, header Recorder off trigger, and Import. */
function SessionsHeader({
  partial,
  listing,
  status,
  recorder,
  onSelectSession,
  onSessionsChanged,
}: SessionsHeaderProps) {
  useKeepSessionsNoticeAlive();
  const inputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  const usage = listing ? buildStoreUsage(listing) : null;
  const sessions = listing?.sessions ?? [];
  const showRecorderOff = recorder?.enabled === false;

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file || importing || !listing) return;

    const maxBytes = listing.limits.maxSessionBytes;
    setImporting(true);
    try {
      const text = file.size > 0 && file.size <= maxBytes ? await readFileText(file) : null;
      const checked = checkImportFile({ name: file.name, size: file.size }, text, maxBytes);
      if (!checked.ok) {
        setSessionsNotice({
          isProblem: true,
          title: `“${file.name}” was not imported`,
          text: checked.error,
        });
        return;
      }

      const result = await importReportsSession(checked.text);
      const duplicateTitle = sessions.some(
        (existing) => existing.id !== result.session.id && existing.title === result.session.title,
      );
      setSessionsNotice({
        isProblem: false,
        title: `Imported “${result.session.title}”`,
        text: duplicateTitle
          ? 'You already have a session with this name, so the copy is marked Imported.'
          : 'Added as a new copy and marked Imported.',
      });
      onSelectSession(result.session.id);
      onSessionsChanged();
    } catch (error) {
      setSessionsNotice({
        isProblem: true,
        title: `“${file.name}” was not imported`,
        text: describeImportError(file.name, error),
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <h1 className="text-2xl font-semibold text-ink-strong">Sessions</h1>
      {recorder?.enabled && (
        <span className="bg-raised rounded px-2 py-1 text-xs font-medium">
          {recorder.recording ? 'Recording' : 'Recorder idle'}
        </span>
      )}
      {partial && (
        <Help
          label="Partial details"
          trigger={
            <span className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-md border border-mid-text/50 px-2 text-sm text-mid-text hover:bg-raised">
              Partial details <ChevronDown aria-hidden size={14} />
            </span>
          }
        >
          {partial}
        </Help>
      )}
      {usage && listing ? (
        <details className="ml-auto text-xs text-ink-muted">
          <summary className="cursor-pointer touch-target flex items-center gap-2" aria-label="Storage usage">
            <span className="micro">
              <span
                style={{
                  background: 'var(--accent)',
                  width:
                    Math.min(100, (listing.totalBytes / Math.max(1, listing.limits.maxStoreBytes)) * 100) +
                    '%',
                  minWidth: listing.totalBytes ? 1 : 0,
                }}
              />
            </span>
            {usage.sizeText.replace(' of ', ' / ').replaceAll(/ (KiB|MiB|GiB|B)\b/g, '$1')} ⓘ
          </summary>
          <p className="max-w-80 [overflow-wrap:anywhere]">
            <span className="text-ink">
              {usage.countText}, {usage.sizeText}
            </span>
            {usage.nextToRemove &&
              `. When this is full, the oldest one you have not kept is removed first: “${usage.nextToRemove.title}”.`}
            {!usage.nextToRemove &&
              usage.protectedSummary &&
              `. Nothing can be removed automatically: ${usage.protectedSummary}.`}
            {usage.count === 0 && '.'}
          </p>
        </details>
      ) : (
        <p>{status === 'error' ? 'Storage unavailable' : 'Loading…'}</p>
      )}
      <div className={showRecorderOff ? 'flex flex-wrap items-center gap-2' : 'flex'}>
        <RecorderOffNotice recorder={recorder} align="end" />
        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="session-import-input"
          className="sr-only"
          onChange={(event) => void handleFile(event)}
        />
        <Button
          type="button"
          aria-label={importing ? 'Importing…' : 'Import a session'}
          variant="outline"
          disabled={importing || !listing}
          onClick={() => inputRef.current?.click()}
          className="shrink-0"
        >
          <Upload className="size-4" aria-hidden="true" />
          {importing ? 'Importing…' : 'Import'}
        </Button>
      </div>
    </>
  );
}

/** Owned by R16 (Sessions): places the Sessions header and takes over `RecorderOffNotice` placement. */
export function buildSessionsHeader(ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
  return {
    placesRecorderOff: true,
    header: (
      <SessionsHeader
        partial={
          describeSessionTruncations(ctx.headerDetail) ??
          (ctx.headerDetail?.detailRefs.some((ref) => ref.spansTruncated)
            ? 'Step capture reached the limit for one or more visits.'
            : null)
        }
        listing={ctx.sessionsState.data}
        status={ctx.sessionsState.status}
        recorder={ctx.recorder}
        onSelectSession={ctx.onSelectSession}
        onSessionsChanged={ctx.onSessionsChanged}
      />
    ),
  };
}
