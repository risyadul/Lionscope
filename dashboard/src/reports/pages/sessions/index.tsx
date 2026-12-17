import type { ComponentProps } from 'react';
import { SessionsPage } from '../../components/SessionsPage.tsx';

export type SessionsPageSlotProps = ComponentProps<typeof SessionsPage>;

/** Owned by R16 (Sessions): mounts the redesigned Tailwind/Console Sessions page without `.r-view`. */
export function SessionsPageSlot(props: SessionsPageSlotProps) {
  return <SessionsPage {...props} />;
}
