import { REPORT_STATUS_LABELS, type ReportStatus } from '@lionscope/protocol/reports';
import { cn } from '../lib/cn.ts';

/**
 * Console status extends R2 `ReportStatus` with `sometimes_slow` (for screens whose typical visit
 * is under 1.5 s while at least one visit exceeded 1.5 s).
 */
export type ConsoleReportStatus = ReportStatus | 'sometimes_slow';

export const CONSOLE_STATUS_LABELS: Readonly<Record<ConsoleReportStatus, string>> = Object.freeze({
  ...REPORT_STATUS_LABELS,
  sometimes_slow: 'Sometimes slow',
});

const GLYPH_COLOR: Readonly<Record<ConsoleReportStatus, string>> = {
  slow: 'var(--slow)',
  sometimes_slow: 'var(--slow)',
  a_bit_slow: 'var(--mid)',
  ok: 'var(--ok)',
  unavailable: 'var(--none)',
};

export interface StatusGlyphProps {
  status: ConsoleReportStatus;
  cx: number;
  cy: number;
  /** Half the width of the shape. */
  r?: number;
  color?: string;
  halo?: string;
}

/**
 * One SVG shape per status shared across charts, tables, and labels:
 * solid square (slow), half square (sometimes slow), diamond (a bit slow), ring (OK), dash (unavailable).
 */
export function StatusGlyph({
  status,
  cx,
  cy,
  r = 4.5,
  color = GLYPH_COLOR[status],
  halo,
}: StatusGlyphProps) {
  const haloProps = halo ? { stroke: halo, strokeWidth: 2, paintOrder: 'stroke' } : {};
  switch (status) {
    case 'slow':
      return <rect x={cx - r} y={cy - r} width={r * 2} height={r * 2} rx={1} fill={color} {...haloProps} />;
    case 'sometimes_slow':
      return (
        <g>
          <rect
            x={cx - r + 0.75}
            y={cy - r + 0.75}
            width={r * 2 - 1.5}
            height={r * 2 - 1.5}
            fill="none"
            stroke={color}
            strokeWidth={1.5}
          />
          <rect x={cx - r} y={cy} width={r * 2} height={r} fill={color} />
        </g>
      );
    case 'a_bit_slow': {
      const d = r * 1.2;
      return (
        <path
          d={`M${cx} ${cy - d}L${cx + d} ${cy}L${cx} ${cy + d}L${cx - d} ${cy}Z`}
          fill={color}
          {...haloProps}
        />
      );
    }
    case 'ok':
      return <circle cx={cx} cy={cy} r={r * 0.8} fill={halo ?? 'none'} stroke={color} strokeWidth={1.75} />;
    case 'unavailable':
      return (
        <path d={`M${cx - r} ${cy}H${cx + r}`} stroke={color} strokeWidth={1.75} strokeDasharray="3 2" />
      );
  }
}

export function StatusIcon({ status, color }: { status: ConsoleReportStatus; color?: string }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="shrink-0">
      <StatusGlyph status={status} cx={6} cy={6} color={color} />
    </svg>
  );
}

const TEXT_CLASS: Readonly<Record<ConsoleReportStatus, string>> = {
  slow: 'text-slow-text font-semibold',
  sometimes_slow: 'text-slow-text font-medium',
  a_bit_slow: 'text-mid-text font-medium',
  ok: 'text-ok-text',
  unavailable: 'text-ink-muted',
};

const FILLED_CLASS = 'rounded-[3px] bg-slow-fill px-1.5 font-semibold text-slow-fill-ink';

export interface StatusLabelProps {
  status: ConsoleReportStatus;
  /** Fills the label when it reads "Slow". Reserved for the primary problem a page highlights. */
  isLoud?: boolean;
  className?: string;
}

/** Pairs a status glyph with its canonical plain-English word. */
export function StatusLabel({ status, isLoud = false, className }: StatusLabelProps) {
  const isFilled = isLoud && status === 'slow';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs whitespace-nowrap',
        isFilled ? FILLED_CLASS : TEXT_CLASS[status],
        className,
      )}
    >
      <StatusIcon status={status} color={isFilled ? 'currentColor' : undefined} />
      {CONSOLE_STATUS_LABELS[status]}
    </span>
  );
}
