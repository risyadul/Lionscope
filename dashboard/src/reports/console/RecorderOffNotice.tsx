import { CircleAlert } from 'lucide-react';
import type { ReportsRecorderStatus } from '../lib/api.ts';
import { cn } from '../lib/cn.ts';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../primitives/index.ts';

export const RECORDER_OFF_HELP =
  'Turn it on with --allow-session-recording or LIONSCOPE_RECORD_SESSIONS=1, then restart Lionscope.';

export interface RecorderOffNoticeProps {
  recorder?: ReportsRecorderStatus | null;
  align?: 'start' | 'end';
  className?: string;
}

/**
 * Shared neutral-ink `Recorder off` status trigger and popover. Shown in `ConsoleShell` by default and
 * suppressed when a page header (`pages/sessions/header.tsx` in R16) places it itself.
 */
export function RecorderOffNotice({ recorder, align = 'start', className }: RecorderOffNoticeProps) {
  if (recorder?.enabled !== false) return null;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-slot="recorder-status"
            className={cn(
              'touch-target inline-flex min-h-8 items-center gap-1.5 rounded-[4px] px-2 text-xs font-medium whitespace-nowrap text-ink-muted hover:bg-raised hover:text-ink-strong',
              className,
            )}
          />
        }
      >
        <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Recorder off</span>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-72 gap-2 p-3">
        <PopoverTitle className="font-semibold text-ink-strong">Recorder off</PopoverTitle>
        <p>{recorder.notice?.message?.trim() || RECORDER_OFF_HELP}</p>
      </PopoverContent>
    </Popover>
  );
}
