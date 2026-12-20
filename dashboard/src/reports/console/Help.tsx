import type { ReactNode } from 'react';
import { CircleHelp } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '../primitives/index.ts';

export function Help({
  label,
  children,
  trigger,
}: {
  label: string;
  children: ReactNode;
  trigger?: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        className="touch-target inline-flex shrink-0 items-center justify-center rounded px-1 text-ink-muted hover:text-link"
        aria-label={label}
      >
        {trigger ?? <CircleHelp aria-hidden size={15} />}
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        className="max-h-[min(75dvh,var(--available-height))] w-96 overflow-y-auto p-4 [overflow-wrap:anywhere]"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
