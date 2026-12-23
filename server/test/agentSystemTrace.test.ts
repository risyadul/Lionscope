import { AndroidCliService } from '../src/androidCli/capabilities.ts';
import { FakeAndroidCli } from './helpers/fakes.ts';
import { storedCaptureView } from '../src/perfetto/views.ts';
import { evaluatePerfettoApiSupport } from '../src/perfetto/apiSupport.ts';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, utimes, writeFile, copyFile, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Adb, ChildProcessLike } from '../src/adb/adb.ts';
import { availableTools, callTool } from '../src/agent/registry.ts';
import { SETTINGS_HEADER } from '../src/http/permissions.ts';
import {
  SYSTEM_TRACE_DOWNLOAD_PATH,
  SYSTEM_TRACE_PATH,
  SYSTEM_TRACE_START_PATH,
  SYSTEM_TRACE_STOP_PATH,
} from '../src/http/systemTrace.ts';
import { TRACED_ENABLE_COMMAND } from '../src/perfetto/errors.ts';
import { SECTION_MARKER } from '../src/perfetto/queries.ts';
import { DEVICE_TRACE_PATH, SystemTraceService } from '../src/perfetto/systemTraceService.ts';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import { TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';
import { createLionscopeServer } from '../src/server.ts';

const FIXTURE_TRACE = fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url));

class FakeProcess extends EventEmitter implements ChildProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill(): boolean {
    return true;
  }
}

class FakeSystemTraceAdb implements Adb {
  readonly path = '/fake/adb';
  apiLevel = 31;
  tracedState = 'running';

  async exec(args: readonly string[]): Promise<string> {
    if (args[0] === 'devices') return 'List of devices attached\nemulator-5554\tdevice\n';
    if (args[2] === 'pull' && args[3] === DEVICE_TRACE_PATH && args[4]) {
      await copyFile(FIXTURE_TRACE, args[4]);
      return '1 file pulled';
    }
    if (args[2] === 'shell') {
      const cmd = args[3] ?? '';
      if (cmd === 'dumpsys package com.example.shop')
        return 'Package [com.example.shop]\n  pkgFlags=[ HAS_CODE ]\n  privateFlags=[ PROFILEABLE_BY_SHELL ]';
      if (cmd === 'getprop ro.build.version.sdk') return `${this.apiLevel}\n`;
      if (cmd === 'getprop init.svc.traced') return `${this.tracedState}\n`;
      if (cmd.startsWith('kill -TERM ')) return '';
      if (cmd.startsWith('[ -d /proc/')) return 'gone\n';
      if (cmd.startsWith('wc -c < ')) return '220\n';
      if (cmd.startsWith('rm -f ')) return '';
    }
    return '';
  }

  spawn(args: readonly string[]): ChildProcessLike {
    const cmd = args.at(-1) ?? '';
    const child = new FakeProcess();
    if (cmd.includes('perfetto ')) {
      child.stdin.on('data', () => undefined);
      child.stdin.on('end', () => {
        child.stdout.end(cmd.includes('--background') ? '7777\n' : '');
        child.stderr.end();
        child.emit('exit', 0, null);
      });
    }
    return child;
  }

  async reverse(): Promise<void> {}
  async removeReverse(): Promise<void> {}
}

const dirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-agent-st-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('capture_system_trace & get_system_trace agent tools + HTTP routes', () => {
  it('gates capture_system_trace behind deviceControl while keeping get_system_trace always readable', () => {
    const withoutDevice = availableTools(false, 'off').map((t) => t.name);
    expect(withoutDevice).not.toContain('capture_system_trace');
    expect(withoutDevice).toContain('get_system_trace');

    const withDevice = availableTools(true, 'off').map((t) => t.name);
    expect(withDevice).toContain('capture_system_trace');
    expect(withDevice).toContain('get_system_trace');
  });

  it('runs start/status/stop through agent tools and returns typed traced_disabled when traced is off', async () => {
    const tempDir = await makeTempDir();
    const adb = new FakeSystemTraceAdb();
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      androidCli: new AndroidCliService({ flag: path.join(tempDir, 'absent') }),
      adb,
      systemTraceOptions: {
        resolver: new TraceProcessorResolver({
          env: {},
          platform: 'darwin',
          arch: 'arm64',
          cacheDir: tempDir,
        }),
        store: new SystemTraceStore({ baseTmpDir: tempDir }),
        stopPollMs: 5,
      },
    });
    await server.listen();

    try {
      // Forbidden without deviceControl.
      const forbidden = await callTool(server.agent, 'capture_system_trace', { action: 'start' }, false);
      expect(forbidden).toMatchObject({ ok: false, code: 'forbidden' });

      // Start capture with explicit serial + packageName.
      const started = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'start', serial: 'emulator-5554', packageName: 'com.example.shop', durationMs: 15_000 },
        true,
      );
      expect(started.ok).toBe(true);
      if (started.ok) {
        const res = started.result as { capture: { state: string; apiLevel: number } };
        expect(res.capture.state).toBe('recording');
        expect(res.capture.apiLevel).toBe(31);
      }

      // Read status via get_system_trace (works even with deviceControl=false).
      const activeRead = await callTool(server.agent, 'get_system_trace', {}, false);
      expect(activeRead.ok).toBe(true);
      if (activeRead.ok) {
        const res = activeRead.result as { activeCaptures: unknown[]; traceProcessor: { status: string } };
        expect(res.activeCaptures).toHaveLength(1);
        expect(res.traceProcessor.status).toBe('confirmation_required');
      }

      // Stop capture.
      const stopped = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'stop', serial: 'emulator-5554' },
        true,
      );
      expect(stopped.ok).toBe(true);
      if (stopped.ok) {
        const res = stopped.result as {
          capture: { id: string; state: string; parseStatus: string };
          traceProcessor: { status: string };
        };
        expect(res.capture.state).toBe('completed');
        expect(res.capture.parseStatus).toBe('trace_processor_unconfirmed');
        expect(res.traceProcessor.status).toBe('confirmation_required');

        // Look up by id via get_system_trace.
        const byId = await callTool(server.agent, 'get_system_trace', { id: res.capture.id }, false);
        expect(byId.ok).toBe(true);
      }

      // Traced disabled returns typed error naming the adb command.
      adb.apiLevel = 29;
      adb.tracedState = 'stopped';
      const failed = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'start', serial: 'emulator-5554', packageName: 'com.example.shop' },
        true,
      );
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.error).toContain('traced_disabled');
        expect(failed.error).toContain(TRACED_ENABLE_COMMAND);
      }
    } finally {
      await server.close();
    }
  });

  it('serves HTTP /api/system-trace start, stop, status, and one-time confirmed download with security checks', async () => {
    const tempDir = await makeTempDir();
    const adb = new FakeSystemTraceAdb();
    const binaryPayload = Buffer.from('#!/bin/sh\necho tp\n');
    const manifestEntryOverride = {
      arch: 'mac-arm64' as const,
      platform: process.platform,
      nodeArch: process.arch,
      fileName: process.platform === 'win32' ? 'trace_processor_shell.exe' : 'trace_processor_shell',
      fileSize: binaryPayload.byteLength,
      url: 'https://example.invalid/v59.1/trace_processor_shell',
      sha256: createHash('sha256').update(binaryPayload).digest('hex'),
    };
    let fetchCalls = 0;

    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      androidCli: new AndroidCliService({ flag: path.join(tempDir, 'absent') }),
      adb,
      systemTraceOptions: {
        resolver: new TraceProcessorResolver({
          env: {},
          cacheDir: tempDir,
          manifestEntryOverride,
          fetch: async () => {
            fetchCalls += 1;
            return new Response(new Uint8Array(binaryPayload), { status: 200 });
          },
        }),
        store: new SystemTraceStore({ baseTmpDir: tempDir }),
        stopPollMs: 5,
        spawnTraceProcessor: () => {
          const child = new FakeProcess();
          queueMicrotask(() => {
            child.stdout.end(
              [
                '"__ls_marker","section"',
                `"${SECTION_MARKER}","target"`,
                '"upid","pid","process_name","matched_by_pid","main_utid"',
                '1,1234,"com.example.shop",1,1',
              ].join('\n'),
            );
            child.stderr.end();
            child.emit('exit', 0, null);
          });
          return child;
        },
      },
    });
    const addr = await server.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Cross-origin request is rejected.
      const evilOrigin = await fetch(`${base}${SYSTEM_TRACE_PATH}`, {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilOrigin.status).toBe(403);

      // Start & stop over HTTP.
      const startRes = await fetch(`${base}${SYSTEM_TRACE_START_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serial: 'emulator-5554',
          packageName: 'com.example.shop',
          durationMs: 10_000,
        }),
      });
      expect(startRes.status).toBe(200);

      const stopRes = await fetch(`${base}${SYSTEM_TRACE_STOP_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serial: 'emulator-5554' }),
      });
      expect(stopRes.status).toBe(200);
      const stopJson = (await stopRes.json()) as {
        capture: { id: string; parseStatus: string; filePath?: string };
      };
      expect(stopJson.capture.parseStatus).toBe('trace_processor_unconfirmed');
      // Never leaks host file paths over HTTP.
      expect(stopJson.capture.filePath).toBeUndefined();
      expect(fetchCalls).toBe(0);

      // Download endpoint requires X-Lionscope-Settings: 1 and { confirm: true }.
      const noHeader = await fetch(`${base}${SYSTEM_TRACE_DOWNLOAD_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      expect(noHeader.status).toBe(403);
      expect(fetchCalls).toBe(0);

      const confirmed = await fetch(`${base}${SYSTEM_TRACE_DOWNLOAD_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [SETTINGS_HEADER]: '1' },
        body: JSON.stringify({ confirm: true }),
      });
      expect(confirmed.status).toBe(200);
      expect(fetchCalls).toBe(1);
      const confirmedJson = (await confirmed.json()) as {
        traceProcessor: { status: string };
        parsedCaptureIds: string[];
      };
      expect(confirmedJson.traceProcessor.status).toBe('ready');
      expect(confirmedJson.parsedCaptureIds).toEqual([stopJson.capture.id]);

      // GET /api/system-trace now shows the capture as parsed.
      const listRes = await fetch(`${base}${SYSTEM_TRACE_PATH}`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        captures: Array<{ id: string; parseStatus: string }>;
      };
      expect(listJson.captures[0]?.parseStatus).toBe('parsed');
    } finally {
      await server.close();
    }
  });

  it('keeps status reads and stored captures working when LIONSCOPE_TRACE_PROCESSOR is invalid (finding 4)', async () => {
    const tempDir = await makeTempDir();
    const adb = new FakeSystemTraceAdb();
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      androidCli: new AndroidCliService({ flag: path.join(tempDir, 'absent') }),
      adb,
      systemTraceOptions: {
        resolver: new TraceProcessorResolver({
          env: { LIONSCOPE_TRACE_PROCESSOR: path.join(tempDir, 'missing-tp-bin') },
          cacheDir: tempDir,
        }),
        store: new SystemTraceStore({ baseTmpDir: tempDir }),
        stopPollMs: 5,
      },
    });
    const addr = await server.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const started = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'start', serial: 'emulator-5554', packageName: 'com.example.shop' },
        true,
      );
      expect(started.ok).toBe(true);

      const stopped = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'stop', serial: 'emulator-5554' },
        true,
      );
      expect(stopped.ok).toBe(true);
      let captureId = '';
      if (stopped.ok) {
        const res = stopped.result as {
          capture: { id: string; parseStatus: string; parseError?: string };
          traceProcessor: { status: string };
        };
        captureId = res.capture.id;
        expect(res.capture.parseStatus).toBe('trace_processor_unavailable');
        expect(res.capture.parseError).toContain('LIONSCOPE_TRACE_PROCESSOR');
        expect(res.traceProcessor.status).toBe('invalid_override');
      }

      const readTool = await callTool(server.agent, 'get_system_trace', { id: captureId }, false);
      expect(readTool.ok).toBe(true);
      if (readTool.ok) {
        const res = readTool.result as {
          capture: { id: string };
          traceProcessor: { status: string };
        };
        expect(res.capture.id).toBe(captureId);
        expect(res.traceProcessor.status).toBe('invalid_override');
      }

      const httpRes = await fetch(`${base}${SYSTEM_TRACE_PATH}`);
      expect(httpRes.status).toBe(200);
      const httpJson = (await httpRes.json()) as {
        captures: Array<{ id: string }>;
        traceProcessor: { status: string };
      };
      expect(httpJson.captures[0]?.id).toBe(captureId);
      expect(httpJson.traceProcessor.status).toBe('invalid_override');
    } finally {
      await server.close();
    }
  });

  it('lazily re-parses waiting captures after an external CLI install (finding 5)', async () => {
    const tempDir = await makeTempDir();
    const adb = new FakeSystemTraceAdb();
    const binaryPayload = Buffer.from('#!/bin/sh\necho tp\n');
    const manifestEntryOverride = {
      arch: 'mac-arm64' as const,
      platform: process.platform,
      nodeArch: process.arch,
      fileName: process.platform === 'win32' ? 'trace_processor_shell.exe' : 'trace_processor_shell',
      fileSize: binaryPayload.byteLength,
      url: 'https://example.invalid/v59.1/trace_processor_shell',
      sha256: createHash('sha256').update(binaryPayload).digest('hex'),
    };
    let parseRuns = 0;

    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      androidCli: new AndroidCliService({ flag: path.join(tempDir, 'absent') }),
      adb,
      systemTraceOptions: {
        resolver: new TraceProcessorResolver({
          env: {},
          cacheDir: tempDir,
          manifestEntryOverride,
        }),
        store: new SystemTraceStore({ baseTmpDir: tempDir }),
        stopPollMs: 5,
        spawnTraceProcessor: () => {
          parseRuns += 1;
          const child = new FakeProcess();
          queueMicrotask(() => {
            child.stdout.end(
              [
                '"__ls_marker","section"',
                `"${SECTION_MARKER}","target"`,
                '"upid","pid","process_name","matched_by_pid","main_utid"',
                '1,1234,"com.example.shop",1,1',
              ].join('\n'),
            );
            child.stderr.end();
            child.emit('exit', 0, null);
          });
          return child;
        },
      },
    });
    await server.listen();

    try {
      await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'start', serial: 'emulator-5554', packageName: 'com.example.shop' },
        true,
      );
      const stopped = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'stop', serial: 'emulator-5554' },
        true,
      );
      expect(stopped.ok).toBe(true);
      const captureId = stopped.ok ? (stopped.result as { capture: { id: string } }).capture.id : '';
      expect(parseRuns).toBe(0);

      // Simulate user running `lionscope trace-processor install` in a separate process targeting the same cacheDir.
      const externalCliResolver = new TraceProcessorResolver({
        env: {},
        cacheDir: tempDir,
        manifestEntryOverride,
        fetch: async () => new Response(new Uint8Array(binaryPayload), { status: 200 }),
      });
      await externalCliResolver.downloadConfirmed();

      // Next get_system_trace lazily detects the installed binary and parses the waiting capture once.
      const readAfterInstall = await callTool(server.agent, 'get_system_trace', { id: captureId }, false);
      expect(readAfterInstall.ok).toBe(true);
      if (readAfterInstall.ok) {
        const res = readAfterInstall.result as {
          capture: { parseStatus: string; parsed?: { target?: { pid: number } } };
          traceProcessor: { status: string };
        };
        expect(res.traceProcessor.status).toBe('ready');
        expect(res.capture.parseStatus).toBe('parsed');
        expect(res.capture.parsed?.target?.pid).toBe(1234);
      }
      expect(parseRuns).toBe(1);

      // Subsequent read does not re-parse an already parsed capture.
      await callTool(server.agent, 'get_system_trace', {}, false);
      expect(parseRuns).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('stops the sole active capture on device B even when a session is active on device A (finding 8)', async () => {
    const tempDir = await makeTempDir();
    const adb = new FakeSystemTraceAdb();
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      androidCli: new AndroidCliService({ flag: path.join(tempDir, 'absent') }),
      adb,
      systemTraceOptions: {
        resolver: new TraceProcessorResolver({
          env: {},
          platform: 'darwin',
          arch: 'arm64',
          cacheDir: tempDir,
        }),
        store: new SystemTraceStore({ baseTmpDir: tempDir }),
        stopPollMs: 5,
      },
    });
    await server.listen();

    try {
      await server.manager.startSession('emulator-5554', 'com.example.shop');
      const started = await callTool(
        server.agent,
        'capture_system_trace',
        { action: 'start', serial: 'emulator-5556', packageName: 'com.example.shop' },
        true,
      );
      expect(started.ok).toBe(true);

      // Stop without serial should target emulator-5556 (the sole active capture), not emulator-5554.
      const stopped = await callTool(server.agent, 'capture_system_trace', { action: 'stop' }, true);
      expect(stopped.ok).toBe(true);
      if (stopped.ok) {
        const res = stopped.result as { capture: { serial: string; state: string } };
        expect(res.capture.serial).toBe('emulator-5556');
        expect(res.capture.state).toBe('completed');
      }
    } finally {
      await server.close();
    }
  });
});

// Keep SystemTraceService referenced to ensure public exports typecheck cleanly.
void SystemTraceService;

const target = { serial: 'emulator-5554', packageName: 'com.example.shop' };
async function traceHarness(apiLevel = 31, features = 'full', now = Date.now) {
  const dir = await makeTempDir();
  const adb = new FakeSystemTraceAdb();
  adb.apiLevel = apiLevel;
  let failure = '',
    orphans = '',
    output = '';
  const cli = new FakeAndroidCli(process.execPath, async (args) => {
    const key = args.join(' ');
    if (key === '--help') return 'Commands:\n  profiler   Profile apps';
    if (key === 'profiler --help') return 'Commands:\n  session   Manage\n  systemtrace   Capture';
    if (key === 'profiler systemtrace start --help')
      return (
        '--device --output ' +
        (features === 'full' ? '--enable compose.composition compose.recomposition' : '')
      );
    if (features === 'no-prepare' && key === 'profiler systemtrace prepare --help') return '';
    if (key.endsWith('--help')) return '--device';
    if (key === 'profiler session list') return orphans;
    if (args[2] === failure) throw new Error('timed out');
    if (args[2] === 'start') output = args[args.indexOf('--output') + 1]!;
    if (args[2] === 'stop') await copyFile(FIXTURE_TRACE, output);
    return '';
  });
  const androidCli = new AndroidCliService({
    flag: features === 'missing' ? path.join(dir, 'absent') : process.execPath,
    createCli: () => cli,
  });
  const store = new SystemTraceStore({ baseTmpDir: dir });
  const resolver = new TraceProcessorResolver({ env: {}, cacheDir: dir });
  const service = new SystemTraceService({ adb, androidCli, store, resolver, now });
  return {
    dir,
    adb,
    cli,
    androidCli,
    store,
    resolver,
    service,
    fail: (action: string) => {
      failure = action;
    },
    list: (text: string) => {
      orphans = text;
    },
  };
}

describe('Android CLI systemtrace', () => {
  it.each([28, 29, 30, 31])('routes auto and explicit features on API %i', async (api) => {
    const { service, cli } = await traceHarness(api);
    try {
      if (api < 31) {
        for (const request of [
          { compose: true },
          { engine: 'android-cli' as const },
          { preset: 'graphics' as const },
          { enable: ['gpu.freq' as const] },
        ]) {
          await expect(service.startCapture({ ...target, ...request })).rejects.toMatchObject({
            code: 'unsupported_api',
          });
        }
        await expect(service.prepareCapture(target)).rejects.toMatchObject({ code: 'unsupported_api' });
        expect(cli.execCalls).toEqual([]);
      }
      if (api === 28)
        await expect(service.startCapture(target)).rejects.toMatchObject({ code: 'unsupported_api' });
      else expect((await service.startCapture(target)).engine).toBe(api === 31 ? 'android-cli' : 'adb');
    } finally {
      await service.close();
    }
  });
  it.each(['partial', 'missing'])('rejects unsupported Compose with a %s CLI', async (features) => {
    const { service } = await traceHarness(31, features);
    try {
      await expect(service.startCapture({ ...target, compose: true })).rejects.toMatchObject({
        code: 'android_cli_unavailable',
        details: {
          missingCapability: features === 'missing' ? 'systemtrace' : 'composeTracing',
          hint: expect.any(String),
        },
      });
      expect((await service.startCapture(target)).engine).toBe(
        features === 'missing' ? 'adb' : 'android-cli',
      );
    } finally {
      await service.close();
    }
  });
  it('prepares a shell-profileable app, starts without creation options, persists and reuses a kept session', async () => {
    const { service, cli, dir } = await traceHarness();
    const input = {
      ...target,
      compose: true,
      preset: 'graphics' as const,
      activity: '.MainActivity',
      enable: ['gpu.freq' as const],
      disable: ['cpu.syscalls' as const],
    };
    const prepared = await service.prepareCapture(input);
    expect(cli.execCalls.at(-1)?.args).toContain('gpu.freq,compose.composition,compose.recomposition');
    await service.startCapture({ ...input, launch: true, durationMs: 5600 });
    expect(cli.execCalls.at(-1)?.args).toEqual([
      'profiler',
      'systemtrace',
      'start',
      '--device',
      target.serial,
      '--session',
      prepared.sessionId,
      '--output',
      expect.stringContaining('.pftrace'),
      '--duration',
      '6',
      '--launch',
    ]);
    const result = await service.stopCapture(target.serial, { keepSession: true });
    expect(cli.execCalls.at(-1)?.args.at(-1)).toBe('--keep-session');
    expect(service.preparedSessions()).toHaveLength(1);
    await service.close();
    expect(cli.execCalls.at(-1)?.args).toContain('terminate');
    const restored = new SystemTraceStore({ baseTmpDir: dir });
    expect(restored.get(result.id)?.sizeBytes).toBe(220);
    expect(JSON.stringify(storedCaptureView(result))).not.toContain(dir);
  });
  it('sweeps only owned trace sessions and cleans up failed starts with an independent timeout', async () => {
    const { service, cli, fail, list } = await traceHarness();
    list(
      'lionscope-4567-st-1 emulator-5554\nlionscope-4567-hd-1 emulator-5554\nlionscope-4568-st-1 emulator-5554\nforeign emulator-5554',
    );
    service.android.startSweep(4567);
    fail('start');
    await expect(service.startCapture(target)).rejects.toMatchObject({ code: 'capture_failed' });
    const cleanup = cli.execCalls.filter((c) => c.args.includes('terminate'));
    expect(cleanup.map((c) => c.args.at(-1))).toEqual(['lionscope-4567-st-1', 'lionscope-4567-st-2']);
    for (const c of cleanup) expect(c.options).toEqual({ timeoutMs: 5000 });
    expect(service.activeCaptures()).toEqual([]);
  });
  it('terminates aborted timed recordings and session stops', async () => {
    const { service, cli } = await traceHarness();
    const controller = new AbortController();
    const pending = service.captureForDuration(
      { ...target, durationMs: 5000 },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(service.activeCaptures()).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await service.prepareCapture(target);
    await service.onSessionStopped(target.serial);
    expect(cli.execCalls.filter((c) => c.args.includes('terminate'))).toHaveLength(2);
  });
  it.each([
    ['missing', 'systemtrace'],
    ['partial', 'composeTracing'],
    ['no-prepare', 'systemtracePrepare'],
  ] as const)('returns actionable 503 for %s CLI', async (features, missingCapability) => {
    const { adb, androidCli, store, resolver } = await traceHarness(31, features);
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb,
      androidCli,
      systemTraceOptions: { store, resolver },
    });
    const { port } = await server.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/system-trace/prepare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...target, compose: true }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        code: 'android_cli_unavailable',
        details: { missingCapability, hint: expect.stringContaining('Android CLI') },
      });
    } finally {
      await server.close();
    }
  });
  it('replaces, cancels and switches prepared sessions without releasing the reservation early', async () => {
    const { service, cli } = await traceHarness();
    try {
      const first = await service.prepareCapture(target);
      const replacing = service.prepareCapture({ ...target, compose: true });
      await expect(service.startCapture(target)).rejects.toMatchObject({ code: 'capture_in_progress' });
      const next = await replacing;
      expect(next.sessionId).not.toBe(first.sessionId);
      expect(service.resolveStopSerial(undefined, null)).toBe(target.serial);
      expect(await service.stopOrCancel(target.serial)).toBeNull();
      expect(service.preparedSessions()).toEqual([]);
      await service.prepareCapture(target);
      expect((await service.startCapture({ ...target, engine: 'adb' })).engine).toBe('adb');
      expect(cli.execCalls.filter((c) => c.args.includes('terminate'))).toHaveLength(3);
    } finally {
      await service.close();
    }
  });
  it.each([false, undefined])('does not carry keepSession into another segment (%s)', async (keep) => {
    const { service, cli } = await traceHarness();
    try {
      await service.startCapture({ ...target, durationMs: 5100, keepSession: true });
      expect(cli.execCalls.at(-1)?.args).toEqual(
        expect.arrayContaining(['--duration', '5', '--keep-session']),
      );
      await service.stopCapture(target.serial);
      expect(service.preparedSessions()).toHaveLength(1);
      await service.startCapture({ ...target, durationMs: 6000, keepSession: keep });
      expect(cli.execCalls.at(-1)?.args.slice(-2)).toEqual(['--duration', '6']);
      await service.stopCapture(target.serial);
      expect(cli.execCalls.at(-1)?.args).not.toContain('--keep-session');
      expect(service.preparedSessions()).toEqual([]);
    } finally {
      await service.close();
    }
  });
  it.each([true, false])(
    'accepts completed output only for expired timed CLI starts (timed %s)',
    async (timed) => {
      let time = 1000;
      const { service, cli, fail } = await traceHarness(31, 'full', () => time);
      const exec = cli.exec.bind(cli);
      vi.spyOn(cli, 'exec').mockImplementation(async (args, opts) => {
        const result = await exec(args, opts);
        if (args.includes('--output')) {
          await copyFile(FIXTURE_TRACE, args[args.indexOf('--output') + 1]!);
          time += 800;
        }
        return result;
      });
      try {
        await service.startCapture({ ...target, ...(timed ? { durationMs: 10000 } : {}) });
        fail('stop');
        time = timed ? 11100 : 63000;
        const stop = service.stopCapture(target.serial);
        if (timed) await expect(stop).resolves.toMatchObject({ sizeBytes: 220 });
        else await expect(stop).rejects.toMatchObject({ code: 'capture_failed' });
        expect(service.listCaptures()).toHaveLength(timed ? 1 : 0);
      } finally {
        await service.close();
      }
    },
  );
  it('guards HTTP prepare and exposes only safe status fields to HTTP and MCP', async () => {
    const { adb, androidCli, store, resolver, dir } = await traceHarness();
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb,
      androidCli,
      systemTraceOptions: { store, resolver },
    });
    const { port } = await server.listen();
    const url = `http://127.0.0.1:${port}/api/system-trace`;
    const prepare = (headers: Record<string, string>, extra = {}) =>
      fetch(url + '/prepare', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ ...target, ...extra }),
      });
    try {
      expect((await prepare({ origin: 'https://example.org' })).status).toBe(403);
      expect((await prepare({}, { activity: '--help' })).status).toBe(400);
      expect((await prepare({}, { enable: ['cpu.bad'] })).status).toBe(400);
      expect((await prepare({}, { compose: true })).status).toBe(200);
      const body = await (await fetch(url)).json();
      expect(body).toMatchObject({
        preparedSessions: [{ sessionId: `lionscope-${port}-st-1` }],
        capabilities: { prepareSupported: true, composeTracing: true },
      });
      expect(JSON.stringify(body)).not.toContain(dir);
      expect(await callTool(server.agent, 'get_system_trace', {}, false)).toMatchObject({
        ok: true,
        result: { preparedSessions: [target] },
      });
      await server.systemTrace.startCapture(target);
      const { id } = await server.systemTrace.stopCapture(target.serial);
      const pin = (headers: Record<string, string>) =>
        fetch(url, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ id, kept: true }),
        });
      expect((await pin({})).status).toBe(403);
      expect((await pin({ [SETTINGS_HEADER]: '1' })).status).toBe(200);
      expect(store.get(id)?.kept).toBe(true);
    } finally {
      await server.close();
    }
  });
});

it('reloads private metadata, evicts only unkept traces, rejects path traversal and symlinks', async () => {
  const dir = await makeTempDir();
  const options = { baseTmpDir: dir, maxTraces: 2, maxDiskBytes: 440 };
  let store = new SystemTraceStore(options);
  async function add(id: string) {
    const filePath = await store.traceFilePath(id);
    await copyFile(FIXTURE_TRACE, filePath);
    return store.add({
      ...target,
      id,
      filePath,
      pid: null,
      apiLevel: 31,
      apiSupport: evaluatePerfettoApiSupport(31),
      startedAt: 1,
      stoppedAt: 2,
      durationCapMs: 5000,
      sizeBytes: 220,
      deviceCleanup: 'deleted',
      parseStatus: 'trace_processor_unconfirmed',
      parsed: null,
    });
  }
  const first = await add('first');
  store.setKept('first', true);
  await add('second');
  await store.close();
  const folder = path.dirname(first.filePath);
  const old = path.join(folder, 'old.tmp.pftrace');
  const fresh = path.join(folder, 'fresh.tmp.pftrace');
  await writeFile(old, 'stale');
  await utimes(old, 1, 1);
  await writeFile(fresh, 'active');
  await chmod(first.filePath, 0o666);
  if (process.platform !== 'win32') {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(new SystemTraceStore(options).get('first')?.kept).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
    expect((await stat(first.filePath)).mode & 0o777).toBe(0o666);
  }
  store = new SystemTraceStore(options);
  expect(store.get('first')?.kept).toBe(true);
  await expect(stat(old)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await stat(fresh)).size).toBe(6);
  await add('third');
  expect(store.list().map((c) => c.id)).toEqual(['first', 'third']);
  store.setKept('third', true);
  await expect(add('fourth')).rejects.toThrow(/quota/);
  await expect(store.traceFilePath('../bad')).rejects.toThrow();
  if (process.platform !== 'win32') {
    const meta = path.join(path.dirname(first.filePath), 'first.meta.json');
    for (const file of [first.filePath, meta]) expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(meta))).mode & 0o777).toBe(0o700);
    await rm(meta);
    await symlink(first.filePath, meta);
    expect(new SystemTraceStore(options).get('first')).toBeNull();
  }
});
