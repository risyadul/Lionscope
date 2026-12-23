import { isValidPackageName, isValidSerial } from '@lionscope/protocol';
import { redactFreeText } from '@lionscope/protocol/insights';
import { sanitizeSingleLine, type RecordedNetworkType } from '@lionscope/protocol/reports';
import { adbShell, type Adb } from '../adb/adb.ts';
import { isDebuggablePackage } from '../device/inspectLinks.ts';
import { errorMessage, log } from '../log.ts';

export const APP_METADATA_TIMEOUT_MS = 5000;
const MAX_VERSION_NAME_CHARS = 128;

/** Lines of a package's dumpsys section from which on text is app-controlled (permission names). */
const APP_TEXT_HEADERS = /^(?:declared|requested|install|runtime) permissions:/;

export interface AppMetadata {
  versionName: string | null;
  versionCode: number | null;
  debuggable: boolean | null;
  profileable: boolean | null;
}

export interface SessionStartMetadata extends AppMetadata {
  networkType: RecordedNetworkType | null;
}

export interface ProbeAppMetadataOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Extracts `versionName`, `versionCode`, and `debuggable` from `adb shell dumpsys package <packageName>`.
 *
 * Reuses `isDebuggablePackage` for flag parsing and bounds scanning to the package's own attribute
 * indent before any permission lists so app-controlled strings cannot spoof metadata. Returns `null`
 * for any field that is absent or invalid (never coerces missing `flags` to `false`).
 */
export function parsePackageMetadata(output: string, packageName: string): AppMetadata {
  if (packageName.length === 0) {
    return { versionName: null, versionCode: null, debuggable: null, profileable: null };
  }
  const lines = output.split('\n');
  const start = lines.findIndex((line) => line.trim().startsWith(`Package [${packageName}]`));
  if (start === -1) {
    return { versionName: null, versionCode: null, debuggable: null, profileable: null };
  }

  const sectionIndent = lines[start]?.search(/\S/) ?? 0;
  let attributeIndent: number | null = null;
  let versionName: string | null = null;
  let versionCode: number | null = null;
  let profileable: boolean | null = null;
  let hasFlagsLine = false;

  for (const line of lines.slice(start + 1)) {
    const text = line.trim();
    if (text === '') continue;
    const indent = line.search(/\S/);
    if (indent <= sectionIndent) break;
    attributeIndent ??= indent;
    if (indent !== attributeIndent) continue;
    if (APP_TEXT_HEADERS.test(text)) break;

    if (versionCode === null) {
      const codeMatch = /^versionCode=(\d+)(?:\s|$)/.exec(text);
      if (codeMatch?.[1]) {
        const parsed = Number(codeMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          versionCode = parsed;
        }
      }
    }

    if (versionName === null) {
      const nameMatch = /^versionName=(.*)$/.exec(text);
      if (nameMatch) {
        const raw = (nameMatch[1] ?? '').trim();
        if (raw !== '' && raw !== 'null') {
          const cleaned = sanitizeSingleLine(redactFreeText(raw), MAX_VERSION_NAME_CHARS);
          if (cleaned.length > 0) {
            versionName = cleaned;
          }
        }
      }
    }

    const flags = /^(?:pkgFlags|privateFlags|flags)=\[(.*)\]$/.exec(text);
    if (flags) profileable = profileable === true || flags[1]!.split(/\s+/).includes('PROFILEABLE_BY_SHELL');
    if (/^(?:pkgFlags|flags)=\[(.*)\]$/.test(text)) {
      hasFlagsLine = true;
    }
  }

  const debuggable = hasFlagsLine ? isDebuggablePackage(output, packageName) : null;
  return { versionName, versionCode, debuggable, profileable };
}

function extractNetworkAgentBlocks(output: string): string[] {
  const lines = output.split(/\r?\n/);
  const currentIdx = lines.findIndex((line) => line.trim() === 'Current Networks:');
  const startIdx = currentIdx >= 0 ? currentIdx + 1 : 0;
  const sectionIndent = currentIdx >= 0 ? (lines[currentIdx]?.search(/\S/) ?? 0) : -1;

  const blocks: string[] = [];
  let currentLines: string[] | null = null;
  let blockIndent = -1;

  const flush = () => {
    if (currentLines !== null && currentLines.length > 0) {
      blocks.push(currentLines.join('\n'));
    }
    currentLines = null;
    blockIndent = -1;
  };

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === '') {
      if (currentLines !== null) {
        flush();
      }
      continue;
    }
    const indent = line.search(/\S/);

    if (trimmed.startsWith('NetworkAgentInfo')) {
      flush();
      currentLines = [line];
      blockIndent = indent;
      continue;
    }

    if (currentLines !== null) {
      if (indent > blockIndent) {
        currentLines.push(line);
        continue;
      }
      flush();
    }

    if (currentIdx >= 0 && indent <= sectionIndent && !trimmed.startsWith('}')) {
      break;
    }
  }
  flush();
  return blocks;
}

function classifyTransportList(rawTransports: string): RecordedNetworkType | null {
  const parts = rawTransports
    .toUpperCase()
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const hasWifi = parts.includes('WIFI');
  const hasCellular = parts.includes('CELLULAR');
  if (hasWifi && !hasCellular) return 'wifi';
  if (hasCellular && !hasWifi) return 'cellular';
  return null;
}

/**
 * Parses `adb shell dumpsys connectivity` to determine the active default network transport
 * (`wifi`, `cellular`, or `none`). Returns `null` when unavailable, unrecognized, or ambiguous
 * (such as Ethernet, Bluetooth, VPN-only, or dual `WIFI|CELLULAR`), never guessing.
 */
export function parseConnectivityNetworkType(output: string): RecordedNetworkType | null {
  const activeMatch = /^\s*Active default network:\s*(.+?)\s*$/m.exec(output);
  if (!activeMatch?.[1]) return null;

  const activeValue = activeMatch[1].trim();
  if (/^(?:none|null)$/i.test(activeValue)) return 'none';
  if (!/^\d+$/.test(activeValue)) return null;
  const netId = activeValue;

  const idPattern = new RegExp(`(?:\\bnetwork\\{${netId}\\}|-\\s*${netId}\\])`);
  const blocks = extractNetworkAgentBlocks(output);
  const matchedBlock = blocks.find((block) => idPattern.test(block));
  if (!matchedBlock) return null;

  const transportsMatch = /\bTransports:\s*([A-Za-z0-9_|]+)/i.exec(matchedBlock);
  if (transportsMatch?.[1]) {
    return classifyTransportList(transportsMatch[1]);
  }

  const infoTypeMatch = /\btype:\s*([A-Za-z0-9_]+)/i.exec(matchedBlock);
  const niMatch = /\bni\{([A-Za-z0-9_]+)(?:\[|\s|\})/i.exec(matchedBlock);
  const legacyType = (infoTypeMatch?.[1] ?? niMatch?.[1] ?? '').toUpperCase();
  if (legacyType === 'WIFI') return 'wifi';
  if (legacyType === 'MOBILE') return 'cellular';
  return null;
}

/**
 * Probes `dumpsys package <packageName>` and `dumpsys connectivity` for the target device/app.
 * Each probe fails independently: adb errors or timeouts are logged and yield `null` fields.
 */
export async function probeAppMetadata(
  adb: Adb,
  serial: string,
  packageName: string,
  options: ProbeAppMetadataOptions = {},
): Promise<SessionStartMetadata> {
  if (!isValidSerial(serial) || !isValidPackageName(packageName)) {
    return { versionName: null, versionCode: null, debuggable: null, profileable: null, networkType: null };
  }

  const execOpts = {
    timeoutMs: options.timeoutMs ?? APP_METADATA_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const [pkgMeta, networkType] = await Promise.all([
    adbShell(adb, serial, `dumpsys package ${packageName}`, execOpts)
      .then((output) => parsePackageMetadata(output, packageName))
      .catch((error: unknown) => {
        if (!options.signal?.aborted) {
          log.warn(`[${serial} ${packageName}] app metadata probe failed: ${errorMessage(error)}`);
        }
        return { versionName: null, versionCode: null, debuggable: null, profileable: null };
      }),
    adbShell(adb, serial, 'dumpsys connectivity', execOpts)
      .then((output) => parseConnectivityNetworkType(output))
      .catch((error: unknown) => {
        if (!options.signal?.aborted) {
          log.warn(`[${serial} ${packageName}] connectivity probe failed: ${errorMessage(error)}`);
        }
        return null;
      }),
  ]);

  return {
    ...pkgMeta,
    networkType,
  };
}
