import type { ReactNode } from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import './tabs.css';

export interface ReportsTabItem {
  value: string;
  label: ReactNode;
  content: ReactNode;
  disabled?: boolean;
}

export interface ReportsTabsProps {
  value: string;
  onValueChange: (value: string) => void;
  items: readonly ReportsTabItem[];
  ariaLabel: string;
  className?: string;
}

/** Accessible horizontal tabs backed by Base UI Tabs. */
export function ReportsTabs({ value, onValueChange, items, ariaLabel, className }: ReportsTabsProps) {
  return (
    <BaseTabs.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') onValueChange(next);
      }}
      className={className ? `r-tabs ${className}` : 'r-tabs'}
    >
      <BaseTabs.List aria-label={ariaLabel} className="r-tab-list">
        {items.map((item) => (
          <BaseTabs.Tab key={item.value} value={item.value} disabled={item.disabled} className="r-tab">
            {item.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
      {items.map((item) => (
        <BaseTabs.Panel key={item.value} value={item.value} className="r-tab-panel">
          {item.content}
        </BaseTabs.Panel>
      ))}
    </BaseTabs.Root>
  );
}
