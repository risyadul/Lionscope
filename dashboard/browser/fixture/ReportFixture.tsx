import { useState } from 'react';
import type { ReportSnapshotV1 } from '@lionscope/protocol/report';
import { ReportWorkspace } from '../../src/components/report/ReportWorkspace.tsx';
import { buildSnapshotVisitFlame } from '../../src/lib/visitDataAdapter.ts';
import {
  buildReportListItem,
  buildSyntheticAfterReportSnapshot,
  buildSyntheticMismatchReportSnapshot,
  buildSyntheticReportSnapshot,
} from './reportData.ts';

function installReportFetchMock(stateParam: string | null) {
  const savedStore = new Map<string, ReportSnapshotV1>();
  let nextSeq = 1;

  const initialSaved = buildSyntheticReportSnapshot({
    id: 'rpt_m100001_aa11bb22',
    title: 'Saved Baseline — Pre-Optimization',
    notes: 'Saved before removing ReplaySdk capture on scroll.',
  });
  savedStore.set(initialSaved.id, initialSaved);

  if (stateParam === 'compare' || stateParam === 'compare-mismatch') {
    const afterSaved = buildSyntheticAfterReportSnapshot({
      id: 'rpt_m100002_cc33dd44',
      title: 'Post-Optimization — Deferred ReplaySdk',
    });
    savedStore.set(afterSaved.id, afterSaved);

    if (stateParam === 'compare-mismatch') {
      const mismatchSaved = buildSyntheticMismatchReportSnapshot({
        id: 'rpt_m100003_ee55ff66',
      });
      savedStore.set(mismatchSaved.id, mismatchSaved);
    }
  }

  const liveSnapshot =
    stateParam === 'adb-only'
      ? buildSyntheticReportSnapshot({
          id: 'live',
          title: 'ADB-Only Session — com.example.shop',
          environment: {
            ...buildSyntheticReportSnapshot().environment,
            sdkConnected: false,
            sdkVersion: null,
            deviceProtocolVersion: null,
            frameSource: 'gfxinfo',
          },
          dataQuality: {
            ...buildSyntheticReportSnapshot().dataQuality,
            hasPerfetto: false,
          },
          aggregates: {
            ...buildSyntheticReportSnapshot().aggregates,
            byScreen: [],
            byLibrary: [],
            bottlenecks: [],
          },
          visits: [],
        })
      : stateParam === 'compare' || stateParam === 'compare-mismatch'
        ? buildSyntheticAfterReportSnapshot({
            id: 'live',
            title: 'Live Session — Post-Optimization Run',
            ongoingAtCapture: true,
          })
        : buildSyntheticReportSnapshot({
            id: 'live',
            ongoingAtCapture: stateParam === 'ongoing',
          });

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const method = (init?.method ?? 'GET').toUpperCase();

    const flameMatch = /^\/api\/screens\/visits\/(\d+)\/flame$/.exec(url.pathname);
    if (flameMatch?.[1] && method === 'GET') {
      const visitId = Number(flameMatch[1]);
      const flame = buildSnapshotVisitFlame(liveSnapshot, visitId);
      if (flame) {
        return new Response(JSON.stringify(flame), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'Visit not found' }), { status: 404 });
    }

    if (url.pathname === '/api/reports/live' && method === 'GET') {
      if (stateParam === 'empty') {
        return new Response(JSON.stringify({ error: 'No profiling session recorded yet' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(liveSnapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/reports' && method === 'GET') {
      const reports = [...savedStore.values()].map(buildReportListItem);
      return new Response(
        JSON.stringify({
          reports,
          totalBytes: reports.reduce((s, r) => s + r.sizeBytes, 0),
          limits: { maxSavedReports: 50, maxReportsTotalBytes: 268_435_456, maxReportBytes: 16_777_216 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.pathname === '/api/reports' && method === 'POST') {
      const headers = new Headers(init?.headers);
      if (headers.get('X-Lionscope-Report') !== '1') {
        return new Response(JSON.stringify({ error: 'Missing CSRF header' }), { status: 403 });
      }
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { title?: string; notes?: string; tags?: string[] })
        : {};
      const id = `rpt_m20000${nextSeq++}_deadbeef`;
      const created: ReportSnapshotV1 = {
        ...liveSnapshot,
        id,
        title: body.title?.trim() || liveSnapshot.title,
        notes: body.notes ?? liveSnapshot.notes,
        tags: body.tags ?? liveSnapshot.tags,
        updatedAt: Date.now(),
      };
      savedStore.set(id, created);
      return new Response(JSON.stringify({ report: buildReportListItem(created), snapshot: created }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/reports/import' && method === 'POST') {
      const headers = new Headers(init?.headers);
      if (headers.get('X-Lionscope-Report') !== '1') {
        return new Response(JSON.stringify({ error: 'Missing CSRF header' }), { status: 403 });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as ReportSnapshotV1;
      const id = `rpt_m30000${nextSeq++}_cafebabe`;
      const imported: ReportSnapshotV1 = { ...parsed, id, updatedAt: Date.now() };
      savedStore.set(id, imported);
      return new Response(JSON.stringify({ report: buildReportListItem(imported), snapshot: imported }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const itemMatch = /^\/api\/reports\/([^/]+)$/.exec(url.pathname);
    if (itemMatch?.[1]) {
      const id = decodeURIComponent(itemMatch[1]);
      const existing = savedStore.get(id);
      if (!existing) {
        return new Response(JSON.stringify({ error: 'Report not found' }), { status: 404 });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify(existing), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'PATCH') {
        const headers = new Headers(init?.headers);
        if (headers.get('X-Lionscope-Report') !== '1') {
          return new Response(JSON.stringify({ error: 'Missing CSRF header' }), { status: 403 });
        }
        const patch = JSON.parse(String(init?.body ?? '{}')) as {
          title?: string;
          notes?: string;
          tags?: string[];
        };
        const updated: ReportSnapshotV1 = {
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
          ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
          updatedAt: Date.now(),
        };
        savedStore.set(id, updated);
        return new Response(JSON.stringify({ report: buildReportListItem(updated) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        const headers = new Headers(init?.headers);
        if (headers.get('X-Lionscope-Report') !== '1') {
          return new Response(JSON.stringify({ error: 'Missing CSRF header' }), { status: 403 });
        }
        if (headers.has('Content-Type')) {
          return new Response(JSON.stringify({ error: 'Bodyless DELETE should not send Content-Type' }), {
            status: 400,
          });
        }
        savedStore.delete(id);
        return new Response(JSON.stringify({ ok: true, id }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    return originalFetch(input, init);
  };
}

export function ReportFixture({ stateParam }: { stateParam: string | null }) {
  useState(() => {
    installReportFetchMock(stateParam);
    return true;
  });

  return (
    <div style={{ height: '100dvh', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <ReportWorkspace
        isVisible={true}
        isOnline={true}
        isSessionActive={stateParam === 'ongoing'}
        sessionKey="synthetic-report-session"
      />
    </div>
  );
}
