/**
 * Aggregates own time, call count, and longest call per function across all spans in a visit.
 */
import { compareCodePoints } from '@lionscope/protocol/reports';
import type { PreparedDetailSpan } from './visitDetailModel.ts';

export interface FunctionTime {
  readonly key: string;
  readonly name: string;
  readonly library: string;
  readonly spanIds: readonly number[];
  /** Time in the function itself, without the steps inside it, summed over every call. */
  readonly ownMs: number;
  readonly longestMs: number;
}

/** Adds up own time per function over the whole visit, most time first. */
export function functionTimes(spans: readonly PreparedDetailSpan[]): FunctionTime[] {
  const byKey = new Map<string, PreparedDetailSpan[]>();
  for (const span of spans) {
    const key = `${span.library}\0${span.name}`;
    const calls = byKey.get(key);
    if (calls) calls.push(span);
    else byKey.set(key, [span]);
  }

  return [...byKey]
    .map(([key, calls]) => {
      let ownMs = 0;
      let longestMs = 0;
      const spanIds: number[] = [];
      for (const call of calls) {
        ownMs += call.selfMs;
        if (call.durationMs > longestMs) longestMs = call.durationMs;
        spanIds.push(call.id);
      }
      return {
        key,
        name: calls[0]!.name,
        library: calls[0]!.library,
        spanIds,
        ownMs,
        longestMs,
      };
    })
    .sort(
      (a, b) =>
        b.ownMs - a.ownMs ||
        b.longestMs - a.longestMs ||
        compareCodePoints(a.name, b.name) ||
        compareCodePoints(a.library, b.library),
    );
}
