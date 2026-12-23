import * as artifacts from '../src/agent/stageArtifact.ts';
import { log } from '../src/log.ts';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { stageArtifactStream, ArtifactTooLarge } from '../src/agent/stageArtifact.ts';
import { AndroidCliService } from '../src/androidCli/capabilities.ts';
import { createLionscopeServer } from '../src/server.ts';
import { DEVICES, PKG, RUNNING } from './helpers/agentFixtures.ts';
import { FakeAdb } from './helpers/fakes.ts';
import { rawRequest } from './helpers/net.ts';
import { noEmulatorHost } from './helpers/emulators.ts';

it('streams bounded private snapshots, computes SHA-256 and handles cancellation', async () => {
  const stream = () => Readable.from([Buffer.from('ab'), Buffer.from('cd')]);
  const staged = await stageArtifactStream(stream(), { extension: '.apk', maxBytes: 4, computeSha256: true });
  try {
    expect(staged.sha256).toBe(createHash('sha256').update('abcd').digest('hex'));
    expect(await readFile(staged.snapshotPath, 'utf8')).toBe('abcd');
    if (process.platform !== 'win32') {
      expect((await stat(staged.snapshotPath)).mode & 0o777).toBe(0o600);
      expect((await stat(staged.snapshotDir)).mode & 0o777).toBe(0o700);
    }
  } finally {
    await staged.cleanup();
  }
  await expect(stageArtifactStream(stream(), { extension: 'apk', maxBytes: 3 })).rejects.toBeInstanceOf(
    ArtifactTooLarge,
  );
  await expect(stageArtifactStream(stream(), { extension: '../apk' })).rejects.toThrow();
  const controller = new AbortController();
  const pending = stageArtifactStream(
    new Readable({
      read() {
        controller.abort();
      },
    }),
    { extension: 'apk', signal: controller.signal },
  );
  await expect(pending).rejects.toThrow();
});

it('guards all dashboard setup routes, streams only APK bytes and reuses redacted notifications', async () => {
  const installs: string[][] = [];
  const adb = new FakeAdb(async (args) => {
    if (args[2] === 'install') {
      installs.push([...args]);
      return (await readFile(args.at(-1)!, 'utf8')) === 'synthetic-apk' ? 'Success' : 'Failure';
    }
    if (args.includes('notification'))
      return [
        'Current Notification Manager state:',
        '  Notification List:',
        `    NotificationRecord(0x1a2b3c: pkg=${PKG} user=UserHandle{0} id=101 tag=order importance=3 key=0|${PKG}|101|order|10151: Notification(channel=alerts flags=0x2))`,
        '      extras={',
        '        android.title=String (Order shipped)',
        '        android.text=String (Use Bearer secret-token-123)',
        '      }',
      ].join('\n');
    if (args.includes('package'))
      return `Package [${PKG}] (123):\n  requested permissions:\n    android.permission.CAMERA\n`;
    return '';
  });
  const server = createLionscopeServer({
    port: 0,
    devicePort: 0,
    adb,
    androidCli: new AndroidCliService({ env: {}, home: '/nonexistent' }),
    emulatorHost: noEmulatorHost(),
  });
  try {
    const { port } = await server.listen();
    vi.spyOn(server.agent.sessions, 'getDevices').mockReturnValue(DEVICES);
    vi.spyOn(server.agent.sessions, 'getSessionState').mockReturnValue(RUNNING);
    const url = 'http://127.0.0.1:' + port;
    const headers = { 'X-Lionscope-Settings': '1', 'Content-Type': 'application/json' };
    const paths = [
      '/api/app-setup/install-apk',
      '/api/app-setup/deep-link',
      '/api/app-setup/permissions',
      '/api/app-setup/clear-data',
      '/api/screenshot/annotate',
      '/api/screenshot/resolve-labels',
    ];
    for (const route of paths) {
      expect((await rawRequest(port, route, 'POST')).status).toBe(403);
      expect(
        (await rawRequest(port, route, 'POST', { ...headers, Origin: 'https://foreign.invalid' })).status,
      ).toBe(403);
    }
    for (const route of ['/api/notifications', '/api/app-setup/permissions']) {
      const invalidHeaders: Record<string, string>[] = [
        { Host: 'localhost:1' },
        { Origin: 'https://foreign.invalid' },
        { 'Sec-Fetch-Site': 'cross-site' },
      ];
      for (const guard of invalidHeaders) {
        expect((await rawRequest(port, route, 'GET', guard)).status).toBe(403);
      }
    }
    const install = url + '/api/app-setup/install-apk';
    const upload = (filename: string) =>
      fetch(install + '?filename=' + encodeURIComponent(filename) + '&grantPermissions=true&strategy=adb', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: 'synthetic-apk',
      });
    expect((await upload('../bad.apk')).status).toBe(400);
    expect((await upload('bad.txt')).status).toBe(400);
    const response = await upload('sample.apk');
    expect(await response.json()).toMatchObject({
      ok: true,
      result: { method: 'adb', grantedPermissions: true, sizeBytes: 13 },
    });
    expect(installs[0]).toEqual([
      '-s',
      RUNNING.serial,
      'install',
      '-r',
      '-g',
      expect.stringMatching(/artifact\.apk$/),
    ]);
    await vi.waitFor(async () => {
      await expect(stat(installs[0]!.at(-1)!)).rejects.toThrow();
    });
    const notifications = await rawRequest(port, '/api/notifications?limit=1');
    expect(notifications.headers['cache-control']).toBe('no-store');
    expect(notifications.body).toContain('Order shipped');
    expect(notifications.body).not.toContain('secret-token-123');
    expect(
      (await fetch(install, { method: 'POST', headers, body: JSON.stringify({ apkPath: 'bad.apk' }) }))
        .status,
    ).toBe(400);
    await server.permissions.update({ deviceControl: false });
    for (const route of paths) expect((await rawRequest(port, route, 'POST', headers)).status).toBe(403);
    expect((await rawRequest(port, '/api/notifications')).status).toBe(403);
    expect((await rawRequest(port, '/api/app-setup/permissions?runtimeOnly=true')).status).toBe(200);
    expect((await upload('sample.apk')).status).toBe(403);
    expect(installs).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    await server.close();
  }
});

it('closes rejected uploads and returns a specific size error without installing', async () => {
  const adb = new FakeAdb(() => '');
  const server = createLionscopeServer({ port: 0, devicePort: 0, adb, emulatorHost: noEmulatorHost() });
  try {
    const { port } = await server.listen();
    const route = '/api/app-setup/install-apk?filename=test.apk';
    const headers = { 'X-Lionscope-Settings': '1', 'Content-Type': 'application/octet-stream' };
    const declared = await rawRequest(port, route, 'POST', {
      ...headers,
      'Content-Length': String(artifacts.MAX_ARTIFACT_BYTES + 1),
    });
    expect(declared.status).toBe(413);
    expect(declared.headers.connection).toBe('close');
    const url = 'http://127.0.0.1:' + port + route;
    const json = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: 'x'.repeat(32769),
    });
    expect(json.status).toBe(413);
    expect(json.headers.get('connection')).toBe('close');
    const stage = artifacts.stageArtifactStream;
    vi.spyOn(artifacts, 'stageArtifactStream').mockImplementationOnce((stream, options) =>
      stage(stream, { ...options, maxBytes: 3 }),
    );
    const streamed = await fetch(url, { method: 'POST', headers, body: 'abcd' });
    expect(streamed.status).toBe(413);
    expect(streamed.headers.get('connection')).toBe('close');
    expect(await streamed.json()).toEqual({ ok: false, error: new ArtifactTooLarge(3).message });
    const unsupported = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'text/plain' },
      body: 'abc',
    });
    expect(unsupported.status).toBe(415);
    expect(unsupported.headers.get('connection')).toBe('close');
    expect(adb.execCalls.some((args) => args[2] === 'install')).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await server.close();
  }
});

it('keeps rejected adb commands and snapshot paths out of HTTP 422 replies and logs', async () => {
  const warn = vi.spyOn(log, 'warn');
  let snapshot = '';
  const adb = new FakeAdb((args) => {
    if (args[2] !== 'install') return '';
    snapshot = args.at(-1)!;
    throw new Error(
      `adb ${args.join(' ')} failed: adb: failed to install ${snapshot}: Failure [INSTALL_FAILED_VERSION_DOWNGRADE] private detail`,
    );
  });
  const server = createLionscopeServer({ port: 0, devicePort: 0, adb, emulatorHost: noEmulatorHost() });
  try {
    const { port } = await server.listen();
    vi.spyOn(server.agent.sessions, 'getDevices').mockReturnValue(DEVICES);
    const response = await fetch(
      `http://127.0.0.1:${port}/api/app-setup/install-apk?filename=sample.apk&strategy=adb`,
      {
        method: 'POST',
        headers: { 'X-Lionscope-Settings': '1', 'Content-Type': 'application/octet-stream' },
        body: 'synthetic-apk',
      },
    );
    expect(snapshot).toMatch(/artifact\.apk$/);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      ok: false,
      code: 'failed',
      error: 'APK installation failed: INSTALL_FAILED_VERSION_DOWNGRADE',
    });
    expect(warn.mock.calls.flat().join(' ')).not.toContain(snapshot);
  } finally {
    vi.restoreAllMocks();
    await server.close();
  }
});
