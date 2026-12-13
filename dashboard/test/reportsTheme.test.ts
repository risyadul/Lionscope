import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REPORTS_THEME_STORAGE_KEY,
  applyReportsTheme,
  nextReportsThemeMode,
  readStoredReportsTheme,
  useReportsTheme,
  writeStoredReportsTheme,
} from '../src/reports/lib/theme.ts';

function ensureColorSchemeMeta(): HTMLMetaElement {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'color-scheme';
    meta.content = 'light dark';
    document.head.appendChild(meta);
  }
  return meta;
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(REPORTS_THEME_STORAGE_KEY);
  document.documentElement.removeAttribute('data-theme');
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.remove();
  vi.restoreAllMocks();
});

describe('Reports theme preference', () => {
  it('cycles System -> Light -> Dark -> System and persists overrides cleanly', () => {
    expect(nextReportsThemeMode('system')).toBe('light');
    expect(nextReportsThemeMode('light')).toBe('dark');
    expect(nextReportsThemeMode('dark')).toBe('system');

    const meta = ensureColorSchemeMeta();
    writeStoredReportsTheme('dark');
    expect(readStoredReportsTheme()).toBe('dark');
    applyReportsTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(meta.content).toBe('dark');

    writeStoredReportsTheme('system');
    expect(window.localStorage.getItem(REPORTS_THEME_STORAGE_KEY)).toBeNull();
    applyReportsTheme('system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(meta.content).toBe('light dark');
  });

  it('falls back gracefully when localStorage throws', () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readStoredReportsTheme(throwingStorage)).toBe('system');
    expect(() => writeStoredReportsTheme('light', throwingStorage)).not.toThrow();
  });

  it('resolves OS theme via matchMedia and syncs storage events across tabs', () => {
    ensureColorSchemeMeta();
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    let osDark = true;
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return osDark;
      },
      media: '(prefers-color-scheme: dark)',
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
    }));

    const { result } = renderHook(() => useReportsTheme());
    expect(result.current.mode).toBe('system');
    expect(result.current.resolved).toBe('dark');

    act(() => {
      result.current.cycleTheme();
    });
    expect(result.current.mode).toBe('light');
    expect(result.current.resolved).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    act(() => {
      window.localStorage.setItem(REPORTS_THEME_STORAGE_KEY, 'dark');
      window.dispatchEvent(new StorageEvent('storage', { key: REPORTS_THEME_STORAGE_KEY }));
    });
    expect(result.current.mode).toBe('dark');

    act(() => {
      result.current.cycleTheme();
    });
    expect(result.current.mode).toBe('system');
    expect(result.current.resolved).toBe('dark');

    osDark = false;
    act(() => {
      for (const cb of listeners) cb({ matches: false } as MediaQueryListEvent);
    });
    expect(result.current.resolved).toBe('light');
  });
});
