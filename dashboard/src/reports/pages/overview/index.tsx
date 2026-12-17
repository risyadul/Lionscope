import type { ComponentProps } from 'react';
import { OverviewPage } from '../../components/OverviewPage.tsx';

export type OverviewPageSlotProps = ComponentProps<typeof OverviewPage> & {
  missingSessionId: string | null;
};

/** Owned by R13 (Overview): mounts the redesigned Overview page without the legacy `.r-view` wrapper. */
export function OverviewPageSlot({ missingSessionId, ...props }: OverviewPageSlotProps) {
  return <div className="min-w-0">{missingSessionId === null && <OverviewPage {...props} />}</div>;
}
