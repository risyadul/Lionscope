import { describe, expect, it } from 'vitest';
import {
  classifyDetailSpan,
  splitSpanSelfTimeByReadiness,
  type RecordedCompactSpan,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';

type SpanFields = Pick<
  RecordedCompactSpan,
  'attribution' | 'confidence' | 'startOffsetMs' | 'durationMs' | 'selfMs'
>;
type VisitFields = Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence'>;

function span(overrides: Partial<SpanFields> = {}): SpanFields {
  return {
    attribution: 'causal',
    confidence: 'measured',
    startOffsetMs: 100,
    durationMs: 200,
    selfMs: 200,
    ...overrides,
  };
}

function visit(
  timeToReadyMs: number | null,
  timeToReadyConfidence?: 'measured' | 'approximate',
): VisitFields {
  return { timeToReadyMs, timeToReadyConfidence };
}

describe('Reports R2 span readiness split (shared with the recorder breakdown)', () => {
  it('counts spans that end before ready as waiting and spans after ready as parallel', () => {
    expect(splitSpanSelfTimeByReadiness(span(), 200, 900)).toEqual({ waitingMs: 200, parallelMs: 0 });
    expect(splitSpanSelfTimeByReadiness(span({ startOffsetMs: 900 }), 200, 900)).toEqual({
      waitingMs: 0,
      parallelMs: 200,
    });
    expect(splitSpanSelfTimeByReadiness(span({ attribution: 'during_visit' }), 200, 900)).toEqual({
      waitingMs: 0,
      parallelMs: 200,
    });
    expect(splitSpanSelfTimeByReadiness(span(), 200, null)).toEqual({ waitingMs: 0, parallelMs: 200 });
  });

  it('gives a span starting at a 0 ms ready cutoff no waiting time, like the recorder', () => {
    expect(splitSpanSelfTimeByReadiness(span({ startOffsetMs: 0, durationMs: 180 }), 60, 0)).toEqual({
      waitingMs: 0,
      parallelMs: 60,
    });
    expect(splitSpanSelfTimeByReadiness(span({ startOffsetMs: 0, durationMs: 0 }), 5, 0)).toEqual({
      waitingMs: 5,
      parallelMs: 0,
    });
  });

  it('splits a long span crossing ready and caps the waiting part by its own time', () => {
    expect(splitSpanSelfTimeByReadiness(span({ startOffsetMs: 0, durationMs: 2_000 }), 2_000, 300)).toEqual({
      waitingMs: 300,
      parallelMs: 1_700,
    });
    expect(splitSpanSelfTimeByReadiness(span({ startOffsetMs: -50, durationMs: 2_000 }), 100, 300)).toEqual({
      waitingMs: 100,
      parallelMs: 0,
    });
  });

  it('ignores spans without own time', () => {
    expect(splitSpanSelfTimeByReadiness(span(), 0, 900)).toEqual({ waitingMs: 0, parallelMs: 0 });
  });
});

describe('Reports R2 Show details span evidence', () => {
  it('labels a measured causal span with positive waiting time MEASURED', () => {
    expect(classifyDetailSpan(span(), visit(900, 'measured'))).toEqual({
      evidence: 'MEASURED',
      path: 'waiting',
      waitingMs: 200,
    });
  });

  it('does not claim MEASURED for a span at a 0 ms ready cutoff', () => {
    expect(
      classifyDetailSpan(span({ startOffsetMs: 0, durationMs: 180, selfMs: 60 }), visit(0, 'measured')),
    ).toEqual({ evidence: 'SUSPECTED', path: 'off_path', waitingMs: 0 });
  });

  it('does not claim MEASURED for a span without own time', () => {
    expect(classifyDetailSpan(span({ selfMs: 0 }), visit(900, 'measured'))).toEqual({
      evidence: 'SUSPECTED',
      path: 'off_path',
      waitingMs: 0,
    });
  });

  it('downgrades waiting spans to SUSPECTED when the visit time to ready is approximate', () => {
    expect(classifyDetailSpan(span({ startOffsetMs: 0 }), visit(55, 'approximate'))).toEqual({
      evidence: 'SUSPECTED',
      path: 'waiting',
      waitingMs: 55,
    });
  });

  it('reports only the waiting portion of a long span straddling ready', () => {
    expect(
      classifyDetailSpan(
        span({ startOffsetMs: 0, durationMs: 2_000, selfMs: 2_000 }),
        visit(300, 'measured'),
      ),
    ).toEqual({ evidence: 'MEASURED', path: 'waiting', waitingMs: 300 });
  });

  it('keeps approximate, main-thread and during-visit spans SUSPECTED', () => {
    expect(classifyDetailSpan(span({ confidence: 'approximate' }), visit(900, 'measured')).evidence).toBe(
      'SUSPECTED',
    );
    expect(classifyDetailSpan(span({ attribution: 'main_thread' }), visit(900, 'measured'))).toMatchObject({
      evidence: 'SUSPECTED',
      path: 'waiting',
    });
    expect(classifyDetailSpan(span({ attribution: 'during_visit' }), visit(900, 'measured'))).toEqual({
      evidence: 'SUSPECTED',
      path: 'off_path',
      waitingMs: 0,
    });
  });

  it('marks the path unknown when the visit has no ready time', () => {
    expect(classifyDetailSpan(span(), visit(null))).toEqual({
      evidence: 'SUSPECTED',
      path: 'unknown',
      waitingMs: 0,
    });
    expect(classifyDetailSpan(span({ attribution: 'during_visit' }), visit(null)).path).toBe('off_path');
  });
});
