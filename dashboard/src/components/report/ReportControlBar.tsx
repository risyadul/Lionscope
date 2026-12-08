import { useRef, type ChangeEvent } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Select } from '@base-ui/react/select';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Download,
  Info,
  Moon,
  Pencil,
  RefreshCw,
  Save,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ReportListItem, ReportSnapshotV1 } from '@lionscope/protocol/report';
import { formatDuration } from '../../lib/format.ts';
import { buildReportExportUrl } from '../../lib/reportApi.ts';
import { sliceWithActiveItem, type AttributionFilter } from '../../lib/reportDerived.ts';
import styles from './ReportWorkspace.module.css';

export type ReportSourceSelection = 'live' | string;
export type ReportWorkspaceMode = 'single' | 'compare';

const ATTR_OPTIONS: readonly { id: AttributionFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'third_party', label: '3rd-Party SDK' },
  { id: 'app', label: 'App code' },
  { id: 'androidx', label: 'AndroidX' },
];

export interface ReportControlBarProps {
  workspaceMode: ReportWorkspaceMode;
  selectedSource: ReportSourceSelection;
  compareBefore: ReportSourceSelection | null;
  compareAfter: ReportSourceSelection | null;
  canSwapCompare: boolean;
  savedReports: readonly ReportListItem[];
  snapshot: ReportSnapshotV1 | null;
  isLiveMode: boolean;
  isBusy: boolean;
  isSessionActive: boolean;
  effectiveTheme: 'light' | 'dark';
  selectedScreenKey: string | null;
  attrFilter: AttributionFilter;
  portalContainer: HTMLElement | null;
  onWorkspaceModeChange: (mode: ReportWorkspaceMode) => void;
  onSelectSource: (source: ReportSourceSelection) => void;
  onSelectCompareBefore: (source: ReportSourceSelection) => void;
  onSelectCompareAfter: (source: ReportSourceSelection) => void;
  onSwapCompare: () => void;
  onRefreshLive: () => void;
  onOpenSaveDialog: () => void;
  onOpenEditDialog: () => void;
  onOpenDeleteDialog: () => void;
  onImportFile: (file: File) => void;
  onToggleTheme: () => void;
  onSelectScreen: (screenKey: string | null) => void;
  onAttrFilterChange: (next: AttributionFilter) => void;
}

function formatShortDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function resolveSourceLabel(
  source: ReportSourceSelection | null,
  savedReports: readonly ReportListItem[],
  isSessionActive: boolean,
  fallbackSnapshot: ReportSnapshotV1 | null,
  placeholder: string,
): string {
  if (source === null) return placeholder;
  if (source === 'live') return isSessionActive ? 'Live session' : 'Live / Last session';
  return (
    savedReports.find((r) => r.id === source)?.title ??
    (fallbackSnapshot && fallbackSnapshot.id === source ? fallbackSnapshot.title : source)
  );
}

function SourceSelectDropdown({
  value,
  label,
  ariaLabel,
  placeholder,
  savedReports,
  isSessionActive,
  portalContainer,
  onChange,
}: {
  value: ReportSourceSelection | null;
  label: string;
  ariaLabel: string;
  placeholder: string;
  savedReports: readonly ReportListItem[];
  isSessionActive: boolean;
  portalContainer: HTMLElement | null;
  onChange: (next: ReportSourceSelection) => void;
}) {
  return (
    <Select.Root
      value={value ?? ''}
      onValueChange={(next) => {
        if (typeof next === 'string' && next.length > 0) onChange(next);
      }}
    >
      <Select.Trigger className={styles.selectTrigger} aria-label={ariaLabel}>
        <Select.Value className={styles.selectValue}>{value ? label : placeholder}</Select.Value>
        <Select.Icon>
          <ChevronDown size={14} aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal container={portalContainer}>
        <Select.Positioner sideOffset={6} align="start" className={styles.selectPositioner}>
          <Select.Popup className={styles.selectPopup}>
            <Select.List>
              <Select.Group>
                <Select.GroupLabel className={styles.selectGroupLabel}>Current Session</Select.GroupLabel>
                <Select.Item value="live" className={styles.selectItem}>
                  <div className={styles.selectItemMain}>
                    <Select.ItemText className={styles.selectItemTitle}>
                      {isSessionActive ? 'Live session' : 'Live / Last session'}
                    </Select.ItemText>
                    <span className={styles.selectItemMeta}>Build snapshot from active or last run</span>
                  </div>
                  <Select.ItemIndicator>
                    <Check size={14} aria-hidden="true" />
                  </Select.ItemIndicator>
                </Select.Item>
              </Select.Group>

              {savedReports.length > 0 && (
                <Select.Group>
                  <Select.GroupLabel className={styles.selectGroupLabel}>
                    Saved Reports ({savedReports.length})
                  </Select.GroupLabel>
                  {savedReports.map((item) => (
                    <Select.Item key={item.id} value={item.id} className={styles.selectItem}>
                      <div className={styles.selectItemMain}>
                        <Select.ItemText className={styles.selectItemTitle}>{item.title}</Select.ItemText>
                        <span className={`${styles.selectItemMeta} ${styles.mono}`}>
                          {item.packageName} · {formatShortDate(item.createdAt)}
                        </span>
                      </div>
                      <Select.ItemIndicator>
                        <Check size={14} aria-hidden="true" />
                      </Select.ItemIndicator>
                    </Select.Item>
                  ))}
                </Select.Group>
              )}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

export function ReportControlBar({
  workspaceMode,
  selectedSource,
  compareBefore,
  compareAfter,
  canSwapCompare,
  savedReports,
  snapshot,
  isLiveMode,
  isBusy,
  isSessionActive,
  effectiveTheme,
  selectedScreenKey,
  attrFilter,
  portalContainer,
  onWorkspaceModeChange,
  onSelectSource,
  onSelectCompareBefore,
  onSelectCompareAfter,
  onSwapCompare,
  onRefreshLive,
  onOpenSaveDialog,
  onOpenEditDialog,
  onOpenDeleteDialog,
  onImportFile,
  onToggleTheme,
  onSelectScreen,
  onAttrFilterChange,
}: ReportControlBarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onImportFile(file);
  };

  const isCompareMode = workspaceMode === 'compare';
  const compareUsesLive = compareBefore === 'live' || compareAfter === 'live';

  const exportUrl = !isCompareMode && !isLiveMode && snapshot ? buildReportExportUrl(snapshot.id) : null;
  const env = !isCompareMode ? (snapshot?.environment ?? null) : null;
  const dq = !isCompareMode ? (snapshot?.dataQuality ?? null) : null;

  const selectedLabel = resolveSourceLabel(
    selectedSource,
    savedReports,
    isSessionActive,
    snapshot,
    'Select report',
  );
  const beforeLabel = resolveSourceLabel(
    compareBefore,
    savedReports,
    isSessionActive,
    null,
    'Select baseline…',
  );
  const afterLabel = resolveSourceLabel(
    compareAfter,
    savedReports,
    isSessionActive,
    null,
    'Select candidate…',
  );

  const screenOptions = !isCompareMode ? (snapshot?.aggregates.byScreen ?? []) : [];
  const visibleScreens = sliceWithActiveItem(screenOptions, 10, (row) => row.key === selectedScreenKey);

  return (
    <header className={styles.controlBar} aria-label="Report controls">
      <div className={styles.controlTop}>
        <div className={styles.titleBlock}>
          <div className={styles.brandRow}>
            <span className={styles.viewTag}>Profiling Report</span>
            <div className={styles.modeSwitch} role="group" aria-label="Report mode">
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={!isCompareMode}
                onClick={() => onWorkspaceModeChange('single')}
              >
                Single Report
              </button>
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={isCompareMode}
                onClick={() => onWorkspaceModeChange('compare')}
              >
                Compare (Before vs After)
              </button>
            </div>
            {!isCompareMode && (
              <>
                <span className={`${styles.metaPill} ${styles.mono}`}>
                  {isLiveMode ? 'Live / Unsaved' : 'Saved Snapshot'}
                </span>
                {snapshot?.ongoingAtCapture && (
                  <span className={`${styles.badge} ${styles.badgeWarning}`}>Captured while running</span>
                )}
                {dq?.hasPerfetto && (
                  <span className={`${styles.badge} ${styles.badgeGood}`}>
                    Perfetto {dq.perfettoTruncated ? '(Partial)' : 'Attached'}
                  </span>
                )}
              </>
            )}
            {isCompareMode && (
              <span className={`${styles.metaPill} ${styles.mono}`}>
                {compareUsesLive ? 'Saved vs Live' : 'Saved vs Saved'}
              </span>
            )}
          </div>

          <h1 className={styles.reportTitle}>
            {isCompareMode
              ? 'Before vs After Snapshot Comparison'
              : snapshot
                ? snapshot.title
                : 'Single-Session Profiling Report'}
          </h1>

          {!isCompareMode && snapshot?.notes && snapshot.notes.trim().length > 0 && (
            <p className={styles.reportNotes}>{snapshot.notes}</p>
          )}

          {!isCompareMode && snapshot && env && (
            <div className={styles.metaStrip}>
              <span>
                {env.deviceModel ?? env.deviceSerial}
                {env.apiLevel !== null ? ` · API ${env.apiLevel}` : ''}
                {env.isEmulator ? ' (Emulator)' : ''}
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                •
              </span>
              <span className={styles.mono}>
                {env.packageName}
                {env.appVersion ? ` ${env.appVersion}` : ''}
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                •
              </span>
              <span>
                {env.deviceProtocolVersion !== null
                  ? `SDK v${env.deviceProtocolVersion}`
                  : 'ADB-only (no SDK)'}
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                •
              </span>
              <span>
                Frames: <strong>{env.frameSource.toUpperCase()}</strong>
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                •
              </span>
              <span className={styles.mono}>
                {formatDuration(snapshot.durationMs)} · {snapshot.aggregates.byScreen.length} screen
                {snapshot.aggregates.byScreen.length === 1 ? '' : 's'} · {snapshot.visits.length} visit
                {snapshot.visits.length === 1 ? '' : 's'}
              </span>
            </div>
          )}
        </div>

        <div className={styles.actionsCluster}>
          {!isCompareMode && (
            <>
              <SourceSelectDropdown
                value={selectedSource}
                label={selectedLabel}
                ariaLabel="Select report source"
                placeholder="Select report"
                savedReports={savedReports}
                isSessionActive={isSessionActive}
                portalContainer={portalContainer}
                onChange={onSelectSource}
              />

              {isLiveMode && (
                <>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={onRefreshLive}
                    disabled={isBusy}
                    title="Rebuild live report snapshot from current session"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Refresh</span>
                  </button>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={onOpenSaveDialog}
                    disabled={isBusy || snapshot === null}
                  >
                    <Save size={13} aria-hidden="true" />
                    <span>Save Snapshot</span>
                  </button>
                </>
              )}

              {!isLiveMode && snapshot && (
                <>
                  <button type="button" className={styles.btn} onClick={onOpenEditDialog} disabled={isBusy}>
                    <Pencil size={13} aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                  {exportUrl && (
                    <a className={styles.btn} href={exportUrl} download>
                      <Download size={13} aria-hidden="true" />
                      <span>Export JSON</span>
                    </a>
                  )}
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnDanger}`}
                    onClick={onOpenDeleteDialog}
                    disabled={isBusy}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </>
              )}
            </>
          )}

          {isCompareMode && compareUsesLive && (
            <button
              type="button"
              className={styles.btn}
              onClick={onRefreshLive}
              disabled={isBusy}
              title="Rebuild live session snapshot for comparison"
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>Refresh Live</span>
            </button>
          )}

          <button
            type="button"
            className={styles.btn}
            onClick={() => fileInputRef.current?.click()}
            disabled={isBusy}
          >
            <Upload size={13} aria-hidden="true" />
            <span>Import JSON</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className={styles.hiddenFileInput}
            aria-label="Import report JSON file"
            onChange={handleFileChange}
          />

          {/* Base UI Popover for Session Environment & Data Quality details (Single mode) */}
          {!isCompareMode && snapshot && env && dq && (
            <Popover.Root>
              <Popover.Trigger className={styles.btn} aria-label="Session details and privacy">
                <Info size={13} aria-hidden="true" />
                <span>Details</span>
              </Popover.Trigger>
              <Popover.Portal container={portalContainer}>
                <Popover.Positioner sideOffset={6} align="end" className={styles.selectPositioner}>
                  <Popover.Popup className={styles.popoverPopup}>
                    <Popover.Title className={styles.popoverTitle}>
                      Snapshot Metadata &amp; Privacy
                    </Popover.Title>
                    <dl className={styles.metaFacts}>
                      <dt>Snapshot ID</dt>
                      <dd className={styles.mono}>{snapshot.id}</dd>
                      <dt>Device</dt>
                      <dd>
                        {env.deviceModel ?? env.deviceSerial}
                        {env.cores !== null ? ` · ${env.cores} cores` : ''}
                      </dd>
                      <dt>SDK / Server</dt>
                      <dd className={styles.mono}>
                        {env.sdkVersion ? `SDK ${env.sdkVersion}` : 'No SDK'} · Server {env.serverVersion}
                      </dd>
                      <dt>Privacy</dt>
                      <dd>
                        Raw logcat excluded · HTTP bodies excluded · URLs redacted
                        {snapshot.privacy.dbLabelsMasked ? ' · DB labels masked' : ''}
                      </dd>
                      <dt>Data Quality</dt>
                      <dd>
                        {dq.truncated
                          ? `Truncated (${dq.truncatedStreams.join(', ') || 'streams capped'})`
                          : 'Complete within report bounds'}
                        {dq.downsampledStreams.length > 0
                          ? ` · Downsampled: ${dq.downsampledStreams.join(', ')}`
                          : ''}
                      </dd>
                    </dl>
                    <div className={styles.dialogActions}>
                      <Popover.Close className={styles.btn}>Close</Popover.Close>
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          )}

          <button
            type="button"
            className={styles.btn}
            onClick={onToggleTheme}
            aria-label={
              effectiveTheme === 'dark' ? 'Switch report to light theme' : 'Switch report to dark theme'
            }
            title="Toggle Light / Dark Editorial theme"
          >
            {effectiveTheme === 'dark' ? (
              <Sun size={13} aria-hidden="true" />
            ) : (
              <Moon size={13} aria-hidden="true" />
            )}
            <span>{effectiveTheme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>
        </div>
      </div>

      {/* Compare Mode Before / Swap / After selector strip */}
      {isCompareMode && (
        <div className={styles.compareSelectorBar} role="group" aria-label="Comparison snapshot selectors">
          <div className={styles.comparePickerGroup}>
            <span className={styles.filterLabel}>Before (Baseline)</span>
            <SourceSelectDropdown
              value={compareBefore}
              label={beforeLabel}
              ariaLabel="Select before baseline snapshot"
              placeholder="Select baseline…"
              savedReports={savedReports}
              isSessionActive={isSessionActive}
              portalContainer={portalContainer}
              onChange={onSelectCompareBefore}
            />
          </div>

          <button
            type="button"
            className={styles.btn}
            onClick={onSwapCompare}
            disabled={!canSwapCompare || isBusy}
            aria-label="Swap Before and After snapshots"
            title="Swap Before and After snapshots"
          >
            <ArrowLeftRight size={14} aria-hidden="true" />
            <span>Swap</span>
          </button>

          <div className={styles.comparePickerGroup}>
            <span className={styles.filterLabel}>After (Candidate)</span>
            <SourceSelectDropdown
              value={compareAfter}
              label={afterLabel}
              ariaLabel="Select after candidate snapshot"
              placeholder="Select candidate…"
              savedReports={savedReports}
              isSessionActive={isSessionActive}
              portalContainer={portalContainer}
              onChange={onSelectCompareAfter}
            />
          </div>
        </div>
      )}

      {/* Global Screen & Attribution Filters (Single mode) */}
      {!isCompareMode && snapshot && (
        <div className={styles.filterBar}>
          <div className={styles.filterGroup} role="group" aria-label="Screen filter">
            <span className={styles.filterLabel}>Screen</span>
            <button
              type="button"
              className={styles.pill}
              aria-pressed={selectedScreenKey === null}
              onClick={() => onSelectScreen(null)}
            >
              All ({screenOptions.length})
            </button>
            {visibleScreens.map((row) => (
              <button
                key={row.key}
                type="button"
                className={styles.pill}
                aria-pressed={selectedScreenKey === row.key}
                title={row.className ?? row.name}
                onClick={() => onSelectScreen(selectedScreenKey === row.key ? null : row.key)}
              >
                <span className={styles.pillText}>{row.name}</span>
              </button>
            ))}
          </div>

          <div className={styles.filterGroup} role="group" aria-label="Attribution filter">
            <span className={styles.filterLabel}>Attribution</span>
            {ATTR_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={styles.pill}
                aria-pressed={attrFilter === opt.id}
                onClick={() => onAttrFilterChange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </header>
  );
}
