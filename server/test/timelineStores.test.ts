import { describe, expect, it } from 'vitest';
import type { ClockAnchor, MethodStatsRow, SdkSpan } from '@lionscope/protocol';
import { ClockAnchorMapper, nsDeltaToMs, nsDurationToMs } from '../src/store/clockAnchor.ts';
import {
  classifyLibrary,
  LABEL_ENTRY_OVERHEAD_BYTES,
  LabelTable,
  LibraryTable,
} from '../src/store/labelTable.ts';
import {
  MAX_METHOD_STATS_STORE_BYTES,
  MAX_METHOD_STATS_VISITS,
  MethodStatsStore,
} from '../src/store/methodStatsStore.ts';
import { ScreenVisitStore } from '../src/store/screenVisits.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import { MAX_SPAN_STORE_BYTES, MAX_SPANS, SpanStore, type SdkSpansMessage } from '../src/store/spanStore.ts';

const WINDOW_MS = 10 * 60_000;
const T0 = 1_792_516_400_000;
const OFFSET_MS = 5_000;
const HOME = { name: 'home', className: 'com.example.shop.HomeFragment', kind: 'fragment' as const };
const CART = { name: 'cart', className: 'com.example.shop.CartFragment', kind: 'fragment' as const };

function makeSpan(id: number, overrides: Partial<SdkSpan> = {}): SdkSpan {
  return {
    id,
    kind: 'method',
    name: `com.example.shop.HomeVm.step${id}`,
    lib: 'com.example.shop',
    thread: 'main',
    startNs: '1000000000000',
    durNs: '2500000',
    ...overrides,
  };
}

function makeBatch(
  spans: SdkSpan[],
  overrides: Partial<Omit<SdkSpansMessage, 'type' | 'spans'>> = {},
): SdkSpansMessage {
  return {
    type: 'spans',
    anchor: { monoNs: '1000000000000', wallMs: T0 - OFFSET_MS },
    seq: 1,
    dropped: 0,
    spans,
    ...overrides,
  };
}

describe('LabelTable and LibraryTable', () => {
  it('deduplicates distinct strings, charges bytes once, and frees bytes when the last ref is released', () => {
    const table = new LabelTable();
    const first = table.intern('com.example.shop.HomeVm.load');
    const second = table.intern('com.example.shop.HomeVm.load');
    expect(second.id).toBe(first.id);
    expect(first.addedBytes).toBe(
      Buffer.byteLength('com.example.shop.HomeVm.load', 'utf8') + LABEL_ENTRY_OVERHEAD_BYTES,
    );
    expect(second.addedBytes).toBe(0);
    expect(table.size).toBe(1);
    expect(table.totalBytes).toBe(first.addedBytes);

    expect(table.release(first.id)).toBe(0);
    expect(table.size).toBe(1);
    expect(table.get(first.id)).toBe('com.example.shop.HomeVm.load');

    expect(table.release(first.id)).toBe(first.addedBytes);
    expect(table.size).toBe(0);
    expect(table.totalBytes).toBe(0);
    expect(table.get(first.id)).toBeUndefined();
    expect(table.release(999)).toBe(0);
  });

  it('classifies app packages, AndroidX, and third-party Maven coordinates for display', () => {
    expect(classifyLibrary('com.example.shop', 'com.example.shop')).toEqual({
      lib: 'com.example.shop',
      displayName: 'com.example.shop',
      isApp: true,
      isThirdParty: false,
      kind: 'app',
      group: null,
      artifact: null,
      version: null,
    });
    expect(classifyLibrary('com.example.shop.checkout', 'com.example.shop')).toMatchObject({
      isApp: true,
      isThirdParty: false,
      kind: 'app',
    });
    expect(classifyLibrary('androidx.room:room-runtime', 'com.example.shop')).toEqual({
      lib: 'androidx.room:room-runtime',
      displayName: 'room-runtime',
      isApp: false,
      isThirdParty: true,
      kind: 'androidx',
      group: 'androidx.room',
      artifact: 'room-runtime',
      version: null,
    });
    expect(classifyLibrary('com.squareup.okhttp3:okhttp:4.12.0', 'com.example.shop')).toEqual({
      lib: 'com.squareup.okhttp3:okhttp:4.12.0',
      displayName: 'okhttp',
      isApp: false,
      isThirdParty: true,
      kind: 'third_party',
      group: 'com.squareup.okhttp3',
      artifact: 'okhttp',
      version: '4.12.0',
    });
    // Package prefix collision check: com.example.shopping is not com.example.shop.
    expect(classifyLibrary('com.example.shopping', 'com.example.shop')).toMatchObject({
      isApp: false,
      isThirdParty: true,
      kind: 'third_party',
    });
  });

  it('interns and reference-counts library entries and caps session catalog recordings', () => {
    const libs = new LibraryTable({ packageName: 'com.example.shop' });
    const a = libs.intern('com.squareup.okhttp3:okhttp');
    const a2 = libs.intern('com.squareup.okhttp3:okhttp');
    expect(a2.id).toBe(a.id);
    expect(a2.addedBytes).toBe(0);
    expect(libs.size).toBe(1);
    expect(libs.release(a.id)).toBe(0);
    expect(libs.release(a.id)).toBe(a.addedBytes);
    expect(libs.size).toBe(0);
    expect(libs.totalBytes).toBe(0);

    const catalog = new LibraryTable({ packageName: 'com.example.shop', maxEntries: 2 });
    catalog.record('lib:one');
    catalog.record('lib:two');
    catalog.record('lib:one'); // duplicate does not evict
    expect(catalog.size).toBe(2);
    catalog.record('lib:three');
    expect(catalog.list().map((entry) => entry.lib)).toEqual(['lib:two', 'lib:three']);
  });
});

describe('ClockAnchorMapper', () => {
  it('maps monotonic ns (> 2^53) to device wall ms and laptop ms with sub-millisecond precision', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const anchor: ClockAnchor = { monoNs: '9007199254740993123', wallMs: 1_792_516_397_500 };
    mapper.update(anchor);

    const forward = mapper.mapMonoNs('9007199254750000000');
    expect(forward).toEqual({
      deviceWallMs: 1_792_516_397_500 + 9.006877,
      ts: 1_792_516_397_500 + 9.006877 + OFFSET_MS,
      monoNs: '9007199254750000000',
      approximate: false,
    });

    // Negative delta (e.g. a startup span recorded 5.25 s before the anchor).
    const before = mapper.mapMonoNs((BigInt(anchor.monoNs) - 5_250_000_000n).toString());
    expect(before).toEqual({
      deviceWallMs: 1_792_516_397_500 - 5250,
      ts: 1_792_516_397_500 - 5250 + OFFSET_MS,
      monoNs: '9007199249490993123',
      approximate: false,
    });

    expect(nsDeltaToMs(-1_500_000n)).toBe(-1.5);
    expect(nsDurationToMs('48200000')).toBe(48.2);
  });

  it('flags messages without monoNs (or without an anchor) as approximate while preserving raw monoNs', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    // No anchor yet: falls back to wall-clock ms (approximate: true) while preserving raw monoNs for later matching.
    expect(mapper.mapTimestamp(1_792_516_390_000, '1042100000000')).toEqual({
      ts: 1_792_516_390_000 + OFFSET_MS,
      deviceWallMs: 1_792_516_390_000,
      monoNs: '1042100000000',
      approximate: true,
    });

    expect(mapper.update({ monoNs: '1042000000000', wallMs: 1_792_516_397_000 })).toBe(true);
    // Older monoNs anchor is ignored and never regresses the current anchor.
    expect(mapper.update({ monoNs: '1041000000000', wallMs: 1_792_516_396_000 })).toBe(false);
    expect(mapper.current()).toEqual({ monoNs: '1042000000000', wallMs: 1_792_516_397_000 });
    // Newer monoNs anchor updates cleanly.
    expect(mapper.update({ monoNs: '1043000000000', wallMs: 1_792_516_398_000 })).toBe(true);
    expect(mapper.current()).toEqual({ monoNs: '1043000000000', wallMs: 1_792_516_398_000 });

    // With monoNs + anchor: exact monotonic placement.
    expect(mapper.mapTimestamp(1_792_516_390_000, '1042100000000')).toEqual({
      ts: 1_792_516_397_100 + OFFSET_MS,
      deviceWallMs: 1_792_516_397_100,
      monoNs: '1042100000000',
      approximate: false,
    });
    // Without monoNs: keeps wall-ms placement and is flagged approximate.
    expect(mapper.mapTimestamp(1_792_516_397_250)).toEqual({
      ts: 1_792_516_397_250 + OFFSET_MS,
      deviceWallMs: 1_792_516_397_250,
      monoNs: null,
      approximate: true,
    });

    mapper.clear();
    expect(mapper.hasAnchor()).toBe(false);
    expect(mapper.current()).toBeNull();
  });
});

describe('ScreenVisitStore and span visit attribution', () => {
  it('tracks monotonic intervals, closes visits on background, and flags non-mono visits approximate', () => {
    let now = T0;
    const visits = new ScreenVisitStore({ windowMs: WINDOW_MS, now: () => now });
    const v1 = visits.record({
      start: T0,
      screen: HOME,
      sdkVisitId: 1,
      linkId: 1,
      monoNs: '1000000000000',
      approximate: false,
    });
    expect(v1).toMatchObject({
      id: 1,
      sdkVisitId: 1,
      start: T0,
      end: null,
      startMonoNs: '1000000000000',
      endMonoNs: null,
      approximate: false,
    });

    // Transition to Cart closes Home at the exact monotonic exit timestamp.
    const v2 = visits.record({
      start: T0 + 2000,
      screen: CART,
      sdkVisitId: 2,
      linkId: 1,
      monoNs: '1002000000000',
      approximate: false,
    });
    expect(visits.get(1)).toMatchObject({ end: T0 + 2000, endMonoNs: '1002000000000' });
    expect(v2?.id).toBe(2);

    // Background transition closes Cart without opening a null-screen visit.
    expect(visits.record({ start: T0 + 5000, screen: null, linkId: 1, monoNs: '1005000000000' })).toBeNull();
    expect(visits.get(2)).toMatchObject({ end: T0 + 5000, endMonoNs: '1005000000000' });
    expect(visits.list()).toHaveLength(2);

    // Half-open [enter, exit) monotonic lookup.
    expect(visits.findByMonoNs('999999999999', 1)).toBeNull();
    expect(visits.findByMonoNs('1000000000000', 1)?.id).toBe(1);
    expect(visits.findByMonoNs('1001999999999', 1)?.id).toBe(1);
    expect(visits.findByMonoNs('1002000000000', 1)?.id).toBe(2);
    expect(visits.findByMonoNs('1005000000000', 1)).toBeNull();

    // Legacy screen message without monoNs is flagged approximate.
    const v3 = visits.record({ start: T0 + 6000, screen: HOME, linkId: 2 });
    expect(v3).toMatchObject({ id: 3, sdkVisitId: null, startMonoNs: null, approximate: true });

    // Upgrading an open pre-welcome visit on the same link attaches sdkVisitId/monoNs in place (no 0 ms duplicate).
    const upgraded = visits.record({
      start: T0 + 6005,
      screen: HOME,
      sdkVisitId: 1,
      linkId: 2,
      monoNs: '1006005000000',
      approximate: false,
    });
    expect(upgraded).toMatchObject({
      id: 3,
      sdkVisitId: 1,
      linkId: 2,
      start: T0 + 6000,
      startMonoNs: '1006005000000',
      approximate: false,
    });
    expect(visits.list()).toHaveLength(3);

    // Closing v3 and receiving a stale earlier timestamp clamps start >= v3.end so visits never overlap.
    visits.close(T0 + 9000, '1009000000000');
    const v4 = visits.record({
      start: T0 + 6000,
      screen: HOME,
      sdkVisitId: 1,
      linkId: 3,
      monoNs: '1009500000000',
      approximate: false,
    });
    expect(v4).toMatchObject({ id: 4, start: T0 + 9000, end: null });

    // Window eviction drops old closed visits while retaining active visits.
    now = T0 + WINDOW_MS + 10_000;
    expect(visits.list().map((visit) => visit.id)).toEqual([4]);
  });

  it('discards a pre-welcome placeholder on multi-screen startup replay, emits screens resync, and clamps single-screen start lowering to prior visit end', () => {
    const now = 12_000;
    const emittedMulti: Array<{ type: string; span?: unknown; screens?: unknown }> = [];
    const store = new SessionStore({
      windowMs: WINDOW_MS,
      emit: (msg) => {
        if (msg.type === 'screen' || msg.type === 'screens') emittedMulti.push(msg);
      },
      now: () => now,
    });
    const splash = { name: 'Splash', className: 'a.Splash', kind: 'activity' as const };
    const home = { name: 'Home', className: 'a.Home', kind: 'activity' as const };

    // Multi-screen startup replay after pre-welcome Home at connect time (10_000).
    store.appendScreen(10_000, home, { linkId: 1 });
    store.appendScreen(7_000, splash, { visit: 1, linkId: 1, monoNs: '7000000000' });
    store.appendScreen(8_500, home, { visit: 2, linkId: 1, monoNs: '8500000000' });

    expect(emittedMulti).toEqual([
      { type: 'screen', span: { start: 10_000, end: null, screen: home } },
      { type: 'screens', screens: [{ start: 7_000, end: null, screen: splash }] },
      { type: 'screen', span: { start: 8_500, end: null, screen: home } },
    ]);
    expect(store.visits.list()).toEqual([
      {
        id: 1,
        sdkVisitId: 1,
        linkId: 1,
        screen: splash,
        start: 7_000,
        end: 8_500,
        startMonoNs: '7000000000',
        endMonoNs: '8500000000',
        approximate: false,
      },
      {
        id: 2,
        sdkVisitId: 2,
        linkId: 1,
        screen: home,
        start: 8_500,
        end: null,
        startMonoNs: '8500000000',
        endMonoNs: null,
        approximate: false,
      },
    ]);
    expect(store.snapshot().screens).toEqual([
      { start: 7_000, end: 8_500, screen: splash },
      { start: 8_500, end: null, screen: home },
    ]);

    // Single-screen startup replay after pre-welcome Home at 10_000 lowers start to 8_500 and emits screens resync.
    const emittedSingle: Array<{ type: string; span?: unknown; screens?: unknown }> = [];
    const singleStore = new SessionStore({
      windowMs: WINDOW_MS,
      emit: (msg) => {
        if (msg.type === 'screen' || msg.type === 'screens') emittedSingle.push(msg);
      },
      now: () => now,
    });
    singleStore.appendScreen(10_000, home, { linkId: 1 });
    singleStore.appendScreen(8_500, home, { visit: 1, linkId: 1, monoNs: '8500000000' });
    expect(emittedSingle).toEqual([
      { type: 'screen', span: { start: 10_000, end: null, screen: home } },
      { type: 'screens', screens: [{ start: 8_500, end: null, screen: home }] },
    ]);
    expect(singleStore.visits.list()).toEqual([
      {
        id: 1,
        sdkVisitId: 1,
        linkId: 1,
        screen: home,
        start: 8_500,
        end: null,
        startMonoNs: '8500000000',
        endMonoNs: null,
        approximate: false,
      },
    ]);
    expect(singleStore.snapshot().screens).toEqual([{ start: 8_500, end: null, screen: home }]);

    // N4-2: When a prior closed visit exists (ending at 9_000), lowering a single-screen placeholder at 10_000
    // with an earlier start (8_000) MUST clamp to the prior visit's end (9_000) in both SessionStore and ScreenVisitStore.
    const clampedStore = new SessionStore({ windowMs: WINDOW_MS, emit: () => {}, now: () => now });
    clampedStore.appendScreen(5_000, splash, { visit: 1, linkId: 1, monoNs: '5000000000' });
    clampedStore.closeScreen(9_000, '9000000000');
    clampedStore.appendScreen(10_000, home, { linkId: 2 });
    clampedStore.appendScreen(8_000, home, { visit: 1, linkId: 2, monoNs: '8000000000' });
    expect(clampedStore.visits.list()[1]).toMatchObject({ id: 2, sdkVisitId: 1, start: 9_000, end: null });
    expect(clampedStore.snapshot().screens[1]).toEqual({ start: 9_000, end: null, screen: home });

    // Direct ScreenVisitStore check for the same floor clamp (catches s4floor independently of SessionStore).
    const directVisits = new ScreenVisitStore({ windowMs: WINDOW_MS, now: () => now });
    directVisits.record({
      start: 5_000,
      screen: splash,
      sdkVisitId: 1,
      linkId: 1,
      monoNs: '5000000000',
      approximate: false,
    });
    directVisits.close(9_000, '9000000000');
    directVisits.record({ start: 10_000, screen: home, linkId: 2 });
    const lowered = directVisits.record({
      start: 8_000,
      screen: home,
      sdkVisitId: 1,
      linkId: 2,
      monoNs: '8000000000',
      approximate: false,
    });
    expect(lowered).toMatchObject({ id: 2, sdkVisitId: 1, start: 9_000, end: null });
  });

  it('attributes causal, main-thread interval, background approximate, and carried-over spans accurately', () => {
    const now = T0 + 10_000;
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const visits = new ScreenVisitStore({ windowMs: WINDOW_MS, now: () => now });
    const store = new SpanStore({
      windowMs: WINDOW_MS,
      now: () => now,
      packageName: 'com.example.shop',
      visits,
    });

    const v1 = visits.record({
      start: T0,
      screen: HOME,
      sdkVisitId: 1,
      linkId: 1,
      monoNs: '1000000000000',
      approximate: false,
    })!;
    const v2 = visits.record({
      start: T0 + 2000,
      screen: CART,
      sdkVisitId: 2,
      linkId: 1,
      monoNs: '1002000000000',
      approximate: false,
    })!;

    store.addBatch(
      1,
      makeBatch([
        // Causal background span linked to visit 1 -> measured confidence.
        makeSpan(1, { visit: 1, thread: 4120, startNs: '1000500000000', durNs: '50000000' }),
        // Non-causal main-thread span inside visit 1 -> interval attribution, measured confidence.
        makeSpan(2, { thread: 'main', startNs: '1001000000000', durNs: '10000000' }),
        // Non-causal background span inside visit 1 crossing into visit 2 -> carriedOver + approximate.
        makeSpan(3, {
          thread: 4121,
          lib: 'com.squareup.okhttp3:okhttp',
          startNs: '1001500000000',
          durNs: '1000000000',
          ref: { http: 15 },
        }),
        // Main-thread span starting exactly at visit 2 enter -> belongs to visit 2.
        makeSpan(4, { thread: 'main', startNs: '1002000000000', durNs: '5000000' }),
        // Pre-screen startup span -> unattributed.
        makeSpan(5, { startup: true, startNs: '999000000000', durNs: '10000000' }),
      ]),
      mapper,
      (sdkHttpId) => (sdkHttpId === 15 ? 900 : null),
    );

    const v1Spans = store.forVisit(v1.id);
    expect(v1Spans.map((span) => span.id)).toEqual([1, 2, 3]);
    expect(v1Spans[0]).toMatchObject({
      visitId: v1.id,
      visitAttribution: 'causal',
      confidence: 'measured',
      carriedOver: false,
    });
    expect(v1Spans[1]).toMatchObject({
      visitId: v1.id,
      visitAttribution: 'interval',
      confidence: 'measured',
      carriedOver: false,
    });
    expect(v1Spans[2]).toMatchObject({
      visitId: v1.id,
      visitAttribution: 'interval',
      confidence: 'approximate',
      carriedOver: true,
      ref: { http: 900 },
      library: { lib: 'com.squareup.okhttp3:okhttp', isThirdParty: true, kind: 'third_party' },
    });

    expect(store.forVisit(v2.id).map((span) => span.id)).toEqual([4]);
    const all = store.list();
    expect(all.find((span) => span.id === 5)).toMatchObject({
      visitId: null,
      visitAttribution: null,
      startup: true,
    });
  });
});

describe('SpanStore eviction, caps and interning', () => {
  it('enforces the 50 000 default span cap, 16 MB default byte cap, and 10-minute window', () => {
    expect(MAX_SPANS).toBe(50_000);
    expect(MAX_SPAN_STORE_BYTES).toBe(16 * 1024 * 1024);

    let now = T0;
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => now, maxSpans: 3 });

    store.addBatch(
      1,
      makeBatch(
        [
          makeSpan(1, { name: 'a', lib: 'lib:a', startNs: '1000000000000' }),
          makeSpan(2, { name: 'b', lib: 'lib:b', startNs: '1000100000000' }),
          makeSpan(3, { name: 'c', lib: 'lib:c', startNs: '1000200000000' }),
          makeSpan(4, { name: 'd', lib: 'lib:c', startNs: '1000300000000' }),
        ],
        { dropped: 7 },
      ),
      mapper,
    );

    expect(store.size).toBe(3);
    expect(store.totalSeen).toBe(4);
    expect(store.dropped).toBe(7);
    expect(store.evicted).toBe(1);
    expect(store.list().map((span) => span.id)).toEqual([2, 3, 4]);
    // Span 1's exclusive name and lib were freed on eviction.
    expect(store.labelTable.has('a')).toBe(false);
    expect(store.libraryTable.lookup('lib:a')).toBeUndefined();
    expect(store.labelTable.size).toBe(3);
    expect(store.libraryTable.size).toBe(2);

    // Advancing past the 10-minute window evicts expired spans and reclaims all interned bytes.
    now = T0 + WINDOW_MS + 10_000;
    expect(store.count()).toBe(0);
    expect(store.totalBytes).toBe(0);
    expect(store.labelTable.size).toBe(0);
    expect(store.libraryTable.size).toBe(0);
  });

  it('deduplicates repeated span names and lib strings against the byte cap and evicts oldest on unique overflow', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    // Repeated long name + lib (400 B total strings) should be charged once, allowing many spans under 2000 B.
    const shared = new SpanStore({ windowMs: WINDOW_MS, now: () => T0, maxBytes: 2_000 });
    const longName = 'com.example.shop.' + 'x'.repeat(200);
    const longLib = 'com.example.sdk:' + 'y'.repeat(160);
    const sharedSpans = Array.from({ length: 8 }, (_, index) =>
      makeSpan(index + 1, {
        name: longName,
        lib: longLib,
        startNs: String(1_000_000_000_000 + index * 1_000_000),
      }),
    );
    shared.addBatch(1, makeBatch(sharedSpans), mapper);
    expect(shared.size).toBe(8);
    expect(shared.labelTable.size).toBe(1);
    expect(shared.libraryTable.size).toBe(1);
    expect(shared.totalBytes).toBeLessThanOrEqual(2_000);

    // Distinct long names hit the byte cap well before the count cap and evict oldest first.
    const unique = new SpanStore({ windowMs: WINDOW_MS, now: () => T0, maxSpans: 100, maxBytes: 1_200 });
    const uniqueSpans = Array.from({ length: 5 }, (_, index) =>
      makeSpan(index + 1, {
        name: `method_${index + 1}_${'z'.repeat(220)}`,
        lib: `com.example:lib${index + 1}`,
        startNs: String(1_000_000_000_000 + index * 1_000_000),
      }),
    );
    unique.addBatch(1, makeBatch(uniqueSpans), mapper);
    expect(unique.size).toBeLessThan(5);
    expect(unique.size).toBeGreaterThan(0);
    expect(unique.totalBytes).toBeLessThanOrEqual(1_200);
    expect(unique.list().at(-1)?.id).toBe(5);
    expect(unique.labelTable.size).toBe(unique.size);
    expect(unique.libraryTable.size).toBe(unique.size);
  });

  it('skips spans already outside the 10-minute window on arrival', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => T0 });
    const oldAnchor: ClockAnchor = { monoNs: '1000000000000', wallMs: T0 - OFFSET_MS - WINDOW_MS - 5_000 };
    const accepted = store.addBatch(1, makeBatch([makeSpan(1)], { anchor: oldAnchor }), mapper);
    expect(accepted).toBe(0);
    expect(store.size).toBe(0);
    expect(store.expiredOnArrival).toBe(1);
    expect(store.totalBytes).toBe(0);
  });

  it('leaves ref.http unresolved when the SDK exchange id cannot be mapped to a server exchange (F1)', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => T0 });

    // Reviewer probe: exchange was pruned or never arrived -> resolveHttpId returns null -> omit ref.
    store.addBatch(1, makeBatch([makeSpan(1, { kind: 'api', ref: { http: 3 } })]), mapper, () => null);
    // No resolver passed -> raw SDK id must still never leak as a server exchange id.
    store.addBatch(1, makeBatch([makeSpan(2, { kind: 'api', ref: { http: 4 } })]), mapper);

    const listed = store.list();
    expect(listed).toHaveLength(2);
    expect(listed[0]?.ref).toBeUndefined();
    expect(listed[1]?.ref).toBeUndefined();
  });

  it('excludes expired out-of-order spans behind a newer head from list() and forVisit() (F3)', () => {
    let now = T0;
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const visits = new ScreenVisitStore({ windowMs: WINDOW_MS, now: () => now });
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => now, visits });
    const v1 = visits.record({
      start: T0 - 9 * 60_000,
      screen: HOME,
      sdkVisitId: 1,
      linkId: 1,
      monoNs: '460000000000',
      approximate: false,
    })!;

    // Span 1 ends at T0; out-of-order span 2 arrives after it with endTs = T0 - 9 min.
    store.addBatch(
      1,
      makeBatch([
        makeSpan(1, { visit: 1, startNs: '1000000000000', durNs: '0' }),
        makeSpan(2, { visit: 1, startNs: String(1_000_000_000_000 - 9 * 60_000 * 1_000_000), durNs: '0' }),
      ]),
      mapper,
    );
    expect(store.list().map((span) => span.id)).toEqual([1, 2]);

    // Advance 2 minutes: cutoff is now T0 - 8 min, so span 2 is expired while span 1 (at head) is still live.
    now = T0 + 2 * 60_000;
    expect(store.count()).toBe(1);
    expect(store.list().map((span) => span.id)).toEqual([1]);
    expect(store.forVisit(v1.id).map((span) => span.id)).toEqual([1]);
  });

  it('does not mutate the caller ClockAnchorMapper inside SpanStore.addBatch (F4)', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const initialAnchor: ClockAnchor = { monoNs: '1000000000000', wallMs: T0 - OFFSET_MS };
    mapper.update(initialAnchor);
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => T0 });

    const batchAnchor: ClockAnchor = { monoNs: '2000000000000', wallMs: T0 - OFFSET_MS + 1_000_000 };
    store.addBatch(
      1,
      makeBatch([makeSpan(1, { startNs: '2000000000000' })], { anchor: batchAnchor }),
      mapper,
    );
    expect(mapper.current()).toEqual(initialAnchor);
  });

  it('retroactively links pending api span ref.http when paced startup httpRequest arrives on the same linkId', () => {
    const mapper = new ClockAnchorMapper(() => OFFSET_MS);
    const store = new SpanStore({ windowMs: WINDOW_MS, now: () => T0, maxSpans: 4 });

    store.addBatch(
      1,
      makeBatch([
        makeSpan(10, { kind: 'api', name: 'GET /cold', startup: true, ref: { http: 42 } }),
        makeSpan(11, { kind: 'api', name: 'GET /other', startup: true, ref: { http: 99 } }),
      ]),
      mapper,
      () => null,
    );

    // Unresolved while the paced startup httpRequest has not arrived yet.
    expect(store.list().map((s) => ({ id: s.id, ref: s.ref }))).toEqual([
      { id: 10, ref: undefined },
      { id: 11, ref: undefined },
    ]);

    // Wrong linkId never links link 1's span.
    expect(store.linkHttpExchange(2, 42, 700)).toBe(0);
    expect(store.list()[0]?.ref).toBeUndefined();

    // Matching linkId + sdkHttpId resolves ref.http in place.
    expect(store.linkHttpExchange(1, 42, 501)).toBe(1);
    expect(store.list().map((s) => ({ id: s.id, ref: s.ref }))).toEqual([
      { id: 10, ref: { http: 501 } },
      { id: 11, ref: undefined },
    ]);

    // Clearing pending waiters on link close prevents late linking.
    store.clearPendingHttpRefs(1);
    expect(store.linkHttpExchange(1, 99, 502)).toBe(0);
    expect(store.list()[1]?.ref).toBeUndefined();

    // Evicting unresolved spans by cap also cleans up their waiter entries.
    store.addBatch(
      2,
      makeBatch([makeSpan(20, { kind: 'api', name: 'GET /evict-me', ref: { http: 77 } })]),
      mapper,
      () => null,
    );
    store.addBatch(
      2,
      makeBatch([makeSpan(21), makeSpan(22), makeSpan(23), makeSpan(24)]),
      mapper,
      () => null,
    );
    expect(store.linkHttpExchange(2, 77, 900)).toBe(0);
  });
});

describe('MethodStatsStore eviction, replacement, byte cap and interning', () => {
  function row(index: number, overrides: Partial<MethodStatsRow> = {}): MethodStatsRow {
    return {
      lib: 'com.example.shop',
      method: `com.example.shop.Vm.m${index}`,
      count: index + 1,
      totalNs: String((index + 1) * 1_000_000),
      maxNs: String((index + 1) * 500_000),
      ...overrides,
    };
  }

  it('replaces stats per visit, frees replaced interned strings, and scopes visits by linkId', () => {
    let now = T0;
    const store = new MethodStatsStore({
      windowMs: WINDOW_MS,
      now: () => now,
      packageName: 'com.example.shop',
    });

    store.upsert(1, {
      type: 'methodStats',
      visit: 1,
      truncated: false,
      rows: [row(1, { method: 'com.example.shop.Old.fn', lib: 'com.old:sdk' })],
      calls: 100,
      probeNsPerCall: 4.5,
      untracked: 2,
    });
    expect(store.size).toBe(1);
    expect(store.labelTable.has('com.example.shop.Old.fn')).toBe(true);
    expect(store.libraryTable.lookup('com.old:sdk')).toBeDefined();

    now += 1000;
    store.upsert(1, {
      type: 'methodStats',
      visit: 1,
      truncated: true,
      rows: [row(2, { method: 'com.example.shop.New.fn', lib: 'com.example.shop' })],
      calls: 250,
      probeNsPerCall: 4.6,
      untracked: 5,
    });
    expect(store.size).toBe(1);
    expect(store.labelTable.has('com.example.shop.Old.fn')).toBe(false);
    expect(store.libraryTable.lookup('com.old:sdk')).toBeUndefined();
    expect(store.getBySdkVisit(1, 1)).toMatchObject({
      sdkVisitId: 1,
      truncated: true,
      calls: 250,
      probeNsPerCall: 4.6,
      untracked: 5,
      rows: [
        {
          lib: 'com.example.shop',
          library: { isApp: true, kind: 'app' },
          method: 'com.example.shop.New.fn',
        },
      ],
    });

    // A restarted process (linkId 2) with visit 1 stays separate from linkId 1's visit 1.
    store.upsert(2, {
      type: 'methodStats',
      visit: 1,
      truncated: false,
      rows: [row(3)],
    });
    expect(store.size).toBe(2);
    expect(store.getBySdkVisit(1, 1)?.calls).toBe(250);
    expect(store.getBySdkVisit(1, 2)?.rows[0]?.method).toBe('com.example.shop.Vm.m3');
  });

  it('fits 500 visits x 200 deduplicated rows inside the 4 MB cap and evicts oldest on count, byte, or window overflow', () => {
    expect(MAX_METHOD_STATS_VISITS).toBe(500);
    expect(MAX_METHOD_STATS_STORE_BYTES).toBe(4 * 1024 * 1024);

    let now = T0;
    const full = new MethodStatsStore({ windowMs: WINDOW_MS, now: () => now });
    const sharedRows = Array.from({ length: 200 }, (_, i) => row(i));
    for (let visit = 1; visit <= 505; visit += 1) {
      full.upsert(1, { type: 'methodStats', visit, truncated: false, rows: sharedRows });
    }
    expect(full.size).toBe(500);
    expect(full.evicted).toBe(5);
    expect(full.totalBytes).toBeLessThanOrEqual(MAX_METHOD_STATS_STORE_BYTES);
    expect(full.labelTable.size).toBe(200);
    expect(full.libraryTable.size).toBe(1);
    expect(full.getBySdkVisit(5, 1)).toBeNull();
    expect(full.getBySdkVisit(6, 1)).not.toBeNull();

    // Byte-cap eviction with unique long strings before hitting the visit cap.
    const byteCapped = new MethodStatsStore({ windowMs: WINDOW_MS, now: () => now, maxBytes: 1_000 });
    for (let visit = 1; visit <= 6; visit += 1) {
      byteCapped.upsert(1, {
        type: 'methodStats',
        visit,
        truncated: false,
        rows: [row(visit, { method: `m_${visit}_${'q'.repeat(200)}`, lib: `com.vendor:lib${visit}` })],
      });
    }
    expect(byteCapped.size).toBeLessThan(6);
    expect(byteCapped.size).toBeGreaterThan(0);
    expect(byteCapped.totalBytes).toBeLessThanOrEqual(1_000);
    expect(byteCapped.getBySdkVisit(6, 1)).not.toBeNull();

    // Window eviction drops expired visits and reclaims all interned bytes.
    now += WINDOW_MS + 1_000;
    expect(byteCapped.count()).toBe(0);
    expect(byteCapped.totalBytes).toBe(0);
    expect(byteCapped.labelTable.size).toBe(0);
    expect(byteCapped.libraryTable.size).toBe(0);
  });

  it('trims rows beyond maxRowsPerVisit to top N by totalNs and marks truncated', () => {
    const store = new MethodStatsStore({ windowMs: WINDOW_MS, now: () => T0, maxRowsPerVisit: 2 });
    store.upsert(1, {
      type: 'methodStats',
      visit: 1,
      truncated: false,
      rows: [row(1, { totalNs: '100' }), row(2, { totalNs: '900' }), row(3, { totalNs: '500' })],
    });
    const saved = store.getBySdkVisit(1, 1);
    expect(saved?.truncated).toBe(true);
    expect(saved?.rows.map((item) => item.totalNs)).toEqual(['900', '500']);
  });
});
