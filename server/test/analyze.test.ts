import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callTool, findTool } from '../src/agent/registry.ts';
import * as artifacts from '../src/agent/stageArtifact.ts';
import { UNTRUSTED_NOTE } from '../src/agent/tool.ts';
import { missingAndroidCli } from '../src/androidCli/capabilities.ts';
import { ArtifactAnalyzerService } from '../src/analyze/artifactAnalyzerService.ts';
import { AnalysisCache } from '../src/analyze/cache.ts';
import { nonNegativeInt64, parseAnalysis, offlineNote } from '../src/analyze/parser.ts';
import { handleAnalyze } from '../src/http/analyze.ts';
import { fakeAgent } from './helpers/agentFixtures.ts';
import { FakeAndroidCli } from './helpers/fakes.ts';

const fixture = (ext: string) =>
  readFile(new URL('./fixtures/analyze/' + ext + '.json', import.meta.url), 'utf8');
let dir: string, artifactPath: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'analyze-test-'));
  artifactPath = path.join(dir, 'sample.jar');
  await writeFile(artifactPath, 'synthetic');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(respond: (args: readonly string[]) => Promise<string> | string = () => fixture('jar')) {
  const status = missingAndroidCli();
  status.installed = true;
  status.capabilities.analyze = true;
  status.version = '1.1.16919734';
  const fake = new FakeAndroidCli('android', respond);
  const create = () =>
    new ArtifactAnalyzerService(
      { getStatus: () => status, exec: fake.exec.bind(fake) },
      new AnalysisCache(dir),
    );
  const analyzer = create();
  const ctx = { ...fakeAgent().ctx, analyzer };
  return { status, fake, create, analyzer, ctx };
}

it('reads the library, APK and bundle branches from Android CLI 1.1.16919734', async () => {
  for (const [ext, size] of [
    ['jar', 45080],
    ['aar', 8292],
  ] as const) {
    expect(parseAnalysis(await fixture(ext))).toMatchObject({
      manifest: null,
      r8Version: '9.5.17-dev',
      dex: {
        d8DexSizeBytes: size,
        r8DexSizeBytes: null,
        estimatedSavingsBytes: null,
        estimatedSavingsRatio: null,
      },
    });
  }
  for (const [ext, size, version] of [
    ['apk', 38297164, null],
    ['aab', 3958952, '8.9.32'],
  ] as const) {
    expect(parseAnalysis(await fixture(ext))).toMatchObject({
      manifest: { packageName: 'io.github.risyadul.lionscope.sample', versionCode: 1, minSdk: null },
      r8Version: version,
      dex: {
        uncompressedDexSizeBytes: size,
        d8DexSizeBytes: null,
        r8DexSizeBytes: null,
        estimatedSavingsBytes: null,
      },
    });
  }
  for (const bad of ['-1', '1.5', '9e3', -1, 1.5, null, '9007199254740992', Infinity])
    expect(nonNegativeInt64(bad)).toBeNull();
  for (const bad of ['{}', '{"results":[{}]}', '{"results":[{},{}]}', 'not-json'])
    expect(() => parseAnalysis(bad)).toThrow();
});

it('bounds untrusted diagnostics and permissions and derives savings from paired measurements', () => {
  const result = parseAnalysis(
    JSON.stringify({
      results: [
        {
          artifactPath: '/private/app.jar',
          basic: {
            appInfo: {
              permissions: Array(505).fill('android.permission.INTERNET'),
              versionName: '/secret/name',
            },
          },
          optimization: {
            libraryAnalysisResult: {
              dex: {
                d8CompileResult: { dexSizeBytes: '100' },
                r8CompileResult: { dexSizeBytes: 75, methods: { itemCount: '4' } },
                validateConsumerKeepRulesResult: {
                  warnings: Array(110).fill({ message: 'example\nwarning', rule: 'C:\\private\\app.jar' }),
                },
              },
            },
          },
        },
      ],
    }),
  );
  expect(result.dex).toMatchObject({
    estimatedSavingsBytes: 25,
    estimatedSavingsRatio: 0.25,
    methodsCount: 4,
  });
  expect(result.manifest?.permissions).toHaveLength(500);
  expect(result.keepRuleWarnings).toHaveLength(100);
  expect(result.keepRuleWarnings[0]?.message).toBe('example warning');
  expect(JSON.stringify(result)).not.toMatch(/private|secret/);
});

it('uses a private snapshot, caches by content, mode and CLI version, and reloads only summaries', async () => {
  const { ctx, analyzer, fake, status, create } = setup(async (args) => {
    const file = args.at(-1)!;
    expect(await readFile(file, 'utf8')).toBe('synthetic');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    return fixture('jar');
  });
  const signal = new AbortController().signal;
  expect(findTool('analyze_artifact')).toMatchObject({
    access: 'read',
    annotations: { readOnlyHint: true, openWorldHint: false },
  });
  const outcome = await callTool(ctx, 'analyze_artifact', { artifactPath }, false, { signal });
  expect(outcome).toMatchObject({
    ok: true,
    result: {
      untrusted: UNTRUSTED_NOTE,
      sha256: createHash('sha256').update('synthetic').digest('hex'),
      analysisMode: 'all',
      dex: { classesCount: 41 },
    },
  });
  expect(fake.execCalls[0]).toMatchObject({
    args: ['analyze', '--analysis=all', '--format=json', expect.stringMatching(/artifact\.jar$/)],
    options: { signal, timeoutMs: 120000, maxBufferBytes: 33554432 },
  });
  await expect(stat(fake.execCalls[0]!.args.at(-1)!)).rejects.toMatchObject({ code: 'ENOENT' });
  await analyzer.analyzePath(artifactPath);
  await create().analyzePath(artifactPath);
  expect(fake.execCalls).toHaveLength(1);
  await analyzer.analyzePath(artifactPath, 'basic');
  status.version = '2';
  await analyzer.analyzePath(artifactPath);
  expect(fake.execCalls).toHaveLength(3);
  const folder = path.join(dir, 'artifacts', 'analyses');
  for (let i = 0; i < 11; i++) {
    status.version = '3.' + i;
    await analyzer.analyzePath(artifactPath);
  }
  expect((await analyzer.list()).analyses).toHaveLength(10);
  const files = await readdir(folder);
  expect(files).toHaveLength(10);
  for (const name of files) {
    const file = path.join(folder, name);
    expect(await readFile(file, 'utf8')).not.toMatch(/synthetic|lionscope-artifact|analyze-test/);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
});

it('accepts the default-category syntax and retries offline once without pinning partial results', async () => {
  const { analyzer, fake } = setup((args) => {
    if (args.includes('--analysis=all')) throw new Error("Unsupported analysis category 'all'");
    if (!args.includes('--analysis=basic')) throw new Error('optimization pack download failed');
    return JSON.stringify({ results: [{ artifactPath: args.at(-1) }] });
  });
  expect(await analyzer.analyzePath(artifactPath)).toMatchObject({
    partial: true,
    note: offlineNote,
    fallbackMode: 'basic',
    dex: null,
    manifest: null,
  });
  expect(fake.execCalls.map((call) => call.args[1])).toEqual([
    '--analysis=all',
    '--format=json',
    '--analysis=basic',
  ]);
  await expect(analyzer.analyzePath(artifactPath, 'optimization')).rejects.toThrow('Could not analyze');
  expect(fake.execCalls).toHaveLength(4);
  await analyzer.analyzePath(artifactPath);
  expect(fake.execCalls).toHaveLength(7);
});

it('rejects invalid paths and symlinks and never retries cancellation', async () => {
  const abort = new AbortController();
  const { ctx, analyzer, fake } = setup(() => {
    abort.abort();
    throw new Error('network failure');
  });
  for (const file of ['relative.apk', path.join(dir, 'other.txt')])
    expect(await callTool(ctx, 'analyze_artifact', { artifactPath: file }, false)).toMatchObject({
      ok: false,
      code: 'invalid_arguments',
    });
  if (process.platform !== 'win32') {
    const link = path.join(dir, 'link.jar');
    await symlink(artifactPath, link);
    await expect(analyzer.analyzePath(link)).rejects.toThrow('symbolic link');
  }
  await expect(analyzer.analyzePath(artifactPath, 'all', abort.signal)).rejects.toThrow('cancelled');
  expect(fake.execCalls).toHaveLength(1);
  await expect(stat(fake.execCalls[0]!.args.at(-1)!)).rejects.toThrow();
});

const json = { 'content-type': 'application/json', 'x-lionscope-analyze': '1' };
const binary = { ...json, 'content-type': 'application/octet-stream' };
async function serve(analyzer: ArtifactAnalyzerService) {
  const server = createServer(
    (req, res) =>
      void handleAnalyze(req, res, req.url!.split('?')[0]!, {
        port,
        allowedOrigins: new Set(['http://localhost:' + port]),
        analyzer,
      }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const port = address.port;
  function send(body?: string, headers: Record<string, string> = json, suffix = '') {
    return new Promise<{ status: number | undefined; body: string; connection: string | undefined }>(
      (resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/analyze' + suffix,
            method: body === undefined ? 'GET' : 'POST',
            headers,
          },
          (res) => {
            let text = '';
            res.on('data', (chunk) => {
              text += chunk;
            });
            res.on('end', () =>
              resolve({ status: res.statusCode, body: text, connection: res.headers.connection }),
            );
          },
        );
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
      },
    );
  }
  return { send, close: () => server.close() };
}

it('guards path and streamed requests, enforces both body limits and shares summaries', async () => {
  const { analyzer, fake, status, ctx } = setup(() => fixture('apk'));
  const { send, close } = await serve(analyzer);
  const upload = '/upload?filename=app.apk&analysis=basic';
  const input = JSON.stringify({ artifactPath });
  try {
    for (const headers of [
      {},
      { ...json, origin: 'https://elsewhere.invalid' },
      { ...json, host: 'localhost:1' },
      { ...json, 'sec-fetch-site': 'cross-site' },
    ])
      expect((await send(input, headers)).status).toBe(403);
    expect((await send(undefined, { origin: 'null' })).status).toBe(403);
    expect((await send('bad', json, upload)).status).toBe(415);
    expect((await send('bad', binary, '/upload?filename=../bad.apk')).status).toBeGreaterThanOrEqual(400);
    expect(await send('x'.repeat(4097))).toMatchObject({ status: 413, connection: 'close' });
    expect(
      await send('x', { ...binary, 'content-length': String(artifacts.MAX_ARTIFACT_BYTES + 1) }, upload),
    ).toMatchObject({ status: 413, connection: 'close' });
    const stage = artifacts.stageArtifactStream;
    const spy = vi
      .spyOn(artifacts, 'stageArtifactStream')
      .mockImplementationOnce((stream, options) => stage(stream, { ...options, maxBytes: 3 }));
    try {
      expect(await send('abcd', binary, upload)).toMatchObject({ status: 413, connection: 'close' });
      expect(spy.mock.calls[0]?.[1].maxBytes).toBe(512 * 1024 * 1024);
    } finally {
      spy.mockRestore();
    }
    status.capabilities.analyze = false;
    for (const installed of [false, true]) {
      status.installed = installed;
      const response = await send(input);
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({
        code: 'android_cli_unavailable',
        missingCapability: 'analyze',
        hint: expect.stringContaining('Install'),
      });
      expect(await callTool(ctx, 'analyze_artifact', { artifactPath }, false)).toMatchObject({
        ok: false,
        error: expect.stringContaining('android_cli_unavailable'),
      });
    }
    expect(fake.execCalls).toHaveLength(0);
    status.capabilities.analyze = true;
    const response = await send('binary data', binary, upload);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      fileName: 'app.apk',
      fileSizeBytes: 11,
      analysisMode: 'basic',
    });
    await expect(stat(fake.execCalls[0]!.args.at(-1)!)).rejects.toThrow();
    expect((await send(input)).status).toBe(200);
    const list = await send();
    expect(JSON.parse(list.body)).toMatchObject({
      androidCli: { capabilities: { analyze: true } },
      analyses: [{ fileName: 'sample.jar' }, { fileName: 'app.apk' }],
    });
    expect(list.body).not.toMatch(/lionscope-artifact|analyze-test/);
  } finally {
    close();
  }
});

it('hides stderr and deletes failed uploads', async () => {
  const { analyzer, fake } = setup((args) => {
    throw new Error('invalid ' + args.at(-1));
  });
  const { send, close } = await serve(analyzer);
  try {
    const response = await send('binary', binary, '/upload?filename=sample.aar');
    expect(response.status).toBe(422);
    expect(response.body).not.toContain('lionscope-artifact');
    expect(fake.execCalls).toHaveLength(1);
    await expect(stat(fake.execCalls[0]!.args.at(-1)!)).rejects.toThrow();
  } finally {
    close();
  }
});

it.skipIf(process.platform === 'win32')(
  'does not follow a symlinked cache or expose malformed cached fields',
  async () => {
    const { analyzer, create } = setup();
    const result = await analyzer.analyzePath(artifactPath);
    const folder = path.join(dir, 'artifacts', 'analyses');
    const file = path.join(folder, result.id + '.json');
    await writeFile(file, JSON.stringify({ ...result, fileName: '/private/host/path.jar' }));
    expect((await create().list()).analyses).toEqual([]);
    await rm(file);
    const target = path.join(dir, 'elsewhere');
    await writeFile(target, JSON.stringify(result), { mode: 0o600 });
    await symlink(target, file);
    expect((await create().list()).analyses).toEqual([]);
    await rm(folder, { recursive: true });
    await symlink(dir, folder);
    expect(await create().analyzePath(artifactPath)).toMatchObject({ id: result.id });
    expect(await readdir(dir)).not.toContain(result.id + '.json');
  },
);
