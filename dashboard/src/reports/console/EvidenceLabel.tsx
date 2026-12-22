import type { EvidenceLevel } from '@lionscope/protocol/reports';
import { Tooltip, TooltipContent, TooltipTrigger } from '../primitives/index.ts';

const COPY: Readonly<Record<EvidenceLevel, { label: string; tip: string }>> = {
  MEASURED: {
    label: 'Measured',
    tip: 'Lionscope timed this directly while the screen was waiting for it.',
  },
  SUSPECTED: {
    label: 'Suspected',
    tip: 'These things happened together, or the time is an estimate. That does not prove the cause.',
  },
};

/** Told apart by word and solid/dashed outline without status hue: evidence is not a verdict. */
export function EvidenceLabel({ level }: { level: EvidenceLevel }) {
  const { label, tip } = COPY[level];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={`${label}: ${tip}`}
            className={`inline-flex items-center rounded-[3px] border px-1.5 text-xs whitespace-nowrap text-ink ${
              level === 'MEASURED' ? 'border-control-line' : 'border-dashed border-control-line'
            }`}
          />
        }
      >
        {label}
      </TooltipTrigger>
      <TooltipContent side="bottom">{tip}</TooltipContent>
    </Tooltip>
  );
}
