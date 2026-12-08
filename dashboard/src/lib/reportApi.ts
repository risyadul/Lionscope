/**
 * Loopback HTTP client for Profiling Reports (`/api/reports`).
 *
 * Security invariants matched with `server/src/http/reports.ts`:
 * - Every mutation (`POST`, `PATCH`, `DELETE`) sends `X-Lionscope-Report: 1`.
 * - `POST` and `PATCH` send `Content-Type: application/json`; bodyless `DELETE` omits it.
 * - Client checks `MAX_REPORT_BYTES` before uploading imports to fail fast with a clear message.
 * - Export URLs validate `REPORT_ID_PATTERN` so untrusted IDs never leave `/api/reports/:id/export`.
 */
import {
  MAX_REPORT_BYTES,
  REPORT_ID_PATTERN,
  type ReportListItem,
  type ReportMetadataPatch,
  type ReportSnapshotV1,
} from '@lionscope/protocol/report';

export const REPORT_API_BASE = '/api/reports';
export const REPORT_CSRF_HEADER = 'X-Lionscope-Report';

export interface SavedReportsLimits {
  maxSavedReports: number;
  maxReportsTotalBytes: number;
  maxReportBytes: number;
}

export interface SavedReportsListResponse {
  reports: ReportListItem[];
  totalBytes: number;
  limits: SavedReportsLimits;
}

export interface SaveReportResponse {
  report: ReportListItem;
  snapshot: ReportSnapshotV1;
}

export interface PatchReportResponse {
  report: ReportListItem;
}

export class ReportApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ReportApiError';
    this.status = status;
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error.trim().length > 0) {
      return body.error;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `Request failed (${response.status})`;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new ReportApiError(response.status, await readErrorMessage(response));
  }
  return (await response.json()) as T;
}

/** Builds an unsaved live / last-session snapshot (`GET /api/reports/live`). */
export function fetchLiveReport(signal?: AbortSignal): Promise<ReportSnapshotV1> {
  return fetchJson<ReportSnapshotV1>(`${REPORT_API_BASE}/live`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

/** Lists persisted report snapshots (`GET /api/reports`). */
export function fetchSavedReports(signal?: AbortSignal): Promise<SavedReportsListResponse> {
  return fetchJson<SavedReportsListResponse>(REPORT_API_BASE, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

/** Loads one persisted `ReportSnapshotV1` (`GET /api/reports/:id`). */
export function fetchSavedReport(id: string, signal?: AbortSignal): Promise<ReportSnapshotV1> {
  if (!REPORT_ID_PATTERN.test(id)) {
    return Promise.reject(new ReportApiError(400, 'Invalid report id'));
  }
  return fetchJson<ReportSnapshotV1>(`${REPORT_API_BASE}/${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

/** Captures and saves the current or last profiling session (`POST /api/reports`). */
export function saveCurrentReport(meta: ReportMetadataPatch = {}): Promise<SaveReportResponse> {
  const body: ReportMetadataPatch = {};
  if (meta.title !== undefined && meta.title.trim().length > 0) body.title = meta.title.trim();
  if (meta.notes !== undefined) body.notes = meta.notes;
  if (meta.tags !== undefined) body.tags = meta.tags;

  return fetchJson<SaveReportResponse>(REPORT_API_BASE, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      [REPORT_CSRF_HEADER]: '1',
    },
    body: JSON.stringify(body),
  });
}

/** Updates editable metadata (`title`, `notes`, `tags`) of a saved report (`PATCH /api/reports/:id`). */
export function updateReportMetadata(id: string, patch: ReportMetadataPatch): Promise<PatchReportResponse> {
  if (!REPORT_ID_PATTERN.test(id)) {
    return Promise.reject(new ReportApiError(400, 'Invalid report id'));
  }
  return fetchJson<PatchReportResponse>(`${REPORT_API_BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      [REPORT_CSRF_HEADER]: '1',
    },
    body: JSON.stringify(patch),
  });
}

/** Deletes a saved report (`DELETE /api/reports/:id`). Bodyless `DELETE` intentionally omits `Content-Type`. */
export function deleteSavedReport(id: string): Promise<{ ok: true; id: string }> {
  if (!REPORT_ID_PATTERN.test(id)) {
    return Promise.reject(new ReportApiError(400, 'Invalid report id'));
  }
  return fetchJson<{ ok: true; id: string }>(`${REPORT_API_BASE}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      Accept: 'application/json',
      [REPORT_CSRF_HEADER]: '1',
    },
  });
}

/** Imports an exported `ReportSnapshotV1` JSON string (`POST /api/reports/import`). */
export function importReportJson(rawJson: string): Promise<SaveReportResponse> {
  const byteLength = new TextEncoder().encode(rawJson).byteLength;
  if (byteLength === 0) {
    return Promise.reject(new ReportApiError(400, 'Selected file is empty'));
  }
  if (byteLength > MAX_REPORT_BYTES) {
    return Promise.reject(
      new ReportApiError(
        413,
        `Report file exceeds the ${Math.round(MAX_REPORT_BYTES / (1024 * 1024))} MiB limit`,
      ),
    );
  }
  return fetchJson<SaveReportResponse>(`${REPORT_API_BASE}/import`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      [REPORT_CSRF_HEADER]: '1',
    },
    body: rawJson,
  });
}

/** Returns a validated same-origin export URL for a persisted report, or null for unsaved/invalid IDs. */
export function buildReportExportUrl(id: string): string | null {
  if (!REPORT_ID_PATTERN.test(id)) return null;
  return `${REPORT_API_BASE}/${encodeURIComponent(id)}/export`;
}
