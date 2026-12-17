import type { ComponentProps } from 'react';
import { ScreensPage } from '../../components/ScreensPage.tsx';

export type ScreensPageSlotProps = ComponentProps<typeof ScreensPage> & {
  missingSessionId: string | null;
};

/** Owned by R14 (Screens): mounts the redesigned Console `ScreensPage` directly without `.r-view`. */
export function ScreensPageSlot({ missingSessionId, ...props }: ScreensPageSlotProps) {
  return missingSessionId === null ? <ScreensPage {...props} /> : null;
}
