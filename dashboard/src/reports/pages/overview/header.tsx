import {
  SessionHeader,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
} from '../../console/index.ts';

/** Owned by R13 (Overview): builds the single-session header strip above Overview. */
export function buildOverviewHeader(ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
  return {
    header: (
      <SessionHeader
        session={ctx.headerSession}
        sessions={ctx.sessions}
        detail={ctx.headerDetail}
        placeholder={ctx.sessionPlaceholder}
        onSelect={ctx.onSelectSession}
      />
    ),
  };
}
