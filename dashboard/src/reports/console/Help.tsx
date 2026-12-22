import type { ReactNode } from 'react';
import { CircleHelp } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '../primitives/index.ts';

export function Help({
  label,
  children,
  trigger,
  description,
}: {
  label: string;
  children: ReactNode;
  trigger?: ReactNode;
  description?: string;
}) {
  return (
    <Popover>
      <PopoverTrigger
        className={`touch-target touch-target-icon inline-flex max-w-full shrink-0 items-center justify-center rounded text-ink-muted hover:text-link ${trigger ? '' : 'px-1'}`}
        aria-label={label}
        aria-description={description}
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
