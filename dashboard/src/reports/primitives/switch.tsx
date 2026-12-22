import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { cn } from '../lib/cn.ts';

/**
 * Accessible toggle switch built on `@base-ui/react/switch`.
 * Pair with a label/control wrapped in `.touch-target` on mobile screens.
 */
function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        'inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-input bg-transparent transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:border-primary data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="block size-3 translate-x-0.5 rounded-full bg-ink transition-transform data-checked:translate-x-[15px] data-checked:bg-primary-foreground"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
