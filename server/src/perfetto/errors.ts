import { PublicError } from '../errors.ts';

/** Typed Perfetto failure codes surfaced by HTTP endpoints and agent tools. */
export type PerfettoErrorCode =
  | 'android_cli_unavailable'
  | 'traced_disabled'
  | 'unsupported_api'
  | 'capture_in_progress'
  | 'no_active_capture'
  | 'capture_not_found'
  | 'trace_processor_unconfirmed'
  | 'trace_processor_unavailable'
  | 'trace_too_large'
  | 'capture_failed';

/** The exact command Lionscope advises when Android's `traced` service is off (never executed by Lionscope). */
export const TRACED_ENABLE_COMMAND = 'adb shell setprop persist.traced.enable 1';

/** A structured, user-facing Perfetto error with a stable machine-readable `code`. */
export class PerfettoError extends PublicError {
  override name = 'PerfettoError';

  constructor(
    readonly code: PerfettoErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export function tracedDisabledError(serial: string, serviceState: string | null): PerfettoError {
  const stateNote = serviceState ? ` (init.svc.traced=${serviceState})` : '';
  return new PerfettoError(
    'traced_disabled',
    `Perfetto tracing service (traced) is not running on ${serial}${stateNote}. Lionscope never sets persist.traced.enable automatically; enable it yourself with \`${TRACED_ENABLE_COMMAND}\` and retry.`,
    {
      serial,
      serviceState: serviceState ?? 'unknown',
      enableCommand: TRACED_ENABLE_COMMAND,
    },
  );
}

export function unsupportedApiError(apiLevel: number | null): PerfettoError {
  const label = apiLevel === null ? 'unknown API level' : `API ${apiLevel}`;
  return new PerfettoError(
    'unsupported_api',
    `Perfetto system trace capture requires Android 10 (API 29) or newer (device reported ${label}). Older devices use the SDK-only timeline.`,
    {
      apiLevel,
      minApiLevel: 29,
    },
  );
}
