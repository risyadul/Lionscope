import { fileURLToPath } from 'node:url';
import { SystemTraceService } from '../src/perfetto/systemTraceService.ts';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import { TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';
import type * as ChildProcess from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAndroidCli, buildAndroidCliArgv } from '../src/androidCli/androidCli.ts';
import { AndroidCliService, missingAndroidCli } from '../src/androidCli/capabilities.ts';
import { resolveAndroidCli, resolveAndroidCliCandidates } from '../src/androidCli/resolveAndroidCli.ts';
import { parseCliArgs, loadConfig, SERVER_VERSION } from '../src/config.ts';
import { callRemoteTool, probeServer } from '../src/cli/agentClient.ts';
import { createLionscopeServer } from '../src/server.ts';
import { FakeAdb, FakeAndroidCli } from './helpers/fakes.ts';
import { noEmulatorHost } from './helpers/emulators.ts';
import { fakeAgent } from './helpers/agentFixtures.ts';
import { callTool } from '../src/agent/registry.ts';
import { Client, rawRequest } from './helpers/net.ts';
import { REFRESH_PATH, STATUS_PATH } from '../src/http/status.ts';

// Windows CreateProcess does not interpret shebangs. For our stand-in only, launch the
// same Node interpreter explicitly, preserving argv, stdio, timeouts and cancellation.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  if (process.platform !== 'win32') return real;
  function launch<T extends unknown[], R>(run: (command: string, args: readonly string[], ...rest: T) => R) {
    return (command: string, args: readonly string[], ...rest: T) =>
      command === file ? run(process.execPath, [file, ...args], ...rest) : run(command, args, ...rest);
  }
  return { ...real, execFile: launch(real.execFile), spawn: launch(real.spawn) };
});

const binary = process.platform === 'win32' ? 'android.exe' : 'android';
const full: Record<string, string> = {
  '--version': '1.1.16919734',
  '--help':
    'Usage: android [COMMAND]\nCommands:\n  analyze    Analyze files\n             (APK, JAR)\n  install    Install APKs\n  screen     Capture screen\n  profiler   Profile apps',
  'install --help': '--use-delta-install --device=PARAM',
  'screen capture --help': '--annotate --output=PARAM --device=PARAM',
  'screen resolve --help': '--screenshot=PARAM --string=PARAM',
  'profiler --help':
    'Commands:\n  heapdump   Capture heap dumps\n             --type=perfetto\n  session    Manage sessions\n  systemtrace  Trace devices',
  'profiler systemtrace start --help':
    '--device=PARAM --output=PARAM --enable=PARAM (compose.composition, compose.recomposition)',
  'profiler systemtrace stop --help': '--device=PARAM',
  'profiler systemtrace prepare --help': '--device=PARAM',
  'profiler heapdump capture --help': '--device=PARAM --type=PARAM --output=PARAM',
  'analyze --help': '--format=PARAM Output format: json, textproto',
};
let dir: string;
let file: string;
function standIn(responses: Record<string, string> = full) {
  writeFileSync(
    file,
    `#!/usr/bin/env node
if (process.argv[2] !== '--no-metrics') process.exit(99);
if (process.env.CI !== '1') process.exit(98);
const args = process.argv.slice(3);
const key = args.join(' ');
const responses = ${JSON.stringify(responses)};
if (args[0] === 'hang') setInterval(()=>{},1000);
else if (key.startsWith('profiler cold ')) { console[args[2]]('Downloading profiler pack to /private/host/sdk'); process.exitCode=2; }
else if (args[0] === 'fail') { console.error('oops private-value'); process.exitCode=3; }
else if (args[0] === 'echo' || args[0].startsWith('--sdk=')) { console.error('private-value'); console.log(JSON.stringify(args)); }
else if (args[0]==='install' && args.at(-1).endsWith('artifact.apk')) console.error('Failure [INSTALL_FAILED_TEST] private-value');
else if (key in responses) console.log(responses[key]);
else if (key.startsWith('profiler systemtrace start ') && args.includes('--output') && args.includes('--session')) {
  require('node:fs').copyFileSync(${JSON.stringify(fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url)))}, args[args.indexOf('--output')+1]);
}
else if (key.startsWith('profiler systemtrace stop ') && args.includes('--session')) process.exit(0);
else process.exit(2);
`,
    { mode: 0o755 },
  );
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lionscope-cli-'));
  file = path.join(dir, binary);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('Android CLI discovery', () => {
  it('prioritizes the startup flag and refuses a broken explicit override', async () => {
    const env = { PATH: dir, LIONSCOPE_ANDROID_CLI: path.join(dir, 'missing') };
    standIn();
    const flag = loadConfig(env, parseCliArgs(['--android-cli', file])).androidCli;
    expect(await resolveAndroidCli({ flag, env })).toMatchObject({ source: 'flag', path: file });
    expect(await new AndroidCliService({ env }).probe()).toMatchObject({
      installed: false,
      source: 'env_invalid',
      hints: [{ code: 'invalid_env_override' }],
    });
    if (process.platform === 'win32') {
      file = path.join(dir, 'android.cmd');
      standIn();
    } else chmodSync(file, 0o644);
    expect(await resolveAndroidCli({ env: { LIONSCOPE_ANDROID_CLI: file } })).toMatchObject({
      source: 'env_invalid',
    });
    expect(await resolveAndroidCli({ flag: dir, env })).toMatchObject({ source: 'flag', stamp: null });
  });
  it('scans PATH before the runtime home fallback, with native executables on Windows', async () => {
    const env = { PATH: ['', dir].join(path.delimiter) };
    expect(resolveAndroidCliCandidates({ env, home: dir, platform: 'win32' })).toEqual([
      { source: 'path', path: path.join(dir, 'android.exe') },
      { source: 'local_bin', path: path.join(dir, '.local', 'bin', 'android.exe') },
    ]);
    standIn();
    expect(await resolveAndroidCli({ env })).toMatchObject({ source: 'path', path: file });
  });
  it('throttles absence for ten seconds and refresh bypasses the throttle', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const service = new AndroidCliService({
      env: { PATH: dir },
      home: dir,
      createCli: (path) => new FakeAndroidCli(path, () => ''),
    });
    const missing = await service.probe();
    expect(missing).toMatchObject({
      installed: false,
      source: 'none',
      hints: [{ code: 'install_android_cli' }],
    });
    standIn();
    vi.advanceTimersByTime(9999);
    expect(await service.probe()).toBe(missing);
    vi.advanceTimersByTime(1);
    expect((await service.probe()).installed).toBe(true);
    rmSync(file);
    expect((await service.probe()).installed).toBe(false);
    standIn();
    expect((await service.refresh()).installed).toBe(true);
  });
});

describe('Android CLI runner', () => {
  it('uses literal argv with a single leading opt-out and optional SDK, rejects NUL, and scrubs diagnostics', async () => {
    standIn();
    const cli = createAndroidCli(file);
    const opts = { sdkRoot: 'sdk root', redactValues: ['private-value'] };
    const result = await cli.exec(['--no-metrics', '--no-metrics', 'echo', '$(id)'], opts);
    expect(JSON.parse(result.stdout)).toEqual(['--sdk=sdk root', 'echo', '$(id)']);
    expect(result.stderr).toContain('<redacted>');
    await expect(cli.exec(['fail', 'private-value'], { redactValues: opts.redactValues })).rejects.toThrow(
      'oops <redacted>',
    );
    expect(() => buildAndroidCliArgv([], 'sdk\0root')).toThrow(/NUL/);
    await expect(cli.exec(['bad\0arg'])).rejects.toThrow(/NUL/);
    expect(() => cli.spawn(['bad\0arg'])).toThrow(/NUL/);
    const child = cli.spawn(['echo'], { redactValues: opts.redactValues });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const ended = new Promise<void>((resolve) => child.stderr?.on('end', resolve));
    const code = await new Promise((resolve, reject) => child.on('error', reject).on('exit', resolve));
    await ended;
    expect(code).toBe(0);
    expect(stderr).toContain('<redacted>');
  });
  it('bounds runtime and cancels both execution modes', async () => {
    standIn();
    const cli = createAndroidCli(file);
    await expect(cli.exec(['hang'], { timeoutMs: 60 })).rejects.toThrow(/timed out/);
    const controller = new AbortController();
    const pending = cli.exec(['hang'], { signal: controller.signal });
    const spawned = cli.spawn(['hang'], { signal: controller.signal });
    const error = new Promise<Error>((resolve) => spawned.on('error', resolve));
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect((await error).message).toContain('aborted');
    await expect(cli.exec([], { signal: controller.signal })).rejects.toThrow(/aborted/);
  });
});

it('detects full and partial capabilities independent of version, reusing only unchanged stamps', async () => {
  standIn();
  const service = new AndroidCliService({ flag: file });
  const first = await service.probe();
  expect(first).toMatchObject({
    installed: true,
    version: full['--version'],
    hints: [],
    capabilities: {
      deltaInstall: true,
      annotatedScreenshot: true,
      screenResolve: true,
      profilerSession: true,
      systemtrace: true,
      systemtracePrepare: true,
      composeTracing: true,
      heapdump: true,
      analyze: true,
      experimental: { leakcanary: false },
    },
  });
  expect(service.getStatus()).toBe(first);
  expect(await service.probe()).toBe(first);
  standIn({
    ...full,
    '--help': 'Commands:\n  install   fast install\n  screen   capture',
    'screen capture --help': '--annotate --output-dir --device',
  });
  expect(service.getStatus()).toBe(first);
  expect(await service.probe()).toMatchObject({
    version: first.version,
    capabilities: {
      deltaInstall: true,
      annotatedScreenshot: false,
      screenResolve: true,
      heapdump: false,
      analyze: false,
    },
    hints: [{ code: 'upgrade_android_cli' }],
  });
}, 15000);

it('limits concurrency, isolates failed help calls, and never probes absent top-level commands', async () => {
  standIn();
  let peak = 0;
  let active = 0;
  const fake = new FakeAndroidCli(file, async (args) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    const key = args.join(' ');
    if (key === '--help') return 'Commands:\n  profiler\n  install';
    if (key === 'profiler systemtrace stop --help') throw new Error('unsupported');
    if (key === 'profiler --help') return full[key] + '\n  leakcanary';
    return full[key] ?? '';
  });
  const service = new AndroidCliService({ flag: file, createCli: () => fake });
  const result = await service.probe();
  expect(peak).toBe(4);
  expect(fake.execCalls.every((call) => call.options?.timeoutMs === 3000)).toBe(true);
  expect(fake.execCalls.some((call) => call.args[0] === 'screen')).toBe(false);
  expect(result.capabilities).toMatchObject({
    systemtrace: false,
    composeTracing: false,
    heapdump: true,
    experimental: { leakcanary: true },
  });
  expect(fake.execCalls.length).toBeGreaterThan(2);
  const calls = fake.execCalls.length;
  await Promise.all([service.probe(), service.probe()]);
  expect(fake.execCalls).toHaveLength(calls);
  appendFileSync(file, '\n');
  expect(await service.probe()).not.toBe(result);
});

it('keeps host CLI capabilities independent of the existing device API gates', async () => {
  standIn();
  const androidCli = new AndroidCliService({
    flag: file,
    createCli: (path) => new FakeAndroidCli(path, (args) => full[args.join(' ')] ?? ''),
  });
  let apiLevel = 28;
  const adb = new FakeAdb((args) =>
    args.at(-1) === 'getprop ro.build.version.sdk' ? String(apiLevel) : 'running',
  );
  const server = createLionscopeServer({
    androidCli,
    port: 0,
    devicePort: 0,
    adb,
    emulatorHost: noEmulatorHost(),
  });
  try {
    await androidCli.probe();
    for (apiLevel of [28, 29, 30, 31, 36]) {
      const probe = await server.systemTrace.probeDevice('emulator-5554');
      expect(probe.apiSupport).toMatchObject({
        apiLevel,
        supported: apiLevel >= 29,
        frameTimeline: apiLevel >= 31,
      });
      expect(androidCli.getStatus().capabilities.systemtrace).toBe(true);
    }
    await androidCli.probe();
  } finally {
    await server.close();
  }
});

it('keeps server and agent status available without Android CLI', async () => {
  const androidCli = new AndroidCliService({ env: {}, home: dir });
  const server = createLionscopeServer({
    androidCli,
    port: 0,
    devicePort: 0,
    adb: new FakeAdb(() => ''),
    emulatorHost: noEmulatorHost(),
  });
  try {
    const { port } = await server.listen();
    await androidCli.probe();
    expect(await probeServer(port)).toEqual({ kind: 'lionscope', version: SERVER_VERSION });
    expect(await callRemoteTool(port, 'status', {})).toMatchObject({
      ok: true,
      result: { androidCli: { source: 'none', installed: false }, devices: [] },
    });
  } finally {
    await server.close();
  }
});

it('guards HTTP and refresh, preserves trusted paths and broadcasts only browser-safe state', async () => {
  const homeDir = mkdtempSync(path.join(homedir(), '.lionscope-cli-test-'));
  file = path.join(homeDir, binary);
  standIn({
    '--version': 'test',
    '--help': 'Commands:\n  install',
    'install --help': '--device --use-delta-install',
  });
  const androidCli = new AndroidCliService({ flag: file });
  const server = createLionscopeServer({
    androidCli,
    port: 0,
    devicePort: 0,
    adb: new FakeAdb(() => ''),
    emulatorHost: noEmulatorHost(),
  });
  try {
    const { port } = await server.listen();
    await androidCli.probe();
    const headers = { 'X-Lionscope-Settings': '1' };
    const deniedHeaders: Record<string, string>[] = [
      { Host: 'localhost:1' },
      { Origin: 'http://foreign.invalid' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const denied of deniedHeaders) {
      expect((await rawRequest(port, STATUS_PATH, 'GET', denied)).status).toBe(403);
      expect((await rawRequest(port, REFRESH_PATH, 'POST', { ...headers, ...denied })).status).toBe(403);
    }
    expect((await rawRequest(port, REFRESH_PATH, 'POST')).status).toBe(403);
    expect((await rawRequest(port, REFRESH_PATH, 'GET', headers)).status).toBe(405);
    expect(await callRemoteTool(port, 'status', {})).toMatchObject({
      ok: true,
      result: { androidCli: { path: file } },
    });
    const response = await rawRequest(port, STATUS_PATH, 'GET', { Origin: `http://localhost:${port}` });
    const safe = '~/' + path.basename(homeDir) + '/' + binary;
    expect(response.status).toBe(200);
    expect(response.body).not.toContain(homedir());
    expect(JSON.parse(response.body)).toMatchObject({
      ok: true,
      server: { version: SERVER_VERSION },
      androidCli: { path: safe },
      reports: expect.any(Object),
      systemTrace: { traceProcessor: expect.any(Object) },
    });
    const client = await Client.open(port);
    try {
      const initial = await client.waitFor('androidCli');
      expect(initial.androidCli.path).toBe(safe);
      const next = client.next('androidCli');
      const refreshed = await rawRequest(port, REFRESH_PATH, 'POST', headers);
      expect(refreshed.status).toBe(200);
      const update = await next;
      expect(update.androidCli.path).toBe(safe);
      expect(update.androidCli.probedAt).not.toBe(initial.androidCli.probedAt);
      expect(JSON.parse(refreshed.body)).toEqual({ ok: true, androidCli: update.androidCli });
    } finally {
      client.close();
    }
  } finally {
    await server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
}, 15000);

it('executes a complete CLI recording against a metrics-disabled stand-in executable', async () => {
  standIn();
  const adb = new FakeAdb((args) =>
    args[3] === 'getprop ro.build.version.sdk'
      ? '31'
      : args[3] === 'getprop init.svc.traced'
        ? 'running'
        : 'Package [com.example.shop]\n  flags=[ DEBUGGABLE ]',
  );
  const service = new SystemTraceService({
    adb,
    androidCli: new AndroidCliService({ flag: file }),
    store: new SystemTraceStore({ baseTmpDir: dir }),
    resolver: new TraceProcessorResolver({ env: {}, cacheDir: dir }),
  });
  try {
    const active = await service.startCapture({
      serial: 'emulator-5554',
      packageName: 'com.example.shop',
      compose: true,
    });
    expect(await service.stopCapture(active.serial)).toMatchObject({ engine: 'android-cli', sizeBytes: 220 });
  } finally {
    await service.close();
  }
});

it('recognizes a zero-exit install failure on stderr from the metrics-disabled stand-in', async () => {
  standIn();
  const androidCli = new AndroidCliService({ flag: file });
  await androidCli.probe();
  const apkPath = path.join(dir, 'app.apk');
  writeFileSync(apkPath, 'apk');
  const { ctx } = fakeAgent({}, { adb: new FakeAdb(() => 'Success') });
  ctx.androidCli = androidCli;
  const outcome = await callTool(ctx, 'install_apk', { apkPath }, true);
  expect(outcome).toMatchObject({
    ok: true,
    result: { method: 'adb', fallbackReason: 'Android CLI reported an installation failure' },
  });
  expect(JSON.stringify(outcome)).not.toContain('private-value');
});

it('uses one snapshot across engines and never retries explicit delta or cancellation', async () => {
  const apkPath = path.join(dir, 'example.apk');
  writeFileSync(apkPath, 'apk');
  const adb = new FakeAdb(() => 'Success');
  const { ctx } = fakeAgent({}, { adb });
  const controller = new AbortController();
  let mode = 'success';
  const fake = new FakeAndroidCli('android', () => {
    if (mode === 'abort') controller.abort();
    if (mode === 'throw') throw new Error('private-value');
    return mode === 'success' ? '' : 'INSTALL_FAILED_TEST';
  });
  const status = missingAndroidCli();
  status.capabilities.deltaInstall = true;
  ctx.androidCli = { getStatus: () => status, exec: fake.exec.bind(fake) };
  const args = { apkPath, grantPermissions: true };
  expect(await callTool(ctx, 'install_apk', args, true)).toMatchObject({
    ok: true,
    result: { method: 'android-cli-delta', durationMs: expect.any(Number) },
  });
  expect(fake.execCalls[0]).toMatchObject({
    args: [
      'install',
      '--device',
      'emulator-5554',
      '--use-delta-install',
      '--install-options=-g',
      '--apks',
      expect.stringMatching(/artifact\.apk$/),
    ],
    options: { timeoutMs: 60000 },
  });
  expect(adb.execCalls).toEqual([]);
  mode = 'throw';
  const failure = await callTool(ctx, 'install_apk', { ...args, strategy: 'delta' }, true);
  expect(failure).toMatchObject({ ok: false });
  expect(JSON.stringify(failure)).not.toContain('private-value');
  mode = 'abort';
  expect(await callTool(ctx, 'install_apk', args, true, { signal: controller.signal })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/cancelled/),
  });
  expect(adb.execCalls).toEqual([]);
  mode = 'failure';
  expect(await callTool(ctx, 'install_apk', args, true)).toMatchObject({
    ok: true,
    result: { method: 'adb', fallbackReason: expect.any(String) },
  });
  expect(adb.execCalls[0]).toEqual([
    '-s',
    'emulator-5554',
    'install',
    '-r',
    '-g',
    fake.execCalls.at(-1)!.args.at(-1),
  ]);
  await callTool(ctx, 'install_apk', { ...args, strategy: 'adb' }, true);
  expect(fake.execCalls).toHaveLength(4);
  status.capabilities.deltaInstall = false;
  expect(await callTool(ctx, 'install_apk', { ...args, strategy: 'delta' }, true)).toMatchObject({
    ok: false,
  });
  expect(adb.execCalls).toHaveLength(2);
});

it.each(['log', 'error'])(
  'classifies profiler pack output on console.%s without returning paths',
  async (stream) => {
    standIn();
    const result = createAndroidCli(file).exec(['profiler', 'cold', stream]);
    await expect(result).rejects.toThrow(/first-use profiler pack/);
    await expect(result).rejects.not.toThrow(/private/);
  },
);
