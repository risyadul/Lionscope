/** In-memory R4 `/api/reports/*` fake owned by Compare (R17) tests. */
import type { RecordedSessionV1 } from '@lionscope/protocol/reports';
import { vi } from 'vitest';
import type { ReportsSessionListItem } from '../src/reports/lib/api.ts';
import { buildAfterSession, buildAllSessions } from './reportsCompareFixtures.ts';
import { toDetailResponse, toListItem, toListing } from './reportsSessionsHelpers.ts';

export interface CompareFakeCall {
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

/** In-memory R4 API for Compare view component tests. */
export function fakeCompareApi(
  options: {
    recordings?: RecordedSessionV1[];
    activeId?: string;
    deleteGate?: Promise<void>;
    importedAt?: number;
  } = {},
) {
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
  const calls: CompareFakeCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({ method, url, headers, body: typeof init.body === 'string' ? init.body : null });
    if (method !== 'GET' && headers.get('X-Lionscope-Report') !== '1') {
      return json(403, { error: 'header required' });
    }
    const list = () => [...items.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (url === '/api/reports/sessions') return json(200, toListing(list()));
    if (url === '/api/reports/import') {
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
      const session = recorded.get(decodeURIComponent(exportMatch[1]!))!;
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
        items.delete(id);
        recorded.delete(id);
        return json(200, { ok: true, id });
      }
      if (method === 'PATCH') {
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

export function compareMutations(calls: CompareFakeCall[]) {
  return calls.filter((call) => call.method !== 'GET');
}
