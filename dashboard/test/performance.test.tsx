import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSystemTraceCapture } from '../src/hooks/useSystemTraceCapture.ts';
import { CaptureTools } from '../src/components/performance/CaptureTools.tsx';
import { Heap } from '../src/components/performance/Heap.tsx';
import { Crashes } from '../src/components/performance/Crashes.tsx';
import { ReportsCspProvider } from '../src/ui/primitives/index.ts';
import { heapSchema, crashSchema, detailSchema, traceSchema } from '../src/components/performance/api.ts';

const target = { serial: 'emulator-5554', packageName: 'com.example.shop' };
const cli = { systemtrace: true, systemtracePrepare: true, heapdump: true, composeTracing: true };
const status = {
  ok: true,
  activeCaptures: [],
  preparedSessions: [],
  traceProcessor: { status: 'confirmation_required', sizeBytes: 15000000 },
};
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => Response.json(status));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});
function tools(api: number, present = true) {
  const onHeap = vi.fn();
  function Harness() {
    const control = useSystemTraceCapture({ onCaptured: vi.fn() });
    return (
      <CaptureTools
        target={target}
        api={api}
        cli={present ? cli : undefined}
        onHeap={onHeap}
        control={control}
      />
    );
  }
  render(
    <ReportsCspProvider>
      <Harness />
    </ReportsCspProvider>,
  );
  return onHeap;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const writes = () => fetchMock.mock.calls.filter(([, opts]) => opts?.method);

describe('Performance captures', () => {
  it('disables API 28 capture with an explanation', () => {
    tools(28);
    for (const name of ['Record trace', 'Dump heap']) {
      const button = screen.getByRole('button', { name });
      expect(button.hasAttribute('disabled')).toBe(true);
      expect(button.title).toContain('Android 10');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    [29, true],
    [31, false],
  ] as const)('keeps adb tracing on API %i with CLI %s', async (api, present) => {
    tools(api, present);
    click('Record trace');
    expect(screen.getByText(/ADB CPU frames only/)).toBeTruthy();
    expect(screen.queryByText('Trace Jetpack Compose')).toBeNull();
    await screen.findByText('Confirm download');
    expect(writes()).toEqual([]);
    click('Start trace');
    expect(writes()[0]?.[1]?.body).toBe(JSON.stringify({ ...target, durationMs: 30000, engine: 'adb' }));
  });
  it('prepares Compose and graphics, starts the prepared session, then stops the correct device', async () => {
    tools(31);
    fetchMock.mockImplementation(async (url, opts) => {
      if (opts?.method) return Response.json({ ok: true });
      const paths = writes().map(([path]) => path);
      expect(url).toBe('/api/system-trace');
      return Response.json({
        ...status,
        preparedSessions: paths.length === 1 ? [target] : [],
        activeCaptures: paths.length === 2 ? [target] : [],
      });
    });
    click('Record trace');
    await screen.findByText('Confirm download');
    for (const [label, option] of [
      ['Preset', 'graphics'],
      ['Duration', 'Manual up to 120 s'],
    ] as const) {
      const trigger = screen.getByRole('combobox', { name: label });
      trigger.focus();
      fireEvent.click(trigger);
      const item = screen.getByRole('option', { name: option });
      fireEvent.pointerDown(item);
      fireEvent.click(item);
      await waitFor(() => expect(trigger.textContent).toContain(option));
      // JSDOM returns focus to the document when the portaled list unmounts.
      if (!screen.queryByRole('combobox', { name: label })) {
        click('Record trace');
        await screen.findByText('Confirm download');
      }
    }
    fireEvent.click(screen.getByRole('switch'));
    click('Prepare');
    await screen.findByText(/Prepared ·/);
    expect(writes()[0]?.[1]?.body).toBe(
      JSON.stringify({ ...target, durationMs: 120000, preset: 'graphics', compose: true }),
    );
    click('Start trace');
    await screen.findByText('Stop');
    click('Stop');
    await screen.findByText('Prepare');
    expect(writes().map(([path]) => path)).toEqual([
      '/api/system-trace/prepare',
      '/api/system-trace/start',
      '/api/system-trace/stop',
    ]);
    expect(writes()[2]?.[1]?.body).toBe(JSON.stringify({ serial: target.serial }));
  });
  it('downloads only on confirmation and reports failure', async () => {
    tools(31);
    click('Record trace');
    await screen.findByText('Confirm download');
    expect(writes()).toEqual([]);
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: false, error: 'Download unavailable' }, { status: 503 }),
    );
    click('Confirm download');
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Download unavailable');
    expect(writes()[0]).toMatchObject([
      '/api/system-trace/trace-processor/download',
      { headers: { 'X-Lionscope-Settings': '1' }, body: '{"confirm":true}' },
    ]);
  });
  it.each(['hprof', 'perfetto'])('limits forced GC for %s', async (type) => {
    const done = tools(31);
    click('Dump heap');
    const gc = screen.getByRole('switch');
    fireEvent.click(gc);
    if (type === 'perfetto') {
      fireEvent.click(screen.getByLabelText(/Perfetto heap graph/));
      expect(gc.getAttribute('aria-checked')).toBe('false');
      expect(gc.hasAttribute('data-disabled')).toBe(true);
      expect(screen.getByText(/HPROF only/)).toBeTruthy();
    }
    click(type === 'hprof' ? 'Capture HPROF' : 'Capture heap graph');
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(writes()[0]).toMatchObject([
      '/api/heap-dumps/capture',
      {
        headers: { 'X-Lionscope-Heap': '1' },
        body: JSON.stringify({ ...target, type, gc: type === 'hprof' }),
      },
    ]);
  });
  it('explains missing heapdump and gates API 29 graphs', () => {
    tools(29, false);
    click('Dump heap');
    expect(screen.getByText(/CLI optional/)).toBeTruthy();
    expect(screen.getByLabelText(/Perfetto heap graph/).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Capture HPROF' }).hasAttribute('disabled')).toBe(true);
  });
});

it('compares matching files, marks partial records and confirms deletion', async () => {
  const capture = {
    ...target,
    id: 'current',
    apiLevel: 31,
    type: 'hprof',
    createdAt: 30,
    sizeBytes: 4096,
    summary: { type: 'hprof', heapDumpBytes: 3010, loadClassCount: 13, utf8Count: 24, complete: false },
  };
  const data = heapSchema.parse({
    ok: true,
    readiness: { apiLevel: 31, heapdump: true },
    captures: [
      capture,
      { ...capture, id: 'other', packageName: 'com.other', createdAt: 20 },
      { ...capture, id: 'old', sizeBytes: 2048, createdAt: 10 },
    ],
    limits: { count: 5, totalBytes: 100000 },
    usedBytes: 10240,
  });
  fetchMock.mockImplementation(async () => Response.json({ ok: true, capture }));
  const refresh = vi.fn();
  render(
    <ReportsCspProvider>
      <Heap data={data} refresh={refresh} />
    </ReportsCspProvider>,
  );
  await screen.findByText(/Partial scan/);
  expect(screen.getByText(/File change · \+2.0 KB/)).toBeTruthy();
  expect(screen.getByRole('link').getAttribute('href')).toBe('/api/heap-dumps/current/download');
  click('Delete');
  click('Cancel');
  expect(writes()).toEqual([]);
  click('Delete');
  click('Delete snapshot');
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(writes()[0]).toMatchObject([
    '/api/heap-dumps/current',
    { method: 'DELETE', headers: { 'X-Lionscope-Heap': '1' } },
  ]);
});
it('discloses escaped JVM and native stacks and omissions', () => {
  const crash = {
    ts: 100,
    kind: 'java',
    process: target.packageName,
    pid: 2,
    tid: 3,
    thread: 'main',
    exception: 'IllegalStateException',
    message: '<svg>',
    stack: ['at example.run'],
    droppedLines: 1,
  };
  const data = crashSchema.parse({
    ok: true,
    count: 2,
    crashes: [crash, { ...crash, kind: 'native', exception: 'SIGABRT', stack: ['#00 pc demo'] }],
  });
  render(<Crashes data={data} />);
  expect(screen.getByText('SIGABRT')).toBeTruthy();
  expect(screen.getAllByText('<svg>')).toHaveLength(2);
  for (const trigger of screen.getAllByText(/Stack trace/)) {
    fireEvent.click(trigger);
    expect(trigger.parentElement?.hasAttribute('open')).toBe(true);
  }
  expect(screen.getByText('at example.run')).toBeTruthy();
  expect(screen.getAllByText(/lines omitted/)).toHaveLength(2);
});

it('rejects unsafe capture paths, invalid counts, malformed stacks and malformed trace targets', () => {
  const capture = {
    ...target,
    id: 'safe',
    apiLevel: 31,
    type: 'perfetto',
    createdAt: 1,
    sizeBytes: 1024,
    summary: {
      type: 'perfetto',
      totalObjects: 2,
      reachableObjects: 1,
      shallowBytes: 64,
      topClasses: [{ name: 'Example', objects: 1, shallowBytes: 32 }],
    },
  };
  const detail = { ok: true, capture };
  expect(detailSchema.parse(detail)).toEqual(detail);
  for (const patch of [
    { id: '../x' },
    { createdAt: -1 },
    { sizeBytes: 1.5 },
    { apiLevel: Number.MAX_SAFE_INTEGER + 1 },
    { summary: { ...capture.summary, topClasses: [{}] } },
  ]) {
    expect(() => detailSchema.parse({ ok: true, capture: { ...capture, ...patch } })).toThrow(
      'Unexpected response',
    );
  }
  expect(() =>
    crashSchema.parse({
      ok: true,
      count: 1,
      crashes: [
        {
          ts: 0,
          pid: 1,
          tid: 2,
          kind: 'java',
          thread: null,
          message: null,
          exception: null,
          process: 'test',
          stack: [true],
          droppedLines: 0,
        },
      ],
    }),
  ).toThrow('Unexpected response');
  expect(() =>
    traceSchema.parse({
      ok: true,
      traceProcessor: { status: 'ready' },
      activeCaptures: [{ serial: 1 }],
      preparedSessions: [],
    }),
  ).toThrow('Unexpected response');
});
