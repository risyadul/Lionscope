import {
  REPORT_STATUS_LABELS,
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  type ReportStatus,
} from '@lionscope/protocol/reports';
import './thresholdBand.css';

export type StatusChipTone = ReportStatus | 'good';

export interface StatusChipProps {
  tone: StatusChipTone;
  label?: string;
  className?: string;
}

const TONE_CLASS: Readonly<Record<StatusChipTone, string>> = {
  ok: 'r-status-chip--ok',
  a_bit_slow: 'r-status-chip--mid',
  sometimes_slow: 'r-status-chip--slow',
  slow: 'r-status-chip--slow',
  good: 'r-status-chip--good',
  unavailable: 'r-status-chip--unavailable',
};

const DEFAULT_LABELS: Readonly<Record<StatusChipTone, string>> = {
  ...REPORT_STATUS_LABELS,
  good: 'Comparable',
};

/** Compact status pill shared across tables, gauges, findings, and the threshold legend. */
export function StatusChip({ tone, label, className }: StatusChipProps) {
  const classes = ['r-status-chip', TONE_CLASS[tone], className].filter(Boolean).join(' ');
  return <span className={classes}>{label ?? DEFAULT_LABELS[tone]}</span>;
}

export interface ThresholdBandProps {
  maxMs?: number;
  okMaxMs?: number;
  slowThresholdMs?: number;
  className?: string;
}

/**
 * SVG overlay rendering the shaded "A bit slow" and "Slow" threshold zones and dashed cutoff lines
 * inside time-to-ready charts without inline CSS attributes.
 */
export function ThresholdBand({
  maxMs = 3_000,
  okMaxMs = TIME_TO_READY_OK_MAX_MS,
  slowThresholdMs = TIME_TO_READY_SLOW_THRESHOLD_MS,
  className,
}: ThresholdBandProps) {
  const safeMax = maxMs > 0 ? maxMs : 3_000;
  const clampPct = (ms: number) => Math.max(0, Math.min(1, ms / safeMax));
  const yHeight = 200;
  const okY = yHeight * (1 - clampPct(okMaxMs));
  const slowY = yHeight * (1 - clampPct(slowThresholdMs));
  const midHeight = Math.max(0, okY - slowY);

  return (
    <svg
      className={className ? `r-threshold-band ${className}` : 'r-threshold-band'}
      viewBox="0 0 1000 200"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {slowY > 0 && <rect x={0} y={0} width={1000} height={slowY} className="r-threshold-zone-slow" />}
      {midHeight > 0 && (
        <rect x={0} y={slowY} width={1000} height={midHeight} className="r-threshold-zone-mid" />
      )}
      <line
        x1={0}
        x2={1000}
        y1={okY}
        y2={okY}
        strokeDasharray="4 4"
        vectorEffect="non-scaling-stroke"
        className="r-threshold-line-mid"
      />
      <line
        x1={0}
        x2={1000}
        y1={slowY}
        y2={slowY}
        strokeDasharray="4 4"
        vectorEffect="non-scaling-stroke"
        className="r-threshold-line-slow"
      />
    </svg>
  );
}

/** Sidebar status threshold legend matching ADR 0006 §5 constants. */
export function ThresholdLegend({ className }: { className?: string }) {
  const okSec = (TIME_TO_READY_OK_MAX_MS / 1000).toFixed(1);
  const slowSec = (TIME_TO_READY_SLOW_THRESHOLD_MS / 1000).toFixed(1);

  return (
    <div className={className ? `r-threshold-legend ${className}` : 'r-threshold-legend'}>
      <p className="r-threshold-legend-title">Status thresholds</p>
      <ul className="r-threshold-legend-list">
        <li>
          <StatusChip tone="ok" />
          <span className="r-mono">&lt; {okSec} s</span>
        </li>
        <li>
          <StatusChip tone="a_bit_slow" />
          <span className="r-mono">
            {okSec}–{slowSec} s
          </span>
        </li>
        <li>
          <StatusChip tone="slow" />
          <span className="r-mono">&gt; {slowSec} s</span>
        </li>
      </ul>
      <p className="r-threshold-legend-note">Time = from the tap until the screen is usable.</p>
    </div>
  );
}
