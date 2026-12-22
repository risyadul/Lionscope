import type { EvidenceLevel } from '@lionscope/protocol/reports';
import { ReportsTooltip } from './Tooltip.tsx';
import './evidenceChip.css';

export interface EvidenceChipProps {
  level: EvidenceLevel;
  label?: string;
  note?: string;
  tooltip?: string;
  className?: string;
}

const DEFAULT_TOOLTIPS: Readonly<Record<EvidenceLevel, string>> = {
  MEASURED: 'Backed directly by causal spans recorded on the waiting path.',
  SUSPECTED: 'Observed together or approximated; not proven to cause the delay.',
};

/** Renders the MEASURED or SUSPECTED evidence badge with optional plain-language context. */
export function EvidenceChip({ level, label, note, tooltip, className }: EvidenceChipProps) {
  const badgeText = label ?? level;
  const badgeClass =
    level === 'MEASURED'
      ? 'r-evidence-badge r-evidence-badge--measured'
      : 'r-evidence-badge r-evidence-badge--suspected';
  const tipText = tooltip ?? DEFAULT_TOOLTIPS[level];

  const badge = (
    <span className={badgeClass} tabIndex={0}>
      {badgeText}
    </span>
  );

  return (
    <span className={className ? `r-evidence ${className}` : 'r-evidence'}>
      <ReportsTooltip content={tipText}>{badge}</ReportsTooltip>
      {note && <span className="r-evidence-note">{note}</span>}
    </span>
  );
}
