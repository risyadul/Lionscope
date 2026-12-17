/**
 * Pure mapping from R2 `compareRecordedSessions` output to the Reports Compare view (ADR 0006 §7, #156).
 *
 * Verdicts, deltas, deadbands, comparability reasons and drivers all come from R2. This module resolves
 * which two sessions are compared, then selects, orders and formats R2 values. It never decides a verdict.
 */
import {
  COMPARISON_MIN_VISITS_PER_SIDE,
  NOT_AVAILABLE_YET,
  NOT_COMPARABLE,
  NOT_ENOUGH_DATA,
  NO_REAL_CHANGE,
  checkSessionHeaderComparability,
  formatMsPlain,
  formatSignedDeltaPlain,
  type ComparisonDriver,
  type MetricDelta,
  type ScreenComparisonRow,
  type ScreenComparisonSide,
  type ScreenComparisonVerdict,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import type { ReportsSelectOption, StatTileTone, StatusChipTone } from '../ui/index.ts';
import type { ReportsSessionListItem } from './api.ts';
import { findPreviousComparableSession } from './overviewModel.ts';
import { SESSION_STATUS_LABELS, formatSessionDuration, formatSessionStartTime } from './sessionsModel.ts';
import type { ReportsRouteState } from './urlState.ts';

const MAX_SCREEN_DELTA_TILES = 3;

export type ComparePairResolution =
  | { status: 'loading' }
  | { status: 'too_few'; sessionCount: number }
  | {
      status: 'missing';
      beforeId: string | null;
      afterId: string | null;
      missingBefore: string | null;
      missingAfter: string | null;
    }
  | { status: 'same'; beforeId: string; afterId: string; session: ReportsSessionListItem }
  | {
      status: 'ready';
      before: ReportsSessionListItem;
      after: ReportsSessionListItem;
      /** True when the pair came from defaults rather than `?before=&after=`. */
      defaulted: boolean;
    };

function byId(sessions: readonly ReportsSessionListItem[], id: string | null): ReportsSessionListItem | null {
  if (id === null) return null;
  return sessions.find((item) => item.id === id) ?? null;
}

/** The default "before" for an "after": the latest earlier comparable complete session, else the next older one. */
export function defaultBeforeFor(
  after: ReportsSessionListItem,
  sessions: readonly ReportsSessionListItem[],
): ReportsSessionListItem | null {
  const comparable = findPreviousComparableSession(after, sessions);
  if (comparable) return comparable;
  const others = sessions.filter((item) => item.id !== after.id);
  return others.find((item) => item.startedAt <= after.startedAt) ?? others[0] ?? null;
}

/**
 * Resolves the before/after pair from `?before=&after=`, falling back to the selected session as "after" and
 * its previous comparable session as "before". Unknown ids in the link are reported, never silently replaced.
 */
export function resolveComparePair(
  route: Pick<ReportsRouteState, 'before' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
): ComparePairResolution {
  if (sessions === null) return { status: 'loading' };
  if (sessions.length < 2) return { status: 'too_few', sessionCount: sessions.length };

  const explicitAfter = byId(sessions, route.after);
  const explicitBefore = byId(sessions, route.before);
  const missingAfter = route.after !== null && explicitAfter === null ? route.after : null;
  const missingBefore = route.before !== null && explicitBefore === null ? route.before : null;
  if (missingAfter !== null || missingBefore !== null) {
    return {
      status: 'missing',
      beforeId: explicitBefore?.id ?? null,
      afterId: explicitAfter?.id ?? null,
      missingBefore,
      missingAfter,
    };
  }

  const after = explicitAfter ?? byId(sessions, route.session) ?? sessions[0]!;
  const before = explicitBefore ?? defaultBeforeFor(after, sessions);
  if (!before) return { status: 'too_few', sessionCount: sessions.length };
  if (before.id === after.id) {
    return { status: 'same', beforeId: before.id, afterId: after.id, session: after };
  }
  return { status: 'ready', before, after, defaulted: explicitAfter === null || explicitBefore === null };
}

/**
 * The session the header (picker, variable bar, Export) describes. On Compare it is the resolved "after"
 * session, so Export and the header always match the pair on the page; elsewhere it is the selected session.
 */
export function resolveHeaderSession(
  route: Pick<ReportsRouteState, 'menu' | 'before' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
  selected: ReportsSessionListItem | null,
): ReportsSessionListItem | null {
  if (route.menu !== 'compare') return selected;
  const pair = resolveComparePair(route, sessions);
  if (pair.status === 'ready') return pair.after;
  if (pair.status === 'same') return pair.session;
  return selected;
}

/**
 * Route after picking a session in the header or the Sessions list. On Compare the pick becomes the "after"
 * session. Elsewhere it drops an older `after`, so returning to Compare compares the newly selected session.
 * A `before` equal to the pick is dropped so the default previous comparable session applies.
 */
export function routeForSelectedSession<
  T extends Pick<ReportsRouteState, 'menu' | 'before' | 'after' | 'session'>,
>(prev: T, sessionId: string): T {
  const before = prev.before === sessionId ? null : prev.before;
  if (prev.menu === 'compare') return { ...prev, session: sessionId, after: sessionId, before };
  return { ...prev, session: sessionId, after: null, before };
}

/**
 * A compare link whose `session` disagrees with a known `after` (shared or stale links) is normalized so the
 * selected session is the "after" session; returns `null` when nothing needs to change.
 */
export function reconcileCompareSession(
  route: Pick<ReportsRouteState, 'menu' | 'after' | 'session'>,
  sessions: readonly ReportsSessionListItem[] | null,
): string | null {
  if (route.menu !== 'compare' || route.after === null || sessions === null) return null;
  if (route.session === route.after) return null;
  return sessions.some((item) => item.id === route.after) ? route.after : null;
}

function shortSessionLabel(item: ReportsSessionListItem): string {
  const version = item.header.app.versionName?.trim();
  return version ? `${item.title} · ${version}` : item.title;
}

/** Picker options; each says when it was recorded and how it relates to the other side, per R2. */
export function buildCompareOptions(
  sessions: readonly ReportsSessionListItem[],
  other: ReportsSessionListItem | null,
): ReportsSelectOption[] {
  return sessions.map((item) => {
    const parts = [formatSessionStartTime(item.startedAt), SESSION_STATUS_LABELS[item.status]];
    if (other && other.id !== item.id) {
      parts.push(checkSessionHeaderComparability(item.header, other.header).statusLabel);
    }
    return {
      value: item.id,
      label: item.active ? `${shortSessionLabel(item)} (recording)` : shortSessionLabel(item),
      description: parts.join(' · '),
    };
  });
}

export interface ComparePairCard {
  role: 'Before' | 'After';
  title: string;
  meta: string;
  started: string;
}

/** One side of the before/after header: title, start time, build and length. */
export function buildPairCard(role: 'Before' | 'After', item: ReportsSessionListItem): ComparePairCard {
  const version = item.header.app.versionName?.trim();
  const meta = [
    version ? `build ${version}` : null,
    formatSessionDuration(item.durationMs),
    item.status === 'complete' ? null : SESSION_STATUS_LABELS[item.status].toLowerCase(),
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
  return { role, title: item.title, meta, started: formatSessionStartTime(item.startedAt) };
}

export interface ComparabilityLine {
  key: string;
  title: string;
  message: string;
  values: string | null;
}

export interface ComparabilityBannerModel {
  comparable: boolean;
  statusLabel: string;
  heading: string;
  conditions: string | null;
  reasons: ComparabilityLine[];
  notices: ComparabilityLine[];
}

function formatValues(before: string | null, after: string | null): string | null {
  if (before === null && after === null) return null;
  return `Before: ${before ?? NOT_AVAILABLE_YET} · After: ${after ?? NOT_AVAILABLE_YET}`;
}

/** The comparability banner: R2's status label with every reason and notice, in R2 order. */
export function buildComparabilityBanner(comparison: SessionComparisonAnalysis): ComparabilityBannerModel {
  const { comparability, after } = comparison;
  const meta = after.metadata;
  return {
    comparable: comparability.comparable,
    statusLabel: comparability.statusLabel,
    heading: comparability.comparable
      ? 'Same recording conditions'
      : 'These sessions were recorded differently',
    conditions: comparability.comparable
      ? [
          `${meta.deviceModelLabel} (${meta.environmentLabel.toLowerCase()})`,
          meta.apiLevelLabel,
          `${meta.networkTypeLabel} network`,
          `${meta.buildTypeLabel.toLowerCase()} build`,
        ].join(' · ')
      : null,
    reasons: comparability.reasons.map((reason) => ({
      key: reason.code,
      title: reason.title,
      message: reason.message,
      values: formatValues(reason.beforeValue, reason.afterValue),
    })),
    notices: comparability.notices.map((notice) => ({
      key: notice.code,
      title: notice.title,
      message: notice.message,
      values: formatValues(notice.beforeValue, notice.afterValue),
    })),
  };
}

const VERDICT_CHIP_TONES: Readonly<Record<ScreenComparisonVerdict, StatusChipTone>> = Object.freeze({
  faster: 'good',
  slower: 'slow',
  no_real_change: 'ok',
  not_enough_data: 'unavailable',
  not_available: 'unavailable',
  not_comparable: 'unavailable',
  before_only: 'unavailable',
  after_only: 'unavailable',
});

export function verdictChipTone(verdict: ScreenComparisonVerdict): StatusChipTone {
  return VERDICT_CHIP_TONES[verdict];
}

function verdictValueTone(verdict: ScreenComparisonVerdict): StatTileTone {
  if (verdict === 'faster') return 'good';
  if (verdict === 'slower') return 'bad';
  return 'default';
}

export interface DeltaTileModel {
  key: string;
  title: string;
  deltaText: string | null;
  fromToText: string;
  verdictLabel: string;
  chipTone: StatusChipTone;
  valueTone: StatTileTone;
  /** Plain reason shown under a verdict without a value (e.g. app start measured by different sources). */
  note?: string;
}

const DIRECTION_LABELS_TIME = {
  improved: 'Faster',
  regressed: 'Slower',
  unchanged: NO_REAL_CHANGE,
  unavailable: NOT_AVAILABLE_YET,
  not_enough_data: NOT_ENOUGH_DATA,
  not_comparable: NOT_COMPARABLE,
} as const;

const DIRECTION_LABELS_LATE = {
  improved: 'Fewer late frames',
  regressed: 'More late frames',
  unchanged: NO_REAL_CHANGE,
  unavailable: NOT_AVAILABLE_YET,
  not_enough_data: NOT_ENOUGH_DATA,
  not_comparable: NOT_COMPARABLE,
} as const;

function directionChipTone(delta: MetricDelta): StatusChipTone {
  if (delta.direction === 'improved') return 'good';
  if (delta.direction === 'regressed') return 'slow';
  if (delta.direction === 'unchanged') return 'ok';
  return 'unavailable';
}

function directionValueTone(delta: MetricDelta): StatTileTone {
  if (delta.direction === 'improved') return 'good';
  if (delta.direction === 'regressed') return 'bad';
  return 'default';
}

function formatPercent(value: number | null): string {
  return value === null || !Number.isFinite(value) ? NOT_AVAILABLE_YET : `${value.toFixed(1)}%`;
}

function formatSignedPoints(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value === 0) return '0.0 pp';
  return `${value > 0 ? '+' : '\u2212'}${Math.abs(value).toFixed(1)} pp`;
}

function screenTile(row: ScreenComparisonRow): DeltaTileModel {
  return {
    key: `screen:${row.screenKey}`,
    title: row.label,
    deltaText: formatSignedDeltaPlain(row.deltaMedianMs),
    fromToText: `${formatMsPlain(row.before?.medianTimeToReadyMs ?? null)} → ${formatMsPlain(row.after?.medianTimeToReadyMs ?? null)}`,
    verdictLabel: row.verdictLabel,
    chipTone: verdictChipTone(row.verdict),
    valueTone: verdictValueTone(row.verdict),
  };
}

/**
 * Delta tiles for a comparable pair: up to three screens with an R2 verdict, in R2 order (slower, then faster,
 * then no real change; not ranked by size), then app start (the after session's primary launch type) and late frames.
 */
export function buildDeltaTiles(comparison: SessionComparisonAnalysis): DeltaTileModel[] {
  if (!comparison.comparability.comparable) return [];
  const tiles = comparison.screens
    .filter(
      (row) =>
        (row.verdict === 'faster' || row.verdict === 'slower' || row.verdict === 'no_real_change') &&
        row.deltaMedianMs !== null,
    )
    .slice(0, MAX_SCREEN_DELTA_TILES)
    .map(screenTile);

  const launchType = comparison.after.startups.primary?.launchType;
  if (launchType === 'cold' || launchType === 'warm' || launchType === 'hot') {
    const delta = comparison.startupDeltas[launchType];
    tiles.push({
      key: 'startup',
      title: `App start (${launchType})`,
      deltaText: delta.delta === null ? null : formatSignedDeltaPlain(delta.delta),
      fromToText: `${formatMsPlain(delta.before)} → ${formatMsPlain(delta.after)}`,
      verdictLabel: DIRECTION_LABELS_TIME[delta.direction],
      chipTone: directionChipTone(delta),
      valueTone: directionValueTone(delta),
      ...(delta.direction === 'not_comparable' && comparison.startupSourceReason
        ? { note: comparison.startupSourceReason }
        : {}),
    });
  }

  const late = comparison.lateFramePercentDelta;
  if (late.before !== null || late.after !== null) {
    tiles.push({
      key: 'late-frames',
      title: 'Late frames',
      deltaText: formatSignedPoints(late.delta),
      fromToText: `${formatPercent(late.before)} → ${formatPercent(late.after)}`,
      verdictLabel: DIRECTION_LABELS_LATE[late.direction],
      chipTone: directionChipTone(late),
      valueTone: directionValueTone(late),
    });
  }
  return tiles;
}

export interface CompareTableRow {
  screenKey: string;
  label: string;
  beforeMs: number | null;
  afterMs: number | null;
  beforeText: string;
  afterText: string;
  /** Change column; `null` when R2 gives no verdict on the change, so none is shown. */
  deltaText: string | null;
  deltaTone: 'good' | 'bad' | 'neutral';
  verdict: ScreenComparisonVerdict;
  verdictLabel: string;
  chipTone: StatusChipTone;
  note: string | null;
  barsAriaLabel: string;
}

function sideText(side: ScreenComparisonSide | null): string {
  if (!side) return 'not opened';
  return formatMsPlain(side.medianTimeToReadyMs);
}

function rowNote(row: ScreenComparisonRow): string | null {
  if (row.verdict === 'not_enough_data') {
    const b = row.before?.readyVisitCount ?? 0;
    const a = row.after?.readyVisitCount ?? 0;
    return `${b} and ${a} visits with a time to ready; needs ${COMPARISON_MIN_VISITS_PER_SIDE} on each side`;
  }
  if (row.verdict === 'not_available') return 'No time to ready on at least one side';
  if (row.verdict === 'before_only') return 'Opened only in the before session';
  if (row.verdict === 'after_only') return 'Opened only in the after session';
  return null;
}

/** Per-screen rows in R2 order with bar values and R2 verdict labels. */
export function buildCompareRows(comparison: SessionComparisonAnalysis): CompareTableRow[] {
  return comparison.screens.map((row) => {
    const decided = row.verdict === 'faster' || row.verdict === 'slower' || row.verdict === 'no_real_change';
    const beforeText = sideText(row.before);
    const afterText = sideText(row.after);
    return {
      screenKey: row.screenKey,
      label: row.label,
      beforeMs: row.before?.medianTimeToReadyMs ?? null,
      afterMs: row.after?.medianTimeToReadyMs ?? null,
      beforeText,
      afterText,
      deltaText: decided ? formatSignedDeltaPlain(row.deltaMedianMs) : null,
      deltaTone: row.verdict === 'faster' ? 'good' : row.verdict === 'slower' ? 'bad' : 'neutral',
      verdict: row.verdict,
      verdictLabel: row.verdictLabel,
      chipTone: verdictChipTone(row.verdict),
      note: rowNote(row),
      barsAriaLabel: `${row.label}: median before ${beforeText}, after ${afterText}`,
    };
  });
}

/** Shared bar scale so before and after bars of every row are comparable by length. */
export function compareBarScaleMs(rows: readonly CompareTableRow[]): number {
  const values = rows.flatMap((row) => [row.beforeMs ?? 0, row.afterMs ?? 0]);
  const max = Math.max(0, ...values);
  return max > 0 ? max : 1;
}

export interface DriverModel {
  key: string;
  heading: string;
  summary: string;
  confirmNote: string | null;
}

function driverHeading(driver: ComparisonDriver, rows: readonly ScreenComparisonRow[]): string {
  const row = rows.find((candidate) => candidate.screenKey === driver.screenKey);
  if (row?.verdict === 'faster' || row?.verdict === 'slower') {
    const verb = row.isEstimated ? 'probably got' : 'got';
    return `${driver.screenLabel} ${verb} ${row.verdict}`;
  }
  return driver.screenLabel;
}

function toDriverModel(driver: ComparisonDriver, rows: readonly ScreenComparisonRow[]): DriverModel {
  return {
    key: `${driver.screenKey}:${driver.category}`,
    heading: driverHeading(driver, rows),
    // R2 prefixes its summary with the screen name, which the heading already gives.
    summary: driver.summary.startsWith(`${driver.screenLabel}: `)
      ? driver.summary.slice(driver.screenLabel.length + 2)
      : driver.summary,
    confirmNote: driver.confirmNote,
  };
}

/** "Why it changed" (R2 MEASURED drivers) and SUSPECTED drivers with what would confirm them. */
export function buildDriverPanels(comparison: SessionComparisonAnalysis): {
  measured: DriverModel[];
  suspected: DriverModel[];
} {
  if (!comparison.comparability.comparable) return { measured: [], suspected: [] };
  return {
    measured: comparison.measuredDrivers.map((driver) => toDriverModel(driver, comparison.screens)),
    suspected: comparison.suspectedDrivers.map((driver) => toDriverModel(driver, comparison.screens)),
  };
}

export interface ExcludedSession {
  id: string;
  title: string;
  reason: string;
}

/**
 * Sessions not offered as a fair "before" for the chosen "after": not comparable per R2 (with its reasons), or
 * not complete. The chosen pair itself is never listed.
 */
export function buildExcludedSessions(
  sessions: readonly ReportsSessionListItem[],
  before: ReportsSessionListItem,
  after: ReportsSessionListItem,
): ExcludedSession[] {
  const excluded: ExcludedSession[] = [];
  for (const item of sessions) {
    if (item.id === before.id || item.id === after.id) continue;
    const result = checkSessionHeaderComparability(item.header, after.header);
    if (!result.comparable) {
      excluded.push({
        id: item.id,
        title: item.title,
        reason: `${result.statusLabel.toLowerCase()}: ${result.reasons.map((r) => r.title).join('; ')}`,
      });
    } else if (item.status !== 'complete') {
      excluded.push({
        id: item.id,
        title: item.title,
        reason: item.status === 'recording' ? 'still recording' : 'interrupted, so its data is incomplete',
      });
    }
  }
  return excluded;
}

export interface TechnicalRow {
  key: string;
  metric: string;
  before: string;
  after: string;
  delta: string;
}

const NO_DELTA = '—';

function metricRow(
  key: string,
  metric: string,
  delta: MetricDelta,
  format: (value: number | null) => string,
  formatDelta: (value: number | null) => string | null,
): TechnicalRow {
  return {
    key,
    metric,
    before: format(delta.before),
    after: format(delta.after),
    delta: delta.delta === null ? NO_DELTA : (formatDelta(delta.delta) ?? NO_DELTA),
  };
}

function formatCount(value: number | null): string {
  return value === null ? NOT_AVAILABLE_YET : String(value);
}

function formatSignedCount(value: number | null): string | null {
  if (value === null) return null;
  return value > 0 ? `+${value}` : String(value);
}

/** The "Show details" table: R2 per-screen medians, p90s and visit counts, startups, frames and stability. */
export function buildTechnicalRows(comparison: SessionComparisonAnalysis): TechnicalRow[] {
  const rows: TechnicalRow[] = [];
  for (const row of comparison.screens) {
    rows.push({
      key: `${row.screenKey}:median`,
      metric: `${row.label} · median time to ready`,
      before: formatMsPlain(row.before?.medianTimeToReadyMs ?? null),
      after: formatMsPlain(row.after?.medianTimeToReadyMs ?? null),
      delta: row.deltaMedianMs === null ? NO_DELTA : formatSignedDeltaPlain(row.deltaMedianMs),
    });
    rows.push({
      key: `${row.screenKey}:p90`,
      metric: `${row.label} · p90 time to ready`,
      before: formatMsPlain(row.before?.p90TimeToReadyMs ?? null),
      after: formatMsPlain(row.after?.p90TimeToReadyMs ?? null),
      delta: NO_DELTA,
    });
    rows.push({
      key: `${row.screenKey}:visits`,
      metric: `${row.label} · visits (with time to ready)`,
      before: row.before ? `${row.before.visitCount} (${row.before.readyVisitCount})` : '0',
      after: row.after ? `${row.after.visitCount} (${row.after.readyVisitCount})` : '0',
      delta: NO_DELTA,
    });
  }
  for (const type of ['cold', 'warm', 'hot'] as const) {
    const delta = comparison.startupDeltas[type];
    if (delta.before === null && delta.after === null) continue;
    rows.push(
      metricRow(
        `startup:${type}`,
        `App start (${type}) · median TTID`,
        delta,
        formatMsPlain,
        formatSignedDeltaPlain,
      ),
    );
  }
  rows.push(
    metricRow(
      'late-frames',
      'Late frames',
      comparison.lateFramePercentDelta,
      formatPercent,
      formatSignedPoints,
    ),
  );
  rows.push(
    metricRow('stalls', 'Main-thread stalls', comparison.stallCountDelta, formatCount, formatSignedCount),
  );
  rows.push(metricRow('crashes', 'Crashes', comparison.crashCountDelta, formatCount, formatSignedCount));
  rows.push(metricRow('anrs', 'ANRs', comparison.anrCountDelta, formatCount, formatSignedCount));
  return rows;
}
