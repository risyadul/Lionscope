import type { ReactNode } from 'react';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import './select.css';

export interface ReportsSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface ReportsSelectProps {
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly ReportsSelectOption[];
  placeholder?: string;
  prefix?: string;
  icon?: ReactNode;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

/** Accessible listbox select backed by Base UI Select inside ReportsCspProvider. */
export function ReportsSelect({
  value,
  onValueChange,
  options,
  placeholder = 'Select an option',
  prefix,
  icon,
  ariaLabel,
  disabled = false,
  className,
}: ReportsSelectProps) {
  const selected = options.find((opt) => opt.value === value) ?? null;

  return (
    <BaseSelect.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') onValueChange(next);
      }}
      disabled={disabled || options.length === 0}
    >
      <BaseSelect.Trigger
        aria-label={ariaLabel}
        className={className ? `r-ctl r-select-trigger ${className}` : 'r-ctl r-select-trigger'}
      >
        {icon && <span className="r-select-icon">{icon}</span>}
        {prefix && <span className="r-select-prefix">{prefix}</span>}
        <BaseSelect.Value className="r-select-value">
          {selected ? selected.label : placeholder}
        </BaseSelect.Value>
        <BaseSelect.Icon className="r-select-chevron">
          <ChevronDown size={14} aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          sideOffset={6}
          align="start"
          alignItemWithTrigger={false}
          className="r-select-positioner"
        >
          <BaseSelect.Popup className="r-select-popup">
            <BaseSelect.List className="r-select-list">
              {options.map((opt) => (
                <BaseSelect.Item
                  key={opt.value}
                  value={opt.value}
                  disabled={opt.disabled}
                  className="r-select-item"
                >
                  <BaseSelect.ItemIndicator className="r-select-item-check">
                    <Check size={14} aria-hidden="true" />
                  </BaseSelect.ItemIndicator>
                  <span className="r-select-item-body">
                    <BaseSelect.ItemText className="r-select-item-label">{opt.label}</BaseSelect.ItemText>
                    {opt.description && <span className="r-select-item-desc">{opt.description}</span>}
                  </span>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
