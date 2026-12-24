import { parsePackageMetadata } from '../session/appMetadata.ts';
import { isValidPackageName } from '@lionscope/protocol';
import { isProfilerSetupFailure, profilerPackHint } from '../androidCli/profilerFailure.ts';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { adbShell, adbShellArgs, type Adb } from '../adb/adb.ts';
import type { AndroidCli } from '../androidCli/androidCli.ts';
import type { AndroidCliService } from '../androidCli/capabilities.ts';
import type { TraceProcessorResolver } from '../perfetto/traceProcessorResolver.ts';
import {
  gcNote,
  HeapDumpStore,
  HeapError,
  limits,
  openRegular,
  processSchema,
  serialSchema,
  type HeapDump,
} from './heapDumpStore.ts';
import { hprofSummary } from './hprofSummary.ts';
import { perfettoSummary } from './perfettoSummary.ts';

export const captureInput = z
  .object({
    serial: serialSchema.optional(),
    packageName: processSchema.optional(),
    pid: z.number().int().positive().max(2147483647).optional(),
    type: z.enum(['hprof', 'perfetto']).optional(),
    gc: z.boolean().optional(),
    timeoutSeconds: z.number().int().min(10).max(180).optional(),
  })
  .strict();
type Target = { serial: string | null; packageName: string | null };
type Active = {
  controller: AbortController;
  done: Promise<HeapDump>;
  view: { serial: string; packageName: string; type: HeapDump['type'] };
};
async function terminate(cli: AndroidCli, serial: string, session: string) {
  await cli
    .exec(['profiler', 'session', 'terminate', '--device', serial, '--session', session], {
      timeoutMs: 5000,
      maxBufferBytes: 65536,
    })
    .catch(() => undefined);
}

export class HeapDumpService {
  private seq = Date.now();
  private active = new Map<string, Active>();
  private closed = false;
  private sweep = Promise.resolve();
  constructor(
    private readonly adb: Adb,
    private readonly androidCli: AndroidCliService,
    private readonly resolver: TraceProcessorResolver,
    private readonly port: () => number,
    readonly store = new HeapDumpStore(),
  ) {}
  start() {
    this.sweep = this.recover().catch(() => undefined);
  }
  private async recover() {
    // Only act on IDs with our private ownership marker. The CLI list is human-readable
    // and may include arbitrary process names, unrelated devices and other servers.
    const root = await this.store.directory(false);
    const owned = new RegExp('^lionscope-' + this.port() + '-hd-[0-9]+$');
    const names = (await readdir(root, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && owned.test(entry.name),
    );
    if (!names.length || this.closed) return;
    const status = await this.androidCli.probe();
    const cli = this.androidCli.runner();
    if (!status.capabilities.profilerSession || !cli || this.closed) return;

    const { stdout } = await cli.exec(['profiler', 'session', 'list'], {
      timeoutMs: 5000,
      maxBufferBytes: 256 * 1024,
    });
    const ids = new Set(stdout.match(/[\w-]+/g));
    for (const { name } of names) {
      const dir = path.join(root, name);
      try {
        if (ids.has(name)) {
          const marker = await openRegular(path.join(dir, 'serial'), 1024);
          try {
            await terminate(cli, serialSchema.parse(await marker.handle.readFile('utf8')), name);
          } finally {
            await marker.handle.close();
          }
        }
      } catch {
        // An invalid marker must not prevent cleanup of other owned sessions.
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
  private async api(serial: string, signal?: AbortSignal) {
    const value = (
      await adbShell(this.adb, serial, 'getprop ro.build.version.sdk', { timeoutMs: 5000, signal })
    ).trim();
    return /^\d{1,3}$/.test(value) ? Number(value) : null;
  }
  async list(serial: string | null, packageName?: string | null) {
    const ready = (await this.androidCli.probe()).capabilities.heapdump;
    const device = serial && serialSchema.safeParse(serial).success ? serial : null;
    const [apiLevel, debuggable, captures] = await Promise.all([
      device ? this.api(device).catch(() => null) : null,
      device && packageName && isValidPackageName(packageName)
        ? adbShellArgs(this.adb, device, ['dumpsys', 'package', packageName], { timeoutMs: 2000 })
            .then((raw) => parsePackageMetadata(raw, packageName).debuggable)
            .catch(() => null)
        : null,
      this.store.list(),
    ]);
    return {
      activeCaptures: Array.from(this.active.values(), (a) => a.view),
      captures,
      limits,
      usedBytes: captures.reduce((n, c) => n + c.sizeBytes, 0),
      readiness: {
        heapdump: ready,
        debuggable,
        apiLevel,
        hprof: ready && apiLevel !== null && apiLevel >= 29,
        perfetto: ready && apiLevel !== null && apiLevel >= 31,
      },
    };
  }
  async capture(input: z.infer<typeof captureInput>, target: Target, external?: AbortSignal) {
    const serial = input.serial ?? target.serial,
      packageName = input.packageName ?? target.packageName;
    if (!serial || !packageName || !captureInput.safeParse({ ...input, serial, packageName }).success)
      throw new HeapError(400, 'invalid_target', 'Start profiling or pass a valid serial and packageName.');
    if (this.closed) throw new HeapError(503, 'closing', 'Server shutting down.');
    if (this.active.has(serial))
      throw new HeapError(409, 'capture_in_progress', 'A heap capture is already running on this device.');
    const controller = new AbortController();
    const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
    const view = { serial, packageName, type: input.type ?? 'hprof' };
    const done = this.run(view, input, signal);
    this.active.set(serial, { controller, view, done });
    try {
      return await done;
    } catch (error) {
      if (error instanceof HeapError) throw error;
      if (signal.aborted) throw new HeapError(409, 'capture_aborted', 'Heap capture cancelled.');
      throw new HeapError(422, 'capture_failed', 'Could not capture or store a valid JVM heap dump.');
    } finally {
      this.active.delete(serial);
    }
  }
  private async run(view: Active['view'], input: z.infer<typeof captureInput>, signal: AbortSignal) {
    const { serial, packageName, type } = view;
    await this.sweep;
    signal.throwIfAborted();
    await this.androidCli.probe();
    signal.throwIfAborted();
    const status = this.androidCli.getStatus();
    const cli = this.androidCli.runner();
    if (!status.capabilities.heapdump || !cli)
      throw new HeapError(
        503,
        'android_cli_unavailable',
        'Install or upgrade the Android CLI with profiler heapdump support.',
      );
    const apiLevel = await this.api(serial, signal);
    if (!apiLevel) throw new HeapError(422, 'device_unavailable', 'Cannot determine Android API level.');
    const min = type === 'hprof' ? 29 : 31;
    if (apiLevel < min)
      throw new HeapError(
        422,
        'unsupported_api',
        `${type} requires API ${min}+. Device is API ${apiLevel}.` +
          (apiLevel >= 29 ? ' Use type: "hprof".' : ''),
      );
    if (!input.pid) {
      const pids = await adbShellArgs(this.adb, serial, ['pidof', packageName], {
        timeoutMs: 5000,
        signal,
      }).catch(() => '');
      signal.throwIfAborted();
      if (!/^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(pids.trim()))
        throw new HeapError(
          409,
          'process_not_running',
          'Start the target process before capturing its heap.',
        );
    }
    const session = `lionscope-${this.port()}-hd-${++this.seq}`;
    const dir = path.join(await this.store.directory(), session),
      output = path.join(dir, 'output');
    const timeout = input.timeoutSeconds ?? 60,
      gc = input.gc ?? true;
    await mkdir(dir, { mode: 0o700 });
    let launched = false;
    try {
      await writeFile(path.join(dir, 'serial'), serial, { flag: 'wx', mode: 0o600 });
      await mkdir(output, { mode: 0o700 });
      signal.throwIfAborted();
      launched = true;
      await cli.exec(
        [
          'profiler',
          'heapdump',
          'capture',
          '--device',
          serial,
          '--type',
          type,
          ...(type === 'hprof' && gc ? ['--gc'] : []),
          '--process',
          packageName,
          ...(input.pid ? ['--pid', String(input.pid)] : []),
          '--session',
          session,
          '--timeout',
          String(timeout),
          '--output',
          output,
        ],
        { timeoutMs: (input.timeoutSeconds ?? 120) * 1000, signal, maxBufferBytes: 256 * 1024 },
      );
      signal.throwIfAborted();
      const files = await readdir(output, { withFileTypes: true });
      if (files.length !== 1 || !files[0]?.isFile()) throw new Error('Missing output');
      return await this.store.save(
        { ...view, apiLevel, ...(type === 'perfetto' && gc ? { note: gcNote } : {}) },
        dir,
        path.join(output, files[0].name),
        signal,
        async (file, size, filePath) => {
          if (type === 'hprof') return hprofSummary(file, size, signal);
          return perfettoSummary(this.resolver, filePath, signal).catch(() => null);
        },
      );
    } catch (error) {
      if (launched) await terminate(cli, serial, session);
      if (!signal.aborted && launched && isProfilerSetupFailure(error)) {
        throw new HeapError(422, 'capture_failed', 'Heap capture failed. ' + profilerPackHint);
      }
      throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async abortCaptureOn(serial: string) {
    const active = this.active.get(serial);
    active?.controller.abort();
    await active?.done.catch(() => undefined);
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.active.keys()].map((serial) => this.abortCaptureOn(serial)));
    await this.sweep;
  }
}
