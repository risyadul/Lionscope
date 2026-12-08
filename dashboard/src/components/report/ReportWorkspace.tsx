import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { AlertTriangle, FileBarChart2, GitCompareArrows, RefreshCw } from 'lucide-react';
import {
  MAX_REPORT_BYTES,
  REPORT_ID_PATTERN,
  type ReportBottleneck,
  type ReportListItem,
  type ReportMetadataPatch,
  type ReportSnapshotV1,
} from '@lionscope/protocol/report';
import { useColorScheme } from '../../hooks/useColorScheme.ts';
import {
  deleteSavedReport,
  fetchLiveReport,
  fetchSavedReport,
  fetchSavedReports,
  importReportJson,
  ReportApiError,
  saveCurrentReport,
  updateReportMetadata,
} from '../../lib/reportApi.ts';
import {
  buildEvidenceSets,
  classifyLibString,
  computeAttributionBreakdown,
  computeExecutiveVerdict,
  computeKpiReadouts,
  filterBottlenecks,
  findSelectedScreenRow,
  matchesAttributionKind,
  matchesScreenFilter,
  screenKeyForVisit,
  selectVisitForFlame,
  type AttributionFilter,
} from '../../lib/reportDerived.ts';
import type { VisitHttpSummary } from '../../lib/screenVisits.ts';
import {
  parseReportCompareQuery,
  REPORT_ID_PARAM,
  searchWithReportCompare,
  searchWithReportId,
} from '../../lib/viewMode.ts';
import type { FlameViewMode } from '../flame/FlameView.tsx';
import { AttributionAndScorecard } from './AttributionAndScorecard.tsx';
import { EvidenceSection, type EvidenceTab } from './EvidenceSection.tsx';
import { ExecutiveBriefSection } from './ExecutiveBriefSection.tsx';
import { ReportCompareView } from './ReportCompareView.tsx';
import {
  ReportControlBar,
  type ReportSourceSelection,
  type ReportWorkspaceMode,
} from './ReportControlBar.tsx';
import { DeleteReportDialog, ReportMetadataDialog } from './ReportDialogs.tsx';
import { ReportFlameSection } from './ReportFlameSection.tsx';
import { SessionOverviewCharts } from './SessionOverviewCharts.tsx';
import './reportTokens.css';
import styles from './ReportWorkspace.module.css';

export interface ReportWorkspaceProps {
  /** True while the `?view=report` workspace is active and visible. */
  isVisible: boolean;
  /** True while the dashboard WebSocket / server connection is up. */
  isOnline: boolean;
  /** True while a live profiling session is currently recording. */
  isSessionActive: boolean;
  /** Changes when a new profiling session starts on a device/app. */
  sessionKey: string;
  /** Optional navigation callback back to Live Profiler. */
  onOpenProfiler?: () => void;
  /** Optional initial theme override (useful in tests/fixtures). */
  initialThemeOverride?: 'light' | 'dark' | null;
}

type LoadState = 'loading' | 'ready' | 'empty' | 'error';

interface SideFetchResult {
  key: string;
  state: 'ready' | 'empty' | 'error';
  snapshot: ReportSnapshotV1 | null;
  error: string | null;
}

function buildCompareRequestKey(
  source: ReportSourceSelection | null,
  refreshTick: number,
  sessionKey: string,
): string {
  if (source === null) return '';
  return source === 'live' ? `live:${refreshTick}:${sessionKey}` : `${source}:saved`;
}

function pickDefaultCompareSources(
  savedReports: readonly ReportListItem[],
  selectedSource: ReportSourceSelection,
): { before: ReportSourceSelection | null; after: ReportSourceSelection | null } {
  if (savedReports.length === 0) {
    return { before: null, after: 'live' };
  }
  if (selectedSource !== 'live') {
    const otherSaved = savedReports.find((r) => r.id !== selectedSource);
    if (otherSaved) {
      // Chronologically order older saved report as Before when possible.
      const isSelectedNewest = savedReports[0]?.id === selectedSource;
      return isSelectedNewest
        ? { before: otherSaved.id, after: selectedSource }
        : { before: selectedSource, after: savedReports[0]!.id };
    }
    return { before: selectedSource, after: 'live' };
  }
  return { before: savedReports[0]!.id, after: 'live' };
}

/**
 * Dedicated `?view=report` Profiling Report workspace (#139, #140).
 * Lazily mounted on first visit to `?view=report`, wrapped in `<CSPProvider disableStyleElements>`,
 * and styled with scoped Editorial Performance Brief Light & Dark tokens under `.report-root`.
 */
export function ReportWorkspace({
  isVisible,
  isOnline,
  isSessionActive,
  sessionKey,
  onOpenProfiler,
  initialThemeOverride = null,
}: ReportWorkspaceProps) {
  const systemScheme = useColorScheme();
  const [themeOverride, setThemeOverride] = useState<'light' | 'dark' | null>(initialThemeOverride);
  const effectiveTheme = themeOverride ?? systemScheme;

  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);

  const [workspaceMode, setWorkspaceMode] = useState<ReportWorkspaceMode>(() => {
    if (typeof window === 'undefined') return 'single';
    return parseReportCompareQuery(window.location.search).active ? 'compare' : 'single';
  });
  const [selectedSource, setSelectedSource] = useState<ReportSourceSelection>(() => {
    if (typeof window === 'undefined') return 'live';
    const param = new URLSearchParams(window.location.search).get(REPORT_ID_PARAM);
    return param !== null && REPORT_ID_PATTERN.test(param) ? param : 'live';
  });
  const [comparePair, setComparePair] = useState<{
    before: ReportSourceSelection | null;
    after: ReportSourceSelection | null;
  }>(() => {
    if (typeof window === 'undefined') return { before: null, after: null };
    const parsed = parseReportCompareQuery(window.location.search);
    return { before: parsed.before, after: parsed.after };
  });
  const compareBefore = comparePair.before;
  const compareAfter = comparePair.after;
  const workspaceModeRef = useRef<ReportWorkspaceMode>(workspaceMode);

  useEffect(() => {
    workspaceModeRef.current = workspaceMode;
  }, [workspaceMode]);

  const [savedReports, setSavedReports] = useState<ReportListItem[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  // Single-report fetch state
  const requestKey = `${selectedSource}:${refreshTick}:${sessionKey}`;
  const [fetchResult, setFetchResult] = useState<SideFetchResult | null>(null);
  const singleSeqRef = useRef(0);

  const activeResult = fetchResult !== null && fetchResult.key === requestKey ? fetchResult : null;
  const loadState: LoadState = activeResult?.state ?? 'loading';
  const snapshot = activeResult?.snapshot ?? null;
  const loadError = activeResult?.error ?? null;

  // Compare-mode per-side race-safe fetch state
  const beforeReqKey = buildCompareRequestKey(compareBefore, refreshTick, sessionKey);
  const afterReqKey = buildCompareRequestKey(compareAfter, refreshTick, sessionKey);
  const [beforeFetch, setBeforeFetch] = useState<SideFetchResult | null>(null);
  const [afterFetch, setAfterFetch] = useState<SideFetchResult | null>(null);
  const beforeSeqRef = useRef(0);
  const afterSeqRef = useRef(0);
  const readyCompareKeysRef = useRef<{ before: string | null; after: string | null }>({
    before: null,
    after: null,
  });

  const activeBefore = beforeFetch !== null && beforeFetch.key === beforeReqKey ? beforeFetch : null;
  const activeAfter = afterFetch !== null && afterFetch.key === afterReqKey ? afterFetch : null;
  const isSameCompareSource =
    compareBefore !== null && compareAfter !== null && compareBefore === compareAfter;
  const canSwapCompare = compareBefore !== null && compareAfter !== null && compareBefore !== compareAfter;

  // Global brief filters, Flame view focus & Evidence navigation (Single mode)
  const [selectedScreenKey, setSelectedScreenKey] = useState<string | null>(null);
  const [attrFilter, setAttrFilter] = useState<AttributionFilter>('all');
  const [preferredVisitId, setPreferredVisitId] = useState<number | null>(null);
  const [flameMode, setFlameMode] = useState<FlameViewMode>('left-heavy');
  const [flameViewKey, setFlameViewKey] = useState(0);
  const [evidenceTab, setEvidenceTab] = useState<EvidenceTab>('stalls');
  const [highlightedNetworkRowId, setHighlightedNetworkRowId] = useState<string | null>(null);

  // Action dialogs & mutation feedback
  const [metaDialog, setMetaDialog] = useState<'save' | 'edit' | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  const flameSectionRef = useRef<HTMLElement | null>(null);
  const evidenceSectionRef = useRef<HTMLElement | null>(null);
  const isLiveMode = selectedSource === 'live';

  // Keep `?reportId=` or `?compare=1&before=...&after=...` synchronized in the URL while visible.
  useEffect(() => {
    if (!isVisible || typeof window === 'undefined') return;
    const { pathname, search, hash } = window.location;
    const nextSearch =
      workspaceMode === 'compare'
        ? searchWithReportCompare(search, compareBefore, compareAfter)
        : searchWithReportId(search, selectedSource === 'live' ? null : selectedSource);
    if (nextSearch === search) return;
    try {
      window.history.replaceState(window.history.state, '', `${pathname}${nextSearch}${hash}`);
    } catch {
      // Ignore history write restrictions in embedded environments.
    }
  }, [isVisible, workspaceMode, selectedSource, compareBefore, compareAfter]);

  // Keep saved-report index fresh when opening the workspace, and fill empty compare slots on direct `?compare=1`.
  useEffect(() => {
    if (!isVisible) return;
    const controller = new AbortController();
    void fetchSavedReports(controller.signal)
      .then((listRes) => {
        if (controller.signal.aborted) return;
        setSavedReports(listRes.reports);
        if (workspaceModeRef.current === 'compare') {
          setComparePair((prev) => {
            if (prev.before !== null && prev.after !== null) return prev;
            const reports = listRes.reports;
            if (prev.before === null && prev.after === null) {
              return reports.length >= 2
                ? { before: reports[1]!.id, after: reports[0]!.id }
                : { before: reports[0]?.id ?? null, after: 'live' };
            }
            if (prev.before === null) {
              const candidate = reports.find((r) => r.id !== prev.after)?.id ?? null;
              return { before: candidate, after: prev.after };
            }
            const candidate =
              reports.find((r) => r.id !== prev.before)?.id ?? (prev.before !== 'live' ? 'live' : null);
            return { before: prev.before, after: candidate };
          });
        }
      })
      .catch(() => {
        // Non-fatal: active report load surfaces connection errors.
      });
    return () => controller.abort();
  }, [isVisible]);

  // Fetch the active report in Single Report mode.
  useEffect(() => {
    if (!isVisible || workspaceMode !== 'single') return;
    const controller = new AbortController();
    const seq = ++singleSeqRef.current;
    const request =
      selectedSource === 'live'
        ? fetchLiveReport(controller.signal)
        : fetchSavedReport(selectedSource, controller.signal);

    void request
      .then((next) => {
        if (controller.signal.aborted || singleSeqRef.current !== seq) return;
        setFetchResult({ key: requestKey, state: 'ready', snapshot: next, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || singleSeqRef.current !== seq) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        if (selectedSource === 'live' && error instanceof ReportApiError && error.status === 404) {
          setFetchResult({ key: requestKey, state: 'empty', snapshot: null, error: null });
          return;
        }
        setFetchResult({
          key: requestKey,
          state: 'error',
          snapshot: null,
          error: error instanceof Error ? error.message : 'Failed to load profiling report',
        });
      });

    return () => controller.abort();
  }, [isVisible, workspaceMode, selectedSource, requestKey]);

  // Fetch the Before snapshot in Compare mode with AbortController + monotonic sequence guard.
  useEffect(() => {
    if (
      !isVisible ||
      workspaceMode !== 'compare' ||
      compareBefore === null ||
      isSameCompareSource ||
      beforeReqKey === ''
    ) {
      return;
    }
    if (readyCompareKeysRef.current.before === beforeReqKey) return;

    const controller = new AbortController();
    const seq = ++beforeSeqRef.current;
    const request =
      compareBefore === 'live'
        ? fetchLiveReport(controller.signal)
        : fetchSavedReport(compareBefore, controller.signal);

    void request
      .then((next) => {
        if (controller.signal.aborted || beforeSeqRef.current !== seq) return;
        readyCompareKeysRef.current.before = beforeReqKey;
        setBeforeFetch({ key: beforeReqKey, state: 'ready', snapshot: next, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || beforeSeqRef.current !== seq) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        readyCompareKeysRef.current.before = null;
        if (compareBefore === 'live' && error instanceof ReportApiError && error.status === 404) {
          setBeforeFetch({ key: beforeReqKey, state: 'empty', snapshot: null, error: null });
          return;
        }
        setBeforeFetch({
          key: beforeReqKey,
          state: 'error',
          snapshot: null,
          error: error instanceof Error ? error.message : 'Failed to load Before baseline snapshot',
        });
      });

    return () => controller.abort();
  }, [isVisible, workspaceMode, compareBefore, isSameCompareSource, beforeReqKey]);

  // Fetch the After snapshot in Compare mode with AbortController + monotonic sequence guard.
  useEffect(() => {
    if (
      !isVisible ||
      workspaceMode !== 'compare' ||
      compareAfter === null ||
      isSameCompareSource ||
      afterReqKey === ''
    ) {
      return;
    }
    if (readyCompareKeysRef.current.after === afterReqKey) return;

    const controller = new AbortController();
    const seq = ++afterSeqRef.current;
    const request =
      compareAfter === 'live'
        ? fetchLiveReport(controller.signal)
        : fetchSavedReport(compareAfter, controller.signal);

    void request
      .then((next) => {
        if (controller.signal.aborted || afterSeqRef.current !== seq) return;
        readyCompareKeysRef.current.after = afterReqKey;
        setAfterFetch({ key: afterReqKey, state: 'ready', snapshot: next, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || afterSeqRef.current !== seq) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        readyCompareKeysRef.current.after = null;
        if (compareAfter === 'live' && error instanceof ReportApiError && error.status === 404) {
          setAfterFetch({ key: afterReqKey, state: 'empty', snapshot: null, error: null });
          return;
        }
        setAfterFetch({
          key: afterReqKey,
          state: 'error',
          snapshot: null,
          error: error instanceof Error ? error.message : 'Failed to load After candidate snapshot',
        });
      });

    return () => controller.abort();
  }, [isVisible, workspaceMode, compareAfter, isSameCompareSource, afterReqKey]);

  const handleWorkspaceModeChange = useCallback(
    (nextMode: ReportWorkspaceMode) => {
      setStatusBanner(null);
      if (nextMode === 'compare') {
        setComparePair((prev) => {
          if (prev.before !== null && prev.after !== null) return prev;
          if (prev.before === null && prev.after === null) {
            return pickDefaultCompareSources(savedReports, selectedSource);
          }
          if (prev.before === null) {
            return {
              before: savedReports.find((r) => r.id !== prev.after)?.id ?? null,
              after: prev.after,
            };
          }
          return {
            before: prev.before,
            after:
              prev.before === 'live'
                ? (savedReports[0]?.id ?? null)
                : (savedReports.find((r) => r.id !== prev.before)?.id ?? 'live'),
          };
        });
      }
      setWorkspaceMode(nextMode);
    },
    [savedReports, selectedSource],
  );

  const handleSelectSource = useCallback((next: ReportSourceSelection) => {
    setSelectedSource(next);
    setSelectedScreenKey(null);
    setAttrFilter('all');
    setPreferredVisitId(null);
    setHighlightedNetworkRowId(null);
    setStatusBanner(null);
  }, []);

  const handleSelectCompareBefore = useCallback((next: ReportSourceSelection) => {
    setStatusBanner(null);
    readyCompareKeysRef.current.before = null;
    setComparePair((prev) => ({ ...prev, before: next }));
  }, []);

  const handleSelectCompareAfter = useCallback((next: ReportSourceSelection) => {
    setStatusBanner(null);
    readyCompareKeysRef.current.after = null;
    setComparePair((prev) => ({ ...prev, after: next }));
  }, []);

  const handleSwapCompare = useCallback(() => {
    if (!canSwapCompare || compareBefore === null || compareAfter === null) return;
    beforeSeqRef.current += 1;
    afterSeqRef.current += 1;
    const prevReadyBefore = readyCompareKeysRef.current.before;
    const prevReadyAfter = readyCompareKeysRef.current.after;
    readyCompareKeysRef.current = { before: prevReadyAfter, after: prevReadyBefore };
    setComparePair({ before: compareAfter, after: compareBefore });
    setBeforeFetch(afterFetch);
    setAfterFetch(beforeFetch);
    setStatusBanner(null);
  }, [canSwapCompare, compareBefore, compareAfter, beforeFetch, afterFetch]);

  const handleRefreshLive = useCallback(() => {
    setStatusBanner(null);
    if (compareBefore === 'live') readyCompareKeysRef.current.before = null;
    if (compareAfter === 'live') readyCompareKeysRef.current.after = null;
    setRefreshTick((t) => t + 1);
  }, [compareBefore, compareAfter]);

  const handleSelectScreen = useCallback((screenKey: string | null) => {
    setSelectedScreenKey(screenKey);
    setPreferredVisitId(null);
  }, []);

  const handleSelectScreenFromScorecard = useCallback((screenKey: string) => {
    setSelectedScreenKey((prev) => (prev === screenKey ? null : screenKey));
    setPreferredVisitId(null);
  }, []);

  const handleJumpToBottleneck = useCallback(
    (bottleneck: ReportBottleneck, preferredMode: FlameViewMode) => {
      if (snapshot) {
        if (bottleneck.visitId != null) {
          const visit = snapshot.visits.find((v) => v.id === bottleneck.visitId);
          if (visit) {
            const visitKey = screenKeyForVisit(visit);
            const matchingRow = snapshot.aggregates.byScreen.find(
              (r) => r.key === visitKey || r.name === visit.screen.name,
            );
            if (matchingRow) setSelectedScreenKey(matchingRow.key);
            setPreferredVisitId(visit.id);
          }
        } else if (bottleneck.screen) {
          const matchingRow = snapshot.aggregates.byScreen.find((r) =>
            matchesScreenFilter(r.key, null, bottleneck.screen, snapshot.aggregates.byScreen),
          );
          if (matchingRow) setSelectedScreenKey(matchingRow.key);
          setPreferredVisitId(null);
        }
      }
      setFlameMode(preferredMode);
      setFlameViewKey((k) => k + 1);
      flameSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [snapshot],
  );

  const handleSaveOrEditSubmit = useCallback(
    async (patch: ReportMetadataPatch) => {
      setMutationBusy(true);
      setMutationError(null);
      try {
        if (metaDialog === 'save') {
          const res = await saveCurrentReport(patch);
          const nextKey = `${res.report.id}:${refreshTick}:${sessionKey}`;
          setSavedReports((prev) => [res.report, ...prev.filter((item) => item.id !== res.report.id)]);
          setFetchResult({ key: nextKey, state: 'ready', snapshot: res.snapshot, error: null });
          setSelectedSource(res.report.id);
          setMetaDialog(null);
          setStatusBanner({ tone: 'info', text: `Saved report "${res.report.title}".` });
        } else if (metaDialog === 'edit' && snapshot && !isLiveMode) {
          const res = await updateReportMetadata(snapshot.id, patch);
          setSavedReports((prev) => prev.map((item) => (item.id === res.report.id ? res.report : item)));
          setFetchResult((prev) =>
            prev && prev.snapshot && prev.snapshot.id === res.report.id
              ? {
                  ...prev,
                  snapshot: {
                    ...prev.snapshot,
                    title: res.report.title,
                    notes: res.report.notes,
                    tags: res.report.tags,
                    updatedAt: res.report.updatedAt,
                  },
                }
              : prev,
          );
          setBeforeFetch((prev) =>
            prev && prev.snapshot && prev.snapshot.id === res.report.id
              ? {
                  ...prev,
                  snapshot: {
                    ...prev.snapshot,
                    title: res.report.title,
                    notes: res.report.notes,
                    tags: res.report.tags,
                    updatedAt: res.report.updatedAt,
                  },
                }
              : prev,
          );
          setAfterFetch((prev) =>
            prev && prev.snapshot && prev.snapshot.id === res.report.id
              ? {
                  ...prev,
                  snapshot: {
                    ...prev.snapshot,
                    title: res.report.title,
                    notes: res.report.notes,
                    tags: res.report.tags,
                    updatedAt: res.report.updatedAt,
                  },
                }
              : prev,
          );
          setMetaDialog(null);
          setStatusBanner({ tone: 'info', text: `Updated "${res.report.title}".` });
        }
      } catch (error) {
        setMutationError(error instanceof Error ? error.message : 'Report action failed');
      } finally {
        setMutationBusy(false);
      }
    },
    [metaDialog, snapshot, isLiveMode, refreshTick, sessionKey],
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (!snapshot || isLiveMode) return;
    setMutationBusy(true);
    setMutationError(null);
    const deletedId = snapshot.id;
    const deletedTitle = snapshot.title;
    try {
      await deleteSavedReport(deletedId);
      const remaining = savedReports.filter((item) => item.id !== deletedId);
      setSavedReports(remaining);
      setDeleteDialogOpen(false);
      setSelectedScreenKey(null);
      setPreferredVisitId(null);
      setSelectedSource(remaining[0]?.id ?? 'live');
      if (compareBefore === deletedId) {
        readyCompareKeysRef.current.before = null;
        setBeforeFetch(null);
      }
      if (compareAfter === deletedId) {
        readyCompareKeysRef.current.after = null;
        setAfterFetch(null);
      }
      if (compareBefore === deletedId || compareAfter === deletedId) {
        setComparePair((prev) => {
          const nextBefore =
            prev.before === deletedId
              ? (remaining.find((item) => item.id !== prev.after)?.id ?? null)
              : prev.before;
          const nextAfter =
            prev.after === deletedId
              ? (remaining.find((item) => item.id !== nextBefore)?.id ?? 'live')
              : prev.after;
          return { before: nextBefore, after: nextAfter };
        });
      }
      setStatusBanner({ tone: 'info', text: `Deleted report "${deletedTitle}".` });
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Failed to delete report');
    } finally {
      setMutationBusy(false);
    }
  }, [snapshot, isLiveMode, savedReports, compareBefore, compareAfter]);

  const handleInspectHttp = useCallback(
    (http: VisitHttpSummary) => {
      if (snapshot) {
        if (
          selectedScreenKey !== null &&
          !matchesScreenFilter(selectedScreenKey, null, http.screen, snapshot.aggregates.byScreen)
        ) {
          setSelectedScreenKey(null);
        }
        if (attrFilter !== 'all') {
          const libKind = classifyLibString(http.lib ?? 'okhttp3', snapshot);
          if (!matchesAttributionKind(attrFilter, libKind)) {
            setAttrFilter('all');
          }
        }
      }
      setEvidenceTab('network');
      setHighlightedNetworkRowId(`http-${http.id}`);
      evidenceSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [snapshot, selectedScreenKey, attrFilter],
  );

  const handleImportFile = useCallback(
    async (file: File) => {
      setStatusBanner(null);
      if (file.size === 0) {
        setStatusBanner({ tone: 'error', text: 'Selected file is empty' });
        return;
      }
      if (file.size > MAX_REPORT_BYTES) {
        setStatusBanner({
          tone: 'error',
          text: `Report file exceeds the ${Math.round(MAX_REPORT_BYTES / (1024 * 1024))} MiB limit`,
        });
        return;
      }
      setMutationBusy(true);
      try {
        const rawText = await file.text();
        const res = await importReportJson(rawText);
        setSavedReports((prev) => [res.report, ...prev.filter((item) => item.id !== res.report.id)]);
        if (workspaceMode === 'compare') {
          const importedKey = `${res.report.id}:saved`;
          if (compareBefore === null) {
            readyCompareKeysRef.current.before = importedKey;
            setBeforeFetch({ key: importedKey, state: 'ready', snapshot: res.snapshot, error: null });
            setComparePair((prev) => ({ ...prev, before: res.report.id }));
          } else {
            readyCompareKeysRef.current.after = importedKey;
            setAfterFetch({ key: importedKey, state: 'ready', snapshot: res.snapshot, error: null });
            setComparePair((prev) => ({ ...prev, after: res.report.id }));
          }
        } else {
          const nextKey = `${res.report.id}:${refreshTick}:${sessionKey}`;
          setFetchResult({ key: nextKey, state: 'ready', snapshot: res.snapshot, error: null });
          setSelectedSource(res.report.id);
          setSelectedScreenKey(null);
          setAttrFilter('all');
          setPreferredVisitId(null);
          setHighlightedNetworkRowId(null);
        }
        setStatusBanner({ tone: 'info', text: `Imported report "${res.report.title}".` });
      } catch (error) {
        setStatusBanner({
          tone: 'error',
          text: error instanceof Error ? error.message : 'Failed to import report JSON',
        });
      } finally {
        setMutationBusy(false);
      }
    },
    [workspaceMode, compareBefore, refreshTick, sessionKey],
  );

  const handleToggleTheme = useCallback(() => {
    setThemeOverride((prev) => {
      const current = prev ?? systemScheme;
      return current === 'dark' ? 'light' : 'dark';
    });
  }, [systemScheme]);

  // Derived brief models (Single mode)
  const activeScreenRow = useMemo(
    () => (snapshot ? findSelectedScreenRow(snapshot, selectedScreenKey) : null),
    [snapshot, selectedScreenKey],
  );

  const verdict = useMemo(
    () => (snapshot ? computeExecutiveVerdict(snapshot, selectedScreenKey) : null),
    [snapshot, selectedScreenKey],
  );

  const kpis = useMemo(
    () => (snapshot ? computeKpiReadouts(snapshot, selectedScreenKey) : []),
    [snapshot, selectedScreenKey],
  );

  const bottlenecks = useMemo(
    () => (snapshot ? filterBottlenecks(snapshot, selectedScreenKey, attrFilter) : []),
    [snapshot, selectedScreenKey, attrFilter],
  );

  const attribution = useMemo(
    () => (snapshot ? computeAttributionBreakdown(snapshot, selectedScreenKey, attrFilter) : null),
    [snapshot, selectedScreenKey, attrFilter],
  );

  const flameSelection = useMemo(
    () => (snapshot ? selectVisitForFlame(snapshot, selectedScreenKey, preferredVisitId) : null),
    [snapshot, selectedScreenKey, preferredVisitId],
  );

  const evidence = useMemo(
    () => (snapshot ? buildEvidenceSets(snapshot, selectedScreenKey, attrFilter) : null),
    [snapshot, selectedScreenKey, attrFilter],
  );

  const scopeSubtitle = useMemo(() => {
    if (!snapshot) return '';
    if (activeScreenRow) {
      return `Filtered to ${activeScreenRow.name} · ${activeScreenRow.visitCount} visit${activeScreenRow.visitCount === 1 ? '' : 's'} · Linked to measured SDK/Perfetto evidence`;
    }
    const sc = snapshot.aggregates.byScreen.length;
    const vc = snapshot.visits.length;
    return `All ${sc} screen${sc === 1 ? '' : 's'} · ${vc} visit${vc === 1 ? '' : 's'} · Every figure links back to captured session evidence`;
  }, [snapshot, activeScreenRow]);

  const dataQualityCaveats = useMemo(() => {
    if (!snapshot) return [];
    const list: string[] = [];
    if (snapshot.dataQuality.truncated) {
      const streams = snapshot.dataQuality.truncatedStreams.join(', ');
      list.push(
        streams
          ? `Some streams hit report size caps (${streams}).`
          : 'Some session streams were truncated to stay within snapshot bounds.',
      );
    }
    if (snapshot.dataQuality.downsampledStreams.length > 0) {
      list.push(`Downsampled for compact storage: ${snapshot.dataQuality.downsampledStreams.join(', ')}.`);
    }
    if (snapshot.dataQuality.droppedSpans > 0) {
      list.push(`${snapshot.dataQuality.droppedSpans.toLocaleString('en-US')} spans dropped before capture.`);
    }
    for (const note of snapshot.dataQuality.notes) {
      if (!list.includes(note)) list.push(note);
    }
    return list;
  }, [snapshot]);

  // Compare-mode state derivation
  const compareMissingSelection = compareBefore === null || compareAfter === null;
  const compareLoading =
    workspaceMode === 'compare' &&
    !compareMissingSelection &&
    !isSameCompareSource &&
    (activeBefore === null || activeAfter === null);
  const compareEmptyLive =
    workspaceMode === 'compare' &&
    !compareMissingSelection &&
    !isSameCompareSource &&
    (activeBefore?.state === 'empty' || activeAfter?.state === 'empty');
  const compareError =
    workspaceMode === 'compare' &&
    !compareMissingSelection &&
    !isSameCompareSource &&
    !compareEmptyLive &&
    (activeBefore?.state === 'error' || activeAfter?.state === 'error')
      ? [
          activeBefore?.state === 'error' ? `Before: ${activeBefore.error ?? 'Failed to load'}` : null,
          activeAfter?.state === 'error' ? `After: ${activeAfter.error ?? 'Failed to load'}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : null;
  const compareReady =
    workspaceMode === 'compare' &&
    !compareMissingSelection &&
    !isSameCompareSource &&
    activeBefore?.state === 'ready' &&
    activeAfter?.state === 'ready' &&
    activeBefore.snapshot !== null &&
    activeAfter.snapshot !== null;

  const alternateCompareCandidate = useMemo(() => {
    if (compareBefore === null) return savedReports[0]?.id ?? null;
    const otherSaved = savedReports.find((r) => r.id !== compareBefore);
    if (otherSaved) return otherSaved.id;
    return compareBefore !== 'live' ? 'live' : null;
  }, [compareBefore, savedReports]);

  const isHeaderBusy =
    mutationBusy || (workspaceMode === 'single' ? loadState === 'loading' : compareLoading);

  return (
    <CSPProvider disableStyleElements>
      <div className="report-root" data-report-theme={effectiveTheme} data-testid="report-workspace">
        <div className={styles.shell}>
          <ReportControlBar
            workspaceMode={workspaceMode}
            selectedSource={selectedSource}
            compareBefore={compareBefore}
            compareAfter={compareAfter}
            canSwapCompare={canSwapCompare}
            savedReports={savedReports}
            snapshot={snapshot}
            isLiveMode={isLiveMode}
            isBusy={isHeaderBusy}
            isSessionActive={isSessionActive}
            effectiveTheme={effectiveTheme}
            selectedScreenKey={selectedScreenKey}
            attrFilter={attrFilter}
            portalContainer={portalContainer}
            onWorkspaceModeChange={handleWorkspaceModeChange}
            onSelectSource={handleSelectSource}
            onSelectCompareBefore={handleSelectCompareBefore}
            onSelectCompareAfter={handleSelectCompareAfter}
            onSwapCompare={handleSwapCompare}
            onRefreshLive={handleRefreshLive}
            onOpenSaveDialog={() => {
              setMutationError(null);
              setMetaDialog('save');
            }}
            onOpenEditDialog={() => {
              setMutationError(null);
              setMetaDialog('edit');
            }}
            onOpenDeleteDialog={() => {
              setMutationError(null);
              setDeleteDialogOpen(true);
            }}
            onImportFile={(file) => void handleImportFile(file)}
            onToggleTheme={handleToggleTheme}
            onSelectScreen={handleSelectScreen}
            onAttrFilterChange={setAttrFilter}
          />

          {/* Status & Action Feedback */}
          {statusBanner && (
            <div
              className={`${styles.noticeStrip} ${statusBanner.tone === 'error' ? styles.noticeError : ''}`}
              role={statusBanner.tone === 'error' ? 'alert' : 'status'}
            >
              <span>{statusBanner.text}</span>
              <button type="button" className={styles.btn} onClick={() => setStatusBanner(null)}>
                Dismiss
              </button>
            </div>
          )}

          {/* ===================== COMPARE MODE ===================== */}
          {workspaceMode === 'compare' && (
            <>
              {compareMissingSelection && (
                <section className={`${styles.card} ${styles.stateCard}`} data-testid="compare-empty-state">
                  <GitCompareArrows size={24} aria-hidden="true" />
                  <h2 className={styles.stateTitle}>Select a baseline and candidate snapshot to compare</h2>
                  <p className={styles.stateBody}>
                    Compare any two saved reports, or compare a saved baseline against the current live
                    profiling session. Save a snapshot from Single Report mode or import an exported{' '}
                    <code>.lionscope-report.json</code> file to establish a baseline.
                  </p>
                  <div className={styles.stateActions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={() => handleWorkspaceModeChange('single')}
                    >
                      Back to Single Report
                    </button>
                  </div>
                </section>
              )}

              {!compareMissingSelection && isSameCompareSource && (
                <section className={`${styles.card} ${styles.stateCard}`} data-testid="compare-same-snapshot">
                  <GitCompareArrows size={24} aria-hidden="true" />
                  <h2 className={styles.stateTitle}>Same snapshot selected for Before and After</h2>
                  <p className={styles.stateBody}>
                    Both selectors currently point to the same snapshot, so every delta would be zero. Pick a
                    different saved report or the Live session to inspect real performance changes.
                  </p>
                  <div className={styles.stateActions}>
                    {alternateCompareCandidate !== null && (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        onClick={() => handleSelectCompareAfter(alternateCompareCandidate)}
                      >
                        {alternateCompareCandidate === 'live'
                          ? 'Compare Against Live Session'
                          : 'Select Different Saved Report'}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => handleWorkspaceModeChange('single')}
                    >
                      Back to Single Report
                    </button>
                  </div>
                </section>
              )}

              {compareLoading && (
                <section className={`${styles.card} ${styles.stateCard}`} role="status" aria-live="polite">
                  <h2 className={styles.stateTitle}>Loading snapshots for comparison…</h2>
                  <p className={styles.stateBody}>
                    Fetching Before and After snapshots to compute KPI, screen, and library deltas.
                  </p>
                </section>
              )}

              {compareEmptyLive && (
                <section className={`${styles.card} ${styles.stateCard}`} data-testid="compare-live-empty">
                  <FileBarChart2 size={24} aria-hidden="true" />
                  <h2 className={styles.stateTitle}>No live profiling session available to compare</h2>
                  <p className={styles.stateBody}>
                    Start a session in the Profiler workspace to compare a live capture against your saved
                    baseline, or choose another saved report for the{' '}
                    {compareAfter === 'live' ? 'After' : 'Before'} slot.
                  </p>
                  <div className={styles.stateActions}>
                    {onOpenProfiler && (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        onClick={onOpenProfiler}
                      >
                        Open Profiler
                      </button>
                    )}
                    {savedReports.length >= 2 && (
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => {
                          handleSelectCompareBefore(savedReports[1]!.id);
                          handleSelectCompareAfter(savedReports[0]!.id);
                        }}
                      >
                        Compare Latest Two Saved Reports
                      </button>
                    )}
                  </div>
                </section>
              )}

              {compareError && (
                <section className={`${styles.card} ${styles.stateCard}`} role="alert">
                  <h2 className={styles.stateTitle}>Could not load snapshots for comparison</h2>
                  <p className={styles.stateBody}>
                    {compareError ||
                      (isOnline
                        ? 'One or both selected snapshots could not be read.'
                        : 'Dashboard is offline — waiting for the local Lionscope server.')}
                  </p>
                  <div className={styles.stateActions}>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => {
                        readyCompareKeysRef.current = { before: null, after: null };
                        setBeforeFetch(null);
                        setAfterFetch(null);
                        setRefreshTick((t) => t + 1);
                      }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => handleWorkspaceModeChange('single')}
                    >
                      Back to Single Report
                    </button>
                  </div>
                </section>
              )}

              {compareReady && activeBefore?.snapshot && activeAfter?.snapshot && (
                <ReportCompareView
                  before={activeBefore.snapshot}
                  after={activeAfter.snapshot}
                  portalContainer={portalContainer}
                />
              )}
            </>
          )}

          {/* ===================== SINGLE REPORT MODE ===================== */}
          {workspaceMode === 'single' && (
            <>
              {/* Ongoing-session notice */}
              {snapshot?.ongoingAtCapture && isLiveMode && (
                <div className={`${styles.noticeStrip} ${styles.noticeWarning}`} role="status">
                  <span className={styles.noticeLead}>
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      Session is still recording — metrics reflect a point-in-time snapshot. Click{' '}
                      <strong>Refresh</strong> for newer samples or <strong>Save Snapshot</strong> to freeze
                      this brief.
                    </span>
                  </span>
                  <button type="button" className={styles.btn} onClick={handleRefreshLive}>
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Refresh</span>
                  </button>
                </div>
              )}

              {/* Truncation / Data Quality Caveats */}
              {snapshot && dataQualityCaveats.length > 0 && (
                <div className={styles.noticeStrip} role="note">
                  <span className={styles.noticeLead}>
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      <strong>Data quality note:</strong> {dataQualityCaveats.join(' ')}
                    </span>
                  </span>
                </div>
              )}

              {/* Loading / Empty / Error States */}
              {loadState === 'loading' && (
                <section className={`${styles.card} ${styles.stateCard}`} role="status" aria-live="polite">
                  <h2 className={styles.stateTitle}>Building profiling report…</h2>
                  <p className={styles.stateBody}>
                    Aggregating frame timings, screen visits, spans, and library attribution.
                  </p>
                </section>
              )}

              {loadState === 'empty' && (
                <section className={`${styles.card} ${styles.stateCard}`} data-testid="report-empty-state">
                  <FileBarChart2 size={24} aria-hidden="true" />
                  <h2 className={styles.stateTitle}>No profiling session captured yet</h2>
                  <p className={styles.stateBody}>
                    Start a session in the Profiler workspace to generate a live brief, open one of your{' '}
                    {savedReports.length > 0 ? `${savedReports.length} saved reports` : 'saved reports'}, or
                    import an exported <code>.lionscope-report.json</code> file.
                  </p>
                  <div className={styles.stateActions}>
                    {onOpenProfiler && (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        onClick={onOpenProfiler}
                      >
                        Open Profiler
                      </button>
                    )}
                    {savedReports.length > 0 && (
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => handleSelectSource(savedReports[0]!.id)}
                      >
                        Open Latest Saved Report
                      </button>
                    )}
                  </div>
                </section>
              )}

              {loadState === 'error' && (
                <section className={`${styles.card} ${styles.stateCard}`} role="alert">
                  <h2 className={styles.stateTitle}>Could not load profiling report</h2>
                  <p className={styles.stateBody}>
                    {loadError ??
                      (isOnline
                        ? 'The server could not build or read the requested report.'
                        : 'Dashboard is offline — waiting for the local Lionscope server.')}
                  </p>
                  <div className={styles.stateActions}>
                    <button type="button" className={styles.btn} onClick={handleRefreshLive}>
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                    {!isLiveMode && (
                      <button type="button" className={styles.btn} onClick={() => handleSelectSource('live')}>
                        Switch to Live Session
                      </button>
                    )}
                  </div>
                </section>
              )}

              {/* Populated Single-Session Report */}
              {loadState === 'ready' && snapshot && verdict && attribution && flameSelection && evidence && (
                <>
                  <ExecutiveBriefSection
                    scopeSubtitle={scopeSubtitle}
                    verdict={verdict}
                    kpis={kpis}
                    bottlenecks={bottlenecks}
                    hasVisits={snapshot.visits.length > 0}
                    portalContainer={portalContainer}
                    onJumpToBottleneck={handleJumpToBottleneck}
                  />

                  <AttributionAndScorecard
                    attribution={attribution}
                    attrFilter={attrFilter}
                    onAttrFilterChange={setAttrFilter}
                    scorecardRows={snapshot.aggregates.byScreen}
                    selectedScreenKey={selectedScreenKey}
                    onSelectScreen={handleSelectScreenFromScorecard}
                  />

                  <ReportFlameSection
                    sectionRef={flameSectionRef}
                    snapshot={snapshot}
                    activeVisit={flameSelection.activeVisit}
                    matchingVisits={flameSelection.matchingVisits}
                    flameViewKey={flameViewKey}
                    initialFlameMode={flameMode}
                    isOfflineSnapshot={!isLiveMode}
                    onSelectVisitId={setPreferredVisitId}
                    onInspectHttp={handleInspectHttp}
                  />

                  <section
                    ref={evidenceSectionRef}
                    className={`${styles.card} ${styles.section}`}
                    aria-label="Session Timeline and Supporting Evidence"
                  >
                    <SessionOverviewCharts snapshot={snapshot} effectiveTheme={effectiveTheme} />
                    <EvidenceSection
                      evidence={evidence}
                      activeTab={evidenceTab}
                      onTabChange={setEvidenceTab}
                      highlightedNetworkRowId={highlightedNetworkRowId}
                    />
                  </section>

                  <footer className={styles.footerNote}>
                    <span>
                      Lionscope Profiling Report (<code>?view=report</code>) · Saved snapshots exclude raw
                      logcat and HTTP bodies by default
                    </span>
                    <span className={styles.mono}>
                      Schema v{snapshot.schemaVersion}
                      {snapshot.privacy.httpRedacted ? ' · URLs redacted' : ''}
                    </span>
                  </footer>
                </>
              )}
            </>
          )}
        </div>

        {/* Dedicated portal mount inside `.report-root` so Base UI Popups inherit Editorial tokens */}
        <div ref={setPortalContainer} />

        {/* Save / Edit Metadata Dialog */}
        {metaDialog !== null && (
          <ReportMetadataDialog
            key={`${metaDialog}-${snapshot?.id ?? 'live'}`}
            open={true}
            mode={metaDialog}
            initialTitle={snapshot?.title ?? ''}
            initialNotes={snapshot?.notes ?? ''}
            initialTags={snapshot?.tags ?? []}
            busy={mutationBusy}
            error={mutationError}
            portalContainer={portalContainer}
            onOpenChange={(open) => {
              if (!open && !mutationBusy) setMetaDialog(null);
            }}
            onSubmit={handleSaveOrEditSubmit}
          />
        )}

        {/* Delete Confirmation Dialog */}
        {deleteDialogOpen && snapshot && !isLiveMode && (
          <DeleteReportDialog
            open={true}
            reportTitle={snapshot.title}
            busy={mutationBusy}
            error={mutationError}
            portalContainer={portalContainer}
            onOpenChange={(open) => {
              if (!open && !mutationBusy) setDeleteDialogOpen(false);
            }}
            onConfirm={handleDeleteConfirm}
          />
        )}
      </div>
    </CSPProvider>
  );
}

export default ReportWorkspace;
