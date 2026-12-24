import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../lib/cn.ts';
export function Card({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('min-w-0 rounded-[12px] border border-divider bg-panel p-4 text-ink', className)}
      {...props}
    />
  );
}
export const Panel = Card;
export function StatCard({
  label,
  value,
  children,
  ...props
}: ComponentProps<'div'> & { label: ReactNode; value: ReactNode }) {
  return (
    <Card {...props}>
      <div className="text-xs font-semibold tracking-wider text-ink-muted uppercase">{label}</div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <strong className="text-[2rem] tracking-tight tabular-nums">{value}</strong>
        {children}
      </div>
    </Card>
  );
}
const tones = {
  neutral: 'bg-raised text-ink',
  amber: 'bg-wash text-link',
  ok: 'bg-raised text-ok-text',
  slow: 'bg-raised text-slow-text',
  cerulean: 'bg-panel text-[color:var(--io-wait)]',
};
export function Badge({
  variant = 'neutral',
  className,
  ...props
}: ComponentProps<'span'> & { variant?: keyof typeof tones }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium',
        tones[variant],
        className,
      )}
      {...props}
    />
  );
}
export const Pill = Badge;
export function Table({ className, ...props }: ComponentProps<'table'>) {
  return (
    <div className="min-w-0 overflow-x-auto">
      <table
        className={cn(
          'w-full text-left text-sm tabular-nums [&_th]:text-ink-muted [&_tr]:border-b [&_tr]:border-divider [&_:is(td,th)]:px-3 [&_:is(td,th)]:py-2',
          className,
        )}
        {...props}
      />
    </div>
  );
}
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cn(
        'min-h-24 w-full rounded-lg border border-input bg-canvas px-3 py-2 text-[16px] text-ink focus-visible:outline-ring sm:text-sm',
        className,
      )}
      {...props}
    />
  );
}
