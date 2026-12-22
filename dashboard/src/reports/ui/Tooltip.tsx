import type { ReactElement, ReactNode } from 'react';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import './tooltip.css';

export interface ReportsTooltipProviderProps {
  children: ReactNode;
  delay?: number;
}

/** Shared delay provider for Reports tooltips. */
export function ReportsTooltipProvider({ children, delay = 250 }: ReportsTooltipProviderProps) {
  return <BaseTooltip.Provider delay={delay}>{children}</BaseTooltip.Provider>;
}

export interface ReportsTooltipProps {
  content: ReactNode;
  children: ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
}

/** Accessible hover/focus tooltip backed by Base UI Tooltip. */
export function ReportsTooltip({ content, children, side = 'bottom' }: ReportsTooltipProps) {
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="r-tooltip-positioner">
          <BaseTooltip.Popup className="r-tooltip-popup">{content}</BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
