import type { ComponentProps } from 'react';
import { SessionsPage } from '../../components/SessionsPage.tsx';

export type SessionsPageSlotProps = ComponentProps<typeof SessionsPage>;

/** Owned by R16 (Sessions): wraps legacy `.r-view` until R16 replaces `SessionsPage`. */
export function SessionsPageSlot(props: SessionsPageSlotProps) {
  return (
    <section className="r-view" aria-labelledby="r-h-sessions">
      <SessionsPage {...props} />
    </section>
  );
}
