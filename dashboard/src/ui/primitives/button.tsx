import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../lib/cn.ts';

/**
 * Variant styles for dashboard actions using semantic surface and interaction tokens.
 */
const buttonVariants = cva(
  "touch-target group/button inline-flex shrink-0 items-center justify-center border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:brightness-105 disabled:bg-raised disabled:text-ink-muted disabled:opacity-100',
        primary:
          'bg-primary text-primary-foreground hover:brightness-105 disabled:bg-raised disabled:text-ink-muted disabled:opacity-100',
        danger: 'border-slow-text text-slow-text hover:bg-slow-zone',
        outline:
          'border-input bg-transparent hover:bg-hover hover:text-ink-strong aria-expanded:bg-hover aria-expanded:text-ink-strong',
        secondary:
          'border-divider bg-secondary text-secondary-foreground hover:bg-hover hover:text-ink-strong aria-expanded:bg-hover aria-expanded:text-ink-strong',
        ghost:
          'text-ink hover:bg-hover hover:text-ink-strong aria-expanded:bg-hover aria-expanded:text-ink-strong',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40',
        link: 'text-link underline-offset-4 hover:underline',
      },
      size: {
        md: 'h-8 gap-1.5 px-3',
        default: 'h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        xs: "h-6 gap-1 rounded-md px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-md px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        icon: 'touch-target-icon size-8',
        'icon-xs':
          "touch-target-icon size-6 rounded-md in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'touch-target-icon size-7 rounded-md in-data-[slot=button-group]:rounded-lg',
        'icon-lg': 'touch-target-icon size-9',
      },
      shape: { pill: 'rounded-full', default: 'rounded-lg' },
    },
    defaultVariants: {
      shape: 'default',
      variant: 'default',
      size: 'default',
    },
  },
);

/**
 * Base UI button primitive shared across workspaces.
 */
function Button({
  className,
  shape,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, shape, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
