import type { ComponentProps } from 'react';
import { ComparePage } from '../../components/ComparePage.tsx';

export type ComparePageSlotProps = ComponentProps<typeof ComparePage>;

/** Owned by R17 (Compare): wraps legacy `.r-view` until R17 replaces `ComparePage`. */
export function ComparePageSlot(props: ComparePageSlotProps) {
  return (
    <section className="r-view" aria-labelledby="r-h-compare">
      <ComparePage {...props} />
    </section>
  );
}
