/**
 * Pure view-model mapping from `/api/reports/sessions` and protocol analysis to the Redesigned
 * Reports Sessions page (ADR 0006, issue #174).
 */
import {
  MAX_SESSION_TITLE_CHARS,
  NOT_AVAILABLE_YET,
  checkSessionHeaderComparability,
  type ComparabilityReasonCode,
  type RecordedSessionStatus,
} from '@lionscope/protocol/reports';
import type { NoticeContent } from '../console/index.ts';
import { formatByteCount, type ReportsSessionListItem, type ReportsSessionListResponse } from './api.ts';
import {
  SESSION_STATUS_LABELS,
  formatSessionDuration,
  formatSessionStartTime,
  isSessionImported,
  isSessionRecording,
  listingWithoutSession,
  neighbourAfterDelete,
  routeAfterDelete,
} from './sessionMeta.ts';

export {
  SESSION_STATUS_LABELS,
  formatSessionDuration,
  formatSessionStartTime,
  isSessionImported,
  isSessionRecording,
  listingWithoutSession,
  neighbourAfterDelete,
  routeAfterDelete,
};

/** Returns the epoch timestamp when a session was imported, or `null` if unknown / not imported. */
export function getSessionImportedAt(item: ReportsSessionListItem): number | null {
  if (typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)) {
    return item.importedAt;
  }
  if (typeof item.header.importedAt === 'number' && Number.isFinite(item.header.importedAt)) {
    return item.header.importedAt;
  }
  return null;
}

/** Whether `item` is an imported copy, reading both list-item and header markers. */
export function hasImportedMarker(item: ReportsSessionListItem): boolean {
  return isSessionImported(item) || getSessionImportedAt(item) !== null;
}

const SHORT_REASON_LABELS: Readonly<Record<ComparabilityReasonCode, string>> = {
  different_package: 'app',
  emulator_vs_physical: 'phone or emulator',
  different_device_model: 'model',
  different_api_level: 'Android',
  different_renderer: 'renderer',
  emulator_software_renderer: 'software renderer',
  different_sdk_version: 'SDK version',
  different_sdk_options: 'SDK options',
  different_build_type: 'build type',
  different_network_type: 'network',
  different_network_mocks: 'network mocks',
};

export type ComparableSummaryKind = 'selected' | 'comparable' | 'not_comparable' | 'none';

export interface ComparableSummary {
  kind: ComparableSummaryKind;
  text: string;
  reasons: string[];
  description: string;
}

/** Short plain-language comparability cell summary against the currently selected session. */
export function buildComparableSummary(
  item: ReportsSessionListItem,
  selected: ReportsSessionListItem | null,
): ComparableSummary {
  if (!selected) {
    return { kind: 'none', text: '—', reasons: [], description: 'No session is selected.' };
  }
  if (item.id === selected.id) {
    return {
      kind: 'selected',
      text: 'Selected',
      reasons: [],
      description: 'This is the selected session.',
    };
  }
  const result = checkSessionHeaderComparability(item.header, selected.header);
  if (result.comparable) {
    return {
      kind: 'comparable',
      text: 'Yes',
      reasons: [],
      description: `Comparable with ${selected.title}.`,
    };
  }
  const reasons = result.reasons.map((reason) => reason.title);
  const shortReasons = [
    ...new Set(
      result.reasons.map((reason) => SHORT_REASON_LABELS[reason.code] ?? reason.title.toLowerCase()),
    ),
  ];
  const allSoftware = result.reasons.every((reason) => reason.code === 'emulator_software_renderer');
  return {
    kind: 'not_comparable',
    text: allSoftware ? 'No: software renderer' : `No: different ${shortReasons.join(', ')}`,
    reasons,
    description: `${result.statusLabel} with ${selected.title}: ${reasons.join('; ')}.`,
  };
}

export interface SessionsTableRow {
  id: string;
  title: string;
  startedAt: number;
  startText: string;
  status: RecordedSessionStatus;
  statusLabel: string;
  kept: boolean;
  imported: boolean;
  importedAt: number | null;
  recording: boolean;
  appBuildText: string;
  deviceShortText: string;
  durationMs: number | null;
  durationText: string;
  sizeBytes: number;
  sizeText: string;
  comparable: ComparableSummary;
}

function formatAppBuildCell(item: ReportsSessionListItem): string {
  const { versionName, versionCode, debuggable } = item.header.app;
  const base =
    versionName && versionName.trim().length > 0
      ? versionName.trim()
      : versionCode !== null
        ? `Build ${versionCode}`
        : null;
  if (!base) return NOT_AVAILABLE_YET;
  if (debuggable === true) return `${base} debug`;
  if (debuggable === false) return `${base} release`;
  return base;
}

function formatDeviceShortCell(item: ReportsSessionListItem): string {
  const { model, emulator } = item.header.device;
  const kind = emulator ? 'emulator' : 'phone';
  const trimmed = model?.trim();
  if (trimmed) return `${trimmed} ${kind}`;
  return emulator ? 'Emulator' : 'Physical device';
}

/** Maps listing items into row view-models for `SessionsTable`. */
export function buildSessionsTableRows(
  sessions: readonly ReportsSessionListItem[],
  selected: ReportsSessionListItem | null,
): SessionsTableRow[] {
  return sessions.map((item) => ({
    id: item.id,
    title: item.title,
    startedAt: item.startedAt,
    startText: formatSessionStartTime(item.startedAt),
    status: item.status,
    statusLabel: SESSION_STATUS_LABELS[item.status],
    kept: item.kept,
    imported: hasImportedMarker(item),
    importedAt: getSessionImportedAt(item),
    recording: isSessionRecording(item),
    appBuildText: formatAppBuildCell(item),
    deviceShortText: formatDeviceShortCell(item),
    durationMs: item.durationMs,
    durationText: formatSessionDuration(item.durationMs),
    sizeBytes: item.sizeBytes,
    sizeText: formatByteCount(item.sizeBytes),
    comparable: buildComparableSummary(item, selected),
  }));
}

export interface StoreUsageModel {
  count: number;
  maxSessions: number;
  countText: string;
  sizeText: string;
  isFull: boolean;
  /** Oldest unkept non-recording session, matching `RecordedSessionStore` eviction order. */
  nextToRemove: ReportsSessionListItem | null;
  /** Shown when sessions exist and none can be evicted automatically. */
  protectedSummary: string | null;
  /** Set when store slots/bytes are full of unremovable sessions or the recorder emitted a notice. */
  storeFullNotice: NoticeContent | null;
}

function formatProtectedSummary(sessions: readonly ReportsSessionListItem[]): string {
  const recordingCount = sessions.filter((item) => isSessionRecording(item)).length;
  const keptCount = sessions.filter((item) => !isSessionRecording(item) && item.kept).length;
  if (recordingCount === 0) {
    return `${keptCount} ${keptCount === 1 ? 'session' : 'sessions'} kept`;
  }
  if (keptCount === 0) {
    return `${recordingCount} ${recordingCount === 1 ? 'session' : 'sessions'} still recording`;
  }
  return `${keptCount} kept and ${recordingCount} still recording`;
}

/** Computes store capacity usage, next session to be evicted, and full-store notices. */
export function buildStoreUsage(listing: ReportsSessionListResponse): StoreUsageModel {
  const count = listing.sessions.length;
  const { maxStoredSessions, maxStoreBytes } = listing.limits;
  const countText = `${count} of ${maxStoredSessions} sessions`;
  const sizeText = `${formatByteCount(listing.totalBytes)} of ${formatByteCount(maxStoreBytes)}`;
  const isFull = count >= maxStoredSessions || listing.totalBytes >= maxStoreBytes;

  const evictable = listing.sessions
    .filter((item) => !item.kept && !isSessionRecording(item))
    .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const nextToRemove = evictable[0] ?? null;
  const protectedSummary =
    count > 0 && nextToRemove === null ? formatProtectedSummary(listing.sessions) : null;

  const recorderNotice =
    listing.recorder?.enabled !== false ? listing.recorder?.notice?.message?.trim() || null : null;

  let storeFullNotice: NoticeContent | null = null;
  if (isFull && nextToRemove === null) {
    storeFullNotice = {
      isProblem: true,
      title: 'New sessions cannot be saved',
      text: listing.sessions.some((item) => isSessionRecording(item))
        ? 'Every place is held by a kept or active recording session. Delete one, or turn Keep off so it can be removed automatically.'
        : 'Every place is taken by a session you kept. Delete one, or turn Keep off so it can be removed automatically.',
    };
  } else if (recorderNotice) {
    storeFullNotice = {
      isProblem: true,
      title: 'New sessions cannot be saved',
      text: recorderNotice,
    };
  }

  return {
    count,
    maxSessions: maxStoredSessions,
    countText,
    sizeText,
    isFull,
    nextToRemove,
    protectedSummary,
    storeFullNotice,
  };
}

/**
 * Picks the latest earlier completed comparable session that is NOT an imported copy so an
 * imported duplicate is never arbitrarily chosen as the default comparison baseline.
 */
export function defaultCompareTarget(
  selected: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  const candidates = sessions
    .filter(
      (item) =>
        item.id !== selected.id &&
        item.status === 'complete' &&
        !hasImportedMarker(item) &&
        (item.startedAt < selected.startedAt ||
          (item.startedAt === selected.startedAt && item.id < selected.id)),
    )
    .sort((a, b) => b.startedAt - a.startedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));

  for (const candidate of candidates) {
    if (checkSessionHeaderComparability(candidate.header, selected.header).comparable) {
      return candidate;
    }
  }
  return null;
}

export type TitleValidation = { ok: true; title: string } | { ok: false; error: string };

/** Mirrors the server's title rule (one line, 1–120 characters after trimming) for an early, clear error. */
export function validateSessionTitle(raw: string): TitleValidation {
  const title = raw.trim();
  if (title.length === 0) return { ok: false, error: 'Enter a name for the session.' };
  if (/[\r\n]/.test(title)) return { ok: false, error: 'Use a single line for the name.' };
  if (title.length > MAX_SESSION_TITLE_CHARS) {
    return { ok: false, error: `Use at most ${MAX_SESSION_TITLE_CHARS} characters.` };
  }
  return { ok: true, title };
}
