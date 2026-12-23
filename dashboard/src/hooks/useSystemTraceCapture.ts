/**
 * On-demand Perfetto system trace capture controller shared by Performance and Visit Summary.
 * Fires zero unsolicited requests on mount; all calls run strictly on explicit user actions.
 */
import { useCallback, useState } from 'react';

export type SystemTraceCapturePhase = 'idle' | 'starting' | 'recording' | 'stopping' | 'downloading';

export interface SystemTraceCaptureControl {
  readonly phase: SystemTraceCapturePhase;
  readonly error: string | null;
  readonly needsTraceProcessorConfirm: boolean;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly confirmTraceProcessorDownload: () => Promise<void>;
  readonly clearError: () => void;
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try {
    const parsed = (await res.json()) as unknown;
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON response.
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

function extractError(data: Record<string, unknown>, fallback: string): string {
  return typeof data.error === 'string' && data.error.trim().length > 0 ? data.error : fallback;
}

export function useSystemTraceCapture({ onCaptured }: { onCaptured: () => void }) {
  const [phase, setPhase] = useState<SystemTraceCapturePhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [needsTraceProcessorConfirm, setNeedsTraceProcessorConfirm] = useState(false);

  const start = useCallback(async (options: Record<string, unknown> = {}) => {
    setPhase('starting');
    setError(null);
    setNeedsTraceProcessorConfirm(false);
    try {
      const { ok, data } = await postJson('/api/system-trace/start', options);
      if (!ok) {
        setPhase('idle');
        setError(extractError(data, 'Could not start Perfetto capture.'));
        return;
      }
      setPhase('recording');
    } catch (err: unknown) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : 'Could not start Perfetto capture.');
    }
  }, []);

  const stop = useCallback(
    async (serial?: string) => {
      setPhase('stopping');
      setError(null);
      try {
        const { ok, data } = await postJson('/api/system-trace/stop', serial ? { serial } : {});
        setPhase('idle');
        if (!ok) {
          setError(extractError(data, 'Could not stop Perfetto capture.'));
          return;
        }
        const capture = data.capture as { parseStatus?: unknown } | undefined;
        if (capture?.parseStatus === 'trace_processor_unconfirmed') {
          setNeedsTraceProcessorConfirm(true);
        } else {
          setNeedsTraceProcessorConfirm(false);
        }
        onCaptured();
      } catch (err: unknown) {
        setPhase('idle');
        setError(err instanceof Error ? err.message : 'Could not stop Perfetto capture.');
      }
    },
    [onCaptured],
  );

  const confirmTraceProcessorDownload = useCallback(async () => {
    setPhase('downloading');
    setError(null);
    try {
      const { ok, data } = await postJson(
        '/api/system-trace/trace-processor/download',
        { confirm: true },
        { 'X-Lionscope-Settings': '1' },
      );
      setPhase('idle');
      if (!ok) {
        setError(extractError(data, 'Could not download trace_processor_shell.'));
        return;
      }
      setNeedsTraceProcessorConfirm(false);
      onCaptured();
    } catch (err: unknown) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : 'Could not download trace_processor_shell.');
    }
  }, [onCaptured]);

  const clearError = useCallback(() => setError(null), []);

  // A capture can finish at its duration cap or be stopped from a different dashboard.
  const syncRecording = (recording: boolean) => {
    if (phase === 'recording' && !recording) {
      setPhase('idle');
      onCaptured();
    } else if (phase === 'idle' && recording) setPhase('recording');
  };

  return {
    syncRecording,
    phase,
    error,
    needsTraceProcessorConfirm,
    start,
    stop,
    confirmTraceProcessorDownload,
    clearError,
  };
}
