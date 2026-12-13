import { NOT_AVAILABLE_YET } from '@lionscope/protocol/reports';
import { Sparkline, type SparklineBar } from './Sparkline.tsx';
import './statTile.css';

export type StatTileTone = 'default' | 'ok' | 'a_bit_slow' | 'slow' | 'good' | 'bad';

export interface StatTileProps {
  title: string;
  value: string | null;
  unit?: string;
  tone?: StatTileTone;
  subtitle?: string;
  subtitleTone?: 'muted' | 'good' | 'bad';
  sparkline?: readonly SparklineBar[];
  sparklineMax?: number;
  sparklineAriaLabel?: string;
  className?: string;
}

const VALUE_TONE_CLASS: Readonly<Record<StatTileTone, string>> = {
  default: 'r-stat-value--default',
  ok: 'r-stat-value--ok',
  a_bit_slow: 'r-stat-value--mid',
  slow: 'r-stat-value--slow',
  good: 'r-stat-value--good',
  bad: 'r-stat-value--bad',
};

/** Metric readout card with optional status tint, sparkline, and explicit unavailable fallback. */
export function StatTile({
  title,
  value,
  unit,
  tone = 'default',
  subtitle,
  subtitleTone = 'muted',
  sparkline,
  sparklineMax,
  sparklineAriaLabel,
  className,
}: StatTileProps) {
  const isUnavailable = value === null;
  const subClass =
    subtitleTone === 'good'
      ? 'r-stat-sub r-stat-sub--good'
      : subtitleTone === 'bad'
        ? 'r-stat-sub r-stat-sub--bad'
        : 'r-stat-sub';

  return (
    <div className={className ? `r-stat-tile ${className}` : 'r-stat-tile'}>
      <p className="r-stat-title">{title}</p>
      {isUnavailable ? (
        <p className="r-stat-unavailable">{NOT_AVAILABLE_YET}</p>
      ) : (
        <p className={`r-mono r-stat-value ${VALUE_TONE_CLASS[tone]}`}>
          {value}
          {unit && <span className="r-stat-unit">{unit}</span>}
        </p>
      )}
      {sparkline && sparkline.length > 0 && (
        <div className="r-stat-spark">
          <Sparkline bars={sparkline} max={sparklineMax} ariaLabel={sparklineAriaLabel} />
        </div>
      )}
      {subtitle && <p className={subClass}>{subtitle}</p>}
    </div>
  );
}
