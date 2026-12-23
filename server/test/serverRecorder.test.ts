import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_PERMISSIONS } from '@lionscope/protocol';
import {
  parseRecordedSessionHeader,
  parseRecordedSessionJsonl,
  RECORDED_SESSION_SCHEMA_VERSION,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import { evaluatePerfettoApiSupport } from '../src/perfetto/apiSupport.ts';
import { statusData } from '../src/agent/statusTools.ts';
import { createLionscopeServer, type LionscopeServer } from '../src/server.ts';
import { PS_NAMES_COMMAND } from '../src/session/appPids.ts';
import { noEmulatorHost } from './helpers/emulators.ts';
import { FakeAdb, FakeDevice, fixture } from './helpers/fakes.ts';
import { Client } from './helpers/net.ts';

const PKG = 'com.example.shop';

function agentCtx(server: LionscopeServer) {
  return {
    ...server.agent,
    deviceControl: true,
    networkBodies: true,
    storageRead: true,
  };
}

function makeFakeServerAdb(commands: string[]) {
  const device = new FakeDevice();
  return new FakeAdb(
    (args) => {
      if (args[0] === 'devices') return fixture('adb-devices.txt');
      if (args[2] === 'shell') {
        const cmd = args[3] ?? '';
        commands.push(cmd);
        if (cmd === 'pm list packages') return `package:${PKG}\n`;
        if (cmd === PS_NAMES_COMMAND) return `  1105 ${PKG}\n`;
        if (cmd === `dumpsys package ${PKG}`) return fixture('dumpsys-package-debuggable-api35.txt');
        if (cmd === 'dumpsys connectivity') return fixture('dumpsys-connectivity-wifi-api35.txt');
      }
      return '';
    },
    (command) => {
      commands.push(command);
      if (command === 'getprop ro.build.version.sdk') return '35\n';
      if (command === 'cat /sys/devices/system/cpu/possible') return '0-7\n';
      return device.handle(command);
    },
  );
}

function readValidatedMeta(filePath: string): RecordedSessionHeader {
  const parsed = parseRecordedSessionHeader(JSON.parse(readFileSync(filePath, 'utf8')));
  if (!parsed.ok) {
    throw new Error(`Invalid meta header (${filePath}): ${parsed.error}`);
  }
  return parsed.value;
}

function readValidatedJsonl(filePath: string) {
  const parsed = parseRecordedSessionJsonl(readFileSync(filePath, 'utf8'));
  if (!parsed.ok) {
    throw new Error(`Invalid JSONL (${filePath}): ${parsed.error}`);
  }
  return parsed.value;
}

function writeSeedSession(
  dir: string,
  id: string,
  startedAt: number,
  kept: boolean,
  status: 'complete' | 'recording',
): void {
  const header: RecordedSessionHeader = {
    type: 'header',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    id,
    title: 'Shop session',
    kept,
    status,
    startedAt,
    endedAt: status === 'complete' ? startedAt + 60_000 : null,
    app: {
      packageName: PKG,
      versionName: '1.0.0',
      versionCode: 100,
      debuggable: true,
      sdkVersion: null,
      sdkOptions: null,
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: true,
      renderer: null,
      refreshRateHz: 60,
      cores: 8,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
    },
    privacy: {
      storageRead: DEFAULT_PERMISSIONS.storageRead,
      networkBodies: DEFAULT_PERMISSIONS.networkBodies,
    },
  };
  writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify(header)}\n`);
  writeFileSync(path.join(dir, `${id}.meta.json`), JSON.stringify(header, null, 2));
}

describe('Lionscope server automatic session recording', () => {
  let tmpDir: string | null = null;
  let server: LionscopeServer | null = null;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = null;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
    vi.restoreAllMocks();
  });

  function setupDirs() {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lionscope-server-recorder-'));
    const dist = path.join(tmpDir, 'dist');
    const reportsDir = path.join(tmpDir, 'reports', 'sessions');
    mkdirSync(dist, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Lionscope</title>');
    return { dist, reportsDir };
  }

  it('records sessions automatically with probed app/device metadata and exposes status', async () => {
    const { dist, reportsDir } = setupDirs();
    const commands: string[] = [];
    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: makeFakeServerAdb(commands),
      systemTraceOptions: { store: new SystemTraceStore({ baseTmpDir: dist }) },
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
      devicePollMs: 50,
      sessionIntervals: { cpuMs: 50, framesMs: 50, memoryMs: 50, logFlushMs: 20 },
    });
    const { port } = await server.listen();

    const ws = await Client.open(port);
    clients.push(ws);
    await ws.waitFor('snapshot');
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    await vi.waitFor(() => {
      const status = statusData(agentCtx(server!));
      expect(status.reports).toMatchObject({
        enabled: true,
        recording: true,
        notice: null,
      });
      expect(status.reports?.activeSessionId).toBeTruthy();
    });

    const activeId = statusData(agentCtx(server)).reports!.activeSessionId!;

    // Wait for the async app metadata & device probes to settle into meta.json.
    await vi.waitFor(() => {
      const meta = readValidatedMeta(path.join(reportsDir, `${activeId}.meta.json`));
      expect(meta.app.versionName).toBe('2.4.0-debug');
      expect(meta.network.type).toBe('wifi');
      expect(meta.device.apiLevel).toBe(35);
      expect(meta.device.cores).toBe(8);
    });

    const store = server.systemTrace.store;
    for (const [id, serial] of [
      ['trace-match', 'emulator-5554'],
      ['trace-other', 'emulator-5556'],
    ] as const) {
      const filePath = await store.traceFilePath(id);
      writeFileSync(filePath, Buffer.from([10, 0]));
      await store.add({
        id,
        serial,
        filePath,
        packageName: PKG,
        pid: null,
        startedAt: Date.now(),
        stoppedAt: Date.now(),
        apiLevel: 35,
        apiSupport: evaluatePerfettoApiSupport(35),
        durationCapMs: 5000,
        sizeBytes: 2,
        deviceCleanup: 'deleted',
        parseStatus: 'trace_processor_unconfirmed',
        parsed: null,
      });
    }
    ws.send({ type: 'stopSession' });
    await ws.next('session', (m) => m.session.status === 'idle');
    await server.sessionRecorder.flush();

    const meta = readValidatedMeta(path.join(reportsDir, `${activeId}.meta.json`));
    expect(meta.status).toBe('complete');
    expect(meta.linkedTraceIds).toEqual(['trace-match']);
    expect((await server.sessionStore.exportSession(activeId)).rawJson).not.toContain('linkedTraceIds');
    expect(parseRecordedSessionHeader({ ...meta, linkedTraceIds: ['../invalid'] }).ok).toBe(false);
    expect(meta.endedAt).not.toBeNull();
    expect(meta.app).toMatchObject({
      packageName: PKG,
      versionName: '2.4.0-debug',
      versionCode: 20400,
      debuggable: true,
    });
    expect(meta.device.emulator).toBe(true);
    expect(meta.network).toEqual({ type: 'wifi', mocksActive: false });

    const jsonl = readValidatedJsonl(path.join(reportsDir, `${activeId}.jsonl`));
    expect(jsonl.header.id).toBe(activeId);
    expect(statusData(agentCtx(server)).reports).toEqual({
      enabled: true,
      recording: false,
      activeSessionId: null,
      notice: null,
    });
    expect(commands).toContain(`dumpsys package ${PKG}`);
    expect(commands).toContain('dumpsys connectivity');
  });

  it('recovers pre-existing unfinished sessions as interrupted during server listen()', async () => {
    const { dist, reportsDir } = setupDirs();
    writeSeedSession(reportsDir, 'ses_crashed_prior_0001', 1_700_000_000_000, false, 'recording');

    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: makeFakeServerAdb([]),
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
    });
    await server.listen();

    const recoveredMeta = readValidatedMeta(path.join(reportsDir, 'ses_crashed_prior_0001.meta.json'));
    expect(recoveredMeta.status).toBe('interrupted');
    expect(recoveredMeta.endedAt).toBeNull();
  });

  it('stops recording and broadcasts a visible notice when kept-only sessions fill the store', async () => {
    const { dist, reportsDir } = setupDirs();
    writeSeedSession(reportsDir, 'ses_kept_1', 1_700_000_001_000, true, 'complete');
    writeSeedSession(reportsDir, 'ses_kept_2', 1_700_000_002_000, true, 'complete');

    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: makeFakeServerAdb([]),
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
      maxStoredSessions: 2,
      devicePollMs: 50,
      sessionIntervals: { cpuMs: 50, framesMs: 50, memoryMs: 50, logFlushMs: 20 },
    });
    const { port } = await server.listen();

    const ws1 = await Client.open(port);
    clients.push(ws1);
    await ws1.waitFor('locations');
    expect(ws1.messages.some((m) => m.type === 'error')).toBe(false);

    await ws1.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));
    ws1.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });

    const errorNotice = await ws1.waitFor('error', (m) => m.code === 'reports_store_full');
    expect(errorNotice.message).toContain('kept sessions');

    await vi.waitFor(() => {
      const status = statusData(agentCtx(server!));
      expect(status.reports?.recording).toBe(false);
      expect(status.reports?.notice?.code).toBe('reports_store_full');
    });

    // Newly connected clients also receive the active store-full notice.
    const ws2 = await Client.open(port);
    clients.push(ws2);
    const replayed = await ws2.waitFor('error', (m) => m.code === 'reports_store_full');
    expect(replayed.message).toBe(errorNotice.message);
  });

  it('does not record sessions or run app metadata probes when recordSessions is false', async () => {
    const { dist, reportsDir } = setupDirs();
    const commands: string[] = [];
    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: makeFakeServerAdb(commands),
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
      recordSessions: false,
      devicePollMs: 50,
      sessionIntervals: { cpuMs: 50, framesMs: 50, memoryMs: 50, logFlushMs: 20 },
    });
    const { port } = await server.listen();

    const ws = await Client.open(port);
    clients.push(ws);
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');
    ws.send({ type: 'stopSession' });
    await ws.next('session', (m) => m.session.status === 'idle');
    await server.sessionRecorder.flush();

    expect(statusData(agentCtx(server)).reports).toEqual({
      enabled: false,
      recording: false,
      activeSessionId: null,
      notice: null,
    });
    expect(readdirSync(reportsDir)).toEqual([]);
    expect(commands).not.toContain(`dumpsys package ${PKG}`);
    expect(commands).not.toContain('dumpsys connectivity');
  });

  it('keeps profiling operational when sessionRecorder hooks throw', async () => {
    const { dist, reportsDir } = setupDirs();
    const commands: string[] = [];
    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: makeFakeServerAdb(commands),
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
      devicePollMs: 50,
      sessionIntervals: { cpuMs: 50, framesMs: 50, memoryMs: 50, logFlushMs: 20 },
    });
    vi.spyOn(server.sessionRecorder, 'startRecording').mockImplementation(() => {
      throw new Error('recorder boom');
    });
    const { port } = await server.listen();

    const ws = await Client.open(port);
    clients.push(ws);
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    expect(statusData(agentCtx(server)).reports).toEqual({
      enabled: true,
      recording: false,
      activeSessionId: null,
      notice: null,
    });

    ws.send({ type: 'stopSession' });
    await ws.next('session', (m) => m.session.status === 'idle');
  });
});
