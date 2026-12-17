import { SCREEN_COMPARISON_VERDICT_LABELS, type ScreenComparisonVerdict } from '@lionscope/protocol/reports';
import { cn } from '../lib/cn.ts';

/**
 * Distinct SVG shapes for every comparison verdict, including `not_comparable` (R10 decision:
 * e.g., when app start cannot be compared inside a comparable session pair such as SDK vs adb).
 */
const SHAPES: Readonly<Record<ScreenComparisonVerdict, string>> = {
  slower: 'M6 1.5 11 10.5H1Z',
  faster: 'M6 10.5 11 1.5H1Z',
  no_real_change: 'M1.5 4.25h9M1.5 7.75h9',
  not_enough_data: 'M1.5 6h1.5M5.25 6h1.5M9 6h1.5',
  not_available: 'M1.5 6h1.5M5.25 6h1.5M9 6h1.5',
  not_comparable: 'M1.5 4.25h9M1.5 7.75h9M3.5 10.5L8.5 1.5',
  before_only: 'M1.5 6h9',
  after_only: 'M1.5 6h9',
};

function textClass(verdict: ScreenComparisonVerdict): string {
  if (verdict === 'slower') return 'font-semibold text-slow-text';
  return verdict === 'faster' ? 'font-semibold text-ink-strong' : 'text-ink-muted';
}

export interface VerdictLabelProps {
  verdict: ScreenComparisonVerdict;
  label?: string;
  isLoud?: boolean;
  className?: string;
}

/** Up triangle is slower, down is faster, equals is no real change, not-equal is not comparable, dots are undecided. */
export function VerdictLabel({
  verdict,
  label = SCREEN_COMPARISON_VERDICT_LABELS[verdict],
  isLoud = false,
  className,
}: VerdictLabelProps) {
  const isFilled = isLoud && verdict === 'slower';
  const isTriangle = verdict === 'slower' || verdict === 'faster';
  const color = verdict === 'slower' && !isFilled ? 'var(--slow)' : 'currentColor';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs whitespace-nowrap',
        isFilled ? 'rounded-[3px] bg-slow-fill px-1.5 font-semibold text-slow-fill-ink' : textClass(verdict),
        className,
      )}
    >
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="shrink-0">
        <path
          d={SHAPES[verdict]}
          fill={isTriangle ? color : 'none'}
          stroke={isTriangle ? 'none' : color}
          strokeWidth="1.75"
          strokeLinecap={verdict === 'not_comparable' ? 'round' : undefined}
        />
      </svg>
      {label}
    </span>
  );
}
