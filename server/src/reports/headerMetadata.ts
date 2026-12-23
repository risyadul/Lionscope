import { randomBytes } from 'node:crypto';
import {
  STALL_THRESHOLDS_MS,
  isValidPackageName,
  type EmulatorRenderer,
  type SdkOptions,
} from '@lionscope/protocol';
import { redactFreeText } from '@lionscope/protocol/insights';
import {
  MAX_SESSION_TITLE_CHARS,
  RECORDED_SESSION_SCHEMA_VERSION,
  sanitizeSingleLine,
  type RecordedAppInfo,
  type RecordedDeviceInfo,
  type RecordedNetworkInfo,
  type RecordedNetworkType,
  type RecordedPrivacyInfo,
  type RecordedSessionHeader,
} from '@lionscope/protocol/reports';
import { clamp, round2 } from './recordBuilders.ts';

const STALL_THRESHOLD_SET = new Set<number>(STALL_THRESHOLDS_MS);
const MAX_VERSION_NAME_CHARS = 128;
const MAX_SDK_VERSION_CHARS = 64;
const MAX_DEVICE_MODEL_CHARS = 128;

export interface SessionRecorderMetadataInput {
  title?: string;
  app: {
    packageName: string;
    versionName?: string | null;
    versionCode?: number | null;
    debuggable?: boolean | null;
    sdkVersion?: string | null;
    sdkOptions?: SdkOptions | null;
  };
  device?: {
    model?: string | null;
    apiLevel?: number | null;
    emulator?: boolean;
    renderer?: EmulatorRenderer | null;
    refreshRateHz?: number | null;
    cores?: number | null;
  };
  network?: {
    type?: RecordedNetworkType | null;
    mocksActive?: boolean;
  };
}

export interface SessionRecorderMetadataPatch {
  linkedTraceIds?: string[];
  title?: string;
  app?: Partial<RecordedAppInfo>;
  device?: Partial<RecordedDeviceInfo>;
  network?: Partial<RecordedNetworkInfo>;
}

/** Generates a filename-safe lowercase session ID matching `RECORDED_SESSION_ID_PATTERN`. */
export function generateRecordedSessionId(nowMs: number = Date.now()): string {
  const epochPart = Math.max(0, Math.floor(nowMs)).toString(36);
  const randPart = randomBytes(4).toString('hex');
  return `ses_${epochPart}_${randPart}`.slice(0, 64);
}

function sanitizeNullableText(value: string | null | undefined, maxChars: number): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = sanitizeSingleLine(redactFreeText(value), maxChars);
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeSdkOptions(opts: SdkOptions | null | undefined): SdkOptions | null {
  if (!opts) return null;
  if (!STALL_THRESHOLD_SET.has(opts.stallThresholdMs)) return null;
  return {
    stallThresholdMs: opts.stallThresholdMs,
    strictMode: Boolean(opts.strictMode),
    inflateTracking: Boolean(opts.inflateTracking),
    rxTracking: Boolean(opts.rxTracking),
    savedStateTracking: opts.savedStateTracking ?? true,
  };
}

function sanitizeTitle(title: string | undefined, packageName: string): string {
  const candidate = title ?? `${packageName} session`;
  return sanitizeSingleLine(redactFreeText(candidate), MAX_SESSION_TITLE_CHARS, 'Profiling session');
}

/**
 * Re-applies the recorder's write-time free-text redaction to a header's text fields (`title`,
 * `app.versionName`, `app.sdkVersion`, `device.model`), for headers that did not come from this recorder
 * (imports). It masks credentials only: values of sensitive `name=value` pairs (also in URL queries and
 * fragments), URL userinfo, and `Bearer` / `Basic` / `Token` credentials. Unlike label redaction it keeps URL paths,
 * other query values and fragments.
 */
export function redactHeaderFreeText(header: RecordedSessionHeader): RecordedSessionHeader {
  return {
    ...header,
    title: sanitizeTitle(header.title, header.app.packageName),
    app: {
      ...header.app,
      versionName: sanitizeNullableText(header.app.versionName, MAX_VERSION_NAME_CHARS),
      sdkVersion: sanitizeNullableText(header.app.sdkVersion, MAX_SDK_VERSION_CHARS),
    },
    device: { ...header.device, model: sanitizeNullableText(header.device.model, MAX_DEVICE_MODEL_CHARS) },
  };
}

export function buildInitialHeader(
  id: string,
  startedAt: number,
  input: SessionRecorderMetadataInput,
  privacy: RecordedPrivacyInfo,
): RecordedSessionHeader {
  const pkg = isValidPackageName(input.app.packageName) ? input.app.packageName : 'unknown.app';
  const safeStartedAt = Math.max(1, Math.floor(startedAt));
  const versionCode =
    input.app.versionCode !== null &&
    input.app.versionCode !== undefined &&
    Number.isSafeInteger(input.app.versionCode) &&
    input.app.versionCode >= 0
      ? input.app.versionCode
      : null;
  const apiLevel =
    input.device?.apiLevel !== null &&
    input.device?.apiLevel !== undefined &&
    Number.isSafeInteger(input.device.apiLevel) &&
    input.device.apiLevel >= 1 &&
    input.device.apiLevel <= 1000
      ? input.device.apiLevel
      : null;
  const refreshRateHz =
    input.device?.refreshRateHz !== null &&
    input.device?.refreshRateHz !== undefined &&
    Number.isFinite(input.device.refreshRateHz) &&
    input.device.refreshRateHz >= 1 &&
    input.device.refreshRateHz <= 1000
      ? round2(input.device.refreshRateHz)
      : null;
  const cores =
    input.device?.cores !== null &&
    input.device?.cores !== undefined &&
    Number.isSafeInteger(input.device.cores) &&
    input.device.cores >= 1 &&
    input.device.cores <= 1024
      ? input.device.cores
      : null;

  return {
    type: 'header',
    id,
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: safeStartedAt,
    endedAt: null,
    status: 'recording',
    title: sanitizeTitle(input.title, pkg),
    kept: false,
    app: {
      packageName: pkg,
      versionName: sanitizeNullableText(input.app.versionName, MAX_VERSION_NAME_CHARS),
      versionCode,
      debuggable: input.app.debuggable ?? null,
      sdkVersion: sanitizeNullableText(input.app.sdkVersion, MAX_SDK_VERSION_CHARS),
      sdkOptions: normalizeSdkOptions(input.app.sdkOptions),
    },
    device: {
      model: sanitizeNullableText(input.device?.model, MAX_DEVICE_MODEL_CHARS),
      apiLevel,
      emulator: Boolean(input.device?.emulator),
      renderer: input.device?.renderer ?? null,
      refreshRateHz,
      cores,
    },
    network: {
      type: input.network?.type ?? null,
      mocksActive: Boolean(input.network?.mocksActive),
    },
    privacy: {
      storageRead: Boolean(privacy.storageRead),
      networkBodies: Boolean(privacy.networkBodies),
    },
  };
}

export function patchHeaderMetadata(
  current: RecordedSessionHeader,
  patch: SessionRecorderMetadataPatch,
): RecordedSessionHeader {
  const nextApp: RecordedAppInfo = {
    ...current.app,
    ...(patch.app?.versionName !== undefined
      ? { versionName: sanitizeNullableText(patch.app.versionName, MAX_VERSION_NAME_CHARS) }
      : {}),
    ...(patch.app?.versionCode !== undefined
      ? {
          versionCode:
            patch.app.versionCode !== null &&
            Number.isSafeInteger(patch.app.versionCode) &&
            patch.app.versionCode >= 0
              ? patch.app.versionCode
              : null,
        }
      : {}),
    ...(patch.app?.debuggable !== undefined ? { debuggable: patch.app.debuggable } : {}),
    ...(patch.app?.sdkVersion !== undefined
      ? { sdkVersion: sanitizeNullableText(patch.app.sdkVersion, MAX_SDK_VERSION_CHARS) }
      : {}),
    ...(patch.app?.sdkOptions !== undefined ? { sdkOptions: normalizeSdkOptions(patch.app.sdkOptions) } : {}),
  };

  const nextDevice: RecordedDeviceInfo = {
    ...current.device,
    ...(patch.device?.model !== undefined
      ? { model: sanitizeNullableText(patch.device.model, MAX_DEVICE_MODEL_CHARS) }
      : {}),
    ...(patch.device?.apiLevel !== undefined
      ? {
          apiLevel:
            patch.device.apiLevel !== null &&
            Number.isSafeInteger(patch.device.apiLevel) &&
            patch.device.apiLevel >= 1 &&
            patch.device.apiLevel <= 1000
              ? patch.device.apiLevel
              : null,
        }
      : {}),
    ...(patch.device?.emulator !== undefined ? { emulator: Boolean(patch.device.emulator) } : {}),
    ...(patch.device?.renderer !== undefined ? { renderer: patch.device.renderer } : {}),
    ...(patch.device?.refreshRateHz !== undefined
      ? {
          refreshRateHz:
            patch.device.refreshRateHz !== null &&
            Number.isFinite(patch.device.refreshRateHz) &&
            patch.device.refreshRateHz >= 1 &&
            patch.device.refreshRateHz <= 1000
              ? clamp(round2(patch.device.refreshRateHz), 1, 1000)
              : null,
        }
      : {}),
    ...(patch.device?.cores !== undefined
      ? {
          cores:
            patch.device.cores !== null &&
            Number.isSafeInteger(patch.device.cores) &&
            patch.device.cores >= 1 &&
            patch.device.cores <= 1024
              ? patch.device.cores
              : null,
        }
      : {}),
  };

  const nextNetwork: RecordedNetworkInfo = {
    ...current.network,
    ...(patch.network?.type !== undefined ? { type: patch.network.type } : {}),
    ...(patch.network?.mocksActive !== undefined ? { mocksActive: Boolean(patch.network.mocksActive) } : {}),
  };

  const nextTitle =
    patch.title !== undefined ? sanitizeTitle(patch.title, current.app.packageName) : current.title;
  return {
    ...current,
    title: nextTitle,
    ...(patch.linkedTraceIds ? { linkedTraceIds: patch.linkedTraceIds } : {}),
    app: nextApp,
    device: nextDevice,
    network: nextNetwork,
  };
}
