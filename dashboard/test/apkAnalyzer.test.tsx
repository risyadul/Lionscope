import { parseArtifactAnalysisList, parseArtifactSummary } from '@lionscope/protocol/artifact-analysis';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ApkAnalyzerPage from '../src/artifacts/ApkAnalyzerPage.tsx';
import { sample, previous } from './artifactFixture.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function setup(analyze = true, analyses: unknown[] = []) {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ androidCli: { capabilities: { analyze } }, analyses }));
  vi.stubGlobal('fetch', request);
  render(<ApkAnalyzerPage cli={null} />);
  await screen.findByText(analyze ? 'Drop file or browse' : 'Set up Android CLI');
  return request;
}
it('streams a raw File, reports progress and aborts on cancel', async () => {
  await setup();
  const send = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
  const open = vi.spyOn(XMLHttpRequest.prototype, 'open');
  const headers = vi.spyOn(XMLHttpRequest.prototype, 'setRequestHeader');
  const abort = vi.spyOn(XMLHttpRequest.prototype, 'abort');
  const file = new File(['bytes'], 'shop & test.aab');
  fireEvent.drop(screen.getByText('Drop file or browse'), { dataTransfer: { files: [file] } });
  expect(open).toHaveBeenCalledWith('POST', '/api/analyze/upload?filename=shop+%26+test.aab&analysis=all');
  expect(headers).toHaveBeenCalledWith('X-Lionscope-Analyze', '1');
  expect(headers).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
  expect(send.mock.calls[0]![0]).toBe(file);
  const xhr = send.mock.contexts[0]!;
  if (!(xhr instanceof XMLHttpRequest)) throw new Error('Missing upload');
  act(() => {
    xhr.upload.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, total: 10, loaded: 4 }));
  });
  screen.getByText('Uploading 40%');
  fireEvent.click(screen.getByText('Cancel'));
  expect(abort).toHaveBeenCalledOnce();
  expect(screen.queryByText('Cancel')).toBeNull();
});
it('rejects oversized picker files before sending', async () => {
  await setup();
  const send = vi.spyOn(XMLHttpRequest.prototype, 'send');
  const file = new File(['bytes'], 'large.jar');
  Object.defineProperty(file, 'size', { value: 512 * 1024 * 1024 + 1 });
  fireEvent.change(screen.getByLabelText('Artifact file'), { target: { files: [file] } });
  await screen.findByText(/512 MiB/);
  expect(send).not.toHaveBeenCalled();
});
it('submits host paths, reports partial results and leaves missing data unavailable', async () => {
  const request = await setup();
  request.mockResolvedValueOnce(
    Response.json({ ...sample, partial: true, dex: null, keepRuleWarnings: [], r8Version: null }),
  );
  fireEvent.change(screen.getByLabelText('Host path'), { target: { value: '/build/app.apk' } });
  fireEvent.click(screen.getByText('Analyze'));
  await screen.findByText(/unavailable offline/);
  expect(request).toHaveBeenLastCalledWith(
    '/api/analyze',
    expect.objectContaining({
      method: 'POST',
      headers: { 'X-Lionscope-Analyze': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactPath: '/build/app.apk', analysis: 'all' }),
    }),
  );
  expect(screen.getAllByText('Not available yet').length).toBeGreaterThan(3);
  expect(screen.queryByText(/%/)).toBeNull();
  screen.getByText('com.example.shop');
  fireEvent.change(screen.getByLabelText('Analysis mode'), { target: { value: 'basic' } });
  request.mockResolvedValueOnce(Response.json({ error: 'Invalid artifact path' }, { status: 400 }));
  fireEvent.click(screen.getByText('Analyze'));
  await screen.findByText('Invalid artifact path');
  expect(request.mock.calls.at(-1)?.[1].body).toContain('"analysis":"basic"');
});
it('compares only measured metrics and filters added and removed permissions', async () => {
  await setup(true, [sample, previous]);
  fireEvent.change(screen.getByLabelText('Baseline'), { target: { value: previous.id } });
  screen.getByText('+6');
  screen.getByText('−4');
  screen.getByText('+1 MiB');
  expect(screen.getAllByText('−1 MiB')).toHaveLength(2);
  screen.getByText('+ Added');
  screen.getByText('− Removed');
  fireEvent.change(screen.getByLabelText('Filter permissions'), { target: { value: 'contacts' } });
  expect(screen.queryByText('+ Added')).toBeNull();
  screen.getByText('− Removed');
  fireEvent.change(screen.getByLabelText('Recent'), { target: { value: previous.id } });
  expect(screen.queryByText('Change')).toBeNull();
});
it('imports CLI JSON and summaries locally without a CLI, rejects malformed reports and renders text safely', async () => {
  const request = await setup(false);
  const choose = (data: unknown) =>
    fireEvent.change(screen.getByLabelText('Analysis JSON file'), {
      target: { files: [new File([JSON.stringify(data)], 'ci.json')] },
    });
  choose({ results: [] });
  await screen.findByText(/Invalid analysis JSON/);
  choose({
    results: [
      {
        artifactPath: '/private/shop.apk',
        basic: { appInfo: { packageName: '<script>example' } },
        optimization: { apkAnalysisResult: { uncompressedDexSizeBytes: '2048' } },
      },
    ],
  });
  await screen.findByText('<script>example');
  screen.getByText('2 KiB');
  expect(screen.queryByText('No keep-rule warnings')).toBeNull();
  expect(screen.queryByText(/private/)).toBeNull();
  expect(screen.getAllByText('Not available yet').length).toBeGreaterThan(0);
  choose(sample);
  await screen.findByText('35.0%');
  screen.getByText('Broad keep rule');
  expect(request).toHaveBeenCalledOnce();
});

it('validates bounded summary fields and drops unknown properties', () => {
  expect(
    parseArtifactSummary({
      ...sample,
      artifactPath: '/private/build',
      manifest: { ...sample.manifest, extra: true },
    }),
  ).toEqual(sample);
  for (const patch of [
    { fileName: 'private/build.apk' },
    { fileName: 'bad\u202e.apk' },
    { sha256: 'bad' },
    { analysisMode: 'other' },
    { fileSizeBytes: 0 },
    { analyzedAt: '2026-02-30T00:00:00Z' },
    { untrusted: undefined },
    { dex: { ...sample.dex, methodsCount: Number.MAX_SAFE_INTEGER + 1 } },
    { dex: { ...sample.dex, estimatedSavingsRatio: 1.1 } },
    { manifest: { ...sample.manifest, permissions: Array(501).fill('INTERNET') } },
    { keepRuleWarnings: Array(101).fill(sample.keepRuleWarnings[0]) },
    { keepRuleWarnings: [{ ...sample.keepRuleWarnings[0], rule: '/private/path' }] },
  ])
    expect(() => parseArtifactSummary({ ...sample, ...patch })).toThrow();
  expect(() =>
    parseArtifactAnalysisList({
      androidCli: { capabilities: { analyze: true } },
      analyses: Array(11).fill(sample),
    }),
  ).toThrow();
});
it('only reports a clean R8 result with measured R8 bytes', async () => {
  await setup(true, [
    { ...sample, keepRuleWarnings: [], dex: { ...sample.dex, r8DexSizeBytes: null } },
    { ...previous, keepRuleWarnings: [] },
  ]);
  expect(screen.queryByText('No keep-rule warnings')).toBeNull();
  fireEvent.change(screen.getByLabelText('Recent'), { target: { value: previous.id } });
  screen.getByText('No keep-rule warnings');
});
