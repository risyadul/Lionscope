import { NOT_AVAILABLE_YET } from '@lionscope/protocol/reports';
import './variableBar.css';

export interface VariableBarItem {
  key: string;
  label: string;
  value: string | null;
  title?: string;
}

export interface VariableBarProps {
  items: readonly VariableBarItem[];
  ariaLabel?: string;
  className?: string;
}

/** Read-only context variable strip displaying App, Build, Device, and Network metadata. */
export function VariableBar({ items, ariaLabel = 'Session context variables', className }: VariableBarProps) {
  return (
    <div className={className ? `r-var-bar ${className}` : 'r-var-bar'} role="region" aria-label={ariaLabel}>
      {items.map((item) => {
        const displayValue = item.value ?? NOT_AVAILABLE_YET;
        return (
          <div key={item.key} className="r-var-pill">
            <span className="r-var-key">{item.label}</span>
            <span
              className={item.value === null ? 'r-var-val r-var-val--missing' : 'r-mono r-var-val'}
              title={item.title ?? displayValue}
            >
              {displayValue}
            </span>
          </div>
        );
      })}
    </div>
  );
}
