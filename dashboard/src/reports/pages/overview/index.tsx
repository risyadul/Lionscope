import type { ComponentProps } from 'react';
import { OverviewPage } from '../../components/OverviewPage.tsx';

export type OverviewPageSlotProps = ComponentProps<typeof OverviewPage> & {
  missingSessionId: string | null;
};

/** Owned by R13 (Overview): wraps legacy `.r-view` until R13 switches Overview to redesigned layout & type. */
export function OverviewPageSlot({ missingSessionId, ...props }: OverviewPageSlotProps) {
  return (
    <section className="r-view" aria-labelledby="r-h-overview">
      <h1 id="r-h-overview" className="sr-only">
        Session overview
      </h1>
      {missingSessionId === null && <OverviewPage {...props} />}
    </section>
  );
}
