import { useEffect, useState, useEffectEvent } from 'react';

type Schema<T> = { parse: (body: unknown) => T };
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function invalid(): never {
  throw new Error('Unexpected response. Refresh to try again.');
}
function object(value: unknown) {
  return isObject(value) ? value : invalid();
}
function successBody(value: unknown) {
  const body = object(value);
  if (body.ok !== true) invalid();
  return body;
}
const success = {
  parse(value: unknown) {
    successBody(value);
    return { ok: true } as const;
  },
};
export async function request<T>(path: string, schema: Schema<T>, init?: RequestInit) {
  const response = await fetch(path, init);
  const body: unknown = await response.json();
  if (!response.ok || !isObject(body) || body.ok !== true)
    throw new Error(
      isObject(body) && typeof body.error === 'string' ? body.error : 'Request failed. Try again.',
    );
  return schema.parse(body);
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
  schema: Schema<T>,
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

// Parse only the fields rendered by Performance. Keep transport validators out of the browser bundle.
function text(value: unknown) {
  return typeof value === 'string' ? value : invalid();
}
function nullableText(value: unknown) {
  return value === null ? null : text(value);
}
function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : invalid();
}
function count(value: unknown) {
  const n = number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : invalid();
}
function flag(value: unknown) {
  return typeof value === 'boolean' ? value : invalid();
}
function list<T>(value: unknown, decode: (raw: unknown) => T): T[] {
  return Array.isArray(value) ? value.map(decode) : invalid();
}
function target(value: unknown) {
  const item = object(value);
  return { serial: text(item.serial), packageName: text(item.packageName) };
}
function summary(value: unknown) {
  if (value === null) return null;
  const item = object(value);
  switch (item.type) {
    case 'hprof':
      return {
        type: 'hprof' as const,
        loadClassCount: count(item.loadClassCount),
        utf8Count: count(item.utf8Count),
        heapDumpBytes: count(item.heapDumpBytes),
        complete: flag(item.complete),
      };
    case 'perfetto':
      return {
        type: 'perfetto' as const,
        totalObjects: count(item.totalObjects),
        reachableObjects: count(item.reachableObjects),
        shallowBytes: count(item.shallowBytes),
        topClasses: list(item.topClasses, (entry) => {
          const row = object(entry);
          return { name: text(row.name), objects: count(row.objects), shallowBytes: count(row.shallowBytes) };
        }),
      };
    default:
      return invalid();
  }
}
function heap(value: unknown) {
  const item = object(value);
  const id = text(item.id);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) invalid();
  const type = item.type;
  if (type !== 'hprof' && type !== 'perfetto') invalid();
  return {
    ...target(item),
    id,
    createdAt: count(item.createdAt),
    sizeBytes: count(item.sizeBytes),
    type,
    apiLevel: count(item.apiLevel),
    summary: summary(item.summary),
  } as const;
}
export const detailSchema = {
  parse(value: unknown) {
    return { ok: true, capture: heap(successBody(value).capture) } as const;
  },
};
export const heapSchema = {
  parse(value: unknown) {
    const body = successBody(value);
    const readiness = object(body.readiness);
    const limits = object(body.limits);
    return {
      ok: true,
      captures: list(body.captures, heap),
      readiness: {
        apiLevel: readiness.apiLevel === null ? null : count(readiness.apiLevel),
        heapdump: flag(readiness.heapdump),
        debuggable: readiness.debuggable == null ? null : flag(readiness.debuggable),
      },
      usedBytes: count(body.usedBytes),
      limits: { count: count(limits.count), totalBytes: count(limits.totalBytes) },
    } as const;
  },
};
export type HeapList = ReturnType<typeof heapSchema.parse>;
export const traceSchema = {
  parse(value: unknown) {
    const body = successBody(value);
    const processor = object(body.traceProcessor);
    return {
      ok: true,
      activeCaptures: list(body.activeCaptures, target),
      preparedSessions: list(body.preparedSessions, target),
      traceProcessor: {
        status: text(processor.status),
        sizeBytes: processor.sizeBytes === undefined ? undefined : count(processor.sizeBytes),
        version: processor.version === undefined ? undefined : text(processor.version),
      },
    } as const;
  },
};
function crash(value: unknown) {
  const item = object(value);
  const kind = item.kind;
  if (kind !== 'java' && kind !== 'native') invalid();
  return {
    ts: number(item.ts),
    process: text(item.process),
    pid: count(item.pid),
    tid: count(item.tid),
    kind,
    thread: nullableText(item.thread),
    exception: nullableText(item.exception),
    message: nullableText(item.message),
    stack: list(item.stack, text),
    droppedLines: count(item.droppedLines),
  } as const;
}
export const crashSchema = {
  parse(value: unknown) {
    const body = successBody(value);
    return {
      ok: true,
      count: count(body.count),
      crashes: body.crashes === undefined ? undefined : list(body.crashes, crash),
    } as const;
  },
};
export type CrashList = ReturnType<typeof crashSchema.parse>;
