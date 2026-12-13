import './sparkline.css';

export type SparklineTone = 'ok' | 'a_bit_slow' | 'slow' | 'series';

export interface SparklineBar {
  value: number;
  tone?: SparklineTone;
  label?: string;
}

export interface SparklineProps {
  bars: readonly SparklineBar[];
  max?: number;
  height?: number;
  barWidth?: number;
  gap?: number;
  ariaLabel?: string;
  className?: string;
}

const TONE_CLASS: Readonly<Record<SparklineTone, string>> = {
  ok: 'r-spark-bar--ok',
  a_bit_slow: 'r-spark-bar--mid',
  slow: 'r-spark-bar--slow',
  series: 'r-spark-bar--series',
};

/** Compact inline SVG bar sparkline using semantic status and ochre bar tokens. */
export function Sparkline({
  bars,
  max,
  height = 22,
  barWidth = 6,
  gap = 3,
  ariaLabel,
  className,
}: SparklineProps) {
  if (bars.length === 0) return null;
  const computedMax = max ?? Math.max(...bars.map((bar) => bar.value), 1);
  const safeMax = computedMax > 0 ? computedMax : 1;
  const totalWidth = bars.length * barWidth + Math.max(0, bars.length - 1) * gap;

  return (
    <svg
      className={className ? `r-spark ${className}` : 'r-spark'}
      width={totalWidth}
      height={height}
      viewBox={`0 0 ${totalWidth} ${height}`}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      {bars.map((bar, index) => {
        const clamped = Math.max(0, Math.min(1, bar.value / safeMax));
        const barHeight = bar.value > 0 ? Math.max(2, Math.round(clamped * height)) : 0;
        const x = index * (barWidth + gap);
        const y = height - barHeight;
        const tone = bar.tone ?? 'series';
        return (
          <rect
            key={`${index}-${bar.label ?? ''}`}
            x={x}
            y={y}
            width={barWidth}
            height={barHeight}
            rx={1}
            className={`r-spark-bar ${TONE_CLASS[tone]}`}
          >
            {bar.label && <title>{bar.label}</title>}
          </rect>
        );
      })}
    </svg>
  );
}
