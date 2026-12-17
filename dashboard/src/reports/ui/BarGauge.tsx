import { NOT_AVAILABLE_YET, type ReportStatus } from '@lionscope/protocol/reports';
import './barGauge.css';

export interface BarGaugeItem {
  id: string;
  label: string;
  value: number;
  valueText: string;
  status: ReportStatus;
  href?: string;
  onSelect?: () => void;
}

export interface BarGaugeProps {
  items: readonly BarGaugeItem[];
  max?: number;
  emptyMessage?: string;
  ariaLabel?: string;
  className?: string;
}

const FILL_CLASS: Readonly<Record<ReportStatus, string>> = {
  ok: 'r-gauge-fill--ok',
  a_bit_slow: 'r-gauge-fill--mid',
  sometimes_slow: 'r-gauge-fill--slow',
  slow: 'r-gauge-fill--slow',
  unavailable: 'r-gauge-fill--unavailable',
};

const VAL_CLASS: Readonly<Record<ReportStatus, string>> = {
  ok: 'r-gauge-val--ok',
  a_bit_slow: 'r-gauge-val--mid',
  sometimes_slow: 'r-gauge-val--slow',
  slow: 'r-gauge-val--slow',
  unavailable: 'r-gauge-val--unavailable',
};

/** Horizontal slowest-first bar gauge that adapts cleanly down to narrow 320 px phone widths. */
export function BarGauge({
  items,
  max,
  emptyMessage = NOT_AVAILABLE_YET,
  ariaLabel,
  className,
}: BarGaugeProps) {
  if (items.length === 0) {
    return <p className="r-gauge-empty">{emptyMessage}</p>;
  }
  const computedMax = max ?? Math.max(...items.map((item) => item.value), 1);
  const safeMax = computedMax > 0 ? computedMax : 1;

  return (
    <ul className={className ? `r-gauge ${className}` : 'r-gauge'} aria-label={ariaLabel}>
      {items.map((item) => {
        const pct = item.value > 0 ? Math.max(0.015, Math.min(1, item.value / safeMax)) : 0;
        const fillWidth = Math.round(pct * 1000);
        // No measurement: no bar, and the longer "Not available yet" text takes the track's place.
        const unmeasured = item.status === 'unavailable' && item.value <= 0;
        const rowClass = unmeasured ? 'r-gauge-row r-gauge-row--unmeasured' : 'r-gauge-row';
        const content = (
          <>
            <span className="r-gauge-label" title={item.label}>
              {item.label}
            </span>
            {!unmeasured && (
              <span className="r-gauge-track" aria-hidden="true">
                <svg className="r-gauge-svg" viewBox="0 0 1000 14" preserveAspectRatio="none">
                  {fillWidth > 0 && (
                    <rect x={0} y={0} width={fillWidth} height={14} className={FILL_CLASS[item.status]} />
                  )}
                </svg>
              </span>
            )}
            <span className={`r-mono r-gauge-val ${VAL_CLASS[item.status]}`}>{item.valueText}</span>
          </>
        );

        return (
          <li key={item.id} className="r-gauge-item">
            {item.href ? (
              <a
                href={item.href}
                aria-label={`${item.label} ${item.valueText}`}
                className={`${rowClass} r-gauge-btn r-gauge-link`}
                onClick={(event) => {
                  if (!item.onSelect) return;
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    event.button !== 0
                  ) {
                    return;
                  }
                  event.preventDefault();
                  item.onSelect();
                }}
              >
                {content}
              </a>
            ) : item.onSelect ? (
              <button
                type="button"
                aria-label={`${item.label} ${item.valueText}`}
                className={`${rowClass} r-gauge-btn`}
                onClick={item.onSelect}
              >
                {content}
              </button>
            ) : (
              <div className={rowClass}>{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
