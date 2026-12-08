import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_REPORT_BYTES } from '@lionscope/protocol/report';
import { buildSyntheticReportSnapshot } from '../browser/fixture/reportData.ts';
import {
  buildReportExportUrl,
  deleteSavedReport,
  importReportJson,
  ReportApiError,
  saveCurrentReport,
  updateReportMetadata,
} from '../src/lib/reportApi.ts';
import {
  buildEvidenceSets,
  buildSessionChartSeries,
  computeAttributionBreakdown,
  computeExecutiveVerdict,
  computeKpiReadouts,
  filterBottlenecks,
  selectVisitForFlame,
  sliceWithActiveItem,
} from '../src/lib/reportDerived.ts';

describe('reportDerived', () => {
  it('computes executive verdict, 5 KPI cards, and bottleneck filters', () => {
    const snap = buildSyntheticReportSnapshot({ id: 'rpt_m123456_abcdef01' });
    const verdict = computeExecutiveVerdict(snap, null);
    expect(verdict.severity).toBe('critical');
    expect(verdict.headline).toContain('ReplaySdk');

    const kpis = computeKpiReadouts(snap, null);
    expect(kpis).toHaveLength(5);
    expect(kpis.map((k) => k.id)).toEqual(['startup', 'rendering', 'blocked', 'memory', 'network']);
    expect(kpis[1]?.value).toBe('11.2%');

    // Screen filter updates rendering KPI to CartFragment's healthy jank %
    const cartKpis = computeKpiReadouts(snap, 'fragment:com.example.shop.CartFragment:CartFragment');
    expect(cartKpis[1]?.value).toBe('3.9%');
    expect(cartKpis[1]?.severity).toBe('good');

    // Bottleneck filtering by attribution
    expect(filterBottlenecks(snap, null, 'third_party')).toHaveLength(3);
    expect(filterBottlenecks(snap, null, 'app')).toHaveLength(0);
  });

  it('derives attribution breakdown per screen and builds evidence and session chart series', () => {
    const snap = buildSyntheticReportSnapshot({ id: 'rpt_m123456_abcdef01' });
    const attrAll = computeAttributionBreakdown(snap, null, 'all');
    expect(attrAll.totalMs).toBe(1140);
    expect(attrAll.libraries).toHaveLength(5);

    const attrCheckout = computeAttributionBreakdown(
      snap,
      'activity:com.example.shop.CheckoutActivity:CheckoutActivity',
      'third_party',
    );
    expect(attrCheckout.libraries.some((row) => row.lib === 'com.analytics:replay')).toBe(true);

    const flameSel = selectVisitForFlame(snap, null, null);
    expect(flameSel.activeVisit?.id).toBe(1);

    const evidence = buildEvidenceSets(snap, null, 'all');
    expect(evidence.stalls).toHaveLength(4);
    expect(evidence.network).toHaveLength(4); // 3 HTTP + 1 main-thread DB span
    expect(evidence.layouts).toHaveLength(2);
    expect(evidence.startup).toHaveLength(7); // 5 phases + TTID + TTFD

    const series = buildSessionChartSeries(snap);
    expect(series.timestampsSec).toHaveLength(24);
    expect(series.screenBands).toHaveLength(3);
    expect(series.stallMarks).toHaveLength(3);
  });

  it('handles real server-built bottleneck shapes (lib:*, session:*, visit:* without lib) and per-screen verdicts', () => {
    const base = buildSyntheticReportSnapshot({ id: 'rpt_m123456_abcdef01' });
    const serverShaped = buildSyntheticReportSnapshot({
      id: 'rpt_m123456_abcdef01',
      aggregates: {
        ...base.aggregates,
        kpis: {
          ...base.aggregates.kpis,
          crashCount: 2,
        },
        bottlenecks: [
          {
            id: 'session:crashes',
            severity: 'critical',
            category: 'crash',
            title: '2 app crashes recorded',
            detail: 'RuntimeException: boom',
            confidence: 'measured',
            sources: ['heuristic'],
            impactValue: 2,
            impactUnit: 'count',
          },
          {
            id: 'session:slow-cold-start',
            severity: 'warning',
            category: 'startup',
            title: 'Slow cold startup (median TTID 1140 ms)',
            detail: 'Median cold TTID 1140 ms, TTFD 1860 ms.',
            confidence: 'measured',
            sources: ['heuristic'],
            impactValue: 1140,
            impactUnit: 'ms',
          },
          {
            id: 'lib:com.analytics:replay',
            severity: 'critical',
            category: 'third_party_sdk',
            title: 'Third-party SDK com.analytics:replay used 446 ms on main thread',
            detail: 'Third-party libraries accounted for 71.4% of synchronous main-thread span self time.',
            confidence: 'measured',
            sources: ['sdk_spans'],
            lib: 'com.analytics:replay',
            impactValue: 446,
            impactUnit: 'ms',
          },
          {
            id: 'visit:1:third_party_sdk',
            severity: 'critical',
            category: 'third_party_sdk',
            title: 'CheckoutActivity: Third-party SDK work dominated main thread',
            detail: 'Checkout visit main-thread blocking.',
            confidence: 'measured',
            sources: ['sdk_spans'],
            screen: 'CheckoutActivity',
            visitId: 1,
            impactValue: 504,
            impactUnit: 'ms',
          },
          {
            id: 'visit:1:inflation',
            severity: 'warning',
            category: 'inflation',
            title: 'CheckoutActivity: Slow XML layout inflation (118 ms)',
            detail: 'activity_checkout.xml inflated in 118 ms.',
            confidence: 'measured',
            sources: ['sdk_inflates'],
            screen: 'CheckoutActivity',
            visitId: 1,
            impactValue: 118,
            impactUnit: 'ms',
          },
          {
            id: 'visit:1:db',
            severity: 'warning',
            category: 'db',
            title: 'CheckoutActivity: Main-thread Room query (20 ms)',
            detail: 'CartDao.getCouponSync ran on main thread.',
            confidence: 'measured',
            sources: ['sdk_spans'],
            screen: 'CheckoutActivity',
            visitId: 1,
            impactValue: 20,
            impactUnit: 'ms',
          },
          {
            id: 'session:strict-mode',
            severity: 'info',
            category: 'strict_mode',
            title: '1 StrictMode violation detected',
            detail: 'DiskReadViolation on CheckoutActivity.',
            confidence: 'measured',
            sources: ['heuristic'],
            impactValue: 1,
            impactUnit: 'count',
          },
        ],
      },
    });

    const cartKey = 'fragment:com.example.shop.CartFragment:CartFragment';
    const checkoutKey = 'activity:com.example.shop.CheckoutActivity:CheckoutActivity';
    const homeKey = 'activity:com.example.shop.HomeFeedActivity:HomeFeedActivity';

    // Healthy CartFragment must not leak session:crashes, lib:com.analytics:replay, startup, or Checkout findings.
    expect(filterBottlenecks(serverShaped, cartKey, 'all')).toEqual([]);
    const cartVerdict = computeExecutiveVerdict(serverShaped, cartKey);
    expect(cartVerdict.severity).toBe('good');
    expect(cartVerdict.headline).toContain('CartFragment');

    // HomeFeedActivity matches startup (its launch activity) + lib:com.analytics:replay (screens includes HomeFeedActivity).
    const homeIds = filterBottlenecks(serverShaped, homeKey, 'all').map((b) => b.id);
    expect(homeIds).toContain('session:slow-cold-start');
    expect(homeIds).toContain('lib:com.analytics:replay');
    expect(homeIds).not.toContain('session:crashes');
    expect(homeIds).not.toContain('visit:1:third_party_sdk');

    // CheckoutActivity matches lib:com.analytics:replay, visit:1:* findings, and session:strict-mode, not session:crashes.
    const checkoutIds = filterBottlenecks(serverShaped, checkoutKey, 'all').map((b) => b.id);
    expect(checkoutIds).toContain('lib:com.analytics:replay');
    expect(checkoutIds).toContain('visit:1:third_party_sdk');
    expect(checkoutIds).toContain('visit:1:inflation');
    expect(checkoutIds).toContain('visit:1:db');
    expect(checkoutIds).toContain('session:strict-mode');
    expect(checkoutIds).not.toContain('session:crashes');

    // Attribution filtering on server-shaped bottlenecks without `item.lib`
    const thirdPartyIds = filterBottlenecks(serverShaped, null, 'third_party').map((b) => b.id);
    expect(thirdPartyIds).toEqual(['lib:com.analytics:replay', 'visit:1:third_party_sdk']);

    const appIds = filterBottlenecks(serverShaped, null, 'app').map((b) => b.id);
    expect(appIds).toContain('session:crashes');
    expect(appIds).toContain('session:slow-cold-start');
    expect(appIds).toContain('visit:1:inflation');
    expect(appIds).toContain('session:strict-mode');
    expect(appIds).not.toContain('lib:com.analytics:replay');
    expect(appIds).not.toContain('visit:1:third_party_sdk');

    const androidxIds = filterBottlenecks(serverShaped, null, 'androidx').map((b) => b.id);
    expect(androidxIds).toEqual(['visit:1:db']);

    // Session-wide verdict still flags critical crashes when viewing All Screens
    const sessionVerdict = computeExecutiveVerdict(serverShaped, null);
    expect(sessionVerdict.severity).toBe('critical');
    expect(sessionVerdict.headline).toContain('2 app crashes');
  });

  it('keeps active selections visible when slicing screen/visit pill strips', () => {
    const items = Array.from({ length: 14 }, (_, i) => ({ id: i + 1 }));
    const defaultSlice = sliceWithActiveItem(items, 10, (x) => x.id === 3);
    expect(defaultSlice).toHaveLength(10);
    expect(defaultSlice.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const lateActiveSlice = sliceWithActiveItem(items, 10, (x) => x.id === 13);
    expect(lateActiveSlice).toHaveLength(10);
    expect(lateActiveSlice.some((x) => x.id === 13)).toBe(true);
    expect(lateActiveSlice[9]?.id).toBe(13);
  });
});

describe('reportApi CSRF & header invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends X-Lionscope-Report: 1 + Content-Type on POST/PATCH and omits Content-Type on DELETE', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({ ok: true, id: 'rpt_m123456_abcdef01', report: {}, snapshot: {} }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }),
    );

    await saveCurrentReport({ title: 'Baseline' });
    await updateReportMetadata('rpt_m123456_abcdef01', { title: 'Renamed' });
    await deleteSavedReport('rpt_m123456_abcdef01');

    expect(calls).toHaveLength(3);
    const postHeaders = calls[0]?.init?.headers as Record<string, string>;
    expect(postHeaders['X-Lionscope-Report']).toBe('1');
    expect(postHeaders['Content-Type']).toBe('application/json');

    const patchHeaders = calls[1]?.init?.headers as Record<string, string>;
    expect(patchHeaders['X-Lionscope-Report']).toBe('1');
    expect(patchHeaders['Content-Type']).toBe('application/json');

    const deleteHeaders = calls[2]?.init?.headers as Record<string, string>;
    expect(deleteHeaders['X-Lionscope-Report']).toBe('1');
    expect(deleteHeaders['Content-Type']).toBeUndefined();
  });

  it('validates export URLs and enforces MAX_REPORT_BYTES client-side on import', async () => {
    expect(buildReportExportUrl('rpt_m123456_abcdef01')).toBe('/api/reports/rpt_m123456_abcdef01/export');
    expect(buildReportExportUrl('live')).toBeNull();
    expect(buildReportExportUrl('../escape')).toBeNull();

    await expect(importReportJson('')).rejects.toBeInstanceOf(ReportApiError);
    const huge = 'x'.repeat(MAX_REPORT_BYTES + 16);
    await expect(importReportJson(huge)).rejects.toMatchObject({ status: 413 });
  });
});
