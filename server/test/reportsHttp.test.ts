import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseRecordedSessionJson,
  serializeRecordedSessionJsonl,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY } from '../src/http/securityHeaders.ts';
import { Client, rawRequest } from './helpers/net.ts';
import {
  PKG,
  SCREEN_KEY,
  createReportsHttpHarness,
  makeHeader,
  makeSession,
  sendBodyRequest,
  writeSession,
} from './helpers/reportsHttpHarness.ts';

describe('Lionscope /api/reports HTTP API', () => {
  const harness = createReportsHttpHarness();

  afterEach(async () => {
    await harness.cleanup();
  });

  it('serves list, session read + R2 analysis, visit detail, PATCH keep/rename, DELETE, and export -> import round-trip', async () => {
    const { port, reportsDir } = await harness.startServer();

    // 1. Empty list.
    const emptyList = await rawRequest(port, '/api/reports/sessions');
    expect(emptyList.status).toBe(200);
    expect(emptyList.headers['cache-control']).toBe('no-store');
    expect(emptyList.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(emptyList.headers['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
    expect(JSON.parse(emptyList.body)).toMatchObject({
      sessions: [],
      totalBytes: 0,
      limits: { maxStoredSessions: 30 },
      recorder: { enabled: true, recording: false, activeSessionId: null },
    });

    // Seed two sessions.
    const older = makeSession({
      header: makeHeader({ id: 'ses_older_01', startedAt: 1_765_620_000_000, title: 'Baseline v1' }),
    });
    const newer = makeSession({
      header: makeHeader({
        id: 'ses_newer_02',
        startedAt: 1_765_620_050_000,
        endedAt: 1_765_620_110_000,
        title: 'Catalog release check: v2/beta',
      }),
    });
    writeSession(reportsDir, older);
    writeSession(reportsDir, newer);

    // 2. List returns newest-first + HEAD works without body.
    const listRes = await rawRequest(port, '/api/reports/sessions');
    expect(listRes.status).toBe(200);
    const listBody = JSON.parse(listRes.body) as { sessions: Array<{ id: string }> };
    expect(listBody.sessions.map((s) => s.id)).toEqual(['ses_newer_02', 'ses_older_01']);

    const listHead = await rawRequest(port, '/api/reports/sessions', 'HEAD');
    expect(listHead.status).toBe(200);
    expect(listHead.body).toBe('');

    // 3. GET /api/reports/sessions/:id returns R2 analysis + raw records + detailRefs.
    const readRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02');
    expect(readRes.status).toBe(200);
    const readBody = JSON.parse(readRes.body) as {
      session: RecordedSessionV1;
      detailRefs: Array<{ visitId: number; slot: string; spanCount: number }>;
      analysis: { screens: Array<{ medianTimeToReadyMs: number; status: string }>; headline: string };
      active: boolean;
      droppedTrailingLine: boolean;
    };
    expect(readBody.session.header.id).toBe('ses_newer_02');
    expect(readBody.session.visits).toHaveLength(2);
    expect(readBody.session.buckets).toHaveLength(1);
    expect(readBody.detailRefs).toEqual([
      {
        visitId: 1,
        screenKey: SCREEN_KEY,
        slot: 'slowest',
        spanCount: 1,
        spansTruncated: false,
        hasMethodStats: false,
      },
    ]);
    expect(readBody.analysis.screens[0]?.medianTimeToReadyMs).toBe(950);
    expect(readBody.analysis.screens[0]?.status).toBe('ok');
    expect(readBody.active).toBe(false);
    expect(readBody.droppedTrailingLine).toBe(false);

    expect((await rawRequest(port, '/api/reports/sessions/ses_missing')).status).toBe(404);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_missing/export', 'POST', {
          Host: `127.0.0.1:${port}`,
          'X-Lionscope-Report': '1',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/sessions/ses_missing',
          'PATCH',
          {
            Host: `127.0.0.1:${port}`,
            'Content-Type': 'application/json',
            'X-Lionscope-Report': '1',
          },
          JSON.stringify({ kept: true }),
        )
      ).status,
    ).toBe(404);

    const readHead = await rawRequest(port, '/api/reports/sessions/ses_newer_02', 'HEAD');
    expect(readHead.status).toBe(200);
    expect(readHead.body).toBe('');

    // 4. GET /api/reports/sessions/:id/visits/:visitId/detail.
    const detailRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/1/detail');
    expect(detailRes.status).toBe(200);
    const detailHead = await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/1/detail', 'HEAD');
    expect(detailHead.status).toBe(200);
    expect(detailHead.body).toBe('');
    const detailBody = JSON.parse(detailRes.body) as {
      sessionId: string;
      visit: { visitId: number };
      detail: { labels: string[]; spans: unknown[] };
      slots: string[];
    };
    expect(detailBody.sessionId).toBe('ses_newer_02');
    expect(detailBody.visit.visitId).toBe(1);
    expect(detailBody.detail.labels).toContain('GET api.example.com/v1/catalog/{id}');
    expect(detailBody.slots).toEqual(['slowest']);

    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/2/detail')).status).toBe(404);
    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/0/detail')).status).toBe(400);
    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/abc/detail')).status).toBe(400);

    // 5. PATCH keep/unkeep + rename.
    const patchRes = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_newer_02',
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ title: '  Pinned baseline  ', kept: true }),
    );
    expect(patchRes.status).toBe(200);
    expect(JSON.parse(patchRes.body).session).toMatchObject({
      id: 'ses_newer_02',
      title: 'Pinned baseline',
      kept: true,
    });

    const unkeepRes = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_newer_02',
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: false }),
    );
    expect(unkeepRes.status).toBe(200);
    expect(JSON.parse(unkeepRes.body).session).toMatchObject({
      title: 'Pinned baseline',
      kept: false,
    });

    // 6. Bodyless POST export -> POST import round-trip passes R1 validator.
    const exportRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02/export', 'POST', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(exportRes.headers['content-disposition']).toBe(
      'attachment; filename="Pinned-baseline.lionscope-session.json"',
    );
    expect(parseRecordedSessionJson(exportRes.body).ok).toBe(true);

    const importRes = await sendBodyRequest(
      port,
      '/api/reports/import',
      'POST',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      exportRes.body,
    );
    expect(importRes.status).toBe(201);
    const importBody = JSON.parse(importRes.body) as {
      session: { id: string; title: string; imported?: boolean; importedAt?: number };
      analysis: { sessionId: string; screens: Array<{ medianTimeToReadyMs: number }> };
    };
    expect(importBody.session.id).not.toBe('ses_newer_02');
    expect(importBody.session.title).toBe('Pinned baseline');
    expect(importBody.session.imported).toBe(true);
    expect(typeof importBody.session.importedAt).toBe('number');
    expect(importBody.analysis.sessionId).toBe(importBody.session.id);
    expect(importBody.analysis.screens[0]?.medianTimeToReadyMs).toBe(950);

    const listAfterImport = JSON.parse((await rawRequest(port, '/api/reports/sessions')).body) as {
      sessions: Array<{ id: string; imported?: boolean; importedAt?: number }>;
    };
    const listedImport = listAfterImport.sessions.find((s) => s.id === importBody.session.id);
    expect(listedImport?.imported).toBe(true);
    expect(listedImport?.importedAt).toBe(importBody.session.importedAt);
    const listedOriginal = listAfterImport.sessions.find((s) => s.id === 'ses_newer_02');
    expect(listedOriginal?.imported).toBeUndefined();
    expect(listedOriginal?.importedAt).toBeUndefined();

    const readImported = JSON.parse(
      (await rawRequest(port, `/api/reports/sessions/${importBody.session.id}`)).body,
    ) as { session: { header: { importedAt?: number } } };
    expect(readImported.session.header.importedAt).toBe(importBody.session.importedAt);

    const reExportRes = await rawRequest(
      port,
      `/api/reports/sessions/${importBody.session.id}/export`,
      'POST',
      {
        Host: `127.0.0.1:${port}`,
        'X-Lionscope-Report': '1',
      },
    );
    expect(reExportRes.status).toBe(200);
    const reExportedObj = JSON.parse(reExportRes.body) as { header: { importedAt?: number } };
    expect(reExportedObj.header.importedAt).toBeUndefined();

    // 7. DELETE removes session cleanly.
    const delRes = await rawRequest(port, '/api/reports/sessions/ses_older_01', 'DELETE', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(delRes.status).toBe(200);
    expect(JSON.parse(delRes.body)).toEqual({ ok: true, id: 'ses_older_01' });
    expect((await rawRequest(port, '/api/reports/sessions/ses_older_01')).status).toBe(404);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_older_01', 'DELETE', {
          Host: `127.0.0.1:${port}`,
          'X-Lionscope-Report': '1',
        })
      ).status,
    ).toBe(404);

    // 8. Interrupted session with torn trailing JSONL line still loads cleanly with droppedTrailingLine: true.
    const interrupted = makeSession({
      header: makeHeader({
        id: 'ses_interrupted_03',
        status: 'interrupted',
        endedAt: null,
        startedAt: 1_765_620_020_000,
      }),
    });
    writeFileSync(
      path.join(reportsDir, `${interrupted.header.id}.jsonl`),
      `${serializeRecordedSessionJsonl(interrupted)}{"type":"visit","torn":`,
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(reportsDir, `${interrupted.header.id}.meta.json`),
      `${JSON.stringify(interrupted.header)}\n`,
      { mode: 0o600 },
    );
    const tornRead = await rawRequest(port, '/api/reports/sessions/ses_interrupted_03');
    expect(tornRead.status).toBe(200);
    expect(JSON.parse(tornRead.body)).toMatchObject({
      droppedTrailingLine: true,
      active: false,
      session: { header: { id: 'ses_interrupted_03', status: 'interrupted' } },
    });
  });

  it('allows reading and exporting the active recording session while refusing mutations/deletes with 409', async () => {
    const { port, server: srv } = await harness.startServer();

    const ws = harness.trackClient(await Client.open(port));
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    let activeId = '';
    await new Promise<void>((resolve) => {
      const check = () => {
        const current = srv.sessionRecorder.status().activeSessionId;
        if (current) {
          activeId = current;
          resolve();
          return;
        }
        setTimeout(check, 20);
      };
      check();
    });

    // Wait for initial JSONL + meta to flush to disk.
    await srv.sessionRecorder.flush();

    // Reading & exporting the active recording succeeds without modifying it.
    const readActive = await rawRequest(port, `/api/reports/sessions/${activeId}`);
    expect(readActive.status).toBe(200);
    expect(JSON.parse(readActive.body)).toMatchObject({ active: true });

    const exportActive = await rawRequest(port, `/api/reports/sessions/${activeId}/export`, 'POST', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(exportActive.status).toBe(200);
    expect(parseRecordedSessionJson(exportActive.body).ok).toBe(true);

    // Mutating or deleting the active recording returns 409 active_recording.
    const patchActive = await sendBodyRequest(
      port,
      `/api/reports/sessions/${activeId}`,
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: true }),
    );
    expect(patchActive.status).toBe(409);

    const deleteActive = await rawRequest(port, `/api/reports/sessions/${activeId}`, 'DELETE', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(deleteActive.status).toBe(409);

    ws.send({ type: 'stopSession' });
    await ws.next('session', (m) => m.session.status === 'idle');
    await srv.sessionRecorder.flush();

    // Once stopped, the session is editable on disk.
    const patchStopped = await sendBodyRequest(
      port,
      `/api/reports/sessions/${activeId}`,
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: true, title: 'Stopped session' }),
    );
    expect(patchStopped.status).toBe(200);
    const metaOnDisk = JSON.parse(
      readFileSync(path.join(srv.sessionStore.dir, `${activeId}.meta.json`), 'utf8'),
    ) as RecordedSessionHeader;
    expect(metaOnDisk.kept).toBe(true);
    expect(metaOnDisk.title).toBe('Stopped session');
  });

  it('omits absolute filesystem paths from recorder write-error notices on HTTP list and WebSocket', async () => {
    const { port, reportsDir, tmpDir, server: srv } = await harness.startServer();

    const ws = harness.trackClient(await Client.open(port));
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    let activeId = '';
    await new Promise<void>((resolve) => {
      const check = () => {
        const current = srv.sessionRecorder.status().activeSessionId;
        if (current) {
          activeId = current;
          resolve();
          return;
        }
        setTimeout(check, 20);
      };
      check();
    });

    await srv.sessionRecorder.flush();

    // Replace <activeId>.meta.json with a directory so atomic rename fails with EISDIR embedding the path.
    const metaPath = path.join(reportsDir, `${activeId}.meta.json`);
    rmSync(metaPath, { force: true });
    mkdirSync(metaPath, { recursive: true });

    srv.sessionRecorder.updateMetadata({ network: { type: 'cellular' } });
    const wsNotice = await ws.waitFor('error', (m) => m.code === 'reports_write_error');

    const listRes = await rawRequest(port, '/api/reports/sessions');
    expect(listRes.status).toBe(200);
    const listBody = JSON.parse(listRes.body) as {
      recorder: { notice: { code: string; message: string; at: number } | null };
    };
    expect(listBody.recorder.notice).not.toBeNull();
    expect(listBody.recorder.notice?.code).toBe('reports_write_error');
    expect(listBody.recorder.notice?.message).toBe(wsNotice.message);
    expect(wsNotice.message).toContain('write error');
    expect(wsNotice.message).toContain('EISDIR');
    expect(wsNotice.message).not.toContain(reportsDir);
    expect(wsNotice.message).not.toContain(tmpDir);
    expect(wsNotice.message).not.toContain(activeId);
    expect(wsNotice.message).not.toContain('/');
    expect(wsNotice.message).not.toContain('\\');
  });
});
