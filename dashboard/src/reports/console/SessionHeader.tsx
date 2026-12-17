import { useState } from 'react';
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
  type ExportFeedback,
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
  const currentSessionId = session?.id ?? null;
  const [feedbackState, setFeedbackState] = useState<{
    sessionId: string | null;
    feedback: ExportFeedback | null;
  } | null>(null);
  const exportFeedback = feedbackState?.sessionId === currentSessionId ? feedbackState.feedback : null;

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 sm:gap-x-3">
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
          <ExportMenu
            session={session}
            onFeedbackChange={(feedback) => setFeedbackState({ sessionId: currentSessionId, feedback })}
          />
        </div>
      </div>
      {exportFeedback && (
        <p
          role={exportFeedback.kind === 'error' ? 'alert' : 'status'}
          className={`min-w-0 basis-full text-xs break-words ${
            exportFeedback.kind === 'error' ? 'font-medium text-slow-text' : 'text-ink-muted'
          }`}
        >
          {exportFeedback.text}
        </p>
      )}
    </div>
  );
}
