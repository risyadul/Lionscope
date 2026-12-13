/**
 * Session comparability checks for Lionscope Reports (ADR 0006 §5).
 *
 * Ported from closed PR #142 (`origin/feat/report-diff-engine`, `protocol/src/reportDiff.ts`)
 * and adapted to `RecordedSessionV1` headers. Strictly dependency-free (zero `zod` or Node imports).
 */
import type { EmulatorRenderer, SdkOptions } from '../../wire.ts';
import type { RecordedSessionHeader, RecordedSessionV1 } from '../types.ts';
import {
  COMPARABLE_LABEL,
  DURATION_SKEW_RATIO,
  NOT_AVAILABLE_YET,
  NOT_COMPARABLE,
  REFRESH_RATE_MISMATCH_TOLERANCE_HZ,
} from './constants.ts';
import { deriveSessionDurationMs } from './session.ts';

export const COMPARABILITY_REASON_CODES = [
  'different_package',
  'emulator_vs_physical',
  'different_device_model',
  'different_api_level',
  'different_renderer',
  'emulator_software_renderer',
  'different_sdk_version',
  'different_sdk_options',
  'different_build_type',
  'different_network_type',
  'different_network_mocks',
] as const;
export type ComparabilityReasonCode = (typeof COMPARABILITY_REASON_CODES)[number];

export const COMPARABILITY_NOTICE_CODES = [
  'different_app_version',
  'different_refresh_rate',
  'duration_skew',
  'permissions_mismatch',
  'network_mocks_active_both',
  'session_incomplete',
  'data_truncated',
] as const;
export type ComparabilityNoticeCode = (typeof COMPARABILITY_NOTICE_CODES)[number];

export interface ComparabilityReason {
  code: ComparabilityReasonCode;
  title: string;
  message: string;
  beforeValue: string | null;
  afterValue: string | null;
}

export interface ComparabilityNotice {
  code: ComparabilityNoticeCode;
  title: string;
  message: string;
  beforeValue: string | null;
  afterValue: string | null;
}

export interface SessionComparability {
  comparable: boolean;
  statusLabel: string;
  reasons: ComparabilityReason[];
  notices: ComparabilityNotice[];
}

const SDK_OPTION_KEYS: readonly (keyof SdkOptions)[] = [
  'stallThresholdMs',
  'strictMode',
  'inflateTracking',
  'rxTracking',
  'savedStateTracking',
];

function formatDurationShort(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} min`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

function formatBuildType(debuggable: boolean | null): string | null {
  if (debuggable === true) return 'debuggable';
  if (debuggable === false) return 'release';
  return null;
}

function formatRenderer(renderer: EmulatorRenderer | null): string | null {
  return renderer;
}

function formatAppVersion(versionName: string | null, versionCode: number | null): string | null {
  if (versionName !== null && versionCode !== null) return `${versionName} (${versionCode})`;
  if (versionName !== null) return versionName;
  if (versionCode !== null) return `Build ${versionCode}`;
  return null;
}

function evaluateHeaderComparability(
  before: RecordedSessionHeader,
  after: RecordedSessionHeader,
  durations?: { beforeMs: number; afterMs: number },
): SessionComparability {
  const reasons: ComparabilityReason[] = [];
  const notices: ComparabilityNotice[] = [];

  const bApp = before.app;
  const aApp = after.app;
  const bDev = before.device;
  const aDev = after.device;
  const bNet = before.network;
  const aNet = after.network;

  // 1. Package name
  if (bApp.packageName !== aApp.packageName) {
    reasons.push({
      code: 'different_package',
      title: 'Different application packages',
      message: `Comparing different apps (${bApp.packageName} vs ${aApp.packageName}).`,
      beforeValue: bApp.packageName,
      afterValue: aApp.packageName,
    });
  }

  // 2. Emulator vs physical device
  if (bDev.emulator !== aDev.emulator) {
    const bKind = bDev.emulator ? 'emulator' : 'physical device';
    const aKind = aDev.emulator ? 'emulator' : 'physical device';
    reasons.push({
      code: 'emulator_vs_physical',
      title: 'Emulator vs physical device',
      message: `Before ran on a ${bKind} while After ran on a ${aKind}. Frame timing, CPU, and memory profiles differ substantially.`,
      beforeValue: bKind,
      afterValue: aKind,
    });
  }

  // 3. Device model (null is unknown, never comparable)
  if (bDev.model === null || aDev.model === null || bDev.model !== aDev.model) {
    const bLabel = bDev.model ?? NOT_AVAILABLE_YET;
    const aLabel = aDev.model ?? NOT_AVAILABLE_YET;
    reasons.push({
      code: 'different_device_model',
      title: 'Different or unknown device models',
      message:
        bDev.model === null || aDev.model === null
          ? `Device model is missing on at least one session (${bLabel} vs ${aLabel}).`
          : `Captured on different device models (${bLabel} vs ${aLabel}).`,
      beforeValue: bDev.model,
      afterValue: aDev.model,
    });
  }

  // 4. Android API level (null is unknown, never comparable)
  if (bDev.apiLevel === null || aDev.apiLevel === null || bDev.apiLevel !== aDev.apiLevel) {
    const bLabel = bDev.apiLevel !== null ? `API ${bDev.apiLevel}` : NOT_AVAILABLE_YET;
    const aLabel = aDev.apiLevel !== null ? `API ${aDev.apiLevel}` : NOT_AVAILABLE_YET;
    reasons.push({
      code: 'different_api_level',
      title: 'Different or unknown Android API levels',
      message:
        bDev.apiLevel === null || aDev.apiLevel === null
          ? `Android API level is missing on at least one session (${bLabel} vs ${aLabel}).`
          : `Android API level changed (${bLabel} vs ${aLabel}).`,
      beforeValue: bDev.apiLevel !== null ? `API ${bDev.apiLevel}` : null,
      afterValue: aDev.apiLevel !== null ? `API ${aDev.apiLevel}` : null,
    });
  }

  // 5. Emulator renderer (software rendering always flagged; unknown/mismatched emulator renderer flagged)
  const bSw = bDev.renderer === 'software';
  const aSw = aDev.renderer === 'software';
  if (bSw || aSw) {
    const sides = bSw && aSw ? 'Both sessions used' : bSw ? 'Before session used' : 'After session used';
    reasons.push({
      code: 'emulator_software_renderer',
      title: 'Emulator software rendering',
      message: `${sides} an emulator software renderer (SwiftShader/lavapipe). Frame durations and timing are not representative of hardware rendering.`,
      beforeValue: formatRenderer(bDev.renderer),
      afterValue: formatRenderer(aDev.renderer),
    });
  }

  if (bDev.emulator && aDev.emulator) {
    const bUnknown = bDev.renderer !== 'host' && bDev.renderer !== 'software';
    const aUnknown = aDev.renderer !== 'host' && aDev.renderer !== 'software';
    if (bDev.renderer !== aDev.renderer || bUnknown || aUnknown) {
      reasons.push({
        code: 'different_renderer',
        title: 'Different or unknown emulator renderers',
        message: `Emulator renderer does not match cleanly (${bDev.renderer ?? NOT_AVAILABLE_YET} vs ${aDev.renderer ?? NOT_AVAILABLE_YET}).`,
        beforeValue: formatRenderer(bDev.renderer),
        afterValue: formatRenderer(aDev.renderer),
      });
    }
  } else if (!bDev.emulator && !aDev.emulator && bDev.renderer !== aDev.renderer) {
    reasons.push({
      code: 'different_renderer',
      title: 'Different renderers',
      message: `Renderer metadata differs (${bDev.renderer ?? NOT_AVAILABLE_YET} vs ${aDev.renderer ?? NOT_AVAILABLE_YET}).`,
      beforeValue: formatRenderer(bDev.renderer),
      afterValue: formatRenderer(aDev.renderer),
    });
  }

  // 6 & 7. SDK version & options (both ADB-only sessions with null/null on both sides remain comparable)
  const bothAdbOnly =
    bApp.sdkVersion === null &&
    bApp.sdkOptions === null &&
    aApp.sdkVersion === null &&
    aApp.sdkOptions === null;

  if (!bothAdbOnly) {
    if (bApp.sdkVersion === null || aApp.sdkVersion === null || bApp.sdkVersion !== aApp.sdkVersion) {
      reasons.push({
        code: 'different_sdk_version',
        title: 'Different Lionscope SDK versions',
        message: `Lionscope SDK version differs (${bApp.sdkVersion ?? NOT_AVAILABLE_YET} vs ${aApp.sdkVersion ?? NOT_AVAILABLE_YET}).`,
        beforeValue: bApp.sdkVersion,
        afterValue: aApp.sdkVersion,
      });
    }

    const bOpts = bApp.sdkOptions;
    const aOpts = aApp.sdkOptions;
    if (bOpts !== null && aOpts !== null) {
      const differing = SDK_OPTION_KEYS.filter((key) => bOpts[key] !== aOpts[key]);
      if (differing.length > 0) {
        reasons.push({
          code: 'different_sdk_options',
          title: 'Different SDK options',
          message: `SDK capture options differ (${differing.map((k) => `${k}: ${String(bOpts[k])} -> ${String(aOpts[k])}`).join(', ')}).`,
          beforeValue: differing.map((k) => `${k}=${String(bOpts[k])}`).join(', '),
          afterValue: differing.map((k) => `${k}=${String(aOpts[k])}`).join(', '),
        });
      }
    } else {
      reasons.push({
        code: 'different_sdk_options',
        title: 'Missing or mismatched SDK options',
        message: 'SDK capture options were not recorded consistently across both sessions.',
        beforeValue: bOpts ? 'configured' : null,
        afterValue: aOpts ? 'configured' : null,
      });
    }
  }

  // 8. App build type (`debuggable`, null is unknown)
  if (bApp.debuggable === null || aApp.debuggable === null || bApp.debuggable !== aApp.debuggable) {
    const bBuild = formatBuildType(bApp.debuggable);
    const aBuild = formatBuildType(aApp.debuggable);
    reasons.push({
      code: 'different_build_type',
      title: 'Different or unknown app build types',
      message:
        bBuild === null || aBuild === null
          ? `App build type (debuggable vs release) is unavailable for at least one session (${bBuild ?? NOT_AVAILABLE_YET} vs ${aBuild ?? NOT_AVAILABLE_YET}).`
          : `App build type changed (${bBuild} vs ${aBuild}). Debuggable builds carry instrumentation and JIT differences.`,
      beforeValue: bBuild,
      afterValue: aBuild,
    });
  }

  // 9. Network type (`null` must be treated as unknown, never equal to `null` or coerced)
  if (bNet.type === null || aNet.type === null || bNet.type !== aNet.type) {
    reasons.push({
      code: 'different_network_type',
      title: 'Different or unknown network types',
      message:
        bNet.type === null || aNet.type === null
          ? `Network type at session start is unavailable for at least one session (${bNet.type ?? NOT_AVAILABLE_YET} vs ${aNet.type ?? NOT_AVAILABLE_YET}).`
          : `Network type differed at session start (${bNet.type} vs ${aNet.type}).`,
      beforeValue: bNet.type,
      afterValue: aNet.type,
    });
  }

  // 10. Network mocks state
  if (bNet.mocksActive !== aNet.mocksActive) {
    reasons.push({
      code: 'different_network_mocks',
      title: 'Network mocking changed',
      message: `Network mocks were ${bNet.mocksActive ? 'enabled' : 'disabled'} in Before and ${aNet.mocksActive ? 'enabled' : 'disabled'} in After.`,
      beforeValue: bNet.mocksActive ? 'mocks on' : 'mocks off',
      afterValue: aNet.mocksActive ? 'mocks on' : 'mocks off',
    });
  } else if (bNet.mocksActive && aNet.mocksActive) {
    notices.push({
      code: 'network_mocks_active_both',
      title: 'Network mocks active in both sessions',
      message: 'API timings in both sessions reflect mocked responses rather than live network conditions.',
      beforeValue: 'mocks on',
      afterValue: 'mocks on',
    });
  }

  // --- Non-blocking contextual notices ---

  if (bApp.versionName !== aApp.versionName || bApp.versionCode !== aApp.versionCode) {
    notices.push({
      code: 'different_app_version',
      title: 'Different app versions',
      message: `App version changed (${formatAppVersion(bApp.versionName, bApp.versionCode) ?? NOT_AVAILABLE_YET} vs ${formatAppVersion(aApp.versionName, aApp.versionCode) ?? NOT_AVAILABLE_YET}).`,
      beforeValue: formatAppVersion(bApp.versionName, bApp.versionCode),
      afterValue: formatAppVersion(aApp.versionName, aApp.versionCode),
    });
  }

  if (
    bDev.refreshRateHz !== null &&
    aDev.refreshRateHz !== null &&
    Number.isFinite(bDev.refreshRateHz) &&
    Number.isFinite(aDev.refreshRateHz) &&
    Math.abs(bDev.refreshRateHz - aDev.refreshRateHz) > REFRESH_RATE_MISMATCH_TOLERANCE_HZ
  ) {
    notices.push({
      code: 'different_refresh_rate',
      title: 'Different display refresh rates',
      message: `Display refresh rate differed (${bDev.refreshRateHz} Hz vs ${aDev.refreshRateHz} Hz).`,
      beforeValue: `${bDev.refreshRateHz} Hz`,
      afterValue: `${aDev.refreshRateHz} Hz`,
    });
  }

  const bDur =
    durations?.beforeMs ?? (before.endedAt !== null ? Math.max(0, before.endedAt - before.startedAt) : null);
  const aDur =
    durations?.afterMs ?? (after.endedAt !== null ? Math.max(0, after.endedAt - after.startedAt) : null);
  if (bDur !== null && aDur !== null) {
    const hasSkew =
      (bDur === 0 && aDur > 0) ||
      (aDur === 0 && bDur > 0) ||
      (bDur > 0 && aDur > 0 && Math.max(bDur, aDur) / Math.min(bDur, aDur) >= DURATION_SKEW_RATIO);
    if (hasSkew) {
      const ratioLabel =
        bDur > 0 && aDur > 0 ? `${(Math.max(bDur, aDur) / Math.min(bDur, aDur)).toFixed(1)}x` : '∞';
      notices.push({
        code: 'duration_skew',
        title: 'Session duration skew',
        message: `Session durations differ by ${ratioLabel} (${formatDurationShort(bDur)} vs ${formatDurationShort(aDur)}).`,
        beforeValue: formatDurationShort(bDur),
        afterValue: formatDurationShort(aDur),
      });
    }
  }

  if (
    before.privacy.storageRead !== after.privacy.storageRead ||
    before.privacy.networkBodies !== after.privacy.networkBodies
  ) {
    notices.push({
      code: 'permissions_mismatch',
      title: 'Privacy permissions differ',
      message: 'Runtime privacy permissions differed between sessions, so span masking may differ.',
      beforeValue: `storageRead=${String(before.privacy.storageRead)}, networkBodies=${String(before.privacy.networkBodies)}`,
      afterValue: `storageRead=${String(after.privacy.storageRead)}, networkBodies=${String(after.privacy.networkBodies)}`,
    });
  }

  if (before.status !== 'complete' || after.status !== 'complete') {
    notices.push({
      code: 'session_incomplete',
      title: 'Incomplete session recording',
      message: `Session completion status differs or is incomplete (${before.status} vs ${after.status}).`,
      beforeValue: before.status,
      afterValue: after.status,
    });
  }

  const comparable = reasons.length === 0;
  return {
    comparable,
    statusLabel: comparable ? COMPARABLE_LABEL : NOT_COMPARABLE,
    reasons,
    notices,
  };
}

/**
 * Evaluates header-level comparability between two recorded sessions, returning `"Not comparable"`
 * with every mismatching reason rather than short-circuiting on the first difference.
 */
export function checkSessionHeaderComparability(
  before: RecordedSessionHeader,
  after: RecordedSessionHeader,
): SessionComparability {
  return evaluateHeaderComparability(before, after);
}

/**
 * Evaluates full-session comparability (all header checks plus truncation and duration-skew notices).
 */
export function checkSessionComparability(
  before: RecordedSessionV1,
  after: RecordedSessionV1,
): SessionComparability {
  const result = evaluateHeaderComparability(before.header, after.header, {
    beforeMs: deriveSessionDurationMs(before),
    afterMs: deriveSessionDurationMs(after),
  });

  const beforeBoundTruncations = before.truncations.filter((t) => t.reason !== 'late_spans_dropped');
  const afterBoundTruncations = after.truncations.filter((t) => t.reason !== 'late_spans_dropped');
  if (beforeBoundTruncations.length > 0 || afterBoundTruncations.length > 0) {
    result.notices.push({
      code: 'data_truncated',
      title: 'Capture bounds truncated data',
      message: 'At least one session hit a capture bound and truncated records.',
      beforeValue:
        beforeBoundTruncations.length > 0 ? `${beforeBoundTruncations.length} marker(s)` : 'complete',
      afterValue: afterBoundTruncations.length > 0 ? `${afterBoundTruncations.length} marker(s)` : 'complete',
    });
  }

  return result;
}
