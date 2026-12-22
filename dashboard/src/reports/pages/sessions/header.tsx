import { useRef, useState, type ChangeEvent } from 'react';
import { Upload } from 'lucide-react';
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
  listing: ReportsSessionListResponse | null;
  status: 'loading' | 'ready' | 'error';
  recorder: ReportsRecorderStatus | null;
  onSelectSession: (sessionId: string) => void;
  onSessionsChanged: () => void;
}

/** Page title, storage capacity and next-to-remove session, header Recorder off trigger, and Import. */
function SessionsHeader({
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
      <h1 className="text-lg font-semibold text-ink-strong">Sessions</h1>
      <p
        className={`min-w-0 text-sm text-ink-muted max-sm:w-full sm:flex-1 ${
          showRecorderOff ? '' : 'min-[390px]:max-sm:order-3'
        }`}
      >
        {usage ? (
          <>
            <span className="text-ink">
              {usage.countText}, {usage.sizeText}
            </span>
            {usage.nextToRemove &&
              `. When this is full, the oldest one you have not kept is removed first: “${usage.nextToRemove.title}”.`}
            {!usage.nextToRemove &&
              usage.protectedSummary &&
              `. Nothing can be removed automatically: ${usage.protectedSummary}.`}
            {usage.count === 0 && '.'}
          </>
        ) : status === 'error' ? (
          'Storage summary unavailable.'
        ) : (
          'Loading recorded sessions…'
        )}
      </p>
      <div
        className={`ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 ${
          showRecorderOff
            ? 'max-sm:ml-0 max-sm:w-full max-sm:justify-start'
            : 'max-[389px]:ml-0 max-[389px]:w-full max-[389px]:justify-start'
        }`}
      >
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
          variant="outline"
          disabled={importing || !listing}
          onClick={() => inputRef.current?.click()}
          className="shrink-0"
        >
          <Upload className="size-4" aria-hidden="true" />
          {importing ? 'Importing…' : 'Import a session'}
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
        listing={ctx.sessionsState.data}
        status={ctx.sessionsState.status}
        recorder={ctx.recorder}
        onSelectSession={ctx.onSelectSession}
        onSessionsChanged={ctx.onSessionsChanged}
      />
    ),
  };
}
