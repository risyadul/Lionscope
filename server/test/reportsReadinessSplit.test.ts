import { describe, expect, it } from 'vitest';
import { classifyDetailSpan, type RecordedCompactSpan } from '@lionscope/protocol/reports';
import { buildVisitBreakdown } from '../src/reports/recordBuilders.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';

const PKG = 'com.example.harbor';
const SCREEN = { kind: 'activity' as const, className: `${PKG}.OrdersActivity`, name: 'Orders' };

const visit: ScreenVisitRecord = {
  id: 1,
  sdkVisitId: 1,
  linkId: 1,
  screen: SCREEN,
  start: 1000,
  end: 4000,
  startMonoNs: '1000000000',
  endMonoNs: '4000000000',
  approximate: false,
};

function storedSpan(partial: Partial<StoredSpan> & Pick<StoredSpan, 'seqId' | 'id' | 'kind'>): StoredSpan {
  return {
    name: 'op',
    visitId: 1,
    visitAttribution: 'causal',
    carriedOver: false,
    confidence: 'measured',
    thread: 'main',
    startNs: '1000000000',
    durNs: '180000000',
    ts: 1000,
    endTs: 1180,
    durationMs: 180,
    approximate: false,
    linkId: 1,
    ...partial,
  };
}

function compact(startOffsetMs: number, durationMs: number, selfMs: number): RecordedCompactSpan {
  return {
    id: 1,
    parent: null,
    kind: 'lifecycle',
    nameIdx: 0,
    libIdx: 0,
    thread: 'main',
    startOffsetMs,
    durationMs,
    selfMs,
    attribution: 'causal',
    confidence: 'measured',
  };
}

describe('Recorder breakdown and Show details share one waiting-path split', () => {
  it('gives a parent at a 0 ms ready cutoff no waiting time in both places', () => {
    const spans = [
      storedSpan({ seqId: 1, id: 10, kind: 'lifecycle' }),
      storedSpan({ seqId: 2, id: 11, parent: 10, kind: 'inflate', durNs: '120000000', durationMs: 120 }),
    ];
    const breakdown = buildVisitBreakdown(spans, visit, 0, PKG);
    const waiting = Object.values(breakdown).reduce((sum, entry) => sum + entry.waitingMs, 0);
    expect(waiting).toBe(0);
    expect(
      classifyDetailSpan(compact(0, 180, 60), { timeToReadyMs: 0, timeToReadyConfidence: 'measured' }),
    ).toEqual({ evidence: 'SUSPECTED', path: 'off_path', waitingMs: 0 });
  });

  it('counts only the part of a long span before ready in both places', () => {
    const spans = [
      storedSpan({ seqId: 1, id: 10, kind: 'lifecycle', durNs: '2000000000', durationMs: 2000 }),
    ];
    const breakdown = buildVisitBreakdown(spans, visit, 300, PKG);
    const entry = Object.values(breakdown)[0]!;
    expect(entry).toMatchObject({ waitingMs: 300, parallelMs: 1700 });
    expect(
      classifyDetailSpan(compact(0, 2000, 2000), { timeToReadyMs: 300, timeToReadyConfidence: 'measured' })
        .waitingMs,
    ).toBe(entry.waitingMs);
  });
});
