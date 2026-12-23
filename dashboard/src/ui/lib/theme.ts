import {
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

export const REPORTS_THEME_MODES = ['system', 'light', 'dark'] as const;
export type ReportsThemeMode = (typeof REPORTS_THEME_MODES)[number];
export type ResolvedReportsTheme = 'light' | 'dark';

export const REPORTS_THEME_STORAGE_KEY = 'lionscope.theme';
export const REPORTS_THEME_COLOR_LIGHT = '#F8F7F4';
export const REPORTS_THEME_COLOR_DARK = '#0B0B0D';

export const REPORTS_THEME_LABELS: Readonly<Record<ReportsThemeMode, string>> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
};

function getSafeStorage(
  explicit?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (explicit) return explicit;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Reads stored theme override (`light` or `dark`), falling back to `system`. */
export function readStoredReportsTheme(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): ReportsThemeMode {
  const store = getSafeStorage(storage);
  if (!store) return 'system';
  try {
    let raw = store.getItem(REPORTS_THEME_STORAGE_KEY);
    if (raw === null) {
      const legacy = store.getItem('lionscope.reports.theme');
      if (legacy === 'light' || legacy === 'dark') {
        raw = legacy;
        store.setItem(REPORTS_THEME_STORAGE_KEY, legacy);
        store.removeItem('lionscope.reports.theme');
      }
    }
    return raw === 'light' || raw === 'dark' ? raw : 'system';
  } catch {
    return 'system';
  }
}

/** Persists `light`/`dark` or clears storage when reverting to OS `system`. */
export function writeStoredReportsTheme(
  mode: ReportsThemeMode,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): void {
  const store = getSafeStorage(storage);
  if (!store) return;
  try {
    store.removeItem('lionscope.reports.theme');
    if (mode === 'system') {
      store.removeItem(REPORTS_THEME_STORAGE_KEY);
    } else {
      store.setItem(REPORTS_THEME_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage access denials in restricted browser contexts.
  }
}

/** Cycles System -> Light -> Dark -> System. */
export function nextReportsThemeMode(mode: ReportsThemeMode): ReportsThemeMode {
  const idx = REPORTS_THEME_MODES.indexOf(mode);
  return REPORTS_THEME_MODES[(idx + 1) % REPORTS_THEME_MODES.length] ?? 'system';
}

/** Applies the theme attribute, `<meta name="color-scheme">`, and `<meta name="theme-color">` hints to `doc`. */
export function applyReportsTheme(mode: ReportsThemeMode, doc: Document = document): void {
  const root = doc.documentElement;
  root.toggleAttribute('data-system-dark', getOsDarkSnapshot());
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  const themeMetas = doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (mode === 'system') {
    root.removeAttribute('data-theme');
    if (meta) meta.content = 'light dark';
    for (const tag of themeMetas) {
      tag.content = tag.media.includes('dark') ? REPORTS_THEME_COLOR_DARK : REPORTS_THEME_COLOR_LIGHT;
    }
  } else {
    root.setAttribute('data-theme', mode);
    if (meta) meta.content = mode;
    const color = mode === 'dark' ? REPORTS_THEME_COLOR_DARK : REPORTS_THEME_COLOR_LIGHT;
    for (const tag of themeMetas) {
      tag.content = color;
    }
  }
}

/** Applies persisted theme immediately before React mounts to prevent color flashes. */
export function initReportsTheme(doc: Document = document): ReportsThemeMode {
  const mode = readStoredReportsTheme();
  applyReportsTheme(mode, doc);
  return mode;
}

function subscribeOsDark(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const sync = () => {
    document.documentElement.toggleAttribute('data-system-dark', media.matches);
    callback();
  };
  media.addEventListener('change', sync);
  return () => media.removeEventListener('change', sync);
}

function getOsDarkSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Manages System / Light / Dark theme preference with OS tracking and cross-tab sync. */
export function useReportsTheme() {
  const [mode, setMode] = useState<ReportsThemeMode>(() => readStoredReportsTheme());
  const modeRef = useRef<ReportsThemeMode>(mode);
  const osDark = useSyncExternalStore(subscribeOsDark, getOsDarkSnapshot, () => false);

  useLayoutEffect(() => {
    modeRef.current = mode;
    applyReportsTheme(mode);
  }, [mode]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === REPORTS_THEME_STORAGE_KEY) {
        const next = readStoredReportsTheme();
        modeRef.current = next;
        // Apply DOM theme attributes synchronously before React re-renders so child chart layout effects read fresh tokens.
        applyReportsTheme(next);
        setMode(next);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const setThemeMode = useCallback((next: ReportsThemeMode) => {
    modeRef.current = next;
    writeStoredReportsTheme(next);
    applyReportsTheme(next);
    setMode(next);
  }, []);

  const cycleTheme = useCallback(() => {
    const next = nextReportsThemeMode(modeRef.current);
    modeRef.current = next;
    writeStoredReportsTheme(next);
    applyReportsTheme(next);
    setMode(next);
  }, []);

  const resolved: ResolvedReportsTheme = mode === 'system' ? (osDark ? 'dark' : 'light') : mode;

  return useMemo(
    () => ({ mode, resolved, setThemeMode, cycleTheme }),
    [mode, resolved, setThemeMode, cycleTheme],
  );
}
