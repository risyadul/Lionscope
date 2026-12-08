import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SCREEN_WS_PATH, WS_PATH } from '@lionscope/protocol';
import { adbShell } from './adb/adb.ts';
import type { Adb } from './adb/adb.ts';
import { screencap } from './agent/deviceTools.ts';
import { createAgentHttp } from './agent/http.ts';
import { dumpUi, parseTopPackage, TOP_ACTIVITY_COMMAND } from './agent/uiDump.ts';
import { DeviceSettings } from './agent/deviceSettings.ts';
import { DiffBaselines } from './agent/diffBaselines.ts';
import { DontKeepActivities } from './agent/dontKeepActivities.ts';
import { UiHelpers } from './agent/uiHelper.ts';
import { ToolError } from './agent/tool.ts';
import type { AgentBaseContext } from './agent/tool.ts';
import { BUFFER_WINDOW_MS, HOST, SERVER_VERSION } from './config.ts';
import { createDeviceGateway, SHARED_HELLO_BURST, SHARED_HELLOS_PER_SECOND } from './device/deviceGateway.ts';
import type { DeviceGatewayLimits } from './device/deviceGateway.ts';
import { InspectLinks } from './device/inspectLinks.ts';
import { WirelessService } from './device/wirelessService.ts';
import { LocationService } from './location/locationService.ts';
import { createEmulatorHost } from './emulator/emulatorHost.ts';
import type { EmulatorHost } from './emulator/emulatorHost.ts';
import { EmulatorManager } from './emulator/emulatorManager.ts';
import { createScreenGateway, isEmulatorSerial } from './emulator/screenGateway.ts';
import { cleanupScrcpyLeftovers } from './scrcpy/scrcpyServer.ts';
import { errorMessage, log } from './log.ts';
import { INSPECTOR_PATH_PREFIX, serveInspectorPng } from './http/inspectorFiles.ts';
import { applySecurityHeaders } from './http/securityHeaders.ts';
import { DAEMON_PATH, handleDaemonControl } from './http/daemonControl.ts';
import type { DaemonControl } from './http/daemonControl.ts';
import { InspectorService } from './inspector/inspectorService.ts';
import { ViewEdits } from './inspector/viewEdits.ts';
import { TokenBucket } from './net/tokenBucket.ts';
import { createStaticHandler, resolveDashboardDir } from './http/staticFiles.ts';
import { buildAllowedOrigins, createWsGateway, isAllowedHost } from './http/wsGateway.ts';
import type { WsGateway } from './http/wsGateway.ts';
import { SessionManager } from './session/sessionManager.ts';
import { StorageService } from './storage/storageService.ts';
import { storageConsentOf } from './storage/consent.ts';
import type { CollectorIntervals } from './session/profilingSession.ts';
import type { Permissions } from '@lionscope/protocol';
import { PermissionSettings } from './permissions.ts';
import { handlePermissions, PERMISSIONS_PATH } from './http/permissions.ts';
import { handleReportsHttp, handlesReportsPath } from './http/reports.ts';
import { handleScreenVisitsHttp, SCREENS_API_PREFIX } from './http/screenVisits.ts';
import { handlesSystemTracePath, handleSystemTrace } from './http/systemTrace.ts';
import { SystemTraceService } from './perfetto/systemTraceService.ts';
import type { SystemTraceServiceOptions } from './perfetto/systemTraceService.ts';
import { ReportStore } from './reports/reportStore.ts';

export interface LionscopeServerOptions {
  savePermissions?: (permissions: Readonly<Permissions>) => Promise<void>;
  /** Private CLI lifecycle control; absent on foreground and MCP-owned servers. */
  daemon?: DaemonControl;
  /** 0 picks a free port (tests). */
  port: number;
  /** In-app SDK gateway port (`adb reverse` target); 0 picks a free port. */
  devicePort: number;
  deviceLimits?: Partial<DeviceGatewayLimits>;
  adb: Adb;
  /** Defaults to LIONSCOPE_DASHBOARD_DIR resolution / dashboard/dist. */
  dashboardDir?: string;
  devicePollMs?: number;
  bufferWindowMs?: number;
  sessionIntervals?: Partial<CollectorIntervals>;
  pingIntervalMs?: number;
  /** Also accept WebSocket connections from the Vite dev server origins. */
  dev?: boolean;
  /** Defaults to the emulator of adb's SDK (tests pass a fake). */
  emulatorHost?: EmulatorHost;
  emulatorPollMs?: number;
  /** scrcpy-server for physical devices; defaults to the vendored one (tests pass a fixture). */
  scrcpyJarPath?: string;
  /** --allow-device-control: the agent endpoints list and run the device-control tools. */
  allowDeviceControl?: boolean;
  /** --allow-network-bodies: the agent endpoints return HTTP body texts (get_network_request). */
  allowNetworkBodies?: boolean;
  /** --allow-storage-read: the storage inspector reads prefs and registered databases (dashboard and agents). */
  allowStorageRead?: boolean;
  /** --allow-storage-write (with --allow-storage-read): it may also edit them. */
  allowStorageWrite?: boolean;
  /** The UI helper tried before `uiautomator dump`; defaults to the vendored one. */
  uiHelperJarPath?: string;
  /** Optional overrides for Perfetto system trace capture (tests pass fake resolver/spawner/store). */
  systemTraceOptions?: Omit<SystemTraceServiceOptions, 'adb'>;
  /** Override saved profiling reports directory (defaults to `${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports`). */
  reportsDir?: string;
}

export interface LionscopeServer {
  readonly permissions: PermissionSettings;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
  readonly address: AddressInfo | null;
  /** Bound SDK gateway address; null when it could not listen (sessions then run ADB-only). */
  readonly deviceAddress: AddressInfo | null;
  readonly manager: SessionManager;
  readonly emulators: EmulatorManager;
  readonly systemTrace: SystemTraceService;
  readonly reports: ReportStore;
  /** What the agent tools run against (`lionscope mcp` calls them in-process). */
  readonly agent: AgentBaseContext;
}

/** Longest an Inspector snapshot may wait for uiautomator (it retries while the screen is not idle). */
const INSPECT_UI_DUMP_MS = 20_000;
const FOREGROUND_TIMEOUT_MS = 5000;

function sendPlain(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function isAddressInUse(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
}

export function createLionscopeServer(options: LionscopeServerOptions): LionscopeServer {
  const bufferWindowMs = options.bufferWindowMs ?? BUFFER_WINDOW_MS;
  const serveStatic = createStaticHandler(resolveDashboardDir(options.dashboardDir));
  let gateway: WsGateway | null = null;
  let address: AddressInfo | null = null;
  // Empty until listen() knows the real port (port 0 picks one).
  let allowedOrigins: ReadonlySet<string> = new Set();

  // Device settings this server changed: restored on session stop, emulator shutdown, and server close.
  const deviceSettings = new DeviceSettings({ adb: options.adb });
  const systemTrace = new SystemTraceService({ adb: options.adb, ...options.systemTraceOptions });
  const reports = new ReportStore({ ...(options.reportsDir ? { dir: options.reportsDir } : {}) });
  const diffBaselines = new DiffBaselines();
  const emulatorHost = options.emulatorHost ?? createEmulatorHost(options.adb.path);
  const emulators = new EmulatorManager({
    adb: options.adb,
    host: emulatorHost,
    broadcast: (message) => gateway?.broadcast(message),
    pollMs: options.emulatorPollMs,
    stopSessionOn: async (serial, shutdownOptions) => {
      await systemTrace.abortCaptureOn(serial);
      await manager.stopSessionOn(serial);
      // Unconditional restore barrier inside the serialized emulator shutdown operation.
      const restore = await deviceSettings.restore(serial);
      if (restore.outstanding.length > 0 && !shutdownOptions?.force) {
        throw new ToolError(
          `Could not restore device settings on ${serial} before shutting down emulator (outstanding: ${restore.outstanding.join(', ')}${restore.errors.length > 0 ? `; ${restore.errors.join('; ')}` : ''}). Retry or pass force: true to shut down anyway.`,
        );
      }
      if (restore.outstanding.length > 0 || restore.errors.length > 0) {
        log.warn(
          `Emulator ${serial} shutting down with outstanding device settings (${restore.outstanding.join(', ') || 'none'}): ${restore.errors.join('; ')}`,
        );
      }
      return restore;
    },
  });
  const locations = new LocationService({
    adb: options.adb,
    emulatorClient: (serial) => {
      const target = emulators.mirrorTarget(serial);
      return target.ok && emulatorHost.createClient ? emulatorHost.createClient(target.endpoint) : null;
    },
    broadcast: (message) => gateway?.broadcast(message),
  });
  // Every inspect-only listener shares one hello budget (the session gateway keeps its own: inspect traffic must
  // not starve the session's app).
  const sharedHellos = new TokenBucket(SHARED_HELLO_BURST, SHARED_HELLOS_PER_SECOND);
  const inspectLinks: InspectLinks = new InspectLinks({
    adb: options.adb,
    createListener: (target) =>
      createDeviceGateway({ port: 0, target, limits: options.deviceLimits, sharedHellos }),
    route: (serial, hello, link) => manager.attachSdkOn(serial, hello, link),
    sessionPort: () => deviceGateway.address?.port ?? null,
  });
  // "Don't keep activities" this server changed: put back when the session stops or server closes.
  const dontKeepActivities = new DontKeepActivities({ adb: options.adb, helpers: () => uiHelper });
  const storageConsent = storageConsentOf(
    options.allowStorageRead ?? true,
    options.allowStorageWrite ?? true,
  );
  let lastSessionSerial: string | null = null;
  let lastSessionStartedAt: number | null = null;
  const manager: SessionManager = new SessionManager({
    adb: options.adb,
    broadcast: (message) => {
      // A change in the adb device list can be an emulator starting or stopping.
      if (message.type === 'devices') {
        emulators.setDevices(message.devices);
        locations.setDevices(message.devices);
        dontKeepActivities.setDevices(message.devices, () => manager.getSessionState());
        deviceSettings.setDevices(message.devices, () => manager.getSessionState());
        diffBaselines.setDevices(message.devices);
      }
      if (message.type === 'session') {
        dontKeepActivities.sessionChanged(message.session, () => manager.getSessionState());
        deviceSettings.sessionChanged(message.session, () => manager.getSessionState());
        diffBaselines.sessionChanged(message.session);
        if (message.session.status === 'idle' || message.session.status === 'error') {
          if (lastSessionSerial) void systemTrace.onSessionStopped(lastSessionSerial);
          lastSessionSerial = null;
          lastSessionStartedAt = null;
        } else if (message.session.startedAt !== null && message.session.startedAt !== lastSessionStartedAt) {
          const prevSerial = lastSessionSerial;
          lastSessionStartedAt = message.session.startedAt;
          lastSessionSerial = message.session.serial;
          if (prevSerial && prevSerial !== message.session.serial) {
            void systemTrace.onSessionStopped(prevSerial);
          }
          void systemTrace.onSessionStarted(message.session.serial);
        }
      }
      gateway?.broadcast(message);
    },
    devicePollMs: options.devicePollMs,
    bufferWindowMs,
    sessionIntervals: options.sessionIntervals,
    deviceGatewayPort: () => deviceGateway.address?.port ?? null,
    inspectLinks,
    storageConsent,
    onStorageWriteResult: (target, message) => storage.onLateResult(target, message),
  });
  const storage: StorageService = new StorageService({
    consent: storageConsent,
    target: () => manager.storageTarget(),
    broadcast: (message) => gateway?.broadcast(message),
  });
  const wireless = new WirelessService({
    adb: options.adb,
    refreshDevices: () => manager.refreshDevices(),
    stopSessionOn: (serial) => manager.stopSessionOn(serial),
    getDevices: () => manager.getDevices(),
  });
  const deviceGateway = createDeviceGateway({
    port: options.devicePort,
    target: manager,
    limits: options.deviceLimits,
  });

  const uiHelper = new UiHelpers({
    adb: options.adb,
    ...(options.uiHelperJarPath ? { jarPath: options.uiHelperJarPath } : {}),
  });
  const inspector = new InspectorService({
    sessions: manager,
    links: inspectLinks,
    // The agent's dump: it also refreshes what the element tools know of the screen.
    dumpUi: async (serial) =>
      (
        await dumpUi({ ...agent, deviceControl: false, networkBodies: false }, serial, {
          deadline: performance.now() + INSPECT_UI_DUMP_MS,
        })
      ).tree,
    screencap: (serial) => screencap({ adb: options.adb }, serial),
    foregroundPackage: async (serial) =>
      parseTopPackage(
        await adbShell(options.adb, serial, TOP_ACTIVITY_COMMAND, { timeoutMs: FOREGROUND_TIMEOUT_MS }),
      ),
    broadcast: (message, payload) => gateway?.broadcast(message, payload),
  });
  const viewEdits = new ViewEdits({ inspector });
  const permissions = new PermissionSettings(
    {
      deviceControl: options.allowDeviceControl ?? true,
      networkBodies: options.allowNetworkBodies ?? true,
      storageRead: options.allowStorageRead ?? true,
      storageWrite: (options.allowStorageRead ?? true) && (options.allowStorageWrite ?? true),
    },
    {
      save: options.savePermissions,
      changed: (value) => {
        const consent = storageConsentOf(value.storageRead, value.storageWrite);
        storage.setConsent(consent);
        manager.setStorageConsent(consent);
        gateway?.broadcast({ type: 'permissions', permissions: { ...value } });
      },
    },
  );
  const agent: AgentBaseContext = {
    permissions: () => permissions.value,
    sessions: manager,
    emulators,
    inspector,
    viewEdits,
    locations,
    adb: options.adb,
    serverVersion: SERVER_VERSION,
    bufferWindowMs,
    dashboardUrl: () => (address ? `http://localhost:${address.port}` : null),
    sdkGatewayPort: () => deviceGateway.address?.port ?? null,
    now: Date.now,
    screenshots: new Map(),
    uiDumps: new Map(),
    diffBaselines,
    activityInstances: new Map(),
    uiHelper,
    dontKeepActivities,
    deviceSettings,
    mirrorTouch: (serial) => screenGateway.getMirrorTouch(serial),
    deviceCalls: new Map(),
    storage,
    wireless,
    systemTrace,
  };
  const agentHttp = createAgentHttp({
    ctx: agent,
    deviceControl: options.allowDeviceControl ?? true,
    networkBodies: options.allowNetworkBodies ?? true,
    permissions: () => permissions.value,
    port: () => address?.port ?? null,
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeaders(res);
    if (!isAllowedHost(req.headers.host)) {
      sendPlain(res, 403, 'Forbidden\n');
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendPlain(res, 400, 'Bad request\n');
      return;
    }
    if (pathname === PERMISSIONS_PATH) {
      await handlePermissions(req, res, { port: address?.port ?? 0, allowedOrigins, settings: permissions });
      return;
    }
    if (handlesSystemTracePath(pathname)) {
      await handleSystemTrace(req, res, pathname, {
        port: address?.port ?? 0,
        allowedOrigins,
        systemTrace,
        sessions: manager,
        permissions: () => permissions.value,
      });
      return;
    }
    if (options.daemon && pathname.startsWith(DAEMON_PATH)) {
      handleDaemonControl(req, res, pathname, address?.port ?? 0, options.daemon);
      return;
    }
    if (agentHttp.handles(pathname)) {
      await agentHttp.handle(req, res, pathname);
      return;
    }
    if (handlesReportsPath(pathname)) {
      await handleReportsHttp(req, res, pathname, {
        port: address?.port ?? 0,
        allowedOrigins: () => allowedOrigins,
        permissions: () => permissions.value,
        sessions: manager,
        emulators,
        systemTrace,
        store: reports,
        serverVersion: SERVER_VERSION,
        now: Date.now,
      });
      return;
    }
    if (pathname.startsWith(SCREENS_API_PREFIX)) {
      handleScreenVisitsHttp(req, res, pathname, {
        port: address?.port ?? 0,
        allowedOrigins: () => allowedOrigins,
        permissions: () => permissions.value,
        sessions: manager,
        emulators,
        systemTrace,
        now: Date.now,
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendPlain(res, 405, 'Method not allowed\n');
      return;
    }
    if (pathname.startsWith(INSPECTOR_PATH_PREFIX)) {
      serveInspectorPng(req, res, pathname, {
        png: (id) => inspector.png(id),
        allowedOrigins: () => allowedOrigins,
      });
      return;
    }
    if (pathname === WS_PATH || pathname === SCREEN_WS_PATH) {
      sendPlain(res, 426, 'WebSocket upgrade required\n');
      return;
    }
    await serveStatic(req, res, pathname);
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      log.error('HTTP request failed:', errorMessage(error));
      if (!res.headersSent) sendPlain(res, 500, 'Internal server error\n');
      else res.destroy();
    });
  });

  gateway = createWsGateway({
    server,
    manager,
    emulators,
    inspector,
    inspectLinks,
    viewEdits,
    locations,
    storage,
    wireless,
    permissions: () => permissions.value,
    serverVersion: SERVER_VERSION,
    bufferWindowMs,
    allowedOrigins: () => allowedOrigins,
    pingIntervalMs: options.pingIntervalMs,
    delegatedPaths: new Set([SCREEN_WS_PATH]),
  });
  const screenGateway = createScreenGateway({
    server,
    emulators,
    createClient: emulatorHost.createClient,
    devices: {
      adb: options.adb,
      devices: () => manager.getDevices(),
      ...(options.scrcpyJarPath ? { jarPath: options.scrcpyJarPath } : {}),
    },
    allowedOrigins: () => allowedOrigins,
    pingIntervalMs: options.pingIntervalMs,
  });

  return {
    permissions,
    manager,
    emulators,
    systemTrace,
    reports,
    agent,
    get address() {
      return address;
    },
    get deviceAddress() {
      return deviceGateway.address;
    },
    async listen() {
      const bound = await new Promise<AddressInfo>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, HOST, () => {
          server.off('error', reject);
          resolve(server.address() as AddressInfo);
        });
      });
      address = bound;
      allowedOrigins = buildAllowedOrigins(bound.port, options.dev ?? false);
      try {
        await deviceGateway.listen();
      } catch (error) {
        log.warn(`SDK gateway cannot listen on ${HOST}:${options.devicePort}: ${errorMessage(error)}`);
        // `adb reverse` can target any host port, so a free one does just as well (e.g. 8700 is taken by
        // another Lionscope). Failing that, the dashboard stays useful without the SDK link.
        if (isAddressInUse(error)) {
          try {
            const fallback = await deviceGateway.listen(0);
            log.info(`SDK gateway listening on ${HOST}:${fallback.port} instead`);
          } catch (retryError) {
            log.warn(`SDK gateway cannot listen at all: ${errorMessage(retryError)}`);
          }
        }
      }
      manager.startDevicePolling();
      void emulators.refresh();
      // Servers an earlier, killed Lionscope left on physical devices (emulators never run scrcpy).
      void manager.refreshDevices().then((devices) =>
        cleanupScrcpyLeftovers(
          options.adb,
          devices
            .filter((device) => device.state === 'device' && !isEmulatorSerial(device.serial))
            .map((device) => device.serial),
        ),
      );
      return bound;
    },
    async close() {
      // Restore device settings and "Don't keep activities" before shutting down Lionscope-owned emulators.
      await Promise.all([
        systemTrace.close(),
        locations.close(),
        screenGateway.close(),
        Promise.all([
          // "Don't keep activities" is put back through the UI helper (at most 5 s), so the helpers close after it.
          dontKeepActivities.close().finally(() => uiHelper.close()),
          deviceSettings.close(),
        ]).finally(() => emulators.close()),
        inspectLinks.close(),
        manager.close(),
        agentHttp.close(),
      ]);
      viewEdits.close();
      wireless.close();
      await deviceGateway.close();
      await gateway?.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      address = null;
    },
  };
}
