/** In-memory R4 `/api/reports/*` fake for Sessions component tests (synthetic data only). */
import type { RecordedSessionV1 } from '@lionscope/protocol/reports';
import { vi } from 'vitest';
import type {
  ReportsRecorderStatus,
  ReportsSessionListItem,
  ReportsStoreLimits,
} from '../src/reports/lib/api.ts';
import { buildAfterSession, buildAllSessions } from './reportsSessionsFixtures.ts';
import { toDetailResponse, toListItem, toListing } from './reportsSessionsHelpers.ts';

export interface FakeCall {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function withImportedMeta(
  session: RecordedSessionV1,
  overrides: Partial<ReportsSessionListItem> = {},
): ReportsSessionListItem {
  const importedOverrides =
    session.header.importedAt !== undefined ? { imported: true, importedAt: session.header.importedAt } : {};
  return toListItem(session, { ...importedOverrides, ...overrides });
}

export interface FakeApiOptions {
  recordings?: RecordedSessionV1[];
  activeId?: string;
  /** When set, DELETE commits and answers only after this promise resolves (a slow server). */
  deleteGate?: Promise<void>;
  /** When set, PATCH commits and answers only after this promise resolves (a slow server). */
  patchGate?: Promise<void>;
  recorder?: ReportsRecorderStatus;
  limits?: Partial<ReportsStoreLimits>;
  importedAt?: number;
  failPatch?: { status?: number; message: string };
  failDelete?: { status?: number; message: string };
  failExport?: { status?: number; message: string };
  failImport?: { status?: number; message: string };
}

/** In-memory R4 API: list, read, PATCH, DELETE, export and import with the mutation header check. */
export function fakeApi(options: FakeApiOptions = {}) {
  const recorded = new Map<string, RecordedSessionV1>();
  const items = new Map<string, ReportsSessionListItem>();
  for (const session of options.recordings ?? buildAllSessions()) {
    recorded.set(session.header.id, session);
    items.set(
      session.header.id,
      withImportedMeta(
        session,
        session.header.id === options.activeId ? { active: true, status: 'recording' } : {},
      ),
    );
  }
  const calls: FakeCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({ method, url, headers, body: typeof init.body === 'string' ? init.body : null });
    if (method !== 'GET' && headers.get('X-Lionscope-Report') !== '1') {
      return json(403, { error: 'header required' });
    }
    const list = () => [...items.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (url === '/api/reports/sessions') {
      const base = toListing(list());
      return json(200, {
        ...base,
        ...(options.limits ? { limits: { ...base.limits, ...options.limits } } : {}),
        ...(options.recorder ? { recorder: options.recorder } : {}),
      });
    }
    if (url === '/api/reports/import') {
      if (options.failImport) {
        return json(options.failImport.status ?? 409, { error: options.failImport.message });
      }
      const parsed = JSON.parse(String(init.body)) as { header?: { title?: string } };
      if (!parsed.header?.title) return json(422, { error: 'header.title: expected string' });
      const source = buildAfterSession();
      const stamp = options.importedAt ?? 1_765_630_000_000;
      const session: RecordedSessionV1 = {
        ...source,
        header: {
          ...source.header,
          id: 'ses_imported',
          title: parsed.header.title,
          kept: false,
          importedAt: stamp,
        },
      };
      recorded.set('ses_imported', session);
      items.set('ses_imported', withImportedMeta(session));
      return json(201, { session: items.get('ses_imported') });
    }
    const exportMatch = /^\/api\/reports\/sessions\/([^/]+)\/export$/.exec(url);
    if (exportMatch) {
      if (options.failExport) {
        return json(options.failExport.status ?? 500, { error: options.failExport.message });
      }
      const session = recorded.get(decodeURIComponent(exportMatch[1]!));
      if (!session) return json(404, { error: 'Recorded session not found' });
      return new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename="Lantern.lionscope-session.json"' },
      });
    }
    const itemMatch = /^\/api\/reports\/sessions\/([^/]+)$/.exec(url);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]!);
      const item = items.get(id);
      const session = recorded.get(id);
      if (!item || !session) return json(404, { error: 'Recorded session not found' });
      if (method === 'GET') return json(200, toDetailResponse(session));
      if (item.active) return json(409, { error: 'Cannot modify the session currently recording' });
      if (method === 'DELETE') {
        if (options.deleteGate) await options.deleteGate;
        if (options.failDelete) {
          return json(options.failDelete.status ?? 500, { error: options.failDelete.message });
        }
        items.delete(id);
        recorded.delete(id);
        return json(200, { ok: true, id });
      }
      if (method === 'PATCH') {
        if (options.patchGate) await options.patchGate;
        if (options.failPatch) {
          return json(options.failPatch.status ?? 500, { error: options.failPatch.message });
        }
        const patch = JSON.parse(String(init.body)) as { title?: string; kept?: boolean };
        const header = { ...session.header, ...patch };
        recorded.set(id, { ...session, header });
        items.set(id, { ...item, ...patch, header });
        return json(200, { session: items.get(id) });
      }
    }
    return json(404, { error: 'Not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, items };
}

export function mutations(calls: FakeCall[]) {
  return calls.filter((call) => call.method !== 'GET');
}
