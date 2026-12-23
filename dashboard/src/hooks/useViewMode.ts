import { useCallback, useEffect, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { LAYOUT_KEYS, readStored, writeStored } from '../lib/layoutPrefs.ts';
import { initialViewMode, searchWithViewMode, type ViewMode } from '../lib/viewMode.ts';

function subscribe(callback: () => void) {
  window.addEventListener('popstate', callback);
  window.addEventListener('dashboard-route', callback);
  return () => {
    window.removeEventListener('popstate', callback);
    window.removeEventListener('dashboard-route', callback);
  };
}
export function useDashboardUrl() {
  return new URL(useSyncExternalStore(subscribe, () => window.location.href));
}
export function isPlainClick(event: MouseEvent) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}
export function navigate(href: string) {
  if (new URL(href, location.href).href === location.href) return;
  try {
    history.pushState(null, '', href);
  } catch {
    // Browser history throttling and sandboxed embeds can reject writes.
    return;
  }
  window.dispatchEvent(new Event('dashboard-route'));
}
export function liveHref(mode: ViewMode) {
  return '/' + searchWithViewMode(location.search, mode) + location.hash;
}

export function useViewMode(): [ViewMode, (next: ViewMode) => void] {
  const [mode, setMode] = useState(() => initialViewMode(location.search, readStored(LAYOUT_KEYS.viewMode)));
  const change = useCallback((next: ViewMode) => {
    setMode(next);
    writeStored(LAYOUT_KEYS.viewMode, next);
    navigate(liveHref(next));
  }, []);
  useEffect(() => {
    if (location.pathname === '/') {
      const opened = initialViewMode(location.search, readStored(LAYOUT_KEYS.viewMode));
      writeStored(LAYOUT_KEYS.viewMode, opened);
      if (!new URLSearchParams(location.search).has('view') && opened !== 'profile') {
        try {
          history.replaceState(history.state, '', liveHref(opened));
        } catch {
          // The selected workspace remains usable if the host restricts history writes.
        }
      }
    }
    function restore() {
      if (location.pathname !== '/') return;
      const next = initialViewMode(location.search, null);
      setMode(next);
      writeStored(LAYOUT_KEYS.viewMode, next);
    }
    return subscribe(restore);
  }, []);
  return [mode, change];
}
