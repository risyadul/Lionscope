/**
 * State and copy for the Sessions view actions: keep, rename, delete (with an in-page confirm), export and
 * import. Pure, so the confirm flows and every error message are unit tested without a browser.
 */
import { formatByteCount, ReportsMutationError } from './api.ts';
import { validateSessionTitle } from './sessionsModel.ts';

export type SessionActionKind = 'keep' | 'rename' | 'delete' | 'export';

export type SessionActionMode =
  | { kind: 'idle' }
  | { kind: 'confirm-delete'; sessionId: string }
  | { kind: 'renaming'; sessionId: string; draft: string; error: string | null }
  | { kind: 'pending'; sessionId: string; action: SessionActionKind };

export interface SessionActionMessage {
  sessionId: string;
  tone: 'success' | 'error';
  text: string;
}

export interface SessionActionState {
  mode: SessionActionMode;
  message: SessionActionMessage | null;
}

export type SessionActionEvent =
  | { type: 'request-delete'; sessionId: string }
  | { type: 'start-rename'; sessionId: string; title: string }
  | { type: 'edit-draft'; draft: string }
  | { type: 'submit-rename' }
  | { type: 'cancel' }
  | { type: 'start'; sessionId: string; action: SessionActionKind }
  | { type: 'succeeded'; sessionId: string; text: string }
  | { type: 'failed'; sessionId: string; text: string }
  | { type: 'dismiss-message' };

export const INITIAL_SESSION_ACTION_STATE: SessionActionState = Object.freeze({
  mode: Object.freeze({ kind: 'idle' }),
  message: null,
});

/**
 * Moves the Sessions action flow forward. A pending action ignores new requests, so a double click
 * cannot send a second write; outcomes stay bound to the session they started on.
 */
export function sessionActionReducer(
  state: SessionActionState,
  event: SessionActionEvent,
): SessionActionState {
  const busy = state.mode.kind === 'pending';
  switch (event.type) {
    case 'request-delete':
      if (busy) return state;
      return { mode: { kind: 'confirm-delete', sessionId: event.sessionId }, message: null };
    case 'start-rename':
      if (busy) return state;
      return {
        mode: { kind: 'renaming', sessionId: event.sessionId, draft: event.title, error: null },
        message: null,
      };
    case 'edit-draft':
      if (state.mode.kind !== 'renaming') return state;
      return { ...state, mode: { ...state.mode, draft: event.draft, error: null } };
    case 'submit-rename': {
      if (state.mode.kind !== 'renaming') return state;
      const checked = validateSessionTitle(state.mode.draft);
      if (!checked.ok) return { ...state, mode: { ...state.mode, error: checked.error } };
      return { ...state, mode: { kind: 'pending', sessionId: state.mode.sessionId, action: 'rename' } };
    }
    case 'cancel':
      if (busy) return state;
      return { ...state, mode: { kind: 'idle' } };
    case 'start':
      if (busy) return state;
      return { mode: { kind: 'pending', sessionId: event.sessionId, action: event.action }, message: null };
    case 'succeeded':
      return {
        mode: { kind: 'idle' },
        message: { sessionId: event.sessionId, tone: 'success', text: event.text },
      };
    case 'failed':
      return {
        mode: { kind: 'idle' },
        message: { sessionId: event.sessionId, tone: 'error', text: event.text },
      };
    case 'dismiss-message':
      return { ...state, message: null };
    default:
      return state;
  }
}

/** The mode as seen by one session's panel: another session's flow reads as idle. */
export function modeForSession(mode: SessionActionMode, sessionId: string | null): SessionActionMode {
  if (mode.kind === 'idle' || sessionId === null) return { kind: 'idle' };
  return mode.sessionId === sessionId ? mode : { kind: 'idle' };
}

/** The validated title a pending rename should send, read from the draft before submission. */
export function renameDraftTitle(draft: string): string | null {
  const checked = validateSessionTitle(draft);
  return checked.ok ? checked.title : null;
}

function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError;
}

/** Plain-language explanation of a failed keep, rename, delete or export. */
export function describeActionError(action: SessionActionKind, error: unknown): string {
  const verb =
    action === 'keep'
      ? 'change whether this session is kept'
      : action === 'rename'
        ? 'rename this session'
        : action === 'delete'
          ? 'delete this session'
          : 'export this session';
  if (isNetworkFailure(error)) {
    return `Could not ${verb}: the Lionscope server did not answer. Check that it is still running.`;
  }
  if (error instanceof ReportsMutationError) {
    if (error.status === 409) {
      return `Could not ${verb}: it is still recording. Stop profiling first, then try again.`;
    }
    if (error.status === 404) {
      return `Could not ${verb}: it is no longer in the store. The list has been refreshed.`;
    }
    if (error.status === 413) {
      return `Could not ${verb}: the file is larger than the export limit.`;
    }
    return `Could not ${verb}: ${error.message}`;
  }
  return `Could not ${verb}: ${error instanceof Error ? error.message : 'unknown error'}.`;
}

export type ImportCheck = { ok: true; text: string } | { ok: false; error: string };

export interface ImportFileFacts {
  name: string;
  size: number;
}

/**
 * Checks a picked file before upload: present, within the per-session size limit, JSON, and shaped like a
 * session export. The server still validates every record; this only gives early, clear errors.
 */
export function checkImportFile(file: ImportFileFacts, text: string | null, maxBytes: number): ImportCheck {
  if (file.size === 0 || text === '') {
    return {
      ok: false,
      error: `"${file.name}" is empty. Pick a session file exported from Lionscope Reports.`,
    };
  }
  if (file.size > maxBytes) {
    return {
      ok: false,
      error: `"${file.name}" is ${formatByteCount(file.size)}; a session file can be at most ${formatByteCount(maxBytes)}.`,
    };
  }
  if (text === null) {
    return { ok: false, error: `"${file.name}" could not be read. Try picking it again.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: `"${file.name}" is not JSON. Pick a .lionscope-session.json file exported from Lionscope Reports.`,
    };
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !('header' in parsed) ||
    typeof parsed.header !== 'object' ||
    parsed.header === null
  ) {
    return {
      ok: false,
      error: `"${file.name}" is JSON but not a Lionscope session export: it has no session header.`,
    };
  }
  return { ok: true, text };
}

/** Plain-language explanation of a refused import, keeping the validator's detail for the user. */
export function describeImportError(fileName: string, error: unknown): string {
  if (isNetworkFailure(error)) {
    return `Could not import "${fileName}": the Lionscope server did not answer.`;
  }
  if (error instanceof ReportsMutationError) {
    switch (error.status) {
      case 400:
        return `Could not import "${fileName}": the server could not read it as JSON (${error.message}).`;
      case 409:
        return `Could not import "${fileName}": ${error.message}`;
      case 413:
        return `Could not import "${fileName}": it is larger than a session file may be.`;
      case 422:
        return `Could not import "${fileName}": it is not a valid Lionscope session (${error.message}).`;
      default:
        return `Could not import "${fileName}": ${error.message}`;
    }
  }
  return `Could not import "${fileName}": ${error instanceof Error ? error.message : 'unknown error'}.`;
}
