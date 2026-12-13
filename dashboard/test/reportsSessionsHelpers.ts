/** Shared helpers turning synthetic recorded sessions into R4 API shapes for Sessions and Compare tests. */
import {
  analyzeRecordedSession,
  deriveSessionDurationMs,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../src/reports/lib/api.ts';

export function toListItem(
  recorded: RecordedSessionV1,
  overrides: Partial<ReportsSessionListItem> = {},
): ReportsSessionListItem {
  const { header } = recorded;
  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs: deriveSessionDurationMs(recorded),
    sizeBytes: 48_000,
    active: false,
    header,
    ...overrides,
  };
}

export function toDetailResponse(recorded: RecordedSessionV1): ReportsSessionDetailResponse {
  return {
    session: {
      header: recorded.header,
      visits: recorded.visits,
      startups: recorded.startups,
      buckets: recorded.buckets,
      crashes: recorded.crashes,
      anrs: recorded.anrs,
      truncations: recorded.truncations,
    },
    detailRefs: [],
    analysis: analyzeRecordedSession(recorded),
    sizeBytes: 48_000,
    active: false,
    droppedTrailingLine: false,
  };
}

export function toListing(items: ReportsSessionListItem[]): ReportsSessionListResponse {
  return {
    sessions: items,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
    limits: { maxStoredSessions: 30, maxStoreBytes: 256 * 1024 * 1024, maxSessionBytes: 8 * 1024 * 1024 },
    recorder: { enabled: true, recording: false, activeSessionId: null, notice: null },
  };
}
