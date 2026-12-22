/**
 * Shared Sessions notice store so import outcomes triggered from `SessionsHeader` and delete
 * outcomes triggered from `SessionsPage` render in one accessible `<Notice>` slot and clear
 * automatically when the user navigates away from Sessions.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { NoticeContent } from '../../console/index.ts';

let currentNotice: NoticeContent | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeSessionsNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      currentNotice = null;
    }
  };
}

export function getSessionsNoticeSnapshot(): NoticeContent | null {
  return currentNotice;
}

export function setSessionsNotice(next: NoticeContent | null): void {
  currentNotice = next;
  notify();
}

export function clearSessionsNotice(): void {
  setSessionsNotice(null);
}

/** Keeps an active notice alive while the header or page is mounted, clearing it on unmount. */
export function useKeepSessionsNoticeAlive(): void {
  useEffect(() => subscribeSessionsNotice(() => undefined), []);
}

export function useSessionsNotice(): NoticeContent | null {
  return useSyncExternalStore(subscribeSessionsNotice, getSessionsNoticeSnapshot, () => null);
}
