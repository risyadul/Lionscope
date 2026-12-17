/**
 * Page-neutral Reports console components shared across Overview, Screens, Show details, Sessions,
 * and Compare (R11, issue #169). Downstream page tasks consume this barrel without modifying it.
 */

export { BrandMark } from './BrandMark.tsx';
export { ConsoleShell, type ConsoleShellProps } from './ConsoleShell.tsx';
export { EvidenceLabel } from './EvidenceLabel.tsx';
export { HatchPattern, segmentFill, useSvgId, type HatchSegmentKind } from './Hatch.tsx';
export { NoValue } from './NoValue.tsx';
export { Notice, type NoticeContent, type NoticeProps } from './Notice.tsx';
export {
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
  type ReportsSessionDetailLoadState,
  type ReportsSessionsLoadState,
} from './pageSlot.ts';
export { RECORDER_OFF_HELP, RecorderOffNotice, type RecorderOffNoticeProps } from './RecorderOffNotice.tsx';
export {
  ExportMenu,
  RecordingStatus,
  SessionInfo,
  SessionPicker,
  formatSessionShortMeta,
  type ExportFeedback,
  type ExportMenuProps,
  type RecordingStatusProps,
  type SessionInfoProps,
  type SessionPickerProps,
} from './SessionControls.tsx';
export { SessionFacts, describeSessionTruncations, type SessionFactsProps } from './SessionFacts.tsx';
export { SessionHeader, type SessionHeaderProps } from './SessionHeader.tsx';
export { SortHeader, type SortHeaderProps } from './SortHeader.tsx';
export {
  EmptyView,
  ErrorView,
  LoadingView,
  type EmptyViewProps,
  type ErrorViewProps,
} from './StateViews.tsx';
export {
  CONSOLE_STATUS_LABELS,
  StatusGlyph,
  StatusIcon,
  StatusLabel,
  type ConsoleReportStatus,
  type StatusGlyphProps,
  type StatusLabelProps,
} from './Status.tsx';
export { VerdictLabel, type VerdictLabelProps } from './Verdict.tsx';
export { moveBetweenRows, useSortedRows, type Sort } from './useSortedRows.ts';
export {
  formatAxisTimePlain,
  formatMsPlain,
  formatReadyTimePlain,
  formatSignedDeltaPlain,
  type FormatTimeOptions,
} from '@lionscope/protocol/reports';
