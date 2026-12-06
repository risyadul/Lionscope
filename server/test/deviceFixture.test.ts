import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import type { DeviceMessage, ServerMessage } from '@lionscope/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createDeviceGateway } from '../src/device/deviceGateway.ts';
import { SdkInspectError } from '../src/device/sdkLink.ts';
import { droppedFramesMessage } from '../src/device/sdkBridge.ts';
import type { DeviceGateway } from '../src/device/deviceGateway.ts';
import { SessionManager } from '../src/session/sessionManager.ts';
import { DeviceClient } from './helpers/deviceClient.ts';
import { mockInput } from './helpers/networkFixtures.ts';
import { execShellCommand, FakeAdb, FakeDevice, fixture } from './helpers/fakes.ts';

const GOLDEN = readFileSync(
  new URL('../../protocol/fixtures/device-messages.ndjson', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => line.trim() !== '');
const HELLO = JSON.parse(GOLDEN[0] ?? '{}') as Extract<DeviceMessage, { type: 'hello' }>;
const isHello = (line: string) => line.startsWith('{"type":"hello"');
/** The golden lines after the first hello, without the later (v7) hello: one link says hello once. */
const LINES = GOLDEN.slice(1).filter((line) => !isHello(line));
/** The 0.9.0 stall lines (origin facts), which only a v9 SDK sends. */
const V9_STALL = /^\{"type":"stall".*"(outerFrames|rx|coroutine)":/;
const BELOW_V9 = LINES.filter((line) => !V9_STALL.test(line));
const V7_NONCE = (JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as { nonce?: string }).nonce ?? '';
/** The device clock runs 5 s behind the laptop. */
const OFFSET_MS = 5000;
/** Device wall clock when the test starts: just after the fixture's last screen change. */
const DEVICE_START_MS = HELLO.deviceWallMs + 3000;
const laptop = (deviceMs: number) => deviceMs + OFFSET_MS;

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('golden device messages through the gateway', () => {
  let manager: SessionManager | null = null;
  let gateway: DeviceGateway | null = null;

  afterEach(async () => {
    await manager?.close();
    await gateway?.close();
  });

  /**
   * A running session on a step clock: frozen while the session starts (so the measured offset is exactly
   * OFFSET_MS), then moved to just after the fixture's last screen change. Resolves with the gateway port.
   */
  async function startSession() {
    let clock = laptop(HELLO.deviceWallMs - 1000);
    const now = () => clock;
    const device = new FakeDevice();
    device.pid = HELLO.pid; // the hello's PID is the app's process on the session device
    /** The link keys handed to the app (`am broadcast … --es key <hex>`). */
    const keys: string[] = [];
    const adb = new FakeAdb(
      (args) => {
        if (args[0] === 'devices') return fixture('adb-devices.txt');
        // The gateway checks a hello's PID with `adb shell pidof` before welcoming it.
        const command = execShellCommand(args);
        if (command?.startsWith('am broadcast ')) {
          keys.push(/--es key ([0-9a-f]+)/.exec(command)?.[1] ?? '');
          return 'Broadcasting: Intent { flg=0x400000 cmp=com.example.shop/x (has extras) }\nBroadcast completed: result=0\n';
        }
        return command?.startsWith('pidof ') ? String(device.handle(command)) : '';
      },
      (command) => {
        if (command === 'date +%s%3N') return `${clock - OFFSET_MS}\n`;
        // No gfxinfo frames: only the SDK feeds the frames stream here.
        if (command.includes('gfxinfo')) return `${device.uptimeLine}No process found for: ${HELLO.pid}\n`;
        return device.handle(command);
      },
    );
    const messages: ServerMessage[] = [];
    const ofType = <T extends ServerMessage['type']>(type: T) =>
      messages.filter((message): message is Extract<ServerMessage, { type: T }> => message.type === type);
    const sessions = new SessionManager({
      adb,
      broadcast: (message) => messages.push(message),
      now,
      deviceGatewayPort: () => gateway?.address?.port ?? null,
    });
    manager = sessions;
    gateway = createDeviceGateway({ port: 0, target: sessions });
    const { port } = await gateway.listen();

    await sessions.startSession('emulator-5554', HELLO.packageName);
    await waitUntil(() => sessions.getSessionState().status === 'running');
    clock = laptop(DEVICE_START_MS);
    const setClock = (ms: number) => {
      clock = ms;
    };
    return { adb, device, manager: sessions, port, ofType, clock: { set: setClock }, keys };
  }

  it('produces screen spans, SDK frame samples and a breakdown', async () => {
    const { adb, device, manager, port, ofType } = await startSession();
    expect(adb.reverseCalls[0]).toEqual(['-s', 'emulator-5554', 'reverse', 'tcp:8700', `tcp:${port}`]);

    const client = await DeviceClient.open(port);
    for (const line of [GOLDEN[0] ?? '', ...LINES]) client.send(line);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => ofType('breakdown').length > 0);
    expect(manager.getSessionState().sdk).toEqual({
      connected: true,
      linkGeneration: 1,
      sdkVersion: '0.1.0',
      processName: HELLO.processName,
      apiLevel: 35,
      framesActive: true,
      protocolVersion: 1,
      options: DEFAULT_SDK_OPTIONS,
      network: 'needs_sdk',
    });
    // The hello's PID was checked with pidof right away.
    expect(device.commands.filter((command) => command.startsWith('pidof')).length).toBeGreaterThanOrEqual(2);

    const bucketEnd = laptop(1792516375500);
    const sdkFrames = ofType('frames').filter((message) => message.sample.source === 'sdk');
    // The 24.5 ms frame is a first draw: counted, but left out of jank, slow, percentiles and stage means.
    expect(sdkFrames[0]?.sample).toEqual({
      ts: bucketEnd,
      frameCount: 2,
      jankCount: 0, // 7.9 ms is within its deadline
      slowCount: 0,
      fps: 4,
      p50Ms: 7.9,
      p90Ms: 7.9,
      p99Ms: 7.9,
      maxMs: 7.9,
      frameIntervalMs: 8.33,
      frameIntervalSource: 'reported',
      durationsMs: [7.9],
      source: 'sdk',
    });
    // Later golden lines may add more batches: assert on the first bucket only.
    expect(ofType('breakdown')[0]?.sample).toEqual({
      ts: bucketEnd,
      screen: 'homepage',
      frameCount: 2,
      jankCount: 0,
      slowCount: 0,
      meanStageMs: {
        input: 0.2,
        animation: 0.4,
        layout: 1.1,
        draw: 1.6,
        sync: 0.3,
        command: 1.2,
        swap: 0.5,
        delay: 2.6,
        gpu: 2.1,
      },
      p90TotalMs: 7.9,
      maxTotalMs: 7.9,
      frameIntervalMs: 8.33,
    });
    // Dropped frames are summed per session; the (throttled) notice carries the total as of the first
    // golden batch that reports drops.
    const firstDrop = GOLDEN.map((line) => JSON.parse(line) as DeviceMessage)
      .map((message) => (message.type === 'frames' ? (message.droppedFrames ?? 0) : 0))
      .find((count) => count > 0);
    expect(firstDrop).toBeGreaterThan(0);
    await waitUntil(() =>
      ofType('error').some((message) => message.message === droppedFramesMessage(firstDrop ?? 0)),
    );

    client.close();
    await waitUntil(() => manager?.getSessionState().sdk?.connected === false);
    const main = {
      name: 'MainActivity',
      className: 'com.example.shop.ui.MainActivity',
      kind: 'activity',
    };
    const home = {
      name: 'homepage',
      className: 'com.example.shop.ui.home.HomeFragment',
      kind: 'fragment',
    };
    const promo = {
      name: 'BottomSheetPromo',
      className: 'com.example.shop.ui.promo.PromoBottomSheet',
      kind: 'dialog',
    };
    const product = {
      name: 'product/{id}',
      className: 'product/{id}?tab={tab}',
      kind: 'destination',
    };
    const catalog = {
      name: 'catalog',
      className: 'com.example.shop.ui.catalog.CatalogFragment',
      kind: 'fragment',
    };
    const spans = ofType('screen').map((message) => message.span);
    expect(spans.slice(0, 6)).toEqual([
      { start: laptop(1792516375100), end: null, screen: main },
      { start: laptop(1792516375250), end: null, screen: home },
      { start: laptop(1792516376000), end: null, screen: promo },
      { start: laptop(1792516377000), end: null, screen: null },
      { start: laptop(1792516377500), end: null, screen: product },
      { start: laptop(1792516377800), end: null, screen: catalog },
    ]);
    // Link closed: the open span is re-sent closed.
    expect(spans[6]).toEqual({
      start: laptop(1792516377800),
      end: laptop(DEVICE_START_MS),
      screen: catalog,
    });
    expect(manager.getSessionState().sdk?.framesActive).toBe(false);

    const snapshot = manager.getSnapshot();
    expect(snapshot.screens?.map((span) => span.end)).toEqual([
      laptop(1792516375250),
      laptop(1792516376000),
      laptop(1792516377000),
      laptop(1792516377500),
      laptop(1792516377800),
      laptop(DEVICE_START_MS),
    ]);
    expect(snapshot.breakdown?.length).toBeGreaterThanOrEqual(1);
    expect(snapshot.frames.filter((sample) => sample.source === 'sdk').length).toBe(sdkFrames.length);
  });
  it('on a v2 link: config after the welcome, and stalls / StrictMode violations on the laptop clock', async () => {
    const { manager, port, ofType } = await startSession();
    const v2Lines = BELOW_V9.filter((line) => /"type":"(stall|strictmode)"/.test(line));
    expect(v2Lines).toHaveLength(2);

    const client = await DeviceClient.open(port);
    client.send({ ...HELLO, protocolVersion: 2 });
    for (const line of BELOW_V9) client.send(line);
    await client.waitFor((message) => message.type === 'config');
    expect(client.rawLines.slice(0, 2)).toEqual([
      '{"type":"welcome","protocolVersion":2}',
      '{"type":"config","stallThresholdMs":150,"strictMode":false,"inflateTracking":true}',
    ]);
    await waitUntil(() => ofType('strictmode').length > 0);
    expect(manager.getSessionState().sdk).toMatchObject({ connected: true, protocolVersion: 2 });

    const [stallLine, strictLine] = v2Lines.map((line) => JSON.parse(line) as DeviceMessage);
    const { type: _stall, ...stall } = stallLine as Extract<DeviceMessage, { type: 'stall' }>;
    const { type: _strict, ...violation } = strictLine as Extract<DeviceMessage, { type: 'strictmode' }>;
    expect(ofType('stall').map((message) => message.sample)).toEqual([{ ...stall, ts: laptop(stall.ts) }]);
    // Sent 1 s ahead of the device's "now" (within the accepted lead): placed at now.
    expect(ofType('strictmode').map((message) => message.sample)).toEqual([
      { ...violation, ts: laptop(DEVICE_START_MS) },
    ]);
    expect(manager.getSnapshot()).toMatchObject({
      stalls: [ofType('stall')[0]?.sample],
      strictMode: [ofType('strictmode')[0]?.sample],
    });

    // Options changed from the dashboard reach the live link.
    manager.setSdkOptions({ strictMode: true });
    await client.waitFor((message) => message.type === 'config' && message.strictMode);
    expect(client.rawLines.at(-1)).toBe(
      '{"type":"config","stallThresholdMs":150,"strictMode":true,"inflateTracking":true}',
    );
    client.close();
  });

  it('on a v3 link: inflations and view trees on the laptop clock, ignored on a v2 link', async () => {
    const { manager, port, ofType } = await startSession();
    const [inflateLine, labelLine, treeLine] = GOLDEN.filter((line) =>
      /^\{"type":"(inflate|viewtree)"/.test(line),
    ).map((line) => JSON.parse(line) as DeviceMessage);
    const v3 = await DeviceClient.open(port);
    v3.send({ ...HELLO, protocolVersion: 3 });
    for (const line of LINES) v3.send(line);
    await waitUntil(() => ofType('viewtree').length > 0);
    const { type: _i, ...inflate } = inflateLine as Extract<DeviceMessage, { type: 'inflate' }>;
    const { type: _l, ...label } = labelLine as Extract<DeviceMessage, { type: 'inflate' }>;
    const { type: _t, ...tree } = treeLine as Extract<DeviceMessage, { type: 'viewtree' }>;
    expect(ofType('inflate').map((message) => message.sample)).toEqual([
      { ...inflate, ts: laptop(inflate.ts) },
      { ...label, ts: laptop(label.ts) },
    ]);
    expect(ofType('viewtree').map((message) => message.sample)).toEqual([{ ...tree, ts: laptop(tree.ts) }]);
    expect(manager.getSnapshot()).toMatchObject({
      inflates: ofType('inflate').map((message) => message.sample),
      viewTrees: [ofType('viewtree')[0]?.sample],
    });
    await v3.waitFor((message) => message.type === 'config');
    expect(v3.rawLines[0]).toBe('{"type":"welcome","protocolVersion":3}');
    expect(v3.rawLines[1]).toBe(
      '{"type":"config","stallThresholdMs":150,"strictMode":false,"inflateTracking":true}',
    );

    // Options round trip: the dashboard's toggle reaches the link and the session state.
    manager.setSdkOptions({ inflateTracking: false });
    await v3.waitFor((message) => message.type === 'config' && !message.inflateTracking);
    expect(v3.rawLines.at(-1)).toBe(
      '{"type":"config","stallThresholdMs":150,"strictMode":false,"inflateTracking":false}',
    );
    expect(manager.getSessionState().sdk?.options).toEqual({
      stallThresholdMs: 150,
      strictMode: false,
      inflateTracking: false,
      rxTracking: true,
      savedStateTracking: true,
    });
    v3.close();
  });

  it('on a v9 link: stalls keep their origin facts, and config carries rxTracking', async () => {
    const { manager, port, ofType } = await startSession();
    const v9Lines = LINES.filter((line) => V9_STALL.test(line));
    expect(v9Lines).toHaveLength(2);
    const client = await DeviceClient.open(port);
    client.send({ ...HELLO, protocolVersion: 9 });
    for (const line of v9Lines) client.send(line);
    await waitUntil(() => ofType('stall').length === 2);
    expect(client.rawLines.slice(0, 2)).toEqual([
      '{"type":"welcome","protocolVersion":9,"mode":"session"}',
      '{"type":"config","stallThresholdMs":150,"strictMode":false,"inflateTracking":true,"rxTracking":true}',
    ]);
    const expected = v9Lines.map((line) => {
      const { type: _stall, ...stall } = JSON.parse(line) as Extract<DeviceMessage, { type: 'stall' }>;
      return { ...stall, ts: laptop(stall.ts) };
    });
    expect(ofType('stall').map((message) => message.sample)).toEqual(expected);
    expect(manager.getSnapshot().stalls).toEqual(expected);

    manager.setSdkOptions({ rxTracking: false });
    await client.waitFor((message) => message.type === 'config' && message.rxTracking === false);
    expect(client.rawLines.at(-1)).toBe(
      '{"type":"config","stallThresholdMs":150,"strictMode":false,"inflateTracking":true,"rxTracking":false}',
    );
    expect(manager.getSessionState().sdk?.options?.rxTracking).toBe(false);
    client.close();
  });

  it('on a v4 link: answers an inspect request with the golden snapshot, and an error with its reason', async () => {
    const { manager, port } = await startSession();
    const golden = (type: string) => {
      const line = GOLDEN.find((candidate) => candidate.startsWith(`{"type":"${type}"`));
      return JSON.parse(line ?? '{}') as Record<string, unknown>;
    };
    const client = await DeviceClient.open(port);
    client.send({ ...HELLO, protocolVersion: 4 });
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);
    const link = manager.inspectorSource('emulator-5554')?.link;
    expect(link?.protocolVersion).toBe(4);
    expect(manager.inspectorSource('R58M123ABC')).toBeNull();

    const requests = () =>
      client.received.flatMap((message) => (message.type === 'inspect' ? [message.requestId] : []));
    const answer = link?.inspect();
    await client.waitFor((message) => message.type === 'inspect');
    const [requestId = -1] = requests();
    expect(client.rawLines.at(-1)).toBe(`{"type":"inspect","requestId":${requestId}}`);
    client.send({ ...golden('inspectBegin'), requestId });
    client.send({ ...golden('inspectNodes'), requestId });
    const inspection = await answer;
    expect(inspection?.begin).toEqual({ ...golden('inspectBegin'), requestId });
    expect(inspection?.nodes).toEqual(golden('inspectNodes').nodes);

    const failing = link?.inspect();
    await waitUntil(() => requests().length === 2);
    client.send({ ...golden('inspectError'), requestId: requests()[1] });
    await expect(failing).rejects.toEqual(new SdkInspectError('background'));
    expect(manager.getSessionState().sdk?.connected).toBe(true);
    client.close();
  });

  it('on a v7 link: HTTP exchanges on the laptop clock, and the mock rules sent after the welcome and confirmed', async () => {
    const { manager, port, ofType, clock, keys } = await startSession();
    // Rev 3 with two rules, like the golden `mocksApplied`.
    manager.setNetworkMock(mockInput(), 'user');
    manager.setNetworkMock(mockInput({ url: 'https://api.example.com/v1/cart', method: 'POST' }), 'user');
    manager.setNetworkMock({ ...mockInput({ status: 503 }), id: 'm1' }, 'user');
    const client = await DeviceClient.open(port);
    client.send({ ...HELLO, protocolVersion: 7, nonce: V7_NONCE });
    await client.waitFor((message) => message.type === 'mock');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);
    // The link key went to the app before the welcome, which proves the server holds it.
    expect(keys).toHaveLength(1);
    const proof = createHmac('sha256', Buffer.from(keys[0] ?? '', 'hex'))
      .update(`${V7_NONCE}:7:session`)
      .digest('hex');
    expect(client.rawLines[0]).toBe(
      `{"type":"welcome","protocolVersion":7,"mode":"session","proof":"${proof}"}`,
    );
    expect(manager.getSessionState().sdk?.network).toBe('active');
    const sent = client.rawLines.map((line) => JSON.parse(line) as { type: string });
    expect(sent.map((message) => message.type)).toEqual(['welcome', 'config', 'mocks', 'mock', 'mock']);
    expect(sent[2]).toEqual({ type: 'mocks', rev: 3, count: 2 });

    clock.set(laptop(1792516396000));
    for (const line of GOLDEN.filter((candidate) => /"type":"(http|mocks)/.test(candidate)))
      client.send(line);
    await waitUntil(() => manager.getNetworkMocks().appliedRev === 3);
    const http = manager.getSnapshot().http ?? [];
    // Responses 3 and 4 have no request in the fixture: dropped.
    expect(http).toHaveLength(4);
    expect(http[0]).toMatchObject({
      ts: laptop(1792516381000),
      endTs: laptop(1792516381000) + 182.7,
      method: 'GET',
      url: 'https://api.example.com/v1/items?page=2&token=‹redacted›',
      state: 'complete',
      status: 200,
      headersMs: 120.4,
      responseSize: 58,
      responseType: 'application/json; charset=utf-8',
      mockId: null,
    });
    expect(http[1]).toMatchObject({ method: 'POST', status: 503, mockId: 'm1', requestSize: 21 });
    // A v14-shaped capture on this v7 link still receives the legacy policy.
    expect(manager.getHttpExchange(http[2]?.id ?? -1)).toMatchObject({
      requestHeaders: [
        ['Authorization', '‹redacted›'],
        ['Cookie', '‹redacted›'],
      ],
      requestBody: { text: '{"token":"‹redacted›"}' },
    });
    expect(manager.getHttpExchange(http[2]?.id ?? -1)).not.toHaveProperty('originalValues');
    expect(manager.getHttpExchange(http[0]?.id ?? -1)).toMatchObject({
      protocol: 'h2',
      requestHeaders: [
        ['Accept', 'application/json'],
        ['Authorization', '‹redacted›'],
      ],
      responseBody: { size: 58, text: '{"items":[{"id":42,"name":"Coffee beans"}],"next":"page3"}' },
    });
    expect(ofType('http').length).toBeGreaterThanOrEqual(4);
    expect(ofType('networkMocks').at(-1)?.mocks).toMatchObject({ rev: 3, appliedRev: 3 });
    client.close();
  });

  it('ignores the v3 golden lines on a v2 link', async () => {
    const { manager, port, ofType } = await startSession();
    const client = await DeviceClient.open(port);
    client.send({ ...HELLO, protocolVersion: 2 });
    for (const line of LINES) client.send(line);
    const done = { name: 'done', className: 'com.example.shop.ui.DoneActivity', kind: 'activity' } as const;
    client.send({ type: 'screen', ts: DEVICE_START_MS, screen: done });
    await waitUntil(() => ofType('screen').some((message) => message.span.screen?.name === 'done'));
    expect(ofType('inflate')).toEqual([]);
    expect(ofType('viewtree')).toEqual([]);
    expect(manager.getSnapshot()).toMatchObject({ inflates: [], viewTrees: [] });
    expect(manager.getSessionState().sdk?.connected).toBe(true);
    client.close();
  });

  it('ignores the v2 and v3 golden lines on a v1 link', async () => {
    const { manager, port, ofType } = await startSession();
    const client = await DeviceClient.open(port);
    for (const line of [GOLDEN[0] ?? '', ...LINES]) client.send(line);
    // Lines are handled in order: once this one is through, the v2 lines before it were skipped.
    const done = { name: 'done', className: 'com.example.shop.ui.DoneActivity', kind: 'activity' } as const;
    client.send({ type: 'screen', ts: DEVICE_START_MS, screen: done });
    await waitUntil(() => ofType('screen').some((message) => message.span.screen?.name === 'done'));
    expect(client.rawLines).toEqual(['{"type":"welcome","protocolVersion":1}']);
    expect(ofType('stall')).toEqual([]);
    expect(ofType('strictmode')).toEqual([]);
    expect(ofType('inflate')).toEqual([]);
    expect(ofType('viewtree')).toEqual([]);
    expect(manager.getSessionState().sdk?.connected).toBe(true);
    client.close();
  });

  it('on a proven v16 link: populates clock anchors, screen visits, SpanStore, MethodStatsStore, library table and Network labels', async () => {
    const { manager, port, clock, keys } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;
    expect(v16Hello.protocolVersion).toBe(16);
    const v16Heartbeat = GOLDEN.find(
      (line) => line.startsWith('{"type":"heartbeat"') && line.includes('"anchor"'),
    );
    const v16Screen = GOLDEN.find((line) => line.startsWith('{"type":"screen"') && line.includes('"monoNs"'));
    const v16Http = GOLDEN.find((line) => line.startsWith('{"type":"httpRequest"') && line.includes('"lib"'));
    const v16Spans = GOLDEN.find((line) => line.startsWith('{"type":"spans"'));
    const v16MethodStats = GOLDEN.filter((line) => line.startsWith('{"type":"methodStats"'));
    expect(Boolean(v16Heartbeat && v16Screen && v16Http && v16Spans && v16MethodStats.length === 2)).toBe(
      true,
    );

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    client.send(v16Hello);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);
    expect(keys).toHaveLength(1);
    expect(manager.getSessionState().sdk).toMatchObject({ protocolVersion: 16, network: 'active' });
    expect(manager.getClockAnchor()).toEqual(v16Hello.anchor);

    client.send(v16Heartbeat!);
    client.send(v16Screen!);
    client.send(v16Http!);
    client.send(v16Spans!);
    for (const line of v16MethodStats) client.send(line);
    await waitUntil(
      () =>
        manager.getMethodStats().length === 2 && manager.getClockAnchor()?.monoNs === '9007199254740993123',
    );

    const visits = manager.getScreenVisits();
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({
      sdkVisitId: 1,
      screen: { name: 'catalog', className: 'com.example.shop.ui.catalog.CatalogFragment', kind: 'fragment' },
      start: laptop(1792516397100),
      startMonoNs: '1042100000000',
      approximate: false,
    });

    const exchanges = manager.getHttpExchanges();
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      url: 'https://api.example.test/config',
      lib: 'com.squareup.okhttp3:okhttp',
      startup: true,
    });

    const spans = manager.getSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({
      id: 1,
      sdkVisitId: 1,
      visitId: visits[0]?.id,
      visitAttribution: 'causal',
      confidence: 'measured',
      sectioned: true,
      startup: true,
      async: true,
      kind: 'api',
      name: 'GET /config',
      lib: 'com.squareup.okhttp3:okhttp',
      library: { isApp: false, isThirdParty: true, kind: 'third_party', displayName: 'okhttp' },
      ts: laptop(1792516397500),
      durationMs: 48.2,
      approximate: false,
      ref: { http: exchanges[0]?.id },
    });
    expect(spans[1]).toMatchObject({
      id: 2,
      parent: 1,
      visitId: visits[0]?.id,
      kind: 'db',
      lib: 'androidx.room:room-runtime',
      library: { isApp: false, isThirdParty: true, kind: 'androidx', displayName: 'room-runtime' },
      ts: laptop(1792516397500) + 9.006877,
      durationMs: 3.15,
    });
    expect(manager.getSpansForVisit(visits[0]!.id)).toHaveLength(2);

    expect(manager.getMethodStatsForVisit(visits[0]!.id)).toMatchObject({
      sdkVisitId: 1,
      truncated: true,
      calls: 27254,
      probeNsPerCall: 4.6,
      untracked: 18,
      rows: [
        {
          lib: 'com.example.shop',
          library: { isApp: true, kind: 'app' },
          method: 'com.example.shop.CatalogVm.load',
        },
        { lib: 'com.example.analytics:sdk', library: { isThirdParty: true, kind: 'third_party' } },
      ],
    });

    expect(manager.getLibraries().map((entry) => entry.lib)).toEqual(
      expect.arrayContaining([
        'com.squareup.okhttp3:okhttp',
        'androidx.room:room-runtime',
        'com.example.shop',
        'com.example.analytics:sdk',
      ]),
    );
    // Closing the link fills endMonoNs on the open visit via the active clock anchor (F5).
    client.close();
    await waitUntil(() => manager.getSessionState().sdk?.connected === false);
    const closedVisit = manager.getScreenVisits()[0];
    expect(closedVisit?.end).toBe(laptop(1792516405000));
    expect(closedVisit?.endMonoNs).not.toBeNull();
  });

  it('preserves screen monoNs before any anchor arrives (F2) and pre-session startup HTTP timestamps (F6)', async () => {
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;
    const { anchor: _omittedAnchor, ...helloWithoutAnchor } = v16Hello;
    const startedAt = manager.getSessionState().startedAt!;

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    client.send(helloWithoutAnchor);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);
    expect(manager.getClockAnchor()).toBeNull();

    // Screen arrives with monoNs before any anchor exists: approximate wall placement, but startMonoNs kept.
    client.send({
      type: 'screen',
      ts: 1792516397100,
      screen: { name: 'catalog', className: 'com.example.shop.CatalogFragment', kind: 'fragment' },
      visit: 1,
      monoNs: '1042100000000',
    });
    // Later spans batch supplies an anchor and a non-causal span inside that visit's monotonic interval.
    client.send({
      type: 'spans',
      anchor: { monoNs: '1042500000000', wallMs: 1792516397500 },
      seq: 1,
      dropped: 0,
      spans: [
        {
          id: 10,
          kind: 'method',
          name: 'com.example.shop.CatalogVm.load',
          thread: 'main',
          startNs: '1042200000000',
          durNs: '5000000',
        },
      ],
    });
    // Pre-session startup HTTP request keeps its timestamp before startedAt; normal request clamps to startedAt.
    const preSessionDeviceMs = startedAt - OFFSET_MS - 10_000;
    client.send({
      type: 'httpRequest',
      id: 101,
      ts: preSessionDeviceMs,
      method: 'GET',
      url: 'https://api.example.test/startup',
      headers: [],
      body: null,
      mockId: null,
      dropped: 0,
      startup: true,
    });
    client.send({
      type: 'httpRequest',
      id: 102,
      ts: preSessionDeviceMs,
      method: 'GET',
      url: 'https://api.example.test/live',
      headers: [],
      body: null,
      mockId: null,
      dropped: 0,
    });
    await waitUntil(() => manager.getHttpExchanges().length === 2 && manager.getSpans().length === 1);

    const visit = manager.getScreenVisits()[0]!;
    expect(visit).toMatchObject({
      sdkVisitId: 1,
      startMonoNs: '1042100000000',
      approximate: true,
    });
    // Because startMonoNs was preserved, the non-causal span still attributes by monotonic interval.
    expect(manager.getSpansForVisit(visit.id)).toHaveLength(1);
    expect(manager.getSpansForVisit(visit.id)[0]).toMatchObject({
      id: 10,
      visitId: visit.id,
      visitAttribution: 'interval',
      confidence: 'measured',
    });

    const [startupReq, liveReq] = manager.getHttpExchanges();
    expect(startupReq).toMatchObject({ url: 'https://api.example.test/startup', startup: true });
    expect(startupReq!.ts).toBe(startedAt - 10_000);
    expect(liveReq).toMatchObject({ url: 'https://api.example.test/live' });
    expect(liveReq!.ts).toBe(startedAt);
    client.close();
  });

  it('resets the clock anchor when a new v16 link connects with a lower monoNs (N1)', async () => {
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;

    clock.set(laptop(1792516405000));
    const first = await DeviceClient.open(port);
    first.send({
      ...v16Hello,
      anchor: { monoNs: '900000000000000', wallMs: 1792516397000 },
    });
    await first.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getClockAnchor()?.monoNs === '900000000000000');

    // A second v16 link (e.g. after a snapshot load/reboot) starts with a lower monoNs anchor.
    const second = await DeviceClient.open(port);
    const secondAnchor = { monoNs: '5000000000', wallMs: 1792516400000 };
    second.send({ ...v16Hello, anchor: secondAnchor });
    await second.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getClockAnchor()?.monoNs === '5000000000');
    expect(manager.getClockAnchor()).toEqual(secondAnchor);

    // A screen on the second link maps accurately against the replacement anchor (+500 ms).
    second.send({
      type: 'screen',
      ts: 1792516390000,
      screen: { name: 'home', className: 'com.example.shop.HomeFragment', kind: 'fragment' },
      visit: 1,
      monoNs: '5500000000',
    });
    await waitUntil(() => manager.getScreenVisits().length === 1);
    expect(manager.getScreenVisits()[0]).toMatchObject({
      start: laptop(1792516400500),
      startMonoNs: '5500000000',
      approximate: false,
    });
    first.close();
    second.close();
  });

  it('drops spans and methodStats from an unproven v16 link without storing them', async () => {
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;
    const v16Spans = GOLDEN.find((line) => line.startsWith('{"type":"spans"'));
    const v16Stats = GOLDEN.find((line) => line.startsWith('{"type":"methodStats"'));
    const v16Screen = GOLDEN.find((line) => line.startsWith('{"type":"screen"') && line.includes('"monoNs"'));

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    const { nonce: _nonce, ...unprovenHello } = v16Hello;
    client.send(unprovenHello);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);
    expect(manager.getSessionState().sdk?.network).toBe('unverified');

    client.send(v16Spans!);
    client.send(v16Stats!);
    client.send(v16Screen!);
    await waitUntil(() => manager.getScreenVisits().length === 1);
    expect(manager.getSpans()).toEqual([]);
    expect(manager.getMethodStats()).toEqual([]);
    client.close();
  });

  it('ingests the SDK recorder encoder fixture (resolved and unresolved method ids) into server stores', async () => {
    const recorderLines = readFileSync(
      new URL('../../protocol/fixtures/recorder-messages.ndjson', import.meta.url),
      'utf8',
    )
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(recorderLines).toHaveLength(6);

    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    client.send(v16Hello);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.connected === true);

    for (const line of recorderLines) client.send(line);
    await waitUntil(() => manager.getSpans().length === 5 && manager.getMethodStats().length === 2);

    const visits = manager.getScreenVisits();
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({
      sdkVisitId: 1,
      startMonoNs: '1042100000000',
      endMonoNs: '1042300000000',
    });
    expect(visits[1]).toMatchObject({ sdkVisitId: 2, startMonoNs: '1042300000000', endMonoNs: null });

    const visit1Spans = manager.getSpansForVisit(visits[0]!.id);
    expect(visit1Spans).toHaveLength(3);
    expect(visit1Spans[0]).toMatchObject({
      id: 1,
      kind: 'api',
      name: 'GET /catalog',
      lib: 'com.squareup.okhttp3:okhttp',
      sectioned: true,
      startup: true,
      async: true,
      visitAttribution: 'causal',
    });
    expect(visit1Spans[1]).toMatchObject({
      id: 2,
      parent: 3,
      kind: 'method',
      name: 'com.example.shop.CatalogVm.parse()V',
      lib: 'com.example.shop',
      visitAttribution: 'interval',
      confidence: 'measured',
    });
    expect(visit1Spans[2]).toMatchObject({
      id: 3,
      kind: 'method',
      name: 'com.example.shop.CatalogVm.load()V',
      lib: 'com.example.shop',
      visitAttribution: 'interval',
      confidence: 'measured',
    });

    const visit2Spans = manager.getSpansForVisit(visits[1]!.id);
    expect(visit2Spans).toHaveLength(2);
    expect(visit2Spans[0]).toMatchObject({
      id: 4,
      kind: 'method',
      name: '#4242',
      thread: 'main',
      visitAttribution: 'interval',
      confidence: 'measured',
    });
    expect(visit2Spans[0]).not.toHaveProperty('lib');
    expect(visit2Spans[1]).toMatchObject({
      id: 5,
      kind: 'method',
      name: '#-9001',
      thread: 4125,
      visitAttribution: 'interval',
      confidence: 'approximate',
    });
    expect(visit2Spans[1]).not.toHaveProperty('lib');

    expect(manager.getMethodStatsForVisit(visits[0]!.id)).toMatchObject({
      sdkVisitId: 1,
      truncated: false,
      calls: 3,
      probeNsPerCall: 4.6,
      rows: [
        { lib: 'com.example.shop', method: 'com.example.shop.CatalogVm.load()V', count: 1 },
        { lib: 'com.example.shop', method: 'com.example.shop.CatalogVm.parse()V', count: 2 },
      ],
    });
    expect(manager.getMethodStatsForVisit(visits[1]!.id)).toMatchObject({
      sdkVisitId: 2,
      truncated: false,
      calls: 3,
      probeNsPerCall: 4.6,
      rows: [
        { lib: 'unknown', method: '#-9001', count: 1, totalNs: '18000000', maxNs: '18000000' },
        { lib: 'unknown', method: '#4242', count: 2, totalNs: '7000000', maxNs: '6000000' },
      ],
    });
    client.close();
  });

  it('on a first v16 connect: pre-welcome screen followed by post-welcome screen with visit id upgrades to one visit', async () => {
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    client.send(v16Hello);
    // Pre-welcome screen line sent by DeviceLink.pump() before welcome negotiates v16 (no visit / monoNs).
    client.send({
      type: 'screen',
      ts: 1792516405000,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
    });
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getScreenVisits().length === 1);

    // Post-welcome resend on v16 supplies sdkVisitId and monoNs: upgrades the open visit in place.
    client.send({
      type: 'screen',
      ts: 1792516405005,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      visit: 1,
      monoNs: '1042100000000',
    });
    await waitUntil(() => manager.getScreenVisits()[0]?.sdkVisitId === 1);

    const visits = manager.getScreenVisits();
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({
      id: 1,
      sdkVisitId: 1,
      startMonoNs: '1042100000000',
      end: null,
      endMonoNs: null,
      approximate: false,
    });
    client.close();
  });

  it('on a v16 reconnect in the same session: resent screen starts at reconnect time without overlapping the closed visit', async () => {
    const { manager, port, clock } = await startSession();
    const baseHello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;

    const connectWallMs = 1792516405000;
    const connectMonoNs = 1042100000000n;
    clock.set(laptop(connectWallMs));
    const first = await DeviceClient.open(port);
    first.send({
      ...baseHello,
      deviceWallMs: connectWallMs,
      anchor: { monoNs: connectMonoNs.toString(), wallMs: connectWallMs },
    });
    first.send({
      type: 'screen',
      ts: connectWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
    });
    await first.waitFor((message) => message.type === 'welcome');
    first.send({
      type: 'screen',
      ts: connectWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      visit: 1,
      monoNs: connectMonoNs.toString(),
    });
    await waitUntil(
      () => manager.getScreenVisits().length === 1 && manager.getScreenVisits()[0]?.sdkVisitId === 1,
    );

    // Link drops 4 s later; server closes visit 1 at connectWallMs + 4000.
    const dropWallMs = connectWallMs + 4000;
    clock.set(laptop(dropWallMs));
    first.close();
    await waitUntil(() => manager.getScreenVisits()[0]?.end === laptop(dropWallMs));

    // Reconnect 3 s later in the same session while the app is still on HomeActivity (visit 1).
    const reconnectWallMs = dropWallMs + 3000;
    const reconnectMonoNs = connectMonoNs + 7_000_000_000n;
    clock.set(laptop(reconnectWallMs));
    const second = await DeviceClient.open(port);
    second.send({
      ...baseHello,
      deviceWallMs: reconnectWallMs,
      anchor: { monoNs: reconnectMonoNs.toString(), wallMs: reconnectWallMs },
    });
    second.send({
      type: 'screen',
      ts: reconnectWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
    });
    await second.waitFor((message) => message.type === 'welcome');
    second.send({
      type: 'screen',
      ts: reconnectWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      visit: 1,
      monoNs: reconnectMonoNs.toString(),
    });
    await waitUntil(
      () => manager.getScreenVisits().length === 2 && manager.getScreenVisits()[1]?.sdkVisitId === 1,
    );

    const visits = manager.getScreenVisits();
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({
      id: 1,
      sdkVisitId: 1,
      start: laptop(connectWallMs),
      end: laptop(dropWallMs),
    });
    expect(visits[1]).toMatchObject({
      id: 2,
      sdkVisitId: 1,
      start: laptop(reconnectWallMs),
      end: null,
      startMonoNs: reconnectMonoNs.toString(),
      approximate: false,
    });
    // Non-overlapping: disconnect gap [dropWallMs, reconnectWallMs] is not counted as screen time.
    expect(visits[1]!.start).toBeGreaterThanOrEqual(visits[0]!.end!);
    second.close();
  });

  it('on a cold start with a pre-welcome screen: a multi-screen v16 startup replay discards the placeholder and keeps real visit times', async () => {
    const { manager, port, clock, ofType } = await startSession();
    const baseHello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;

    // Session started before launch; Splash ran at connect-3000 ms, Home at connect-1500 ms, link connects at t=connect.
    const connectWallMs = 1792516410000;
    const splashWallMs = connectWallMs - 3000;
    const homeWallMs = connectWallMs - 1500;
    const connectMonoNs = 10_000_000_000n;
    const splashMonoNs = 7_000_000_000n;
    const homeMonoNs = 8_500_000_000n;

    clock.set(laptop(connectWallMs));
    const client = await DeviceClient.open(port);
    client.send({
      ...baseHello,
      deviceWallMs: connectWallMs,
      anchor: { monoNs: connectMonoNs.toString(), wallMs: connectWallMs },
    });
    // Pre-welcome Home line sent by DeviceLink.pump() before welcome negotiates v16.
    client.send({
      type: 'screen',
      ts: connectWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
    });
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getScreenVisits().length === 1);

    // Verified v16 startup replay sends Splash (visit 1) then Home (visit 2) with their real timestamps.
    client.send({
      type: 'screen',
      ts: splashWallMs,
      screen: { name: 'SplashActivity', className: 'com.example.shop.SplashActivity', kind: 'activity' },
      visit: 1,
      monoNs: splashMonoNs.toString(),
    });
    client.send({
      type: 'screen',
      ts: homeWallMs,
      screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      visit: 2,
      monoNs: homeMonoNs.toString(),
    });
    await waitUntil(
      () => manager.getScreenVisits().length === 2 && manager.getScreenVisits()[1]?.sdkVisitId === 2,
    );

    const visits = manager.getScreenVisits();
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({
      id: 1,
      sdkVisitId: 1,
      screen: { name: 'SplashActivity' },
      start: laptop(splashWallMs),
      end: laptop(homeWallMs),
      startMonoNs: splashMonoNs.toString(),
      endMonoNs: homeMonoNs.toString(),
      approximate: false,
    });
    expect(visits[1]).toMatchObject({
      id: 2,
      sdkVisitId: 2,
      screen: { name: 'HomeActivity' },
      start: laptop(homeWallMs),
      end: null,
      startMonoNs: homeMonoNs.toString(),
      endMonoNs: null,
      approximate: false,
    });

    // ScreenSpans in the snapshot also discard the placeholder and preserve real wall-clock bounds.
    const screens = manager.getSnapshot().screens;
    expect(screens).toEqual([
      {
        start: laptop(splashWallMs),
        end: laptop(homeWallMs),
        screen: { name: 'SplashActivity', className: 'com.example.shop.SplashActivity', kind: 'activity' },
      },
      {
        start: laptop(homeWallMs),
        end: null,
        screen: { name: 'HomeActivity', className: 'com.example.shop.HomeActivity', kind: 'activity' },
      },
    ]);
    // Connected dashboards received an authoritative `screens` resync when the placeholder was discarded.
    expect(ofType('screens')).toEqual([
      {
        type: 'screens',
        screens: [
          {
            start: laptop(splashWallMs),
            end: null,
            screen: {
              name: 'SplashActivity',
              className: 'com.example.shop.SplashActivity',
              kind: 'activity',
            },
          },
        ],
      },
    ]);
    client.close();
  });

  it('delivers v16 startup httpRequest/httpResponse pairs into NetworkStore and rejects unproven startup requests', async () => {
    // 1. Verified v16 profiling session receives pre-session startup request + response with bodies intact.
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;
    const startedAt = manager.getSessionState().startedAt!;

    clock.set(laptop(1792516405000));
    const client = await DeviceClient.open(port);
    client.send(v16Hello);
    await client.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.network === 'active');

    const preSessionDeviceMs = startedAt - OFFSET_MS - 15_000;
    client.send({
      type: 'httpRequest',
      id: 201,
      ts: preSessionDeviceMs,
      method: 'POST',
      url: 'https://api.example.test/cold/init',
      headers: [['Content-Type', 'application/json']],
      body: {
        size: 16,
        contentType: 'application/json',
        text: '{"cold":"start"}',
        truncated: false,
        omitted: null,
      },
      mockId: null,
      dropped: 0,
      requestComplete: true,
      lib: 'com.squareup.okhttp3:okhttp',
      startup: true,
    });
    client.send({
      type: 'httpResponse',
      id: 201,
      ts: preSessionDeviceMs + 85,
      status: 200,
      protocol: 'http/1.1',
      headers: [['Content-Type', 'application/json']],
      body: {
        size: 13,
        contentType: 'application/json',
        text: '{"ready":true}',
        truncated: false,
        omitted: null,
      },
      headersMs: 40,
      durationMs: 85,
      error: null,
    });

    await waitUntil(() => manager.getHttpExchanges().some((ex) => ex.state === 'complete'));
    const [summary] = manager.getHttpExchanges();
    expect(summary).toMatchObject({
      method: 'POST',
      url: 'https://api.example.test/cold/init',
      state: 'complete',
      status: 200,
      lib: 'com.squareup.okhttp3:okhttp',
      startup: true,
    });
    expect(summary!.ts).toBe(startedAt - 15_000);
    expect(summary!.endTs).toBe(startedAt - 15_000 + 85);

    const detail = manager.getHttpExchange(summary!.id);
    expect(detail).toMatchObject({
      startup: true,
      requestBody: { text: '{"cold":"start"}' },
      responseBody: { text: '{"ready":true}' },
    });
    client.close();

    // 2. Unproven v16 link (hello without nonce -> welcome without link proof): startup request is dropped.
    const { nonce: _noNonce, ...unprovenHello } = v16Hello;
    const unproven = await DeviceClient.open(port);
    unproven.send(unprovenHello);
    await unproven.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.network === 'unverified');
    unproven.send({
      type: 'httpRequest',
      id: 202,
      ts: preSessionDeviceMs,
      method: 'GET',
      url: 'https://api.example.test/unproven-startup',
      headers: [],
      body: null,
      mockId: null,
      dropped: 0,
      requestComplete: true,
      startup: true,
    });
    unproven.send({ type: 'heartbeat', ts: preSessionDeviceMs + 100, droppedMessages: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(manager.getHttpExchanges()).toHaveLength(1);
    expect(manager.getHttpExchanges()[0]?.url).toBe('https://api.example.test/cold/init');
    unproven.close();
  });

  it('links startup api spans to paced startup httpRequest arriving later on the same link without cross-link leakage', async () => {
    const { manager, port, clock } = await startSession();
    const v16Hello = JSON.parse(GOLDEN.findLast(isHello) ?? '{}') as Extract<
      DeviceMessage,
      { type: 'hello' }
    >;
    const startedAt = manager.getSessionState().startedAt!;
    const anchorDeviceMs = startedAt - OFFSET_MS;

    clock.set(laptop(1792516405000));
    const link1 = await DeviceClient.open(port);
    link1.send(v16Hello);
    await link1.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.network === 'active');

    // Startup spans arrive first while startup HTTP exchanges are still being paced.
    link1.send({
      type: 'spans',
      anchor: { monoNs: '5000000000000', wallMs: anchorDeviceMs },
      seq: 1,
      dropped: 0,
      spans: [
        {
          id: 1,
          kind: 'api',
          name: 'GET /cold/config',
          thread: 12,
          startNs: '4995000000000',
          durNs: '45000000',
          startup: true,
          ref: { http: 301 },
        },
        {
          id: 2,
          kind: 'api',
          name: 'GET /cold/lost-before-reconnect',
          thread: 12,
          startNs: '4996000000000',
          durNs: '30000000',
          startup: true,
          ref: { http: 302 },
        },
      ],
    });
    await waitUntil(() => manager.getSpans().length === 2);
    expect(manager.getSpans().find((span) => span.id === 1)?.ref).toBeUndefined();

    // Paced startup httpRequest for sdkHttpId 301 arrives after the span batch on the same link.
    link1.send({
      type: 'httpRequest',
      id: 301,
      ts: anchorDeviceMs - 5_000,
      method: 'GET',
      url: 'https://api.example.test/cold/config',
      headers: [],
      body: null,
      mockId: null,
      dropped: 0,
      requestComplete: true,
      startup: true,
    });
    await waitUntil(() => manager.getHttpExchanges().some((ex) => ex.url.endsWith('/cold/config')));
    const exchange301 = manager.getHttpExchanges().find((ex) => ex.url.endsWith('/cold/config'));
    expect(exchange301).toBeDefined();
    expect(manager.getSpans().find((span) => span.id === 1)?.ref).toEqual({ http: exchange301!.id });
    expect(manager.getSpans().find((span) => span.id === 2)?.ref).toBeUndefined();
    link1.close();

    // A new link with the same SDK id 302 must never link link 1's unresolved span 2.
    const link2 = await DeviceClient.open(port);
    link2.send(v16Hello);
    await link2.waitFor((message) => message.type === 'welcome');
    await waitUntil(() => manager.getSessionState().sdk?.linkGeneration === 2);
    link2.send({
      type: 'httpRequest',
      id: 302,
      ts: anchorDeviceMs,
      method: 'GET',
      url: 'https://api.example.test/second-link',
      headers: [],
      body: null,
      mockId: null,
      dropped: 0,
      requestComplete: true,
    });
    await waitUntil(() => manager.getHttpExchanges().some((ex) => ex.url.endsWith('/second-link')));
    expect(manager.getSpans().find((span) => span.id === 2)?.ref).toBeUndefined();
    link2.close();
  });
});
