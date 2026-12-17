import {
  type DetailVisitSlot,
  type RecordedDetailRecord,
  type RecordedNetworkType,
  type RecordedPrivacyInfo,
  type RecordedSessionHeader,
  type RecordedSessionStatus,
  type RecordedSessionV1,
  type RecordedVisitRecord,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import type { VariableBarItem } from '../ui/VariableBar.tsx';

export interface ReportsSessionListItem {
  id: string;
  title: string;
  status: RecordedSessionStatus;
  kept: boolean;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  sizeBytes: number;
  active: boolean;
  /** Optional import markers populated by R16 when a session was imported from a file. */
  imported?: boolean;
  importedAt?: number | null;
  header: RecordedSessionHeader;
}

export interface ReportsDetailRef {
  visitId: number;
  screenKey: string;
  slot: DetailVisitSlot;
  spanCount: number;
  spansTruncated: boolean;
  hasMethodStats: boolean;
}

export type ReportsSessionDetailPayload = Omit<RecordedSessionV1, 'details'>;

export interface ReportsSessionDetailResponse {
  session: ReportsSessionDetailPayload;
  detailRefs: ReportsDetailRef[];
  analysis: SessionReportAnalysis;
  sizeBytes: number;
  active: boolean;
  droppedTrailingLine: boolean;
}

/** Reconstructs a `RecordedSessionV1` shape from R4 detail response for pure R2 comparison analysis. */
export function toRecordedSessionV1(session: ReportsSessionDetailPayload): RecordedSessionV1 {
  return {
    ...session,
    details: [],
  };
}

export interface ReportsRecorderNotice {
  code: string;
  message: string;
  at: number;
}

export interface ReportsRecorderStatus {
  enabled: boolean;
  recording: boolean;
  activeSessionId: string | null;
  notice?: ReportsRecorderNotice | null;
}

export interface ReportsStoreLimits {
  maxStoredSessions: number;
  maxStoreBytes: number;
  maxSessionBytes: number;
}

export interface ReportsSessionListResponse {
  sessions: ReportsSessionListItem[];
  totalBytes: number;
  limits: ReportsStoreLimits;
  recorder?: ReportsRecorderStatus;
}

async function readErrorMessage(response: Response): Promise<string> {
  let detail = `Server returned HTTP ${response.status}`;
  try {
    const errBody = (await response.json()) as { error?: unknown };
    if (typeof errBody.error === 'string' && errBody.error.trim().length > 0) {
      detail = errBody.error;
    }
  } catch {
    // Fall back to HTTP status string if body is non-JSON.
  }
  return detail;
}

/** Loads the recorded session listing from the R4 `/api/reports/sessions` loopback endpoint. */
export async function fetchReportsSessions(signal?: AbortSignal): Promise<ReportsSessionListResponse> {
  const response = await fetch('/api/reports/sessions', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const payload = (await response.json()) as Partial<ReportsSessionListResponse>;
  if (!payload || !Array.isArray(payload.sessions)) {
    throw new Error('Unexpected response from /api/reports/sessions');
  }
  return {
    sessions: payload.sessions,
    totalBytes: typeof payload.totalBytes === 'number' ? payload.totalBytes : 0,
    limits: payload.limits ?? {
      maxStoredSessions: 30,
      maxStoreBytes: 256 * 1024 * 1024,
      maxSessionBytes: 8 * 1024 * 1024,
    },
    ...(payload.recorder ? { recorder: payload.recorder } : {}),
  };
}

/** Loads one recorded session and its R2 analysis from `/api/reports/sessions/:id`. */
export async function fetchReportsSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ReportsSessionDetailResponse> {
  const response = await fetch(`/api/reports/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const payload = (await response.json()) as Partial<ReportsSessionDetailResponse>;
  if (!payload?.session?.header || !payload?.analysis) {
    throw new Error('Unexpected response from /api/reports/sessions/:id');
  }
  return {
    session: payload.session,
    detailRefs: Array.isArray(payload.detailRefs) ? payload.detailRefs : [],
    analysis: payload.analysis,
    sizeBytes: typeof payload.sizeBytes === 'number' ? payload.sizeBytes : 0,
    active: Boolean(payload.active),
    droppedTrailingLine: Boolean(payload.droppedTrailingLine),
  };
}

/** One visit's recorded detail from `GET /api/reports/sessions/:id/visits/:visitId/detail` (R4). */
export interface ReportsVisitDetailResponse {
  sessionId: string;
  visit: RecordedVisitRecord;
  detail: RecordedDetailRecord;
  slots: DetailVisitSlot[];
  privacy: RecordedPrivacyInfo;
}

/** Raised when the server has no detail payload for a visit (HTTP 404), so the UI can say so plainly. */
export class ReportsDetailNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportsDetailNotFoundError';
  }
}

/** Loads the spans and method stats recorded for one visit (Show details). */
export async function fetchReportsVisitDetail(
  sessionId: string,
  visitId: number,
  signal?: AbortSignal,
): Promise<ReportsVisitDetailResponse> {
  const response = await fetch(
    `/api/reports/sessions/${encodeURIComponent(sessionId)}/visits/${encodeURIComponent(String(visitId))}/detail`,
    { method: 'GET', headers: { Accept: 'application/json' }, signal },
  );
  if (response.status === 404) {
    throw new ReportsDetailNotFoundError(await readErrorMessage(response));
  }
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const payload = (await response.json()) as Partial<ReportsVisitDetailResponse>;
  if (
    !payload?.visit ||
    !payload.detail ||
    !Array.isArray(payload.detail.spans) ||
    !Array.isArray(payload.detail.labels) ||
    !Array.isArray(payload.detail.libraries)
  ) {
    throw new Error('Unexpected response from /api/reports/sessions/:id/visits/:visitId/detail');
  }
  return {
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : sessionId,
    visit: payload.visit,
    detail: payload.detail,
    slots: Array.isArray(payload.slots) ? payload.slots : [],
    privacy: payload.privacy ?? { storageRead: true, networkBodies: true },
  };
}

export function formatSessionBuild(session: ReportsSessionListItem | null): string | null {
  if (!session) return null;
  const { versionName, versionCode, debuggable } = session.header.app;
  const base =
    versionName && versionName.trim().length > 0
      ? versionName.trim()
      : versionCode !== null
        ? `code ${versionCode}`
        : null;
  if (!base) return null;
  if (debuggable === true) return `${base} (debug)`;
  if (debuggable === false) return `${base} (release)`;
  return base;
}

export function formatSessionDevice(session: ReportsSessionListItem | null): string | null {
  if (!session) return null;
  const { model, emulator, apiLevel } = session.header.device;
  const kind = emulator ? 'emulator' : 'physical';
  const base =
    model && model.trim().length > 0
      ? `${model.trim()} · ${kind}`
      : emulator
        ? 'Emulator'
        : 'Physical device';
  return apiLevel !== null ? `${base} · API ${apiLevel}` : base;
}

const NETWORK_TYPE_LABELS: Readonly<Record<RecordedNetworkType, string>> = {
  wifi: 'Wi-Fi',
  cellular: 'Cellular',
  none: 'None',
};

/**
 * Formats network type while strictly honoring ADR 0006 (`null` stays `null` so the UI displays
 * `"Not available yet"` rather than guessing).
 */
export function formatSessionNetwork(session: ReportsSessionListItem | null): string | null {
  if (!session) return null;
  const { type, mocksActive } = session.header.network;
  if (type === null) return null;
  const label = NETWORK_TYPE_LABELS[type];
  return mocksActive ? `${label} (mocked)` : label;
}

/** Formats recorded session lifecycle status in plain language for UI prose. */
export function formatSessionStatus(status: RecordedSessionStatus): string {
  switch (status) {
    case 'complete':
      return 'completed';
    case 'interrupted':
      return 'interrupted';
    case 'recording':
      return 'recording in progress';
    default:
      return status;
  }
}

/** Formats session picker label without inventing missing fields. */
export function formatSessionOptionLabel(session: ReportsSessionListItem): string {
  const version = session.header.app.versionName?.trim();
  const base = version ? `${session.title} · ${version}` : session.title;
  return session.active ? `${base} (recording)` : base;
}

/** Builds the four variable-bar items (`App`, `Build`, `Device`, `Network`) from an R4 session header. */
export function buildVariableBarItems(session: ReportsSessionListItem | null): VariableBarItem[] {
  return [
    { key: 'app', label: 'App', value: session ? session.header.app.packageName : null },
    { key: 'build', label: 'Build', value: formatSessionBuild(session) },
    { key: 'device', label: 'Device', value: formatSessionDevice(session) },
    { key: 'network', label: 'Network', value: formatSessionNetwork(session) },
  ];
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  return `${mib.toFixed(1)} MiB`;
}

/** Header the R4 API requires on every mutation (CSRF guard ported from closed PR #143). */
export const REPORTS_MUTATION_HEADER = 'X-Lionscope-Report';

/** A failed Reports mutation, keeping the HTTP status so the UI can explain it in plain words. */
export class ReportsMutationError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ReportsMutationError';
    this.status = status;
  }
}

async function sendReportsMutation(url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set(REPORTS_MUTATION_HEADER, '1');
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    throw new ReportsMutationError(response.status, await readErrorMessage(response));
  }
  return response;
}

function sessionUrl(sessionId: string): string {
  return `/api/reports/sessions/${encodeURIComponent(sessionId)}`;
}

export interface ReportsSessionPatch {
  title?: string;
  kept?: boolean;
}

/** Renames (`title`) or keeps/unkeeps (`kept`) one recorded session through `PATCH`. */
export async function patchReportsSession(sessionId: string, patch: ReportsSessionPatch): Promise<void> {
  await sendReportsMutation(sessionUrl(sessionId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

/** Deletes one recorded session; the server refuses the session that is still recording (HTTP 409). */
export async function deleteReportsSession(sessionId: string): Promise<void> {
  await sendReportsMutation(sessionUrl(sessionId), { method: 'DELETE' });
}

export interface ReportsSessionExport {
  blob: Blob;
  filename: string;
}

const DEFAULT_EXPORT_FILENAME = 'session.lionscope-session.json';

/** Reads the server-chosen file name from `Content-Disposition`, keeping only safe characters. */
export function parseExportFilename(disposition: string | null): string {
  const match = disposition ? /filename="([^"]+)"/.exec(disposition) : null;
  const raw = match?.[1] ?? '';
  return /^[A-Za-z0-9_.-]+$/.test(raw) && raw.endsWith('.json') ? raw : DEFAULT_EXPORT_FILENAME;
}

/** Downloads one session as a single JSON `RecordedSessionV1` file via `POST .../export`. */
export async function exportReportsSession(sessionId: string): Promise<ReportsSessionExport> {
  const response = await sendReportsMutation(`${sessionUrl(sessionId)}/export`, { method: 'POST' });
  const blob = await response.blob();
  return { blob, filename: parseExportFilename(response.headers.get('Content-Disposition')) };
}

/** Saves an export through a temporary object URL and link click, without opening a window. */
export function saveExportedSession(file: ReportsSessionExport): void {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoke after the click has been handled so the download keeps its source.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export interface ReportsImportResult {
  session: ReportsSessionListItem;
}

/** Stores an exported session file through `POST /api/reports/import`; the server assigns a fresh id. */
export async function importReportsSession(jsonText: string): Promise<ReportsImportResult> {
  const response = await sendReportsMutation('/api/reports/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: jsonText,
  });
  const payload = (await response.json()) as Partial<ReportsImportResult>;
  if (!payload?.session?.id) {
    throw new ReportsMutationError(response.status, 'Unexpected response from /api/reports/import');
  }
  return { session: payload.session };
}
