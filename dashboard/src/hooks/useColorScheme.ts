import { useSyncExternalStore } from 'react';

export type ColorScheme = 'light' | 'dark';

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-system-dark'],
  });
  return () => {
    observer.disconnect();
  };
}

function getSnapshot(): ColorScheme {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'light' || explicit === 'dark') return explicit;
  return document.documentElement.hasAttribute('data-system-dark') ? 'dark' : 'light';
}

/** The effective dashboard color scheme; charts re-read their canvas colors when it flips. */
export function useColorScheme(): ColorScheme {
  return useSyncExternalStore(subscribe, getSnapshot, () => 'light');
}
