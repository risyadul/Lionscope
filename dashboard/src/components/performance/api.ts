import { useEffect, useState, useEffectEvent } from 'react';
import { z } from 'zod';

// Suppress Zod's dynamic compilation probe under the dashboard's strict script-src.
z.config({ jitless: true });
const success = z.object({ ok: z.literal(true) });
export async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit) {
  const response = await fetch(path, init);
  const body: unknown = await response.json();
  const error = z.object({ error: z.string() }).safeParse(body);
  if (!response.ok || !success.safeParse(body).success)
    throw new Error(error.success ? error.data.error : 'Request failed. Try again.');
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error('Unexpected response. Refresh to try again.');
  return parsed.data;
}

export function mutate(path: string, body: object, method = 'POST') {
  return request(path, success, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(path.startsWith('/api/heap-dumps') ? { 'X-Lionscope-Heap': '1' } : { 'X-Lionscope-Settings': '1' }),
    },
    body: JSON.stringify(body),
  });
}

export function useResource<T>(
  path: string | null,
  schema: z.ZodType<T>,
  scope: string,
  interval = 0,
  onData?: (data: T) => void,
) {
  const notify = useEffectEvent((value: T) => onData?.(value));
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  const key = JSON.stringify([scope, path, revision]);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(url: string) {
      try {
        const data = await request(url, schema, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setState({ key, data });
          notify(data);
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setState({ key, error: e instanceof Error ? e.message : 'Unable to load data.' });
      }
      if (interval && !controller.signal.aborted) timer = window.setTimeout(() => void load(url), interval);
    }
    void load(path);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [key, path, schema, interval]);
  return { ...(state?.key === key ? state : {}), refresh: () => setRevision((v) => v + 1) };
}

const count = z.number().int().nonnegative();
const summary = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hprof'),
    loadClassCount: count,
    utf8Count: count,
    heapDumpBytes: count,
    complete: z.boolean(),
  }),
  z.object({
    type: z.literal('perfetto'),
    totalObjects: count,
    reachableObjects: count,
    shallowBytes: count,
    topClasses: z.array(z.object({ name: z.string(), objects: count, shallowBytes: count })),
  }),
]);
const target = z.object({ serial: z.string(), packageName: z.string() });
const heap = target.extend({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  createdAt: count,
  sizeBytes: count,
  type: z.enum(['hprof', 'perfetto']),
  apiLevel: count,
  summary: summary.nullable(),
});
export const detailSchema = success.extend({ capture: heap });
export const heapSchema = success.extend({
  captures: z.array(heap),
  readiness: z.object({ apiLevel: count.nullable(), heapdump: z.boolean() }),
  usedBytes: count,
  limits: z.object({ count, totalBytes: count }),
});
export type HeapList = z.infer<typeof heapSchema>;
export const traceSchema = success.extend({
  activeCaptures: z.array(target),
  preparedSessions: z.array(target),
  traceProcessor: z.object({
    status: z.string(),
    sizeBytes: count.optional(),
    version: z.string().optional(),
  }),
});
export const crashSchema = success.extend({
  count,
  crashes: z
    .array(
      z.object({
        ts: z.number(),
        process: z.string(),
        pid: count,
        tid: count,
        kind: z.enum(['java', 'native']),
        thread: z.string().nullable(),
        exception: z.string().nullable(),
        message: z.string().nullable(),
        stack: z.array(z.string()),
        droppedLines: count,
      }),
    )
    .optional(),
});
