import { useEffect, useRef, useState } from 'react';
import { validateSessionTitle } from '../../lib/sessionsModel.ts';
import { Button, Input } from '../../primitives/index.ts';

export interface RenameFormProps {
  title: string;
  pending: boolean;
  serverError: string | null;
  onSave: (title: string) => void;
  onCancel: () => void;
  onClearServerError?: () => void;
}

/** Inline rename form for the selected session with local validation, Escape cancel, and server error feedback. */
export function RenameForm({
  title,
  pending,
  serverError,
  onSave,
  onCancel,
  onClearServerError,
}: RenameFormProps) {
  const [draft, setDraft] = useState(title);
  const [localError, setLocalError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const problem = localError ?? serverError;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const checked = validateSessionTitle(draft);
        if (!checked.ok) {
          setLocalError(checked.error);
          return;
        }
        setLocalError(null);
        onSave(checked.title);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !pending) {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <label htmlFor="rename-input" className="text-xs text-ink-muted">
        Session name
      </label>
      <Input
        ref={inputRef}
        id="rename-input"
        value={draft}
        maxLength={200}
        disabled={pending}
        aria-invalid={problem !== null}
        aria-describedby={problem ? 'rename-problem' : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          setLocalError(null);
          onClearServerError?.();
        }}
        className="mt-1"
      />
      {problem && (
        <p id="rename-problem" role="alert" className="mt-1 text-xs text-slow-text">
          {problem}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="submit" disabled={pending}>
          {pending ? 'Renaming…' : 'Save name'}
        </Button>
        <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
