import {
  SessionHeader,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
} from '../../console/index.ts';

/** Owned by R14 (Screens): builds the single-session header strip above Screens. */
export function buildScreensHeader(ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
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
