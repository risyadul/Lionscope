import { useState, type FormEvent } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import {
  MAX_REPORT_NOTES_CHARS,
  MAX_REPORT_TAG_CHARS,
  MAX_REPORT_TAGS,
  MAX_REPORT_TITLE_CHARS,
  type ReportMetadataPatch,
} from '@lionscope/protocol/report';
import styles from './ReportWorkspace.module.css';

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim().slice(0, MAX_REPORT_TAG_CHARS);
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_REPORT_TAGS) break;
  }
  return out;
}

export interface ReportMetadataDialogProps {
  open: boolean;
  mode: 'save' | 'edit';
  initialTitle: string;
  initialNotes: string;
  initialTags: readonly string[];
  busy: boolean;
  error: string | null;
  portalContainer: HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (patch: ReportMetadataPatch) => void | Promise<void>;
}

/** Base UI Dialog for saving a live snapshot or editing a saved report's title, notes, and tags. */
export function ReportMetadataDialog({
  open,
  mode,
  initialTitle,
  initialNotes,
  initialTags,
  busy,
  error,
  portalContainer,
  onOpenChange,
  onSubmit,
}: ReportMetadataDialogProps) {
  const [title, setTitle] = useState(initialTitle);
  const [notes, setNotes] = useState(initialNotes);
  const [tagsText, setTagsText] = useState(initialTags.join(', '));
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (mode === 'edit' && trimmedTitle.length === 0) {
      setValidationError('Title cannot be empty.');
      return;
    }
    setValidationError(null);
    const patch: ReportMetadataPatch = {
      ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
      notes,
      tags: parseTagsInput(tagsText),
    };
    void onSubmit(patch);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={portalContainer}>
        <Dialog.Backdrop className={styles.dialogBackdrop} />
        <Dialog.Popup className={styles.dialogPopup}>
          <Dialog.Title className={styles.dialogTitle}>
            {mode === 'save' ? 'Save Profiling Report Snapshot' : 'Edit Report Details'}
          </Dialog.Title>
          <Dialog.Description className={styles.dialogDesc}>
            {mode === 'save'
              ? 'Saves a self-contained JSON snapshot to ~/.lionscope/reports/ without raw logcat or HTTP bodies.'
              : 'Update the report title, notes, or comma-separated tags stored on disk.'}
          </Dialog.Description>

          <form onSubmit={handleSubmit} className={styles.fieldGroup}>
            <div className={styles.fieldGroup}>
              <label htmlFor="report-meta-title" className={styles.fieldLabel}>
                Title
              </label>
              <input
                id="report-meta-title"
                type="text"
                className={styles.textInput}
                maxLength={MAX_REPORT_TITLE_CHARS}
                placeholder="e.g. Checkout & Feed baseline"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={busy}
                autoFocus
              />
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor="report-meta-notes" className={styles.fieldLabel}>
                Notes
              </label>
              <textarea
                id="report-meta-notes"
                className={styles.textArea}
                maxLength={MAX_REPORT_NOTES_CHARS}
                placeholder="Build flags, scenario steps, or hypothesis…"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={busy}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor="report-meta-tags" className={styles.fieldLabel}>
                Tags (comma-separated)
              </label>
              <input
                id="report-meta-tags"
                type="text"
                className={styles.textInput}
                placeholder="baseline, checkout, api35"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                disabled={busy}
              />
            </div>

            {(validationError || error) && (
              <div className={`${styles.noticeStrip} ${styles.noticeError}`} role="alert">
                {validationError ?? error}
              </div>
            )}

            <div className={styles.dialogActions}>
              <Dialog.Close className={styles.btn} disabled={busy}>
                Cancel
              </Dialog.Close>
              <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy}>
                {busy
                  ? mode === 'save'
                    ? 'Saving…'
                    : 'Updating…'
                  : mode === 'save'
                    ? 'Save Snapshot'
                    : 'Save Changes'}
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface DeleteReportDialogProps {
  open: boolean;
  reportTitle: string;
  busy: boolean;
  error: string | null;
  portalContainer: HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
}

/** Base UI Dialog confirming permanent deletion of a persisted report snapshot. */
export function DeleteReportDialog({
  open,
  reportTitle,
  busy,
  error,
  portalContainer,
  onOpenChange,
  onConfirm,
}: DeleteReportDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={portalContainer}>
        <Dialog.Backdrop className={styles.dialogBackdrop} />
        <Dialog.Popup className={styles.dialogPopup}>
          <Dialog.Title className={styles.dialogTitle}>Delete Saved Report?</Dialog.Title>
          <Dialog.Description className={styles.dialogDesc}>
            This permanently deletes <strong>{reportTitle}</strong> from local report storage. Export the JSON
            first if you want to keep a copy.
          </Dialog.Description>
          {error && (
            <div className={`${styles.noticeStrip} ${styles.noticeError}`} role="alert">
              {error}
            </div>
          )}
          <div className={styles.dialogActions}>
            <Dialog.Close className={styles.btn} disabled={busy}>
              Cancel
            </Dialog.Close>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={busy}
              onClick={() => void onConfirm()}
            >
              {busy ? 'Deleting…' : 'Delete Report'}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
