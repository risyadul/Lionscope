import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '../lib/cn.ts';

export function PageHeader({
  mode = 'Live',
  title,
  subtitle,
  children,
  className,
  id,
}: {
  mode?: 'Live' | 'Reports' | 'Artifacts';
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <header className={cn('flex min-w-0 flex-wrap items-center gap-2', className)}>
      <div className="mr-auto flex min-w-0 items-center gap-2">
        <span className="flex items-center gap-1 text-sm font-medium text-ink-muted">
          {mode}
          <ChevronRight size={14} aria-hidden />
        </span>
        <h1 id={id} className="m-0 text-lg font-semibold tracking-tight text-ink-strong">
          {title}
        </h1>
        {subtitle}
      </div>
      {children}
    </header>
  );
}
