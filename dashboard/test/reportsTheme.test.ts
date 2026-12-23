import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { createElement, useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REPORTS_THEME_COLOR_DARK,
  REPORTS_THEME_COLOR_LIGHT,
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

function ensureThemeColorMetas(): { light: HTMLMetaElement; dark: HTMLMetaElement } {
  const light = document.createElement('meta');
  light.name = 'theme-color';
  light.media = '(prefers-color-scheme: light)';
  light.content = REPORTS_THEME_COLOR_LIGHT;

  const dark = document.createElement('meta');
  dark.name = 'theme-color';
  dark.media = '(prefers-color-scheme: dark)';
  dark.content = REPORTS_THEME_COLOR_DARK;

  document.head.append(light, dark);
  return { light, dark };
}

function resolveReportsHtmlPath(): string {
  const fromRoot = path.resolve(process.cwd(), 'dashboard/index.html');
  if (existsSync(fromRoot)) return fromRoot;
  return path.resolve(process.cwd(), 'index.html');
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(REPORTS_THEME_STORAGE_KEY);
  document.documentElement.removeAttribute('data-theme');
  for (const el of document.querySelectorAll('meta[name="color-scheme"], meta[name="theme-color"]')) {
    el.remove();
  }
  vi.restoreAllMocks();
});

describe('Reports theme preference', () => {
  it('cycles System -> Light -> Dark -> System and persists overrides cleanly', () => {
    expect(REPORTS_THEME_COLOR_LIGHT).toBe('#F8F7F4');
    expect(REPORTS_THEME_COLOR_DARK).toBe('#0B0B0D');

    expect(nextReportsThemeMode('system')).toBe('light');
    expect(nextReportsThemeMode('light')).toBe('dark');
    expect(nextReportsThemeMode('dark')).toBe('system');

    const meta = ensureColorSchemeMeta();
    const themeMetas = ensureThemeColorMetas();
    writeStoredReportsTheme('dark');
    expect(readStoredReportsTheme()).toBe('dark');
    applyReportsTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(meta.content).toBe('dark');
    expect(themeMetas.light.content).toBe('#0B0B0D');
    expect(themeMetas.dark.content).toBe('#0B0B0D');

    applyReportsTheme('light');
    expect(themeMetas.light.content).toBe('#F8F7F4');
    expect(themeMetas.dark.content).toBe('#F8F7F4');

    writeStoredReportsTheme('system');
    expect(window.localStorage.getItem(REPORTS_THEME_STORAGE_KEY)).toBeNull();
    applyReportsTheme('system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(meta.content).toBe('light dark');
    expect(themeMetas.light.content).toBe('#F8F7F4');
    expect(themeMetas.dark.content).toBe('#0B0B0D');
  });

  it('migrates the Reports preference only when no shared override exists', () => {
    localStorage.setItem('lionscope.reports.theme', 'dark');
    expect(readStoredReportsTheme()).toBe('dark');
    expect(localStorage.getItem('lionscope.theme')).toBe('dark');
    expect(localStorage.getItem('lionscope.reports.theme')).toBeNull();
    localStorage.setItem('lionscope.reports.theme', 'light');
    expect(readStoredReportsTheme()).toBe('dark');
    writeStoredReportsTheme('system');
    expect(readStoredReportsTheme()).toBe('system');
  });
  it('ships matching color-scheme and fixed light/dark theme-color metas in dashboard/index.html', () => {
    const html = readFileSync(resolveReportsHtmlPath(), 'utf8');
    expect(html).toMatch(/<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/i);
    expect(html).toMatch(
      /<meta\s+name="theme-color"\s+media="\(prefers-color-scheme:\s*light\)"\s+content="#F8F7F4"\s*\/?>/i,
    );
    expect(html).toMatch(
      /<meta\s+name="theme-color"\s+media="\(prefers-color-scheme:\s*dark\)"\s+content="#0B0B0D"\s*\/?>/i,
    );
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

  it('applies data-theme synchronously before child useLayoutEffect runs on cross-tab storage and OS updates', () => {
    ensureColorSchemeMeta();
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    let osDark = false;
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return osDark;
      },
      media: '(prefers-color-scheme: dark)',
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
    }));

    const snapshots: Array<{ mode: string; resolved: string; dataTheme: string | null }> = [];
    let cycle: (() => void) | null = null;

    function Child({ mode, resolved }: { mode: string; resolved: string }) {
      useLayoutEffect(() => {
        snapshots.push({
          mode,
          resolved,
          dataTheme: document.documentElement.getAttribute('data-theme'),
        });
      }, [mode, resolved]);
      return null;
    }

    function Harness() {
      const theme = useReportsTheme();
      cycle = theme.cycleTheme;
      return createElement(Child, { mode: theme.mode, resolved: theme.resolved });
    }

    render(createElement(Harness));
    expect(snapshots[snapshots.length - 1]).toEqual({
      mode: 'system',
      resolved: 'light',
      dataTheme: null,
    });

    // Toggle System -> Light
    act(() => {
      cycle?.();
    });
    expect(snapshots[snapshots.length - 1]).toEqual({
      mode: 'light',
      resolved: 'light',
      dataTheme: 'light',
    });

    // Cross-tab storage sets Dark: child useLayoutEffect must observe data-theme="dark" immediately, not stale "light".
    act(() => {
      window.localStorage.setItem(REPORTS_THEME_STORAGE_KEY, 'dark');
      window.dispatchEvent(new StorageEvent('storage', { key: REPORTS_THEME_STORAGE_KEY }));
    });
    expect(snapshots[snapshots.length - 1]).toEqual({
      mode: 'dark',
      resolved: 'dark',
      dataTheme: 'dark',
    });

    // Cross-tab storage removes key (System, while OS is light): data-theme must already be removed in useLayoutEffect.
    act(() => {
      window.localStorage.removeItem(REPORTS_THEME_STORAGE_KEY);
      window.dispatchEvent(new StorageEvent('storage', { key: REPORTS_THEME_STORAGE_KEY }));
    });
    expect(snapshots[snapshots.length - 1]).toEqual({
      mode: 'system',
      resolved: 'light',
      dataTheme: null,
    });

    // OS switches to dark while mode is system.
    osDark = true;
    act(() => {
      for (const cb of listeners) cb({ matches: true } as MediaQueryListEvent);
    });
    expect(snapshots[snapshots.length - 1]).toEqual({
      mode: 'system',
      resolved: 'dark',
      dataTheme: null,
    });
  });
});
