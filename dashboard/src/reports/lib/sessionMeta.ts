/**
 * Page-neutral session metadata, status labels, formatting, and action-error helpers shared by
 * ConsoleShell, SessionControls, SessionFacts, ReportsApp, and page models (R11, issue #169).
 *
 * Kept separate from Sessions-owned `sessionsModel.ts` / `sessionActions.ts` and Overview/Compare
 * page models so R13–R17 can evolve in parallel without merge conflicts.
 */
import {
  NOT_AVAILABLE_YET,
  checkSessionHeaderComparability,
  type RecordedSessionStatus,
} from '@lionscope/protocol/reports';
import { ReportsMutationError, type ReportsSessionListItem, type ReportsSessionListResponse } from './api.ts';
import type { ReportsRouteState } from './urlState.ts';

const MINUTE_MS = 60_000;

const START_TIME_FORMAT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export const SESSION_STATUS_LABELS: Readonly<Record<RecordedSessionStatus, string>> = Object.freeze({
  recording: 'Recording',
  complete: 'Complete',
  interrupted: 'Interrupted',
});

/** Formats a session start time as `Dec 11, 2026, 14:02` in the viewer's time zone. */
export function formatSessionStartTime(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return NOT_AVAILABLE_YET;
  return START_TIME_FORMAT.format(new Date(epochMs));
}

/** Formats a recording length in minutes, seconds, or milliseconds. */
export function formatSessionDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return NOT_AVAILABLE_YET;
  if (durationMs >= MINUTE_MS) return `${(durationMs / MINUTE_MS).toFixed(1)} min`;
  if (durationMs >= 1_000) return `${(durationMs / 1_000).toFixed(1)} s`;
  return `${Math.round(durationMs)} ms`;
}

/** Whether the server treats this session as actively recording. */
export function isSessionRecording(item: ReportsSessionListItem): boolean {
  return item.active || item.status === 'recording';
}

/** Whether this session carries an imported-copy marker (populated by R16 when imported). */
export function isSessionImported(item: ReportsSessionListItem): boolean {
  return (
    Boolean(item.imported) ||
    (typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)) ||
    (typeof item.header.importedAt === 'number' && Number.isFinite(item.header.importedAt))
  );
}

export type SessionActionKind = 'keep' | 'rename' | 'delete' | 'export';

/** Plain-language explanation of a failed keep, rename, delete or export request. */
export function describeSessionActionError(action: SessionActionKind, error: unknown): string {
  const verb =
    action === 'keep'
      ? 'change whether this session is kept'
      : action === 'rename'
        ? 'rename this session'
        : action === 'delete'
          ? 'delete this session'
          : 'export this session';
  if (error instanceof TypeError) {
    return `Could not ${verb}: the Lionscope server did not answer. Check that it is still running.`;
  }
  if (error instanceof ReportsMutationError) {
    if (error.status === 409) {
      return `Could not ${verb}: it is still recording. Stop profiling first, then try again.`;
    }
    if (error.status === 404) {
      return `Could not ${verb}: it is no longer in the store. The list has been refreshed.`;
    }
    if (error.status === 413) {
      return `Could not ${verb}: the file is larger than the export limit.`;
    }
    return `Could not ${verb}: ${error.message}`;
  }
  return `Could not ${verb}: ${error instanceof Error ? error.message : 'unknown error'}.`;
}

/** Finds the most recent completed non-imported session strictly earlier than `active` that passes R2 comparability. */
export function findPreviousComparableSession(
  active: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  const earlier = sessions
    .filter(
      (item) =>
        item.id !== active.id &&
        item.status === 'complete' &&
        !isSessionImported(item) &&
        (item.startedAt < active.startedAt || (item.startedAt === active.startedAt && item.id < active.id)),
    )
    .sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));

  for (const candidate of earlier) {
    if (checkSessionHeaderComparability(candidate.header, active.header).comparable) {
      return candidate;
    }
  }
  return null;
}

/** The session to select after deleting `id`: the next one in list order, else the previous, else none. */
export function neighbourAfterDelete(sessions: readonly ReportsSessionListItem[], id: string): string | null {
  const index = sessions.findIndex((item) => item.id === id);
  if (index < 0) return sessions[0]?.id ?? null;
  return (sessions[index + 1] ?? sessions[index - 1] ?? null)?.id ?? null;
}

/** Listing immediately after a confirmed delete so stale selections cannot linger during refresh. */
export function listingWithoutSession(
  listing: ReportsSessionListResponse,
  id: string,
): ReportsSessionListResponse {
  const removed = listing.sessions.find((item) => item.id === id);
  if (!removed) return listing;
  return {
    ...listing,
    sessions: listing.sessions.filter((item) => item.id !== id),
    totalBytes: Math.max(0, listing.totalBytes - removed.sizeBytes),
  };
}

/** Route update after a confirmed delete, keeping Compare's `after` / `before` invariants intact. */
export function routeAfterDelete<
  T extends { session: string | null; before: string | null; after: string | null },
>(prev: T, deletedId: string, nextId: string | null): T {
  const stillSelected = prev.session === deletedId || prev.session === null;
  const session = stillSelected ? nextId : prev.session;
  const afterCleared = prev.after === deletedId;
  const after = afterCleared ? null : prev.after;
  const fellBack = afterCleared || (stillSelected && after === null);
  const keptBefore = prev.before === deletedId ? null : prev.before;
  const before = fellBack && keptBefore !== null && keptBefore === (after ?? session) ? null : keptBefore;
  return { ...prev, session, before, after };
}

/** Route transition when selecting a single session in the current view. */
export function routeForSelectedSession<
  T extends Pick<ReportsRouteState, 'menu' | 'before' | 'after' | 'session'>,
>(prev: T, sessionId: string): T {
  const before = prev.before === sessionId ? null : prev.before;
  if (prev.menu === 'compare') return { ...prev, session: sessionId, after: sessionId, before };
  return { ...prev, session: sessionId, after: null, before };
}

/** Aligns `?session=` with `?after=` on shared Compare links when that session exists. */
export function reconcileCompareSession(
  route: Pick<ReportsRouteState, 'menu' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
): string | null {
  if (route.menu !== 'compare' || route.after === null || sessions === null) return null;
  if (route.session === route.after) return null;
  return sessions.some((item) => item.id === route.after) ? route.after : null;
}
