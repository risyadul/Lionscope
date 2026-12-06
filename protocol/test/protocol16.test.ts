// Test-only: the package itself stays free of Node types.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEVICE_PROTOCOL_V15,
  DEVICE_PROTOCOL_V16,
  DEVICE_PROTOCOL_VERSION,
  isMonoNs,
  MAX_DEVICE_LINE_BYTES,
  MAX_LIB_NAME_CHARS,
  MAX_METHOD_NAME_CHARS,
  MAX_METHOD_STATS_ROWS,
  MAX_PROBE_NS_PER_CALL,
  MAX_SPAN_NAME_CHARS,
  MAX_SPANS_PER_BATCH,
  MAX_STORAGE_DATABASES,
  MAX_STORAGE_DATABASES_V16,
  maxDeviceLineBytes,
  parseDeviceMessage,
  PROTOCOL_VERSION,
  SPAN_KINDS,
} from '../src/index.ts';

const lines = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');

const DEVICE_LINES = lines('device-messages.ndjson');
const STORAGE_V16_LINES = lines('storage-v16-results.ndjson');
const RECORDER_LINES = lines('recorder-messages.ndjson');

describe('protocol 16 constants and golden fixtures', () => {
  it('announces protocol 16 and separates v15 vs v16 database caps', () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(16);
    expect(DEVICE_PROTOCOL_V16).toBe(16);
    expect(PROTOCOL_VERSION).toBe(16);
    expect(MAX_STORAGE_DATABASES).toBe(16);
    expect(MAX_STORAGE_DATABASES_V16).toBe(32);
    expect(maxDeviceLineBytes('spans', DEVICE_PROTOCOL_V16)).toBe(MAX_DEVICE_LINE_BYTES);
    expect(maxDeviceLineBytes('methodStats', DEVICE_PROTOCOL_V16)).toBe(MAX_DEVICE_LINE_BYTES);
  });

  it('parses every golden line in device-messages.ndjson on v16', () => {
    for (const line of DEVICE_LINES) {
      const parsed = parseDeviceMessage(line, DEVICE_PROTOCOL_V16);
      expect(parsed.ok, `${line}: ${parsed.ok ? '' : parsed.error}`).toBe(true);
    }
  });

  it('includes golden fixtures for v16 hello/heartbeat anchors, screen visit/monoNs, httpRequest lib/startup, spans and methodStats', () => {
    const helloAnchor = DEVICE_LINES.find(
      (line) => line.startsWith('{"type":"hello"') && line.includes('"anchor"'),
    );
    const heartbeatAnchor = DEVICE_LINES.find(
      (line) => line.startsWith('{"type":"heartbeat"') && line.includes('"anchor"'),
    );
    const screenV16 = DEVICE_LINES.find(
      (line) => line.startsWith('{"type":"screen"') && line.includes('"visit"') && line.includes('"monoNs"'),
    );
    const httpV16 = DEVICE_LINES.find(
      (line) =>
        line.startsWith('{"type":"httpRequest"') && line.includes('"lib"') && line.includes('"startup":true'),
    );
    const spansLine = DEVICE_LINES.find((line) => line.startsWith('{"type":"spans"'));
    const methodStatsLines = DEVICE_LINES.filter((line) => line.startsWith('{"type":"methodStats"'));

    expect(helloAnchor).toBeDefined();
    expect(heartbeatAnchor).toBeDefined();
    expect(screenV16).toBeDefined();
    expect(httpV16).toBeDefined();
    expect(spansLine).toBeDefined();
    expect(methodStatsLines).toHaveLength(2);

    // A v15 server accepts a v16 hello with an anchor (older servers strip unknown hello fields).
    expect(parseDeviceMessage(helloAnchor!, DEVICE_PROTOCOL_V15).ok).toBe(true);
    expect(parseDeviceMessage(helloAnchor!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: {
        type: 'hello',
        protocolVersion: 16,
        anchor: { monoNs: '1042000000000', wallMs: 1792516397000 },
      },
    });
    expect(parseDeviceMessage(heartbeatAnchor!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'heartbeat', anchor: { monoNs: '1047000000000', wallMs: 1792516402000 } },
    });
    expect(parseDeviceMessage(screenV16!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'screen', visit: 1, monoNs: '1042100000000' },
    });
    expect(parseDeviceMessage(httpV16!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'httpRequest', lib: 'com.squareup.okhttp3:okhttp', startup: true },
    });
    expect(parseDeviceMessage(spansLine!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: {
        type: 'spans',
        anchor: { monoNs: '9007199254740993123', wallMs: 1792516397500 },
        seq: 1,
        dropped: 0,
      },
    });
    expect(parseDeviceMessage(methodStatsLines[0]!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: {
        type: 'methodStats',
        visit: 1,
        truncated: true,
        calls: 27254,
        probeNsPerCall: 4.6,
        untracked: 18,
      },
    });
    expect(parseDeviceMessage(methodStatsLines[1]!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'methodStats', visit: 2, truncated: false },
    });
  });

  it('gates spans and methodStats as unnegotiated on links below v16', () => {
    const gated = DEVICE_LINES.filter((line) => /^\{"type":"(spans|methodStats)"/.test(line));
    expect(gated.length).toBeGreaterThanOrEqual(3);
    for (const line of gated) {
      const parsed = JSON.parse(line) as { type: 'spans' | 'methodStats' };
      expect(parseDeviceMessage(line, DEVICE_PROTOCOL_V15)).toEqual({
        ok: false,
        error: `${parsed.type} needs protocol version 16`,
        unnegotiated: { type: parsed.type, since: DEVICE_PROTOCOL_V16 },
      });
    }
  });

  it('parses the SDK recorder encoder fixture for both resolved and unresolved method ids', () => {
    expect(RECORDER_LINES).toHaveLength(6);
    const parsed = RECORDER_LINES.map((line) => {
      const result = parseDeviceMessage(line, DEVICE_PROTOCOL_V16);
      expect(result.ok, `${line}: ${result.ok ? '' : result.error}`).toBe(true);
      return result.ok ? result.value : null;
    });

    // Resolved startup spans + methodStats
    expect(parsed[2]).toMatchObject({
      type: 'spans',
      seq: 1,
      dropped: 0,
      spans: [
        {
          id: 1,
          visit: 1,
          sectioned: true,
          startup: true,
          async: true,
          kind: 'api',
          name: 'GET /catalog',
          lib: 'com.squareup.okhttp3:okhttp',
          ref: { http: 15 },
        },
        {
          id: 2,
          parent: 3,
          startup: true,
          kind: 'method',
          name: 'com.example.shop.CatalogVm.parse()V',
          lib: 'com.example.shop',
          thread: 'main',
        },
        {
          id: 3,
          startup: true,
          kind: 'method',
          name: 'com.example.shop.CatalogVm.load()V',
          lib: 'com.example.shop',
          thread: 'main',
        },
      ],
    });
    expect(parsed[3]).toMatchObject({
      type: 'methodStats',
      visit: 1,
      truncated: false,
      calls: 3,
      probeNsPerCall: 4.6,
      rows: [
        { lib: 'com.example.shop', method: 'com.example.shop.CatalogVm.load()V', count: 1 },
        { lib: 'com.example.shop', method: 'com.example.shop.CatalogVm.parse()V', count: 2 },
      ],
    });

    // Unresolved live spans + methodStats (#<signed-int>, row.lib = "unknown", span.lib omitted)
    expect(parsed[4]).toMatchObject({
      type: 'spans',
      seq: 2,
      dropped: 0,
      spans: [
        { id: 4, kind: 'method', name: '#4242', thread: 'main' },
        { id: 5, kind: 'method', name: '#-9001', thread: 4125 },
      ],
    });
    const unresolvedBatch = parsed[4];
    expect(unresolvedBatch?.type).toBe('spans');
    if (unresolvedBatch?.type === 'spans') {
      expect(unresolvedBatch.spans[0]).not.toHaveProperty('lib');
      expect(unresolvedBatch.spans[1]).not.toHaveProperty('lib');
    }
    expect(parsed[5]).toMatchObject({
      type: 'methodStats',
      visit: 2,
      truncated: false,
      calls: 3,
      probeNsPerCall: 4.6,
      rows: [
        { lib: 'unknown', method: '#-9001', count: 1, totalNs: '18000000', maxNs: '18000000' },
        { lib: 'unknown', method: '#4242', count: 2, totalNs: '7000000', maxNs: '6000000' },
      ],
    });
  });
});

describe('protocol 16 validation bounds', () => {
  it('validates 64-bit non-negative decimal nanosecond strings', () => {
    expect(isMonoNs('0')).toBe(true);
    expect(isMonoNs('9007199254740993123')).toBe(true); // > 2^53
    expect(isMonoNs('9223372036854775807')).toBe(true); // Long.MAX_VALUE
    expect(isMonoNs('9223372036854775808')).toBe(false); // Long.MAX_VALUE + 1
    expect(isMonoNs('-1')).toBe(false);
    expect(isMonoNs('01')).toBe(false);
    expect(isMonoNs('')).toBe(false);
    expect(isMonoNs('12.3')).toBe(false);
    expect(isMonoNs('1e9')).toBe(false);
  });

  it('flags invalid spans lines as skippable diagnostics and accepts all ten span kinds', () => {
    const baseSpan = {
      id: 1,
      kind: 'method',
      name: 'com.example.shop.HomeVm.load',
      thread: 'main',
      startNs: '1000',
      durNs: '2500000',
    };
    const base = {
      type: 'spans',
      anchor: { monoNs: '1000', wallMs: 1792516397500 },
      seq: 0,
      dropped: 0,
      spans: [baseSpan],
    };

    for (const kind of SPAN_KINDS) {
      expect(
        parseDeviceMessage(JSON.stringify({ ...base, spans: [{ ...baseSpan, kind }] }), DEVICE_PROTOCOL_V16)
          .ok,
      ).toBe(true);
    }

    const badCases = [
      { ...base, anchor: { monoNs: '-1', wallMs: 1792516397500 } },
      { ...base, anchor: { monoNs: 1000, wallMs: 1792516397500 } },
      { ...base, anchor: { monoNs: '9223372036854775808', wallMs: 1792516397500 } },
      { ...base, anchor: { monoNs: '1000', wallMs: 0 } },
      { ...base, seq: -1 },
      { ...base, dropped: -1 },
      { ...base, spans: [{ ...baseSpan, id: 0 }] },
      { ...base, spans: [{ ...baseSpan, parent: 0 }] },
      { ...base, spans: [{ ...baseSpan, visit: 0 }] },
      { ...base, spans: [{ ...baseSpan, sectioned: false }] },
      { ...base, spans: [{ ...baseSpan, startup: false }] },
      { ...base, spans: [{ ...baseSpan, kind: 'unknown' }] },
      { ...base, spans: [{ ...baseSpan, name: '' }] },
      { ...base, spans: [{ ...baseSpan, name: 'x'.repeat(MAX_SPAN_NAME_CHARS + 1) }] },
      { ...base, spans: [{ ...baseSpan, name: 'bad\nname' }] },
      { ...base, spans: [{ ...baseSpan, lib: 'x'.repeat(MAX_LIB_NAME_CHARS + 1) }] },
      { ...base, spans: [{ ...baseSpan, thread: 0 }] },
      { ...base, spans: [{ ...baseSpan, thread: 'worker' }] },
      { ...base, spans: [{ ...baseSpan, startNs: '00' }] },
      { ...base, spans: [{ ...baseSpan, durNs: '-5' }] },
      { ...base, spans: [{ ...baseSpan, ref: { http: 0 } }] },
      {
        ...base,
        spans: Array.from({ length: MAX_SPANS_PER_BATCH + 1 }, (_, i) => ({ ...baseSpan, id: i + 1 })),
      },
    ];
    for (const bad of badCases) {
      expect(
        parseDeviceMessage(JSON.stringify(bad), DEVICE_PROTOCOL_V16),
        JSON.stringify(bad).slice(0, 120),
      ).toMatchObject({
        ok: false,
        invalidDiagnostic: 'spans',
      });
    }
  });

  it('flags invalid methodStats lines as skippable diagnostics', () => {
    const row = { lib: 'com.example.shop', method: 'HomeVm.load', count: 3, totalNs: '9000', maxNs: '4000' };
    const base = { type: 'methodStats', visit: 1, truncated: false, rows: [row] };
    expect(parseDeviceMessage(JSON.stringify(base), DEVICE_PROTOCOL_V16).ok).toBe(true);

    const badCases = [
      { ...base, visit: 0 },
      { ...base, truncated: 'yes' },
      { ...base, rows: [{ ...row, lib: '' }] },
      { ...base, rows: [{ ...row, lib: 'a'.repeat(MAX_LIB_NAME_CHARS + 1) }] },
      { ...base, rows: [{ ...row, method: '' }] },
      { ...base, rows: [{ ...row, method: 'm'.repeat(MAX_METHOD_NAME_CHARS + 1) }] },
      { ...base, rows: [{ ...row, count: 0 }] },
      { ...base, rows: [{ ...row, totalNs: -1 }] },
      { ...base, rows: [{ ...row, maxNs: '01' }] },
      { ...base, rows: Array.from({ length: MAX_METHOD_STATS_ROWS + 1 }, () => row) },
      { ...base, calls: -1 },
      { ...base, probeNsPerCall: -0.1 },
      { ...base, probeNsPerCall: MAX_PROBE_NS_PER_CALL + 1 },
      { ...base, untracked: -1 },
    ];
    for (const bad of badCases) {
      expect(parseDeviceMessage(JSON.stringify(bad), DEVICE_PROTOCOL_V16)).toMatchObject({
        ok: false,
        invalidDiagnostic: 'methodStats',
      });
    }
  });

  it('validates screen visit/monoNs and httpRequest lib/startup', () => {
    expect(
      parseDeviceMessage(
        JSON.stringify({ type: 'screen', ts: 1792516397100, screen: null, visit: 0 }),
        DEVICE_PROTOCOL_V16,
      ).ok,
    ).toBe(false);
    expect(
      parseDeviceMessage(
        JSON.stringify({ type: 'screen', ts: 1792516397100, screen: null, monoNs: '-1' }),
        DEVICE_PROTOCOL_V16,
      ).ok,
    ).toBe(false);
    expect(
      parseDeviceMessage(
        JSON.stringify({
          type: 'httpRequest',
          id: 1,
          ts: 1792516397050,
          method: 'GET',
          url: 'https://api.example.test/x',
          headers: [],
          body: null,
          mockId: null,
          dropped: 0,
          startup: false,
        }),
        DEVICE_PROTOCOL_V16,
      ),
    ).toMatchObject({ ok: false, invalidDiagnostic: 'httpRequest' });
  });
});

describe('protocol 16 storage negotiation', () => {
  it('validates golden v16 storage listing and v16/v15 library schema fixtures', () => {
    expect(STORAGE_V16_LINES).toHaveLength(3);
    const [listLine, v16SchemaLine, v15SchemaLine] = STORAGE_V16_LINES;

    expect(parseDeviceMessage(listLine!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: {
        type: 'storageListResult',
        untracked: 8,
        databases: [
          { name: 'app.db', status: 'ok' },
          { name: 'androidx.work.workdb', status: 'ok', lib: 'androidx.work:work-runtime', auto: true },
        ],
      },
    });

    // v16 link accepts `readOnly: "library"`, whereas a v15 link rejects it.
    expect(parseDeviceMessage(v16SchemaLine!, DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'storageReadResult', tables: [{ name: 'WorkSpec', readOnly: 'library' }] },
    });
    expect(parseDeviceMessage(v16SchemaLine!, DEVICE_PROTOCOL_V15)).toMatchObject({
      ok: false,
      invalidDiagnostic: 'storageReadResult',
    });

    // A v15 server accepts a library table's `unsupported:library` schema (and v16 accepts it too).
    expect(parseDeviceMessage(v15SchemaLine!, DEVICE_PROTOCOL_V15)).toMatchObject({
      ok: true,
      value: { type: 'storageReadResult', tables: [{ name: 'WorkSpec', readOnly: 'unsupported:library' }] },
    });
    expect(parseDeviceMessage(v15SchemaLine!, DEVICE_PROTOCOL_V16).ok).toBe(true);
  });

  it('caps storage listings at 16 databases below v16 and 32 databases on v16 links', () => {
    const listing = (count: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: 'storageListResult',
        requestId: 1,
        code: 'ok',
        prefs: [],
        prefsTruncated: false,
        databases: Array.from({ length: count }, (_, i) => ({ name: `db_${i}.db`, status: 'ok' })),
        ...extra,
      });

    // 16 databases: accepted on v15 and v16.
    expect(parseDeviceMessage(listing(16), DEVICE_PROTOCOL_V15).ok).toBe(true);
    expect(parseDeviceMessage(listing(16), DEVICE_PROTOCOL_V16).ok).toBe(true);

    // 17 databases: rejected on v15, accepted on v16.
    expect(parseDeviceMessage(listing(17), DEVICE_PROTOCOL_V15)).toMatchObject({
      ok: false,
      invalidDiagnostic: 'storageListResult',
    });
    expect(parseDeviceMessage(listing(17), DEVICE_PROTOCOL_V16).ok).toBe(true);

    // 32 databases with untracked count: accepted on v16, rejected on v15.
    expect(parseDeviceMessage(listing(32, { untracked: 8 }), DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: true,
      value: { type: 'storageListResult', untracked: 8 },
    });
    expect(parseDeviceMessage(listing(32), DEVICE_PROTOCOL_V15)).toMatchObject({
      ok: false,
      invalidDiagnostic: 'storageListResult',
    });

    // 33 databases: rejected even on v16.
    expect(parseDeviceMessage(listing(33), DEVICE_PROTOCOL_V16)).toMatchObject({
      ok: false,
      invalidDiagnostic: 'storageListResult',
    });
  });

  it('gates readOnly "library" on pages below v16 while accepting "unsupported:library" and read_only:library writes', () => {
    const pageResult = (readOnly: string) =>
      JSON.stringify({
        type: 'storageReadResult',
        requestId: 2,
        code: 'ok',
        pages: [
          {
            table: 'WorkSpec',
            columns: ['id'],
            pk: ['id'],
            readOnly,
            rows: [],
            nextCursor: null,
            truncated: false,
          },
        ],
        txMs: 1,
      });

    expect(parseDeviceMessage(pageResult('library'), DEVICE_PROTOCOL_V16).ok).toBe(true);
    expect(parseDeviceMessage(pageResult('library'), DEVICE_PROTOCOL_V15)).toMatchObject({
      ok: false,
      invalidDiagnostic: 'storageReadResult',
    });
    expect(parseDeviceMessage(pageResult('unsupported:library'), DEVICE_PROTOCOL_V15).ok).toBe(true);

    const writeRefusal = (code: string) =>
      JSON.stringify({
        type: 'storageWriteResult',
        requestId: 3,
        opId: '00000000-0000-4000-8000-000000000501',
        phase: 'final',
        code,
      });
    expect(parseDeviceMessage(writeRefusal('unsupported:library'), DEVICE_PROTOCOL_V15).ok).toBe(true);
    expect(parseDeviceMessage(writeRefusal('read_only:library'), DEVICE_PROTOCOL_V15).ok).toBe(true);
    expect(parseDeviceMessage(writeRefusal('read_only:library'), DEVICE_PROTOCOL_V16).ok).toBe(true);
  });
});
