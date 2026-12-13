import { describe, expect, it } from 'vitest';
import {
  classifyDetailSpanEvidence,
  isDetailSpanOnWaitingPath,
  type RecordedCompactSpan,
} from '@lionscope/protocol/reports';

type SpanFields = Pick<RecordedCompactSpan, 'attribution' | 'confidence' | 'startOffsetMs'>;

function span(overrides: Partial<SpanFields> = {}): SpanFields {
  return { attribution: 'causal', confidence: 'measured', startOffsetMs: 100, ...overrides };
}

describe('Reports R2 Show details span evidence', () => {
  it('puts causal and main-thread spans that start before ready on the waiting path', () => {
    expect(isDetailSpanOnWaitingPath(span(), 900)).toBe(true);
    expect(isDetailSpanOnWaitingPath(span({ attribution: 'main_thread' }), 900)).toBe(true);
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: -40 }), 900)).toBe(true);
  });

  it('treats during-visit spans, spans after ready and visits without a ready time as parallel', () => {
    expect(isDetailSpanOnWaitingPath(span({ attribution: 'during_visit' }), 900)).toBe(false);
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: 900 }), 900)).toBe(false);
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: 1_200 }), 900)).toBe(false);
    expect(isDetailSpanOnWaitingPath(span(), null)).toBe(false);
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: Number.NaN }), 900)).toBe(false);
  });

  it('mirrors the recorder edge case where a visit is ready at 0 ms', () => {
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: 0 }), 0)).toBe(true);
    expect(isDetailSpanOnWaitingPath(span({ startOffsetMs: 5 }), 0)).toBe(false);
  });

  it('labels only measured causal waiting-path spans MEASURED', () => {
    expect(classifyDetailSpanEvidence(span(), 900)).toBe('MEASURED');
    expect(classifyDetailSpanEvidence(span({ confidence: 'approximate' }), 900)).toBe('SUSPECTED');
    expect(classifyDetailSpanEvidence(span({ attribution: 'main_thread' }), 900)).toBe('SUSPECTED');
    expect(classifyDetailSpanEvidence(span({ startOffsetMs: 950 }), 900)).toBe('SUSPECTED');
    expect(classifyDetailSpanEvidence(span(), null)).toBe('SUSPECTED');
  });
});
