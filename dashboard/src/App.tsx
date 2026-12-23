import { Button } from './ui/primitives/index.ts';
import {
  lazy,
  Suspense,
  Activity,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { HttpExchange, SdkOptions } from '@lionscope/protocol/wire';
import { DEFAULT_SDK_OPTIONS, isValidSerial, STALL_THRESHOLDS_MS } from '@lionscope/protocol/wire';
import { exchangesInWindow, summarizeAppStartups } from '@lionscope/protocol/insights';
import { useDashboardState, useServices } from './app/services.ts';
import { DeviceWorkspace } from './components/device/DeviceWorkspace.tsx';
import { DeviceColumn, DeviceToggle } from './components/device/DeviceColumn.tsx';
import { DevicePanel } from './components/device/DevicePanel.tsx';
import { LogcatDrawer } from './components/layout/LogcatDrawer.tsx';
import { LogcatPanel } from './components/logcat/LogcatPanel.tsx';
import { ScreenPanel } from './components/screens/ScreenPanel.tsx';
import { ScreensHub } from './components/screens/ScreensHub.tsx';
import { SpanInspectorPanel } from './components/screens/SpanInspectorPanel.tsx';

import { SavedStatePanel } from './components/savedState/SavedStatePanel.tsx';
import { StartupPanel } from './components/startup/StartupPanel.tsx';
import { StoragePanel } from './components/storage/StoragePanel.tsx';
import { storageSessionKey } from './lib/storage.ts';
import { SidePanel, type SideTab } from './components/side/SidePanel.tsx';
import { InspectorProvider } from './components/inspector/InspectorContext.tsx';
import { LocationContext } from './components/location/LocationContext.tsx';
import { useDeviceLocations } from './hooks/useDeviceLocations.ts';
import { InspectorPanel } from './components/inspector/InspectorPanel.tsx';
import { LayoutsPanel } from './components/layouts/LayoutsPanel.tsx';
import { MockEditor } from './components/network/MockEditor.tsx';
import { NetworkPanel, type NetworkView } from './components/network/NetworkPanel.tsx';
import { StallsPanel } from './components/stalls/StallsPanel.tsx';
import type { Timeline as LiveTimeline } from './components/timeline/Timeline.tsx';
import { StatStrip } from './components/stats/StatStrip.tsx';
import { WindowControls } from './components/stats/WindowControls.tsx';
import { ConnectionBanner, ErrorBanner, SoftwareRendererBanner } from './components/states/Banners.tsx';
import { INFLATE_UPDATE_HINT, RX_UPDATE_HINT } from './components/stalls/StallControls.tsx';
import { EmptyState } from './components/states/EmptyState.tsx';

import { EmulatorActions } from './components/topbar/EmulatorActions.tsx';
import { MocksIndicator } from './components/topbar/MocksIndicator.tsx';
import { TopBar } from './components/topbar/TopBar.tsx';
import { PermissionsMenu } from './components/topbar/PermissionsMenu.tsx';
import { ViewSwitch } from './components/topbar/ViewSwitch.tsx';
import { WirelessDialog } from './components/topbar/WirelessDialog.tsx';
import { useAppList } from './hooks/useAppList.ts';
import { useDeviceColumn } from './hooks/useDeviceColumn.ts';
import { useDeviceTarget } from './hooks/useDeviceTarget.ts';
import { useEmulatorActions } from './hooks/useEmulatorActions.ts';
import { useEscape } from './hooks/useEscape.ts';
import { useHttpDetail } from './hooks/useHttpDetail.ts';
import { useInspector } from './hooks/useInspector.ts';
import { useInspectorFocus } from './hooks/useInspectorFocus.ts';
import { useMockRules } from './hooks/useMockRules.ts';
import { useNow } from './hooks/useNow.ts';
import { useScreenVisits, useVisitSummary, useVisitTimeline } from './hooks/useScreenVisits.ts';
import { useSystemTraceCapture } from './hooks/useSystemTraceCapture.ts';
import { useSdkOptions } from './hooks/useSdkOptions.ts';
import { useReportsTheme } from './ui/lib/theme.ts';
import { isPlainClick, liveHref, navigate, useDashboardUrl, useViewMode } from './hooks/useViewMode.ts';
import { useWirelessActions } from './hooks/useWirelessActions.ts';
import type { ViewMode } from './lib/viewMode.ts';
import { serialUnavailableReason } from './lib/devices.ts';
import { emulatorLabel, isSoftwareRendered } from './lib/emulators.ts';
import { inflatesInWindow, inflateByScreen, latestViewTrees } from './lib/layouts.ts';
import { mocksIndicator } from './lib/network.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  httpSummaryToExchange,
  type TimelineFilters,
  type VisitHttpSummary,
} from './lib/screenVisits.ts';
import { aggregateScreens, withLayoutStats, withStallCounts } from './lib/screenStats.ts';
import { countEventsInWindow, findFeedItem, stallsByScreen } from './lib/stalls.ts';
import { aggregateFrames, computeStats } from './lib/stats.ts';
import { isProtocolMismatch } from './lib/store.ts';
import {
  captureView,
  hasSeries,
  isLayoutCapable,
  isSavedStateCapable,
  isNetworkCapable,
  isRxCapable,
  isSessionActive,
  isStallCapable,
  isStartupCapable,
  isTimelineCapable,
  layoutsEmptyState,
  networkEmptyState,
  networkLinkState,
  screensEmptyState,
  sdkOptionsBlocker,
  stallsEmptyState,
  startHint as startHintFor,
  timelineNotice,
  timelineState,
  type PausedView,
} from './lib/viewState.ts';
import { CaptureTools } from './components/performance/CaptureTools.tsx';
import { Crashes } from './components/performance/Crashes.tsx';
import { Heap } from './components/performance/Heap.tsx';
import { crashSchema, heapSchema, useResource } from './components/performance/api.ts';
import './styles/app.css';
import './components/performance/performance.css';

const DEFAULT_WINDOW_MS = 5 * 60_000;

/** Marks a start/stop request until the server answers with `session` or `error`. */
interface PendingRequest {
  sessionSeq: number;
  errorSeq: number;
}

const OFFLINE_OPTIONS_HINT = 'Offline — waiting for the server.';

/**
 * Holds its children's last render while `isFrozen`: inside a hidden `<Activity>` the charts would otherwise
 * still re-render (at low priority) on every clock tick with nothing on screen. Thawing renders the latest.
 */
const Frozen = memo(
  function Frozen({ children }: { isFrozen: boolean; children: ReactNode }) {
    return children;
  },
  (_prev, next) => next.isFrozen,
);

function isStallThreshold(value: number): boolean {
  return (STALL_THRESHOLDS_MS as readonly number[]).includes(value);
}

const LazyTimeline = lazy(() =>
  import('./components/timeline/Timeline.tsx').then((module) => ({ default: module.Timeline })),
);
const VisitTimelineCanvas = lazy(() =>
  import('./components/screens/VisitTimelineCanvas.tsx').then((module) => ({
    default: module.VisitTimelineCanvas,
  })),
);
const ApkAnalyzerPage = lazy(() => import('./artifacts/ApkAnalyzerPage.tsx'));
const Reports = lazy(() =>
  import('./reports/ReportsApp.tsx').then((module) => ({ default: module.EmbeddedReports })),
);
export function App({ Timeline = LazyTimeline }: { Timeline?: typeof LazyTimeline | typeof LiveTimeline }) {
  const { store, send, probeTs, cursorX } = useServices();
  const state = useDashboardState();
  const [chosenPackage, setChosenPackage] = useState<string | null>(null);
  const [windowMs, setWindowMs] = useState(DEFAULT_WINDOW_MS);
  const [paused, setPaused] = useState<PausedView | null>(null);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [selectedScreen, setSelectedScreen] = useState<string | null>(null);
  const [sideTab, setSideTab] = useState<SideTab>('screens');
  const [selectedStall, setSelectedStall] = useState<string | null>(null);
  const [selectedHttp, setSelectedHttp] = useState<number | null>(null);
  const [networkView, setNetworkView] = useState<NetworkView>('requests');
  const [selectedVisitId, setSelectedVisitId] = useState<number | null>(null);
  const [isVisitTimelineOpen, setIsVisitTimelineOpen] = useState(false);
  const [timelineFilters, setTimelineFilters] = useState<TimelineFilters>(DEFAULT_TIMELINE_FILTERS);
  const [selectedSpanId, setSelectedSpanId] = useState<number | null>(null);
  const [visitFallbackHttp, setVisitFallbackHttp] = useState<HttpExchange | null>(null);
  const [networkDetailOrigin, setNetworkDetailOrigin] = useState<
    'visit_summary' | 'visit_timeline' | 'lane' | null
  >(null);
  const pendingFocusSpanRef = useRef<number | null>(null);
  const prevNonNetworkTabRef = useRef<SideTab>('screens');
  const httpReturnFocusRef = useRef<
    { kind: 'summary_http'; httpId: number } | { kind: 'timeline_span'; spanId: number | null } | null
  >(null);
  const pendingSideFocusRef = useRef<
    | { kind: 'timeline_trigger' }
    | { kind: 'visit_row'; visitId: number }
    | { kind: 'summary_http'; httpId: number }
    | null
  >(null);
  const timelineTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusVisitRowRef = useRef<((visitId: number) => void) | null>(null);
  const focusSummaryHttpRef = useRef<((httpId: number) => void) | null>(null);
  const [wirelessDialogId, setWirelessDialogId] = useState<number | null>(null);
  const nextWirelessDialogIdRef = useRef(1);
  const [selectionVersion, setSelectionVersion] = useState(0);
  // Same request, read synchronously: two clicks in one task both run before React re-renders.
  const inFlight = useRef<PendingRequest | null>(null);
  // The 1-minute window moves ~15 px/s, so it ticks faster to stay smooth.
  const now = useNow(windowMs <= 60_000 ? 250 : 1000);
  const chartsRef = useRef<HTMLDivElement>(null);
  const [viewMode, setViewMode] = useViewMode();
  const theme = useReportsTheme();
  const url = useDashboardUrl();
  const reports = /^\/reports(\/|$)/.test(url.pathname);
  const artifacts = url.pathname === '/artifacts/analyze';
  const live = !reports && !artifacts;
  const [visitedLive, setVisitedLive] = useState(live);
  if (live && !visitedLive) setVisitedLive(true);
  const deviceColumn = useDeviceColumn(
    viewMode === 'inspect' || viewMode === 'device',
    viewMode === 'network' || viewMode === 'storage' ? viewMode : null,
  );

  const isOpen = state.connection.status === 'open';
  const isActive = isSessionActive(state);
  const selection = useDeviceTarget({
    devices: state.devices,
    emulators: state.emulators,
    sessionSerial: state.session.serial,
    isSessionActive: isActive,
  });
  const { serial, emulator } = selection.target;
  const inspectorSerial = emulator !== null ? emulator.serial : serial;
  const inspector = useInspector({
    state,
    send,
    serial: inspectorSerial,
    canInspect: isOpen && inspectorSerial !== null && isValidSerial(inspectorSerial),
  });
  useInspectorFocus({
    send,
    isInspectorShown: viewMode === 'inspect',
    serial: inspector.canInspect ? inspectorSerial : null,
    isOpen,
  });
  const chooseSerialRef = useRef(selection.chooseSerial);
  useEffect(() => {
    chooseSerialRef.current = selection.chooseSerial;
  }, [selection.chooseSerial]);
  const changeSerial = useCallback((next: string) => {
    chooseSerialRef.current(next);
    setChosenPackage(null);
    setSelectionVersion((v) => v + 1);
  }, []);
  const openWireless = useCallback(() => setWirelessDialogId(nextWirelessDialogIdRef.current++), []);
  const closeWireless = useCallback(() => setWirelessDialogId(null), []);
  const consumeQrPayload = useCallback(
    (sessionId?: string) => store.dispatch({ kind: 'clearQrPayload', ...(sessionId ? { sessionId } : {}) }),
    [store],
  );
  const emulatorActions = useEmulatorActions({ send, emulators: state.emulators, errorSeq: state.errorSeq });
  const wirelessActions = useWirelessActions({
    send,
    answers: state.wirelessAnswers,
    qrPairing: state.qrPairing,
    isOpen,
    currentSerial: serial,
    selectionVersion,
    activeDialogId: wirelessDialogId,
    onConsumeQrPayload: consumeQrPayload,
    onLateConnected: changeSerial,
  });
  // Shutting it down stops this session first (the server does; the confirmation says so).
  const isInSession = isActive && emulator !== null && emulator.serial === state.session.serial;
  const deviceReason = serial === null || isActive ? null : serialUnavailableReason(state.devices, serial);
  const packageName = isActive ? state.session.packageName : (chosenPackage ?? state.session.packageName);
  const apps = state.apps !== null && state.apps.serial === serial ? state.apps.apps : null;
  const isPending =
    isOpen &&
    pending !== null &&
    pending.sessionSeq === state.sessionSeq &&
    pending.errorSeq === state.errorSeq;
  const canRequestApps = isOpen && serial !== null && deviceReason === null && isValidSerial(serial);

  const refreshAppsOnOpen = useAppList(send, serial, canRequestApps);

  const startHint = startHintFor({ isOpen, serial, emulator, deviceReason, packageName });
  const canStart = startHint === null && !isActive && !isPending;

  const isRequestInFlight = () =>
    inFlight.current !== null &&
    inFlight.current.sessionSeq === state.sessionSeq &&
    inFlight.current.errorSeq === state.errorSeq;

  const markPending = () => {
    const request = { sessionSeq: state.sessionSeq, errorSeq: state.errorSeq };
    inFlight.current = request;
    setPending(request);
  };

  const start = () => {
    if (!canStart || isRequestInFlight() || serial === null || packageName === null) return;
    if (send({ type: 'startSession', serial, packageName })) {
      // Pin the device: if it later drops, Start explains why instead of switching phones.
      selection.chooseSerial(serial);
      markPending();
    }
  };

  const stop = () => {
    if (isPending || isRequestInFlight() || !isOpen) return;
    if (send({ type: 'stopSession' })) markPending();
  };

  const changeAvd = (avdName: string) => {
    selection.chooseAvd(avdName);
    setChosenPackage(null);
    setSelectionVersion((v) => v + 1);
  };

  const dismissError = useCallback((id: number) => store.dispatch({ kind: 'dismissError', id }), [store]);

  const pause = () => setPaused(captureView(state, Date.now()));

  // Selecting a screen never switches the side panel's tab; "View in Screens" does.
  const viewScreens = useCallback(() => setSideTab('screens'), []);
  const viewStalls = useCallback(() => setSideTab('stalls'), []);
  const viewLayouts = useCallback(() => setSideTab('layouts'), []);
  const { isActive: isInspecting, toggle: toggleInspect, exit: exitInspect } = inspector;
  // Pressing Inspect also brings its tree forward (from the Device view, the Inspector view);
  // Esc leaves inspect mode before anything else.
  // The Device view is for watching the live screen: leaving for it ends inspect mode.
  const changeView = useCallback(
    (next: ViewMode) => {
      if (next === 'device') exitInspect();
      setViewMode(next);
    },
    [exitInspect, setViewMode],
  );
  const toggleInspector = useCallback(() => {
    if (!isInspecting) {
      setViewMode('inspect');
    }
    toggleInspect();
  }, [isInspecting, toggleInspect, setViewMode]);
  useEscape(live && isInspecting, exitInspect);
  const inspectorValue = useMemo(
    () => ({ ...inspector, toggle: toggleInspector }),
    [inspector, toggleInspector],
  );
  const selectStall = useCallback((key: string) => {
    setSelectedStall(key);
    setSideTab('stalls');
  }, []);
  // A click on the Network lane opens the call in the Network tab; the top bar's mocks pill opens its rules.
  const selectHttp = useCallback(
    (id: number) => {
      if (sideTab !== 'network') prevNonNetworkTabRef.current = sideTab;
      setVisitFallbackHttp(null);
      setNetworkDetailOrigin('lane');
      httpReturnFocusRef.current = null;
      setIsVisitTimelineOpen(false);
      setSelectedHttp(id);
      setNetworkView('requests');
      setSideTab('network');
    },
    [sideTab],
  );
  const viewNetwork = useCallback(() => {
    if (sideTab !== 'network') prevNonNetworkTabRef.current = sideTab;
    setVisitFallbackHttp(null);
    setNetworkDetailOrigin('lane');
    httpReturnFocusRef.current = null;
    setSideTab('network');
  }, [sideTab]);
  const openMocks = useCallback(() => {
    setIsVisitTimelineOpen(false);
    changeView('network');
    setNetworkView('mocks');
  }, [changeView]);
  const closeVisitTimeline = useCallback(() => {
    pendingSideFocusRef.current = { kind: 'timeline_trigger' };
    pendingFocusSpanRef.current = null;
    setIsVisitTimelineOpen(false);
  }, []);
  const openVisitTimeline = useCallback(() => {
    if (selectedVisitId === null) return;
    setNetworkDetailOrigin((origin) =>
      origin === 'visit_summary' || origin === 'visit_timeline' ? null : origin,
    );
    setSideTab('screens');
    setIsVisitTimelineOpen(true);
  }, [selectedVisitId]);
  const selectVisit = useCallback((visitId: number | null) => {
    setSelectedVisitId(visitId);
    setSelectedSpanId(null);
    pendingFocusSpanRef.current = null;
    if (visitId === null) {
      setIsVisitTimelineOpen(false);
      setNetworkDetailOrigin((origin) =>
        origin === 'visit_summary' || origin === 'visit_timeline' ? null : origin,
      );
      httpReturnFocusRef.current = null;
    }
  }, []);

  const sdk = state.session.sdk;
  // Servers older than 0.4.0 send options without `inflateTracking`, older than 0.9.0 without `rxTracking`, older
  // than 0.12.0 without `savedStateTracking`: the defaults read them as on.
  const serverOptions = sdk?.options;
  const sdkOptions = useMemo<SdkOptions>(
    () => (serverOptions === undefined ? DEFAULT_SDK_OPTIONS : { ...DEFAULT_SDK_OPTIONS, ...serverOptions }),
    [serverOptions],
  );
  const optionsControl = useSdkOptions({
    send,
    options: sdkOptions,
    sessionSeq: state.sessionSeq,
    errorSeq: state.errorSeq,
    isOpen,
  });
  const optionsBlocker = isOpen ? sdkOptionsBlocker(isActive, sdk) : OFFLINE_OPTIONS_HINT;
  const changeOptions = (patch: Partial<SdkOptions>) => {
    if (optionsBlocker !== null) return;
    if (patch.stallThresholdMs !== undefined && !isStallThreshold(patch.stallThresholdMs)) return;
    optionsControl.change(patch);
  };

  const isSdkConnected = isActive && state.session.sdk?.connected === true;
  const frameAggregate = useMemo(() => aggregateFrames(state.frames), [state.frames]);
  const stats = useMemo(
    () =>
      computeStats(
        { cpu: state.cpu, memory: state.memory, frames: state.frames },
        now,
        frameAggregate,
        isSdkConnected,
      ),
    [state.cpu, state.memory, state.frames, now, frameAggregate, isSdkConnected],
  );

  // The window follows the clock only while a session is live; once stopped, errored or
  // disconnected it stays on the last sample so the recording doesn't scroll away.
  const isLive = isActive && isOpen;
  const endTs = paused?.at ?? (isLive || state.latestTs === 0 ? now : state.latestTs);
  const series = paused ?? state;
  const startTs = endTs - windowMs;
  const isV16Sdk = isTimelineCapable(sdk);
  const sessionKey = storageSessionKey(state.session);
  const prevSessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      setSelectedVisitId(null);
      setIsVisitTimelineOpen(false);
      setSelectedSpanId(null);
      pendingFocusSpanRef.current = null;
      setNetworkDetailOrigin(null);
      httpReturnFocusRef.current = null;
      pendingSideFocusRef.current = null;
      setVisitFallbackHttp(null);
    }
  }, [sessionKey]);
  const visitsRefreshKey = `${state.screens.length}:${state.screensResyncSeq}:${state.permissions?.storageRead ?? ''}`;
  const visitsEnabled =
    live &&
    isOpen &&
    viewMode === 'profile' &&
    (isV16Sdk || state.screens.length > 0 || selectedVisitId !== null);
  const visitsState = useScreenVisits({
    enabled: visitsEnabled,
    windowMs,
    sessionKey,
    refreshKey: visitsRefreshKey,
    isLive: isLive && paused === null && !isVisitTimelineOpen,
  });
  const visitSummaryState = useVisitSummary({
    visitId: selectedVisitId,
    enabled: live && isOpen && viewMode === 'profile' && selectedVisitId !== null,
    refreshKey: `${sessionKey}:${visitsRefreshKey}`,
  });
  const visitTimelineState = useVisitTimeline({
    visitId: selectedVisitId,
    enabled: live && isOpen && viewMode === 'profile' && isVisitTimelineOpen && selectedVisitId !== null,
    filters: timelineFilters,
  });
  const handlePerfettoCaptured = useCallback(() => {
    visitsState.reload();
    visitSummaryState.reload();
    visitTimelineState.reload();
  }, [visitsState, visitSummaryState, visitTimelineState]);
  const systemTraceCapture = useSystemTraceCapture({ onCaptured: handlePerfettoCaptured });
  const deviceApiLevel = sdk?.apiLevel ?? null;
  const canCaptureTrace = isActive && isOpen;
  const performanceVisible = live && viewMode === 'profile';
  const target =
    canCaptureTrace && state.session.serial && state.session.packageName
      ? { serial: state.session.serial, packageName: state.session.packageName }
      : null;
  const heap = useResource(
    performanceVisible && (sideTab === 'heap' || (target && deviceApiLevel === null))
      ? '/api/heap-dumps'
      : null,
    heapSchema,
    sessionKey,
  );
  const crashes = useResource(
    performanceVisible && (sideTab === 'crashes' || state.session.startedAt !== null)
      ? sideTab === 'crashes'
        ? '/api/crashes'
        : '/api/crashes?count'
      : null,
    crashSchema,
    sessionKey,
    isLive ? 4000 : 0,
  );
  const inspectHttpFromVisit = useCallback(
    (http: VisitHttpSummary) => {
      const fromTimeline = isVisitTimelineOpen;
      setVisitFallbackHttp(httpSummaryToExchange(http, endTs));
      setSelectedHttp(http.id);
      setNetworkView('requests');
      setNetworkDetailOrigin(fromTimeline ? 'visit_timeline' : 'visit_summary');
      httpReturnFocusRef.current = fromTimeline
        ? { kind: 'timeline_span', spanId: selectedSpanId }
        : { kind: 'summary_http', httpId: http.id };
      setIsVisitTimelineOpen(false);
      setSideTab('network');
    },
    [endTs, isVisitTimelineOpen, selectedSpanId],
  );
  const openHttpInNetwork = useCallback(
    (http: VisitHttpSummary) => {
      setVisitFallbackHttp(httpSummaryToExchange(http, endTs));
      setSelectedHttp(http.id);
      setNetworkView('requests');
      setNetworkDetailOrigin(null);
      httpReturnFocusRef.current = null;
      setIsVisitTimelineOpen(false);
      changeView('network');
    },
    [endTs, changeView],
  );
  const handleSelectHttpInPanel = useCallback(
    (id: number | null) => {
      setSelectedHttp(id);
      if (id === null || id !== visitFallbackHttp?.id) {
        setVisitFallbackHttp(null);
      }
      if (id === null) {
        setNetworkDetailOrigin((origin) =>
          origin === 'visit_summary' || origin === 'visit_timeline' ? null : origin,
        );
        httpReturnFocusRef.current = null;
      }
    },
    [visitFallbackHttp],
  );
  const closeContextualNetwork = useCallback(() => {
    const returnTarget = httpReturnFocusRef.current;
    const reopenTimeline = networkDetailOrigin === 'visit_timeline' && selectedVisitId !== null;
    httpReturnFocusRef.current = null;
    setSelectedHttp(null);
    setVisitFallbackHttp(null);
    setNetworkDetailOrigin(null);
    setSideTab('screens');
    if (reopenTimeline) {
      if (returnTarget?.kind === 'timeline_span' && returnTarget.spanId !== null) {
        pendingFocusSpanRef.current = returnTarget.spanId;
      }
      setIsVisitTimelineOpen(true);
    } else if (returnTarget?.kind === 'summary_http') {
      pendingSideFocusRef.current = { kind: 'summary_http', httpId: returnTarget.httpId };
    }
  }, [networkDetailOrigin, selectedVisitId]);
  const closeLaneNetworkPanel = useCallback(() => {
    httpReturnFocusRef.current = null;
    setSelectedHttp(null);
    setVisitFallbackHttp(null);
    setNetworkDetailOrigin(null);
    setSideTab(prevNonNetworkTabRef.current === 'network' ? 'screens' : prevNonNetworkTabRef.current);
  }, []);
  const selectedVisitIndex =
    selectedVisitId === null ? -1 : visitsState.visits.findIndex((v) => v.id === selectedVisitId);
  const selectedVisitItem = selectedVisitIndex >= 0 ? (visitsState.visits[selectedVisitIndex] ?? null) : null;
  const stepVisit = useCallback(
    (delta: -1 | 1) => {
      if (selectedVisitIndex < 0) return;
      const target = visitsState.visits[selectedVisitIndex + delta];
      if (target) selectVisit(target.id);
    },
    [selectedVisitIndex, visitsState.visits, selectVisit],
  );
  const showWideTimeline = viewMode === 'profile' && isVisitTimelineOpen && selectedVisitId !== null;
  const screenRows = useMemo(
    () =>
      withLayoutStats(
        withStallCounts(
          aggregateScreens(series.breakdown, startTs, endTs),
          stallsByScreen(series.stalls, startTs, endTs),
        ),
        inflateByScreen(series.inflates, startTs, endTs),
        latestViewTrees(series.viewTrees, endTs),
      ),
    [series.breakdown, series.stalls, series.inflates, series.viewTrees, startTs, endTs],
  );
  const startupTabCount = useMemo(
    () => summarizeAppStartups(state.appStartups).runs.length,
    [state.appStartups],
  );
  const hasStallData = series.stalls.length > 0 || series.strictMode.length > 0;
  const isStallDetailOpen =
    sideTab === 'stalls' &&
    selectedStall !== null &&
    findFeedItem(series.stalls, series.strictMode, selectedStall) !== null;
  // Keep fallback exchange scoped strictly to the currently selected HTTP request so it never
  // lingers as a phantom row in Network lists, counts, or empty-state checks once deselected.
  const activeVisitFallbackHttp =
    visitFallbackHttp !== null && selectedHttp === visitFallbackHttp.id ? visitFallbackHttp : null;
  const selectedExchange = useMemo(
    () =>
      selectedHttp === null
        ? null
        : (series.http.find((e) => e.id === selectedHttp) ?? activeVisitFallbackHttp),
    [series.http, selectedHttp, activeVisitFallbackHttp],
  );
  const networkExchanges = useMemo(
    () =>
      activeVisitFallbackHttp !== null && !series.http.some((e) => e.id === activeVisitFallbackHttp.id)
        ? [...series.http, activeVisitFallbackHttp]
        : series.http,
    [series.http, activeVisitFallbackHttp],
  );
  const isContextualVisitNetwork =
    viewMode === 'profile' &&
    sideTab === 'network' &&
    (networkDetailOrigin === 'visit_summary' || networkDetailOrigin === 'visit_timeline') &&
    selectedVisitId !== null;
  const isNetworkDetailOpen =
    (viewMode === 'network' || (viewMode === 'profile' && sideTab === 'network')) &&
    networkView === 'requests' &&
    selectedExchange !== null;
  const isVisitSummaryOpen =
    viewMode === 'profile' && sideTab === 'screens' && !isVisitTimelineOpen && selectedVisitId !== null;
  // Restore keyboard focus after closing Wide Timeline, Visit Summary, or contextual Visit HTTP detail.
  useEffect(() => {
    const pendingFocus = pendingSideFocusRef.current;
    if (!pendingFocus || viewMode !== 'profile' || showWideTimeline || sideTab !== 'screens') return;
    if (pendingFocus.kind === 'timeline_trigger' && selectedVisitId !== null) {
      pendingSideFocusRef.current = null;
      timelineTriggerRef.current?.focus();
    } else if (pendingFocus.kind === 'visit_row' && selectedVisitId === null) {
      pendingSideFocusRef.current = null;
      focusVisitRowRef.current?.(pendingFocus.visitId);
    } else if (pendingFocus.kind === 'summary_http' && selectedVisitId !== null) {
      pendingSideFocusRef.current = null;
      focusSummaryHttpRef.current?.(pendingFocus.httpId);
    }
  }, [viewMode, showWideTimeline, sideTab, selectedVisitId]);
  // One Escape, one layer: stall/request detail closes first, then Wide Timeline, then Visit Summary, then screen filter.
  const handleEscape = () => {
    if (isStallDetailOpen) setSelectedStall(null);
    else if (isNetworkDetailOpen) {
      if (isContextualVisitNetwork) {
        closeContextualNetwork();
      } else {
        setSelectedHttp(null);
        setVisitFallbackHttp(null);
      }
    } else if (showWideTimeline) {
      closeVisitTimeline();
    } else if (isVisitSummaryOpen) {
      const prevId = selectedVisitId;
      if (prevId !== null) pendingSideFocusRef.current = { kind: 'visit_row', visitId: prevId };
      selectVisit(null);
    } else setSelectedScreen(null);
  };
  useEscape(
    live &&
      (isStallDetailOpen ||
        isNetworkDetailOpen ||
        showWideTimeline ||
        isVisitSummaryOpen ||
        selectedScreen !== null),
    handleEscape,
  );
  const hasInflateData = series.inflates.length > 0;
  const showMainThread = (isActive && isStallCapable(sdk)) || hasStallData || hasInflateData;
  const showLayouts = (isActive && isLayoutCapable(sdk)) || hasInflateData || series.viewTrees.length > 0;
  const layoutTabCount = useMemo(
    () =>
      new Set(inflatesInWindow(series.inflates, startTs, endTs, false).map((s) => s.layout ?? s.label)).size,
    [series.inflates, startTs, endTs],
  );
  const layoutsEmpty = layoutsEmptyState({
    hasItems: inflatesInWindow(series.inflates, startTs, endTs).length > 0,
    hasAnyData: hasInflateData,
    isSessionActive: isActive,
    sdk,
    sdkLinkError: state.sdkLinkError,
    isTrackingOn: sdkOptions.inflateTracking,
  });
  const inflateBlocker = optionsBlocker === null && !isLayoutCapable(sdk) ? INFLATE_UPDATE_HINT : null;
  const rxBlocker = optionsBlocker === null && !isRxCapable(sdk) ? RX_UPDATE_HINT : null;
  const stallTabCount = countEventsInWindow(series.stalls, series.strictMode, startTs, endTs);
  const stallsEmpty = stallsEmptyState({
    hasItems: stallTabCount > 0,
    hasAnyData: hasStallData,
    isSessionActive: isActive,
    sdk,
    sdkLinkError: state.sdkLinkError,
    thresholdMs: sdkOptions.stallThresholdMs,
  });
  const httpDetail = useHttpDetail({ send, summary: selectedExchange, answer: state.httpDetail, isOpen });
  const mockRules = useMockRules({
    send,
    mocks: state.networkMocks,
    mockError: state.mockError,
    isOpen,
    isSessionActive: isActive,
  });
  const mocksState = mocksIndicator(state.networkMocks, isActive, networkLinkState(sdk));
  const savedStatesInWindow = useMemo(
    () => state.savedStates.filter((sample) => sample.ts >= startTs && sample.ts <= endTs),
    [state.savedStates, startTs, endTs],
  );
  const stateTabCount = savedStatesInWindow.length + state.transactionFailures.length;
  const networkTabCount = useMemo(
    () => exchangesInWindow(networkExchanges, startTs, endTs, endTs).length,
    [networkExchanges, startTs, endTs],
  );
  const showNetwork = (isActive && isNetworkCapable(sdk)) || networkExchanges.length > 0;
  const networkEmpty =
    selectedExchange !== null
      ? null
      : networkEmptyState({
          hasItems: networkTabCount > 0,
          hasAnyData: networkExchanges.length > 0,
          isSessionActive: isActive,
          sdk,
          sdkLinkError: state.sdkLinkError,
        });
  const showScreens = isSdkConnected || series.screens.length > 0;
  const showBreakdown = isSdkConnected || series.breakdown.length > 0;
  const screensEmpty = screensEmptyState({
    hasRows: screenRows.length > 0,
    hasAnyBreakdown: series.breakdown.length > 0,
    isSdkConnected,
    sdk: isActive ? state.session.sdk : undefined,
    sdkLinkError: state.sdkLinkError,
  });

  const locations = useDeviceLocations({
    send,
    locations: state.locations,
    locationError: state.locationError,
    isOpen,
  });
  const view = timelineState(state);
  const showData = hasSeries(state);
  const notice = showData ? timelineNotice(view) : null;
  const overlay =
    view.kind !== 'ready' && !showData ? (
      <div className="timeline-overlay">
        <EmptyState state={view} />
      </div>
    ) : null;

  const annotationScope =
    live && viewMode === 'inspect' && inspector.isActive && isOpen && state.permissions?.deviceControl
      ? JSON.stringify([inspectorSerial, inspector.snapshot?.id, packageName])
      : null;
  return (
    <InspectorProvider value={inspectorValue} scope={annotationScope}>
      <LocationContext.Provider value={locations}>
        <div className="app">
          <TopBar
            permissionsAction={<PermissionsMenu permissions={state.permissions} isOnline={isOpen} />}
            connection={state.connection.status}
            serverVersion={state.server?.serverVersion ?? null}
            devices={state.devices}
            emulators={state.emulators}
            serial={serial}
            emulator={emulator}
            onSerialChange={changeSerial}
            onAvdChange={changeAvd}
            emulatorActions={
              <EmulatorActions
                emulator={emulator}
                pending={emulatorActions.pending}
                isOffline={!isOpen}
                isInSession={isInSession}
                onBoot={emulatorActions.boot}
                onShutdown={emulatorActions.shutdown}
              />
            }
            deviceToggle={
              live &&
              deviceColumn.mode === 'overlay' && (
                <DeviceToggle isOpen={deviceColumn.isOpen} onOpenChange={deviceColumn.setOpen} />
              )
            }
            viewSwitch={null}
            theme={theme}
            deviceControl={!!state.permissions?.deviceControl}
            androidCli={state.androidCli}
            mocksIndicator={mocksState && <MocksIndicator indicator={mocksState} onOpen={openMocks} />}
            onRefreshDevices={() => send({ type: 'refreshDevices' })}
            onOpenWireless={openWireless}
            onDisconnectWireless={(targetSerial) => void wirelessActions.disconnect(targetSerial)}
            isDisconnectingWireless={serial !== null && wirelessActions.disconnectingSerial === serial}
            onSwitchToWifi={(usbSerial) => {
              void wirelessActions.enableTcpip(usbSerial);
            }}
            isSwitchingToWifi={
              serial !== null &&
              (wirelessActions.handoffSerial === serial || wirelessActions.provisionalTcpipSerial === serial)
            }
            pendingPublicTcpip={wirelessActions.pendingPublicTcpip}
            onConfirmPublicTcpip={(usbSerial, port, confirmationId, target) => {
              void wirelessActions.enableTcpip(usbSerial, port, { confirmationId, target });
            }}
            onCancelPublicTcpip={wirelessActions.clearPendingPublicTcpip}
            apps={apps}
            packageName={packageName}
            onPackageChange={setChosenPackage}
            onRequestApps={refreshAppsOnOpen}
            session={state.session}
            sdkLinkError={state.sdkLinkError}
            isSessionActive={isActive}
            canStart={canStart}
            startHint={startHint}
            isPending={isPending}
            onStart={start}
            onStop={stop}
            now={now}
          />
          <div className="banners">
            <ConnectionBanner
              connection={state.connection}
              hasConnected={state.server !== null}
              now={now}
              protocolMismatch={isProtocolMismatch(state)}
            />
            <ErrorBanner error={state.lastError} onDismiss={dismissError} />
            {wirelessActions.actionError && (
              <ErrorBanner
                error={{ id: -1, message: wirelessActions.actionError }}
                onDismiss={wirelessActions.clearActionError}
              />
            )}
            {wirelessActions.actionNotice && (
              <div className="banner" data-tone="quiet" role="status">
                <span>{wirelessActions.actionNotice}</span>
                <button
                  type="button"
                  className="banner-close"
                  onClick={wirelessActions.clearActionNotice}
                  aria-label="Dismiss notice"
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <path
                      d="m1.5 1.5 7 7m0-7-7 7"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              </div>
            )}
            <SoftwareRendererBanner
              deviceLabel={emulator !== null && isSoftwareRendered(emulator) ? emulatorLabel(emulator) : null}
            />
          </div>
          <div className="app-shell">
            <ViewSwitch
              value={viewMode}
              onChange={changeView}
              session={state.session}
              now={now}
              onStop={stop}
              disabled={isPending || !isOpen}
              permissions={<PermissionsMenu permissions={state.permissions} isOnline={isOpen} />}
              device={state.devices?.find((d) => d.serial === serial)?.model ?? serial}
              app={packageName}
              mocks={mocksState?.count ?? 0}
              cli={state.androidCli}
            />
            {reports && (
              <div
                className="reports-route"
                onClick={(event) => {
                  const anchor = event.target instanceof Element ? event.target.closest('a') : null;
                  if (anchor?.getAttribute('href') === '/' && isPlainClick(event)) {
                    event.preventDefault();
                    navigate(liveHref(viewMode));
                  }
                }}
              >
                <Suspense fallback={<p>Loading reports…</p>}>
                  <Reports theme={theme} />
                </Suspense>
              </div>
            )}
            {artifacts && (
              <main className="artifact-route">
                <Suspense fallback={<p>Loading APK Analyzer…</p>}>
                  <ApkAnalyzerPage cli={state.androidCli} />
                </Suspense>
              </main>
            )}
            {visitedLive && (
              <main
                className="workspace"
                hidden={!live}
                data-device={deviceColumn.mode}
                data-view={viewMode}
                data-analysis={viewMode === 'profile' && !showWideTimeline ? sideTab : undefined}
                data-focus={showWideTimeline ? 'timeline' : undefined}
              >
                {performanceVisible && !showWideTimeline && (
                  <>
                    <CaptureTools
                      key={sessionKey}
                      target={target}
                      api={deviceApiLevel ?? heap.data?.readiness.apiLevel ?? null}
                      cli={state.androidCli?.capabilities}
                      control={systemTraceCapture}
                      onHeap={() => {
                        setSideTab('heap');
                        heap.refresh();
                      }}
                    />
                    {sideTab !== 'heap' && (
                      <StatStrip
                        stats={stats}
                        series={state}
                        now={now}
                        network={isNetworkCapable(sdk) || state.http.length > 0}
                      />
                    )}
                  </>
                )}
                <DeviceColumn
                  mode={deviceColumn.mode}
                  heading={
                    viewMode === 'inspect' && isInspecting
                      ? 'Frozen mirror'
                      : viewMode === 'network'
                        ? 'Device mirror'
                        : 'Device'
                  }
                  isOpen={deviceColumn.isOpen}
                  onOpenChange={deviceColumn.setOpen}
                  subtitle={emulator !== null ? emulatorLabel(emulator) : serial}
                  isPinned={deviceColumn.isPinned}
                >
                  <DevicePanel
                    target={selection.target}
                    device={
                      serial === null ? null : (state.devices?.find((d) => d.serial === serial) ?? null)
                    }
                    hasDeviceList={state.devices !== null}
                    isOnline={isOpen}
                    isVisible={deviceColumn.isVisible}
                    pending={emulatorActions.pending}
                    isInSession={isInSession}
                    onBoot={emulatorActions.boot}
                    onShutdown={emulatorActions.shutdown}
                  />
                </DeviceColumn>
                {/* The Inspector and Device views hide the charts: effects torn down (no plots), renders frozen (no
              work per clock tick), state kept (logcat filters, Clear, the CPU mode are there when you come back). */}
                <Activity
                  mode={performanceVisible && (sideTab !== 'heap' || showWideTimeline) ? 'visible' : 'hidden'}
                >
                  <div className="instrument">
                    {/* Keep live charts and LogcatDrawer mounted while Option A Wide Span Timeline is open
                      so drawer height, search/level filters, and chart controls survive the round trip. */}
                    <Activity mode={showWideTimeline ? 'hidden' : 'visible'}>
                      <Frozen isFrozen={!live || viewMode !== 'profile' || showWideTimeline}>
                        {/* What the timeline and the logcat drawer share: the drawer's height is bounded by this box. */}
                        <div ref={chartsRef} className="instrument-charts">
                          <Suspense fallback={<p>Loading timeline…</p>}>
                            <Timeline
                              cpu={series.cpu}
                              memory={series.memory}
                              frames={series.frames}
                              events={series.events}
                              screens={series.screens}
                              breakdown={series.breakdown}
                              stalls={series.stalls}
                              strictMode={series.strictMode}
                              inflates={series.inflates}
                              http={series.http}
                              showScreens={showScreens}
                              showBreakdown={showBreakdown}
                              showMainThread={showMainThread}
                              stallThresholdMs={sdkOptions.stallThresholdMs}
                              isStrictModeOn={isActive && sdkOptions.strictMode}
                              selectedStall={selectedStall}
                              onSelectStall={selectStall}
                              onViewStalls={sideTab === 'stalls' ? undefined : viewStalls}
                              onViewLayouts={sideTab === 'layouts' ? undefined : viewLayouts}
                              isInflateTrackingOn={
                                isActive && sdkOptions.inflateTracking && isLayoutCapable(sdk)
                              }
                              showNetwork={showNetwork}
                              selectedHttp={selectedHttp}
                              onSelectHttp={selectHttp}
                              onViewNetwork={sideTab === 'network' ? undefined : viewNetwork}
                              isSdkConnected={isSdkConnected}
                              selectedScreen={selectedScreen}
                              onSelectScreen={setSelectedScreen}
                              onViewScreens={sideTab === 'screens' ? undefined : viewScreens}
                              endTs={endTs}
                              windowMs={windowMs}
                              probeTs={probeTs}
                              cursorX={cursorX}
                              toolbar={
                                <WindowControls
                                  windowMs={windowMs}
                                  onWindowChange={setWindowMs}
                                  isPaused={paused !== null}
                                  pausedAt={paused?.at ?? null}
                                  onPause={pause}
                                  onResume={() => setPaused(null)}
                                  cursorX={cursorX}
                                />
                              }
                              overlay={overlay}
                              notice={notice && <p className="timeline-notice">{notice}</p>}
                            />
                          </Suspense>
                          <LogcatDrawer columnRef={chartsRef}>
                            <LogcatPanel logs={state.logs} pid={state.session.pid} probeTs={probeTs} />
                          </LogcatDrawer>
                        </div>
                      </Frozen>
                    </Activity>
                    {showWideTimeline && (
                      <Suspense fallback={<p>Loading timeline…</p>}>
                        <VisitTimelineCanvas
                          visit={selectedVisitItem}
                          summary={visitSummaryState.data}
                          timelineState={visitTimelineState}
                          filters={timelineFilters}
                          onFiltersChange={setTimelineFilters}
                          selectedSpanId={selectedSpanId}
                          onSelectSpan={setSelectedSpanId}
                          pendingFocusSpanRef={pendingFocusSpanRef}
                          visitIndex={selectedVisitIndex}
                          totalVisits={visitsState.visits.length}
                          isRecording={isActive}
                          onStepVisit={stepVisit}
                          onCloseTimeline={closeVisitTimeline}
                        />
                      </Suspense>
                    )}
                  </div>
                </Activity>
                {viewMode === 'device' && (
                  <DeviceWorkspace
                    key={JSON.stringify([
                      serial,
                      packageName,
                      isOpen,
                      state.permissions?.deviceControl,
                      state.session.startedAt,
                    ])}
                    serial={serial}
                    packageName={packageName}
                    enabled={isOpen && !!state.permissions?.deviceControl}
                    delta={!!state.androidCli?.capabilities.deltaInstall}
                    sessionTarget={
                      serial === state.session.serial && packageName === state.session.packageName
                    }
                  />
                )}
                {showWideTimeline && (
                  <SpanInspectorPanel
                    visit={selectedVisitItem}
                    summaryState={visitSummaryState}
                    spans={visitTimelineState.spans}
                    selectedSpanId={selectedSpanId}
                    bodiesAvailable={
                      visitTimelineState.data?.bodiesAvailable ?? state.permissions?.networkBodies ?? true
                    }
                    deviceApiLevel={deviceApiLevel}
                    canCaptureTrace={canCaptureTrace}
                    captureControl={systemTraceCapture}
                    timelinePerfetto={visitTimelineState.data?.perfetto ?? null}
                    onSelectSpan={setSelectedSpanId}
                    onInspectHttp={inspectHttpFromVisit}
                    onOpenInNetwork={openHttpInNetwork}
                  />
                )}
                <Activity mode={viewMode === 'device' || showWideTimeline ? 'hidden' : 'visible'}>
                  <Frozen isFrozen={viewMode === 'device' || showWideTimeline}>
                    <SidePanel
                      tab={sideTab}
                      lockedTab={
                        viewMode === 'inspect'
                          ? 'inspector'
                          : viewMode === 'network'
                            ? 'network'
                            : viewMode === 'storage'
                              ? 'storage'
                              : sideTab === 'network'
                                ? 'network'
                                : undefined
                      }
                      contextAction={
                        viewMode === 'network' ? (
                          <Button
                            variant="outline"
                            className="ml-auto"
                            aria-expanded={deviceColumn.isOpen}
                            onClick={() => deviceColumn.setOpen(!deviceColumn.isOpen)}
                          >
                            {deviceColumn.isOpen ? 'Hide mirror' : 'Show mirror'}
                          </Button>
                        ) : viewMode === 'inspect' && isInspecting ? (
                          <Button className="ml-auto" onClick={exitInspect}>
                            Resume live
                          </Button>
                        ) : viewMode === 'profile' && sideTab === 'network' ? (
                          <>
                            <button type="button" className="btn" onClick={() => changeView('network')}>
                              Open in Network
                            </button>
                            {isContextualVisitNetwork ? (
                              <button type="button" className="btn" onClick={closeContextualNetwork}>
                                ← Visit #{selectedVisitId}
                              </button>
                            ) : (
                              <button type="button" className="btn" onClick={closeLaneNetworkPanel}>
                                Close details
                              </button>
                            )}
                          </>
                        ) : null
                      }
                      onTabChange={setSideTab}
                      crashCount={crashes.data?.count}
                      crashes={
                        performanceVisible && sideTab === 'crashes' ? (
                          <Crashes data={crashes.data} error={crashes.error} />
                        ) : null
                      }
                      heap={
                        performanceVisible && sideTab === 'heap' ? (
                          <Heap data={heap.data} error={heap.error} refresh={heap.refresh} />
                        ) : null
                      }
                      screenCount={visitsState.hasV16Data ? visitsState.total : screenRows.length}
                      stallCount={stallTabCount}
                      layoutCount={layoutTabCount}
                      startupCount={startupTabCount}
                      networkCount={networkTabCount}
                      stateCount={stateTabCount}
                      inspectorCount={inspector.snapshot?.nodes.length ?? 0}
                      screens={
                        <ScreensHub
                          visitsState={visitsState}
                          summaryState={visitSummaryState}
                          hasV16Capability={isV16Sdk || visitsState.hasV16Data}
                          deviceApiLevel={deviceApiLevel}
                          canCaptureTrace={canCaptureTrace}
                          captureControl={systemTraceCapture}
                          timelinePerfetto={visitTimelineState.data?.perfetto ?? null}
                          byScreenCount={screenRows.length}
                          selectedVisitId={selectedVisitId}
                          onSelectVisit={selectVisit}
                          onOpenTimeline={openVisitTimeline}
                          onSelectHttp={inspectHttpFromVisit}
                          timelineTriggerRef={timelineTriggerRef}
                          focusVisitRowRef={focusVisitRowRef}
                          focusSummaryHttpRef={focusSummaryHttpRef}
                          byScreenPanel={
                            <ScreenPanel
                              rows={screenRows}
                              empty={screensEmpty}
                              selected={selectedScreen}
                              onSelect={setSelectedScreen}
                              showStalls={showMainThread}
                              showLayouts={showLayouts}
                            />
                          }
                        />
                      }
                      stalls={
                        <StallsPanel
                          stalls={series.stalls}
                          strictMode={series.strictMode}
                          fromTs={startTs}
                          toTs={endTs}
                          empty={stallsEmpty}
                          options={optionsControl.shown}
                          optionsBlocker={optionsBlocker}
                          isOptionsPending={optionsControl.isPending}
                          onOptionsChange={changeOptions}
                          inflateBlocker={inflateBlocker}
                          rxBlocker={rxBlocker}
                          selectedKey={selectedStall}
                          onSelect={setSelectedStall}
                        />
                      }
                      inspector={
                        <InspectorPanel
                          cli={state.androidCli}
                          annotationScope={annotationScope}
                          serial={inspectorSerial}
                        />
                      }
                      storage={
                        <StoragePanel
                          key={`storage-${state.permissions?.storageRead ?? false}`}
                          consent={state.storageConsent}
                          rowEditing={(sdk?.protocolVersion ?? 0) >= 12}
                          queryEnabled={(sdk?.protocolVersion ?? 0) >= 13}
                          answers={state.storageAnswers}
                          outcomes={state.storageOutcomes}
                          isRunning={state.session.status === 'running'}
                          sessionKey={storageSessionKey(state.session)}
                        />
                      }
                      state={
                        <SavedStatePanel
                          savedStates={savedStatesInWindow}
                          failures={state.transactionFailures}
                          instances={state.savedStateInstances}
                          fromTs={startTs}
                          toTs={endTs}
                          isMeasuring={isActive && isSavedStateCapable(sdk) && sdkOptions.savedStateTracking}
                          tracking={
                            isActive && isSavedStateCapable(sdk) ? sdkOptions.savedStateTracking : null
                          }
                          onTrackingChange={
                            optionsBlocker === null && isSavedStateCapable(sdk)
                              ? (savedStateTracking) => changeOptions({ savedStateTracking })
                              : undefined
                          }
                        />
                      }
                      network={
                        // Off screen (another tab, the Inspector view) it holds its last render: no work per clock tick.
                        <Frozen
                          isFrozen={
                            viewMode !== 'network' && (viewMode !== 'profile' || sideTab !== 'network')
                          }
                        >
                          <NetworkPanel
                            exchanges={networkExchanges}
                            fromTs={startTs}
                            toTs={endTs}
                            openEnd={endTs}
                            empty={networkEmpty}
                            view={networkView}
                            onViewChange={setNetworkView}
                            selectedId={selectedExchange === null ? null : selectedHttp}
                            onSelect={handleSelectHttpInPanel}
                            detail={httpDetail}
                            mocks={state.networkMocks}
                            mockControl={mockRules}
                          />
                        </Frozen>
                      }
                      layouts={
                        <LayoutsPanel
                          inflates={series.inflates}
                          fromTs={startTs}
                          toTs={endTs}
                          empty={layoutsEmpty}
                          isTrackingOff={isActive && isLayoutCapable(sdk) && !sdkOptions.inflateTracking}
                          onEnableTracking={
                            optionsBlocker === null && isLayoutCapable(sdk)
                              ? () => changeOptions({ inflateTracking: true })
                              : undefined
                          }
                        />
                      }
                      startup={
                        <StartupPanel
                          runs={state.appStartups}
                          stalls={series.stalls}
                          inflates={series.inflates}
                          isSdkCapable={isActive && isStartupCapable(sdk)}
                        />
                      }
                    />
                  </Frozen>
                </Activity>
              </main>
            )}
          </div>
          {wirelessDialogId !== null && (
            <WirelessDialog
              key={wirelessDialogId}
              dialogInstanceId={wirelessDialogId}
              isOnline={isOpen}
              onConnect={wirelessActions.connect}
              onPair={wirelessActions.pair}
              onListMdns={wirelessActions.listMdns}
              onStartQrPairing={wirelessActions.startQrPairing}
              onCancelQrPairing={wirelessActions.cancelQrPairing}
              onSupersedeDialog={wirelessActions.supersedeDialog}
              qrPairing={wirelessActions.qrPairing}
              lateResult={wirelessActions.lateResult}
              onConnected={changeSerial}
              onClose={closeWireless}
            />
          )}
          {mockRules.editor && (
            <MockEditor
              key={mockRules.editor.openId}
              editor={mockRules.editor}
              onSave={mockRules.save}
              onCancel={mockRules.closeEditor}
            />
          )}
        </div>
      </LocationContext.Provider>
    </InspectorProvider>
  );
}
