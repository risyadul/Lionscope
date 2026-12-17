import {
  NOT_AVAILABLE_YET,
  formatMsPlain,
  type RecordedAppInfo,
  type RecordedPrivacyInfo,
} from '@lionscope/protocol/reports';
import {
  formatByteCount,
  formatSessionBuild,
  formatSessionDevice,
  formatSessionNetwork,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
} from '../lib/api.ts';
import {
  SESSION_STATUS_LABELS,
  formatSessionDuration,
  formatSessionStartTime,
  isSessionImported,
} from '../lib/sessionMeta.ts';

function formatHardware(session: ReportsSessionListItem): string {
  const { cores, refreshRateHz, renderer } = session.header.device;
  const parts: string[] = [];
  if (cores !== null) parts.push(`${cores} CPU cores`);
  if (refreshRateHz !== null) parts.push(`${refreshRateHz} Hz`);
  if (renderer) parts.push(renderer);
  return parts.length > 0 ? parts.join(', ') : NOT_AVAILABLE_YET;
}

function formatSdkOptions(options: RecordedAppInfo['sdkOptions']): string {
  if (!options) return NOT_AVAILABLE_YET;
  return [
    `stall >= ${formatMsPlain(options.stallThresholdMs)}`,
    `StrictMode ${options.strictMode ? 'on' : 'off'}`,
    `inflate ${options.inflateTracking ? 'on' : 'off'}`,
    `RxJava ${options.rxTracking ? 'on' : 'off'}`,
    `saved state ${options.savedStateTracking ? 'on' : 'off'}`,
  ].join(', ');
}

function formatPrivacy(privacy: RecordedPrivacyInfo): string {
  return [
    privacy.storageRead ? 'Storage on' : 'Storage off',
    privacy.networkBodies ? 'HTTP bodies on' : 'HTTP bodies off',
  ].join(', ');
}

function formatLength(session: ReportsSessionListItem, detail?: ReportsSessionDetailResponse | null): string {
  const base = detail?.analysis.metadata.durationLabel ?? formatSessionDuration(session.durationMs);
  if (!detail) return base;
  const count = detail.analysis.visitTimeline.length;
  return `${base}, ${count} ${count === 1 ? 'visit' : 'visits'}`;
}

/** Formats session truncation markers and torn trailing lines for SessionFacts and RecordingStatus. */
export function describeSessionTruncations(detail?: ReportsSessionDetailResponse | null): string | null {
  if (!detail) return null;
  const parts: string[] = detail.analysis.truncations.map(
    (entry) => `${entry.reason}: ${entry.totalDropped} dropped (limit ${entry.limit} ${entry.limitKind})`,
  );
  if (detail.droppedTrailingLine) {
    parts.push('incomplete final record dropped when closing the file');
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

function formatMissingData(
  detail?: ReportsSessionDetailResponse | null,
  overrideText?: string | null,
): string {
  if (overrideText && overrideText.trim().length > 0) return overrideText;
  if (!detail) return NOT_AVAILABLE_YET;
  return describeSessionTruncations(detail) ?? 'None';
}

export interface SessionFactsProps {
  session: ReportsSessionListItem;
  detail?: ReportsSessionDetailResponse | null;
  whatIsMissing?: string | null;
  /** Optional imported marker rendered when R16 populates an imported timestamp or boolean flag. */
  imported?: boolean | number | string | null;
}

function formatImportedFact(
  session: ReportsSessionListItem,
  imported?: boolean | number | string | null,
): string | null {
  if (typeof imported === 'string') {
    const trimmed = imported.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof imported === 'number' && Number.isFinite(imported)) {
    return formatSessionStartTime(imported);
  }
  if (imported === false || imported === null) return null;
  const flag = imported === true || isSessionImported(session);
  if (!flag) return null;
  if (typeof session.importedAt === 'number' && Number.isFinite(session.importedAt)) {
    return formatSessionStartTime(session.importedAt);
  }
  return 'Yes';
}

/** Complete session metadata definition list shared by the Session info dialog and Sessions panel. */
export function SessionFacts({ session, detail, whatIsMissing, imported }: SessionFactsProps) {
  const { header } = session;
  const importedFact = formatImportedFact(session, imported);
  const rows: [string, string][] = [
    ['App', formatSessionBuild(session) ?? NOT_AVAILABLE_YET],
    ['Package', header.app.packageName],
    ['Device', formatSessionDevice(session) ?? NOT_AVAILABLE_YET],
    ['Android', header.device.apiLevel !== null ? `API ${header.device.apiLevel}` : NOT_AVAILABLE_YET],
    ['Hardware', formatHardware(session)],
    ['Network', formatSessionNetwork(session) ?? NOT_AVAILABLE_YET],
    ['Lionscope SDK', header.app.sdkVersion ?? NOT_AVAILABLE_YET],
    ['SDK options', formatSdkOptions(header.app.sdkOptions)],
    ['Permissions', formatPrivacy(header.privacy)],
    ['Started', formatSessionStartTime(session.startedAt)],
    ['Ended', session.endedAt !== null ? formatSessionStartTime(session.endedAt) : NOT_AVAILABLE_YET],
    ['Length', formatLength(session, detail)],
    ['State', SESSION_STATUS_LABELS[session.status]],
    ['Kept', session.kept ? 'Yes' : 'No'],
    ...(importedFact !== null ? ([['Imported', importedFact]] as [string, string][]) : []),
    ['Missing data', formatMissingData(detail, whatIsMissing)],
    ['File size', formatByteCount(session.sizeBytes)],
    ['Session ID', session.id],
  ];
  return (
    <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-ink-muted">{label}</dt>
          <dd className="break-words text-ink-strong">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
