/**
 * What the workspace shows: the whole profiler, the Layout Inspector beside the device, or the device alone
 * (for watching an AI agent operate it). Kept in the URL (`?view=inspect`, shareable and bookmarkable) and
 * remembered per viewer; the URL wins.
 */

import { REPORT_ID_PATTERN } from '@lionscope/protocol/report';

export type ViewMode = 'profile' | 'inspect' | 'network' | 'storage' | 'device' | 'report';

export const VIEW_MODES: readonly { id: ViewMode; label: string; description: string }[] = [
  { id: 'profile', label: 'Profiler', description: 'Charts, screens, stalls, layouts and logcat' },
  { id: 'inspect', label: 'Layout Inspector', description: 'The Layout Inspector beside the device' },
  { id: 'network', label: 'Network', description: 'HTTP requests and mock responses' },
  { id: 'storage', label: 'Storage', description: 'App preferences and databases' },
  {
    id: 'device',
    label: 'Device',
    description: 'The device screen alone, e.g. while an AI agent operates it',
  },
  {
    id: 'report',
    label: 'Report',
    description: 'Profiling report brief, saved snapshots, and per-screen flame view',
  },
];

export const DEFAULT_VIEW_MODE: ViewMode = 'profile';
/** The query parameter; the profiler, the default, leaves it out. */
export const VIEW_PARAM = 'view';
/** Optional query parameter bookmarking a saved snapshot inside `?view=report`. */
export const REPORT_ID_PARAM = 'reportId';

export function parseViewMode(raw: string | null): ViewMode | null {
  return VIEW_MODES.some((mode) => mode.id === raw) ? (raw as ViewMode) : null;
}

/** The URL's mode, else the remembered one, else the profiler. */
export function initialViewMode(search: string, stored: string | null): ViewMode {
  return (
    parseViewMode(new URLSearchParams(search).get(VIEW_PARAM)) ?? parseViewMode(stored) ?? DEFAULT_VIEW_MODE
  );
}

/**
 * `search` with the mode set (other parameters kept); the default mode removes `view`,
 * and leaving `'report'` clears any stale `reportId` bookmark parameter.
 */
export function searchWithViewMode(search: string, mode: ViewMode): string {
  const params = new URLSearchParams(search);
  if (mode === DEFAULT_VIEW_MODE) params.delete(VIEW_PARAM);
  else params.set(VIEW_PARAM, mode);
  if (mode !== 'report') params.delete(REPORT_ID_PARAM);
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}

/** `search` with `reportId` set for a valid persisted report ID or removed for live/invalid values. */
export function searchWithReportId(search: string, reportId: string | null): string {
  const params = new URLSearchParams(search);
  if (reportId !== null && REPORT_ID_PATTERN.test(reportId)) {
    params.set(REPORT_ID_PARAM, reportId);
  } else {
    params.delete(REPORT_ID_PARAM);
  }
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}
