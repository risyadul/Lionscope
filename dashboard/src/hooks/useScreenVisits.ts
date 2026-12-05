/**
 * HTTP read hooks for ADR 0005 per-screen visits, summaries, and keyset-paged span timelines.
 * All requests abort cleanly on unmount or parameter changes and ignore late/stale responses.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSummaryUrl,
  buildTimelineUrl,
  buildVisitsUrl,
  windowLabelForMs,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type ScreenVisitTimelineResponse,
  type ScreenVisitsResponse,
  type TimelineFilters,
  type TimelineSpanItem,
} from '../lib/screenVisits.ts';
import { useDebouncedValue } from './useDebouncedValue.ts';

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const abortPromise = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
      once: true,
    });
  });
  const response = await Promise.race([
    fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    }),
    abortPromise,
  ]);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === 'string' && body.error.trim().length > 0) {
        message = body.error;
      }
    } catch {
      // Ignore non-JSON error payloads.
    }
    throw new Error(message);
  }
  return (await Promise.race([response.json(), abortPromise])) as T;
}

export interface UseScreenVisitsOptions {
  enabled: boolean;
  windowMs: number;
  /** Session identity; changing it resets previously loaded pages. */
  sessionKey: string;
  /** Bumps when new screens arrive or permissions change so page 1 refreshes and merges. */
  refreshKey: string;
  /** Periodic refresh while live and unpaused. */
  isLive: boolean;
}

export interface ScreenVisitsState {
  status: LoadStatus;
  visits: readonly ScreenVisitListItem[];
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
  hasV16Data: boolean;
  reload: () => void;
  loadMore: () => void;
}

/**
 * Merges a refreshed page 1 of visits into previously loaded pages while:
 * 1. Pruning visits that left the server window (respecting `freshHasMore`, `windowMs`, and `freshTotal`).
 * 2. Detecting gaps when more than a page of new visits arrived (no overlap with `previous`), resetting cleanly to page 1.
 * 3. Preserving strictly descending `id` order and keeping contiguous older pages and their tail cursor intact.
 */
function mergeVisitsPage(
  previous: readonly ScreenVisitListItem[],
  freshPage: readonly ScreenVisitListItem[],
  previousHasMore: boolean,
  previousNextCursor: string | null,
  freshHasMore: boolean,
  freshNextCursor: string | null,
  freshTotal: number,
  windowMs: number,
): {
  visits: ScreenVisitListItem[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
} {
  // When the entire window fits on page 1 (or page 1 is empty), the server already returned every
  // valid visit in the window, so replace outright to prune any evicted visits.
  if (freshPage.length === 0 || !freshHasMore || previous.length === 0) {
    return {
      visits: [...freshPage],
      total: freshTotal,
      hasMore: freshHasMore,
      nextCursor: freshNextCursor,
    };
  }

  const freshIds = new Set(freshPage.map((v) => v.id));
  // Contiguity check: if page 1 has no overlap with previously loaded visits, more than one full
  // page of new visits arrived between refreshes. Reset to page 1 rather than leaving a permanent gap.
  const hasOverlap = previous.some((v) => freshIds.has(v.id));
  if (!hasOverlap) {
    return {
      visits: [...freshPage],
      total: freshTotal,
      hasMore: freshHasMore,
      nextCursor: freshNextCursor,
    };
  }

  // Server lists visits strictly descending by id. Any older loaded visit with id >= freshMinId
  // that disappeared from freshPage has left the window and must be pruned (keeping descending order).
  const freshMinId = freshPage[freshPage.length - 1]!.id;
  const refTs = freshPage.reduce((max, v) => Math.max(max, v.exitTs ?? v.enterTs), 0);
  const windowCutoffTs = refTs > 0 ? refTs - windowMs : 0;
  const maxTail = Math.max(0, freshTotal - freshPage.length);

  const retainedTail = previous
    .filter((v) => v.id < freshMinId && (v.exitTs === null || v.exitTs >= windowCutoffTs))
    .slice(0, maxTail);

  const merged = [...freshPage, ...retainedTail];
  if (retainedTail.length === 0) {
    return {
      visits: merged,
      total: freshTotal,
      hasMore: freshHasMore,
      nextCursor: freshNextCursor,
    };
  }

  const reachedTotal = merged.length >= freshTotal;
  return {
    visits: merged,
    total: freshTotal,
    hasMore: reachedTotal ? false : previousHasMore && previousNextCursor !== null,
    nextCursor: reachedTotal ? null : previousNextCursor,
  };
}

export function useScreenVisits({
  enabled,
  windowMs,
  sessionKey,
  refreshKey,
  isLive,
}: UseScreenVisitsOptions): ScreenVisitsState {
  const [reloadTick, setReloadTick] = useState(0);
  const windowParam = windowLabelForMs(windowMs);
  // Scope key determines when previously loaded pages belong to a different session or window.
  const scopeKey = enabled ? `${sessionKey}|${windowParam}` : null;

  const [snapshot, setSnapshot] = useState<{
    scopeKey: string | null;
    status: LoadStatus;
    visits: ScreenVisitListItem[];
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    error: string | null;
  }>({
    scopeKey: null,
    status: 'idle',
    visits: [],
    total: 0,
    hasMore: false,
    nextCursor: null,
    error: null,
  });
  const [activeLoadMore, setActiveLoadMore] = useState<{
    scopeKey: string;
    controller: AbortController;
  } | null>(null);
  const scopeSeqRef = useRef(0);
  const pageRefreshSeqRef = useRef(0);
  const lastScopeKeyRef = useRef<string | null>(null);
  const loadMoreController = useRef<AbortController | null>(null);
  const deferredRefreshRef = useRef(false);

  const reload = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !scopeKey) {
      loadMoreController.current?.abort();
      loadMoreController.current = null;
      deferredRefreshRef.current = false;
      lastScopeKeyRef.current = null;
      return;
    }

    const scopeChanged = lastScopeKeyRef.current !== scopeKey;
    if (scopeChanged) {
      lastScopeKeyRef.current = scopeKey;
      scopeSeqRef.current += 1;
      loadMoreController.current?.abort();
      loadMoreController.current = null;
      deferredRefreshRef.current = false;
    } else if (loadMoreController.current !== null) {
      // Do not abort or race an active "Load older visits" request; replay the refresh once loadMore settles.
      deferredRefreshRef.current = true;
      return;
    }

    const controller = new AbortController();
    const scopeSeq = scopeSeqRef.current;
    const refreshSeq = ++pageRefreshSeqRef.current;

    const url = buildVisitsUrl({ window: windowParam, limit: 50 });
    void fetchJson<ScreenVisitsResponse>(url, controller.signal)
      .then((res) => {
        if (
          controller.signal.aborted ||
          scopeSeq !== scopeSeqRef.current ||
          refreshSeq !== pageRefreshSeqRef.current
        ) {
          return;
        }
        const freshVisits = res.visits ?? [];
        const freshHasMore = Boolean(res.hasMore);
        const freshNextCursor = res.nextCursor ?? null;
        const freshTotal = res.total ?? freshVisits.length;
        setSnapshot((prev) => {
          const sameScope = prev.scopeKey === scopeKey;
          const merged = sameScope
            ? mergeVisitsPage(
                prev.visits,
                freshVisits,
                prev.hasMore,
                prev.nextCursor,
                freshHasMore,
                freshNextCursor,
                freshTotal,
                windowMs,
              )
            : {
                visits: freshVisits,
                total: freshTotal,
                hasMore: freshHasMore,
                nextCursor: freshNextCursor,
              };
          return {
            scopeKey,
            status: 'ready',
            visits: merged.visits,
            total: merged.total,
            hasMore: merged.hasMore,
            nextCursor: merged.nextCursor,
            error: null,
          };
        });
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          scopeSeq !== scopeSeqRef.current ||
          refreshSeq !== pageRefreshSeqRef.current
        ) {
          return;
        }
        const message = err instanceof Error ? err.message : 'Could not load screen visits';
        setSnapshot((prev) =>
          prev.scopeKey === scopeKey && prev.visits.length > 0
            ? { ...prev, status: 'error', error: message }
            : {
                scopeKey,
                status: 'error',
                visits: [],
                total: 0,
                hasMore: false,
                nextCursor: null,
                error: message,
              },
        );
      });

    return () => {
      controller.abort();
    };
  }, [enabled, scopeKey, windowParam, windowMs, refreshKey, reloadTick]);

  useEffect(() => {
    if (!enabled || !isLive) return;
    const timer = window.setInterval(() => {
      // Pause periodic refresh while the user is loading older pages.
      if (loadMoreController.current === null) {
        setReloadTick((t) => t + 1);
      }
    }, 4000);
    return () => window.clearInterval(timer);
  }, [enabled, isLive]);

  const activeSnapshot = scopeKey !== null && snapshot.scopeKey === scopeKey ? snapshot : null;
  const loadingMore =
    scopeKey !== null &&
    activeLoadMore !== null &&
    activeLoadMore.scopeKey === scopeKey &&
    !activeLoadMore.controller.signal.aborted;

  const loadMore = useCallback(() => {
    if (
      !enabled ||
      !scopeKey ||
      !activeSnapshot ||
      !activeSnapshot.hasMore ||
      !activeSnapshot.nextCursor ||
      loadingMore
    ) {
      return;
    }
    const controller = new AbortController();
    loadMoreController.current?.abort();
    loadMoreController.current = controller;
    const scopeSeq = scopeSeqRef.current;
    const activeScope = scopeKey;
    const cursorUsed = activeSnapshot.nextCursor;
    setActiveLoadMore({ scopeKey: activeScope, controller });

    const url = buildVisitsUrl({ window: windowParam, limit: 50, cursor: cursorUsed });
    void fetchJson<ScreenVisitsResponse>(url, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || scopeSeq !== scopeSeqRef.current) return;
        setSnapshot((prev) => {
          // Drop stale load-more responses if a concurrent page-1 refresh reset or moved the cursor.
          if (prev.scopeKey !== activeScope || prev.nextCursor !== cursorUsed) return prev;
          const seen = new Set(prev.visits.map((v) => v.id));
          const appended = (res.visits ?? []).filter((v) => !seen.has(v.id));
          const nextVisits = [...prev.visits, ...appended];
          return {
            ...prev,
            visits: nextVisits,
            total: res.total ?? Math.max(prev.total, nextVisits.length),
            hasMore: Boolean(res.hasMore),
            nextCursor: res.nextCursor ?? null,
            error: null,
          };
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || scopeSeq !== scopeSeqRef.current) return;
        setSnapshot((prev) =>
          prev.scopeKey === activeScope
            ? { ...prev, error: err instanceof Error ? err.message : 'Could not load older visits' }
            : prev,
        );
      })
      .finally(() => {
        const wasCurrent = loadMoreController.current === controller;
        if (wasCurrent) {
          loadMoreController.current = null;
        }
        // Always release the loading flag for this controller, even when aborted, so returning to
        // the same scope never leaves "Load older visits" permanently stuck.
        setActiveLoadMore((curr) => (curr?.controller === controller ? null : curr));
        if (
          wasCurrent &&
          deferredRefreshRef.current &&
          !controller.signal.aborted &&
          scopeSeq === scopeSeqRef.current
        ) {
          deferredRefreshRef.current = false;
          setReloadTick((t) => t + 1);
        }
      });
  }, [enabled, scopeKey, activeSnapshot, loadingMore, windowParam]);

  if (!enabled || !scopeKey) {
    return {
      status: 'idle',
      visits: [],
      total: 0,
      hasMore: false,
      loadingMore: false,
      error: null,
      hasV16Data: false,
      reload,
      loadMore,
    };
  }

  if (!activeSnapshot) {
    return {
      status: 'loading',
      visits: [],
      total: 0,
      hasMore: false,
      loadingMore: false,
      error: null,
      hasV16Data: false,
      reload,
      loadMore,
    };
  }

  const hasV16Data = activeSnapshot.visits.some((v) => !v.legacySdk);

  return {
    status: activeSnapshot.status,
    visits: activeSnapshot.visits,
    total: activeSnapshot.total,
    hasMore: activeSnapshot.hasMore,
    loadingMore,
    error: activeSnapshot.error,
    hasV16Data,
    reload,
    loadMore,
  };
}

export interface VisitSummaryState {
  status: LoadStatus;
  data: ScreenVisitSummaryResponse | null;
  error: string | null;
  reload: () => void;
}

export function useVisitSummary({
  visitId,
  enabled,
  refreshKey,
}: {
  visitId: number | null;
  enabled: boolean;
  refreshKey: string;
}): VisitSummaryState {
  const [reloadTick, setReloadTick] = useState(0);
  const [result, setResult] = useState<{
    visitId: number;
    status: 'ready' | 'error';
    data: ScreenVisitSummaryResponse | null;
    error: string | null;
  } | null>(null);
  const seqRef = useRef(0);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || visitId === null) return;

    const controller = new AbortController();
    const seq = ++seqRef.current;

    void fetchJson<ScreenVisitSummaryResponse>(buildSummaryUrl(visitId), controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setResult({ visitId, status: 'ready', data: res, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const message = err instanceof Error ? err.message : 'Could not load visit summary';
        // Preserve already-loaded summary data on a failed background refetch so a transient error or
        // window eviction does not wipe the panel out from under the user.
        setResult((prev) =>
          prev !== null && prev.visitId === visitId && prev.data !== null
            ? { visitId, status: 'error', data: prev.data, error: message }
            : { visitId, status: 'error', data: null, error: message },
        );
      });

    return () => controller.abort();
  }, [enabled, visitId, refreshKey, reloadTick]);

  if (!enabled || visitId === null) {
    return { status: 'idle', data: null, error: null, reload };
  }
  if (!result || result.visitId !== visitId) {
    return { status: 'loading', data: null, error: null, reload };
  }
  return { status: result.status, data: result.data, error: result.error, reload };
}

export interface VisitTimelineState {
  status: LoadStatus;
  /** True while a filter refetch is in-flight for the same visit while keeping previous spans visible. */
  isRefetching: boolean;
  data: ScreenVisitTimelineResponse | null;
  spans: readonly TimelineSpanItem[];
  pageCount: number;
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError: string | null;
  reload: () => void;
  loadMore: () => Promise<number | null>;
}

export function useVisitTimeline({
  visitId,
  enabled,
  filters,
  pageSize = 100,
}: {
  visitId: number | null;
  enabled: boolean;
  filters: TimelineFilters;
  pageSize?: number;
}): VisitTimelineState {
  const [reloadTick, setReloadTick] = useState(0);
  // Debounce free-text library filter so typing does not fire and abort a request on every keystroke.
  const debouncedLib = useDebouncedValue(filters.lib, 200);
  const effectiveFilters = useMemo<TimelineFilters>(
    () => (debouncedLib === filters.lib ? filters : { ...filters, lib: debouncedLib }),
    [filters, debouncedLib],
  );
  const filterKey = JSON.stringify(effectiveFilters);
  const requestKey = enabled && visitId !== null ? `${visitId}|${filterKey}|${pageSize}|${reloadTick}` : null;

  const [result, setResult] = useState<{
    visitId: number;
    key: string;
    status: 'ready' | 'error';
    data: ScreenVisitTimelineResponse | null;
    spans: TimelineSpanItem[];
    pageCount: number;
    hasMore: boolean;
    nextCursor: string | null;
    error: string | null;
    loadMoreError: string | null;
  } | null>(null);
  const [activeLoadMore, setActiveLoadMore] = useState<{
    key: string;
    controller: AbortController;
  } | null>(null);
  const seqRef = useRef(0);
  const moreController = useRef<AbortController | null>(null);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || visitId === null || !requestKey) {
      moreController.current?.abort();
      moreController.current = null;
      return;
    }

    const controller = new AbortController();
    const seq = ++seqRef.current;
    moreController.current?.abort();
    moreController.current = null;

    const url = buildTimelineUrl(visitId, effectiveFilters, { limit: pageSize });
    void fetchJson<ScreenVisitTimelineResponse>(url, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setResult({
          visitId,
          key: requestKey,
          status: 'ready',
          data: res,
          spans: res.spans ?? [],
          pageCount: 1,
          hasMore: Boolean(res.hasMore),
          nextCursor: res.nextCursor ?? null,
          error: null,
          loadMoreError: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const message = err instanceof Error ? err.message : 'Could not load visit timeline';
        setResult({
          visitId,
          key: requestKey,
          status: 'error',
          data: null,
          spans: [],
          pageCount: 1,
          hasMore: false,
          nextCursor: null,
          error: message,
          loadMoreError: null,
        });
      });

    return () => controller.abort();
    // `requestKey` encodes `visitId`, `filterKey`, `pageSize`, and `reloadTick`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, visitId, requestKey]);

  const activeResult = requestKey !== null && result?.key === requestKey ? result : null;
  // Keep previous spans visible while a filter change is in-flight for the same visit.
  const staleSameVisit =
    activeResult === null && visitId !== null && result !== null && result.visitId === visitId
      ? result
      : null;
  const shownResult = activeResult ?? staleSameVisit;
  const loadingMore =
    requestKey !== null &&
    activeLoadMore !== null &&
    activeLoadMore.key === requestKey &&
    !activeLoadMore.controller.signal.aborted;

  const loadMore = useCallback(async (): Promise<number | null> => {
    if (
      !enabled ||
      visitId === null ||
      !requestKey ||
      !activeResult ||
      !activeResult.hasMore ||
      !activeResult.nextCursor ||
      loadingMore
    ) {
      return null;
    }
    const controller = new AbortController();
    moreController.current?.abort();
    moreController.current = controller;
    const seq = seqRef.current;
    const activeKey = requestKey;
    const existingSeqIds = new Set(activeResult.spans.map((s) => s.seqId));
    setActiveLoadMore({ key: activeKey, controller });
    setResult((prev) => (prev && prev.key === activeKey ? { ...prev, loadMoreError: null } : prev));

    const url = buildTimelineUrl(visitId, effectiveFilters, {
      limit: pageSize,
      cursor: activeResult.nextCursor,
    });
    try {
      const res = await fetchJson<ScreenVisitTimelineResponse>(url, controller.signal);
      if (controller.signal.aborted || seq !== seqRef.current) return null;
      const newSpans = res.spans ?? [];
      // Compute the first appended span ID eagerly outside the state updater so React's deferred
      // updater execution cannot leave the return value null.
      const firstNewId = newSpans.find((s) => !existingSeqIds.has(s.seqId))?.id ?? null;
      setResult((prev) => {
        if (!prev || prev.key !== activeKey) return prev;
        const seen = new Set(prev.spans.map((s) => s.seqId));
        const appended = newSpans.filter((s) => !seen.has(s.seqId));
        return {
          ...prev,
          data: res,
          spans: [...prev.spans, ...appended],
          pageCount: prev.pageCount + 1,
          hasMore: Boolean(res.hasMore),
          nextCursor: res.nextCursor ?? null,
          loadMoreError: null,
        };
      });
      return firstNewId;
    } catch (err: unknown) {
      if (!controller.signal.aborted && seq === seqRef.current) {
        const message = err instanceof Error ? err.message : 'Could not load next page';
        setResult((prev) => (prev && prev.key === activeKey ? { ...prev, loadMoreError: message } : prev));
      }
      return null;
    } finally {
      if (moreController.current === controller) {
        moreController.current = null;
      }
      // Always release the loading flag for this controller, even when aborted by a filter change,
      // so reverting filters never leaves "Load next 100" permanently stuck.
      setActiveLoadMore((curr) => (curr?.controller === controller ? null : curr));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, visitId, requestKey, activeResult, loadingMore, pageSize]);

  if (!enabled || visitId === null || !requestKey) {
    return {
      status: 'idle',
      isRefetching: false,
      data: null,
      spans: [],
      pageCount: 1,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      reload,
      loadMore,
    };
  }
  if (!shownResult) {
    return {
      status: 'loading',
      isRefetching: false,
      data: null,
      spans: [],
      pageCount: 1,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      reload,
      loadMore,
    };
  }
  return {
    status: activeResult ? activeResult.status : 'loading',
    isRefetching: activeResult === null && staleSameVisit !== null,
    data: shownResult.data,
    spans: shownResult.spans,
    pageCount: shownResult.pageCount,
    hasMore: activeResult ? activeResult.hasMore : false,
    loadingMore,
    error: shownResult.error,
    loadMoreError: shownResult.loadMoreError,
    reload,
    loadMore,
  };
}
