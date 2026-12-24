import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { cn } from '../lib/cn.ts';
export const Tabs = BaseTabs.Root;
export const TabsContent = BaseTabs.Panel;
export function TabsList({
  variant = 'segmented',
  className,
  ...props
}: BaseTabs.List.Props & { variant?: 'segmented' | 'underline' }) {
  return (
    <BaseTabs.List
      activateOnFocus
      className={cn(
        'flex max-w-full items-center gap-1 overflow-auto text-sm font-medium text-ink-muted [&_button]:shrink-0 [&_button]:px-3 [&_button]:py-2 [&_button[data-active]]:text-link',
        variant === 'segmented'
          ? 'rounded-full border border-divider bg-canvas p-0.5 [&_button]:rounded-full [&_button[data-active]]:bg-wash'
          : 'border-b border-divider [&_button]:border-b-2 [&_button]:border-transparent [&_button[data-active]]:border-link',
        className,
      )}
      {...props}
    />
  );
}
export function TabsTrigger({ className, ...props }: BaseTabs.Tab.Props) {
  return <BaseTabs.Tab className={cn('touch-target focus-visible:outline-ring', className)} {...props} />;
}
