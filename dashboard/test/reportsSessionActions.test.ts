import { describe, expect, it } from 'vitest';
import { ReportsMutationError, parseExportFilename } from '../src/reports/lib/api.ts';
import {
  INITIAL_SESSION_ACTION_STATE,
  checkImportFile,
  describeActionError,
  describeImportError,
  modeForSession,
  renameDraftTitle,
  sessionActionReducer,
  type SessionActionEvent,
  type SessionActionState,
} from '../src/reports/lib/sessionActions.ts';

function run(events: SessionActionEvent[], start: SessionActionState = INITIAL_SESSION_ACTION_STATE) {
  return events.reduce(sessionActionReducer, start);
}

describe('Delete confirm flow', () => {
  it('asks first, and Cancel returns to idle without a write', () => {
    const asked = run([{ type: 'request-delete', sessionId: 's1' }]);
    expect(asked.mode).toEqual({ kind: 'confirm-delete', sessionId: 's1' });
    expect(run([{ type: 'cancel' }], asked).mode).toEqual({ kind: 'idle' });
  });

  it('ignores new requests while a write is pending, so a double click sends one request', () => {
    const pending = run([
      { type: 'request-delete', sessionId: 's1' },
      { type: 'start', sessionId: 's1', action: 'delete' },
    ]);
    expect(run([{ type: 'start', sessionId: 's1', action: 'delete' }], pending)).toBe(pending);
    expect(run([{ type: 'cancel' }], pending)).toBe(pending);
    expect(run([{ type: 'request-delete', sessionId: 's2' }], pending)).toBe(pending);
  });

  it('binds outcomes to their session and hides another session’s flow', () => {
    const failed = run([
      { type: 'start', sessionId: 's1', action: 'delete' },
      { type: 'failed', sessionId: 's1', text: 'nope' },
    ]);
    expect(failed.mode).toEqual({ kind: 'idle' });
    expect(failed.message).toEqual({ sessionId: 's1', tone: 'error', text: 'nope' });
    const confirming = run([{ type: 'request-delete', sessionId: 's1' }]);
    expect(modeForSession(confirming.mode, 's2')).toEqual({ kind: 'idle' });
    expect(modeForSession(confirming.mode, 's1')).toEqual(confirming.mode);
  });
});

describe('Rename flow', () => {
  it('validates the draft before going pending', () => {
    const editing = run([
      { type: 'start-rename', sessionId: 's1', title: 'Old' },
      { type: 'edit-draft', draft: '  ' },
      { type: 'submit-rename' },
    ]);
    expect(editing.mode).toEqual({
      kind: 'renaming',
      sessionId: 's1',
      draft: '  ',
      error: 'Enter a name for the session.',
    });
    const typing = run([{ type: 'edit-draft', draft: 'New name' }], editing);
    expect(typing.mode).toMatchObject({ draft: 'New name', error: null });
    expect(run([{ type: 'submit-rename' }], typing).mode).toEqual({
      kind: 'pending',
      sessionId: 's1',
      action: 'rename',
    });
    expect(renameDraftTitle('  New name ')).toBe('New name');
    expect(renameDraftTitle('')).toBeNull();
  });
});

describe('Import checks', () => {
  const max = 1024;

  it('rejects empty, oversized, unreadable, non-JSON and non-session files with plain reasons', () => {
    expect(checkImportFile({ name: 'a.json', size: 0 }, null, max)).toEqual({
      ok: false,
      error: '"a.json" is empty. Pick a session file exported from Lionscope Reports.',
    });
    expect(checkImportFile({ name: 'big.json', size: 4096 }, null, max)).toEqual({
      ok: false,
      error: '"big.json" is 4.0 KiB; a session file can be at most 1.0 KiB.',
    });
    expect(checkImportFile({ name: 'x.json', size: 10 }, null, max)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/could not be read/),
    }); // prettier-ignore
    expect(checkImportFile({ name: 'notes.txt', size: 5 }, 'hello', max)).toEqual({
      ok: false,
      error: '"notes.txt" is not JSON. Pick a .lionscope-session.json file exported from Lionscope Reports.',
    });
    expect(checkImportFile({ name: 'list.json', size: 2 }, '[]', max)).toEqual({
      ok: false,
      error: '"list.json" is JSON but not a Lionscope session export: it has no session header.',
    });
    expect(checkImportFile({ name: 'ok.json', size: 13 }, '{"header":{}}', max)).toEqual({
      ok: true,
      text: '{"header":{}}',
    });
  });

  it('explains server refusals and keeps the validator detail', () => {
    expect(describeImportError('s.json', new ReportsMutationError(422, 'header.app: expected object'))).toBe(
      'Could not import "s.json": it is not a valid Lionscope session (header.app: expected object).',
    );
    expect(describeImportError('s.json', new ReportsMutationError(413, 'too big'))).toBe(
      'Could not import "s.json": it is larger than a session file may be.',
    );
    expect(describeImportError('s.json', new ReportsMutationError(409, 'Reports store limit reached.'))).toBe(
      'Could not import "s.json": Reports store limit reached.',
    );
    expect(describeImportError('s.json', new ReportsMutationError(400, 'Invalid JSON'))).toMatch(
      /could not read it as JSON/,
    );
    expect(describeImportError('s.json', new TypeError('Failed to fetch'))).toBe(
      'Could not import "s.json": the Lionscope server did not answer.',
    );
  });
});

describe('Action errors and export names', () => {
  it('describes refusals in plain words', () => {
    expect(describeActionError('delete', new ReportsMutationError(409, 'busy'))).toBe(
      'Could not delete this session: it is still recording. Stop profiling first, then try again.',
    );
    expect(describeActionError('rename', new ReportsMutationError(404, 'gone'))).toMatch(
      /no longer in the store/,
    );
    expect(describeActionError('export', new TypeError('Failed to fetch'))).toMatch(/did not answer/);
  });

  it('keeps only a safe server file name', () => {
    expect(parseExportFilename('attachment; filename="Lantern.lionscope-session.json"')).toBe(
      'Lantern.lionscope-session.json',
    );
    expect(parseExportFilename('attachment; filename="../evil.sh"')).toBe('session.lionscope-session.json');
    expect(parseExportFilename(null)).toBe('session.lionscope-session.json');
  });
});
