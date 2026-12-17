import type { ComponentProps } from 'react';
import { ComparePage } from '../../components/ComparePage.tsx';

export type ComparePageSlotProps = ComponentProps<typeof ComparePage>;

/** Owned by R17 (Compare): mounts the redesigned Tailwind/Console Compare page without `.r-view`. */
export function ComparePageSlot(props: ComparePageSlotProps) {
  return <ComparePage {...props} />;
}
