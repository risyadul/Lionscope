import { EventEmitter } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Adb, ChildProcessLike } from '../src/adb/adb.ts';
import { TRACED_ENABLE_COMMAND } from '../src/perfetto/errors.ts';
import { SECTION_MARKER } from '../src/perfetto/queries.ts';
import { DEVICE_TRACE_PATH, SystemTraceService } from '../src/perfetto/systemTraceService.ts';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import { decodeTraceConfig } from '../src/perfetto/traceConfig.ts';
import { TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';

const FIXTURE_TRACE = fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url));

class FakeSpawnedProcess extends EventEmitter implements ChildProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

interface FakePerfettoDevice {
  apiLevel: number;
  tracedState: string;
  rmDenied?: boolean;
  /** Number of `/proc/<pid>` polls that report `alive` before `gone`. */
  alivePollsBeforeExit?: number;
  remoteTraceBytes?: number;
  perfettoPid?: number;
  /** Optional hook awaited before returning `getprop ro.build.version.sdk`. */
  onProbe?: () => Promise<void>;
  /** Optional hook awaited before returning `perfetto --background` PID. */
  onSpawnBackground?: () => Promise<void>;
  /** Optional hook for `/proc/<pid>` polls; return a string or throw to simulate transient adb failure. */
  onProcPoll?: (attempt: number, options?: { signal?: AbortSignal }) => Promise<string> | string;
  /** Optional hook awaited before returning `rm -f`. */
  onRm?: () => Promise<void>;
}

class FakePerfettoAdb implements Adb {
  readonly path = '/fake/adb';
  readonly commands: string[] = [];
  readonly stdinPayloads: Array<{ args: readonly string[]; bytes: Buffer }> = [];
  private procAliveRemaining: number;
  private procPollAttempts = 0;
  private pulledBeforeGone = false;
  private procGoneSeen = false;

  constructor(private readonly device: FakePerfettoDevice) {
    this.procAliveRemaining = device.alivePollsBeforeExit ?? 0;
  }

  get wasPulledBeforeProcessExited(): boolean {
    return this.pulledBeforeGone;
  }

  async exec(args: readonly string[], options?: { signal?: AbortSignal }): Promise<string> {
    const joined = args.join(' ');
    this.commands.push(joined);

    // Ensure Lionscope NEVER attempts to set persist.traced.enable.
    if (joined.includes('persist.traced.enable')) {
      throw new Error('BUG: Lionscope must never set persist.traced.enable');
    }
    if (options?.signal?.aborted) {
      throw new Error(`adb ${joined} aborted`);
    }

    if (args[2] === 'pull') {
      if (!this.procGoneSeen) this.pulledBeforeGone = true;
      const remote = args[3]!;
      const local = args[4]!;
      expect(remote).toBe(DEVICE_TRACE_PATH);
      await copyFile(FIXTURE_TRACE, local);
      return '1 file pulled';
    }

    if (args[2] === 'shell') {
      const cmd = args[3] ?? '';
      if (cmd === 'getprop ro.build.version.sdk') {
        if (this.device.onProbe) await this.device.onProbe();
        return `${this.device.apiLevel}\n`;
      }
      if (cmd === 'getprop init.svc.traced') return `${this.device.tracedState}\n`;
      if (cmd.startsWith('kill -TERM ') || cmd.startsWith('kill -KILL ')) return '';
      if (cmd.startsWith('[ -d /proc/')) {
        this.procPollAttempts += 1;
        if (this.device.onProcPoll) {
          const custom = await this.device.onProcPoll(this.procPollAttempts, options);
          if (custom.trim() === 'gone') this.procGoneSeen = true;
          return custom;
        }
        if (this.procAliveRemaining > 0) {
          this.procAliveRemaining -= 1;
          return 'alive\n';
        }
        this.procGoneSeen = true;
        return 'gone\n';
      }
      if (cmd.startsWith('wc -c < ')) {
        const bytes = this.device.remoteTraceBytes ?? (await stat(FIXTURE_TRACE)).size;
        return `${bytes}\n`;
      }
      if (cmd.startsWith('rm -f ')) {
        if (this.device.onRm) await this.device.onRm();
        if (this.device.rmDenied) {
          throw new Error('rm: Permission denied');
        }
        return '';
      }
    }
    return '';
  }

  spawn(args: readonly string[]): ChildProcessLike {
    const joined = args.join(' ');
    this.commands.push(joined);
    if (joined.includes('persist.traced.enable')) {
      throw new Error('BUG: Lionscope must never set persist.traced.enable');
    }

    const child = new FakeSpawnedProcess();
    const chunks: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stdin.on('end', () => {
      const bytes = Buffer.concat(chunks);
      this.stdinPayloads.push({ args, bytes });
      const cmd = args.at(-1) ?? '';
      const finish = () => {
        if (cmd.includes('--background')) {
          child.stdout.end(`${this.device.perfettoPid ?? 9876}\n`);
        } else {
          child.stdout.end();
        }
        child.stderr.end();
        child.emit('exit', 0, null);
      };
      if (cmd.includes('--background') && this.device.onSpawnBackground) {
        void this.device.onSpawnBackground().then(finish);
      } else {
        finish();
      }
    });
    return child;
  }

  async reverse(): Promise<void> {}
  async removeReverse(): Promise<void> {}
}

const cleanupDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-cap-test-'));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Perfetto capture lifecycle with fake adb and fixture trace', () => {
  it('returns typed traced_disabled error with adb command and never sets persist.traced.enable', async () => {
    const adb = new FakePerfettoAdb({ apiLevel: 29, tracedState: 'stopped' });
    const cacheDir = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir }),
      store: new SystemTraceStore({ baseTmpDir: cacheDir }),
      stopPollMs: 5,
    });

    await expect(
      service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' }),
    ).rejects.toMatchObject({
      code: 'traced_disabled',
      message: expect.stringContaining(TRACED_ENABLE_COMMAND),
      details: expect.objectContaining({ enableCommand: TRACED_ENABLE_COMMAND }),
    });

    expect(adb.commands.some((c) => c.includes('persist.traced.enable'))).toBe(false);
    expect(adb.stdinPayloads).toHaveLength(0);
    await service.close();
  });

  it('rejects API 28 with typed unsupported_api error before touching perfetto', async () => {
    const adb = new FakePerfettoAdb({ apiLevel: 28, tracedState: 'running' });
    const cacheDir = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir }),
      store: new SystemTraceStore({ baseTmpDir: cacheDir }),
    });

    await expect(
      service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' }),
    ).rejects.toMatchObject({ code: 'unsupported_api' });
    expect(adb.stdinPayloads).toHaveLength(0);
    await service.close();
  });

  it('sends binary TraceConfig via stdin, waits for /proc/<pid> exit before pulling, deletes on API 31, and never downloads trace_processor silently', async () => {
    const adb = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      alivePollsBeforeExit: 3,
      perfettoPid: 5544,
    });
    const tempBase = await makeTempDir();
    let fetchCalls = 0;
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({
        env: {},
        platform: 'darwin',
        arch: 'arm64',
        cacheDir: tempBase,
        fetch: async () => {
          fetchCalls += 1;
          return new Response(new Uint8Array(0), { status: 500 });
        },
      }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    const active = await service.startCapture({
      serial: 'emulator-5554',
      packageName: 'com.example.shop',
      pid: 1234,
      durationMs: 30_000,
    });
    expect(active.state).toBe('recording');
    expect(active.apiLevel).toBe(31);
    expect(active.apiSupport.frameTimeline).toBe(true);

    // Verify binary TraceConfig sent on stdin decodes cleanly.
    expect(adb.stdinPayloads).toHaveLength(1);
    expect(adb.stdinPayloads[0]!.args).toEqual([
      '-s',
      'emulator-5554',
      'shell',
      '-T',
      '-e',
      'none',
      `perfetto -c - --background -o ${DEVICE_TRACE_PATH}`,
    ]);
    const decoded = decodeTraceConfig(adb.stdinPayloads[0]!.bytes);
    expect(decoded.duration_ms).toBe(30_000);
    expect(decoded.data_sources[0]?.config?.ftrace_config?.atrace_apps).toEqual(['com.example.shop']);

    // One capture per device enforced.
    await expect(
      service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' }),
    ).rejects.toMatchObject({ code: 'capture_in_progress' });

    const record = await service.stopCapture('emulator-5554');
    expect(adb.wasPulledBeforeProcessExited).toBe(false);
    expect(adb.commands.filter((c) => c.includes('[ -d /proc/5544 ]')).length).toBe(4);
    expect(adb.commands).toContain(`-s emulator-5554 shell kill -TERM 5544`);
    expect(adb.commands).toContain(`-s emulator-5554 shell rm -f ${DEVICE_TRACE_PATH}`);
    expect(record.deviceCleanup).toBe('deleted');
    expect(record.parseStatus).toBe('trace_processor_unconfirmed');
    expect(fetchCalls).toBe(0);

    // Local pulled file matches fixture bytes.
    const pulled = await readFile(record.filePath);
    const fixture = await readFile(FIXTURE_TRACE);
    expect(pulled.equals(fixture)).toBe(true);

    const filePath = record.filePath;
    await service.close();
    expect((await stat(filePath)).size).toBeGreaterThan(0);
  });

  it('uses fixed lionscope.pftrace and shrinks with minimal ~0.1 s trace on API 29 (when rm is not permitted)', async () => {
    const adb = new FakePerfettoAdb({
      apiLevel: 29,
      tracedState: 'running',
      rmDenied: true,
      alivePollsBeforeExit: 1,
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    await service.startCapture({
      serial: 'emulator-5556',
      packageName: 'com.example.shop',
      pid: 1234,
      durationMs: 20_000,
    });
    const record = await service.stopCapture('emulator-5556');

    expect(record.apiLevel).toBe(29);
    expect(record.apiSupport.frameTimeline).toBe(false);
    expect(record.apiSupport.jankSource).toBe('sdk_frame_metrics');
    expect(record.deviceCleanup).toBe('shrunk');
    // Should NOT attempt `rm -f` on API 29, and SHOULD send the minimal shrink config on stdin.
    expect(adb.commands.some((c) => c.includes('rm -f'))).toBe(false);
    expect(adb.stdinPayloads).toHaveLength(2);
    const shrinkDecoded = decodeTraceConfig(adb.stdinPayloads[1]!.bytes);
    expect(shrinkDecoded.duration_ms).toBe(100);
    expect(shrinkDecoded.data_sources).toEqual([]);

    await service.close();
  });

  it('falls back to shrink when rm is unexpectedly denied on API 30', async () => {
    const adb = new FakePerfettoAdb({
      apiLevel: 30,
      tracedState: 'running',
      rmDenied: true,
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    await service.startCapture({ serial: 'emulator-5558', packageName: 'com.example.shop' });
    const record = await service.stopCapture('emulator-5558');
    expect(record.deviceCleanup).toBe('shrunk');
    expect(adb.stdinPayloads).toHaveLength(2);
    await service.close();
  });

  it('parses automatically when LIONSCOPE_TRACE_PROCESSOR is configured and enforces 3-capture store cap', async () => {
    const tempBase = await makeTempDir();
    const fakeBin = path.join(tempBase, 'trace_processor_shell');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

    const adb = new FakePerfettoAdb({ apiLevel: 31, tracedState: 'running' });
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({
        env: { LIONSCOPE_TRACE_PROCESSOR: fakeBin },
        cacheDir: tempBase,
      }),
      store: new SystemTraceStore({ baseTmpDir: tempBase, maxTraces: 3 }),
      stopPollMs: 5,
      spawnTraceProcessor: () => {
        const child = new FakeSpawnedProcess();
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
    });

    const ids: string[] = [];
    const paths: string[] = [];
    for (let i = 0; i < 4; i++) {
      await service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop', pid: 1234 });
      const rec = await service.stopCapture('emulator-5554');
      expect(rec.parseStatus).toBe('parsed');
      expect(rec.parsed?.target?.pid).toBe(1234);
      ids.push(rec.id);
      paths.push(rec.filePath);
    }

    // Store evicted the oldest capture (ids[0]) and deleted its file on disk.
    expect(service.listCaptures().map((c) => c.id)).toEqual(ids.slice(1));
    await expect(stat(paths[0]!)).rejects.toThrow();
    expect((await stat(paths[3]!)).size).toBeGreaterThan(0);

    await service.close();
  });

  it('rejects two concurrent startCapture calls on the same device and spawns only one perfetto process (finding 1)', async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const adb = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      perfettoPid: 4444,
      onProbe: () => probeGate,
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    const first = service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    const second = service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });

    await expect(second).rejects.toMatchObject({ code: 'capture_in_progress' });
    releaseProbe();
    const active = await first;
    expect(active.perfettoPid).toBe(4444);
    expect(adb.stdinPayloads).toHaveLength(1);

    await service.close();
  });

  it('aborts and cleans up an in-flight startCapture if close() runs while perfetto is starting (finding 1)', async () => {
    let enteredSpawn!: () => void;
    const spawnEntered = new Promise<void>((resolve) => {
      enteredSpawn = resolve;
    });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });

    const adb = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      perfettoPid: 6666,
      onSpawnBackground: async () => {
        enteredSpawn();
        await spawnGate;
      },
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    const startPromise = service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    await spawnEntered;

    const closePromise = service.close();
    releaseSpawn();

    await expect(startPromise).rejects.toMatchObject({ code: 'capture_failed' });
    await closePromise;
    expect(adb.commands).toContain('-s emulator-5554 shell kill -TERM 6666');
    expect(adb.commands).toContain(`-s emulator-5554 shell rm -f ${DEVICE_TRACE_PATH}`);
    expect(service.activeCaptures()).toHaveLength(0);
  });

  it('still sends kill -TERM and runs device cleanup when stopCapture is aborted or fails mid-poll (finding 2)', async () => {
    const adb1 = new FakePerfettoAdb({ apiLevel: 31, tracedState: 'running', perfettoPid: 3131 });
    const tempBase = await makeTempDir();
    const service1 = new SystemTraceService({
      adb: adb1,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    await service1.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    const aborted = new AbortController();
    aborted.abort();
    await expect(service1.stopCapture('emulator-5554', { signal: aborted.signal })).rejects.toThrow();

    expect(adb1.commands).toContain('-s emulator-5554 shell kill -TERM 3131');
    expect(adb1.commands).toContain(`-s emulator-5554 shell rm -f ${DEVICE_TRACE_PATH}`);
    expect(service1.activeCaptures()).toHaveLength(0);
    await service1.close();

    // Also test timeout (!exited) branch: escalates to kill -KILL and cleans up device trace file.
    const adb2 = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      perfettoPid: 3232,
      onProcPoll: () => 'alive\n',
    });
    const service2 = new SystemTraceService({
      adb: adb2,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
      stopExitTimeoutMs: 20,
    });

    await service2.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    await expect(service2.stopCapture('emulator-5554')).rejects.toMatchObject({ code: 'capture_failed' });
    expect(adb2.commands).toContain('-s emulator-5554 shell kill -TERM 3232');
    expect(adb2.commands).toContain('-s emulator-5554 shell kill -KILL 3232');
    expect(adb2.commands).toContain(`-s emulator-5554 shell rm -f ${DEVICE_TRACE_PATH}`);
    expect(service2.activeCaptures()).toHaveLength(0);
    await service2.close();
  });

  it('onSessionStarted aborts only that session device and preserves captures on other devices and stored traces (finding 3)', async () => {
    const adb = new FakePerfettoAdb({ apiLevel: 31, tracedState: 'running', perfettoPid: 5001 });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    // Complete a capture on device B so it sits in SystemTraceStore.
    await service.startCapture({ serial: 'emulator-5556', packageName: 'com.example.shop' });
    const storedOnB = await service.stopCapture('emulator-5556');

    // Keep an active capture running on device C and one on device A.
    await service.startCapture({ serial: 'emulator-5558', packageName: 'com.example.shop' });
    await service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });

    // Starting a session on device A must abort ONLY device A, leaving device C active and device B's stored capture intact.
    await service.onSessionStarted('emulator-5554');
    expect(service.activeCapture('emulator-5554')).toBeNull();
    expect(service.activeCapture('emulator-5558')).not.toBeNull();
    expect(service.getCapture(storedOnB.id)?.id).toBe(storedOnB.id);

    await service.close();
  });

  it('keeps the serial reserved while abortCaptureOn cleans up so a new start cannot race with rm -f (finding 6)', async () => {
    let enteredRm!: () => void;
    const rmEntered = new Promise<void>((resolve) => {
      enteredRm = resolve;
    });
    let releaseRm!: () => void;
    const rmGate = new Promise<void>((resolve) => {
      releaseRm = resolve;
    });

    const adb = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      perfettoPid: 7171,
      onRm: async () => {
        enteredRm();
        await rmGate;
      },
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    await service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    const abortPromise = service.abortCaptureOn('emulator-5554');
    await rmEntered;

    // While rm -f is still running, starting another capture on the same serial must be refused.
    await expect(
      service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' }),
    ).rejects.toMatchObject({ code: 'capture_in_progress' });

    releaseRm();
    await abortPromise;

    // Once cleanup finishes, a new capture starts cleanly.
    const next = await service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    expect(next.state).toBe('recording');
    await service.close();
  });

  it('reports cancellation instead of empty-file error when aborted after perfetto exits (nit N4)', async () => {
    const controller = new AbortController();
    const adb = new FakePerfettoAdb({
      apiLevel: 31,
      tracedState: 'running',
      perfettoPid: 8181,
      onProcPoll: () => {
        // Process has exited; caller cancels right as size check begins.
        controller.abort();
        return 'gone\n';
      },
    });
    const tempBase = await makeTempDir();
    const service = new SystemTraceService({
      adb,
      resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempBase }),
      store: new SystemTraceStore({ baseTmpDir: tempBase }),
      stopPollMs: 5,
    });

    await service.startCapture({ serial: 'emulator-5554', packageName: 'com.example.shop' });
    await expect(service.stopCapture('emulator-5554', { signal: controller.signal })).rejects.toMatchObject({
      code: 'capture_failed',
      message: expect.stringContaining('aborted'),
    });
    expect(adb.commands).toContain(`-s emulator-5554 shell rm -f ${DEVICE_TRACE_PATH}`);
    await service.close();
  });
});
