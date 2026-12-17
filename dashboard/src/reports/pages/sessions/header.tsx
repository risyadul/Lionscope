import type { ReportsPageHeaderContext, ReportsPageHeaderResult } from '../../console/index.ts';

/**
 * Owned by R16 (Sessions): R16 updates this slot to render the Sessions page header and set
 * `placesRecorderOff: true` so `ConsoleShell` hands off the `Recorder off` trigger cleanly.
 */
export function buildSessionsHeader(_ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
  return { header: null };
}
