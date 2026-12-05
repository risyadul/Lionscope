import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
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
