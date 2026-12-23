/** Starting and stopping a Lionscope server from the command line (`lionscope` and `lionscope mcp`). */
import { AndroidCliService } from '../androidCli/capabilities.ts';
import { createAdb } from '../adb/adb.ts';
import { resolveAdbPath } from '../adb/resolveAdb.ts';
import { IS_BUNDLE } from '../config.ts';
import { DEFAULT_PERMISSIONS } from '@lionscope/protocol';
import type { LionscopeConfig } from '../config.ts';
import { errorMessage, log } from '../log.ts';
import { createLionscopeServer } from '../server.ts';
import type { LionscopeServer } from '../server.ts';
import type { DaemonControl } from '../http/daemonControl.ts';
import { mergePermissions, permissionSettings } from '../permissions.ts';
import { defaultReportsSessionsDir, recorderSettings } from '../reports/sessionRecorder.ts';

/**
 * Hard cap for a clean exit. Shutting down the emulators this server booted takes up to ~5 s (1 s for a boot or
 * shutdown in flight, then 2 s for the gRPC SHUTDOWN and 2 s for `adb emu kill`), next to the session's cleanup.
 */
const SHUTDOWN_DEADLINE_MS = 10_000;

/** Checks adb, then listens; rejects when the dashboard port cannot be bound. */
export async function startLionscope(
  config: LionscopeConfig,
  daemon?: DaemonControl,
): Promise<LionscopeServer> {
  let settings = permissionSettings(config.port);
  let recSettings = recorderSettings(config.port);
  const permissions = config.permissionOverrides
    ? mergePermissions(
        config.port === 0 ? DEFAULT_PERMISSIONS : await settings.load(),
        config.permissionOverrides,
      )
    : {
        deviceControl: config.allowDeviceControl,
        networkBodies: config.allowNetworkBodies,
        storageRead: config.allowStorageRead,
        storageWrite: config.allowStorageRead && config.allowStorageWrite,
      };
  const recordSessions =
    config.recordSessionsOverride ?? (config.port === 0 ? true : (await recSettings.load()).enabled);
  if (config.dev && IS_BUNDLE) {
    log.warn('Dev mode widens the WebSocket origin allowlist to the Vite dev server (localhost:5173)');
  }
  const androidCli = new AndroidCliService({ flag: config.androidCli });
  void androidCli.probe(AbortSignal.timeout(3000)).then((status) => {
    if (!status.installed) {
      log.info(
        'Android CLI not found (optional: install Android CLI for fast delta install, heap dumps, Compose tracing, and APK/R8 analysis)',
      );
      return;
    }
    const supported = Object.entries(status.capabilities)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name);
    log.info(
      `Using Android CLI ${status.version ?? 'unknown'} (${supported.join(', ') || 'no verified capabilities'})`,
    );
  });
  const adb = createAdb(config.adb ?? resolveAdbPath());
  try {
    const version = await adb.exec(['version'], { timeoutMs: 5000 });
    log.info(`Using ${version.split('\n')[0]?.trim() ?? 'adb'} at ${adb.path}`);
  } catch (error) {
    log.warn(
      `adb not usable at "${adb.path}" (${errorMessage(error)}). Pass --adb, or set LIONSCOPE_ADB or ANDROID_HOME.`,
    );
  }

  const server = createLionscopeServer({
    port: config.port,
    devicePort: config.devicePort,
    adb,
    androidCli,
    dashboardDir: config.dashboardDir,
    dev: config.dev,
    allowDeviceControl: permissions.deviceControl,
    allowNetworkBodies: permissions.networkBodies,
    allowStorageRead: permissions.storageRead,
    allowStorageWrite: permissions.storageWrite,
    savePermissions: (value) => settings.save(value),
    reportsDir: defaultReportsSessionsDir(),
    recordSessions,
    saveRecorderSettings: (value) => recSettings.save(value),
    daemon,
  });
  try {
    const address = await server.listen();
    if (config.port === 0) {
      settings = permissionSettings(address.port);
      recSettings = recorderSettings(address.port);
    }
    if (Object.keys(config.permissionOverrides ?? {}).length) await settings.save(permissions);
    if (config.recordSessionsCliOverride !== undefined) await recSettings.save({ enabled: recordSessions });
    log.info(`Lionscope running at http://localhost:${address.port}`);
    if (server.deviceAddress) log.info(`SDK gateway on ${config.host}:${server.deviceAddress.port}`);
    if (config.dev)
      log.info('Dev mode: accepting WebSocket connections from the Vite dev server (port 5173)');
    if (permissions.deviceControl) log.info('Device control is enabled for AI agents');
    if (permissions.networkBodies) log.info('HTTP bodies are readable by AI agents');
    if (permissions.storageWrite && !permissions.storageRead) {
      log.warn('--allow-storage-write needs --allow-storage-read as well: the storage inspector stays off');
    } else if (permissions.storageRead) {
      log.info(
        permissions.storageWrite
          ? 'Storage inspector: the app storage is readable and editable (dashboard and AI agents)'
          : 'Storage inspector: the app storage is readable (dashboard and AI agents)',
      );
    }
    if (!recordSessions) log.info('Automatic session recording is disabled');
  } catch (error) {
    await server.close().catch(() => undefined);
    throw new Error(`Cannot listen on ${config.host}:${config.port}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return server;
}

/**
 * Close the server on SIGINT / SIGTERM / SIGHUP, an uncaught exception, or when `shutdown()` is called, then
 * exit. Every exit path goes through close(), which also removes the session's `adb reverse` mapping.
 */
export function exitOnShutdown(
  server: LionscopeServer,
  afterClose?: () => Promise<void>,
): (reason: string) => void {
  let shuttingDown = false;
  const shutdown = (reason: string): void => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    log.info(`${reason}, shutting down`);
    const force = setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS);
    force.unref();
    const close = async () => {
      await server.close();
      await afterClose?.();
    };
    close().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error('Shutdown failed:', errorMessage(error));
        process.exit(1);
      },
    );
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => shutdown(`${signal} received`));
  }
  process.on('uncaughtException', (error) => {
    log.error('Uncaught exception:', error.stack ?? error.message);
    shutdown('uncaught exception');
  });
  return shutdown;
}
