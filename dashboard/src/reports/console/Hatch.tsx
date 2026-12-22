import { useId } from 'react';

export type HatchSegmentKind = 'largest' | 'step' | 'unexplained';

/** Strips colons from `useId()` so SVG `url(#...)` references remain valid in every browser. */
export function useSvgId(): string {
  return `svg-${useId().replace(/[^\w-]/g, '')}`;
}

/** Diagonal hatch pattern marking time outside the waiting path or with no recorded breakdown. */
export function HatchPattern({ id }: { id: string }) {
  return (
    <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="6" height="6" fill="var(--track)" />
      <rect width="1.75" height="6" fill="var(--data-line)" />
    </pattern>
  );
}

/** Resolves CSS fill/pattern reference for a breakdown segment kind. */
export function segmentFill(kind: HatchSegmentKind, hatchId: string): string {
  switch (kind) {
    case 'largest':
      return 'var(--data-1)';
    case 'step':
      return 'var(--data-2)';
    case 'unexplained':
      return `url(#${hatchId})`;
  }
}
