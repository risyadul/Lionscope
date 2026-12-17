import type {
  ReportsRecorderStatus,
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
} from '../lib/api.ts';
import {
  ExportMenu,
  RecordingStatus,
  SessionInfo,
  SessionPicker,
  formatSessionShortMeta,
} from './SessionControls.tsx';

export interface SessionHeaderProps {
  session: ReportsSessionListItem | null;
  sessions: readonly ReportsSessionListItem[];
  detail?: ReportsSessionDetailResponse | null;
  recorder?: ReportsRecorderStatus | null;
  placeholder?: string;
  onSelect: (sessionId: string) => void;
}

/** Single-session header strip used by Overview and Screens (Compare and Sessions use page-owned pickers). */
export function SessionHeader({
  session,
  sessions,
  detail,
  recorder,
  placeholder,
  onSelect,
}: SessionHeaderProps) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-x-2 sm:gap-x-3">
      <SessionPicker
        label="Recorded session"
        value={session}
        sessions={sessions}
        placeholder={placeholder}
        onSelect={onSelect}
        className="max-sm:flex-1"
      />
      {session && (
        <p className="min-w-0 truncate text-sm text-ink-muted max-md:hidden">
          {formatSessionShortMeta(session, detail)}
        </p>
      )}
      <div className="ml-auto flex shrink-0 items-center">
        <RecordingStatus session={session} detail={detail} recorder={recorder} />
        <SessionInfo session={session} detail={detail} />
        <ExportMenu session={session} />
      </div>
    </div>
  );
}
