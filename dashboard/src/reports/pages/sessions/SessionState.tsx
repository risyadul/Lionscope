import { Bookmark } from 'lucide-react';
import type { RecordedSessionStatus } from '@lionscope/protocol/reports';
import { SESSION_STATUS_LABELS } from '../../lib/sessionsModel.ts';

export interface SessionStateProps {
  status: RecordedSessionStatus;
  kept: boolean;
  imported: boolean;
}

/** Plain words and neutral tags: a session's lifecycle state is not a performance problem. */
export function SessionState({ status, kept, imported }: SessionStateProps) {
  const tags = [kept ? 'Kept' : null, imported ? 'Imported' : null].filter(
    (tag): tag is string => tag !== null,
  );
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
      {status !== 'complete' && (
        <span className="font-medium text-ink-strong">{SESSION_STATUS_LABELS[status]}</span>
      )}
      {tags.map((tag) =>
        tag === 'Kept' ? (
          <Bookmark key={tag} size={14} aria-label="Kept">
            <title>Kept</title>
          </Bookmark>
        ) : (
          <span
            key={tag}
            className="rounded-[3px] border border-control-line px-1 text-xs leading-4 text-ink"
          >
            {tag}
          </span>
        ),
      )}
    </span>
  );
}
