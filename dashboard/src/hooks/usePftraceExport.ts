/**
 * Managed `.pftrace` export hook providing loading (`aria-busy`) and error (`role="alert"`)
 * feedback without buffering the potentially 128 MB trace bytes into JS memory (#90, F2).
 * Uses the server's stat-only `HEAD /api/system-trace/:id/export.pftrace` route to verify
 * availability before triggering the native browser download.
 */
import { useCallback, useState } from 'react';
import { isSafeExportUrl, triggerPftraceExport } from '../lib/perfettoTimeline.ts';

export interface PftraceExportState {
  readonly exporting: boolean;
  readonly error: string | null;
  readonly exportTrace: (url: string, captureId: string) => Promise<void>;
  readonly clearError: () => void;
}

export function usePftraceExport({
  resetKey = null,
  onExport,
}: {
  resetKey?: string | null;
  onExport?: (url: string, captureId: string) => void | Promise<void>;
} = {}): PftraceExportState {
  const [exporting, setExporting] = useState(false);
  const [errorState, setErrorState] = useState<{ key: string | null; message: string } | null>(null);

  const error = errorState && errorState.key === resetKey ? errorState.message : null;

  const exportTrace = useCallback(
    async (url: string, captureId: string) => {
      if (!isSafeExportUrl(url)) {
        setErrorState({ key: resetKey, message: 'Invalid export URL.' });
        return;
      }
      setExporting(true);
      setErrorState(null);
      try {
        if (onExport) {
          await onExport(url, captureId);
          return;
        }
        const res = await fetch(url, { method: 'HEAD' });
        if (!res.ok) {
          if (res.status === 404) {
            setErrorState({
              key: resetKey,
              message: 'Trace capture is no longer available on disk (it may have been evicted).',
            });
          } else {
            setErrorState({ key: resetKey, message: `Could not export trace (HTTP ${res.status}).` });
          }
          return;
        }
        triggerPftraceExport(url, captureId);
      } catch {
        setErrorState({
          key: resetKey,
          message: 'Could not reach the Lionscope server to export the trace.',
        });
      } finally {
        setExporting(false);
      }
    },
    [onExport, resetKey],
  );

  const clearError = useCallback(() => setErrorState(null), []);

  return { exporting, error, exportTrace, clearError };
}
