import type { ReactNode } from 'react';
import type {
  ReportsRecorderStatus,
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import type { ReportsMenu, ReportsRouteState } from '../lib/urlState.ts';

export interface ReportsSessionsLoadState {
  status: 'loading' | 'ready' | 'error';
  data: ReportsSessionListResponse | null;
  error: string | null;
}

export interface ReportsSessionDetailLoadState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  sessionId: string | null;
  data: ReportsSessionDetailResponse | null;
  error: string | null;
}

/** Shared inputs passed by `ReportsShell` to a page folder's `header.tsx` builder. */
export interface ReportsPageHeaderContext {
  route: ReportsRouteState;
  sessions: readonly ReportsSessionListItem[];
  sessionsStatus: 'loading' | 'ready' | 'error';
  sessionsState: ReportsSessionsLoadState;
  activeSession: ReportsSessionListItem | null;
  headerSession: ReportsSessionListItem | null;
  headerDetail: ReportsSessionDetailResponse | null;
  previousComparable: ReportsSessionListItem | null;
  missingSessionId: string | null;
  sessionPlaceholder: string;
  recorder: ReportsRecorderStatus | null;
  onSelectMenu: (menu: ReportsMenu) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
  onChangeComparePair: (beforeId: string | null, afterId: string | null) => void;
  onSessionsChanged: () => void;
}

/** Returned by a page folder's `header.tsx` so `ReportsShell` stays untouched across page tasks. */
export interface ReportsPageHeaderResult {
  header: ReactNode;
  /** True when the page header renders `RecorderOffNotice` itself (used by R16 Sessions). */
  placesRecorderOff?: boolean;
}
