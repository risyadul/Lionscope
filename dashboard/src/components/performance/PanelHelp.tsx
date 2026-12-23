import type { ReactNode } from 'react';
import { CircleHelp } from 'lucide-react';
import { Button, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../../ui/primitives/index.ts';
export function PanelHelp({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size="sm" />}>
        <CircleHelp aria-hidden />
        {title} help
      </PopoverTrigger>
      <PopoverContent className="perf-popup w-96">
        <PopoverTitle>{title}</PopoverTitle>
        {children}
      </PopoverContent>
    </Popover>
  );
}
