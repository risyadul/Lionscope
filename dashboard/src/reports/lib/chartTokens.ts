import { useSyncExternalStore } from 'react';

function subscribeThemeAttribute(callback: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {};
  }
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  return () => observer.disconnect();
}

function getThemeAttributeSnapshot(): string | null {
  return typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme');
}

/** Subscribes to `<html data-theme>` mutations so canvas charts always redraw against current CSS variables. */
export function useReportsThemeAttribute(): string | null {
  return useSyncExternalStore(subscribeThemeAttribute, getThemeAttributeSnapshot, () => null);
}
