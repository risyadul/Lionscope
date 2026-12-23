import { useEffect, useRef } from 'react';
import { CircleAlert, CircleCheck, X } from 'lucide-react';
import { Button } from '../primitives/index.ts';

export interface NoticeContent {
  readonly isProblem: boolean;
  readonly title: string;
  readonly text?: string;
  /** Focuses the notice on mount (e.g., after deleting a session when the trigger disappears). */
  readonly takesFocus?: boolean;
}

export interface NoticeProps {
  notice: NoticeContent;
  onDismiss?: () => void;
}

/** Accessible inline status or problem banner (`role="alert"` for errors, `role="status"` otherwise). */
export function Notice({ notice, onDismiss }: NoticeProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice.takesFocus) ref.current?.focus();
  }, [notice]);
  const Icon = notice.isProblem ? CircleAlert : CircleCheck;
  return (
    <div
      ref={ref}
      role={notice.isProblem ? 'alert' : 'status'}
      tabIndex={-1}
      className="flex items-start gap-2.5 rounded-[12px] bg-panel py-2.5 pr-2 pl-3 text-sm outline-none"
    >
      <Icon
        className={`mt-0.5 size-4 shrink-0 ${notice.isProblem ? 'text-slow' : 'text-ink-muted'}`}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="font-medium break-words text-ink-strong">{notice.title}</p>
        {notice.text && <p className="text-ink-muted">{notice.text}</p>}
      </div>
      {onDismiss && (
        <Button
          type="button"
          variant="ghost"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="size-7 px-0 max-sm:size-11"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
