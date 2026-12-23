import { useCallback, useEffect, useRef, useState } from 'react';

export const REPORTS_MENUS = ['overview', 'screens', 'sessions', 'compare'] as const;
export type ReportsMenu = (typeof REPORTS_MENUS)[number];

export interface ReportsRouteState {
  details?: boolean;
  menu: ReportsMenu;
  session: string | null;
  screen: string | null;
  before: string | null;
  after: string | null;
}

export const REPORTS_MENU_LABELS: Readonly<Record<ReportsMenu, string>> = {
  overview: 'Overview',
  screens: 'Screens',
  sessions: 'Sessions',
  compare: 'Compare',
};

function normalizeMenu(raw: string | null): ReportsMenu {
  if (raw === 'overview' || raw === 'screens' || raw === 'sessions' || raw === 'compare') {
    return raw;
  }
  return 'overview';
}

function normalizeParam(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Parses `?menu=&session=&screen=&before=&after=` into normalized Reports navigation state. */
export function parseReportsUrlState(search: string): ReportsRouteState {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  return {
    ...(params.get('menu') === 'screens' && params.get('details') === '1' ? { details: true } : {}),
    menu: normalizeMenu(params.get('menu')),
    session: normalizeParam(params.get('session')),
    screen: normalizeParam(params.get('screen')),
    before: normalizeParam(params.get('before')),
    after: normalizeParam(params.get('after')),
  };
}

const ROUTE_KEYS = ['menu', 'session', 'screen', 'before', 'after', 'details'] as const;

/** Serializes Reports route state to a deterministic query string beginning with `?`. */
export function serializeReportsUrlState(state: ReportsRouteState, existingSearch = ''): string {
  const existing = new URLSearchParams(
    existingSearch.startsWith('?') ? existingSearch.slice(1) : existingSearch,
  );
  const params = new URLSearchParams();
  for (const [key, value] of existing.entries()) {
    if (!(ROUTE_KEYS as readonly string[]).includes(key)) {
      params.append(key, value);
    }
  }
  params.set('menu', state.menu);
  if (state.menu === 'screens' && state.details) params.set('details', '1');
  if (state.session) params.set('session', state.session);
  if (state.screen) params.set('screen', state.screen);
  if (state.before) params.set('before', state.before);
  if (state.after) params.set('after', state.after);
  return `?${params.toString()}`;
}

export type ReportsRouteUpdater =
  Partial<ReportsRouteState> | ((prev: ReportsRouteState) => ReportsRouteState);

/** Synchronizes Reports route state with `window.location.search` across pushState and Back/Forward. */
export function useReportsUrlState() {
  const [route, setRoute] = useState<ReportsRouteState>(() =>
    typeof window === 'undefined'
      ? { menu: 'overview', session: null, screen: null, before: null, after: null }
      : parseReportsUrlState(window.location.search),
  );

  const routeRef = useRef(route);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  useEffect(() => {
    const onPopState = () => {
      const next = parseReportsUrlState(window.location.search);
      routeRef.current = next;
      setRoute(next);
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('dashboard-route', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('dashboard-route', onPopState);
    };
  }, []);

  const updateRoute = useCallback((updater: ReportsRouteUpdater, options?: { replace?: boolean }) => {
    const prev = routeRef.current;
    const next = typeof updater === 'function' ? { ...updater(prev) } : { ...prev, ...updater };
    const explicitDetails = typeof updater === 'object' && 'details' in updater;
    if (
      next.menu !== prev.menu ||
      (next.session !== prev.session && prev.session !== null) ||
      (next.screen !== prev.screen && !explicitDetails && next.details === prev.details)
    )
      delete next.details;
    routeRef.current = next;
    const existingSearch = typeof window !== 'undefined' ? window.location.search : '';
    const serialized = serializeReportsUrlState(next, existingSearch);
    if (typeof window !== 'undefined' && window.location.search !== serialized) {
      const nextUrl = `${window.location.pathname}${serialized}${window.location.hash}`;
      if (options?.replace) {
        window.history.replaceState(null, '', nextUrl);
      } else {
        window.history.pushState(null, '', nextUrl);
      }
    }
    window.dispatchEvent(new Event('dashboard-route'));
    setRoute(next);
  }, []);

  return { route, updateRoute };
}
