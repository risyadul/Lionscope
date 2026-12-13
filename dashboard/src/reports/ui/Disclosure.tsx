import { useState, type ReactNode } from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';
import './disclosure.css';

export interface DisclosureProps {
  label: string;
  openLabel?: string;
  subtitle?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
  className?: string;
}

/** Expandable details block backed by Base UI Collapsible. */
export function Disclosure({
  label,
  openLabel,
  subtitle,
  open,
  defaultOpen,
  onOpenChange,
  children,
  className,
}: DisclosureProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen ?? false);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;
  const isExpandedLabel = isOpen && openLabel ? openLabel : label;
  return (
    <Collapsible.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={(next) => {
        if (!isControlled) setInternalOpen(next);
        onOpenChange?.(next);
      }}
      className={className ? `r-disclosure ${className}` : 'r-disclosure'}
    >
      <Collapsible.Trigger className="r-disclosure-trigger">
        <ChevronRight size={16} className="r-disclosure-chevron" aria-hidden="true" />
        <span className="r-disclosure-label">{isExpandedLabel}</span>
        {subtitle && <span className="r-disclosure-sub">{subtitle}</span>}
      </Collapsible.Trigger>
      <Collapsible.Panel className="r-disclosure-panel">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
