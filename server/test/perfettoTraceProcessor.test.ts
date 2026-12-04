import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChildProcessLike } from '../src/adb/adb.ts';
import { runTraceProcessorCommand } from '../src/cli/traceProcessorCommand.ts';
import { PerfettoError } from '../src/perfetto/errors.ts';
import { buildPerfettoQuerySql, parsePerfettoQueryOutput, SECTION_MARKER } from '../src/perfetto/queries.ts';
import { cleanTraceProcessorEnv, runTraceProcessorQueries } from '../src/perfetto/traceProcessor.ts';
import {
  TRACE_PROCESSOR_ENV,
  TRACE_PROCESSOR_MANIFEST,
  TRACE_PROCESSOR_VERSION,
} from '../src/perfetto/traceProcessorManifest.ts';
import type { TraceProcessorManifestEntry } from '../src/perfetto/traceProcessorManifest.ts';
import { cachePathForEntry, TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';

const FIXTURE_TRACE = fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-tp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeManifestEntry(payload: Buffer): TraceProcessorManifestEntry {
  return {
    arch: 'mac-arm64',
    platform: process.platform,
    nodeArch: process.arch,
    fileName: process.platform === 'win32' ? 'trace_processor_shell.exe' : 'trace_processor_shell',
    fileSize: payload.byteLength,
    url: 'https://example.invalid/perfetto/v59.1/trace_processor_shell',
    sha256: createHash('sha256').update(payload).digest('hex'),
  };
}

function fakeResponse(body: Buffer, status = 200): Response {
  return new Response(new Uint8Array(body), { status });
}

class FakeChildProcess extends EventEmitter implements ChildProcessLike {
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

describe('trace_processor_shell manifest & resolver', () => {
  it('pins v59.1 SHA-256 checksums for all supported host platforms', () => {
    expect(TRACE_PROCESSOR_VERSION).toBe('v59.1');
    expect(TRACE_PROCESSOR_MANIFEST.length).toBeGreaterThanOrEqual(5);
    for (const entry of TRACE_PROCESSOR_MANIFEST) {
      expect(entry.url).toContain('/v59.1/');
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.fileSize).toBeGreaterThan(10_000_000);
    }
  });

  it('never downloads silently on resolve() and returns confirmation_required with pinned metadata', async () => {
    const cacheDir = await makeTempDir();
    let fetchCalls = 0;
    const resolver = new TraceProcessorResolver({
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      cacheDir,
      fetch: async () => {
        fetchCalls += 1;
        return fakeResponse(Buffer.from('should-never-be-called'));
      },
    });

    const result = await resolver.resolve();
    expect(fetchCalls).toBe(0);
    expect(result.status).toBe('confirmation_required');
    if (result.status === 'confirmation_required') {
      expect(result.version).toBe('v59.1');
      expect(result.arch).toBe('mac-arm64');
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.installCommand).toBe('lionscope trace-processor install');
    }
  });

  it('uses LIONSCOPE_TRACE_PROCESSOR override without checking cache or downloading', async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, 'custom-tp');
    await writeFile(binary, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    let fetchCalls = 0;
    const resolver = new TraceProcessorResolver({
      env: { [TRACE_PROCESSOR_ENV]: binary },
      cacheDir: dir,
      fetch: async () => {
        fetchCalls += 1;
        return fakeResponse(Buffer.alloc(0));
      },
    });

    const result = await resolver.resolve();
    expect(fetchCalls).toBe(0);
    expect(result).toEqual({
      status: 'ready',
      source: 'env',
      path: binary,
      version: 'custom',
    });
  });

  it('returns invalid_override without throwing for a missing LIONSCOPE_TRACE_PROCESSOR path, while downloadConfirmed refuses', async () => {
    const dir = await makeTempDir();
    const resolver = new TraceProcessorResolver({
      env: { [TRACE_PROCESSOR_ENV]: path.join(dir, 'does-not-exist') },
      cacheDir: dir,
    });
    const resolved = await resolver.resolve();
    expect(resolved).toMatchObject({
      status: 'invalid_override',
      envVar: TRACE_PROCESSOR_ENV,
    });
    await expect(resolver.downloadConfirmed()).rejects.toThrow(PerfettoError);
  });

  it('memoizes cache SHA-256 across repeated resolve() status reads and re-hashes on resolveForExecution() or file change', async () => {
    const cacheDir = await makeTempDir();
    const payload = Buffer.from('#!/bin/sh\necho cached-binary-v59\n');
    const entry = fakeManifestEntry(payload);
    const cachedPath = cachePathForEntry(cacheDir, entry);
    await mkdir(path.dirname(cachedPath), { recursive: true });
    await writeFile(cachedPath, payload, { mode: 0o755 });
    await chmod(cachedPath, 0o755);

    let hashCalls = 0;
    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      hashFile: async (filePath) => {
        hashCalls += 1;
        const data = await readFile(filePath);
        return { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.byteLength };
      },
    });

    expect((await resolver.resolve()).status).toBe('ready');
    expect((await resolver.resolve()).status).toBe('ready');
    expect((await resolver.resolve()).status).toBe('ready');
    expect(hashCalls).toBe(1);

    // Execution path strictly re-hashes every time.
    expect((await resolver.resolveForExecution()).status).toBe('ready');
    expect(hashCalls).toBe(2);

    // Tampering (same byte length, changed contents + mtime) is detected on resolveForExecution().
    await writeFile(cachedPath, Buffer.from('#!/bin/sh\necho EVIL!!-binary-v59\n'), { mode: 0o755 });
    expect((await resolver.resolveForExecution()).status).toBe('confirmation_required');
    expect(hashCalls).toBe(3);
  });

  it('downloads only after explicit confirmation, verifies size and SHA-256, and caches for reuse', async () => {
    const cacheDir = await makeTempDir();
    const payload = Buffer.from('#!/bin/sh\necho synthetic-trace-processor\n');
    const entry = fakeManifestEntry(payload);
    let fetchCalls = 0;
    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      fetch: async () => {
        fetchCalls += 1;
        return fakeResponse(payload);
      },
    });

    expect((await resolver.resolve()).status).toBe('confirmation_required');
    expect(fetchCalls).toBe(0);

    const installed = await resolver.downloadConfirmed();
    expect(fetchCalls).toBe(1);
    expect(installed.status).toBe('ready');
    expect(installed.source).toBe('cache');
    expect(installed.path).toBe(cachePathForEntry(cacheDir, entry));
    expect(installed.sha256).toBe(entry.sha256);

    // Subsequent resolve hits verified cache without fetching.
    const cached = await resolver.resolve();
    expect(fetchCalls).toBe(1);
    expect(cached).toEqual(installed);
  });

  it('rejects SHA-256 mismatch and oversized download streams without leaving a cached binary', async () => {
    const cacheDir = await makeTempDir();
    const expected = Buffer.from('good-binary-bytes');
    const entry = fakeManifestEntry(expected);

    const badHashResolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      fetch: async () => fakeResponse(Buffer.from('evil-binary-bytes')),
    });
    await expect(badHashResolver.downloadConfirmed()).rejects.toMatchObject({
      code: 'trace_processor_unavailable',
      message: expect.stringContaining('SHA-256 mismatch'),
    });
    expect((await badHashResolver.resolve()).status).toBe('confirmation_required');

    const oversizedResolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      fetch: async () => fakeResponse(Buffer.concat([expected, Buffer.from('extra')])),
    });
    await expect(oversizedResolver.downloadConfirmed()).rejects.toMatchObject({
      code: 'trace_processor_unavailable',
      message: expect.stringContaining('exceeded expected size'),
    });
  });

  it('aborts stalled downloads after downloadIdleTimeoutMs and removes temp files (nit N1)', async () => {
    const cacheDir = await makeTempDir();
    const expected = Buffer.from('0123456789abcdef');
    const entry = fakeManifestEntry(expected);

    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      downloadIdleTimeoutMs: 40,
      downloadMaxTimeoutMs: 5_000,
      fetch: async (_url, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            // Emit one partial chunk, then stall forever until aborted by idle timer.
            controller.enqueue(new Uint8Array(expected.subarray(0, 4)));
            init?.signal?.addEventListener(
              'abort',
              () => {
                controller.error(init.signal?.reason ?? new Error('aborted'));
              },
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200 });
      },
    });

    await expect(resolver.downloadConfirmed()).rejects.toMatchObject({
      code: 'trace_processor_unavailable',
      message: expect.stringContaining('stalled'),
    });

    const targetDir = path.join(cacheDir, entry.sha256);
    const files = await readdir(targetDir);
    expect(files.filter((f) => f.startsWith('.download-'))).toEqual([]);
    expect((await resolver.resolve()).status).toBe('confirmation_required');
  });

  it('aborts slow-drip downloads after downloadMaxTimeoutMs even while chunks keep arriving (nit N1)', async () => {
    const cacheDir = await makeTempDir();
    const expected = Buffer.alloc(64, 0x61);
    const entry = fakeManifestEntry(expected);

    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      downloadIdleTimeoutMs: 500,
      downloadMaxTimeoutMs: 80,
      fetch: async (_url, init) => {
        let timer: ReturnType<typeof setInterval> | null = null;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let offset = 0;
            timer = setInterval(() => {
              if (offset < expected.length) {
                controller.enqueue(new Uint8Array(expected.subarray(offset, offset + 1)));
                offset += 1;
              }
            }, 15);
            init?.signal?.addEventListener(
              'abort',
              () => {
                if (timer) clearInterval(timer);
                controller.error(init.signal?.reason ?? new Error('aborted'));
              },
              { once: true },
            );
          },
          cancel() {
            if (timer) clearInterval(timer);
          },
        });
        return new Response(body, { status: 200 });
      },
    });

    await expect(resolver.downloadConfirmed()).rejects.toMatchObject({
      code: 'trace_processor_unavailable',
      message: expect.stringContaining('exceeded'),
    });

    const targetDir = path.join(cacheDir, entry.sha256);
    const files = await readdir(targetDir);
    expect(files.filter((f) => f.startsWith('.download-'))).toEqual([]);
    expect((await resolver.resolve()).status).toBe('confirmation_required');
  });

  it('detects and removes a corrupted cached binary instead of executing it', async () => {
    const cacheDir = await makeTempDir();
    const expected = Buffer.from('expected-binary-1234');
    const entry = fakeManifestEntry(expected);
    const cachedPath = cachePathForEntry(cacheDir, entry);
    await mkdir(path.dirname(cachedPath), { recursive: true });
    await writeFile(cachedPath, Buffer.from('tampered-binary-1234'), { mode: 0o755 });
    await chmod(cachedPath, 0o755);

    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
    });
    const resolved = await resolver.resolve();
    expect(resolved.status).toBe('confirmation_required');
    await expect(readFile(cachedPath)).rejects.toThrow();
  });

  it('CLI trace-processor install requires confirmation on non-TTY unless --yes is passed', async () => {
    const cacheDir = await makeTempDir();
    const payload = Buffer.from('cli-binary-content');
    const entry = fakeManifestEntry(payload);
    let fetchCalls = 0;
    const resolver = new TraceProcessorResolver({
      env: {},
      cacheDir,
      manifestEntryOverride: entry,
      fetch: async () => {
        fetchCalls += 1;
        return fakeResponse(payload);
      },
    });

    const out1: string[] = [];
    const err1: string[] = [];
    const stdin1 = new PassThrough() as PassThrough & { isTTY?: boolean };
    stdin1.isTTY = false;
    const code1 = await runTraceProcessorCommand(['install'], {
      resolver,
      stdin: stdin1,
      stdout: new PassThrough().on('data', (d) => out1.push(String(d))),
      stderr: new PassThrough().on('data', (d) => err1.push(String(d))),
    });
    expect(code1).toBe(1);
    expect(fetchCalls).toBe(0);
    expect(err1.join('')).toContain('One-time confirmation required');

    const out2: string[] = [];
    const code2 = await runTraceProcessorCommand(['install', '--yes'], {
      resolver,
      stdin: stdin1,
      stdout: new PassThrough().on('data', (d) => out2.push(String(d))),
      stderr: new PassThrough(),
    });
    expect(code2).toBe(0);
    expect(fetchCalls).toBe(1);
    expect(out2.join('')).toContain('Verified and installed');
  });
});

describe('version-tolerant Perfetto SQL queries & trace_processor runner', () => {
  it('picks app process by PID first, includes FrameTimeline on API 31+, skips it on API 29–30, and uses GLOB for SF counters', () => {
    const sql31 = buildPerfettoQuerySql({ packageName: 'com.example.shop', pid: 4321, apiLevel: 31 });
    expect(sql31).toContain('WHERE pid = 4321');
    expect(sql31).toContain("WHERE name = 'com.example.shop'");
    expect(sql31).toContain('actual_frame_timeline_slice');
    expect(sql31).toContain('android_is_app_jank_type');
    expect(sql31).toContain('android_frames');
    expect(sql31).toContain("GLOB 'HW_VSYNC*'");
    expect(sql31).toContain("GLOB '*FrameMissed*'");

    const sql29 = buildPerfettoQuerySql({ packageName: 'com.example.shop', pid: 4321, apiLevel: 29 });
    expect(sql29).toContain('WHERE pid = 4321');
    expect(sql29).not.toContain('actual_frame_timeline_slice');
    expect(sql29).not.toContain('android_is_app_jank_type');
    expect(sql29).toContain('android_frames');
    expect(sql29).toContain("GLOB 'HW_VSYNC*'");
    expect(sql29).toContain("GLOB '*FrameMissed*'");

    const sql30 = buildPerfettoQuerySql({ packageName: 'com.example.shop', pid: null, apiLevel: 30 });
    expect(sql30).not.toContain('actual_frame_timeline_slice');
    expect(sql30).toContain("WHERE name = 'com.example.shop'");
  });

  it('strips AI_AGENT and CLAUDECODE from child env', () => {
    const clean = cleanTraceProcessorEnv({
      PATH: '/usr/bin',
      HOME: '/tmp',
      AI_AGENT: '1',
      CLAUDECODE: '1',
      SECRET_TOKEN: 'hidden',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.AI_AGENT).toBeUndefined();
    expect(clean.CLAUDECODE).toBeUndefined();
    expect(clean.SECRET_TOKEN).toBeUndefined();
  });

  it('parses multi-section CSV output preserving nanosecond timestamps as decimal strings and capping memory', () => {
    const csv = [
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","target"`,
      '"upid","pid","process_name","matched_by_pid","main_utid"',
      '12,4321,"com.example.shop",1,120',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","bounds"`,
      '"trace_start_ns","trace_end_ns","trace_start_mono_ns","trace_end_mono_ns","trace_start_realtime_ns","trace_end_realtime_ns"',
      '100000000500,100025000500,100000000000,100025000000,1733400000000000000,1733400000025000000',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","slices"`,
      '"id","ts","mono_ns","dur","depth","parent_id","name","utid","tid","thread_name"',
      '1,100010000500,100010000000,15000000,0,[NULL],"Choreographer#doFrame",120,4321,"com.example.shop"',
      '2,100012000500,100012000000,6000000,1,1,"inflate ""item_row""",120,4321,"com.example.shop"',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","thread_states"`,
      '"ts","mono_ns","dur","state","io_wait","blocked_function"',
      '100010000500,100010000000,4000000,"Running",0,[NULL]',
      '100014000500,100014000000,11000000,"D",1,"ext4_sync_file"',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","frame_timeline"`,
      '"ts","mono_ns","dur","token","jank_type","present_type","app_jank","sf_jank"',
      '100010000500,100010000000,24000000,"101","App Deadline Missed","Late Present",1,0',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","cpu_frames"`,
      '"frame_id","ts","mono_ns","dur","do_frame_id","draw_frame_id","ui_thread_utid","render_thread_utid"',
      '101,100010000500,100010000000,15000000,1,9,120,121',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","vsync"`,
      '"vsync_period_ns","sample_count"',
      '16666667,120',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","sf_counters"`,
      '"name","min_val","max_val","sample_count"',
      '"PrevFrameMissed",0,1,20',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","gc"`,
      '"gc_ts","mono_ns","gc_dur","gc_type","reclaimed_mb","gc_running_dur"',
      '100015000500,100015000000,7900000,"young concurrent copying",4.6,5100000',
      '"__ls_marker","section"',
      `"${SECTION_MARKER}","gc_waits"`,
      '"ts","mono_ns","dur","name"',
      '100016000500,100016000000,1200000,"WaitForGcToComplete blocked"',
    ].join('\n');

    const parsed = parsePerfettoQueryOutput(csv, { frameTimelineQueried: true });
    expect(parsed.target).toEqual({
      upid: 12,
      pid: 4321,
      processName: 'com.example.shop',
      matchedByPid: true,
      mainUtid: 120,
    });
    expect(parsed.bounds.traceStartMonoNs).toBe('100000000000');
    expect(parsed.bounds.traceStartRealtimeNs).toBe('1733400000000000000');
    expect(parsed.slices).toHaveLength(2);
    expect(parsed.slices[1]?.name).toBe('inflate "item_row"');
    expect(parsed.threadStates).toHaveLength(2);
    expect(parsed.threadStates[1]?.ioWait).toBe(true);
    expect(parsed.threadStates[1]?.blockedFunction).toBe('ext4_sync_file');
    expect(parsed.frameTimeline).toHaveLength(1);
    expect(parsed.frameTimeline[0]?.appJank).toBe(true);
    expect(parsed.cpuFrames).toHaveLength(1);
    expect(parsed.vsyncPeriodNs).toBe(16666667);
    expect(parsed.surfaceFlingerCounters).toEqual([
      { name: 'PrevFrameMissed', minVal: 0, maxVal: 1, sampleCount: 20 },
    ]);
    expect(parsed.gcEvents).toHaveLength(1);
    expect(parsed.gcEvents[0]?.reclaimedMb).toBe(4.6);
    expect(parsed.gcWaits).toHaveLength(1);
    expect(parsed.truncated).toBe(false);

    // Enforces memory cap cleanly with truncated = true.
    const capped = parsePerfettoQueryOutput(csv, { frameTimelineQueried: true, maxBytes: 250 });
    expect(capped.truncated).toBe(true);
    expect(capped.estimatedBytes).toBeLessThanOrEqual(250);
  });

  it('invokes trace_processor_shell with --no-agent --format csv against the committed fixture trace', async () => {
    let seenArgs: readonly string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    const parsed = await runTraceProcessorQueries({
      binaryPath: '/fake/trace_processor_shell',
      tracePath: FIXTURE_TRACE,
      packageName: 'com.example.shop',
      pid: 1234,
      apiLevel: 31,
      spawnProcess: (_bin, args, opts) => {
        seenArgs = args;
        seenEnv = opts.env;
        const child = new FakeChildProcess();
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

    expect(seenArgs).toContain('query');
    expect(seenArgs).toContain('--no-agent');
    expect(seenArgs).toContain('--format');
    expect(seenArgs).toContain('csv');
    expect(seenArgs).toContain(FIXTURE_TRACE);
    expect(seenEnv.AI_AGENT).toBeUndefined();
    expect(parsed.target?.pid).toBe(1234);
  });

  it('rejects traces exceeding the 128 MB cap before spawning trace_processor_shell', async () => {
    let spawned = false;
    await expect(
      runTraceProcessorQueries({
        binaryPath: '/fake/trace_processor_shell',
        tracePath: FIXTURE_TRACE,
        packageName: 'com.example.shop',
        pid: 1234,
        apiLevel: 31,
        maxTraceBytes: 10, // fixture is 220 bytes > 10
        spawnProcess: () => {
          spawned = true;
          return new FakeChildProcess();
        },
      }),
    ).rejects.toMatchObject({ code: 'trace_too_large' });
    expect(spawned).toBe(false);
  });
});
