import { ShieldCheck } from 'lucide-react';
import type { z } from 'zod';
import type { crashSchema } from './api.ts';
export function Crashes({ data, error }: { data?: z.infer<typeof crashSchema>; error?: string }) {
  if (error) return <p role="alert">{error}</p>;
  if (!data?.crashes) return <p role="status">Loading crashes…</p>;
  return (
    <div className="perf-list">
      {!data.count && (
        <div className="perf-empty">
          <ShieldCheck aria-hidden />
          No crashes recorded
        </div>
      )}
      {data.crashes
        .slice()
        .reverse()
        .map((c) => (
          <article className="perf-card" key={[c.ts, c.pid, c.tid, c.kind].join(':')}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="perf-badge">{c.kind === 'java' ? 'Java / Kotlin' : 'Native'}</span>
              <time>{new Date(c.ts).toLocaleString()}</time>
            </div>
            <strong className="text-slow-text">{c.exception ?? 'Fatal error'}</strong>
            <code>
              {c.process} · PID {c.pid} · {c.thread ?? c.tid}
            </code>
            {c.message && <p>{c.message}</p>}
            <details>
              <summary>Stack trace ({c.stack.length})</summary>
              <pre className="whitespace-pre-wrap">{c.stack.join('\n') || 'Not available yet'}</pre>
              {c.droppedLines > 0 && <p>{c.droppedLines} lines omitted</p>}
            </details>
          </article>
        ))}
    </div>
  );
}
