import type { ComponentProps } from 'react';
import { ScreensPage } from '../../components/ScreensPage.tsx';

export type ScreensPageSlotProps = ComponentProps<typeof ScreensPage> & {
  missingSessionId: string | null;
};

/** Owned by R14 (Screens): wraps legacy `.r-view` until R14 switches Screens to redesigned layout & type. */
export function ScreensPageSlot({ missingSessionId, ...props }: ScreensPageSlotProps) {
  return (
    <section className="r-view" aria-labelledby="r-h-screens">
      {missingSessionId === null && <ScreensPage {...props} />}
    </section>
  );
}
