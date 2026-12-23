import type { ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import { Button } from '../primitives/index.ts';

export interface EmptyViewProps {
  title?: string;
  description?: string;
  action?: ReactNode;
}

/** Empty-store state used when no recorded sessions exist yet. */
export function EmptyView({
  title = 'No recorded sessions yet',
  description = 'Open Live Profiler and press Start. Lionscope records the session while it runs, and it appears here after the first screen opens.',
  action,
}: EmptyViewProps) {
  return (
    <div className="mx-auto max-w-md py-[12vh] text-sm">
      <h1 className="text-lg font-semibold text-ink-strong">{title}</h1>
      <p className="mt-1.5 text-ink">{description}</p>
      {action ? (
        <div className="mt-4">{action}</div>
      ) : (
        <a
          href="/"
          className="touch-target mt-4 inline-flex h-8 items-center rounded-lg border border-input px-3 text-sm font-medium text-ink-strong hover:bg-hover"
        >
          Open Live Profiler
        </a>
      )}
    </div>
  );
}

const BLOCK = 'rounded-[4px] bg-raised';

/** Skeleton loading view aligned to the console grid with an accessible status announcement. */
export function LoadingView({ label = 'Loading the recorded session…' }: { label?: string }) {
  return (
    <div aria-busy="true" className="space-y-6">
      <p role="status" className="text-sm text-ink-muted">
        {label}
      </p>
      <div className="grid gap-x-10 gap-y-5 md:grid-cols-2" aria-hidden="true">
        <div className={`${BLOCK} h-24`} />
        <div className={`${BLOCK} h-24`} />
      </div>
      <div className="grid gap-x-7 gap-y-4 xl:grid-cols-[minmax(0,1fr)_356px]" aria-hidden="true">
        <div className="h-[400px] rounded-[12px] bg-panel" />
        <div className="space-y-3 py-4">
          {['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k) => (
            <div key={k} className={`${BLOCK} h-8`} />
          ))}
        </div>
      </div>
    </div>
  );
}

export interface ErrorViewProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
}

/** Accessible error state view used when session listings or details fail to load. */
export function ErrorView({
  title = 'Could not load recorded sessions',
  message,
  onRetry,
  retryLabel = 'Retry',
  action,
}: ErrorViewProps) {
  return (
    <div role="alert" className="rounded-[12px] bg-panel p-4 text-sm ring-1 ring-divider">
      <div className="flex items-start gap-2.5">
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-slow" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 className="text-base font-semibold text-ink-strong">{title}</h2>
          <p className="break-words text-ink">{message}</p>
          {(action || onRetry) && (
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              {onRetry && (
                <Button type="button" variant="outline" onClick={onRetry} className="touch-target">
                  {retryLabel}
                </Button>
              )}
              {action}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
