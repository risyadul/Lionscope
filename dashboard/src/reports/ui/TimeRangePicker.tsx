import { useRef, useState } from 'react';
import { Check, ChevronDown, Clock } from 'lucide-react';
import { ReportsPopover } from './Popover.tsx';
import './timeRangePicker.css';

export const TIME_RANGE_PRESETS = ['whole', 'first_5m', 'last_5m'] as const;
export type TimeRangePreset = (typeof TIME_RANGE_PRESETS)[number];

const FIVE_MINUTES_MS = 5 * 60_000;

export interface TimeRangePickerProps {
  value: TimeRangePreset;
  onChange: (next: TimeRangePreset) => void;
  durationMs?: number | null;
  disabled?: boolean;
  /** Why the picker is disabled; read out with the label and shown as the native tooltip. */
  disabledReason?: string;
  className?: string;
}

export function formatTimeRangeDuration(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalMinutes = Math.round(durationMs / 60_000);
  if (totalMinutes < 1) return '< 1 min';
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const remMin = totalMinutes % 60;
  return remMin === 0 ? `${hours} h` : `${hours} h ${remMin} min`;
}

function presetLabel(preset: TimeRangePreset, durationLabel: string | null): string {
  switch (preset) {
    case 'whole':
      return durationLabel ? `Whole session · ${durationLabel}` : 'Whole session';
    case 'first_5m':
      return 'First 5 min';
    case 'last_5m':
      return 'Last 5 min';
  }
}

/** Session time-window picker backed by Base UI Popover. */
export function TimeRangePicker({
  value,
  onChange,
  durationMs = null,
  disabled = false,
  disabledReason,
  className,
}: TimeRangePickerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const durationLabel = formatTimeRangeDuration(durationMs);
  const supportsSubRanges = durationMs !== null && durationMs > FIVE_MINUTES_MS;
  const effectiveValue = !supportsSubRanges && value !== 'whole' ? 'whole' : value;

  const options: ReadonlyArray<{ id: TimeRangePreset; label: string; hint: string; enabled: boolean }> = [
    {
      id: 'whole',
      label: durationLabel ? `Whole session (${durationLabel})` : 'Whole session',
      hint: 'All recorded minutes from start to finish',
      enabled: true,
    },
    {
      id: 'first_5m',
      label: 'First 5 min',
      hint: 'Useful for cold start and initial onboarding',
      enabled: supportsSubRanges,
    },
    {
      id: 'last_5m',
      label: 'Last 5 min',
      hint: 'Focus on the end of the session',
      enabled: supportsSubRanges,
    },
  ];

  const handleSelect = (preset: TimeRangePreset) => {
    onChange(preset);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <ReportsPopover
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
      title="Time range"
      align="end"
      trigger={
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-label={`Time range: ${presetLabel(effectiveValue, durationLabel)}${disabled && disabledReason ? `. ${disabledReason}` : ''}`}
          title={disabled ? disabledReason : undefined}
          className={className ? `r-ctl r-time-trigger ${className}` : 'r-ctl r-time-trigger'}
        >
          <Clock size={14} className="r-time-icon" aria-hidden="true" />
          <span className="r-mono r-time-text">{presetLabel(effectiveValue, durationLabel)}</span>
          <ChevronDown size={14} className="r-time-chevron" aria-hidden="true" />
        </button>
      }
    >
      <div className="r-time-menu" role="group" aria-label="Session time range options">
        {options.map((opt) => {
          const active = opt.id === effectiveValue;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={!opt.enabled}
              aria-pressed={active}
              className="r-time-option"
              onClick={() => handleSelect(opt.id)}
            >
              <span className="r-time-option-check" aria-hidden="true">
                {active && <Check size={14} />}
              </span>
              <span className="r-time-option-text">
                <span className="r-time-option-label">{opt.label}</span>
                <span className="r-time-option-hint">{opt.hint}</span>
              </span>
            </button>
          );
        })}
        {!supportsSubRanges && (
          <p className="r-time-note">
            5-minute slices unlock when the selected session is longer than 5 minutes.
          </p>
        )}
      </div>
    </ReportsPopover>
  );
}
