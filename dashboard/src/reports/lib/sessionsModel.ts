/**
 * Pure mapping from R4 session listings and R2 analysis to the Reports Sessions view (ADR 0006 §7, #156).
 *
 * Comparability comes from R2 `checkSessionHeaderComparability`, the headline, tiles and slowest screens from
 * R2 `analyzeRecordedSession` as returned by R4. This module selects, orders and formats; it decides nothing.
 */
import {
  MAX_SESSION_TITLE_CHARS,
  NOT_AVAILABLE_YET,
  checkSessionHeaderComparability,
  type RecordedSessionStatus,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import type { BarGaugeItem, StatusChipTone } from '../ui/index.ts';
import {
  formatByteCount,
  formatSessionBuild,
  formatSessionDevice,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from './api.ts';
import { buildBarGaugeModel } from './overviewModel.ts';

const MINUTE_MS = 60_000;
const TOP_SLOWEST_COUNT = 3;

const START_TIME_FORMAT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Formats a session start time as `Dec 11, 2026, 14:02` in the viewer's time zone. */
export function formatSessionStartTime(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return NOT_AVAILABLE_YET;
  return START_TIME_FORMAT.format(new Date(epochMs));
}

/** Formats a recording length the way R2 metadata does (`12.0 min`, `48.0 s`). */
export function formatSessionDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return NOT_AVAILABLE_YET;
  if (durationMs >= MINUTE_MS) return `${(durationMs / MINUTE_MS).toFixed(1)} min`;
  if (durationMs >= 1_000) return `${(durationMs / 1_000).toFixed(1)} s`;
  return `${Math.round(durationMs)} ms`;
}

export const SESSION_STATUS_LABELS: Readonly<Record<RecordedSessionStatus, string>> = Object.freeze({
  recording: 'Recording',
  complete: 'Complete',
  interrupted: 'Interrupted',
});

const SESSION_STATUS_TONES: Readonly<Record<RecordedSessionStatus, StatusChipTone>> = Object.freeze({
  recording: 'ok',
  complete: 'good',
  interrupted: 'a_bit_slow',
});

export type ComparableBadgeKind = 'selected' | 'comparable' | 'not_comparable' | 'none';

export interface ComparableBadge {
  kind: ComparableBadgeKind;
  label: string;
  /** Every R2 reason title when not comparable; empty otherwise. */
  reasons: string[];
  /** Plain sentence for tooltips and assistive text. */
  description: string;
}

/** Whether the server will refuse to delete this session (the one still recording). */
export function isSessionRecording(item: ReportsSessionListItem): boolean {
  return item.active || item.status === 'recording';
}

/** R2 header comparability of `item` against the selected session, as a badge. */
export function buildComparableBadge(
  item: ReportsSessionListItem,
  selected: ReportsSessionListItem | null,
): ComparableBadge {
  if (!selected) {
    return { kind: 'none', label: '—', reasons: [], description: 'No session is selected.' };
  }
  if (item.id === selected.id) {
    return {
      kind: 'selected',
      label: 'Selected',
      reasons: [],
      description: 'This is the selected session.',
    };
  }
  const result = checkSessionHeaderComparability(item.header, selected.header);
  if (result.comparable) {
    return {
      kind: 'comparable',
      label: result.statusLabel,
      reasons: [],
      description: `Comparable with ${selected.title}.`,
    };
  }
  const reasons = result.reasons.map((reason) => reason.title);
  return {
    kind: 'not_comparable',
    label: result.statusLabel,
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
  statusTone: StatusChipTone;
  kept: boolean;
  recording: boolean;
  versionText: string;
  buildTypeText: string;
  deviceText: string;
  durationMs: number | undefined;
  durationText: string;
  sizeBytes: number;
  sizeText: string;
  comparable: ComparableBadge;
}

function formatVersion(item: ReportsSessionListItem): string {
  const { versionName, versionCode } = item.header.app;
  const name = versionName?.trim();
  if (name && versionCode !== null) return `${name} (${versionCode})`;
  if (name) return name;
  if (versionCode !== null) return `Build ${versionCode}`;
  return NOT_AVAILABLE_YET;
}

function formatBuildType(item: ReportsSessionListItem): string {
  const { debuggable } = item.header.app;
  if (debuggable === true) return 'Debug';
  if (debuggable === false) return 'Release';
  return NOT_AVAILABLE_YET;
}

/** One row per recorded session, newest first as the server lists them. */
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
    statusTone: SESSION_STATUS_TONES[item.status],
    kept: item.kept,
    recording: isSessionRecording(item),
    versionText: formatVersion(item),
    buildTypeText: formatBuildType(item),
    deviceText: formatSessionDevice(item) ?? NOT_AVAILABLE_YET,
    durationMs: item.durationMs ?? undefined,
    durationText: formatSessionDuration(item.durationMs),
    sizeBytes: item.sizeBytes,
    sizeText: formatByteCount(item.sizeBytes),
    comparable: buildComparableBadge(item, selected),
  }));
}

/** Tone helper so chips stay consistent between the table and the detail panel. */
export function sessionStatusTone(status: RecordedSessionStatus): StatusChipTone {
  return SESSION_STATUS_TONES[status];
}

export interface StoreUsageModel {
  summary: string;
  sizeText: string;
  countText: string;
  /** Recorder state from the listing, or `null` when the server did not report it. */
  recorderText: string | null;
  /** Set when kept sessions fill the store or the recorder reported a notice. */
  warning: string | null;
}

/** Total store size and limits from the R4 listing, plus any recorder notice, never guessed. */
export function buildStoreUsage(listing: ReportsSessionListResponse): StoreUsageModel {
  const count = listing.sessions.length;
  const { maxStoredSessions, maxStoreBytes } = listing.limits;
  const sizeText = `${formatByteCount(listing.totalBytes)} of ${formatByteCount(maxStoreBytes)}`;
  const countText = `${count} of ${maxStoredSessions} sessions`;
  const recording = count === 1 ? 'recording' : 'recordings';
  const notice = listing.recorder?.notice?.message?.trim();
  const allKept = count >= maxStoredSessions && listing.sessions.every((item) => item.kept);
  const recorder = listing.recorder;
  const recorderText = !recorder
    ? null
    : !recorder.enabled
      ? 'Recorder off'
      : recorder.recording
        ? 'Recording now'
        : 'Recorder ready';
  return {
    summary: `${count} ${recording} · ${sizeText} used`,
    sizeText,
    countText,
    recorderText,
    warning: notice
      ? notice
      : allKept
        ? 'Every slot holds a kept session, so new recordings cannot be saved. Unkeep or delete a session.'
        : null,
  };
}

export interface SessionTileModel {
  key: string;
  title: string;
  value: string | null;
  subtitle?: string;
}

/** Four header tiles for the selected session: build, device, network and length. */
export function buildSessionTiles(
  item: ReportsSessionListItem,
  analysis: SessionReportAnalysis | null,
): SessionTileModel[] {
  const metadata = analysis?.metadata ?? null;
  const visits = analysis?.tiles.typicalTimeToReady.totalVisitCount ?? null;
  return [
    {
      key: 'build',
      title: 'App build',
      value: formatSessionBuild(item),
      subtitle: metadata ? metadata.buildTypeLabel : undefined,
    },
    {
      key: 'device',
      title: 'Device',
      value: item.header.device.model?.trim() || null,
      subtitle: metadata ? `${metadata.environmentLabel} · ${metadata.apiLevelLabel}` : undefined,
    },
    {
      key: 'network',
      title: 'Network',
      value: metadata && metadata.networkType !== null ? metadata.networkTypeLabel : null,
      subtitle: metadata?.networkMocksActive ? 'Network mocks were active' : undefined,
    },
    {
      key: 'length',
      title: 'Recorded',
      value: metadata ? metadata.durationLabel : formatSessionDuration(item.durationMs),
      subtitle: visits === null ? undefined : `${visits} ${visits === 1 ? 'visit' : 'visits'} recorded`,
    },
  ];
}

/** The three slowest screens by R2 median, in R2 order, for the selected-session panel. */
export function buildTopSlowest(analysis: SessionReportAnalysis): {
  items: Omit<BarGaugeItem, 'onSelect' | 'href'>[];
  maxMs: number;
  emptyMessage: string;
} {
  const gauge = buildBarGaugeModel(analysis);
  return {
    items: gauge.items.filter((item) => item.status !== 'unavailable').slice(0, TOP_SLOWEST_COUNT),
    maxMs: gauge.maxMs,
    emptyMessage: gauge.emptyMessage,
  };
}

export interface MetadataRow {
  key: string;
  label: string;
  value: string;
}

function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

/** The "Show details" metadata table: every recorded header fact plus file facts from R4. */
export function buildSessionMetadataRows(
  item: ReportsSessionListItem,
  detail: ReportsSessionDetailResponse | null,
): MetadataRow[] {
  const metadata = detail?.analysis.metadata ?? null;
  const { app, device, network, privacy } = item.header;
  const options = app.sdkOptions
    ? Object.entries(app.sdkOptions)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(', ')
    : NOT_AVAILABLE_YET;
  const truncations = detail?.analysis.truncations ?? [];
  const rows: MetadataRow[] = [
    { key: 'id', label: 'Session ID', value: item.id },
    { key: 'started', label: 'Started', value: formatSessionStartTime(item.startedAt) },
    {
      key: 'ended',
      label: 'Ended',
      value: item.endedAt === null ? NOT_AVAILABLE_YET : formatSessionStartTime(item.endedAt),
    },
    { key: 'status', label: 'Status', value: SESSION_STATUS_LABELS[item.status] },
    { key: 'kept', label: 'Kept', value: yesNo(item.kept) },
    { key: 'package', label: 'Package', value: app.packageName },
    { key: 'version', label: 'App version', value: formatVersion(item) },
    { key: 'build-type', label: 'Build type', value: formatBuildType(item) },
    { key: 'sdk', label: 'Lionscope SDK', value: app.sdkVersion ?? NOT_AVAILABLE_YET },
    { key: 'sdk-options', label: 'SDK options', value: options },
    { key: 'model', label: 'Device model', value: device.model ?? NOT_AVAILABLE_YET },
    {
      key: 'api',
      label: 'API level',
      value: device.apiLevel === null ? NOT_AVAILABLE_YET : String(device.apiLevel),
    },
    {
      key: 'environment',
      label: 'Emulator or physical',
      value: device.emulator ? 'Emulator' : 'Physical device',
    },
    {
      key: 'renderer',
      label: 'Renderer',
      value: metadata?.rendererLabel ?? device.renderer ?? NOT_AVAILABLE_YET,
    },
    {
      key: 'refresh',
      label: 'Refresh rate',
      value: device.refreshRateHz === null ? NOT_AVAILABLE_YET : `${device.refreshRateHz} Hz`,
    },
    {
      key: 'cores',
      label: 'CPU cores',
      value: device.cores === null ? NOT_AVAILABLE_YET : String(device.cores),
    },
    {
      key: 'network',
      label: 'Network',
      value: metadata?.networkTypeLabel ?? network.type ?? NOT_AVAILABLE_YET,
    },
    { key: 'mocks', label: 'Network mocks active', value: yesNo(network.mocksActive) },
    {
      key: 'privacy',
      label: 'Recorded with',
      value: `Storage read ${privacy.storageRead ? 'on' : 'off'} · Network bodies ${privacy.networkBodies ? 'on' : 'off'}`,
    },
    {
      key: 'truncated',
      label: 'Truncated data',
      value:
        detail === null
          ? NOT_AVAILABLE_YET
          : truncations.length === 0
            ? 'None'
            : truncations
                .map(
                  (entry) =>
                    `${entry.reason}: ${entry.totalDropped} dropped (limit ${entry.limit} ${entry.limitKind})`,
                )
                .join(', '),
    },
    { key: 'size', label: 'File size', value: formatByteCount(item.sizeBytes) },
  ];
  if (detail?.droppedTrailingLine) {
    rows.push({
      key: 'dropped-line',
      label: 'Unreadable last line',
      value: 'Dropped (the recording ended mid-write)',
    });
  }
  return rows;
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

/** The session to select after deleting `id`: the next one in list order, else the previous, else none. */
export function neighbourAfterDelete(sessions: readonly ReportsSessionListItem[], id: string): string | null {
  const index = sessions.findIndex((item) => item.id === id);
  if (index < 0) return sessions[0]?.id ?? null;
  return (sessions[index + 1] ?? sessions[index - 1] ?? null)?.id ?? null;
}

/**
 * The listing as it is after a confirmed delete, applied at once so nothing can auto-select the deleted
 * session while the refreshed listing is on its way.
 */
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

/**
 * Route after a confirmed delete. The deleted id leaves `before` and `after` at once. The neighbour is selected only
 * when the deleted session is still the selected one: a response that arrives after the user picked another session
 * never overrides that newer choice. When the delete makes Compare fall back to another after session, a `before`
 * equal to it is dropped, so the fallback never shows one session on both sides (the default before applies).
 */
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
