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
/** Optional query parameters bookmarking Before vs After comparison inside `?view=report`. */
export const REPORT_COMPARE_PARAM = 'compare';
export const REPORT_BEFORE_PARAM = 'before';
export const REPORT_AFTER_PARAM = 'after';

export type ReportSourceId = 'live' | string;

export interface ReportCompareQuery {
  active: boolean;
  before: ReportSourceId | null;
  after: ReportSourceId | null;
}

export function parseViewMode(raw: string | null): ViewMode | null {
  return VIEW_MODES.some((mode) => mode.id === raw) ? (raw as ViewMode) : null;
}

/** Validates a report source query parameter (`'live'` or a valid persisted `rpt_…` ID). */
export function parseReportSourceParam(raw: string | null): ReportSourceId | null {
  if (raw === 'live') return 'live';
  if (raw !== null && REPORT_ID_PATTERN.test(raw)) return raw;
  return null;
}

/** Parses Before vs After compare parameters from `location.search`. */
export function parseReportCompareQuery(search: string): ReportCompareQuery {
  const params = new URLSearchParams(search);
  const before = parseReportSourceParam(params.get(REPORT_BEFORE_PARAM));
  const after = parseReportSourceParam(params.get(REPORT_AFTER_PARAM));
  const explicitCompare = params.get(REPORT_COMPARE_PARAM) === '1';
  const active = explicitCompare || (before !== null && after !== null);
  return { active, before, after };
}

/** The URL's mode, else the remembered one, else the profiler. */
export function initialViewMode(search: string, stored: string | null): ViewMode {
  return (
    parseViewMode(new URLSearchParams(search).get(VIEW_PARAM)) ?? parseViewMode(stored) ?? DEFAULT_VIEW_MODE
  );
}

/**
 * `search` with the mode set (other parameters kept); the default mode removes `view`,
 * and leaving `'report'` clears any stale `reportId` and compare bookmark parameters.
 */
export function searchWithViewMode(search: string, mode: ViewMode): string {
  const params = new URLSearchParams(search);
  if (mode === DEFAULT_VIEW_MODE) params.delete(VIEW_PARAM);
  else params.set(VIEW_PARAM, mode);
  if (mode !== 'report') {
    params.delete(REPORT_ID_PARAM);
    params.delete(REPORT_COMPARE_PARAM);
    params.delete(REPORT_BEFORE_PARAM);
    params.delete(REPORT_AFTER_PARAM);
  }
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}

/**
 * `search` with `reportId` set for a valid persisted report ID or removed for live/invalid values,
 * clearing any stale compare query parameters.
 */
export function searchWithReportId(search: string, reportId: string | null): string {
  const params = new URLSearchParams(search);
  params.delete(REPORT_COMPARE_PARAM);
  params.delete(REPORT_BEFORE_PARAM);
  params.delete(REPORT_AFTER_PARAM);
  if (reportId !== null && REPORT_ID_PATTERN.test(reportId)) {
    params.set(REPORT_ID_PARAM, reportId);
  } else {
    params.delete(REPORT_ID_PARAM);
  }
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}

/**
 * `search` with Before vs After compare query parameters set (`compare=1`, valid `before`/`after`),
 * clearing any single-report `reportId` parameter.
 */
export function searchWithReportCompare(
  search: string,
  before: ReportSourceId | null,
  after: ReportSourceId | null,
): string {
  const params = new URLSearchParams(search);
  params.delete(REPORT_ID_PARAM);
  params.set(REPORT_COMPARE_PARAM, '1');
  const validBefore = parseReportSourceParam(before);
  const validAfter = parseReportSourceParam(after);
  if (validBefore !== null) params.set(REPORT_BEFORE_PARAM, validBefore);
  else params.delete(REPORT_BEFORE_PARAM);
  if (validAfter !== null) params.set(REPORT_AFTER_PARAM, validAfter);
  else params.delete(REPORT_AFTER_PARAM);
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}
