import { useEffect, useRef, useState } from 'react';
import { Activity, CircleAlert, Copy, Download, Info, ShieldCheck } from 'lucide-react';
import {
  exportReportsSession,
  formatSessionDevice,
  formatSessionOptionLabel,
  saveExportedSession,
  type ReportsRecorderStatus,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
} from '../lib/api.ts';
import {
  SESSION_STATUS_LABELS,
  describeSessionActionError,
  formatSessionDuration,
  formatSessionStartTime,
  isSessionImported,
  isSessionRecording,
} from '../lib/sessionMeta.ts';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../primitives/index.ts';
import { RECORDER_OFF_HELP } from './RecorderOffNotice.tsx';
import { SessionFacts, describeSessionTruncations } from './SessionFacts.tsx';

/** Icon-only on narrow phones (`<= 640 px`) with 44 px touch target, icon + label above 640 px. */
const HEADER_BUTTON = 'touch-target h-8 px-2.5 text-sm font-normal max-sm:size-11 max-sm:px-0';
const NOTICE_MS = 2500;

/** Compact single-line summary used beside the header session picker on wide screens. */
export function formatSessionShortMeta(
  session: ReportsSessionListItem,
  detail?: ReportsSessionDetailResponse | null,
): string {
  const parts: string[] = [session.header.app.packageName];
  const device = formatSessionDevice(session);
  if (device) parts.push(device);
  parts.push(formatSessionDuration(session.durationMs));
  if (detail) {
    const visits = detail.analysis.visitTimeline.length;
    parts.push(`${visits} ${visits === 1 ? 'visit' : 'visits'}`);
  }
  return parts.join(' · ');
}

export interface SessionPickerProps {
  label: string;
  value: ReportsSessionListItem | null;
  sessions: readonly ReportsSessionListItem[];
  onSelect: (id: string) => void;
  placeholder?: string;
  disabled?: boolean;
  describe?: (session: ReportsSessionListItem) => string;
  isDisabled?: (session: ReportsSessionListItem) => boolean;
  /** Optional imported override used by R16; defaults to `session.imported` / `session.importedAt`. */
  isImported?: (session: ReportsSessionListItem) => boolean;
  className?: string;
}

/** Shared session selector for `SessionHeader`, "Compare with", and Compare sides. */
export function SessionPicker(props: SessionPickerProps) {
  const {
    label,
    value,
    sessions,
    onSelect,
    placeholder = 'Pick a session',
    disabled = false,
    describe,
    isDisabled,
    isImported,
    className = '',
  } = props;
  const triggerDisabled = disabled || sessions.length === 0;
  return (
    <Select
      value={value?.id ?? null}
      disabled={triggerDisabled}
      onValueChange={(next) => {
        if (typeof next === 'string') onSelect(next);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={label}
        disabled={triggerDisabled}
        className={`min-w-0 text-sm data-[size=sm]:h-8 max-sm:data-[size=sm]:h-11 ${className}`}
      >
        <SelectValue>
          <span className="truncate font-medium text-ink-strong">
            {value ? formatSessionOptionLabel(value) : placeholder}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        className="max-h-96 w-80 max-w-[calc(100vw-2rem)]"
      >
        {sessions.map((item) => {
          const importedLabel = (isImported ? isImported(item) : isSessionImported(item))
            ? 'Imported copy'
            : null;
          return (
            <SelectItem key={item.id} value={item.id} disabled={isDisabled?.(item)}>
              <span className="flex w-full min-w-0 flex-col py-0.5 whitespace-normal">
                <span className="truncate font-medium text-ink-strong">{formatSessionOptionLabel(item)}</span>
                <span className="text-xs text-ink-muted">
                  {[
                    item.header.app.packageName,
                    importedLabel,
                    item.status !== 'complete' ? SESSION_STATUS_LABELS[item.status] : null,
                    formatSessionStartTime(item.startedAt),
                    describe?.(item),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

export interface RecordingStatusProps {
  session: ReportsSessionListItem | null;
  detail?: ReportsSessionDetailResponse | null;
  recorder?: ReportsRecorderStatus | null;
}

/** Shows active recording, omitted-detail truncation notices, or when background recording is turned off. */
export function RecordingStatus({ session, detail, recorder }: RecordingStatusProps) {
  const isRecording = Boolean(session && isSessionRecording(session));
  const truncationText = describeSessionTruncations(detail);
  const hasTruncation = truncationText !== null;
  const isRecorderOff = recorder?.enabled === false;
  if (!isRecording && !hasTruncation && !isRecorderOff) return null;

  const label = [
    isRecording ? 'Recording' : null,
    hasTruncation ? 'some details missing' : null,
    !isRecording && isRecorderOff ? 'Recorder off' : null,
  ]
    .filter(Boolean)
    .join(', ');
  const Icon = isRecording ? Activity : CircleAlert;

  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" className={HEADER_BUTTON} aria-label={label} />}>
        <Icon className="size-4 text-ink-muted" aria-hidden="true" />
        <span className="max-sm:hidden">{label}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-3 p-4">
        <PopoverTitle className="font-semibold text-ink-strong">Recording and completeness</PopoverTitle>
        {isRecording && <p>Still recording. New visits are added a few seconds after they close.</p>}
        {isRecorderOff && (
          <p>
            <strong className="block font-medium text-ink-strong">Recorder off</strong>
            {recorder?.notice?.message?.trim() || RECORDER_OFF_HELP}
          </p>
        )}
        {truncationText && (
          <p>
            <strong className="block font-medium text-ink-strong">What is missing</strong>
            {truncationText}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

export interface SessionInfoProps {
  session: ReportsSessionListItem | null;
  detail?: ReportsSessionDetailResponse | null;
}

/** Opens the modal dialog listing verified session, device, SDK, and privacy facts. */
export function SessionInfo({ session, detail }: SessionInfoProps) {
  return (
    <Dialog>
      <DialogTrigger
        disabled={!session}
        render={
          <Button
            variant="ghost"
            disabled={!session}
            className={HEADER_BUTTON}
            aria-label={session ? 'Session info' : 'Session info: no session selected'}
          />
        }
      >
        <Info className="size-4 text-ink-muted" aria-hidden="true" />
        <span className="max-sm:hidden">Session info</span>
      </DialogTrigger>
      {session && (
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold text-ink-strong">{session.title}</DialogTitle>
            <DialogDescription>
              Reports never store request headers or bodies, saved values from the app, or crash stack traces.
            </DialogDescription>
          </DialogHeader>
          <SessionFacts session={session} detail={detail} />
        </DialogContent>
      )}
    </Dialog>
  );
}

export interface ExportFeedback {
  kind: 'status' | 'error';
  text: string;
}

export interface ExportMenuProps {
  session: ReportsSessionListItem | null;
  /** Lets parent strips (such as `SessionHeader`) render export/copy feedback on their own full-width row. */
  onFeedbackChange?: (feedback: ExportFeedback | null) => void;
}

/** Export dropdown for downloading the real session JSON, checking privacy scope, or copying the permalink. */
export function ExportMenu({ session, onFeedbackChange }: ExportMenuProps) {
  const currentSessionId = session?.id ?? null;
  const [feedbackState, setFeedbackState] = useState<{
    sessionId: string | null;
    feedback: ExportFeedback | null;
  } | null>(null);
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null);
  const [isContentsOpen, setIsContentsOpen] = useState(false);
  const timerRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string | null>(currentSessionId);

  const feedback = feedbackState?.sessionId === currentSessionId ? feedbackState.feedback : null;
  const pending = pendingSessionId !== null && pendingSessionId === currentSessionId;

  useEffect(() => {
    sessionIdRef.current = currentSessionId;
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [currentSessionId]);

  const publishFeedback = (targetSessionId: string | null, next: ExportFeedback | null) => {
    if (sessionIdRef.current !== targetSessionId) return;
    setFeedbackState(next ? { sessionId: targetSessionId, feedback: next } : null);
    onFeedbackChange?.(next);
  };

  const showNotice = (targetSessionId: string | null, text: string) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    publishFeedback(targetSessionId, { kind: 'status', text });
    timerRef.current = window.setTimeout(() => {
      publishFeedback(targetSessionId, null);
    }, NOTICE_MS);
  };

  const handleDownload = async () => {
    if (!session || pending) return;
    const targetSessionId = session.id;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    publishFeedback(targetSessionId, null);
    setPendingSessionId(targetSessionId);
    try {
      saveExportedSession(await exportReportsSession(targetSessionId));
      showNotice(targetSessionId, 'Exported');
    } catch (error) {
      publishFeedback(targetSessionId, {
        kind: 'error',
        text: describeSessionActionError('export', error),
      });
    } finally {
      setPendingSessionId((cur) => (cur === targetSessionId ? null : cur));
    }
  };

  const copyLink = async () => {
    const targetSessionId = currentSessionId;
    try {
      await navigator.clipboard.writeText(window.location.href);
      showNotice(targetSessionId, 'Link copied');
    } catch {
      showNotice(targetSessionId, 'Copy the address bar instead');
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={!session || pending}
          render={
            <Button
              variant="ghost"
              disabled={!session || pending}
              className={HEADER_BUTTON}
              aria-label={pending ? 'Exporting…' : session ? 'Export' : 'Export: no session selected'}
            />
          }
        >
          <Download className="size-4 text-ink-muted" aria-hidden="true" />
          <span className="max-sm:hidden">{pending ? 'Exporting…' : 'Export'}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem onClick={() => void handleDownload()}>
            <Download aria-hidden="true" />
            Download this session
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setIsContentsOpen(true)}>
            <ShieldCheck aria-hidden="true" />
            See what is included
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copyLink()}>
            <Copy aria-hidden="true" />
            Copy link to this view
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {!onFeedbackChange && feedback && (
        <p
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`min-w-0 basis-full text-xs break-words ${
            feedback.kind === 'error' ? 'font-medium text-slow-text' : 'text-ink-muted'
          }`}
        >
          {feedback.text}
        </p>
      )}
      <Dialog open={isContentsOpen} onOpenChange={setIsContentsOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold text-ink-strong">
              What an export contains
            </DialogTitle>
            <DialogDescription>
              Private values are removed when recording, and checked again on import.
            </DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1.5 pl-4">
            <li>Screen names, times and frame counts</li>
            <li>API hosts and paths, with IDs and tokens replaced</li>
            <li>Function and library names used in Show details</li>
          </ul>
        </DialogContent>
      </Dialog>
    </div>
  );
}
