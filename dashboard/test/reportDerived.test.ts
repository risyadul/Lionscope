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
